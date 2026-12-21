import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isSelectableCharacterId } from '../characterCatalog.mjs';
import { summarizeCharacterMemory } from '../graduationEnding.mjs';
import { memoryChronologyKey, sortMemoriesByChronology } from '../llm/continuityPromptContext.mjs';
import { createStorageApi } from '../storage.mjs';

const ROUTES = new Set([
  'GET /api/diary',
  'GET /api/diary/index'
]);

function statusError(message, statusCode, errorCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) error.errorCode = errorCode;
  return error;
}

function requiredDiaryCharacterId(url) {
  const characterId = String(url.searchParams.get('character_id') ?? '').trim();
  if (!characterId) {
    throw statusError('diary character_id is required', 400, 'DIARY_CHARACTER_ID_REQUIRED');
  }
  if (characterId !== 'lina' && !isSelectableCharacterId(characterId)) {
    throw statusError(
      `diary character_id must be an academy character: ${characterId}`,
      400,
      'DIARY_CHARACTER_NOT_SELECTABLE'
    );
  }
  return characterId;
}

function diaryEntryFromMemory(memory) {
  return {
    id: memory?.id,
    type: memory?.type,
    text: memory?.text,
    source_conversation_id: memory?.source_conversation_id,
    work_record_id: memory?.work_record_id,
    tags: memory?.tags
  };
}

async function listDiaryIndexEntries(storage) {
  const charactersDir = path.join(storage.paths.mutableRoot, 'characters');
  let dirEntries;
  try {
    dirEntries = await fs.readdir(charactersDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const characterIds = dirEntries
    .filter((entry) => entry.isDirectory() && isSelectableCharacterId(entry.name))
    .map((entry) => entry.name)
    .sort();
  const indexed = [];
  for (const characterId of characterIds) {
    const summary = await summarizeCharacterMemory(storage, characterId);
    if (summary.count === 0) continue;
    const memoryRelDir = `game_data/characters/${characterId}/memory`;
    const memories = await Promise.all(
      summary.fileNames.map((name) => storage.readJson(path.join(memoryRelDir, name)))
    );
    const sorted = sortMemoriesByChronology(memories);
    const latest = sorted[sorted.length - 1];
    indexed.push({
      character_id: characterId,
      memory_count: sorted.length,
      latest_memory_key: memoryChronologyKey(latest),
      latest_memory_mtime_ms: summary.latestMtimeMs,
      latest_memory_id: String(latest?.id ?? '').trim()
    });
  }
  indexed.sort((a, b) =>
    b.latest_memory_key.localeCompare(a.latest_memory_key)
    || b.latest_memory_id.localeCompare(a.latest_memory_id)
    || a.character_id.localeCompare(b.character_id)
  );
  return indexed.map(({ character_id, memory_count, latest_memory_key, latest_memory_mtime_ms }) => ({
    character_id,
    memory_count,
    latest_memory_key,
    latest_memory_mtime_ms
  }));
}

export function canHandleDiaryApiRoute(method, pathname) {
  return ROUTES.has(`${method} ${pathname}`);
}

export async function handleDiaryApi({ req, res, url, context, sendJson }) {
  if (!canHandleDiaryApiRoute(req.method, url.pathname)) return false;
  const root = context.activeRoot ?? context.root;
  const storage = createStorageApi({ root });
  if (url.pathname === '/api/diary/index') {
    const entries = await listDiaryIndexEntries(storage);
    return sendJson(res, { entries });
  }
  const characterId = requiredDiaryCharacterId(url);
  const actorBasePath = `game_data/characters/${characterId}`;
  const memories = await storage.listJson(`${actorBasePath}/memory`);
  return sendJson(res, {
    character_id: characterId,
    entries: sortMemoriesByChronology(memories).map(diaryEntryFromMemory)
  });
}
