import { createSaveSlot, deleteSaveSlot, describeSaveSlots, isInFlightArenaTournament, listSaveSlots, loadSaveSlot, readSaveSlotRuntimeState, updateActiveRoutingSlotPersonaVariant, updateSaveSlotNote } from '../saveLoad.mjs';
import { resolveActiveSlotPlayModeScreenRouting, resolveSlotPlayModeScreenRouting } from './playModeRouting.mjs';
import { readPlayModeSettings, resolvePlayModeSettingsPath } from './playModeSettingsApi.mjs';
import { buildStarJourneySummary, loadStarJourneyConcertPiece } from '../starJourneySummary.mjs';
import { withSlotMutationLock } from '../slotMutationLock.mjs';

const slotNoteRoutePattern = /^\/api\/slots\/[^/]+\/note$/;
const slotDeleteRoutePattern = /^\/api\/slots\/[^/]+$/;
const starJourneyRoutePattern = /^\/api\/slots\/([^/]+)\/star-journey$/;
const starJourneyPieceRoutePattern = /^\/api\/slots\/([^/]+)\/star-journey\/pieces\/([^/]+)$/;

export function canHandleSaveLoadApiRoute(method, pathname) {
  if (method === 'GET' && (pathname === '/api/save-slots' || pathname === '/api/slots')) return true;
  if (method === 'GET' && (starJourneyRoutePattern.test(pathname) || starJourneyPieceRoutePattern.test(pathname))) return true;
  if (method === 'POST' && (pathname === '/api/save' || isSaveSlotLoadRoute(method, pathname))) return true;
  if (method === 'PATCH' && pathname === '/api/slots/active/routing-persona') return true;
  if (method === 'PATCH' && slotNoteRoutePattern.test(pathname)) return true;
  if (method === 'DELETE' && slotDeleteRoutePattern.test(pathname)) return true;
  return false;
}

export function isSaveSlotLoadRoute(method, pathname) {
  return method === 'POST' && pathname === '/api/slots/load';
}

async function loadSlotWithResolvedRouting({ context, slotId, recoverRoutingFinalizations }) {
  const routing = await resolveSlotPlayModeScreenRouting({ root: context.root, slotId, loopScreen: 'academy-room' });
  if (typeof recoverRoutingFinalizations === 'function') {
    await recoverRoutingFinalizations({ slotId });
  }
  const loaded = await loadSaveSlot({
    root: context.root,
    slotId,
    postLoadScreen: routing.post_content_screen
  });
  const arenaResume = !routing.graduation_phase2_reentry
    && isInFlightArenaTournament(loaded.state, routing.active_play_mode.mode);
  return {
    ...loaded,
    ...routing,
    arena_resume: arenaResume
  };
}

export async function handleSaveLoadApi({ req, res, url, context, sendJson, readBody, recoverRoutingFinalizations = null }) {
  if (!canHandleSaveLoadApiRoute(req.method, url.pathname)) return false;

  if (req.method === 'GET' && url.pathname === '/api/save-slots') {
    sendJson(res, await listSaveSlots({ root: context.root }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/slots') {
    const slotsDescription = await describeSaveSlots({ root: context.root });
    const activeRouting = await resolveActiveSlotPlayModeScreenRouting({
      context,
      activeSlotId: slotsDescription.active_slot_id,
      loopScreen: 'academy-room'
    });
    let arenaResume = false;
    if (!activeRouting.active_slot_incompatible
      && !activeRouting.graduation_phase2_reentry
      && slotsDescription.active_slot_id
      && activeRouting.active_play_mode?.mode === 'routing') {
      const activeState = await readSaveSlotRuntimeState({ root: context.root, slotId: slotsDescription.active_slot_id });
      arenaResume = isInFlightArenaTournament(activeState, activeRouting.active_play_mode.mode);
    }
    sendJson(res, {
      ...slotsDescription,
      ...activeRouting,
      arena_resume: arenaResume
    });
    return true;
  }
  if (req.method === 'GET' && starJourneyRoutePattern.test(url.pathname)) {
    const [, slotId] = starJourneyRoutePattern.exec(url.pathname);
    sendJson(res, await buildStarJourneySummary({ root: context.root, slotId: decodeURIComponent(slotId) }));
    return true;
  }
  if (req.method === 'GET' && starJourneyPieceRoutePattern.test(url.pathname)) {
    const [, slotId, entryId] = starJourneyPieceRoutePattern.exec(url.pathname);
    sendJson(res, await loadStarJourneyConcertPiece({
      root: context.root,
      slotId: decodeURIComponent(slotId),
      entryId: decodeURIComponent(entryId)
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/save') {
    const body = await readBody(req);
    await withSlotMutationLock(context.root, async () => {
      const activePlayMode = await readPlayModeSettings(resolvePlayModeSettingsPath(context));
      sendJson(res, await createSaveSlot({
        root: context.root,
        slotId: body.slot_id,
        label: body.label,
        playMode: activePlayMode.mode,
        routingPersonaVariant: activePlayMode.routing_persona_variant,
        now: new Date().toISOString()
      }));
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/slots/load') {
    const body = await readBody(req);
    await withSlotMutationLock(context.root, async () => {
      try {
        const loaded = await loadSlotWithResolvedRouting({
          context,
          slotId: body.slot_id,
          recoverRoutingFinalizations
        });
        context.activeRoot = loaded.root;
        sendJson(res, loaded);
      } catch (error) {
        const status = error?.statusCode ?? (error?.code === 'GRADUATION_COMPLETED' ? 409 : 400);
        const payload = { error: error.message };
        if (error?.errorCode) payload.error_code = error.errorCode;
        sendJson(res, payload, status);
      }
    });
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/slots/active/routing-persona') {
    // Save-side persona re-selection: update the ACTIVE routing slot's meta variant only (never the global
    // sidecar). Out-of-set variant → 400; no active slot / non-routing active slot → 409 (explicit, no
    // silent no-op).
    const body = await readBody(req);
    await withSlotMutationLock(context.root, async () => {
      let updated;
      try {
        updated = await updateActiveRoutingSlotPersonaVariant({ root: context.root, routingPersonaVariant: body.routing_persona_variant });
      } catch (error) {
        const payload = { error: error.message };
        if (error?.errorCode) payload.error_code = error.errorCode;
        sendJson(res, payload, error?.statusCode ?? 400);
        return;
      }
      const slotsDescription = await describeSaveSlots({ root: context.root });
      sendJson(res, {
        ...updated,
        slots: slotsDescription.slots,
        active_slot_id: slotsDescription.active_slot_id
      });
    });
    return true;
  }
  if (req.method === 'PATCH' && slotNoteRoutePattern.test(url.pathname)) {
    const body = await readBody(req);
    const slotId = decodeURIComponent(url.pathname.replace(/^\/api\/slots\//, '').replace(/\/note$/, ''));
    await withSlotMutationLock(context.root, async () => {
      let slot;
      try {
        slot = await updateSaveSlotNote({ root: context.root, slotId, playerNote: body.player_note, now: new Date().toISOString() });
      } catch (error) {
        const payload = { error: error.message };
        if (error?.errorCode) payload.error_code = error.errorCode;
        sendJson(res, payload, error?.statusCode ?? 400);
        return;
      }
      const slotsDescription = await describeSaveSlots({ root: context.root });
      sendJson(res, {
        slot,
        slots: slotsDescription.slots,
        active_slot_id: slotsDescription.active_slot_id
      });
    });
    return true;
  }
  if (req.method === 'DELETE' && slotDeleteRoutePattern.test(url.pathname)) {
    const slotId = decodeURIComponent(url.pathname.replace(/^\/api\/slots\//, ''));
    await withSlotMutationLock(context.root, async () => {
      let deleted;
      try {
        deleted = await deleteSaveSlot({ root: context.root, slotId });
      } catch (error) {
        const payload = { error: error.message };
        if (error?.errorCode) payload.error_code = error.errorCode;
        sendJson(res, payload, error?.statusCode ?? 400);
        return;
      }
      if (deleted.active_slot_id === null) context.activeRoot = null;
      sendJson(res, deleted);
    });
    return true;
  }
  return false;
}
