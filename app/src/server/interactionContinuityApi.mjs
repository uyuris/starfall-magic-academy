import { getContinuityRecordStatus, resetContinuityRecords, startInteractionSession } from '../llm/conversationPipeline.mjs';
import { ensureSelectableCharacterStorage, isSelectableCharacterId } from '../characterCatalog.mjs';
import { isHomunculusIdFormat } from '../companionRoster.mjs';
import { ensureCreatureStorage, isCreatureId } from '../creatureCatalog.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import { loadHomunculiSurface } from '../homunculusSurface.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';
import { requestInputError } from './httpHelpers.mjs';

const RESET_TARGETS = ['all', 'memory', 'skills', 'work_records'];

function unknownActorError(characterId) {
  return requestInputError(`unknown dialogue actor: ${JSON.stringify(characterId)}`, 'invalid_character_id');
}

// The actor a request names; without one it is the guide (`lina`). Whether a homunculus id is one of the save's own is
// for assertSaveKnowsActor, which reads the save.
function requestedActorId(value) {
  if (value === undefined || value === null) return 'lina';
  const known = typeof value === 'string' && value === value.trim()
    && (value === 'lina' || isSelectableCharacterId(value) || isCreatureId(value) || isHomunculusIdFormat(value));
  if (!known) throw unknownActorError(value);
  return value;
}

// A conversation starts only with an active homunculus; one that has left still has records.
async function assertSaveKnowsActor({ root, storage, characterId, departed }) {
  if (!isHomunculusIdFormat(characterId)) return;
  const { active, nameplates } = await loadHomunculiSurface({ root, storage });
  const known = departed ? [...active, ...nameplates] : active;
  if (!known.some((entry) => entry.homunculus_id === characterId)) throw unknownActorError(characterId);
}

export function isInteractionStartRoute(method, pathname) {
  return method === 'POST' && pathname === '/api/interaction/start';
}

export function canHandleInteractionContinuityApiRoute(method, pathname) {
  return (
    isInteractionStartRoute(method, pathname) ||
    (method === 'GET' && pathname === '/api/records/status') ||
    (method === 'POST' && pathname === '/api/records/reset')
  );
}

export async function handleInteractionContinuityApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody
}) {
  const root = context.activeRoot ?? context.root;

  if (req.method === 'POST' && url.pathname === '/api/interaction/start') {
    const save = captureSave({ root });
    const body = await readBody(req);
    const characterId = requestedActorId(body.character_id);
    // Drain-on-exit owns all post-processing: the previous conversation's exit fully drained the queue
    // before it transitioned here, so the session starts immediately with no entry pre-drain.
    const ensureActorStorage = async () => {
      await assertSaveKnowsActor({ storage: save.storage, characterId, departed: false });
      assertNoDungeonExploration(await save.storage.readJson('game_data/runtime_state.json'));
      if (isSelectableCharacterId(characterId)) {
        await ensureSelectableCharacterStorage({ root, authoringRoot: context.root, characterId });
      } else if (isCreatureId(characterId)) {
        await ensureCreatureStorage({ root, authoringRoot: context.root, creatureId: characterId });
      }
    };
    return sendJson(res, await startInteractionSession({ root, save, characterId, withinCommit: ensureActorStorage }));
  }

  if (req.method === 'GET' && url.pathname === '/api/records/status') {
    const characterId = requestedActorId(url.searchParams.get('character_id'));
    await assertSaveKnowsActor({ root, characterId, departed: true });
    return sendJson(res, await getContinuityRecordStatus({ root, characterId }));
  }

  if (req.method === 'POST' && url.pathname === '/api/records/reset') {
    const save = captureSave({ root });
    const body = await readBody(req);
    const characterId = requestedActorId(body.character_id);
    const target = body.target ?? 'all';
    if (!RESET_TARGETS.includes(target)) {
      throw requestInputError(`target must be one of ${RESET_TARGETS.join('/')}: ${JSON.stringify(target)}`, 'invalid_reset_target');
    }
    return sendJson(res, await save.commit(async () => {
      await assertSaveKnowsActor({ storage: save.storage, characterId, departed: true });
      return await resetContinuityRecords({ root, characterId, target });
    }));
  }
}
