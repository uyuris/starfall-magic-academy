// 会話の「栞」: 会話中の心に残る一言を、セーブスロットごとに残す。
// - 保存先はスロットの root 配下の game_data/quote_bookmarks.json（栞の配列・追加順）。ほかのスロットとは共有しない。会話の全文は残さない。
// - 栞の形は { id, character_id, character_name, text, location_name, week, conversation_id, turn_index, created_at } で、
//   読むときも書くときも全項目を厳格に検証する。欠けた項目・型の違う項目・知らない項目は throw する。
// - 同じ一言（conversation_id・turn_index・text が同じ）をもう一度挟んでも栞は増えない（既にある栞を返す）。外すのは deleteQuoteBookmark。
// - 一人に栞が複数あるときの代表は、いちばん新しい週の、同じ週なら後に挟んだ一枚（selectLatestQuoteBookmarkForCharacter）。
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createStorageApi } from './storage.mjs';

export const QUOTE_BOOKMARKS_PATH = 'game_data/quote_bookmarks.json';

const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;
const BOOKMARK_ID_PATTERN = /^qb_[0-9a-f-]{36}$/;
const ENTRY_KEYS = ['character_id', 'character_name', 'text', 'location_name', 'week', 'conversation_id', 'turn_index'];
const RECORD_KEYS = ['id', ...ENTRY_KEYS, 'created_at'];

// 同じスロットの栞の読み書きを一本に並べる（読んで足して書くあいだに別の要求が割り込んで栞を落とさないため）。
const writeChains = new Map();

function quoteBookmarkError(message, statusCode, errorCode) {
  const error = new Error(`quote bookmarks: ${message}`);
  error.statusCode = statusCode;
  error.errorCode = errorCode;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyString(value, key, fail) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${key} must be a non-empty string`);
  return value;
}

function requireExactKeys(value, keys, label, fail) {
  if (!isPlainObject(value)) fail(`${label} must be an object`);
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length) fail(`${label} has unknown fields: ${unknown.join(', ')}`);
  const missing = keys.filter((key) => !Object.hasOwn(value, key));
  if (missing.length) fail(`${label} is missing fields: ${missing.join(', ')}`);
}

function validateEntryFields(value, fail) {
  requireNonEmptyString(value.character_id, 'character_id', fail);
  requireNonEmptyString(value.character_name, 'character_name', fail);
  requireNonEmptyString(value.text, 'text', fail);
  requireNonEmptyString(value.location_name, 'location_name', fail);
  if (!Number.isInteger(value.week) || value.week < 1) fail('week must be an integer of 1 or more');
  if (typeof value.conversation_id !== 'string' || !CONVERSATION_ID_PATTERN.test(value.conversation_id)) {
    fail(`conversation_id must match ${CONVERSATION_ID_PATTERN}`);
  }
  if (!Number.isInteger(value.turn_index) || value.turn_index < 0) fail('turn_index must be a non-negative integer');
}

// 保存された栞1件の検証。保存の中身が壊れているのはサーバ側の不整合なので 500。
function validateStoredRecord(record, index) {
  const fail = (message) => { throw quoteBookmarkError(`stored bookmark #${index}: ${message}`, 500, 'QUOTE_BOOKMARKS_CORRUPT'); };
  requireExactKeys(record, RECORD_KEYS, 'the bookmark', fail);
  if (typeof record.id !== 'string' || !BOOKMARK_ID_PATTERN.test(record.id)) fail(`id must match ${BOOKMARK_ID_PATTERN}`);
  validateEntryFields(record, fail);
  if (typeof record.created_at !== 'string' || Number.isNaN(Date.parse(record.created_at))) {
    fail('created_at must be an ISO date-time string');
  }
  return record;
}

// quote_bookmarks.json の中身（JSON を解いた値）を検証して栞の配列を返す。graduationRoad もこれで読む。
export function normalizeQuoteBookmarks(value) {
  if (!Array.isArray(value)) throw quoteBookmarkError('the stored file must be an array of bookmarks', 500, 'QUOTE_BOOKMARKS_CORRUPT');
  const ids = new Set();
  return value.map((record, index) => {
    validateStoredRecord(record, index);
    if (ids.has(record.id)) throw quoteBookmarkError(`stored bookmark #${index}: duplicate id ${record.id}`, 500, 'QUOTE_BOOKMARKS_CORRUPT');
    ids.add(record.id);
    return record;
  });
}

// 挟む要求の中身（id・created_at はサーバが付ける）。要求の誤りなので 400。
export function normalizeQuoteBookmarkEntry(entry) {
  const fail = (message) => { throw quoteBookmarkError(message, 400, 'INVALID_QUOTE_BOOKMARK'); };
  requireExactKeys(entry, ENTRY_KEYS, 'the bookmark entry', fail);
  validateEntryFields(entry, fail);
  return entry;
}

function storageFor(root) {
  if (!root) throw new Error('quote bookmarks: root is required');
  return createStorageApi({ root });
}

async function readBookmarks(storage) {
  const raw = await storage.readJsonIfExists(QUOTE_BOOKMARKS_PATH);
  return raw === null ? [] : normalizeQuoteBookmarks(raw);
}

function serialized(storage, operation) {
  const key = path.resolve(storage.resolveWritePath(QUOTE_BOOKMARKS_PATH));
  const previous = writeChains.get(key) ?? Promise.resolve();
  const run = previous.then(operation, operation);
  const tail = run.catch(() => {});
  writeChains.set(key, tail);
  tail.then(() => { if (writeChains.get(key) === tail) writeChains.delete(key); });
  return run;
}

// ファイルが無ければ []。あるのに JSON・配列・栞の形が不正なら throw。
export async function loadQuoteBookmarks({ root }) {
  return readBookmarks(storageFor(root));
}

// 栞を挟む。同じ一言の栞が既にあれば書かずにそれを返す（created: false）。
export async function saveQuoteBookmark({ root, entry, now = () => new Date() }) {
  const normalized = normalizeQuoteBookmarkEntry(entry);
  const storage = storageFor(root);
  return serialized(storage, async () => {
    const bookmarks = await readBookmarks(storage);
    const existing = bookmarks.find((bookmark) => bookmark.conversation_id === normalized.conversation_id
      && bookmark.turn_index === normalized.turn_index
      && bookmark.text === normalized.text);
    if (existing) return { bookmark: existing, bookmarks, created: false };
    const bookmark = {
      id: `qb_${randomUUID()}`,
      ...Object.fromEntries(ENTRY_KEYS.map((key) => [key, normalized[key]])),
      created_at: now().toISOString()
    };
    const next = [...bookmarks, bookmark];
    await storage.writeJson(QUOTE_BOOKMARKS_PATH, next);
    return { bookmark, bookmarks: next, created: true };
  });
}

// 栞を外す。無い id は 404。
export async function deleteQuoteBookmark({ root, id }) {
  const storage = storageFor(root);
  return serialized(storage, async () => {
    const bookmarks = await readBookmarks(storage);
    if (!bookmarks.some((bookmark) => bookmark.id === id)) {
      throw quoteBookmarkError(`no bookmark has the id ${id}`, 404, 'QUOTE_BOOKMARK_NOT_FOUND');
    }
    const next = bookmarks.filter((bookmark) => bookmark.id !== id);
    await storage.writeJson(QUOTE_BOOKMARKS_PATH, next);
    return { deleted_id: id, bookmarks: next };
  });
}

// その人の栞のうち、いちばん新しい週の、同じ週なら後に挟んだ一枚（created_at、同時刻なら配列の後ろ）。無ければ null。
export function selectLatestQuoteBookmarkForCharacter(bookmarks, characterId) {
  let latest = null;
  for (const bookmark of bookmarks) {
    if (bookmark.character_id !== characterId) continue;
    if (!latest
      || bookmark.week > latest.week
      || (bookmark.week === latest.week && Date.parse(bookmark.created_at) >= Date.parse(latest.created_at))) {
      latest = bookmark;
    }
  }
  return latest;
}
