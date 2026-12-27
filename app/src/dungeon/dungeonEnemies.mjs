// Dungeon-only bestiary. Deliberately separate from the creature catalog
// (C-05) and field encounters (C-08 fieldRuntime): this subsystem defines its
// own enemies, scaling, and reward grants and never reuses those systems.
//
// Each archetype declares `grants`: the parameters a defeat nudges upward.
// Fighting fire imps trains fire/magical_power; fighting golems trains
// strength/earth. This is what makes the dungeon a coherent "practical"
// counterpart to basic training.
//
// Each archetype also declares what a bystander perceives, as plain physical
// facts (no simile, no meaning, no system vocabulary): `observed` is its look,
// temperature, sound, light, weight and motion, and `collapse` is how it breaks
// when the phenomenon of `collapse.element` hits it. collapse.element must be the
// element combatResolution gives the advantage over the archetype's own element.

import { advantageousElementAgainst } from './combatResolution.mjs';
import { difficultyFloorFor } from './dungeonScaling.mjs';

const ENEMY_ATTACK_PRESSURE_MULTIPLIER = 1.0;

// Enemy-only HP-pool multiplier. Players and companions seed their combat HP from the shared-core
// combatMaxHp (× COMBAT_HP_MULTIPLIER = 3); enemies do not, because monster archetypes already carry
// high stat HP, and folding the ×3 into them on top of that made dungeon fights a slog. Every dungeon
// enemy (normal, elite base, milestone boss) seeds its pool from this knob instead: 0.6 = 3 × 1/5, so
// the pool is exactly one fifth of the previous ×3 value while attack/defense/speed/count are untouched.
const ENEMY_HP_MULTIPLIER = 0.6;

// The combat HP pool for a dungeon enemy whose depth-scaled max is `baseMaxHp`. The single definition
// every enemy-construction site (normal spawn, milestone boss) seeds its hp/max_hp from; elite promotion
// multiplies the resulting max_hp by a relative factor, so it follows this pool automatically. Rounded,
// floored at 1.
export function enemyCombatMaxHp(baseMaxHp) {
  return Math.max(1, Math.round(baseMaxHp * ENEMY_HP_MULTIPLIER));
}

export const enemyArchetypes = [
  {
    id: 'mire_slime',
    name: '澱みスライム',
    element: 'water',
    observed: '濁った半透明の塊。表面は冷たく濡れ、床を這うたびに低い水音がして跡に水が残る。',
    collapse: { element: 'earth', observed: '乾いた土砂を浴びると、固まって動きが止まる。' },
    base_hp: 72,
    base_attack: 9,
    base_defense: 3,
    speed: 80,
    glyph: 's',
    grants: [{ group: 'magic', key: 'water', weight: 2 }, { group: 'abilities', key: 'magical_power', weight: 1 }]
  },
  {
    id: 'ember_imp',
    name: '火の子鬼',
    element: 'fire',
    observed: '膝丈の二本足の体。皮膚の割れ目から赤い光と熱が漏れ、跳ねるたびに火の粉と乾いた破裂音が散る。',
    collapse: { element: 'water', observed: '水をかぶると、熱を失って固まり動けなくなる。' },
    base_hp: 66,
    base_attack: 11,
    base_defense: 3,
    speed: 130,
    glyph: 'i',
    grants: [{ group: 'magic', key: 'fire', weight: 2 }, { group: 'abilities', key: 'agility', weight: 1 }]
  },
  {
    id: 'stone_golem',
    name: '石塊ゴーレム',
    element: 'earth',
    observed: '人の背丈を超える石の積み重なり。一歩ごとに床が震え、擦れた関節から砂がこぼれる。動きは遅い。',
    collapse: { element: 'wind', observed: '強い風が吹き込むと、石がずれて崩れ落ちる。' },
    base_hp: 108,
    base_attack: 13,
    base_defense: 8,
    speed: 60,
    glyph: 'G',
    grants: [{ group: 'magic', key: 'earth', weight: 2 }, { group: 'abilities', key: 'strength', weight: 2 }]
  },
  {
    id: 'gale_hound',
    name: '疾風狼',
    element: 'wind',
    observed: '灰色の毛の四足の獣。足音がほとんど無く、走ると周囲の塵が渦を巻いて冷たい空気が後から届く。',
    collapse: { element: 'fire', observed: '炎の熱を浴びると、走れなくなる。' },
    base_hp: 96,
    base_attack: 11,
    base_defense: 4,
    speed: 130,
    glyph: 'h',
    grants: [{ group: 'magic', key: 'wind', weight: 2 }, { group: 'abilities', key: 'agility', weight: 2 }]
  },
  {
    id: 'gl-wisp',
    name: '灯火ウィスプ',
    element: 'light',
    observed: '拳ほどの白い光の球。熱は無く、細く高い音を出しながら胸の高さを漂い、近くの物に薄い影を作る。',
    collapse: { element: 'dark', observed: '濃い影に覆われると、小さくなって消えかかる。' },
    base_hp: 70,
    base_attack: 12,
    base_defense: 3,
    speed: 100,
    glyph: 'w',
    grants: [{ group: 'magic', key: 'light', weight: 2 }, { group: 'abilities', key: 'academics', weight: 1 }]
  },
  {
    id: 'creeping_shade',
    name: '這い寄る影',
    element: 'dark',
    observed: '床に貼りついて動く黒い広がり。厚みも音も無く、通った床の温度が下がる。',
    collapse: { element: 'light', observed: '強い光が当たると、薄れて動けなくなる。' },
    base_hp: 84,
    base_attack: 11,
    base_defense: 4,
    speed: 95,
    glyph: 'x',
    grants: [{ group: 'magic', key: 'dark', weight: 2 }, { group: 'abilities', key: 'charisma', weight: 1 }]
  },
  {
    id: 'moon_mote',
    name: '月硝モート',
    element: 'light',
    observed: '爪の先ほどの硬い薄片の群れ。青白く光り、漂いながら触れ合って細かい硬い音を立てる。',
    collapse: { element: 'dark', observed: '濃い影に入ると、床に落ちて砕ける。' },
    base_hp: 68,
    base_attack: 10,
    base_defense: 3,
    speed: 120,
    glyph: 'm',
    grants: [{ group: 'magic', key: 'light', weight: 2 }, { group: 'abilities', key: 'academics', weight: 1 }]
  },
  {
    id: 'prism_heron',
    name: '虹羽サギ',
    element: 'light',
    observed: '脚の細い大型の鳥。羽の縁で光が何色にも分かれ、羽ばたくと床や壁に色の帯が走る。羽音は軽い。',
    collapse: { element: 'dark', observed: '濃い影がかかると、羽の縁が崩れて飛べなくなる。' },
    base_hp: 82,
    base_attack: 10,
    base_defense: 4,
    speed: 115,
    glyph: 'p',
    grants: [{ group: 'magic', key: 'light', weight: 2 }, { group: 'abilities', key: 'charisma', weight: 1 }]
  },
  {
    id: 'halo_knight',
    name: '環光の騎影',
    element: 'light',
    observed: '馬に乗った人の輪郭。中は透けて、縁に沿って白い光の輪が回り、蹄の音だけが重く響く。',
    collapse: { element: 'dark', observed: '濃い影がかかると、輪郭が欠けて形を保てなくなる。' },
    base_hp: 102,
    base_attack: 13,
    base_defense: 7,
    speed: 80,
    glyph: 'k',
    grants: [{ group: 'magic', key: 'light', weight: 2 }, { group: 'abilities', key: 'strength', weight: 1 }, { group: 'abilities', key: 'academics', weight: 1 }]
  },
  {
    id: 'ink_bat',
    name: '墨羽コウモリ',
    element: 'dark',
    observed: '黒い翼の小さな獣。光を照り返さず、羽ばたくたびに黒い粉が落ちる。高く短い声が壁に返る。',
    collapse: { element: 'light', observed: '強い光を浴びると、翼が透けて落下する。' },
    base_hp: 64,
    base_attack: 10,
    base_defense: 2,
    speed: 135,
    glyph: 'b',
    grants: [{ group: 'magic', key: 'dark', weight: 2 }, { group: 'abilities', key: 'agility', weight: 1 }]
  },
  {
    id: 'grave_mirror',
    name: '墓鏡の影',
    element: 'dark',
    observed: '人の形の影と、その背後に立つ黒い板。板の面は冷たく、前で動く物の像が遅れて映る。影の足音は無い。',
    collapse: { element: 'light', observed: '強い光が当たると、映った像が消えて影が立っていられなくなる。' },
    base_hp: 88,
    base_attack: 12,
    base_defense: 5,
    speed: 95,
    glyph: 'r',
    grants: [{ group: 'magic', key: 'dark', weight: 2 }, { group: 'abilities', key: 'charisma', weight: 1 }, { group: 'abilities', key: 'magical_power', weight: 1 }]
  },
  {
    id: 'night_lector',
    name: '夜帳の詠み手',
    element: 'dark',
    observed: '黒い布をまとった細身の人の形。足は床に着かず、紙をめくる音と低い声が続き、周りが暗くなる。',
    collapse: { element: 'light', observed: '強い光が当たると、布が薄れて声が途切れる。' },
    base_hp: 76,
    base_attack: 13,
    base_defense: 3,
    speed: 105,
    glyph: 'n',
    grants: [{ group: 'magic', key: 'dark', weight: 2 }, { group: 'abilities', key: 'academics', weight: 1 }]
  },
  {
    id: 'cinder_lizard',
    name: '燠火トカゲ',
    element: 'fire',
    observed: '腕ほどの長さの四足の体。灰色の鱗の下が赤く光り、這った床に焦げ跡と熱が残る。',
    collapse: { element: 'water', observed: '水を浴びると、鱗が剥がれて動きが止まる。' },
    base_hp: 78,
    base_attack: 12,
    base_defense: 4,
    speed: 110,
    glyph: 'l',
    grants: [{ group: 'magic', key: 'fire', weight: 2 }, { group: 'abilities', key: 'agility', weight: 1 }]
  },
  {
    id: 'ash_lantern',
    name: '灰燈ランタン',
    element: 'fire',
    observed: '灰の積もった鉄枠の吊り灯。支えが無いまま浮き、枠の中で橙の火が燃え、揺れるたびに熱い灰が落ちる。',
    collapse: { element: 'water', observed: '水が入ると、火が消えて床に落ちる。' },
    base_hp: 70,
    base_attack: 13,
    base_defense: 3,
    speed: 90,
    glyph: 'a',
    grants: [{ group: 'magic', key: 'fire', weight: 2 }, { group: 'abilities', key: 'magical_power', weight: 1 }]
  },
  {
    id: 'forge_hornet',
    name: '炉蜂',
    element: 'fire',
    observed: '拳ほどの羽虫。腹が赤く焼けた金属の色で、近づくと熱い風と低い唸りが届く。飛ぶのは速い。',
    collapse: { element: 'water', observed: '水がかかると、熱を失って床に落ちる。' },
    base_hp: 66,
    base_attack: 12,
    base_defense: 2,
    speed: 140,
    glyph: 'f',
    grants: [{ group: 'magic', key: 'fire', weight: 2 }, { group: 'abilities', key: 'agility', weight: 1 }]
  },
  {
    id: 'rime_newt',
    name: '霜鰭イモリ',
    element: 'water',
    observed: '湿った皮膚の四足の体。背の鰭に白い霜が付き、通った床が薄く凍って軋む。動きは遅い。',
    collapse: { element: 'earth', observed: '土砂に埋まると、干からびて動きが止まる。' },
    base_hp: 80,
    base_attack: 10,
    base_defense: 5,
    speed: 85,
    glyph: 'u',
    grants: [{ group: 'magic', key: 'water', weight: 2 }, { group: 'abilities', key: 'magical_power', weight: 1 }]
  },
  {
    id: 'tide_jelly',
    name: '潮泡クラゲ',
    element: 'water',
    observed: '透明な傘と長い触手。傘が縮むたびに泡が上がり、塩の匂いの水が滴る。膝の高さをゆっくり漂う。',
    collapse: { element: 'earth', observed: '土砂をかぶると、縮めなくなって床に落ちる。' },
    base_hp: 92,
    base_attack: 9,
    base_defense: 6,
    speed: 70,
    glyph: 'j',
    grants: [{ group: 'magic', key: 'water', weight: 2 }, { group: 'abilities', key: 'academics', weight: 1 }]
  },
  {
    id: 'mirror_carp',
    name: '鏡鯉',
    element: 'water',
    observed: '空中を泳ぐ大きな魚。濡れた鱗が周りの物を映し、尾を振ると水しぶきが飛ぶ。向きを変えるのが速い。',
    collapse: { element: 'earth', observed: '土砂をかぶると、息が詰まって床に落ちる。' },
    base_hp: 74,
    base_attack: 11,
    base_defense: 3,
    speed: 120,
    glyph: 'c',
    grants: [{ group: 'magic', key: 'water', weight: 2 }, { group: 'abilities', key: 'charisma', weight: 1 }]
  },
  {
    id: 'moss_armor',
    name: '苔鎧の従者',
    element: 'earth',
    observed: '苔の生えた石と鉄の鎧。中は空で、歩くと重い足音と湿った土の匂いがする。',
    collapse: { element: 'wind', observed: '強い風が吹き込むと、板が外れてばらばらになる。' },
    base_hp: 116,
    base_attack: 12,
    base_defense: 9,
    speed: 65,
    glyph: 'A',
    grants: [{ group: 'magic', key: 'earth', weight: 2 }, { group: 'abilities', key: 'strength', weight: 1 }]
  },
  {
    id: 'crystal_mole',
    name: '晶洞モグラ',
    element: 'earth',
    observed: '犬ほどの大きさの獣。前足の爪と背に透明な結晶が生え、床を掘る振動と石の砕ける音が先に届く。',
    collapse: { element: 'wind', observed: '強い風を受けると、背の結晶が抜けて倒れる。' },
    base_hp: 90,
    base_attack: 11,
    base_defense: 7,
    speed: 75,
    glyph: 'o',
    grants: [{ group: 'magic', key: 'earth', weight: 2 }, { group: 'abilities', key: 'strength', weight: 1 }, { group: 'abilities', key: 'academics', weight: 1 }]
  },
  {
    id: 'whistle_sprite',
    name: '風笛スプライト',
    element: 'wind',
    observed: '手のひらほどの透けた人の形。体の穴を空気が抜けて高い笛の音が鳴り、位置が絶えず変わる。',
    collapse: { element: 'fire', observed: '炎の熱に触れると、音が濁って輪郭が散る。' },
    base_hp: 66,
    base_attack: 10,
    base_defense: 2,
    speed: 140,
    glyph: 'q',
    grants: [{ group: 'magic', key: 'wind', weight: 2 }, { group: 'abilities', key: 'agility', weight: 1 }]
  },
  {
    id: 'draft_mantis',
    name: '風切カマキリ',
    element: 'wind',
    observed: '人の胸ほどの高さの虫。薄い前脚を振ると離れた塵まで切れ、短い風切り音が後に残る。',
    collapse: { element: 'fire', observed: '炎を浴びると、前脚が縮れて曲がる。' },
    base_hp: 84,
    base_attack: 13,
    base_defense: 3,
    speed: 135,
    glyph: 'd',
    grants: [{ group: 'magic', key: 'wind', weight: 2 }, { group: 'abilities', key: 'agility', weight: 1 }, { group: 'abilities', key: 'strength', weight: 1 }]
  }
];

export const bossArchetypes = [
  {
    id: 'aurora_regent',
    name: '極光の校庭主',
    element: 'light',
    observed: '天井に届く人の形。肩から光の幕が垂れて緑と白に色を変え、動くと床の影が一斉に向きを変える。足音は無い。',
    collapse: { element: 'dark', observed: '濃い影に包まれると、幕が途切れて体が縮む。' },
    base_hp: 260,
    base_attack: 22,
    base_defense: 13,
    speed: 95,
    glyph: 'R',
    boss: true,
    grants: [{ group: 'magic', key: 'light', weight: 4 }, { group: 'abilities', key: 'academics', weight: 2 }, { group: 'abilities', key: 'charisma', weight: 1 }]
  },
  {
    id: 'abyss_prefect',
    name: '深淵の寮監',
    element: 'dark',
    observed: '黒い外套をまとった背の高い人の形。近づくと耳が詰まって周りが暗くなり、腰に提げた何本もの鍵が低く鳴る。',
    collapse: { element: 'light', observed: '強い光を浴びると、外套が薄れて動きが鈍る。' },
    base_hp: 280,
    base_attack: 24,
    base_defense: 12,
    speed: 105,
    glyph: 'Y',
    boss: true,
    grants: [{ group: 'magic', key: 'dark', weight: 4 }, { group: 'abilities', key: 'charisma', weight: 2 }, { group: 'abilities', key: 'magical_power', weight: 1 }]
  },
  {
    id: 'volcanic_matron',
    name: '熔炉の大母',
    element: 'fire',
    observed: '腹に炉の口が開いた鉄の巨体。中で溶けた金属が白く光り、熱で周りの空気が揺れ、歩くと床が焦げる。',
    collapse: { element: 'water', observed: '大量の水を浴びると、熱を失って体に亀裂が走る。' },
    base_hp: 240,
    base_attack: 26,
    base_defense: 11,
    speed: 100,
    glyph: 'V',
    boss: true,
    grants: [{ group: 'magic', key: 'fire', weight: 4 }, { group: 'abilities', key: 'magical_power', weight: 2 }, { group: 'abilities', key: 'strength', weight: 1 }]
  },
  {
    id: 'leyline_colossus',
    name: '地脈の巨像',
    element: 'earth',
    observed: '天井に頭が届く岩の体。胸と腕に光る筋が走り、動くと床と壁が震えて小石が落ちる。動きは遅い。',
    collapse: { element: 'wind', observed: '強い風が吹き込むと、腕や胸の岩が外れて落ちる。' },
    base_hp: 340,
    base_attack: 23,
    base_defense: 16,
    speed: 70,
    glyph: 'L',
    boss: true,
    grants: [{ group: 'magic', key: 'earth', weight: 4 }, { group: 'abilities', key: 'strength', weight: 3 }]
  }
];

export function validateEnemyArchetypeIdentities(archetypes) {
  const ids = new Set();
  const glyphs = new Set();
  for (const archetype of archetypes) {
    if (!archetype.id) throw new Error('enemy archetype is missing id');
    if (!archetype.glyph) throw new Error(`enemy archetype ${archetype.id} is missing glyph`);
    if (ids.has(archetype.id)) throw new Error(`duplicate enemy archetype id: ${archetype.id}`);
    if (glyphs.has(archetype.glyph)) throw new Error(`duplicate enemy archetype glyph: ${archetype.glyph}`);
    ids.add(archetype.id);
    glyphs.add(archetype.glyph);
  }
}

function requireObservedText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
}

export function validateEnemyArchetypeObservations(archetypes) {
  for (const archetype of archetypes) {
    requireObservedText(archetype.observed, `enemy archetype ${archetype.id} observed`);
    requireObservedText(archetype.collapse?.observed, `enemy archetype ${archetype.id} collapse.observed`);
    const advantageous = advantageousElementAgainst(archetype.element);
    if (archetype.collapse.element !== advantageous) {
      throw new Error(`enemy archetype ${archetype.id} collapse.element must be ${advantageous}: ${archetype.collapse.element}`);
    }
  }
}

const allArchetypes = [...enemyArchetypes, ...bossArchetypes];
validateEnemyArchetypeIdentities(allArchetypes);
validateEnemyArchetypeObservations(allArchetypes);

const archetypeById = new Map(allArchetypes.map((archetype) => [archetype.id, archetype]));

export function enemyArchetype(id) {
  const archetype = archetypeById.get(id);
  if (!archetype) throw new Error(`unknown enemy archetype: ${id}`);
  return archetype;
}

// Floor depth scales an archetype's raw stats. Deeper floors are meaningfully
// more dangerous, which is what makes greed (descending further) a real choice.
export function scaledEnemyStats(archetype, floor) {
  const depth = difficultyFloorFor(floor) - 1;
  const scaledAttack = archetype.base_attack + depth;
  return {
    max_hp: archetype.base_hp + Math.round(archetype.base_hp * 0.38 * depth),
    attack: Math.round(scaledAttack * ENEMY_ATTACK_PRESSURE_MULTIPLIER),
    defense: archetype.base_defense + Math.floor(depth / 2),
    speed: archetype.speed
  };
}

// How many enemies populate a floor (grows with depth).
export function enemyCountForFloor(floor) {
  return 4 + difficultyFloorFor(floor);
}
