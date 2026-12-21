// The player-facing error boundary: what a failure may put on screen. A thrown error's message and a server
// `{ error }` body are developer copy (English sentences, JSON key names, `url: status body` text), so they
// never reach the screen. The screen gets a short Japanese line naming what failed, chosen by the caller for
// its context; the error itself goes to console.error, which is where its detail is read. Errors the client
// already classifies into player copy (the LM settings-redirect codes, the degraded save-slot codes, the LM
// transport table) keep their own tables in app.js and do not pass through here.

export const PLAYER_FAILURE_LINE = '処理に失敗しました。';
export const MODEL_LIST_FAILURE_LINE = 'モデル一覧の取得に失敗しました。';

// The on-screen line for an unclassified failure: logs the error and returns the caller's context line.
export function playerFailureLine(error, failureLine = PLAYER_FAILURE_LINE) {
  if (typeof failureLine !== 'string' || failureLine.trim() === '') {
    throw new Error('playerFailureLine requires a non-empty failure line');
  }
  console.error(error);
  return failureLine;
}

// The settings category panel's terminal line for a failed save. The caller rethrows the original error to
// reportError, which logs it, so this only names the category.
export function settingsSaveFailureLine(categoryLabel) {
  return `保存に失敗しました（${categoryLabel}）。`;
}
