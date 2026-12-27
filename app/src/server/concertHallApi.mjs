// 奏楽堂 HTTP surface: routing-only routes over the feature owner (routingConcertHall.mjs) and the 収蔵
// surface (concertHallPieces.mjs).
//   GET   /api/concert-hall                     arrival (week / content_entered / exit / performer / shelf / 由来 candidates) — LM 不要
//   POST  /api/concert-hall/compose             { free_text?, inspiration? } → SSE: `stage` per stage, then `done` | `error`
//   GET   /api/concert-hall/pieces/<entry_id>   one stored piece for 再演 — LM 不要
//   GET   /api/concert-hall/bgm                 the custom BGM choice { custom_bgm_piece_id, piece } — LM 不要
//   PATCH /api/concert-hall/bgm                 { piece_id: string | null } → the updated choice — LM 不要
// Every route requires routing mode (409 ROUTING_MODE_REQUIRED). The compose route resolves the LM config
// as a JSON 503 BEFORE opening the stream (the auction discipline) — after the body and its 由来 reference
// are checked and resolved, so a malformed / unknown 由来 is refused before any LM config or call — reads
// every input before the first byte, and once the stream is open every failure closes it with an `error` event (HTTP stays 200).

import { ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { captureSave, runExclusiveGeneration } from './conversationTurnExclusion.mjs';
import { decodeUrlPart } from './httpHelpers.mjs';
import { assertRecognizedRoutingProvider } from './routingProvider.mjs';
import { loadConcertHallCatalog, resolveConcertHallGuidance } from '../concertHallCatalog.mjs';
import { findConcertHallPiece, loadConcertHallCustomBgm, setConcertHallCustomBgm } from '../concertHallPieces.mjs';
import {
  buildConcertHallArrival,
  buildConcertHallCandidates,
  commitConcertHallPiece,
  composeConcertHallPiece,
  readConcertHallComposeVisit,
  resolveConcertHallInspiration
} from '../routingConcertHall.mjs';
import { isRoutingContentResultOfThisWeek } from '../graduationEnding.mjs';
import { assembleConcertHallScore, generateConcertHallPiece } from '../llm/concertHallGeneration.mjs';

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';
const PIECE_ROUTE_PREFIX = '/api/concert-hall/pieces/';

const BGM_ROUTE = '/api/concert-hall/bgm';

const ROUTES = new Set([
  'GET /api/concert-hall',
  'POST /api/concert-hall/compose',
  `GET ${BGM_ROUTE}`,
  `PATCH ${BGM_ROUTE}`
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
    throw statusError('concert hall content requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
  }
}

// The piece route addresses one entry_id verbatim: exactly one non-empty segment after the prefix, still percent-encoded.
function pieceRouteEncodedEntryId(pathname) {
  if (!pathname.startsWith(PIECE_ROUTE_PREFIX)) return null;
  const rest = pathname.slice(PIECE_ROUTE_PREFIX.length);
  if (!rest || rest.includes('/')) return null;
  return rest;
}

export function canHandleConcertHallApiRoute(method, pathname) {
  if (ROUTES.has(`${method} ${pathname}`)) return true;
  return method === 'GET' && pieceRouteEncodedEntryId(pathname) !== null;
}

const COMPOSE_BODY_KEYS = ['free_text', 'inspiration'];

// The compose body is closed: { free_text?, inspiration? }. An extra key is a caller that believes in an
// affordance this API does not have, so it is refused rather than ignored. `free_text` is a string when
// present; `inspiration` is null or a 由来 reference (its shape is checked by resolveConcertHallInspiration).
// At least one of a non-blank free_text and a non-null inspiration is required. Returns the trimmed text
// ('' when absent) and the reference (null when absent). The provider seam is the query string only
// (?provider=mock).
function assertComposeBody(body) {
  const unexpected = Object.keys(body).filter((key) => !COMPOSE_BODY_KEYS.includes(key));
  if (unexpected.length > 0) {
    throw statusError(
      `unexpected body key(s) for this route: ${unexpected.join(', ')}`,
      400,
      { errorCode: 'CONCERT_HALL_BODY_UNEXPECTED_KEY' }
    );
  }
  if (Object.hasOwn(body, 'free_text') && typeof body.free_text !== 'string') {
    throw statusError('free_text must be a string', 400, { errorCode: 'CONCERT_HALL_FREE_TEXT_INVALID' });
  }
  const freeText = Object.hasOwn(body, 'free_text') ? body.free_text.trim() : '';
  const inspiration = Object.hasOwn(body, 'inspiration') ? body.inspiration : null;
  if (!freeText && inspiration === null) {
    throw statusError('free_text or inspiration is required', 400, { errorCode: 'CONCERT_HALL_COMPOSE_INPUT_REQUIRED' });
  }
  return { freeText, inspiration };
}

// The BGM body is closed: exactly { piece_id } with piece_id a non-empty string (an entry_id) or null
// (back to the default BGM).
function assertBgmBody(body) {
  const unexpected = Object.keys(body).filter((key) => key !== 'piece_id');
  if (unexpected.length > 0) {
    throw statusError(
      `unexpected body key(s) for this route: ${unexpected.join(', ')}`,
      400,
      { errorCode: 'CONCERT_HALL_BODY_UNEXPECTED_KEY' }
    );
  }
  if (body.piece_id !== null && (typeof body.piece_id !== 'string' || body.piece_id.length === 0)) {
    throw statusError('piece_id must be a non-empty string or null', 400, { errorCode: 'CONCERT_HALL_BGM_PIECE_ID_INVALID' });
  }
  return body.piece_id;
}

// The mock generator walks the same five stages as the real one with deterministic, gate-clean output
// and no LM call (the ?provider=mock affordance for tests): the first candidate material (if any), the
// first id of every axis (the piece arrives where it starts) and no wished instrument, the catalog guidance, a two-section C-major skeleton inside the direction's
// tempo band, one melody note per beat, and the real machine voicing / score assembly.
function mockConcertHallGenerators() {
  return {
    generatePiece: async ({ freeText, inspiration, candidates, axes, guidanceCatalog, performer, onStage }) => {
      const firstCandidate = [...candidates.events, ...candidates.items, ...candidates.books, ...(candidates.buddy ? [candidates.buddy] : [])][0];
      const materials = {
        materials: firstCandidate ? [firstCandidate.id] : [],
        motif_words: ['模写', '試奏'],
        remark: `${performer.name}が願いを聞き取り、材料を選んだ。`
      };
      await onStage({ stage: 'materials', payload: materials });
      const direction = {
        direction_id: axes.directions[0].id,
        arrival_direction_id: axes.directions[0].id,
        subject_id: axes.subjects[0].id,
        motif_category_id: axes.motif_categories[0].id,
        instrument: null,
        remark: freeText
          ? `「${freeText.slice(0, 12)}」の気分で一曲にしよう。`
          : `${inspiration.character_name}との思い出を一曲にしよう。`
      };
      await onStage({ stage: 'direction', payload: direction });
      const guidance = resolveConcertHallGuidance({ direction, axes, guidanceCatalog });
      await onStage({ stage: 'guidance', payload: { lines: guidance.lines } });
      const skeleton = {
        title: '模写の小品',
        key: 'C',
        mode: guidance.modes[0],
        tempo: guidance.tempo[0],
        meter: '4/4',
        sections: [
          { name: '始まり', bars: 4, chords: ['C', 'F', 'G', 'C'], character: '静かに始まる。' },
          { name: '終わり', bars: 4, chords: ['Am', 'F', 'G', 'C'], character: '穏やかに閉じる。' }
        ]
      };
      await onStage({ stage: 'skeleton', payload: skeleton });
      const sectionNotes = [];
      for (let index = 0; index < skeleton.sections.length; index += 1) {
        const pitches = ['C5', 'D5', 'E5', 'G5'];
        const melody = Array.from({ length: 16 }, (_unused, beat) => ({ pitch: pitches[beat % 4], start_beat: beat, duration_beats: 1 }));
        const notes = { melody, counter: [] };
        sectionNotes.push(notes);
        await onStage({ stage: 'section', index, payload: notes });
      }
      const score = assembleConcertHallScore({ skeleton, sectionNotes, guidance });
      return {
        materials,
        direction,
        guidance: guidance.lines,
        skeleton,
        score,
        narration: {
          materials: materials.remark,
          direction: direction.remark,
          guidance: guidance.lines,
          skeleton: skeleton.sections.map((section) => section.character)
        }
      };
    }
  };
}

function realConcertHallGenerators(config) {
  return {
    generatePiece: (args) => generateConcertHallPiece({ config, ...args })
  };
}

// The in-stream error envelope: a tagged error (generation gate, LM transport, piece surface) carries its
// own code and — for a generation failure — the stage it failed at; an untagged throw is a bug surfaced
// under CONCERT_HALL_INTERNAL_ERROR with its message, never swallowed.
function errorPayload(error) {
  return {
    code: error.errorCode ?? 'CONCERT_HALL_INTERNAL_ERROR',
    stage: error.stage ?? null,
    message: error.message
  };
}

export async function handleConcertHallApi({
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
  if (!canHandleConcertHallApiRoute(req.method, url.pathname)) return false;
  assertRoutingMode(activePlayMode);
  const root = context.activeRoot ?? context.root;
  const save = captureSave({ root });
  const { storage } = save;

  if (req.method === 'GET' && url.pathname === '/api/concert-hall') {
    // Arrival view for the stay-type concert hall screen: the week (display header), the
    // server-authoritative exit (routing → the routing hub), the performer's lines and the shelf.
    const catalog = await loadConcertHallCatalog({ root });
    const state = await storage.readJson(RUNTIME_STATE_PATH);
    const arrival = await buildConcertHallArrival({ state, storage, root, catalog });
    const postContentScreen = ROUTING_HUB_SCREEN;
    // content_entered: this week's concert hall content result is on the save (a piece was composed this week), so the
    // exit spends the week; until then the exit gives the week back (POST /api/routing/pre-entry/return). 再演 and the
    // custom BGM choice write no content result.
    return sendJson(res, {
      week: arrival.week,
      content_entered: isRoutingContentResultOfThisWeek(state, 'concert_hall'),
      post_content_screen: postContentScreen,
      performer: arrival.performer,
      pieces: arrival.pieces,
      inspirations: arrival.inspirations
    });
  }

  if (url.pathname === BGM_ROUTE) {
    if (req.method === 'GET') return sendJson(res, await loadConcertHallCustomBgm({ storage }));
    const pieceId = assertBgmBody(await readBody(req, { notObjectErrorCode: 'CONCERT_HALL_BODY_INVALID' }));
    return sendJson(res, await save.commit(() => setConcertHallCustomBgm({ storage, pieceId })));
  }

  if (req.method === 'GET') {
    const entryId = decodeUrlPart(pieceRouteEncodedEntryId(url.pathname));
    return sendJson(res, await findConcertHallPiece({ storage, entryId }));
  }

  // POST /api/concert-hall/compose
  const { freeText, inspiration: inspirationRequest } = assertComposeBody(await readBody(req, { notObjectErrorCode: 'CONCERT_HALL_BODY_INVALID' }));
  // The same piece asked for again while it is being composed is refused, as a JSON 409, before anything is read.
  return await runExclusiveGeneration({ save, name: `concert-hall-compose:${JSON.stringify([freeText, inspirationRequest])}` }, async () => {
    const inspiration = await resolveConcertHallInspiration({ root, storage, request: inspirationRequest });
    const requestedProvider = assertRecognizedRoutingProvider(url.searchParams.get('provider'));
    // The LM config is settled before the stream opens: an unconfigured LM is a clean JSON 503, never an
    // in-stream error. The mock provider touches no LM config.
    const generators = requestedProvider === 'mock'
      ? mockConcertHallGenerators()
      : realConcertHallGenerators(await resolveLmStudioConfig());
    const catalog = await loadConcertHallCatalog({ root });
    // The visit this piece is asked in: the commit keeps the piece only if the save still stands on it once the
    // composition is done (a week given back while the piece is written ends the visit).
    const visit = await readConcertHallComposeVisit({ storage });
    const state = await storage.readJson(RUNTIME_STATE_PATH);
    const candidates = await buildConcertHallCandidates({ state, storage, root });

    openSse(res);
    try {
      const piece = await composeConcertHallPiece({
        freeText,
        inspiration,
        candidates,
        catalog,
        generators,
        onStage: async (stage) => sendSseEvent(res, 'stage', stage)
      });
      const commit = await commitConcertHallPiece({ save, visit, catalog, piece, inspiration, now: new Date().toISOString() });
      sendSseEvent(res, 'done', { entry_id: commit.entry.entry_id, piece: commit.entry });
    } catch (error) {
      sendSseEvent(res, 'error', errorPayload(error));
    } finally {
      res.end();
    }
    return true;
  });
}
