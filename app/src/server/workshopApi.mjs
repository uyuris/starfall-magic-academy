import { ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { buildWorkshopArrivalView, executeWorkshopCraft, executeWorkshopReforge } from '../routingWorkshop.mjs';
import { normalizeCraftInscription } from '../llm/craftNaming.mjs';
import { isRoutingContentResultOfThisWeek } from '../graduationEnding.mjs';
import { captureSave, runExclusiveGeneration } from './conversationTurnExclusion.mjs';

const ROUTES = new Set([
  'GET /api/workshop',
  'POST /api/workshop/craft',
  'POST /api/workshop/reforge'
]);

function statusError(message, statusCode, { errorCode = null } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) error.errorCode = errorCode;
  return error;
}

function assertRoutingMode(activePlayMode) {
  if (!activePlayMode || typeof activePlayMode !== 'object') throw new Error('activePlayMode is required');
  if (activePlayMode.mode !== 'routing') {
    throw statusError('workshop content requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
  }
}

function requiredRecipeId(value) {
  const normalized = String(value ?? '').trim();
  if (!normalized) {
    throw statusError('recipe_id is required', 400, { errorCode: 'WORKSHOP_RECIPE_ID_REQUIRED' });
  }
  return normalized;
}

function requiredReforgeInstanceId(body) {
  const instanceId = body.instance_id;
  if (typeof instanceId !== 'string' || instanceId.length === 0) {
    throw statusError('instance_id is required', 400, { errorCode: 'WORKSHOP_REFORGE_INSTANCE_ID_REQUIRED' });
  }
  return instanceId;
}

// The reforge writes the active save's one-off equipment and inventory, so it requires an
// active save slot and never falls back to the parent root.
function assertActiveSlot(context) {
  if (!context.activeRoot) {
    throw statusError('workshop reforge requires an active save slot. Start a new game or load a valid save slot.', 409, { errorCode: 'NO_ACTIVE_SLOT' });
  }
}

// Maps a reforge-execution throw about the caller's choice to a client error. Every
// path throws before anything is written (completeReforge validates the instance and
// the cost before its transaction). Anything else is a server-side failure (500).
function reforgeClientError(error) {
  const message = error?.message ?? '';
  if (/^unknown equipment instance for reforge:/.test(message)) return { status: 404, errorCode: 'WORKSHOP_REFORGE_INSTANCE_NOT_FOUND' };
  if (/is already at the top tier \d+ and cannot be reforged$/.test(message)) return { status: 409, errorCode: 'WORKSHOP_REFORGE_TOP_TIER' };
  if (message === 'insufficient_money') return { status: 400, errorCode: 'WORKSHOP_REFORGE_INSUFFICIENT_MONEY' };
  if (message === 'insufficient_item_quantity') return { status: 400, errorCode: 'WORKSHOP_REFORGE_INSUFFICIENT_MATERIALS' };
  return null;
}

function optionalInscription(value) {
  try {
    return normalizeCraftInscription(value);
  } catch (error) {
    throw statusError(error.message, 400, { errorCode: 'WORKSHOP_INSCRIPTION_INVALID' });
  }
}

// Maps a craft-execution throw to a client-error status: an unknown recipe or short
// materials is the caller's 400; the LM Studio config/connection errors carry their
// own 503. Anything else (e.g. a naming-gate violation on malformed LLM output) is a
// genuine server-side failure and propagates to the 500 handler. Every path leaves
// materials unconsumed (the naming writes nothing and completeCraft is atomic).
function craftClientErrorStatus(error) {
  if (error?.statusCode === 400 || error?.statusCode === 409) return error.statusCode;
  if (error?.statusCode === 503) return 503;
  const message = error?.message ?? '';
  if (/^insufficient_/.test(message)) return 400;
  if (/unknown craft recipe/.test(message)) return 400;
  return null;
}

export function canHandleWorkshopApiRoute(method, pathname) {
  return ROUTES.has(`${method} ${pathname}`);
}

export async function handleWorkshopApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  activePlayMode,
  resolveLmStudioConfig
}) {
  if (!canHandleWorkshopApiRoute(req.method, url.pathname)) return false;
  assertRoutingMode(activePlayMode);
  const root = context.activeRoot ?? context.root;
  const save = captureSave({ root });
  // Server-authoritative exit destination for the workshop, resolved identically for
  // arrival and craft. The workshop is a stay-and-craft screen with no cost guarantee
  // (every recipe may be unaffordable), so the arrival response must already carry the
  // way out instead of the frontend hardcoding it; the craft response returns the same
  // value. In routing mode this is the routing hub.
  const postContentScreen = ROUTING_HUB_SCREEN;

  if (req.method === 'GET' && url.pathname === '/api/workshop') {
    const arrivalView = await buildWorkshopArrivalView({ root, authoringRoot: context.root });
    // content_entered: this week's workshop content result is on the save, so the exit spends the week; until then the
    // exit is the pre-entry return that gives the week back.
    const state = await save.storage.readJson('game_data/runtime_state.json');
    return sendJson(res, {
      ...arrivalView,
      content_entered: isRoutingContentResultOfThisWeek(state, 'workshop'),
      post_content_screen: postContentScreen
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/workshop/craft') {
    const body = await readBody(req);
    const recipeId = requiredRecipeId(body.recipe_id);
    const inscription = optionalInscription(body.inscription);
    // The same craft asked for again while this one is at work is refused before it reads anything.
    return await runExclusiveGeneration({ save, name: `workshop-craft:${recipeId}` }, async () => {
      // Resolve the LM config before crafting: an unconfigured LM Studio fails fast here
      // (503) with nothing consumed, matching the conversation requirement level.
      const config = await resolveLmStudioConfig();
      let crafted;
      try {
        crafted = await executeWorkshopCraft({
          save,
          recipe_id: recipeId,
          ...(inscription !== null ? { inscription } : {}),
          config,
          now: new Date().toISOString()
        });
      } catch (error) {
        const status = craftClientErrorStatus(error);
        if (status) return sendJson(res, { error: error.message, ...(error.errorCode ? { error_code: error.errorCode } : {}) }, status);
        throw error;
      }
      return sendJson(res, { result: crafted.result, state: crafted.state, post_content_screen: postContentScreen });
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/workshop/reforge') {
    assertActiveSlot(context);
    const instanceId = requiredReforgeInstanceId(await readBody(req, { notObjectErrorCode: 'WORKSHOP_REFORGE_BODY_INVALID' }));
    let reforged;
    try {
      reforged = await executeWorkshopReforge({ save, authoringRoot: context.root, instance_id: instanceId, now: new Date().toISOString() });
    } catch (error) {
      const clientError = reforgeClientError(error);
      if (clientError) return sendJson(res, { error: error.message, error_code: clientError.errorCode }, clientError.status);
      throw error;
    }
    return sendJson(res, { result: reforged.result, state: reforged.state, post_content_screen: postContentScreen });
  }

  return sendJson(res, { error: 'not found' }, 404);
}
