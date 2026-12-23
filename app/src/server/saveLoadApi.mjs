import { deleteSaveSlot, describeSaveSlots, loadSaveSlot, readSaveSlotRuntimeState, resolveWeekResume, updateSaveSlotNote } from '../saveLoad.mjs';
import { resolveActiveSlotPlayModeScreenRouting, resolveSlotPlayModeScreenRouting } from './playModeRouting.mjs';
import { buildStarJourneySummary, loadStarJourneyConcertPiece } from '../starJourneySummary.mjs';
import { assertValidSlotId, readValidActiveSlotId, resolvePlayRoot } from '../playSession.mjs';
import { withSlotMutationLock } from '../slotMutationLock.mjs';
import { deleteBesideOpenSave, switchSaveAfterConversationWork } from './conversationTurnExclusion.mjs';
import { decodeUrlPart, requestInputError } from './httpHelpers.mjs';

const slotNoteRoutePattern = /^\/api\/slots\/[^/]+\/note$/;
const slotDeleteRoutePattern = /^\/api\/slots\/[^/]+$/;
const starJourneyRoutePattern = /^\/api\/slots\/([^/]+)\/star-journey$/;
const starJourneyPieceRoutePattern = /^\/api\/slots\/([^/]+)\/star-journey\/pieces\/([^/]+)$/;

export function canHandleSaveLoadApiRoute(method, pathname) {
  if (method === 'GET' && pathname === '/api/slots') return true;
  if (method === 'GET' && (starJourneyRoutePattern.test(pathname) || starJourneyPieceRoutePattern.test(pathname))) return true;
  if (isSaveSlotLoadRoute(method, pathname)) return true;
  if (method === 'PATCH' && slotNoteRoutePattern.test(pathname)) return true;
  if (method === 'DELETE' && slotDeleteRoutePattern.test(pathname)) return true;
  return false;
}

export function isSaveSlotLoadRoute(method, pathname) {
  return method === 'POST' && pathname === '/api/slots/load';
}

// The slot id of a load, which must be the id itself: the domain reads one with spaces around it as the same slot.
export function requireExactSlotId(value) {
  const slotId = assertValidSlotId(value);
  if (slotId !== value) throw requestInputError(`invalid slotId: ${JSON.stringify(value)}`, 'invalid_slot_id');
  return slotId;
}

// The slot id in a request path. One that names no slot is left to the domain, which answers it.
function slotIdFromPath(encoded) {
  const slotId = decodeUrlPart(encoded);
  if (slotId !== slotId.trim()) throw requestInputError(`invalid slotId: ${JSON.stringify(slotId)}`, 'invalid_slot_id');
  return slotId;
}

// A load judges and rewrites the save only once every conversation at work in the play area has ended: a turn, an end or
// a hub's first line finishes by writing the state it started from, which would bring back what the load cleared. A
// generation still at work is not waited for: it finds its save left when it comes to write.
async function loadSlotWithResolvedRouting({ context, slotId, recoverRoutingFinalizations }) {
  return await switchSaveAfterConversationWork({ playRoot: resolvePlayRoot(context.root) }, async () => {
    if (typeof recoverRoutingFinalizations === 'function') {
      await recoverRoutingFinalizations({ slotId });
    }
    const routing = await resolveSlotPlayModeScreenRouting({ root: context.root, slotId });
    const loaded = await loadSaveSlot({
      root: context.root,
      slotId
    });
    context.activeRoot = loaded.root;
    return {
      ...loaded,
      ...routing,
      ...resolveWeekResume(loaded.state)
    };
  });
}

// Deleting the open save leaves it like a load does: it waits for the conversations, the save reads and the save section at
// work, and what was accepted on the save writes nothing more. Deleting another save waits for the reads and the section
// only, and lets everything on the open one go on. Called under
// the slot mutation lock, so which save is open cannot change in between.
async function deleteSlotLeavingOpenSave({ context, slotId }) {
  const playRoot = resolvePlayRoot(context.root);
  const activeSlotId = await readValidActiveSlotId(context.root);
  return activeSlotId === null || activeSlotId === slotId
    ? await switchSaveAfterConversationWork({ playRoot }, ({ leaveSave }) => deleteSaveSlot({
      root: context.root,
      slotId,
      leaveOpenSave: () => {
        context.activeRoot = null;
        leaveSave();
      }
    }))
    : await deleteBesideOpenSave({ playRoot }, () => deleteSaveSlot({ root: context.root, slotId }));
}

export async function handleSaveLoadApi({ req, res, url, context, sendJson, readBody, recoverRoutingFinalizations = null }) {
  if (!canHandleSaveLoadApiRoute(req.method, url.pathname)) return false;

  if (req.method === 'GET' && url.pathname === '/api/slots') {
    const slotsDescription = await describeSaveSlots({ root: context.root });
    const activeRouting = await resolveActiveSlotPlayModeScreenRouting({
      root: context.root,
      activeSlotId: slotsDescription.active_slot_id
    });
    let weekResume = { arena_resume: false, dungeon_resume: false };
    if (activeRouting.active_play_mode !== null) {
      const activeState = await readSaveSlotRuntimeState({ root: context.root, slotId: slotsDescription.active_slot_id });
      weekResume = resolveWeekResume(activeState);
    }
    sendJson(res, {
      ...slotsDescription,
      ...activeRouting,
      ...weekResume
    });
    return true;
  }
  if (req.method === 'GET' && starJourneyRoutePattern.test(url.pathname)) {
    const [, slotId] = starJourneyRoutePattern.exec(url.pathname);
    sendJson(res, await buildStarJourneySummary({ root: context.root, slotId: slotIdFromPath(slotId) }));
    return true;
  }
  if (req.method === 'GET' && starJourneyPieceRoutePattern.test(url.pathname)) {
    const [, slotId, entryId] = starJourneyPieceRoutePattern.exec(url.pathname);
    sendJson(res, await loadStarJourneyConcertPiece({
      root: context.root,
      slotId: slotIdFromPath(slotId),
      entryId: decodeUrlPart(entryId)
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/slots/load') {
    const body = await readBody(req);
    const slotId = requireExactSlotId(body.slot_id);
    await withSlotMutationLock(context.root, async () => {
      let loaded;
      try {
        loaded = await loadSlotWithResolvedRouting({ context, slotId, recoverRoutingFinalizations });
      } catch (error) {
        if (error?.code !== 'GRADUATION_COMPLETED') throw error;
        sendJson(res, { error: error.message }, 409);
        return;
      }
      sendJson(res, loaded);
    });
    return true;
  }
  if (req.method === 'PATCH' && slotNoteRoutePattern.test(url.pathname)) {
    const body = await readBody(req);
    const slotId = slotIdFromPath(url.pathname.replace(/^\/api\/slots\//, '').replace(/\/note$/, ''));
    if (body.player_note !== undefined && typeof body.player_note !== 'string') {
      throw requestInputError(`player_note must be a string: ${JSON.stringify(body.player_note)}`, 'invalid_player_note');
    }
    await withSlotMutationLock(context.root, async () => {
      const slot = await updateSaveSlotNote({ root: context.root, slotId, playerNote: body.player_note, now: new Date().toISOString() });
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
    const slotId = slotIdFromPath(url.pathname.replace(/^\/api\/slots\//, ''));
    await withSlotMutationLock(context.root, async () => {
      sendJson(res, await deleteSlotLeavingOpenSave({ context, slotId }));
    });
    return true;
  }
  return false;
}
