export function sendJson(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value, null, 2));
}

export function sendText(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(value);
}

export function sendSvg(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'image/svg+xml; charset=utf-8' });
  res.end(value);
}

export function openSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive'
  });
}

export function sendSseEvent(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// A violation the request alone shows: answered 400 with `errorCode` as its error_code.
export function requestInputError(message, errorCode) {
  const error = new Error(message);
  error.statusCode = 400;
  error.errorCode = errorCode;
  return error;
}

// The request body as a JSON object; an empty body is {}. A route whose contract names its own code for a body that is
// not an object passes it as `notObjectErrorCode`.
export async function readBody(req, { notObjectErrorCode = 'request_body_not_object' } = {}) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw requestInputError('リクエストJSONの形式が不正です。', 'request_json_malformed');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw requestInputError('リクエストJSONはオブジェクトで指定してください。', notObjectErrorCode);
  }
  return body;
}

function malformedUrlError() {
  return requestInputError('リクエストURLの形式が不正です。', 'request_url_malformed');
}

export function parseRequestUrl(req) {
  const base = `http://${req.headers.host}`;
  if (!URL.canParse(req.url, base)) throw malformedUrlError();
  return new URL(req.url, base);
}

// Decodes one percent-encoded part of the request path.
export function decodeUrlPart(encoded) {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw malformedUrlError();
  }
}
