// 作りたい印 (craft pins) の HTTP 面。印はアクティブなセーブスロットの root にだけ書く — スロットが決まっていなければ 409 で止め、親の root へは落とさない。
//   GET    /api/craft-pins                     → 200 summary（buildCraftPinsSummary）
//   POST   /api/craft-pins  { kind, recipe_id } → 201 summary（不正な body は 400・重複／上限は 409）
//   DELETE /api/craft-pins/:kind/:recipe_id    → 200 summary（付いていない印は 404・path の percent-encoding が壊れていれば 400）
import { CRAFT_PINS_PATH, addCraftPin, buildCraftPinsSummary, removeCraftPin } from '../craftPins.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';

const COLLECTION_PATH = '/api/craft-pins';
const ITEM_PATH_PATTERN = /^\/api\/craft-pins\/([^/]+)\/([^/]+)$/;
const POST_BODY_KEYS = ['kind', 'recipe_id'];

function noActiveSlotError() {
  const error = new Error('craft pins require an active save slot. Start a new game or load a valid save slot.');
  error.statusCode = 409;
  error.errorCode = 'NO_ACTIVE_SLOT';
  return error;
}

function invalidRequestError(message) {
  const error = new Error(`craft pins: ${message}`);
  error.statusCode = 400;
  error.errorCode = 'INVALID_CRAFT_PIN_REQUEST';
  return error;
}

export function canHandleCraftPinsRoute(method, pathname) {
  if (pathname === COLLECTION_PATH) return method === 'GET' || method === 'POST';
  return method === 'DELETE' && ITEM_PATH_PATTERN.test(pathname);
}

export async function handleCraftPinsApi({ req, res, url, context, sendJson, readBody }) {
  if (!canHandleCraftPinsRoute(req.method, url.pathname)) return false;
  if (!context.activeRoot) throw noActiveSlotError();
  const root = context.activeRoot;
  const save = captureSave({ root });
  const { storage } = save;
  // The pin and the summary answered for it are one save section: the summary is of the save the pin went to.
  const change = (work) => save.commit(async () => {
    await work();
    return await buildCraftPinsSummary({ storage });
  }, { undo: [CRAFT_PINS_PATH] });

  if (req.method === 'GET') {
    return sendJson(res, await buildCraftPinsSummary({ storage }));
  }
  if (req.method === 'POST') {
    const { kind, recipeId } = pinFromBody(await readBody(req, { notObjectErrorCode: 'INVALID_CRAFT_PIN_REQUEST' }));
    return sendJson(res, await change(() => addCraftPin({ storage, kind, recipeId })), 201);
  }
  const { kind, recipeId } = pinFromPath(url.pathname);
  return sendJson(res, await change(() => removeCraftPin({ storage, kind, recipeId })));
}

function pinFromBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalidRequestError('the request body must be an object { kind, recipe_id }');
  const keys = Object.keys(body).sort();
  if (keys.length !== POST_BODY_KEYS.length || !keys.every((key, index) => key === POST_BODY_KEYS[index])) {
    throw invalidRequestError(`the request body keys must be exactly {${POST_BODY_KEYS.join(', ')}}: got {${keys.join(', ')}}`);
  }
  if (typeof body.kind !== 'string') throw invalidRequestError('kind must be a string');
  if (typeof body.recipe_id !== 'string') throw invalidRequestError('recipe_id must be a string');
  return { kind: body.kind, recipeId: body.recipe_id };
}

function pinFromPath(pathname) {
  const [, encodedKind, encodedRecipeId] = ITEM_PATH_PATTERN.exec(pathname);
  try {
    return { kind: decodeURIComponent(encodedKind), recipeId: decodeURIComponent(encodedRecipeId) };
  } catch {
    throw invalidRequestError(`the pin in the path is not valid percent-encoding: ${encodedKind}/${encodedRecipeId}`);
  }
}
