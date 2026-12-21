export const MAIN_WINDOW_STAGE_WIDTH = 1440;
export const MAIN_WINDOW_STAGE_HEIGHT = 900;
export const MAIN_WINDOW_MIN_WIDTH = 960;
export const MAIN_WINDOW_MIN_HEIGHT = 600;
export const MAIN_WINDOW_ASPECT_RATIO = 16 / 10;
export const MAIN_WINDOW_BACKGROUND_COLOR = '#05060f';

export function createMainWindowOptions() {
  return {
    useContentSize: true,
    width: MAIN_WINDOW_STAGE_WIDTH,
    height: MAIN_WINDOW_STAGE_HEIGHT,
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: MAIN_WINDOW_MIN_HEIGHT,
    backgroundColor: MAIN_WINDOW_BACKGROUND_COLOR,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  };
}

export function attachWindowLifecycle(window, { onClosed } = {}) {
  if (!window || typeof window.once !== 'function') {
    throw new Error('window with once(event, handler) is required');
  }
  if (typeof window.setAspectRatio !== 'function') {
    throw new Error('window with setAspectRatio(ratio) is required');
  }
  window.setAspectRatio(MAIN_WINDOW_ASPECT_RATIO);
  window.once('closed', () => {
    onClosed?.();
  });
  return window;
}

export function resolveMainWindowEntryUrl({ runtimeUrl, isPackaged }) {
  if (!runtimeUrl) return null;
  // The default startup (no initialScreen query) is the title screen, so the packaged app loads the site root.
  return isPackaged ? new URL('/', runtimeUrl).toString() : runtimeUrl;
}

export function shouldCreateMainWindowOnActivate({ mainWindow, runtimeUrl }) {
  if (!runtimeUrl) return false;
  if (!mainWindow) return true;
  if (typeof mainWindow.isDestroyed === 'function') {
    return mainWindow.isDestroyed();
  }
  return false;
}
