import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const queueTails = new Map();

function requireSettingsPath(settingsPath) {
  if (typeof settingsPath !== 'string' || !settingsPath.trim()) {
    throw new Error('settings file path must be a non-empty string');
  }
  return path.resolve(settingsPath);
}

// Runs the read-merge-write of one settings file one at a time, in call order, within this process. A rejected
// operation rejects only its own caller; the next one in the queue still runs.
export function runInSettingsFileQueue(settingsPath, operation) {
  const key = requireSettingsPath(settingsPath);
  const previous = queueTails.get(key) ?? Promise.resolve();
  const run = previous.then(operation);
  const tail = run.then(() => {}, () => {}).then(() => {
    if (queueTails.get(key) === tail) queueTails.delete(key);
  });
  queueTails.set(key, tail);
  return run;
}

// Writes the whole settings object to a uniquely named sibling temp file and renames it over the target, so the
// target always holds either its previous bytes or the new bytes. `beforeReplace` runs once the new bytes are
// fully on disk and before the target is replaced: a companion file written there is left untouched when the
// settings bytes cannot be written, and its own failure leaves the target untouched. Any failure removes the temp
// file and is rethrown.
export async function writeSettingsFile(settingsPath, settings, { beforeReplace = async () => {} } = {}) {
  const targetPath = requireSettingsPath(settingsPath);
  const directory = path.dirname(targetPath);
  await fs.mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    await beforeReplace();
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}
