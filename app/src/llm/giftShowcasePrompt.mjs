// The prompt-side pieces of a conversation-time gift / showcase: in the middle of a conversation the protagonist
// hands a character something they made or keep themselves, or shows it to them. Four closed kinds:
//   - equipment:     a one-of-a-kind workshop weapon / amulet, GIVEN to the character (it becomes theirs).
//   - concert_piece: a piece the protagonist composed at the concert hall, PLAYED for the character to hear.
//   - star_creature: a creature the protagonist raised in the star cradle, brought in its cage and SHOWN
//                    (it stays the protagonist's).
//   - library_book:  a book the protagonist read in the great library and keeps in the 収蔵 shelf, taken out and
//                    SHOWN so the two can talk over what it says (it stays the protagonist's; the shelf is untouched).
//
// buildGiftShowcaseTurnContext() is a pure function of its input and returns two texts for one reaction turn:
//   - prompt_tail_context: injected after the world settings (追加の現在状況). It is a role frame, not a bare
//     fact list: the character is told what the protagonist is doing right now and that the thing is the
//     protagonist's own work, then the thing's features, then how to react — touch what catches the eye, in
//     the character's own voice, without reading the facts back. Being a tail block, it never touches the
//     KV-cache prefix in front of it. This is the only place the reaction turn learns what was shown.
//   - player_line: the short player-side line (地の文) the screen and the conversation record show as the
//     protagonist's turn — the same shape as a gift's hand-over line, naming the thing in 「」 and nothing else
//     (no 由来, no partner name, no 収蔵 category). The reaction turn does not receive it as the protagonist's
//     utterance; from the next turn on it sits in the transcript like any recorded line.
//
// prompt_tail_context carries no quoted line of dialogue or 鉤括弧 (「」『』) of its own: an injected example line is
// repeated by the model turn after turn, so reactions are described in plain prose only, and names are woven into
// the sentence instead of being bracketed. Caller-supplied text that contains a 鉤括弧 is rejected, not rewritten —
// except a concert piece's 由来 summary (the 栞's line / the memory's text, carried as one data line) and a library
// book's title and text: those are the book's own authored words (a story quoting its characters,
// a title quoting a phrase), so they are carried as data lines inside prompt_tail_context exactly as read. Every
// frame sentence around them stays 鉤括弧-free. A text longer than LIBRARY_BOOK_TEXT_MAX_CHARS is cut back to its
// last sentence end within that length; a text with no sentence end there is rejected.
// No prohibition sentence here names a world proper noun — a noun inside a "do not" sentence seeds that noun
// into the reply.
//
// The equipment's quality is rendered as a description of the finish, never as its label word (並/良/優/傑作):
// a bare label is copied into the reply verbatim. Its tier is not rendered at all — a lone grade next to the
// quality collapses both into one grandeur scale, and the reaction has no use for the grade.

import { EQUIPMENT_QUALITIES, validateEquipmentInstance } from '../equipment.mjs';
import { magicParameterDefinitions } from '../parameters.mjs';

export const GIFT_SHOWCASE_KIND_EQUIPMENT = 'equipment';
export const GIFT_SHOWCASE_KIND_CONCERT_PIECE = 'concert_piece';
export const GIFT_SHOWCASE_KIND_STAR_CREATURE = 'star_creature';
export const GIFT_SHOWCASE_KIND_LIBRARY_BOOK = 'library_book';

export const GIFT_SHOWCASE_KINDS = Object.freeze([
  GIFT_SHOWCASE_KIND_EQUIPMENT,
  GIFT_SHOWCASE_KIND_CONCERT_PIECE,
  GIFT_SHOWCASE_KIND_STAR_CREATURE,
  GIFT_SHOWCASE_KIND_LIBRARY_BOOK
]);

// The longest book text (in characters) carried into the reaction turn. A 収蔵 fragment is written at roughly
// 500–800 characters, so a read copy normally travels whole; a longer one is cut back to a sentence end.
export const LIBRARY_BOOK_TEXT_MAX_CHARS = 1200;

const QUOTE_BRACKET_PATTERN = /[「」『』]/u;
const SENTENCE_END_PATTERN = /[。！？\n]/u;

const WEAPON_TYPE_NOUNS = Object.freeze({ sword: '剣', staff: '杖', short_rod: '短杖' });

const QUALITY_DESCRIPTIONS = Object.freeze({
  common: '飾り気のない素直な造りで、手堅く仕上げられている',
  fine: '細部まで丁寧に手が入った、確かな仕上がりである',
  excellent: '造りの精度が高く、ひと目で腕の確かさが分かる見事な仕上がりである',
  masterwork: '細部の隅々まで神経の行き届いた、作り手の渾身の仕上がりである'
});

function assertCovers(table, keys, what) {
  const tableKeys = Object.keys(table).sort();
  const canonical = [...keys].sort();
  if (tableKeys.length !== canonical.length || tableKeys.some((key, index) => key !== canonical[index])) {
    throw new Error(`gift showcase ${what} wording must cover exactly {${canonical.join(', ')}}: got {${tableKeys.join(', ')}}`);
  }
}

assertCovers(QUALITY_DESCRIPTIONS, EQUIPMENT_QUALITIES, 'quality');

const ELEMENT_NAMES = Object.freeze(Object.fromEntries(magicParameterDefinitions.map(({ key, label }) => {
  const name = label.replace(/魔法習熟度$/u, '');
  if (!name || name === label) throw new Error(`gift showcase cannot derive an element name from label: ${label}`);
  return [key, name];
})));

const INPUT_KEYS_BY_KIND = Object.freeze({
  [GIFT_SHOWCASE_KIND_EQUIPMENT]: ['kind', 'characterName', 'equipment'],
  [GIFT_SHOWCASE_KIND_CONCERT_PIECE]: ['kind', 'characterName', 'piece'],
  [GIFT_SHOWCASE_KIND_STAR_CREATURE]: ['kind', 'characterName', 'creature'],
  [GIFT_SHOWCASE_KIND_LIBRARY_BOOK]: ['kind', 'characterName', 'book']
});

const PIECE_KEYS = ['title', 'direction', 'subject', 'inspiration'];
const AXIS_KEYS = ['label', 'description'];
const INSPIRATION_KEYS = ['kind', 'characterName', 'summary', 'week'];
const INSPIRATION_KIND_LABELS = Object.freeze({ bookmark: '会話の栞', memory: '学園生との記憶' });
const CREATURE_KEYS = ['speciesName', 'speciesFlavor', 'nickname', 'mutationName'];
const BOOK_KEYS = ['title', 'category', 'text'];
const BOOK_KEYS_WITH_READ_WEEK = [...BOOK_KEYS, 'readWeek'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertExactKeys(object, expectedKeys, label) {
  if (!isPlainObject(object)) throw new Error(`${label} must be an object`);
  const actual = Object.keys(object).sort();
  const expected = [...expectedKeys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} keys must be exactly {${expected.join(', ')}}: got {${actual.join(', ')}}`);
  }
}

function requiredText(value, label) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  const text = value.trim();
  if (!text) throw new Error(`${label} must not be empty`);
  if (QUOTE_BRACKET_PATTERN.test(text)) throw new Error(`${label} must not contain quote brackets`);
  return text;
}

// A book's own words: a non-empty string carried as read. 鉤括弧 inside it are the book's, not the frame's.
function requiredBookText(value, label) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  const text = value.trim();
  if (!text) throw new Error(`${label} must not be empty`);
  return text;
}

function nullableText(value, label) {
  if (value === null) return null;
  return requiredText(value, label);
}

// Ends a caller-supplied description as one sentence so it can sit inside the frame without a dangling clause.
function asSentence(text) {
  return /[。！？]$/u.test(text) ? text : `${text}。`;
}

function equipmentPartNoun(instance) {
  return instance.kind === 'weapon' ? WEAPON_TYPE_NOUNS[instance.weapon_type] : '護符';
}

function buildEquipmentContext(characterName, rawInstance) {
  const instance = validateEquipmentInstance(rawInstance);
  const name = requiredText(instance.name, 'gift showcase equipment.name');
  const flavor = requiredText(instance.flavor, 'gift showcase equipment.flavor');
  const part = equipmentPartNoun(instance);
  const slotLine = instance.kind === 'weapon'
    ? `- 身に着ける部位: 武器。${part}として手に取って振るう品である。`
    : '- 身に着ける部位: 護符。身に帯びて加護を受ける品である。';
  const lines = [
    `あなたは${characterName}として、主人公と言葉を交わしている途中である。たった今、主人公が工房で自ら仕立てた一点物の${part}を、あなたへの贈り物として差し出した。`,
    'この品は主人公からあなたへ贈られるもので、受け取ればあなたの持ち物になり、この先あなたがダンジョンや闘技会で身に着けて使うことになる。',
    '差し出された品の特徴:',
    `- 品の名: ${name}`,
    slotLine,
    `- 宿している力: ${ELEMENT_NAMES[instance.element]}の力`,
    `- 仕上がり: ${QUALITY_DESCRIPTIONS[instance.quality]}。`,
    `- 見た目や来歴: ${asSentence(flavor)}`,
    '差し出された品の、目に留まった一点に触れながら、贈り物を受け取ったこの瞬間の気持ちを、あなたらしい形で表す。',
    '自分のために主人公が手ずから作ってくれたことへの思いも、あなたの性格に合った温度で自然ににじませてよい。'
  ];
  return {
    lines,
    playerLine: `主人公が「${name}」を差し出した。`
  };
}

// The 由来 of a piece (null for a free-text-only piece): { kind: 'bookmark' | 'memory', characterName, summary, week }
// where `week` is the bookmark's week (1 or more) and null for a memory. The summary is the 栞's line / the memory's
// text as stored, carried as a data line (like a book's words), so 鉤括弧 inside it are the source's own.
function inspirationLines(inspiration) {
  if (inspiration === null) return [];
  assertExactKeys(inspiration, INSPIRATION_KEYS, 'gift showcase piece.inspiration');
  if (!Object.prototype.hasOwnProperty.call(INSPIRATION_KIND_LABELS, inspiration.kind)) {
    throw new Error(`gift showcase piece.inspiration.kind must be one of ${Object.keys(INSPIRATION_KIND_LABELS).join(', ')}: ${inspiration.kind}`);
  }
  const partner = requiredText(inspiration.characterName, 'gift showcase piece.inspiration.characterName');
  const summary = requiredBookText(inspiration.summary, 'gift showcase piece.inspiration.summary');
  if (inspiration.kind === 'bookmark') {
    if (!Number.isInteger(inspiration.week) || inspiration.week < 1) {
      throw new Error(`gift showcase piece.inspiration.week must be an integer of 1 or more for a bookmark: ${inspiration.week}`);
    }
  } else if (inspiration.week !== null) {
    throw new Error(`gift showcase piece.inspiration.week must be null for a memory: ${inspiration.week}`);
  }
  const lines = [
    `- 曲のもとになった思い出: 主人公が楽師に託した${INSPIRATION_KIND_LABELS[inspiration.kind]}`,
    `- 思い出の相手: ${partner}`
  ];
  if (inspiration.week !== null) lines.push(`- 思い出の時期: 第${inspiration.week}週`);
  lines.push(
    `- 思い出の内容: ${summary}`,
    '思い出の内容は曲のもとになった出来事として心に置くだけにし、その言葉をあなたの話す言葉としてそのまま写さない。'
  );
  return lines;
}

function buildConcertPieceContext(characterName, piece) {
  assertExactKeys(piece, PIECE_KEYS, 'gift showcase piece');
  const memoryLines = inspirationLines(piece.inspiration);
  const title = requiredText(piece.title, 'gift showcase piece.title');
  assertExactKeys(piece.direction, AXIS_KEYS, 'gift showcase piece.direction');
  assertExactKeys(piece.subject, AXIS_KEYS, 'gift showcase piece.subject');
  const moodLabel = requiredText(piece.direction.label, 'gift showcase piece.direction.label');
  const moodDescription = requiredText(piece.direction.description, 'gift showcase piece.direction.description');
  const subjectLabel = requiredText(piece.subject.label, 'gift showcase piece.subject.label');
  const subjectDescription = requiredText(piece.subject.description, 'gift showcase piece.subject.description');
  const lines = [
    `あなたは${characterName}として、主人公と言葉を交わしている途中である。たった今、主人公が奏楽堂で自ら作った曲を、あなたに聴いてほしいと言って奏で始めた。曲は今この場で流れている。`,
    '聴かされている曲の特徴:',
    `- 曲の題: ${title}`,
    `- 曲の雰囲気: ${moodLabel}。${asSentence(moodDescription)}`,
    `- 曲が描いている情景: ${subjectLabel}。${asSentence(subjectDescription)}`,
    ...memoryLines,
    '曲を聴いて心に浮かんだことや胸に残った響きを、あなた自身の耳で感じ取ったこととして話す。',
    '音楽の専門用語で講評したり、曲の題や雰囲気の説明をなぞったりはしない。',
    '主人公が自分で作った曲を聴かせてくれたことへの思いも、あなたの性格に合った温度で自然ににじませてよい。'
  ];
  return {
    lines,
    playerLine: `主人公が「${title}」を聴かせた。`
  };
}

function buildStarCreatureContext(characterName, creature) {
  assertExactKeys(creature, CREATURE_KEYS, 'gift showcase creature');
  const speciesName = requiredText(creature.speciesName, 'gift showcase creature.speciesName');
  const speciesFlavor = requiredText(creature.speciesFlavor, 'gift showcase creature.speciesFlavor');
  const nickname = nullableText(creature.nickname, 'gift showcase creature.nickname');
  const mutationName = nullableText(creature.mutationName, 'gift showcase creature.mutationName');
  const lines = [
    `あなたは${characterName}として、主人公と言葉を交わしている途中である。たった今、主人公が星の揺り籠で自ら育てた生き物を籠に入れて連れてきて、あなたに見せている。`,
    'この生き物は主人公が育てているもので、あなたに譲られるわけではない。主人公は育った姿をあなたに見てほしくて連れてきた。',
    '見せられている生き物の特徴:',
    `- 生き物の種: ${speciesName}`,
    `- 姿や性質: ${asSentence(speciesFlavor)}`
  ];
  if (nickname) lines.push(`- 主人公がつけた呼び名: ${nickname}`);
  if (mutationName) lines.push(`- この個体は、同じ種の中でもめったに見られない${mutationName}の姿に育っている。`);
  lines.push(
    '籠の中の生き物の様子で目に留まったところに触れながら、初めて間近で見たあなたらしい反応をする。',
    '生き物の種や性質を図鑑のように説明し直したりはしない。',
    'ここまで大事に育ててきた主人公への思いも、あなたの性格に合った温度で自然ににじませてよい。'
  );
  return {
    lines,
    playerLine: `主人公が「${nickname ?? speciesName}」を見せた。`
  };
}

// The text as carried: whole when it fits LIBRARY_BOOK_TEXT_MAX_CHARS, else its longest leading part that ends on a
// sentence end (。！？ or a line break) within that length.
function libraryBookExcerpt(text) {
  const chars = [...text];
  if (chars.length <= LIBRARY_BOOK_TEXT_MAX_CHARS) return { text, excerpted: false };
  const head = chars.slice(0, LIBRARY_BOOK_TEXT_MAX_CHARS);
  let end = -1;
  for (let index = head.length - 1; index >= 0; index -= 1) {
    if (SENTENCE_END_PATTERN.test(head[index])) {
      end = index;
      break;
    }
  }
  if (end < 0) throw new Error(`gift showcase book.text has no sentence end within ${LIBRARY_BOOK_TEXT_MAX_CHARS} characters`);
  return { text: head.slice(0, end + 1).join('').trim(), excerpted: true };
}

function buildLibraryBookContext(characterName, book) {
  if (!isPlainObject(book)) throw new Error('gift showcase book must be an object');
  const hasReadWeek = Object.prototype.hasOwnProperty.call(book, 'readWeek');
  assertExactKeys(book, hasReadWeek ? BOOK_KEYS_WITH_READ_WEEK : BOOK_KEYS, 'gift showcase book');
  const title = requiredBookText(book.title, 'gift showcase book.title');
  const category = requiredText(book.category, 'gift showcase book.category');
  const { text, excerpted } = libraryBookExcerpt(requiredBookText(book.text, 'gift showcase book.text'));
  // readWeek is the stored 1-based week number in which the book was read (大書庫 or routing hub).
  let readWeekNumber = null;
  if (hasReadWeek) {
    if (!Number.isInteger(book.readWeek) || book.readWeek < 1) {
      throw new Error(`gift showcase book.readWeek must be a positive integer: ${JSON.stringify(book.readWeek)}`);
    }
    readWeekNumber = book.readWeek;
  }
  const textLines = text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => `  ${line}`);
  const lines = [
    `あなたは${characterName}として、主人公と言葉を交わしている途中である。たった今、主人公が大書庫で読んで自分の棚に収めている一冊の本を取り出して、あなたに見せている。`,
    'この本は主人公の蔵書で、あなたに譲られるわけではない。主人公は読んだ本の中身について、あなたと感想や考えを語り合いたくて見せている。',
    '見せられている本の特徴:',
    `- 本の題: ${title}`,
    `- 本の分類: ${category}`
  ];
  if (hasReadWeek) lines.push(`- 主人公がこの本を読んだ時期: 学園で過ごした第${readWeekNumber}週`);
  lines.push(
    excerpted ? '- 本の中身（主人公が読んだ文面の、冒頭からの抜粋）:' : '- 本の中身（主人公が読んだ文面）:',
    ...textLines,
    '本の中身で目に留まった一点や、読んで考えたくなったことに触れながら、あなた自身の感想や考えを語る。',
    '本の文面を読み上げたり要約し直したりはせず、本の中の言葉をあなたの話す言葉としてそのまま写さない。',
    '主人公が読んだ本を分かち合ってくれたことへの思いも、あなたの性格に合った温度で自然ににじませてよい。'
  );
  return {
    lines,
    playerLine: `主人公が「${title}」を見せた。`
  };
}

const KIND_BUILDERS = Object.freeze({
  [GIFT_SHOWCASE_KIND_EQUIPMENT]: (input, characterName) => buildEquipmentContext(characterName, input.equipment),
  [GIFT_SHOWCASE_KIND_CONCERT_PIECE]: (input, characterName) => buildConcertPieceContext(characterName, input.piece),
  [GIFT_SHOWCASE_KIND_STAR_CREATURE]: (input, characterName) => buildStarCreatureContext(characterName, input.creature),
  [GIFT_SHOWCASE_KIND_LIBRARY_BOOK]: (input, characterName) => buildLibraryBookContext(characterName, input.book)
});

const CLOSING_LINES = Object.freeze([
  'ここに挙げた特徴を読み上げるように列挙せず、名や言い回しもそのまま写さずに、あなた自身の言葉と話し方で反応する。',
  '直前までの会話の流れから急に切り替えず、主人公を質問攻めにもしない。'
]);

// input = { kind, characterName, <payload> } where the payload key is fixed by the kind:
//   equipment:     { equipment }  — the workshop equipment instance (validated with validateEquipmentInstance).
//   concert_piece: { piece }      — { title, direction: { label, description }, subject: { label, description },
//                                   inspiration } (the piece title, its resolved direction / subject axis entries and
//                                   its 由来: null, or { kind, characterName, summary, week } — see inspirationLines).
//   star_creature: { creature }   — { speciesName, speciesFlavor, nickname, mutationName }; nickname and
//                                   mutationName are required keys whose null means "not named" / "no second form".
//   library_book:  { book }          — { title, category, text, readWeek? }: the 収蔵 entry's title / category / read
//                                   text, and optionally its read_week (stored 1-based positive integer week number).
// Returns { kind, prompt_tail_context, player_line }. prompt_tail_context tells the model, as facts, what the player
// is showing / playing / giving; player_line is the short line the screen and the conversation record show as the
// player's turn (主人公が「<本の題 / 呼び名（無ければ種の名）/ 曲の題 / 品の名>」を見せた。／聴かせた。／差し出した。). The
// line is not handed to the model as the player's utterance.
export function buildGiftShowcaseTurnContext(input) {
  if (!isPlainObject(input)) throw new Error('gift showcase input must be an object');
  const { kind } = input;
  if (!Object.prototype.hasOwnProperty.call(INPUT_KEYS_BY_KIND, kind)) throw new Error(`unknown gift showcase kind: ${kind}`);
  assertExactKeys(input, INPUT_KEYS_BY_KIND[kind], `gift showcase ${kind} input`);
  const characterName = requiredText(input.characterName, 'gift showcase characterName');
  const { lines, playerLine } = KIND_BUILDERS[kind](input, characterName);
  return {
    kind,
    prompt_tail_context: [...lines, ...CLOSING_LINES].join('\n'),
    player_line: playerLine
  };
}
