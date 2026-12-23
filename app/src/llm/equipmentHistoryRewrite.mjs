// Equipment history rewrite: the model rewrites a one-off piece's flavor so that it tells of the milestones the
// piece has crossed, and the only place the equipment surface talks to the language model about them.
//
// A milestone is recorded on the piece when it happens (equipment.mjs → recordEquipmentMilestones) with
// `rewritten: false`; this module is what later turns those records into prose. One pass:
//   1. read the surface once and pick the pieces holding an unrewritten milestone, in surface order;
//   2. for each piece, one at a time, build the prompt from the piece's name, its current flavor and its
//      unrewritten milestones, and call the model once (chat, outside any lock);
//   3. gate the output — non-empty, one line, no quotation marks or 鉤括弧, within the cap;
//   4. replaceEquipmentFlavorIfUnchanged re-reads the surface under the equipment surface lock and writes the
//      new flavor with the milestones marked rewritten only when the piece is still exactly what the prompt was
//      built from.
//
// Nothing is retried inside a pass. A piece whose rewrite fails — output off the gate, the model unreachable, the
// piece changed while the model was writing — keeps its flavor and its `rewritten: false` records untouched and
// is reported in `failed`; it is picked up again by the next pass. An unreachable model ends the pass at once
// (the remaining pieces are reported failed for the same reason without a call). Every failure is also written
// to the LLM request log. Any other error propagates with the piece untouched. A second pass on a save whose pass is
// still running does not start; a pass left behind by a load or a new game writes nothing more, ends with that refusal
// and does not keep the opened save's own pass from starting.
//
// The prompt carries no quoted example phrase and no phrase pattern with a blank (a model copies them into every
// line): the conditions are stated as prose and the events as facts.

import {
  EQUIPMENT_MILESTONE_KINDS,
  loadEquipmentSurface,
  replaceEquipmentFlavorIfUnchanged,
  unrewrittenEquipmentMilestones
} from '../equipment.mjs';
import { callLmStudioChat } from './lmStudioClient.mjs';
import { recordLlmRequest } from './llmRequestLog.mjs';
import { WORLD_CANON_GUARD_CLAUSE } from './worldCanonGuard.mjs';
import { academyWeekNumberFromElapsedWeeks } from '../graduationEnding.mjs';

// The rewritten flavor's hard cap, counted in Unicode code points of the trimmed text, and the length the prompt
// asks the model to aim for so that an overshoot still lands inside the cap.
export const EQUIPMENT_HISTORY_FLAVOR_MAX_LENGTH = 120;
export const EQUIPMENT_HISTORY_FLAVOR_TARGET_LENGTH = 100;

export const EQUIPMENT_HISTORY_REWRITE_FAILURE_REASONS = Object.freeze(['invalid_output', 'llm_unavailable', 'changed']);

const REWRITE_TITLE = '装備の来歴の書き直し';
const REWRITE_LOG_KIND = 'equipment_history_rewrite';
const FORBIDDEN_FLAVOR_CHARACTERS = /["'`“”‘’「」『』\r\n]/u;

// What happened, as a fact the model reads. `name` is the milestone's name (null where the kind names nobody).
const MILESTONE_EVENT_FACTS = Object.freeze({
  dungeon_floor5_boss: (name) => (name === null
    ? 'ダンジョン（学園の修練として探索する迷宮）の五階を守る主が、持ち主に打ち倒された。持ち主はこの品を身につけて戦った'
    : `ダンジョン（学園の修練として探索する迷宮）の五階を守る主が打ち倒された。持ち主からこの品を借りた ${name} が、持ち主と連れ立って探索に赴き、この品を身につけて戦った`),
  dungeon_floor10_boss: (name) => (name === null
    ? 'ダンジョン（学園の修練として探索する迷宮）の最も深い十階を守る主が、持ち主に打ち倒された。持ち主はこの品を身につけて戦った'
    : `ダンジョン（学園の修練として探索する迷宮）の最も深い十階を守る主が打ち倒された。持ち主からこの品を借りた ${name} が、持ち主と連れ立って探索に赴き、この品を身につけて戦った`),
  arena_solo_champion: () => '学園の闘技会で、持ち主が一人で出場して優勝した。持ち主はこの品を身につけて戦った',
  arena_pair_champion: (name) => `学園の闘技会で、持ち主が ${name} と二人で組んで出場して優勝した。この品はその組の装備として戦いに使われた`
});

function assertEventFactsCoverKinds() {
  const keys = Object.keys(MILESTONE_EVENT_FACTS).sort();
  const kinds = [...EQUIPMENT_MILESTONE_KINDS].sort();
  if (keys.length !== kinds.length || keys.some((key, index) => key !== kinds[index])) {
    throw new Error(`equipment history rewrite event facts must cover exactly {${kinds.join(', ')}}: got {${keys.join(', ')}}`);
  }
}

assertEventFactsCoverKinds();

// ----- prompt (pure) -----

function milestoneEventLine({ kind, week, name }) {
  const fact = MILESTONE_EVENT_FACTS[kind];
  if (!fact) throw new Error(`equipment history rewrite has no event fact for milestone kind: ${kind}`);
  // A milestone's week is the elapsed_weeks recorded inside the week's action (a dungeon run / an arena slot).
  return `- 第${academyWeekNumberFromElapsedWeeks(week, { context: 'active_action' })}週: ${fact(name)}`;
}

// Builds the rewrite prompt for one piece from its name, its current flavor and its unrewritten milestones. Pure
// and deterministic. A piece with no unrewritten milestone has nothing to rewrite and throws.
export function buildEquipmentHistoryRewritePrompt(instance) {
  const milestones = unrewrittenEquipmentMilestones(instance);
  if (milestones.length === 0) throw new Error(`equipment instance ${instance.instance_id} has no milestone waiting for a rewrite`);
  const names = milestones.map((milestone) => milestone.name).filter((name) => name !== null);
  const uniqueNames = [...new Set(names)];
  return [
    '星灯魔法学園で使われている一点物の装備がある。あなたは学園の品々の来歴を書き留める記録係として、この品の説明文を書き直す。',
    'この品に新しく起きた出来事を、いまの説明文の中へ溶け込ませ、品の姿と来歴をひと続きに語る一つの説明文にする。',
    '',
    `品の名: ${instance.name}`,
    'いまの説明文:',
    instance.flavor,
    '',
    '新しく起きた出来事（確定した事実。この事実に忠実に。起きていないことを足さない・居ない人物を出さない）:',
    ...milestones.map(milestoneEventLine),
    '',
    '書き方の縛り:',
    '- いまの説明文が描いている品の姿と質感は、言葉を選び直してよいが失わせない。',
    '- 新しい出来事は、品の姿を語る文とひと続きに、この品が経てきたこととして語る。相手の姿や戦いの成り行きは作らない。出来事を語ったあとに、品の心持ちや値打ちを述べる結びの文を足さない。',
    '- 末尾に報告の一文を付け足す形や、日付の記録を並べる形にしない。出来事の欄の言い回しをそのまま写さず、説明文の調子に合う言葉で語り直す。',
    '- いつのことかを週の数字では書かない。出来事が複数あるときは、起きた順が伝わるように語る。',
    '- いまの説明文にすでに語られている過去の出来事は、消さず、何が起きたかの中身も変えずに残し、新しい出来事と合わせてひと続きに語る。いまの説明文にも出来事の欄にも無いこと（品を手に入れた経緯など）を足さない。週の数字で始まる記録の行がいまの説明文に並んでいれば、その中身も週の数字を落として文章の中へ溶け込ませる。',
    uniqueNames.length > 0
      ? `- ${uniqueNames.join('、')} の名は略さずそのまま文に入れる。持ち主には名が無いので、持ち主を指す名も代名詞も当てず、主語を省いて語る。`
      : '- 持ち主には名が無いので、持ち主を指す名も代名詞も当てず、主語を省いて語る。人の名を新しく作らない。',
    '- 品の名そのものは説明文に書かない。品を指す指示の言葉を主語や目的語に立てず、品の姿を語る文の続きとして書く。',
    '- 引用符や鉤括弧で言葉を囲わない。改行せず一続きに書く。見出し・前置き・箇条書き・注釈は書かない。',
    '- 陳腐な決まり文句や大げさな賛辞に寄らず、この品ならではの言葉で、落ち着いた地の文で書く。',
    `- 実在の地名・人名・歴史、現代語・外来語、現代の器具や単位を混ぜない。${WORLD_CANON_GUARD_CLAUSE}`,
    `- 字数が詰まるときは飾りの言葉を削る。出来事と人の名は削らない。`,
    '',
    `全体を${EQUIPMENT_HISTORY_FLAVOR_TARGET_LENGTH}字ほど、長くても${EQUIPMENT_HISTORY_FLAVOR_MAX_LENGTH}字以内に収める。書き直した説明文だけを出力する。`
  ].join('\n');
}

// ----- gate (pure) -----

// The gate on the model's output: a non-empty single line with no quotation marks or 鉤括弧, within the cap.
// Returns the trimmed flavor; throws with the reason on any miss (never truncated, never repaired).
export function gateEquipmentHistoryFlavor(text) {
  if (typeof text !== 'string' || text.trim() === '') throw new Error('equipment history rewrite returned empty output');
  const flavor = text.trim();
  const forbidden = flavor.match(FORBIDDEN_FLAVOR_CHARACTERS);
  if (forbidden) throw new Error(`equipment history rewrite output carries a quotation mark, 鉤括弧 or line break: ${JSON.stringify(forbidden[0])}`);
  const length = [...flavor].length;
  if (length > EQUIPMENT_HISTORY_FLAVOR_MAX_LENGTH) {
    throw new Error(`equipment history rewrite output exceeded the ${EQUIPMENT_HISTORY_FLAVOR_MAX_LENGTH} character cap: got ${length}`);
  }
  return flavor;
}

// ----- orchestration -----

function recordFailure({ instance, prompt, reason, detail }) {
  recordLlmRequest({
    title: `${REWRITE_TITLE}（失敗）`,
    kind: REWRITE_LOG_KIND,
    input: prompt,
    output: `failed: ${reason} — ${instance.instance_id}: ${detail}`
  });
  return { instance_id: instance.instance_id, reason };
}

// The passes at work, each { surfacePath, save }.
const runningPasses = new Set();

function emptyOutcome() {
  return { rewritten: [], failed: [], skipped: [] };
}

// Rewrites the flavor of every piece holding an unrewritten milestone, one piece at a time in surface order.
// Returns `{ rewritten: [instance_id], failed: [{ instance_id, reason }], skipped: [instance_id] }`: `skipped`
// are pieces the surface no longer held when the rewrite came back. With nothing waiting the surface is read
// once and neither `resolveConfig` nor the model is called. `resolveConfig` is called once, only when a piece is
// waiting; what it throws (an unconfigured model's 503) propagates with nothing written. A pass on a surface
// whose pass is already running returns the empty outcome at once without reading anything. `save` is the save the
// request was accepted on (captureSave); each piece is compared and written in a save section of its own.
export async function rewritePendingEquipmentHistories({ save, resolveConfig, fetchImpl } = {}) {
  if (typeof resolveConfig !== 'function') throw new Error('resolveConfig is required for equipment history rewrite');
  const api = save.storage;
  const surfacePath = api.resolveWritePath('game_data/player_equipment.json');
  if ([...runningPasses].some((pass) => pass.surfacePath === surfacePath && pass.save.isCurrent())) return emptyOutcome();
  const pass = { surfacePath, save };
  runningPasses.add(pass);
  try {
    const surface = await loadEquipmentSurface({ storage: api });
    const waiting = surface.instances.filter((instance) => unrewrittenEquipmentMilestones(instance).length > 0);
    const outcome = emptyOutcome();
    if (waiting.length === 0) return outcome;
    const config = await resolveConfig();
    if (!config) throw new Error('lmStudioConfig is required for equipment history rewrite');

    for (let index = 0; index < waiting.length; index += 1) {
      const instance = waiting[index];
      const prompt = buildEquipmentHistoryRewritePrompt(instance);
      let text;
      try {
        text = await callLmStudioChat({ config, prompt, fetchImpl, title: REWRITE_TITLE });
      } catch (error) {
        // An unreachable model (the client's 503) is the one call failure a pass reports; anything else is a
        // defect and propagates. The remaining pieces would fail the same way, so they are not called.
        if (error?.statusCode !== 503) throw error;
        outcome.failed.push(recordFailure({ instance, prompt, reason: 'llm_unavailable', detail: error.message }));
        for (const rest of waiting.slice(index + 1)) outcome.failed.push({ instance_id: rest.instance_id, reason: 'llm_unavailable' });
        return outcome;
      }
      let flavor;
      try {
        flavor = gateEquipmentHistoryFlavor(text);
      } catch (error) {
        outcome.failed.push(recordFailure({ instance, prompt, reason: 'invalid_output', detail: error.message }));
        continue;
      }
      const verdict = await save.commit(() => replaceEquipmentFlavorIfUnchanged({ storage: api, source: instance, flavor }));
      if (verdict === 'rewritten') outcome.rewritten.push(instance.instance_id);
      else if (verdict === 'missing') outcome.skipped.push(instance.instance_id);
      else outcome.failed.push(recordFailure({ instance, prompt, reason: 'changed', detail: 'the piece changed while the model was writing' }));
    }
    return outcome;
  } finally {
    runningPasses.delete(pass);
  }
}
