// 大書庫 (library): the routing "大書庫" destination orchestration (the 7th content destination).
//
// Catalog strict-loading + fail-closed gate filter live in libraryCatalog.mjs; the 収蔵庫 mutable
// surface lives in libraryCollection.mjs; the content-result shape lives in routingContentResult.mjs.
// This module is the feature owner that composes them into search and read, and owns the read
// write-path (収蔵 append + content-result merge). The HTTP surface (server/libraryApi.mjs) stays thin.
//
// Search is stateless (都度検索・週内固定 slot なし): gate-filter the catalog, let the LLM pick <=9
// theme-matching ids over the readable candidates, generation-fill the remaining slots with
// theme-bound titles, and add 6 free (catalog-external) books whose titles are likewise theme-bound
// (all lazy — titles only, no body). The free row is 一から全 LLM 生成, not a theme-free row. The two
// rows together are the shelf's 15 books: 目録N + 補充(9-N) + 自由6. No two books on one shelf share
// a title (generated books are identified by title): every generated title enters the shelf through
// one place that drops a title the shelf already holds and re-asks for the dropped count, naming the
// shelf's titles as ones not to use; a shelf still short after the declared retries is a 503. The same
// place drops a title longer than a cover can set (LIBRARY_GENERATED_TITLE_MAX_CHARS) and re-asks for it.
// The free row's 6 titles are written for 6 different periphery categories drawn at random per search, one
// each; a re-ask carries exactly the categories whose titles were dropped. The assignment only shapes the
// title: it is in neither the search result nor the save, and a read classifies the book from its skeleton.
// Read resolves one book to its 文面: core = authored text (LM 不関与), periphery = skeleton ->
// style -> fragment from the authored skeleton, generated = lazy skeleton -> style and category ->
// fragment. The style stage picks one style_id (closed set of 4) from the 骨子 and the fragment prompt
// carries it; for a generated book the same one call also picks its 分類 from the 20 periphery
// categories, while a catalog book always keeps the catalog's;
// the chosen id travels on the readResult (core: null) into the 収蔵 entry. A read is asked on the 大書庫
// or on the routing hub's 収蔵庫 drawer, nowhere else. Committing a read appends the exact fragment to 収蔵
// (the permanent surface, written first); a 大書庫 read then folds the read identity into the routing
// content-result slot (append within the same library week, else a fresh record — the content result
// carries no style_id), and a hub read leaves the slot as it is. The commit keeps a read only while the
// visit it was asked in (screen + week) is still the save's current one.
//
// A 請求票 that names a real thing of the game world (libraryRealEntities.mjs) gets books that keep to that
// thing's facts: the one selection call also answers `entity_ids`, the theme-filled row is titled under those
// facts and each of its books carries the ids, and the reader hands them back with the title, since the server
// keeps nothing between a search and a read. The free row and the catalog's books carry none.
//
// The LLM is injected as a `generators` object ({ selectBooksAndEntities, generateTitles, generateSkeleton,
// selectStyle, selectStyleAndCategory, generateFragment }) so this module carries no LM config; the API resolves mock vs
// real. A core read touches no generator, so it succeeds with LM unconfigured.

import { LIBRARY_PERIPHERY_CATEGORIES, filterReadableLibraryBooks } from './libraryCatalog.mjs';
import { appendLibraryCollectionEntry, loadLibraryCollection } from './libraryCollection.mjs';
import { academyWeekNumberFromElapsedWeeks } from './graduationEnding.mjs';
import {
  ROUTING_CONTENT_RESULT_STATE_KEY,
  buildLibraryContentResult,
  readRoutingContentResult,
  requireRoutingContentWeek
} from './routingContentResult.mjs';
import {
  LIBRARY_GENERATED_TITLE_MAX_CHARS,
  libraryGenerationError,
  libraryTitleFitsCover
} from './llm/libraryGeneration.mjs';
import { LIBRARY_REAL_ENTITIES, libraryRealEntitiesOf } from './libraryRealEntities.mjs';

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

// The search fills exactly this many "shelf" books (catalog selection + generation-fill), plus a
// separate row of free books. 9 + 6 = the 15 books the 書架 shows in one view.
export const LIBRARY_SEARCH_BOOK_COUNT = 9;
export const LIBRARY_FREE_BOOK_COUNT = 6;

// How many times one row may re-ask for the titles it lost to a duplicate or to the cover's length
// before the search fails. The footnote re-ask takes the same number.
export const LIBRARY_TITLE_RETRY_LIMIT = 2;

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`library ${label} is required`);
  return value.trim();
}

function assertGenerators(generators) {
  if (!generators || typeof generators !== 'object') throw new Error('library generators are required');
  for (const key of ['selectBooksAndEntities', 'generateTitles', 'generateSkeleton', 'generateFragment', 'selectStyle', 'selectStyleAndCategory']) {
    if (typeof generators[key] !== 'function') throw new Error(`library generators.${key} must be a function`);
  }
  return generators;
}

// The identity a catalog/read book contributes to search rows and the content result: no text.
function catalogBookIdentity(book) {
  return { id: book.id, title: book.title, category: book.category, layer: book.layer };
}

// Builds one library search result. `catalog` is the normalized catalog; `playerParameters` gate the
// readable candidates (fail-closed). Returns { theme, catalog_books, generated_books, free_books }, where a
// generated book is { title, entity_ids } and a free one { title }.
export async function buildLibrarySearch({ theme, catalog, playerParameters, generators } = {}) {
  const normalizedTheme = requireNonEmptyString(theme, 'search theme');
  if (!Array.isArray(catalog)) throw new Error('library search requires a catalog array');
  assertGenerators(generators);

  const candidates = filterReadableLibraryBooks(catalog, playerParameters);
  const candidateById = new Map(candidates.map((book) => [book.id, book]));
  const { book_ids: selectedIds, entity_ids: entityIds } = await generators.selectBooksAndEntities({
    theme: normalizedTheme,
    candidates: candidates.map((book) => ({ id: book.id, title: book.title, category: book.category })),
    realEntities: LIBRARY_REAL_ENTITIES
  });
  const entities = libraryRealEntitiesOf(entityIds);
  const catalogBooks = selectedIds.map((id) => {
    const book = candidateById.get(id);
    // The selection is closed against the candidate id set, so a miss here is a contract break.
    if (!book) throw new Error(`library selection returned a non-candidate id: ${id}`);
    return catalogBookIdentity(book);
  });

  // The shelf's titles so far. Catalog titles are unique by the catalog's own contract, so they seed
  // the set; each generated row then adds only titles the set does not hold yet.
  const shelfTitles = new Set(catalogBooks.map((book) => book.title));
  const fillCount = LIBRARY_SEARCH_BOOK_COUNT - catalogBooks.length;
  const generatedBooks = fillCount > 0
    ? (await generateDistinctTitles({ theme: normalizedTheme, count: fillCount, shelfTitles, entities, categories: [], generators }))
      .map((title) => ({ title, entity_ids: [...entityIds] }))
    : [];
  const freeTitles = await generateDistinctTitles({
    theme: normalizedTheme,
    count: LIBRARY_FREE_BOOK_COUNT,
    shelfTitles,
    entities: [],
    categories: drawFreeRowCategories(),
    generators
  });

  return {
    theme: normalizedTheme,
    catalog_books: catalogBooks,
    generated_books: generatedBooks,
    free_books: freeTitles.map((title) => ({ title }))
  };
}

// The free row's categories for one search: LIBRARY_FREE_BOOK_COUNT different periphery categories, in
// random order (a partial Fisher-Yates shuffle).
function drawFreeRowCategories() {
  const pool = [...LIBRARY_PERIPHERY_CATEGORIES];
  for (let index = 0; index < LIBRARY_FREE_BOOK_COUNT; index += 1) {
    const picked = index + Math.floor(Math.random() * (pool.length - index));
    [pool[index], pool[picked]] = [pool[picked], pool[index]];
  }
  return pool.slice(0, LIBRARY_FREE_BOOK_COUNT);
}

// The one place a generated title enters the shelf: asks for `count` titles excluding every title
// already in `shelfTitles`, keeps each returned title that fits a cover and that the shelf does not hold
// yet (in order, adding it to `shelfTitles`), and re-asks for the missing count up to
// LIBRARY_TITLE_RETRY_LIMIT times. A row still short after that is a 503 — never a silently shorter
// or truncated shelf. `categories` holds one category per title ([] for a row with none): the i-th title
// answers the i-th category, and a re-ask passes on only the categories still without a title. Returns
// exactly `count` titles.
async function generateDistinctTitles({ theme, count, shelfTitles, entities, categories, generators }) {
  const row = [];
  let openCategories = categories;
  for (let attempt = 0; attempt <= LIBRARY_TITLE_RETRY_LIMIT && row.length < count; attempt += 1) {
    const titles = await generators.generateTitles({ theme, count: count - row.length, excludedTitles: [...shelfTitles], entities, categories: openCategories });
    const keptLines = new Set();
    for (const [line, title] of titles.entries()) {
      if (row.length < count && libraryTitleFitsCover(title) && !shelfTitles.has(title)) {
        shelfTitles.add(title);
        row.push(title);
        keptLines.add(line);
      }
    }
    openCategories = openCategories.filter((_, line) => !keptLines.has(line));
  }
  if (row.length < count) {
    throw libraryGenerationError(
      `library search could not fill ${count} distinct titles of at most ${LIBRARY_GENERATED_TITLE_MAX_CHARS} characters after ${LIBRARY_TITLE_RETRY_LIMIT} retries: got ${row.length}`
    );
  }
  return row;
}

// Resolves a catalog book to its read 文面. Core returns the authored text (no generator call,
// style_id null); periphery selects a style from the authored skeleton and generates a fragment
// from that skeleton (+backbone flag) under the chosen style. The caller has already re-verified
// the gate. Returns { title, category, layer, text, book_id, style_id }.
export async function readLibraryCatalogBook({ book, generators } = {}) {
  if (!book || typeof book !== 'object') throw new Error('library read requires a catalog book');
  assertGenerators(generators);
  if (book.layer === 'core') {
    return {
      title: book.title,
      category: book.category,
      layer: 'core',
      text: requireNonEmptyString(book.text, `core book ${book.id} text`),
      book_id: book.id,
      style_id: null
    };
  }
  if (book.layer === 'periphery') {
    const styleId = await generators.selectStyle({
      title: book.title,
      category: book.category,
      skeleton: book.skeleton
    });
    const text = await generators.generateFragment({
      title: book.title,
      category: book.category,
      skeleton: book.skeleton,
      backbone: book.backbone,
      style_id: styleId,
      entities: []
    });
    return { title: book.title, category: book.category, layer: 'periphery', text, book_id: book.id, style_id: styleId };
  }
  throw new Error(`library read cannot resolve book layer: ${book.layer}`);
}

// Resolves a generated (catalog-external) book by title through the lazy chain skeleton -> style and
// category -> fragment (backbone always withheld). `entityIds` are the real things the book's 請求票 named ([] for
// none): their facts go to both the skeleton and the fragment, so the two never disagree. The chosen category is the book's 分類 everywhere
// from here on: the fragment prompt, the read response and the 収蔵 entry. Returns { title, category, layer:'generated', text,
// book_id:null, style_id }.
export async function readLibraryGeneratedBook({ generatedTitle, entityIds, generators } = {}) {
  const title = requireNonEmptyString(generatedTitle, 'generated_title');
  assertGenerators(generators);
  const entities = libraryRealEntitiesOf(entityIds);
  const skeleton = await generators.generateSkeleton({ title, entities });
  const { style_id: styleId, category } = await generators.selectStyleAndCategory({ title, skeleton });
  const text = await generators.generateFragment({
    title,
    category,
    skeleton,
    backbone: false,
    style_id: styleId,
    entities
  });
  return { title, category, layer: 'generated', text, book_id: null, style_id: styleId };
}

// Folds one read into the routing content-result slot. Within the same library-reading week the new
// book APPENDS to the existing library record's books; any other current slot (different week, or a
// non-library kind) is destructively replaced by a fresh library record. Pure.
export function mergeLibraryContentResult({ existing, week, now, book } = {}) {
  const priorBooks = existing !== null && existing !== undefined
    && existing.kind === 'library' && existing.week === week
    ? existing.detail.books
    : [];
  return buildLibraryContentResult({
    week,
    now,
    books: [...priorBooks, { book_id: book.book_id, title: book.title, category: book.category, layer: book.layer }]
  });
}

// A read's 収蔵 entry id: stable within a save from the read timestamp plus the current entry count,
// so successive reads never collide.
export function makeLibraryCollectionEntryId({ now, seq }) {
  const stamp = requireNonEmptyString(now, 'collection entry now').replace(/[^0-9A-Za-z]/g, '');
  if (!Number.isInteger(seq) || seq < 0) throw new Error('library collection entry seq must be a non-negative integer');
  return `libentry_${stamp}_${seq}`;
}

// The screens a read may be asked on, and what each one's read writes. The 大書庫 stay screen reads as the week's
// library content (収蔵 + the content-result slot); the routing hub's 収蔵庫 drawer follows a 関連する本 link and only
// shelves the book (収蔵 alone — the week's content result belongs to wherever the week was spent, never to the hub).
const LIBRARY_STAY_SCREEN = 'academy-library';
const LIBRARY_HUB_SCREEN = 'interaction';
const LIBRARY_READ_SCREENS = new Set([LIBRARY_STAY_SCREEN, LIBRARY_HUB_SCREEN]);

function libraryReadConflict(message, errorCode) {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = errorCode;
  return error;
}

function requireLibraryReadScreen(screen) {
  if (!LIBRARY_READ_SCREENS.has(screen)) {
    throw libraryReadConflict(
      `library read is not allowed on screen ${JSON.stringify(screen)}: only ${[...LIBRARY_READ_SCREENS].map((name) => JSON.stringify(name)).join(' / ')}`,
      'LIBRARY_READ_SCREEN_NOT_ALLOWED'
    );
  }
  return screen;
}

// Derives the academyWeekNumberFromElapsedWeeks context for a library read:
// - academy-library is inside the week's action ('active_action')
// - interaction (案内人のハブ) is before the week's action ('pre_action')
function libraryReadWeekContext(screen) {
  if (screen === LIBRARY_STAY_SCREEN) return 'active_action';
  if (screen === LIBRARY_HUB_SCREEN) return 'pre_action';
  throw new Error(`library read week context is not defined for screen ${JSON.stringify(screen)}`);
}

// The visit a read belongs to: the screen and the week the save stood on when the read was asked for. A screen outside
// the read screens is a 409 LIBRARY_READ_SCREEN_NOT_ALLOWED before any body is generated. The read's generation can
// outlast the visit (the player gives the week back and returns to the hub while the body is still being written), so
// the commit compares the save it is about to write against this and keeps nothing from a visit that has ended.
export async function readLibraryReadVisit({ storage } = {}) {
  if (!storage) throw new Error('library read visit requires storage');
  const state = await storage.readJson(RUNTIME_STATE_PATH);
  return { screen: requireLibraryReadScreen(state.current_screen ?? null), week: requireRoutingContentWeek(state) };
}

// Commits one resolved read in one section of `save` (the save the request was accepted on, captureSave): re-read the save and require the visit the read was asked in (`visit` from
// readLibraryReadVisit) to still be the current one — same screen, same week — and to stand on a read screen before
// anything is written; then derive the 1-based read_week for the screen and append the exact fragment to 収蔵
// (permanent surface, written first). On the 大書庫 the read identity is then merged into the routing content-result
// slot of that same freshly read save; on the hub the save is left as it is. `catalogBookIds` is the catalog id set
// the collection append validates a core/periphery book_id against. A changed visit is a 409 LIBRARY_READ_VISIT_CHANGED
// and a screen outside the read screens a 409 LIBRARY_READ_SCREEN_NOT_ALLOWED, both with nothing written. Returns
// { collection_entry_id, content_result, week } where week is the recorded 1-based read_week (content_result: the
// merged record on the 大書庫, null on the hub).
export async function commitLibraryRead({ save, readResult, catalogBookIds, visit, now } = {}) {
  if (!save) throw new Error('library commit requires the save');
  if (!readResult || typeof readResult !== 'object') throw new Error('library commit requires a readResult');
  if (!visit || typeof visit !== 'object' || !Number.isInteger(visit.week)) {
    throw new Error('library commit requires the read visit (readLibraryReadVisit)');
  }
  const recordedAt = requireNonEmptyString(now, 'commit now');
  const { storage } = save;
  return await save.commit(async () => {
    const state = await storage.readJson(RUNTIME_STATE_PATH);
    const week = requireRoutingContentWeek(state);
    const screen = state.current_screen ?? null;
    if (screen !== visit.screen || week !== visit.week) {
      throw libraryReadConflict(
        `library read visit ended before the read was kept: asked on ${JSON.stringify(visit.screen)} week ${visit.week}, now ${JSON.stringify(screen)} week ${week}`,
        'LIBRARY_READ_VISIT_CHANGED'
      );
    }
    requireLibraryReadScreen(screen);
    const readWeek = academyWeekNumberFromElapsedWeeks(week, { context: libraryReadWeekContext(screen) });

    const surface = await loadLibraryCollection({ storage });
    const entryId = makeLibraryCollectionEntryId({ now: recordedAt, seq: surface.entries.length });
    await appendLibraryCollectionEntry({
      storage,
      catalogBookIds,
      entry: {
        entry_id: entryId,
        book_id: readResult.book_id,
        title: readResult.title,
        category: readResult.category,
        layer: readResult.layer,
        text: readResult.text,
        read_week: readWeek,
        // A fresh 収蔵 is never pre-marked: favorite is written explicitly false rather than left to
        // a reader default, so the v3 shape is complete the moment the entry is stored.
        favorite: false,
        // The style the read was written under (core: null). Taken from the readResult as-is — the
        // collection validator, not a default here, is what refuses a missing or unknown id.
        style_id: readResult.style_id
      }
    });

    if (screen === LIBRARY_HUB_SCREEN) return { collection_entry_id: entryId, content_result: null, week: readWeek };

    const existing = readRoutingContentResult(state);
    const record = mergeLibraryContentResult({ existing, week, now: recordedAt, book: readResult });
    await storage.writeJson(RUNTIME_STATE_PATH, { ...state, [ROUTING_CONTENT_RESULT_STATE_KEY]: record });

    return { collection_entry_id: entryId, content_result: record, week: readWeek };
  });
}
