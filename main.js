const { app, BrowserWindow, ipcMain, shell, Tray, Menu, clipboard, protocol, net, safeStorage, screen, dialog, desktopCapturer, globalShortcut, Notification, powerMonitor } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// A directory preview must never read, migrate or replace the installed
// copy's credentials, Chromium partition, saved routines or update state.
const localPreview = app.isPackaged && require('./package.json').olangaChannel === 'preview';
app.setName(localPreview ? 'olanga-control-preview' : 'olanga-control');
const previewTest = localPreview && process.argv.includes('--preview-test') && process.argv.includes('--hidden');
if (localPreview) {
  const profile = previewTest ? app.commandLine.getSwitchValue('user-data-dir')
    : path.join(app.getPath('appData'), 'olanga-control-preview');
  if (previewTest && (!path.isAbsolute(profile) || !/^packaged-profile-[a-zA-Z0-9_-]+$/.test(path.basename(profile)))) {
    throw new Error('A preview test requires a disposable profile.');
  }
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
}
const isolatedFixture = previewTest || (!app.isPackaged && process.argv.includes('--isolated-test') && process.argv.includes('--hidden'));
if (isolatedFixture && !previewTest) {
  const profile = app.getPath('userData');
  const relative = path.relative(path.join(__dirname, 'build', 'qa'), profile);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Hidden tests require a disposable QA profile.');
  app.setPath('sessionData', profile);
}

const { createStatusOverlay } = require('./desktop/status-overlay');
const { createSportsService } = require('./desktop/sports-service');
const timerOverlay = require('./shared/timer-overlay');
const { registerDesktopAutomation } = require('./desktop/automation');
const { createMediaController, createMediaActions } = require('./desktop/media-controller');
const volumeHost = app.isPackaged && process.platform === 'win32'
  ? path.join(process.resourcesPath, 'Olanga.Volume.exe') : null;
const statusHost = app.isPackaged && process.platform === 'win32'
  ? path.join(process.resourcesPath, 'Olanga.SpotifyStatus.exe') : null;
const playbackHost = app.isPackaged && process.platform === 'win32'
  ? path.join(process.resourcesPath, 'Olanga.Playback.exe') : null;
const { createAppController } = require('./desktop/app-controller');
const appController = createAppController({
  appHost: app.isPackaged && process.platform === 'win32'
    ? path.join(process.resourcesPath, 'app.asar.unpacked/desktop/Olanga.Apps.exe') : null
});
const mediaController = createMediaActions({
  volumeHost, playbackHost,
  tryOpenSpotify: playbackHost ? (signal, onDispatch) => appController.tryOpenNative('Spotify', signal, onDispatch) : null
});
let mediaStatusController = null;
let mediaStatusRequest = null;
function stopMediaObservation() {
  mediaStatusController?.dispose();
  mediaStatusController = null;
  mediaStatusRequest = null;
}
function readMediaSnapshot() {
  if (!getAppVisibility().visible || !sportsSystemAwake) return Promise.resolve({ ok: false, status: 'Closed', reason: 'inactive', message: 'Olanga is hidden.' });
  if (mediaStatusRequest) return mediaStatusRequest;
  // Observation has its own read-only worker so a slow Windows status read
  // cannot occupy the action controller used by voice and playback buttons.
  if (!mediaStatusController) mediaStatusController = createMediaController({ timeoutMs: 5000, statusHost });
  const request = mediaStatusController.execute({ action: 'STATUS', spotifyOnly: true });
  mediaStatusRequest = request;
  request.finally(() => { if (mediaStatusRequest === request) mediaStatusRequest = null; }).catch(() => {});
  return request;
}
const { isTrustedMainFrame, validateStoreKey } = require('./shared/ipc-policy');
const { normalizeNvidiaKey } = require('./shared/nvidia-key');
const { normalizeSavedKeys: normalizeGeminiKeys, validateCandidateKeys: validateGeminiKeys } = require('./shared/gemini-keys');

let mainWindow;
let pendingMainWindowShow = false;
let appVisibilityRevision = 0;
function getAppVisibility() {
  return { visible: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()), revision: appVisibilityRevision };
}
function publishAppVisibility() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  appVisibilityRevision++;
  mainWindow.webContents.send("app-visibility-changed", getAppVisibility());
  syncCompanionPresentation();
}
function syncCompanionPresentation() {
  const visible = getAppVisibility().visible;
  statusOverlay.setMainWindowActive(visible && mainWindow.isFocused());
  if (!visible) stopMediaObservation();
}
function watchAppClock(window) {
  const publish = reason => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send('app-clock-changed', { reason });
  };
  const resumed = () => publish('resume');
  // Windows broadcasts WM_TIMECHANGE even while the app is hidden. Deadline
  // timers can therefore sleep until due without missing a wall-clock jump.
  if (process.platform === 'win32') window.hookWindowMessage(0x001E, () => publish('system-time'));
  powerMonitor.on('resume', resumed);
  window.once('closed', () => powerMonitor.removeListener('resume', resumed));
}
let tray = null;
let desktopAutomation;
let sportsService;
let sportsOverlayActive = false;
let sportsSystemAwake = true;
function syncSportsActivity() { sportsService?.setActive(sportsOverlayActive && sportsSystemAwake); }
function openSportsSettings() {
  showMainWindow();
  mainWindow?.webContents.send('sports-open-settings');
}
const statusOverlay = createStatusOverlay({
  BrowserWindow, ipcMain, screen, basePath: __dirname,
  onSportsActive: (active) => { sportsOverlayActive = active; syncSportsActivity(); },
  onSportsRefresh: () => sportsService?.refresh(),
  onSportsSettings: openSportsSettings,
  onTimersSettings: () => {
    showMainWindow();
    mainWindow?.webContents.send('timer-overlay-open-settings');
  },
  onOpenTimers: () => {
    showMainWindow();
    mainWindow?.webContents.send('timers-open');
  },
  onOpenApp: () => showMainWindow(),
  onQuietCommand: (text, id) => mainWindow?.webContents.send('quiet-command', text, id),
  onQuietStop: id => mainWindow?.webContents.send('quiet-stop', id),
  onQuickAction: (action) => {
    showMainWindow();
    mainWindow?.webContents.send('quick-action-run', action);
  }
});
// Only public, bounded score requests leave the main process. The overlay
// retains connect-src 'none' and never receives credentials or remote markup.
sportsService = createSportsService({
  fetchImpl: (url, options) => net.fetch(url, { ...options, credentials: 'omit', redirect: 'error' }),
  onUpdate: (snapshot) => {
    statusOverlay.setSports(snapshot);
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('sports-snapshot', snapshot);
  }
});
app.whenReady().then(() => {
  powerMonitor.on('suspend', () => { sportsSystemAwake = false; stopMediaObservation(); syncSportsActivity(); });
  powerMonitor.on('resume', () => { sportsSystemAwake = true; syncSportsActivity(); });
});
function createStatusIndicatorWindow() {
  if (isolatedFixture) {
    if (previewTest || !process.argv.includes('--test-overlay-renderer')) return;
    // This exercises the real renderer and preload with native presentation
    // permanently suspended. Hidden tests must never put an orb on screen.
    statusOverlay.setSuspended(true);
    return statusOverlay.create();
  }
  statusOverlay.start();
}
function destroyStatusIndicatorWindow() { statusOverlay.destroy(); }
function sendStatusIndicatorState(state) { statusOverlay.setState(state); }
function setStatusLightMode(mode) { statusOverlay.setMode(mode); }
function setStatusLightSize(size) { statusOverlay.setSize(size); }

// Privileged handlers accept only our own main document, never child frames,
// remote navigation, or the restricted overlay renderer.
const trustedMainIpc = {
  on(channel, handler) {
    ipcMain.on(channel, (event, ...args) => {
      if (!isTrustedMainFrame(event, mainWindow, path.join(__dirname, 'index.html'))) return;
      handler(event, ...args);
    });
  },
  handle(channel, handler) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedMainFrame(event, mainWindow, path.join(__dirname, 'index.html'))) {
        throw new Error('Untrusted app frame');
      }
      return handler(event, ...args);
    });
  }
};

// Size to the current display before maximizing so first paint and monitor
// changes consistently use the full available window.
function ensureWindowExpanded() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const display = screen.getDisplayMatching(mainWindow.getBounds()) || screen.getPrimaryDisplay();
    const bounds = display.bounds;
    if (mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false);
    }
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(400, 550);
    mainWindow.setBounds({
      x: bounds.x,
      y: bounds.y,
      width: Math.max(bounds.width, 800),
      height: Math.max(bounds.height, 600)
    });
    if (!mainWindow.isMaximized()) {
      mainWindow.maximize();
    }
  } catch (error) {
    console.warn('[Main] Failed to expand window:', error.message);
  }
}

const isDev = process.argv.includes('--dev');
// Set when Windows starts Olanga at login, so it boots straight to the tray.
const updateLaunch = process.argv.includes('--updated') || process.argv.includes('--update-recovery');
const startsHidden = process.argv.includes('--hidden') && !updateLaunch;

const APP_ID = localPreview ? 'com.aarav.olanga.preview' : 'com.aarav.olanga';
// Windows selects a crisp frame for each taskbar DPI from the same orb.
const APP_ICON = path.join(__dirname, process.platform === 'win32' ? 'assets/icons/icon.ico' : 'icon.png');
// The tray uses a tightly framed orb and a real native file at every DPI.
const TRAY_ICON = process.platform === 'win32'
  ? path.join(app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : __dirname, 'assets/icons/tray.ico')
  : APP_ICON;
// Without this, Windows groups the taskbar entry and notifications under the
// generic Electron identity instead of Olanga.
app.setAppUserModelId(APP_ID);

// Only an installed build can register itself: during `npm start` the
// executable is electron.exe, which Windows could not relaunch on its own.
function getOpenAtLogin() {
  if (!app.isPackaged || localPreview) return { supported: false, enabled: false };
  try {
    return {
      supported: true,
      enabled: !!app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin
    };
  } catch (error) {
    console.warn('[Main] Failed to read login item settings:', error.message);
    return { supported: true, enabled: false };
  }
}

function setOpenAtLogin(enabled) {
  if (!app.isPackaged || localPreview) return { supported: false, enabled: false };
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      openAsHidden: !!enabled,
      args: ['--hidden']
    });
  } catch (error) {
    console.warn('[Main] Failed to write login item settings:', error.message);
  }
  return getOpenAtLogin();
}

// Serve local read-only assets (the Vosk model tarball) over a CORS-enabled
// custom scheme so the renderer can fetch() them while webSecurity stays on.
const ASSET_SCHEME = 'olanga-asset';

protocol.registerSchemesAsPrivileged([
  {
    scheme: ASSET_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true
    }
  }
]);

// Directories the asset scheme may serve from, most specific first. A packaged
// build keeps the Vosk model beside the asar (see extraResources in
// package.json) because Chromium's file:// handler cannot read inside an asar
// archive, which is what net.fetch below ends up using.
function getAssetRoots() {
  const roots = [__dirname];
  if (app.isPackaged && process.resourcesPath) {
    roots.unshift(process.resourcesPath, path.join(process.resourcesPath, 'app.asar.unpacked'));
  }
  return roots.map((root) => path.normalize(root + path.sep));
}

function resolveAssetPath(requestPath) {
  for (const root of getAssetRoots()) {
    const resolved = path.normalize(path.join(root, requestPath));
    // Never serve files outside the root being checked.
    if (!resolved.startsWith(root)) continue;
    if (fs.existsSync(resolved)) return resolved;
  }
  return null;
}

function registerAssetProtocol() {
  protocol.handle(ASSET_SCHEME, async (request) => {
    const url = new URL(request.url);
    // pathname is absolute-looking ("/vosk-...."); strip the leading slash so
    // path.join keeps the file under the asset root on Windows.
    const requestPath = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const resolved = resolveAssetPath(requestPath);

    if (!resolved) {
      console.warn(`[Main] Asset not found for ${ASSET_SCHEME}:// request:`, requestPath);
      return new Response('Not found', { status: 404 });
    }

    const fileResponse = await net.fetch(pathToFileURL(resolved).toString());
    // The app page runs on file:// (origin "null"), so CORS headers are
    // required for fetch() against this scheme.
    const headers = new Headers(fileResponse.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    return new Response(fileResponse.body, {
      status: fileResponse.status,
      headers
    });
  });
}

function createWindow() {
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;

  mainWindow = new BrowserWindow({
    width: Math.max(width, 1024),
    height: Math.max(height, 700),
    x: display.workArea.x,
    y: display.workArea.y,
    minWidth: 400,
    minHeight: 550,
    frame: false,
    transparent: false,
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        ...(volumeHost ? ['--olanga-volume-worker'] : []),
        ...(app.isPackaged || process.argv.includes('--olanga-speech-worker') ? ['--olanga-speech-worker'] : [])
      ],
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false // CRITICAL: keeps VAD and audio processing running at full speed in the background
    },
    icon: APP_ICON,
    backgroundColor: '#0a0a0f',
    titleBarStyle: 'hidden',
    hasShadow: true
  });

  if (isolatedFixture) mainWindow.webContents.setAudioMuted(true);
  for (const event of ['show', 'hide', 'minimize', 'restore']) mainWindow.on(event, publishAppVisibility);
  for (const event of ['focus', 'blur']) mainWindow.on(event, syncCompanionPresentation);
  watchAppClock(mainWindow);
  mainWindow.once('ready-to-show', () => {
    // A login-item launch stays in the tray; the renderer still boots so the
    // wake word is armed without ever showing the window.
    if (isolatedFixture || (startsHidden && !pendingMainWindowShow)) return;
    pendingMainWindowShow = false;
    ensureWindowExpanded();
    mainWindow.show();
    if (updateLaunch) mainWindow.focus();
    publishAppVisibility();
    // Re-assert after show — Windows sometimes applies a tiny default size on first paint.
    setTimeout(() => { if (mainWindow?.isVisible() && !mainWindow.isMinimized()) ensureWindowExpanded(); }, 50);
  });

  // On Windows a hidden top-level navigation can demote the new renderer
  // to idle priority even with backgroundThrottling disabled. Reapply the
  // window's audio policy before the page starts loading its scripts.
  // OlangaVisibility still suspends drawing while the window is hidden.
  const contents = mainWindow.webContents;
  if (process.platform === 'win32') {
    contents.on('did-navigate', (_event, url) => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents !== contents ||
          (mainWindow.isVisible() && !mainWindow.isMinimized()) ||
          url !== pathToFileURL(path.join(__dirname, 'index.html')).href) return;
      contents.setBackgroundThrottling(false);
    });
  }

  mainWindow.webContents.on('did-finish-load', () => {
    publishAppVisibility();
    // Maximizing an opaque native window also shows it on Windows. Keep login
    // launches and hidden reloads in the tray; the show path expands them.
    if (mainWindow.isVisible() && !mainWindow.isMinimized()) ensureWindowExpanded();
  });
  // The renderer owns the running timers. Discard its last view while it
  // reloads or exits so an old countdown cannot outlive its alarm handler.
  mainWindow.webContents.on('did-start-loading', () => statusOverlay.setTimers({ enabled: false }));
  const clearReplies = () => statusOverlay.setQuietReply({ enabled: false });
  mainWindow.webContents.on('did-start-loading', clearReplies);
  mainWindow.webContents.on('render-process-gone', clearReplies);
  mainWindow.once('closed', clearReplies);
  mainWindow.webContents.on('render-process-gone', () => statusOverlay.setTimers({ enabled: false }));
  mainWindow.once('closed', () => statusOverlay.setTimers({ enabled: false }));
  const cancelRemoteWork = () => {
    nvidiaSpeech?.cancelOwner(contents);
    providerService.cancelOwner(contents);
  };
  contents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) cancelRemoteWork();
  });
  contents.on('render-process-gone', cancelRemoteWork);
  mainWindow.once('closed', cancelRemoteWork);

  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  if (isDev) {
    // Docked rather than detached: a detached window hides behind the
    // maximized application window and looks like it never opened.
    mainWindow.webContents.openDevTools({ mode: 'bottom' });

    // Mirror renderer logs into the terminal so errors are copyable even when
    // DevTools is not visible. Electron 35+ passes a details object; older
    // versions pass positional arguments.
    mainWindow.webContents.on('console-message', (...args) => {
      const details = args[1] && typeof args[1] === 'object'
        ? args[1]
        : { level: args[1], message: args[2], lineNumber: args[3], sourceId: args[4] };
      const where = details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : '';
      console.log(`[Renderer:${details.level}] ${details.message}${where}`);
    });
  }

  mainWindow.webContents.session.setPermissionRequestHandler((webContents, permission, callback) => {
    if (webContents === mainWindow?.webContents && webContents.getURL() === pathToFileURL(path.join(__dirname, 'index.html')).href && permission === 'media') {
      callback(true);
    } else {
      callback(false);
    }
  });

  // Prevent app from closing when clicking the X button
  mainWindow.on('close', (event) => {
    if (!app.isQuiting) {
      event.preventDefault();
      mainWindow.hide();
    }
    return false;
  });
}

function showMainWindow() {
  if (isolatedFixture) return;
  if (!mainWindow || mainWindow.isDestroyed()) { pendingMainWindowShow = true; return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  ensureWindowExpanded();
  mainWindow.focus();
}

function createTray() {
  const iconPath = TRAY_ICON;
  tray = new Tray(iconPath);
  
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Show Olanga', click: () => showMainWindow() },
    { label: 'Live scores settings', click: openSportsSettings },
    { type: 'separator' },
    { label: 'Quit', click: () => {
        app.isQuiting = true;
        app.quit();
      }
    }
  ]);
  
  tray.setToolTip(localPreview ? 'Olanga Preview' : 'Olanga Voice Assistant');
  tray.setContextMenu(contextMenu);
  
  tray.on('click', () => {
    if (mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      showMainWindow();
    }
  });
}

// Windows voices need no HTTP/2 client or protobuf decoder at startup.
let nvidiaSpeech;
function getNvidiaSpeech() {
  return nvidiaSpeech ??= require('./desktop/nvidia-tts').createNvidiaTts();
}

const { createNewsService } = require('./desktop/news-service');
const newsService = createNewsService({ fetchImpl: (url, options) => net.fetch(url, { ...options, credentials: 'omit' }) });

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    const updateAttempt = updateReadiness.acceptLaunchArguments(commandLine);
    showMainWindow();
    if (updateAttempt) void confirmUpdatedApplication();
  });

  app.whenReady().then(() => {
    console.log('[Main] userData:', app.getPath('userData'));
    console.log('[Main] secure-store:', getSecureStorePath());
    registerAssetProtocol();
    createWindow();
    if (!isolatedFixture) createTray();
    createStatusIndicatorWindow();
    desktopAutomation = registerDesktopAutomation({
      ipcMain, dialog, desktopCapturer, screen, globalShortcut, app,
      getMainWindow: () => mainWindow,
      getOverlayWindow: () => statusOverlay.getWindow(),
      setOverlaySuspended: (value) => statusOverlay.setSuspended(isolatedFixture || value)
    });
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      createStatusIndicatorWindow();
    } else {
      showMainWindow();
    }
  });
}

app.on('before-quit', () => {
  app.isQuiting = true;
  mediaController.dispose();
  stopMediaObservation();
  sportsService.dispose();
  nvidiaSpeech?.dispose();
  desktopAutomation?.dispose();
  destroyStatusIndicatorWindow();
});

trustedMainIpc.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

trustedMainIpc.on('window-close', () => {
  if (mainWindow) mainWindow.hide();
});

trustedMainIpc.on('window-expand', () => {
  showMainWindow();
});

trustedMainIpc.on('status-indicator-set', (_event, state) => {
  sendStatusIndicatorState(state);
});

trustedMainIpc.on('status-indicator-set-mode', (_event, mode) => {
  setStatusLightMode(mode);
});

trustedMainIpc.on('status-indicator-set-size', (_event, size) => {
  setStatusLightSize(size);
});

trustedMainIpc.on('status-overlay-set-quick-actions', (_event, actions) => statusOverlay.setQuickActions(actions));
trustedMainIpc.on('status-overlay-quiet-reply', (_event, value) => statusOverlay.setQuietReply(value));
trustedMainIpc.on('sports-set-preferences', (_event, preferences) => sportsService.configure(preferences));
trustedMainIpc.on('timer-overlay-set-snapshot', (_event, snapshot) => statusOverlay.setTimers(timerOverlay.normalizeSnapshot(snapshot)));
trustedMainIpc.handle('sports-get-snapshot', () => sportsService.getSnapshot());
trustedMainIpc.handle('media-get-snapshot', readMediaSnapshot);
trustedMainIpc.on('status-overlay-set-reduced-motion', (_event, enabled) => {
  if (typeof enabled === 'boolean') statusOverlay.setReducedMotion(enabled);
});

trustedMainIpc.handle('get-open-at-login', () => getOpenAtLogin());

trustedMainIpc.handle('set-open-at-login', (_event, enabled) => setOpenAtLogin(enabled));

trustedMainIpc.handle('get-app-visibility', () => getAppVisibility());

trustedMainIpc.handle('get-app-info', () => ({ version: app.getVersion(), packaged: app.isPackaged, preview: localPreview }));

const { createPushToTalk } = require('./desktop/push-to-talk');
const pushToTalk = createPushToTalk({
  globalShortcut,
  onTrigger: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('push-to-talk'); }
});
trustedMainIpc.handle('set-push-to-talk', (_event, value) => pushToTalk.set(value));
app.on('will-quit', () => pushToTalk.dispose());

// Timer and reminder notices appear only when the user is not already looking
// at Olanga, where the ringing card is visible. Olanga plays its own sound.
const activeNotifications = new Set();
trustedMainIpc.on('notify', (_event, payload) => {
  const text = (value, limit) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit) : '');
  const title = text(payload?.title, 80), body = text(payload?.body, 240);
  if (isolatedFixture || !title || !Notification.isSupported()) return;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) return;
  try {
    const notice = new Notification({ title, body, icon: path.join(__dirname, 'icon.png'), silent: true });
    const release = () => activeNotifications.delete(notice);
    notice.on('click', () => { release(); showMainWindow(); });
    notice.on('close', release);
    activeNotifications.add(notice);
    if (activeNotifications.size > 20) activeNotifications.delete(activeNotifications.values().next().value);
    notice.show();
  } catch (error) {
    console.warn('[Main] Notification could not be shown:', error.message);
  }
});

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'spotify:']);

function openExternalSafe(url) {
  try {
    const parsed = new URL(String(url));
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
      console.warn(`[Main] Blocked openExternal for disallowed protocol: ${parsed.protocol}`);
      return;
    }
    shell.openExternal(parsed.toString()).catch(error => {
      console.warn('[Main] Could not open external link:', error.message);
    });
  } catch {
    console.warn(`[Main] Blocked openExternal for invalid URL: ${url}`);
  }
}

trustedMainIpc.on('open-external', (event, url) => {
  openExternalSafe(url);
});

// Escape special characters for SendKeys (+ ^ % ~ ( ) { } [ ]) and single
// quotes for PowerShell single-quoted string literals.
function escapeForSendKeys(value) {
  return String(value ?? '')
    .replace(/[{}^%+~()[\]]/g, '{$&}')
    .replace(/'/g, "''");
}

function runPowerShell(script) {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 30000 },
      (error, stdout, stderr) => {
        if (error) {
          console.warn('[Main] PowerShell error:', error.message, stderr?.toString?.() || '');
        }
        resolve({ error, stdout, stderr });
      }
    );
  });
}

trustedMainIpc.handle('play-spotify', (_event, { type, term }) => mediaController.execute({ action: type, term, spotifyOnly: true }));
trustedMainIpc.handle('reload-spotify', () => mediaController.execute({ action: 'RELOAD', spotifyOnly: true }));
trustedMainIpc.handle('media-control', (_event, command, spotifyOnly, level) => mediaController.execute({ action: String(command).replace(/^MEDIA_/, ''), spotifyOnly, level }));
const { createBrowserNavigation } = require('./desktop/browser-navigation');
const { createBoxScoreController } = require('./desktop/box-score');
const browserNavigation = createBrowserNavigation({ openExternal: link => shell.openExternal(link) });
const boxScores = createBoxScoreController({ sports: sportsService, browserNavigation });
trustedMainIpc.handle('open-box-score', (_event, payload) => boxScores.open(payload));
trustedMainIpc.handle('read-nba-score', (_event, payload) => boxScores.read(payload));
trustedMainIpc.handle('open-site', (_event, payload) => browserNavigation.openSite(payload));
app.on('before-quit', boxScores.cancel);
app.on('before-quit', () => appController.dispose());
trustedMainIpc.on('media-cancel', () => {
  boxScores.cancel();
  mediaController.cancel();
  appController.cancel();
  closeController.cancel();
  screenshotRequest?.abort();
});

trustedMainIpc.handle('list-app-capabilities', () => appController.listCapabilities());
const { createReleaseService } = require('./desktop/release-service');
const { createManualUpdater, createElectronUpdateFetch } = require('./desktop/manual-updater');
const { createInstallerLauncher, readInstallResult } = require('./desktop/update-installer');
const releaseService = createReleaseService({ getInstalledVersion: () => app.getVersion(), fetchImpl: (...args) => net.fetch(...args) });
const updatesDir = path.join(app.getPath('userData'), 'updates');
const { createUpdateReadiness } = require('./desktop/update-readiness');
const updateReadiness = createUpdateReadiness({ updatesDir, appExe: app.getPath('exe'), currentVersion: app.getVersion(), getMainWindow: () => mainWindow });
const installerLauncher = createInstallerLauncher({ quit: () => app.quit(), appExe: app.getPath('exe'), currentVersion: app.getVersion(), updatesDir });
const manualUpdater = createManualUpdater({
  releaseService,
  fetchImpl: createElectronUpdateFetch(net),
  updatesDir,
  installResult: readInstallResult(updatesDir, app.getVersion()),
  getInstalledVersion: () => app.getVersion(),
  canInstall: app.isPackaged && !localPreview && process.platform === 'win32',
  launchInstaller: installerLauncher,
  onState: state => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-state-changed', state);
  }
});
// These endpoints accept no URL, path or installer arguments from the renderer.
// Download and installation happen only after their separate user actions.
trustedMainIpc.handle('check-release', () => localPreview ? currentManualUpdateState() : manualUpdater.check({ force: true }));
function currentManualUpdateState() {
  const state = manualUpdater.getState();
  if (localPreview) return { ...state, preview: true, canDownload: false, canInstall: false,
    message: 'This preview uses a separate profile. Manage updates in your installed copy of Olanga.' };
  const result = readInstallResult(updatesDir, app.getVersion());
  return result && state.phase === 'idle' ? { ...state, message: result.message, installationResult: result } : state;
}
async function confirmUpdatedApplication(sender) {
  const result = await updateReadiness.confirmReady(sender);
  if (result.ready) {
    // The supervisor commits its receipt after reading our acknowledgment.
    // This bounded follow-up exists only during an explicitly started update.
    for (let attempt = 0; attempt < 50; attempt++) {
      const state = currentManualUpdateState();
      if (!state.installationResult?.pending) {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-state-changed', state);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  return result;
}
trustedMainIpc.handle('update-renderer-ready', event => confirmUpdatedApplication(event.sender));
trustedMainIpc.handle('update-state', currentManualUpdateState);
trustedMainIpc.handle('update-download', () => localPreview ? currentManualUpdateState() : manualUpdater.download());
trustedMainIpc.handle('update-cancel', () => localPreview ? currentManualUpdateState() : manualUpdater.cancel());
trustedMainIpc.handle('update-install', () => localPreview ? currentManualUpdateState() : manualUpdater.install());
app.on('before-quit', () => manualUpdater.dispose());
trustedMainIpc.handle('arrange-app', (_event, payload) => appController.arrange(payload));
trustedMainIpc.handle('open-app', async (event, appName, prepareVolume) => {
  if (typeof appName !== 'string' || !appName.trim() || appName.length > 120) return { ok: false, message: 'Please specify an app name.' };
  if (/^spotify$/i.test(appName.trim())) {
    return mediaController.execute({ action: 'OPEN', spotifyOnly: true }, { prepareVolume: prepareVolume === true });
  }
  return appController.open(appName);
});

const { createCloseController } = require('./desktop/close-controller');
const closeController = createCloseController();
app.on('before-quit', () => closeController.dispose());
trustedMainIpc.handle('close-app', (_event, appName) => closeController.close(appName));

let screenshotRequest = null;
app.on('before-quit', () => screenshotRequest?.abort());
trustedMainIpc.handle('request-screenshot', async () => {
  if (screenshotRequest) throw new Error('A screen selection is already open.');
  const controller = new AbortController();
  screenshotRequest = controller;
  const wasVisible = mainWindow.isVisible();
  try {
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'question', title: 'Share a screen selection?',
      message: 'Allow Olanga to analyze the area you select?',
      detail: 'Olanga sends the selected image to Google Gemini to answer your question. Hide private content first. This gives no permission to edit. Windows Snipping Tool places the selection on your clipboard.',
      buttons: ['Cancel', 'Select screen area'], defaultId: 0, cancelId: 0, noLink: true, signal: controller.signal
    });
    if (controller.signal.aborted || choice.response !== 1) return null;
    const previousImage = clipboard.readImage().toPNG();
    statusOverlay.setSuspended(true);
    mainWindow.hide();
    await new Promise(resolve => setTimeout(resolve, 250));
    if (controller.signal.aborted) return null;
    await shell.openExternal('ms-screenclip:');
    return await new Promise(resolve => {
      let attempts = 0;
      const finish = value => { clearInterval(interval); controller.signal.removeEventListener('abort', cancel); resolve(value); };
      const cancel = () => finish(null);
      const interval = setInterval(() => {
        try {
          const image = clipboard.readImage();
          if (!image.isEmpty() && !image.toPNG().equals(previousImage)) finish(image.toDataURL());
          else if (++attempts >= 60) finish(null);
        } catch (_) { finish(null); }
      }, 500);
      controller.signal.addEventListener('abort', cancel, { once: true });
      if (controller.signal.aborted) cancel();
    });
  } finally {
    screenshotRequest = null;
    statusOverlay.setSuspended(isolatedFixture);
    if (wasVisible && mainWindow && !mainWindow.isDestroyed()) showMainWindow();
  }
});

trustedMainIpc.handle('fetch-news-bundle', async (event, payload = {}) => {
  return newsService.fetchBundle(payload);
});

trustedMainIpc.handle('nvidia-tts-config', async (event, payload = {}) => {
  const apiKey = normalizeNvidiaKey(payload.apiKey || '');
  const functionId = (payload.functionId || '').trim();

  if (!apiKey) {
    throw new Error('Missing NVIDIA API key');
  }

  return getNvidiaSpeech().configure(event.sender, apiKey, functionId);
});

trustedMainIpc.on('nvidia-tts-cancel', (event, requestId) => {
  nvidiaSpeech?.cancel(event.sender, requestId);
});

trustedMainIpc.handle('nvidia-tts-synthesize', async (event, payload = {}) => {
  let apiKey = normalizeNvidiaKey(payload.apiKey || '');
  // Prefer the renderer key; fall back to the secure store so Magpie still
  // works if the renderer hasn't finished loading keys yet.
  if (!apiKey) {
    try {
      const store = readSecureStore();
      if (store.nvidia_api_key && safeStorage.isEncryptionAvailable()) {
        apiKey = normalizeNvidiaKey(safeStorage.decryptString(Buffer.from(store.nvidia_api_key, 'base64')));
      }
    } catch (error) {
      console.warn('[Main] Failed to load NVIDIA key from secure store:', error.message);
    }
  }

  const functionId = (payload.functionId || '').trim();
  // Magpie rejects inputs over ~2000 chars after normalization.
  const text = String(payload.text || '').trim().slice(0, 1800);
  const voiceName = String(payload.voiceName || '').trim();
  const languageCode = (payload.languageCode || 'en-US').trim() || 'en-US';

  if (!apiKey) {
    throw new Error('Missing NVIDIA API key');
  }

  if (!text) {
    throw new Error('Missing TTS text');
  }

  const startedAt = Date.now();
  try {
    const audioBytes = await getNvidiaSpeech().synthesize(event.sender, {
      requestId: payload.requestId, apiKey, functionId, text, voiceName, languageCode
    });
    console.log(`[Main] Magpie TTS ${text.length} chars, voice=${voiceName}, ${Date.now() - startedAt}ms`);
    // A gRPC frame can share storage with other fields. Give Electron an
    // exact copy so it cannot serialize unrelated bytes from the backing slab.
    if (payload.audioFormat === 'pcm16') return { pcm: new Uint8Array(audioBytes) };
    return { audioBase64: audioBytes.toString('base64') };
  } catch (error) {
    if (error.name === 'AbortError') return { cancelled: true };
    console.warn(`[Main] Magpie TTS failed after ${Date.now() - startedAt}ms: ${error.message}`);
    throw error;
  }
});

// ============================================
// SECURE KEY STORE (encrypted at rest via safeStorage)
// ============================================

function getSecureStorePath() {
  return path.join(app.getPath('userData'), 'secure-store.json');
}

function readSecureStore() {
  let raw;
  try {
    raw = fs.readFileSync(getSecureStorePath(), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Secure credential storage could not be read. Existing data was preserved.');
  }
  try {
    const store = JSON.parse(raw);
    if (!store || typeof store !== 'object' || Array.isArray(store) || Object.values(store).some(value => typeof value !== 'string' || !value)) throw new Error('Invalid secure storage.');
    return store;
  } catch (_) { throw new Error('Secure credential storage is damaged. Existing data was preserved.'); }
}

function writeSecureStore(store) {
  const target = getSecureStorePath();
  const pending = target + '.tmp';
  fs.writeFileSync(pending, JSON.stringify(store), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(pending, target);
}

// Provider requests retrieve saved credentials here, never from renderer payloads.
function getGeminiProviderCredentials() {
  const store = readSecureStore();
  const decrypt = key => {
    if (!store[key]) return null;
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Credential storage unavailable.');
    return safeStorage.decryptString(Buffer.from(store[key], 'base64'));
  };
  const rawKeys = decrypt('gemini_api_keys');
  const savedKeys = rawKeys ? JSON.parse(rawKeys) : [];
  const keys = normalizeGeminiKeys(savedKeys);
  let preferences = {};
  try { const raw = decrypt('app_preferences'); if (raw) preferences = JSON.parse(raw); } catch { /* Invalid optional preferences retain default rotation. */ }
  return { keys, rotation: preferences?.keyRotation === true };
}
const { createProviderService } = require('./desktop/provider-service');
// Chromium's network stack keeps connections to Gemini warm across idle gaps
// and honors system proxy settings. Provider requests never carry cookies.
const providerFetch = (input, init) => net.fetch(input, { ...init, credentials: 'omit' });
const providerService = createProviderService({ fetchImpl: providerFetch, getCredentials: getGeminiProviderCredentials });
trustedMainIpc.handle('provider-generate', (event, payload) => providerService.generate(payload, null, event.sender));
trustedMainIpc.handle('provider-stream', (event, payload) => providerService.generate(payload, text => {
  if (!event.sender.isDestroyed()) event.sender.send('provider-stream-chunk', { requestId: payload.requestId, text });
}, event.sender));
trustedMainIpc.on('provider-warm', event => { void providerService.warm(event.sender); });
trustedMainIpc.handle('provider-cancel', (event, requestId) => providerService.cancel(requestId, event.sender));
trustedMainIpc.handle('provider-status', () => {
  let configured = false;
  try { configured = getGeminiProviderCredentials().keys.some(key => typeof key === 'string' && key.trim()); } catch { /* Status never exposes credential errors or content. */ }
  return { ...providerService.status(), configured };
});
app.on('before-quit', () => providerService.dispose());

require('./desktop/workbench').registerWorkbench({
  ipc: trustedMainIpc, app, dialog, shell, getWindow: () => mainWindow,
  appController, fetchImpl: providerFetch,
  getGeminiKey: () => getGeminiProviderCredentials().keys[0] || ''
});

trustedMainIpc.handle('secure-store-get', async (event, key) => {
  validateStoreKey(key);
  const storePath = getSecureStorePath();
  const store = readSecureStore();
  const encrypted = store[String(key)];
  if (!Object.hasOwn(store, String(key))) {
    console.warn(`[Main] secure-store-get miss for "${key}" (path=${storePath})`);
    return null;
  }
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('OS-level encryption is unavailable');
    }
    const value = safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
    console.log(`[Main] secure-store-get ok for "${key}" (chars=${String(value || '').length})`);
    return value;
  } catch (error) {
    console.warn(`[Main] Failed to decrypt secure value for "${key}".`);
    throw new Error('Secure credential storage could not be decrypted. Existing data was preserved.');
  }
});

trustedMainIpc.handle('secure-store-set', async (event, payload = {}) => {
  const key = validateStoreKey(payload.key);
  const value = key === 'nvidia_api_key' && typeof payload.value === 'string'
    ? normalizeNvidiaKey(payload.value) : payload.value;
  if (value != null && (typeof value !== 'string' || value.length > 100000)) throw new Error('Invalid secure store value');
  if (key === 'gemini_api_keys' && value != null && value !== '') {
    let keys;
    try { keys = JSON.parse(value); } catch { throw new Error('Invalid Gemini API key list.'); }
    validateGeminiKeys(keys);
  }
  if (!key) throw new Error('Missing secure store key');

  const store = readSecureStore();
  // An empty NVIDIA entry is an encrypted deletion tombstone. A missing entry
  // permits legacy migration, so deleting this marker could revive an old key
  // when browser-storage cleanup failed.
  if (value === null || value === undefined || (value === '' && key !== 'nvidia_api_key')) {
    delete store[key];
  } else {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('OS-level encryption is unavailable');
    }
    store[key] = safeStorage.encryptString(String(value)).toString('base64');
  }
  writeSecureStore(store);
  return { ok: true };
});
