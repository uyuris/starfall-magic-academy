// 昼の会話画面の見せ方の層。見せ方だけを持ち、会話の中身・進み方・送信・終了・SSE は製品のまま委譲する（製品の要素を押し、製品の描いた
// 言葉を読む）。app.js が #conversation-day-screen の data-conversation-kind に会話の種類を立てる — 学園マップから相手を選んで
// 入る会話（学園の人・山林の生き物）は field、依頼は errand、研究会は study-circle、ホムンクルスは atelier、出来事は event。印の立った
// 会話はどれも一つの形で見せ、種類ごとに違うのは地にする場所の絵と場所の名だけ。印が無い会話（卒業）では何も描かず何も押さず、
// 製品の要素への手入れはすべて元に戻す:
// - 地: 会話の画面に着いたら、いまの会話の舞台（app.js の読み口の conversationStage()）の絵を --cl-stage-art に置く。
//   ホムンクルスは錬成室の絵、依頼・研究会はそれぞれの舞台、学園の会話と出来事はいま居る舞台（出来事はイベントの場所）の横長の絵。
//   札の部屋から着いたときは部屋の絵（conversationArrivalArt()）で着き、舞台の絵が違えば人が現れるあいだに溶け替わる。
//   会話の途中で場所が移ったら（app.js が stageMoves() を呼ぶ）、人を光へ溶かし、地と名を新しい場所へ置き直し、人を現す。
//   移動を通知したターンが失敗したら（app.js が stageReturns() を呼ぶ）、地と名がいる場所と違うときだけ、同じ見せ方でいる場所へ戻す。
//   会話の途中で場所が移るのはいま居る舞台を地にする会話（field・event）だけで、ほかの種類で移れば落ちる。
//   行先は地図のピンの外（山林・雪の中庭）にもなり得るので、地は地図のピンではなく舞台そのものから引く。絵の無い舞台は落ちる。
// - 舞台の名: 週の字の脇にその舞台の名を置き、押すと製品の額のボタン（#conversation-day-stage-image・この層では見えない）を押して、
//   製品の舞台の詳細の小窓を開く。
// - 顔: 製品が言葉ごとに描く顔（.message-face）は CSS で隠し、いちばん新しい相手の言葉の顔の絵と名を読んで、一人の人に移す。人は
//   製品の言葉の欄（.conversation-day-chat-panel）の中へ移し、CSS が左下の隅（左の印の列のすぐ右・言葉の列の左）に立たせる。絵が
//   替わるたびに二枚の層を透明度で溶け替える（動きを減らす設定では CSS が移ろいを消し、切り替えるだけ）。顔を押すと製品の相手の名を
//   押す（製品の相手の小窓が開く）。顔の絵の地（人ごとの単色）は描くときにマスクで抜き（mattedFace）、舞台の光を薄く乗せる（litFace）。
//   どちらも絵ごと（光は舞台の光ごと）に一度だけ作る。相手の id を data-partner に出す（CSS が苔火の据え方に使う）。表情が替わる
//   たびに、その顔の溶かし方（faceFade・印のある顔の一覧 conversationFaceMarks.json を引く）を data-face-fade に出す。
// - 舞台の光: 舞台の絵の色から光の色を読み（stageLight）、人の絵に乗せ、人が現れる・消える光の色にする（--cl-light-rgb）。
// - 閉じる: 会話を終えるを押すと、製品のボタンの前でいったん受け、人が光へ溶けて消えてから（動きを減らす設定では待たずに）製品の
//   会話を終えるを押す。製品が自分で会話を終えるとき（相手が会話を切り上げた）は、製品が partnerLeaves() を待ってから終える。
//   どちらも消えるあいだは場所だけが残る。終えられずに会話の画面に残るときは、製品が partnerComesBack() で人を戻す。
// - 書く口: 札と使い方の一文を外し、ハブの書く口の細線アイコンのコピーを置く。
// - 差し出す／見せる・送る: 昼の標準アイコン（daySigils.js の dressDaySigilButton の give・go）を着せる。名は製品のボタンの字を
//   aria-label に持たせる。会話を終える（#conversation-day-end）は app.js の dressDayScreenSigils() が昼の標準アイコン（end-talk）を着せる。
// - 左の印: 製品の六つの印そのもの。字は CSS で消すので、読み上げの名をボタンに持たせる。
// - 会話へ移るあいだ（passage*）: 学園の会話・出来事・ホムンクルスへ移る読み込みは、箱・字・夜の絵・星座を出さず、読み込みの画面の上で場へ入って
//   いく移り変わりにする。夜から行き先の場所が満ち、舞台の名が表示され、相手が立つ左下の隅の明るみが LM を待つあいだ息をする。応答が
//   始まると（app.js が passageArrives を呼ぶ）、場所が満ちきってから明るみが顔へ譲り、顔が現れきったところで返る。app.js がそこで
//   会話の画面へ移り、層は読み込みの顔と同じ絵をそのまま現れた姿で受け取る（場所・顔・名は同じ場所にあり、移っても何も動かない）。
//   待機が長引くと場所が少し沈んで明るみの息がゆっくりになり、失敗すると明るみが消えて場所が夜へ沈む（passageStops）。

import { dressDaySigilButton } from './daySigils.js';

function requireNode(selector, root = document) {
  const node = root.querySelector(selector);
  if (!node) throw new Error(`conversation layer: product node ${selector} is missing`);
  return node;
}

const screen = requireNode('#conversation-day-screen');
const stream = requireNode('#conversation-day-message-stream');
const input = requireNode('#conversation-day-input');
const parts = requireNode('#cl-parts').content;
const face = requireNode('#cl-face', parts);
const faceWell = requireNode('.cl-face-well', face);
const faceLayers = [...face.querySelectorAll('.cl-face-layer')];
const faceName = requireNode('.cl-face-name', face);
const stageName = requireNode('#cl-stage-name', parts);
if (faceLayers.length !== 2) throw new Error(`conversation layer: expected 2 face layers, got ${faceLayers.length}`);

let product = null;
let stageLightReady = null;
let shownLayer = null;
let shownSrc = null;
let faceRequest = 0;

// ── 製品の要素の見せ方を整える（印が立っている間だけ。下りたら元に戻す） ──────────────────────────────────────
// 手入れごとに戻し方を積み、戻すときは積んだ逆の順に戻す。
const restorers = [];

function keepAttributes(node, names) {
  const saved = names.map((name) => [name, node.getAttribute(name)]);
  restorers.push(() => {
    for (const [name, value] of saved) {
      if (value === null) node.removeAttribute(name);
      else node.setAttribute(name, value);
    }
  });
}

function keepChildren(node) {
  const saved = [...node.childNodes];
  restorers.push(() => node.replaceChildren(...saved));
}

function copyTerraceMark(sourceSelector, className) {
  const mark = requireNode(sourceSelector).cloneNode(true);
  mark.removeAttribute('id');
  mark.setAttribute('class', className);
  return mark;
}

function dressControls() {
  restorers.push(() => {
    screen.style.removeProperty('--cl-stage-art');
    screen.style.removeProperty('--cl-light-rgb');
    delete screen.dataset.clStage;
    delete screen.dataset.clLight;
  });
  requireNode('#conversation-day-screen .conversation-day-chat-panel').append(face);
  restorers.push(() => face.remove());
  requireNode('#conversation-day-week').after(stageName);
  restorers.push(() => stageName.remove());
  const composer = requireNode('#conversation-day-screen .conversation-day-composer');
  const writeMark = copyTerraceMark('#routing-hub-screen .routing-hub-composer .terrace-write-mark', 'cl-write-mark');
  composer.prepend(writeMark);
  restorers.push(() => writeMark.remove());
  keepAttributes(input, ['placeholder', 'aria-label']);
  restorers.push(() => {
    input.style.removeProperty('height');
  });
  input.removeAttribute('placeholder');
  input.setAttribute('aria-label', '話しかける');
  for (const [buttonSelector, sigil] of [
    ['#conversation-day-showcase-open', 'give'],
    ['#conversation-day-send', 'go']
  ]) {
    const button = requireNode(buttonSelector);
    const label = button.textContent.trim();
    if (!label) throw new Error(`conversation layer: product button ${buttonSelector} has no name`);
    keepAttributes(button, ['aria-label', 'class']);
    keepChildren(button);
    dressDaySigilButton(button, sigil, label);
  }
  for (const button of document.querySelectorAll('.conversation-day-category-button')) {
    keepAttributes(button, ['aria-label']);
    button.setAttribute('aria-label', requireNode('.conversation-day-category-label', button).textContent);
  }
}

function undressControls() {
  while (restorers.length > 0) restorers.pop()();
}

// ── 地: いまの会話の舞台の絵 ─────────────────────────────────────────────────────────────────────────────
// node: 読み口の舞台（id・displayName・backgroundUrl）。
function placeStageArt(node) {
  screen.style.setProperty('--cl-stage-art', `url('${node.backgroundUrl}')`);
  screen.dataset.clStage = node.id;
  stageName.textContent = node.displayName;
  stageLightReady = stageLight(node.backgroundUrl).then((light) => {
    if (screen.dataset.clStage === node.id) {
      screen.style.setProperty('--cl-light-rgb', light.join(' '));
      screen.dataset.clLight = light.join(' ');
    }
    return light;
  });
}

// ── 舞台の光: 舞台の絵の色を読み、色相を残して明るく澄ませた色にする ───────────────────────────────────────────
// 舞台の光は上から来るので、絵を小さく描いた上半分の画素の平均の色を HSL で読み、彩度を STAGE_LIGHT_SATURATION 以上・明るさを STAGE_LIGHT_LIGHTNESS に揃える
// （夕暮れの中庭は紫がかった光、昼の山林は緑の光、のように舞台の色の向きだけを残す）。絵ごとに一度だけ読む。
const STAGE_LIGHT_SAMPLE = [48, 28];
const STAGE_LIGHT_SATURATION = 0.42;
const STAGE_LIGHT_LIGHTNESS = 0.66;
const stageLights = new Map();

function hslToRgb(h, s, l) {
  const k = (n) => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))));
}

async function readStageLight(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const [width, height] = STAGE_LIGHT_SAMPLE;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height / 2);
  const sum = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c += 1) sum[c] += data[i + c];
  const [r, g, b] = sum.map((value) => value / (data.length / 4) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) throw new Error(`conversation layer: the stage art ${url} has no hue to light the person with`);
  const d = max - min;
  const hue = (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) / 6;
  const lightness = (max + min) / 2;
  const saturation = d / (1 - Math.abs(2 * lightness - 1));
  return hslToRgb(hue, Math.max(saturation, STAGE_LIGHT_SATURATION), STAGE_LIGHT_LIGHTNESS);
}

export function stageLight(url) {
  if (!stageLights.has(url)) stageLights.set(url, readStageLight(url));
  return stageLights.get(url);
}

stageName.addEventListener('click', () => requireNode('#conversation-day-stage-image').click());

// ── 顔の絵の地を抜く ─────────────────────────────────────────────────────────────────────────────────────
// 顔の絵は人ごとの地の上に描かれている。人物の範囲は、絵ごとに隣に置いたマスク（face_masks/<表情>.png・0 = 地、255 = 人物、
// 間 = 際の混ざり）が持ち、描くときにそれを透明度にする。際の画素は地と輪郭の色の混ざりなので、すぐ外側の地の色を差し引く
// （地の色が細い縁として残らない）。地の色は、際の画素ごとに、近くのマスクの外側（0 の画素）の平均を読む。範囲は半径
// GROUND_REACH から倍に広げ、外側の画素が GROUND_PIXELS 以上入ったところで止める。
const GROUND_REACH = 4;
const GROUND_PIXELS = 12;

// 製品の顔の絵の URL から、その絵のマスクの URL を引く。
function faceMaskUrl(src) {
  const match = /^(.*\/character_visual_sets\/[^/]+)\/face_emotions\/([^/.]+)\.jpg$/.exec(src);
  if (!match) throw new Error(`conversation layer: face ${src} is not a character visual set face`);
  return `${match[1]}/face_masks/${match[2]}.png`;
}

// 印（汗の粒・渦・驚きの線・ため息の雲など、頭の脇に描かれた気持ちの印）のある人の顔: visual set の id → 表情の一覧。頭と髪を
// 景色へ溶かすと印まで溶けて消えるので、この顔は枠の溶かしのまま描く。一覧が読めなければ落ちる。
const faceMarks = fetch(new URL('./conversationFaceMarks.json', import.meta.url)).then(async (response) => {
  if (!response.ok) throw new Error(`conversation layer: face marks answered ${response.status}`);
  return new Map(Object.entries(await response.json()).map(([set, expressions]) => [set, new Set(expressions)]));
});

// 顔の溶かし（顔の枠の data-face-fade）: 地を切り抜いた人の顔（visual_set_<番号> の印の無い表情）は頭と髪を景色へ溶かす head、
// 印のある顔と、切り抜いていない顔（生き物・ホムンクルス・案内人など）は枠の溶かしの window。
export async function faceFade(src) {
  const match = /\/character_visual_sets\/([^/]+)\/face_emotions\/([^/.]+)\.jpg$/.exec(src);
  if (!match) throw new Error(`conversation layer: face ${src} is not a character visual set face`);
  const [, set, expression] = match;
  const marks = await faceMarks;
  return /^visual_set_\d+$/.test(set) && !marks.get(set)?.has(expression) ? 'head' : 'window';
}

// マスクの外側の画素の数と色の和を、左上からの累計で持つ（どの範囲の和も四つの角の差で引ける）。
function sumGround(data, mask, width, height) {
  const stride = width + 1;
  const sums = new Float64Array(stride * (height + 1) * 4);
  for (let y = 0; y < height; y += 1) {
    const row = [0, 0, 0, 0];
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      if (mask[p] === 0) {
        row[0] += 1;
        for (let c = 0; c < 3; c += 1) row[c + 1] += data[p + c];
      }
      const to = ((y + 1) * stride + x + 1) * 4;
      for (let c = 0; c < 4; c += 1) sums[to + c] = sums[to - stride * 4 + c] + row[c];
    }
  }
  return (left, top, right, bottom, c) => sums[(bottom * stride + right) * 4 + c] - sums[(top * stride + right) * 4 + c]
    - sums[(bottom * stride + left) * 4 + c] + sums[(top * stride + left) * 4 + c];
}

// 顔の絵（RGBA の画素・その場で書き換える）に、同じ寸法のマスク（RGBA の画素・灰色）を透明度として乗せ、際から地の色を差し引く。
function maskFace(data, mask, width, height, src) {
  const ground = sumGround(data, mask, width, height);
  if (ground(0, 0, width, height, 0) < GROUND_PIXELS) throw new Error(`conversation layer: the mask of face ${src} leaves no ground`);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const alpha = mask[p];
      data[p + 3] = alpha;
      if (alpha === 0 || alpha === 255) continue;
      let reach = GROUND_REACH;
      let window;
      let held;
      do {
        window = [Math.max(x - reach, 0), Math.max(y - reach, 0), Math.min(x + reach + 1, width), Math.min(y + reach + 1, height)];
        held = ground(...window, 0);
        reach *= 2;
      } while (held < GROUND_PIXELS);
      for (let c = 0; c < 3; c += 1) {
        const g = ground(...window, c + 1) / held;
        data[p + c] = g + ((data[p + c] - g) * 255) / alpha;
      }
    }
  }
}

async function loadPicture(url, what) {
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch (error) {
    throw new Error(`conversation layer: ${what} did not load (${url})`, { cause: error });
  }
  return image;
}

// 製品の顔の絵とマスク（同じ origin）を読み、地を抜いた絵の object URL にする。絵ごとに一度だけ作る。
const mattedFaces = new Map();

async function drawMatted(src) {
  const [image, mask] = await Promise.all([loadPicture(src, `face ${src}`), loadPicture(faceMaskUrl(src), `the mask of face ${src}`)]);
  const { naturalWidth: width, naturalHeight: height } = image;
  if (mask.naturalWidth !== width || mask.naturalHeight !== height) {
    throw new Error(`conversation layer: the mask of face ${src} is ${mask.naturalWidth}x${mask.naturalHeight}, the face is ${width}x${height}`);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(mask, 0, 0);
  const alpha = context.getImageData(0, 0, width, height);
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, width, height);
  maskFace(pixels.data, alpha.data, width, height, src);
  context.putImageData(pixels, 0, 0);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => (result ? resolve(result) : reject(new Error(`conversation layer: face ${src} did not encode`))), 'image/png');
  });
  return URL.createObjectURL(blob);
}

export function mattedFace(src) {
  if (!mattedFaces.has(src)) mattedFaces.set(src, drawMatted(src));
  return mattedFaces.get(src);
}

// 地を抜いた絵に舞台の光を薄く乗せる: 光の色を一番強い色の成分で 1 に揃えた色で照らし（LIT_TINT の割合だけ掛ける）、光の色を
// LIT_GLOW の割合だけ明るく重ねる。上ほど強く（舞台の光は上から来る）、透明度は変えない。
const LIT_TINT = [0.34, 0.18];
const LIT_GLOW = [0.12, 0.04];
const litFaces = new Map();

async function drawLit(src, light) {
  const image = new Image();
  image.src = await mattedFace(src);
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = pixels;
  const peak = Math.max(...light);
  const color = light.map((value) => value / peak);
  for (let y = 0; y < height; y += 1) {
    const v = y / (height - 1);
    const tint = LIT_TINT[0] + (LIT_TINT[1] - LIT_TINT[0]) * v;
    const glow = LIT_GLOW[0] + (LIT_GLOW[1] - LIT_GLOW[0]) * v;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      if (data[i + 3] === 0) continue;
      for (let c = 0; c < 3; c += 1) {
        const lit = data[i + c] * (1 - tint + tint * color[c]);
        data[i + c] = Math.round(lit + (light[c] - lit) * glow);
      }
    }
  }
  context.putImageData(pixels, 0, 0);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => (result ? resolve(result) : reject(new Error(`conversation layer: lit face ${src} did not encode`))), 'image/png');
  });
  return URL.createObjectURL(blob);
}

export function litFace(src, light) {
  const key = `${src} ${light.join(' ')}`;
  if (!litFaces.has(key)) litFaces.set(key, drawLit(src, light));
  return litFaces.get(key);
}

// ── 顔: いちばん新しい相手の言葉の顔へ溶け替える ───────────────────────────────────────────────────────────
function latestPartnerRow() {
  const rows = stream.querySelectorAll('.chat-message.character-message');
  return rows.length ? rows[rows.length - 1] : null;
}

// 製品は相手の言葉の行の data-expression に、その行の顔の表情を書く。表情の名は撮影の確認に使う。
function expressionOf(row) {
  const { expression } = row.dataset;
  if (!expression) throw new Error('conversation layer: a partner row has no data-expression');
  return expression;
}

// 見えている層はいつも一枚。人が居る間の表情の移りは、今の層が舞台の光に明るみきったところで次の層へ入れ替え、次の層が明るみから
// 落ち着く（二つの層を重ねて溶け替えない）。人が居ない・溶けて去る途中なら、明るみを挟まずに入れ替える。動きを減らす設定では
// 明るみの動きが無いので、すぐ入れ替わる。
async function showFace(src, expression) {
  const request = ++faceRequest;
  const [lit, fade] = await Promise.all([stageLightReady.then((light) => litFace(src, light)), faceFade(src)]);
  if (request !== faceRequest) return;
  const next = faceLayers.find((layer) => layer !== shownLayer);
  next.src = lit;
  next.dataset.faceSrc = src;
  await next.decode();
  if (request !== faceRequest) return;
  const outgoing = shownLayer;
  const changing = outgoing !== null && face.classList.contains('is-present') && !face.classList.contains('is-leaving');
  if (changing) {
    outgoing.classList.remove('is-settling');
    outgoing.classList.add('is-rising');
    await animationsFinish(outgoing);
    if (request !== faceRequest) return;
  }
  for (const layer of faceLayers) layer.classList.remove('is-rising', 'is-settling', 'is-shown');
  next.classList.add('is-shown');
  if (changing) next.classList.add('is-settling');
  shownLayer = next;
  face.dataset.faceFade = fade;
  face.dataset.expression = expression;
  face.classList.add('is-present');
  face.classList.remove('is-awaiting', 'is-leaving');
  face.dataset.faceChanges = String(Number(face.dataset.faceChanges ?? 0) + 1);
}

function followPartner() {
  const row = latestPartnerRow();
  if (!row) return;
  const image = requireNode('.message-face img', row);
  const speaker = requireNode('.message-speaker', row);
  if (!row.dataset.characterId) throw new Error('conversation layer: a partner row has no data-character-id');
  face.dataset.partner = row.dataset.characterId;
  if (faceName.textContent !== speaker.textContent) {
    faceName.textContent = speaker.textContent;
    faceWell.setAttribute('aria-label', `${speaker.textContent}を見る`);
    input.setAttribute('aria-label', `${speaker.textContent}に話しかける`);
  }
  const src = image.getAttribute('src');
  if (!src || src === shownSrc) return;
  shownSrc = src;
  showFace(src, expressionOf(row)).catch((error) => {
    console.error(`conversation layer: face ${src} did not load`, error);
  });
}

function resetFace() {
  faceRequest += 1;
  shownSrc = null;
  shownLayer = null;
  for (const layer of faceLayers) {
    layer.classList.remove('is-shown', 'is-rising', 'is-settling');
    layer.removeAttribute('src');
    delete layer.dataset.faceSrc;
  }
  faceName.textContent = '';
  delete face.dataset.partner;
  delete face.dataset.expression;
  delete face.dataset.faceFade;
  face.dataset.faceChanges = '0';
  face.classList.remove('is-present', 'is-leaving', 'is-arrived');
  face.classList.add('is-awaiting');
}

// 会話へ移るあいだに現れた顔を、現れきった姿のまま受け取る（cl-emerge を掛け直さない）。地と名は placeStageArt が同じ舞台を置いた後。
function receiveFace({ stage, light, faceSrc, lit, fade, name, characterId }) {
  const placed = product.conversationStage();
  if (placed.id !== stage.id || placed.displayName !== stage.displayName || placed.backgroundUrl !== stage.backgroundUrl) {
    throw new Error(`conversation layer: the passage showed ${JSON.stringify(stage)} but the conversation is at ${JSON.stringify(placed)}`);
  }
  screen.style.setProperty('--cl-light-rgb', light.join(' '));
  screen.dataset.clLight = light.join(' ');
  const [first] = faceLayers;
  first.src = lit;
  first.dataset.faceSrc = faceSrc;
  first.classList.add('is-shown');
  shownLayer = first;
  shownSrc = faceSrc;
  faceName.textContent = name;
  faceWell.setAttribute('aria-label', `${name}を見る`);
  input.setAttribute('aria-label', `${name}に話しかける`);
  face.dataset.partner = characterId;
  face.dataset.faceFade = fade;
  face.dataset.expression = 'neutral';
  face.classList.remove('is-awaiting');
  face.classList.add('is-present', 'is-arrived');
}

// 顔を押すと、製品の相手の名（いちばん新しい相手の言葉の名）を押して、製品の相手の小窓を開く。
faceWell.addEventListener('click', () => {
  const row = latestPartnerRow();
  if (row) requireNode('.message-speaker', row).click();
});

// ── 閉じる: 人が光へ溶けて消えてから、製品の会話を終える ────────────────────────────────────────────────────────
const endButton = requireNode('#conversation-day-end');
let releasingEnd = false;

async function animationsFinish(node) {
  // 動きを今の style で立ててから読む。
  void getComputedStyle(node).opacity;
  for (const animation of node.getAnimations()) {
    await animation.finished.catch((error) => {
      // 画面が閉じるなどで動きが止められたら、待つものは無い。
      if (error.name !== 'AbortError') throw error;
    });
  }
}

async function leaveFace() {
  if (face.classList.contains('is-leaving')) throw new Error('conversation layer: the person is already leaving');
  face.classList.remove('is-arrived');
  face.classList.add('is-leaving');
  await animationsFinish(face);
}

// 卒業の会話では人は消えない: 会話を終えると、相手の顔・名・最後の一言がそのまま場所の絵の上に残り、星の道へ続く（metaJourney.js の
// walkGraduationRoad）。
function partnerStaysOnEnd() {
  return product.isGraduationConversation();
}

// 製品が会話を終える前に待つ口。印の立った会話の画面に人が居れば、人が光へ溶けて消えるまで待つ（居なければ・卒業の会話ではすぐ返る）。
export function partnerLeaves() {
  if (!layerActive || !face.classList.contains('is-present') || face.classList.contains('is-leaving') || partnerStaysOnEnd()) return Promise.resolve();
  return leaveFace();
}

// 札の部屋から会話に移ったとき、app.js が札を退かせる前に待つ口。印の立った会話の画面で、相手が光の中から現れきるまで待つ（印の
// 立った会話の画面でなければすぐ返る。動きを減らす設定では現れた時点で返る）。
export function partnerEmerged() {
  if (!layerActive) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => check());
    function check() {
      if (!face.classList.contains('is-present')) return;
      observer.disconnect();
      animationsFinish(face).then(resolve, reject);
    }
    observer.observe(face, { attributes: true, attributeFilter: ['class'] });
    check();
  });
}

// 会話を終えられず会話の画面に残るとき、app.js が呼ぶ。溶けて消えた（消えかけの）人が光の中からまた現れ、会話を終えるをもう一度
// 押せる。人が去っていなければ何もしない。
export function partnerComesBack() {
  face.classList.remove('is-leaving');
}

endButton.addEventListener('click', (event) => {
  if (releasingEnd || !layerActive || !face.classList.contains('is-present') || partnerStaysOnEnd()) return;
  event.stopImmediatePropagation();
  if (face.classList.contains('is-leaving')) return;
  const release = () => {
    releasingEnd = true;
    endButton.click();
    releasingEnd = false;
  };
  leaveFace().then(release, (error) => {
    release();
    throw error;
  });
}, { capture: true });

// ── 途中の移動: 人が光へ溶けて消え、地と名が新しい場所へ移ろい、移ろい終えてから人が新しい場所の光の中から現れる ───────────
// 着く動き（場所が先・人が遅れて光から現れる cl-emerge）と閉じる動き（cl-recede）をそのまま並べる。人が現れ終えたら返る（app.js は
// それを待ってから新しい場所での最初の言葉を出す）。動きを減らす設定では動きが無いので、待たずに切り替わる。
// 現れるのは消えたときに見えていた顔の絵（地を抜き終えている）を新しい場所の光で照らし直したもので、まだ地を抜いている途中の新しい
// 表情は待たない。表情は人が現れてから、いつもの溶け替えで追いつく。
const stageGround = requireNode('#conversation-day-screen .conversation-day-background');

// 会話の途中で場所が移るのは、いま居る舞台を地にする会話の種類だけ（依頼・研究会の舞台は札ごと、ホムンクルスの舞台は錬成室に決まっている）。
const STAGE_MOVING_KINDS = new Set(['field', 'event']);

export async function stageMoves(locationId) {
  if (!layerActive) return;
  if (!STAGE_MOVING_KINDS.has(screen.dataset.conversationKind)) {
    throw new Error(`conversation layer: a ${screen.dataset.conversationKind} conversation has a fixed stage and cannot move to ${locationId}`);
  }
  // 溶け替えの途中の表情が移動の途中で現れないよう、待っている顔の要求を打ち切る。
  faceRequest += 1;
  const src = shownLayer?.dataset.faceSrc;
  // 新しい場所の光と、その光で照らした顔の絵は、人が溶けて地が移ろう間に作っておく。
  const relit = src ? stageLight(product.location(locationId).backgroundUrl).then((light) => litFace(src, light)) : null;
  if (src) await leaveFace();
  placeStageArt(product.location(locationId));
  await animationsFinish(stageGround);
  if (!src) return;
  await relit;
  shownSrc = src;
  await showFace(src, face.dataset.expression);
  await animationsFinish(face);
  followPartner();
}

// ── 失敗したターンの後: 地と名をいる場所へ戻す ─────────────────────────────────────────────────────────────
// 移動を通知したターンが失敗したら、app.js がサーバーから読み直したいる場所でこれを呼ぶ。地がすでにいる場所なら何もしない。違えば
// 途中の移動と同じ見せ方（人が溶ける → 地と名 → 人が現れる）でいる場所へ移す。
export async function stageReturns(locationId) {
  if (!layerActive || screen.dataset.clStage === locationId) return;
  await stageMoves(locationId);
}

// ── 会話へ移るあいだ: 読み込みの画面の上で、夜から行き先の場所が満ち、応答が始まると顔が現れる ─────────────────────────
// 段は #academy-loading-screen の data-conversation-passage に立てる（CSS が段ごとの見せ方を持つ）:
//   dark（行き先がまだ分からない・夜だけ）→ waiting（場所が満ち、満ちきると明るみが息をする）→ long-wait（PASSAGE_LONG_WAIT_MS を
//   過ぎても応答が始まらない・場所が少し沈み、息がゆっくりになる）→ arriving（明るみが顔へ譲り、顔が現れる）。
//   失敗は waiting・long-wait から stopped（明るみが消え、場所が夜へ沈む）。
// 段の外の呼び方（順の飛ばし・二重の始まり）は落ちる。
const loadingScreen = requireNode('#academy-loading-screen');
const passage = requireNode('.cl-passage', loadingScreen);
const passageStage = requireNode('.cl-passage-stage', passage);
const passageGlow = requireNode('.cl-passage-glow', passage);
const passageFaceSlot = requireNode('.cl-passage-face', passage);
const passageWeek = requireNode('.cl-passage-week', passage);
const passageStageName = requireNode('.cl-passage-stage-name', passage);
const productWeek = requireNode('#conversation-day-week');
const passageFace = face.cloneNode(true);
passageFace.removeAttribute('id');
passageFace.classList.remove('is-awaiting');
passageFaceSlot.append(passageFace);
const passageFaceLayer = requireNode('.cl-face-layer', passageFace);
const passageFaceName = requireNode('.cl-face-name', passageFace);

// 応答が始まらないまま、場所が満ちはじめてからこれだけ経つと「待ちが長引いた」に移る。LM の応答の始まりは、開幕の言葉を配信する会話
// （学園・出来事）で数秒、開幕の言葉を一度に返す会話（ホムンクルス）でも十数秒に収まる。
export const PASSAGE_LONG_WAIT_MS = 20000;

let passagePlaced = null;
let passageLongWait = null;
// 応答が始まって現れた顔（会話の画面に着いたら、層がこれをそのまま受け取る）。
let passageHandoff = null;

function passageStep() {
  return loadingScreen.dataset.conversationPassage;
}

function requirePassageStep(steps, action) {
  if (!steps.includes(passageStep())) {
    throw new Error(`conversation layer: the passage cannot ${action} at step ${JSON.stringify(passageStep() ?? null)}`);
  }
}

// 有限の動き（息のような繰り返しは除く）が終わるまで待つ。動きを減らす設定では動きが無いので、すぐ返る。
async function finiteAnimationsFinish(node) {
  void getComputedStyle(node).opacity;
  for (const animation of node.getAnimations()) {
    if (animation.effect.getComputedTiming().iterations === Infinity) continue;
    await animation.finished.catch((error) => {
      if (error.name !== 'AbortError') throw error;
    });
  }
}

// 段を替える直前の場所と明るみの見え方を写す。次の段の動き（明るみが消える・場所が戻る／沈む）はそこから始まる。
function holdPassageLook() {
  const stageLook = getComputedStyle(passageStage);
  loadingScreen.style.setProperty('--cl-passage-held-opacity', stageLook.opacity);
  loadingScreen.style.setProperty('--cl-passage-held-filter', stageLook.filter);
  loadingScreen.style.setProperty('--cl-passage-held-glow', getComputedStyle(passageGlow).opacity);
}

function clearPassageLongWait() {
  clearTimeout(passageLongWait);
  passageLongWait = null;
}

export function passageShowing() {
  return passageStep() !== undefined;
}

// 移り変わりを始める（夜だけ）。週の字は会話の画面と同じ字を見えないまま置き、舞台の名を会話の画面と同じ場所に立たせる。
export function passageBegins() {
  if (passageShowing()) throw new Error('conversation layer: the passage has already begun');
  passagePlaced = null;
  passageHandoff = null;
  passageWeek.textContent = productWeek.textContent;
  passageStageName.textContent = '';
  passageFaceLayer.removeAttribute('src');
  passageFaceLayer.classList.remove('is-shown');
  passageFaceName.textContent = '';
  delete passageFace.dataset.partner;
  delete passageFace.dataset.faceFade;
  passageFace.classList.remove('is-present');
  loadingScreen.dataset.conversationPassage = 'dark';
}

// 行き先の場所（読み口の舞台の形 { id, displayName, backgroundUrl }）が分かった: 夜から満ちはじめる。
export function passagePlaces(stage) {
  requirePassageStep(['dark'], 'place the stage');
  passagePlaced = { stage, light: stageLight(stage.backgroundUrl) };
  loadingScreen.style.setProperty('--cl-stage-art', `url('${stage.backgroundUrl}')`);
  passageStageName.textContent = stage.displayName;
  passagePlaced.light.then((light) => {
    if (passagePlaced?.stage === stage) loadingScreen.style.setProperty('--cl-light-rgb', light.join(' '));
  });
  loadingScreen.dataset.conversationPassage = 'waiting';
  passageLongWait = setTimeout(() => {
    passageLongWait = null;
    if (passageStep() !== 'waiting') return;
    loadingScreen.dataset.conversationPassage = 'long-wait';
  }, PASSAGE_LONG_WAIT_MS);
}

// 応答が始まった: 場所が満ちきるのを待ち、明るみが顔へ譲って顔が現れる。現れきったら返る。
// partner: { characterId, faceSrc（製品が相手の言葉に出す顔の絵）, name }。
export async function passageArrives({ characterId, faceSrc, name }) {
  requirePassageStep(['waiting', 'long-wait'], 'arrive');
  clearPassageLongWait();
  const { stage } = passagePlaced;
  const light = await passagePlaced.light;
  const [lit, fade] = await Promise.all([litFace(faceSrc, light), faceFade(faceSrc)]);
  passageFaceLayer.src = lit;
  await passageFaceLayer.decode();
  await finiteAnimationsFinish(passageStage);
  requirePassageStep(['waiting', 'long-wait'], 'arrive');
  passageFaceLayer.classList.add('is-shown');
  passageFaceName.textContent = name;
  passageFace.dataset.partner = characterId;
  passageFace.dataset.faceFade = fade;
  loadingScreen.style.setProperty('--cl-light-rgb', light.join(' '));
  holdPassageLook();
  loadingScreen.dataset.conversationPassage = 'arriving';
  passageFace.classList.add('is-present');
  await finiteAnimationsFinish(passageFace);
  passageHandoff = { stage, light, faceSrc, lit, fade, name, characterId };
}

// 失敗した: 明るみが消え、場所が夜へ沈む。沈みきったら返る（動きを減らす設定では待たずに返る）。行き先がまだ夜のうち（dark）は
// 沈むものが無いので待たない。
export async function passageStops() {
  requirePassageStep(['dark', 'waiting', 'long-wait'], 'stop');
  clearPassageLongWait();
  const placed = passageStep() !== 'dark';
  holdPassageLook();
  loadingScreen.dataset.conversationPassage = 'stopped';
  if (placed) await finiteAnimationsFinish(passageStage);
}

// 読み込みの画面を離れた: 移り変わりを下ろす（顔の受け渡しは、会話の画面に着いた層が受け取るまで残す）。
export function passageEnds() {
  clearPassageLongWait();
  passagePlaced = null;
  delete loadingScreen.dataset.conversationPassage;
  for (const property of ['--cl-stage-art', '--cl-light-rgb', '--cl-passage-held-opacity', '--cl-passage-held-filter', '--cl-passage-held-glow']) {
    loadingScreen.style.removeProperty(property);
  }
}

// ── 起動: 製品の起動（タイトルを出すまで）を待ち、印が立てば整え、印の立った会話の画面に着くたびに地と顔を整える ──────────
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

let dressed = false;
let layerActive = false;

function followKind() {
  const marked = screen.dataset.conversationKind !== undefined;
  if (marked && !dressed) {
    dressControls();
    dressed = true;
  } else if (!marked && dressed) {
    undressControls();
    dressed = false;
  }
  const active = marked && screen.classList.contains('active');
  if (active && !layerActive) {
    resetFace();
    // 着いた瞬間の地（ふつうは会話の舞台、札の部屋からは部屋の絵）は、前の会話の場所の絵から溶け替えずにその場で見える。部屋の絵で着いたら、
    // そこから会話の舞台の絵へ溶け替わる。
    stageGround.style.transition = 'none';
    screen.style.setProperty('--cl-stage-art', `url('${product.conversationArrivalArt()}')`);
    void getComputedStyle(stageGround).backgroundImage;
    stageGround.style.removeProperty('transition');
    placeStageArt(product.conversationStage());
    if (passageHandoff) receiveFace(passageHandoff);
    passageHandoff = null;
    followPartner();
  }
  layerActive = active;
}

async function start(reading) {
  await waitForProductBoot();
  product = reading;
  resetFace();
  new MutationObserver(() => followKind()).observe(screen, { attributes: true, attributeFilter: ['class', 'data-conversation-kind'] });
  new MutationObserver(() => {
    if (layerActive) followPartner();
  }).observe(stream, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-expression'] });
  followKind();
  face.dataset.clReady = 'true';
}

// reading: app.js の読み口（region・currentLocationId・location・conversationStage・conversationArrivalArt・nodes・isGraduationConversation）。
export function startConversationLayer(reading) {
  start(reading).catch((error) => {
    face.dataset.clReady = 'failed';
    throw error;
  });
}
