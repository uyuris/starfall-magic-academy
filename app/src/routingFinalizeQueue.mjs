import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

import { createStorageApi } from './storage.mjs';
import { assertValidSlotId, resolvePlayRoot } from './playSession.mjs';
import { ROUTING_TITLE_DESTINATION_ID } from './routingDispatch.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from './routingPersona.mjs';

const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;
const routingReadScopes = new AsyncLocalStorage();
const routingReadScopeRequirements = new AsyncLocalStorage();

// How many journaled commits have ended, landed or put back. A read scope that saw one count and later another may have
// read the save before, during and after one of them.
let commitEpoch = 0;
const inFlightFinalizations = new Set();
const inFlightCommits = new Set();

// The save a drain records its failed job through. conversationTurnExclusion.mjs owns the save sections and imports this
// module, so it hands its captureSave over when it loads.
let captureSaveForDrain = null;

export function provideSaveCapture(captureSave) {
  captureSaveForDrain = captureSave;
}

async function trackIn(inFlight, run) {
  const running = run();
  inFlight.add(running);
  try {
    return await running;
  } finally {
    inFlight.delete(running);
  }
}

// Runs `run`, a finalization or a drain, so that whatever changes the open save waits for it.
export async function trackFinalization(run) {
  return await trackIn(inFlightFinalizations, run);
}

// The pending-finalization drains/retries and finalizations running now, as promises that resolve when each has
// ended, however it ends. They are tracked per process, not per save.
export function routingFinalizationsInFlight() {
  return [...inFlightFinalizations].map((running) => running.then(() => {}, () => {}));
}

// Resolves once no pending-finalization drain/retry or finalization is running, including any that start while
// earlier ones settle. Shutdown awaits this so a stop never cuts a finalization mid-commit.
export async function waitForRoutingFinalizationsIdle() {
  while (inFlightFinalizations.size > 0) {
    await Promise.allSettled([...inFlightFinalizations]);
  }
}

function assertValidConversationId(conversationId) {
  const normalized = String(conversationId ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(normalized)) {
    const error = new Error(`invalid conversationId: ${conversationId}`);
    error.code = 'INVALID_CONVERSATION_ID';
    error.errorCode = 'invalid_conversation_id';
    error.statusCode = 400;
    throw error;
  }
  return normalized;
}

function withTrailingSep(value) {
  return value.endsWith(path.sep) ? value : `${value}${path.sep}`;
}

async function readJsonIfExists(fullPath) {
  try {
    return JSON.parse(await fs.readFile(fullPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function rootLooksLikePlayRoot(root) {
  const resolved = path.resolve(root);
  return existsSync(path.join(resolved, 'active_slot.json')) || existsSync(path.join(resolved, 'slots'));
}

function rootLooksLikeSlotRoot(root) {
  const resolved = path.resolve(root);
  return path.basename(path.dirname(resolved)) === 'slots' && /^slot_[A-Za-z0-9_-]+$/.test(path.basename(resolved));
}

function resolveFinalizeStagingRoot(root) {
  const resolved = path.resolve(root);
  if (rootLooksLikePlayRoot(resolved)) return path.join(resolved, 'finalize_staging');
  if (rootLooksLikeSlotRoot(resolved)) return path.join(path.dirname(path.dirname(resolved)), 'finalize_staging');
  return path.join(resolvePlayRoot(resolved), 'finalize_staging');
}

export function resolveSlotFinalizeStagingRoot(root, slotId) {
  return path.join(resolveFinalizeStagingRoot(root), assertValidSlotId(slotId));
}

async function readActiveSlotIdFromPlayRoot(playRoot) {
  const active = await readJsonIfExists(path.join(playRoot, 'active_slot.json'));
  const slotId = String(active?.slot_id ?? '').trim();
  return slotId ? assertValidSlotId(slotId) : null;
}

async function resolvePlayContext(root, explicitSlotId = null) {
  const resolved = path.resolve(root);
  if (rootLooksLikeSlotRoot(resolved)) {
    return {
      playRoot: path.dirname(path.dirname(resolved)),
      slotId: assertValidSlotId(explicitSlotId ?? path.basename(resolved))
    };
  }
  const playRoot = rootLooksLikePlayRoot(resolved) ? resolved : resolvePlayRoot(resolved);
  const slotId = explicitSlotId ? assertValidSlotId(explicitSlotId) : await readActiveSlotIdFromPlayRoot(playRoot);
  if (!slotId) throw new Error(`active slot is required for routing finalize queue: ${root}`);
  return { playRoot, slotId };
}

export function routingReadRaceError() {
  const error = new Error('routing read raced an in-flight finalize commit; retry the request');
  error.code = 'ROUTING_READ_RACED_FINALIZE';
  error.errorCode = 'routing_read_raced_finalize';
  error.statusCode = 409;
  error.retryable = true;
  return error;
}

export function routingReadScopeRequiredError() {
  const error = new Error('routing mutable read requires an active routing read scope');
  error.code = 'ROUTING_READ_SCOPE_REQUIRED';
  error.errorCode = 'routing_read_scope_required';
  error.statusCode = 500;
  return error;
}

// The journals standing in a slot's staging directory, as full paths. One stands exactly while its commit is writing, or
// after the process stopped in the middle of one.
async function listCommitJournals(slotStagingRoot) {
  try {
    return (await fs.readdir(slotStagingRoot)).filter((name) => name.endsWith('.json')).map((name) => path.join(slotStagingRoot, name));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function hasCommitJournal({ playRoot, slotId }) {
  return (await listCommitJournals(resolveSlotFinalizeStagingRoot(playRoot, slotId))).length > 0;
}

export async function runRoutingReadScope({ root, slotId = null }, callback) {
  if (typeof callback !== 'function') throw new Error('routing read scope callback is required');
  const context = await resolvePlayContext(root, slotId);
  return routingReadScopes.run({ ...context, baselineEpoch: null }, callback);
}

export async function runRoutingReadScopeIfActive({ root, slotId = null }, callback) {
  if (typeof callback !== 'function') throw new Error('routing read scope callback is required');
  let context;
  try {
    context = await resolvePlayContext(root, slotId);
  } catch (error) {
    if (/active slot is required/.test(error?.message ?? '')) return await callback();
    throw error;
  }
  return routingReadScopes.run({ ...context, baselineEpoch: null }, callback);
}

export function runRoutingReadScopeRequired(callback) {
  if (typeof callback !== 'function') throw new Error('routing read scope requirement callback is required');
  return routingReadScopeRequirements.run({ required: true }, callback);
}

export function runOutsideRoutingReadScope(callback) {
  if (typeof callback !== 'function') throw new Error('routing read scope exit callback is required');
  return routingReadScopes.exit(() => routingReadScopeRequirements.exit(callback));
}

// Runs `work`, a save section, outside the read fence: no journaled commit runs beside a save section, so what it reads
// agrees with itself whatever the request had read before. What the request reads after it is fenced from there on.
export async function runSaveSectionReads(work) {
  const scope = currentRoutingReadScope();
  if (!scope || scope.fencedAsBatch) return await work();
  const result = await routingReadScopes.run({ ...scope, fencedAsBatch: true }, work);
  scope.baselineEpoch = null;
  return result;
}

function currentRoutingReadScope() {
  return routingReadScopes.getStore() ?? null;
}

function isRoutingReadScopeRequired() {
  return routingReadScopeRequirements.getStore()?.required === true;
}

export function isMutableRoutingReadPath({ fullPath, storagePaths }) {
  const resolvedPath = path.resolve(fullPath);
  const mutableRoot = path.resolve(storagePaths.mutableRoot);
  return resolvedPath === mutableRoot || resolvedPath.startsWith(withTrailingSep(mutableRoot));
}

async function assertRoutingReadFence({ fullPath, storagePaths, phase, requireScope = false }) {
  if (!isMutableRoutingReadPath({ fullPath, storagePaths })) return;
  const scope = currentRoutingReadScope();
  if (scope?.fencedAsBatch) return;
  if (!scope) {
    if (requireScope || isRoutingReadScopeRequired()) throw routingReadScopeRequiredError();
    return;
  }
  if (await hasCommitJournal(scope)) throw routingReadRaceError();
  if (scope.baselineEpoch == null) {
    if (phase !== 'pre') throw routingReadRaceError();
    scope.baselineEpoch = commitEpoch;
  }
  if (commitEpoch !== scope.baselineEpoch) throw routingReadRaceError();
}

export async function routingReadPreFence(args) {
  await assertRoutingReadFence({ ...args, phase: 'pre' });
}

export async function routingReadPostFence(args) {
  await assertRoutingReadFence({ ...args, phase: 'post' });
}

// Waits until the journaled commits running now have ended. A journal with no commit running behind it is an interrupted
// one that only a restore clears, so waiting would never end and the read is refused.
async function waitForJournaledCommitsToEnd(scope) {
  while (await hasCommitJournal(scope)) {
    if (inFlightCommits.size === 0) throw routingReadRaceError();
    await Promise.allSettled([...inFlightCommits]);
  }
}

// Runs `read` (a read of many mutable files that must agree with each other) under one fence before it and one after
// it, in place of a fence around each file. When a journaled commit ran in between, everything it read is dropped and it
// runs again from the start once the commit has ended. A scope that had already read something before the commit
// cannot be made consistent by reading this part again, so that one is refused as any raced read is. An error thrown by
// `read` is reported only when no journaled commit ran during it.
export async function runRoutingReadBatch(read) {
  if (typeof read !== 'function') throw new Error('routing read batch callback is required');
  const scope = currentRoutingReadScope();
  if (!scope) {
    if (isRoutingReadScopeRequired()) throw routingReadScopeRequiredError();
    return await read();
  }
  if (scope.fencedAsBatch) return await read();
  while (true) {
    if (!(await hasCommitJournal(scope))) {
      const epoch = commitEpoch;
      const [outcome] = await Promise.allSettled([routingReadScopes.run({ ...scope, fencedAsBatch: true }, read)]);
      const committing = await hasCommitJournal(scope);
      if (!committing && commitEpoch === epoch && (scope.baselineEpoch ?? epoch) === epoch) {
        scope.baselineEpoch = epoch;
        if (outcome.status === 'rejected') throw outcome.reason;
        return outcome.value;
      }
    }
    if (scope.baselineEpoch != null) throw routingReadRaceError();
    await waitForJournaledCommitsToEnd(scope);
  }
}

function pendingFinalizationsStateError() {
  const error = new Error('runtime_state.pending_finalizations must be an array when present');
  error.code = 'INVALID_PENDING_FINALIZATIONS';
  error.errorCode = 'invalid_pending_finalizations';
  error.statusCode = 500;
  return error;
}

function pendingFinalizationRecordError(message) {
  const error = new Error(message);
  error.code = 'INVALID_PENDING_FINALIZATIONS';
  error.errorCode = 'invalid_pending_finalizations';
  error.statusCode = 500;
  return error;
}

function readPendingFinalizationsFromState(state) {
  if (!Object.prototype.hasOwnProperty.call(state, 'pending_finalizations')) return [];
  if (!Array.isArray(state.pending_finalizations)) throw pendingFinalizationsStateError();
  return state.pending_finalizations;
}

function normalizeExistingPendingFinalizationRecord(job) {
  const conversationId = String(job?.conversation_id ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
    throw pendingFinalizationRecordError(`pending finalization conversation_id is invalid: ${job?.conversation_id}`);
  }
  const characterId = String(job?.character_id ?? '').trim();
  if (!characterId) throw pendingFinalizationRecordError('pending finalization character_id is required');
  const enqueuedAt = String(job?.enqueued_at ?? '').trim();
  if (!enqueuedAt) throw pendingFinalizationRecordError('pending finalization enqueued_at is required');
  const status = String(job?.status ?? '').trim();
  if (status !== 'pending' && status !== 'failed') {
    throw pendingFinalizationRecordError(`pending finalization status must be pending or failed: ${status}`);
  }
  const attempts = Number(job?.attempts);
  if (!Number.isInteger(attempts) || attempts < 0) {
    throw pendingFinalizationRecordError(`pending finalization attempts must be a non-negative integer: ${job?.attempts}`);
  }
  return {
    ...job,
    conversation_id: conversationId,
    character_id: characterId,
    enqueued_at: enqueuedAt,
    status,
    attempts
  };
}

export function listDrainablePendingFinalizations(state) {
  const blockedCharacters = new Set();
  const drainable = [];
  for (const job of readPendingFinalizationsFromState(state)) {
    const normalizedJob = normalizeExistingPendingFinalizationRecord(job);
    if (normalizedJob.status === 'failed') {
      blockedCharacters.add(normalizedJob.character_id);
      continue;
    }
    if (!blockedCharacters.has(normalizedJob.character_id)) drainable.push(normalizedJob);
  }
  return drainable;
}

export function selectNextPendingFinalizationForDrain(state) {
  return listDrainablePendingFinalizations(state)[0] ?? null;
}

function normalizePendingFinalizationCharacterId(characterId) {
  const normalized = String(characterId ?? '').trim();
  if (!normalized) throw pendingFinalizationRecordError('pending finalization character_id is required');
  return normalized;
}

export function selectRetryableFailedPendingFinalizationForCharacter(state, characterId) {
  const normalizedCharacterId = normalizePendingFinalizationCharacterId(characterId);
  for (const job of readPendingFinalizationsFromState(state)) {
    const normalizedJob = normalizeExistingPendingFinalizationRecord(job);
    if (normalizedJob.character_id !== normalizedCharacterId) continue;
    return normalizedJob.status === 'failed' ? normalizedJob : null;
  }
  return null;
}

function normalizePendingFinalizationJob(job) {
  const conversationId = assertValidConversationId(job?.conversation_id);
  const characterId = String(job?.character_id ?? '').trim();
  if (!characterId) throw new Error('pending finalization character_id is required');
  const enqueuedAt = String(job?.enqueued_at ?? '').trim();
  if (!enqueuedAt) throw new Error('pending finalization enqueued_at is required');
  if (Object.prototype.hasOwnProperty.call(job ?? {}, 'attempts')) {
    throw pendingFinalizationRecordError('pending finalization attempts is managed internally');
  }
  return {
    conversation_id: conversationId,
    character_id: characterId,
    enqueued_at: enqueuedAt,
    status: 'pending',
    attempts: 0
  };
}

// A hub conversation the player wrapped up (「今日はここまで」): its record carries the title as its decided destination.
export function isWrappedUpRoutingHubConversation(conversation) {
  const judgment = conversation.routing_destination_judgment;
  return judgment?.decided === true && judgment.destination_id === ROUTING_TITLE_DESTINATION_ID;
}

// Whether a hub start has to finalize the conversation the save was left on: one closed before it chose anything, or one
// wrapped up whose finalization was cut short. A departure keeps its own job.
export function isRecoverableInterruptedRoutingHubConversation({
  conversation,
  hasFinalizationMarker
}) {
  if (!conversation || typeof conversation !== 'object' || Array.isArray(conversation)) return false;
  if (!conversation.routing_hub || typeof conversation.routing_hub !== 'object' || Array.isArray(conversation.routing_hub)) return false;
  if (conversation.character_id !== ROUTING_PERSONA_CHARACTER_ID) return false;
  if (conversation.discarded_after_work_record_id) return false;
  if (hasFinalizationMarker) return false;
  if (conversation.routing_destination_judgment?.decided === true && !isWrappedUpRoutingHubConversation(conversation)) return false;
  const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
  return messages.some((message) => message?.role === 'user');
}

// Queues the job on the save as it stands. Run it inside a save section.
export async function enqueuePendingFinalization({ root, job }) {
  if (!root) throw new Error('root is required');
  const storage = createStorageApi({ root });
  const state = await storage.readJson('game_data/runtime_state.json');
  const next = enqueuePendingFinalizationInState(state, job);
  if (next === state) return state;
  await storage.writeJson('game_data/runtime_state.json', next);
  return next;
}

export function enqueuePendingFinalizationInState(state, job) {
  const pending = readPendingFinalizationsFromState(state).map((pendingJob) => normalizeExistingPendingFinalizationRecord(pendingJob));
  const normalizedJob = normalizePendingFinalizationJob(job);
  if (pending.some((pendingJob) => pendingJob.conversation_id === normalizedJob.conversation_id)) return state;
  return {
    ...state,
    pending_finalizations: [...pending, normalizedJob]
  };
}

// Queues the job for an end that can be sent again: the conversation's own failed job waits once more, its attempts kept.
// Jobs of other conversations stay as they are.
export function requeuePendingFinalizationInState(state, job) {
  const { conversation_id: conversationId } = normalizePendingFinalizationJob(job);
  const pending = readPendingFinalizationsFromState(state).map((pendingJob) => normalizeExistingPendingFinalizationRecord(pendingJob));
  if (!pending.some((pendingJob) => pendingJob.conversation_id === conversationId && pendingJob.status === 'failed')) {
    return enqueuePendingFinalizationInState(state, job);
  }
  return {
    ...state,
    pending_finalizations: pending.map((pendingJob) => (pendingJob.conversation_id === conversationId ? waitingAgain(pendingJob) : pendingJob))
  };
}

function waitingAgain(failedJob) {
  const { failed_at: _failedAt, error: _error, ...rest } = failedJob;
  return { ...rest, status: 'pending' };
}

// The state without that conversation's job; a state it is not queued on comes back as it is.
export function removePendingFinalizationInState(state, conversationId) {
  const normalizedConversationId = assertValidConversationId(conversationId);
  const pending = readPendingFinalizationsFromState(state).map((pendingJob) => normalizeExistingPendingFinalizationRecord(pendingJob));
  if (!pending.some((pendingJob) => pendingJob.conversation_id === normalizedConversationId)) return state;
  return {
    ...state,
    pending_finalizations: pending.filter((pendingJob) => pendingJob.conversation_id !== normalizedConversationId)
  };
}

function pendingFinalizationDrainError(message) {
  const error = pendingFinalizationRecordError(message);
  error.retryable = true;
  return error;
}

// Every remaining job is failed or queued behind a failed job for the same character, so the drain cannot make
// progress. The exits that drain first refuse under this error_code; the retry route is what clears it.
const PENDING_FINALIZATIONS_BLOCKED_ERROR_CODE = 'pending_finalizations_blocked';

function pendingFinalizationsBlockedError() {
  const error = new Error('pending finalizations are blocked by failed jobs');
  error.code = 'PENDING_FINALIZATIONS_BLOCKED';
  error.errorCode = PENDING_FINALIZATIONS_BLOCKED_ERROR_CODE;
  error.statusCode = 500;
  error.retryable = true;
  return error;
}

// A drain never runs a failed job, so every drain over this queue ends refused under the blocked error. An exit
// that writes its waiting state before it drains checks this first and refuses with nothing written.
export function assertNoFailedPendingFinalizations(state) {
  const pending = readPendingFinalizationsFromState(state).map((job) => normalizeExistingPendingFinalizationRecord(job));
  if (pending.some((job) => job.status === 'failed')) throw pendingFinalizationsBlockedError();
}

function pendingFinalizationErrorPayload(error) {
  return {
    message: String(error?.message ?? error),
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.errorCode ? { error_code: error.errorCode } : {}),
    ...(error?.stack ? { stack: error.stack } : {})
  };
}

function pendingFinalizationMatches(left, right) {
  return normalizeExistingPendingFinalizationRecord(left).conversation_id === right.conversation_id;
}

async function markPendingFinalizationFailed({ save, job, error }) {
  await save.commit(async () => {
    const state = await save.storage.readJson('game_data/runtime_state.json');
    const pending = readPendingFinalizationsFromState(state).map((pendingJob) => normalizeExistingPendingFinalizationRecord(pendingJob));
    if (!pending.some((pendingJob) => pendingFinalizationMatches(pendingJob, job))) return;
    await save.storage.writeJson('game_data/runtime_state.json', {
      ...state,
      pending_finalizations: pending.map((pendingJob) => (pendingFinalizationMatches(pendingJob, job)
        ? {
          ...pendingJob,
          status: 'failed',
          attempts: pendingJob.attempts + 1,
          failed_at: new Date().toISOString(),
          error: pendingFinalizationErrorPayload(error)
        }
        : pendingJob))
    });
  });
}

export function preparePendingFinalizationRetryInState(state, job) {
  const selectedJob = normalizeExistingPendingFinalizationRecord(job);
  if (selectedJob.status !== 'failed') {
    throw pendingFinalizationDrainError(`pending finalization changed before retry prepare: ${selectedJob.conversation_id}`);
  }
  const pending = readPendingFinalizationsFromState(state).map((pendingJob) => normalizeExistingPendingFinalizationRecord(pendingJob));
  let retryJob = null;
  for (const pendingJob of pending) {
    if (!pendingFinalizationMatches(pendingJob, selectedJob)) continue;
    if (pendingJob.status !== 'failed') break;
    retryJob = { ...waitingAgain(pendingJob), retry_started_at: new Date().toISOString() };
    break;
  }
  if (!retryJob) {
    throw pendingFinalizationDrainError(`pending finalization changed before retry prepare: ${selectedJob.conversation_id}`);
  }
  return { job: retryJob, state };
}

// Runs one job. Its finalization takes the job off the queue in the commit that applies it, so a job that is still
// queued afterwards was never applied.
async function drainPendingFinalizationJob({ root, job, finalizeJob }) {
  if (captureSaveForDrain === null) throw new Error('a pending finalization drain requires the save capture of conversationTurnExclusion.mjs');
  const save = captureSaveForDrain({ root });
  try {
    const finalization = await finalizeJob(job);
    const state = await save.storage.readJson('game_data/runtime_state.json');
    if (findPendingJob(state, job)) throw pendingFinalizationDrainError(`pending finalization is still queued after its finalization: ${job.conversation_id}`);
    return { job, finalization, state };
  } catch (error) {
    await markPendingFinalizationFailed({ save, job, error });
    throw error;
  }
}

function findPendingJob(state, job) {
  return readPendingFinalizationsFromState(state).find((pendingJob) => pendingFinalizationMatches(pendingJob, job)) ?? null;
}

export async function retryPendingFinalizationForCharacter({ root, characterId, finalizeJob }) {
  if (!root) throw new Error('root is required');
  if (typeof finalizeJob !== 'function') throw new Error('pending finalization retry finalizeJob is required');
  const normalizedCharacterId = normalizePendingFinalizationCharacterId(characterId);
  return await trackFinalization(() => runOutsideRoutingReadScope(async () => {
    const storage = createStorageApi({ root });
    const state = await storage.readJson('game_data/runtime_state.json');
    const retryCandidate = selectRetryableFailedPendingFinalizationForCharacter(state, normalizedCharacterId);
    if (!retryCandidate) return { retried: null, drained: [], state };
    const retried = preparePendingFinalizationRetryInState(state, retryCandidate);
    const drained = await drainPendingFinalizationJob({ root, job: retried.job, finalizeJob });
    return { retried: retried.job, drained: [drained], state: drained.state };
  }));
}

export async function drainAllPendingFinalizations({ root, finalizeJob }) {
  if (!root) throw new Error('root is required');
  if (typeof finalizeJob !== 'function') throw new Error('pending finalization drain finalizeJob is required');
  return await trackFinalization(() => runOutsideRoutingReadScope(async () => {
    const drained = [];
    while (true) {
      const storage = createStorageApi({ root });
      const state = await storage.readJson('game_data/runtime_state.json');
      const pending = readPendingFinalizationsFromState(state).map((job) => normalizeExistingPendingFinalizationRecord(job));
      if (pending.length === 0) return { drained, state };
      const job = selectNextPendingFinalizationForDrain(state);
      if (!job) throw pendingFinalizationsBlockedError();
      const drainedEntry = await drainPendingFinalizationJob({ root, job, finalizeJob });
      const nextState = drainedEntry.state;
      drained.push({ job: drainedEntry.job, finalization: drainedEntry.finalization });
      if (readPendingFinalizationsFromState(nextState).length === 0) return { drained, state: nextState };
    }
  }));
}

async function writeTextAtomic(fullPath, text) {
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  const tempPath = path.join(path.dirname(fullPath), `.${path.basename(fullPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tempPath, text, 'utf8');
    await fs.rename(tempPath, fullPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

// ----- undoing a commit -----
//
// A commit names what it writes in `undo`: files, or directories whose files it adds and removes. Their content before it
// is kept as { path, text } for a file and { path, files: { name: text } } for a directory, `path` being relative to the
// save's game_data. Where nothing was, `text` is null and `path` is the topmost directory that was missing on the way. A
// commit that fails puts them back.
//
// A journaled commit also writes that record to `finalize_staging/<slot>/<name>.json` before its first write and removes
// it after its last. Removing it is the commit point: a process that stops earlier leaves the journal, and the next entry
// to the save puts everything back, so the save holds the whole commit or none of it. While the journal stands the read
// fence refuses what is being written.

async function readTextIfExists(fullPath) {
  try {
    return await fs.readFile(fullPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// The content under `fullPath`: { text } of a file or of nothing (null), { files } of a directory.
async function readUndoContent(fullPath) {
  let names;
  try {
    names = await fs.readdir(fullPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { text: null };
    if (error?.code === 'ENOTDIR') return { text: await fs.readFile(fullPath, 'utf8') };
    throw error;
  }
  return { files: Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(fullPath, name), 'utf8')]))) };
}

function topmostMissingPath(mutableRoot, savePath) {
  const parts = savePath.split(path.sep);
  const depth = parts.findIndex((_, index) => !existsSync(path.join(mutableRoot, ...parts.slice(0, index + 1))));
  return depth === -1 ? savePath : path.join(...parts.slice(0, depth + 1));
}

async function captureUndo({ storage, undo }) {
  const { mutableRoot } = storage.paths;
  const entries = await Promise.all([...new Set(undo)].map(async (relativePath) => {
    const fullPath = storage.resolveWritePath(relativePath);
    const savePath = path.relative(mutableRoot, fullPath);
    if (!savePath || savePath.startsWith('..')) throw new Error(`a commit can only undo what is in the save: ${relativePath}`);
    const content = await readUndoContent(fullPath);
    return content.text === null ? { path: topmostMissingPath(mutableRoot, savePath), text: null } : { path: savePath, ...content };
  }));
  return [...new Map(entries.map((entry) => [entry.path, entry])).values()];
}

async function putBackEntry(fullPath, entry) {
  if (entry.files === undefined) {
    if (entry.text === null) await fs.rm(fullPath, { recursive: true, force: true });
    else if (await readTextIfExists(fullPath) !== entry.text) await writeTextAtomic(fullPath, entry.text);
    return;
  }
  await fs.mkdir(fullPath, { recursive: true });
  for (const name of await fs.readdir(fullPath)) {
    if (!Object.hasOwn(entry.files, name)) await fs.rm(path.join(fullPath, name));
  }
  for (const [name, text] of Object.entries(entry.files)) {
    const target = path.join(fullPath, name);
    if (await readTextIfExists(target) !== text) await writeTextAtomic(target, text);
  }
}

// Puts every entry back, going on past one that cannot be, and returns the errors.
async function putBack({ mutableRoot, entries }) {
  const errors = [];
  for (const entry of entries) {
    try {
      await putBackEntry(path.join(mutableRoot, entry.path), entry);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

// The slot staging directory of the save `storage` writes to, or null when it is not a save slot.
function slotStagingRootOf(storage) {
  const slotRoot = path.dirname(storage.paths.mutableRoot);
  return rootLooksLikeSlotRoot(slotRoot) ? resolveSlotFinalizeStagingRoot(slotRoot, path.basename(slotRoot)) : null;
}

// Runs `work` so that its failure leaves the `undo` paths as they were before it. What cannot be put back is reported on
// the thrown error as `undoErrors`; the rest is still put back, and a journal stays for the next entry to finish it.
// `journal` (a conversation id) makes it a journaled commit. Run it inside a save section.
export async function runUndoingOnFailure({ storage, undo, journal = null }, work) {
  const entries = await captureUndo({ storage, undo });
  const { mutableRoot } = storage.paths;
  if (journal === null) {
    try {
      return await work();
    } catch (error) {
      const undoErrors = await putBack({ mutableRoot, entries });
      if (undoErrors.length > 0) error.undoErrors = undoErrors;
      throw error;
    }
  }
  const slotStagingRoot = slotStagingRootOf(storage);
  if (slotStagingRoot === null) throw new Error(`a journaled commit requires a save slot: ${mutableRoot}`);
  const journalPath = path.join(slotStagingRoot, `${assertValidConversationId(journal)}.json`);
  return await trackIn(inFlightCommits, async () => {
    await writeTextAtomic(journalPath, JSON.stringify({ entries }));
    try {
      const result = await work();
      commitEpoch += 1;
      await fs.rm(journalPath);
      return result;
    } catch (error) {
      const undoErrors = await putBack({ mutableRoot, entries });
      commitEpoch += 1;
      if (undoErrors.length > 0) error.undoErrors = undoErrors;
      else await fs.rm(journalPath, { force: true });
      throw error;
    }
  });
}

async function restoreJournaledCommits({ slotStagingRoot, mutableRoot }) {
  const restored = [];
  for (const journalPath of await listCommitJournals(slotStagingRoot)) {
    const { entries } = JSON.parse(await fs.readFile(journalPath, 'utf8'));
    const errors = await putBack({ mutableRoot, entries });
    if (errors.length > 0) throw new AggregateError(errors, `an interrupted commit could not be put back: ${journalPath}`);
    commitEpoch += 1;
    await fs.rm(journalPath);
    restored.push(path.basename(journalPath, '.json'));
  }
  return restored;
}

// Puts back what an interrupted journaled commit of the save `storage` writes to left behind. Every commit runs this
// first, so nothing is written over a half-applied save. Run it inside a save section, where no commit is under way.
export async function restoreInterruptedCommitsOf(storage) {
  const slotStagingRoot = slotStagingRootOf(storage);
  return slotStagingRoot === null ? [] : await restoreJournaledCommits({ slotStagingRoot, mutableRoot: storage.paths.mutableRoot });
}

// The same for a slot of the play area, the active one unless `slotId` names another. Returns the conversation ids.
export async function restoreInterruptedCommits({ root, slotId = null }) {
  const { playRoot, slotId: resolvedSlotId } = await resolvePlayContext(root, slotId);
  return await restoreJournaledCommits({
    slotStagingRoot: resolveSlotFinalizeStagingRoot(playRoot, resolvedSlotId),
    mutableRoot: path.join(playRoot, 'slots', resolvedSlotId, 'game_data')
  });
}
