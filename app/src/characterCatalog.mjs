import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createStorageApi } from './storage.mjs';
import { runRoutingReadBatch } from './routingFinalizeQueue.mjs';
import { ensureCharacterMutableSurface } from './runtimeSlotBootstrap.mjs';
import { normalizeParameters } from './parameters.mjs';
import { faceExpressions } from './faceExpressions.mjs';
import { characterAffinityPath, finalizedConversationIds, normalizeCharacterAffinityFile } from './affinityState.mjs';

const characterCount = 172;
// How many characters a whole-roster read works on at once.
const rosterReadConcurrency = 8;
const visualRebuildVersion = 'visual-set-mbti-diverse-prompt-review-2026-05-07-v3';

const parameterAttitudeTypes = [
  'respect_any_superior',
  'equal_any_respect_average',
  'equal_average_respect_1_2',
  'equal_1_2_respect_1_5'
];

const characterGenders = ['female', 'male', 'androgynous', 'nonbinary'];

// What play never changes is read once per process and held by the path it came from: the authored profiles, and the
// standee filenames their visual set manifests resolve to. updateCharacterProfileText, the one writer of an authored
// profile, drops the character it wrote; a file edited in the repository is picked up by a restart. Play-changed
// values are never held.
const heldAuthoredProfiles = new Map();
const heldSceneStandeeFilenames = new Map();

// The read is held from its start, so simultaneous readers share it, and dropped when it fails.
async function readHeld(held, key, read) {
  if (!held.has(key)) held.set(key, read());
  const reading = held.get(key);
  try {
    return await reading;
  } catch (error) {
    if (held.get(key) === reading) held.delete(key);
    throw error;
  }
}

function pad(index) {
  return String(index).padStart(3, '0');
}

function characterIdForIndex(index) {
  return `character_${pad(index)}`;
}

function visualSetIdForIndex(index) {
  return `visual_set_${pad(index)}`;
}

function characterIndexFromId(characterId) {
  const match = typeof characterId === 'string' ? /^character_(\d{3})$/.exec(characterId) : null;
  if (!match) throw new Error(`unknown selectable character: ${characterId}`);
  const index = Number.parseInt(match[1], 10);
  if (!Number.isInteger(index) || index < 1 || index > characterCount) throw new Error(`unknown selectable character: ${characterId}`);
  return index;
}

export function isSelectableCharacterId(characterId) {
  try {
    characterIndexFromId(characterId);
    return true;
  } catch {
    return false;
  }
}

function publicCanonicalUrl(relativePath) {
  return `/canonical/${relativePath.split(path.sep).join('/')}`;
}

export function publicCanonicalFaceUrl(visualSetId, expression = 'neutral') {
  return publicCanonicalUrl(`character_visual_sets/${visualSetId}/face_emotions/${expression}.jpg`);
}

export function publicCanonicalSceneStandeeUrl(visualSetId, filename) {
  if (!filename) throw new Error(`missing scene standee filename: ${visualSetId}`);
  return publicCanonicalUrl(`character_visual_sets/${visualSetId}/scene_standee/${filename}`);
}

export async function sceneStandeeFilenameFromManifest({ root, visualSetId }) {
  return await heldSceneStandeeFilename({ canonicalAssetsRoot: createStorageApi({ root }).paths.canonicalAssetsRoot, visualSetId });
}

async function heldSceneStandeeFilename({ canonicalAssetsRoot, visualSetId }) {
  const visualSetRoot = path.join(canonicalAssetsRoot, 'character_visual_sets', visualSetId);
  return await readHeld(heldSceneStandeeFilenames, visualSetRoot, () => readSceneStandeeFilename({ visualSetRoot, visualSetId }));
}

async function readSceneStandeeFilename({ visualSetRoot, visualSetId }) {
  const manifestPath = path.join(visualSetRoot, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`missing visual set manifest: ${visualSetId}`);
    throw error;
  }
  const manifestStandeePath = String(manifest?.scene_standee?.path ?? '').trim().split(path.sep).join('/');
  if (!/^scene_standee\/scene_standee_character_\d+\.(?:jpg|png)$/.test(manifestStandeePath)) {
    throw new Error(`invalid scene_standee path for ${visualSetId}: ${manifestStandeePath || '(empty)'}`);
  }
  const standeePath = path.join(visualSetRoot, ...manifestStandeePath.split('/'));
  const exists = await fs.access(standeePath).then(() => true).catch(() => false);
  if (!exists) throw new Error(`missing scene standee asset for ${visualSetId}: ${manifestStandeePath}`);
  return path.basename(manifestStandeePath);
}

function sanitizePromptDescription(value, fallback) {
  const text = String(value ?? '').trim();
  if (!text || text.includes('undefined')) return fallback;
  return text
    .split('\n')
    .filter((line) => !line.includes('外見の基準'))
    .join('\n')
    .replace(/\s*外見の基準[:：].*$/s, '')
    .trim() || fallback;
}

function runtimeManagedProfileFields({ characterId, visualSetId, assetState }) {
  return {
    character_id: characterId,
    visual_set_id: visualSetId,
    source_image: `character_visual_sets/${visualSetId}/face_emotions/neutral.jpg`,
    asset_pack: 'assets_v5',
    visual_rebuild_version: visualRebuildVersion,
    available_expressions: faceExpressions,
    asset_state: {
      ...assetState,
      character_id: characterId,
      visual_set_id: visualSetId,
      expression: assetState?.expression ?? 'neutral',
      standee_variant_id: assetState?.standee_variant_id ?? 'standee_character_01',
      face_emotion_variant_id: assetState?.face_emotion_variant_id ?? 'face_neutral'
    }
  };
}

function validatedParameterAttitudeType(characterId, value) {
  const normalized = String(value ?? '').trim();
  if (!parameterAttitudeTypes.includes(normalized)) {
    throw new Error(`invalid parameter_attitude_type for ${characterId}: ${normalized || '(empty)'}`);
  }
  return normalized;
}

function validatedGender(characterId, value) {
  if (!characterGenders.includes(value)) {
    throw new Error(`invalid gender for ${characterId}: ${value === undefined ? '(missing)' : JSON.stringify(value)}`);
  }
  return value;
}

function normalizedCharacterParameters(characterId, parameters) {
  if (!parameters || typeof parameters !== 'object') {
    throw new Error(`missing parameters for ${characterId}`);
  }
  return normalizeParameters(parameters);
}

// first_person / second_person are the character's own self-reference and the way they address the person in
// front of them — authored facts every selectable profile carries. A missing, empty, or non-string value is an
// authoring bug and fails fast; there is no default pronoun.
function requiredPronounField(characterId, profile, fieldName) {
  const value = profile[fieldName];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`invalid ${fieldName} for ${characterId}: ${value === undefined ? '(missing)' : JSON.stringify(value)}`);
  }
  return value.trim();
}

function normalizedSelectableCharacterProfile({ existingProfile, index }) {
  const characterId = characterIdForIndex(index);
  const visualSetId = visualSetIdForIndex(index);
  if (!existingProfile) {
    throw new Error(`missing selectable character profile: ${characterId}`);
  }
  const promptFallback = String(existingProfile.identity ?? '').trim();
  const speakingBasis = String(existingProfile.speaking_basis ?? '').trim();
  return {
    ...existingProfile,
    ...runtimeManagedProfileFields({
      characterId,
      visualSetId,
      assetState: existingProfile.asset_state
    }),
    prompt_description: sanitizePromptDescription(existingProfile.prompt_description, promptFallback),
    speaking_basis: speakingBasis,
    gender: validatedGender(characterId, existingProfile.gender),
    first_person: requiredPronounField(characterId, existingProfile, 'first_person'),
    second_person: requiredPronounField(characterId, existingProfile, 'second_person'),
    parameter_attitude_type: validatedParameterAttitudeType(characterId, existingProfile.parameter_attitude_type),
    parameters: normalizedCharacterParameters(characterId, existingProfile.parameters)
  };
}

function authoredProfileKey(storage, characterId) {
  return path.join(storage.paths.characterContentRoot, characterId, 'profile.json');
}

// The character's profile in this storage — the held authored profile with the slot's parameters read fresh over it —
// or null when it has no authored profile.
async function readProfileOverHeldAuthored(storage, characterId) {
  try {
    return await storage.readCharacterProfile(characterId, async () => structuredClone(
      await readHeld(heldAuthoredProfiles, authoredProfileKey(storage, characterId), () => storage.readAuthoredCharacterProfile(characterId))
    ));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Opens the storages of a play root and its authoring root once, and returns the profile reader over them. A caller that
// holds the storage of a save slot passes it instead: it already resolves both sides.
function selectableCharacterProfileReader({ root, authoringRoot = root, storage = null }) {
  const runtimeStorage = storage ?? createStorageApi({ root });
  const authoringStorage = storage !== null || path.resolve(authoringRoot) === path.resolve(root)
    ? runtimeStorage
    : createStorageApi({ root: authoringRoot });
  const loadProfile = async (index) => {
    const characterId = characterIdForIndex(index);
    const existingProfile = await readProfileOverHeldAuthored(runtimeStorage, characterId)
      ?? await readProfileOverHeldAuthored(authoringStorage, characterId);
    try {
      return normalizedSelectableCharacterProfile({ existingProfile, index });
    } catch (error) {
      // A profile that does not pass is not held, so the next read sees its correction.
      for (const storage of [runtimeStorage, authoringStorage]) heldAuthoredProfiles.delete(authoredProfileKey(storage, characterId));
      throw error;
    }
  };
  return { runtimeStorage, loadProfile };
}

async function loadSelectableCharacterProfile({ root, authoringRoot = root, storage = null, index }) {
  return await selectableCharacterProfileReader({ root, authoringRoot, storage }).loadProfile(index);
}

// Runs `read(index)` for every character, rosterReadConcurrency at a time, and returns the results in index order. The
// first failure stops the characters not yet started; the one thrown is that of the lowest index, as it would be one
// by one.
async function readEachCharacter(read) {
  const results = new Array(characterCount);
  let nextIndex = 1;
  let failure = null;
  const work = async () => {
    while (!failure && nextIndex <= characterCount) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index - 1] = await read(index);
      } catch (error) {
        if (!failure || index < failure.index) failure = { index, error };
      }
    }
  };
  await Promise.all(Array.from({ length: rosterReadConcurrency }, work));
  if (failure) throw failure.error;
  return results;
}

async function ensureCharacterStorage({ root, authoringRoot = root, index }) {
  const characterId = characterIdForIndex(index);
  const runtimeStorage = createStorageApi({ root });
  const authoringStorage = path.resolve(authoringRoot) === path.resolve(root)
    ? runtimeStorage
    : createStorageApi({ root: authoringRoot });
  const existingProfile = await runtimeStorage.readJsonIfExists(`game_data/characters/${characterId}/profile.json`)
    ?? await authoringStorage.readJsonIfExists(`game_data/characters/${characterId}/profile.json`);
  const profile = normalizedSelectableCharacterProfile({ existingProfile, index });

  const { flags, skills } = await ensureCharacterMutableSurface({ root, characterId });
  return { profile, flags, skills };
}

function buddyFlagId(characterId) {
  return `relationship.${characterId}.buddy`;
}

function enemyFlagId(characterId) {
  return `relationship.${characterId}.enemy`;
}

function currentBuddyCharacterIdFromState(state) {
  const explicit = String(state?.current_buddy_character_id ?? '').trim();
  return explicit || null;
}

function currentEnemyCharacterIdsFromState(state) {
  return new Set((Array.isArray(state?.current_enemy_character_ids) ? state.current_enemy_character_ids : [])
    .map((id) => String(id ?? '').trim())
    .filter(Boolean));
}

function characterSummary({ profile, currentBuddyCharacterId, currentEnemyCharacterIds, index, sceneStandeeFilename, affinityState }) {
  const visualSetId = profile.visual_set_id ?? visualSetIdForIndex(index);
  const isBuddy = profile.character_id === currentBuddyCharacterId;
  const isEnemy = currentEnemyCharacterIds.has(profile.character_id);
  const buddyFlags = isBuddy ? [buddyFlagId(profile.character_id)] : [];
  const enemyFlags = isEnemy ? [enemyFlagId(profile.character_id)] : [];
  return {
    character_id: profile.character_id,
    display_name: profile.display_name,
    school_year: profile.school_year,
    club: profile.club,
    identity: profile.identity,
    speaking_basis: profile.speaking_basis,
    first_person: profile.first_person,
    second_person: profile.second_person,
    prompt_description: sanitizePromptDescription(profile.prompt_description, profile.identity ?? ''),
    parameter_attitude_type: validatedParameterAttitudeType(profile.character_id, profile.parameter_attitude_type),
    parameters: normalizedCharacterParameters(profile.character_id, profile.parameters),
    visual_set_id: visualSetId,
    identity_notes: '',
    is_buddy: buddyFlags.length > 0,
    buddy_flags: buddyFlags,
    is_enemy: enemyFlags.length > 0,
    enemy_flags: enemyFlags,
    affinity: affinityState.affinity,
    has_conversation_history: finalizedConversationIds(affinityState).length > 0,
    available_expressions: Array.isArray(profile.available_expressions) ? profile.available_expressions : faceExpressions,
    asset_pack: 'assets_v5',
    source_image_url: publicCanonicalFaceUrl(visualSetId, 'neutral'),
    standee_url: publicCanonicalSceneStandeeUrl(visualSetId, sceneStandeeFilename),
    face_url: publicCanonicalFaceUrl(visualSetId, 'neutral'),
    selection_icon_url: publicCanonicalFaceUrl(visualSetId, 'neutral')
  };
}

export async function listSelectableCharacters({ root, authoringRoot = root } = {}) {
  const { runtimeStorage, loadProfile } = selectableCharacterProfileReader({ root, authoringRoot });
  const { canonicalAssetsRoot } = runtimeStorage.paths;
  return await runRoutingReadBatch(async () => {
    const state = await runtimeStorage.readJsonIfExists('game_data/runtime_state.json');
    const currentBuddyCharacterId = currentBuddyCharacterIdFromState(state);
    const currentEnemyCharacterIds = currentEnemyCharacterIdsFromState(state);
    return await readEachCharacter(async (index) => {
      const profile = await loadProfile(index);
      const sceneStandeeFilename = await heldSceneStandeeFilename({ canonicalAssetsRoot, visualSetId: visualSetIdForIndex(index) });
      const rawAffinity = await runtimeStorage.readJsonIfExists(characterAffinityPath(profile.character_id));
      const affinityState = normalizeCharacterAffinityFile(rawAffinity, profile.character_id);
      return characterSummary({ profile, currentBuddyCharacterId, currentEnemyCharacterIds, index, sceneStandeeFilename, affinityState });
    });
  });
}

// Lightweight { id, display_name } list of the whole selectable roster, without
// the visual-set/standee resolution that listSelectableCharacters does. Used by
// the Starfall Festival start descriptor to offer companion choices.
export async function listSelectableCharacterChoices({ root, authoringRoot = root } = {}) {
  const { loadProfile } = selectableCharacterProfileReader({ root, authoringRoot });
  return await runRoutingReadBatch(() => readEachCharacter(async (index) => {
    const profile = await loadProfile(index);
    return { id: profile.character_id, display_name: profile.display_name };
  }));
}

// { id, display_name } for one selectable character. Fail-fast on any id that is
// not character_001..character_127 (lina / routing persona is rejected here).
export async function selectableCharacterChoice({ root, authoringRoot = root, characterId }) {
  const index = characterIndexFromId(characterId);
  const profile = await loadSelectableCharacterProfile({ root, authoringRoot, index });
  return { id: profile.character_id, display_name: profile.display_name };
}

export async function ensureSelectableCharacterStorage({ root, authoringRoot = root, characterId }) {
  return await ensureCharacterStorage({ root, authoringRoot, index: characterIndexFromId(characterId) });
}

// The full normalized conversation profile for one selectable character — the SAME shape listSelectableCharacters
// resolves (display_name / school_year / club / prompt_description / speaking_basis / first_person / second_person / parameter_attitude_type /
// normalized parameters / character_id), WITHOUT the visual-set/standee manifest read. A caller that assembles a
// selectable character into a 昼会話 full prompt (the 談話室 group turn) uses this so buildCharacterPrompt receives a
// profile identical to the 1:1 path's. Runtime overlay is read first then the authoring source, the same order
// loadSelectableCharacterProfile uses. Fail-fast on any id that is not a selectable character.
export async function selectableCharacterPromptProfile({ root, authoringRoot = root, characterId }) {
  const index = characterIndexFromId(characterId);
  return loadSelectableCharacterProfile({ root, authoringRoot, index });
}

// { character_id, display_name, face_url } for one selectable character, without the full roster's
// standee/parameter resolution. Fail-fast on any id that is not character_001..character_127. Used by the
// current-buddy display contract so a selectable buddy resolves the same display fields a homunculus buddy
// does.
export async function selectableCharacterDisplaySummary({ root, authoringRoot = root, storage = null, characterId }) {
  const index = characterIndexFromId(characterId);
  const profile = await loadSelectableCharacterProfile({ root, authoringRoot, storage, index });
  const visualSetId = profile.visual_set_id ?? visualSetIdForIndex(index);
  return {
    character_id: profile.character_id,
    display_name: profile.display_name,
    face_url: publicCanonicalFaceUrl(visualSetId, 'neutral')
  };
}

// The conversation-persona fields for one selectable character — display_name / school_year / identity /
// prompt_description / speaking_basis / first_person / second_person — WITHOUT the visual-set/standee/parameter resolution the full roster does.
// A caller that only injects a character into a prompt (the auction reaction / bid turns) uses this so it never
// drags in the visual-set manifest read. Fail-fast on any id that is not a selectable character.
export async function selectableCharacterPersona({ root, authoringRoot = root, characterId }) {
  const index = characterIndexFromId(characterId);
  const profile = await loadSelectableCharacterProfile({ root, authoringRoot, index });
  return {
    character_id: profile.character_id,
    display_name: profile.display_name,
    school_year: profile.school_year,
    identity: profile.identity,
    prompt_description: profile.prompt_description,
    speaking_basis: profile.speaking_basis,
    first_person: profile.first_person,
    second_person: profile.second_person
  };
}

export async function updateCharacterProfileText({ root, characterId, promptDescription, speakingBasis }) {
  await ensureSelectableCharacterStorage({ root, characterId });
  const storage = createStorageApi({ root });
  const profile = normalizedSelectableCharacterProfile({
    existingProfile: await storage.readAuthoredCharacterProfile(characterId),
    index: characterIndexFromId(characterId)
  });
  const nextProfile = {
    ...profile,
    visual_rebuild_version: visualRebuildVersion,
    available_expressions: faceExpressions,
    prompt_description: sanitizePromptDescription(promptDescription, profile.identity ?? ''),
    speaking_basis: String(speakingBasis ?? profile.speaking_basis ?? '').trim(),
    parameters: normalizedCharacterParameters(characterId, profile.parameters)
  };
  await storage.writeAuthoredCharacterProfile(characterId, nextProfile);
  heldAuthoredProfiles.delete(authoredProfileKey(storage, characterId));
  return nextProfile;
}

export async function updateCharacterPromptDescription({ root, characterId, promptDescription }) {
  return updateCharacterProfileText({ root, characterId, promptDescription });
}

function clampParameterValue(value) {
  const number = Number(value ?? 0);
  return Math.max(0, Math.min(100, Number.isFinite(number) ? Math.round(number) : 0));
}

// Applies a list of parameter effects ({ group, key, amount }) to one selectable character's per-slot
// parameters. The profile read already carries the slot parameters (game_data/characters/<id>/parameters.json)
// over the authored profile, so repeated boosts accumulate; each targeted parameter must already exist
// (fail-fast, no silent slot creation) and the result is clamped to [0,100]. Only the slot parameters file is
// written, so the authored persona fields stay the authored ones and listSelectableCharacters reflects the
// change on the next roster read. Returns the per-effect before/after report. A non-selectable character id
// (lina / persona / creature / homunculus) fails fast via characterIndexFromId.
export async function applyCharacterParameterEffects({ root, characterId, parameterEffects }) {
  if (!root) throw new Error('root is required');
  characterIndexFromId(characterId);
  if (!Array.isArray(parameterEffects) || parameterEffects.length === 0) {
    throw new Error('parameterEffects must be a non-empty array');
  }
  const storage = createStorageApi({ root });
  const profile = await storage.readJsonIfExists(`game_data/characters/${characterId}/profile.json`);
  if (!profile) throw new Error(`missing selectable character profile: ${characterId}`);

  const nextParameters = normalizedCharacterParameters(characterId, profile.parameters);
  const effects = parameterEffects.map((effect) => {
    const slot = nextParameters?.[effect.group]?.[effect.key];
    if (!slot || typeof slot !== 'object') {
      throw new Error(`character parameter is missing: ${effect.group}.${effect.key}`);
    }
    if (!Number.isInteger(effect.amount)) throw new Error(`parameter effect amount must be an integer: ${effect.group}.${effect.key}`);
    const before = clampParameterValue(slot.value);
    const after = clampParameterValue(before + effect.amount);
    nextParameters[effect.group][effect.key] = { ...slot, value: after };
    return { group: effect.group, key: effect.key, label: slot.label, amount: effect.amount, before, after };
  });

  await storage.writeJson(`game_data/characters/${characterId}/parameters.json`, { character_id: characterId, parameters: nextParameters });
  return { character_id: characterId, parameters: nextParameters, effects };
}
