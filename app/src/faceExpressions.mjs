// Every face expression with the short Japanese wording a prompt states it by. The wording names the state the face
// shows, never a gesture: a gesture in the material is repeated turn after turn.
const faceExpressionDescriptions = {
  neutral: '穏やかな平常の表情',
  joy: '嬉しそうな笑顔',
  caring: '相手をいたわる優しい表情',
  confident: '自信のある表情',
  sadness: '悲しげな表情',
  worried: '心配そうな表情',
  anger: '怒った表情',
  surprised: '驚いた表情',
  embarrassed: '恥ずかしさに動揺した表情',
  shy: 'はにかんだ表情',
  serious: '真剣な表情',
  determined: '決意のこもった表情',
  panic: 'ひどく慌てた表情',
  tired: '疲れた表情',
  sick: '具合の悪そうな表情',
  smug: '得意げな表情'
};

export const faceExpressions = Object.keys(faceExpressionDescriptions);
export const faceExpressionSet = new Set(faceExpressions);
export const faceExpressionChoicesText = faceExpressions.join(', ');

export function describeFaceExpression(expression) {
  if (!faceExpressionSet.has(expression)) throw new Error(`unknown face expression: ${JSON.stringify(expression)}`);
  return faceExpressionDescriptions[expression];
}
