import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createStorageApi, writeJsonFileAtomic } from './storage.mjs';
import { runtimePathsManifestFilename } from './runtimePaths.mjs';
import { validateRoutingPersonaVariant } from './playMode.mjs';
import { isInFlightGraduationPhase2 } from './graduationEnding.mjs';
import { readArenaTournamentSlot } from './arena/arenaTournament.mjs';
import { ensureCharacterMutableSurface, resetSlotGameDataRoot, writeRuntimePathsManifest } from './runtimeSlotBootstrap.mjs';
import {
  assertValidSlotId,
  assertValidSlotActivePlayMode,
  normalizeSlotActivePlayModeForRead,
  initializeNewPlayArea,
  isValidSlot,
  listValidSlotIds,
  readActiveSlot,
  readValidActiveSlotId,
  readSlotMeta,
  readSlotPlayedAt,
  refreshSlotMetaFromRuntime,
  resolvePlayRoot,
  resolveSlotProjectRoot,
  setActiveSlot,
  writeSlotMeta
} from './playSession.mjs';
import { resolveSlotFinalizeStagingRoot } from './routingFinalizeQueue.mjs';
import { FOOTPRINT_SUMMARY_INCOMPATIBLE_ERROR_CODE, readFootprintSummary } from './llm/footprintSummary.mjs';
import { CONCERT_HALL_PIECES_INCOMPATIBLE_ERROR_CODE, CONCERT_HALL_PIECES_PATH, validateConcertHallPieces } from './concertHallPieces.mjs';
import { ROUTING_CONVERSATION_POINTER_MISSING_ERROR_CODE, assertUnconsumedRoutingConversationPointerPresent } from './routingMetaContext.mjs';
import { withSlotMutationLock } from './slotMutationLock.mjs';

async function readJson(fullPath) {
  return JSON.parse(await fs.readFile(fullPath, 'utf8'));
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

async function activeSlotId(root) {
  const active = await readActiveSlot(root);
  return String(active?.slot_id ?? '').trim() || null;
}

async function activeSlotRoot(root) {
  const slotId = await activeSlotId(root);
  return slotId ? resolveSlotProjectRoot(root, slotId) : null;
}

async function cloneDirectory(sourcePath, targetPath) {
  await fs.rm(targetPath, { recursive: true, force: true });
  await fs.cp(sourcePath, targetPath, { recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true });
}

async function cloneCanonicalCharacterDataToSlotRoot(root, targetRoot) {
  const storage = createStorageApi({ root });
  const sourceCharactersRoot = storage.paths.characterContentRoot;
  const sourceMutableCharactersRoot = path.join(storage.paths.mutableRoot, 'characters');
  const entries = await fs.readdir(sourceCharactersRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sourceCharacterDir = path.join(sourceCharactersRoot, entry.name);
    const profilePath = path.join(sourceCharacterDir, 'profile.json');
    if (!(await pathExists(profilePath))) continue;
    const mutableCharacterDir = path.join(sourceMutableCharactersRoot, entry.name);
    const targetCharacterDir = path.join(targetRoot, 'game_data/characters', entry.name);
    await ensureCharacterMutableSurface({ root: targetRoot, characterId: entry.name });

    for (const filename of ['parameters.json', 'skills.json', 'flags.json', 'affinity.json']) {
      const sourcePath = path.join(mutableCharacterDir, filename);
      if (await pathExists(sourcePath)) {
        await fs.cp(sourcePath, path.join(targetCharacterDir, filename), { force: true, verbatimSymlinks: true });
      }
    }

    for (const dirname of ['memory', 'work_records']) {
      const sourcePath = path.join(mutableCharacterDir, dirname);
      if (await pathExists(sourcePath)) {
        await fs.cp(sourcePath, path.join(targetCharacterDir, dirname), { recursive: true, force: true, verbatimSymlinks: true });
      }
    }
  }
}

async function cloneCanonicalGameDataToSlotRoot(root, targetRoot) {
  const storage = createStorageApi({ root });
  const targetGameDataRoot = path.join(targetRoot, 'game_data');
  await resetSlotGameDataRoot(targetRoot);
  await writeRuntimePathsManifest({ root: targetRoot, sourceRoot: root, mutableRoot: targetGameDataRoot });

  for (const relativePath of ['game_data/runtime_state.json', 'game_data/player_inventory.json', 'game_data/player_equipment.json', 'game_data/library_collection.json', 'game_data/quote_bookmarks.json', 'game_data/craft_pins.json', 'game_data/concert_hall_pieces.json', 'game_data/homunculi.json', 'game_data/star_cradle.json', 'game_data/star_cradle_creatures.json', 'game_data/gathering_stock.json', 'game_data/mp_reserve.json', 'game_data/companion_equipment.json', 'game_data/runtime/player_parameters.json']) {
    const value = await storage.readJsonIfExists(relativePath);
    if (value != null) await writeJsonFileAtomic(path.join(targetRoot, relativePath), value);
  }

  const logsSource = path.join(storage.paths.mutableRoot, 'logs');
  if (await pathExists(logsSource)) {
    await fs.cp(logsSource, path.join(targetGameDataRoot, 'logs'), { recursive: true, force: true, verbatimSymlinks: true });
  }

  await cloneCanonicalCharacterDataToSlotRoot(root, targetRoot);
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
// routing conversation pointer, the footprint summary shape and the 奏楽堂 shelf schema. Each failure is one of
// the closed degraded codes.
async function assertSlotStoredSurfacesCompatible(root, slotId, state) {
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
  const next = updater(current);
  await writeJsonFileAtomic(statePath, next);
  return next;
}

// The closed set of compatibility errors that make a slot degraded (listable-but-not-loadable) instead of
// bricking the whole listing: the read-normalizer errors for a slot whose persisted play_mode / routing variant
// does not meet the current write contract, a runtime_state that predates the routing conversation pointer or
// holds a footprint summary in another shape, and a 奏楽堂 shelf that does not meet the current schema.
// Every other throw — I/O errors, JSON parse errors, unknown invariants — propagates unchanged (no catch-all,
// fail-fast preserved).
const DEGRADED_SLOT_ERROR_CODES = Object.freeze([
  'slot_play_mode_missing',
  'slot_play_mode_invalid',
  'slot_routing_persona_variant_missing',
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
    ...(activePlayMode.routing_persona_variant ? { routing_persona_variant: activePlayMode.routing_persona_variant } : {})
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

// An in-flight weekly arena tournament in routing mode preserves `current_screen: 'academy-arena'` across
// slot load so the player resumes the bracket or live match instead of losing the tournament to the hub.
// Graduation phase 2 re-entry always takes precedence over this predicate.
export function isInFlightArenaTournament(state, playMode) {
  if (playMode !== 'routing') return false;
  if (state?.current_screen !== 'academy-arena') return false;
  const arenaSlot = readArenaTournamentSlot(state);
  return arenaSlot !== null
    && arenaSlot.status === 'active'
    && arenaSlot.week === state.elapsed_weeks;
}

async function assertSlotCanBeLoaded(root, slotId) {
  const normalizedSlotId = assertValidSlotId(slotId);
  if (!(await isValidSlot(root, normalizedSlotId))) throw invalidSlotError(normalizedSlotId);
  const playMode = await readSaveSlotPlayMode({ root, slotId: normalizedSlotId });
  await assertSlotStoredSurfacesCompatible(root, normalizedSlotId, await readRuntimeStateForSlot(root, normalizedSlotId));
  if (await readGraduationCompletedForSlot(root, normalizedSlotId)) {
    const error = new Error('graduation_completed: slot is already graduated');
    error.code = 'GRADUATION_COMPLETED';
    throw error;
  }
  return playMode;
}

export async function readSaveSlotActivePlayMode({ root, slotId }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  const normalizedSlotId = assertValidSlotId(slotId);
  if (!(await isValidSlot(root, normalizedSlotId))) throw invalidSlotError(normalizedSlotId);
  const meta = await readSlotMeta(root, normalizedSlotId);
  // Dispatch/load read the active slot's play mode on every request: a stale out-of-closed-set variant is
  // carried through raw (read-tolerant) so server boot, GET /, settings, and load are not bricked. The
  // stale variant fails fast only when a routing operation builds the persona, and is recoverable by
  // re-selection.
  return normalizeSlotActivePlayModeForRead({
    playMode: meta?.play_mode,
    routingPersonaVariant: meta?.routing_persona_variant
  }, normalizedSlotId);
}

export async function readSaveSlotPlayMode({ root, slotId }) {
  return (await readSaveSlotActivePlayMode({ root, slotId })).mode;
}

// Explicit slot-scoped re-selection: update the ACTIVE routing save slot's persona variant. This is the
// save-side switch, kept distinct from the global play-mode sidecar (which stays a new-game default only,
// applied at game start). It lets an existing save whose persisted variant fell out of the closed set
// become playable again once the player re-selects for that save. The variant is validated against the
// closed set (strict — an out-of-set value throws, mapped to 400 by the route). The target must be an
// ACTIVE routing slot: no active slot, or a non-routing active slot, is an explicit error (409), never a
// silent no-op. Never maps / aliases / silent-rewrites; idempotent when the slot already holds the variant.
// Returns { slot_id, routing_persona_variant }.
export async function updateActiveRoutingSlotPersonaVariant({ root, routingPersonaVariant }) {
  if (!root) throw new Error('root is required');
  return await withSlotMutationLock(root, async () => {
    const variant = validateRoutingPersonaVariant(routingPersonaVariant);
    const slotId = await readValidActiveSlotId(root);
    if (!slotId) {
      const error = new Error('no active save slot to update the routing persona for');
      error.statusCode = 409;
      error.errorCode = 'no_active_slot';
      throw error;
    }
    const meta = await readSlotMeta(root, slotId);
    if (!meta || meta.play_mode !== 'routing') {
      const error = new Error('the active save slot is not in routing mode');
      error.statusCode = 409;
      error.errorCode = 'active_slot_not_routing';
      throw error;
    }
    if (meta.routing_persona_variant !== variant) {
      await writeSlotMeta(root, slotId, { ...meta, routing_persona_variant: variant });
    }
    return { slot_id: slotId, routing_persona_variant: variant };
  });
}

export async function createSaveSlot({ root, slotId, label, playMode, routingPersonaVariant, now = new Date().toISOString() }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  return await withSlotMutationLock(root, async () => {
    const normalizedSlotId = assertValidSlotId(slotId);
    const activePlayMode = assertValidSlotActivePlayMode({ playMode, routingPersonaVariant }, normalizedSlotId);

    const sourceRoot = await activeSlotRoot(root);

    const targetRoot = resolveSlotProjectRoot(root, normalizedSlotId);
    if (await pathExists(targetRoot)) {
      const error = new Error(`slot already exists: ${normalizedSlotId}`);
      error.code = 'SLOT_ALREADY_EXISTS';
      error.errorCode = 'slot_already_exists';
      error.statusCode = 409;
      throw error;
    }
    if (sourceRoot) {
      await cloneDirectory(sourceRoot, targetRoot);
      await writeRuntimePathsManifest({ root: targetRoot, sourceRoot: root, mutableRoot: path.join(targetRoot, 'game_data') });
    } else await cloneCanonicalGameDataToSlotRoot(root, targetRoot);
    const state = await readJson(path.join(targetRoot, 'game_data/runtime_state.json'));
    const meta = {
      slot_id: normalizedSlotId,
      label: label ?? slotLabelFor(normalizedSlotId),
      created_at: now,
      player_note: '',
      current_location_id: state.current_location_id ?? null,
      current_screen: state.current_screen ?? null,
      play_mode: activePlayMode.mode,
      ...(activePlayMode.routing_persona_variant ? { routing_persona_variant: activePlayMode.routing_persona_variant } : {})
    };
    await writeSlotMeta(root, normalizedSlotId, meta);
    return {
      slot_id: normalizedSlotId,
      label: meta.label,
      created_at: meta.created_at,
      snapshot: {
        runtime_state: state,
        logs_embedded: false
      },
      slot: meta,
      state
    };
  });
}

export async function loadSaveSlot({ root, slotId, postLoadScreen = 'academy-room' }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  return await withSlotMutationLock(root, async () => {
    const playMode = await assertSlotCanBeLoaded(root, slotId);

    const state = await updateRuntimeStateForSlot(root, slotId, (current) => {
      // An in-flight graduation phase 2 (ending) conversation is re-entered live from a slot load: its
      // conversation entry state (actor / pending event context / active conversation / persisted screen) is
      // preserved instead of wiped to the post-content landing, so the ending resumes in place rather than
      // restarting the graduation flow after the following action. An in-flight weekly arena tournament in
      // routing mode preserves `academy-arena` so the bracket or live match resumes in place on reload.
      // Every other load lands on the resolved post-content screen with the interaction context cleared.
      if (isInFlightGraduationPhase2(current)) return current;
      const nextScreen = isInFlightArenaTournament(current, playMode) ? 'academy-arena' : postLoadScreen;
      return {
        ...current,
        current_screen: nextScreen,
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
      if (state) assertUnconsumedRoutingConversationPointerPresent(state);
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

export async function deleteSaveSlot({ root, slotId }) {
  if (!root) throw new Error('root is required');
  if (!slotId) throw new Error('slotId is required');
  return await withSlotMutationLock(root, async () => {
    if (!(await isValidSlot(root, slotId))) throw invalidSlotError(slotId);
    const slotRoot = resolveSlotProjectRoot(root, slotId);
    const activeId = await readValidActiveSlotId(root);
    await fs.rm(slotRoot, { recursive: true, force: true });
    await fs.rm(resolveSlotFinalizeStagingRoot(root, slotId), { recursive: true, force: true });

    if (activeId === slotId) {
      await fs.rm(activeGameDataLink(root), { recursive: true, force: true });
      await fs.rm(path.join(resolvePlayRoot(root), runtimePathsManifestFilename), { force: true });
      await fs.rm(activeSlotFile(root), { force: true });
    }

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
