// 結果・能力上昇・報酬の欄の字の組みの共通の部品。各画面は何を並べるかだけを渡し、書体・数字の幅・折れ方・並べ方は resultType.css が
// 決める。組み立ては四つ（能力上昇の列・報酬の品の行・特別な報酬の段・絵の無い特別な報酬の段）と、特別な報酬の段を強調表示する一つ。
//
// 色と書体は置く画面のトークンを写した部品のトークン（--result-serif・--result-ink-dim・--result-rule・--result-accent・
// --result-accent-glow）で塗る。部品を置く画面の規則がこの五つを渡す。

function requireText(value, what) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${what} must be a non-empty string, got ${JSON.stringify(value)}`);
  return value;
}

function span(className, text) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

// 能力上昇の列: gains は [{ name, amount, note? }]。name は能力の名、amount は 0 でない整数、note は値の後ろに一段小さく添える字。
// 返すのは <ul class="result-gains">。一組は <li class="result-gain">（名 .result-gain-name・値 .result-gain-value・添え書き
// .result-gain-note）で、組の途中では折れず、折れるのは組と組のあいだだけ。区切りの記号は置かない。値は「+1」「-1」の形。
export function resultGainList(gains) {
  if (!Array.isArray(gains) || gains.length === 0) throw new Error(`resultGainList requires a non-empty array of gains, got ${JSON.stringify(gains)}`);
  const list = document.createElement('ul');
  list.className = 'result-gains';
  for (const gain of gains) {
    const name = requireText(gain?.name, 'result gain name');
    if (!Number.isInteger(gain.amount) || gain.amount === 0) throw new Error(`result gain ${name} requires a non-zero integer amount, got ${JSON.stringify(gain.amount)}`);
    const item = document.createElement('li');
    item.className = 'result-gain';
    item.dataset.sign = gain.amount > 0 ? 'up' : 'down';
    item.append(span('result-gain-name', name), span('result-gain-value', `${gain.amount > 0 ? '+' : ''}${gain.amount}`));
    if (gain.note !== undefined) item.append(span('result-gain-note', requireText(gain.note, `result gain ${name} note`)));
    list.append(item);
  }
  return list;
}

// 報酬の品の行: { name, quantity?, icon? }。quantity は 1 以上の整数で「×数」として名の後ろに置き、icon は品の絵の URL。
// 返すのは <p class="result-item">（絵 img.result-item-icon・字 .result-item-words の中に名 .result-item-name と数
// .result-item-count を一つの空白で並べる）。名は語の途中で折れず、数はそれだけで一つの塊になる。
export function resultItemRow({ name, quantity, icon } = {}) {
  const row = document.createElement('p');
  row.className = 'result-item';
  if (icon !== undefined) {
    const image = document.createElement('img');
    image.className = 'result-item-icon';
    image.alt = '';
    image.src = requireText(icon, 'result item icon');
    row.append(image);
  }
  const words = document.createElement('span');
  words.className = 'result-item-words';
  words.append(span('result-item-name', requireText(name, 'result item name')));
  if (quantity !== undefined) {
    if (!Number.isInteger(quantity) || quantity < 1) throw new Error(`result item ${name} requires a positive integer quantity, got ${JSON.stringify(quantity)}`);
    words.append(' ', span('result-item-count', `×${quantity}`));
  }
  row.append(words);
  return row;
}

// 特別な報酬の段: { name, icon, note }。ほかの品の行と分けて列の最後に一つ置く段で、上に細い罫と星、絵は一回り大きく、品名は
// 一段大きく金で、その下に note（「を持ち帰った」など）を薄く添える。返すのは <section class="result-special">（罫
// .result-special-ornament・絵 img.result-special-icon・品名 .result-special-name・添え書き .result-special-note）。
// 段が画面に出揃ったら lightResultSpecial で強調表示する。
export function resultSpecialReward({ name, icon, note } = {}) {
  const image = document.createElement('img');
  image.className = 'result-special-icon';
  image.alt = '';
  image.src = requireText(icon, 'result special icon');
  return specialSection(image, name, note);
}

// 絵の無い特別な報酬の段: { name, note }。品の絵を持たない結果（競売の落札など）を、resultSpecialReward と同じ罫・金の品名・薄い
// 添え書きで示す。返す形と表示演出は resultSpecialReward と同じで、.result-special-body に絵が無い。
export function resultSpecialLine({ name, note } = {}) {
  return specialSection(null, name, note);
}

function specialSection(image, name, note) {
  const section = document.createElement('section');
  section.className = 'result-special';
  const ornament = document.createElement('span');
  ornament.className = 'result-special-ornament';
  ornament.setAttribute('aria-hidden', 'true');
  const words = document.createElement('div');
  words.className = 'result-special-words';
  words.append(span('result-special-name', requireText(name, 'result special name')), span('result-special-note', requireText(note, 'result special note')));
  const body = document.createElement('div');
  body.className = 'result-special-body';
  if (image) body.append(image);
  body.append(words);
  section.append(ornament, body);
  return section;
}

// 特別な報酬の段を強調表示する: 罫が伸び、品名がゆっくり光る（動きを減らす設定では動かずに表示済みの姿になる）。
export function lightResultSpecial(section) {
  if (!(section instanceof HTMLElement) || !section.classList.contains('result-special')) throw new Error('lightResultSpecial requires a .result-special section');
  section.classList.add('is-lit');
}
