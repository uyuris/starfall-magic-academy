// 森のお礼の品の情景のひと言: 山林のクリーチャーからお礼の品が届いた週に、届いた跡を描く地の文を 1 文だけ
// 会話の外で生成する。
//
// - 材料はクリーチャーの profile の display_name・kind_label・habitat・identity、いちばん新しい記憶の文、
//   渡す品の名。
// - 生成は callLmStudioChat 1 本。出力は gate（空・改行・鉤括弧・上限超えは失敗）を通ったものだけを使い、
//   代わりの文は作らない。届かない週は呼ばない（呼び出し側の責務）。
// - prompt に台詞や文の実例を入れない（注入した実文は LLM がそのまま繰り返す）。

import { callLmStudioChat } from './lmStudioClient.mjs';

// ハブの一行に収まる字数。
export const FOREST_THANKS_SCENE_CAP = 40;

const QUOTE_BRACKET_PATTERN = /[「」『』“”"]/u;
const MATERIAL_TEXT_KEYS = Object.freeze(['display_name', 'kind_label', 'habitat', 'identity']);

function forestThanksSceneError(message) {
  const error = new Error(message);
  error.errorCode = 'FOREST_THANKS_SCENE_FAILED';
  return error;
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

// 材料を検査して組む。creature は profile（display_name・kind_label・habitat・identity を持つ）。
export function buildForestThanksSceneMaterial({ creature, memoryText, itemName }) {
  if (!creature || typeof creature !== 'object') throw new Error('forest thanks scene requires the creature profile');
  const material = {};
  for (const key of MATERIAL_TEXT_KEYS) material[key] = requireText(creature[key], `creature profile ${key}`);
  material.memory_text = requireText(memoryText, 'forest thanks newest memory text');
  material.item_name = requireText(itemName, 'forest thanks item name');
  return material;
}

export function buildForestThanksScenePrompt(material) {
  return [
    'あなたは、魔法学園で過ごす主人公のもとに届いた小さな贈り物の情景を、地の文で 1 文だけ書く。',
    '学園の裏の山林に棲むものが、以前に言葉を交わした主人公へ、お礼の品をそっと置いていった。贈り主は姿を見せていない。',
    '',
    '贈り主:',
    `- 名前: ${material.display_name}`,
    `- 種類: ${material.kind_label}`,
    `- 棲みか: ${material.habitat}`,
    `- どんな存在か: ${material.identity}`,
    `- 主人公と交わしたことの記憶: ${material.memory_text}`,
    `- 置いていった品: ${material.item_name}`,
    '',
    '書き方:',
    `- 1 文、全体で${FOREST_THANKS_SCENE_CAP}字以内。改行を入れない。`,
    '- 品が置かれていた様子と、贈り主が来た跡（残った香り・足跡・葉や苔のかけら・ぬくもりなど、棲みかや種類に合うもの）を描く。',
    '- 贈り主の名前か、それと分かる手がかりを入れる。',
    '- 台詞は書かない。鉤括弧・引用符は使わない。',
    '- 上の材料に無い出来事は足さない。',
    '- 見出し・前置きは付けず、その 1 文だけを書く。'
  ].join('\n');
}

// 条件を外れた出力は error にする。代わりの文は作らない。
export function gateForestThanksScene(text) {
  if (typeof text !== 'string' || !text.trim()) throw forestThanksSceneError('forest thanks scene generation returned empty output');
  const trimmed = text.trim();
  if (/[\r\n]/.test(trimmed)) throw forestThanksSceneError('forest thanks scene must be a single line');
  if (QUOTE_BRACKET_PATTERN.test(trimmed)) throw forestThanksSceneError('forest thanks scene must not contain quote brackets');
  const length = [...trimmed].length;
  if (length > FOREST_THANKS_SCENE_CAP) {
    throw forestThanksSceneError(`forest thanks scene exceeded the ${FOREST_THANKS_SCENE_CAP} character cap: got ${length}`);
  }
  return trimmed;
}

// provider=mock（決定的な test の口）の一文。材料の名と品から組み、LM は呼ばない。
export function mockForestThanksScene(material) {
  return gateForestThanksScene(`${material.display_name}の気配とともに${material.item_name}が置かれていた。`);
}

export async function generateForestThanksScene({ config, fetchImpl, material }) {
  if (!config) throw new Error('lmStudioConfig is required for forest thanks scene generation');
  const prompt = buildForestThanksScenePrompt(material);
  const text = await callLmStudioChat({ config, prompt, fetchImpl, title: '森のお礼の情景生成' });
  return gateForestThanksScene(text);
}
