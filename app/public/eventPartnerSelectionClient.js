// Pure, DOM-independent partner selection for academy-map arrival events with
// `interaction.partner === "stage_occupant"`. Shared by app.js and headless unit
// tests so the priority rules and fail-fast payload checks are verifiable without
// a browser.
//
// Selection priority at the event's stage:
//   1. Occupant(s) at this stage with >= 1 memory with the protagonist, ordered by:
//      memory_count desc -> latest_memory_mtime_ms desc -> character_id asc.
//   2. First occupant in the shuffled stage lineup (`occupantCharacterIds[0]`).

function validateMemoryIndexEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`stage occupant memory index entry must be an object, got ${JSON.stringify(entry)}`);
  }
  if (typeof entry.character_id !== 'string' || entry.character_id.trim() === '') {
    throw new Error(`stage occupant memory index entry requires a non-empty character_id string, got ${JSON.stringify(entry.character_id)}`);
  }
  if (!Number.isInteger(entry.memory_count) || entry.memory_count < 1) {
    throw new Error(`stage occupant memory index entry requires a positive integer memory_count, got ${JSON.stringify(entry.memory_count)}`);
  }
  if (typeof entry.latest_memory_mtime_ms !== 'number' || !Number.isFinite(entry.latest_memory_mtime_ms) || entry.latest_memory_mtime_ms < 0) {
    throw new Error(`stage occupant memory index entry requires a non-negative finite latest_memory_mtime_ms, got ${JSON.stringify(entry.latest_memory_mtime_ms)}`);
  }
  return entry;
}

export function parseStageOccupantMemoryIndex(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`stage occupant memory index response must be an object, got ${JSON.stringify(payload)}`);
  }
  const entries = payload.entries;
  if (!Array.isArray(entries)) {
    throw new Error(`stage occupant memory index response requires an entries array, got ${JSON.stringify(entries)}`);
  }
  const seen = new Set();
  for (const entry of entries) {
    validateMemoryIndexEntry(entry);
    if (seen.has(entry.character_id)) {
      throw new Error(`stage occupant memory index response contains duplicate character_id: ${JSON.stringify(entry.character_id)}`);
    }
    seen.add(entry.character_id);
  }
  return entries;
}

export function selectStageOccupantEventPartner({
  occupantCharacterIds,
  memoryIndexEntries
}) {
  if (!Array.isArray(occupantCharacterIds) || occupantCharacterIds.length === 0) {
    throw new Error('selectStageOccupantEventPartner requires a non-empty occupantCharacterIds array');
  }
  for (const characterId of occupantCharacterIds) {
    if (typeof characterId !== 'string' || characterId.trim() === '') {
      throw new Error(`selectStageOccupantEventPartner requires non-empty character id strings, got ${JSON.stringify(characterId)}`);
    }
  }
  if (!Array.isArray(memoryIndexEntries)) {
    throw new Error('selectStageOccupantEventPartner requires a memoryIndexEntries array');
  }

  const memoryByCharacterId = new Map();
  for (const entry of memoryIndexEntries) {
    validateMemoryIndexEntry(entry);
    if (memoryByCharacterId.has(entry.character_id)) {
      throw new Error(`selectStageOccupantEventPartner received duplicate memory index entry: ${JSON.stringify(entry.character_id)}`);
    }
    memoryByCharacterId.set(entry.character_id, entry);
  }

  const rememberedOccupants = [];
  const seenOccupants = new Set();
  for (const characterId of occupantCharacterIds) {
    if (seenOccupants.has(characterId)) continue;
    seenOccupants.add(characterId);
    const summary = memoryByCharacterId.get(characterId);
    if (summary) rememberedOccupants.push(summary);
  }

  if (rememberedOccupants.length > 0) {
    rememberedOccupants.sort((left, right) => (
      right.memory_count - left.memory_count
      || right.latest_memory_mtime_ms - left.latest_memory_mtime_ms
      || left.character_id.localeCompare(right.character_id)
    ));
    return rememberedOccupants[0].character_id;
  }

  return occupantCharacterIds[0];
}
