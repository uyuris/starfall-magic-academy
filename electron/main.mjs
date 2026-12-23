import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog } from 'electron';

import { createServer, shutdownServer } from '../app/src/server.mjs';
import { loadStartupLmStudioConfig } from '../app/src/llm/lmStudioClient.mjs';
import { ensureElectronRuntimeWorkspace, resolveElectronUserDataRoot } from '../app/src/electron/runtimeWorkspace.mjs';
import { listenInternalServer } from '../app/src/electron/runtimeServer.mjs';
import {
  attachWindowLifecycle,
  createMainWindowOptions,
  resolveMainWindowEntryUrl,
  shouldCreateMainWindowOnActivate
} from '../app/src/electron/windowLifecycle.mjs';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(moduleDir, '..');
const internalHost = '127.0.0.1';
const internalPort = 41731;

let runtimeServer = null;
let runtimeUrl = null;
let mainWindow = null;
let quitting = false;

function resolveResourceRoot() {
  return app.isPackaged ? app.getAppPath() : repoRoot;
}

function shouldOpenDevTools() {
  return !app.isPackaged || process.env.MAGIC_ACADEMY_ELECTRON_DEVTOOLS === '1';
}

function isSmokeMode() {
  return process.env.MAGIC_ACADEMY_ELECTRON_SMOKE === '1';
}

function createMainWindow(url) {
  const window = new BrowserWindow(createMainWindowOptions());
  attachWindowLifecycle(window, {
    onClosed() {
      if (mainWindow === window) mainWindow = null;
    }
  });
  window.once('ready-to-show', () => window.show());
  window.loadURL(url);
  if (shouldOpenDevTools()) window.webContents.openDevTools({ mode: 'detach' });
  return window;
}

async function stopRuntimeServer() {
  if (!runtimeServer) return;
  const server = runtimeServer;
  runtimeServer = null;
  await shutdownServer(server);
}

async function bootElectronRuntime() {
  const workspace = await ensureElectronRuntimeWorkspace({
    resourceRoot: resolveResourceRoot(),
    userDataRoot: app.getPath('userData')
  });
  const { config: lmStudioConfig, unavailableReason } = await loadStartupLmStudioConfig(workspace.lmStudioConfigPath);
  if (unavailableReason) console.error(unavailableReason);
  const started = await listenInternalServer({
    server: createServer({
      root: workspace.projectRoot,
      publicRoot: workspace.publicRoot,
      canonicalAssetsRoot: workspace.canonicalAssetsRoot,
      canonicalVisualSetsRoot: workspace.canonicalVisualSetsRoot,
      worldSettingsWriteTarget: 'config',
      characterAuthoringEnabled: false,
      characterAuthoringDisabledReason: 'desktop_runtime_read_only',
      lmStudioConfig,
      lmStudioConfigPath: workspace.lmStudioConfigPath,
      geminiApiKeyPath: workspace.geminiApiKeyPath
    }),
    host: internalHost,
    port: internalPort
  });
  runtimeServer = started.server;
  runtimeUrl = started.url;
  return started;
}

// The launch-failure dialog body: a short line naming what failed. The error's own message is developer copy
// and goes to the console only.
function launchFailureLine(error) {
  if (error?.code === 'ELECTRON_RUNTIME_PORT_IN_USE') return `port ${internalPort} がほかで使われているため、起動できませんでした。`;
  return '起動中に失敗しました。';
}

async function launch() {
  try {
    const started = await bootElectronRuntime();
    console.log(`STARFALL MAGIC ACADEMY Electron runtime listening on ${started.url}`);
    if (isSmokeMode()) {
      app.quit();
      return;
    }
    const mainWindowEntryUrl = resolveMainWindowEntryUrl({ runtimeUrl: started.url, isPackaged: app.isPackaged });
    mainWindow = createMainWindow(mainWindowEntryUrl);
  } catch (error) {
    console.error(error);
    dialog.showErrorBox('STARFALL MAGIC ACADEMY を起動できません', launchFailureLine(error));
    await stopRuntimeServer();
    app.exit(1);
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (shouldCreateMainWindowOnActivate({ mainWindow, runtimeUrl })) {
    const mainWindowEntryUrl = resolveMainWindowEntryUrl({ runtimeUrl, isPackaged: app.isPackaged });
    mainWindow = createMainWindow(mainWindowEntryUrl);
  }
});

// Quitting (menu, last window on non-darwin, or a SIGTERM/SIGINT that Electron turns into a quit) holds
// the app open until the runtime server has finished its in-flight writes and finalizations.
app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  console.log('STARFALL MAGIC ACADEMY quitting; finishing in-flight requests and finalizations before exit');
  stopRuntimeServer().then(() => app.exit(0), (error) => {
    console.error(error);
    app.exit(1);
  });
});

// userData must be settled before `whenReady`: Electron derives its own caches from it, and the runtime
// workspace (config, saves) lives under it. Dev launches get the `-dev` sibling of the packaged dir.
app.setPath('userData', resolveElectronUserDataRoot({ defaultUserDataRoot: app.getPath('userData'), isPackaged: app.isPackaged }));

app.whenReady().then(launch);
