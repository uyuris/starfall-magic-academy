// The player-facing error boundary: what a failure may put on screen. A thrown error's message and a server
// `{ error }` body are developer copy (English sentences, JSON key names, `url: status body` text), so they
// never reach the screen. The screen gets a short Japanese line naming what failed, chosen by the caller for
// its context; the error itself goes to console.error, which is where its detail is read. Errors the client
// already classifies into player copy (the LM settings-redirect codes, the degraded save-slot codes, the LM
// transport table) keep their own tables in app.js and do not pass through here.

export const PLAYER_FAILURE_LINE = '処理に失敗しました。';
export const MODEL_LIST_FAILURE_LINE = 'モデル一覧の取得に失敗しました。';

// The lines of the title and the slot list: what could not be done and what the player can do next.
export const NEW_GAME_FAILURE_LINE = '最初から始められませんでした。もう一度お試しください。';
export const OPEN_SLOTS_FAILURE_LINE = 'セーブを開けませんでした。もう一度お試しください。';
export const LOAD_SLOT_FAILURE_LINE = '続きを始められませんでした。もう一度選ぶか、別のセーブを選んでください。';
export const RESUME_PLAY_FAILURE_LINE = 'プレイに戻れませんでした。もう一度クリックするか、セーブを選んでください。';
export const DELETE_SLOT_FAILURE_LINE = 'セーブを消せませんでした。もう一度お試しください。';
// The save is gone, but the list still shows it.
export const DELETED_SLOT_LIST_FAILURE_LINE = 'セーブは消えましたが、一覧を更新できませんでした。門へ戻り、「ロード」をクリックしてください。';
export const STAR_JOURNEY_FAILURE_LINE = '『星の歩み』を開けませんでした。もう一度お試しください。';

// The lines of 『星の歩み』.
export const STAR_JOURNEY_RETURN_FAILURE_LINE = '足跡の広間へ戻れませんでした。もう一度お試しください。';
export const STAR_JOURNEY_PIECE_FAILURE_LINE = '曲を奏でられませんでした。もう一度お試しください。';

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

// The settings category panel's line for what could not be read. The caller rethrows the original error to reportError,
// so this only names the setting.
export function settingsLoadFailureLine(categoryLabel) {
  if (typeof categoryLabel !== 'string' || categoryLabel.trim() === '') {
    throw new Error('settingsLoadFailureLine requires a non-empty category label');
  }
  return `読み込みに失敗しました（${categoryLabel}）。`;
}
