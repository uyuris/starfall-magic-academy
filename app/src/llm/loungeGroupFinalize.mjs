// 談話室 (lounge) aggregate finalizer: the conversation-end processing for a 3 NPC + 主人公 group talk.
// A 1:1 conversation finalizes one actor (memory/skill/work-record + affinity, plus the field/relationship/MP
// side effects that only make sense for a single dialogue partner). A lounge talk finalizes THREE participants
// off one shared transcript, and deliberately runs a narrower set: per-participant memory/skill/work-record
// generation plus the ±10 affinity judgment, and ONE event-flag judgment for the whole table. Stage flags, event
// participant overrides / completions, money, buddy/enemy, and the MP-reserve line are explicitly NOT part of the
// group policy — a casual dorm-lounge round is not a field visit, a relationship-defining 1:1, or a
// dungeon-companion briefing. The event-flag judgment is table-wide (one LM call regardless of how many sit at the
// table, never one per participant): a flag raised at the table records, as its event_flag_sources owner, the
// seated participant the LM names as having brought the topic up.
//
// The three-piece generation projects the existing single-actor record path per participant, with two group
// adaptations the 1:1 path cannot express: (1) every artifact is participant-scoped — the work-record id is
// `wr_<conversation_id>_<character_id>` and every log is keyed `<conversation_id>_<character_id>` — so three
// projections off one conversation id never collide; (2) the generation prompt presents the shared transcript
// with each line named by its own speaker and names the target participant explicitly, instead of the 1:1
// "every assistant line is the one actor" framing that would misattribute the other two speakers' words.
//
// The whole group finalizes in ONE journaled commit: every answer of the model is generated first with nothing written,
// and then all three participants, the one group finalization marker, the one transcript discard and what the lounge end
// settles land together on the save as it stands. A failure on either side leaves the save as it was.
//
// Generation and application are two phases. The per-participant LLM chain (memory → skill necessity →
// work record → [skill update] → affinity) reads only the shared record and the participant, never the state,
// and the table-wide event-flag judgment reads only the record, the participants, and the candidate flags chosen
// before generation starts — so the three chains plus the judgment are one independent bundle and run side by side
// through `runIndependentBundle` (bundle concurrency bound in `llmConcurrency.mjs`). Only once every item has
// returned are the results applied — validated, written, and threaded through state — strictly in
// `record.participants` order, then the event-flag judgment once, so the final state and every artifact are
// identical to a serial run no matter which item finished first.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { captureSave } from '../server/conversationTurnExclusion.mjs';
import { runIndependentBundle } from './llmConcurrency.mjs';
import { continuityFactsRule, continuityPlainWordingRule } from './lmStudioClient.mjs';
import { resolveDialogueActor } from './dialogueActor.mjs';
import { carrySpeechSamples, speechSamplesPath } from './speechSamples.mjs';
import { validateConversationRecordUpdates } from './validator.mjs';
import { applyCharacterAffinityDelta, parseAffinityDeltaAnswer } from '../affinityState.mjs';
import { runOutsideRoutingReadScope, trackFinalization } from '../routingFinalizeQueue.mjs';
import { discardLoungeGroupRecord, validateLoungeGroupRecord } from './loungeGroupRecord.mjs';
import { applyUnconsumedRoutingConversationPointerToState, LOUNGE_SOURCE_TYPE } from '../routingMetaContext.mjs';
import { loadInventory } from '../economy.mjs';
import { resolveAcademyWeekNumber } from '../graduationEnding.mjs';
import { applyAcceptedEventFlags, loadEventFlags, selectEventFlagJudgmentTargets } from '../eventFlags.mjs';
import {
  normalizeMemoryRecordForSave,
  renderWorkRecordMarkdown,
  appendSkillRecord,
  pruneFilesToLimit,
  mergeDialogueActorFlagsIntoState,
  applyAcceptedFlags,
  writeDialogueActorFlagsFromState
} from './conversationPipeline.mjs';

const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;

function assertConversationId(id) {
  const normalized = String(id ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(normalized)) throw new Error(`lounge conversation id must be a valid conversation id: ${normalized || '(empty)'}`);
  return normalized;
}

function loungeRecordPath(id) {
  return `game_data/logs/lounge/${assertConversationId(id)}.json`;
}

function participantLogKey(conversationId, characterId) {
  return `${conversationId}_${characterId}`;
}

function participantWorkRecordId(conversationId, characterId) {
  return `wr_${conversationId}_${characterId}`;
}

// A lounge talk runs inside the week's action (the lounge is a routing destination), so its records carry that week.
function academyWeekSnapshotFromState(state) {
  return {
    academy_elapsed_weeks_at_start: state.elapsed_weeks,
    academy_week_number: resolveAcademyWeekNumber(state, { context: 'active_action' })
  };
}

// The explicit group finalization policy. Unlike the 1:1 actor-kind policy, a lounge talk runs ONLY the
// per-participant three-piece continuity records, the conversation affinity delta, and one table-wide event-flag
// judgment; stage flags, event participant overrides / completions, money, buddy/enemy relationship judgments, and
// the MP-reserve line are skipped for the whole group. Kept a resolved object (not scattered checks) so the
// executed set is a single, testable fact.
export function resolveLoungeGroupFinalizationPolicy() {
  return {
    source_type: 'lounge',
    participant_count: 3,
    runStageFlagJudgments: false,
    eventFlagJudgment: 'table_once',
    runEventParticipantOverrideJudgments: false,
    runEventCompletionJudgments: false,
    runMoneyJudgment: false,
    runRelationshipJudgments: false,
    runMpReserve: false,
    perParticipant: {
      memory: true,
      skill: true,
      workRecord: true,
      affinity: { mode: 'character', buddyDelta: 0, enemyDelta: 0 }
    }
  };
}

// The shared, speaker-named transcript handed to every generation prompt: each NPC line is「- 話者名: 本文」and
// the player line is「- 主人公: 本文」. This is the multi-speaker presentation that replaces the 1:1
// "role assistant = the one actor" framing — the target participant is named separately in the instruction, so a
// generator never attributes another speaker's words to the target.
function loungeTranscriptText(record) {
  if (record.messages.length === 0) return '- なし';
  return record.messages.map((message) => (message.role === 'assistant'
    ? `- ${message.character_name}: ${message.content}`
    : `- 主人公: ${message.content}`)).join('\n');
}

function loungeParticipantRosterText(record) {
  return record.participants.map((participant) => `- ${participant.character_name} (${participant.character_id})`).join('\n');
}

function loungeContinuitySubjectRule(record, participant) {
  const otherNames = record.participants
    .filter((entry) => entry.character_id !== participant.character_id)
    .map((entry) => entry.character_name)
    .join('・');
  return [
    `対象キャラクター(${participant.character_name})の行動・発言・変容を記載する際は、必ず「${participant.character_name}」を主語として表記し、「AI」「assistant」「キャラクター」などの役割名では書かない。`,
    '主人公の行動・発言を記載する際は「主人公」を主語として使用する。',
    `他の参加者(${otherNames})の発言は文脈としてのみ扱い、対象キャラクターの記録に他人の内面や行動を混同しない。`
  ].join('');
}

function buildLoungeContinuityPrompt({ record, participant, workRecordId, finalInstruction }) {
  return [
    '次の談話(3人のキャラクターと主人公が交わした複数人の会話)だけを根拠に、対象キャラクターの継続記録を1レコード作成する。',
    '各発言は「- 話者名: 本文」の形式で、話者名がそのまま発言者である。話者名が「主人公」の行は主人公の発言。',
    `記録の対象キャラクターは「${participant.character_name}」(${participant.character_id})。この対象キャラクター目線で、対象キャラクター自身の体験・関係性変化として記録する。`,
    '根拠はここに示す談話だけ。談話全文を出力レコードへ転載しない。',
    '',
    JSON.stringify({
      conversation_id: record.id,
      target_character_id: participant.character_id,
      target_character_name: participant.character_name,
      work_record_id: workRecordId,
      location_name: record.location_name,
      visible_situation: record.visible_situation
    }, null, 2),
    '',
    '参加者:',
    loungeParticipantRosterText(record),
    '',
    '談話:',
    loungeTranscriptText(record),
    '',
    finalInstruction
  ].join('\n');
}

function buildLoungeMemoryUpdatePrompt({ record, participant, workRecordId }) {
  return buildLoungeContinuityPrompt({
    record,
    participant,
    workRecordId,
    finalInstruction: `memory_recordの本文だけを平文で出力する。memory_recordの責務は、${participant.character_name}の主人公との関係性変化と、その変化がどの経験・会話から生じたかを残すこと。textは最大5文。可能な限り具体的な情報を盛り込み、誰が何を言った・したか、どの場面や対象から変化が生じたかを省略しすぎない。${continuityFactsRule}${continuityPlainWordingRule}${loungeContinuitySubjectRule(record, participant)}`
  });
}

function buildLoungeSkillNecessityPrompt({ record, participant, workRecordId }) {
  return buildLoungeContinuityPrompt({
    record,
    participant,
    workRecordId,
    finalInstruction: `${participant.character_name}にとってskill_record作成の必要性判定だけを行う。今後の振る舞いに決定的な影響を与える自己変化がこの談話で実際に起きた場合だけtrue、それ以外はfalse。回答はtrueもしくはfalseのみを返す。説明文、理由、補足、JSON、Markdownコードブロックは出力しない。`
  });
}

function buildLoungeSkillUpdatePrompt({ record, participant, workRecordId }) {
  return buildLoungeContinuityPrompt({
    record,
    participant,
    workRecordId,
    finalInstruction: `skill_recordのタイトルと本文を平文で出力する。出力形式は必ず「タイトル: ...」改行「本文: ...」だけにする。責務は、${participant.character_name}自身の変化と、その変化がどの経験・会話から生じたかを残すこと。descriptionは必ず1文。${continuityPlainWordingRule}${loungeContinuitySubjectRule(record, participant)}`
  });
}

function buildLoungeWorkRecordUpdatePrompt({ record, participant, workRecordId }) {
  return buildLoungeContinuityPrompt({
    record,
    participant,
    workRecordId,
    finalInstruction: `work_recordのタイトルと本文を平文で出力する。出力形式は必ず「タイトル: ...」改行「本文: ...」だけにする。work_recordの責務は、この談話で${participant.character_name}を中心に話した中身と起きた出来事を、タイトルと最大20文の本文として残すこと。タイトルは1行。summaryは最大20文。どの話題と出来事も落とさず、誰が何を伝えた・したか、どの場面・対象・判断・変化があったかを具体的に記述する。${continuityFactsRule}${continuityPlainWordingRule}${loungeContinuitySubjectRule(record, participant)}`
  });
}

function buildLoungeAffinityDeltaPrompt({ record, participant, workRecordId }) {
  return [
    '次の談話(3人のキャラクターと主人公が交わした複数人の会話)だけを根拠に、対象キャラクターの主人公への好感度の変化量を判定する。',
    '各発言は「- 話者名: 本文」の形式で、話者名がそのまま発言者である。話者名が「主人公」の行は主人公の発言。',
    `対象キャラクターは「${participant.character_name}」(${participant.character_id})。この対象キャラクターから見た主人公への好感度の変化量だけを判定する。`,
    '',
    JSON.stringify({
      conversation_id: record.id,
      target_character_id: participant.character_id,
      target_character_name: participant.character_name,
      work_record_id: workRecordId
    }, null, 2),
    '',
    '参加者:',
    loungeParticipantRosterText(record),
    '',
    '談話:',
    loungeTranscriptText(record),
    '',
    '好感度の変化量を判定する基準: +10=距離が決定的に縮まる出来事があった／+5=心に残る良い会話／+1〜3=感じの良い会話／0=特筆なし／−1〜3=引っかかり／−5=明確な不快／−10=決定的な失望・裏切り',
    '回答は−10〜+10 の整数のみを出力する。説明・単位・JSON・Markdown・ラベル禁止。'
  ].join('\n');
}

// Table-wide event-flag judgment targets: the 1:1 selection (prerequisites met, not auto-ready, judged at
// conversation end, not yet raised), narrowed so an event whose counterpart is fixed (`interaction.character_id`)
// stays only when that student sits at this table — a table without them cannot raise their event.
function selectLoungeEventFlagJudgmentTargets({ flags, state, inventory, record }) {
  const participantIds = new Set(record.participants.map((participant) => participant.character_id));
  return selectEventFlagJudgmentTargets({ flags, state, inventory, conversation: { id: record.id } })
    .filter((flag) => !Object.hasOwn(flag.interaction ?? {}, 'character_id') || participantIds.has(flag.interaction.character_id));
}

function loungeEventFlagCandidateText(candidateFlags) {
  return candidateFlags.map((flag) => [
    `- flag_id: ${flag.id}`,
    `  条件: ${flag.condition}`,
    `  質問: ${flag.question}`
  ].join('\n')).join('\n');
}

// The one event-flag judgment prompt for the whole table: the 1:1 event-flag question per candidate flag, judged
// against the shared speaker-named transcript (the full transcript — every seated participant's words count,
// including what an exited participant said before leaving), with each raised flag naming the participant who
// brought the topic up out of the seated three.
export function buildLoungeEventFlagJudgmentPrompt({ record, candidateFlags }) {
  return [
    '次の談話(3人のキャラクターと主人公が交わした複数人の会話)だけを根拠に、会話終了後のイベントフラグ判定を行う。',
    'これはイベントフラグ判定であり、memory_record、skill_record、work_recordは出力しない。',
    '各発言は「- 話者名: 本文」の形式で、話者名がそのまま発言者である。話者名が「主人公」の行は主人公の発言。',
    '根拠はここに示す談話だけ。',
    '',
    JSON.stringify({
      conversation_id: record.id,
      location_name: record.location_name,
      visible_situation: record.visible_situation
    }, null, 2),
    '',
    '参加者:',
    loungeParticipantRosterText(record),
    '',
    '談話:',
    loungeTranscriptText(record),
    '',
    '判定するイベントフラグ:',
    loungeEventFlagCandidateText(candidateFlags),
    '',
    '各イベントフラグの質問を談話に照らし、談話内で具体的に条件を満たしたものだけを成立とする。会話が行われた舞台は問わないが、曖昧な連想やこれから確認するだけの話は成立に含めない。',
    '質問が名指す物事そのものが談話の中で話題になった場合だけ成立とし、性質・見た目・働きが似た別の物事は質問の物事として含めない。',
    '質問が名指す物事の名が舞台や場所の情報にだけ現れる場合も成立に含めない。',
    '回答はflag_resultsという配列だけを持つJSONで返す。成立したイベントフラグだけを1件ずつ入れ、各要素にはflag_idとsource_character_idだけを書く。成立したものが1件も無ければ {"flag_results":[]} を返す。',
    'source_character_idには、その話題を出した参加者のidを、上の参加者の括弧内のidから1つ選んで書く。主人公が話題を出した場合は、その発言に最も深く応じた参加者のidを書く。',
    '1つのflag_idは配列に1回だけ入れる。同じイベントフラグに複数の参加者が関わっていても要素を分けず、最も深く関わった1人だけをsource_character_idに書く。',
    'Markdownコードブロック、説明、補足は出力しない。'
  ].join('\n');
}

function plainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}

const LOUNGE_EVENT_FLAG_RESULT_KEYS = ['flag_id', 'source_character_id'];

// Strict shape of the judgment response: `flag_results` lists the raised flags only, one entry per flag, each with
// exactly a flag id and the participant it is attributed to. A broken shape (not an object, no flag_results array, an
// entry that is not an object, a key outside the two, a value that is not a non-empty string, a repeated flag id)
// throws, failing the whole finalization so nothing is written. A well-formed entry naming a non-candidate flag or
// someone outside the table is NOT a shape break — it is rejected at application.
function parseLoungeEventFlagJudgmentResponse(raw) {
  const response = plainObject(raw, 'lounge event flag judgment response');
  if (!Array.isArray(response.flag_results)) throw new Error('lounge event flag judgment response flag_results must be an array');
  const seen = new Set();
  return response.flag_results.map((entry, index) => {
    const label = `lounge event flag judgment response flag_results[${index}]`;
    const result = plainObject(entry, label);
    for (const key of Object.keys(result)) {
      if (!LOUNGE_EVENT_FLAG_RESULT_KEYS.includes(key)) throw new Error(`${label} has an unknown field ${key}`);
    }
    for (const key of LOUNGE_EVENT_FLAG_RESULT_KEYS) {
      if (typeof result[key] !== 'string' || !result[key].trim()) throw new Error(`${label}.${key} must be a non-empty string`);
    }
    if (seen.has(result.flag_id)) throw new Error(`lounge event flag judgment response repeats flag_id: ${result.flag_id}`);
    seen.add(result.flag_id);
    return { flag_id: result.flag_id, source_character_id: result.source_character_id };
  });
}

// Generation of the table-wide judgment: one LM call over the record and the candidates (none when nothing is a
// candidate). Reads neither state nor storage, so it runs in the same independent bundle as the participant chains.
async function generateLoungeEventFlagJudgment({ record, candidateFlags, now, provider }) {
  if (candidateFlags.length === 0) return { flag_results: [] };
  const prompt = buildLoungeEventFlagJudgmentPrompt({ record, candidateFlags });
  const raw = await provider({ prompt, record, candidateFlags, now });
  return { flag_results: parseLoungeEventFlagJudgmentResponse(raw) };
}

// Application of the table-wide judgment, once, after every participant: a returned candidate flag whose source is one
// of the seated three is accepted with that participant as its event_flag_sources owner; a non-candidate flag id or an
// outside source is rejected (with its reason) and not written. A candidate the answer does not return was not raised:
// it stays readable from `candidate_flags`, not from `rejected`. The log is keyed by the group conversation id.
async function applyLoungeEventFlagJudgment({ storage, record, state, candidateFlags, generated, now }) {
  const participantIds = new Set(record.participants.map((participant) => participant.character_id));
  const candidateIds = new Set(candidateFlags.map((flag) => flag.id));
  const accepted = [];
  const rejected = [];
  for (const result of generated.flag_results) {
    if (!candidateIds.has(result.flag_id)) {
      rejected.push({ ...result, reason: 'not a candidate because prerequisites were missing, the flag is already raised, or its fixed counterpart is not seated at this table' });
      continue;
    }
    if (!participantIds.has(result.source_character_id)) {
      rejected.push({ ...result, reason: `source_character_id is not a seated participant: ${result.source_character_id}` });
      continue;
    }
    accepted.push({ flag_id: result.flag_id, character_id: result.source_character_id, conversation_id: record.id, achieved_at: now });
  }
  const judgment = {
    conversation_id: record.id,
    judged_at: now,
    candidate_flags: candidateFlags,
    raw_result: { flag_results: generated.flag_results },
    accepted,
    rejected
  };
  await storage.writeJson(`game_data/logs/event_flag_judgments/${record.id}.json`, judgment);
  return { judgment, state: applyAcceptedEventFlags(state, judgment) };
}

async function readLoungeRecordForFinalize({ storage, conversationId }) {
  const raw = await storage.readJsonIfExists(loungeRecordPath(conversationId));
  if (raw == null) throw new Error(`lounge group record not found: ${conversationId}`);
  return validateLoungeGroupRecord(raw);
}

async function writeMarkdownRecord({ storage, root, relativePath, markdown }) {
  const fullPath = storage.resolveWritePath(relativePath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, markdown, 'utf8');
}

function assertProvider(provider, name) {
  if (typeof provider !== 'function') throw new Error(`${name} is required`);
}

// Phase 1 (generation) for one participant: runs the participant's LLM chain through the injected provider
// seams — memory → skill necessity → work record → [skill update when necessary] → affinity delta, serial inside
// the chain because the skill update depends on the necessity answer. Reads only the (projected) record and the
// participant; touches neither state nor storage, which is what makes the three chains independent of each other.
async function generateLoungeParticipantRecords({ record, participant, now, providers }) {
  const conversationId = record.id;
  const workRecordId = participantWorkRecordId(conversationId, participant.character_id);

  const memoryPrompt = buildLoungeMemoryUpdatePrompt({ record, participant, workRecordId });
  const skillNecessityPrompt = buildLoungeSkillNecessityPrompt({ record, participant, workRecordId });
  const workRecordPrompt = buildLoungeWorkRecordUpdatePrompt({ record, participant, workRecordId });
  const affinityPrompt = buildLoungeAffinityDeltaPrompt({ record, participant, workRecordId });

  const memoryUpdate = await providers.memoryUpdateProvider({ prompt: memoryPrompt, record, participant, workRecordId, now });
  const skillNecessity = await providers.skillNecessityProvider({ prompt: skillNecessityPrompt, record, participant, workRecordId, now });
  const workRecordUpdate = await providers.workRecordProvider({ prompt: workRecordPrompt, record, participant, workRecordId, now });

  const normalizedSkillNecessity = {
    necessary: skillNecessity?.necessary === true ? true : skillNecessity?.necessary === false ? false : null,
    raw_answer: String(skillNecessity?.raw_answer ?? '').trim(),
    source_conversation_id: conversationId,
    work_record_id: workRecordId
  };
  const skillUpdate = normalizedSkillNecessity.necessary === true
    ? await providers.skillUpdateProvider({ prompt: buildLoungeSkillUpdatePrompt({ record, participant, workRecordId }), record, participant, workRecordId, now })
    : {
      skipped: true,
      reason: normalizedSkillNecessity.necessary === false ? 'no_decisive_behavior_change' : 'invalid_skill_necessity_answer',
      raw_answer: normalizedSkillNecessity.raw_answer,
      source_conversation_id: conversationId,
      work_record_id: workRecordId
    };

  const rawAffinityDelta = await providers.affinityDeltaProvider({ prompt: affinityPrompt, record, participant, workRecordId, now });

  return { workRecordId, memoryUpdate, skillUpdate, workRecordUpdate, rawAffinityDelta, affinityPrompt };
}

// Phase 2 (application) for one participant on the save: validates the generated records through
// the shared single-actor validator, writes the participant-scoped logs and accepted records, applies the accepted
// work-record flags to that participant's actor flags, and applies the conversation affinity delta (idempotent per
// conversation id inside the participant's own affinity file). Returns the state carrying this participant's
// accepted flags, threaded into the next participant in `record.participants` order.
async function applyLoungeParticipantRecords({ storage, root, record, participant, state, now, weekSnapshot, generated }) {
  const conversationId = record.id;
  const { workRecordId, memoryUpdate, skillUpdate, workRecordUpdate, rawAffinityDelta, affinityPrompt } = generated;
  const logKey = participantLogKey(conversationId, participant.character_id);
  const actor = resolveDialogueActor(participant.character_id);

  // Load the participant's persisted flags into state so the validator resolves the actor and knowledge-flag
  // candidates against real flags (mirrors the 1:1 finalizer's actor-flag merge).
  const actorFlagsFile = await storage.readJsonIfExists(`${actor.basePath}/flags.json`);
  mergeDialogueActorFlagsIntoState({ state, actor, flagsFile: actorFlagsFile });

  const conversationProjection = { id: conversationId, character_id: participant.character_id, character_name: participant.character_name };
  // The target participant owns every record: force character_id to the participant so a generator can never
  // misattribute a record to another speaker (the validator resolves memory/skill against this id).
  const memoryRecord = { ...normalizeMemoryRecordForSave({ memoryUpdate, conversation: conversationProjection, workRecordId }), character_id: participant.character_id };
  const skillRecord = skillUpdate.skipped
    ? null
    : { ...(skillUpdate.skill_record ?? skillUpdate), character_id: participant.character_id, visibility: 'character_known', source_conversation_id: conversationId, work_record_id: workRecordId };
  const workRecordDraft = {
    ...(workRecordUpdate.work_record ?? workRecordUpdate),
    id: workRecordId,
    character_id: participant.character_id,
    source_conversation_id: conversationId,
    work_record_id: workRecordId,
    academy_week_number: weekSnapshot.academy_week_number,
    academy_elapsed_weeks_at_start: weekSnapshot.academy_elapsed_weeks_at_start
  };

  const validator = validateConversationRecordUpdates({
    sourceType: 'dialogue',
    state,
    memoryRecord,
    skillRecord,
    workRecordDraft,
    flagUpdateCandidates: workRecordDraft.flag_update_candidates ?? workRecordUpdate.flag_update_candidates ?? []
  });

  await storage.writeJson(`game_data/logs/memory_updates/${logKey}.json`, memoryUpdate);
  await storage.writeJson(`game_data/logs/skill_updates/${logKey}.json`, skillUpdate);
  await storage.writeJson(`game_data/logs/work_record_updates/${logKey}.json`, workRecordUpdate);
  await storage.writeJson(`game_data/logs/validator/${logKey}.json`, validator);

  const acceptedMemory = validator.accepted_memory[0] ?? null;
  const acceptedSkill = validator.accepted_skills[0] ?? null;
  if (acceptedMemory) {
    const memoryActor = resolveDialogueActor(acceptedMemory.character_id);
    await storage.writeJson(`${memoryActor.basePath}/memory/${acceptedMemory.id}.json`, acceptedMemory);
    await pruneFilesToLimit(root, `${memoryActor.basePath}/memory`, '.json');
  }
  if (acceptedSkill) await appendSkillRecord({ root, characterId: acceptedSkill.character_id, skillRecord: acceptedSkill });
  if (validator.accepted_work_record) {
    const markdown = renderWorkRecordMarkdown({ id: workRecordId, draft: validator.accepted_work_record });
    await writeMarkdownRecord({ storage, root, relativePath: `${actor.basePath}/work_records/${workRecordId}.md`, markdown });
    await pruneFilesToLimit(root, `${actor.basePath}/work_records`, '.md');
  }

  const nextState = applyAcceptedFlags(state, validator);
  await writeDialogueActorFlagsFromState({ root, state: nextState, actorId: participant.character_id });

  const conversationDelta = parseAffinityDeltaAnswer(rawAffinityDelta);
  const affinityUpdatePath = `game_data/logs/affinity_updates/${logKey}.json`;
  const appliedAffinity = await applyCharacterAffinityDelta({
    root,
    characterId: participant.character_id,
    conversationId,
    conversationDelta,
    buddyDelta: 0,
    enemyDelta: 0
  });
  const priorAffinityUpdate = appliedAffinity.already_applied ? await storage.readJsonIfExists(affinityUpdatePath) : null;
  const affinityUpdate = {
    conversation_id: conversationId,
    work_record_id: workRecordId,
    character_id: participant.character_id,
    character_name: participant.character_name,
    raw_answer: String(rawAffinityDelta ?? '').trim(),
    conversation_delta: priorAffinityUpdate?.conversation_delta ?? appliedAffinity.conversation_delta,
    buddy_delta: 0,
    enemy_delta: 0,
    total_delta: priorAffinityUpdate?.total_delta ?? appliedAffinity.total_delta,
    before_affinity: priorAffinityUpdate?.before_affinity ?? appliedAffinity.before_affinity,
    after_affinity: priorAffinityUpdate?.after_affinity ?? appliedAffinity.after_affinity,
    already_applied: appliedAffinity.already_applied === true,
    prompt: affinityPrompt,
    updated_at: now
  };
  await storage.writeJson(affinityUpdatePath, affinityUpdate);

  return {
    state: nextState,
    participant_id: participant.character_id,
    work_record_id: workRecordId,
    memory_update: memoryUpdate,
    skill_update: skillUpdate,
    work_record_update: workRecordUpdate,
    validator,
    affinity_update: affinityUpdate
  };
}

// Finalizes a lounge group conversation: all three seated participants off the shared transcript, and the one table-wide
// event-flag judgment. The model answers everything first, and one journaled commit applies the answers to the save as it
// stands then, so what the player changed meanwhile stays. A missing record, an already-present finalization marker
// (re-finalization), any participant failure, or a broken judgment response shape throws with the save as it was; the
// injected provider seams are the LM boundary. `settlement` ({ undo, run }) is what the lounge end settles in the same
// commit: `run` gets the applied state and record, and `undo` names what it writes beyond the state.
export async function finalizeLoungeGroupConversation(args) {
  return await runOutsideRoutingReadScope(() => trackFinalization(() => finalizeLoungeGroupOnSave(args)));
}

async function assertLoungeNotFinalized({ storage, conversationId }) {
  const existingMarker = await storage.readJsonIfExists(`game_data/logs/finalization/${conversationId}.json`);
  if (existingMarker) throw new Error(`lounge conversation already finalized: ${conversationId}`);
}

async function finalizeLoungeGroupOnSave({
  root,
  conversationId,
  now = new Date().toISOString(),
  settlement,
  memoryUpdateProvider,
  skillNecessityProvider,
  skillUpdateProvider,
  workRecordProvider,
  affinityDeltaProvider,
  eventFlagJudgmentProvider
}) {
  if (!root) throw new Error('root is required');
  const normalizedConversationId = assertConversationId(conversationId);
  assertProvider(memoryUpdateProvider, 'memoryUpdateProvider');
  assertProvider(skillNecessityProvider, 'skillNecessityProvider');
  assertProvider(skillUpdateProvider, 'skillUpdateProvider');
  assertProvider(workRecordProvider, 'workRecordProvider');
  assertProvider(affinityDeltaProvider, 'affinityDeltaProvider');
  assertProvider(eventFlagJudgmentProvider, 'eventFlagJudgmentProvider');
  const providers = { memoryUpdateProvider, skillNecessityProvider, skillUpdateProvider, workRecordProvider, affinityDeltaProvider };

  const save = captureSave({ root });
  const { storage } = save;
  await assertLoungeNotFinalized({ storage, conversationId: normalizedConversationId });
  const record = await readLoungeRecordForFinalize({ storage, conversationId: normalizedConversationId });

  // v2 participant-scoped transcript projection: each participant's three-piece + affinity generation only sees
  // the transcript slice the participant was present for. active → the full transcript; exited → messages
  // truncated at the participant's own `exited_after_message_count` boundary (which includes their departure
  // utterance). The participant lifecycle entry MUST exist — its absence is a schema-shape bug in a validated
  // record and throws rather than silently defaulting to the full transcript. Every projection is resolved
  // before any generation starts, so a malformed record fails before a single LM request is spent.
  const projections = record.participants.map((participant) => {
    const lifecycleEntry = record.participant_lifecycle.find((entry) => entry.character_id === participant.character_id);
    if (!lifecycleEntry) {
      throw new Error(`lounge finalization: participant_lifecycle entry missing for ${participant.character_id}`);
    }
    const projectedMessages = lifecycleEntry.status === 'exited'
      ? record.messages.slice(0, lifecycleEntry.exited_after_message_count)
      : record.messages;
    return { participant, record: { ...record, messages: projectedMessages } };
  });

  // The table-wide event-flag candidates are chosen from the state and inventory at finalization start, before any
  // generation — the judgment itself then reads only the record, the participants, and these candidates.
  const eventFlagDefinitions = await loadEventFlags({ root });
  const selectEventFlagCandidates = async () => selectLoungeEventFlagJudgmentTargets({
    flags: eventFlagDefinitions.flags,
    state: await storage.readJson('game_data/runtime_state.json'),
    inventory: await loadInventory({ root }),
    record
  });
  const askedCandidates = await selectEventFlagCandidates();

  // Phase 1: the three participant chains and the table-wide event-flag judgment are independent of each other
  // and of state, so they run as one bundle. The results come back in item order (participants, then the
  // judgment); any failure — a chain or a broken judgment shape — rejects the whole finalization before anything
  // is written.
  const bundleItems = [
    ...projections.map((projection) => ({ kind: 'participant', projection })),
    { kind: 'event_flags' }
  ];
  const generatedItems = await runIndependentBundle(bundleItems, {
    run: (item) => (item.kind === 'participant'
      ? generateLoungeParticipantRecords({ record: item.projection.record, participant: item.projection.participant, now, providers })
      : generateLoungeEventFlagJudgment({ record, candidateFlags: askedCandidates, now, provider: eventFlagJudgmentProvider }))
  });
  const generated = generatedItems.slice(0, projections.length);
  const generatedEventFlagJudgment = generatedItems[projections.length];

  // Phase 2, in the save section. Of the flags the model was asked about, only those still candidates on the save as it
  // stands now can be raised.
  const askedFlagIds = new Set(askedCandidates.map((flag) => flag.id));
  return await save.commit(async () => {
    await assertLoungeNotFinalized({ storage, conversationId: normalizedConversationId });
    const candidateFlags = (await selectEventFlagCandidates()).filter((flag) => askedFlagIds.has(flag.id));
    return await applyLoungeGroupFinalization({ root, storage, record, projections, generated, generatedEventFlagJudgment, candidateFlags, now, settlement });
  }, {
    undo: [...loungeFinalizationFiles(record), ...settlement.undo],
    journal: normalizedConversationId
  });
}

// Every path applyLoungeGroupFinalization writes, but for the settlement's own.
function loungeFinalizationFiles(record) {
  return [
    'game_data/runtime_state.json',
    loungeRecordPath(record.id),
    `game_data/logs/event_flag_judgments/${record.id}.json`,
    `game_data/logs/finalization/${record.id}.json`,
    ...record.participants.flatMap(({ character_id: characterId }) => {
      const { basePath } = resolveDialogueActor(characterId);
      return [
        ...['memory_updates', 'skill_updates', 'work_record_updates', 'validator', 'affinity_updates'].map((dir) => `game_data/logs/${dir}/${participantLogKey(record.id, characterId)}.json`),
        ...['flags.json', 'skills.json', 'affinity.json', 'memory', 'work_records'].map((leaf) => `${basePath}/${leaf}`),
        speechSamplesPath(characterId)
      ];
    })
  ];
}

// Applies the generated answers strictly in participants order, threading the accepted flags through state exactly as a
// serial run would, so completion order of the chains never reaches the persisted result.
async function applyLoungeGroupFinalization({ root, storage, record, projections, generated, generatedEventFlagJudgment, candidateFlags, now, settlement }) {
  const policy = resolveLoungeGroupFinalizationPolicy();
  let state = await storage.readJson('game_data/runtime_state.json');
  const weekSnapshot = academyWeekSnapshotFromState(state);
  const participantResults = [];
  for (let index = 0; index < projections.length; index += 1) {
    const { participant, record: projectedRecord } = projections[index];
    const result = await applyLoungeParticipantRecords({ storage, root, record: projectedRecord, participant, state, now, weekSnapshot, generated: generated[index] });
    state = result.state;
    participantResults.push(result);
  }

  // The table-wide event-flag judgment applies once, after every participant, against the threaded state.
  const eventFlagResult = await applyLoungeEventFlagJudgment({
    storage,
    record,
    state,
    candidateFlags,
    generated: generatedEventFlagJudgment,
    now
  });

  // The unconsumed routing-conversation pointer lands in the SAME commit as the group marker + per-participant
  // validators it points to.
  const nextState = applyUnconsumedRoutingConversationPointerToState({
    state: eventFlagResult.state,
    conversation: { id: record.id, source_type: LOUNGE_SOURCE_TYPE },
    participants: record.participants.map((participant) => ({
      character_id: participant.character_id,
      character_name: participant.character_name
    })),
    terminalSignalAt: now
  });
  await storage.writeJson('game_data/runtime_state.json', nextState);

  // One group finalization marker for the whole talk (never one per participant): the per-participant validator
  // logs are keyed `<conversation_id>_<character_id>`, so this marker is the single group-level record that the
  // talk was finalized, carrying each participant's work-record id.
  const finalizationMarker = {
    conversation_id: record.id,
    source_type: policy.source_type,
    finalized_at: now,
    participants: participantResults.map((result) => ({ character_id: result.participant_id, work_record_id: result.work_record_id }))
  };
  await storage.writeJson(`game_data/logs/finalization/${record.id}.json`, finalizationMarker);

  // Each participant keeps their own lines only.
  for (const { character_id: characterId } of record.participants) {
    await carrySpeechSamples({
      storage,
      actorId: characterId,
      utterances: record.messages.filter((message) => message.character_id === characterId).map((message) => message.content)
    });
  }

  // One transcript discard for the whole talk: the shared transcript is the finalization input, so it is dropped
  // exactly once after all three participants have consumed it. `discardLoungeGroupRecord` resets messages,
  // participant_lifecycle, and cursor together so the persisted empty-transcript record remains valid under
  // `validateLoungeGroupRecord` regardless of how many rounds elapsed or who exited mid-conversation.
  const discardedRecord = discardLoungeGroupRecord(record);
  await storage.writeJson(loungeRecordPath(record.id), discardedRecord);
  await settlement.run({ state: nextState, record: discardedRecord });

  return {
    conversation_id: record.id,
    policy,
    participants: participantResults,
    event_flags: eventFlagResult.judgment,
    finalization_marker: finalizationMarker,
    record: discardedRecord,
    state: nextState
  };
}
