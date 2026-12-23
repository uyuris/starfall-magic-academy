import { promises as fs } from 'node:fs';
import {
  LmStudioConfigBrokenError,
  attachLmStudioTransportDiagnostics,
  loadLmStudioConfig,
  normalizeLmStudioConfig,
  normalizeLmStudioThinkingEffort
} from '../llm/lmStudioClient.mjs';
import { GEMINI_DEFAULT_MODEL, listGeminiModels } from '../llm/geminiClient.mjs';
import {
  geminiConfigRequiredError,
  hasGeminiApiKey,
  maskApiKeyInText,
  readGeminiApiKey,
  resolveGeminiApiKeyPath,
  validateGeminiApiKey,
  writeGeminiApiKey
} from '../llm/geminiKeyStore.mjs';
import { runInSettingsFileQueue, writeSettingsFile } from './settingsFileStore.mjs';

function statusError(message, statusCode, { errorCode = null } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) {
    error.code = errorCode;
    error.errorCode = errorCode;
  }
  return error;
}

// Error JSON shape shared by the settings routes and the outer createServer catch: `error` always,
// `error_code` when classified, and for a transport failure (`LMSTUDIO_MODEL_LIST_UNAVAILABLE`,
// `LMSTUDIO_CONNECTION_UNAVAILABLE`, `GEMINI_MODEL_LIST_UNAVAILABLE`, `GEMINI_CONNECTION_UNAVAILABLE`)
// `target` plus exactly one of `cause_code` / `cause_message`.
export function errorResponsePayload(error) {
  const payload = { error: error.message };
  if (error?.errorCode) payload.error_code = error.errorCode;
  if (error?.target) payload.target = error.target;
  if (error?.causeCode) payload.cause_code = error.causeCode;
  else if (error?.causeMessage) payload.cause_message = error.causeMessage;
  return payload;
}

function maskErrorForResponse(error, apiKey) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return error;
  const masked = new Error(maskApiKeyInText(error?.message ?? String(error), key));
  if (error?.statusCode) masked.statusCode = error.statusCode;
  if (error?.errorCode) masked.errorCode = error.errorCode;
  if (error?.target) masked.target = maskApiKeyInText(error.target, key);
  if (error?.causeCode) masked.causeCode = maskApiKeyInText(error.causeCode, key);
  else if (error?.causeMessage) masked.causeMessage = maskApiKeyInText(error.causeMessage, key);
  return masked;
}

export function lmStudioConfigRequiredError() {
  return statusError('LM Studioの設定が必要です。設定画面で接続先とモデルを保存してください。', 503, { errorCode: 'LMSTUDIO_CONFIG_REQUIRED' });
}

// The model-list transport failure names its target and cause so the caller can tell a refused port, an
// unreachable host, and a denied local-network permission apart.
function lmStudioModelListUnavailableError({ target, cause }) {
  const error = statusError(`LM Studio model list request failed: ${cause.message}`, 502, { errorCode: 'LMSTUDIO_MODEL_LIST_UNAVAILABLE' });
  return attachLmStudioTransportDiagnostics(error, { target, cause });
}

function resolveContextGeminiKeyPath(context) {
  return resolveGeminiApiKeyPath({
    geminiApiKeyPath: context?.geminiApiKeyPath,
    lmStudioConfigPath: context?.lmStudioConfigPath
  });
}

function normalizeLmStudioSettingsShape(config = {}, { hasGeminiKey = false } = {}) {
  const baseUrl = String(config.base_url ?? '').trim();
  // A base_url whose host cannot be decoded is shown like one that is not a URL: with the default host and port.
  let host = '127.0.0.1';
  let port = 1234;
  try {
    const parsedUrl = new URL(baseUrl);
    if (parsedUrl.hostname) host = decodeURIComponent(parsedUrl.hostname);
    if (parsedUrl.port) port = Number(parsedUrl.port);
  } catch {}
  const model = String(config.chat_model ?? config.reflection_model ?? '').trim();
  const geminiModel = String(config.gemini_model ?? GEMINI_DEFAULT_MODEL).trim() || GEMINI_DEFAULT_MODEL;
  return {
    host,
    port,
    base_url: baseUrl,
    model,
    chat_model: config.chat_model ?? '',
    reflection_model: config.reflection_model ?? '',
    gemini_model: geminiModel,
    gemini_default_model: GEMINI_DEFAULT_MODEL,
    has_gemini_key: Boolean(hasGeminiKey),
    timeout_ms: config.timeout_ms ?? null,
    stream: config.stream ?? false,
    thinking_effort: normalizeLmStudioThinkingEffort(config.thinking_effort),
    provider: config.provider ?? 'lmstudio',
    mock_provider_enabled: config.mock_provider_enabled ?? false
  };
}

function hasOwnProperty(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function validateLmStudioThinkingEffortUpdate(body = {}) {
  if (!hasOwnProperty(body, 'thinking_effort')) return undefined;
  if (body.thinking_effort === null) return null;
  if (body.thinking_effort === 'low' || body.thinking_effort === 'medium' || body.thinking_effort === 'high') {
    return body.thinking_effort;
  }
  throw statusError('thinking_effort must be null, low, medium, or high', 400);
}

function trimmedText(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw statusError(`${field} must be a string`, 400);
  return value.trim();
}

// The endpoint is exactly the host and port the caller typed: base_url is built from them alone.
function validateLmStudioEndpoint(body = {}) {
  const port = typeof body.port === 'string' ? Number(body.port) : body.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw statusError('port must be an integer between 1 and 65535', 400);
  const host = trimmedText(body.host, 'host');
  if (!host) throw statusError('host is required', 400);
  return {
    host,
    port,
    baseUrl: `http://${host}:${port}/v1`
  };
}

function validateLmStudioSettingsUpdate(body = {}) {
  const endpoint = validateLmStudioEndpoint(body);
  const model = trimmedText(body.model, 'model');
  if (!model) throw statusError('model is required', 400);
  const thinkingEffort = validateLmStudioThinkingEffortUpdate(body);
  return {
    ...endpoint,
    model,
    thinkingEffort
  };
}

async function fetchLmStudioModelCatalog(body = {}) {
  const connection = validateLmStudioEndpoint(body);
  let response;
  try {
    response = await fetch(`${connection.baseUrl}/models`);
  } catch (error) {
    throw lmStudioModelListUnavailableError({ target: connection.baseUrl, cause: error });
  }
  const text = await response.text();
  if (!response.ok) {
    throw statusError(`LM Studio model list request failed: ${response.status} ${text}`.trim(), 502);
  }
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw statusError('LM Studio model list response was not valid JSON', 502);
  }
  const models = Array.isArray(payload?.data)
    ? payload.data
      .map((entry) => {
        const id = String(entry?.id ?? '').trim();
        if (!id) return null;
        return { id, label: id };
      })
      .filter(Boolean)
    : [];
  return {
    host: connection.host,
    port: connection.port,
    base_url: connection.baseUrl,
    models
  };
}

export async function ensureLmStudioConfigLoaded(context, { allowMissing = false } = {}) {
  if (context.lmStudioConfig && typeof context.lmStudioConfig === 'object') {
    const normalizedConfig = normalizeLmStudioConfig(context.lmStudioConfig);
    for (const key of Object.keys(context.lmStudioConfig)) delete context.lmStudioConfig[key];
    Object.assign(context.lmStudioConfig, normalizedConfig);
    return context.lmStudioConfig;
  }
  if (!context.lmStudioConfigPath) {
    if (allowMissing) return null;
    throw lmStudioConfigRequiredError();
  }
  let loadedConfig;
  try {
    loadedConfig = await loadLmStudioConfig(context.lmStudioConfigPath);
  } catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return null;
    if (error?.code === 'ENOENT') throw lmStudioConfigRequiredError();
    throw error;
  }
  // A save that finished while this read was in flight already holds the newer config; the bytes read here must not
  // replace it.
  if (!context.lmStudioConfig) context.lmStudioConfig = loadedConfig;
  return context.lmStudioConfig;
}

// What a save builds on, and what the Gemini model list reads its current model from: the current config, or an empty
// one when there is none to carry over — the file is missing or broken. Everything that runs on the config uses
// ensureLmStudioConfigLoaded instead, which refuses a broken file.
async function loadLmStudioConfigToBuildOn(context) {
  try {
    return (await ensureLmStudioConfigLoaded(context, { allowMissing: true })) ?? {};
  } catch (error) {
    if (error instanceof LmStudioConfigBrokenError) return {};
    throw error;
  }
}

export async function ensureLmStudioConversationConfig(context) {
  const config = await ensureLmStudioConfigLoaded(context);
  const geminiApiKeyPath = resolveContextGeminiKeyPath(context);
  if (config.provider === 'gemini') {
    const geminiModel = String(config.gemini_model ?? '').trim();
    if (!geminiModel) throw geminiConfigRequiredError();
    await readGeminiApiKey(geminiApiKeyPath);
    return {
      ...config,
      gemini_api_key_path: geminiApiKeyPath
    };
  }
  if (config.provider === 'lmstudio') {
    const baseUrl = String(config?.base_url ?? '').trim();
    const chatModel = String(config?.chat_model ?? '').trim();
    if (!baseUrl || !chatModel) {
      throw lmStudioConfigRequiredError();
    }
    return {
      ...config,
      gemini_api_key_path: geminiApiKeyPath
    };
  }
  throw new Error(`Unsupported LLM provider: ${JSON.stringify(config?.provider)}`);
}

// Refuses a config path that a rename cannot replace, so that the key file is not written ahead of a replacement that
// is bound to fail.
async function assertConfigFileReplaceable(configPath) {
  let stats;
  try {
    stats = await fs.lstat(configPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (stats.isDirectory()) throw new Error(`EISDIR: illegal operation on a directory, replace '${configPath}'`);
}

// The in-memory config follows the file: it changes only after the file has been replaced, so a failed save leaves
// both at the previous value.
async function persistLmStudioConfig(context, nextConfig, { beforeReplace } = {}) {
  const persisted = { ...nextConfig };
  delete persisted.gemini_api_key;
  delete persisted.gemini_api_key_path;
  await writeSettingsFile(context.lmStudioConfigPath, persisted, { beforeReplace });
  const existingConfig = context.lmStudioConfig;
  if (existingConfig && typeof existingConfig === 'object') {
    for (const key of Object.keys(existingConfig)) delete existingConfig[key];
    Object.assign(existingConfig, persisted);
  } else {
    context.lmStudioConfig = persisted;
  }
}

// Applies one PATCH body to the current config and returns the response shape. It runs inside the config file's
// queue, so the current config it reads, the key file and the config file all belong to this one save. Everything that
// can refuse the save, building the response included, comes before the first write.
async function saveLmStudioSettings(context, body) {
  const currentConfig = await loadLmStudioConfigToBuildOn(context);
  const targetProvider = hasOwnProperty(body, 'provider')
    ? body.provider
    : (currentConfig.provider ?? 'lmstudio');
  if (targetProvider !== 'lmstudio' && targetProvider !== 'gemini') {
    throw statusError('provider must be lmstudio or gemini', 400);
  }
  const geminiApiKeyPath = resolveContextGeminiKeyPath(context);
  if (targetProvider === 'gemini') {
    const rawGeminiModel = hasOwnProperty(body, 'gemini_model')
      ? body.gemini_model
      : (currentConfig.gemini_model ?? GEMINI_DEFAULT_MODEL);
    if (typeof rawGeminiModel !== 'string' || !rawGeminiModel.trim()) {
      throw statusError('gemini_model is required', 400);
    }
    const geminiModel = rawGeminiModel.trim();
    const hasRawKey = hasOwnProperty(body, 'gemini_api_key')
      && body.gemini_api_key !== undefined
      && body.gemini_api_key !== null
      && body.gemini_api_key !== '';
    let beforeReplace;
    if (hasRawKey) {
      const apiKey = validateGeminiApiKey(body.gemini_api_key);
      beforeReplace = async () => {
        await assertConfigFileReplaceable(context.lmStudioConfigPath);
        await writeGeminiApiKey(geminiApiKeyPath, apiKey);
      };
    } else if (!(await hasGeminiApiKey(geminiApiKeyPath))) {
      throw statusError('Gemini APIキーが未保存です。APIキーを入力してください。', 400);
    }
    const nextConfig = normalizeLmStudioConfig({
      ...currentConfig,
      provider: 'gemini',
      gemini_model: geminiModel
    });
    const response = normalizeLmStudioSettingsShape(nextConfig, { hasGeminiKey: true });
    await persistLmStudioConfig(context, nextConfig, { beforeReplace });
    return response;
  }

  const update = validateLmStudioSettingsUpdate(body);
  const nextConfig = normalizeLmStudioConfig({
    ...currentConfig,
    provider: 'lmstudio',
    base_url: update.baseUrl,
    chat_model: update.model,
    reflection_model: update.model,
    gemini_model: currentConfig.gemini_model ?? GEMINI_DEFAULT_MODEL,
    thinking_effort: update.thinkingEffort === undefined
      ? normalizeLmStudioThinkingEffort(currentConfig.thinking_effort)
      : update.thinkingEffort
  });
  const hasGeminiKey = await hasGeminiApiKey(geminiApiKeyPath);
  const response = normalizeLmStudioSettingsShape(nextConfig, { hasGeminiKey });
  await persistLmStudioConfig(context, nextConfig);
  return response;
}

export function canHandleLmStudioSettingsRoute(method, pathname) {
  if (method === 'GET' && pathname === '/api/settings/lmstudio') return true;
  if (method === 'PATCH' && pathname === '/api/settings/lmstudio') return true;
  if (method === 'POST' && pathname === '/api/settings/lmstudio/models') return true;
  if (method === 'POST' && pathname === '/api/settings/gemini/models') return true;
  return false;
}

export async function handleLmStudioSettingsApi({ req, res, url, context, sendJson, readBody }) {
  if (!canHandleLmStudioSettingsRoute(req.method, url.pathname)) return false;

  if (req.method === 'GET' && url.pathname === '/api/settings/lmstudio') {
    const config = await ensureLmStudioConfigLoaded(context, { allowMissing: true });
    const hasGeminiKey = await hasGeminiApiKey(resolveContextGeminiKeyPath(context));
    sendJson(res, normalizeLmStudioSettingsShape(config ?? {}, { hasGeminiKey }));
    return true;
  }

  if (req.method === 'PATCH' && url.pathname === '/api/settings/lmstudio') {
    // A config file that cannot be read is answered by the outer handler, ahead of anything about the request body.
    await loadLmStudioConfigToBuildOn(context);
    let body = null;
    try {
      body = await readBody(req);
      const saved = await runInSettingsFileQueue(context.lmStudioConfigPath, () => saveLmStudioSettings(context, body));
      sendJson(res, saved);
    } catch (error) {
      // Validation rejects carry an explicit 400; an fs-origin persist failure (EACCES etc.) has no
      // statusCode and surfaces as a 500 server failure, consistent with the outer createServer catch —
      // never mislabeled as client input 400.
      const safeError = maskErrorForResponse(error, body?.gemini_api_key);
      sendJson(res, errorResponsePayload(safeError), error.statusCode ?? 500);
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/settings/lmstudio/models') {
    const body = await readBody(req);
    try {
      sendJson(res, await fetchLmStudioModelCatalog(body));
    } catch (error) {
      // Validation rejects carry an explicit 400 and an LM Studio reachability failure carries 502 with its
      // error_code / target / cause; an unclassified failure without a statusCode surfaces as a 500 server
      // failure, consistent with the outer createServer catch.
      sendJson(res, errorResponsePayload(error), error.statusCode ?? 500);
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/settings/gemini/models') {
    let body = null;
    let resolvedApiKey = '';
    try {
      body = await readBody(req);
      const geminiApiKeyPath = resolveContextGeminiKeyPath(context);
      const hasInlineKey = hasOwnProperty(body, 'api_key')
        && body.api_key !== undefined
        && body.api_key !== null
        && body.api_key !== '';
      if (hasInlineKey) {
        resolvedApiKey = validateGeminiApiKey(body.api_key);
      } else {
        try {
          resolvedApiKey = await readGeminiApiKey(geminiApiKeyPath);
        } catch (error) {
          if (error?.errorCode === 'GEMINI_CONFIG_REQUIRED') {
            throw statusError('Gemini APIキーが未保存です。APIキーを入力してください。', 400);
          }
          throw error;
        }
      }
      const models = await listGeminiModels({
        apiKey: resolvedApiKey,
        fetchImpl: context.geminiFetchImpl
      });
      const currentConfig = await loadLmStudioConfigToBuildOn(context);
      const hasGeminiKey = await hasGeminiApiKey(geminiApiKeyPath);
      sendJson(res, {
        models,
        current: String(currentConfig.gemini_model ?? GEMINI_DEFAULT_MODEL).trim() || GEMINI_DEFAULT_MODEL,
        has_gemini_key: hasGeminiKey,
        default_model: GEMINI_DEFAULT_MODEL
      });
    } catch (error) {
      const safeError = maskErrorForResponse(error, resolvedApiKey || body?.api_key);
      sendJson(res, errorResponsePayload(safeError), error.statusCode ?? 500);
    }
    return true;
  }

  return false;
}
