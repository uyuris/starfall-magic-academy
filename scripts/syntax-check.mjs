// Syntax check for `npm run check`: one Node process reads every declared target file once and
// parses it as an ES module with vm.SourceTextModule. Nothing is evaluated and no import is
// resolved. The first syntax error prints the file path and the error, and exits non-zero.
// Requires `node --experimental-vm-modules`.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The single declaration of the checked file set: explicit files, and directories whose direct
// children with the given extension are checked (non-recursive).
const targetFiles = ['electron/main.mjs'];
const targetDirectories = [
  { dir: 'app/src', ext: '.mjs' },
  { dir: 'app/src/llm', ext: '.mjs' },
  { dir: 'app/src/dungeon', ext: '.mjs' },
  { dir: 'app/src/arena', ext: '.mjs' },
  { dir: 'app/src/electron', ext: '.mjs' },
  { dir: 'app/src/server', ext: '.mjs' },
  { dir: 'app/public', ext: '.js' }
];

function fail(message) {
  console.error(`syntax-check: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length > 0) fail(`unknown arguments: ${args.join(' ')}`);

function listDirectory({ dir, ext }) {
  const absolute = path.join(projectRoot, dir);
  let entries;
  try {
    entries = readdirSync(absolute, { withFileTypes: true });
  } catch (error) {
    fail(`cannot read target directory ${dir}: ${error.message}`);
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(ext))
    .map((entry) => path.join(dir, entry.name))
    .sort();
  if (files.length === 0) fail(`no *${ext} files in target directory ${dir}`);
  return files;
}

const files = [...targetFiles, ...targetDirectories.flatMap(listDirectory)];

for (const relativePath of files) {
  let source;
  try {
    source = readFileSync(path.join(projectRoot, relativePath), 'utf8');
  } catch (error) {
    fail(`cannot read ${relativePath}: ${error.message}`);
  }
  try {
    new vm.SourceTextModule(source, { identifier: relativePath });
  } catch (error) {
    fail(`${relativePath}: ${error.name}: ${error.message}`);
  }
}

console.log(`syntax-check: ${files.length} files parsed`);
