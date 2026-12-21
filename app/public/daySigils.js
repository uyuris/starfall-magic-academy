// 昼の学院系画面で共有する単色線画 SVG シンボル（daySigils.svg）のローダと生成ヘルパ。
// 画面非依存の共通 store（#day-sigil-symbols）へ閉集合シンボルを格納し、各昼画面が <use href="#day-sigil-<id>"> で引く。
// 名の集まりの正本は DAY_SIGIL_IDS で、daySigils.svg の day-sigil-* の symbol も同じ集まりを持つ。
// 昼の印のボタン（dressDaySigilButton）の見た目は daySigils.css が持つ。

const SVG_NS = 'http://www.w3.org/2000/svg';
const DAY_SIGILS_URL = '/daySigils.svg';
const DAY_SIGIL_STORE_SELECTOR = '#day-sigil-symbols';

export const DAY_ABILITY_SIGIL_KEYS = Object.freeze([
  'light',
  'dark',
  'fire',
  'water',
  'earth',
  'wind',
  'strength',
  'agility',
  'academics',
  'magical_power',
  'charisma'
]);

export const DAY_SIGIL_IDS = Object.freeze([
  ...DAY_ABILITY_SIGIL_KEYS,
  'harvest',
  'go',
  'give',
  'dispose',
  'play',
  'stop',
  'bell',
  'heal',
  'retry',
  'compose',
  'quill',
  'written',
  'materials',
  'direction',
  'guidance',
  'skeleton',
  'use',
  'sell',
  'sell-all',
  'end-talk',
  'hub-return',
  'step-back',
  'retreat',
  'unequip',
  'reset-selection'
]);

const DAY_ABILITY_SIGIL_KEY_SET = new Set(DAY_ABILITY_SIGIL_KEYS);
const DAY_SIGIL_ID_SET = new Set(DAY_SIGIL_IDS);

function requireDaySigilStore() {
  const store = document.querySelector(DAY_SIGIL_STORE_SELECTOR);
  if (!store) {
    throw new Error(`day sigils: store ${DAY_SIGIL_STORE_SELECTOR} is missing`);
  }
  return store;
}

export async function loadDaySigils() {
  const response = await fetch(DAY_SIGILS_URL);
  if (!response.ok) {
    throw new Error(`day sigils: ${DAY_SIGILS_URL} answered ${response.status}`);
  }
  const sheet = new DOMParser().parseFromString(await response.text(), 'image/svg+xml');
  if (sheet.querySelector('parsererror')) {
    throw new Error(`day sigils: ${DAY_SIGILS_URL} is not an SVG`);
  }
  const symbols = Array.from(sheet.documentElement.querySelectorAll(':scope > symbol[id^="day-sigil-"]'));
  const symbolIds = new Set(symbols.map((symbol) => symbol.id));
  const missing = DAY_SIGIL_IDS.filter((id) => !symbolIds.has(`day-sigil-${id}`));
  if (missing.length > 0) {
    throw new Error(`day sigils: ${DAY_SIGILS_URL} is missing symbols: ${missing.join(', ')}`);
  }
  requireDaySigilStore().replaceChildren(
    ...symbols.map((symbol) => document.importNode(symbol, true))
  );
}

export function createDaySigilSvg(id, className) {
  if (typeof id !== 'string' || !DAY_SIGIL_ID_SET.has(id)) {
    throw new Error(`day sigils: unknown day sigil id ${JSON.stringify(id)}`);
  }
  if (className !== undefined && (typeof className !== 'string' || className.trim().length === 0)) {
    throw new Error(`day sigils: className must be a non-empty string when provided, got ${JSON.stringify(className)}`);
  }
  const symbolId = `day-sigil-${id}`;
  const store = requireDaySigilStore();
  const symbol = store.querySelector(`#${CSS.escape(symbolId)}`);
  if (!(symbol instanceof SVGSymbolElement)) {
    throw new Error(`day sigils: no loaded day sigil symbol ${JSON.stringify(symbolId)}`);
  }
  const viewBox = symbol.getAttribute('viewBox');
  if (!viewBox) {
    throw new Error(`day sigils: day sigil symbol ${JSON.stringify(symbolId)} has no viewBox`);
  }
  const sigil = document.createElementNS(SVG_NS, 'svg');
  if (className !== undefined) {
    sigil.setAttribute('class', className.trim());
  }
  sigil.setAttribute('viewBox', viewBox);
  sigil.setAttribute('aria-hidden', 'true');
  sigil.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${symbolId}`);
  sigil.append(use);
  return sigil;
}

// ボタンを昼の印のボタンにする（名前は aria-label・中身は印だけ）。夜の dressSigilButton（hubTerrace.js）と同じ形。
export function dressDaySigilButton(button, id, name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error(`day sigils: ${button.className || button.localName} has no name to read out`);
  }
  const sigil = createDaySigilSvg(id, `day-sigil day-sigil-${id}`);
  button.setAttribute('aria-label', name.trim());
  button.classList.add('day-sigil-button');
  button.replaceChildren(sigil);
  return button;
}

export function dayAbilitySigilLabel(key, name) {
  if (typeof key !== 'string' || !DAY_ABILITY_SIGIL_KEY_SET.has(key)) {
    throw new Error(`day sigils: unknown day ability sigil key ${JSON.stringify(key)}`);
  }
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(`day sigils: day ability sigil label requires a non-empty name for ${JSON.stringify(key)}`);
  }
  const label = document.createElement('span');
  label.setAttribute('role', 'img');
  label.setAttribute('aria-label', name);
  label.append(createDaySigilSvg(key, `terrace-sigil terrace-sigil-ability terrace-sigil-${key}`));
  return label;
}
