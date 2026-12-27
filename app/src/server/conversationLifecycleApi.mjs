import { academyPostTurnStatePolicy, assertConversationIdIsNew, companionPostTurnStatePolicy } from '../llm/conversationPipeline.mjs';
import { assertRoutingPlayMode, ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import { resetGatheringStocks } from '../economy.mjs';
import { prepareAcademyStageSituationsForState, prepareSanrinCreaturePlacementsForState } from '../fieldRuntime.mjs';
import {
  DUNGEON_SOURCE_TYPE,
  ERRAND_SOURCE_TYPE,
  HOMUNCULUS_SOURCE_TYPE,
  ROUTING_HUB_SOURCE_TYPE,
  STUDY_CIRCLE_SOURCE_TYPE,
  guideGraduationSceneContext,
  normalizeRoutingHubContext
} from '../routingMetaContext.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from '../routingPersona.mjs';
import { isGraduationEndingContext as isGraduationEndingContextForState } from '../graduationEnding.mjs';
import { resolveAcademyConversationLandingScreen } from './conversationPopupSettingsApi.mjs';
import {
  ROUTING_ACTIVE_ERRAND_STATE_KEY,
  buildRoutingErrandSceneContext,
  readActiveRoutingErrand
} from '../routingErrands.mjs';
import {
  ROUTING_ACTIVE_STUDY_CIRCLE_STATE_KEY,
  applyStudyCircleCompletion,
  buildRoutingStudyCircleSceneContext,
  readActiveRoutingStudyCircle,
  studyCirclePaidRewardMoney
} from '../routingStudyCircle.mjs';
import {
  ROUTING_CONTENT_RESULT_STATE_KEY,
  buildErrandContentResult,
  buildHomunculusContentResult,
  buildStudyCircleRoutingContentResult,
  readRoutingContentResult
} from '../routingContentResult.mjs';
import {
  ROUTING_ATELIER_ACTIVE_CONVERSATION_STATE_KEY,
  ROUTING_ATELIER_CONVERSATION_SPENT_WEEK_STATE_KEY,
  matchingActiveAtelierConversation
} from '../homunculusAtelierVisit.mjs';
import { atelierInjectedSceneContext } from '../homunculusScene.mjs';
import { graduationAtelierView } from '../homunculusAtelier.mjs';
import {
  buildRoutingWeekProgressionKey,
  findRoutingWeekProgression,
  findRoutingWeekProgressionByConversation,
  graduationPartnerStoragePaths,
  isAtelierGraduationInFlight,
  isGuideGraduationInFlight,
  isInFlightGraduationPhase2,
  isRoutingWeekProgressionRecordApplied,
  readRoutingGraduationGuide,
  startGraduationEndingConversationForCharacter,
  startGuideGraduationConversation,
  startNextAcademyWeek
} from '../graduationEnding.mjs';
import { isSelectableCharacterId, selectableCharacterChoice } from '../characterCatalog.mjs';
import { resolveActiveHomunculusActor } from '../buddyResolution.mjs';
import { isHomunculusIdFormat } from '../companionRoster.mjs';
import {
  assertNoFailedPendingFinalizations,
  drainAllPendingFinalizations,
  enqueuePendingFinalizationInState,
  isWrappedUpRoutingHubConversation,
  removePendingFinalizationInState,
  requeuePendingFinalizationInState,
  retryPendingFinalizationForCharacter,
  runOutsideRoutingReadScope,
  runRoutingReadBatch,
  runRoutingReadScopeIfActive
} from '../routingFinalizeQueue.mjs';
import {
  newAcademyMapOuting,
  openAcademyMapConversation,
  readAcademyMapOutingAfterEvent,
  readAcademyMapOutingOfThisWeek,
  ROUTING_ACADEMY_MAP_OUTING_STATE_KEY
} from '../routingUnstartedWeek.mjs';
import { isRoutingTitleDispatch, ROUTING_TITLE_DESTINATION_ID, resolveRoutingDestinationDispatch, resolveRoutingHubDispatch } from '../routingDispatch.mjs';
import { ensureLmStudioConversationConfig } from './lmStudioSettingsApi.mjs';
import {
  buildFootprintSummaryMaterial,
  generateFootprintSummary,
  mockFootprintSummary,
  readFootprintSummary,
  withFootprintSummary,
  withoutFootprintSummary
} from '../llm/footprintSummary.mjs';
import { assertNoConversationOpening, captureSave, runExclusiveConversationOpening, runExclusiveConversationWork } from './conversationTurnExclusion.mjs';
import { requestInputError } from './httpHelpers.mjs';
import { assertSaveKnowsActor } from './requestedActor.mjs';
import { readGraduationRoad } from '../graduationRoad.mjs';

const CONVERSATION_LIFECYCLE_ROUTES = new Set([
  'POST /api/conversation/opening',
  'POST /api/conversation',
  'POST /api/conversation/finalize/retry',
  'POST /api/conversation/end',
  'GET /api/conversation/state',
  'GET /api/graduation/road'
]);

const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;

const CONVERSATION_PROVIDERS = ['lmstudio', 'mock'];

function isConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_PATTERN.test(value);
}

// The conversation a request names, or null when it names none.
function requestedConversationId(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (isConversationId(value)) return value;
  throw requestInputError(`invalid ${fieldName}: ${JSON.stringify(value)}`, 'invalid_conversation_id');
}

// A conversation id the save holds, or null. One that is malformed is a broken save, not a wrong request.
function savedConversationId(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  if (isConversationId(value)) return value;
  throw new Error(`the save holds an invalid ${fieldName}: ${JSON.stringify(value)}`);
}

function assertConversationProvider(provider) {
  if (provider === undefined || provider === null || CONVERSATION_PROVIDERS.includes(provider)) return;
  throw requestInputError(`unsupported provider: ${JSON.stringify(provider)}`, 'UNSUPPORTED_PROVIDER');
}

// What an opening asks for, checked before it holds, generates or writes anything.
export async function requestedOpening({ root, body }) {
  const conversationId = requestedConversationId(body.id, 'id');
  const characterId = body.character_id ?? ROUTING_PERSONA_CHARACTER_ID;
  assertConversationProvider(body.provider);
  await assertSaveKnowsActor({ root, characterId, departed: false, acceptsUnmetCreature: false });
  return { conversationId, characterId };
}

// What the save refuses an opening for, checked before the stream opens or anything is generated or written.
export async function assertOpeningAllowed({ save, conversationId }) {
  assertNoDungeonExploration(await save.storage.readJson('game_data/runtime_state.json'));
  if (conversationId !== null) await assertConversationIdIsNew({ storage: save.storage, conversationId });
}

function requiredConversationId(value, fieldName) {
  const conversationId = requestedConversationId(value, fieldName);
  if (conversationId === null) throw requestInputError(`${fieldName} is required`, 'invalid_conversation_id');
  return conversationId;
}

// The position of a conversation: how many of its messages the player or the partner said. The system lines of the record
// are not counted, so it is the length of the history a screen shows.
function conversationPosition(conversation) {
  return conversation.messages.filter(({ role }) => role === 'user' || role === 'assistant').length;
}

// The position a turn goes on from, as its sender knows it.
export function requestedConversationPosition(body) {
  const position = body.expected_message_count;
  if (Number.isSafeInteger(position) && position >= 0) return position;
  throw requestInputError(`expected_message_count must be a non-negative integer: ${JSON.stringify(position)}`, 'invalid_expected_message_count');
}

export function conversationAheadError(message) {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = 'CONVERSATION_AHEAD';
  return error;
}

// Refuses a turn sent from another position than the record's: one the record has gone past was saved already, or was sent
// by a screen that missed a turn.
export function assertConversationPosition({ conversation, expectedMessageCount }) {
  const position = conversationPosition(conversation);
  if (position === expectedMessageCount) return;
  const message = `the conversation ${conversation.id} holds ${position} messages, the turn expects ${expectedMessageCount}`;
  throw position > expectedMessageCount ? conversationAheadError(message) : routingTurnContextMismatch(message);
}

// Checks what a turn asks for before it holds, generates or writes anything.
export async function requestedTurn({ root, body }) {
  const conversationId = requiredConversationId(body.id, 'id');
  const expectedMessageCount = requestedConversationPosition(body);
  if (typeof body.player_input !== 'string' || !body.player_input.trim()) {
    throw requestInputError('player_input must be a non-empty string', 'player_input_required');
  }
  assertConversationProvider(body.provider);
  if (requestIncludesCharacterId(body)) await assertSaveKnowsActor({ root, characterId: body.character_id, departed: true, acceptsUnmetCreature: false });
  return { conversationId, expectedMessageCount, characterId: body.character_id ?? 'lina' };
}

// The conversation an end holds: the one it names, else the one the save stands on. While a conversation is being opened
// the save stands on none, and the request is refused as the opening's.
function heldConversationId({ root, state, namedConversationId }) {
  const conversationId = namedConversationId ?? savedConversationId(state.last_conversation_id, 'last_conversation_id');
  if (conversationId !== null) return conversationId;
  assertNoConversationOpening({ root });
  const error = new Error('the request names no conversation and the save stands on none');
  error.statusCode = 409;
  error.errorCode = 'NO_ACTIVE_CONVERSATION';
  throw error;
}

export function canHandleConversationLifecycleApiRoute(method, pathname) {
  return CONVERSATION_LIFECYCLE_ROUTES.has(`${method} ${pathname}`);
}

// The opening of a conversation with one person is one generation, streamed or not.
export function academyOpeningName(characterId) {
  return `conversation-opening:${characterId}`;
}

export function isConversationOpeningRoute(method, pathname) {
  return method === 'POST' && pathname === '/api/conversation/opening';
}

function routingTurnContextMismatch(message) {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = 'ROUTING_TURN_CONTEXT_MISMATCH';
  return error;
}

// The injected 舞台 of a graduation that is not held on a field location: the terrace of the 案内人's, the atelier of a
// child's. null for an academy person's graduation and for every other state.
function graduationSceneContext(state) {
  if (isGuideGraduationInFlight(state)) return guideGraduationSceneContext();
  if (isAtelierGraduationInFlight(state)) return atelierInjectedSceneContext();
  return null;
}

// A turn on the 案内人's graduation conversation (the guide conversation going on as the graduation conversation on the
// terrace) or on a child's in the atelier takes that scene as its injected 舞台 every turn, and the companion post-turn
// policy with it, so the stage never moves. Returns that scene context, or null for every other turn. While such a
// graduation is in flight, a turn naming another actor or conversation is a context mismatch (fail-fast).
function graduationSceneContextForTurn({ state, conversationId, characterId }) {
  const scene = graduationSceneContext(state);
  if (scene === null) return null;
  if (characterId !== state.current_interaction_character_id || conversationId !== state.last_conversation_id) {
    throw routingTurnContextMismatch('a turn during the graduation must continue the graduation conversation');
  }
  return scene;
}

// The injected 舞台 the first line of a conversation is generated on: the atelier for the graduation of the child it opens
// with, undefined for every other opening. The 案内人's graduation goes on from the guide conversation and has no opening of
// its own.
export async function graduationOpeningSceneContext({ root, characterId, readJson }) {
  const state = await readJson(root, 'game_data/runtime_state.json');
  return isAtelierGraduationInFlight(state) && state.current_interaction_character_id === characterId ? atelierInjectedSceneContext() : undefined;
}

function routingErrandContextMismatch(message) {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = 'ROUTING_ERRAND_CONTEXT_MISMATCH';
  return error;
}

function routingStudyCircleContextMismatch(message) {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = 'ROUTING_STUDY_CIRCLE_CONTEXT_MISMATCH';
  return error;
}

function normalizeConversationRoutingHubContext(conversation) {
  if (!Object.prototype.hasOwnProperty.call(conversation ?? {}, 'routing_hub')) return undefined;
  return normalizeRoutingHubContext(conversation.routing_hub);
}

function requestIncludesCharacterId(body) {
  return Object.prototype.hasOwnProperty.call(body ?? {}, 'character_id') && body.character_id != null;
}

function expectsActiveRoutingHubTurn({ state, activeConversationId }) {
  return Boolean(activeConversationId)
    && state.current_screen === 'interaction'
    && state.current_interaction_character_id === ROUTING_PERSONA_CHARACTER_ID
    // The 案内人's graduation conversation is the guide conversation gone on past the selection, on the same actor id
    // (lina) and the interaction screen, but it is no longer a hub conversation: it carries the graduation ending
    // event context and no routing_hub, so it must not be held to the strict hub-conversation shape.
    && !isGraduationEndingContextForState(state, null);
}

function normalizeStrictRoutingHubContext(conversation, label) {
  if (!conversation) {
    throw routingTurnContextMismatch(`${label} conversation file is missing`);
  }
  if (!Object.prototype.hasOwnProperty.call(conversation, 'routing_hub')) {
    throw routingTurnContextMismatch(`${label} conversation is missing routing_hub`);
  }
  try {
    return normalizeRoutingHubContext(conversation.routing_hub);
  } catch (error) {
    throw routingTurnContextMismatch(`${label} conversation has invalid routing_hub: ${error.message}`);
  }
}

async function readConversationForRoutingTurn({ root, conversationId, readJsonIfExists, requiredLabel = null }) {
  try {
    const conversation = await readJsonIfExists(root, `game_data/logs/conversations/${conversationId}.json`);
    if (requiredLabel) normalizeStrictRoutingHubContext(conversation, requiredLabel);
    return conversation;
  } catch (error) {
    if (requiredLabel && error?.errorCode !== 'ROUTING_TURN_CONTEXT_MISMATCH') {
      throw routingTurnContextMismatch(`${requiredLabel} conversation file is unreadable: ${error.message}`);
    }
    throw error;
  }
}

function isAchievedContentConversation(conversation) {
  return conversation.errand_achievement_judgment?.achieved === true || conversation.study_circle_achievement_judgment?.achieved === true;
}

// The routing content a turn belongs to: the active errand, study circle or atelier conversation, or the scene of a
// graduation on the terrace or in the atelier. Each is null when the turn is not its own; a turn that names another conversation or actor while an errand, a study
// circle or such a graduation is in progress is refused with the code of that content.
function routingContentOfTurn({ state, conversationId, characterId }) {
  const content = {
    activeErrand: matchingActiveErrandForConversation({ state, conversationId, characterId }),
    activeStudyCircle: matchingActiveStudyCircleForConversation({ state, conversationId, characterId }),
    activeAtelierConversation: matchingActiveAtelierConversation({ state, conversationId, characterId }),
    graduationScene: graduationSceneContextForTurn({ state, conversationId, characterId })
  };
  if (content.activeErrand && content.activeStudyCircle) {
    throw routingStudyCircleContextMismatch('routing errand and study circle are both active');
  }
  return content;
}

// What a turn (requestedTurn) goes on with, or its refusal, from the state and the record of the conversation it names. A
// turn goes on only with the conversation the save stands on, with the actor of its record and from the record's position.
// A conversation that has ended, or that has gone past the turn, answers CONVERSATION_AHEAD.
export async function resolveConversationTurnRequest({
  root,
  turn,
  readJson,
  readJsonIfExists
}) {
  const { conversationId, expectedMessageCount, characterId } = turn;
  const state = await readJson(root, 'game_data/runtime_state.json');
  const activeConversationId = savedConversationId(state.last_conversation_id, 'last_conversation_id');
  assertNoDungeonExploration(state);

  const conversation = await readConversationForRoutingTurn({
    root,
    conversationId,
    readJsonIfExists,
    requiredLabel: conversationId === activeConversationId && expectsActiveRoutingHubTurn({ state, activeConversationId }) ? 'active routing hub' : null
  });
  if (conversation?.discarded_after_work_record_id && conversation.character_id === characterId) {
    throw conversationAheadError(`the conversation has already ended: ${conversationId}`);
  }
  const content = routingContentOfTurn({ state, conversationId, characterId });
  if (!conversation) throw requestInputError(`unknown conversation: ${conversationId}`, 'invalid_conversation_id');
  if (conversationId !== activeConversationId) {
    throw routingTurnContextMismatch(`the turn names a conversation the save does not stand on: ${conversationId}`);
  }
  if (conversation.character_id !== characterId) {
    throw routingTurnContextMismatch(`the conversation ${conversationId} is not one with ${characterId}`);
  }
  // The end of the graduation conversation marks the save, not the record.
  if (state.ending_completed === true && isGraduationEndingContextForState(state, conversation)) {
    throw conversationAheadError(`the graduation conversation has already ended: ${conversationId}`);
  }
  assertConversationPosition({ conversation, expectedMessageCount });
  // The turn that achieves an errand or a study circle is its last one: only its end is left, and another turn would judge
  // the achievement anew.
  if (isAchievedContentConversation(conversation)) {
    throw routingTurnContextMismatch(`the conversation has already been achieved: ${conversationId}`);
  }
  const routingHubContext = normalizeConversationRoutingHubContext(conversation);
  if (routingHubContext !== undefined && characterId !== ROUTING_PERSONA_CHARACTER_ID) {
    throw routingTurnContextMismatch(`routing hub conversation actor must be ${ROUTING_PERSONA_CHARACTER_ID}`);
  }
  if (routingHubContext !== undefined && state.current_interaction_character_id !== characterId) {
    throw routingTurnContextMismatch('active routing hub actor mismatch');
  }
  return { state, conversationId, characterId, routingHubContext, ...content };
}

function transitionForScreen(screen, { graduationEnding = false } = {}) {
  if (graduationEnding) return { next_screen: 'title', loading_copy_key: 'graduation-ending-complete' };
  return { next_screen: screen };
}

function routingWeekProgressionForDispatch({ conversation, routingDispatch }) {
  const conversationId = savedConversationId(conversation?.id, 'conversation id');
  const destinationId = String(routingDispatch?.destination_id ?? '').trim();
  const idempotencyKey = buildRoutingWeekProgressionKey({ conversationId, destinationId });
  return {
    idempotency_key: idempotencyKey,
    conversation_id: conversationId,
    destination_id: destinationId
  };
}

function findPendingFinalization(state, conversationId) {
  return (Array.isArray(state?.pending_finalizations) ? state.pending_finalizations : [])
    .find((job) => job?.conversation_id === conversationId) ?? null;
}

// Builds the routing graduation guide prompt/judgment context from the active guide state: the presented
// candidates paired with their display names. Returns undefined when the guide is not active, so a normal
// routing hub turn passes no guide context and runs the routing destination selection unchanged. The display
// names are resolved from the authoring root (the same selectable-character read the roster surfaces use), a child's from
// the atelier's active entry.
export async function resolveRoutingGraduationGuideContext({ root, authoringRoot, state }) {
  const guide = readRoutingGraduationGuide(state);
  if (!guide) return undefined;
  // Resolving each candidate's display name reads the slot's mutable character profile first, which requires
  // an active routing read scope; establish one (or run directly for a non-slot root) so the read is fenced
  // the same way the turn's other slot reads are.
  return await runRoutingReadScopeIfActive({ root }, async () => {
    const candidates = [];
    for (const characterId of guide.candidate_character_ids) {
      if (isHomunculusIdFormat(characterId)) {
        const child = await resolveActiveHomunculusActor({ root, homunculusId: characterId });
        candidates.push({ character_id: child.homunculus_id, display_name: child.display_name });
        continue;
      }
      const choice = await selectableCharacterChoice({ root, authoringRoot, characterId });
      candidates.push({ character_id: choice.id, display_name: choice.display_name });
    }
    return { candidates };
  });
}

// A departure enqueues its hub conversation and records its week progression in one write, so a hub conversation that is
// enqueued or already finalized without a progression is a departure whose week was given back. Sending that same
// departure again must not spend the week again: the next departure belongs to the next hub conversation.
function assertDepartureNotReturned({ state, conversation, routingDispatch }) {
  if (isRoutingTitleDispatch(routingDispatch)) return;
  if (findRoutingWeekProgression(state, routingWeekProgressionForDispatch({ conversation, routingDispatch }).idempotency_key) !== null) return;
  if (!conversation.discarded_after_work_record_id && findPendingFinalization(state, conversation.id) === null) return;
  const error = new Error(`the week of this departure was given back: ${conversation.id}`);
  error.statusCode = 409;
  error.errorCode = 'ROUTING_DEPARTURE_RETURNED';
  throw error;
}

function routingActiveRootRequiredError() {
  const error = new Error('routing conversation lifecycle requires a resolved active play slot root');
  error.statusCode = 409;
  error.errorCode = 'ROUTING_ACTIVE_ROOT_REQUIRED';
  return error;
}

// Routing conversation-lifecycle endpoints (opening/turn/finalize-retry/end) all operate on the
// active play slot's runtime_state and pending-finalization queue. The active slot root must be resolved
// (context.activeRoot); a conversation never legitimately targets the parent authoring root. Fail fast
// instead of silently falling back to context.root, which would read the parent baseline runtime_state
// and report a slot-queue endpoint as a false "idle".
export function resolveConversationLifecycleRoot(context, activePlayMode) {
  assertRoutingPlayMode(activePlayMode, 'the conversation');
  if (!context.activeRoot) throw routingActiveRootRequiredError();
  return context.activeRoot;
}

function conversationEndWrapUpError(message, { statusCode = 400 } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.errorCode = statusCode === 409 ? 'ROUTING_WRAP_UP_CONFLICT' : 'INVALID_CONVERSATION_WRAP_UP';
  return error;
}

function normalizeConversationEndWrapUp(body) {
  if (!Object.prototype.hasOwnProperty.call(body ?? {}, 'wrap_up')) return null;
  if (body.wrap_up === 'title') return 'title';
  throw conversationEndWrapUpError(`unknown conversation end wrap_up: ${body.wrap_up}`);
}

// Whether the conversation is the save's last one and a hub conversation whose finalization is over (its record keeps no
// hub context any more).
function isFinalizedActiveHubConversation({ state, conversation, characterId }) {
  return Boolean(conversation?.discarded_after_work_record_id)
    && conversation.source_type === ROUTING_HUB_SOURCE_TYPE
    && conversation.character_id === characterId
    && conversation.id === state.last_conversation_id;
}

// The exit a finalized hub conversation left through, read from what the save keeps once the record has dropped its decided
// destination: the week progression of a departure, or the title screen of a wrap-up. null when it left through neither.
function resolveFinalizedHubDispatch({ state, conversation, characterId }) {
  if (!isFinalizedActiveHubConversation({ state, conversation, characterId })) return null;
  const progression = findRoutingWeekProgressionByConversation(state, conversation.id);
  if (isRoutingWeekProgressionRecordApplied(progression)) return resolveRoutingDestinationDispatch(progression.destination_id);
  return state.current_screen === 'title' ? resolveRoutingDestinationDispatch(ROUTING_TITLE_DESTINATION_ID) : null;
}

// Whether the guide conversation is over because the player chose an academy person or a child of the atelier: their graduation is in flight, and the
// guide conversation, finalized in the commit that started it, sent the player nowhere.
function handedOverToGraduation({ state, conversation }) {
  return Boolean(conversation.discarded_after_work_record_id)
    && conversation.source_type === ROUTING_HUB_SOURCE_TYPE
    && isInFlightGraduationPhase2(state)
    && !isGuideGraduationInFlight(state)
    && findRoutingWeekProgressionByConversation(state, conversation.id) === null;
}

// A child's graduation also carries the atelier it is held in (graduationAtelierView).
async function graduationHandOver({ root, state }) {
  return {
    transition: transitionForScreen(resolveAcademyConversationLandingScreen()),
    graduation_ending: {
      character_id: state.ending_character_id,
      ...(isAtelierGraduationInFlight(state)
        ? { atelier: await graduationAtelierView({ root, homunculusId: state.ending_character_id }) }
        : {})
    }
  };
}

function resolveExplicitConversationEndWrapUpDispatch({ wrapUp, state, conversation, characterId }) {
  if (!wrapUp) return null;
  if (isFinalizedActiveHubConversation({ state, conversation, characterId })) {
    if (findRoutingWeekProgressionByConversation(state, conversation.id)) {
      throw conversationEndWrapUpError('conversation end wrap_up cannot override a decided routing destination', { statusCode: 409 });
    }
    return resolveRoutingDestinationDispatch(wrapUp);
  }
  const routingHubContext = normalizeConversationRoutingHubContext(conversation);
  if (!conversation || conversation.character_id !== characterId || routingHubContext === undefined) {
    throw conversationEndWrapUpError('conversation end wrap_up requires a routing hub conversation');
  }
  if (conversation.routing_destination_judgment?.decided === true && !isWrappedUpRoutingHubConversation(conversation)) {
    throw conversationEndWrapUpError('conversation end wrap_up cannot override a decided routing destination', { statusCode: 409 });
  }
  return resolveRoutingDestinationDispatch(wrapUp);
}

function matchingActiveErrandForConversation({ state, conversationId, characterId }) {
  const activeErrand = readActiveRoutingErrand(state);
  if (!activeErrand) return null;
  if (conversationId !== activeErrand.conversation_id) {
    throw routingErrandContextMismatch('active routing errand conversation mismatch');
  }
  if (characterId !== activeErrand.client_character_id) {
    throw routingErrandContextMismatch('active routing errand actor mismatch');
  }
  return activeErrand;
}

function matchingActiveStudyCircleForConversation({ state, conversationId, characterId }) {
  const activeStudyCircle = readActiveRoutingStudyCircle(state);
  if (!activeStudyCircle) return null;
  if (conversationId !== activeStudyCircle.conversation_id) {
    throw routingStudyCircleContextMismatch('active routing study circle conversation mismatch');
  }
  if (characterId !== activeStudyCircle.host_character_id) {
    throw routingStudyCircleContextMismatch('active routing study circle actor mismatch');
  }
  return activeStudyCircle;
}

// The routing content that ends with this conversation: the active errand, study circle or atelier conversation it was
// opened for, with what it pays. Each is null when the conversation is not its own. An errand or a study circle was
// achieved when the last turn on the record judged it so — the turn that ends it by itself; every other end is
// unachieved. The paid reward goes through the finalization's money delta (idempotent per conversation id): the
// record's reward when achieved, exactly 0 otherwise, so the money update always carries the reason. An errand or a
// study circle whose active record is gone was broken off (a load does that) and pays 0 too.
function routingContentOfConversation({ state, conversation }) {
  const ownedBy = (active) => (active?.conversation_id === conversation.id ? active : null);
  const activeErrand = ownedBy(readActiveRoutingErrand(state));
  const activeStudyCircle = ownedBy(readActiveRoutingStudyCircle(state));
  const errandAchieved = conversation.errand_achievement_judgment?.achieved === true;
  const studyCircleAchieved = conversation.study_circle_achievement_judgment?.achieved === true;
  const paysReward = conversation.source_type === ERRAND_SOURCE_TYPE || conversation.source_type === STUDY_CIRCLE_SOURCE_TYPE;
  return {
    activeErrand,
    activeStudyCircle,
    activeAtelierConversation: matchingActiveAtelierConversation({ state, conversationId: conversation.id, characterId: conversation.character_id }),
    achieved: activeErrand ? errandAchieved : activeStudyCircle ? studyCircleAchieved : false,
    paidReward: activeErrand
      ? (errandAchieved ? activeErrand.reward_money : 0)
      : activeStudyCircle ? studyCirclePaidRewardMoney(activeStudyCircle, studyCircleAchieved) : paysReward ? 0 : null
  };
}

// What the response says of a finished errand or study circle, from its content result record and its money update.
function contentCompletion({ record, money }) {
  const { achieved, reward_money, ...detail } = record.detail;
  if (record.kind === 'errand') {
    const { errand_id, title, client_character_id, client_display_name } = detail;
    return { errand_result: { errand_id, title, achieved, reward_money, client_character_id, client_display_name, record, money } };
  }
  const { theme_id, theme_name, host_character_id, host_display_name } = detail;
  const { week: _week, recorded_at: _recordedAt, ...contentResult } = record;
  return { study_circle_result: { theme_id, theme_name, host_character_id, host_display_name, achieved, reward_money, record, content_result: contentResult, money } };
}

// The academy map outing an event conversation goes on to, or null. Until its end the interaction tells that the event was
// met on the way to the map; from the end on, the outing names the conversation, and answers it as long as its map is open.
// An event started anywhere else has none and returns to the hub.
function outingAfterEvent({ state, conversation }) {
  if (conversation?.source_type !== 'event') return null;
  const afterEvent = readAcademyMapOutingAfterEvent(state);
  if (afterEvent !== null) return afterEvent.event_conversation_id === conversation.id ? afterEvent : null;
  return state.pending_interaction_context?.on_academy_map_outing === true ? readAcademyMapOutingOfThisWeek(state) : null;
}

// Where a conversation opened for a routing content, on the academy map, or on the way to it, returns to.
function contentTransitionOf({ state, conversation }) {
  const outing = outingAfterEvent({ state, conversation });
  if (outing !== null) return { next_screen: 'academy-map', map_region: outing.map_region };
  return transitionForScreen(conversation.source_type === HOMUNCULUS_SOURCE_TYPE ? 'academy-atelier' : ROUTING_HUB_SCREEN);
}

// The completion of an errand or a study circle that is already finalized, as its first end answered it: the save's content
// result, when it is the one of this conversation (a week holds one content), and the conversation's money update. {} for
// every other conversation, and for one that was broken off and left no result.
async function savedContentCompletion({ save, state, conversation }) {
  if (conversation.source_type !== ERRAND_SOURCE_TYPE && conversation.source_type !== STUDY_CIRCLE_SOURCE_TYPE) return {};
  const record = readRoutingContentResult(state);
  if (record?.kind !== conversation.source_type || record.week !== conversation.academy_elapsed_weeks_at_start) return {};
  const partnerId = record.kind === 'errand' ? record.detail.client_character_id : record.detail.host_character_id;
  if (partnerId !== conversation.character_id) return {};
  return contentCompletion({ record, money: await save.storage.readJson(`game_data/logs/money_updates/${conversation.id}.json`) });
}

// What the player handed over in the words of an academy-map or Sanrin conversation, from the money update its finalization
// logged: { item_handover: { items, money_change } }, money_change being what the wallet moved by. {} when nothing left the
// bag. The first end, the same end sent again and the state read all answer it from the log.
async function savedItemHandover({ save, conversation }) {
  if (conversation.source_type !== 'field') return {};
  const money = await save.storage.readJson(`game_data/logs/money_updates/${conversation.id}.json`);
  if (!Object.hasOwn(money, 'handed_over_items')) return {};
  return { item_handover: { items: money.handed_over_items, money_change: money.after_money - money.before_money } };
}

// Finishes the routing content of a conversation on the state its finalization wrote: the study circle's parameters, the
// content result for the hub, and the cleared active record. Returns the response's result of the content, or {} for a
// conversation that was opened for none.
async function settleRoutingContent({ save, now, state, conversation, moneyUpdate }) {
  const content = routingContentOfConversation({ state, conversation });
  const { activeErrand, activeStudyCircle, activeAtelierConversation, achieved, paidReward } = content;
  const writeState = async ({ clearedKey, record, extra = {} }) => {
    const { [clearedKey]: _cleared, ...rest } = state;
    await save.storage.writeJson('game_data/runtime_state.json', { ...rest, [ROUTING_CONTENT_RESULT_STATE_KEY]: record, ...extra });
  };
  if (paidReward !== null && moneyUpdate.delta !== paidReward) {
    throw new Error(`routing content reward mismatch: ${conversation.id} pays ${paidReward}, the finalization applied ${moneyUpdate.delta}`);
  }
  if (activeErrand) {
    const record = buildErrandContentResult({
      week: activeErrand.week,
      now,
      errandId: activeErrand.errand_id,
      title: activeErrand.title,
      achieved,
      rewardMoney: paidReward,
      clientCharacterId: activeErrand.client_character_id,
      clientDisplayName: activeErrand.client_display_name
    });
    await writeState({ clearedKey: ROUTING_ACTIVE_ERRAND_STATE_KEY, record });
    return contentCompletion({ record, money: moneyUpdate });
  }
  if (activeStudyCircle) {
    const contentResult = await applyStudyCircleCompletion({ root: save.root, activeStudyCircle, achieved, now });
    const record = buildStudyCircleRoutingContentResult({ week: activeStudyCircle.week, now, contentResult });
    await writeState({ clearedKey: ROUTING_ACTIVE_STUDY_CIRCLE_STATE_KEY, record });
    return contentCompletion({ record, money: moneyUpdate });
  }
  if (activeAtelierConversation) {
    // The atelier conversation completed: spend this visit's one conversation (spent_week = the marker week). No reward,
    // no dispatch — the player returns to the atelier stay screen.
    const record = buildHomunculusContentResult({
      week: activeAtelierConversation.week,
      now,
      action: 'conversation',
      homunculusId: activeAtelierConversation.homunculus_id,
      displayName: activeAtelierConversation.display_name,
      faceId: activeAtelierConversation.face_id
    });
    await writeState({
      clearedKey: ROUTING_ATELIER_ACTIVE_CONVERSATION_STATE_KEY,
      record,
      extra: { [ROUTING_ATELIER_CONVERSATION_SPENT_WEEK_STATE_KEY]: activeAtelierConversation.week }
    });
    return {
      homunculus_conversation_result: {
        homunculus_id: activeAtelierConversation.homunculus_id,
        display_name: activeAtelierConversation.display_name,
        face_id: activeAtelierConversation.face_id,
        record
      }
    };
  }
  return {};
}

// Finalizes one queued conversation and, in the commit that applies it, finishes the routing content it was opened for and
// writes the footprint summary of a wrapped-up hub conversation — so an end, an end sent again, a retry and the recovery
// at a hub start all settle it once and the same. What the response says of them is put on `settledResults` by conversation
// id. `settleJob` ({ undo, run }) is what the caller adds to that commit.
export async function finalizeQueuedConversation({
  save,
  context,
  requestedProvider,
  conversationId,
  characterId,
  providers,
  runConversationFinalization,
  now,
  settledResults = new Map(),
  settleJob = null,
  ...options
}) {
  const state = await save.storage.readJson('game_data/runtime_state.json');
  const conversation = await save.storage.readJson(`game_data/logs/conversations/${conversationId}.json`);
  const { paidReward } = routingContentOfConversation({ state, conversation });
  const wrapsUp = isWrappedUpRoutingHubConversation(conversation);
  let footprint = null;
  const finalization = await runConversationFinalization({
    root: save.root,
    conversationId,
    characterId,
    providers: paidReward === null ? providers : { ...providers, moneyDeltaProvider: async () => String(paidReward) },
    ...options,
    settlement: {
      undo: ['game_data/runtime/player_parameters.json', ...(settleJob?.undo ?? [])],
      prepare: async ({ acceptedMemory }) => {
        if (wrapsUp) footprint = await generateFootprint({ root: save.root, context, requestedProvider, state, hubConversation: conversation, hubMemory: acceptedMemory });
      },
      run: async (finalized) => {
        const contentResult = await settleRoutingContent({ save, now, ...finalized });
        if (wrapsUp) await save.storage.writeJson('game_data/runtime_state.json', withFootprint(finalized.state, footprint));
        settledResults.set(conversationId, wrapsUp ? { footprint_summary: footprint } : contentResult);
        await settleJob?.run(finalized);
      }
    }
  });
  if (footprint?.fault) throw footprint.fault;
  return finalization;
}

// The finalizeJob of every drain and retry here. The providers are resolved once, when there is a job.
function pendingJobFinalizer({ context, body, resolveRuntimeProviders, ...options }) {
  let providers = null;
  return async (job) => {
    providers ??= await resolveRuntimeProviders({ requestedProvider: body.provider, context });
    return await finalizeQueuedConversation({
      ...options,
      context,
      requestedProvider: body.provider,
      conversationId: job.conversation_id,
      characterId: job.character_id,
      providers
    });
  };
}

// The state the exit leaves behind: its screen, with nobody being talked to.
function exitedState(state, screen) {
  return { ...state, current_screen: screen, current_interaction_character_id: null, pending_interaction_context: null };
}

// Writes `change` of the state as it stands, in one save section, and returns what was written.
async function commitState(save, change) {
  return await save.commit(async () => {
    const nextState = await change(await save.storage.readJson('game_data/runtime_state.json'));
    await save.storage.writeJson('game_data/runtime_state.json', nextState);
    return nextState;
  });
}

// 足跡のまとめ（title wrap-up の後処理の回答の後に LM 1 本）。まとめの 1 本（LM 呼び出しと出力の gate）だけが
// 落ちたときは、その足跡のまとめを消して wrap-up は成功で返す（札は日時だけになる）。材料組みと LM 設定の
// 失敗は `fault` に持ち、後処理の保存が済んだ後に throw する（会話の成果は残る）。
// provider=mock のときは mock のまとめ（LM も LM 設定も使わない）。
async function generateFootprint({ root, context, requestedProvider, state, hubConversation, hubMemory }) {
  let material;
  let config;
  try {
    material = await buildFootprintSummaryMaterial({ root, authoringRoot: context.root, state, hubConversation, hubMemoryText: hubMemory?.text.trim() || null });
    config = requestedProvider === 'mock' ? null : await ensureLmStudioConversationConfig(context);
  } catch (error) {
    return { status: 'failed', fault: error };
  }
  try {
    const text = requestedProvider === 'mock'
      ? mockFootprintSummary(material)
      : await generateFootprintSummary({ config, material });
    return { status: 'written', text, written_at: new Date().toISOString() };
  } catch (error) {
    return { status: 'failed', error: error.message };
  }
}

// The footprint summary a wrap-up that is already finalized left on the save, as the wrap-up answers it.
function writtenFootprint(state) {
  const footprint = readFootprintSummary(state);
  return footprint ? { status: 'written', ...footprint } : { status: 'failed', error: 'no footprint summary was written' };
}

function withFootprint(state, footprint) {
  return footprint.status === 'written'
    ? withFootprintSummary(state, { text: footprint.text, writtenAt: footprint.written_at })
    : withoutFootprintSummary(state);
}

function drainResponsePayload(result, extra = {}) {
  return {
    finalization_status: result.drained.length > 0 ? 'drained' : 'idle',
    drained: result.drained,
    state: result.state,
    ...extra
  };
}

function retryResponsePayload(result, extra = {}) {
  return drainResponsePayload(result, {
    retry_status: result.retried ? 'retried' : 'idle',
    retried: result.retried,
    ...extra
  });
}

async function buildConversationEndPayload({
  root,
  context,
  body,
  resolveRuntimeProviders,
  readJson,
  readJsonIfExists,
  runConversationFinalization,
  markGraduationEndingComplete,
  isGraduationEndingContext,
  progressReporter = null
}) {
  const save = captureSave({ root });
  const explicitWrapUp = normalizeConversationEndWrapUp(body);
  const state = await readJson(root, 'game_data/runtime_state.json');
  const characterId = body.character_id ?? state.current_interaction_character_id ?? 'lina';
  const explicitConversationId = requestedConversationId(body.conversation_id, 'conversation_id');
  const activeConversationId = savedConversationId(state.last_conversation_id, 'last_conversation_id');
  const conversationId = explicitConversationId ?? activeConversationId;
  const activeErrand = readActiveRoutingErrand(state);
  const activeStudyCircle = readActiveRoutingStudyCircle(state);
  // The atelier conversation (錬成室のうちの子) matched to THIS conversation. Unlike errand/study it never
  // dispatches or progresses the week (the week was progressed at the hub dispatch that landed on the
  // atelier); ending it writes the `conversation_completed` content result, spends the visit's one
  // conversation, and returns to the atelier stay screen. Non-interfering with other conversations.
  const activeAtelierConversation = matchingActiveAtelierConversation({ state, conversationId, characterId });
  if (activeErrand && activeStudyCircle) {
    throw routingStudyCircleContextMismatch('routing errand and study circle are both active');
  }
  if (activeErrand && !conversationId) {
    throw routingErrandContextMismatch('active routing errand conversation id is missing');
  }
  if (activeStudyCircle && !conversationId) {
    throw routingStudyCircleContextMismatch('active routing study circle conversation id is missing');
  }
  if (activeErrand) {
    matchingActiveErrandForConversation({ state, conversationId, characterId });
  }
  if (activeStudyCircle) {
    matchingActiveStudyCircleForConversation({ state, conversationId, characterId });
  }
  const conversation = conversationId ? await readJsonIfExists(root, `game_data/logs/conversations/${conversationId}.json`) : null;
  // The end of a finished conversation sent again ends nothing, so an exploration refuses only the others.
  const isFinishedEndSentAgain = explicitConversationId !== null && Boolean(conversation?.discarded_after_work_record_id);
  if (!isFinishedEndSentAgain) assertNoDungeonExploration(state);
  // Multi-window protection (I4): an exit naming a non-live routing hub conversation (one that no longer
  // matches state.last_conversation_id because another window opened a newer hub session) must be refused
  // with 409 before writing runtime_state, so an old window's 「今日はここまで」 cannot clobber the live
  // window's screen, interaction actor, or last_conversation_id.
  const isRoutingHubConversation = Boolean(
    conversation?.routing_hub
    && typeof conversation.routing_hub === 'object'
    && !Array.isArray(conversation.routing_hub)
    && conversation.character_id === ROUTING_PERSONA_CHARACTER_ID
  );
  if (explicitConversationId && explicitConversationId !== activeConversationId) {
    if (isRoutingHubConversation || expectsActiveRoutingHubTurn({ state, activeConversationId })) {
      throw routingTurnContextMismatch('routing hub conversation id must match the active conversation');
    }
    // An unfinished conversation the save no longer stands on is not this exit's to finish. The active errand, study circle
    // or atelier conversation is the save's own to end, wherever last_conversation_id points.
    const endsActiveContent = activeErrand || activeStudyCircle || activeAtelierConversation;
    if (conversation && !conversation.discarded_after_work_record_id && !endsActiveContent) {
      throw routingTurnContextMismatch(`the end names a conversation the save does not stand on: ${explicitConversationId}`);
    }
  }
  const routingWeekProgressionForConversation = conversation
    ? findRoutingWeekProgressionByConversation(state, conversation.id)
    : null;
  // Graduation guide active: the ending of a guide (hub) conversation stays in the guide (kept alive below); it is
  // never a destination dispatch nor a title wrap-up (the run cannot leave graduation once the guide begins, and
  // the guide conversation has no decided routing destination). Resolve no dispatch here, and reject an explicit
  // wrap-up so the guide cannot be side-stepped into an exit.
  const activeGuideForEnd = readRoutingGraduationGuide(state);
  if (activeGuideForEnd && explicitWrapUp) {
    throw conversationEndWrapUpError('conversation end wrap_up is not allowed during the graduation guide', { statusCode: 409 });
  }
  const explicitWrapUpDispatch = activeGuideForEnd ? null : resolveExplicitConversationEndWrapUpDispatch({
    wrapUp: explicitWrapUp,
    state,
    conversation,
    characterId
  });
  const routingDispatch = !activeGuideForEnd && conversation?.character_id === characterId
    ? explicitWrapUpDispatch
      ?? resolveRoutingHubDispatch(conversation)
      ?? (explicitConversationId ? resolveFinalizedHubDispatch({ state, conversation, characterId }) : null)
    : null;
  if (body.graduation_ending === true && !isGraduationEndingContext(null, conversation)) {
    throw routingTurnContextMismatch(`the conversation this end ends as the graduation is not one: ${conversationId}`);
  }
  // An end that names the guide conversation which has handed over to such a graduation ends nothing: it
  // answers the way to that graduation, and the save stays as it is.
  if (explicitConversationId !== null && conversation && !routingDispatch && handedOverToGraduation({ state, conversation })) {
    return { finalization_status: 'drained', conversation, character_id: characterId, state, ...await graduationHandOver({ root, state }) };
  }
  const graduationEnding = routingDispatch ? false : isGraduationEndingContext(state, conversation);
  // An atelier conversation returns to the atelier, also when its end is sent again after a retry has finished it. An end
  // that names no conversation only leaves the hub, whatever conversation came last.
  const endsAtelierConversation = activeAtelierConversation !== null
    || (explicitConversationId !== null && conversation?.source_type === HOMUNCULUS_SOURCE_TYPE && Boolean(conversation.discarded_after_work_record_id));
  const outing = graduationEnding || routingDispatch || conversation?.character_id !== characterId ? null : outingAfterEvent({ state, conversation });
  const fallbackScreen = graduationEnding
    ? 'title'
    : endsAtelierConversation
      ? 'academy-atelier'
      : outing !== null
        ? 'academy-map'
        : routingDispatch?.next_screen ?? ROUTING_HUB_SCREEN;
  const transition = {
    ...transitionForScreen(fallbackScreen, { graduationEnding }),
    ...(outing === null ? {} : { map_region: outing.map_region })
  };
  if (activeErrand && !conversation) {
    throw routingErrandContextMismatch('active routing errand conversation file is missing');
  }
  if (activeStudyCircle && !conversation) {
    throw routingStudyCircleContextMismatch('active routing study circle conversation file is missing');
  }
  if (activeErrand && conversation.character_id !== activeErrand.client_character_id) {
    throw routingErrandContextMismatch('active routing errand conversation actor mismatch');
  }
  if (activeStudyCircle && conversation.character_id !== activeStudyCircle.host_character_id) {
    throw routingStudyCircleContextMismatch('active routing study circle conversation actor mismatch');
  }
  if (!conversationId || !conversation || conversation.character_id !== characterId) {
    const nextState = await commitState(save, (current) => exitedState(current, fallbackScreen));
    return { skipped: true, reason: 'no_active_conversation', character_id: characterId, state: nextState, transition };
  }
  if (conversation.discarded_after_work_record_id && !routingDispatch) {
    const appliedRoutingWeekProgression = isRoutingWeekProgressionRecordApplied(routingWeekProgressionForConversation)
      ? routingWeekProgressionForConversation
      : null;
    if (appliedRoutingWeekProgression) {
      return {
        finalization_status: 'drained',
        conversation,
        character_id: characterId,
        state,
        transition: transitionForScreen(state.current_screen),
        week_progression: {
          route: appliedRoutingWeekProgression.route,
          ...appliedRoutingWeekProgression,
          status: 'already_applied'
        }
      };
    }
    // An end that names a finished content conversation is its end sent again: it answers the destination of the first one,
    // with the errand's or the study circle's completion, and writes nothing of its own. The rest of the queue still drains first, so a failed job refuses it as it refuses every exit.
    if (explicitConversationId !== null && conversation.source_type !== ROUTING_HUB_SOURCE_TYPE) {
      const contentTransition = contentTransitionOf({ state, conversation });
      const contentResult = await savedContentCompletion({ save, state, conversation });
      const finalizeJob = pendingJobFinalizer({ save, context, body, resolveRuntimeProviders, runConversationFinalization, now: new Date().toISOString(), progressReporter });
      const drainResult = await drainAllPendingFinalizations({ root, finalizeJob });
      return {
        finalization_status: 'drained',
        conversation,
        character_id: characterId,
        state: drainResult.state,
        transition: contentTransition,
        ...(Object.keys(contentResult).length > 0 ? { post_content_screen: contentTransition.next_screen, ...contentResult } : {}),
        ...await savedItemHandover({ save, conversation })
      };
    }
    const nextState = await commitState(save, (current) => exitedState(current, fallbackScreen));
    return { skipped: true, reason: 'already_finalized', conversation, state: nextState, transition };
  }
  if (graduationEnding) {
    // The guide conversation goes on as the 案内人's graduation under the same id, so an end that does not say it ends the
    // graduation comes from a screen that has not learned of the change.
    if (body.graduation_ending !== true) {
      throw conversationAheadError(`the conversation is the graduation, which this end does not name: ${conversation.id}`);
    }
    // The graduation conversation is never finalized: its end calls no LM and makes no record (memory, skill,
    // work record, flags, affinity). The graduation is complete the moment the conversation ends.
    const graduatedState = await commitState(save, (current) => markGraduationEndingComplete(exitedState(current, fallbackScreen)));
    return {
      finalization_status: 'skipped',
      conversation,
      character_id: characterId,
      state: graduatedState,
      transition
    };
  }
  return await runOutsideRoutingReadScope(async () => {
    // Graduation guide phase active: this exit stays in the guide conversation. A manual end ("今日はここまで")
    // during the guide is neither a title wrap-up nor a destination dispatch — the run cannot leave graduation
    // once week 50 is reached — so it keeps the hub conversation alive and reports the guide phase unchanged.
    // The player leaves the guide only by choosing a partner (judged per-turn), which starts phase 2.
    const activeGuide = readRoutingGraduationGuide(state);
    if (activeGuide) {
      return {
        finalization_status: 'idle',
        conversation,
        character_id: characterId,
        state,
        transition: { next_screen: state.current_screen },
        graduation_guide: { phase: 'guide', candidate_character_ids: activeGuide.candidate_character_ids }
      };
    }
    const now = new Date().toISOString();
    const settledResults = new Map();
    const finalizeJob = pendingJobFinalizer({ save, context, body, resolveRuntimeProviders, runConversationFinalization, now, settledResults, progressReporter });
    const job = { conversation_id: conversationId, character_id: characterId, enqueued_at: now };
    // Every exit first puts its conversation on the queue in the write that leaves the conversation, and then drains the
    // whole queue before it answers, so no post-processing runs after it. The queued job is written on its own, ahead of
    // the model's answers: an exit cut short keeps it, and the next drain goes on from there. A failed or blocked job
    // leaves drainAllPendingFinalizations throwing (fail-fast, retryable), so a half-drained exit never transitions.
    // A hub exit (wrap-up or send-off) refuses on a failed job before it writes anything, so the same exit passes once
    // the retry clears the job. Every other end runs its own failed job again, so sending the end again is its retry.
    if (routingDispatch && isRoutingTitleDispatch(routingDispatch)) {
      // Wrap-up ('区切りをつける'): a neutral exit to the title screen that does NOT progress the week. A finalized hub
      // conversation is a wrap-up sent again after a retry: skip the re-enqueue but still drain the queue, and answer with
      // the footprint summary its finalization wrote. The record takes the title as its decided destination in the commit
      // that queues it, so whatever finalizes it later, a load in between or not, knows it was wrapped up.
      const conversationPath = `game_data/logs/conversations/${conversationId}.json`;
      await save.commit(async () => {
        const current = await save.storage.readJson('game_data/runtime_state.json');
        assertNoFailedPendingFinalizations(current);
        const titleState = exitedState(current, fallbackScreen);
        if (conversation.discarded_after_work_record_id) {
          await save.storage.writeJson('game_data/runtime_state.json', titleState);
          return;
        }
        const record = await save.storage.readJson(conversationPath);
        await save.storage.writeJson(conversationPath, {
          ...record,
          routing_destination_judgment: {
            ...record.routing_destination_judgment,
            decided: true,
            destination_id: routingDispatch.destination_id,
            destination_label: routingDispatch.destination_label
          }
        });
        await save.storage.writeJson('game_data/runtime_state.json', enqueuePendingFinalizationInState(titleState, job));
      }, { undo: ['game_data/runtime_state.json', conversationPath] });
      const drainResult = await drainAllPendingFinalizations({ root, finalizeJob });
      return {
        finalization_status: 'drained',
        conversation,
        character_id: characterId,
        state: drainResult.state,
        transition,
        routing_dispatch: routingDispatch,
        footprint_summary: settledResults.get(conversationId)?.footprint_summary ?? writtenFootprint(drainResult.state)
      };
    }
    let weekResult = null;
    let gathering = null;
    if (routingDispatch) {
      // Routing never dispatches into graduation: the graduation week runs as the guide (created at hub start),
      // which gates off destination selection, so a decided-destination dispatch only ever advances a normal
      // week. startNextAcademyWeek fail-fasts if a routing progression would reach the graduation week.
      await save.commit(async () => {
        const current = await save.storage.readJson('game_data/runtime_state.json');
        assertDepartureNotReturned({ state: current, conversation, routingDispatch });
        assertNoFailedPendingFinalizations(current);
        weekResult = await startNextAcademyWeek({
          root,
          nextScreen: routingDispatch.next_screen,
          now,
          routingWeekProgression: routingWeekProgressionForDispatch({ conversation, routingDispatch }),
          prepareWeekState: async (weekState) => {
            // This hub conversation's finalization is enqueued into the same week-commit write, so the week
            // advance and the queued exit finalization land atomically.
            const queuedState = enqueuePendingFinalizationInState({
              ...weekState,
              current_interaction_character_id: null,
              pending_interaction_context: null
            }, job);
            const { state: preparedState } = await prepareSanrinCreaturePlacementsForState({ root, state: queuedState, force: true });
            // Academy-map arrival owns the stage-description reroll: on the one dispatch that lands on the
            // academy map, reselect every academy stage's visible situation in this same week-commit write
            // (never a separate write / partial apply) so the map and the conversation context present new
            // descriptions on every arrival. Other destinations do not touch academy_stage_situations.
            // The side it opens on is kept for the week too: an event met on the way goes on to that map.
            if (routingDispatch.next_screen !== 'academy-map') return preparedState;
            const locations = await save.storage.readJson('game_data/locations.json');
            return {
              ...prepareAcademyStageSituationsForState({ state: preparedState, locations }).state,
              [ROUTING_ACADEMY_MAP_OUTING_STATE_KEY]: newAcademyMapOuting({ week: preparedState.elapsed_weeks, mapRegion: routingDispatch.map_region })
            };
          }
        });
        if (weekResult.routing_week_progression.status === 'applied') gathering = await resetGatheringStocks({ root });
      }, { undo: ['game_data/runtime_state.json', 'game_data/gathering_stock.json'], journal: conversationId });
    } else {
      await commitState(save, (current) => requeuePendingFinalizationInState({
        ...exitedState(current, fallbackScreen),
        ...(outing === null ? {} : { [ROUTING_ACADEMY_MAP_OUTING_STATE_KEY]: { ...outing, event_conversation_id: conversationId } })
      }, job));
    }
    const drainResult = await drainAllPendingFinalizations({ root, finalizeJob });
    const contentResult = settledResults.get(conversationId) ?? {};
    return {
      finalization_status: 'drained',
      conversation,
      character_id: characterId,
      state: drainResult.state,
      transition: weekResult ? transitionForScreen(weekResult.state.current_screen) : transition,
      ...(Object.keys(contentResult).length > 0 ? { post_content_screen: fallbackScreen, ...contentResult } : {}),
      ...await savedItemHandover({ save, conversation }),
      ...(routingDispatch ? { routing_dispatch: routingDispatch } : {}),
      ...(weekResult ? {
        week_progression: {
          route: weekResult.route,
          ...weekResult.routing_week_progression
        }
      } : {}),
      ...(gathering ? { gathering } : {})
    };
  });
}

// Where the conversation `requestedId` names stands now, for a screen that missed what became of it. Nothing is written and
// the model is not called; the conversation is held while it is read, so a turn or an end at work on it refuses the read
// and no half of one is answered. `status` tells the screen what is left:
//   in_progress      the conversation goes on from `message_count`.
//   exit_unfinished  its last words are saved, but its exit is not over: sending its end finishes it.
//   completed        it is over: `transition` and the results its own exit answered.
// `graduation_ending` is on a graduation conversation, and on the guide conversation that handed over to one.
async function readConversationState({ root, requestedId, readJson, readJsonIfExists }) {
  const conversationId = requiredConversationId(requestedId, 'id');
  const save = captureSave({ root });
  return await runExclusiveConversationWork({ root, conversationId }, () => runRoutingReadBatch(async () => {
    const state = await readJson(root, 'game_data/runtime_state.json');
    const conversation = await readJsonIfExists(root, `game_data/logs/conversations/${conversationId}.json`);
    if (!conversation) {
      const error = new Error(`unknown conversation: ${conversationId}`);
      error.statusCode = 404;
      error.errorCode = 'CONVERSATION_NOT_FOUND';
      throw error;
    }
    if (handedOverToGraduation({ state, conversation })) {
      return { status: 'completed', conversation, state, ...await graduationHandOver({ root, state }) };
    }
    if (conversation.source_type === DUNGEON_SOURCE_TYPE || conversationId !== state.last_conversation_id) {
      throw routingTurnContextMismatch(`the save does not stand on the conversation: ${conversationId}`);
    }
    if (conversation.discarded_after_work_record_id) {
      if ((state.pending_finalizations ?? []).length > 0) return { status: 'exit_unfinished', conversation, state };
      return { status: 'completed', conversation, state, ...await finishedConversationExit({ save, state, conversation }) };
    }
    if (isGraduationEndingContextForState(state, conversation)) {
      const graduation = { conversation, state, graduation_ending: { character_id: state.ending_character_id } };
      return state.ending_completed === true
        ? { status: 'completed', ...graduation, transition: transitionForScreen('title', { graduationEnding: true }) }
        : { status: 'in_progress', ...graduation, message_count: conversationPosition(conversation) };
    }
    const leaves = isAchievedContentConversation(conversation)
      || conversation.routing_destination_judgment?.decided === true
      || findPendingFinalization(state, conversationId) !== null;
    return { status: leaves ? 'exit_unfinished' : 'in_progress', conversation, message_count: conversationPosition(conversation), state };
  }));
}

// How a finalized conversation the save still stands on was left, as its own exit answered it.
async function finishedConversationExit({ save, state, conversation }) {
  if (conversation.source_type !== ROUTING_HUB_SOURCE_TYPE) {
    const contentTransition = contentTransitionOf({ state, conversation });
    const contentResult = await savedContentCompletion({ save, state, conversation });
    return {
      finalization_status: 'drained',
      transition: contentTransition,
      ...(Object.keys(contentResult).length > 0 ? { post_content_screen: contentTransition.next_screen, ...contentResult } : {}),
      ...await savedItemHandover({ save, conversation })
    };
  }
  const routingDispatch = resolveFinalizedHubDispatch({ state, conversation, characterId: conversation.character_id });
  if (routingDispatch === null) throw routingTurnContextMismatch(`the save has gone on from the conversation: ${conversation.id}`);
  return {
    finalization_status: 'drained',
    transition: transitionForScreen(state.current_screen),
    routing_dispatch: routingDispatch,
    ...(isRoutingTitleDispatch(routingDispatch) ? { footprint_summary: writtenFootprint(state) } : {})
  };
}

export async function attachRoutingTurnDispatch({
  root,
  context,
  body,
  turnResult,
  resolveRuntimeProviders,
  readJson,
  readJsonIfExists,
  runConversationFinalization,
  markGraduationEndingComplete,
  isGraduationEndingContext,
  progressReporter = null
}) {
  if (!turnResult?.routing_destination) return turnResult;
  const dispatchPayload = await buildConversationEndPayload({
    root,
    context,
    body: {
      provider: body.provider,
      character_id: turnResult.conversation.character_id,
      conversation_id: turnResult.conversation.id
    },
    resolveRuntimeProviders,
    readJson,
    readJsonIfExists,
    runConversationFinalization,
    markGraduationEndingComplete,
    isGraduationEndingContext,
    progressReporter
  });
  return {
    ...turnResult,
    ...dispatchPayload,
    routing_destination: turnResult.routing_destination
  };
}

// The guide (hub) conversation record carried on as the 案内人's graduation conversation: the hub snapshot drops (no hub
// turn follows it), the record takes the terrace 舞台 and the graduation event identity from the started interaction,
// and its id, messages, actor context, and judgments stay as they are.
function guideGraduationConversationRecord(conversation, pendingContext) {
  const { routing_hub: _routingHub, ...record } = conversation;
  const scene = guideGraduationSceneContext();
  return {
    ...record,
    source_type: scene.source_type,
    location_name: scene.location_name,
    visible_situation: scene.visible_situation,
    event_flag_id: pendingContext.event_flag_id,
    event_label: pendingContext.event_label,
    source_conversation_id: pendingContext.source_conversation_id
  };
}

// The in-turn graduation guide selection (routing phase 2): a guide turn whose partner-selection judgment picked a
// partner carries routing_graduation_guide_selection. An academy person or a child of the atelier: finalize the hub (guide) conversation via the
// same drain discipline every routing exit uses, then start that partner's graduation event on the daytime conversation
// screen. The 案内人 herself: nothing is finalized and no conversation is opened — the guide conversation goes on as the
// graduation conversation on the terrace (same id, one history), and it is finalized as the graduation when it ends. A
// turn without a selection is returned untouched, so the guide conversation simply continues.
export async function attachRoutingGraduationGuideSelection({
  root,
  context,
  body,
  turnResult,
  resolveRuntimeProviders,
  readJson,
  runConversationFinalization,
  progressReporter = null
}) {
  if (!turnResult?.routing_graduation_guide_selection) return turnResult;
  const characterId = turnResult.routing_graduation_guide_selection.character_id;
  // Read the post-turn state in the ambient routing read scope (the same place buildConversationEndPayload
  // reads it); the enqueue/drain/character-event work then runs outside the scope like every other routing exit.
  const state = await readJson(root, 'game_data/runtime_state.json');
  // Refuse on a failed job before this turn writes its waiting state, so the guide goes on untouched and the
  // player can name the partner again once the retry clears the job.
  assertNoFailedPendingFinalizations(state);
  const save = captureSave({ root });
  const now = new Date().toISOString();
  if (characterId === ROUTING_PERSONA_CHARACTER_ID) {
    return await runOutsideRoutingReadScope(() => save.commit(async () => {
      const started = await startGuideGraduationConversation({ root, now });
      if (started.conversation_id !== turnResult.conversation.id) {
        throw new Error(`guide graduation started on ${started.conversation_id}, not the selecting guide conversation ${turnResult.conversation.id}`);
      }
      const conversation = guideGraduationConversationRecord(turnResult.conversation, started.state.pending_interaction_context);
      await save.storage.writeJson(`game_data/logs/conversations/${conversation.id}.json`, conversation);
      return {
        ...turnResult,
        conversation,
        state: started.state,
        graduation_ending: { character_id: characterId },
        routing_graduation_guide_selection: turnResult.routing_graduation_guide_selection
      };
    }, {
      undo: ['game_data/runtime_state.json', `game_data/logs/conversations/${turnResult.conversation.id}.json`],
      journal: turnResult.conversation.id
    }));
  }
  return await runOutsideRoutingReadScope(async () => {
    const hubConversationId = turnResult.conversation.id;
    // Finalize the guide (hub) conversation: enqueue it and drain the whole pending queue, the same full-drain the
    // destination dispatch and title wrap-up use. A failed/blocked job leaves drainAllPendingFinalizations throwing
    // (fail-fast, retryable).
    await commitState(save, (current) => enqueuePendingFinalizationInState({
      ...current,
      current_interaction_character_id: null,
      pending_interaction_context: null
    }, {
      conversation_id: hubConversationId,
      character_id: turnResult.conversation.character_id,
      enqueued_at: now
    }));
    // The selected character's graduation event starts in the commit that finalizes the guide conversation. It lands on
    // the fixed daytime conversation screen — the same landing every event conversation follows — so both the
    // interaction's persisted current_screen (via startEventFlagInteraction) and this response's transition next_screen
    // stay truthful to where the frontend actually lands. It opens like any event conversation.
    let started = null;
    const finalizeJob = pendingJobFinalizer({
      save,
      context,
      body,
      resolveRuntimeProviders,
      runConversationFinalization,
      now,
      progressReporter,
      settleJob: {
        undo: graduationPartnerStoragePaths({ characterId }),
        run: async ({ conversation }) => {
          if (conversation.id !== hubConversationId) return;
          started = await startGraduationEndingConversationForCharacter({ root, authoringRoot: context.root, characterId, now });
        }
      }
    });
    try {
      await drainAllPendingFinalizations({ root, finalizeJob });
    } catch (error) {
      // When the failed drain did not finalize the guide conversation, the guide goes on: take back what this
      // turn wrote before the drain (this turn's enqueue of the guide conversation, whether it failed or still
      // waits behind a failed job, and the cleared interaction) so the next turn of the same guide conversation
      // passes and the player can name the partner again. The other jobs keep whatever the drain did to them.
      await commitState(save, (current) => (findPendingFinalization(current, hubConversationId) === null
        ? current
        : {
          ...removePendingFinalizationInState(current, hubConversationId),
          current_interaction_character_id: state.current_interaction_character_id,
          pending_interaction_context: state.pending_interaction_context
        }));
      throw error;
    }
    return {
      ...turnResult,
      finalization_status: 'drained',
      state: started.state,
      ...await graduationHandOver({ root, state: started.state }),
      routing_graduation_guide_selection: turnResult.routing_graduation_guide_selection
    };
  });
}

// The in-turn errand auto-end: when a turn's per-turn achievement judgment fired (turnResult carries
// errand_achievement, the client-side wrap-up 発話 is already on the turn), reuse the exact end path the
// manual exit takes — finalize the errand conversation, pay the reward, write the
// achieved content result, clear the active errand, and return the post_content_screen — all inside the
// turn response so a non-streaming and a streaming errand turn return the same completion contract. The
// mirror of attachRoutingTurnDispatch for routing hub sendoffs. A turn with no achievement is returned
// untouched (no completion), so the completion result and the wrap-up 発話 are never half-signalled.
export async function attachRoutingErrandCompletion({
  root,
  context,
  body,
  turnResult,
  resolveRuntimeProviders,
  readJson,
  readJsonIfExists,
  runConversationFinalization,
  markGraduationEndingComplete,
  isGraduationEndingContext,
  progressReporter = null
}) {
  if (!turnResult?.errand_achievement) return turnResult;
  const completionPayload = await buildConversationEndPayload({
    root,
    context,
    body: {
      provider: body.provider,
      character_id: turnResult.conversation.character_id,
      conversation_id: turnResult.conversation.id
    },
    resolveRuntimeProviders,
    readJson,
    readJsonIfExists,
    runConversationFinalization,
    markGraduationEndingComplete,
    isGraduationEndingContext,
    progressReporter
  });
  // An achieved turn MUST finalize into an errand completion. A payload without errand_result means the
  // wrap-up 発話 was signalled but the reward/record/active-errand clear did not run — a half-signalled
  // response. Fail fast rather than returning a turn that claims achievement without completing it.
  if (!completionPayload?.errand_result) {
    throw new Error('errand achievement did not produce an errand completion result');
  }
  return {
    ...turnResult,
    ...completionPayload,
    errand_achievement: turnResult.errand_achievement
  };
}

// The in-turn study circle auto-end: the exact mirror of attachRoutingErrandCompletion. When a turn's
// per-turn achievement judgment fired (turnResult carries study_circle_achievement, the host's wrap-up 発話
// is already on the turn), reuse the exact end path the manual exit takes — finalize the study circle
// conversation, apply the reward, write the achieved content result, clear the
// active study circle, and return the post_content_screen — all inside the turn response so a non-streaming
// and a streaming study circle turn return the same completion contract. A turn with no achievement is
// returned untouched, so the completion result and the wrap-up 発話 are never half-signalled.
export async function attachRoutingStudyCircleCompletion({
  root,
  context,
  body,
  turnResult,
  resolveRuntimeProviders,
  readJson,
  readJsonIfExists,
  runConversationFinalization,
  markGraduationEndingComplete,
  isGraduationEndingContext,
  progressReporter = null
}) {
  if (!turnResult?.study_circle_achievement) return turnResult;
  const completionPayload = await buildConversationEndPayload({
    root,
    context,
    body: {
      provider: body.provider,
      character_id: turnResult.conversation.character_id,
      conversation_id: turnResult.conversation.id
    },
    resolveRuntimeProviders,
    readJson,
    readJsonIfExists,
    runConversationFinalization,
    markGraduationEndingComplete,
    isGraduationEndingContext,
    progressReporter
  });
  // An achieved turn MUST finalize into a study circle completion. A payload without study_circle_result
  // means the wrap-up 発話 was signalled but the reward/record/active-study-circle clear did not run — a
  // half-signalled response. Fail fast rather than returning a turn that claims achievement without completing it.
  if (!completionPayload?.study_circle_result) {
    throw new Error('study circle achievement did not produce a study circle completion result');
  }
  return {
    ...turnResult,
    ...completionPayload,
    study_circle_achievement: turnResult.study_circle_achievement
  };
}

export async function handleConversationLifecycleApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  resolveRuntimeProviders,
  readJson,
  readJsonIfExists,
  runConversationOpening,
  runConversationTurn,
  runConversationFinalization,
  markGraduationEndingComplete,
  isGraduationEndingContext,
  activePlayMode
}) {
  const root = resolveConversationLifecycleRoot(context, activePlayMode);

  if (req.method === 'POST' && url.pathname === '/api/conversation/opening') {
    const save = captureSave({ root }).forConversationOpening();
    const body = await readBody(req);
    const { conversationId, characterId } = await requestedOpening({ root, body });
    const open = async () => runConversationOpening({
      root,
      save,
      id: conversationId,
      characterId,
      now: new Date().toISOString(),
      dungeonSceneContext: await graduationOpeningSceneContext({ root, characterId, readJson }),
      graduationPersonaVariant: activePlayMode.routing_persona_variant,
      ...await resolveRuntimeProviders({ requestedProvider: body.provider, context })
    });
    return await runExclusiveConversationOpening({ save, name: academyOpeningName(characterId), conversationId }, async ({ opened }) => {
      await assertOpeningAllowed({ save, conversationId });
      const result = await openAcademyMapConversation({ save, open });
      opened();
      return sendJson(res, result);
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/conversation') {
    const body = await readBody(req);
    const turn = await requestedTurn({ root, body });
    return await runExclusiveConversationWork({ root, conversationId: turn.conversationId }, async () => {
      const turnRequest = await resolveConversationTurnRequest({
        root,
        turn,
        readJson,
        readJsonIfExists
      });
      // The errand, study circle and atelier conversations and the graduations on the terrace and in the atelier are non-field companion conversations: their
      // 舞台 must be re-supplied each turn, and they take the companion post-turn policy (no academy-field side effects).
      const { activeErrand, activeStudyCircle, activeAtelierConversation, graduationScene } = turnRequest;
      // Graduation guide (routing week 50): a hub turn while the guide phase is active presents the partner
      // candidates and judges the player's chosen graduation partner instead of a routing destination. Only a
      // routing hub turn resolves it; every other turn leaves it undefined and stays byte-equivalent.
      const routingGraduationGuideContext = turnRequest.routingHubContext !== undefined
        ? await resolveRoutingGraduationGuideContext({ root, authoringRoot: context.root, state: turnRequest.state })
        : undefined;
      const providers = await resolveRuntimeProviders({ requestedProvider: body.provider, context });
      const now = new Date().toISOString();
      const result = await runConversationTurn({
        root,
        id: turnRequest.conversationId,
        characterId: turnRequest.characterId,
        playerInput: body.player_input,
        now,
        ...providers,
        dungeonSceneContext: activeErrand
          ? buildRoutingErrandSceneContext(activeErrand)
          : activeStudyCircle
            ? buildRoutingStudyCircleSceneContext(activeStudyCircle)
            : activeAtelierConversation
              ? atelierInjectedSceneContext()
              : graduationScene ?? undefined,
        errandJudgmentContext: activeErrand ? { condition_text: activeErrand.condition_text } : undefined,
        studyCircleJudgmentContext: activeStudyCircle ? { condition_text: activeStudyCircle.condition_text } : undefined,
        routingHubContext: turnRequest.routingHubContext,
        routingGraduationGuideContext,
        graduationPersonaVariant: activePlayMode.routing_persona_variant,
        postTurnStatePolicy: activeErrand || activeStudyCircle || activeAtelierConversation || graduationScene ? companionPostTurnStatePolicy : academyPostTurnStatePolicy
      });
      const dispatched = await attachRoutingTurnDispatch({
        root,
        context,
        body,
        turnResult: result,
        resolveRuntimeProviders,
        readJson,
        readJsonIfExists,
        runConversationFinalization,
        markGraduationEndingComplete,
        isGraduationEndingContext
      });
      const completedErrand = await attachRoutingErrandCompletion({
        root,
        context,
        body,
        turnResult: dispatched,
        resolveRuntimeProviders,
        readJson,
        readJsonIfExists,
        runConversationFinalization,
        markGraduationEndingComplete,
        isGraduationEndingContext
      });
      const response = await attachRoutingStudyCircleCompletion({
        root,
        context,
        body,
        turnResult: completedErrand,
        resolveRuntimeProviders,
        readJson,
        readJsonIfExists,
        runConversationFinalization,
        markGraduationEndingComplete,
        isGraduationEndingContext
      });
      const guideResponse = await attachRoutingGraduationGuideSelection({
        root,
        context,
        body,
        turnResult: response,
        resolveRuntimeProviders,
        readJson,
        runConversationFinalization
      });
      return sendJson(res, guideResponse);
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/conversation/finalize/retry') {
    const body = await readBody(req);
    const characterId = body.character_id;
    assertConversationProvider(body.provider);
    await assertSaveKnowsActor({ root, characterId, departed: true, acceptsUnmetCreature: false });
    // Retrying an older conversation's finalization leaves last_conversation_id on the conversation the player is
    // in now (the hub), so every route that defaults to it keeps naming the current conversation.
    const finalizeJob = pendingJobFinalizer({
      save: captureSave({ root }),
      context,
      body,
      resolveRuntimeProviders,
      runConversationFinalization,
      now: new Date().toISOString(),
      keepLastConversation: true
    });
    const result = await retryPendingFinalizationForCharacter({ root, characterId, finalizeJob });
    return sendJson(res, retryResponsePayload(result, { character_id: characterId }));
  }

  if (req.method === 'GET' && url.pathname === '/api/conversation/state') {
    return sendJson(res, await readConversationState({ root, requestedId: url.searchParams.get('id'), readJson, readJsonIfExists }));
  }

  // 卒業の星の道の材料（一年の人と相手の最後の一言）。応えるのは卒業の会話が進行中の間だけなので、frontend は会話を締める前に読む。会話の本文は締めた後も残る。LM は呼ばない。
  if (req.method === 'GET' && url.pathname === '/api/graduation/road') {
    return sendJson(res, await readGraduationRoad({
      root,
      authoringRoot: context.root,
      readJson,
      readJsonIfExists,
      personaVariant: activePlayMode.routing_persona_variant
    }));
  }

  if (req.method === 'POST' && url.pathname === '/api/conversation/end') {
    const body = await readBody(req);
    const namedConversationId = requestedConversationId(body.conversation_id, 'conversation_id');
    normalizeConversationEndWrapUp(body);
    if (body.graduation_ending !== undefined && typeof body.graduation_ending !== 'boolean') {
      throw requestInputError(`graduation_ending must be a boolean: ${JSON.stringify(body.graduation_ending)}`, 'invalid_graduation_ending');
    }
    assertConversationProvider(body.provider);
    if (requestIncludesCharacterId(body)) await assertSaveKnowsActor({ root, characterId: body.character_id, departed: true, acceptsUnmetCreature: false });
    // The end holds the conversation it ends (the same resolution buildConversationEndPayload makes), so it is
    // refused while a turn of that conversation is still post-processing.
    const state = await readJson(root, 'game_data/runtime_state.json');
    const conversationId = heldConversationId({ root, state, namedConversationId });
    return await runExclusiveConversationWork({ root, conversationId, namedConversationId }, async () => {
      // An achieved errand / study circle auto-ends inside its own turn (attachRoutingErrandCompletion /
      // attachRoutingStudyCircleCompletion), so a manual end is an unachieved exit — unless that turn's own end failed
      // and is being sent again, which the conversation record tells (routingContentOfConversation). The week is
      // consumed regardless.
      const payload = await buildConversationEndPayload({
        root,
        context,
        body,
        resolveRuntimeProviders,
        readJson,
        readJsonIfExists,
        runConversationFinalization,
        markGraduationEndingComplete,
        isGraduationEndingContext
      });
      return sendJson(res, payload);
    });
  }

  return false;
}
