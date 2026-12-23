import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

import { resolvePlayRoot } from '../playSession.mjs';
import {
  provideSaveCapture,
  restoreInterruptedCommitsOf,
  routingFinalizationsInFlight,
  runSaveSectionReads,
  runUndoingOnFailure
} from '../routingFinalizeQueue.mjs';
import {
  assertOutsideSaveReads,
  leaveSaveReads,
  refuseSaveReadsWith,
  runAfterSaveReads,
  runOutsideSaveReads,
  runSaveRead,
  runSaveReads
} from '../saveReadScope.mjs';
import { createStorageApi } from '../storage.mjs';

// Conversation-scoped exclusion. A conversation turn holds its conversation from the moment the request is
// accepted until its response (the SSE `result` / the HTTP body) has been handed to the socket — the
// response is the "post-processing is over" signal, so nothing of the turn runs after the hold is released.
// A turn, a gift, a showcase, or a conversation end that arrives for a held conversation is
// refused with 409 CONVERSATION_POST_PROCESSING; it is never queued to run later.
//
// Work that replaces what the player is in (a new game, a slot load, a hub start) holds the whole play area instead
// (runAfterConversationWork): it waits for every conversation held there and every finalization running, and
// conversations are refused while it runs.
//
// The generation of a first line or of an auction line has holds of its own (runExclusiveConversationOpening /
// runExclusiveGeneration): the same generation arriving again is refused with the same 409, and nothing waits for them.
//
// Work that writes to the save goes through the save it was accepted on (captureSave): each play area counts the saves it
// has opened (its save generation, moved on by a slot load, a new game and the deletion of the open save), and every write happens in the play area's one
// save section at a time, which refuses work accepted on an earlier generation. Locks are always taken in this order:
// the slot mutation lock, the conversation / play-area hold, the wait for the save reads to end (saveReadScope.mjs), the
// save section, then a file's own lock (arena, equipment, homunculi). Nothing inside a save section waits for a hold or
// for save reads, calls the model or enters a save section again. A request that reads the save may enter a save section;
// it never waits for a hold (it is refused), and once it has a conversation's hold it is no longer among the readers.
//
// Each hold is { root, conversationId, released }: `conversationId` is null for a play-area hold, and `released`
// resolves when the hold is gone.
const holds = new Set();

const CONVERSATION_POST_PROCESSING_ERROR_CODE = 'CONVERSATION_POST_PROCESSING';

function conversationPostProcessingError(conversationId) {
  const error = new Error(`conversation ${conversationId} is still post-processing the previous turn`);
  error.statusCode = 409;
  error.errorCode = CONVERSATION_POST_PROCESSING_ERROR_CODE;
  return error;
}

function resolveHoldRoot(root) {
  if (!root) throw new Error('conversation exclusion requires root');
  return path.resolve(root);
}

function isWithin(playRoot, root) {
  return root === playRoot || root.startsWith(`${playRoot}${path.sep}`);
}

// ----- the save a request belongs to -----

const SAVE_SUPERSEDED_ERROR_CODE = 'SAVE_SUPERSEDED';
const CONVERSATION_OPENING_SUPERSEDED_ERROR_CODE = 'CONVERSATION_OPENING_SUPERSEDED';

function saveSupersededError(errorCode, message = 'another save was opened after this request was accepted; nothing more is written for it') {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = errorCode;
  return error;
}

// How many times each play area has opened a save, by play root. Kept in this process only.
const saveGenerations = new Map();

// The last save section queued for each play area, by play root.
const saveSectionTails = new Map();

// The save section the current call chain runs in, as { areaRoot, running }.
const saveSectionScope = new AsyncLocalStorage();

// The play root a save root belongs to: the play root itself, or the one under a project root.
function playAreaRootOf(root) {
  const resolved = resolveHoldRoot(root);
  if (path.basename(resolved) === 'play') return resolved;
  return resolvePlayRoot(resolved);
}

function saveGenerationOf(areaRoot) {
  return saveGenerations.get(areaRoot) ?? 0;
}

function isInsideSaveSection(areaRoot) {
  const section = saveSectionScope.getStore();
  return section?.running === true && section.areaRoot === areaRoot;
}

// Runs `work` alone among the save sections of the play area, in arrival order.
async function runSaveSection(areaRoot, work) {
  if (isInsideSaveSection(areaRoot)) throw new Error('a save section was entered from inside the same save section');
  const previous = saveSectionTails.get(areaRoot);
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  saveSectionTails.set(areaRoot, current);
  await previous;
  const section = { areaRoot, running: true };
  try {
    return await saveSectionScope.run(section, () => runSaveSectionReads(work));
  } finally {
    section.running = false;
    if (saveSectionTails.get(areaRoot) === current) saveSectionTails.delete(areaRoot);
    release();
  }
}

// The reads of a storage, each of which may run beside a generation of the same request.
const STORAGE_READS = Object.freeze(['readJson', 'readJsonIfExists', 'readCharacterProfile', 'readCharacter', 'listJson', 'listMarkdownRecords']);

function saveHandle({ root, areaRoot, generation, storage, supersededErrorCode }) {
  const isCurrent = () => saveGenerationOf(areaRoot) === generation;
  const supersededError = (message) => saveSupersededError(supersededErrorCode, message);
  const assertCurrent = () => {
    if (!isCurrent()) throw supersededError();
  };
  const commit = (work, { undo = [], journal = null } = {}) => runSaveSection(areaRoot, async () => {
    assertCurrent();
    await restoreInterruptedCommitsOf(storage);
    return await runUndoingOnFailure({ storage, undo: typeof undo === 'function' ? await undo() : undo, journal }, work);
  });
  refuseSaveReadsWith({ areaRoot, assertCurrent });
  return {
    root,
    isCurrent,
    assertCurrent,
    supersededError,
    storage: {
      ...storage,
      ...Object.fromEntries(STORAGE_READS.map((name) => [
        name,
        (...args) => (isInsideSaveSection(areaRoot) ? storage[name](...args) : runSaveRead({ assertCurrent }, () => storage[name](...args)))
      ])),
      async writeJson(relativePath, value) {
        const write = () => storage.writeJson(relativePath, value);
        await (isInsideSaveSection(areaRoot) ? write() : commit(write));
      }
    },
    commit,
    forConversationOpening: () => saveHandle({
      root, areaRoot, generation, storage, supersededErrorCode: CONVERSATION_OPENING_SUPERSEDED_ERROR_CODE
    })
  };
}

// The save a request works on, settled once: call it in the same step that reads the active root, and use what it returns
// until the request ends.
//   storage         reads and writes the slot that is open now, whichever one is opened later. A write outside `commit` is
//                   a save section of its own, refused like any other once another save was opened.
//   commit(work)    runs `work` in the play area's save section: from its first read to its last write no other commit
//                   runs and no save is opened. When another save was opened since the capture, `work` does not run.
//                   Everything the write is judged on is read inside `work`; the model is never called there. Work that
//                   writes several files names them in `undo` (a list, or a function that reads the save for it): when it
//                   fails partway they are put back, so the same request sent again starts from the save as it was.
//                   `journal`, the id of the conversation it settles, makes that hold when the process stops partway too.
//   isCurrent()     whether no save was opened since the capture.
//   assertCurrent() the refusal when one was.
//   supersededError(message)   the refusal, for a commit that finds the save moved on in a way of its own.
//   forConversationOpening()   the same save, refusing with the code of a conversation opening.
// A refusal is a 409: SAVE_SUPERSEDED, or CONVERSATION_OPENING_SUPERSEDED for a conversation opening.
export function captureSave({ root }) {
  const areaRoot = playAreaRootOf(root);
  return saveHandle({
    root,
    areaRoot,
    generation: saveGenerationOf(areaRoot),
    storage: createStorageApi({ root }),
    supersededErrorCode: SAVE_SUPERSEDED_ERROR_CODE
  });
}

provideSaveCapture(captureSave);

// Runs `work`, the part of a request that reads the saves of the project at `root`, beside every other request's reads: no
// save is opened and none is deleted until it ends or lets go (saveReadScope.mjs). What comes back after another save was
// opened is refused with the 409 of the save handle the request took last, SAVE_SUPERSEDED when it took none.
export async function runRequestSaveReads({ root }, work) {
  const areaRoot = playAreaRootOf(root);
  const accept = () => {
    const generation = saveGenerationOf(areaRoot);
    return () => {
      if (saveGenerationOf(areaRoot) !== generation) throw saveSupersededError(SAVE_SUPERSEDED_ERROR_CODE);
    };
  };
  return await runSaveReads({ areaRoot, accept }, work);
}

// The generations at work, each { root, name, opensConversation, conversationId }. `name` is what makes two
// requests the same one; `conversationId` is the opened conversation's id where the request already decides it.
const generations = new Set();

// The shared generations at work, each { root, name, outcome }: `outcome` is the promise every request for it gets.
const sharedGenerations = new Set();

function generationInProgressError(name) {
  const error = new Error(`the same generation is still in progress: ${name}`);
  error.statusCode = 409;
  error.errorCode = CONVERSATION_POST_PROCESSING_ERROR_CODE;
  return error;
}

// Registered in the same step as both checks. A request whose save was left before it got here is refused: registered
// after the opened save let the older ones go, it would hold that save's own generations back.
async function generateWhile({ save, generation }, work) {
  save.assertCurrent();
  if (typeof generation.name !== 'string' || !generation.name) throw new Error('generation exclusion requires a name');
  for (const other of generations) {
    if (other.root === generation.root && other.name === generation.name) throw generationInProgressError(generation.name);
  }
  generations.add(generation);
  try {
    return await work();
  } finally {
    generations.delete(generation);
  }
}

function dropGenerations(matches) {
  for (const generation of [...generations]) if (matches(generation)) generations.delete(generation);
}

// Runs `work`, which starts a conversation and generates its first line. Until it settles, the same opening (`name`) and
// the turns and ends of the conversation it opens are refused. `work` calls the `opened` it is given once the save stands
// on the new conversation: another opening still running on that save can no longer be the one it stands on, and lets go.
// An opening that is refused or fails never gets there and leaves the others held, and so does one whose save was left.
export async function runExclusiveConversationOpening({ save, name, conversationId = null }, work) {
  const generation = { root: resolveHoldRoot(save.root), name, opensConversation: true, conversationId };
  const opened = () => {
    if (save.isCurrent()) dropGenerations((other) => other !== generation && other.root === generation.root && other.opensConversation);
  };
  return await generateWhile({ save, generation }, () => work({ opened }));
}

// Runs `work`, a generation that opens no conversation, on `save` (the save the request was accepted on), refusing the
// same one until it settles.
export async function runExclusiveGeneration({ save, name }, work) {
  const generation = { root: resolveHoldRoot(save.root), name, opensConversation: false, conversationId: null };
  return await generateWhile({ save, generation }, work);
}

// Lets the generations left behind under `playRoot` run on without holding anything or being joined: the player has moved
// to another week, place or save, where the same generation may start anew.
export function releaseLeftGenerations({ playRoot }) {
  const areaRoot = resolveHoldRoot(playRoot);
  dropGenerations((generation) => isWithin(areaRoot, generation.root));
  for (const shared of [...sharedGenerations]) if (isWithin(areaRoot, shared.root)) sharedGenerations.delete(shared);
}

// Refuses while a conversation is being opened on the save.
export function assertNoConversationOpening({ root }) {
  const holdRoot = resolveHoldRoot(root);
  for (const generation of generations) {
    if (generation.opensConversation && generation.root === holdRoot) throw generationInProgressError(generation.name);
  }
}

// Runs `work` once for every request that arrives while it is running: they all get its one result or its one failure.
// A request whose save (`save`, the one it was accepted on) was left before it got here neither starts one nor joins one.
export async function shareGeneration({ save, name }, work) {
  save.assertCurrent();
  const holdRoot = resolveHoldRoot(save.root);
  for (const shared of sharedGenerations) {
    if (shared.root === holdRoot && shared.name === name) return await runOutsideSaveReads(() => shared.outcome);
  }
  const generation = { root: holdRoot, name, outcome: work() };
  sharedGenerations.add(generation);
  try {
    return await generation.outcome;
  } finally {
    sharedGenerations.delete(generation);
  }
}

// The hold is registered synchronously, so nothing can slip in between the caller's check and it.
async function holdWhile({ root, conversationId }, work) {
  let release;
  const hold = { root, conversationId, released: new Promise((resolve) => { release = resolve; }) };
  holds.add(hold);
  try {
    return await work();
  } finally {
    holds.delete(hold);
    release();
  }
}

// Runs `work` while holding the conversation. Refuses (throws the 409) when the conversation is already held or its
// play area is; the hold is released when `work` settles, whether it resolves or throws. `namedConversationId` is the
// id the request itself carried, for the routes that otherwise go to the save's active conversation: while a
// conversation is being opened, a request that named none means that one, and is refused as one that names it is.
export async function runExclusiveConversationWork({ root, conversationId, namedConversationId = conversationId }, work) {
  const holdRoot = resolveHoldRoot(root);
  if (namedConversationId === null) assertNoConversationOpening({ root });
  for (const generation of generations) {
    if (generation.root === holdRoot && generation.conversationId !== null && generation.conversationId === namedConversationId) {
      throw generationInProgressError(generation.name);
    }
  }
  if (typeof conversationId !== 'string' || !conversationId) {
    throw new Error(`conversation exclusion requires a conversation id (got ${JSON.stringify(conversationId)})`);
  }
  for (const hold of holds) {
    const refused = hold.conversationId === null
      ? isWithin(hold.root, holdRoot)
      : hold.root === holdRoot && hold.conversationId === conversationId;
    if (refused) throw conversationPostProcessingError(conversationId);
  }
  return await holdWhile({ root: holdRoot, conversationId }, () => {
    leaveSaveReads();
    return work();
  });
}

// Runs `work` once nothing under `playRoot` is held and no finalization is running (a retry runs one without holding a
// conversation), holding the whole play area while it runs. Every save counts, not only the one the work is about: a
// conversation started through the play root writes to whichever save is active when it writes. A hold that ends in a
// failure releases like any other, so the wait lasts as long as the work it waits for and no longer. Waiters run one at
// a time. `work` must not call this function or runExclusiveConversationWork for the same play area. Generations are not
// waited for; once `work` has replaced what the player is in, the ones left behind hold nothing. What starts here still
// belongs to the save that is open: only switchSaveAfterConversationWork moves the save generation on.
export async function runAfterConversationWork({ playRoot }, work) {
  assertOutsideSaveReads();
  const areaRoot = resolveHoldRoot(playRoot);
  while (true) {
    const pending = [
      ...[...holds].filter((hold) => isWithin(areaRoot, hold.root)).map((hold) => hold.released),
      ...routingFinalizationsInFlight()
    ];
    if (pending.length === 0) {
      return await holdWhile({ root: areaRoot, conversationId: null }, async () => {
        const result = await work();
        releaseLeftGenerations({ playRoot: areaRoot });
        return result;
      });
    }
    await Promise.all(pending);
  }
}

// Runs `work`, which changes the open save (a slot load, a new game, the deletion of the open save), after the same wait
// and under the same hold. It also waits for the save reads and the save section at work and runs as a section itself, so a
// read sees one save whole and a commit ends up whole in the save it started on. Once `work` has succeeded, or has called
// the `leaveSave` it is given, everything accepted before belongs to a save that was left; when it fails before that,
// nothing changes.
export async function switchSaveAfterConversationWork({ playRoot }, work) {
  const areaRoot = resolveHoldRoot(playRoot);
  return await runAfterConversationWork({ playRoot: areaRoot }, () => runAfterSaveReads({ areaRoot }, () => runSaveSection(areaRoot, async () => {
    const generation = saveGenerationOf(areaRoot);
    const leaveSave = () => { saveGenerations.set(areaRoot, generation + 1); };
    const result = await work({ leaveSave });
    leaveSave();
    return result;
  })));
}

// Runs `work`, which touches the play area's saves but leaves the open one open, as a save section of its own. Everything
// accepted on the open save goes on.
export async function runBesideOpenSave({ playRoot }, work) {
  return await runSaveSection(resolveHoldRoot(playRoot), work);
}

// The same for the deletion of another save, once the save reads at work have ended: the listing and the 星の歩み read the
// saves that are not open.
export async function deleteBesideOpenSave({ playRoot }, work) {
  const areaRoot = resolveHoldRoot(playRoot);
  return await runAfterSaveReads({ areaRoot }, () => runSaveSection(areaRoot, work));
}
