import { ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';
import { decodeUrlPart, requestInputError } from './httpHelpers.mjs';
import { ensureLmStudioConversationConfig } from './lmStudioSettingsApi.mjs';
import {
  getArenaState,
  enterArenaTournament,
  startArenaMatch,
  applyArenaMatchAction,
  replayArenaMatch,
  generateArenaMatchVoices,
  generateArenaTournamentResultFlavor
} from '../arena/arenaSession.mjs';

// The 闘技会 HTTP surface (arena is a routing destination). The handler stays thin — descriptor gathering, bracket
// state, engine stepping, reward granting, and LLM flavor generation live in arenaSession; thrown status errors
// are mapped to JSON responses by the server's top-level handler.
//
// The two LLM flavor routes (match voices / result flavor) resolve the LM config before touching the save, so an unconfigured /
// unreachable LM is a clean 503 with nothing consumed — and, because flavor is independent of combat / reward /
// bracket, the non-flavor routes stay LM-free (arena's combat + reward flow needs no LM).
const ARENA_FIXED_ROUTES = new Set([
  'GET /api/arena/state',
  'POST /api/arena/enter',
  'POST /api/arena/match/start',
  'POST /api/arena/action',
  'POST /api/arena/match/voices',
  'POST /api/arena/result-flavor'
]);
const ARENA_REPLAY_PATTERN = /^\/api\/arena\/match\/([^/]+)\/replay$/;

// Every file a tournament's conclusion writes (an entry concludes a spectated one, an action a played one).
const CONCLUDE_FILES = ['game_data/player_equipment.json', 'game_data/player_inventory.json', 'game_data/runtime_state.json'];

const ACTION_TYPES = ['move', 'cast', 'heal_spell', 'use_consumable', 'wait'];
const MOVE_DIRECTIONS = ['up', 'down', 'left', 'right'];

// The part of an action the request alone decides. What depends on the match (its target, its mana, its item) is the
// engine's action_error.
function requiredArenaAction(body) {
  const action = body.action;
  if (!ACTION_TYPES.includes(action?.type)) {
    throw requestInputError(`arena action.type must be one of ${ACTION_TYPES.join('/')}: ${JSON.stringify(action?.type)}`, 'invalid_action_type');
  }
  if (action.type === 'move' && !MOVE_DIRECTIONS.includes(action.direction)) {
    throw requestInputError(`arena action.direction must be one of ${MOVE_DIRECTIONS.join('/')}: ${JSON.stringify(action.direction)}`, 'invalid_direction');
  }
  return action;
}

export function canHandleArenaApiRoute(method, pathname) {
  if (ARENA_FIXED_ROUTES.has(`${method} ${pathname}`)) return true;
  return method === 'GET' && ARENA_REPLAY_PATTERN.test(pathname);
}

export async function handleArenaApi({ req, res, url, context, sendJson, readBody, activePlayMode }) {
  if (!activePlayMode || typeof activePlayMode !== 'object') throw new Error('activePlayMode is required');
  if (activePlayMode.mode !== 'routing') {
    return sendJson(res, { error: 'arena requires routing mode', error_code: 'ROUTING_MODE_REQUIRED' }, 409);
  }
  const root = context.activeRoot ?? context.root;
  const save = captureSave({ root });
  const { storage } = save;
  const authoringRoot = context.root;
  // The return-to-hub screen is owned here and passed down explicitly.
  const postContentScreen = ROUTING_HUB_SCREEN;

  if (req.method === 'GET' && url.pathname === '/api/arena/state') {
    return sendJson(res, await getArenaState({ root, authoringRoot }));
  }
  if (req.method === 'POST' && url.pathname === '/api/arena/match/voices') {
    const body = await readBody(req);
    // Resolve the LM config before the save is read (clean 503 if unconfigured); flavor is independent of the combat/reward flow.
    const config = await ensureLmStudioConversationConfig(context);
    return sendJson(res, await generateArenaMatchVoices({ save, config, matchId: body.match_id }));
  }
  if (req.method === 'POST' && url.pathname === '/api/arena/result-flavor') {
    const config = await ensureLmStudioConversationConfig(context);
    return sendJson(res, await generateArenaTournamentResultFlavor({ save, config }));
  }
  if (req.method === 'POST' && url.pathname === '/api/arena/enter') {
    const body = await readBody(req);
    return sendJson(res, await save.commit(() => enterArenaTournament({ root, storage, authoringRoot, mode: body.mode, postContentScreen }), { undo: CONCLUDE_FILES }));
  }
  if (req.method === 'POST' && url.pathname === '/api/arena/match/start') {
    return sendJson(res, await save.commit(() => startArenaMatch({ root, storage, authoringRoot })));
  }
  if (req.method === 'POST' && url.pathname === '/api/arena/action') {
    const action = requiredArenaAction(await readBody(req));
    return sendJson(res, await save.commit(() => applyArenaMatchAction({ root, storage, authoringRoot, action, postContentScreen }), { undo: CONCLUDE_FILES }));
  }
  const replayMatch = ARENA_REPLAY_PATTERN.exec(url.pathname);
  if (req.method === 'GET' && replayMatch) {
    return sendJson(res, await replayArenaMatch({ root, matchId: decodeUrlPart(replayMatch[1]) }));
  }
  return sendJson(res, { error: 'not found' }, 404);
}
