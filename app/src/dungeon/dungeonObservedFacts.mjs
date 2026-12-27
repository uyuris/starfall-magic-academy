// What a dungeon companion perceives, for the companion's prompt: the physical facts of each floor, the
// phenomenon a spell shows, and how the companion takes such facts in. Facts are plain observations (no simile,
// no meaning, no system vocabulary); the likening is left to the speaker. The per-enemy facts live on the
// archetypes (dungeonEnemies.mjs).

import { magicParameterDefinitions } from '../parameters.mjs';
import { magicElementLabel } from './combatResolution.mjs';
import { enemyArchetype } from './dungeonEnemies.mjs';

const FLOOR_OBSERVATIONS = Object.freeze({
  1: '切り出した石の壁と床は乾いて、角が残っている。外の空気が細く流れ込み、足音は短く返る。壁の隙間の苔が淡い緑に光る。',
  2: '壁石の継ぎ目に水がにじみ、床の低い所が濡れている。空気は涼しく、滴の落ちる音が間を置いて聞こえる。明かりは苔の弱い緑だけである。',
  3: '壁は削り跡の粗い岩で、触れると粉が手に付く。空気は乾いて埃を含み、声は通路の奥でくぐもる。岩の中の細かい粒が白く光る。',
  4: '天井が低く、壁の岩は滑らかで冷たい。空気は湿って動かず、息が白くなる。足音が前と後ろから重なって返る。',
  5: '継ぎ目の無い黒い石の床が広がり、壁は高い。空気は重く、耳の奥に圧がかかる。小さな音も長く響き、高い所で橙の光がゆっくり明滅する。',
  6: '壁の岩に赤茶の筋が走り、触れると温かい。空気は乾いて鉄の匂いがする。床の割れ目の底が鈍く赤く光り、遠くで低い音が続く。',
  7: '壁一面に透明な結晶が生え、光を細かく照り返す。床は硬く、足音が高く澄んで長く返る。空気は冷たく乾いている。',
  8: '壁と床は水に磨かれて丸く、床を薄く水が流れている。空気は冷たく重く、塩の匂いがする。水音が絶えず、声は近くでしか聞き取れない。',
  9: '壁の石は黒く、光を当てても照り返さない。空気は動かず、足音はほとんど返らない。床に積もった細かい灰に足が沈む。',
  10: '天井は光の届かない高さにあり、床の石に円い溝が幾重にも刻まれている。溝の底が青白く光り、空気の重さが肌にかかる。一歩ごとの音が遅れて返る。'
});

export function floorObservation(floor) {
  const observation = FLOOR_OBSERVATIONS[floor];
  if (!observation) throw new Error(`dungeon floor ${floor} has no observation`);
  return observation;
}

// The phenomenon a spell of each element shows, worded as the archetypes' collapse facts word it.
const SPELL_PHENOMENA = Object.freeze({
  light: '強い光',
  dark: '濃い影',
  fire: '炎',
  water: '水',
  earth: '土砂',
  wind: '強い風'
});

const SPELL_LOG_WORDS = magicParameterDefinitions.map(({ key }) => {
  if (!SPELL_PHENOMENA[key]) throw new Error(`magic element ${key} has no observed phenomenon`);
  return { logged: `の${magicElementLabel(key)}`, observed: `の${SPELL_PHENOMENA[key]}` };
});

// An action-log line as the companion perceived it: the screen's line names the spell's element, the companion saw
// the phenomenon.
export function observedLogLine(line) {
  return SPELL_LOG_WORDS.reduce((text, { logged, observed }) => text.replaceAll(logged, observed), line);
}

// The facts of every kind among `enemies`, once per kind in the given order.
export function observedEnemyFacts(enemies) {
  return [...new Set(enemies.map((enemy) => enemy.archetype_id))].map((id) => {
    const { name, observed, collapse } = enemyArchetype(id);
    return `${name}: ${observed}${collapse.observed}`;
  });
}

// How the companion takes the facts in. Stated as the speaker's own nature, with no sample wording.
export function companionPerceptionNature(name) {
  return `${name}が魔物や場所を見て最初に思い浮かべるのは、自分の専攻や手仕事で毎日触っている材料や器具、傷めてしまった品である。どこが弱いか、何をぶつければ壊れるかも、その仕事で物が駄目になる場面に重ねて言い当てる。何をぶつけるかは下に書かれた崩れ方と同じになり、そう考える理由は${name}の仕事の側から出てくる。${name}は魔物も自分の使う魔法も種類の名では呼ばず、見た姿や手に残った感じで覚えていて、下の文の言い回しをなぞることもない。`;
}
