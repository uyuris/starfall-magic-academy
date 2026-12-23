import { evaluateLocationsForState, moveToLocation, ensureSanrinCreaturePlacements, resolveSelectedLocationSituation, validateSanrinCreaturePlacements } from '../fieldRuntime.mjs';
import { initializeNewPlayArea, resolvePlayRoot } from '../playSession.mjs';
import { storageRefusingDungeonExploration } from '../dungeonExploration.mjs';
import { creatureEncounterSummary, listCreatureEncounterSummaries } from '../creatureCatalog.mjs';
import { createStorageApi } from '../storage.mjs';
import { resolveNewGameScreenRouting } from './playModeRouting.mjs';
import { withSlotMutationLock } from '../slotMutationLock.mjs';
import { captureSave, switchSaveAfterConversationWork } from './conversationTurnExclusion.mjs';
import { requestInputError } from './httpHelpers.mjs';

function storageFor(root) {
  return createStorageApi({ root });
}

async function readJson(root, relativePath) {
  return storageFor(root).readJson(relativePath);
}

function sendNoActiveSlot(res, sendJson) {
  return sendJson(res, {
    error: 'No active save slot is available. Start a new game or load a valid save slot.',
    error_code: 'NO_ACTIVE_SLOT'
  }, 409);
}

// Derives the current location's creature from the fixed Sanrin placement and enriches it
// (field response only — never the persisted state or /api/state) with the catalog summary,
// so arriving at a Sanrin location shows its assigned creature and can start the conversation.
// The placement is fixed (drawn at new game, re-drawn weekly), so re-visiting a location
// shows the same creature instead of a fresh per-move roll.
async function stateWithCurrentCreatureEncounter({ root, state }) {
  // A present but malformed placement is corrupted state and fails fast (never suppressed).
  const placements = validateSanrinCreaturePlacements(state.sanrin_creature_placements);
  const locationId = state.current_location_id;
  const creatureId = placements === undefined ? undefined : placements[locationId];
  // The field encounter is derived from the fixed placement alone; strip any legacy
  // persisted creature_encounter so the destructive replacement leaves no stale trace.
  const { creature_encounter: _legacyEncounter, ...withoutLegacyEncounter } = state;
  if (!creatureId) return withoutLegacyEncounter;
  return {
    ...withoutLegacyEncounter,
    creature_encounter: {
      location_id: locationId,
      creature_id: creatureId,
      status: 'available',
      creature_summary: await creatureEncounterSummary({ root, creatureId })
    }
  };
}

async function assertFieldMove({ storage, body }) {
  const { location_id: locationId, selected_visible_situation: situation } = body;
  if (typeof locationId !== 'string' || !locationId) throw requestInputError('location_id is required', 'FIELD_LOCATION_ID_REQUIRED');
  const location = (await storage.readJson('game_data/locations.json')).find((entry) => entry.id === locationId);
  if (!location) throw requestInputError(`unknown location: ${locationId}`, 'FIELD_LOCATION_UNKNOWN');
  if (location.screen && location.screen !== 'field') {
    throw requestInputError(`location is not a field location: ${locationId}`, 'FIELD_LOCATION_NOT_FIELD');
  }
  if (situation === undefined || situation === null) return;
  const unknownSituation = () => requestInputError(`selected_visible_situation is not a situation of ${locationId}`, 'FIELD_SITUATION_UNKNOWN');
  if (typeof situation !== 'string') throw unknownSituation();
  try {
    resolveSelectedLocationSituation({ location, selectedVisibleSituation: situation });
  } catch (error) {
    if (error.message === `selectedVisibleSituation must match a description variant for ${locationId}`) throw unknownSituation();
    throw error;
  }
}

export function canHandlePlaySessionFieldApiRoute(method, pathname) {
  return (
    isNewGameRoute(method, pathname) ||
    (method === 'GET' && pathname === '/api/creatures') ||
    (method === 'GET' && pathname === '/api/state') ||
    (method === 'GET' && pathname === '/api/field') ||
    (method === 'POST' && pathname === '/api/field/move')
  );
}

export function isNewGameRoute(method, pathname) {
  return method === 'POST' && pathname === '/api/new-game';
}

export async function handlePlaySessionFieldApi({ req, res, url, context, sendJson, readBody }) {
  if (req.method === 'POST' && url.pathname === '/api/new-game') {
    // The new save becomes the active one only once every conversation at work in the play area has ended: a conversation
    // started through the play root writes to whichever save is active when it writes.
    const routing = resolveNewGameScreenRouting();
    const playSession = await withSlotMutationLock(context.root, () => switchSaveAfterConversationWork({ playRoot: resolvePlayRoot(context.root) }, async () => {
      const created = await initializeNewPlayArea({
        root: context.root,
        routingPersonaVariant: routing.active_play_mode.routing_persona_variant
      });
      context.activeRoot = created.root;
      return created;
    }));
    return sendJson(res, {
      area: playSession.area,
      slot: playSession.slot,
      state: playSession.state,
      player_parameters: playSession.player_parameters,
      ...routing
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/creatures') {
    // The full creature roster is authoring-canonical (content/creatures under the
    // project root) and independent of play state, so it does not require an active slot.
    return sendJson(res, { creatures: await listCreatureEncounterSummaries({ root: context.root }) });
  }

  if (!context.activeRoot) return sendNoActiveSlot(res, sendJson);
  const root = context.activeRoot;
  const save = captureSave({ root });
  const { storage } = save;

  if (req.method === 'GET' && url.pathname === '/api/state') {
    return sendJson(res, await readJson(root, 'game_data/runtime_state.json'));
  }

  if (req.method === 'GET' && url.pathname === '/api/field') {
    // Opening the field/map fixes the Sanrin creature placement if it is not set yet
    // (ensure-if-unassigned, then fixed — same shape as the academy map fixing its stage
    // occupants on open); the week advance re-draws it. The answer is read in the section that fixes the placement, so
    // it always shows the placement the save keeps.
    const [state, locations] = await save.commit(async () => {
      await ensureSanrinCreaturePlacements({ root: storage });
      return await Promise.all([
        storage.readJson('game_data/runtime_state.json'),
        storage.readJson('game_data/locations.json')
      ]);
    });
    const responseState = await stateWithCurrentCreatureEncounter({ root, state });
    // One full-catalog evaluation: academy_stage_situations is validated against the whole location set
    // (an unknown stage key must fail fast, which a per-location subset could not detect), and the current
    // location is taken from that same evaluated set. An event-screen current location is filtered out of
    // the evaluated field, so it falls back to its raw authored form.
    const evaluatedLocations = evaluateLocationsForState({ state: responseState, locations });
    const currentLocationRaw = locations.find((location) => location.id === state.current_location_id) ?? null;
    const currentLocation = evaluatedLocations.find((location) => location.id === state.current_location_id) ?? currentLocationRaw;
    return sendJson(res, { state: responseState, current_location: currentLocation, locations: evaluatedLocations });
  }

  if (req.method === 'POST' && url.pathname === '/api/field/move') {
    const body = await readBody(req);
    return sendJson(res, await save.commit(async () => {
      await assertFieldMove({ storage, body });
      return await moveToLocation({
        root: storageRefusingDungeonExploration(storage),
        locationId: body.location_id,
        selectedVisibleSituation: body.selected_visible_situation
      });
    }));
  }
}
