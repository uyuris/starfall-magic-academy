// 会話の「栞」の HTTP 面。栞はアクティブなセーブスロットの root にだけ書く — スロットが決まっていなければ 409 で止め、親の root へは落とさない。
//   GET    /api/quote-bookmarks      → 200 { bookmarks }
//   POST   /api/quote-bookmarks      → 201 { bookmark, bookmarks }（同じ一言の栞が既にあれば書かずに 200 で同じ形）
//   DELETE /api/quote-bookmarks/:id  → 200 { deleted_id, bookmarks }（無い id は 404・id の percent-encoding が壊れていれば 400）
import { deleteQuoteBookmark, loadQuoteBookmarks, saveQuoteBookmark } from '../quoteBookmarks.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';

const COLLECTION_PATH = '/api/quote-bookmarks';
const ITEM_PATH_PATTERN = /^\/api\/quote-bookmarks\/([^/]+)$/;

function noActiveSlotError() {
  const error = new Error('quote bookmarks require an active save slot. Start a new game or load a valid save slot.');
  error.statusCode = 409;
  error.errorCode = 'NO_ACTIVE_SLOT';
  return error;
}

export function canHandleQuoteBookmarksRoute(method, pathname) {
  if (pathname === COLLECTION_PATH) return method === 'GET' || method === 'POST';
  return method === 'DELETE' && ITEM_PATH_PATTERN.test(pathname);
}

export async function handleQuoteBookmarksApi({ req, res, url, context, sendJson, readBody }) {
  if (!canHandleQuoteBookmarksRoute(req.method, url.pathname)) return false;
  if (!context.activeRoot) throw noActiveSlotError();
  const root = context.activeRoot;
  const save = captureSave({ root });

  if (req.method === 'GET') {
    return sendJson(res, { bookmarks: await loadQuoteBookmarks({ root }) });
  }
  if (req.method === 'POST') {
    const { bookmark, bookmarks, created } = await saveQuoteBookmark({ save, entry: await readBody(req, { notObjectErrorCode: 'INVALID_QUOTE_BOOKMARK' }) });
    return sendJson(res, { bookmark, bookmarks }, created ? 201 : 200);
  }
  return sendJson(res, await deleteQuoteBookmark({ save, id: bookmarkIdFromPath(url.pathname) }));
}

function bookmarkIdFromPath(pathname) {
  const encoded = ITEM_PATH_PATTERN.exec(pathname)[1];
  try {
    return decodeURIComponent(encoded);
  } catch {
    const error = new Error(`quote bookmarks: the bookmark id in the path is not valid percent-encoding: ${encoded}`);
    error.statusCode = 400;
    error.errorCode = 'INVALID_QUOTE_BOOKMARK_ID';
    throw error;
  }
}
