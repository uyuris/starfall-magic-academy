// 競売場 (auction house) HTTP surface: the routing-destination server routes for `auction` → `academy-auction`.
// It exposes the weekly slot state, entry (week slot build), the per-utterance streamed master口上 (SSE, 1 request =
// 1 utterance), the structured 事前の呟き (JSON・one selected 客 or skipped), the structured NPC bid turn, the player
// bid/pass, the atomic lot resolution, and the early leave (途中退席・早期閉場). The handler stays thin — the bid loop,
// LLM generation, award writers, and content result live in routingAuctionSession; thrown status errors are mapped to JSON (or SSE error events on an already-open stream).
//
// Every LLM-backed route resolves the LM config first, so an unconfigured/unreachable LM fails fast (503) with
// nothing consumed — the errand/study/workshop/atelier contract.

import { ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { captureSave, releaseLeftGenerations, runExclusiveGeneration } from './conversationTurnExclusion.mjs';
import {
  getAuctionState,
  enterAuction,
  discardUnopenedAuction,
  readAuctionDeparture,
  speakAuctionOpening,
  streamMasterOpening,
  streamMasterGoad,
  streamMasterHammer,
  resolveLotMurmur,
  resolveNpcBidTurn,
  applyPlayerBid,
  applyPlayerPass,
  resolveAuctionLot,
  closeAuctionEarly,
  listConsignableItems,
  submitConsignment,
  skipConsignment,
  streamConsignmentOpening,
  resolveConsignmentMurmur,
  streamConsignmentHammer,
  resolveConsignmentNpcBidTurn,
  resolveConsignmentLot
} from '../routingAuctionSession.mjs';

const ROUTES = new Set([
  'GET /api/auction/state',
  'POST /api/auction/enter',
  'POST /api/auction/lot/opening/stream',
  'POST /api/auction/lot/murmur',
  'POST /api/auction/lot/goad/stream',
  'POST /api/auction/lot/hammer/stream',
  'POST /api/auction/npc-bid',
  'POST /api/auction/bid',
  'POST /api/auction/lot/resolve',
  'POST /api/auction/leave',
  // consignment (player-listed lot・出品側)
  'GET /api/auction/consignment/options',
  'POST /api/auction/consignment/submit',
  'POST /api/auction/consignment/skip',
  'POST /api/auction/consignment/opening/stream',
  'POST /api/auction/consignment/murmur',
  'POST /api/auction/consignment/hammer/stream',
  'POST /api/auction/consignment/npc-bid',
  'POST /api/auction/consignment/resolve'
]);

const STREAM_ROUTES = new Set([
  'POST /api/auction/lot/opening/stream',
  'POST /api/auction/lot/goad/stream',
  'POST /api/auction/lot/hammer/stream',
  'POST /api/auction/consignment/opening/stream',
  'POST /api/auction/consignment/hammer/stream'
]);

const OPENING_ROUTES = new Set([
  'POST /api/auction/lot/opening/stream',
  'POST /api/auction/consignment/opening/stream'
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
    throw statusError('auction content requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
  }
}

// Maps a session throw to a client-error status: a bad request / missing bidder / state conflict is the caller's
// 400/404/409; the LM config/connection error carries its own 503; the economy writer's insufficient-funds throw
// (`insufficient_money`, a plain untagged Error) is a 400 — the same message-prefix classification the workshop /
// atelier API mappers use for the shared consumeInventoryItems throw. Anything else (e.g. a generation gate
// violation on malformed LLM output that is not tagged 503) propagates to the top-level 500 handler.
function auctionClientErrorStatus(error) {
  if (error?.statusCode === 400 || error?.statusCode === 404 || error?.statusCode === 409) return error.statusCode;
  if (error?.statusCode === 503) return 503;
  if (/^insufficient_/.test(error?.message ?? '')) return 400;
  return null;
}

function auctionErrorPayload(error) {
  return { error: error.message, ...(error.errorCode ? { error_code: error.errorCode } : {}) };
}

function sendAuctionError(res, sendJson, error) {
  const status = auctionClientErrorStatus(error);
  if (status === null) throw error;
  return sendJson(res, auctionErrorPayload(error), status);
}

// What makes two generations of an auction the same one: the line asked for, its lot, and the bidder who answers.
function auctionGenerationName(route, { lot_index: lotIndex = null, character_id: characterId = null }) {
  return `${route}:${JSON.stringify([lotIndex, characterId])}`;
}

export function canHandleAuctionApiRoute(method, pathname) {
  return ROUTES.has(`${method} ${pathname}`);
}

// Runs a streamed master speech over SSE: opens the stream, forwards each chat delta as assistant_delta,
// emits assistant_complete + result on success, and an error event on failure (the LM config was already resolved
// as JSON 503 before the stream opened). `generate(onDelta)` returns the session result carrying `utterance`.
async function runAuctionSpeechStream({ res, openSse, sendSseEvent, generate }) {
  openSse(res);
  try {
    sendSseEvent(res, 'status', { phase: 'chat_started' });
    const result = await generate((delta) => sendSseEvent(res, 'assistant_delta', { delta }));
    sendSseEvent(res, 'assistant_complete', { content: result.utterance });
    sendSseEvent(res, 'result', result);
  } catch (error) {
    sendSseEvent(res, 'error', auctionErrorPayload(error));
  } finally {
    res.end();
  }
}

export async function handleAuctionApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  activePlayMode,
  resolveLmStudioConfig,
  openSse,
  sendSseEvent
}) {
  if (!canHandleAuctionApiRoute(req.method, url.pathname)) return false;
  assertRoutingMode(activePlayMode);
  const root = context.activeRoot ?? context.root;
  const save = captureSave({ root });
  const authoringRoot = context.root;
  const postContentScreen = ROUTING_HUB_SCREEN;
  const route = `${req.method} ${url.pathname}`;

  // A streamed route resolves the LM config as a JSON 503 BEFORE opening the SSE stream (so an unconfigured LM is a
  // clean 503, not an in-stream error). A non-stream LM route does the same inline below.
  if (STREAM_ROUTES.has(route)) {
    const body = await readBody(req);
    return await runExclusiveGeneration({ save, name: auctionGenerationName(route, body) }, async () => {
      // The two openings can be the visit's first 口上, whose failure takes the unopened auction away — a missing LM config
      // included.
      const visit = OPENING_ROUTES.has(route)
        ? { save, departure: await readAuctionDeparture({ save }), priorUtterances: body.prior_utterances }
        : null;
      const speakOpening = (speak) => speakAuctionOpening({ ...visit, speak });
      let config;
      try {
        config = await resolveLmStudioConfig();
      } catch (error) {
        if (visit !== null) await discardUnopenedAuction({ ...visit, error });
        return sendAuctionError(res, sendJson, error);
      }
      if (route === 'POST /api/auction/lot/opening/stream') {
        return runAuctionSpeechStream({ res, openSse, sendSseEvent, generate: (onDelta) => speakOpening(() => streamMasterOpening({ save, config, lotIndex: body.lot_index, priorUtterances: body.prior_utterances, onDelta })) });
      }
      if (route === 'POST /api/auction/lot/goad/stream') {
        return runAuctionSpeechStream({
          res,
          openSse,
          sendSseEvent,
          generate: async (onDelta) => {
            if (typeof body.bidder_name !== 'string' || !body.bidder_name.trim()) {
              throw statusError('bidder_name must be a non-empty string', 400, { errorCode: 'AUCTION_BAD_REQUEST' });
            }
            return await streamMasterGoad({ save, config, lotIndex: body.lot_index, current: body.current, bidderName: body.bidder_name, priorUtterances: body.prior_utterances, onDelta });
          }
        });
      }
      if (route === 'POST /api/auction/lot/hammer/stream') {
        return runAuctionSpeechStream({ res, openSse, sendSseEvent, generate: (onDelta) => streamMasterHammer({ save, config, lotIndex: body.lot_index, priorUtterances: body.prior_utterances, onDelta }) });
      }
      if (route === 'POST /api/auction/consignment/opening/stream') {
        return runAuctionSpeechStream({ res, openSse, sendSseEvent, generate: (onDelta) => speakOpening(() => streamConsignmentOpening({ save, config, priorUtterances: body.prior_utterances, onDelta })) });
      }
      // consignment hammer
      return runAuctionSpeechStream({ res, openSse, sendSseEvent, generate: (onDelta) => streamConsignmentHammer({ save, config, priorUtterances: body.prior_utterances, onDelta }) });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/auction/state') {
    return sendJson(res, await getAuctionState({ save }));
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/enter') {
    // Validate the LM is configured before building the week slot (subsequent steps require it); the draw itself
    // is LM-free, so the resolved config is used only as the pre-build gate.
    try {
      await resolveLmStudioConfig();
      return sendJson(res, await enterAuction({ save, authoringRoot, postContentScreen }));
    } catch (error) {
      return sendAuctionError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/lot/murmur') {
    const body = await readBody(req);
    return await runExclusiveGeneration({ save, name: auctionGenerationName(route, body) }, async () => {
      try {
        // The LM config is resolved first like every LLM-backed route; a skipped murmur (no eligible 客) then answers
        // without calling the model.
        const config = await resolveLmStudioConfig();
        return sendJson(res, await resolveLotMurmur({ save, authoringRoot, config, lotIndex: body.lot_index }));
      } catch (error) {
        return sendAuctionError(res, sendJson, error);
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/npc-bid') {
    const body = await readBody(req);
    return await runExclusiveGeneration({ save, name: auctionGenerationName(route, body) }, async () => {
      try {
        const config = await resolveLmStudioConfig();
        return sendJson(res, await resolveNpcBidTurn({
          save,
          authoringRoot,
          config,
          lotIndex: body.lot_index,
          characterId: body.character_id,
          current: body.current,
          highestBidder: body.highest_bidder ?? null,
          highestBidderName: body.highest_bidder_name ?? null,
          history: body.history
        }));
      } catch (error) {
        return sendAuctionError(res, sendJson, error);
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/bid') {
    const body = await readBody(req);
    try {
      if (body.pass === true) {
        return sendJson(res, await applyPlayerPass({ save, lotIndex: body.lot_index }));
      }
      return sendJson(res, await applyPlayerBid({ save, lotIndex: body.lot_index, current: body.current, addAmount: body.add_amount }));
    } catch (error) {
      return sendAuctionError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/lot/resolve') {
    const body = await readBody(req);
    return await runExclusiveGeneration({ save, name: auctionGenerationName(route, { lot_index: body.lot_index }) }, async () => {
      try {
        // A player win needs the LLM (naming / persona); resolve the config first so an unconfigured LM is a 503
        // with nothing consumed. An NPC win / 流札 does not call the model, but the pre-gate is harmless and uniform.
        const config = await resolveLmStudioConfig();
        return sendJson(res, await resolveAuctionLot({
          save,
          config,
          lotIndex: body.lot_index,
          winner: body.winner ?? null,
          amount: body.amount ?? null,
          postContentScreen
        }));
      } catch (error) {
        return sendAuctionError(res, sendJson, error);
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/leave') {
    try {
      // 途中退席: closes the week's in-progress auction early. LM-free (the unheld lots are never generated), so no
      // LM config gate.
      const closed = await closeAuctionEarly({ save, postContentScreen });
      releaseLeftGenerations({ playRoot: root });
      return sendJson(res, closed);
    } catch (error) {
      return sendAuctionError(res, sendJson, error);
    }
  }

  // ----- consignment (player-listed lot・出品側) JSON routes -----

  if (req.method === 'GET' && url.pathname === '/api/auction/consignment/options') {
    try {
      return sendJson(res, await listConsignableItems({ save }));
    } catch (error) {
      return sendAuctionError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/consignment/submit') {
    const body = await readBody(req);
    try {
      return sendJson(res, await submitConsignment({ save, source: body.source }));
    } catch (error) {
      return sendAuctionError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/consignment/skip') {
    try {
      return sendJson(res, await skipConsignment({ save }));
    } catch (error) {
      return sendAuctionError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/consignment/murmur') {
    return await runExclusiveGeneration({ save, name: auctionGenerationName(route, {}) }, async () => {
      try {
        const config = await resolveLmStudioConfig();
        return sendJson(res, await resolveConsignmentMurmur({ save, authoringRoot, config }));
      } catch (error) {
        return sendAuctionError(res, sendJson, error);
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/consignment/npc-bid') {
    const body = await readBody(req);
    return await runExclusiveGeneration({ save, name: auctionGenerationName(route, body) }, async () => {
      try {
        const config = await resolveLmStudioConfig();
        return sendJson(res, await resolveConsignmentNpcBidTurn({
          save,
          authoringRoot,
          config,
          characterId: body.character_id,
          current: body.current,
          highestBidder: body.highest_bidder ?? null,
          highestBidderName: body.highest_bidder_name ?? null,
          history: body.history
        }));
      } catch (error) {
        return sendAuctionError(res, sendJson, error);
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auction/consignment/resolve') {
    const body = await readBody(req);
    // The same settlement asked for again while this one is at work is refused before it reads anything.
    return await runExclusiveGeneration({ save, name: auctionGenerationName(route, {}) }, async () => {
      try {
        // An NPC win / 流札 never calls the model (no naming/persona on the consigner side), so this route is LM-free.
        return sendJson(res, await resolveConsignmentLot({ save, winner: body.winner ?? null, amount: body.amount ?? null }));
      } catch (error) {
        return sendAuctionError(res, sendJson, error);
      }
    });
  }

  return sendJson(res, { error: 'not found' }, 404);
}
