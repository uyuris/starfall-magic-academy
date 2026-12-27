import { prepareDungeonRun, commitEnteredRun, dungeonRunView, dungeonAction, dungeonConversationAwaitingFinalize, dungeonFinalizeRun, getDungeonView, loadDungeonRun, loadStoredRunState, loadFloor6EntryUnlocked, assertDungeonStartFloorAllowed } from '../dungeon/dungeonEngine.mjs';
import { evaluateDungeonLlmAvailability } from '../dungeon/dungeonAvailability.mjs';
import { floorObservation } from '../dungeon/dungeonObservedFacts.mjs';
import { loadRunConsumables } from '../dungeon/combatConsumables.mjs';
import { isLlmBusy } from '../llm/llmActivity.mjs';
import { assertConversationIdIsNew, companionPostTurnStatePolicy, runDungeonCompanionCallout } from '../llm/conversationPipeline.mjs';
import { storageJudgingRuntimeState } from '../dungeonExploration.mjs';
import { latestAppliedRoutingWeekProgression } from '../graduationEnding.mjs';
import { isInFlightArenaTournament } from '../saveLoad.mjs';
import { DUNGEON_SOURCE_TYPE } from '../routingMetaContext.mjs';
import { selectCompanion, companionDescriptor, dungeonEnterCompanionEvent } from '../dungeon/dungeonCompanion.mjs';
import { listSelectableCharacters, ensureSelectableCharacterStorage } from '../characterCatalog.mjs';
import { isHomunculusIdFormat } from '../companionRoster.mjs';
import { resolveActiveHomunculusActor } from '../buddyResolution.mjs';
import { createStorageApi } from '../storage.mjs';
import { assertRoutingPlayMode, ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { streamConversationTurnSse, serializeStreamError } from './conversationStreamingApi.mjs';
import { assertNoConversationOpening, captureSave, runExclusiveConversationOpening, runExclusiveConversationWork } from './conversationTurnExclusion.mjs';
import { assertConversationPosition, conversationAheadError, requestedConversationPosition } from './conversationLifecycleApi.mjs';
import { requestInputError } from './httpHelpers.mjs';
import { ensureLmStudioConversationConfig } from './lmStudioSettingsApi.mjs';
import { assertRecognizedRoutingProvider } from './routingProvider.mjs';

const ROUTES = new Set([
  'GET /api/dungeon/state',
  'GET /api/dungeon/availability',
  'GET /api/dungeon/entry-consumables',
  'POST /api/dungeon/enter',
  'POST /api/dungeon/action',
  'POST /api/dungeon/finalize',
  'POST /api/dungeon/companion/talk',
  'POST /api/dungeon/companion/callout',
  'POST /api/dungeon/companion/talk/stream'
]);

// Every file an action or a finalize writes: a used consumable, a fallen boss's milestone, and what a run end banks.
const RUN_FILES = [
  'game_data/runtime/player_parameters.json',
  'game_data/player_inventory.json',
  'game_data/player_equipment.json',
  'game_data/runtime_state.json'
];

const ACTION_TYPES = ['move', 'cast', 'heal_spell', 'pierce_spell', 'evasion_spell', 'use_item', 'use_consumable', 'wait', 'descend', 'retreat'];
const MOVE_DIRECTIONS = ['up', 'down', 'left', 'right'];

// The part of an action the request alone decides. What depends on the run (its target, its mana, its item) is the
// engine's action_error.
function requiredDungeonAction(body) {
  const action = body.action;
  if (!ACTION_TYPES.includes(action?.type)) {
    throw requestInputError(`dungeon action.type must be one of ${ACTION_TYPES.join('/')}: ${JSON.stringify(action?.type)}`, 'invalid_action_type');
  }
  if (action.type === 'move' && !MOVE_DIRECTIONS.includes(action.direction)) {
    throw requestInputError(`dungeon action.direction must be one of ${MOVE_DIRECTIONS.join('/')}: ${JSON.stringify(action.direction)}`, 'invalid_direction');
  }
  return action;
}

function assertEnterOptions(body) {
  if (body.seed !== undefined && !Number.isSafeInteger(body.seed)) {
    throw requestInputError(`seed must be an integer: ${JSON.stringify(body.seed)}`, 'invalid_seed');
  }
  if (body.with_companion !== undefined && typeof body.with_companion !== 'boolean') {
    throw requestInputError(`with_companion must be a boolean: ${JSON.stringify(body.with_companion)}`, 'invalid_with_companion');
  }
}

// Whether the save stands before the dungeon: this week's departure is the dungeon's and no arena tournament is being
// fought. The departure is the last progression record, so that record alone is read.
function standsBeforeDungeon(state) {
  const departure = latestAppliedRoutingWeekProgression({ routing_week_progressions: (state.routing_week_progressions ?? []).slice(-1) });
  return departure?.destination_id === 'dungeon' && departure.elapsed_weeks === state.elapsed_weeks && !isInFlightArenaTournament(state);
}

function assertPlayerInput(body) {
  if (typeof body.player_input !== 'string' || !body.player_input.trim()) {
    throw requestInputError('player_input must be a non-empty string', 'player_input_required');
  }
}

export function canHandleDungeonApiRoute(method, pathname) {
  return ROUTES.has(`${method} ${pathname}`);
}

async function isLmStudioConfigured(context) {
  try {
    await ensureLmStudioConversationConfig(context);
    return true;
  } catch (error) {
    if (error?.errorCode === 'LMSTUDIO_CONFIG_REQUIRED' || error?.errorCode === 'GEMINI_CONFIG_REQUIRED') {
      return false;
    }
    throw error;
  }
}

function companionConversationId(runSeed) {
  return `conv_dungeon_dr_${runSeed}`;
}

function dungeonSceneLocationName(floor) {
  return `ダンジョン 第${floor}層`;
}

// Scene context for the companion's opening at dungeon entry: a buddy walked in together with
// the hero, anyone else was met inside, and the run starts together on the floor as it is
// physically observed. source_type
// marks this as a dungeon record so the conversation record stamps the dungeon
// 舞台 (location_name / visible_situation) instead of the residual field location.
function dungeonEncounterSceneContext(floor, companion) {
  const start = companion.entered_as_buddy
    ? '主人公と連れ立ってダンジョンへ入り、一緒に探索を始めたところである。'
    : '探索の途中で主人公と出会い、ここから一緒に探索することになった。';
  return {
    source_type: DUNGEON_SOURCE_TYPE,
    location_name: dungeonSceneLocationName(floor),
    visible_situation: `ダンジョンの第${floor}層。${start}${floorObservation(floor)}`
  };
}

// Scene context for an ongoing companion turn: the dungeon floor being explored
// together, instead of the academy field location the player came from. source_type
// marks this as a dungeon record so each turn stamps the current floor's 舞台.
function dungeonExplorationSceneContext(floor) {
  return {
    source_type: DUNGEON_SOURCE_TYPE,
    location_name: dungeonSceneLocationName(floor),
    visible_situation: `ダンジョンの第${floor}層を主人公と一緒に探索している。${floorObservation(floor)}`
  };
}

function randomSeed() {
  return Math.floor(Math.random() * 2147483646) + 1;
}

// Decides whether the LLM-backed companion mode is available right now, by an
// explicit check: LM Studio configured AND no background finalization in flight.
async function currentAvailability(context) {
  return evaluateDungeonLlmAvailability({
    lmStudioConfigured: await isLmStudioConfigured(context),
    busy: isLlmBusy()
  });
}

export async function handleDungeonApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  openSse,
  sendSseEvent,
  resolveRuntimeProviders,
  runConversationOpening,
  runConversationTurn,
  runConversationFinalization,
  activePlayMode
}) {
  assertRoutingPlayMode(activePlayMode, 'the dungeon');
  const root = context.activeRoot ?? context.root;
  const save = captureSave({ root });

  // The entrance reads this: the companion-mode decision plus whether this save may start on floor 6.
  if (req.method === 'GET' && url.pathname === '/api/dungeon/availability') {
    return sendJson(res, { ...(await currentAvailability(context)), floor6_entry_unlocked: await loadFloor6EntryUnlocked({ root }) });
  }

  // The consumables the next run would carry in (the same list the run view shows once entered), read for the
  // pre-entry kit. Read-only: it writes nothing and rolls nothing.
  if (req.method === 'GET' && url.pathname === '/api/dungeon/entry-consumables') {
    return sendJson(res, { consumables: await loadRunConsumables(root) });
  }

  if (req.method === 'GET' && url.pathname === '/api/dungeon/state') {
    const view = await save.commit(() => getDungeonView({ root, storage: save.storage }));
    // Only this read, made when the screen returns to the board, carries the companion's talk so far; the action and
    // talk responses do not.
    return sendJson(res, view.run_id ? { ...view, companion_talk: await loadCompanionTalk(root, view.companion) } : view);
  }

  if (req.method === 'POST' && url.pathname === '/api/dungeon/enter') {
    const openingSave = save.forConversationOpening();
    const body = await readBody(req);
    // The request is checked before the stream opens, so a bad value (400 invalid_start_floor) or a floor-6 start the
    // save has not unlocked (403 floor6_entry_locked) is a plain HTTP error and no run or companion opening begins.
    assertEnterOptions(body);
    const requestedProvider = assertRecognizedRoutingProvider(body.provider);
    const startFloor = await assertDungeonStartFloorAllowed({ root, startFloor: body.start_floor });
    const runSeed = body.seed ?? randomSeed();
    return await runExclusiveConversationOpening({ save: openingSave, name: 'dungeon-enter', conversationId: companionConversationId(runSeed) }, async ({ opened }) => {
      const entryState = await openingSave.commit(() => loadStoredRunState(openingSave.storage));
      const existing = entryState.dungeon_run ?? null;
      if (existing?.status !== 'active' && !standsBeforeDungeon(entryState)) {
        const error = new Error('the save does not stand before the dungeon this week');
        error.statusCode = 409;
        error.errorCode = 'DUNGEON_ENTRY_NOT_THIS_WEEK';
        throw error;
      }
      // The save may move on while the first line is generated, so the section that saves the run judges the state it reads
      // again, before it writes anything.
      const entrySave = {
        ...openingSave,
        storage: storageJudgingRuntimeState(openingSave.storage, (state) => {
          if (!standsBeforeDungeon(state)) throw openingSave.supersededError('the save moved on while the dungeon was being entered');
        })
      };
      // A run entered with a companion writes the conversation its seed names. The board of an active run is answered below.
      if (existing?.status !== 'active' && body.with_companion !== false) {
        await assertConversationIdIsNew({ storage: openingSave.storage, conversationId: companionConversationId(runSeed) });
      }
      openSse(res);
      try {
        sendSseEvent(res, 'status', { phase: 'entering' });
        if (existing && existing.status === 'active') {
          // Fail fast (as an SSE error) without rolling a companion / opening a chat.
          sendSseEvent(res, 'error', { error: 'a dungeon run is already active', error_code: 'active' });
        } else {
          const availability = await currentAvailability(context);
          const wantCompanion = body.with_companion !== false;
          let selected = null;
          let conversationId = null;
          let companionFaceUrl = null;
          let enteredAsBuddy = false;
          if (availability.available && wantCompanion) {
            const { storage } = openingSave;
            const state = await storage.readJson('game_data/runtime_state.json');
            const buddyId = state.current_buddy_character_id ?? null;
            enteredAsBuddy = buddyId !== null;
            if (buddyId && isHomunculusIdFormat(buddyId)) {
              // The buddy is a homunculus: it IS the companion (fixed, no roll). Resolve its active actor
              // (display name + face + C-12 normalized parameters); a non-active buddy id throws — surfaced as
              // an SSE error, never a silent drop to a random selectable companion.
              const actor = await resolveActiveHomunculusActor({ storage, homunculusId: buddyId });
              selected = { character_id: actor.homunculus_id, display_name: actor.display_name, parameters: actor.parameters };
              companionFaceUrl = actor.face_url;
              conversationId = companionConversationId(runSeed);
            } else {
              const characters = await listSelectableCharacters({ root, authoringRoot: context.root });
              selected = selectCompanion({ characters, currentBuddyCharacterId: buddyId, seed: runSeed });
              if (selected) conversationId = companionConversationId(runSeed);
            }
          }
          // faceUrl is threaded only for a homunculus companion; a selectable companion keeps the exact
          // prior descriptor (no face_url), so the persisted run.companion stays byte-identical.
          const companion = selected ? companionDescriptor(selected, conversationId, { enteredAsBuddy, faceUrl: companionFaceUrl }) : null;
          // Build the run WITHOUT persisting it yet, so the board can render the moment
          // the opening starts streaming; if the opening fails, no run is committed.
          const prepareRun = async () => {
            const run = await prepareDungeonRun({ root, seed: runSeed, companion, startFloor });
            const enterView = await dungeonRunView(run, { availability, root });
            sendSseEvent(res, 'dungeon_enter', {
              view: enterView,
              availability,
              // Identity + (for a homunculus) the face_url + C-12 parameters marker fields, so the frontend can
              // render the companion detail popup from the enter event alone; the same projection the run view
              // uses (dungeonEnterCompanionEvent), byte-identical to before for a selectable companion.
              companion: dungeonEnterCompanionEvent(run.companion)
            });
            return run;
          };
          if (selected) {
            const run = await prepareRun();
            // Mirror the interaction flow: ensure a selectable companion's mutable storage exists. A
            // homunculus companion's actor directory was already seeded at synthesis, so it is skipped here.
            if (!isHomunculusIdFormat(selected.character_id)) {
              await openingSave.commit(() => ensureSelectableCharacterStorage({ root, authoringRoot: context.root, characterId: selected.character_id }));
            }
            const providers = await resolveRuntimeProviders({
              requestedProvider,
              context,
              onChatDelta: (delta) => sendSseEvent(res, 'assistant_delta', { delta })
            });
            // The opening is a real LLM call, streamed token by token. A failure throws
            // (surfaced as an SSE error) and the run is NOT committed — never a silent
            // drop to solo. The entry scene frames the floor the run starts on.
            const opening = await runConversationOpening({
              root,
              save: entrySave,
              id: conversationId,
              characterId: selected.character_id,
              now: new Date().toISOString(),
              dungeonSceneContext: dungeonEncounterSceneContext(run.floor, companion),
              onAssistantComplete: ({ content }) => sendSseEvent(res, 'assistant_complete', { content }),
              withinCommit: () => commitEnteredRun({ root, storage: openingSave.storage, run }),
              ...providers
            });
            opened();
            sendSseEvent(res, 'result', { conversation: opening.conversation });
          } else {
            // Solo / LLM unavailable: no opening to stream — the run is built from the save and written onto it in one
            // save section.
            await entrySave.commit(async () => commitEnteredRun({ root, storage: entrySave.storage, run: await prepareRun() }));
            sendSseEvent(res, 'result', { conversation: null });
          }
        }
      } catch (error) {
        sendSseEvent(res, 'error', serializeStreamError(error));
      } finally {
        res.end();
      }
      return true;
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/dungeon/action') {
    const action = requiredDungeonAction(await readBody(req));
    // A companion run end returns a preview and defers its finalize; a solo run end
    // commits synchronously. The deferred finalize lands via /api/dungeon/finalize.
    const result = await save.commit(() => dungeonAction({ root, storage: save.storage, action, postDungeonScreen: ROUTING_HUB_SCREEN }), { undo: RUN_FILES });
    return sendJson(res, result);
  }

  if (req.method === 'POST' && url.pathname === '/api/dungeon/finalize') {
    const requestedProvider = assertRecognizedRoutingProvider((await readBody(req)).provider);
    // Deferred companion finalize -> bank -> clear for a run held by a prior ended
    // action. runConversationFinalization wraps the work in beginLlmActivity, so the
    // busy gate rejects new LLM requests while this runs. The bank is settled in the commit that applies the
    // conversation's finalization, on the save as it stands after the model has answered, so a failure on either
    // side leaves the run awaiting its finalize. A run whose conversation is already finalized is banked alone.
    const finalizeRun = async () => {
      const now = new Date().toISOString();
      const bank = () => dungeonFinalizeRun({ root, storage: save.storage, postDungeonScreen: ROUTING_HUB_SCREEN, now });
      const awaiting = await save.commit(() => dungeonConversationAwaitingFinalize({ storage: save.storage }));
      if (!awaiting) return sendJson(res, await save.commit(bank, { undo: RUN_FILES }));
      const providers = await resolveRuntimeProviders({ requestedProvider, context });
      let banked = null;
      await runConversationFinalization({
        root,
        ...awaiting,
        providers,
        leaveInteraction: true,
        settlement: { undo: RUN_FILES, run: async () => { banked = await bank(); } }
      });
      return sendJson(res, banked);
    };
    // The whole run end — finalization, rewards, clearing the run — holds the companion conversation. Without a
    // companion there is no run awaiting this route, and the engine refuses it.
    const conversationId = (await loadStoredRun(save))?.companion?.conversation_id;
    return conversationId
      ? await runExclusiveConversationWork({ root, conversationId }, finalizeRun)
      : await finalizeRun();
  }

  if (req.method === 'POST' && url.pathname === '/api/dungeon/companion/talk') {
    const body = await readBody(req);
    assertPlayerInput(body);
    const expectedMessageCount = requestedConversationPosition(body);
    const requestedProvider = assertRecognizedRoutingProvider(body.provider);
    const run = await loadCompanionRun(save);
    return await runExclusiveConversationWork({ root, conversationId: run.companion.conversation_id }, async () => {
      await assertCompanionTurnContinues({ save, companion: run.companion, expectedMessageCount });
      const providers = await resolveRuntimeProviders({ requestedProvider, context });
      const result = await runConversationTurn({
        root,
        id: run.companion.conversation_id,
        characterId: run.companion.character_id,
        playerInput: body.player_input,
        now: new Date().toISOString(),
        ...providers,
        dungeonSceneContext: dungeonExplorationSceneContext(run.floor),
        postTurnStatePolicy: companionPostTurnStatePolicy
      });
      return sendJson(res, { conversation: result.conversation, state: result.state });
    });
  }

  // The companion's unprompted line at a milestone the last action fired (`milestone_callout.key`). The frontend calls
  // it in the background without blocking the board; it holds the companion conversation like a talk turn does, so it
  // never interleaves with one (a held conversation answers 409).
  if (req.method === 'POST' && url.pathname === '/api/dungeon/companion/callout') {
    const body = await readBody(req);
    const requestedProvider = assertRecognizedRoutingProvider(body.provider);
    const run = await loadCompanionRun(save);
    return await runExclusiveConversationWork({ root, conversationId: run.companion.conversation_id }, async () => {
      const providers = await resolveRuntimeProviders({ requestedProvider, context });
      const result = await runDungeonCompanionCallout({
        root,
        id: run.companion.conversation_id,
        characterId: run.companion.character_id,
        milestone: body.milestone,
        now: new Date().toISOString(),
        ...providers,
        dungeonSceneContext: dungeonExplorationSceneContext(run.floor)
      });
      return sendJson(res, { conversation: result.conversation });
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/dungeon/companion/talk/stream') {
    const body = await readBody(req);
    assertPlayerInput(body);
    const expectedMessageCount = requestedConversationPosition(body);
    assertRecognizedRoutingProvider(body.provider);
    // The companion conversation is resolved before the stream opens: the turn holds it from acceptance.
    const run = await loadCompanionRun(save);
    return await runExclusiveConversationWork({ root, conversationId: run.companion.conversation_id }, async () => {
      await assertCompanionTurnContinues({ save, companion: run.companion, expectedMessageCount });
      openSse(res);
      await streamConversationTurnSse({
        res,
        root,
        context,
        body,
        resolveConversationId: async () => run.companion.conversation_id,
        resolveCharacterId: async () => run.companion.character_id,
        resolveDungeonSceneContext: async () => dungeonExplorationSceneContext(run.floor),
        postTurnStatePolicy: companionPostTurnStatePolicy,
        resolveRuntimeProviders,
        runConversationTurn,
        sendSseEvent
      });
      return true;
    });
  }

  return sendJson(res, { error: 'not found' }, 404);
}

// The utterances the talk column shows, from the run companion's conversation record in record order: the player's lines
// and the companion's lines (with their expressions), never a system record. [] for a run without a companion. A record
// that is missing or is not this companion's dungeon conversation throws, so it never passes for an empty column.
async function loadCompanionTalk(root, companion) {
  if (!companion) return [];
  const conversation = await createStorageApi({ root }).readJsonIfExists(`game_data/logs/conversations/${companion.conversation_id}.json`);
  if (
    !conversation
    || conversation.character_id !== companion.character_id
    || conversation.source_type !== DUNGEON_SOURCE_TYPE
    || !Array.isArray(conversation.messages)
  ) {
    throw new Error(`dungeon companion conversation ${companion.conversation_id} is missing or is not this companion's dungeon conversation`);
  }
  return conversation.messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map(({ role, content, expression, face_emotion_variant_id, end_expression, end_face_emotion_variant_id }) => (
      { role, content, expression, face_emotion_variant_id, end_expression, end_face_emotion_variant_id }
    ));
}

// The run on the save the request was accepted on. Reading it may set the companion's place right (dungeonEngine.mjs
// loadStoredRunState), so it is a save section of its own.
async function loadStoredRun(save) {
  return await save.commit(() => loadDungeonRun({ root: save.root, storage: save.storage }));
}

async function loadCompanionRun(save) {
  const run = await loadStoredRun(save);
  if (!run?.companion?.conversation_id) {
    // The companion is on the way in: the run is saved once its first line is.
    assertNoConversationOpening({ root: save.root });
    throw noCompanionError('no_companion');
  }
  return run;
}

function noCompanionError(message) {
  const error = new Error(message);
  error.errorCode = 'no_companion';
  error.statusCode = 409;
  return error;
}

// Refuses a talk whose companion conversation is not there to go on with: no record, another actor's, or not a
// dungeon conversation. One that has ended, or a talk sent from another position than the record's, is refused as every
// turn is.
async function assertCompanionTurnContinues({ save, companion, expectedMessageCount }) {
  const conversation = await save.storage.readJsonIfExists(`game_data/logs/conversations/${companion.conversation_id}.json`);
  if (
    conversation?.character_id === companion.character_id
    && conversation.source_type === DUNGEON_SOURCE_TYPE
  ) {
    if (conversation.discarded_after_work_record_id) {
      throw conversationAheadError(`the conversation has already ended: ${companion.conversation_id}`);
    }
    assertConversationPosition({ conversation, expectedMessageCount });
    return;
  }
  throw noCompanionError(`dungeon companion conversation ${companion.conversation_id} is not in progress`);
}
