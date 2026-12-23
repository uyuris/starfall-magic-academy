import { getStageFlagStatus, loadStageFlags, setAllStageFlagsActive, setStageFlagActive, setStageFlagJudgmentFlowEnabled } from '../stageFlags.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import {
  EVENT_PARTNER_NOT_ACCEPTED_ERROR_CODE,
  EVENT_PARTNER_NOT_SELECTABLE_ERROR_CODE,
  EVENT_PARTNER_REQUIRED_ERROR_CODE,
  decorateEventFlags,
  getEventFlagStatus,
  loadEventFlags,
  setAllEventFlagsActive,
  setEventCompletionFlagActive,
  setEventFlagActive,
  startEventFlagInteraction
} from '../eventFlags.mjs';
import { getRecentLlmRequests } from '../llm/llmRequestLog.mjs';
import { setElapsedWeeksDebug } from '../graduationEnding.mjs';
import { setRelationshipDebugState } from '../relationshipState.mjs';
import { grantAllDungeonMaterials, loadInventory } from '../economy.mjs';
import { ROUTING_PERSONA_VARIANTS } from '../playMode.mjs';
import { readValidActiveSlotId } from '../playSession.mjs';
import { routingPersonaDisplayName } from '../routingPersona.mjs';
import { isDegradedSlotError, readSaveSlotActivePlayMode } from '../saveLoad.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';
import { requestInputError } from './httpHelpers.mjs';

const EVENT_PARTNER_ERROR_CODES = [
  EVENT_PARTNER_NOT_ACCEPTED_ERROR_CODE,
  EVENT_PARTNER_REQUIRED_ERROR_CODE,
  EVENT_PARTNER_NOT_SELECTABLE_ERROR_CODE
];

// The display name of the active save's guide, or null when no guide is decided: no active save, a save that cannot be
// loaded, or one whose guide is not in the closed set any more (it stays listable, so its flags stay readable too).
async function activePersonaName(context) {
  const slotId = await readValidActiveSlotId(context.root);
  if (!slotId) return null;
  try {
    const { routing_persona_variant: variant } = await readSaveSlotActivePlayMode({ root: context.root, slotId });
    return ROUTING_PERSONA_VARIANTS.includes(variant) ? routingPersonaDisplayName(variant) : null;
  } catch (error) {
    if (isDegradedSlotError(error)) return null;
    throw error;
  }
}

// The event flag status with the guide's name beside the authored texts, which keep their {{persona_name}} token.
async function withPersonaName(context, status) {
  return { ...status, persona_name: await activePersonaName(context) };
}

function assertBoolean(body, field) {
  if (typeof body[field] !== 'boolean') {
    throw requestInputError(`${field} must be a boolean: ${JSON.stringify(body[field])}`, 'invalid_flag_state');
  }
}

async function assertStageFlag({ root, flagId }) {
  const { flags } = await loadStageFlags({ root });
  if (!flags.some((flag) => flag.id === flagId)) throw requestInputError(`unknown stage flag: ${flagId}`, 'unknown_flag');
}

async function requiredEventFlag({ root, flagId }) {
  const { flags } = await loadEventFlags({ root });
  const flag = flags.find((entry) => entry.id === flagId);
  if (!flag) throw requestInputError(`unknown event flag: ${flagId}`, 'unknown_flag');
  return flag;
}

// The event a start asks for is ready and has a conversation to start, with somebody to hold it with and on one of the
// academy's stages (the routing hub's own event is started by the hub). While a dungeon run is explored, none starts.
async function assertEventStartable({ save, flagId, partnerCharacterId }) {
  const [definitions, state, inventory] = await Promise.all([
    loadEventFlags({ root: save.root }),
    save.storage.readJson('game_data/runtime_state.json'),
    loadInventory({ root: save.root })
  ]);
  assertNoDungeonExploration(state);
  const { pending_events: pendingEvents } = decorateEventFlags(definitions, state, inventory);
  const ready = pendingEvents.find((entry) => entry.id === flagId);
  if (!ready) throw requestInputError(`event flag is not ready: ${flagId}`);
  if (!ready.interaction?.location_id) throw requestInputError(`event flag does not define an interaction: ${flagId}`);
  if (partnerCharacterId === null && !ready.interaction.partner && !ready.character_id) {
    throw requestInputError(`event flag source character is missing: ${flagId}`);
  }
  // A partner this event does not take is startEventFlagInteraction's to refuse, with its own code.
  if (partnerCharacterId !== null && !ready.interaction.partner) return;
  const locations = await save.storage.readJson('game_data/locations.json');
  if (!locations.some((location) => location.id === ready.interaction.location_id)) {
    throw requestInputError(`event flag is not held at an academy location: ${flagId}`);
  }
}

// buddy_character_id is an id, or null (or blank) for no buddy; enemy_character_ids is a list of ids. Which ids the
// roster and the save know is setRelationshipDebugState's to answer.
function assertRelationshipRequest({ buddy_character_id: buddy, enemy_character_ids: enemies }) {
  const invalid = (field, value) => requestInputError(`${field} is invalid: ${JSON.stringify(value)}`, 'invalid_character_id');
  const isExactText = (value) => typeof value === 'string' && value === value.trim();
  if (buddy !== undefined && buddy !== null && !isExactText(buddy)) throw invalid('buddy_character_id', buddy);
  if (enemies !== undefined && !(Array.isArray(enemies) && enemies.every((id) => isExactText(id) && id !== ''))) {
    throw invalid('enemy_character_ids', enemies);
  }
}

export function canHandleFlagDebugRoute(method, pathname) {
  if (method === 'GET' && pathname === '/api/flags') return true;
  if (method === 'POST' && pathname === '/api/flags/set') return true;
  if (method === 'POST' && pathname === '/api/flags/judgment-flow') return true;
  if (method === 'POST' && pathname === '/api/flags/all-on') return true;
  if (method === 'GET' && pathname === '/api/event-flags') return true;
  if (method === 'POST' && pathname === '/api/event-flags/set') return true;
  if (method === 'POST' && pathname === '/api/event-flags/completion/set') return true;
  if (method === 'POST' && pathname === '/api/event-flags/all-on') return true;
  if (method === 'POST' && pathname === '/api/event-flags/all-off') return true;
  if (method === 'POST' && pathname === '/api/event-flags/start') return true;
  if (method === 'GET' && pathname === '/api/debug/llm-requests') return true;
  if (method === 'POST' && pathname === '/api/debug/relationships') return true;
  if (method === 'POST' && pathname === '/api/debug/weeks') return true;
  if (method === 'POST' && pathname === '/api/debug/dungeon-materials') return true;
  return false;
}

export async function handleFlagDebugApi({ req, res, url, context, sendJson, readBody }) {
  if (!canHandleFlagDebugRoute(req.method, url.pathname)) return false;
  const root = context.activeRoot ?? context.root;

  if (req.method === 'GET' && url.pathname === '/api/flags') {
    sendJson(res, await getStageFlagStatus({ root }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/flags/set') {
    const save = captureSave({ root });
    const body = await readBody(req);
    assertBoolean(body, 'active');
    sendJson(res, await save.commit(async () => {
      await assertStageFlag({ root, flagId: body.flag_id });
      return await setStageFlagActive({ root, flagId: body.flag_id, active: body.active });
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/flags/judgment-flow') {
    const save = captureSave({ root });
    const body = await readBody(req);
    assertBoolean(body, 'enabled');
    sendJson(res, await save.commit(async () => {
      await assertStageFlag({ root, flagId: body.flag_id });
      return await setStageFlagJudgmentFlowEnabled({ root, flagId: body.flag_id, enabled: body.enabled });
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/flags/all-on') {
    const save = captureSave({ root });
    sendJson(res, await save.commit(() => setAllStageFlagsActive({ root, active: true })));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/event-flags') {
    sendJson(res, await withPersonaName(context, await getEventFlagStatus({ root })));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/event-flags/set') {
    const save = captureSave({ root });
    const body = await readBody(req);
    assertBoolean(body, 'active');
    sendJson(res, await save.commit(async () => {
      await requiredEventFlag({ root, flagId: body.flag_id });
      return await withPersonaName(context, await setEventFlagActive({ root, flagId: body.flag_id, active: body.active }));
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/event-flags/completion/set') {
    const save = captureSave({ root });
    const body = await readBody(req);
    assertBoolean(body, 'active');
    sendJson(res, await save.commit(async () => {
      const flag = await requiredEventFlag({ root, flagId: body.flag_id });
      if (!flag.completed_flag_id) throw requestInputError(`event flag does not define a completion flag: ${body.flag_id}`, 'flag_without_completion');
      return await withPersonaName(context, await setEventCompletionFlagActive({ root, flagId: body.flag_id, active: body.active }));
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/event-flags/all-on') {
    const save = captureSave({ root });
    sendJson(res, await save.commit(async () => withPersonaName(context, await setAllEventFlagsActive({ root, active: true }))));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/event-flags/all-off') {
    const save = captureSave({ root });
    sendJson(res, await save.commit(async () => withPersonaName(context, await setAllEventFlagsActive({ root, active: false }))));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/event-flags/start') {
    const save = captureSave({ root });
    const body = await readBody(req);
    // A start that is refused writes nothing and is the caller's 400. The refusal of a request whose save was left comes
    // from the commit itself, as its 409.
    sendJson(res, await save.commit(async () => {
      const partnerCharacterId = body.partner_character_id ?? null;
      await assertEventStartable({ save, flagId: body.flag_id, partnerCharacterId });
      try {
        // partner_character_id is the counterpart of an interaction.partner event (one student at its stage);
        // startEventFlagInteraction refuses it on every other event and requires it on those.
        return await startEventFlagInteraction({ root, flagId: body.flag_id, screen: body.screen, partnerCharacterId });
      } catch (error) {
        if (EVENT_PARTNER_ERROR_CODES.includes(error.errorCode)) throw requestInputError(error.message, error.errorCode);
        throw error;
      }
    }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/debug/llm-requests') {
    sendJson(res, getRecentLlmRequests());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/debug/relationships') {
    const save = captureSave({ root });
    const body = await readBody(req);
    assertRelationshipRequest(body);
    sendJson(res, await save.commit(() => setRelationshipDebugState({
      root,
      buddyCharacterId: body.buddy_character_id ?? null,
      enemyCharacterIds: body.enemy_character_ids ?? []
    })));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/debug/weeks') {
    const save = captureSave({ root });
    const body = await readBody(req);
    if (!Number.isSafeInteger(body.elapsed_weeks) || body.elapsed_weeks < 0) {
      throw requestInputError(`elapsed_weeks must be a non-negative integer: ${JSON.stringify(body.elapsed_weeks)}`, 'invalid_elapsed_weeks');
    }
    sendJson(res, await save.commit(() => setElapsedWeeksDebug({ root, elapsedWeeks: body.elapsed_weeks })));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/debug/dungeon-materials') {
    const save = captureSave({ root });
    sendJson(res, await save.commit(() => grantAllDungeonMaterials({ root })));
    return true;
  }
  return false;
}
