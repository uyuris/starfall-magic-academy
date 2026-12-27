// Whether the save stands on a week the routing dispatch spent on a destination whose content has not started yet.
// This is the one definition: slot load and the pre-entry return API both ask here, and no destination keeps a judgment
// of its own elsewhere.
//
// The judgment reads only what the save already holds: the latest applied week progression (passed in by the caller),
// this week's content result, the markers of started content, this week's lounge record, and the one conversation record
// last_conversation_id names.
// A malformed value among them throws — it is never read as "started" or "not started".

import { isAcademyMapRegion, routingDestinations } from './routingDestinations.mjs';
import { resolveRoutingDestinationDispatch, ROUTING_TITLE_DESTINATION_ID } from './routingDispatch.mjs';
import {
  DUNGEON_SOURCE_TYPE,
  ERRAND_SOURCE_TYPE,
  HOMUNCULUS_SOURCE_TYPE,
  ROUTING_HUB_SOURCE_TYPE,
  STUDY_CIRCLE_SOURCE_TYPE
} from './routingMetaContext.mjs';
import {
  ROUTING_CONTENT_RESULT_STATE_KEY,
  ROUTING_TRAINING_WEEK_ACCUMULATOR_STATE_KEY,
  readRoutingContentResult
} from './routingContentResult.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from './routingPersona.mjs';
import { readActiveRoutingLounge, ROUTING_ACTIVE_LOUNGE_STATE_KEY } from './routingLounge.mjs';
import { validateLoungeGroupRecord } from './llm/loungeGroupRecord.mjs';
import { readArenaTournamentSlot, ARENA_TOURNAMENT_STATE_KEY } from './arena/arenaTournament.mjs';
import {
  readActiveRoutingErrand,
  readErrandInterruptedWeek,
  ROUTING_ACTIVE_ERRAND_STATE_KEY,
  ROUTING_ERRAND_INTERRUPTED_WEEK_STATE_KEY
} from './routingErrands.mjs';
import {
  readActiveRoutingStudyCircle,
  readStudyCircleInterruptedWeek,
  ROUTING_ACTIVE_STUDY_CIRCLE_STATE_KEY,
  ROUTING_STUDY_CIRCLE_INTERRUPTED_WEEK_STATE_KEY
} from './routingStudyCircle.mjs';
import {
  readAuctionSlotForWeek,
  readConsignmentForWeek,
  ROUTING_AUCTION_CONSIGNMENT_STATE_KEY,
  ROUTING_AUCTION_STATE_KEY
} from './routingAuction.mjs';
import {
  ROUTING_ATELIER_ACTIVE_CONVERSATION_STATE_KEY,
  ROUTING_ATELIER_CONVERSATION_SPENT_WEEK_STATE_KEY,
  readActiveAtelierConversation,
  readAtelierConversationSpentWeek
} from './homunculusAtelierVisit.mjs';

export const UNSTARTED_WEEK_REASONS = Object.freeze({
  noDeparture: 'no_departure',
  contentResult: 'content_result',
  contentStarted: 'content_started',
  hubStarted: 'hub_started'
});

function unstartedWeekError(message) {
  const error = new Error(`unstarted routing week: ${message}`);
  error.code = 'INVALID_ROUTING_WEEK_STATE';
  error.errorCode = 'invalid_routing_week_state';
  error.statusCode = 500;
  return error;
}

// ----- this week's academy map outing -----

const ACADEMY_MAP_SCREENS = Object.freeze(['academy-map', 'field']);

// The academy map departure of a week: { week, map_region, event_conversation_id }. map_region is the side the departure
// was judged to open on, and event_conversation_id the event conversation that was held on the way to the map, null until
// one has ended. The departure writes it in the same write that spends the week.
export const ROUTING_ACADEMY_MAP_OUTING_STATE_KEY = 'routing_academy_map_outing';

export function newAcademyMapOuting({ week, mapRegion }) {
  return validateAcademyMapOuting({ week, map_region: mapRegion, event_conversation_id: null });
}

function validateAcademyMapOuting(value) {
  const label = ROUTING_ACADEMY_MAP_OUTING_STATE_KEY;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unstartedWeekError(`${label} must be an object`);
  if (!Number.isInteger(value.week) || value.week < 1) throw unstartedWeekError(`${label}.week must be a positive integer: ${JSON.stringify(value.week)}`);
  if (!isAcademyMapRegion(value.map_region)) throw unstartedWeekError(`${label}.map_region is unknown: ${JSON.stringify(value.map_region)}`);
  const conversationId = value.event_conversation_id;
  if (conversationId !== null && (typeof conversationId !== 'string' || !/^conv_[A-Za-z0-9_-]+$/.test(conversationId))) {
    throw unstartedWeekError(`${label}.event_conversation_id is invalid: ${JSON.stringify(conversationId)}`);
  }
  return value;
}

// This week's academy map outing, or null when this week's departure was not to the academy map.
export function readAcademyMapOutingOfThisWeek(state) {
  const value = state[ROUTING_ACADEMY_MAP_OUTING_STATE_KEY];
  if (value === null || value === undefined) return null;
  const outing = validateAcademyMapOuting(value);
  return outing.week === state.elapsed_weeks ? outing : null;
}

// This week's outing while its map is the open screen, or null. An event started now is met on the way to that map.
export function readOpenAcademyMapOuting(state) {
  return ACADEMY_MAP_SCREENS.includes(state.current_screen) ? readAcademyMapOutingOfThisWeek(state) : null;
}

// The open outing whose event has ended, or null: the map stands on a used week, and no other event starts on it.
export function readAcademyMapOutingAfterEvent(state) {
  const outing = readOpenAcademyMapOuting(state);
  return outing !== null && outing.event_conversation_id !== null ? outing : null;
}

// The week of this week's training accumulator: every routing training day leaves the accumulator (or, on the last
// day and on a skip, the week's content result), so a present accumulator of this week is a trained day.
function trainedThisWeek(state, week) {
  const accumulator = state[ROUTING_TRAINING_WEEK_ACCUMULATOR_STATE_KEY];
  if (accumulator === null || accumulator === undefined) return false;
  if (typeof accumulator !== 'object' || Array.isArray(accumulator) || !Number.isInteger(accumulator.week) || accumulator.week < 0) {
    throw unstartedWeekError(`${ROUTING_TRAINING_WEEK_ACCUMULATOR_STATE_KEY} must be an object with a non-negative integer week`);
  }
  return accumulator.week === week;
}

// The lounge pointer is written by the entry alone; the talk starts with its first recorded utterance.
async function loungeTalkStartedThisWeek(state, week, readJsonIfExists) {
  const active = readActiveRoutingLounge(state);
  if (active?.week !== week) return false;
  const record = await readJsonIfExists(`game_data/logs/lounge/${active.conversation_id}.json`);
  if (record === null) throw unstartedWeekError(`the lounge record is missing: ${active.conversation_id}`);
  return validateLoungeGroupRecord(record).messages.length > 0;
}

// The state key that holds started content of this week, or null. The save counts as started by any of them, whichever
// destination the departure names: another window can start one on a week that departed elsewhere, and none can be left
// behind on a week given back. The stay destinations (workshop / alchemy / library / concert_hall) leave nothing but this
// week's content result, and an academy map conversation nothing but its record; judgeUnstartedRoutingWeek reads both. The
// event held on the way to the map stays on the outing, because the next conversation start clears last_conversation_id.
async function startedContentKey({ state, week, readJsonIfExists }) {
  if (state.dungeon_run != null) return 'dungeon_run';
  if (readActiveRoutingErrand(state)?.week === week) return ROUTING_ACTIVE_ERRAND_STATE_KEY;
  if (readErrandInterruptedWeek(state) === week) return ROUTING_ERRAND_INTERRUPTED_WEEK_STATE_KEY;
  if (readActiveRoutingStudyCircle(state)?.week === week) return ROUTING_ACTIVE_STUDY_CIRCLE_STATE_KEY;
  if (readStudyCircleInterruptedWeek(state) === week) return ROUTING_STUDY_CIRCLE_INTERRUPTED_WEEK_STATE_KEY;
  if (readActiveAtelierConversation(state)?.week === week) return ROUTING_ATELIER_ACTIVE_CONVERSATION_STATE_KEY;
  if (readAtelierConversationSpentWeek(state) === week) return ROUTING_ATELIER_CONVERSATION_SPENT_WEEK_STATE_KEY;
  if (trainedThisWeek(state, week)) return ROUTING_TRAINING_WEEK_ACCUMULATOR_STATE_KEY;
  if (readArenaTournamentSlot(state)?.week === week) return ARENA_TOURNAMENT_STATE_KEY;
  if (readAuctionSlotForWeek(state, week) !== null) return ROUTING_AUCTION_STATE_KEY;
  if (readConsignmentForWeek(state, week) !== null) return ROUTING_AUCTION_CONSIGNMENT_STATE_KEY;
  if (readAcademyMapOutingOfThisWeek(state)?.event_conversation_id != null) return ROUTING_ACADEMY_MAP_OUTING_STATE_KEY;
  return await loungeTalkStartedThisWeek(state, week, readJsonIfExists) ? ROUTING_ACTIVE_LOUNGE_STATE_KEY : null;
}

// Whether a departure to the destination spends a week: every routing destination but the wrap-up to the title.
export function isReturnableRoutingDestination(destinationId) {
  return destinationId !== ROUTING_TITLE_DESTINATION_ID && routingDestinations.some(({ id }) => id === destinationId);
}

// The conversations whose start writes a marker of its own right after the conversation. A start that failed between the
// two writes leaves the conversation alone, and its week is unstarted; a start that succeeded is told by the marker, and
// later by the week's content result or the interrupted week. So the record of one of these does not say "started".
function isConversationStartedByMarker(sourceType) {
  return [ERRAND_SOURCE_TYPE, STUDY_CIRCLE_SOURCE_TYPE, HOMUNCULUS_SOURCE_TYPE, DUNGEON_SOURCE_TYPE].includes(sourceType);
}

// The conversation last_conversation_id names, as { sourceType, weekAtStart }, or null when it names none. Its start week
// and source stay on the record after the content is discarded.
async function lastConversationStart(state, readJsonIfExists) {
  const id = state.last_conversation_id;
  if (id === null || id === undefined) return null;
  if (typeof id !== 'string' || !/^conv_[A-Za-z0-9_-]+$/.test(id)) {
    throw unstartedWeekError(`last_conversation_id is invalid: ${JSON.stringify(id)}`);
  }
  const record = await readJsonIfExists(`game_data/logs/conversations/${id}.json`);
  if (record === null) throw unstartedWeekError(`the last conversation record is missing: ${id}`);
  const weekAtStart = record.academy_elapsed_weeks_at_start;
  if (!Number.isInteger(weekAtStart) || weekAtStart < 0) {
    throw unstartedWeekError(`conversation ${id} has no start week: ${JSON.stringify(weekAtStart)}`);
  }
  if (typeof record.source_type !== 'string' || !record.source_type) {
    throw unstartedWeekError(`conversation ${id} has no source_type`);
  }
  return { sourceType: record.source_type, weekAtStart };
}

// Judges the save. `progression` is the latest applied routing week progression (or null); `readJsonIfExists` reads a
// game_data path of the same save (null when absent). Answers { unstarted: true } or { unstarted: false, reason, held }.
export async function judgeUnstartedRoutingWeek({ state, progression, readJsonIfExists }) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw unstartedWeekError('runtime state is required');
  if (typeof readJsonIfExists !== 'function') throw new Error('readJsonIfExists is required');
  const started = (reason, held = null) => ({ unstarted: false, reason, held });
  const { noDeparture, contentResult, contentStarted, hubStarted } = UNSTARTED_WEEK_REASONS;
  if (progression === null) return started(noDeparture);
  const week = state.elapsed_weeks;
  if (!Number.isInteger(week) || week < 0) throw unstartedWeekError(`elapsed_weeks must be a non-negative integer: ${JSON.stringify(week)}`);
  if (progression.elapsed_weeks !== week) return started(noDeparture);
  if (week < 1) throw unstartedWeekError('a departure spends a week, so elapsed_weeks must be at least 1');
  const { destination_id: destinationId, route } = progression;
  if (!isReturnableRoutingDestination(destinationId)) throw unstartedWeekError(`the departure names no week-advancing destination: ${destinationId}`);
  if (route !== resolveRoutingDestinationDispatch(destinationId).next_screen) {
    throw unstartedWeekError(`the departure to ${destinationId} has another destination's route: ${route}`);
  }

  if (readRoutingContentResult(state)?.week === week) return started(contentResult, ROUTING_CONTENT_RESULT_STATE_KEY);
  const held = await startedContentKey({ state, week, readJsonIfExists });
  if (held !== null) return started(contentStarted, held);

  // The next hub's conversation starts on the week the content left behind, so a hub conversation of this week means the
  // week was used, whatever the destination. A returned week also stands on such a hub (the one that sent the player
  // out), which is what keeps a second return from giving back another week.
  const last = await lastConversationStart(state, readJsonIfExists);
  if (last !== null) {
    if (last.weekAtStart > week) throw unstartedWeekError(`the last conversation started in a later week: ${last.weekAtStart} > ${week}`);
    if (last.weekAtStart < week || isConversationStartedByMarker(last.sourceType)) return { unstarted: true };
    return started(last.sourceType === ROUTING_HUB_SOURCE_TYPE ? hubStarted : contentStarted, 'last_conversation_id');
  }
  // No last conversation: a conversation start cleared it and no first line arrived. On the academy map only the
  // interacting character tells a map conversation from a hub start that came after one, so anything but a map
  // character stays on the side that is not returned.
  if (destinationId === 'academy-map') {
    const actor = state.current_interaction_character_id;
    if (actor === null || actor === undefined || actor === ROUTING_PERSONA_CHARACTER_ID) return started(hubStarted, 'last_conversation_id');
  }
  return { unstarted: true };
}

// ----- a conversation start whose first line never arrived -----

const SESSION_KEYS = Object.freeze([
  'current_screen',
  'current_interaction_character_id',
  'pending_interaction_context',
  'last_conversation_id'
]);
const EVENT_START_PLACE_KEYS = Object.freeze(['current_location_id', 'current_location_visible_situation']);
const EVENT_START_RECORD_KEYS = Object.freeze(['global_flags', 'event_flag_sources', 'event_completion_sources']);

function sameSession(left, right) {
  return left.elapsed_weeks === right.elapsed_weeks
    && SESSION_KEYS.every((key) => JSON.stringify(left[key] ?? null) === JSON.stringify(right[key] ?? null));
}

// `current` with the entries of `keys` that the start changed put back to `before`. An entry the start left alone, or
// one written again since, keeps its current value.
function withStartUndone({ current, before, after, keys }) {
  const same = (left, right, key) => Object.hasOwn(left, key) === Object.hasOwn(right, key)
    && JSON.stringify(left[key]) === JSON.stringify(right[key]);
  const restored = { ...current };
  for (const key of keys) {
    if (same(before, after, key) || !same(current, after, key)) continue;
    if (Object.hasOwn(before, key)) restored[key] = before[key];
    else delete restored[key];
  }
  return restored;
}

// `current` without what a conversation start wrote. `before` / `after` are the states around the start; only what differs
// between them goes back, the event marks entry by entry, so what other work wrote since stays.
function withConversationStartUndone({ current, before, after, includeEventStart }) {
  const keys = includeEventStart ? [...SESSION_KEYS, ...EVENT_START_PLACE_KEYS] : SESSION_KEYS;
  const restored = withStartUndone({ current, before, after, keys });
  for (const key of includeEventStart ? EVENT_START_RECORD_KEYS : []) {
    const marks = { current: current[key] ?? {}, before: before[key] ?? {}, after: after[key] ?? {} };
    const undone = withStartUndone({ ...marks, keys: Object.keys({ ...marks.before, ...marks.after }) });
    if (Object.keys(undone).length > 0 || Object.hasOwn(before, key)) restored[key] = undone;
    else delete restored[key];
  }
  return restored;
}

// Undoes a conversation start on `save` in one commit, which reads the save as it is now. When the save no longer stands
// on that start (another start took over), nothing is written; when another save was opened, the commit refuses.
async function restoreConversationStart({ save, before, after, includeEventStart }) {
  await save.commit(async () => {
    const current = await save.storage.readJson('game_data/runtime_state.json');
    if (!sameSession(current, after)) return;
    await save.storage.writeJson('game_data/runtime_state.json', withConversationStartUndone({ current, before, after, includeEventStart }));
  });
}

// Runs the work that follows a conversation start (`open`: providers and first line) and restores the start when it
// fails. `save` is the save the start was written on (server/conversationTurnExclusion.mjs captureSave); `before` and
// `after` are its states around the start, read and written in the start's own commit. `open` runs outside any commit.
// `includeEventStart` also undoes the place and the marks an event start writes.
export async function openStartedConversation({ save, before, after, includeEventStart = false, open }) {
  try {
    return await open();
  } catch (error) {
    await restoreConversationStart({ save, before, after, includeEventStart });
    throw error;
  }
}

// The academy map starts a conversation in one request and asks for its first line in the next, so the state before the
// start is kept here, in this process, between the two. A server that stops in between loses nothing the load needs:
// the judgment above reads the save as unstarted.
const academyMapStarts = new Map();

export function rememberAcademyMapConversationStart({ root, before, after }) {
  const previous = academyMapStarts.get(root) ?? null;
  // Choosing again before any first line arrived still goes back to the map the first choice left, with what other work
  // wrote between the two choices.
  if (previous !== null && sameSession(before, previous.after)) {
    academyMapStarts.set(root, { before: withConversationStartUndone({ current: before, ...previous, includeEventStart: true }), after });
    return;
  }
  if (ACADEMY_MAP_SCREENS.includes(before.current_screen)) academyMapStarts.set(root, { before, after });
  else academyMapStarts.delete(root);
}

// Runs the first line of the academy map conversation started last on `save`, restoring the map when it fails.
export async function openAcademyMapConversation({ save, open }) {
  const { root } = save;
  const start = academyMapStarts.get(root) ?? null;
  if (start === null) return await open();
  try {
    return await openStartedConversation({ save, before: start.before, after: start.after, includeEventStart: true, open });
  } finally {
    if (academyMapStarts.get(root) === start) academyMapStarts.delete(root);
  }
}
