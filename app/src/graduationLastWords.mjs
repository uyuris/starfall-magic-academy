// 卒業の会話の別れ際の言葉と、そのときの顔。卒業の星の道（graduationRoad）と『星の歩み』（starJourneySummary）が使う。読むだけで、LM は呼ばない。
//
// 言葉: 会話の最後の assistant の発話から、仕草（丸括弧の段。製品の吹き出しの分け方と同じ）を外した台詞の段。
// 顔: その発話の言い終わりの表情。表情を持たない発話（開幕の発話・贈り物への返事）は会話の画面と同じ neutral。通常の返事に
// 言い終わりの表情が無ければ null で、その扱いは呼ぶ側が決める。
// 文字列でない発話と空の発話は、呼ぶ側の brokenRecord が作るエラーで止まる。
import { giftReactionMessageIndex } from './conversationGift.mjs';

// 製品の吹き出しの分け方（app.js splitMessageContent）と同じ: 全角・半角の丸括弧の一続きが仕草。
const GESTURE_PATTERN = /（[^（）]+）|\([^()]+\)/g;
// 仕草の直後の記号の列も app.js（joinMarksToSpeechBefore）と同じ規則: 前の台詞の終わりに付き、前の台詞がもう記号で閉じていれば
// 閉じ括弧の類だけを付け、前に台詞が無ければ落とす。リーダは次の台詞に残す。「）」と「)」は付けない。
const SPEECH_MARKS = '、。，．､｡,.：；:;！!？?‼⁇⁈⁉・･〜～♪♫♬♡♥☆★';
const SPEECH_LEADERS = '…‥';
const SPEECH_CLOSERS = '」』｣）)］\\]】〕〉》';
const MARKS_AFTER_GESTURE = new RegExp(`^(?:[\\p{Zs}\\t]*[${SPEECH_MARKS}${SPEECH_CLOSERS}][\\uFE0E\\uFE0F]?)+`, 'u');
const SPEECH_ENDS_WITH_MARK = new RegExp(`[${SPEECH_MARKS}${SPEECH_LEADERS}][\\uFE0E\\uFE0F]?[${SPEECH_CLOSERS}]*$`, 'u');
const NOT_JOINED_TO_SPEECH = /[\p{Zs}\t）)]/gu;
const NOT_JOINED_TO_CLOSED_SPEECH = new RegExp(`[${SPEECH_MARKS}\\uFE0E\\uFE0F]`, 'gu');

const NEUTRAL_FACE_URL = /^(\/canonical\/character_visual_sets\/[^/]+\/face_emotions\/)neutral\.jpg$/;

// 発話の台詞の段（仕草を外し、残った段を空行・改行で分けたもの）。仕草だけの発話は空の列になる。
function speechLines(content, brokenRecord) {
  if (typeof content !== 'string') throw brokenRecord('the last line must be a string');
  const [opening, ...afterGestures] = content.split(GESTURE_PATTERN);
  const speech = [];
  const addLines = (text) => speech.push(...text.split('\n').map((line) => line.trim()).filter(Boolean));
  addLines(opening);
  for (const text of afterGestures) {
    const marks = text.match(MARKS_AFTER_GESTURE)?.[0] ?? '';
    if (marks && speech.length > 0) {
      const joined = marks.replace(NOT_JOINED_TO_SPEECH, '');
      const before = speech.pop();
      speech.push(before + (SPEECH_ENDS_WITH_MARK.test(before) ? joined.replace(NOT_JOINED_TO_CLOSED_SPEECH, '') : joined));
    }
    addLines(text.slice(marks.length));
  }
  if (speech.length === 0 && afterGestures.length === 0) throw brokenRecord('the last line is empty');
  return speech;
}

// 会話の別れ際の言葉 { speech: string[], expression: string | null }。相手の発話がまだ無い会話は null。
export async function readGraduationLastWords({ root, conversation, brokenRecord }) {
  const messages = conversation.messages ?? [];
  const index = messages.findLastIndex((message) => message.role === 'assistant');
  if (index === -1) return null;
  const { content, end_expression: expression } = messages[index];
  const speech = speechLines(content, brokenRecord);
  if (typeof expression === 'string' && expression !== '') return { speech, expression };
  const carriesNoExpression = !Object.hasOwn(messages[index], 'expression')
    && (index === 0 || index === await giftReactionMessageIndex({ root, conversation }));
  return { speech, expression: carriesNoExpression ? 'neutral' : null };
}

// 目録の neutral の顔（publicCanonicalFaceUrl の形）の、表情だけを差し替えた顔。その形でない顔は null。
export function faceUrlWithExpression(neutralFaceUrl, expression) {
  const neutralFace = NEUTRAL_FACE_URL.exec(neutralFaceUrl);
  return neutralFace ? `${neutralFace[1]}${expression}.jpg` : null;
}
