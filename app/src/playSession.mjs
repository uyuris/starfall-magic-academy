import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createStorageApi, writeJsonFileAtomic } from './storage.mjs';
import { createRuntimePaths, runtimePathsManifestFilename } from './runtimePaths.mjs';
import { ensureCharacterMutableSurface, resetSlotGameDataRoot, writeRuntimePathsManifest } from './runtimeSlotBootstrap.mjs';
import { normalizeParameters } from './parameters.mjs';
import { ROUTING_PLAY_MODE, validateRoutingPersonaVariant } from './playMode.mjs';
import { emptyLibraryCollection } from './libraryCollection.mjs';
import { emptyConcertHallPieces } from './concertHallPieces.mjs';
import { addRoutingOpeningEvent } from './routingOpeningEvent.mjs';
import { PLAY_SEED_STATE_KEY, assertPlaySeed, createPlaySeed } from './playSeed.mjs';
import { withSlotMutationLock } from './slotMutationLock.mjs';

export const playAreaRelativeRoot = 'game_data/play';
export const playSlotsRelativeRoot = `${playAreaRelativeRoot}/slots`;

const SLOT_ID_PATTERN = /^slot_[A-Za-z0-9_-]+$/;

function invalidSlotIdError(slotId) {
  const error = new Error(`invalid slotId: ${slotId}`);
  error.code = 'INVALID_SLOT_ID';
  error.errorCode = 'invalid_slot_id';
  error.statusCode = 400;
  return error;
}

function slotPlayModeError(slotId, reason, errorCode) {
  const error = new Error(`slot ${slotId} ${reason}; only a save with play_mode ${JSON.stringify(ROUTING_PLAY_MODE)} and a routing_persona_variant can be loaded`);
  error.code = errorCode;
  error.errorCode = errorCode;
  error.statusCode = 400;
  return error;
}

export function assertValidSlotId(slotId) {
  const normalized = String(slotId ?? '').trim();
  if (!normalized) throw invalidSlotIdError(slotId);
  if (!SLOT_ID_PATTERN.test(normalized)) throw invalidSlotIdError(slotId);
  return normalized;
}

export function assertValidSlotPlayMode(value, slotId) {
  if (value == null || value === '') {
    throw slotPlayModeError(slotId, 'is missing play_mode', 'slot_play_mode_missing');
  }
  if (value !== ROUTING_PLAY_MODE) {
    throw slotPlayModeError(slotId, `has unsupported play_mode ${JSON.stringify(value)}`, 'slot_play_mode_invalid');
  }
  return value;
}

export function assertValidSlotRoutingPersonaVariant(value, slotId) {
  if (value == null || value === '') {
    throw slotPlayModeError(slotId, 'is missing routing_persona_variant', 'slot_routing_persona_variant_missing');
  }
  try {
    return validateRoutingPersonaVariant(value);
  } catch {
    throw slotPlayModeError(slotId, `has invalid routing_persona_variant: ${JSON.stringify(value)}`, 'slot_routing_persona_variant_invalid');
  }
}

// Read-path normalization for a save slot's persisted play mode. Validates play_mode and the routing
// variant SHAPE (a non-empty string) but NOT its closed-set membership: an existing save slot whose
// routing_persona_variant predates a closed-set replacement must stay listable, loadable, and
// dispatchable rather than 400-ing server boot / GET / / settings / the slot list. Closed-set membership
// is enforced on write (new-game) and at the point of use (routing persona build), so a stale slot variant
// fails fast only when a routing operation actually needs it. The stale variant is carried through raw —
// never mapped, defaulted, or silently rewritten on read.
export function normalizeSlotActivePlayModeForRead({ playMode, routingPersonaVariant }, slotId) {
  const mode = assertValidSlotPlayMode(playMode, slotId);
  if (routingPersonaVariant == null || routingPersonaVariant === '') {
    throw slotPlayModeError(slotId, 'is missing routing_persona_variant', 'slot_routing_persona_variant_missing');
  }
  return { mode, routing_persona_variant: routingPersonaVariant };
}

function freshRuntimeState({ playSeed, currentLocationId = 'herbology_garden', disabledStageFlagJudgmentFlows = {} }) {
  return {
    version: 1,
    [PLAY_SEED_STATE_KEY]: assertPlaySeed(playSeed),
    current_location_id: currentLocationId,
    time_slot: 'after_school',
    current_screen: 'academy-map',
    current_interaction_character_id: null,
    global_flags: {},
    event_flag_sources: {},
    event_completion_sources: {},
    disabled_stage_flag_judgment_flows: structuredClone(disabledStageFlagJudgmentFlows),
    visited_locations: [currentLocationId],
    active_character_ids: [],
    last_conversation_id: null,
    // The top-level unconsumed_routing_conversation pointer: null in a fresh save. An eligible finalization
    // (field 1:1 / lounge / errand / study_circle / dungeon / homunculus) writes it in the save.commit that
    // applies it, and the hub finalization clears it back to null — the routing hub reads only this pointer.
    unconsumed_routing_conversation: null,
    characters: {},
    pending_interaction_context: null,
    training_actions_used: 0,
    training_actions_limit: 6,
    elapsed_weeks: 0,
    ending_started: false,
    ending_completed: false,
    ending_character_id: null,
    current_buddy_character_id: null,
    current_enemy_character_ids: []
  };
}

function freshPlayerParameters() {
  return normalizeParameters({}, { fallbackValue: 25 });
}

async function readJsonIfExists(fullPath) {
  try {
    return JSON.parse(await fs.readFile(fullPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJson(root, relativePath, value) {
  await writeJsonFileAtomic(path.join(root, relativePath), value);
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function slotLabelFor(slotId) {
  return slotId.replaceAll('_', ' ');
}

function runtimePathsFor(root) {
  const resolvedRoot = path.resolve(root);
  const runtimePaths = createRuntimePaths({ projectRoot: resolvedRoot });
  const playRoot = path.join(runtimePaths.mutableRoot, 'play');
  const playSlotsRoot = path.join(playRoot, 'slots');
  return {
    playRoot,
    playSlotsRoot,
    slotProjectRoot: (slotId) => path.join(playSlotsRoot, slotId),
    mutableGameDataRoot: runtimePaths.mutableRoot,
    characterContentRoot: runtimePaths.characterContentRoot
  };
}

export function resolvePlayRoot(root) {
  return runtimePathsFor(root).playRoot;
}

export function resolvePlaySlotsRoot(root) {
  return runtimePathsFor(root).playSlotsRoot;
}

// Where a deleted slot is moved, in one rename, before it is removed: beside `slots`, so no listing shows it.
export function resolveDeletedSlotsRoot(root) {
  return path.join(resolvePlayRoot(root), 'deleted_slots');
}

export function resolveSlotProjectRoot(root, slotId) {
  return runtimePathsFor(root).slotProjectRoot(assertValidSlotId(slotId));
}

// The storage of one save slot: the authored side of `root` over the slot's own play records.
export function createSlotStorageApi({ root, slotId }) {
  if (!root) throw new Error('root is required');
  return createStorageApi({ root, slotRoot: resolveSlotProjectRoot(root, slotId) });
}

function resolveActiveSlotFile(root) {
  return path.join(resolvePlayRoot(root), 'active_slot.json');
}

function resolveActiveGameDataLink(root) {
  return path.join(resolvePlayRoot(root), 'game_data');
}

function resolveSlotMetaPath(root, slotId) {
  return path.join(resolveSlotProjectRoot(root, slotId), 'meta.json');
}

async function listExistingSlotIds(root) {
  const slotsRoot = resolvePlaySlotsRoot(root);
  try {
    const entries = await fs.readdir(slotsRoot, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function slotRuntimeStateExists(root, slotId) {
  const state = await readJsonIfExists(path.join(resolveSlotProjectRoot(root, slotId), 'game_data/runtime_state.json'));
  return state != null;
}

export async function isValidSlot(root, slotId) {
  const normalized = String(slotId ?? '').trim();
  if (!SLOT_ID_PATTERN.test(normalized)) return false;
  try {
    if (!(await slotRuntimeStateExists(root, normalized))) return false;
    const meta = await readSlotMeta(root, normalized);
    return meta != null;
  } catch (error) {
    if (error?.code === 'INVALID_SLOT_ID') return false;
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export async function listValidSlotIds(root) {
  const ids = await listExistingSlotIds(root);
  const valid = [];
  for (const id of ids) {
    if (await isValidSlot(root, id)) valid.push(id);
  }
  return valid;
}

async function nextGeneratedSlotId(root) {
  const ids = await listValidSlotIds(root);
  let max = 0;
  for (const id of ids) {
    const match = /^slot_(\d+)$/.exec(id);
    if (!match) continue;
    max = Math.max(max, Number(match[1]));
  }
  return `slot_${String(max + 1).padStart(3, '0')}`;
}

async function readParentRuntimeState(root) {
  const storage = createStorageApi({ root });
  const state = await storage.readJsonIfExists('game_data/runtime_state.json');
  return state ?? {};
}

async function createSlotCharacterStorage(storage) {
  const sourceCharactersRoot = storage.paths.characterContentRoot;
  const entries = await fs.readdir(sourceCharactersRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sourceCharacterDir = path.join(sourceCharactersRoot, entry.name);
    const sourceProfilePath = path.join(sourceCharacterDir, 'profile.json');
    if (!(await pathExists(sourceProfilePath))) continue;
    await ensureCharacterMutableSurface({
      storage,
      characterId: entry.name,
      flags: { character_id: entry.name, flags: {} },
      skills: { character_id: entry.name, skills: [] }
    });
  }
}

async function copyDefinitionsToSlot(root, slotId) {
  await resetSlotGameDataRoot(resolveSlotProjectRoot(root, slotId));
  await createSlotCharacterStorage(createSlotStorageApi({ root, slotId }));
}

function buildSlotMeta({ slotId, label, state, now, routingPersonaVariant }) {
  return {
    slot_id: slotId,
    label: label ?? slotLabelFor(slotId),
    created_at: now,
    player_note: '',
    current_location_id: state.current_location_id ?? null,
    current_screen: state.current_screen ?? null,
    graduation_completed: state.ending_completed === true,
    play_mode: ROUTING_PLAY_MODE,
    routing_persona_variant: routingPersonaVariant
  };
}

export async function readActiveSlot(root) {
  return await readJsonIfExists(resolveActiveSlotFile(root));
}

export async function readValidActiveSlotId(root) {
  const active = await readActiveSlot(root);
  const slotId = String(active?.slot_id ?? '').trim();
  if (!slotId) return null;
  return await isValidSlot(root, slotId) ? slotId : null;
}

// Restores the active slot's play root. Without a valid active slot it returns null and the play root keeps no runtime
// paths manifest. A slot whose play mode is not loadable throws its reason before anything is written.
export async function resolveValidActivePlayRoot(root) {
  const slotId = await readValidActiveSlotId(root);
  if (!slotId) {
    await fs.rm(path.join(resolvePlayRoot(root), runtimePathsManifestFilename), { force: true });
    return null;
  }
  const meta = await readSlotMeta(root, slotId);
  normalizeSlotActivePlayModeForRead({
    playMode: meta.play_mode,
    routingPersonaVariant: meta.routing_persona_variant
  }, slotId);
  const playRoot = resolvePlayRoot(root);
  const slotRoot = resolveSlotProjectRoot(root, slotId);
  await fs.mkdir(resolvePlaySlotsRoot(root), { recursive: true });
  await fs.mkdir(playRoot, { recursive: true });
  await fs.rm(resolveActiveGameDataLink(root), { recursive: true, force: true });
  await writeRuntimePathsManifest({ root: playRoot, sourceRoot: root, mutableRoot: path.join(slotRoot, 'game_data') });
  return playRoot;
}

export async function readSlotMeta(root, slotId) {
  return await readJsonIfExists(resolveSlotMetaPath(root, slotId));
}

// The slot's 最後に遊んだ時刻: every save of its play state replaces game_data/runtime_state.json whole (an atomic
// rename), so that file's modification time is when the play state was last saved. A read (one stat), never a write.
export async function readSlotPlayedAt(root, slotId) {
  const stats = await fs.stat(path.join(resolveSlotProjectRoot(root, slotId), 'game_data/runtime_state.json'));
  return stats.mtime.toISOString();
}

export async function writeSlotMeta(root, slotId, meta) {
  await writeJsonFileAtomic(resolveSlotMetaPath(root, slotId), meta);
}

export async function setActiveSlot(root, slotId) {
  const playRoot = resolvePlayRoot(root);
  const slotRoot = resolveSlotProjectRoot(root, slotId);
  await fs.mkdir(resolvePlaySlotsRoot(root), { recursive: true });
  await fs.mkdir(playRoot, { recursive: true });
  await fs.rm(resolveActiveGameDataLink(root), { recursive: true, force: true });
  await writeRuntimePathsManifest({ root: playRoot, sourceRoot: root, mutableRoot: path.join(slotRoot, 'game_data') });
  const meta = await readSlotMeta(root, slotId);
  await writeJsonFileAtomic(resolveActiveSlotFile(root), {
    slot_id: slotId,
    activated_at: new Date().toISOString(),
    label: meta?.label ?? slotLabelFor(slotId)
  });
}

export async function refreshSlotMetaFromRuntime(root, slotId) {
  const slotRoot = resolveSlotProjectRoot(root, slotId);
  const state = await readJsonIfExists(path.join(slotRoot, 'game_data/runtime_state.json'));
  const existingMeta = await readSlotMeta(root, slotId);
  const now = new Date().toISOString();
  // Load-time meta refresh preserves the slot's persisted variant as-is (read-tolerant): a stale
  // out-of-closed-set variant is carried through, not validated or rewritten, so an existing save stays
  // loadable. Closed-set membership is enforced on write / at routing-persona use.
  const activePlayMode = normalizeSlotActivePlayModeForRead({
    playMode: existingMeta?.play_mode,
    routingPersonaVariant: existingMeta?.routing_persona_variant
  }, slotId);
  const nextMeta = {
    slot_id: slotId,
    label: existingMeta?.label ?? slotLabelFor(slotId),
    created_at: existingMeta?.created_at ?? now,
    player_note: existingMeta?.player_note ?? '',
    current_location_id: state?.current_location_id ?? existingMeta?.current_location_id ?? null,
    current_screen: state?.current_screen ?? existingMeta?.current_screen ?? null,
    graduation_completed: state?.ending_completed === true,
    play_mode: activePlayMode.mode,
    routing_persona_variant: activePlayMode.routing_persona_variant
  };
  await writeSlotMeta(root, slotId, nextMeta);
  return nextMeta;
}

// `playSeed` is the save's own random seed: a fresh one per save, or the one a verification run names.
export async function initializeNewPlayArea({ root, slotId, label, routingPersonaVariant, playSeed = createPlaySeed(), now = new Date().toISOString() }) {
  if (!root) throw new Error('root is required');
  assertPlaySeed(playSeed);
  return await withSlotMutationLock(root, async () => {
    const normalizedSlotId = slotId || await nextGeneratedSlotId(root);
    const personaVariant = assertValidSlotRoutingPersonaVariant(routingPersonaVariant, normalizedSlotId);
    const slotRoot = resolveSlotProjectRoot(root, normalizedSlotId);
    const parentRuntimeState = await readParentRuntimeState(root);
    await copyDefinitionsToSlot(root, normalizedSlotId);
    // A new game opens on the 案内人's hub greeting.
    const state = addRoutingOpeningEvent(freshRuntimeState({
      playSeed,
      disabledStageFlagJudgmentFlows: parentRuntimeState.disabled_stage_flag_judgment_flows ?? {}
    }), now);
    const playerParameters = freshPlayerParameters();
    await writeJson(slotRoot, 'game_data/runtime_state.json', state);
    await writeJson(slotRoot, 'game_data/runtime/player_parameters.json', playerParameters);
    await writeJson(slotRoot, 'game_data/player_inventory.json', { money: 0, items: [] });
    await writeJson(slotRoot, 'game_data/player_equipment.json', { version: 1, instances: [] });
    // The MP reserve surface tracks a companion behavior line per roster character (an empty surface reads every
    // character at the initial line).
    await writeJson(slotRoot, 'game_data/mp_reserve.json', { version: 1, reserves: {} });
    await writeJson(slotRoot, 'game_data/library_collection.json', emptyLibraryCollection());
    await writeJson(slotRoot, 'game_data/concert_hall_pieces.json', emptyConcertHallPieces());
    await writeJson(slotRoot, 'game_data/homunculi.json', { version: 1, active: [], nameplates: [] });
    // The star cradle (ハブの箱庭): its garden and its caged-creature item surfaces.
    await writeJson(slotRoot, 'game_data/star_cradle.json', { version: 1, pots: [], creatures: [] });
    await writeJson(slotRoot, 'game_data/star_cradle_creatures.json', { version: 1, instances: [] });
    // 作りたい印 marks 工房 / 調合室 recipes.
    await writeJson(slotRoot, 'game_data/craft_pins.json', { version: 1, pins: [] });
    await fs.mkdir(path.join(slotRoot, 'game_data/logs'), { recursive: true });
    const meta = buildSlotMeta({
      slotId: normalizedSlotId,
      label,
      state,
      now,
      routingPersonaVariant: personaVariant
    });
    await writeSlotMeta(root, normalizedSlotId, meta);
    await setActiveSlot(root, normalizedSlotId);
    return { area: 'play', root: resolvePlayRoot(root), slot: meta, state, player_parameters: playerParameters };
  });
}

export async function listSlotIds(root) {
  return await listExistingSlotIds(root);
}
