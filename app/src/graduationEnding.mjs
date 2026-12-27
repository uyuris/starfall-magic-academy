import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createStorageApi } from './storage.mjs';
import { startEventFlagInteraction } from './eventFlags.mjs';
import { ensureSelectableCharacterStorage } from './characterCatalog.mjs';
import { isHomunculusIdFormat, loadActiveHomunculusIdSet } from './companionRoster.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from './routingPersona.mjs';
import { ROUTING_HUB_SCREEN } from './playMode.mjs';
import { readActiveRoutingLounge, ROUTING_ACTIVE_LOUNGE_STATE_KEY } from './routingLounge.mjs';
import { readRoutingContentResult } from './routingContentResult.mjs';
import { withTrainingWeekAtStart } from './training.mjs';
import {
  readAuctionSlotForWeek,
  readConsignmentForWeek,
  ROUTING_AUCTION_CONSIGNMENT_STATE_KEY,
  ROUTING_AUCTION_STATE_KEY
} from './routingAuction.mjs';
import {
  isReturnableRoutingDestination,
  judgeUnstartedRoutingWeek,
  readAcademyMapOutingAfterEvent,
  ROUTING_ACADEMY_MAP_OUTING_STATE_KEY,
  UNSTARTED_WEEK_REASONS
} from './routingUnstartedWeek.mjs';

export const GRADUATION_ENDING_FLAG_ID = 'event.graduation_ending.ready';
export const GRADUATION_ENDING_COMPLETED_FLAG_ID = 'event.graduation_ending.completed';
export const GRADUATION_ENDING_WEEK = 50;

// The one 1-based academy week the game shows, records and tells the LLM (第1週の行動＝第1週, the graduation
// week＝第50週). elapsed_weeks advances when the week's action begins (the routing dispatch), so the
// derivation depends on where the reader stands in the week:
//   'pre_action'    — waiting / choosing before this week's action (routing hub, the graduation week): elapsed_weeks is a non-negative integer and the week is elapsed_weeks + 1.
//   'active_action' — inside the week's action after it began (a destination screen / conversation, a value recorded
//                     during the action): elapsed_weeks is a positive
//                     integer and is itself the week.
// An unknown context or an out-of-range / non-integer value is broken state and throws.
export const ACADEMY_WEEK_CONTEXTS = Object.freeze(['pre_action', 'active_action']);

export function academyWeekNumberFromElapsedWeeks(elapsedWeeks, { context }) {
  if (context === 'pre_action') {
    if (!Number.isInteger(elapsedWeeks) || elapsedWeeks < 0) {
      throw new Error(`pre_action academy week requires a non-negative integer elapsed_weeks: ${JSON.stringify(elapsedWeeks)}`);
    }
    return elapsedWeeks + 1;
  }
  if (context === 'active_action') {
    if (!Number.isInteger(elapsedWeeks) || elapsedWeeks < 1) {
      throw new Error(`active_action academy week requires a positive integer elapsed_weeks: ${JSON.stringify(elapsedWeeks)}`);
    }
    return elapsedWeeks;
  }
  throw new Error(`academy week context must be one of ${ACADEMY_WEEK_CONTEXTS.join(' / ')}: ${JSON.stringify(context)}`);
}

export function resolveAcademyWeekNumber(state, { context }) {
  return academyWeekNumberFromElapsedWeeks(state?.elapsed_weeks, { context });
}

// The week context of a graduation ending conversation. The graduation runs inside the guide week without a dispatch
// (elapsed_weeks held at GRADUATION_ENDING_WEEK - 1), so it is 'pre_action' and reads as 第50週. Any other elapsed_weeks
// under a graduation conversation is broken state.
export function graduationConversationWeekContext(state) {
  if (state?.elapsed_weeks === GRADUATION_ENDING_WEEK - 1) return 'pre_action';
  throw new Error(`graduation conversation requires elapsed_weeks ${GRADUATION_ENDING_WEEK - 1}: ${JSON.stringify(state?.elapsed_weeks)}`);
}
// The runtime_state key that holds the routing graduation guide phase. Its presence is the single source of
// truth for "the routing graduation guide is active": any routing hub turn while it is present runs the guide
// selection (top-N partner) instead of routing destination selection, and the manual end stays in the
// conversation. It is set when a routing dispatch at week 50 begins the guide and cleared when the player's
// choice starts the character graduation event.
export const ROUTING_GRADUATION_GUIDE_STATE_KEY = 'routing_graduation_guide';
// How many memory-count-ranked academy people the routing graduation guide presents. Fewer are presented when the
// roster is smaller. The active children of the atelier are presented after them, all of them.
export const GRADUATION_GUIDE_CANDIDATE_LIMIT = 3;
const CHARACTER_ID_PATTERN = /^character_\d{3}$/;
const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;
const ROUTING_WEEK_PROGRESSION_PHASE_APPLIED = 'applied';

function storageApiFor(rootOrStorage) {
  if (rootOrStorage && typeof rootOrStorage.readJson === 'function' && typeof rootOrStorage.writeJson === 'function') {
    return rootOrStorage;
  }
  return createStorageApi({ root: rootOrStorage });
}

async function readRuntimeState(rootOrStorage) {
  return await storageApiFor(rootOrStorage).readJson('game_data/runtime_state.json');
}

async function writeRuntimeState(rootOrStorage, state) {
  await storageApiFor(rootOrStorage).writeJson('game_data/runtime_state.json', state);
}

function normalizeWeekCount(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeGraduationState(state) {
  return {
    ...state,
    elapsed_weeks: normalizeWeekCount(state?.elapsed_weeks),
    ending_started: state?.ending_started === true,
    ending_completed: state?.ending_completed === true,
    ending_character_id: state?.ending_character_id ?? null,
    global_flags: { ...(state?.global_flags ?? {}) },
    event_flag_sources: { ...(state?.event_flag_sources ?? {}) },
    event_completion_sources: { ...(state?.event_completion_sources ?? {}) }
  };
}

function routingWeekProgressionError(message) {
  const error = new Error(message);
  error.code = 'INVALID_ROUTING_WEEK_PROGRESSION';
  error.errorCode = 'invalid_routing_week_progression';
  error.statusCode = 500;
  return error;
}

function normalizeProgressionIntegerField(record, fieldName) {
  const value = Number(record?.[fieldName]);
  if (!Number.isInteger(value) || value < 0) {
    throw routingWeekProgressionError(`routing week progression ${fieldName} must be a non-negative integer: ${record?.[fieldName]}`);
  }
  return value;
}

function normalizeRoutingWeekProgressionRecords(state) {
  if (!Object.prototype.hasOwnProperty.call(state ?? {}, 'routing_week_progressions')) return [];
  if (!Array.isArray(state.routing_week_progressions)) {
    throw routingWeekProgressionError('runtime_state.routing_week_progressions must be an array when present');
  }
  const seenKeys = new Set();
  return state.routing_week_progressions.map((record) => {
    const idempotencyKey = String(record?.idempotency_key ?? '').trim();
    const conversationId = String(record?.conversation_id ?? '').trim();
    const destinationId = String(record?.destination_id ?? '').trim();
    const route = String(record?.route ?? '').trim();
    const phase = String(record?.phase ?? '').trim();
    if (!idempotencyKey) throw routingWeekProgressionError('routing week progression idempotency_key is required');
    if (seenKeys.has(idempotencyKey)) throw routingWeekProgressionError(`duplicate routing week progression idempotency_key: ${idempotencyKey}`);
    if (!CONVERSATION_ID_PATTERN.test(conversationId)) throw routingWeekProgressionError(`routing week progression conversation_id is invalid: ${conversationId}`);
    if (!destinationId) throw routingWeekProgressionError('routing week progression destination_id is required');
    if (idempotencyKey !== buildRoutingWeekProgressionKey({ conversationId, destinationId })) {
      throw routingWeekProgressionError(`routing week progression idempotency_key does not match its decision: ${idempotencyKey}`);
    }
    if (!route) throw routingWeekProgressionError('routing week progression route is required');
    if (phase !== ROUTING_WEEK_PROGRESSION_PHASE_APPLIED) {
      throw routingWeekProgressionError(`routing week progression phase is invalid: ${phase || '(empty)'}`);
    }
    seenKeys.add(idempotencyKey);
    const common = {
      idempotency_key: idempotencyKey,
      conversation_id: conversationId,
      destination_id: destinationId,
      phase,
      route
    };
    const appliedAt = String(record?.applied_at ?? '').trim();
    const startedAt = String(record?.started_at ?? '').trim();
    const elapsedWeeks = normalizeProgressionIntegerField(record, 'elapsed_weeks');
    if (!appliedAt) throw routingWeekProgressionError('routing week progression applied_at is required');
    return {
      ...common,
      ...(startedAt ? { started_at: startedAt } : {}),
      applied_at: appliedAt,
      elapsed_weeks: elapsedWeeks,
      route
    };
  });
}

export function latestAppliedRoutingWeekProgression(state) {
  const records = normalizeRoutingWeekProgressionRecords(state);
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index].phase === ROUTING_WEEK_PROGRESSION_PHASE_APPLIED) return records[index];
  }
  return null;
}

export function buildRoutingWeekProgressionKey({ conversationId, destinationId }) {
  const normalizedConversationId = String(conversationId ?? '').trim();
  const normalizedDestinationId = String(destinationId ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(normalizedConversationId)) {
    throw routingWeekProgressionError(`routing week progression conversation_id is invalid: ${conversationId}`);
  }
  if (!normalizedDestinationId) throw routingWeekProgressionError('routing week progression destination_id is required');
  return `${normalizedConversationId}:${normalizedDestinationId}`;
}

function normalizeRoutingWeekProgressionInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw routingWeekProgressionError('routingWeekProgression must be an object');
  }
  const conversationId = String(value.conversation_id ?? '').trim();
  const destinationId = String(value.destination_id ?? '').trim();
  const idempotencyKey = String(value.idempotency_key ?? '').trim();
  const expectedKey = buildRoutingWeekProgressionKey({ conversationId, destinationId });
  if (!idempotencyKey) throw routingWeekProgressionError('routingWeekProgression.idempotency_key is required');
  if (idempotencyKey !== expectedKey) {
    throw routingWeekProgressionError(`routingWeekProgression.idempotency_key does not match its decision: ${idempotencyKey}`);
  }
  return {
    idempotency_key: idempotencyKey,
    conversation_id: conversationId,
    destination_id: destinationId
  };
}

export function findRoutingWeekProgression(state, idempotencyKey) {
  const normalizedKey = String(idempotencyKey ?? '').trim();
  if (!normalizedKey) throw routingWeekProgressionError('routing week progression idempotency key is required');
  return normalizeRoutingWeekProgressionRecords(state).find((record) => record.idempotency_key === normalizedKey) ?? null;
}

export function findRoutingWeekProgressionByConversation(state, conversationId) {
  const normalizedConversationId = String(conversationId ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(normalizedConversationId)) {
    throw routingWeekProgressionError(`routing week progression conversation_id is invalid: ${conversationId}`);
  }
  const matches = normalizeRoutingWeekProgressionRecords(state)
    .filter((record) => record.conversation_id === normalizedConversationId);
  if (matches.length > 1) {
    throw routingWeekProgressionError(`multiple routing week progressions for conversation_id: ${normalizedConversationId}`);
  }
  return matches[0] ?? null;
}

export function isRoutingWeekProgressionApplied(state, idempotencyKey) {
  return findRoutingWeekProgression(state, idempotencyKey)?.phase === ROUTING_WEEK_PROGRESSION_PHASE_APPLIED;
}

export function isRoutingWeekProgressionRecordApplied(record) {
  return record?.phase === ROUTING_WEEK_PROGRESSION_PHASE_APPLIED;
}

function completeRoutingWeekProgression(state, routingWeekProgression, { route, now }) {
  const appliedAt = String(now ?? '').trim();
  if (!appliedAt) throw routingWeekProgressionError('routing week progression applied_at is required');
  const existingRecords = normalizeRoutingWeekProgressionRecords(state);
  // A matching key here means it was already applied during this same advance; startNextAcademyWeek early-returns
  // on an applied record before reaching this point, so a duplicate is a re-entry bug rather than a normal state.
  if (existingRecords.some((record) => record.idempotency_key === routingWeekProgression.idempotency_key)) {
    throw routingWeekProgressionError(`routing week progression was already applied during the same advance: ${routingWeekProgression.idempotency_key}`);
  }
  const appliedRecord = {
    ...routingWeekProgression,
    phase: ROUTING_WEEK_PROGRESSION_PHASE_APPLIED,
    started_at: appliedAt,
    applied_at: appliedAt,
    elapsed_weeks: normalizeWeekCount(state.elapsed_weeks),
    route
  };
  // Every departure leaves the previous week behind, whichever destination it held and however it was left, so the
  // training week's mid-week values start over here. The load keeps them: until the next departure, the accumulator is
  // what tells a trained week from an unstarted one (routingUnstartedWeek.mjs).
  return {
    ...withTrainingWeekAtStart(state),
    routing_week_progressions: [
      ...existingRecords,
      appliedRecord
    ]
  };
}

// The visit record of the routing destination the player is in or has just come back from without entering
// (`routing_pre_entry_visit`). While the academy map is open after its dispatch, every gathering collect and
// shop trade there is appended to it (returned_before_entry false, week = the dispatched week). The pre-entry
// return then rewrites it as the returned visit (returned_before_entry true, week = the week given back) — the
// one fact the next hub hands the guide as the latest outing in place of the earlier content result, which
// the hub that sent the player out already handed over. Absent or null = no visit recorded.
export const ROUTING_PRE_ENTRY_VISIT_STATE_KEY = 'routing_pre_entry_visit';
const PRE_ENTRY_VISIT_TRADE_ACTIONS = Object.freeze(['buy', 'sell']);
const ACADEMY_MAP_VISIT_SCREENS = Object.freeze(new Set(['academy-map', 'field']));
const ACADEMY_MAP_DESTINATION_ID = 'academy-map';

function preEntryVisitError(message) {
  return new Error(`runtime_state.${ROUTING_PRE_ENTRY_VISIT_STATE_KEY} ${message}`);
}

function assertVisitExactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw preEntryVisitError(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw preEntryVisitError(`${label} has an unexpected key: ${key}`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) throw preEntryVisitError(`${label}.${key} is required`);
  }
}

function requireVisitString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw preEntryVisitError(`${label} must be a non-empty string`);
  return value;
}

function requireVisitPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) throw preEntryVisitError(`${label} must be a positive integer`);
  return value;
}

function validatePreEntryVisitGathered(entry, label) {
  assertVisitExactKeys(entry, ['item_name', 'quantity', 'point_name', 'location_id'], label);
  return {
    item_name: requireVisitString(entry.item_name, `${label}.item_name`),
    quantity: requireVisitPositiveInteger(entry.quantity, `${label}.quantity`),
    point_name: requireVisitString(entry.point_name, `${label}.point_name`),
    location_id: requireVisitString(entry.location_id, `${label}.location_id`)
  };
}

function validatePreEntryVisitTrade(entry, label) {
  assertVisitExactKeys(entry, ['action', 'item_name', 'quantity'], label);
  if (!PRE_ENTRY_VISIT_TRADE_ACTIONS.includes(entry.action)) {
    throw preEntryVisitError(`${label}.action must be one of: ${PRE_ENTRY_VISIT_TRADE_ACTIONS.join(', ')}`);
  }
  return {
    action: entry.action,
    item_name: requireVisitString(entry.item_name, `${label}.item_name`),
    quantity: requireVisitPositiveInteger(entry.quantity, `${label}.quantity`)
  };
}

export function validateRoutingPreEntryVisit(value) {
  assertVisitExactKeys(value, ['week', 'destination_id', 'returned_before_entry', 'gathered', 'trades'], 'value');
  if (!Number.isInteger(value.week) || value.week < 0) throw preEntryVisitError('.week must be a non-negative integer');
  const destinationId = requireVisitString(value.destination_id, '.destination_id');
  if (!isReturnableRoutingDestination(destinationId)) {
    throw preEntryVisitError(`.destination_id is not a destination with a pre-entry return: ${destinationId}`);
  }
  if (typeof value.returned_before_entry !== 'boolean') throw preEntryVisitError('.returned_before_entry must be a boolean');
  if (!Array.isArray(value.gathered)) throw preEntryVisitError('.gathered must be an array');
  if (!Array.isArray(value.trades)) throw preEntryVisitError('.trades must be an array');
  if (destinationId !== ACADEMY_MAP_DESTINATION_ID && (value.gathered.length > 0 || value.trades.length > 0)) {
    throw preEntryVisitError(`holds gathering or trades for a destination other than the academy map: ${destinationId}`);
  }
  return {
    week: value.week,
    destination_id: destinationId,
    returned_before_entry: value.returned_before_entry,
    gathered: value.gathered.map((entry, index) => validatePreEntryVisitGathered(entry, `.gathered[${index}]`)),
    trades: value.trades.map((entry, index) => validatePreEntryVisitTrade(entry, `.trades[${index}]`))
  };
}

export function readRoutingPreEntryVisit(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('runtime state is required to read the pre-entry visit');
  if (!Object.hasOwn(state, ROUTING_PRE_ENTRY_VISIT_STATE_KEY)) return null;
  const value = state[ROUTING_PRE_ENTRY_VISIT_STATE_KEY];
  return value === null ? null : validateRoutingPreEntryVisit(value);
}

// The visit the player came back from without entering, when it is the latest outing: it was returned to the
// week the save stands on now. A later dispatch moves the week on, so the returned visit stops being the latest.
export function readReturnedPreEntryVisitOfThisWeek(state) {
  const visit = readRoutingPreEntryVisit(state);
  if (!visit || !visit.returned_before_entry || visit.week !== state.elapsed_weeks) return null;
  return visit;
}

// Whether the save is on an open academy map of its routing dispatch: the latest applied week progression is the
// academy map's at this week and the map (or its field view) is the current screen.
function isAcademyMapVisitOpen(state) {
  if (!ACADEMY_MAP_VISIT_SCREENS.has(state.current_screen)) return false;
  const latest = latestAppliedRoutingWeekProgression(state);
  return latest?.destination_id === ACADEMY_MAP_DESTINATION_ID && latest.elapsed_weeks === state.elapsed_weeks;
}

// Appends one gathering collect or shop trade to the open academy map visit. A collect or trade made anywhere
// else (no routing academy map visit open) is not part of a visit, so nothing is written.
export async function recordAcademyMapVisitFact({ root, gathered = null, trade = null }) {
  if (!root) throw new Error('root is required');
  if ((gathered === null) === (trade === null)) throw new Error('recordAcademyMapVisitFact requires exactly one of gathered / trade');
  const state = await readRuntimeState(root);
  if (!isAcademyMapVisitOpen(state)) return false;
  const current = readRoutingPreEntryVisit(state);
  const visit = current && !current.returned_before_entry && current.week === state.elapsed_weeks
    && current.destination_id === ACADEMY_MAP_DESTINATION_ID
    ? current
    : { week: state.elapsed_weeks, destination_id: ACADEMY_MAP_DESTINATION_ID, returned_before_entry: false, gathered: [], trades: [] };
  const nextVisit = validateRoutingPreEntryVisit({
    ...visit,
    gathered: gathered === null ? visit.gathered : [...visit.gathered, gathered],
    trades: trade === null ? visit.trades : [...visit.trades, trade]
  });
  await writeRuntimeState(root, { ...state, [ROUTING_PRE_ENTRY_VISIT_STATE_KEY]: nextVisit });
  return true;
}

// Whether this week's content result is of `kind` — the server's record that the destination's content was played
// this week. A content result of an earlier week is the record of a past visit.
export function isRoutingContentResultOfThisWeek(state, kind) {
  const contentResult = readRoutingContentResult(state);
  return contentResult?.week === state.elapsed_weeks && contentResult.kind === kind;
}

function preEntryReturnError(message, errorCode, statusCode = 409) {
  const error = new Error(message);
  error.code = errorCode;
  error.errorCode = errorCode;
  error.statusCode = statusCode;
  return error;
}

// An event that completes when it starts was marked completed by a start whose first line never arrived: the mark goes
// back, so the event is met again on the next arrival.
function withoutUnopenedEventCompletion(state) {
  const eventFlagId = state.pending_interaction_context?.event_flag_id ?? null;
  if (eventFlagId === null) return state;
  const completedIds = Object.entries(state.event_completion_sources ?? {})
    .filter(([, source]) => source?.event_flag_id === eventFlagId && source.completed_when_started === true)
    .map(([completedId]) => completedId);
  if (completedIds.length === 0) return state;
  const without = (record) => Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !completedIds.includes(key)));
  return { ...state, global_flags: without(state.global_flags), event_completion_sources: without(state.event_completion_sources) };
}

// The save with the departure's week given back: the week and its progression record are taken back, the hub that sent
// the player out is the last conversation again, and what an entry without content left for this week (the lounge
// pointer, the auction slot and its consignment) is gone, so the same week's next visit begins from the start.
function returnedRoutingWeekState(state, progression) {
  const elapsedWeeks = state.elapsed_weeks;
  const nextElapsedWeeks = elapsedWeeks - 1;
  const destinationId = progression.destination_id;
  // The facts of this visit (the academy map's collects and trades) carry over into the returned visit record.
  const visitInProgress = readRoutingPreEntryVisit(state);
  const visitFacts = visitInProgress && !visitInProgress.returned_before_entry
    && visitInProgress.week === elapsedWeeks && visitInProgress.destination_id === destinationId
    ? visitInProgress
    : { gathered: [], trades: [] };
  const nextState = {
    ...withoutUnopenedEventCompletion(state),
    elapsed_weeks: nextElapsedWeeks,
    current_screen: 'interaction',
    current_interaction_character_id: null,
    pending_interaction_context: null,
    last_conversation_id: progression.conversation_id,
    routing_week_progressions: normalizeRoutingWeekProgressionRecords(state).slice(0, -1),
    [ROUTING_PRE_ENTRY_VISIT_STATE_KEY]: validateRoutingPreEntryVisit({
      week: nextElapsedWeeks,
      destination_id: destinationId,
      returned_before_entry: true,
      gathered: visitFacts.gathered,
      trades: visitFacts.trades
    })
  };
  delete nextState[ROUTING_ACADEMY_MAP_OUTING_STATE_KEY];
  if (readActiveRoutingLounge(state)?.week === elapsedWeeks) delete nextState[ROUTING_ACTIVE_LOUNGE_STATE_KEY];
  if (readAuctionSlotForWeek(state, elapsedWeeks) !== null) delete nextState[ROUTING_AUCTION_STATE_KEY];
  if (readConsignmentForWeek(state, elapsedWeeks) !== null) delete nextState[ROUTING_AUCTION_CONSIGNMENT_STATE_KEY];
  return nextState;
}

// Judges the save and, when its week is unstarted, builds the save with that week given back. Writes nothing: the
// caller lands `state` in its own single write. `readJsonIfExists` reads a game_data path of the same save.
// Answers { returned: true, state, progression } or { returned: false, reason, held }.
export async function planRoutingWeekReturn({ state, readJsonIfExists }) {
  if (isInFlightGraduationPhase2(state)) return { returned: false, reason: 'graduation_phase2', held: null };
  const progression = latestAppliedRoutingWeekProgression(state);
  const judgment = await judgeUnstartedRoutingWeek({ state, progression, readJsonIfExists });
  if (!judgment.unstarted) return { returned: false, reason: judgment.reason, held: judgment.held };
  return { returned: true, state: returnedRoutingWeekState(state, progression), progression };
}

// What every response that may have given a week back says about it: whether it did, and the week and destination.
export function routingWeekReturnSummary(plan) {
  if (!plan.returned) return { returned: false };
  return { returned: true, destination_id: plan.progression.destination_id, elapsed_weeks: plan.state.elapsed_weeks };
}

function preEntryReturnRefusal(state, { reason, held }) {
  if (reason === 'graduation_phase2') {
    return preEntryReturnError('pre-entry return is not allowed during an in-flight graduation phase 2 conversation', 'GRADUATION_PHASE2_IN_FLIGHT');
  }
  if (reason === UNSTARTED_WEEK_REASONS.contentResult) {
    // A content result of another destination cannot stand on this departure's week: the save contradicts itself.
    const { kind } = readRoutingContentResult(state);
    const { destination_id: destinationId } = latestAppliedRoutingWeekProgression(state);
    if (kind !== destinationId) {
      return preEntryReturnError(
        `pre-entry return from ${destinationId} found this week's content result of another destination: ${kind}`,
        'PRE_ENTRY_RETURN_CONTENT_RESULT_MISMATCH'
      );
    }
  }
  if (reason === UNSTARTED_WEEK_REASONS.contentResult || reason === UNSTARTED_WEEK_REASONS.contentStarted) {
    return preEntryReturnError(
      `pre-entry return is not allowed after the destination content was entered (${held})`,
      'PRE_ENTRY_RETURN_CONTENT_ENTERED'
    );
  }
  if (reason === UNSTARTED_WEEK_REASONS.hubStarted) {
    return preEntryReturnError('pre-entry return is not allowed once a hub conversation stands on this week', 'PRE_ENTRY_RETURN_HUB_STARTED');
  }
  return preEntryReturnError(
    `pre-entry return requires a departure at elapsed_weeks ${JSON.stringify(state.elapsed_weeks ?? null)}`,
    'PRE_ENTRY_RETURN_PROGRESSION_MISMATCH'
  );
}

// The pre-entry return (ルーティングハブへ週を使わずに戻る): gives back the week the dispatch spent on a destination whose
// content has not started (routingUnstartedWeek.mjs), whichever screen the save shows, in one write. Refuses 409
// otherwise. The errand and study circle card rooms keep this week's three offers on the save, so coming back the same
// week shows the same cards; craft pins and the concert hall's custom BGM set or cleared there stay too.
// The academy map whose event has ended stands on a used week: the save goes back to the hub with the week kept, so
// `routing_week_return.returned` is what tells the two ways back apart.
export async function revertPreEntryRoutingWeek({ root }) {
  if (!root) throw new Error('root is required');
  const storage = createStorageApi({ root });
  const state = await readRuntimeState(storage);
  const plan = await planRoutingWeekReturn({
    state,
    readJsonIfExists: (relativePath) => storage.readJsonIfExists(relativePath)
  });
  if (!plan.returned && readAcademyMapOutingAfterEvent(state) !== null) {
    const nextState = {
      ...state,
      current_screen: ROUTING_HUB_SCREEN,
      current_interaction_character_id: null,
      pending_interaction_context: null
    };
    await writeRuntimeState(storage, nextState);
    return {
      state: nextState,
      elapsed_weeks: nextState.elapsed_weeks,
      routing_week_return: routingWeekReturnSummary(plan),
      transition: { next_screen: ROUTING_HUB_SCREEN }
    };
  }
  if (!plan.returned) throw preEntryReturnRefusal(state, plan);
  await writeRuntimeState(storage, plan.state);
  return {
    state: plan.state,
    elapsed_weeks: plan.state.elapsed_weeks,
    routing_week_return: routingWeekReturnSummary(plan),
    reverted_progression: plan.progression,
    transition: { next_screen: 'interaction' }
  };
}

async function characterIdsWithProfiles(root) {
  const storage = createStorageApi({ root });
  const charactersDir = storage.paths.characterContentRoot;
  const entries = await fs.readdir(charactersDir, { withFileTypes: true }).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  const characterIds = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!/^character_\d{3}$/.test(entry.name)) continue;
    characterIds.push(entry.name);
  }
  return characterIds.sort();
}

export function compareCharacterMemoryPriority(left, right) {
  return (
    right.count - left.count
    || right.latestMtimeMs - left.latestMtimeMs
    || left.characterId.localeCompare(right.characterId)
  );
}

export async function summarizeCharacterMemory(rootOrStorage, characterId) {
  const storage = storageApiFor(rootOrStorage);
  const collection = isHomunculusIdFormat(characterId) ? 'homunculi' : 'characters';
  const memoryDir = await storage.resolveReadPath(`game_data/${collection}/${characterId}/memory`);
  try {
    const fileNames = (await fs.readdir(memoryDir)).filter((name) => name.endsWith('.json')).sort();
    let latestMtimeMs = 0;
    for (const name of fileNames) {
      const stat = await fs.stat(path.join(memoryDir, name));
      latestMtimeMs = Math.max(latestMtimeMs, stat.mtimeMs);
    }
    return { characterId, count: fileNames.length, latestMtimeMs, fileNames };
  } catch (error) {
    if (error?.code === 'ENOENT') return { characterId, count: 0, latestMtimeMs: 0, fileNames: [] };
    throw error;
  }
}

async function sortedCharacterMemorySummaries(root, characterIds) {
  const summaries = await Promise.all(characterIds.map((characterId) => summarizeCharacterMemory(root, characterId)));
  summaries.sort(compareCharacterMemoryPriority);
  return summaries;
}

// Whether an id can stand as a presented candidate: an academy person or a child of the atelier.
export function isGraduationCandidateId(id) {
  return typeof id === 'string' && (CHARACTER_ID_PATTERN.test(id) || isHomunculusIdFormat(id));
}

// The candidates the routing graduation guide presents: the top `limit` academy people by memory count desc, latest memory
// file mtime desc, id asc, then every active child of the atelier in the same order. Fewer than `limit` people are
// returned when the roster is smaller; a farewelled child is not among the children.
export async function selectGraduationEndingCharacterIds(root, { limit } = {}) {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error('selectGraduationEndingCharacterIds requires a positive integer limit');
  }
  const people = await sortedCharacterMemorySummaries(root, await characterIdsWithProfiles(root));
  const children = await sortedCharacterMemorySummaries(root, [...await loadActiveHomunculusIdSet({ storage: storageApiFor(root) })]);
  return [...people.slice(0, limit), ...children].map((summary) => summary.characterId);
}

// Reads the routing graduation guide phase state. Absent = not in the guide (null). Present-but-malformed
// fail-fasts (no silent fallback / default), so a corrupt guide state is a loud error rather than a silent
// skip of the graduation flow.
export function readRoutingGraduationGuide(state) {
  if (!Object.prototype.hasOwnProperty.call(state ?? {}, ROUTING_GRADUATION_GUIDE_STATE_KEY)) return null;
  const value = state[ROUTING_GRADUATION_GUIDE_STATE_KEY];
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routing_graduation_guide must be an object or null');
  }
  const ids = value.candidate_character_ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('routing_graduation_guide.candidate_character_ids must be a non-empty array');
  }
  const candidateCharacterIds = ids.map((id) => {
    const normalized = String(id ?? '').trim();
    if (!isGraduationCandidateId(normalized)) {
      throw new Error(`routing_graduation_guide.candidate_character_ids has an invalid id: ${id}`);
    }
    return normalized;
  });
  if (new Set(candidateCharacterIds).size !== candidateCharacterIds.length) {
    throw new Error('routing_graduation_guide.candidate_character_ids must not contain duplicates');
  }
  const startedAt = String(value.started_at ?? '').trim();
  if (!startedAt) throw new Error('routing_graduation_guide.started_at is required');
  return { candidate_character_ids: candidateCharacterIds, started_at: startedAt };
}

// Validates that the routing graduation guide can hand over to the ending conversation now, and returns the guide.
// Fail-fasts when the guide is not active, the ending already completed, or elapsed_weeks is off the guide week: the
// guide runs at GRADUATION_ENDING_WEEK - 1 (displayed as the graduation week) and the ending conversation is held in
// that same week, so a stray start cannot silently mis-count.
function assertGraduationGuideHandover(state) {
  const guide = readRoutingGraduationGuide(state);
  if (!guide) throw new Error('routing graduation guide is not active');
  if (state.ending_completed) throw new Error('graduation ending is already completed');
  if (state.elapsed_weeks !== GRADUATION_ENDING_WEEK - 1) {
    throw new Error(`graduation ending must start at elapsed_weeks ${GRADUATION_ENDING_WEEK - 1}: ${state.elapsed_weeks}`);
  }
  return guide;
}

// The ending flags for the chosen partner, and the guide phase cleared, on one runtime state.
function markGraduationEndingStarted(state, characterId, now) {
  state.ending_started = true;
  state.ending_completed = false;
  state.ending_character_id = characterId;
  state.global_flags[GRADUATION_ENDING_FLAG_ID] = true;
  state.global_flags[GRADUATION_ENDING_COMPLETED_FLAG_ID] = false;
  state.event_flag_sources[GRADUATION_ENDING_FLAG_ID] = {
    character_id: characterId,
    source_type: 'graduation_ending',
    achieved_at: now
  };
  delete state.event_completion_sources[GRADUATION_ENDING_COMPLETED_FLAG_ID];
  delete state[ROUTING_GRADUATION_GUIDE_STATE_KEY];
}

// The state startEventFlagInteraction wrote, with the ending flags and the guide week re-asserted over it.
function graduationStartedState(startedState, { elapsedWeeks, characterId }) {
  const nextState = normalizeGraduationState(startedState);
  nextState.elapsed_weeks = elapsedWeeks;
  nextState.ending_started = true;
  nextState.ending_completed = false;
  nextState.ending_character_id = characterId;
  nextState.global_flags[GRADUATION_ENDING_COMPLETED_FLAG_ID] = false;
  delete nextState[ROUTING_GRADUATION_GUIDE_STATE_KEY];
  return nextState;
}

// What startGraduationEndingConversationForCharacter writes besides the state, for the `undo` of its commit: the partner's
// own storage, which it creates where the save has none. A child of the atelier always has its own.
export function graduationPartnerStoragePaths({ characterId }) {
  if (isHomunculusIdFormat(characterId)) return [];
  return ['flags.json', 'skills.json', 'affinity.json', 'memory', 'work_records'].map((leaf) => `game_data/characters/${characterId}/${leaf}`);
}

// Starts the graduation event for an academy person or a child of the atelier the guide presented (routing phase 2): starts the
// graduation event-flag interaction and clears the guide phase state in the same runtime-state write as
// the ending flags. Fail-fasts when the selection is not one of the presented memory-ranked candidates, so a stray
// selection cannot start an off-list ending. An academy person's graduation moves to the event's location; a child's is held
// in the atelier, which is not a field location, so the location stays (the atelier scene is injected into the conversation).
// The 案内人 herself starts through startGuideGraduationConversation.
export async function startGraduationEndingConversationForCharacter({
  root,
  authoringRoot = root,
  characterId,
  now = new Date().toISOString()
}) {
  const normalizedCharacterId = String(characterId ?? '').trim();
  if (!isGraduationCandidateId(normalizedCharacterId)) {
    throw new Error(`graduation guide selection must be a character or homunculus id: ${characterId}`);
  }
  const isChild = isHomunculusIdFormat(normalizedCharacterId);
  const state = normalizeGraduationState(await readRuntimeState(root));
  const guide = assertGraduationGuideHandover(state);
  if (!guide.candidate_character_ids.includes(normalizedCharacterId)) {
    throw new Error(`graduation guide selection is not a presented candidate: ${normalizedCharacterId}`);
  }
  if (!isChild) {
    await ensureSelectableCharacterStorage({ root, authoringRoot, characterId: normalizedCharacterId });
  } else if (!(await loadActiveHomunculusIdSet({ root })).has(normalizedCharacterId)) {
    throw new Error(`graduation guide selection is not active in the atelier: ${normalizedCharacterId}`);
  }

  markGraduationEndingStarted(state, normalizedCharacterId, now);
  await writeRuntimeState(root, state);

  const started = await startEventFlagInteraction({
    root,
    flagId: GRADUATION_ENDING_FLAG_ID,
    keepCurrentLocation: isChild
  });
  const nextState = graduationStartedState(started.state, { elapsedWeeks: state.elapsed_weeks, characterId: normalizedCharacterId });
  await writeRuntimeState(root, nextState);
  return {
    route: 'graduation-ending',
    character_id: normalizedCharacterId,
    ...started,
    state: nextState
  };
}

// Starts the graduation when the player chooses the 案内人 herself (the permanent option outside the presented
// candidates, the fixed non-selectable actor id `lina`): the guide conversation itself goes on as the graduation
// conversation on the terrace. The ending flags and the graduation event context are the ones an academy person's
// start writes, but the interaction starts in place — the hub's location stays, and the active (guide) conversation
// stays active, so the conversation id and its history carry on. Fail-fasts unless the active conversation is the guide
// persona's.
export async function startGuideGraduationConversation({ root, now = new Date().toISOString() }) {
  const state = normalizeGraduationState(await readRuntimeState(root));
  assertGraduationGuideHandover(state);
  const conversationId = String(state.last_conversation_id ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
    throw new Error(`guide graduation requires the active guide conversation: ${state.last_conversation_id}`);
  }
  if (state.current_interaction_character_id !== ROUTING_PERSONA_CHARACTER_ID) {
    throw new Error(`guide graduation requires the guide persona as the active actor: ${state.current_interaction_character_id}`);
  }

  markGraduationEndingStarted(state, ROUTING_PERSONA_CHARACTER_ID, now);
  await writeRuntimeState(root, state);

  const started = await startEventFlagInteraction({
    root,
    flagId: GRADUATION_ENDING_FLAG_ID,
    keepCurrentLocation: true
  });
  const nextState = graduationStartedState(started.state, { elapsedWeeks: state.elapsed_weeks, characterId: ROUTING_PERSONA_CHARACTER_ID });
  nextState.last_conversation_id = conversationId;
  await writeRuntimeState(root, nextState);
  return {
    route: 'graduation-ending',
    character_id: ROUTING_PERSONA_CHARACTER_ID,
    conversation_id: conversationId,
    ...started,
    state: nextState
  };
}

function clearGraduationFlags(state) {
  state.global_flags[GRADUATION_ENDING_FLAG_ID] = false;
  state.global_flags[GRADUATION_ENDING_COMPLETED_FLAG_ID] = false;
  delete state.event_flag_sources[GRADUATION_ENDING_FLAG_ID];
  delete state.event_completion_sources[GRADUATION_ENDING_COMPLETED_FLAG_ID];
}

export async function setElapsedWeeksDebug({ root, elapsedWeeks }) {
  const state = normalizeGraduationState(await readRuntimeState(root));
  state.elapsed_weeks = normalizeWeekCount(elapsedWeeks);
  state.ending_started = false;
  state.ending_completed = false;
  state.ending_character_id = null;
  clearGraduationFlags(state);
  await writeRuntimeState(root, state);
  return { state };
}

export async function startNextAcademyWeek({
  root,
  now = new Date().toISOString(),
  nextScreen,
  prepareWeekState = null,
  routingWeekProgression
}) {
  if (typeof nextScreen !== 'string' || !nextScreen) throw new Error('nextScreen is required');
  if (prepareWeekState != null && typeof prepareWeekState !== 'function') throw new Error('prepareWeekState must be a function');
  const normalizedRoutingWeekProgression = normalizeRoutingWeekProgressionInput(routingWeekProgression);
  const prepareStateForWeekCommit = async (nextState, expectedElapsedWeeks) => {
    if (!prepareWeekState) return nextState;
    const preparedState = normalizeGraduationState(await prepareWeekState(nextState));
    if (preparedState.elapsed_weeks !== expectedElapsedWeeks) {
      throw new Error(`prepareWeekState changed elapsed_weeks: ${expectedElapsedWeeks} -> ${preparedState.elapsed_weeks}`);
    }
    return preparedState;
  };
  let state = normalizeGraduationState(await readRuntimeState(root));
  const existingRoutingWeekProgression = findRoutingWeekProgression(state, normalizedRoutingWeekProgression.idempotency_key);
  if (existingRoutingWeekProgression?.phase === ROUTING_WEEK_PROGRESSION_PHASE_APPLIED) {
    return {
      route: existingRoutingWeekProgression.route,
      state,
      routing_week_progression: {
        ...existingRoutingWeekProgression,
        status: 'already_applied'
      }
    };
  }
  const previousElapsedWeeks = state.elapsed_weeks;
  state.elapsed_weeks += 1;
  const targetElapsedWeeks = state.elapsed_weeks;
  // The week never advances into graduation: the routing graduation guide is created at hub start (the displayed
  // graduation week runs entirely as the guide) and the ending conversation is held in that same week. A progression
  // that would reach the graduation week is a wiring bug (a dispatch reached while the guide should be active) —
  // fail-fast before any write.
  if (targetElapsedWeeks >= GRADUATION_ENDING_WEEK) {
    throw routingWeekProgressionError(
      `routing week progression must not advance into graduation: ${previousElapsedWeeks} -> ${targetElapsedWeeks}`
    );
  }

  state.current_screen = nextScreen;
  state = await prepareStateForWeekCommit(state, targetElapsedWeeks);
  state = completeRoutingWeekProgression(state, normalizedRoutingWeekProgression, { route: nextScreen, now });
  await writeRuntimeState(root, state);
  return {
    route: nextScreen,
    state,
    routing_week_progression: {
      status: 'applied',
      ...state.routing_week_progressions.at(-1)
    }
  };
}

export function isGraduationEndingContext(state, conversation) {
  const pendingFlagId = state?.pending_interaction_context?.event_flag_id ?? null;
  const conversationFlagId = conversation?.event_flag_id ?? null;
  return pendingFlagId === GRADUATION_ENDING_FLAG_ID || conversationFlagId === GRADUATION_ENDING_FLAG_ID;
}

// The single predicate for an in-flight graduation phase 2 (ending) conversation: the ending has begun, is
// not yet completed, and the graduation ending event context is still pending on the interaction. It is the
// one definition shared by slot load (entry-state preservation), the load/slots re-entry contract, and the
// routing hub-start guard, so those consumers never drift into separate ad-hoc checks. A completed ending
// clears pending_interaction_context (and sets ending_completed), so this is false once graduation finishes.
export function isInFlightGraduationPhase2(state) {
  return state?.ending_started === true
    && state?.ending_completed !== true
    && (state?.pending_interaction_context?.event_flag_id ?? null) === GRADUATION_ENDING_FLAG_ID;
}

// The in-flight graduation is the 案内人's own (the guide conversation going on as the graduation conversation on the
// terrace): the single predicate the turn routes (the terrace scene) share.
export function isGuideGraduationInFlight(state) {
  return isInFlightGraduationPhase2(state) && state.current_interaction_character_id === ROUTING_PERSONA_CHARACTER_ID;
}

// The in-flight graduation is held in the atelier with one of its children: the predicate the opening, the turns and the
// re-entry share.
export function isAtelierGraduationInFlight(state) {
  return isInFlightGraduationPhase2(state) && isHomunculusIdFormat(state.current_interaction_character_id);
}

export function markGraduationEndingComplete(state) {
  const nextState = normalizeGraduationState(state);
  nextState.ending_started = true;
  nextState.ending_completed = true;
  nextState.current_screen = 'title';
  nextState.global_flags[GRADUATION_ENDING_COMPLETED_FLAG_ID] = true;
  return nextState;
}
