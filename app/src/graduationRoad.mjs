// 卒業の星路の材料: 一年に出会った人（星路に並ぶ星）と、卒業の相手の最後の一言。どちらも保存の記録から読むだけで、LM は呼ばない。
// 応えるのは卒業の会話が進行中の間だけなので、frontend は会話を終了する前にこれを読む。
//
// 人と星:
// - 表示候補は、終了した会話が一つでもある人（affinity.json の finalizedConversationIds が空でない人。贈り物だけの会話は計上しない）と、卒業の相手。
// - 錬成室の子は、卒業の相手が錬成室の子のときに、学園の人と同じ条件で並ぶ（終了した会話のある現役の子と、相手の子）。お別れした子は並ばない。
// - 関わりの深い順（好感度 → 会話の数 → 早く出会った順）に GRADUATION_ROAD_LIMIT 人まで選んで表示する。案内人と卒業の相手は必ず含める。
// - 星路に並ぶのは出会った順（その人の終了した会話のいちばん早い週。同じ週なら案内人が先）。終了した会話の無い相手は卒業の会話の週。
// - 星の明るさは、表示する人の好感度の最低〜最高を GRADUATION_ROAD_DIMMEST〜1.0 へ線形に写す（全員同じなら全員 1.0）。
// - 寄り添う星はバディーの成立（buddy_updates の established）とスキルの登録（skills.json の self_change）の数。
// - 終了した会話の記録は、二人の会話が logs/conversations、談話室の会話が logs/lounge にある。どちらにも無ければ 500。
// 最後の一言と相手の顔: graduationLastWords の readGraduationLastWords。仕草だけの一言は空の列になる（相手は言葉の無いまま星路に立つ）。壊れた記録と、言い終わりの表情の無い通常の返事は 500。
// 栞の一言: 星路の人と卒業の相手それぞれに、そのスロットの栞（quote_bookmarks.json）から一枚（いちばん新しい週、同じ週なら後に挟んだもの）を添える。栞が無ければ null。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createStorageApi } from './storage.mjs';
import { characterAffinityPath, finalizedConversationIds, normalizeCharacterAffinityFile } from './affinitySchema.mjs';
import { faceUrlWithExpression, readGraduationLastWords } from './graduationLastWords.mjs';
import { QUOTE_BOOKMARKS_PATH, normalizeQuoteBookmarks, selectLatestQuoteBookmarkForCharacter } from './quoteBookmarks.mjs';
import { publicCanonicalFaceUrl, selectableCharacterDisplaySummary } from './characterCatalog.mjs';
import { isHomunculusIdFormat } from './companionRoster.mjs';
import { homunculusAffinityPath, normalizeHomunculusAffinityFile } from './homunculusAffinity.mjs';
import { loadHomunculiSurface } from './homunculusSurface.mjs';
import { ROUTING_PERSONA_CHARACTER_ID, routingPersonaDisplayName } from './routingPersona.mjs';
import { routingPersonaVisualSetId } from './routingPersonaVisual.mjs';

export const GRADUATION_ROAD_LIMIT = 10;
export const GRADUATION_ROAD_DIMMEST = 0.35;
const GRADUATION_EVENT_FLAG_ID = 'event.graduation_ending.ready';
const CHARACTER_DIR_PATTERN = /^(?:lina|character_\d{3})$/;

function graduationRoadError(message, statusCode = 409) {
  const error = new Error(`graduation road: ${message}`);
  error.statusCode = statusCode;
  error.errorCode = 'GRADUATION_ROAD_UNAVAILABLE';
  return error;
}

// 表示する人を選び、出会った順に並べ、明るさを付ける（純関数）。people: { character_id, first_week, affinity, conversations, companions }
export function arrangeRoadPeople(people, { partnerId }) {
  const ranked = [...people].sort((a, b) => b.affinity - a.affinity || b.conversations - a.conversations || a.first_week - b.first_week
    || a.character_id.localeCompare(b.character_id));
  const fixed = new Set([ROUTING_PERSONA_CHARACTER_ID, partnerId]);
  const lit = ranked.filter((person) => fixed.has(person.character_id));
  if (!lit.some((person) => person.character_id === partnerId)) throw graduationRoadError(`the partner ${partnerId} is not among the people`, 500);
  for (const person of ranked) {
    if (lit.length >= GRADUATION_ROAD_LIMIT) break;
    if (!fixed.has(person.character_id)) lit.push(person);
  }
  const affinities = lit.map((person) => person.affinity);
  const low = Math.min(...affinities);
  const high = Math.max(...affinities);
  const brightness = (affinity) => (high === low ? 1 : GRADUATION_ROAD_DIMMEST + (1 - GRADUATION_ROAD_DIMMEST) * (affinity - low) / (high - low));
  return lit
    .map((person) => ({ ...person, brightness: Math.round(brightness(person.affinity) * 1000) / 1000 }))
    .sort((a, b) => a.first_week - b.first_week
      || (a.character_id === ROUTING_PERSONA_CHARACTER_ID ? -1 : b.character_id === ROUTING_PERSONA_CHARACTER_ID ? 1 : 0)
      || a.character_id.localeCompare(b.character_id));
}

function conversationWeek(conversation, conversationId) {
  const week = conversation?.academy_week_number;
  if (!Number.isInteger(week)) throw graduationRoadError(`conversation ${conversationId} has no academy_week_number`, 500);
  return week;
}

// 終了した会話の週。談話室の会話の week は、二人の会話の academy_week_number と同じ学園の週。
async function finalizedConversationWeek({ root, readJsonIfExists, conversationId }) {
  const conversation = await readJsonIfExists(root, `game_data/logs/conversations/${conversationId}.json`);
  if (conversation !== null) return conversationWeek(conversation, conversationId);
  const lounge = await readJsonIfExists(root, `game_data/logs/lounge/${conversationId}.json`);
  if (lounge === null) throw graduationRoadError(`the record of conversation ${conversationId} is missing`, 500);
  if (!Number.isInteger(lounge.week)) throw graduationRoadError(`lounge conversation ${conversationId} has no week`, 500);
  return lounge.week;
}

async function listCharacterIds(root) {
  const entries = await fs.readdir(path.join(createStorageApi({ root }).paths.mutableRoot, 'characters'), { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && CHARACTER_DIR_PATTERN.test(entry.name)).map((entry) => entry.name).sort();
}

// 人の好感度の file。錬成室の子は homunculi の下に、子の好感度の形で在る。
async function readPersonAffinity({ root, readJsonIfExists, characterId }) {
  if (isHomunculusIdFormat(characterId)) {
    return normalizeHomunculusAffinityFile(await readJsonIfExists(root, homunculusAffinityPath(characterId)), characterId);
  }
  return normalizeCharacterAffinityFile(await readJsonIfExists(root, characterAffinityPath(characterId)), characterId);
}

// 会話の無い人（相手でない）は好感度の file だけを読んで外す（null）。
async function readPersonRecord({ root, readJsonIfExists, characterId, partnerId }) {
  const affinity = await readPersonAffinity({ root, readJsonIfExists, characterId });
  const finalized = finalizedConversationIds(affinity);
  if (finalized.length === 0 && characterId !== partnerId) return null;
  const weeks = [];
  let companions = 0;
  for (const conversationId of finalized) {
    weeks.push(await finalizedConversationWeek({ root, readJsonIfExists, conversationId }));
    const buddy = await readJsonIfExists(root, `game_data/logs/buddy_updates/${conversationId}.json`);
    if (buddy?.established === true) companions += 1;
  }
  const collection = isHomunculusIdFormat(characterId) ? 'homunculi' : 'characters';
  const skillsFile = await readJsonIfExists(root, `game_data/${collection}/${characterId}/skills.json`);
  companions += (skillsFile?.skills ?? []).filter((skill) => skill.type === 'self_change').length;
  return {
    character_id: characterId,
    affinity: affinity.affinity,
    conversations: finalized.length,
    first_week: weeks.length ? Math.min(...weeks) : null,
    companions
  };
}

async function displayFor({ root, authoringRoot, characterId, personaVariant, expression, children }) {
  if (isHomunculusIdFormat(characterId)) {
    const child = children.find((entry) => entry.homunculus_id === characterId);
    if (!child) throw graduationRoadError(`the partner ${characterId} is not active in the atelier`, 500);
    return { name: child.display_name, face_url: publicCanonicalFaceUrl(child.face_id, expression) };
  }
  if (characterId === ROUTING_PERSONA_CHARACTER_ID) {
    return { name: routingPersonaDisplayName(personaVariant), face_url: publicCanonicalFaceUrl(routingPersonaVisualSetId(personaVariant), expression) };
  }
  // 学園の人の顔は、目録の neutral の顔（publicCanonicalFaceUrl の形）の表情を差し替えて引く。その形でない顔は落とす。
  const summary = await selectableCharacterDisplaySummary({ root, authoringRoot, characterId });
  const faceUrl = faceUrlWithExpression(summary.face_url, expression);
  if (faceUrl === null) throw graduationRoadError(`the face of ${characterId} is not a canonical neutral face: ${summary.face_url}`, 500);
  return { name: summary.display_name, face_url: faceUrl };
}

function bookmarkedLine(bookmarks, characterId) {
  const bookmark = selectLatestQuoteBookmarkForCharacter(bookmarks, characterId);
  return bookmark ? { text: bookmark.text, week: bookmark.week, location_name: bookmark.location_name } : null;
}

// GET /api/graduation/road の中身。卒業の会話が進行中（終了前）でなければ 409。
export async function readGraduationRoad({ root, authoringRoot, readJson, readJsonIfExists, personaVariant }) {
  if (!root || !authoringRoot) throw new Error('graduation road: root and authoringRoot are required');
  const state = await readJson(root, 'game_data/runtime_state.json');
  if (state.pending_interaction_context?.event_flag_id !== GRADUATION_EVENT_FLAG_ID) {
    throw graduationRoadError('no graduation conversation is in progress');
  }
  const conversationId = state.last_conversation_id;
  if (typeof conversationId !== 'string' || conversationId === '') throw graduationRoadError('the graduation conversation id is missing');
  const conversation = await readJson(root, `game_data/logs/conversations/${conversationId}.json`);
  if (conversation.discarded_after_work_record_id) throw graduationRoadError('the graduation conversation is already finalized');
  const partnerId = conversation.character_id;
  const lastWords = await readGraduationLastWords({ root, conversation, brokenRecord: (message) => graduationRoadError(message, 500) });
  if (lastWords === null) throw graduationRoadError('the graduation conversation has no reply yet');
  if (lastWords.expression === null) throw graduationRoadError('the last line carries no expression', 500);
  const graduationWeek = conversationWeek(conversation, conversationId);

  const records = [];
  const children = isHomunculusIdFormat(partnerId) ? (await loadHomunculiSurface({ root })).active : [];
  for (const characterId of [...await listCharacterIds(root), ...children.map((child) => child.homunculus_id)]) {
    const record = await readPersonRecord({ root, readJsonIfExists, characterId, partnerId });
    if (record) records.push({ ...record, first_week: record.first_week ?? graduationWeek });
  }
  if (!records.some((record) => record.character_id === ROUTING_PERSONA_CHARACTER_ID)) {
    throw graduationRoadError('the guide has no finalized conversation in this save', 500);
  }
  const lit = arrangeRoadPeople(records, { partnerId });
  const storedBookmarks = await readJsonIfExists(root, QUOTE_BOOKMARKS_PATH);
  const bookmarks = storedBookmarks === null ? [] : normalizeQuoteBookmarks(storedBookmarks);
  const people = [];
  for (const person of lit) {
    const display = await displayFor({ root, authoringRoot, characterId: person.character_id, personaVariant, expression: 'neutral', children });
    people.push({
      character_id: person.character_id,
      name: display.name,
      face_url: display.face_url,
      first_week: person.first_week,
      affinity: person.affinity,
      brightness: person.brightness,
      companions: person.companions,
      bookmarked_line: bookmarkedLine(bookmarks, person.character_id)
    });
  }
  const partnerDisplay = await displayFor({ root, authoringRoot, characterId: partnerId, personaVariant, expression: lastWords.expression, children });
  return {
    conversation_id: conversationId,
    partner: {
      character_id: partnerId,
      name: partnerDisplay.name,
      face_url: partnerDisplay.face_url,
      line: lastWords.speech,
      bookmarked_line: bookmarkedLine(bookmarks, partnerId)
    },
    people
  };
}
