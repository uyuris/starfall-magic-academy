// 学園マップの見せ方の層。見せ方だけを持ち、仕組みは製品のものを操作して委譲する:
// - 舞台・そこにいる人・ピンの座標は、app.js が startAcademyMapLayer に渡す読み口から読む。
// - ピンの順序は製品の #academy-map-stage-layer のボタン列と1対1（読み口の nodes() と同じ順）。数が合わなければ落ちる。
// - ピンを押すと製品がそのまま目的画面（会話舞台は相手選び、購買・採取はそれぞれの画面）へ進む。右の顔の列から押したときは、
//   話したい人の印を持ち越して読み口の goToStage で対象舞台へ直接進む。
// - 着いた後の相手選びは、製品が開く #academy-map-companion-popup（この層の CSS で見えない）の候補のカードを読み、押すと製品の
//   カードを押す。閉じると製品の閉じるを押して、地図に留まる。
// - 左の印・学園と山林の札・週・印から開く画面は製品の要素そのもので、この層は CSS で配置と見た目だけを変える。
// - 相手選びは、舞台の絵を画面そのものにして、顔と字をその上の温墨に直に置く。閉じるは昼の標準アイコン（day-close-button）で、
//   名は aria-label に持たせる。
// - 顔の下の名は「・」の所でだけ折れる（「・」で切った語ごとに折れない一続きにする）。
// - 右の顔の列は、学園では名の頭の音の行（ア〜ワ）で絞れる。地図の絵はピンが印の列と顔の列の間に収まるいちばん大きい大きさに
//   し、絵の外は同じ絵をぼかした地で埋める。
// 層は製品の起動（タイトルを出すまで）が済んでから整い、製品が学園マップに着いたときに働き始める。

document.documentElement.classList.add('ap-page');

const layer = document.querySelector('#ap');
const pick = document.querySelector('#ap-pick');
const peopleFlow = layer.querySelector('.ap-people-flow');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
// 開く・閉じるは透明度とぼかしの移ろいだけ。閉じたパネルを hidden に戻すのは移ろいが済んでから（動きを減らす設定ではすぐ）。
const POPUP_FADE_MS = 420;

let product = null;
let nodes = [];
let chosenCharacterId = null;

function requireNode(selector) {
  const node = document.querySelector(selector);
  if (!node) throw new Error(`academy map layer: product node ${selector} is missing`);
  return node;
}

function productPins() {
  const pins = [...requireNode('#academy-map-stage-layer').children];
  if (pins.length !== nodes.length) {
    throw new Error(`academy map layer: ${pins.length} product pins for ${nodes.length} map nodes (the pin order no longer matches)`);
  }
  return pins;
}

// ── 人から選ぶ道 ───────────────────────────────────────────────────────────────────────────────────────────
// 先頭の「縁」印（面識・親しい人）と、名の頭の音の行。学園の人の名は片仮名で始まり、頭の字（濁音・半濁音・小書きを含む）がどの行にも無い名は落ちる。
const ACQUAINTANCE_ROW = '縁';
const INITIAL_AFFINITY = 25;
const KANA_ROWS = [
  ['ア', 'アイウエオヴァィゥェォ'],
  ['カ', 'カキクケコガギグゲゴ'],
  ['サ', 'サシスセソザジズゼゾ'],
  ['タ', 'タチツテトダヂヅデド'],
  ['ナ', 'ナニヌネノ'],
  ['ハ', 'ハヒフヘホバビブベボパピプペポ'],
  ['マ', 'マミムメモ'],
  ['ヤ', 'ヤユヨャュョ'],
  ['ラ', 'ラリルレロ'],
  ['ワ', 'ワヲン']
];
const peopleIndex = layer.querySelector('.ap-people-index');
let indexRow = null;

function isAcquaintance(person) {
  return person.isBuddy === true || person.has_conversation_history === true || person.affinity !== INITIAL_AFFINITY;
}

function kanaRowOf(displayName) {
  const row = KANA_ROWS.find(([, heads]) => heads.includes(displayName[0]));
  if (!row) throw new Error(`academy map layer: the name ${JSON.stringify(displayName)} does not start with a kana of the index rows`);
  return row[0];
}

function matchesIndexRow(person, row) {
  return row === ACQUAINTANCE_ROW ? isAcquaintance(person) : kanaRowOf(person.displayName) === row;
}

// 舞台ピンの状態を同期する:
// - 学園で「縁」または「ア〜ワ」を絞り込み中のときは、該当生徒が 1 人以上いる舞台ピンだけを強調し他を減光する。
// - 通常表示（絞り込み解除中・学園）では、バディー（isBuddy === true）がいる舞台ピンだけに淡い光輪を添える。
// - 山林・解除時・再描画時には stale な強調・減光・バディー光輪を残さない。
function syncPinStates(indexed) {
  const stageLayer = requireNode('#academy-map-stage-layer');
  const pins = productPins();
  const filtering = indexed && indexRow !== null;
  stageLayer.classList.toggle('ap-pins-filtered', filtering);
  if (filtering) stageLayer.dataset.apFilterRow = indexRow;
  else delete stageLayer.dataset.apFilterRow;
  pins.forEach((pin, index) => {
    const occupants = nodes[index].occupants;
    const matched = filtering && occupants.some((person) => matchesIndexRow(person, indexRow));
    const hasBuddy = indexed && occupants.some((person) => person.isBuddy === true);
    pin.classList.toggle('ap-pin-matched', matched);
    pin.classList.toggle('ap-pin-buddy', hasBuddy);
  });
}

// 舞台はピンの上から下（同じ高さなら左から）の順に並べ、舞台ごとの顔をひとまとまりにする。収まらない分は列の中でスクロールする。
// 縁または頭の音の行を選んでいる間は、該当する人だけを（縁はバディー優先→好感度降順→名昇順、行は名昇順）一列に並べ、顔の脇に名（「・」の前の語）を添える。
// 縁・頭の音の行は学園だけ（山林の列はいま居る舞台の生き物だけで、名は漢字）。
function renderPeople() {
  const indexed = product.region() === 'academy';
  const occupants = nodes.flatMap((node, index) => node.occupants.map((person) => ({ person, node, index })));
  const rowCounts = new Map([
    [ACQUAINTANCE_ROW, 0],
    ...KANA_ROWS.map(([row]) => [row, 0])
  ]);
  if (indexed) {
    for (const { person } of occupants) {
      if (isAcquaintance(person)) {
        rowCounts.set(ACQUAINTANCE_ROW, rowCounts.get(ACQUAINTANCE_ROW) + 1);
      }
      const row = kanaRowOf(person.displayName);
      rowCounts.set(row, rowCounts.get(row) + 1);
    }
  }
  if (!indexed || (indexRow !== null && rowCounts.get(indexRow) === 0)) indexRow = null;
  syncPinStates(indexed);
  renderIndex(indexed, rowCounts);
  peopleFlow.classList.toggle('is-indexed', indexRow !== null);
  layer.classList.toggle('has-people', occupants.length > 0);
  if (indexRow !== null) {
    const collator = new Intl.Collator('ja');
    const row = indexRow === ACQUAINTANCE_ROW
      ? occupants
          .filter(({ person }) => isAcquaintance(person))
          .sort((a, b) => (
            Number(b.person.isBuddy) - Number(a.person.isBuddy)
            || b.person.affinity - a.person.affinity
            || collator.compare(a.person.displayName, b.person.displayName)
          ))
      : occupants
          .filter(({ person }) => kanaRowOf(person.displayName) === indexRow)
          .sort((a, b) => collator.compare(a.person.displayName, b.person.displayName));
    peopleFlow.replaceChildren(...row.map(({ person, node, index }) => {
      const button = personButton(person, node, index, indexed);
      const name = document.createElement('span');
      name.className = 'ap-person-name';
      name.textContent = person.displayName.split('・')[0];
      button.append(name);
      return button;
    }));
    return;
  }
  const groups = nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => node.occupants.length > 0)
    .sort((a, b) => a.node.point.y - b.node.point.y || a.node.point.x - b.node.point.x);
  peopleFlow.replaceChildren(...groups.map(({ node, index }) => {
    const group = document.createElement('div');
    group.className = 'ap-people-group';
    group.dataset.nodeIndex = String(index);
    group.append(...node.occupants.map((person) => personButton(person, node, index, indexed)));
    return group;
  }));
}

function personButton(person, node, index, indexed) {
  const button = faceButton(person, 'ap-person');
  button.dataset.nodeIndex = String(index);
  if (indexed) button.dataset.kanaRow = kanaRowOf(person.displayName);
  button.setAttribute('aria-label', `${person.displayName}（${node.displayName}）`);
  return button;
}

// 縁と頭の音の行の印: 字だけのボタンを縦に並べ、対象が 0 人の印は押せない。選んでいる印をもう一度押すと全員の列に戻る。
function renderIndex(indexed, rowCounts) {
  peopleIndex.hidden = !indexed;
  const rows = indexed ? [ACQUAINTANCE_ROW, ...KANA_ROWS.map(([row]) => row)] : [];
  peopleIndex.replaceChildren(...rows.map((row) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ap-people-index-row';
    button.dataset.row = row;
    button.textContent = row;
    if (row === ACQUAINTANCE_ROW) button.setAttribute('aria-label', '面識・親しい人');
    button.disabled = rowCounts.get(row) === 0;
    button.setAttribute('aria-pressed', String(row === indexRow));
    return button;
  }));
}

peopleIndex.addEventListener('click', (event) => {
  const button = event.target.closest('.ap-people-index-row');
  if (!button || button.disabled) return;
  indexRow = indexRow === button.dataset.row ? null : button.dataset.row;
  lightNode(null);
  renderPeople();
  peopleFlow.scrollTop = 0;
});

// 顔の下の名: 「・」で切った語ごとに折れない一続きにし、行は語の間（「・」の後ろ）でだけ替わる。
function faceName(displayName) {
  const name = document.createElement('span');
  name.className = 'ap-face-name';
  displayName.split('・').forEach((part, index, parts) => {
    if (index > 0) name.append(document.createElement('wbr'));
    const word = document.createElement('span');
    word.className = 'ap-face-name-word';
    word.textContent = index < parts.length - 1 ? `${part}・` : part;
    name.append(word);
  });
  return name;
}

function faceButton(person, className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.dataset.characterId = person.characterId;
  button.classList.toggle('is-buddy', person.isBuddy);
  button.classList.toggle('is-enemy', person.isEnemy);
  button.classList.toggle('is-creature', person.isCreature);
  const face = document.createElement('img');
  face.src = person.faceUrl;
  face.alt = '';
  face.decoding = 'async';
  button.append(face);
  return button;
}

// 顔に指を乗せると、その人のいる舞台のピンが光り、ほかのピンは沈む。ピンに指を乗せると、そこにいる人の顔が強調表示される。
function lightNode(index) {
  const pins = productPins();
  requireNode('#academy-map-stage-layer').classList.toggle('ap-pins-quiet', index !== null);
  pins.forEach((pin, pinIndex) => pin.classList.toggle('ap-pin-lit', pinIndex === index));
  // 列の子（舞台のまとまり、または頭の音で並べた一人ずつ）のうち、その舞台のものが強調表示される。
  for (const entry of peopleFlow.children) entry.classList.toggle('is-lit', entry.dataset.nodeIndex === String(index));
}

peopleFlow.addEventListener('pointerover', (event) => {
  const person = event.target.closest('.ap-person');
  if (person) lightNode(Number(person.dataset.nodeIndex));
});
peopleFlow.addEventListener('pointerleave', () => lightNode(null));
peopleFlow.addEventListener('focusin', (event) => {
  const person = event.target.closest('.ap-person');
  if (person) lightNode(Number(person.dataset.nodeIndex));
});
peopleFlow.addEventListener('focusout', () => lightNode(null));
peopleFlow.addEventListener('click', (event) => {
  const person = event.target.closest('.ap-person');
  if (!person) return;
  const node = nodes[Number(person.dataset.nodeIndex)];
  if (!node) throw new Error(`academy map layer: no map node at index ${person.dataset.nodeIndex}`);
  chosenCharacterId = person.dataset.characterId;
  lightNode(null);
  product.goToStage(node.id);
});

// ── 場所から選ぶ道（製品のピン） ─────────────────────────────────────────────────────────────────────────────
function bindPins() {
  const stageLayer = requireNode('#academy-map-stage-layer');
  stageLayer.addEventListener('click', (event) => {
    const pin = event.target.closest('.academy-map-node');
    if (!pin) return;
    chosenCharacterId = null;
    lightNode(null);
  }, true);
  stageLayer.addEventListener('pointerover', (event) => {
    const pin = event.target.closest('.academy-map-node');
    if (pin) lightNode(productPins().indexOf(pin));
  });
  stageLayer.addEventListener('pointerleave', () => lightNode(null));
  // 製品がピンを置き直したら（地域の切り替え・移動の後の描き直し）、舞台と人を読み直す。
  new MutationObserver(() => syncFromProduct()).observe(stageLayer, { childList: true });
}

function syncFromProduct() {
  nodes = product.nodes();
  productPins();
  document.documentElement.dataset.apRegion = product.region();
  fitMap();
  renderPeople();
  lightNode(null);
}

// 地図を画面そのものに近づける: 地図の絵の大きさは、ピンの左右の端（地図の中の割合）が左の印の列と右の顔の列の間に収まる
// いちばん大きい大きさ（画面の高さまで）で、CSS がこの二つの割合から決める。地図の絵の縁の外は、同じ絵（製品が地図に敷く
// 背景そのもの）をぼかして沈めた地で埋める。
function fitMap() {
  const xs = nodes.map((node) => node.point.x);
  if (xs.length === 0) throw new Error(`academy map layer: no map pins in region ${product.region()}`);
  const root = document.documentElement.style;
  root.setProperty('--ap-pin-x0', String(Math.min(...xs)));
  root.setProperty('--ap-pin-x1', String(Math.max(...xs)));
  const art = getComputedStyle(requireNode('#academy-map-screen .academy-map-canvas')).backgroundImage;
  if (!art.includes('url(')) throw new Error(`academy map layer: the product map canvas has no map art (${art})`);
  root.setProperty('--ap-map-art', art);
}

// ── パネルの開閉 ───────────────────────────────────────────────────────────────────────────────────────────
const closeTimers = new WeakMap();

function showPopup(popup) {
  clearTimeout(closeTimers.get(popup));
  popup.hidden = false;
  void popup.offsetWidth;
  popup.classList.add('is-open');
  document.documentElement.classList.add('ap-popup-open');
}

function hidePopup(popup) {
  popup.classList.remove('is-open');
  if (!pick.classList.contains('is-open')) {
    document.documentElement.classList.remove('ap-popup-open');
  }
  const delay = reducedMotion.matches ? 0 : POPUP_FADE_MS;
  closeTimers.set(popup, setTimeout(() => { popup.hidden = true; }, delay));
}

function setArt(popup, node) {
  popup.querySelector('.ap-popup-art').style.backgroundImage = `url('${node.backgroundUrl}')`;
}

function syncChosen(container) {
  container.classList.toggle('has-chosen', chosenCharacterId !== null);
  for (const button of container.children) {
    const chosen = button.dataset.characterId === chosenCharacterId;
    button.classList.toggle('is-chosen', chosen);
  }
}

// ── 相手選び（製品の相手選択パネルが開いたら、その候補で開く） ───────────────────────────────────────────────
function productCompanionPopup() {
  return requireNode('#academy-map-companion-popup');
}

function openPick() {
  const productBody = requireNode('#academy-map-companion-popup-body');
  const node = nodes.find((entry) => entry.id === product.currentLocationId());
  if (!node) throw new Error(`academy map layer: the arrived stage ${product.currentLocationId()} is not on the map`);
  setArt(pick, node);
  pick.querySelector('.ap-popup-name').textContent = requireNode('#academy-map-companion-popup-stage').textContent;
  const cards = [...productBody.querySelectorAll('button.academy-map-companion-card[data-character-id]')];
  const occupantById = new Map(node.occupants.map((person) => [person.characterId, person]));
  const faces = pick.querySelector('.ap-pick-faces');
  faces.replaceChildren(...cards.map((card) => {
    const person = occupantById.get(card.dataset.characterId);
    if (!person) throw new Error(`academy map layer: companion ${card.dataset.characterId} is not among the stage's people`);
    const button = faceButton(person, 'ap-pick-face');
    button.append(faceName(person.displayName));
    return button;
  }));
  if (chosenCharacterId !== null && !occupantById.has(chosenCharacterId)) chosenCharacterId = null;
  syncChosen(faces);
  faces.hidden = cards.length === 0;
  const empty = pick.querySelector('.ap-pick-empty');
  const productEmpty = productBody.querySelector('.academy-map-companion-empty');
  empty.hidden = !productEmpty;
  empty.textContent = productEmpty ? productEmpty.textContent : '';
  showPopup(pick);
}

pick.querySelector('.ap-pick-faces').addEventListener('click', (event) => {
  const face = event.target.closest('.ap-pick-face');
  if (!face) return;
  const card = requireNode('#academy-map-companion-popup-body').querySelector(`button.academy-map-companion-card[data-character-id="${CSS.escape(face.dataset.characterId)}"]`);
  if (!card) throw new Error(`academy map layer: product companion card ${face.dataset.characterId} is missing`);
  chosenCharacterId = null;
  hidePopup(pick);
  card.click();
});

function closePick() {
  if (pick.hidden) return;
  chosenCharacterId = null;
  hidePopup(pick);
  const closer = productCompanionPopup().querySelector('[data-am-companion-close]');
  if (!closer) throw new Error('academy map layer: product companion close is missing');
  if (!productCompanionPopup().hidden) closer.click();
}

for (const closer of layer.querySelectorAll('[data-ap-close]')) {
  closer.addEventListener('click', () => closePick());
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!pick.hidden) closePick();
});

function bindCompanionPopup() {
  const popup = productCompanionPopup();
  new MutationObserver(() => {
    if (!popup.hidden) {
      syncFromProduct();
      openPick();
    } else if (pick.classList.contains('is-open')) {
      chosenCharacterId = null;
      hidePopup(pick);
    }
  }).observe(popup, { attributes: true, attributeFilter: ['hidden'] });
}

// ── 左の印の名（製品の札の字は CSS で消すので、読み上げの名をボタンに持たせる） ─────────────────────────────────
function nameRailButtons() {
  for (const button of document.querySelectorAll('.academy-map-category-button')) {
    const label = button.querySelector('.academy-map-category-label');
    if (!label) throw new Error('academy map layer: product rail label is missing');
    button.setAttribute('aria-label', label.textContent);
  }
}

// ── 起動: 製品の起動（タイトルを出すまで）が済んだら印を整え、製品が学園マップに着くのを待つ ─────────────────────────
function waitForProductBoot() {
  return new Promise((resolve) => {
    const check = () => {
      if (document.querySelector('#journey')?.dataset.journeyReady === 'true') {
        resolve();
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
}

function waitForMapArrival() {
  return new Promise((resolve) => {
    const check = () => {
      if (document.querySelector('#academy-map-screen.active') && requireNode('#academy-map-stage-layer').children.length > 0) {
        resolve();
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
}

async function start(reading) {
  await waitForProductBoot();
  product = reading;
  nameRailButtons();
  bindPins();
  bindCompanionPopup();
  await waitForMapArrival();
  syncFromProduct();
  layer.dataset.apReady = 'true';
}

// reading: app.js の読み口（region・currentLocationId・nodes・goToStage）。
export function startAcademyMapLayer(reading) {
  start(reading).catch((error) => {
    layer.dataset.apReady = 'failed';
    throw error;
  });
}
