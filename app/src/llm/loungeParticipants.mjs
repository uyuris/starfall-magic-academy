// 談話室 (lounge) participant selection and per-round speaker order — the two deterministic seeded draws the group
// conversation depends on. Both are pure functions of their inputs (no storage, no clock), so the same save, week and
// roster relationship state always seat the same three participants, and the same (conversation id, round
// number, opening player utterance) always yields the same NPC order.
// The RNG is the shared dungeon LCG (createRng/deriveSeed), the same family the auction weekly draw uses.

import { createRng, deriveSeed } from '../dungeon/dungeonRng.mjs';
import { playDrawSeed } from '../playSeed.mjs';
import {
  CHARACTER_AFFINITY_INITIAL_VALUE,
  CHARACTER_AFFINITY_MAX,
  CHARACTER_AFFINITY_MIN
} from '../affinityConstants.mjs';

// The salt that keeps the lounge participant draw independent of the save's other draws for the same week.
const LOUNGE_PARTICIPANT_SALT = 'lounge-participants';
const LOUNGE_PARTICIPANT_COUNT = 3;
const LOUNGE_MIN_CONNECTED_SEATS = 1;
const LOUNGE_MAX_CONNECTED_SEATS = 2;
// The player may invite up to this many 縁のある生徒 to the table; the draw fills the rest.
const LOUNGE_MAX_INVITES = 2;

const CHARACTER_ID_PATTERN = /^character_\d{3}$/;

// FNV-1a over a string → a 32-bit ordering key that mixes a string salt into deriveSeed's integer salt input
// (the same key family the auction / study-circle permutations use). Kept local so this module does not depend on
// the auction catalog loader.
function stableHash(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function nonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}

function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

function requiredBoolean(value, label) {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`);
  return value;
}

function normalizeRosterEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`lounge roster[${index}] must be an object`);
  }
  const characterId = String(entry.character_id ?? '').trim();
  if (!CHARACTER_ID_PATTERN.test(characterId)) {
    throw new Error(`lounge roster[${index}].character_id must be a selectable character id: ${characterId || '(empty)'}`);
  }
  const characterName = String(entry.character_name ?? '').trim();
  if (!characterName) throw new Error(`lounge roster[${index}].character_name is required`);
  const affinity = entry.affinity;
  if (!Number.isInteger(affinity) || affinity < CHARACTER_AFFINITY_MIN || affinity > CHARACTER_AFFINITY_MAX) {
    throw new Error(`lounge roster[${index}].affinity must be an integer from ${CHARACTER_AFFINITY_MIN} to ${CHARACTER_AFFINITY_MAX}`);
  }
  return {
    character_id: characterId,
    character_name: characterName,
    is_buddy: requiredBoolean(entry.is_buddy, `lounge roster[${index}].is_buddy`),
    is_enemy: requiredBoolean(entry.is_enemy, `lounge roster[${index}].is_enemy`),
    affinity,
    has_conversation_history: requiredBoolean(entry.has_conversation_history, `lounge roster[${index}].has_conversation_history`)
  };
}

// 縁のある生徒: the player's buddy, an enemy, anyone the player has talked with, or anyone whose affinity has moved
// off the academy starting value. Everyone else is 面識の薄い生徒.
function hasPlayerConnection(entry) {
  return entry.is_buddy
    || entry.is_enemy
    || entry.has_conversation_history
    || entry.affinity !== CHARACTER_AFFINITY_INITIAL_VALUE;
}

// Draw weight inside the 縁あり pool, encoding the seat priority バディ → エネミー → 好感度上位／会話履歴あり as
// weights rather than a strict order, so the buddy is the most likely 縁あり seat without occupying it every week.
// Affinity above the starting value raises the weight linearly up to 4 at affinity 100; a connection with no
// affinity rise (history only, or affinity below the start) weighs 1.
const BUDDY_SEAT_WEIGHT = 6;
const ENEMY_SEAT_WEIGHT = 4;

function connectedSeatWeight(entry) {
  if (entry.is_buddy) return BUDDY_SEAT_WEIGHT;
  if (entry.is_enemy) return ENEMY_SEAT_WEIGHT;
  const affinityRise = Math.max(0, entry.affinity - CHARACTER_AFFINITY_INITIAL_VALUE);
  return 1 + (3 * affinityRise) / (CHARACTER_AFFINITY_MAX - CHARACTER_AFFINITY_INITIAL_VALUE);
}

function weightedSampleWithoutReplacement(rng, entries, count, weightOf) {
  const pool = [...entries];
  const picked = [];
  while (picked.length < count) {
    const total = pool.reduce((sum, entry) => sum + weightOf(entry), 0);
    let cursor = rng.next() * total;
    let index = pool.length - 1;
    for (let i = 0; i < pool.length; i += 1) {
      cursor -= weightOf(pool[i]);
      if (cursor < 0) {
        index = i;
        break;
      }
    }
    picked.push(pool[index]);
    pool.splice(index, 1);
  }
  return picked;
}

function normalizeRoster(roster) {
  if (!Array.isArray(roster)) throw new Error('lounge roster must be an array');
  const normalizedRoster = roster.map(normalizeRosterEntry);
  const seenIds = new Set();
  for (const entry of normalizedRoster) {
    if (seenIds.has(entry.character_id)) throw new Error(`lounge roster has a duplicate character_id: ${entry.character_id}`);
    seenIds.add(entry.character_id);
  }
  return normalizedRoster;
}

// 招待可能な候補: the 縁のある生徒 of the roster (the same hasPlayerConnection the seat draw uses), in a stable order —
// the buddy first, then affinity descending, then character name, then character id. The roster is validated the
// same way selectLoungeParticipants validates it.
export function listLoungeInviteCandidates(roster) {
  return normalizeRoster(roster)
    .filter(hasPlayerConnection)
    .sort((a, b) => (Number(b.is_buddy) - Number(a.is_buddy))
      || (b.affinity - a.affinity)
      || (a.character_name < b.character_name ? -1 : a.character_name > b.character_name ? 1 : 0)
      || (a.character_id < b.character_id ? -1 : 1));
}

function inviteError(message, errorCode) {
  const error = new Error(message);
  error.statusCode = 400;
  error.errorCode = errorCode;
  return error;
}

// The player's invitations resolved against the roster: an array of at most LOUNGE_MAX_INVITES distinct non-empty
// character ids, each naming a roster entry with a player connection. Anything else is a 400 request error.
function resolveInvitedEntries(invitedCharacterIds, normalizedRoster) {
  if (!Array.isArray(invitedCharacterIds)) {
    throw inviteError('lounge invited_character_ids must be an array', 'LOUNGE_INVITE_INVALID');
  }
  if (invitedCharacterIds.length > LOUNGE_MAX_INVITES) {
    throw inviteError(`lounge can invite at most ${LOUNGE_MAX_INVITES} characters, got ${invitedCharacterIds.length}`, 'LOUNGE_INVITE_INVALID');
  }
  const rosterById = new Map(normalizedRoster.map((entry) => [entry.character_id, entry]));
  const invitedIds = new Set();
  return invitedCharacterIds.map((id, index) => {
    if (typeof id !== 'string' || !id) {
      throw inviteError(`lounge invited_character_ids[${index}] must be a non-empty string`, 'LOUNGE_INVITE_INVALID');
    }
    if (invitedIds.has(id)) throw inviteError(`lounge invited_character_ids has a duplicate: ${id}`, 'LOUNGE_INVITE_DUPLICATE');
    invitedIds.add(id);
    const entry = rosterById.get(id);
    if (!entry) throw inviteError(`lounge invited character is not a selectable character: ${id}`, 'LOUNGE_INVITE_UNKNOWN_CHARACTER');
    if (!hasPlayerConnection(entry)) {
      throw inviteError(`lounge invited character has no connection with the player: ${id}`, 'LOUNGE_INVITE_NOT_CONNECTED');
    }
    return entry;
  });
}

// Seats LOUNGE_PARTICIPANT_COUNT distinct selectable characters for the given week, deterministic in (play seed,
// week), as a mix of 縁のある生徒 and 面識の薄い生徒:
//  0. the player's invitations (0..LOUNGE_MAX_INVITES 縁のある生徒, resolveInvitedEntries) take fixed seats and leave
//     both pools;
//  1. the week draws a 縁あり target of 1 or 2, of which the invitations already fill their count;
//  2. the rest of the target (capped by the 縁あり pool size) is drawn from the 縁あり pool by connectedSeatWeight;
//  3. the 面識薄 pool fills the remaining seats uniformly (capped by its size);
//  4. any seat still empty (early game with no 縁, or late game with no 面識薄 left) is filled uniformly from the
//     rest of the roster;
//  5. the seated order of the three is shuffled so seat position carries no 縁 or invitation signal.
// Each roster entry carries the player relationship fields (is_buddy / is_enemy / affinity /
// has_conversation_history) — a missing or malformed field throws. A roster with fewer than three entries throws —
// the lounge cannot seat a round.
export function selectLoungeParticipants({ roster, playSeed, week, invitedCharacterIds = [] } = {}) {
  const normalizedRoster = normalizeRoster(roster);
  const normalizedWeek = nonNegativeInteger(week, 'lounge week');
  if (normalizedRoster.length < LOUNGE_PARTICIPANT_COUNT) {
    throw new Error(`lounge requires at least ${LOUNGE_PARTICIPANT_COUNT} selectable characters, got ${normalizedRoster.length}`);
  }
  const invitedSeats = resolveInvitedEntries(invitedCharacterIds, normalizedRoster);
  const invitedIds = new Set(invitedSeats.map((entry) => entry.character_id));
  const drawRoster = normalizedRoster.filter((entry) => !invitedIds.has(entry.character_id));
  const rng = createRng(playDrawSeed({ playSeed, salt: LOUNGE_PARTICIPANT_SALT, index: normalizedWeek }));
  const connectedPool = drawRoster.filter(hasPlayerConnection);
  const unfamiliarPool = drawRoster.filter((entry) => !hasPlayerConnection(entry));
  const connectedTarget = rng.int(LOUNGE_MIN_CONNECTED_SEATS, LOUNGE_MAX_CONNECTED_SEATS);
  const connectedSeats = weightedSampleWithoutReplacement(
    rng,
    connectedPool,
    Math.min(Math.max(0, connectedTarget - invitedSeats.length), connectedPool.length),
    connectedSeatWeight
  );
  const unfamiliarSeats = rng.shuffle(unfamiliarPool)
    .slice(0, Math.min(LOUNGE_PARTICIPANT_COUNT - invitedSeats.length - connectedSeats.length, unfamiliarPool.length));
  const seated = [...invitedSeats, ...connectedSeats, ...unfamiliarSeats];
  const seatedIds = new Set(seated.map((entry) => entry.character_id));
  const fillSeats = rng.shuffle(normalizedRoster.filter((entry) => !seatedIds.has(entry.character_id)))
    .slice(0, LOUNGE_PARTICIPANT_COUNT - seated.length);
  return rng.shuffle([...seated, ...fillSeats])
    .map((entry) => ({ character_id: entry.character_id, character_name: entry.character_name }));
}

// Characters that continue a katakana word (the katakana block incl. ー and ・, and half-width katakana). A name only
// counts as called when the text right before and right after it is not one of these, so a name that sits inside a
// longer katakana word (「ルー」 in 「ブルーム」, 「セラ」 in 「テッセラ」) or in front of a surname that is not the
// participant's own is not a call.
const KATAKANA_WORD_CHAR = /[\u30A1-\u30FF\uFF66-\uFF9F]/u;
const NAME_SEPARATOR = '・';

function normalizeRoundParticipants(participants) {
  if (!Array.isArray(participants) || participants.length !== LOUNGE_PARTICIPANT_COUNT) {
    throw new Error(`lounge round speaker order requires exactly ${LOUNGE_PARTICIPANT_COUNT} participants`);
  }
  const normalized = participants.map((participant, index) => {
    if (!participant || typeof participant !== 'object') {
      throw new Error(`lounge round speaker order participant[${index}] must be an object`);
    }
    const characterId = String(participant.character_id ?? '').trim();
    if (!CHARACTER_ID_PATTERN.test(characterId)) {
      throw new Error(`lounge round speaker order participant[${index}] must be a selectable character id: ${characterId || '(empty)'}`);
    }
    const characterName = String(participant.character_name ?? '').trim();
    if (!characterName) throw new Error(`lounge round speaker order participant[${index}].character_name is required`);
    return { character_id: characterId, character_name: characterName };
  });
  if (new Set(normalized.map((participant) => participant.character_id)).size !== normalized.length) {
    throw new Error('lounge round speaker order participant ids must be distinct');
  }
  return normalized;
}

// The names a character is called by: the full name, then the given name when the full name has one.
export function characterNameTokens(characterName) {
  const separatorIndex = characterName.indexOf(NAME_SEPARATOR);
  const givenName = separatorIndex > 0 ? characterName.slice(0, separatorIndex) : '';
  return givenName ? [characterName, givenName] : [characterName];
}

// Where the text first calls the name, or -1 when it does not (see KATAKANA_WORD_CHAR).
export function nameCallIndex(text, token) {
  let from = 0;
  for (;;) {
    const at = text.indexOf(token, from);
    if (at < 0) return -1;
    const before = at > 0 ? text[at - 1] : '';
    const after = text[at + token.length] ?? '';
    if (!KATAKANA_WORD_CHAR.test(before) && !KATAKANA_WORD_CHAR.test(after)) return at;
    from = at + 1;
  }
}

// The one participant a player utterance calls by name, or null when it calls none or more than one. A participant is
// called when the utterance contains their full name (「ルナリア・ノクトブルーム」) or their given name — the part before
// 「・」 (「ルナリア」) — with no katakana word character directly before or after it (see KATAKANA_WORD_CHAR). Two
// seated participants who share a given name are both called by that given name, so only the full name singles
// one of them out.
export function loungeAddressedParticipantId({ participants, playerMessage }) {
  const normalized = normalizeRoundParticipants(participants);
  if (typeof playerMessage !== 'string' || !playerMessage.trim()) {
    throw new Error('lounge addressed participant requires a non-empty player message');
  }
  const called = normalized.filter((participant) => (
    characterNameTokens(participant.character_name).some((token) => nameCallIndex(playerMessage, token) >= 0)
  ));
  return called.length === 1 ? called[0].character_id : null;
}

// The NPC speaking order for one round, deterministic in (conversation id, round number, the player utterance that
// opened the round). The base is a fresh shuffle of the participant ids per round, so round 1 may be [A,B,C] and
// round 2 [C,A,B]. When the opening player utterance calls exactly one participant by name
// (loungeAddressedParticipantId), that participant moves to the front and the other two keep their relative order
// from the shuffle. Round 1 has no opening player utterance (`openingPlayerMessage` must be null); every later round
// must have one. The player always speaks last in a round, after these NPC turns, so the player is not part of this
// order.
export function loungeRoundSpeakerOrder({ conversationId, roundNumber, participants, openingPlayerMessage } = {}) {
  const normalizedConversationId = String(conversationId ?? '').trim();
  if (!normalizedConversationId) throw new Error('lounge round speaker order requires a conversation id');
  const normalizedRoundNumber = positiveInteger(roundNumber, 'lounge round number');
  const normalizedParticipants = normalizeRoundParticipants(participants);
  if (normalizedRoundNumber === 1 && openingPlayerMessage !== null) {
    throw new Error('lounge round speaker order for round 1 must have a null opening player message');
  }
  if (normalizedRoundNumber > 1 && (typeof openingPlayerMessage !== 'string' || !openingPlayerMessage.trim())) {
    throw new Error(`lounge round speaker order for round ${normalizedRoundNumber} requires the opening player message`);
  }
  const ids = normalizedParticipants.map((participant) => participant.character_id);
  const rng = createRng(deriveSeed(stableHash(`lounge-round:${normalizedConversationId}`), normalizedRoundNumber));
  const shuffled = rng.shuffle(ids);
  if (openingPlayerMessage === null) return shuffled;
  const addressedId = loungeAddressedParticipantId({ participants: normalizedParticipants, playerMessage: openingPlayerMessage });
  if (addressedId === null) return shuffled;
  return [addressedId, ...shuffled.filter((id) => id !== addressedId)];
}

export { LOUNGE_PARTICIPANT_COUNT, LOUNGE_MAX_INVITES };
