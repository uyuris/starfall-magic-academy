import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, promises as fs } from 'node:fs';
import path from 'node:path';

import { createRuntimePaths, defaultRuntimePaths, runtimePathsManifestFilename } from './runtimePaths.mjs';
import { routingReadPostFence, routingReadPreFence } from './routingFinalizeQueue.mjs';

export const projectRoot = defaultRuntimePaths.projectRoot;
export const gameDataRoot = path.join(projectRoot, 'game_data');

function withTrailingSep(value) {
  return value.endsWith(path.sep) ? value : `${value}${path.sep}`;
}

function pathExists(fullPath) {
  return fs.access(fullPath).then(() => true).catch(() => false);
}

// JSON is written to a sibling temp file and renamed over the target, so a process stopped mid-write
// leaves the target holding either its previous bytes or the new bytes — never an empty or partial file.
export async function writeJsonFileAtomic(fullPath, value) {
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  const tempPath = path.join(path.dirname(fullPath), `.${path.basename(fullPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await fs.rename(tempPath, fullPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

function defaultFlagsFor(characterId) {
  return { character_id: characterId, flags: {} };
}

function defaultSkillsFor(characterId) {
  return { character_id: characterId, skills: [] };
}

function loadRuntimePathsManifest(projectRoot) {
  const manifestPath = path.join(projectRoot, runtimePathsManifestFilename);
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function findNearestRuntimePathsManifest(startRoot) {
  let current = path.resolve(startRoot);
  while (true) {
    const manifest = loadRuntimePathsManifest(current);
    if (manifest) return { projectRoot: current, manifest };
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function normalizePaths({ root, ...paths } = {}) {
  const explicitProjectRoot = root ?? paths.projectRoot;
  const resolvedProjectRoot = path.resolve(explicitProjectRoot ?? defaultRuntimePaths.projectRoot);
  const legacyGameDataRoot = path.join(resolvedProjectRoot, 'game_data');
  const useLegacyProjectLayout = root != null && existsSync(legacyGameDataRoot);
  if (useLegacyProjectLayout) {
    const inheritedRuntime = findNearestRuntimePathsManifest(resolvedProjectRoot);
    if (inheritedRuntime) {
      const { manifest } = inheritedRuntime;
      const resourceRoot = path.resolve(paths.resourceRoot ?? manifest.resourceRoot);
      return {
        projectRoot: resolvedProjectRoot,
        configRoot: path.resolve(paths.configRoot ?? manifest.configRoot),
        definitionsRoot: path.resolve(paths.definitionsRoot ?? manifest.definitionsRoot),
        seedsRoot: path.resolve(paths.seedsRoot ?? manifest.seedsRoot),
        mutableRoot: legacyGameDataRoot,
        characterContentRoot: path.resolve(paths.characterContentRoot ?? manifest.characterContentRoot),
        creatureContentRoot: path.resolve(paths.creatureContentRoot ?? manifest.creatureContentRoot ?? path.join(resourceRoot, 'content/creatures')),
        canonicalAssetsRoot: path.resolve(paths.canonicalAssetsRoot ?? manifest.canonicalAssetsRoot),
        publicRoot: path.resolve(paths.publicRoot ?? manifest.publicRoot),
        resourceRoot
      };
    }
    return {
      projectRoot: resolvedProjectRoot,
      configRoot: path.join(resolvedProjectRoot, 'app', 'config'),
      definitionsRoot: legacyGameDataRoot,
      seedsRoot: legacyGameDataRoot,
      mutableRoot: legacyGameDataRoot,
      characterContentRoot: path.join(legacyGameDataRoot, 'characters'),
      creatureContentRoot: path.join(legacyGameDataRoot, 'creatures'),
      canonicalAssetsRoot: path.join(resolvedProjectRoot, 'assets', 'canonical'),
      publicRoot: path.join(resolvedProjectRoot, 'app', 'public'),
      resourceRoot: resolvedProjectRoot
    };
  }
  const manifest = loadRuntimePathsManifest(resolvedProjectRoot);
  if (manifest) {
    const resourceRoot = path.resolve(paths.resourceRoot ?? manifest.resourceRoot);
    return {
      projectRoot: resolvedProjectRoot,
      configRoot: path.resolve(paths.configRoot ?? manifest.configRoot),
      definitionsRoot: path.resolve(paths.definitionsRoot ?? manifest.definitionsRoot),
      seedsRoot: path.resolve(paths.seedsRoot ?? manifest.seedsRoot),
      mutableRoot: path.resolve(paths.mutableRoot ?? manifest.mutableRoot),
      characterContentRoot: path.resolve(paths.characterContentRoot ?? manifest.characterContentRoot),
      creatureContentRoot: path.resolve(paths.creatureContentRoot ?? manifest.creatureContentRoot ?? path.join(resourceRoot, 'content/creatures')),
      canonicalAssetsRoot: path.resolve(paths.canonicalAssetsRoot ?? manifest.canonicalAssetsRoot),
      publicRoot: path.resolve(paths.publicRoot ?? manifest.publicRoot),
      resourceRoot
    };
  }
  const projectScopedDefaults = root != null
    ? createRuntimePaths({ projectRoot: resolvedProjectRoot })
    : defaultRuntimePaths;
  const resourceRoot = path.resolve(paths.resourceRoot ?? resolvedProjectRoot);
  return {
    projectRoot: resolvedProjectRoot,
    configRoot: path.resolve(paths.configRoot ?? projectScopedDefaults.configRoot),
    definitionsRoot: path.resolve(paths.definitionsRoot ?? projectScopedDefaults.definitionsRoot),
    seedsRoot: path.resolve(paths.seedsRoot ?? projectScopedDefaults.seedsRoot),
    mutableRoot: path.resolve(paths.mutableRoot ?? projectScopedDefaults.mutableRoot),
    characterContentRoot: path.resolve(paths.characterContentRoot ?? projectScopedDefaults.characterContentRoot),
    creatureContentRoot: path.resolve(paths.creatureContentRoot ?? path.join(resourceRoot, 'content/creatures')),
    canonicalAssetsRoot: path.resolve(paths.canonicalAssetsRoot ?? projectScopedDefaults.canonicalAssetsRoot),
    publicRoot: path.resolve(paths.publicRoot ?? projectScopedDefaults.publicRoot),
    resourceRoot
  };
}

function resolveAuthoredCharacterProfilePath(paths, characterId) {
  return resolveWithinBase(path.join(paths.characterContentRoot, characterId), 'profile.json');
}

function resolveSlotCharacterProfilePath(paths, characterId) {
  return resolveWithinBase(path.join(paths.mutableRoot, 'characters', characterId), 'profile.json');
}

function characterIdOfProfilePath(relativePath) {
  const rest = splitLegacyGameDataPath(relativePath);
  if (!rest) return null;
  const [head, characterId, leaf, ...extra] = rest.split(path.sep);
  if (head !== 'characters' || !characterId || leaf !== 'profile.json' || extra.length > 0) return null;
  return characterId;
}

// A slot keeps only the play-changed parameters of a character: { character_id, parameters }.
function validatedSlotCharacterParameters(characterId, value, fullPath) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`slot character parameters must be an object: ${fullPath}`);
  }
  if (value.character_id !== characterId) {
    throw new Error(`slot character parameters character_id mismatch: expected ${characterId}, got ${value.character_id ?? '(missing)'}: ${fullPath}`);
  }
  const { parameters } = value;
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)
    || !parameters.magic || typeof parameters.magic !== 'object'
    || !parameters.abilities || typeof parameters.abilities !== 'object') {
    throw new Error(`slot character parameters must hold parameters.magic and parameters.abilities: ${fullPath}`);
  }
  return parameters;
}

function isMutableCharacterLeaf(leaf) {
  return leaf === 'parameters.json'
    || leaf === 'skills.json'
    || leaf === 'flags.json'
    || leaf === 'affinity.json'
    || leaf === 'memory'
    || leaf.startsWith(`memory${path.sep}`)
    || leaf === 'work_records'
    || leaf.startsWith(`work_records${path.sep}`);
}

function isMutableCreatureLeaf(leaf) {
  return leaf === 'skills.json'
    || leaf === 'flags.json'
    || leaf === 'memory'
    || leaf.startsWith(`memory${path.sep}`)
    || leaf === 'work_records'
    || leaf.startsWith(`work_records${path.sep}`);
}

function isLegacyGameDataPath(relativePath) {
  return relativePath === 'game_data' || relativePath.startsWith(`game_data${path.sep}`) || relativePath.startsWith('game_data/');
}

function splitLegacyGameDataPath(relativePath) {
  if (!isLegacyGameDataPath(relativePath)) return null;
  const normalized = relativePath.split('/').join(path.sep);
  if (normalized === 'game_data') return '';
  return normalized.replace(/^game_data[\\/]/, '');
}

function invalidStoragePathError(relativePath, baseRoot) {
  const error = new Error(`resolved path escapes storage surface: ${relativePath} -> ${baseRoot}`);
  error.code = 'INVALID_STORAGE_PATH';
  error.errorCode = 'invalid_storage_path';
  error.statusCode = 400;
  return error;
}

function resolveWithinBase(baseRoot, relativePath) {
  const resolvedBase = path.resolve(baseRoot);
  const resolvedPath = path.resolve(resolvedBase, relativePath ?? '.');
  const relativeToBase = path.relative(resolvedBase, resolvedPath);
  if (relativeToBase === '' || (!relativeToBase.startsWith('..') && !path.isAbsolute(relativeToBase))) {
    return resolvedPath;
  }
  throw invalidStoragePathError(relativePath, resolvedBase);
}

async function resolveLegacyReadPath(paths, relativePath) {
  const rest = splitLegacyGameDataPath(relativePath);
  if (rest == null) return resolveWithinBase(paths.projectRoot, relativePath);
  if (!rest) return resolveWithinBase(paths.projectRoot, 'game_data');

  if (rest === 'locations.json' || rest === 'event_flags.json' || rest === 'stage_flags.json' || rest === 'shop_catalog.json' || rest === 'gathering_points.json' || rest === 'star_cradle_catalog.json' || rest.startsWith(`prompt${path.sep}`)) {
    return resolveWithinBase(paths.definitionsRoot, rest);
  }
  if (rest === path.join('world', 'settings.json')) {
    const configCandidate = resolveWithinBase(paths.configRoot, path.join('world', 'settings.json'));
    if (await pathExists(configCandidate)) return configCandidate;
    return resolveWithinBase(paths.definitionsRoot, rest);
  }
  if (rest === 'runtime_state.json' || rest === 'player_inventory.json' || rest === 'player_equipment.json' || rest === 'library_collection.json' || rest === 'quote_bookmarks.json' || rest === 'craft_pins.json' || rest === 'concert_hall_pieces.json' || rest === 'homunculi.json' || rest === 'star_cradle.json' || rest === 'star_cradle_creatures.json' || rest === 'gathering_stock.json' || rest === 'mp_reserve.json' || rest === 'companion_equipment.json' || rest === path.join('runtime', 'player_parameters.json')) {
    const mutableCandidate = resolveWithinBase(paths.mutableRoot, rest);
    if (await pathExists(mutableCandidate)) return mutableCandidate;
    return resolveWithinBase(paths.seedsRoot, rest);
  }
  if (rest.startsWith(`logs${path.sep}`)) {
    const mutableCandidate = resolveWithinBase(path.join(paths.mutableRoot, 'logs'), rest.slice(`logs${path.sep}`.length));
    if (await pathExists(mutableCandidate)) return mutableCandidate;
    return mutableCandidate;
  }
  if (rest.startsWith(`characters${path.sep}`)) {
    const [, characterId, ...segments] = rest.split(path.sep);
    const leaf = segments.join(path.sep);
    if (!characterId || !leaf) return resolveWithinBase(paths.projectRoot, relativePath);
    if (leaf === 'profile.json' || leaf === 'appearance.json') {
      return resolveWithinBase(path.join(paths.characterContentRoot, characterId), leaf);
    }
    if (isMutableCharacterLeaf(leaf)) {
      return resolveWithinBase(path.join(paths.mutableRoot, 'characters', characterId), leaf);
    }
  }
  if (rest.startsWith(`creatures${path.sep}`)) {
    const [, creatureId, ...segments] = rest.split(path.sep);
    const leaf = segments.join(path.sep);
    if (!creatureId || !leaf) return resolveWithinBase(paths.projectRoot, relativePath);
    if (leaf === 'profile.json' || leaf === 'appearance.json') {
      return resolveWithinBase(path.join(paths.creatureContentRoot, creatureId), leaf);
    }
    if (isMutableCreatureLeaf(leaf)) {
      return resolveWithinBase(path.join(paths.mutableRoot, 'creatures', creatureId), leaf);
    }
  }
  if (rest.startsWith(`homunculi${path.sep}`)) {
    // A homunculus actor directory is wholly per-slot mutable (no authored content root): every leaf
    // (profile/flags/skills/memory/work_records/affinity) resolves under the mutable root.
    const [, homunculusId, ...segments] = rest.split(path.sep);
    const leaf = segments.join(path.sep);
    if (!homunculusId || !leaf) return resolveWithinBase(paths.projectRoot, relativePath);
    return resolveWithinBase(path.join(paths.mutableRoot, 'homunculi', homunculusId), leaf);
  }
  return resolveWithinBase(paths.projectRoot, relativePath);
}

function resolveLegacyWritePath(paths, relativePath) {
  const rest = splitLegacyGameDataPath(relativePath);
  if (rest == null) return resolveWithinBase(paths.projectRoot, relativePath);
  if (!rest) return resolveWithinBase(paths.projectRoot, 'game_data');

  if (rest === 'locations.json' || rest === 'event_flags.json' || rest === 'stage_flags.json' || rest === 'shop_catalog.json' || rest === 'gathering_points.json' || rest === 'star_cradle_catalog.json' || rest.startsWith(`prompt${path.sep}`)) {
    return resolveWithinBase(paths.definitionsRoot, rest);
  }
  if (rest === path.join('world', 'settings.json')) {
    return resolveWithinBase(paths.configRoot, path.join('world', 'settings.json'));
  }
  if (rest === 'runtime_state.json' || rest === 'player_inventory.json' || rest === 'player_equipment.json' || rest === 'library_collection.json' || rest === 'quote_bookmarks.json' || rest === 'craft_pins.json' || rest === 'concert_hall_pieces.json' || rest === 'homunculi.json' || rest === 'star_cradle.json' || rest === 'star_cradle_creatures.json' || rest === 'gathering_stock.json' || rest === 'mp_reserve.json' || rest === 'companion_equipment.json' || rest === path.join('runtime', 'player_parameters.json')) {
    return resolveWithinBase(paths.mutableRoot, rest);
  }
  if (rest.startsWith(`logs${path.sep}`)) {
    return resolveWithinBase(path.join(paths.mutableRoot, 'logs'), rest.slice(`logs${path.sep}`.length));
  }
  if (rest.startsWith(`characters${path.sep}`)) {
    const [, characterId, ...segments] = rest.split(path.sep);
    const leaf = segments.join(path.sep);
    if (leaf === 'profile.json') {
      throw new Error(`a character profile is authored and is not written through play storage: ${relativePath} (play writes game_data/characters/${characterId}/parameters.json)`);
    }
    if (isMutableCharacterLeaf(leaf)) {
      return resolveWithinBase(path.join(paths.mutableRoot, 'characters', characterId), leaf);
    }
    if (leaf === 'appearance.json') {
      return resolveWithinBase(path.join(paths.characterContentRoot, characterId), leaf);
    }
  }
  if (rest.startsWith(`creatures${path.sep}`)) {
    const [, creatureId, ...segments] = rest.split(path.sep);
    const leaf = segments.join(path.sep);
    if (isMutableCreatureLeaf(leaf)) {
      return resolveWithinBase(path.join(paths.mutableRoot, 'creatures', creatureId), leaf);
    }
    if (leaf === 'profile.json' || leaf === 'appearance.json') {
      return resolveWithinBase(path.join(paths.creatureContentRoot, creatureId), leaf);
    }
  }
  if (rest.startsWith(`homunculi${path.sep}`)) {
    const [, homunculusId, ...segments] = rest.split(path.sep);
    const leaf = segments.join(path.sep);
    if (!homunculusId || !leaf) return resolveWithinBase(paths.projectRoot, relativePath);
    return resolveWithinBase(path.join(paths.mutableRoot, 'homunculi', homunculusId), leaf);
  }
  return resolveWithinBase(paths.projectRoot, relativePath);
}

export function createStorageApi(options = {}) {
  const { root, paths = {}, readOperationHooks = {}, requireRoutingReadScope = false } = options;
  const resolvedPaths = normalizePaths(root == null ? paths : { root, ...paths });

  async function readJsonFile(relativePath, fullPath) {
    await routingReadPreFence({ fullPath, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
    const raw = await fs.readFile(fullPath, 'utf8');
    if (typeof readOperationHooks.afterReadFile === 'function') {
      await readOperationHooks.afterReadFile({ relativePath, fullPath });
    }
    await routingReadPostFence({ fullPath, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
    return JSON.parse(raw);
  }

  // A character's profile is the authored profile with the slot's play-changed parameters laid over it, so
  // authored persona edits reach every slot while a boost stays in the slot that earned it. A slot that still
  // holds a whole profile copy (the previous slot form) is refused rather than read past.
  async function readCharacterProfile(relativePath, characterId) {
    const authoredPath = resolveAuthoredCharacterProfilePath(resolvedPaths, characterId);
    const slotProfilePath = resolveSlotCharacterProfilePath(resolvedPaths, characterId);
    if (slotProfilePath !== authoredPath && await pathExists(slotProfilePath)) {
      throw new Error(`slot holds a whole character profile copy, which this build does not read; a slot keeps only game_data/characters/${characterId}/parameters.json: ${slotProfilePath}`);
    }
    const profile = await readJsonFile(relativePath, authoredPath);
    const parametersRelativePath = `game_data/characters/${characterId}/parameters.json`;
    const parametersPath = resolveLegacyWritePath(resolvedPaths, parametersRelativePath);
    let slotParameters;
    try {
      slotParameters = await readJsonFile(parametersRelativePath, parametersPath);
    } catch (error) {
      if (error.code === 'ENOENT') return profile;
      throw error;
    }
    return { ...profile, parameters: validatedSlotCharacterParameters(characterId, slotParameters, parametersPath) };
  }

  async function readJson(relativePath) {
    const characterId = characterIdOfProfilePath(relativePath);
    if (characterId) return await readCharacterProfile(relativePath, characterId);
    return await readJsonFile(relativePath, await resolveLegacyReadPath(resolvedPaths, relativePath));
  }

  async function resolveReadPath(relativePath) {
    return await resolveLegacyReadPath(resolvedPaths, relativePath);
  }

  function resolveWritePath(relativePath) {
    return resolveLegacyWritePath(resolvedPaths, relativePath);
  }

  async function readJsonIfExists(relativePath) {
    try {
      return await readJson(relativePath);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function writeJson(relativePath, value) {
    await writeJsonFileAtomic(resolveLegacyWritePath(resolvedPaths, relativePath), value);
  }

  // The authored profile under the character content root, without the slot parameters laid over it. Only the
  // authoring edits read and write here; play writes `game_data/characters/<id>/parameters.json`.
  async function readAuthoredCharacterProfile(characterId) {
    return JSON.parse(await fs.readFile(resolveAuthoredCharacterProfilePath(resolvedPaths, characterId), 'utf8'));
  }

  async function writeAuthoredCharacterProfile(characterId, profile) {
    await writeJsonFileAtomic(resolveAuthoredCharacterProfilePath(resolvedPaths, characterId), profile);
  }

  async function readCharacter(characterId) {
    const base = `game_data/characters/${characterId}`;
    const [profile, flags, skills] = await Promise.all([
      readJson(`${base}/profile.json`),
      readJsonIfExists(`${base}/flags.json`),
      readJsonIfExists(`${base}/skills.json`)
    ]);
    return {
      profile,
      flags: flags ?? defaultFlagsFor(characterId),
      skills: skills ?? defaultSkillsFor(characterId)
    };
  }

  async function listJson(relativeDir) {
    const fullDir = await resolveLegacyReadPath(resolvedPaths, relativeDir);
    let names = [];
    try {
      await routingReadPreFence({ fullPath: fullDir, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
      names = await fs.readdir(fullDir);
      if (typeof readOperationHooks.afterReaddir === 'function') {
        await readOperationHooks.afterReaddir({ relativePath: relativeDir, fullPath: fullDir });
      }
      await routingReadPostFence({ fullPath: fullDir, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const jsonNames = names.filter((name) => name.endsWith('.json')).sort();
    return Promise.all(jsonNames.map((name) => readJson(path.join(relativeDir, name))));
  }

  async function listMarkdownRecords(relativeDir) {
    const fullDir = await resolveLegacyReadPath(resolvedPaths, relativeDir);
    let names = [];
    try {
      await routingReadPreFence({ fullPath: fullDir, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
      names = await fs.readdir(fullDir);
      if (typeof readOperationHooks.afterReaddir === 'function') {
        await readOperationHooks.afterReaddir({ relativePath: relativeDir, fullPath: fullDir });
      }
      await routingReadPostFence({ fullPath: fullDir, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const mdNames = names.filter((name) => name.endsWith('.md')).sort();
    return Promise.all(mdNames.map(async (name) => ({
      id: name.replace(/\.md$/, ''),
      visibility: 'character_known',
      title: name.replace(/\.md$/, '').replaceAll('_', ' '),
      body: await (async () => {
        const fullPath = path.join(fullDir, name);
        await routingReadPreFence({ fullPath, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
        const raw = await fs.readFile(fullPath, 'utf8');
        if (typeof readOperationHooks.afterReadFile === 'function') {
          await readOperationHooks.afterReadFile({ relativePath: path.join(relativeDir, name), fullPath });
        }
        await routingReadPostFence({ fullPath, storagePaths: resolvedPaths, requireScope: requireRoutingReadScope });
        return raw;
      })(),
      tags: []
    })));
  }

  return {
    paths: resolvedPaths,
    resolveReadPath,
    resolveWritePath,
    readJson,
    readJsonIfExists,
    writeJson,
    readAuthoredCharacterProfile,
    writeAuthoredCharacterProfile,
    readCharacter,
    listJson,
    listMarkdownRecords
  };
}

export const defaultStorageApi = createStorageApi();
export const readJson = defaultStorageApi.readJson;
export const readJsonIfExists = defaultStorageApi.readJsonIfExists;
export const writeJson = defaultStorageApi.writeJson;
export const readCharacter = defaultStorageApi.readCharacter;
export const listJson = defaultStorageApi.listJson;
export const listMarkdownRecords = defaultStorageApi.listMarkdownRecords;
