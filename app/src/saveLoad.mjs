import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeJsonFileAtomic } from './storage.mjs';
import { ROUTING_HUB_SCREEN } from './playMode.mjs';
import { runtimePathsManifestFilename } from './runtimePaths.mjs';
import { isInFlightGraduationPhase2, planRoutingWeekReturn, routingWeekReturnSummary } from './graduationEnding.mjs';
import { readArenaTournamentSlot } from './arena/arenaTournament.mjs';
import { withActiveErrandInterrupted } from './routingErrands.mjs';
import { withActiveStudyCircleInterrupted } from './routingStudyCircle.mjs';
import { withActiveAtelierConversationInterrupted } from './homunculusAtelierVisit.mjs';
import {
  assertValidSlotId,
  normalizeSlotActivePlayModeForRead,
  initializeNewPlayArea,
  isValidSlot,
  listValidSlotIds,
  readValidActiveSlotId,
  readSlotMeta,
  readSlotPlayedAt,
  refreshSlotMetaFromRuntime,
  resolveDeletedSlotsRoot,
  resolvePlayRoot,
  resolveSlotProjectRoot,
  setActiveSlot,
  writeSlotMeta
} from './playSession.mjs';
import { resolveSlotFinalizeStagingRoot } from './routingFinalizeQueue.mjs';
import { FOOTPRINT_SUMMARY_INCOMPATIBLE_ERROR_CODE, readFootprintSummary } from './llm/footprintSummary.mjs';
import { CONCERT_HALL_PIECES_INCOMPATIBLE_ERROR_CODE, CONCERT_HALL_PIECES_PATH, validateConcertHallPieces } from './concertHallPieces.mjs';
import { ROUTING_CONVERSATION_POINTER_MISSING_ERROR_CODE, assertUnconsumedRoutingConversationPointerPresent } from './routingMetaContext.mjs';
import { PLAY_SEED_INVALID_ERROR_CODE, readPlaySeed } from './playSeed.mjs';
import { withSlotMutationLock } from './slotMutationLock.mjs';

async function readJson(fullPath) {
  return JSON.parse(await fs.readFile(fullPath, 'utf8'));
}

async function readJsonIfExists(fullPath) {
  try {
    return await readJson(fullPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

const SAVE_SLOT_NOTE_MAX_LENGTH = 2000;

function normalizeSaveSlotPlayerNote(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, SAVE_SLOT_NOTE_MAX_LENGTH);
}

function slotLabelFor(slotId) {
  return slotId.replaceAll('_', ' ');
}

function activeGameDataLink(root) {
  return path.join(resolvePlayRoot(root), 'game_data');
}

function activeSlotFile(root) {
  return path.join(resolvePlayRoot(root), 'active_slot.json');
}

async function readRuntimeStateForSlot(root, slotId) {
  return await readJson(path.join(resolveSlotProjectRoot(root, slotId), 'game_data/runtime_state.json'));
}

// The slot's 奏楽堂 shelf, when the slot holds one, must meet the current schema; a shelf in an older shape
// throws the degraded slot_concert_hall_pieces_incompatible error (never read forward). An absent shelf is the
// honest empty state.
async function assertSlotConcertHallPiecesCompatible(root, slotId) {
  const surfacePath = path.join(resolveSlotProjectRoot(root, slotId), CONCERT_HALL_PIECES_PATH);
  if (!(await pathExists(surfacePath))) return;
  validateConcertHallPieces(await readJson(surfacePath));
}

// The stored-surface compatibility checks shared by listing, load and the active-slot routing read: the
// play seed, the routing conversation pointer, the footprint summary shape and the 奏楽堂 shelf schema. Each failure
// is one of the closed degraded codes.
async function assertSlotStoredSurfacesCompatible(root, slotId, state) {
  readPlaySeed(state);
  assertUnconsumedRoutingConversationPointerPresent(state);
  readFootprintSummary(state);
  await assertSlotConcertHallPiecesCompatible(root, slotId);
}

// Read a slot's runtime_state for entry-contract resolution (the load/slots screen routing reads it to decide
// whether the slot is mid graduation phase 2). Validates the slot id and existence with the same fail-fast the
// other slot-scoped reads use; never returns a default state. A slot whose stored surfaces fail the
// compatibility checks throws the degraded error, so load rejects the slot and an active one resolves
// incompatible.
export async function readSaveSlotRuntimeState({ root, slotId }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  const normalizedSlotId = assertValidSlotId(slotId);
  if (!(await isValidSlot(root, normalizedSlotId))) throw invalidSlotError(normalizedSlotId);
  const state = await readRuntimeStateForSlot(root, normalizedSlotId);
  await assertSlotStoredSurfacesCompatible(root, normalizedSlotId, state);
  return state;
}

async function updateRuntimeStateForSlot(root, slotId, updater) {
  const statePath = path.join(resolveSlotProjectRoot(root, slotId), 'game_data/runtime_state.json');
  const current = await readJson(statePath);
  const next = await updater(current);
  await writeJsonFileAtomic(statePath, next);
  return next;
}

// The closed set of compatibility errors that make a slot degraded (listable-but-not-loadable) instead of
// bricking the whole listing: the read-normalizer errors for a slot whose persisted play_mode is not routing or whose
// routing variant is missing, a runtime_state without a valid play seed, one that predates the routing conversation
// pointer or holds a footprint summary in another shape, and a 奏楽堂 shelf that does not meet the current schema.
// Every other throw — I/O errors, JSON parse errors, unknown invariants — propagates unchanged (no catch-all,
// fail-fast preserved).
const DEGRADED_SLOT_ERROR_CODES = Object.freeze([
  'slot_play_mode_missing',
  'slot_play_mode_invalid',
  'slot_routing_persona_variant_missing',
  PLAY_SEED_INVALID_ERROR_CODE,
  ROUTING_CONVERSATION_POINTER_MISSING_ERROR_CODE,
  FOOTPRINT_SUMMARY_INCOMPATIBLE_ERROR_CODE,
  CONCERT_HALL_PIECES_INCOMPATIBLE_ERROR_CODE
]);

export function isDegradedSlotError(error) {
  return DEGRADED_SLOT_ERROR_CODES.includes(error?.errorCode);
}

// A degraded slot entry: load-incompatible but deletable. Carries only display metadata read directly from
// meta.json (never a play_mode-dependent derivation) plus the machine-readable compatibility reason. The
// "load impossible / delete possible" contract is fixed by the entry's presence in incompatible_slots; it is
// not duplicated as flags on the entry. updated_at is the slot's 最後に遊んだ時刻 (readSlotPlayedAt).
function degradedSlotEntry(slotId, meta, error, playedAt) {
  return {
    slot_id: slotId,
    compatibility: { error_code: error.errorCode, message: error.message },
    note: meta.player_note ?? '',
    updated_at: playedAt
  };
}

// updated_at is the slot's 最後に遊んだ時刻 (readSlotPlayedAt), the time the load screen shows and orders by.
function slotSummary(meta, playedAt) {
  const slotId = meta.slot_id;
  // Slot listing is a pure read: a stale out-of-closed-set variant is surfaced raw (read-tolerant), so
  // an existing save with a pre-replacement persona still lists rather than 400-ing the whole list.
  const activePlayMode = normalizeSlotActivePlayModeForRead({
    playMode: meta.play_mode,
    routingPersonaVariant: meta.routing_persona_variant
  }, slotId);
  return {
    slot_id: slotId,
    label: meta.label,
    created_at: meta.created_at,
    updated_at: playedAt,
    player_note: meta.player_note ?? '',
    current_location_id: meta.current_location_id ?? null,
    current_screen: meta.current_screen ?? null,
    graduation_completed: meta.graduation_completed === true,
    play_mode: activePlayMode.mode,
    routing_persona_variant: activePlayMode.routing_persona_variant
  };
}

async function readGraduationCompletedForSlot(root, slotId) {
  const state = await readRuntimeStateForSlot(root, slotId).catch(() => null);
  return state?.ending_completed === true;
}

function invalidSlotError(slotId) {
  const error = new Error(`invalid slot: ${slotId}`);
  error.code = 'INVALID_SLOT';
  error.errorCode = 'invalid_slot';
  error.statusCode = 400;
  return error;
}

// An in-flight weekly arena tournament preserves `current_screen: 'academy-arena'` across
// slot load so the player resumes the bracket or live match instead of losing the tournament to the hub.
// Graduation phase 2 re-entry always takes precedence over this predicate.
export function isInFlightArenaTournament(state) {
  if (state?.current_screen !== 'academy-arena') return false;
  const arenaSlot = readArenaTournamentSlot(state);
  return arenaSlot !== null
    && arenaSlot.status === 'active'
    && arenaSlot.week === state.elapsed_weeks;
}

// An unsettled dungeon run — still exploring, or ended and awaiting its finalize (`pending_finalize`). Slot load lands it
// on `academy-dungeon` whatever screen the save shows (the companion's finalize rewrites the screen before the run is
// cleared) and whatever departure stands on the week: no hub starts while a run is explored, so the board is the only way
// on. A malformed run throws.
export function isInFlightDungeonRun(state) {
  const run = state?.dungeon_run ?? null;
  if (run === null) return false;
  if (typeof run !== 'object' || Array.isArray(run) || run.status !== 'active') {
    throw new Error(`runtime_state.dungeon_run must be an unsettled run with status active: ${JSON.stringify(run?.status ?? null)}`);
  }
  return true;
}

// Which destination of this week a slot load resumes in place, as the two response flags. At most one is true, and
// neither is while graduation phase 2 is in flight: its re-entry takes precedence.
export function resolveWeekResume(state) {
  if (isInFlightGraduationPhase2(state)) return { arena_resume: false, dungeon_resume: false };
  const arenaResume = isInFlightArenaTournament(state);
  return { arena_resume: arenaResume, dungeon_resume: !arenaResume && isInFlightDungeonRun(state) };
}

// The save leaving a used week for the next hub: what this week's broken-off conversation left in progress is cleared,
// so the hub's own turns and the next visit to the same destination do not meet it. Each marker's module owns how its
// marker is cleared and keeps the week told as used, so another load before the hub starts does not give it back.
function withInterruptedWeekCleared(state) {
  return withActiveAtelierConversationInterrupted(withActiveStudyCircleInterrupted(withActiveErrandInterrupted(state)));
}

async function assertSlotCanBeLoaded(root, slotId) {
  const normalizedSlotId = assertValidSlotId(slotId);
  if (!(await isValidSlot(root, normalizedSlotId))) throw invalidSlotError(normalizedSlotId);
  await readSaveSlotActivePlayMode({ root, slotId: normalizedSlotId });
  await assertSlotStoredSurfacesCompatible(root, normalizedSlotId, await readRuntimeStateForSlot(root, normalizedSlotId));
  if (await readGraduationCompletedForSlot(root, normalizedSlotId)) {
    const error = new Error('graduation_completed: slot is already graduated');
    error.code = 'GRADUATION_COMPLETED';
    throw error;
  }
}

export async function readSaveSlotActivePlayMode({ root, slotId }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  const normalizedSlotId = assertValidSlotId(slotId);
  if (!(await isValidSlot(root, normalizedSlotId))) throw invalidSlotError(normalizedSlotId);
  const meta = await readSlotMeta(root, normalizedSlotId);
  // Dispatch/load read the active slot's play mode on every request: a stale out-of-closed-set variant is
  // carried through raw (read-tolerant) so server boot, GET /, settings, and load are not bricked. The
  // stale variant fails fast only when a routing operation builds the persona.
  return normalizeSlotActivePlayModeForRead({
    playMode: meta?.play_mode,
    routingPersonaVariant: meta?.routing_persona_variant
  }, normalizedSlotId);
}

export async function loadSaveSlot({ root, slotId }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  return await withSlotMutationLock(root, async () => {
    await assertSlotCanBeLoaded(root, slotId);

    let weekReturn = { returned: false };
    const state = await updateRuntimeStateForSlot(root, slotId, async (current) => {
      // An in-flight graduation phase 2 (ending) conversation is re-entered live from a slot load: its
      // conversation entry state (actor / pending event context / active conversation / persisted screen) is
      // preserved instead of wiped to the hub landing, so the ending resumes in place rather than
      // restarting the graduation flow after the following action. An in-flight weekly arena
      // tournament lands on `academy-arena` and an unsettled dungeon run on `academy-dungeon`, so they resume in place.
      // The hub the run ends at meets no conversation this week left in progress either, so it is broken off here too.
      // Every other load lands on the hub with the interaction context cleared; a
      // save standing on a departure whose content has not started gets that week back, and one whose week was used
      // leaves its broken-off conversation behind, in the same write, before anything of the next hub runs.
      if (isInFlightGraduationPhase2(current)) return current;
      const { arena_resume: arenaResume, dungeon_resume: dungeonResume } = resolveWeekResume(current);
      let base = dungeonResume ? withInterruptedWeekCleared(current) : current;
      if (!arenaResume && !dungeonResume) {
        const slotRoot = resolveSlotProjectRoot(root, slotId);
        const plan = await planRoutingWeekReturn({
          state: current,
          readJsonIfExists: (relativePath) => readJsonIfExists(path.join(slotRoot, relativePath))
        });
        weekReturn = routingWeekReturnSummary(plan);
        base = plan.returned ? plan.state : withInterruptedWeekCleared(current);
      }
      return {
        ...base,
        current_screen: arenaResume ? 'academy-arena' : dungeonResume ? 'academy-dungeon' : ROUTING_HUB_SCREEN,
        current_interaction_character_id: null,
        pending_interaction_context: null
      };
    });
    await setActiveSlot(root, slotId);
    const meta = await refreshSlotMetaFromRuntime(root, slotId);
    return {
      slot: meta,
      state,
      runtime_state: state,
      routing_week_return: weekReturn,
      root: resolvePlayRoot(root)
    };
  });
}

// Per-slot listing that keeps a degraded (compatibility-error) slot as a degraded entry instead of throwing
// the whole listing. A degraded slot's error is caught only when it is in the closed degraded set; any other
// throw propagates. Returns `{ slots, incompatible_slots }` with both arrays sorted by created_at/slot_id
// (degraded entries have no created_at, so they sort by slot_id).
export async function listSaveSlots({ root }) {
  if (!root) throw new Error('root is required');
  const slots = [];
  const incompatibleSlots = [];
  for (const slotId of await listValidSlotIds(root)) {
    const meta = await readSlotMeta(root, slotId);
    if (!meta) continue;
    const playedAt = await readSlotPlayedAt(root, slotId);
    try {
      const summary = slotSummary(meta, playedAt);
      const state = await readRuntimeStateForSlot(root, slotId).catch(() => null);
      if (state) {
        readPlaySeed(state);
        assertUnconsumedRoutingConversationPointerPresent(state);
      }
      await assertSlotConcertHallPiecesCompatible(root, slotId);
      slots.push({
        ...summary,
        graduation_completed: state?.ending_completed === true,
        footprint_summary: state ? readFootprintSummary(state) : null
      });
    } catch (error) {
      if (!isDegradedSlotError(error)) throw error;
      incompatibleSlots.push(degradedSlotEntry(slotId, meta, error, playedAt));
    }
  }
  const bySlotSortKey = (list) => list.sort((a, b) => {
    const left = `${a.created_at ?? ''}:${a.slot_id}`;
    const right = `${b.created_at ?? ''}:${b.slot_id}`;
    return left.localeCompare(right);
  });
  bySlotSortKey(slots);
  bySlotSortKey(incompatibleSlots);
  return { slots, incompatible_slots: incompatibleSlots };
}

export async function describeSaveSlots({ root }) {
  if (!root) throw new Error('root is required');
  const { slots, incompatible_slots: incompatibleSlots } = await listSaveSlots({ root });
  return {
    slots,
    incompatible_slots: incompatibleSlots,
    active_slot_id: await readValidActiveSlotId(root)
  };
}

export async function updateSaveSlotNote({ root, slotId, playerNote, now = new Date().toISOString() }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  return await withSlotMutationLock(root, async () => {
    if (!(await isValidSlot(root, slotId))) throw invalidSlotError(slotId);
    const existingMeta = await readSlotMeta(root, slotId) ?? await refreshSlotMetaFromRuntime(root, slotId);
    const nextMeta = {
      ...existingMeta,
      slot_id: slotId,
      label: existingMeta?.label ?? slotLabelFor(slotId),
      created_at: existingMeta?.created_at ?? now,
      player_note: normalizeSaveSlotPlayerNote(playerNote)
    };
    await writeSlotMeta(root, slotId, nextMeta);
    return slotSummary(nextMeta, await readSlotPlayedAt(root, slotId));
  });
}

// Removes the slots moved to `deleted_slots`, with the journals of their interrupted commits: the one a deletion has just
// moved, and any that a process stopped in the middle of a deletion left. Each entry is named `<slot id>.<uuid>`; the
// journals of an id that is a slot again are that slot's own.
export async function removeDeletedSlots({ root }) {
  const deletedRoot = resolveDeletedSlotsRoot(root);
  let names;
  try {
    names = await fs.readdir(deletedRoot);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    const slotId = /^(slot_[A-Za-z0-9_-]+)\./.exec(name)?.[1];
    if (slotId === undefined || await pathExists(resolveSlotProjectRoot(root, slotId))) continue;
    await fs.rm(resolveSlotFinalizeStagingRoot(root, slotId), { recursive: true, force: true });
  }
  await fs.rm(deletedRoot, { recursive: true, force: true });
}

// `leaveOpenSave` is called when the deletion leaves no save open, before the slot and the listing are touched.
export async function deleteSaveSlot({ root, slotId, leaveOpenSave = () => {} }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  return await withSlotMutationLock(root, async () => {
    if (!(await isValidSlot(root, slotId))) throw invalidSlotError(slotId);
    const slotRoot = resolveSlotProjectRoot(root, slotId);
    const activeId = await readValidActiveSlotId(root);
    if (activeId === slotId) await fs.rm(activeSlotFile(root), { force: true });
    if (activeId === slotId || activeId === null) leaveOpenSave();
    if (activeId === slotId) {
      await fs.rm(activeGameDataLink(root), { recursive: true, force: true });
      await fs.rm(path.join(resolvePlayRoot(root), runtimePathsManifestFilename), { force: true });
    }

    const deletedRoot = resolveDeletedSlotsRoot(root);
    await fs.mkdir(deletedRoot, { recursive: true });
    await fs.rename(slotRoot, path.join(deletedRoot, `${slotId}.${randomUUID()}`));
    await removeDeletedSlots({ root });

    // The post-delete listing is built with the same degraded-aware helper, so a delete completes (2xx +
    // real removal) even when another incompatible slot remains — the strict listing would otherwise 400 the
    // response after the target was already removed on disk.
    const { slots, incompatible_slots: incompatibleSlots } = await listSaveSlots({ root });
    return {
      deleted_slot_id: slotId,
      active_slot_id: activeId === slotId ? null : activeId,
      slots,
      incompatible_slots: incompatibleSlots
    };
  });
}
