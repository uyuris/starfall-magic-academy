// 足跡の広間『星の歩み』: 卒業済みセーブスロットの50週間の記録を読み取り専用で集める。
// 対象は ending_completed === true のスロットだけで、そのスロットのファイルも active slot も一切書かない。
// 各保存面（meta・runtime_state・栞・自作譜・一点物・錬成室・収蔵本・学園生ごとの好感度と記憶の保存先）と
// 出来事・舞台の定義は1回だけ読み、LLM も外部ツールも起動しない。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assertValidSlotId, createSlotStorageApi, normalizeSlotActivePlayModeForRead, readSlotMeta, resolveSlotProjectRoot } from './playSession.mjs';
import { assertUnconsumedRoutingConversationPointerPresent } from './routingMetaContext.mjs';
import { readFootprintSummary } from './llm/footprintSummary.mjs';
import { isSelectableCharacterId, publicCanonicalFaceUrl, selectableCharacterDisplaySummary } from './characterCatalog.mjs';
import { CHARACTER_AFFINITY_INITIAL_VALUE } from './affinityConstants.mjs';
import { characterAffinityPath, finalizedConversationIds, normalizeCharacterAffinityFile } from './affinitySchema.mjs';
import { faceUrlWithExpression, readGraduationLastWords } from './graduationLastWords.mjs';
import { homunculusAffinityPath, normalizeHomunculusAffinityFile } from './homunculusAffinity.mjs';
import { isHomunculusIdFormat } from './companionRoster.mjs';
import { ROUTING_PERSONA_CHARACTER_ID, routingPersonaDisplayName } from './routingPersona.mjs';
import { routingPersonaVisualSetId } from './routingPersonaVisual.mjs';
import { loadQuoteBookmarks, selectLatestQuoteBookmarkForCharacter } from './quoteBookmarks.mjs';
import { findConcertHallPiece, loadConcertHallPieces } from './concertHallPieces.mjs';
import { loadConcertHallCatalog } from './concertHallCatalog.mjs';
import { concertHallDirectionLabel } from './routingConcertHall.mjs';
import { PLAYER_EQUIP_TARGET, loadEquipmentSurface, readAllEquipmentSlots } from './equipment.mjs';
import { loadHomunculiSurface } from './homunculusSurface.mjs';
import { loadLibraryCollection } from './libraryCollection.mjs';
import { loadEventFlags } from './eventFlags.mjs';

export const STAR_JOURNEY_SLOT_NOT_FOUND_ERROR_CODE = 'STAR_JOURNEY_SLOT_NOT_FOUND';
export const STAR_JOURNEY_REQUIRES_GRADUATION_ERROR_CODE = 'STAR_JOURNEY_REQUIRES_GRADUATION';

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';
const LOCATIONS_PATH = 'game_data/locations.json';
const EVENT_FLAG_ID_PREFIX = 'event.';
// The events every run passes through (the opening greeting and the graduation itself) are not
// part of what the run made, so the 出来事 page never lists them.
const EVERY_RUN_EVENT_FLAG_IDS = new Set([
  'event.routing_opening_intro.ready',
  'event.graduation_ending.ready'
]);

function starJourneyError(message, statusCode, errorCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.errorCode = errorCode;
  return error;
}

async function readSlotRuntimeState(slotRoot) {
  try {
    return JSON.parse(await fs.readFile(path.join(slotRoot, RUNTIME_STATE_PATH), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// The gate both reads pass, in order: slot id (400), slot presence — meta and runtime_state both on disk —
// (404), the stored-surface compatibility checks the save listing applies — play mode, the routing
// conversation pointer, the footprint summary shape, the 奏楽堂 shelf schema — (the degraded 400 codes), then
// graduation (409). The shelf is read here once and handed on, so the summary never reads it a second time.
async function openGraduatedSlot({ root, slotId }) {
  if (!root) throw new Error('root is required');
  const normalizedSlotId = assertValidSlotId(slotId);
  const slotRoot = resolveSlotProjectRoot(root, normalizedSlotId);
  const meta = await readSlotMeta(root, normalizedSlotId);
  const state = meta === null ? null : await readSlotRuntimeState(slotRoot);
  if (meta === null || state === null) {
    throw starJourneyError(`save slot not found: ${normalizedSlotId}`, 404, STAR_JOURNEY_SLOT_NOT_FOUND_ERROR_CODE);
  }
  const playMode = normalizeSlotActivePlayModeForRead({
    playMode: meta.play_mode,
    routingPersonaVariant: meta.routing_persona_variant
  }, normalizedSlotId);
  assertUnconsumedRoutingConversationPointerPresent(state);
  readFootprintSummary(state);
  const storage = createSlotStorageApi({ root, slotId: normalizedSlotId });
  const concertHallPieces = await loadConcertHallPieces({ storage });
  if (state.ending_completed !== true) {
    throw starJourneyError(
      `star journey requires a graduated slot: ${normalizedSlotId}`,
      409,
      STAR_JOURNEY_REQUIRES_GRADUATION_ERROR_CODE
    );
  }
  return { slotId: normalizedSlotId, storage, meta, state, playMode, concertHallPieces };
}

async function hasCharacterMemoryFiles(storage, characterId) {
  const memoryDir = await storage.resolveReadPath(`game_data/characters/${characterId}/memory`);
  try {
    return (await fs.readdir(memoryDir)).some((name) => name.endsWith('.json'));
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function selectableCharacterIds() {
  const ids = [];
  for (let index = 1; ; index += 1) {
    const characterId = `character_${String(index).padStart(3, '0')}`;
    if (!isSelectableCharacterId(characterId)) return ids;
    ids.push(characterId);
  }
}

// One affinity read and one memory-dir listing per selectable student, in id order (one at a time — no
// unbounded fan-out).
async function readStudentBondFacts(storage) {
  const facts = [];
  for (const characterId of selectableCharacterIds()) {
    const affinityFile = normalizeCharacterAffinityFile(await storage.readJsonIfExists(characterAffinityPath(characterId)), characterId);
    facts.push({
      character_id: characterId,
      affinity: affinityFile.affinity,
      has_memory: await hasCharacterMemoryFiles(storage, characterId),
      has_conversation_history: finalizedConversationIds(affinityFile).length > 0
    });
  }
  return facts;
}

// The events this run completed: event-flag definitions whose id starts with 'event.' (the 'knowledge.' steps are
// not events), outside EVERY_RUN_EVENT_FLAG_IDS, whose completed_flag_id stands in global_flags. Each carries its
// counterpart (event_flag_sources[<ready id>].character_id, written when the event starts), its completion time
// (event_completion_sources[<completed_flag_id>].achieved_at) and the conversation that completed it
// (event_completion_sources[<completed_flag_id>].conversation_id: the event's own conversation with the counterpart,
// or null when the completion was set without one), and the list runs in completion order, oldest first.
// A completed event without a start record, with a counterpart outside the selectable students, without a completion
// record or time, with a completing conversation id that is neither null nor a non-empty string, or whose stage has
// no display name is broken data and throws.
function readCompletedEvents({ definitions, state, locationNames }) {
  const globalFlags = state.global_flags ?? {};
  const startSources = state.event_flag_sources ?? {};
  const completionSources = state.event_completion_sources ?? {};
  const events = [];
  for (const flag of definitions.flags) {
    if (!flag.id.startsWith(EVENT_FLAG_ID_PREFIX) || EVERY_RUN_EVENT_FLAG_IDS.has(flag.id)) continue;
    if (!flag.completed_flag_id || globalFlags[flag.completed_flag_id] !== true) continue;
    const characterId = startSources[flag.id]?.character_id;
    if (!isSelectableCharacterId(characterId)) {
      throw new Error(`completed event has no selectable counterpart in event_flag_sources: ${flag.id}: ${characterId}`);
    }
    const completedAt = completionSources[flag.completed_flag_id]?.achieved_at;
    if (typeof completedAt !== 'string' || completedAt === '') {
      throw new Error(`completed event has no completion time in event_completion_sources: ${flag.completed_flag_id}`);
    }
    const conversationId = completionSources[flag.completed_flag_id].conversation_id;
    if (conversationId !== null && (typeof conversationId !== 'string' || conversationId === '')) {
      throw new Error(`completed event conversation_id in event_completion_sources must be null or a non-empty string: ${flag.completed_flag_id}: ${JSON.stringify(conversationId)}`);
    }
    const locationId = flag.interaction?.location_id;
    const locationName = locationNames.get(locationId);
    if (typeof locationName !== 'string' || locationName === '') {
      throw new Error(`completed event stage has no display name in locations.json: ${flag.id}: ${locationId}`);
    }
    events.push({
      event_id: flag.id,
      label: flag.label,
      location_name: locationName,
      character_id: characterId,
      completed_at: completedAt,
      conversation_id: conversationId
    });
  }
  return events.sort((left, right) => left.completed_at.localeCompare(right.completed_at));
}

// The counterpart's memory of each completed event: the text of the counterpart's memory record whose
// source_conversation_id is the event's completing conversation, or null when the event has no completing
// conversation or the counterpart kept no memory of it (a memory pruned to the continuity limit included). When one
// conversation left more than one record, the last in the memory directory's file-name order — the order the diary
// lists that conversation's records in. Each counterpart's memory directory is listed once. A record that is not an
// object, or a matching record without a non-empty text, is broken data and throws; an unreadable directory or record
// file throws from the storage read.
async function readEventMemoryLines({ storage, completedEvents }) {
  const memoriesByCharacter = new Map();
  const lines = [];
  for (const event of completedEvents) {
    if (event.conversation_id === null) {
      lines.push(null);
      continue;
    }
    if (!memoriesByCharacter.has(event.character_id)) {
      const memoryDir = `game_data/characters/${event.character_id}/memory`;
      const records = await storage.listJson(memoryDir);
      for (const record of records) {
        if (record === null || typeof record !== 'object' || Array.isArray(record)) {
          throw new Error(`memory record in ${memoryDir} must be an object: ${JSON.stringify(record)}`);
        }
      }
      memoriesByCharacter.set(event.character_id, records);
    }
    const matching = memoriesByCharacter.get(event.character_id)
      .filter((record) => record.source_conversation_id === event.conversation_id);
    for (const { id, text } of matching) {
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error(`memory record of ${event.character_id} for event conversation ${event.conversation_id} has no text: ${id}`);
      }
    }
    lines.push(matching.length === 0 ? null : matching[matching.length - 1].text);
  }
  return lines;
}

async function readLocationNames(storage) {
  const locations = await storage.readJson(LOCATIONS_PATH);
  if (!Array.isArray(locations)) throw new Error('locations.json must be an array');
  return new Map(locations.map((location) => [location.id, location.display_name]));
}

function isNotableStudent(fact) {
  return fact.has_memory || fact.has_conversation_history || fact.affinity !== CHARACTER_AFFINITY_INITIAL_VALUE;
}

// Display summaries ({ display_name, face_url }) for the selectable students the summary names, one
// profile read each.
async function readStudentDisplays({ storage, characterIds }) {
  const displays = new Map();
  for (const characterId of characterIds) {
    if (displays.has(characterId)) continue;
    displays.set(characterId, await selectableCharacterDisplaySummary({ storage, characterId }));
  }
  return displays;
}

// The one 栞 line shown on a bond card: the shared selection the 卒業の星の道 uses, in the same shape. null when the
// person has no 栞.
function bookmarkedLine(bookmarks, characterId) {
  const bookmark = selectLatestQuoteBookmarkForCharacter(bookmarks, characterId);
  return bookmark ? { text: bookmark.text, week: bookmark.week, location_name: bookmark.location_name } : null;
}

function requireActiveHomunculus(homunculi, homunculusId, label) {
  const entry = homunculi.active.find((candidate) => candidate.homunculus_id === homunculusId);
  if (!entry) throw new Error(`${label} names a homunculus that is not active in the atelier: ${homunculusId}`);
  return entry;
}

function homunculusBond({ homunculusId, label, homunculi, homunculusAffinity, bookmarks }) {
  const entry = requireActiveHomunculus(homunculi, homunculusId, label);
  return {
    character_id: homunculusId,
    kind: 'homunculus',
    display_name: entry.display_name,
    face_url: publicCanonicalFaceUrl(entry.face_id, 'neutral'),
    affinity: homunculusAffinity.get(homunculusId),
    bookmarked_line: bookmarkedLine(bookmarks, homunculusId)
  };
}

function buildEndingPartner({ endingCharacterId, playMode, displays, studentAffinity, homunculi, homunculusAffinity, bookmarks }) {
  if (endingCharacterId === null) return null;
  if (endingCharacterId === ROUTING_PERSONA_CHARACTER_ID) {
    if (playMode.mode !== 'routing') {
      throw new Error(`ending_character_id ${ROUTING_PERSONA_CHARACTER_ID} requires a routing slot: ${playMode.mode}`);
    }
    return {
      character_id: ROUTING_PERSONA_CHARACTER_ID,
      kind: 'guide',
      display_name: routingPersonaDisplayName(playMode.routing_persona_variant),
      face_url: publicCanonicalFaceUrl(routingPersonaVisualSetId(playMode.routing_persona_variant), 'neutral'),
      affinity: null,
      bookmarked_line: bookmarkedLine(bookmarks, ROUTING_PERSONA_CHARACTER_ID)
    };
  }
  if (isHomunculusIdFormat(endingCharacterId)) {
    return homunculusBond({ homunculusId: endingCharacterId, label: 'ending_character_id', homunculi, homunculusAffinity, bookmarks });
  }
  if (!isSelectableCharacterId(endingCharacterId)) {
    throw new Error(`ending_character_id is not a selectable character, a homunculus or ${ROUTING_PERSONA_CHARACTER_ID}: ${endingCharacterId}`);
  }
  const display = displays.get(endingCharacterId);
  return {
    character_id: endingCharacterId,
    kind: 'character',
    display_name: display.display_name,
    face_url: display.face_url,
    affinity: studentAffinity.get(endingCharacterId),
    bookmarked_line: bookmarkedLine(bookmarks, endingCharacterId)
  };
}

// The graduation partner's parting words and the face they ended on: { speech, expression }, read by the rule the 卒業の星の道
// uses from the graduation conversation runtime_state.last_conversation_id names. A slot without that conversation's record,
// a record that holds no line of the partner, and a last line of gestures alone all read as no words on the neutral face.
// A record of someone else's conversation, a broken last line, and words without the expression they ended on throw.
async function readPartingWords({ root, storage, state, endingCharacterId }) {
  const noWords = { speech: [], expression: 'neutral' };
  const conversationId = state.last_conversation_id ?? null;
  if (conversationId === null) return noWords;
  const conversation = await storage.readJsonIfExists(`game_data/logs/conversations/${conversationId}.json`);
  if (conversation === null) return noWords;
  if (conversation.character_id !== endingCharacterId) {
    throw new Error(`the graduation conversation ${conversationId} is not with ${endingCharacterId}: ${conversation.character_id}`);
  }
  const lastWords = await readGraduationLastWords({
    root,
    conversation,
    brokenRecord: (message) => new Error(`graduation conversation ${conversationId}: ${message}`)
  });
  if (lastWords === null || lastWords.speech.length === 0) return noWords;
  if (lastWords.expression === null) throw new Error(`graduation conversation ${conversationId}: the last line carries no expression`);
  return lastWords;
}

// The graduation partner's card: the bond with last_words (the parting words, one entry per paragraph; [] without any)
// and the face of those words.
async function endingPartnerWithLastWords({ root, storage, state, partner }) {
  if (partner === null) return null;
  const { speech, expression } = await readPartingWords({ root, storage, state, endingCharacterId: partner.character_id });
  const faceUrl = faceUrlWithExpression(partner.face_url, expression);
  if (faceUrl === null) throw new Error(`the face of ${partner.character_id} is not a canonical neutral face: ${partner.face_url}`);
  return { ...partner, face_url: faceUrl, last_words: speech };
}

function buildBuddy({ buddyId, displays, studentAffinity, homunculi, homunculusAffinity, bookmarks }) {
  if (buddyId === null) return null;
  if (isSelectableCharacterId(buddyId)) {
    const display = displays.get(buddyId);
    return {
      character_id: buddyId,
      kind: 'character',
      display_name: display.display_name,
      face_url: display.face_url,
      affinity: studentAffinity.get(buddyId),
      bookmarked_line: bookmarkedLine(bookmarks, buddyId)
    };
  }
  if (isHomunculusIdFormat(buddyId)) {
    return homunculusBond({ homunculusId: buddyId, label: 'current_buddy_character_id', homunculi, homunculusAffinity, bookmarks });
  }
  throw new Error(`current_buddy_character_id is neither a selectable character nor a homunculus: ${buddyId}`);
}

// instance_id -> { target, label } for every worn instance: the hero reads '装備中', a companion reads its
// name (a selectable student's roster name or an active homunculus's name).
function buildEquippedBy({ equipmentSlots, displays, homunculi }) {
  const owners = new Map();
  for (const instanceId of Object.values(equipmentSlots.player)) {
    if (instanceId !== null) owners.set(instanceId, { target: PLAYER_EQUIP_TARGET, label: '装備中' });
  }
  for (const [companionId, slots] of Object.entries(equipmentSlots.companions)) {
    const label = isSelectableCharacterId(companionId)
      ? displays.get(companionId).display_name
      : requireActiveHomunculus(homunculi, companionId, 'companion_equipment_slots').display_name;
    for (const instanceId of Object.values(slots)) {
      if (instanceId !== null) owners.set(instanceId, { target: companionId, label });
    }
  }
  return owners;
}

function equipmentView(instance, equippedBy) {
  return {
    instance_id: instance.instance_id,
    name: instance.name,
    flavor: instance.flavor,
    kind: instance.kind,
    ...(instance.kind === 'weapon' ? { weapon_type: instance.weapon_type } : {}),
    element: instance.element,
    tier: instance.tier,
    quality: instance.quality,
    base_effects: { ...instance.base_effects },
    bonus_effects: { ...instance.bonus_effects },
    equipped_by: equippedBy.get(instance.instance_id) ?? null
  };
}

async function concertPieceViews({ root, concertHallPieces }) {
  if (concertHallPieces.entries.length === 0) return [];
  const catalog = await loadConcertHallCatalog({ root });
  return concertHallPieces.entries.map((entry) => ({
    entry_id: entry.entry_id,
    title: entry.title,
    direction_id: entry.direction_id,
    direction_label: concertHallDirectionLabel(catalog, entry.direction_id),
    composed_week: entry.composed_week,
    inspiration: entry.inspiration
  }));
}

// The 『星の歩み』 summary of one graduated slot: { slot_id, label, star_journey: { bonds, bookmarks,
// concert_pieces, equipment, homunculi, library_books, events } }. A field the slot never made reads as its empty
// form (an empty list, or null for a single bond). Every bond person carries bookmarked_line (bookmarkedLine), the
// graduation partner also last_words (endingPartnerWithLastWords), and every event memory_line (readEventMemoryLines).
export async function buildStarJourneySummary({ root, slotId }) {
  const opened = await openGraduatedSlot({ root, slotId });
  const { storage, meta, state, playMode, concertHallPieces } = opened;

  const bookmarks = await loadQuoteBookmarks({ storage });
  const equipment = await loadEquipmentSurface({ storage });
  const homunculi = await loadHomunculiSurface({ storage });
  const library = await loadLibraryCollection({ storage });
  const completedEvents = readCompletedEvents({
    definitions: await loadEventFlags({ root: storage }),
    state,
    locationNames: await readLocationNames(storage)
  });
  const eventMemoryLines = await readEventMemoryLines({ storage, completedEvents });

  const studentFacts = await readStudentBondFacts(storage);
  const studentAffinity = new Map(studentFacts.map((fact) => [fact.character_id, fact.affinity]));
  const homunculusAffinity = new Map();
  for (const entry of homunculi.active) {
    const file = await storage.readJsonIfExists(homunculusAffinityPath(entry.homunculus_id));
    homunculusAffinity.set(entry.homunculus_id, normalizeHomunculusAffinityFile(file, entry.homunculus_id).affinity);
  }

  const endingCharacterId = state.ending_character_id ?? null;
  const buddyId = state.current_buddy_character_id ?? null;
  const notableFacts = studentFacts.filter(isNotableStudent);
  const equipmentSlots = readAllEquipmentSlots(state);
  const namedStudentIds = [
    endingCharacterId,
    buddyId,
    ...Object.keys(equipmentSlots.companions),
    ...notableFacts.map((fact) => fact.character_id),
    ...completedEvents.map((event) => event.character_id)
  ].filter((id) => id !== null && isSelectableCharacterId(id));
  const displays = await readStudentDisplays({ storage, characterIds: namedStudentIds });

  const equippedBy = buildEquippedBy({ equipmentSlots, displays, homunculi });
  const endingPartner = await endingPartnerWithLastWords({
    root,
    storage,
    state,
    partner: buildEndingPartner({ endingCharacterId, playMode, displays, studentAffinity, homunculi, homunculusAffinity, bookmarks })
  });
  const buddy = buildBuddy({ buddyId, displays, studentAffinity, homunculi, homunculusAffinity, bookmarks });

  return {
    slot_id: opened.slotId,
    label: meta.label,
    star_journey: {
      bonds: {
        ending_partner: endingPartner,
        buddy,
        notable_students: notableFacts
          .map((fact) => ({
            character_id: fact.character_id,
            display_name: displays.get(fact.character_id).display_name,
            face_url: displays.get(fact.character_id).face_url,
            affinity: fact.affinity,
            has_memory: fact.has_memory,
            has_conversation_history: fact.has_conversation_history,
            bookmarked_line: bookmarkedLine(bookmarks, fact.character_id)
          }))
          .sort((left, right) => right.affinity - left.affinity || left.character_id.localeCompare(right.character_id))
      },
      bookmarks: [...bookmarks].reverse(),
      concert_pieces: await concertPieceViews({ root, concertHallPieces }),
      equipment: equipment.instances.map((instance) => equipmentView(instance, equippedBy)),
      homunculi: {
        active: homunculi.active.map((entry) => ({
          homunculus_id: entry.homunculus_id,
          display_name: entry.display_name,
          face_url: publicCanonicalFaceUrl(entry.face_id, 'neutral'),
          created_week: entry.created_week,
          affinity: homunculusAffinity.get(entry.homunculus_id),
          is_buddy: entry.homunculus_id === buddyId
        })),
        nameplates: homunculi.nameplates.map((entry) => ({
          homunculus_id: entry.homunculus_id,
          display_name: entry.display_name,
          face_url: publicCanonicalFaceUrl(entry.face_id, 'neutral'),
          epitaph: entry.epitaph,
          farewell_week: entry.farewell_week
        }))
      },
      library_books: library.entries.map((entry) => ({
        entry_id: entry.entry_id,
        book_id: entry.book_id,
        title: entry.title,
        category: entry.category,
        layer: entry.layer,
        read_week: entry.read_week,
        favorite: entry.favorite
      })),
      events: completedEvents.map((event, index) => ({
        event_id: event.event_id,
        label: event.label,
        location_name: event.location_name,
        partner: {
          character_id: event.character_id,
          display_name: displays.get(event.character_id).display_name,
          face_url: displays.get(event.character_id).face_url
        },
        memory_line: eventMemoryLines[index]
      }))
    }
  };
}

// One stored 自作譜 of a graduated slot, whole (score / narration / inspiration included), for the その場再生.
// An unknown entry id is the shelf's 404.
export async function loadStarJourneyConcertPiece({ root, slotId, entryId }) {
  const { slotId: normalizedSlotId, storage } = await openGraduatedSlot({ root, slotId });
  return { slot_id: normalizedSlotId, piece: await findConcertHallPiece({ storage, entryId }) };
}
