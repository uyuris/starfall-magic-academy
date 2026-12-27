// 奏楽堂 (concert hall): the routing "奏楽堂" destination orchestration — a stay-type content destination
// of the same family as the 大書庫 (routingLibrary.mjs).
//
// The authored catalog (3 axes / guidance / performer) strict-loads in concertHallCatalog.mjs; the
// 収蔵 mutable surface lives in concertHallPieces.mjs; the content-result shape lives in
// routingContentResult.mjs; the LLM stages live in llm/concertHallGeneration.mjs. This module is the
// feature owner that composes them into arrival, candidate gathering, composition and the commit
// write-path (収蔵 append first, then the content-result merge). The HTTP surface
// (server/concertHallApi.mjs) stays thin.
//
// The S1 candidate materials are gathered from the surfaces the slot already keeps — the latest content
// result, the inventory names, the last ≤3 read books of the 収蔵庫, the current buddy and the elapsed
// weeks — and nothing new is recorded for them: buildConcertHallCandidates reads and never writes.
//
// The 由来 candidates (会話の栞 from quoteBookmarks, 学園生との記憶 from each selectable student's
// characters/<id>/memory/*.json) are listed on arrival and one is resolved on compose into the canonical
// inspiration shape (concertHallPieces.validateConcertHallInspiration). Both paths only read: a bookmark
// or memory entrusted to the performer is never consumed or rewritten.
//
// The LLM is injected as a `generators` object ({ generatePiece }) so this module carries no LM config;
// the API resolves mock vs real. Arrival and 再演 touch no generator, so they succeed with LM unconfigured.
// The outcome is pure lore + 収蔵: no parameter effect, no conversation injection, no screen BGM.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { loadInventory } from './economy.mjs';
import { isSelectableCharacterId } from './characterCatalog.mjs';
import { loadQuoteBookmarks } from './quoteBookmarks.mjs';
import { memoryChronologyKey } from './llm/continuityPromptContext.mjs';
import { loadLibraryCollection } from './libraryCollection.mjs';
import { atelierChildLabel, loadHomunculiSurface, readAtelierChildProfile } from './homunculusSurface.mjs';
import { isHomunculusIdFormat } from './companionRoster.mjs';
import {
  CONCERT_HALL_INSPIRATION_KINDS,
  appendConcertHallPiece,
  loadConcertHallPieces,
  makeConcertHallEntryId,
  validateConcertHallInspiration
} from './concertHallPieces.mjs';
import {
  ROUTING_CONTENT_RESULT_STATE_KEY,
  mergeConcertHallContentResult,
  readRoutingContentResult,
  requireRoutingContentWeek
} from './routingContentResult.mjs';

export const CONCERT_HALL_DESTINATION_ID = 'concert_hall';

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';
// The 収蔵庫 books offered as materials: the most recently read ones, newest last in the list.
export const CONCERT_HALL_BOOK_CANDIDATE_MAX = 3;

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`concert hall ${label} is required`);
  return value.trim();
}

function statusError(message, statusCode, errorCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.errorCode = errorCode;
  return error;
}

function requireCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object' || !catalog.axes || !catalog.guidance || !catalog.performer) {
    throw new Error('concert hall catalog is required (loadConcertHallCatalog)');
  }
  return catalog;
}

function assertGenerators(generators) {
  if (!generators || typeof generators !== 'object') throw new Error('concert hall generators are required');
  if (typeof generators.generatePiece !== 'function') throw new Error('concert hall generators.generatePiece must be a function');
  return generators;
}

// The direction label of a stored / composed piece, resolved from the catalog axes. A direction id the
// catalog does not know is corrupt state (the shelf was written against another catalog), not a default.
export function concertHallDirectionLabel(catalog, directionId) {
  const entry = requireCatalog(catalog).axes.directions.find((candidate) => candidate.id === directionId);
  if (!entry) throw new Error(`concert hall direction id is not in the catalog: ${directionId}`);
  return entry.label;
}

// Builds the arrival view: the current week, the performer's display lines (voice withheld — it is a
// prompt instruction, not a display line), the shelf as identities (each with its 由来) and the 由来
// candidates the hero may entrust. No generator, no LM config, no write.
export async function buildConcertHallArrival({ state, storage, root, catalog } = {}) {
  if (!storage) throw new Error('concert hall arrival requires storage');
  if (!root) throw new Error('concert hall arrival requires root');
  const checkedCatalog = requireCatalog(catalog);
  const week = requireRoutingContentWeek(state);
  const surface = await loadConcertHallPieces({ storage });
  const inspirations = await buildConcertHallInspirationCandidates({ root, storage });
  return {
    week,
    performer: {
      name: checkedCatalog.performer.name,
      greeting: checkedCatalog.performer.greeting,
      empty_shelf: checkedCatalog.performer.empty_shelf
    },
    pieces: surface.entries.map((entry) => ({
      entry_id: entry.entry_id,
      title: entry.title,
      direction_label: concertHallDirectionLabel(checkedCatalog, entry.direction_id),
      composed_week: entry.composed_week,
      inspiration: entry.inspiration
    })),
    inspirations
  };
}

// ---------- 由来 (inspiration) candidates and resolution ----------

const MEMORY_KEYS_REQUIRED = ['id', 'character_id', 'text'];

// The selectable students that have a characters/<id> directory on the slot, in id order.
async function selectableCharacterDirs(storage) {
  let entries;
  try {
    entries = await fs.readdir(path.join(storage.paths.mutableRoot, 'characters'), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter((entry) => entry.isDirectory() && isSelectableCharacterId(entry.name)).map((entry) => entry.name).sort();
}

async function characterDisplayName(storage, characterId) {
  const profile = await storage.readJson(`game_data/characters/${characterId}/profile.json`);
  return requireNonEmptyString(profile?.display_name, `${characterId} display_name`);
}

// One stored memory checked for the fields the 由来 needs. A memory that lacks them, or that names another
// student than the directory it sits in, is corrupt state and throws.
function checkedMemory(memory, characterId) {
  for (const key of MEMORY_KEYS_REQUIRED) {
    if (typeof memory?.[key] !== 'string' || !memory[key].trim()) {
      throw new Error(`concert hall memory of ${characterId} must carry a non-empty ${key}`);
    }
  }
  if (memory.character_id !== characterId) {
    throw new Error(`concert hall memory ${memory.id} names ${memory.character_id} but sits under ${characterId}`);
  }
  return memory;
}

async function loadStudentMemories(storage, characterId) {
  const memories = await storage.listJson(`game_data/characters/${characterId}/memory`);
  return memories.map((memory) => checkedMemory(memory, characterId));
}

// The 由来 candidates, newest first: `bookmarks` ({ id, character_id, character_name, text, week,
// location_name } — latest week, then latest created_at, then later in the file) and `memories`
// ({ id, character_id, character_name, text } across every selectable student with at least one memory —
// latest chronology key, then id desc, then character id asc). Read-only.
export async function buildConcertHallInspirationCandidates({ root, storage } = {}) {
  if (!root) throw new Error('concert hall inspiration candidates require root');
  if (!storage) throw new Error('concert hall inspiration candidates require storage');
  const stored = await loadQuoteBookmarks({ root });
  const bookmarks = stored
    .map((bookmark, index) => ({ bookmark, index }))
    .sort((a, b) => b.bookmark.week - a.bookmark.week
      || Date.parse(b.bookmark.created_at) - Date.parse(a.bookmark.created_at)
      || b.index - a.index)
    .map(({ bookmark }) => ({
      id: bookmark.id,
      character_id: bookmark.character_id,
      character_name: bookmark.character_name,
      text: bookmark.text,
      week: bookmark.week,
      location_name: bookmark.location_name
    }));
  const memories = [];
  for (const characterId of await selectableCharacterDirs(storage)) {
    const records = await loadStudentMemories(storage, characterId);
    if (records.length === 0) continue;
    const characterName = await characterDisplayName(storage, characterId);
    for (const memory of records) {
      memories.push({ key: memoryChronologyKey(memory), id: memory.id, character_id: characterId, character_name: characterName, text: memory.text });
    }
  }
  memories.sort((a, b) => b.key.localeCompare(a.key) || b.id.localeCompare(a.id) || a.character_id.localeCompare(b.character_id));
  return { bookmarks, memories: memories.map(({ key: _key, ...view }) => view) };
}

function invalidInspiration(message) {
  return statusError(`concert hall inspiration ${message}`, 400, 'CONCERT_HALL_INSPIRATION_INVALID');
}

function inspirationNotFound(message) {
  return statusError(`concert hall inspiration not found: ${message}`, 404, 'CONCERT_HALL_INSPIRATION_NOT_FOUND');
}

const INSPIRATION_REQUEST_KEYS = { bookmark: ['kind', 'id'], memory: ['kind', 'character_id', 'id'] };

// The compose request's 由来 reference — `{ kind: 'bookmark', id }` or `{ kind: 'memory', character_id, id }`
// (exact keys) — checked for shape only. A malformed reference is a 400 CONCERT_HALL_INSPIRATION_INVALID.
function checkedInspirationRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) throw invalidInspiration('must be an object or null');
  if (!CONCERT_HALL_INSPIRATION_KINDS.includes(request.kind)) {
    throw invalidInspiration(`kind must be one of ${CONCERT_HALL_INSPIRATION_KINDS.join(', ')}: ${request.kind}`);
  }
  const expected = INSPIRATION_REQUEST_KEYS[request.kind];
  const actual = Object.keys(request).sort();
  if (actual.length !== expected.length || ![...expected].sort().every((key, index) => key === actual[index])) {
    throw invalidInspiration(`(${request.kind}) keys must be exactly {${expected.join(', ')}}: got {${actual.join(', ')}}`);
  }
  for (const key of expected.slice(1)) {
    if (typeof request[key] !== 'string' || !request[key]) throw invalidInspiration(`(${request.kind}) ${key} must be a non-empty string`);
  }
  if (request.kind === 'memory' && !isSelectableCharacterId(request.character_id)) {
    throw invalidInspiration(`(memory) character_id must be a selectable academy student: ${request.character_id}`);
  }
  return request;
}

// Resolves the compose request's 由来 into the canonical inspiration stored on the piece. `request` null is
// a free-text-only piece and resolves to null. An unknown bookmark id / memory id (or a student without
// that memory) is a 404 CONCERT_HALL_INSPIRATION_NOT_FOUND; nothing is written either way.
export async function resolveConcertHallInspiration({ root, storage, request } = {}) {
  if (!root) throw new Error('concert hall inspiration resolution requires root');
  if (!storage) throw new Error('concert hall inspiration resolution requires storage');
  if (request === undefined) throw new Error('concert hall inspiration resolution requires request (null for none)');
  if (request === null) return null;
  const checked = checkedInspirationRequest(request);
  if (checked.kind === 'bookmark') {
    const bookmark = (await loadQuoteBookmarks({ root })).find((candidate) => candidate.id === checked.id);
    if (!bookmark) throw inspirationNotFound(`bookmark ${checked.id}`);
    return validateConcertHallInspiration({
      kind: 'bookmark',
      character_id: bookmark.character_id,
      character_name: bookmark.character_name,
      summary: bookmark.text,
      week: bookmark.week,
      source_id: bookmark.id
    });
  }
  const memory = (await loadStudentMemories(storage, checked.character_id)).find((candidate) => candidate.id === checked.id);
  if (!memory) throw inspirationNotFound(`memory ${checked.id} of ${checked.character_id}`);
  return validateConcertHallInspiration({
    kind: 'memory',
    character_id: checked.character_id,
    character_name: await characterDisplayName(storage, checked.character_id),
    summary: memory.text,
    week: null,
    source_id: memory.id
  });
}

// The compose inputs: `freeText` a string (may be empty only when an inspiration is entrusted, trimmed) and
// `inspiration` null or a resolved inspiration. Both empty throws.
function requireComposeInputs({ freeText, inspiration }) {
  if (typeof freeText !== 'string') throw new Error('concert hall free text must be a string (empty when only an inspiration is entrusted)');
  if (inspiration === undefined) throw new Error('concert hall compose requires inspiration (null for none)');
  if (inspiration !== null) validateConcertHallInspiration(inspiration);
  const text = freeText.trim();
  if (!text && inspiration === null) throw new Error('concert hall compose requires free text or an inspiration');
  return { text, inspiration };
}

// How many pieces of one workshop action an event label names before it only counts the rest.
const WORKSHOP_LABEL_NAMED_MAX = 3;
const WORKSHOP_ACTION_LABELS = Object.freeze({ crafted: 'を新しく作った', reforged: 'を打ち直した' });

// The pieces of one workshop stay, those made new and those reforged apart, each lent one with whom it is lent to.
function workshopEventLabel(pieces) {
  const actions = [...new Set(pieces.map((piece) => piece.action))];
  return `工房で${actions.map((action) => {
    const verb = WORKSHOP_ACTION_LABELS[action];
    if (!verb) throw new Error(`concert hall event label has no workshop action: ${action}`);
    const worked = pieces.filter((piece) => piece.action === action);
    const named = worked.slice(0, WORKSHOP_LABEL_NAMED_MAX)
      .map((piece) => `「${piece.name}」${piece.lent_to === null ? '' : `（${piece.lent_to}に貸している品）`}`).join('・');
    const rest = worked.length - WORKSHOP_LABEL_NAMED_MAX;
    return `${named}${rest > 0 ? `ほか${rest}品` : ''}${verb}`;
  }).join('。また、')}`;
}

// One line naming what the latest content result was, as a material the performer may draw on. Every
// kind of the closed content-result vocabulary has a branch; a kind without one is a desync and throws.
async function contentResultEventLabel({ record, storage }) {
  const { detail } = record;
  switch (record.kind) {
    case 'training':
      return detail.outcome === 'skipped' ? '鍛錬の一週間を休んだ' : '鍛錬に打ち込んだ一週間';
    case 'dungeon': {
      const outcome = { cleared: '踏破した', retreated: '途中で撤退した', dead: '全滅して戻った' }[detail.outcome];
      if (!outcome) throw new Error(`concert hall event label has no dungeon outcome: ${detail.outcome}`);
      return `ダンジョンを${detail.floor_reached}階まで進み、${outcome}`;
    }
    case 'errand':
      return detail.achieved ? `依頼「${detail.title}」を達成した` : `依頼「${detail.title}」を果たせなかった`;
    case 'alchemy':
      return `調合で「${detail.name}」を仕上げた`;
    case 'study_circle':
      return detail.achieved ? `研究会「${detail.theme_name}」で成果を得た` : `研究会「${detail.theme_name}」に加わった`;
    case 'workshop':
      return workshopEventLabel(detail.pieces);
    case 'library':
      return `大書庫で${detail.books.map((book) => `『${book.title}』`).join('・')}を読んだ`;
    case 'homunculus': {
      const action = { created: 'を錬成した', conversation: 'と言葉を交わした', farewell: 'に別れを告げた' }[detail.action];
      if (!action) throw new Error(`concert hall event label has no homunculus action: ${detail.action}`);
      const homunculusId = detail.homunculus_id;
      const childLabel = atelierChildLabel(await readAtelierChildProfile({ storage, homunculusId }), homunculusId);
      return `錬成室で${childLabel}${detail.display_name}${action}`;
    }
    case 'arena': {
      const outcome = {
        champion: '優勝した',
        eliminated: '敗退した',
        spectated_champion: 'バディーの優勝を見守った',
        spectated_eliminated: 'バディーの敗退を見守った'
      }[detail.outcome];
      if (!outcome) throw new Error(`concert hall event label has no arena outcome: ${detail.outcome}`);
      return `闘技会で${detail.wins}勝し、${outcome}`;
    }
    case 'auction': {
      if (detail.outcome !== 'closed' && detail.outcome !== 'left_early') {
        throw new Error(`concert hall event label has no auction outcome: ${detail.outcome}`);
      }
      const won = detail.lots.filter((lot) => lot.result === 'won_by_player');
      if (won.length) return `競売場で${won.map((lot) => `「${lot.item_name}」`).join('・')}を落札した`;
      return detail.outcome === 'left_early' && detail.lots.length === 0
        ? '競売場の夜会に顔を出して早めに席を立った'
        : '競売場の夜会で競り合いを眺めた';
    }
    case 'lounge':
      return `談話室で${detail.participants.map((participant) => participant.character_name).join('・')}と語らった`;
    case 'concert_hall':
      return `奏楽堂で${detail.pieces.map((piece) => `〈${piece.title}〉`).join('・')}を奏でた`;
    default:
      throw new Error(`concert hall event label has no branch for kind: ${record.kind}`);
  }
}

// Resolves the current buddy to {id, label} across both rosters (a selectable character's profile, an
// ACTIVE homunculus' surface entry). A dangling id throws — the hub start fails on it the same way.
async function buddyCandidate({ state, storage }) {
  if (!Object.prototype.hasOwnProperty.call(state, 'current_buddy_character_id')) {
    throw new Error('runtime_state.current_buddy_character_id is required');
  }
  const buddyId = state.current_buddy_character_id;
  if (buddyId === null) return null;
  const id = requireNonEmptyString(buddyId, 'runtime_state.current_buddy_character_id');
  if (isHomunculusIdFormat(id)) {
    const surface = await loadHomunculiSurface({ storage });
    const active = surface.active.find((entry) => entry.homunculus_id === id);
    if (!active) throw new Error(`concert hall buddy homunculus is not active: ${id}`);
    return { id: `buddy_${id}`, label: active.display_name };
  }
  const profile = await storage.readJson(`game_data/characters/${id}/profile.json`);
  return { id: `buddy_${id}`, label: requireNonEmptyString(profile?.display_name, `${id} display_name`) };
}

// Gathers the closed S1 candidate set from the surfaces the slot already keeps. `root` is the slot root
// the inventory reader decorates names from; `storage` reads the runtime surfaces. Read-only: no state
// key and no surface is written.
export async function buildConcertHallCandidates({ state, storage, root } = {}) {
  if (!storage) throw new Error('concert hall candidates require storage');
  if (!root) throw new Error('concert hall candidates require root');
  const week = requireRoutingContentWeek(state);
  const record = readRoutingContentResult(state);
  const events = record ? [{ id: `event_${record.kind}`, label: await contentResultEventLabel({ record, storage }) }] : [];
  const inventory = await loadInventory({ root });
  const items = inventory.items.map((item) => ({ id: `item_${item.item_id}`, label: requireNonEmptyString(item.name, `inventory ${item.item_id} name`) }));
  const collection = await loadLibraryCollection({ storage });
  const books = collection.entries.slice(-CONCERT_HALL_BOOK_CANDIDATE_MAX)
    .map((entry) => ({ id: `book_${entry.entry_id}`, label: `『${entry.title}』` }));
  const buddy = await buddyCandidate({ state, storage });
  return { events, items, books, buddy, week };
}

// Runs the multi-stage composition through the injected generator. `onStage` receives every stage in
// order (materials → direction → guidance → skeleton → section × N) for the SSE. `freeText` / `inspiration`
// follow requireComposeInputs (at least one of them). Returns the generation result ({ materials, direction,
// guidance, skeleton, score, narration }); nothing is written here.
export async function composeConcertHallPiece({ freeText, inspiration, candidates, catalog, generators, onStage } = {}) {
  const { text } = requireComposeInputs({ freeText, inspiration });
  if (!candidates || typeof candidates !== 'object') throw new Error('concert hall compose requires candidates');
  const checkedCatalog = requireCatalog(catalog);
  assertGenerators(generators);
  if (typeof onStage !== 'function') throw new Error('concert hall compose requires onStage');
  return generators.generatePiece({
    freeText: text,
    inspiration,
    candidates,
    axes: checkedCatalog.axes,
    guidanceCatalog: checkedCatalog.guidance,
    performer: { name: checkedCatalog.performer.name, voice: checkedCatalog.performer.voice },
    onStage
  });
}

// The visit a composition belongs to: the screen and the week the save stood on when the piece was asked for. The
// multi-stage composition can outlast the visit (the player gives the week back and returns to the hub while the piece
// is still being written), so the commit compares the save it is about to write against this and keeps nothing from a
// visit that has ended.
export async function readConcertHallComposeVisit({ storage } = {}) {
  if (!storage) throw new Error('concert hall compose visit requires storage');
  const state = await storage.readJson(RUNTIME_STATE_PATH);
  return { screen: state.current_screen ?? null, week: requireRoutingContentWeek(state) };
}

// Commits one composed piece in one section of `save` (the save the request was accepted on, captureSave): re-read the save and require the visit the piece was asked in (`visit` from
// readConcertHallComposeVisit) to still be the current one — same screen, same week — before anything is written
// (409 CONCERT_HALL_COMPOSE_VISIT_CHANGED otherwise, nothing written); then ① append it to 収蔵 (the permanent
// surface, written first), ② fold its identity into the routing content-result slot of that same freshly read save
// (append within the same concert-hall week, else a fresh record). The entry's direction_id is the direction the piece
// arrives at. `inspiration` (null or the resolved 由来) is stored
// on the entry as is. When the append throws, the content result is not written. Returns { entry, content_result, week }.
export async function commitConcertHallPiece({ save, visit, catalog, piece, inspiration, now } = {}) {
  if (!save) throw new Error('concert hall commit requires the save');
  if (!visit || typeof visit !== 'object' || !Number.isInteger(visit.week)) {
    throw new Error('concert hall commit requires the compose visit (readConcertHallComposeVisit)');
  }
  if (!piece || typeof piece !== 'object' || !piece.score || !piece.direction || !piece.materials || !piece.narration) {
    throw new Error('concert hall commit requires a composed piece');
  }
  if (inspiration === undefined) throw new Error('concert hall commit requires inspiration (null for none)');
  const checkedCatalog = requireCatalog(catalog);
  const recordedAt = requireNonEmptyString(now, 'commit now');
  const { storage } = save;
  return await save.commit(async () => {
    const state = await storage.readJson(RUNTIME_STATE_PATH);
    const week = requireRoutingContentWeek(state);
    const screen = state.current_screen ?? null;
    if (screen !== visit.screen || week !== visit.week) {
      throw statusError(
        `concert hall compose visit ended before the piece was kept: asked on ${JSON.stringify(visit.screen)} week ${visit.week}, now ${JSON.stringify(screen)} week ${week}`,
        409,
        'CONCERT_HALL_COMPOSE_VISIT_CHANGED'
      );
    }

    const surface = await loadConcertHallPieces({ storage });
    const entry = {
      entry_id: makeConcertHallEntryId({ now: recordedAt, seq: surface.entries.length }),
      title: piece.score.title,
      direction_id: piece.direction.arrival_direction_id,
      subject_id: piece.direction.subject_id,
      motif_category_id: piece.direction.motif_category_id,
      materials: [...piece.materials.materials],
      narration: {
        materials: piece.narration.materials,
        direction: piece.narration.direction,
        guidance: [...piece.narration.guidance],
        skeleton: [...piece.narration.skeleton]
      },
      score: piece.score,
      composed_week: week,
      inspiration
    };
    await appendConcertHallPiece({ storage, entry });

    const identity = { entry_id: entry.entry_id, title: entry.title, direction_label: concertHallDirectionLabel(checkedCatalog, entry.direction_id) };
    const existing = readRoutingContentResult(state);
    const record = mergeConcertHallContentResult({ existing, week, now: recordedAt, piece: identity });
    await storage.writeJson(RUNTIME_STATE_PATH, { ...state, [ROUTING_CONTENT_RESULT_STATE_KEY]: record });

    return { entry, content_result: record, week };
  });
}
