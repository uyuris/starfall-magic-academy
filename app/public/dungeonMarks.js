// ダンジョンの印: 盤の下り階段・のぼり階段（各階の入口）・宝箱・主人公の紋と、入る前の持ち物の武器・護符・消耗品・入場の口は、
// 描き込みの透過 PNG（assets/canonical/dungeon/icons/）を <img> の文字列で返す。同行の印・魔法と操作のアイコンは SVG の文字列で返す。
// どれも DOM にも CSS にも触れない純関数で、配置先（升目・駒・柱の行・入る前の画面）の大きさは置く側の CSS が class（dm・dm-<名>）で決める。
//
// 盤の印は床と壁と同じ真上からの視点の絵。照度の三つの濃さ（照度範囲・一度見た所・まだ見ていない所）への従い方は置く側の CSS が
// 升目の class で持ち、印ごとに見え方を分けない。SVG の印が defs（gradient・filter）を持たないのは、同じ印が同じ文書に何度も置かれ、
// 見えない升目（display:none）の中の定義を他の印が参照すると描けなくなるため。濃淡は色と不透明度を重ねて作る。

const DUNGEON_ICON_DIR = '/canonical/dungeon/icons';
// 絵の印の名（dm-<名> の class）→ 格納先の PNG の名。名の集まりは閉じていて、外の名は投げる。
const DUNGEON_ICONS = Object.freeze({
  'stairs-down': 'dungeon_stairs_down',
  'stairs-up': 'dungeon_stairs_up',
  chest: 'dungeon_chest',
  crest: 'hero_crest',
  sword: 'equip_sword',
  staff: 'equip_staff',
  wand: 'equip_wand',
  charm: 'equip_charm',
  vial: 'consumable_vial',
  dive: 'dungeon_dive'
});

// 絵の印の PNG の URL。
export function dungeonIconUrl(name) {
  if (!Object.prototype.hasOwnProperty.call(DUNGEON_ICONS, name)) throw new Error(`dungeon icon: unknown name ${JSON.stringify(name)}`);
  return `${DUNGEON_ICON_DIR}/${DUNGEON_ICONS[name]}.png`;
}

// 絵の印を一つ、<img> の文字列で返す。読み上げは置く側が持つので alt は空。
export function dungeonIcon(name) {
  return `<img class="dm dm-${name}" src="${dungeonIconUrl(name)}" alt="" draggable="false" decoding="async">`;
}

// 武器の種類（weapon_type）→ 絵の印の名。
export const DUNGEON_WEAPON_ICONS = Object.freeze({ sword: 'sword', staff: 'staff', short_rod: 'wand' });

const round = (value) => Math.round(value * 100) / 100;
const at = (cx, cy, r, deg) => {
  const rad = (deg * Math.PI) / 180;
  return `${round(cx + r * Math.cos(rad))} ${round(cy + r * Math.sin(rad))}`;
};

const AMBER = '#f0b24a';

// 同行の印: 結ばれた二つの琥珀の輪と、上に輝く星。相棒と探索するときは輪が重なって結ばれ、ひとりで探索するときは置く側の CSS が二つの輪を
// 左右へ離し（dm-tether-ring--left・--right を横へ送る）、星を薄くする。輪の形は一つだけで、結ぶ・ほどくの間は置く側が動かす。
export function companyTetherSvg() {
  return [
    '<svg class="dm dm-tether" viewBox="0 0 32 32" aria-hidden="true" focusable="false">',
    `<circle class="dm-tether-ring dm-tether-ring--left" cx="12.5" cy="17" r="6" fill="none" stroke="${AMBER}" stroke-width="1.6"/>`,
    `<circle class="dm-tether-ring dm-tether-ring--right" cx="19.5" cy="17" r="6" fill="none" stroke="${AMBER}" stroke-width="1.6"/>`,
    `<path class="dm-tether-star" d="M16 3.4 L16.6 5 L18.2 5.6 L16.6 6.2 L16 7.8 L15.4 6.2 L13.8 5.6 L15.4 5 Z" fill="${AMBER}"/>`,
    '</svg>'
  ].join('');
}

// 魔法と右の柱の操作のアイコン（FS-20261202-90）: 闘技会の会場のアイコン（venueSigils.svg）と同じ 32 の升の線画で、線の太さと丸い端を
// 揃え、どれも中心近くに小さな四つの角の星を一つ置く。色の literal は持たず、線も塗りも currentColor を使うので、置く側の CSS が
// color で色を決める（押せる・押せない・効果が続く間の見え分けも置く側が持つ）。同行の印と同じく defs を持たない。
const sigilStroke = (width) => `fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"`;
const SIGIL_STROKE = sigilStroke(2);
const SIGIL_FILL = 'fill="currentColor"';
// 四つの角の小さな星（中心・半径）。会場のアイコンの金の光と同じ形。
function sparkPath(cx, cy, r) {
  const k = r * 0.3;
  return `M${cx} ${cy - r} L${round(cx + k)} ${round(cy - k)} L${cx + r} ${cy} L${round(cx + k)} ${round(cy + k)} L${cx} ${cy + r} L${round(cx - k)} ${round(cy + k)} L${cx - r} ${cy} L${round(cx - k)} ${round(cy - k)} Z`;
}
const spark = (cx, cy, r) => `<path d="${sparkPath(cx, cy, r)}" ${SIGIL_FILL}/>`;
const sigil = (className, body) => [
  `<svg class="dm dm-sigil ${className}" viewBox="0 0 32 32" aria-hidden="true" focusable="false">`,
  ...body,
  '</svg>'
].join('');

const SPELL_SIGILS = {
  // 光: 灯の輪から八方へ伸びる光の筋。
  light: () => {
    const rays = [];
    for (let i = 0; i < 8; i += 1) {
      const deg = -90 + i * 45;
      rays.push(`M${at(16, 16, 8.5, deg)} L${at(16, 16, i % 2 === 0 ? 13.5 : 12, deg)}`);
    }
    return [`<circle cx="16" cy="16" r="5.5" ${SIGIL_STROKE}/>`, `<path d="${rays.join(' ')}" ${SIGIL_STROKE}/>`, spark(16, 16, 2.2)];
  },
  // 闇: 細い三日月と、その懐に輝く星。
  dark: () => [`<path d="M20.5 5.5 A11 11 0 1 0 26.5 20 A8.5 8.5 0 1 1 20.5 5.5 Z" ${SIGIL_STROKE}/>`, spark(19.5, 15, 2.6)],
  // 火: 二つに分かれて立つ炎と、根もとの光。
  fire: () => [
    `<path d="M16 4 C18.5 8.5 23.5 11 23.5 18 A7.5 7.5 0 0 1 8.5 18 C8.5 13.5 11 11.5 12.5 9 C13 12 14.5 13 15.5 13.5 C15 10 15 7 16 4 Z" ${SIGIL_STROKE}/>`,
    spark(16, 20.5, 2.4)
  ],
  // 水: 一粒の雫と、その下に広がる波紋。
  water: () => [
    `<path d="M16 4 C19.5 9 22.5 12.5 22.5 16.5 A6.5 6.5 0 0 1 9.5 16.5 C9.5 12.5 12.5 9 16 4 Z" ${SIGIL_STROKE}/>`,
    `<path d="M6 27 C9 25 11 25 14 27 M18 27 C21 25 23 25 26 27" ${SIGIL_STROKE}/>`,
    spark(16, 17, 2.2)
  ],
  // 土: 地の線の上に並ぶ二つの結晶の峰。
  earth: () => [
    `<path d="M5 25 H27 M7.5 25 L13 9 L18.5 25 M15.5 25 L21 14 L25.5 25 M13 9 V25" ${SIGIL_STROKE}/>`,
    spark(21, 20.5, 2)
  ],
  // 風: 渦を巻いて流れる三本の筋。
  wind: () => [
    `<path d="M4 11.5 H18.5 A3.5 3.5 0 1 0 15 8 M4 17 H24.5 A3.5 3.5 0 1 1 21 20.5 M7 22.5 H14" ${SIGIL_STROKE}/>`,
    spark(25, 9, 2)
  ],
  // 癒し: 柔らかな輪の中の十字。
  heal: () => [
    `<circle cx="16" cy="16" r="11" ${SIGIL_STROKE}/>`,
    `<path d="M16 9.5 V22.5 M9.5 16 H22.5" ${sigilStroke(3)}/>`,
    spark(26, 6, 2)
  ],
  // 貫通: 二つの輪を一本の矢が貫いて抜ける。
  pierce: () => [
    `<circle cx="13" cy="19" r="4" ${SIGIL_STROKE}/>`,
    `<circle cx="20" cy="12" r="4" ${SIGIL_STROKE}/>`,
    `<path d="M4.5 27.5 L26.5 5.5 M19.5 5.5 H26.5 V12.5" ${SIGIL_STROKE}/>`,
    spark(7.5, 9, 2)
  ],
  // 回避: 身をかわした後に残る三つの弧と、抜けた先の星。
  evasion: () => [
    `<path d="M9 6.5 A11 11 0 0 0 9 25.5 M13.5 9 A8 8 0 0 0 13.5 23 M18 11.5 A5 5 0 0 0 18 20.5" ${SIGIL_STROKE}/>`,
    spark(24.5, 16, 3)
  ]
};

const CONTROL_SIGILS = {
  // 操作の案内: 上下左右の四つの鍵の並び。
  guide: () => [
    `<rect x="12.5" y="4.5" width="7" height="7" rx="1.5" ${SIGIL_STROKE}/>`,
    `<rect x="4" y="13.5" width="7" height="7" rx="1.5" ${SIGIL_STROKE}/>`,
    `<rect x="12.5" y="13.5" width="7" height="7" rx="1.5" ${SIGIL_STROKE}/>`,
    `<rect x="21" y="13.5" width="7" height="7" rx="1.5" ${SIGIL_STROKE}/>`,
    `<path d="M10 26.5 H22" ${SIGIL_STROKE}/>`,
    spark(16, 8, 1.6)
  ],
  // 戦況の記録を開く・閉じる: 巻物と、その上の書き付けの行。
  history: () => [
    `<path d="M9 5 H24 A2.5 2.5 0 0 1 24 10 H22 V25 A2.5 2.5 0 0 1 19.5 27.5 H7 A2.5 2.5 0 0 1 7 22.5 H9 Z M9 22.5 V5 A2.5 2.5 0 0 0 6.5 7.5 V8" ${SIGIL_STROKE}/>`,
    `<path d="M12.5 11 H18.5 M12.5 15 H18.5 M12.5 19 H16" ${SIGIL_STROKE}/>`,
    spark(25.5, 20.5, 1.8)
  ]
};

// 魔法のアイコンの種類: 6 属性（server の castable_elements の element と同じ key）と、癒し・貫通・回避。
export const DUNGEON_SPELL_SIGIL_KINDS = Object.freeze(Object.keys(SPELL_SIGILS));
// 右の柱の操作のアイコンの種類: 操作の案内・戦況の記録の開閉。
export const DUNGEON_CONTROL_SIGIL_KINDS = Object.freeze(Object.keys(CONTROL_SIGILS));

// 魔法のアイコン。kind が DUNGEON_SPELL_SIGIL_KINDS の外なら throw。
export function dungeonSpellSigilSvg(kind) {
  if (!Object.hasOwn(SPELL_SIGILS, kind)) throw new Error(`unknown dungeon spell sigil: ${JSON.stringify(kind)}`);
  return sigil(`dm-spell dm-spell--${kind}`, SPELL_SIGILS[kind]());
}

// 右の柱の操作のアイコン。kind が DUNGEON_CONTROL_SIGIL_KINDS の外なら throw。
export function dungeonControlSigilSvg(kind) {
  if (!Object.hasOwn(CONTROL_SIGILS, kind)) throw new Error(`unknown dungeon control sigil: ${JSON.stringify(kind)}`);
  return sigil(`dm-control dm-control--${kind}`, CONTROL_SIGILS[kind]());
}
