import path from 'node:path';

import { ensureSelectableCharacterStorage, isSelectableCharacterId, listSelectableCharacters, updateCharacterProfileText } from '../characterCatalog.mjs';
import { loadWorldSettings, updatePlayerParameters, updateWorldDescription } from '../worldSettings.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';
import { requestInputError } from './httpHelpers.mjs';

function characterAuthoringCapability(context) {
  const enabled = context.characterAuthoringEnabled !== false;
  return {
    enabled,
    reason: enabled ? null : (context.characterAuthoringDisabledReason ?? 'desktop_runtime_read_only'),
    message: enabled
      ? null
      : 'デスクトップアプリではキャラクター説明の編集は無効です。ブラウザ実行で編集してください。'
  };
}

export function canHandleAuthoringApiRoute(method, pathname) {
  if (method === 'GET' && pathname === '/api/characters') return true;
  if (method === 'POST' && pathname === '/api/characters/profile') return true;
  if (method === 'GET' && pathname === '/api/world') return true;
  if (method === 'POST' && pathname === '/api/world') return true;
  return false;
}

// The save open beside the project when the request is accepted, or null when none is.
function captureOpenSave(context) {
  if (!context.activeRoot || path.resolve(context.activeRoot) === path.resolve(context.root)) return null;
  return captureSave({ root: context.activeRoot });
}

// Carries an edit already saved in the project over to the open save, in that save's section. A save that was left in the
// meantime takes nothing, and the edit stands as it does with no save open.
async function reflectInOpenSave(openSave, write) {
  if (openSave === null) return;
  try {
    await openSave.commit(() => write(openSave.root));
  } catch (error) {
    if (error?.errorCode !== 'SAVE_SUPERSEDED') throw error;
  }
}

function assertTextFields(body, fields, errorCode) {
  for (const field of fields) {
    if (body[field] !== undefined && typeof body[field] !== 'string') {
      throw requestInputError(`${field} must be a string: ${JSON.stringify(body[field])}`, errorCode);
    }
  }
}

function assertProfileUpdate(body) {
  if (!isSelectableCharacterId(body.character_id)) {
    throw requestInputError(`unknown selectable character: ${JSON.stringify(body.character_id)}`, 'invalid_character_id');
  }
  assertTextFields(body, ['prompt_description', 'speaking_basis'], 'invalid_character_profile');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// player_parameters is { magic?, abilities? }, each a map of a number or of the { value } shape GET /api/world answers.
function assertWorldUpdate(body) {
  assertTextFields(body, ['world_description', 'player_name'], 'invalid_world_settings');
  const parameters = body.player_parameters;
  if (parameters === undefined) return;
  const invalid = (at) => requestInputError(`${at} is not a valid player parameter value`, 'invalid_player_parameters');
  if (!isPlainObject(parameters)) throw invalid('player_parameters');
  for (const group of ['magic', 'abilities']) {
    if (parameters[group] === undefined) continue;
    if (!isPlainObject(parameters[group])) throw invalid(`player_parameters.${group}`);
    for (const [key, entry] of Object.entries(parameters[group])) {
      if (!Number.isFinite(isPlainObject(entry) ? entry.value : entry)) throw invalid(`player_parameters.${group}.${key}`);
    }
  }
}

export async function handleAuthoringApi({ req, res, url, context, sendJson, readBody }) {
  if (!canHandleAuthoringApiRoute(req.method, url.pathname)) return false;
  const persistToDefinitions = context.worldSettingsWriteTarget !== 'config';

  if (req.method === 'GET' && url.pathname === '/api/characters') {
    sendJson(res, {
      characters: await listSelectableCharacters({ root: context.activeRoot ?? context.root, authoringRoot: context.root }),
      capabilities: {
        character_authoring: characterAuthoringCapability(context)
      }
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/characters/profile') {
    const capability = characterAuthoringCapability(context);
    if (!capability.enabled) {
      sendJson(res, {
        error: capability.message,
        error_code: 'character_authoring_disabled',
        reason: capability.reason
      }, 403);
      return true;
    }
    const openSave = captureOpenSave(context);
    const body = await readBody(req);
    assertProfileUpdate(body);
    const profile = await updateCharacterProfileText({
      root: context.root,
      characterId: body.character_id,
      promptDescription: body.prompt_description,
      speakingBasis: body.speaking_basis
    });
    await reflectInOpenSave(openSave, (root) => ensureSelectableCharacterStorage({ root, authoringRoot: context.root, characterId: body.character_id }));
    sendJson(res, { profile });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/world') {
    sendJson(res, await loadWorldSettings({ root: context.activeRoot ?? context.root }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/world') {
    const openSave = captureOpenSave(context);
    const body = await readBody(req);
    assertWorldUpdate(body);
    let world = await updateWorldDescription({
      root: context.root,
      worldDescription: body.world_description,
      playerName: body.player_name,
      persistToDefinitions
    });
    // The world's texts are one file for the project and every save; only the player parameters are the save's own.
    if (body.player_parameters !== undefined) {
      world = await updatePlayerParameters({ root: context.root, playerParameters: body.player_parameters });
      await reflectInOpenSave(openSave, (root) => updatePlayerParameters({ root, playerParameters: body.player_parameters }));
    }
    sendJson(res, world);
    return true;
  }
  return false;
}
