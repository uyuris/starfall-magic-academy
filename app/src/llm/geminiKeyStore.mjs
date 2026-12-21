import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const GEMINI_CONFIG_REQUIRED_MESSAGE = 'Gemini APIの設定が必要です。設定画面でAPIキーとモデルを保存してください。';
const GEMINI_KEY_INVALID_FILE_MESSAGE = 'Gemini APIキーファイルの内容が不正です。設定画面でAPIキーを保存し直してください。';

function statusError(message, statusCode, { errorCode = null } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) {
    error.code = errorCode;
    error.errorCode = errorCode;
  }
  return error;
}

export function geminiConfigRequiredError(message = GEMINI_CONFIG_REQUIRED_MESSAGE) {
  return statusError(message, 503, { errorCode: 'GEMINI_CONFIG_REQUIRED' });
}

export function resolveGeminiApiKeyPath({ geminiApiKeyPath, lmStudioConfigPath } = {}) {
  if (geminiApiKeyPath !== undefined && geminiApiKeyPath !== null) {
    if (typeof geminiApiKeyPath !== 'string' || !geminiApiKeyPath.trim()) {
      throw new Error('geminiApiKeyPath must be a non-empty string');
    }
    return path.resolve(geminiApiKeyPath.trim());
  }
  if (process.env.MAGIC_ACADEMY_GEMINI_API_KEY_PATH !== undefined) {
    const envPath = process.env.MAGIC_ACADEMY_GEMINI_API_KEY_PATH.trim();
    if (!envPath) {
      throw new Error('MAGIC_ACADEMY_GEMINI_API_KEY_PATH must not be empty');
    }
    return path.resolve(envPath);
  }
  if (typeof lmStudioConfigPath !== 'string' || !lmStudioConfigPath.trim()) {
    throw new Error('lmStudioConfigPath is required to resolve gemini.key path');
  }
  return path.resolve(path.dirname(lmStudioConfigPath.trim()), 'gemini.key');
}

export function validateGeminiApiKey(rawKey) {
  if (typeof rawKey !== 'string') {
    throw statusError('Gemini APIキーは文字列で指定してください。', 400);
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw statusError('Gemini APIキーを入力してください。', 400);
  }
  if (!/^[\x21-\x7e]+$/.test(trimmed) || /["\\]/.test(trimmed)) {
    throw statusError('Gemini APIキーに空白・改行・制御文字・引用符・バックスラッシュ・非ASCII文字は含められません。', 400);
  }
  return trimmed;
}

export async function writeGeminiApiKey(keyPath, rawKey) {
  if (typeof keyPath !== 'string' || !keyPath.trim()) {
    throw new Error('keyPath must be a non-empty string');
  }
  const key = validateGeminiApiKey(rawKey);
  const resolvedPath = path.resolve(keyPath.trim());
  const dir = path.dirname(resolvedPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolvedPath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.writeFile(tmpPath, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, resolvedPath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
  return resolvedPath;
}

export async function readGeminiApiKey(keyPath) {
  if (typeof keyPath !== 'string' || !keyPath.trim()) {
    throw geminiConfigRequiredError();
  }
  let raw;
  try {
    raw = await fs.readFile(keyPath.trim(), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw geminiConfigRequiredError();
    throw error;
  }
  try {
    return validateGeminiApiKey(raw);
  } catch {
    throw geminiConfigRequiredError(GEMINI_KEY_INVALID_FILE_MESSAGE);
  }
}

export async function hasGeminiApiKey(keyPath) {
  if (typeof keyPath !== 'string' || !keyPath.trim()) {
    return false;
  }
  let raw;
  try {
    raw = await fs.readFile(keyPath.trim(), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  try {
    validateGeminiApiKey(raw);
    return true;
  } catch {
    return false;
  }
}

export function maskApiKeyInText(text, apiKey) {
  const source = String(text ?? '');
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return source;
  let masked = source.split(key).join('<API キー>');
  const encoded = encodeURIComponent(key);
  if (encoded !== key) {
    masked = masked.split(encoded).join('<API キー>');
  }
  return masked;
}
