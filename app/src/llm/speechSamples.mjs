// Speech samples (口調の見本): the last few lines an actor actually spoke in this save. A finalized conversation discards
// its transcript, so the voice that formed in it is kept here. The next conversation and every one-off utterance of the
// same actor show the model how those lines end (speechEndings), never the lines: a sentence placed in a prompt is spoken
// again word for word.
//
//   file      `<actor basePath>/speech_samples.json` = { character_id, samples: [text, …] }, oldest first, 1..4 lines. No
//             file means the actor has not spoken a line with an ending in this save yet. A file of any other shape throws.
//   write     only inside the commit that discards the transcript (carrySpeechSamples).
//   snapshot  a conversation carries the samples it opened with as its record's `speech_samples` (no key when there were
//             none), because an older conversation can be finalized while a newer one with the same actor is going on and
//             the prompt prefix must not change within a conversation.

import { resolveDialogueActor } from './dialogueActor.mjs';

const SPEECH_SAMPLE_LIMIT = 4;
// Unicode code points of one sample. A longer utterance keeps its leading whole sentences.
const SPEECH_SAMPLE_MAX_LENGTH = 140;
const SPEECH_ENDING_LIMIT = 10;
// Unicode code points of one ending, without its closing marks.
const SPEECH_ENDING_MAX_LENGTH = 7;
// An ending leaves out at least this many leading code points, so a short sentence is never shown whole.
const SPEECH_ENDING_OMITTED_LENGTH = 2;
// Letters a sentence needs to have an ending. Shorter ones are interjections (ふふっ。 そうね。).
const SPEECH_ENDING_SENTENCE_MIN_LETTERS = 5;

const INNERMOST_PARENTHESES = /[（(][^（()）]*[）)]/gu;
const UNCLOSED_PARENTHESIS = /[（(][^\n]*/gu;
const STRAY_CLOSING_PARENTHESIS = /[）)]/gu;
const SENTENCE = /[^。！？!?]+[。！？!?]*[」』]*|[。！？!?]+/gu;
// A sentence as speechEndings reads it: a quotation is one piece, so the marks inside it end nothing.
const SENTENCE_WITH_QUOTATIONS = /(?:「[^」]*(?:」|$)|『[^』]*(?:』|$)|[^。！？!?])+[。！？!?]*|[。！？!?]+/gu;
const WHOLLY_QUOTED = /^「([^「」]*)」$/u;
const SPOKEN_CHARACTER = /[\p{L}\p{N}]/u;
const SPOKEN_CHARACTERS = /[\p{L}\p{N}]/gu;
const CLOSING_MARKS = /[^\p{L}\p{N}]*$/u;
const UNSPOKEN_HEAD = /^[^\p{L}\p{N}]+/u;

export function speechSamplesPath(actorId) {
  return `${resolveDialogueActor(actorId).basePath}/speech_samples.json`;
}

export function validateSpeechSamples(samples, label) {
  if (!Array.isArray(samples) || samples.length === 0 || samples.length > SPEECH_SAMPLE_LIMIT) {
    throw new Error(`${label} must be an array of 1..${SPEECH_SAMPLE_LIMIT} speech samples`);
  }
  for (const sample of samples) {
    if (typeof sample !== 'string' || !sample.trim() || /[\r\n]/u.test(sample)) throw new Error(`${label} must hold non-empty single-line strings`);
  }
  return [...samples];
}

export async function readSpeechSamples({ storage, actorId }) {
  const { id } = resolveDialogueActor(actorId);
  let file;
  try {
    file = await storage.readJson(speechSamplesPath(id));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (file?.character_id !== id) throw new Error(`invalid speech samples file for ${id}`);
  return validateSpeechSamples(file.samples, `speech samples of ${id}`);
}

// The samples a conversation record opened with.
export function speechSamplesOfConversation(conversation) {
  if (!Object.hasOwn(conversation, 'speech_samples')) return [];
  return validateSpeechSamples(conversation.speech_samples, `speech_samples of conversation ${conversation.id}`);
}

// The record fields that carry a snapshot.
export function speechSamplesSnapshot(samples) {
  return samples.length === 0 ? {} : { speech_samples: samples };
}

function withoutParentheses(text) {
  let current = text;
  let previous;
  do {
    previous = current;
    current = current.replace(INNERMOST_PARENTHESES, ' ');
  } while (current !== previous);
  return current.replace(UNCLOSED_PARENTHESIS, ' ').replace(STRAY_CLOSING_PARENTHESIS, ' ');
}

function leadingSentences(text) {
  if ([...text].length <= SPEECH_SAMPLE_MAX_LENGTH) return text;
  let kept = '';
  for (const [sentence] of text.matchAll(SENTENCE)) {
    if ([...kept, ...sentence].length > SPEECH_SAMPLE_MAX_LENGTH) break;
    kept += sentence;
  }
  if (kept.trim()) return kept.trim();
  // A first sentence over the limit by itself keeps its end, which is the part the prompt shows.
  const [[sentence]] = text.matchAll(SENTENCE);
  return [...sentence].slice(-SPEECH_SAMPLE_MAX_LENGTH).join('').trim();
}

// The spoken words of one utterance: no gesture in parentheses, one line. An utterance of gestures alone gives ''.
export function spokenText(content) {
  const line = withoutParentheses(content).replace(/\s+/gu, ' ').replace(/([。！？、…]) /gu, '$1').trim();
  return SPOKEN_CHARACTER.test(line) ? leadingSentences(line) : '';
}

// How one sentence ends: 〜, its last few characters, its closing marks. '' for an interjection and for a sentence that
// ends in a quotation, whose words are somebody else's.
function sentenceEnding(sentence) {
  const line = sentence.replace(UNSPOKEN_HEAD, '').trim();
  const [marks] = line.match(CLOSING_MARKS);
  if (/[「」『』]/u.test(marks) || /[「『][^」』]*$/u.test(sentence)) return '';
  if ((line.match(SPOKEN_CHARACTERS) ?? []).length < SPEECH_ENDING_SENTENCE_MIN_LETTERS) return '';
  const body = [...line.slice(0, line.length - marks.length)];
  const tail = body.slice(-Math.min(SPEECH_ENDING_MAX_LENGTH, body.length - SPEECH_ENDING_OMITTED_LENGTH)).join('');
  // The words before a quotation, or before the space that stands where a gesture was, belong to another phrase.
  const words = tail.split(/[ 」』]/u).at(-1).replace(UNSPOKEN_HEAD, '');
  return `〜${words.replace(/[“”"]/gu, '')}${marks.replace(/[\s、“”"]/gu, '')}`;
}

// The distinct sentence endings of the samples, in the order they were last spoken.
function speechEndings(samples) {
  const endings = samples.flatMap((sample) => sample.replace(WHOLLY_QUOTED, '$1').match(SENTENCE_WITH_QUOTATIONS).map(sentenceEnding)).filter(Boolean);
  return endings.filter((ending, index) => endings.lastIndexOf(ending) === index);
}

// The newest utterances that each show an ending no newer one shows, oldest first.
function newestDistinctSamples(utterances) {
  const shown = new Set();
  const kept = [];
  for (const utterance of utterances.toReversed()) {
    const added = speechEndings([utterance]).filter((ending) => !shown.has(ending));
    if (added.length === 0) continue;
    added.forEach((ending) => shown.add(ending));
    kept.unshift(utterance);
    if (kept.length === SPEECH_SAMPLE_LIMIT) break;
  }
  return kept;
}

// Adds the actor's lines of the ending conversation (`utterances`, oldest first) behind the samples the save holds and
// keeps the newest distinct ones. Runs inside the finalization commit, whose `undo` names speechSamplesPath.
export async function carrySpeechSamples({ storage, actorId, utterances }) {
  const { id } = resolveDialogueActor(actorId);
  const spoken = utterances.map(spokenText).filter(Boolean);
  const held = await readSpeechSamples({ storage, actorId: id });
  const samples = newestDistinctSamples([...held, ...spoken]);
  if (spoken.length === 0 || samples.length === 0) return;
  await storage.writeJson(speechSamplesPath(id), { character_id: id, samples });
}

// The prompt lines of the samples, placed right after the persona. Samples without any ending render no line at all.
export function renderSpeechSampleLines({ displayName, speechSamples }) {
  if (!Array.isArray(speechSamples)) throw new Error(`speech samples of ${displayName} must be given to the prompt (an empty array when there are none)`);
  const endings = speechEndings(speechSamples).slice(-SPEECH_ENDING_LIMIT);
  if (endings.length === 0) return [];
  return [
    `これまでに${displayName}が主人公の前で話したときの文の終わり方（口調の見本）:`,
    ...endings.map((ending) => `- ${ending}`),
    '語尾・言葉遣い・相手との距離感をこの見本に揃える。'
  ];
}
