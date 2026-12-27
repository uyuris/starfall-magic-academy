import { assertConversationIdIsNew, startInteractionSession } from '../llm/conversationPipeline.mjs';
import { startEventFlagInteraction } from '../eventFlags.mjs';
import { buildRoutingHubContextSnapshot } from '../routingHubContextSnapshot.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from '../routingPersona.mjs';
import { isRoutingOpeningEventPending, ROUTING_OPENING_EVENT_FLAG_ID } from '../routingOpeningEvent.mjs';
import { buildRoutingPersonaVisualSummary } from '../routingPersonaVisual.mjs';
import {
  isInFlightGraduationPhase2,
  latestAppliedRoutingWeekProgression,
  readRoutingGraduationGuide,
  revertPreEntryRoutingWeek,
  selectGraduationEndingCharacterIds,
  GRADUATION_ENDING_WEEK,
  GRADUATION_GUIDE_CANDIDATE_LIMIT,
  ROUTING_GRADUATION_GUIDE_STATE_KEY
} from '../graduationEnding.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import { resolvePlayRoot } from '../playSession.mjs';
import { openStartedConversation } from '../routingUnstartedWeek.mjs';
import { routingDestinations, validateRoutingDestinations } from '../routingDestinations.mjs';
import { resolveRoutingDestinationDispatch } from '../routingDispatch.mjs';
import {
  drainAllPendingFinalizations,
  enqueuePendingFinalization,
  isRecoverableInterruptedRoutingHubConversation,
  runOutsideRoutingReadScope,
  runRoutingReadScopeIfActive
} from '../routingFinalizeQueue.mjs';
import { captureSave, releaseLeftGenerations, runAfterConversationWork, runExclusiveConversationWork } from './conversationTurnExclusion.mjs';

const ROUTING_HUB_START_ROUTE = 'POST /api/routing/hub/start';
const ROUTING_PRE_ENTRY_RETURN_ROUTE = 'POST /api/routing/pre-entry/return';
const ROUTING_HUB_ROUTES = new Set([
  ROUTING_HUB_START_ROUTE,
  ROUTING_PRE_ENTRY_RETURN_ROUTE
]);
const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;

function statusError(message, statusCode, { errorCode = null } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) error.errorCode = errorCode;
  return error;
}

function assertValidConversationIdForApi(value, fieldName = 'id') {
  if (value == null || value === '') return null;
  const normalized = String(value).trim();
  if (CONVERSATION_ID_PATTERN.test(normalized)) return normalized;
  throw statusError(`invalid ${fieldName}: ${value}`, 400, { errorCode: 'invalid_conversation_id' });
}

// Every hub start answers with the destination catalog's ids and names (routing_destinations): the hub names the
// destinations in the guide's words and on its failure notice from this one list. The 案内人's graduation re-entry
// opens the hub without a hub start and carries the same list. A destination without a label is a catalog/config
// mismatch, which the catalog's own validation stops here, naming its id (`routing destination.label is required: <id>`).
export function routingDestinationNames() {
  return validateRoutingDestinations(routingDestinations).map(({ id, label }) => ({ id, label }));
}

// A hub start that returns from a destination the player reached without a dispatch (the dev ?initialScreen entry,
// the reload resume) names that destination's screen as failed_arrival_screen; the response names the destination by
// id, and the client reads its name from routing_destinations. A screen no destination dispatches to is a client bug
// (400).
function resolveFailedArrival(failedArrivalScreen, destinations) {
  if (failedArrivalScreen === undefined) return null;
  if (typeof failedArrivalScreen !== 'string' || failedArrivalScreen === '') {
    throw statusError(`invalid failed_arrival_screen: ${JSON.stringify(failedArrivalScreen)}`, 400);
  }
  const destination = destinations.find(({ id }) => resolveRoutingDestinationDispatch(id).next_screen === failedArrivalScreen);
  if (!destination) throw statusError(`failed_arrival_screen is not a routing destination screen: ${failedArrivalScreen}`, 400);
  return { destination_id: destination.id };
}

export function isRoutingHubStartRoute(method, pathname) {
  return `${method} ${pathname}` === ROUTING_HUB_START_ROUTE;
}

export function canHandleRoutingHubRoute(method, pathname) {
  return ROUTING_HUB_ROUTES.has(`${method} ${pathname}`);
}

export async function handleRoutingHubApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  resolveRuntimeProviders,
  runConversationOpening,
  runConversationFinalization,
  activePlayMode,
  runOnActiveSave
}) {
  const routeKey = `${req.method} ${url.pathname}`;
  if (!ROUTING_HUB_ROUTES.has(routeKey)) return false;

  if (routeKey === ROUTING_PRE_ENTRY_RETURN_ROUTE) {
    if (!context.activeRoot) {
      throw statusError('pre-entry return requires an active save slot. Start a new game or load a valid save slot.', 409, { errorCode: 'NO_ACTIVE_SLOT' });
    }
    if (!activePlayMode || typeof activePlayMode !== 'object') throw new Error('activePlayMode is required');
    if (activePlayMode.mode !== 'routing') {
      throw statusError('pre-entry return requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
    }
    const returnRoot = context.activeRoot;
    const save = captureSave({ root: returnRoot });
    await readBody(req);
    // While the send-off that made this departure is still post-processing, its last write carries the spent week: the
    // return is refused (409 CONVERSATION_POST_PROCESSING) until that hub conversation is released.
    const departure = latestAppliedRoutingWeekProgression(await save.commit(() => save.storage.readJson('game_data/runtime_state.json')));
    const returnWeek = () => save.commit(() => revertPreEntryRoutingWeek({ root: returnRoot }));
    const result = departure === null
      ? await returnWeek()
      : await runExclusiveConversationWork({ root: returnRoot, conversationId: departure.conversation_id }, returnWeek);
    releaseLeftGenerations({ playRoot: returnRoot });
    sendJson(res, result);
    return true;
  }

  if (typeof resolveRuntimeProviders !== 'function') throw new Error('resolveRuntimeProviders is required');
  if (typeof runConversationOpening !== 'function') throw new Error('runConversationOpening is required');
  if (typeof runConversationFinalization !== 'function') throw new Error('runConversationFinalization is required');
  if (typeof runOnActiveSave !== 'function') throw new Error('runOnActiveSave is required');

  const body = await readBody(req);
  // The start waits for the conversations still at work and holds the play area until its first line is in: a load that
  // comes meanwhile waits for it. The active save may have changed during the wait, so everything about it — its play
  // mode and persona variant, its interrupted finalizations, the read scope, its state — is read after the wait.
  await runAfterConversationWork({ playRoot: resolvePlayRoot(context.root) }, () => runOnActiveSave((activePlayMode) => startRoutingHub({
    res,
    context,
    sendJson,
    resolveRuntimeProviders,
    runConversationOpening,
    runConversationFinalization,
    activePlayMode,
    body
  })));
  return true;
}

async function startRoutingHub({
  res,
  context,
  sendJson,
  resolveRuntimeProviders,
  runConversationOpening,
  runConversationFinalization,
  activePlayMode,
  body
}) {
  if (activePlayMode.mode !== 'routing') {
    throw statusError('routing hub start requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
  }
  const conversationId = assertValidConversationIdForApi(body.id, 'id');
  const destinationNames = routingDestinationNames();
  const failedArrival = resolveFailedArrival(body.failed_arrival_screen, destinationNames);
  const root = context.activeRoot ?? context.root;
  const save = captureSave({ root });
  const { storage } = save;
  const stateBeforeStart = await storage.readJson('game_data/runtime_state.json');
  assertNoDungeonExploration(stateBeforeStart);
  // An in-flight graduation phase 2 (ending) conversation must never be overwritten by a hub greeting: the
  // hub start would replace the pending ending context and active conversation with a fresh hub conversation,
  // restarting the graduation flow. The normal frontend flow re-enters phase 2 through the load/slots entry
  // contract and never reaches here; this guard structurally closes the overwrite path fail-fast.
  if (isInFlightGraduationPhase2(stateBeforeStart)) {
    throw statusError(
      'routing hub start is not allowed during an in-flight graduation phase 2 conversation',
      409,
      { errorCode: 'GRADUATION_PHASE2_IN_FLIGHT' }
    );
  }
  if (conversationId !== null) await assertConversationIdIsNew({ storage, conversationId });
  let resolvedProviders = null;
  const resolveProvidersOnce = async () => {
    resolvedProviders ??= await resolveRuntimeProviders({ context });
    return resolvedProviders;
  };
  // Recover an interrupted routing hub conversation before replacing last_conversation_id: when a window
  // reloads or a second window loads the same slot without clicking 「今日はここまで」, the prior hub
  // conversation still sits at last_conversation_id with user utterances and no finalization marker.
  // Enqueue durably and drain the queue so memory/work-records/name updates land before building the new
  // hub's context snapshot and opening.
  let recoveredInterruptedHub = false;
  const previousConversationId = assertValidConversationIdForApi(stateBeforeStart.last_conversation_id, 'last_conversation_id');
  if (previousConversationId) {
    const previousConversation = await storage.readJsonIfExists(`game_data/logs/conversations/${previousConversationId}.json`);
    const hasFinalizationMarker = previousConversation
      ? (await storage.readJsonIfExists(`game_data/logs/finalization/${previousConversationId}.json`)) !== null
      : false;
    if (isRecoverableInterruptedRoutingHubConversation({ conversation: previousConversation, hasFinalizationMarker })) {
      await runOutsideRoutingReadScope(async () => {
        await enqueuePendingFinalization({
          root,
          job: {
            conversation_id: previousConversationId,
            character_id: previousConversation.character_id,
            enqueued_at: new Date().toISOString()
          }
        });
        await drainAllPendingFinalizations({
          root,
          finalizeJob: async (job) => {
            const drainProviders = await resolveProvidersOnce();
            return await runConversationFinalization({
              root,
              conversationId: job.conversation_id,
              characterId: job.character_id,
              providers: drainProviders
            });
          }
        });
      });
      recoveredInterruptedHub = true;
    }
  }
  const startNewHubSession = async () => {
    const stateForStart = recoveredInterruptedHub
      ? await storage.readJson('game_data/runtime_state.json')
      : stateBeforeStart;
    const routingHubContext = await buildRoutingHubContextSnapshot({
      root,
      authoringRoot: context.root,
      state: stateForStart,
      personaVariant: activePlayMode.routing_persona_variant
    });
    const providers = await resolveProvidersOnce();
    // First hub greeting of a routing new game: start the opening event through the shared event
    // mechanism so its opening_context is injected as this actor's event context. keepCurrentLocation
    // holds the routing meta-surface (the hub is not a field location, so the opening must not move
    // current_location_id). Any later visit finds the event completed (complete_when_started) and takes
    // the normal startInteractionSession path, which is byte-identical to the pre-event hub greeting.
    let stateAtStart = null;
    const readStateAtStart = async () => {
      stateAtStart = await storage.readJson('game_data/runtime_state.json');
      assertNoDungeonExploration(stateAtStart);
    };
    const { state: startedState } = isRoutingOpeningEventPending(stateForStart)
      ? await save.commit(async () => {
          await readStateAtStart();
          return await startEventFlagInteraction({ root, flagId: ROUTING_OPENING_EVENT_FLAG_ID, keepCurrentLocation: true });
        })
      : await startInteractionSession({ root, save, characterId: ROUTING_PERSONA_CHARACTER_ID, withinCommit: readStateAtStart });
    // A hub that got no greeting has not begun: the save goes back to the conversation it stood on, which is what tells
    // an academy map week that was used from one that never started.
    const result = await openStartedConversation({
      save,
      before: stateAtStart,
      after: startedState,
      open: () => runConversationOpening({
        root,
        id: conversationId,
        characterId: ROUTING_PERSONA_CHARACTER_ID,
        now: new Date().toISOString(),
        routingHubContext,
        ...providers
      })
    });
    // Graduation guide: the routing graduation guide is created here, at hub start, when the displayed graduation
    // week (elapsed_weeks GRADUATION_ENDING_WEEK - 1) begins. Its presence makes every continuation turn of this hub
    // conversation run the guide (top-N partner selection) instead of routing destination selection; the opening
    // above meets the player on the day of graduation by the week alone, with no guide context. elapsed_weeks stays at
    // GRADUATION_ENDING_WEEK - 1 through the guide — the ending conversation is what advances it. Idempotent: a re-start with the guide already present
    // does not re-select or overwrite it. This runs after the opening writes so those writes cannot clobber it. An
    // in-flight ending (guarded above) never reaches here; a degenerate empty roster creates no guide.
    await save.commit(async () => {
      const stateAfterOpening = await storage.readJson('game_data/runtime_state.json');
      if (
        stateAfterOpening.elapsed_weeks >= GRADUATION_ENDING_WEEK - 1
        && stateAfterOpening.ending_started !== true
        && stateAfterOpening.ending_completed !== true
        && readRoutingGraduationGuide(stateAfterOpening) === null
      ) {
        const candidateCharacterIds = await selectGraduationEndingCharacterIds(root, { limit: GRADUATION_GUIDE_CANDIDATE_LIMIT });
        if (candidateCharacterIds.length > 0) {
          await storage.writeJson('game_data/runtime_state.json', {
            ...stateAfterOpening,
            [ROUTING_GRADUATION_GUIDE_STATE_KEY]: {
              candidate_character_ids: candidateCharacterIds,
              started_at: new Date().toISOString()
            }
          });
        }
      }
    });
    // Expose the routing persona's non-selectable actor visual summary so the frontend can render ルミ's
    // own face / standee / speaker icon instead of falling back to the selectable roster. The visual set
    // follows the session's effective variant (server authoritative: the same routing_persona_variant that
    // drove the context snapshot above), so switching variant switches every routing display surface.
    const routingPersonaVisual = await buildRoutingPersonaVisualSummary({
      root,
      personaVariant: activePlayMode.routing_persona_variant
    });
    return { result, routingPersonaVisual };
  };
  const { result, routingPersonaVisual } = recoveredInterruptedHub
    ? await runRoutingReadScopeIfActive({ root }, startNewHubSession)
    : await startNewHubSession();
  sendJson(res, {
    ...result,
    routing_persona_visual: routingPersonaVisual,
    routing_destinations: destinationNames,
    ...(failedArrival === null ? {} : { failed_arrival: failedArrival })
  });
}
