import { geminiConfigRequiredError, maskApiKeyInText, validateGeminiApiKey } from './geminiKeyStore.mjs';

export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';

const GEMINI_CONNECTION_UNAVAILABLE_MESSAGE = 'Gemini APIへの接続が確認できません。ネットワーク接続とAPIキーを確認してください。';
const MAX_MODEL_LIST_PAGES = 20;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_DELAY_MS = 120_000;
const EXCLUDED_MODEL_PATTERN = /(?:^|[-_])(imagen|veo|lyria|aqa|embedding|image|tts|audio|music|video|live|robotics|computer-use|deep-research)(?:$|[-_])/i;

function trimSlash(value) {
  return String(value ?? '').replace(/\/+$/, '');
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function timeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Gemini API request timed out after ${timeoutMs}ms`)), timeoutMs);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function isGeminiTransportError(error) {
  const name = String(error?.name ?? '');
  const code = String(error?.code ?? error?.cause?.code ?? '');
  const message = String(error?.message ?? error?.cause?.message ?? '');
  return name === 'AbortError'
    || code === 'ECONNREFUSED'
    || code === 'ECONNRESET'
    || code === 'EHOSTUNREACH'
    || code === 'ENETUNREACH'
    || code === 'ENOTFOUND'
    || code === 'ETIMEDOUT'
    || code === 'UND_ERR_CONNECT_TIMEOUT'
    || code === 'UND_ERR_SOCKET'
    || /fetch failed|failed to fetch|connection refused|connect timeout|timed out|bad port|terminated/i.test(message);
}

function geminiTransportCause(cause, apiKey) {
  const code = String(cause?.cause?.code ?? cause?.code ?? '').trim();
  if (code) return { causeCode: maskApiKeyInText(code, apiKey) };
  const message = maskApiKeyInText(String(cause?.cause?.message ?? cause?.message ?? '').trim(), apiKey);
  if (message) return { causeMessage: message };
  throw new Error('Gemini transport failure carries neither a cause code nor a cause message');
}

function attachGeminiTransportDiagnostics(error, { target, cause, apiKey }) {
  const { causeCode, causeMessage } = geminiTransportCause(cause, apiKey);
  const safeTarget = maskApiKeyInText(target, apiKey);
  console.error(`gemini transport failed target=${safeTarget} cause=${causeCode ?? causeMessage}`);
  error.target = safeTarget;
  if (causeCode) error.causeCode = causeCode;
  else error.causeMessage = causeMessage;
  return error;
}

function geminiConnectionUnavailableError(cause, { target, apiKey }) {
  const error = new Error(GEMINI_CONNECTION_UNAVAILABLE_MESSAGE);
  error.code = 'GEMINI_CONNECTION_UNAVAILABLE';
  error.errorCode = 'GEMINI_CONNECTION_UNAVAILABLE';
  error.statusCode = 503;
  error.cause = cause;
  return attachGeminiTransportDiagnostics(error, { target, cause, apiKey });
}

// `emptyOutput` is what tells a caller this failure apart from the others: the request succeeded and carried no text.
function geminiEmptyOutputError(message) {
  const error = new Error(message);
  error.emptyOutput = true;
  return error;
}

function geminiModelListUnavailableError(message, { target, cause = null, apiKey = '' } = {}) {
  const error = new Error(maskApiKeyInText(message, apiKey));
  error.code = 'GEMINI_MODEL_LIST_UNAVAILABLE';
  error.errorCode = 'GEMINI_MODEL_LIST_UNAVAILABLE';
  error.statusCode = 502;
  if (cause) {
    error.cause = cause;
    return attachGeminiTransportDiagnostics(error, { target, cause, apiKey });
  }
  if (target) error.target = maskApiKeyInText(target, apiKey);
  return error;
}

export function geminiThinkingLevel(model) {
  const normalized = String(model ?? '').trim().replace(/^models\//, '').toLowerCase();
  const match = /^gemini-(\d+)\.(\d+)(?:-[a-z0-9._-]+)?$/.exec(normalized);
  if (match && /(?:^|-)flash(?:$|-)/.test(normalized)) {
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major > 3 || (major === 3 && minor >= 7)) {
      return 'LOW';
    }
  }
  return 'MINIMAL';
}

function isSupportedTextGenerationModel(entry) {
  const methods = entry?.supportedGenerationMethods;
  if (!Array.isArray(methods) || !methods.includes('generateContent')) return false;
  const id = String(entry?.name ?? '').replace(/^models\//, '').trim();
  if (!id) return false;
  if (EXCLUDED_MODEL_PATTERN.test(id)) return false;
  return true;
}

export async function listGeminiModels({
  apiKey,
  baseUrl = GEMINI_API_BASE_URL,
  timeoutMs = 30000,
  fetchImpl = fetch
} = {}) {
  const key = validateGeminiApiKey(apiKey);
  const resolvedBaseUrl = trimSlash(baseUrl);
  if (!resolvedBaseUrl) throw new Error('Gemini baseUrl is required');

  const models = [];
  const seen = new Set();
  let pageToken = '';

  for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
    const url = pageToken
      ? `${resolvedBaseUrl}/models?pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
      : `${resolvedBaseUrl}/models?pageSize=200`;
    const timeout = timeoutSignal(Number(timeoutMs));
    let response;
    let text;
    try {
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: { 'x-goog-api-key': key },
          signal: timeout.signal
        });
      } catch (error) {
        if (isGeminiTransportError(error)) {
          throw geminiModelListUnavailableError(`Geminiモデル一覧の取得に失敗しました: ${maskApiKeyInText(error?.message ?? String(error), key)}`, {
            target: resolvedBaseUrl,
            cause: error,
            apiKey: key
          });
        }
        throw geminiModelListUnavailableError(`Geminiモデル一覧の取得に失敗しました: ${maskApiKeyInText(error?.message ?? String(error), key)}`, {
          target: resolvedBaseUrl,
          apiKey: key
        });
      }
      try {
        text = await response.text();
      } catch (error) {
        if (isGeminiTransportError(error)) {
          throw geminiModelListUnavailableError(`Geminiモデル一覧の読込に失敗しました: ${maskApiKeyInText(error?.message ?? String(error), key)}`, {
            target: resolvedBaseUrl,
            cause: error,
            apiKey: key
          });
        }
        throw geminiModelListUnavailableError(`Geminiモデル一覧の読込に失敗しました: ${maskApiKeyInText(error?.message ?? String(error), key)}`, {
          target: resolvedBaseUrl,
          apiKey: key
        });
      }
    } finally {
      timeout.clear();
    }

    if (!response.ok) {
      throw geminiModelListUnavailableError(`Geminiモデル一覧の取得に失敗しました (${response.status}): ${maskApiKeyInText(text, key)}`.trim(), {
        target: resolvedBaseUrl,
        apiKey: key
      });
    }

    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw geminiModelListUnavailableError('Geminiモデル一覧の応答JSONが不正です。', {
        target: resolvedBaseUrl,
        apiKey: key
      });
    }

    const entries = Array.isArray(payload?.models) ? payload.models : [];
    for (const entry of entries) {
      if (!isSupportedTextGenerationModel(entry)) continue;
      const id = String(entry.name ?? '').replace(/^models\//, '').trim();
      if (seen.has(id)) continue;
      seen.add(id);
      const displayName = String(entry.displayName ?? '').trim();
      models.push({ id, label: displayName || id });
    }

    const nextPageToken = typeof payload?.nextPageToken === 'string' ? payload.nextPageToken.trim() : '';
    if (!nextPageToken) break;
    pageToken = nextPageToken;
  }

  return models;
}

function parseRetryDelayMs(retryDelay) {
  if (typeof retryDelay !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)s$/i.exec(retryDelay.trim());
  if (!match) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.ceil(seconds * 1000);
}

function inspectRateLimitError(errorText) {
  let parsed = null;
  try {
    parsed = errorText ? JSON.parse(errorText) : null;
  } catch {
    return { retryable: false, retryDelayMs: null };
  }

  const apiError = parsed?.error;
  if (!apiError || typeof apiError !== 'object') {
    return { retryable: false, retryDelayMs: null };
  }
  const status = String(apiError.status ?? '').trim();
  if (status && status !== 'RESOURCE_EXHAUSTED') {
    return { retryable: false, retryDelayMs: null };
  }

  const message = String(apiError.message ?? '');
  if (/per day|daily|PerDay|RequestsPerDay|TokensPerDay|limit:\s*0\b/i.test(message)) {
    return { retryable: false, retryDelayMs: null };
  }

  const details = Array.isArray(apiError.details) ? apiError.details : [];
  let retryDelayMs = null;

  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue;
    const type = String(detail['@type'] ?? '');
    if (type.endsWith('QuotaFailure') && Array.isArray(detail.violations)) {
      for (const violation of detail.violations) {
        if (violation?.quotaValue !== undefined && Number(violation.quotaValue) <= 0) {
          return { retryable: false, retryDelayMs: null };
        }
        const combined = `${violation?.quotaId ?? ''} ${violation?.quotaMetric ?? ''} ${violation?.description ?? ''}`;
        if (/PerDay|RequestsPerDay|TokensPerDay|daily/i.test(combined)) {
          return { retryable: false, retryDelayMs: null };
        }
      }
    }
    if (type.endsWith('RetryInfo')) {
      retryDelayMs = parseRetryDelayMs(detail.retryDelay);
    }
  }

  if (retryDelayMs === null || retryDelayMs > MAX_RETRY_DELAY_MS) {
    return { retryable: false, retryDelayMs };
  }
  return { retryable: true, retryDelayMs };
}

function extractVisibleTextFromGeminiPayload(payload) {
  const candidates = payload?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return '';
  const parts = candidates[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  let text = '';
  for (const part of parts) {
    if (!part || part.thought === true) continue;
    if (typeof part.text === 'string') {
      text += part.text;
    }
  }
  return text;
}

// Closing is not finishing: the text counts only once the stream has carried a `finishReason`. A stream that closes
// without one, or carries an `error`, fails the same way as a connection lost midway. A blocked prompt has no candidate
// to finish, so its `blockReason` ends the stream and the missing text is reported as empty output.
async function readGeminiSseText(response, onDelta, { target, apiKey }) {
  if (!response?.body) {
    throw new Error('Gemini API stream response has no body');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let finished = false;
  let promptBlocked = false;

  const applyEventBlock = (block) => {
    const dataLines = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    const payloadText = dataLines.join('\n').trim();
    if (!payloadText || payloadText === '[DONE]') return;
    let event;
    try {
      event = JSON.parse(payloadText);
    } catch (error) {
      throw new Error(`Gemini API invalid SSE JSON: ${maskApiKeyInText(error.message, apiKey)}`);
    }
    if (event.error) {
      throw geminiConnectionUnavailableError(new Error(`Gemini API stream reported an error: ${JSON.stringify(event.error)}`), { target, apiKey });
    }
    if (event.candidates?.[0]?.finishReason) finished = true;
    if (event.promptFeedback?.blockReason) promptBlocked = true;
    const delta = extractVisibleTextFromGeminiPayload(event);
    if (!delta) return;
    text += delta;
    onDelta?.(delta);
  };

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      applyEventBlock(block);
    }
  }
  buffer += decoder.decode().replace(/\r\n/g, '\n');
  if (buffer.trim()) {
    applyEventBlock(buffer);
  }
  if (!finished && !(promptBlocked && !text)) {
    throw geminiConnectionUnavailableError(new Error('Gemini API stream closed before it finished'), { target, apiKey });
  }
  if (!text) {
    throw geminiEmptyOutputError('Gemini API stream returned empty text output');
  }
  return text;
}

export async function postGeminiGeneration({
  config,
  apiKey,
  prompt,
  stream = false,
  onDelta,
  responseFormat,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  baseUrl = GEMINI_API_BASE_URL
} = {}) {
  const modelId = String(config?.gemini_model ?? '').trim();
  if (!modelId) throw geminiConfigRequiredError();
  const key = validateGeminiApiKey(apiKey);
  if (!prompt) throw new Error('prompt is required');

  const resolvedBaseUrl = trimSlash(config?.gemini_base_url ?? baseUrl);
  if (!resolvedBaseUrl) throw new Error('Gemini baseUrl is required');

  const encodedModel = encodeURIComponent(modelId);
  const endpoint = stream
    ? `${resolvedBaseUrl}/models/${encodedModel}:streamGenerateContent?alt=sse`
    : `${resolvedBaseUrl}/models/${encodedModel}:generateContent`;

  const generationConfig = {
    thinkingConfig: {
      thinkingLevel: geminiThinkingLevel(modelId)
    }
  };
  if (responseFormat) {
    const schema = responseFormat?.json_schema?.schema;
    if (!schema || typeof schema !== 'object') {
      throw new Error('Gemini structured output requires responseFormat.json_schema.schema');
    }
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = schema;
  }

  const requestBody = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig
  });

  const timeoutMs = Number(config?.timeout_ms ?? 120000);

  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
    const timeout = timeoutSignal(timeoutMs);
    try {
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': key
          },
          signal: timeout.signal,
          body: requestBody
        });
      } catch (error) {
        if (isGeminiTransportError(error)) {
          throw geminiConnectionUnavailableError(error, { target: resolvedBaseUrl, apiKey: key });
        }
        const maskedError = new Error(maskApiKeyInText(error?.message ?? String(error), key));
        maskedError.cause = error;
        throw maskedError;
      }

      if (response.status === 429) {
        let errorText = '';
        try {
          errorText = await response.text();
        } catch (error) {
          if (isGeminiTransportError(error)) {
            throw geminiConnectionUnavailableError(error, { target: resolvedBaseUrl, apiKey: key });
          }
          throw error;
        }
        const { retryable, retryDelayMs } = inspectRateLimitError(errorText);
        if (retryable && attempt < MAX_RATE_LIMIT_RETRIES) {
          timeout.clear();
          await sleepImpl(retryDelayMs);
          continue;
        }
        const rateLimitError = new Error(`Gemini API 429: ${maskApiKeyInText(errorText, key)}`.trim());
        rateLimitError.statusCode = 429;
        throw rateLimitError;
      }

      if (!response.ok) {
        let errorText = '';
        try {
          errorText = await response.text();
        } catch (error) {
          if (isGeminiTransportError(error)) {
            throw geminiConnectionUnavailableError(error, { target: resolvedBaseUrl, apiKey: key });
          }
          throw error;
        }
        const httpError = new Error(`Gemini API ${response.status}: ${maskApiKeyInText(errorText, key)}`.trim());
        httpError.statusCode = response.status >= 400 && response.status < 600 ? response.status : 502;
        throw httpError;
      }

      if (stream) {
        try {
          return await readGeminiSseText(response, onDelta, { target: resolvedBaseUrl, apiKey: key });
        } catch (error) {
          if (isGeminiTransportError(error)) {
            throw geminiConnectionUnavailableError(error, { target: resolvedBaseUrl, apiKey: key });
          }
          throw error;
        }
      }

      let rawBody;
      try {
        rawBody = await response.text();
      } catch (error) {
        if (isGeminiTransportError(error)) {
          throw geminiConnectionUnavailableError(error, { target: resolvedBaseUrl, apiKey: key });
        }
        throw error;
      }

      let payload;
      try {
        payload = rawBody ? JSON.parse(rawBody) : {};
      } catch (error) {
        throw new Error(`Gemini API invalid JSON response: ${maskApiKeyInText(error.message, key)}`);
      }
      const text = extractVisibleTextFromGeminiPayload(payload);
      if (!text) {
        throw geminiEmptyOutputError('Gemini API returned empty text output');
      }
      return text;
    } finally {
      timeout.clear();
    }
  }

  throw new Error('Gemini API request exhausted retries');
}
