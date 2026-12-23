// Bounded per-stage retry for weekly offer text generation (研究会・依頼共通の1箇所).
//
// 週次オファーの文面は骨子（structured JSON）と語り（chat）の 2 段で生成し、どちらの出力も確率的に
// ゲート（記号の禁止・形・長さ上限・情景の禁止語など）に違反しうる。段ごとに bounded 回数だけ再生成し、
// 最初にゲートに合格した出力を採用する。段が分かれているので、語りの違反で合格済みの骨子は破棄されない。
//
// retry するのは「生成出力の検証失敗」だけ。gate 違反は該当ドメインの generation error code
// （STUDY_CIRCLE_GENERATION_FAILED / ERRAND_GENERATION_FAILED）で識別し、error の rejectionReason（平易な
// 日本語 1 文）を次の試行の指示の末尾に添える。LM の設定不備・接続不能・HTTP エラー・JSON parse 失敗は
// 別クラスの失敗なので retry せず即座に throw する（fail-fast）。全試行が gate 違反なら最後の gate error を
// そのまま throw し、上位は構造化 503 で fail-fast する。silent な記号除去・自動置換・fallback 文面は入れない。

// Tunable retry cap, shared by study circle and errand offer generation. Counts total attempts
// per stage (1 = no retry). 3 attempts/stage は確率事象を実用上ほぼ吸収しつつ暴走を防ぐ上限。
export const OFFER_GENERATION_MAX_ATTEMPTS = 3;

// The one line a retried prompt carries after its unchanged body: why the previous draft was unusable.
function withRejectionReason(prompt, rejectionReason) {
  if (rejectionReason === null) return prompt;
  return `${prompt}\n\n直前の案は使えなかったので、同じ理由に当たらないように書き直す。使えなかった理由: ${rejectionReason}`;
}

// Generates and gates ONE stage. `generate(prompt)` issues the LM call; `validate(candidate)` is the
// authoritative gate that returns the trimmed value or throws the generation error carrying a
// rejectionReason. Any error whose errorCode is not generationErrorCode is rethrown immediately
// without a retry. When every attempt is a gate violation, the last gate error is rethrown.
export async function generateGatedOfferStageWithRetry({ prompt, generate, validate, generationErrorCode } = {}) {
  if (!prompt) throw new Error('prompt is required');
  if (typeof generate !== 'function') throw new Error('generate is required');
  if (typeof validate !== 'function') throw new Error('validate is required');
  if (!generationErrorCode) throw new Error('generationErrorCode is required');
  let lastGateError = null;
  for (let attempt = 1; attempt <= OFFER_GENERATION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return validate(await generate(withRejectionReason(prompt, lastGateError?.rejectionReason ?? null)));
    } catch (error) {
      // A non-gate failure is a different failure class (LM unconfigured/unreachable, HTTP,
      // parse) — fail fast, do not spend the retry budget on it.
      if (error?.errorCode !== generationErrorCode) throw error;
      lastGateError = error;
    }
  }
  throw lastGateError;
}
