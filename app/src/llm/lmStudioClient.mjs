import { promises as fs } from 'node:fs';
import { faceExpressions } from '../faceExpressions.mjs';
import { conversationFinalizationStageFields, ROUTING_HUB_SOURCE_TYPE } from '../routingMetaContext.mjs';
import { readRoutingPersonaKnownPlayerName } from '../routingPersona.mjs';
import { recordLlmRequest } from './llmRequestLog.mjs';
import { runWithLmRequestSlot } from './llmConcurrency.mjs';
import { runOutsideSaveReads } from '../saveReadScope.mjs';
import { GEMINI_DEFAULT_MODEL, postGeminiGeneration } from './geminiClient.mjs';
import { geminiConfigRequiredError, maskApiKeyInText, readGeminiApiKey } from './geminiKeyStore.mjs';

function trimSlash(value) {
  return String(value ?? '').replace(/\/+$/, '');
}

function timeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`LM Studio request timed out after ${timeoutMs}ms`)), timeoutMs);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

const LMSTUDIO_CONFIG_REQUIRED_MESSAGE = 'LM Studioの設定が必要です。設定画面で接続先とモデルを保存してください。';
const LMSTUDIO_CONFIG_BROKEN_MESSAGE = 'LM Studioの設定ファイルが壊れています。設定画面で接続先とモデルを保存し直してください。';
const LMSTUDIO_CONNECTION_UNAVAILABLE_MESSAGE = 'LM Studioの接続が確認できません。LM Studioを起動し、設定画面で接続先とモデルを確認してください。';
const allowedThinkingEfforts = new Set(['low', 'medium', 'high']);
const allowedProviders = new Set(['lmstudio', 'gemini']);

function assertValidProvider(provider) {
  if (!allowedProviders.has(provider)) {
    throw new Error(`Unsupported LLM provider: ${JSON.stringify(provider)}`);
  }
  return provider;
}

export function resolveActiveLlmModel(config) {
  if (!config || typeof config !== 'object') {
    throw new Error('config is required');
  }
  const provider = assertValidProvider(config.provider);
  return provider === 'gemini'
    ? String(config.gemini_model ?? '').trim()
    : String(config.chat_model ?? '').trim();
}

export function normalizeLmStudioThinkingEffort(value) {
  if (value === null || value === undefined) return null;
  return allowedThinkingEfforts.has(value) ? value : null;
}

function reasoningEffortForLmStudioConfig(config = {}) {
  return normalizeLmStudioThinkingEffort(config.thinking_effort) ?? 'none';
}

function lmStudioConfigRequiredError() {
  const error = new Error(LMSTUDIO_CONFIG_REQUIRED_MESSAGE);
  error.code = 'LMSTUDIO_CONFIG_REQUIRED';
  error.errorCode = 'LMSTUDIO_CONFIG_REQUIRED';
  error.statusCode = 503;
  return error;
}

// A transport failure names its cause by the OS/undici code (`EHOSTUNREACH`, `ECONNREFUSED`, ...) when the
// rejecting error nests one under `cause`; otherwise only the message is available and `causeCode` is
// deliberately absent rather than null. A rejection carrying neither is not a nameable cause and fails
// fast instead of degrading to an unnamed failure.
function lmStudioTransportCause(cause) {
  const code = String(cause?.cause?.code ?? '').trim();
  if (code) return { causeCode: code };
  const message = String(cause?.cause?.message ?? cause?.message ?? '').trim();
  if (message) return { causeMessage: message };
  throw new Error('LM Studio transport failure carries neither a cause code nor a cause message');
}

// Stamps the failed request's `target` and exactly one of `causeCode` / `causeMessage` on the error the
// server serializes, and writes the one stderr line per transport failure; the success path stays silent.
export function attachLmStudioTransportDiagnostics(error, { target, cause }) {
  const { causeCode, causeMessage } = lmStudioTransportCause(cause);
  console.error(`lmstudio transport failed target=${target} cause=${causeCode ?? causeMessage}`);
  error.target = target;
  if (causeCode) error.causeCode = causeCode;
  else error.causeMessage = causeMessage;
  return error;
}

function lmStudioConnectionUnavailableError(cause, { target }) {
  const error = new Error(LMSTUDIO_CONNECTION_UNAVAILABLE_MESSAGE);
  error.code = 'LMSTUDIO_CONNECTION_UNAVAILABLE';
  error.errorCode = 'LMSTUDIO_CONNECTION_UNAVAILABLE';
  error.statusCode = 503;
  error.cause = cause;
  return attachLmStudioTransportDiagnostics(error, { target, cause });
}

function isLmStudioTransportError(error) {
  const name = String(error?.name ?? '');
  const code = String(error?.code ?? error?.cause?.code ?? '');
  const message = String(error?.message ?? error?.cause?.message ?? '');
  return name === 'AbortError'
    || code === 'ECONNREFUSED'
    || code === 'ECONNRESET'
    || code === 'EHOSTUNREACH'
    || code === 'ENETUNREACH'
    || code === 'ETIMEDOUT'
    || code === 'UND_ERR_CONNECT_TIMEOUT'
    || code === 'UND_ERR_SOCKET'
    || /fetch failed|failed to fetch|connection refused|connect timeout|timed out|bad port|terminated/i.test(message);
}

async function readLmStudioJsonBody(response, contentType, { target }) {
  try {
    return contentType.includes('application/json') ? await response.json() : JSON.parse(await response.text());
  } catch (error) {
    if (isLmStudioTransportError(error)) throw lmStudioConnectionUnavailableError(error, { target });
    throw error;
  }
}

async function readLmStudioTextBody(response, { target }) {
  try {
    return await response.text();
  } catch (error) {
    if (isLmStudioTransportError(error)) throw lmStudioConnectionUnavailableError(error, { target });
    throw error;
  }
}

const memoryUpdateResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'memory_update_record',
    schema: {
      type: 'object',
      properties: {
        memory_record: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            character_id: { type: 'string' },
            visibility: { type: 'string' },
            type: { type: 'string' },
            text: { type: 'string' },
            source_conversation_id: { type: 'string' },
            work_record_id: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } }
          },
          required: ['id', 'character_id', 'visibility', 'type', 'text', 'source_conversation_id', 'work_record_id', 'tags']
        }
      },
      required: ['memory_record']
    }
  }
};

const skillUpdateResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'skill_update_record',
    schema: {
      type: 'object',
      properties: {
        skill_record: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            character_id: { type: 'string' },
            visibility: { type: 'string' },
            type: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            source_conversation_id: { type: 'string' },
            work_record_id: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } }
          },
          required: ['id', 'character_id', 'visibility', 'type', 'name', 'description', 'source_conversation_id', 'work_record_id', 'tags']
        }
      },
      required: ['skill_record']
    }
  }
};

const faceExpressionChoices = faceExpressions;

const emotionChoiceResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'character_emotion_choice',
    schema: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          enum: faceExpressionChoices
        }
      },
      required: ['expression']
    }
  }
};

const workRecordRecallResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'work_record_recall_choice',
    schema: {
      type: 'object',
      properties: {
        work_record_ids: { type: 'array', items: { type: 'string' } }
      },
      required: ['work_record_ids']
    }
  }
};

const workRecordUpdateResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'work_record_update_record',
    schema: {
      type: 'object',
      properties: {
        work_record: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            character_id: { type: 'string' },
            source_conversation_id: { type: 'string' },
            title: { type: 'string' },
            summary: { type: 'string' },
            flag_update_candidates: { type: 'array', items: { type: 'object' } },
            warnings: { type: 'array', items: { type: 'string' } }
          },
          required: ['id', 'character_id', 'source_conversation_id', 'title', 'summary', 'flag_update_candidates', 'warnings']
        }
      },
      required: ['work_record']
    }
  }
};

const stageFlagJudgmentResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'stage_flag_judgment_record',
    schema: {
      type: 'object',
      properties: {
        flag_results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              flag_id: { type: 'string' },
              achieved: { type: 'boolean' },
              reason: { type: 'string' }
            },
            required: ['flag_id', 'achieved', 'reason']
          }
        }
      },
      required: ['flag_results']
    }
  }
};

// The sole inference transport. Every completion this process sends goes through here, and the HTTP
// issue-and-read runs inside the process-wide LM request slot (`llmConcurrency.mjs`), so the conversation
// main line, prompt prewarm, and the independent bundles all share the one concurrency ceiling.
// Config validation happens before taking the slot; the request timeout starts only once the slot is held, so
// time spent waiting for a slot never counts against the request itself. The wait for the slot and the request run
// outside the caller's save reads, so a load or a deletion never waits for a model.
async function postChatCompletion({ config, model, messages, stream = false, responseFormat, fetchImpl = fetch, onDelta, title = 'LM Studio request', kind = 'unknown' }) {
  if (!config || typeof config !== 'object') {
    throw new Error('config is required');
  }
  const provider = assertValidProvider(config.provider);
  if (provider === 'gemini') {
    const geminiModel = String(config.gemini_model ?? '').trim();
    if (!geminiModel) throw geminiConfigRequiredError();
    return await runOutsideSaveReads(() => runWithLmRequestSlot(async () => {
      const apiKey = await readGeminiApiKey(config.gemini_api_key_path);
      const prompt = messages.map((message) => message.content ?? '').join('\n\n');
      const text = await postGeminiGeneration({
        config,
        apiKey,
        prompt,
        stream,
        onDelta,
        responseFormat,
        fetchImpl
      });
      recordLlmRequest({
        title,
        kind,
        input: maskApiKeyInText(prompt, apiKey),
        output: maskApiKeyInText(text, apiKey)
      });
      return text;
    }));
  }
  const baseUrl = trimSlash(config.base_url);
  if (!baseUrl) throw lmStudioConfigRequiredError();
  const modelId = String(model ?? '').trim();
  if (!modelId) throw lmStudioConfigRequiredError();
  return await runOutsideSaveReads(() => runWithLmRequestSlot(() => issueChatCompletion({ config, baseUrl, modelId, messages, stream, responseFormat, fetchImpl, onDelta, title, kind })));
}

async function issueChatCompletion({ config, baseUrl, modelId, messages, stream, responseFormat, fetchImpl, onDelta, title, kind }) {
  const timeoutMs = Number(config.timeout_ms ?? 120000);
  const timeout = timeoutSignal(timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: timeout.signal,
        body: JSON.stringify({
          model: modelId,
          messages,
          stream,
          reasoning_effort: reasoningEffortForLmStudioConfig(config),
          ...(responseFormat ? { response_format: responseFormat } : {})
        })
      });
    } catch (error) {
      if (isLmStudioTransportError(error)) throw lmStudioConnectionUnavailableError(error, { target: baseUrl });
      throw error;
    }
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!response.ok) {
      const errorText = await readLmStudioTextBody(response, { target: baseUrl });
      throw new Error(`LM Studio ${response.status}: ${errorText}`);
    }
    if (stream) {
      let streamedText;
      try {
        streamedText = await readSseText(response, onDelta, { target: baseUrl });
      } catch (error) {
        if (isLmStudioTransportError(error)) throw lmStudioConnectionUnavailableError(error, { target: baseUrl });
        throw error;
      }
      recordLlmRequest({ title, kind, input: messages.map((message) => message.content ?? '').join('\n\n'), output: streamedText });
      return streamedText;
    }
    const body = await readLmStudioJsonBody(response, contentType, { target: baseUrl });
    const text = body.choices?.[0]?.message?.content ?? '';
    recordLlmRequest({ title, kind, input: messages.map((message) => message.content ?? '').join('\n\n'), output: text });
    return text;
  } finally {
    timeout.clear();
  }
}

// Closing is not finishing: the text counts only once the stream has carried a `finish_reason` or `[DONE]`. A stream that
// closes without either, or carries an `error`, fails the same way as a connection lost midway.
async function readSseText(response, onDelta, { target }) {
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let finished = false;
  const applyPayload = (payload) => {
    if (!payload) return;
    if (payload === '[DONE]') {
      finished = true;
      return;
    }
    const event = JSON.parse(payload);
    if (event.error) {
      throw lmStudioConnectionUnavailableError(new Error(`LM Studio stream reported an error: ${JSON.stringify(event.error)}`), { target });
    }
    if (event.choices?.[0]?.finish_reason) finished = true;
    const delta = event.choices?.[0]?.delta?.content ?? '';
    if (!delta) return;
    text += delta;
    onDelta?.(delta);
  };
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      for (const line of part.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        applyPayload(trimmed.slice(5).trim());
      }
    }
  }
  if (buffer.trim()) {
    for (const line of buffer.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      applyPayload(trimmed.slice(5).trim());
    }
  }
  if (!finished) {
    throw lmStudioConnectionUnavailableError(new Error('LM Studio stream closed before it finished'), { target });
  }
  return text;
}

export function normalizeLmStudioConfig(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('LLM config must be a JSON object');
  }
  if (Object.prototype.hasOwnProperty.call(config, 'gemini_api_key')) {
    throw new Error('gemini_api_key must not be stored in lmstudio.json');
  }
  const provider = assertValidProvider(config.provider);
  let geminiModel = GEMINI_DEFAULT_MODEL;
  if (config.gemini_model !== undefined) {
    if (typeof config.gemini_model !== 'string') {
      throw new Error('gemini_model must be a string');
    }
    geminiModel = config.gemini_model.trim();
  }
  return {
    timeout_ms: 120000,
    stream: true,
    mock_provider_enabled: true,
    ...config,
    provider,
    gemini_model: geminiModel,
    stream: config.stream === undefined ? true : config.stream === true,
    thinking_effort: normalizeLmStudioThinkingEffort(config.thinking_effort)
  };
}

// The config file was read but does not hold a usable config: it is not JSON, or normalizeLmStudioConfig refuses it.
// Saving the settings again replaces the file. `reason` names which of the two it is; the underlying error is not
// carried, because its message can quote the file, and the file can hold an API key.
export class LmStudioConfigBrokenError extends Error {
  constructor(reason) {
    super(LMSTUDIO_CONFIG_BROKEN_MESSAGE);
    this.name = 'LmStudioConfigBrokenError';
    this.code = 'LMSTUDIO_CONFIG_REQUIRED';
    this.errorCode = 'LMSTUDIO_CONFIG_REQUIRED';
    this.statusCode = 503;
    this.reason = reason;
  }
}

// The one place that tells a broken file (LmStudioConfigBrokenError) from a file that is missing or cannot be read
// (the fs error, rethrown as is).
export async function loadLmStudioConfig(path) {
  const text = await fs.readFile(path, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LmStudioConfigBrokenError('not valid JSON');
  }
  try {
    return normalizeLmStudioConfig(parsed);
  } catch {
    throw new LmStudioConfigBrokenError('not a valid connection config');
  }
}

// The config a runtime starts with. A missing or broken file starts it without one: `config` is null,
// `unavailableReason` is the line to log, and the file is left as it is. A file that cannot be read stops the start.
export async function loadStartupLmStudioConfig(path) {
  try {
    return { config: await loadLmStudioConfig(path), unavailableReason: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { config: null, unavailableReason: `LM Studio config not found at ${path}` };
    if (error instanceof LmStudioConfigBrokenError) {
      return { config: null, unavailableReason: `LM Studio config at ${path} is broken (${error.reason}) and was left unchanged` };
    }
    throw error;
  }
}

export async function callLmStudioChat({ config, prompt, fetchImpl, onDelta, title = 'キャラクター会話' }) {
  if (!prompt) throw new Error('prompt is required');
  return postChatCompletion({
    config,
    model: config.chat_model,
    messages: [{ role: 'user', content: prompt }],
    stream: config.stream === true,
    fetchImpl,
    onDelta,
    title,
    kind: 'chat'
  });
}

// ----- utterances (lines a character speaks in a conversation) -----

export const LLM_EMPTY_UTTERANCE_ERROR_CODE = 'LLM_EMPTY_UTTERANCE';
const LLM_EMPTY_UTTERANCE_MESSAGE = '相手の返事が空で届きました。もう一度お試しください。';

// A thinking block runs to its closing tag, or to the end of the text when it was never closed. A closing tag with no
// opening one ends a block the model's template had already opened, so everything before it is thinking too.
const THINKING_BLOCK = /<(think|thinking|thought|reasoning)(?:\s[^<>]*)?>[\s\S]*?(?:<\/\1\s*>|$)/giu;
const THINKING_CHANNEL = /<\|channel>\s*thought\b[\s\S]*?(?:<channel\|>|$)/giu;
const THINKING_LEAD = /^[\s\S]*(?:<\/(?:think|thinking|thought|reasoning)\s*>|<channel\|>)/iu;
const INTERNAL_TAG = /<[/|]?[a-z][^<>]*>/giu;
const INVISIBLE_CHARACTER = /[\s\u200B-\u200D\u2060]/gu;

// Whether the text holds anything to show once thinking blocks and internal tags are set aside. 「……」 and a line of
// gestures in parentheses do.
function hasVisibleUtterance(text) {
  return String(text ?? '')
    .replace(THINKING_BLOCK, '')
    .replace(THINKING_CHANNEL, '')
    .replace(THINKING_LEAD, '')
    .replace(INTERNAL_TAG, '')
    .replace(INVISIBLE_CHARACTER, '') !== '';
}

function emptyUtteranceError() {
  const error = new Error(LLM_EMPTY_UTTERANCE_MESSAGE);
  error.code = LLM_EMPTY_UTTERANCE_ERROR_CODE;
  error.errorCode = LLM_EMPTY_UTTERANCE_ERROR_CODE;
  error.statusCode = 503;
  return error;
}

// The one generation every spoken conversation line goes through. An utterance with nothing to show is a retryable
// failure raised before the caller sees the line, so it is never announced as complete or recorded.
async function callLmStudioUtterance(request) {
  let text;
  try {
    text = await callLmStudioChat(request);
  } catch (error) {
    if (error?.emptyOutput === true) throw emptyUtteranceError();
    throw error;
  }
  if (!hasVisibleUtterance(text)) throw emptyUtteranceError();
  return text;
}

export async function callLmStudioStructuredJson({ config, prompt, fetchImpl, responseFormat, title = '構造化LLMリクエスト' }) {
  if (!prompt) throw new Error('prompt is required');
  const text = await postChatCompletion({
    config,
    model: config.reflection_model ?? config.chat_model,
    messages: [{ role: 'user', content: prompt }],
    stream: false,
    responseFormat,
    fetchImpl,
    title,
    kind: 'structured_json'
  });
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`LM Studio structured JSON parse failed: ${error.message}`);
  }
}

export async function callLmStudioReflectionText({ config, prompt, fetchImpl, title = '継続記録LLMリクエスト' }) {
  if (!prompt) throw new Error('prompt is required');
  return postChatCompletion({
    config,
    model: config.reflection_model ?? config.chat_model,
    messages: [{ role: 'user', content: prompt }],
    stream: false,
    fetchImpl,
    title,
    kind: 'reflection_text'
  });
}

function stripPlainRecordFences(text) {
  return String(text ?? '').trim().replace(/^```(?:text|plain)?\s*/i, '').replace(/```$/i, '').trim();
}

function parsePlainTitleBody(text, fallbackTitle = '会話からの記録') {
  const source = stripPlainRecordFences(text);
  const titleMatch = source.match(/(?:^|\n)\s*タイトル\s*[:：]\s*(.*)/u);
  const bodyMatch = source.match(/(?:^|\n)\s*(?:本文|内容)\s*[:：]\s*([\s\S]*)/u);
  if (titleMatch || bodyMatch) {
    const rawTitle = titleMatch?.[1]?.trim() || fallbackTitle;
    const title = rawTitle.split('\n')[0].trim() || fallbackTitle;
    const body = (bodyMatch?.[1] ?? source.replace(titleMatch?.[0] ?? '', '')).trim();
    return { title, body: body || title };
  }
  const lines = source.split('\n').map((line) => line.trim()).filter(Boolean);
  const title = lines[0] || fallbackTitle;
  const body = lines.slice(1).join('\n').trim() || title;
  return { title, body };
}

function buildMemoryUpdateFromPlainText({ text, conversation, workRecordId }) {
  const body = stripPlainRecordFences(text);
  return {
    memory_record: {
      id: `mem_${conversation.id}`,
      character_id: conversation.character_id,
      visibility: 'character_known',
      type: 'relationship_change',
      text: body,
      source_conversation_id: conversation.id,
      work_record_id: workRecordId,
      tags: []
    }
  };
}

function buildSkillUpdateFromPlainText({ text, conversation, workRecordId }) {
  const parsed = parsePlainTitleBody(text, '会話からの自己変化');
  return {
    skill_record: {
      id: `skill_${conversation.id}`,
      character_id: conversation.character_id,
      visibility: 'character_known',
      type: 'self_change',
      name: parsed.title,
      description: parsed.body,
      source_conversation_id: conversation.id,
      work_record_id: workRecordId,
      tags: []
    }
  };
}

function buildWorkRecordUpdateFromPlainText({ text, conversation, workRecordId }) {
  const parsed = parsePlainTitleBody(text, '会話記録');
  return {
    work_record: {
      id: workRecordId,
      character_id: conversation.character_id,
      source_conversation_id: conversation.id,
      work_record_id: workRecordId,
      title: parsed.title,
      summary: parsed.body,
      flag_update_candidates: [],
      warnings: []
    }
  };
}

// The hub work record's third line: the name the player introduced in this conversation, or 「なし」. Exactly
// one such line is required; it is cut out before the title/body parse so it never reaches the summary.
const ROUTING_HUB_INTRODUCED_NAME_LABEL = '名乗った名前';
const ROUTING_HUB_NO_INTRODUCED_NAME = 'なし';

function buildRoutingHubWorkRecordUpdateFromPlainText({ text, conversation, workRecordId }) {
  const source = stripPlainRecordFences(text);
  const linePattern = new RegExp(`^[ \\t]*${ROUTING_HUB_INTRODUCED_NAME_LABEL}[ \\t]*[:：][ \\t]*(.*)$`, 'gmu');
  const lines = [...source.matchAll(linePattern)];
  if (lines.length !== 1) {
    throw new Error(`routing hub work record must hold exactly one 「${ROUTING_HUB_INTRODUCED_NAME_LABEL}:」 line, found ${lines.length}`);
  }
  const rawName = lines[0][1].trim().replace(/^「(.*)」$/u, '$1').trim();
  if (rawName === '') throw new Error(`routing hub work record 「${ROUTING_HUB_INTRODUCED_NAME_LABEL}:」 line is empty`);
  const remainder = source.replace(lines[0][0], '').trim();
  return {
    ...buildWorkRecordUpdateFromPlainText({ text: remainder, conversation, workRecordId }),
    introduced_player_name: rawName === ROUTING_HUB_NO_INTRODUCED_NAME ? null : rawName
  };
}

// What the guide knows of the player's name, for a hub conversation's records; other conversations carry none.
function continuityKnownPlayerName(conversation, state) {
  return conversation.source_type === ROUTING_HUB_SOURCE_TYPE ? readRoutingPersonaKnownPlayerName(state) : null;
}

function buildEmotionChoicePrompt({ profile, currentConversation = [], playerInput }) {
  const displayName = profile?.display_name ?? 'キャラクター';
  const conversationText = currentConversation.length === 0 ? '- なし' : currentConversation.map((message) => {
    const speaker = message.role === 'assistant' ? displayName : '主人公';
    return `- ${speaker}: ${message.content ?? ''}`;
  }).join('\n');
  return [
    `次の主人公の入力を受け取った直後の${displayName}の感情を、顔アイコン用に1つだけ選ぶ。`,
    '返答本文はまだ書かない。expressionだけをJSONで返す。',
    `使えるexpression: ${faceExpressionChoices.join(', ')}`,
    '',
    '直前までの会話:',
    conversationText,
    '',
    `主人公の発言: ${playerInput ?? ''}`
  ].join('\n');
}

function requireContinuityCharacterName(conversation) {
  const name = conversation.character_name;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error('conversation record must carry a non-empty character_name for its continuity records');
  }
  return name;
}

// The conversation as speaker-named lines, so a person the talk mentions is never taken for one of its speakers.
function continuityTranscriptText(conversation) {
  const speakers = { assistant: requireContinuityCharacterName(conversation), user: '主人公', system: 'システム' };
  return conversation.messages.map((message) => {
    if (!Object.hasOwn(speakers, message.role)) throw new Error(`unknown conversation message role: ${message.role}`);
    return `- ${speakers[message.role]}: ${message.content}`;
  }).join('\n');
}

function buildContinuityUpdatePrompt({ conversation, workRecordId, finalInstruction, knownPlayerName }) {
  if (knownPlayerName !== null && (typeof knownPlayerName !== 'string' || knownPlayerName.trim() === '')) {
    throw new Error('knownPlayerName must be a non-empty string or null');
  }
  return [
    '次の会話セッションだけを根拠に、キャラクターの継続記録を1レコード作成する。',
    `会話の各発言は「- 話者名: 本文」の形式で、話者名がその発言をした本人である。「${requireContinuityCharacterName(conversation)}」の行がキャラクターの発言、「主人公」の行が主人公の発言、「システム」の行が場面の説明で、誰かの発言や予定ではない。記録はキャラクター目線で作成する。`,
    '根拠はここに示す会話セッションだけ。会話全文を出力レコードへ転載しない。',
    '',
    JSON.stringify({
      conversation_id: conversation.id,
      character_id: conversation.character_id,
      character_name: requireContinuityCharacterName(conversation),
      work_record_id: workRecordId,
      ...conversationFinalizationStageFields(conversation),
      ...(knownPlayerName !== null ? { player_name_known_to_character: knownPlayerName } : {})
    }, null, 2),
    '',
    '会話:',
    continuityTranscriptText(conversation),
    '',
    finalInstruction
  ].join('\n');
}

// Who did what in the record: the character and the player are the two speakers, and the player is always 「主人公」.
// The name the guide already holds only tells the generator whom that name in the talk means.
function continuitySubjectRule({ conversation, knownPlayerName }) {
  const characterName = requireContinuityCharacterName(conversation);
  return [
    `${characterName}の行動・発言・変容は、必ず「${characterName}」を主語として書き、「AI」「assistant」「キャラクター」などの役割名では書かない。`,
    '主人公の行動・発言は、必ず「主人公」を主語として書く。',
    ...(knownPlayerName !== null ? ['player_name_known_to_characterは主人公の名前であり、会話の中でその名で呼ばれている人は主人公である。'] : []),
    `会話の中に出た${knownPlayerName !== null ? 'ほかの' : ''}人の名前は、主人公が自分の名前として名乗ったものを除き、主人公とは別の人のものである。主人公が名乗ったときは、その名前を名乗ったことを書き、主語は「主人公」のままにする。`,
    `主人公・${characterName}・話題に出た別の人を互いに取り違えず、行動や願いはその本人を主語として書く。${characterName}が話題にした出来事を、主人公が話したことにしない。その逆にもしない。`
  ].join('');
}

// What the texts carried into later conversations hold (memory, skill and work record, 1:1 and lounge alike): the
// facts of the talk in plain words. A speaker's wording left in them is read back in the next conversation's prompt
// and spoken again.
export const continuityFactsRule = '残すのは、話題の具体的な中身(人・物・場所・作品などの名、数、理由、尋ねたことと答え)、起きた出来事、感情の動きとそのきっかけ、何をするかが決まっている約束、会話から分かる互いの間柄と呼び名である。';
export const continuityPlainWordingRule = '書き方は、その場にいなかった人へ事実を伝える報告文とし、発言を一つずつ追わずに話題ごとにまとめる。話し手の言い回しや比喩は使わず、伝えた内容を平易な言葉に直す。しぐさ・相づち・気遣い・推し量りの言葉は、本人がどう感じたかだけを短く書く。これからの行き先や予定は、本人が発言で口にした行き先と用件だけを書く。挨拶・話し始めの声かけ・見送りのやり取りは書かない。';

function buildMemoryUpdatePrompt({ conversation, workRecordId, knownPlayerName }) {
  return buildContinuityUpdatePrompt({
    conversation,
    workRecordId,
    knownPlayerName,
    finalInstruction: `memory_recordの本文だけを平文で出力する。memory_recordの責務は、主人公との関係性変化と、その変化がどの経験・会話から生じたかを残すこと。textは最大5文。可能な限り具体的な情報を盛り込み、誰が何を言った・したか、どの場面や対象から変化が生じたかを省略しすぎない。${continuitySubjectRule({ conversation, knownPlayerName })}${continuityFactsRule}${continuityPlainWordingRule}`
  });
}

function buildSkillNecessityPrompt({ conversation, workRecordId, knownPlayerName }) {
  return buildContinuityUpdatePrompt({
    conversation,
    workRecordId,
    knownPlayerName,
    finalInstruction: 'skill_record作成の必要性判定だけを行う。今後の振る舞いに決定的な影響を与える自己変化がこの会話で実際に起きた場合だけtrue、それ以外はfalse。回答はtrueもしくはfalseのみを返す。説明文、理由、補足、JSON、Markdownコードブロックは出力しない。'
  });
}

function buildSkillUpdatePrompt({ conversation, workRecordId, knownPlayerName }) {
  return buildContinuityUpdatePrompt({
    conversation,
    workRecordId,
    knownPlayerName,
    finalInstruction: `skill_recordのタイトルと本文を平文で出力する。出力形式は必ず「タイトル: ...」改行「本文: ...」だけにする。責務は、キャラクター自身の変化と、その変化がどの経験・会話から生じたかを残すこと。descriptionは必ず1文。${continuitySubjectRule({ conversation, knownPlayerName })}${continuityPlainWordingRule}`
  });
}

const workRecordInstructionBody = 'work_recordの責務は、その会話セッションで話した中身と起きた出来事を、タイトルと最大20文の本文として残すこと。タイトルは1行。summaryは最大20文。どの話題と出来事も落とさず、誰が何を伝えた・したか、どの場面・対象・判断・変化があったかを具体的に記述する。';

function buildWorkRecordUpdatePrompt({ conversation, workRecordId, knownPlayerName }) {
  const outputShape = conversation.source_type === ROUTING_HUB_SOURCE_TYPE
    ? `出力形式は必ず「タイトル: ...」改行「本文: ...」改行「${ROUTING_HUB_INTRODUCED_NAME_LABEL}: ...」だけにする。${ROUTING_HUB_INTRODUCED_NAME_LABEL}には、この会話で主人公が自分の名前を名乗っていればその名前だけを書き、名乗っていなければ「${ROUTING_HUB_NO_INTRODUCED_NAME}」と書く。`
    : '出力形式は必ず「タイトル: ...」改行「本文: ...」だけにする。';
  return buildContinuityUpdatePrompt({
    conversation,
    workRecordId,
    knownPlayerName,
    finalInstruction: `work_recordのタイトルと本文を平文で出力する。${outputShape}${workRecordInstructionBody}${continuitySubjectRule({ conversation, knownPlayerName })}${continuityFactsRule}${continuityPlainWordingRule}`
  });
}

function buildConversationEndProcessingPrompt({ conversation, workRecordId, finalInstruction }) {
  return [
    '次の会話セッションだけを根拠に、会話終了後の処理を1つ実行する。',
    '根拠はここに示す会話セッションだけ。',
    '',
    JSON.stringify({
      conversation_id: conversation.id,
      character_id: conversation.character_id,
      character_name: conversation.character_name ?? null,
      work_record_id: workRecordId,
      ...conversationFinalizationStageFields(conversation),
      messages: conversation.messages
    }, null, 2),
    '',
    finalInstruction
  ].join('\n');
}

function buildStageFlagJudgmentPrompt({ conversation, workRecordId, flag }) {
  return buildConversationEndProcessingPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      'これは舞台フラグ判定であり、memory_record、skill_record、work_recordは出力しない。',
      '回答はtrueもしくはfalseのみを返す。',
      '会話内で具体的に成立している場合だけtrue。曖昧な連想、舞台名だけ、これから行う約束だけではfalse。',
      'JSON、Markdownコードブロック、理由、補足、ラベル、IDは出力しない。',
      `質問: ${flag.question ?? flag.condition}`
    ].join('\n')
  });
}

export function buildEventFlagJudgmentPrompt({ conversation, workRecordId, flag }) {
  return buildConversationEndProcessingPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      'これはイベントフラグ判定であり、memory_record、skill_record、work_recordは出力しない。',
      '回答はtrueもしくはfalseのみを返す。',
      '会話内で具体的に成立している場合だけtrue。会話が行われた舞台は問わないが、曖昧な連想やこれから確認するだけの話はfalse。',
      '質問が名指す物事そのものが会話の中で話題になった場合だけtrueとし、性質・見た目・働きが似た別の物事は質問の物事として含めずfalseにする。',
      '質問が名指す物事の名が舞台や場所の情報にだけ現れる場合もfalseにする。',
      'JSON、Markdownコードブロック、理由、補足、ラベル、IDは出力しない。',
      `質問: ${flag.question ?? flag.condition}`
    ].join('\n')
  });
}

function buildEventCompletionJudgmentPrompt({ conversation, workRecordId, flag }) {
  return buildConversationEndProcessingPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      'これはイベント完了フラグ判定であり、memory_record、skill_record、work_recordは出力しない。',
      `質問: ${flag.question ?? flag.condition}`,
      '回答はtrueもしくはfalseのみを返す。',
      'この会話内でイベント完了条件が具体的に成立している場合だけtrue。曖昧な示唆、これから倒す宣言、戦闘開始だけではfalse。',
      'JSON、Markdownコードブロック、理由、補足、ラベル、IDは出力しない。'
    ].join('\n')
  });
}

function buildEventParticipantOverrideJudgmentPrompt({ conversation, workRecordId, flag }) {
  return buildConversationEndProcessingPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      'これはイベント同行メンバー上書き判定であり、memory_record、skill_record、work_recordは出力しない。',
      `質問: ${flag.question ?? flag.condition}`,
      '回答はtrueもしくはfalseのみを返す。',
      'trueにするのは、主人公と会話相手が、この既に準備可能なイベントへ一緒に向かう・一緒に実行する準備をこの会話内で具体的に描写または合意した場合だけ。',
      '単なるイベントの噂、知識共有、将来いつか行こうという曖昧な約束、別の人物と行く話、現在の会話相手が同行する意思を示していない場合はfalse。',
      'JSON、Markdownコードブロック、理由、補足、ラベル、IDは出力しない。'
    ].join('\n')
  });
}

function parseBooleanOnlyAnswer(text) {
  return String(text ?? '').trim().toLowerCase() === 'true';
}

// The 談話室 (lounge) per-participant continuation judgment is a strict boolean true/false: true means the current
// speaker wants to remain in the group conversation after their utterance, false means they want to leave the room
// while the other participants stay. Any other output ('', 'maybe', JSON, whitespace-only, ...) is invalid and
// fails fast with a structured error carrying INVALID_LLM_LOUNGE_CONTINUATION_OUTPUT, thrown before the turn is
// persisted, so the record never carries a half-appended turn from a malformed judgment. Unlike
// `parseBooleanOnlyAnswer` this does not silently round non-'true' output to false — a lounge participant must not
// be rounded into exiting the room by a malformed LM response.
export function parseLoungeContinuationChoice(choice) {
  if (typeof choice === 'boolean') return choice;
  const text = String(choice ?? '').trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  const error = new Error(`lounge continuation judgment must be true or false, got ${JSON.stringify(String(choice ?? '').trim())}`);
  error.code = 'INVALID_LLM_LOUNGE_CONTINUATION_OUTPUT';
  error.errorCode = 'INVALID_LLM_LOUNGE_CONTINUATION_OUTPUT';
  error.statusCode = 503;
  throw error;
}

function parseSkillNecessityAnswer(text) {
  const rawAnswer = String(text ?? '').trim();
  const normalized = rawAnswer.toLowerCase();
  if (normalized === 'true') return { necessary: true, raw_answer: rawAnswer };
  if (normalized === 'false') return { necessary: false, raw_answer: rawAnswer };
  return { necessary: null, raw_answer: rawAnswer };
}

export function createLmStudioProviders({ config, fetchImpl, onChatDelta } = {}) {
  if (!config) throw new Error('config is required');
  return {
    chatProvider: ({ prompt }) => callLmStudioUtterance({ config, prompt, fetchImpl, onDelta: onChatDelta, title: 'キャラクター会話生成' }),
    emotionProvider: ({ profile, currentConversation, playerInput, prompt }) => callLmStudioStructuredJson({
      config,
      prompt: prompt ?? buildEmotionChoicePrompt({ profile, currentConversation, playerInput }),
      fetchImpl,
      responseFormat: emotionChoiceResponseFormat,
      title: '顔アイコン感情選択'
    }),
    workRecordRecallProvider: ({ prompt }) => callLmStudioStructuredJson({
      config,
      prompt,
      fetchImpl,
      responseFormat: workRecordRecallResponseFormat,
      title: 'work_record追加読込判定'
    }),
    conversationContinuationProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話終了判定'
    }),
    conversationCutoffProvider: ({ prompt }) => callLmStudioUtterance({
      config,
      prompt,
      fetchImpl,
      title: '会話切上げ発言生成'
    }),
    errandAchievementProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '依頼達成判定'
    }),
    errandWrapUpProvider: ({ prompt }) => callLmStudioUtterance({
      config,
      prompt,
      fetchImpl,
      title: '依頼切上げ発言生成'
    }),
    studyCircleAchievementProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '研究会達成判定'
    }),
    studyCircleWrapUpProvider: ({ prompt }) => callLmStudioUtterance({
      config,
      prompt,
      fetchImpl,
      title: '研究会切上げ発言生成'
    }),
    stageMoveAgreementProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話中移動合意判定'
    }),
    stageMoveDestinationProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話中移動先選択'
    }),
    stageMoveCutoffProvider: ({ prompt }) => callLmStudioUtterance({
      config,
      prompt,
      fetchImpl,
      title: '舞台移動カットオフ発言生成'
    }),
    stageMoveOpeningProvider: ({ prompt }) => callLmStudioUtterance({
      config,
      prompt,
      fetchImpl,
      title: '舞台移動後先行発話生成'
    }),
    routingDestinationProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: 'ルーティング行き先判定'
    }),
    routingTransitionProvider: ({ prompt }) => callLmStudioUtterance({
      config,
      prompt,
      fetchImpl,
      title: 'ルーティング見送り発話生成'
    }),
    routingGraduationGuideProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '卒業ガイド締めくくり相手判定'
    }),
    promptPrewarmProvider: ({ prompt }) => callLmStudioChat({ config, prompt, fetchImpl, title: 'プロンプト事前ウォーム' }),
    memoryUpdateProvider: async ({ conversation, state, workRecordId }) => buildMemoryUpdateFromPlainText({
      text: await callLmStudioReflectionText({
        config,
        prompt: buildMemoryUpdatePrompt({ conversation, workRecordId, knownPlayerName: continuityKnownPlayerName(conversation, state) }),
        fetchImpl,
        title: 'memory更新作成'
      }),
      conversation,
      workRecordId
    }),
    skillNecessityJudgmentProvider: async ({ conversation, state, workRecordId }) => parseSkillNecessityAnswer(await callLmStudioReflectionText({
      config,
      prompt: buildSkillNecessityPrompt({ conversation, workRecordId, knownPlayerName: continuityKnownPlayerName(conversation, state) }),
      fetchImpl,
      title: 'skill更新必要性判定'
    })),
    skillUpdateProvider: async ({ conversation, state, workRecordId }) => buildSkillUpdateFromPlainText({
      text: await callLmStudioReflectionText({
        config,
        prompt: buildSkillUpdatePrompt({ conversation, workRecordId, knownPlayerName: continuityKnownPlayerName(conversation, state) }),
        fetchImpl,
        title: 'skill更新作成'
      }),
      conversation,
      workRecordId
    }),
    workRecordProvider: async ({ conversation, state, workRecordId }) => {
      const text = await callLmStudioReflectionText({
        config,
        prompt: buildWorkRecordUpdatePrompt({ conversation, workRecordId, knownPlayerName: continuityKnownPlayerName(conversation, state) }),
        fetchImpl,
        title: 'work_record更新作成'
      });
      return conversation.source_type === ROUTING_HUB_SOURCE_TYPE
        ? buildRoutingHubWorkRecordUpdateFromPlainText({ text, conversation, workRecordId })
        : buildWorkRecordUpdateFromPlainText({ text, conversation, workRecordId });
    },
    moneyDeltaProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話後所持金増減判定'
    }),
    buddyAgreementProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話後バディ合意判定'
    }),
    enemyHostilityProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話後エネミー敵対判定'
    }),
    affinityDeltaProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話後好感度変化量判定'
    }),
    mpReserveProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '会話後MP温存ライン判定'
    }),
    stageFlagJudgmentProvider: async ({ conversation, workRecordId, candidateFlags }) => {
      const flagResults = [];
      for (const flag of candidateFlags) {
        const rawAnswer = await callLmStudioReflectionText({
          config,
          prompt: buildStageFlagJudgmentPrompt({ conversation, workRecordId, flag }),
          fetchImpl,
          title: `舞台フラグ判定: ${flag.label ?? flag.id}`
        });
        flagResults.push({
          flag_id: flag.id,
          achieved: parseBooleanOnlyAnswer(rawAnswer),
          raw_answer: String(rawAnswer ?? '').trim()
        });
      }
      return { flag_results: flagResults };
    },
    eventFlagJudgmentProvider: async ({ conversation, workRecordId, candidateFlags }) => {
      const flagResults = [];
      for (const flag of candidateFlags) {
        const rawAnswer = await callLmStudioReflectionText({
          config,
          prompt: buildEventFlagJudgmentPrompt({ conversation, workRecordId, flag }),
          fetchImpl,
          title: `イベントフラグ判定: ${flag.label ?? flag.id}`
        });
        flagResults.push({
          flag_id: flag.id,
          achieved: parseBooleanOnlyAnswer(rawAnswer),
          raw_answer: String(rawAnswer ?? '').trim()
        });
      }
      return { flag_results: flagResults };
    },
    eventParticipantOverrideJudgmentProvider: async ({ conversation, workRecordId, candidateFlags }) => {
      const flagResults = [];
      for (const flag of candidateFlags) {
        const rawAnswer = await callLmStudioReflectionText({
          config,
          prompt: buildEventParticipantOverrideJudgmentPrompt({ conversation, workRecordId, flag }),
          fetchImpl,
          title: `イベント同行メンバー上書き判定: ${flag.label ?? flag.id}`
        });
        flagResults.push({
          flag_id: flag.id,
          achieved: parseBooleanOnlyAnswer(rawAnswer),
          raw_answer: String(rawAnswer ?? '').trim()
        });
      }
      return { flag_results: flagResults };
    },
    eventCompletionJudgmentProvider: async ({ conversation, workRecordId, candidateFlags }) => {
      const flagResults = [];
      for (const flag of candidateFlags) {
        const rawAnswer = await callLmStudioReflectionText({
          config,
          prompt: buildEventCompletionJudgmentPrompt({ conversation, workRecordId, flag }),
          fetchImpl,
          title: `イベント完了フラグ判定: ${flag.label ?? flag.id}`
        });
        flagResults.push({
          flag_id: flag.id,
          achieved: parseBooleanOnlyAnswer(rawAnswer),
          raw_answer: String(rawAnswer ?? '').trim()
        });
      }
      return { flag_results: flagResults };
    }
  };
}

// The table-wide lounge event-flag judgment answer: one entry per raised flag (none raised is an empty array), each with
// the raising participant's id out of the seated three. The finalizer re-validates every field and fails fast on shape.
function loungeEventFlagJudgmentResponseFormat({ candidateFlags, participants }) {
  return {
    type: 'json_schema',
    json_schema: {
      name: 'lounge_event_flag_judgment_record',
      schema: {
        type: 'object',
        properties: {
          flag_results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                flag_id: { type: 'string', enum: candidateFlags.map((flag) => flag.id) },
                source_character_id: { type: 'string', enum: participants.map((participant) => participant.character_id) }
              },
              required: ['flag_id', 'source_character_id'],
              additionalProperties: false
            }
          }
        },
        required: ['flag_results']
      }
    }
  };
}

// 談話室 (lounge) group finalization providers: the 6 LM seams the aggregate lounge finalizer calls, once per
// seated participant. Unlike createLmStudioProviders' single-actor finalization providers (which build their own
// 1:1 prompt from a `conversation`), these consume the group-aware `prompt` the lounge finalizer pre-builds — a
// named, multi-speaker transcript with the target participant named — and shape the LM output into the same
// record shapes (`{memory_record}` / `{necessary,raw_answer}` / `{skill_record}` / `{work_record}` / a raw
// −10..+10 affinity string). The participant projection carries the group conversation id and the target
// participant identity so the produced record ids/attribution match the finalizer's participant-scoped write.
export function createLoungeFinalizationProviders({ config, fetchImpl } = {}) {
  if (!config) throw new Error('config is required');
  const projectionFor = (record, participant) => ({
    id: record.id,
    character_id: participant.character_id,
    character_name: participant.character_name
  });
  return {
    memoryUpdateProvider: async ({ prompt, record, participant, workRecordId }) => buildMemoryUpdateFromPlainText({
      text: await callLmStudioReflectionText({ config, prompt, fetchImpl, title: '談話memory更新作成' }),
      conversation: projectionFor(record, participant),
      workRecordId
    }),
    skillNecessityProvider: async ({ prompt }) => parseSkillNecessityAnswer(await callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '談話skill更新必要性判定'
    })),
    skillUpdateProvider: async ({ prompt, record, participant, workRecordId }) => buildSkillUpdateFromPlainText({
      text: await callLmStudioReflectionText({ config, prompt, fetchImpl, title: '談話skill更新作成' }),
      conversation: projectionFor(record, participant),
      workRecordId
    }),
    workRecordProvider: async ({ prompt, record, participant, workRecordId }) => buildWorkRecordUpdateFromPlainText({
      text: await callLmStudioReflectionText({ config, prompt, fetchImpl, title: '談話work_record更新作成' }),
      conversation: projectionFor(record, participant),
      workRecordId
    }),
    affinityDeltaProvider: ({ prompt }) => callLmStudioReflectionText({
      config,
      prompt,
      fetchImpl,
      title: '談話好感度変化量判定'
    }),
    eventFlagJudgmentProvider: ({ prompt, record, candidateFlags }) => callLmStudioStructuredJson({
      config,
      prompt,
      fetchImpl,
      responseFormat: loungeEventFlagJudgmentResponseFormat({ candidateFlags, participants: record.participants }),
      title: '談話イベントフラグ判定'
    })
  };
}
