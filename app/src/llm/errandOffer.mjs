// Errand offer text: the LLM-supplied title / situation / motivation / location_id / appeal for one
// weekly errand offer, and the only place errand generation talks to the language model.
//
// The deterministic skeleton (type, reward, client — the economy-bearing values) is
// frozen upstream by drawWeeklyErrandSkeletons and treated here as caller-supplied.
// This module is the prose stage of that 2-stage gate:
//   1. the skeleton fixes which type / client / reward the offer is about.
//   2. buildErrandOfferPrompt turns the type, the client's persona (standing + character
//      description + speaking basis), the world description, and the client's memory
//      materials into a structured prompt so the model authors an errand that fits THIS
//      client rather than a generic one; the LLM returns a { title, situation, motivation,
//      location_id } candidate. The 舞台 (location_id) comes last, so the model writes the scene
//      first and then names the stage it stands on, out of ACADEMY_STAGES.
//      validateErrandSkeletonText adopts and gates that candidate.
//   3. buildErrandAppealPrompt turns the client's persona, the SAME memory materials, and
//      the adopted { title, situation, motivation } skeleton into a SEPARATE chat prompt,
//      framed so the model voices the CONFIRMED errand in the client's own voice without
//      inventing a different one; the LLM returns the appeal through a distinct chat call so
//      the two registers (third-person scene vs first-person address) never share a single
//      response's token budget. The appeal thus depends on the skeleton output: the skeleton
//      is generated and validated first, then fed into the appeal.
//   4. validateErrandOfferText is the final gate: exact { title, situation, motivation,
//      location_id, appeal } schema, a 舞台 of ACADEMY_STAGES, and prose that is non-empty, within
//      the length caps, with no quotation/bracket/newline symbols. The pure-scene ban applies to situation ONLY — appeal carries first-person
//      feeling and a direct address, so the ban must never touch it.
//
// Each stage is gated and retried on its own through generateGatedOfferStageWithRetry.
//
// The reward amount, the reward band, and the achievement condition are NOT generated
// here — they are authored/rolled and stay out of the model's hands. The skeleton stage reads
// the authored condition_text as the errand's destination; the appeal stage never sees it.
// Any failure — LM unconfigured or unreachable, malformed response, or a gate violation that
// outlasts its stage's attempts — throws with nothing persisted; there is no authored-text fallback.

import { ACADEMY_STAGE_ID_SCHEMA, ACADEMY_STAGE_PROMPT_LINES, isAcademyStageId } from '../academyStages.mjs';
import { callLmStudioStructuredJson, callLmStudioChat } from './lmStudioClient.mjs';
import { generateGatedOfferStageWithRetry } from './offerGenerationRetry.mjs';
import { forbiddenOfferContractTerm } from './offerContractWording.mjs';
import { renderSpeechSampleLines } from './speechSamples.mjs';

// A gate/shape failure on the generated offer text is surfaced as a structured 503 (the same
// contract library generation uses: LM未設定/不通/不正出力 は authored fallback なしの構造化エラー).
// An offer candidate that fails the 2-stage gate is the model producing unusable output, so it
// shares this status rather than falling through to a generic 500. Prompt-input validation
// (buildErrandOfferPrompt) stays a plain error — that is a caller/skeleton bug, not model output.
export const ERRAND_GENERATION_FAILED_ERROR_CODE = 'ERRAND_GENERATION_FAILED';

// `rejectionReason` is the plain-Japanese sentence a retried prompt carries (offerGenerationRetry). It
// names the kind of violation, never the rejected wording itself, so the model is not led to repeat it.
function errandOfferGenerationError(message, rejectionReason) {
  const error = new Error(message);
  error.rejectionReason = rejectionReason;
  error.statusCode = 503;
  error.errorCode = ERRAND_GENERATION_FAILED_ERROR_CODE;
  return error;
}

// ----- tunable gate constants (not env-configurable) -----
// Character caps counted in Unicode code points. Title is a short headline phrase, capped at
// the longest length that wraps to at most two lines on the card wherever its phrases break;
// situation is a one-breath pure scene; motivation is the errand's driving context;
// appeal is the client's own-voice pitch (指示は200〜300字). Its cap is what keeps the
// tallest card (offset middle card, wrapped title, reward row) inside a 1440×900 screen.
export const ERRAND_OFFER_TITLE_MAX_LENGTH = 15;
export const ERRAND_OFFER_SITUATION_MAX_LENGTH = 120;
export const ERRAND_OFFER_MOTIVATION_MAX_LENGTH = 160;
export const ERRAND_OFFER_APPEAL_MAX_LENGTH = 300;

// Quotation, bracket, and line-structure characters are rejected: injected quotes make
// the model emit dialogue-like fragments, and brackets/newlines break a field into
// structured pieces. Everything else (ordinary Japanese prose and punctuation) is allowed.
const FORBIDDEN_OFFER_CHARACTERS = /["'`«»“”‘’「」『』【】〈〉《》〔〕（）()[\]{}<>\r\n\t]/u;

// A pure-scene situation must not carry the "someone was here / a presence / a sigh"
// register that reads as narration-of-feelings rather than a plain visible scene. Same
// contract the authored errand situations were held to.
const BANNED_SITUATION_PATTERN = /誰|持ち主|気配|らしい|溜め息|温もり|温み|余韻|余熱|名残|見当たらない|立ち去|席を外|願かけ/u;

const CATEGORY_LABELS = {
  study: '学業・研究',
  training: '実技・鍛錬',
  craft: '採取・素材・工房',
  life: '生活・人間関係',
  campus: '学園生活・行事',
  quirk: 'ちょっと変・個性'
};

// The third-party rule is fixed catalog policy: an absent third party may be a topic or
// a practice partner the player role-plays, but the model must never make one physically
// present or speak in a third party's own voice.
const THIRD_PARTY_CONSTRAINT = '第三者は話題・練習の想定相手としてのみ登場させる。その場に居させない。第三者本人の台詞は生成しない（依頼主による伝聞・短い引用・演技はその旨明示の地の文で可）。';

// The response_format hint asks the model for a { title, situation, motivation, location_id } object, in that order.
// It is only a hint: validateErrandOfferText is the authoritative gate.
export const ERRAND_OFFER_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'errand_offer_record',
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        situation: { type: 'string' },
        motivation: { type: 'string' },
        location_id: ACADEMY_STAGE_ID_SCHEMA
      },
      required: ['title', 'situation', 'motivation', 'location_id']
    }
  }
};

function categoryLabel(category) {
  if (!Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, category)) {
    throw new Error(`errand offer category is not a known value: ${category}`);
  }
  return CATEGORY_LABELS[category];
}

// The appeal is the client speaking in their OWN voice, so the persona block is the
// heart of the prompt: without the speaking_basis the model collapses every client into
// the same neutral register (measured); the character description carries the age and
// gender the standing line lacks; first_person / second_person are how the client refers
// to themself and to the player. Every field is required. This is prompt input, not model
// output — a missing field is a caller/skeleton bug, a plain Error.
function errandPersonaBlock(persona) {
  if (persona === null || typeof persona !== 'object' || Array.isArray(persona)) {
    throw new Error('errand offer persona must be an object');
  }
  const displayName = String(persona.display_name ?? '').trim();
  if (!displayName) throw new Error('errand offer persona display_name is required');
  const schoolYear = String(persona.school_year ?? '').trim();
  if (!schoolYear) throw new Error('errand offer persona school_year is required');
  const identity = String(persona.identity ?? '').trim();
  if (!identity) throw new Error('errand offer persona identity is required');
  const promptDescription = String(persona.prompt_description ?? '').trim();
  if (!promptDescription) throw new Error('errand offer persona prompt_description is required');
  const speakingBasis = String(persona.speaking_basis ?? '').trim();
  if (!speakingBasis) throw new Error('errand offer persona speaking_basis is required');
  const firstPerson = String(persona.first_person ?? '').trim();
  if (!firstPerson) throw new Error('errand offer persona first_person is required');
  const secondPerson = String(persona.second_person ?? '').trim();
  if (!secondPerson) throw new Error('errand offer persona second_person is required');
  return { displayName, schoolYear, identity, promptDescription, speakingBasis, firstPerson, secondPerson };
}

// The memory materials are attached verbatim as raw context, with no usage hint: the
// design deliberately leaves whether and how to use them to the model. Empty or missing
// memory attaches nothing at all (no "no memories" line).
function memoryLines(memories) {
  if (memories == null) return [];
  if (!Array.isArray(memories)) throw new Error('errand offer memories must be an array');
  return memories
    .map((memory) => String(memory?.text ?? '').trim())
    .filter((text) => text.length > 0)
    .map((text) => `- ${text}`);
}

// The offer-skeleton persona block carries the same standing fields as the appeal PLUS the
// prompt_description, so the model authors an errand that fits THIS client (their standing,
// manner, concerns) rather than a generic one anybody could ask. This is prompt input, not
// model output — a missing field is a caller/skeleton bug, a plain Error.
function errandOfferPersonaBlock(persona) {
  if (persona === null || typeof persona !== 'object' || Array.isArray(persona)) {
    throw new Error('errand offer persona must be an object');
  }
  const displayName = String(persona.display_name ?? '').trim();
  if (!displayName) throw new Error('errand offer persona display_name is required');
  const schoolYear = String(persona.school_year ?? '').trim();
  if (!schoolYear) throw new Error('errand offer persona school_year is required');
  const identity = String(persona.identity ?? '').trim();
  if (!identity) throw new Error('errand offer persona identity is required');
  const promptDescription = String(persona.prompt_description ?? '').trim();
  if (!promptDescription) throw new Error('errand offer persona prompt_description is required');
  const speakingBasis = String(persona.speaking_basis ?? '').trim();
  if (!speakingBasis) throw new Error('errand offer persona speaking_basis is required');
  return { displayName, schoolYear, identity, promptDescription, speakingBasis };
}

// Builds the offer-text prompt from a skeleton type, the client's display name, the client's
// persona (standing + character description + speaking basis), the world description, and the
// client's memory materials. Pure: the same inputs render the same prompt. The reward
// and band are intentionally absent — they are not the model's to decide. type.condition_text
// (required, fail-fast) is handed over as what the errand accomplishes, so the authored errand
// leads there with the same person doing each part.
// The persona and world are what make the skeleton character-fit (without them the model
// produces a generic errand any client could carry — measured); both are required, fail-fast.
export function buildErrandOfferPrompt({ type, clientDisplayName, memories, persona, world }) {
  if (type === null || typeof type !== 'object' || Array.isArray(type)) throw new Error('errand offer type must be an object');
  const name = String(type.name ?? '').trim();
  if (!name) throw new Error('errand offer type name is required');
  const conditionText = String(type.condition_text ?? '').trim();
  if (!conditionText) throw new Error('errand offer type condition_text is required');
  const displayName = String(clientDisplayName ?? '').trim();
  if (!displayName) throw new Error('errand offer clientDisplayName is required');
  const worldDescription = String(world ?? '').trim();
  if (!worldDescription) throw new Error('errand offer world_description is required');
  const { displayName: personaName, schoolYear, identity, promptDescription, speakingBasis } = errandOfferPersonaBlock(persona);
  const memoryBlock = memoryLines(memories);
  return [
    '星灯魔法学園の一週間の依頼オファーを1件、文面だけ作成する。',
    '依頼は「依頼主と会話して完了する」型で、以下の確定した骨組みを前提にする。',
    '',
    `種別: ${name}`,
    `分類: ${categoryLabel(type.category)}`,
    `依頼主: ${displayName}`,
    `この依頼で果たされること: ${conditionText}`,
    '',
    'この世界の設定:',
    worldDescription,
    '',
    'この依頼を持ちかける依頼主の人物像:',
    `- 名前: ${personaName}`,
    `- 立場: ${schoolYear}・${identity}`,
    `- 人物像: ${promptDescription}`,
    `- 話し方: ${speakingBasis}`,
    '',
    ...(memoryBlock.length > 0
      ? ['依頼主の記憶（材料。使う・使わないは自由）:', ...memoryBlock, '']
      : []),
    '制約:',
    `- ${THIRD_PARTY_CONSTRAINT}`,
    '- situation は純情景文にする。見えている場面だけを地の文で描写し、人物は依頼主のほかに書かず、依頼主の台詞・心情説明・呼びかけを混ぜない。不在の人物や持ち主、立ち去った人や席を外した人、見当たらない人や物、気配、推測、溜め息、温もりや温みや余熱、余韻や名残、願かけは書かず、誰という言葉も使わない。',
    '- 依頼の中身は、上に示した、この依頼で果たされることへ、主人公と会話するだけで届くものにする。そこで主人公がすると書かれたことは主人公に、依頼主がすると書かれたことは依頼主にさせ、役を入れ替えない。',
    '- motivation には、依頼主の事情に続けて、主人公に何をしてほしいのかを書く。主人公がすることが二つあれば、二つとも書く。依頼主自身が担う役割（見極める・聞く・語るなど）も、主語を省かずに書く。読んだ人が、自分は何をすればよいのか分かるようにする。果たされることの文は写さず、依頼主の事情に引き寄せた言葉で書く。うまくいった後の様子は書かない。',
    '- 報酬のことは書かない。',
    '- 依頼の内容（title・situation・motivation）は、上の依頼主の人物像・立場・世界観に噛み合った、この依頼主ならではのものにする。誰が持ちかけても成り立つ汎用的な依頼にしない。',
    '',
    '依頼の場面の舞台（id: 名前）:',
    ...ACADEMY_STAGE_PROMPT_LINES,
    '',
    '出力は title と situation と motivation と location_id だけを、この順に持つ JSON オブジェクトを1つだけ返す。',
    `title はこの依頼の短い見出し。最大${ERRAND_OFFER_TITLE_MAX_LENGTH}文字。`,
    `situation は依頼の場面の純情景文。最大${ERRAND_OFFER_SITUATION_MAX_LENGTH}文字。`,
    `motivation は依頼主がこの依頼を持ちかける動機・事情と、主人公にしてほしいことの地の文。最大${ERRAND_OFFER_MOTIVATION_MAX_LENGTH}文字。`,
    'location_id は situation に書いた場面の舞台。上の舞台から、屋内・屋外・地下などの様子が situation と矛盾しないものを1つ選び、その id だけを書く。',
    'title と situation と motivation には、引用符・鉤括弧・各種括弧・改行などの記号を使わず、地の文で書く。',
    'title と situation と motivation と location_id 以外のキーは出力しない。'
  ].join('\n');
}

// The confirmed skeleton the appeal must stay faithful to: the adopted { title, situation,
// motivation } of THIS offer. Feeding it in (and forbidding the model from inventing a
// different errand) is what stops the own-voice pitch from swapping the skeleton's subject
// for one the persona suggests (measured: a memo skeleton became a lost-hawk pitch without
// it). Prompt input — a missing field is a caller bug, a plain Error.
function errandAppealKosshiBlock(kosshi) {
  if (kosshi === null || typeof kosshi !== 'object' || Array.isArray(kosshi)) {
    throw new Error('errand appeal kosshi must be an object');
  }
  const title = String(kosshi.title ?? '').trim();
  if (!title) throw new Error('errand appeal kosshi title is required');
  const situation = String(kosshi.situation ?? '').trim();
  if (!situation) throw new Error('errand appeal kosshi situation is required');
  const motivation = String(kosshi.motivation ?? '').trim();
  if (!motivation) throw new Error('errand appeal kosshi motivation is required');
  return { title, situation, motivation };
}

// Builds the appeal prompt: the client persona (name / standing / character description /
// speaking basis / first person / second person), the errand type, the same memory
// materials, and the CONFIRMED skeleton (title / situation / motivation), framed so the model writes AS the client pitching the SAME errand to the
// player in their own voice. Pure: same inputs, same prompt. The reward / achievement
// condition are intentionally absent (not the model's to decide), and the no-name /
// no-placeholder-symbol / single-paragraph clauses are what keep the command-register clients from
// emitting the placeholder brackets + newline the offer gate forbids (measured). The
// 200〜300字 length line is the sweet-spot band from the study.
export function buildErrandAppealPrompt({ type, persona, memories, kosshi }) {
  if (type === null || typeof type !== 'object' || Array.isArray(type)) throw new Error('errand offer type must be an object');
  const name = String(type.name ?? '').trim();
  if (!name) throw new Error('errand offer type name is required');
  const label = categoryLabel(type.category);
  const { displayName, schoolYear, identity, promptDescription, speakingBasis, firstPerson, secondPerson } = errandPersonaBlock(persona);
  const { title, situation, motivation } = errandAppealKosshiBlock(kosshi);
  const memoryBlock = memoryLines(memories);
  return [
    `あなたは星灯魔法学園の生徒または教職員の、${displayName}本人である。いま目の前の主人公に向けて、この依頼を自分の口から持ちかける。`,
    '',
    'あなたの人物像:',
    `- 名前: ${displayName}`,
    `- 立場: ${schoolYear}・${identity}`,
    `- 人物像: ${promptDescription}`,
    `- 話し方: ${speakingBasis}`,
    `- 一人称: ${firstPerson}`,
    `- 相手の呼び方: ${secondPerson}`,
    ...renderSpeechSampleLines({ displayName, speechSamples: persona.speech_samples }),
    '',
    `依頼の種別: ${name}`,
    `分類: ${label}`,
    '',
    'この依頼はすでに内容が確定している。あなたはこの確定した依頼を、別の依頼に変えず、あなた自身の口調で主人公に持ちかける:',
    `- 依頼の見出し: ${title}`,
    `- 依頼の場面の様子: ${situation}`,
    `- あなたがこの依頼を持ちかける動機・事情: ${motivation}`,
    '',
    ...(memoryBlock.length > 0
      ? ['あなたが覚えている主人公とのこと。材料であり、使うかどうかは自由:', ...memoryBlock, '']
      : []),
    '書き方:',
    '- 上の確定した依頼の内容をそのまま持ちかける。何に困っていて、誰が何をするのかを変えない。別の困りごとや別の依頼を新しく作り出さない。',
    '- 書くのは、その場で主人公に直接語りかけて口から出る言葉だけにする。音や仕草や表情や沈黙の描写、場面の説明は書かない。手元のことに触れるなら、話す言葉の中で触れる。',
    '- 括弧と引用符は、丸括弧も鉤括弧も、どんな用途でも使わない。言葉を強めるときも、物や集まりの名を言うときも、そのまま書く。',
    '- 自分の口から、上の話し方のとおりの口調で語る。自分のことは上の一人称、主人公のことは上の相手の呼び方で指す。別人の声にならないようにする。',
    '- 何に困っていて、主人公に何をしてほしいのか、なぜ主人公に依頼するのかが、あなた自身の言葉で自然に伝わるようにする。',
    '- 主人公の名前は分からないので、名前では呼ばない。名前の空欄や伏字も入れない。',
    '- 報酬や達成条件、点数のことは書かない。それは別に決まる。',
    '- 第三者は話題・想定相手としてのみ出す。その場に居させず、第三者本人の台詞は作らない。',
    '- 改行はせず、ひとつながりの文章として書く。',
    '- 見出し・題名・前置き・自分の名前の署名は書かず、語りの本文だけを書く。',
    '- 長さは200〜300字くらい。'
  ].join('\n');
}

// ----- gate (pure) -----

function assertOfferField(value, label, max) {
  const field = label === 'appeal' ? '語り' : `${label} `;
  if (typeof value !== 'string') throw errandOfferGenerationError(`errand offer ${label} must be a string`, `${field}が文章になっていなかった。`);
  if (value.trim().length === 0) throw errandOfferGenerationError(`errand offer ${label} must not be empty`, `${field}が空だった。`);
  if ([...value].length > max) throw errandOfferGenerationError(`errand offer ${label} must be at most ${max} characters`, `${field}が長すぎた。${max}文字以内に収める。`);
  const forbidden = value.match(FORBIDDEN_OFFER_CHARACTERS);
  if (forbidden) {
    const kind = /[\r\n\t]/u.test(forbidden[0]) ? '改行かタブ文字' : '括弧か引用符';
    throw errandOfferGenerationError(`errand offer ${label} must not contain quotation or bracket symbols: ${forbidden[0]}`, `${field}に${kind}が入っていた。`);
  }
  // The achievement condition and reward are system-owned (surfaced by system-owned UI); a
  // generated field must not state them, or the screen would fake the hidden judgment contract.
  const contractTerm = forbiddenOfferContractTerm(value);
  if (contractTerm) throw errandOfferGenerationError(`errand offer ${label} must not state the system-owned achievement condition or reward: ${contractTerm}`, `${field}に、依頼の中身と事情のほかの、別に決まる事柄が書かれていた。`);
  return value.trim();
}

function assertOfferStage(value) {
  if (!isAcademyStageId(value)) throw errandOfferGenerationError(`errand offer location_id must be an academy stage: got ${JSON.stringify(value)}`, 'location_id が、舞台の一覧にある id になっていなかった。');
  return value;
}

// Adopts and gates the structured skeleton BEFORE the appeal is generated: the exact
// { title, situation, motivation, location_id } schema, non-empty, length caps, forbidden-symbol
// rule, the pure-scene rule on situation, and the closed set of 舞台. Returns the trimmed skeleton — the value the appeal
// is written against and that the offer ultimately adopts (so a malformed skeleton fails
// fast here, on the offer gate's message, without spending an appeal call).
export function validateErrandSkeletonText(candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) throw errandOfferGenerationError('errand offer skeleton must be an object', '出力が、title と situation と motivation と location_id を持つ一つのオブジェクトになっていなかった。');
  const keys = Object.keys(candidate);
  const exact = keys.length === 4 && keys.includes('title') && keys.includes('situation') && keys.includes('motivation') && keys.includes('location_id');
  if (!exact) throw errandOfferGenerationError(`errand offer skeleton keys must be exactly {title, situation, motivation, location_id}: got {${keys.sort().join(', ')}}`, 'title と situation と motivation と location_id の四つだけがそろった形になっていなかった。');
  const title = assertOfferField(candidate.title, 'title', ERRAND_OFFER_TITLE_MAX_LENGTH);
  const situation = assertOfferField(candidate.situation, 'situation', ERRAND_OFFER_SITUATION_MAX_LENGTH);
  if (BANNED_SITUATION_PATTERN.test(situation)) throw errandOfferGenerationError('errand offer situation contains non-scene wording', 'situation に、見えている場面のほかの事柄が書かれていた。依頼主と、目の前に見える物や場所だけを書く。');
  const motivation = assertOfferField(candidate.motivation, 'motivation', ERRAND_OFFER_MOTIVATION_MAX_LENGTH);
  return { title, situation, motivation, location_id: assertOfferStage(candidate.location_id) };
}

// Gates the appeal stage's chat output on its own, so a violation regenerates only the appeal.
export function validateErrandAppealText(candidate) {
  return assertOfferField(candidate, 'appeal', ERRAND_OFFER_APPEAL_MAX_LENGTH);
}

// The 2-stage gate: validates a candidate against the exact { title, situation,
// motivation, location_id, appeal } schema, the closed set of 舞台, non-empty, length caps, and the forbidden-symbol rule. The
// pure-scene rule applies to situation ONLY: appeal is a first-person address whose feeling
// words would trip that ban, so the ban must never touch it. Throws with a reason on any
// violation; returns the trimmed fields on success.
export function validateErrandOfferText(candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) throw errandOfferGenerationError('errand offer candidate must be an object');
  const keys = Object.keys(candidate);
  const exact = keys.length === 5 && keys.includes('title') && keys.includes('situation') && keys.includes('motivation') && keys.includes('location_id') && keys.includes('appeal');
  if (!exact) throw errandOfferGenerationError(`errand offer candidate keys must be exactly {title, situation, motivation, location_id, appeal}: got {${keys.sort().join(', ')}}`);
  const title = assertOfferField(candidate.title, 'title', ERRAND_OFFER_TITLE_MAX_LENGTH);
  const situation = assertOfferField(candidate.situation, 'situation', ERRAND_OFFER_SITUATION_MAX_LENGTH);
  if (BANNED_SITUATION_PATTERN.test(situation)) throw errandOfferGenerationError('errand offer situation contains non-scene wording');
  const motivation = assertOfferField(candidate.motivation, 'motivation', ERRAND_OFFER_MOTIVATION_MAX_LENGTH);
  const location_id = assertOfferStage(candidate.location_id);
  const appeal = assertOfferField(candidate.appeal, 'appeal', ERRAND_OFFER_APPEAL_MAX_LENGTH);
  return { title, situation, motivation, location_id, appeal };
}

// ----- orchestration -----

// Generates and gates one offer's text. The structured { title, situation, motivation, location_id } is
// one character-fit structured-JSON call, adopted and gated by validateErrandSkeletonText;
// the appeal is a SEPARATE chat call (single-register, own token budget) written against
// that adopted skeleton so it voices the SAME errand and carries the full length + heat the
// bundled form would starve. The order is load-bearing: the skeleton is generated and
// validated first, then fed into the appeal. Returns the validated { title, situation,
// motivation, location_id, appeal }. A gate violation regenerates only the stage it happened in, so an
// adopted skeleton survives appeal retries. The LLM transport (fetchImpl) is
// injectable per the lmStudioClient convention. Any failure throws with nothing persisted; there is no fallback text.
export async function generateErrandOfferText({ config, fetchImpl, type, clientDisplayName, persona, memories, world } = {}) {
  if (!config) throw new Error('lmStudioConfig is required for errand offer generation');
  const skeleton = await generateGatedOfferStageWithRetry({
    prompt: buildErrandOfferPrompt({ type, clientDisplayName, memories, persona, world }),
    generate: (prompt) => callLmStudioStructuredJson({ config, prompt, fetchImpl, responseFormat: ERRAND_OFFER_RESPONSE_FORMAT, title: '依頼オファー文面生成' }),
    validate: validateErrandSkeletonText,
    generationErrorCode: ERRAND_GENERATION_FAILED_ERROR_CODE
  });
  const appeal = await generateGatedOfferStageWithRetry({
    prompt: buildErrandAppealPrompt({ type, persona, memories, kosshi: skeleton }),
    generate: (prompt) => callLmStudioChat({ config, prompt, fetchImpl, title: '依頼オファー当人の語り生成' }),
    validate: validateErrandAppealText,
    generationErrorCode: ERRAND_GENERATION_FAILED_ERROR_CODE
  });
  return { ...skeleton, appeal };
}
