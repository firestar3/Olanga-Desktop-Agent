'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const root = path.join(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

function launch(argv, { earlyOpen = false, isolated = false, platform = 'win32' } = {}) {
  const events = [];
  const display = { workArea: { x: 0, y: 0 }, workAreaSize: { width: 1600, height: 900 } };
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.visible = options.show;
      this.webContents = Object.assign(new EventEmitter(), {
        setAudioMuted: muted => { this.muted = muted; },
        session: { setPermissionRequestHandler() {} },
        setWindowOpenHandler() {}
      });
    }
    loadFile(file) { this.file = file; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    isDestroyed() { return false; }
    focus() { events.push('focus'); }
    show() { this.visible = true; events.push('show'); this.emit('show'); }
    hide() { this.visible = false; this.emit('hide'); }
  }
  const context = vm.createContext({
    path, pathToFileURL, __dirname: root, process: { argv, platform }, app: { isPackaged: true }, BrowserWindow,
    screen: { getPrimaryDisplay: () => display }, mainWindow: null, pendingMainWindowShow: false,
    volumeHost: null, APP_ICON: 'icon', isolatedFixture: isolated, setTimeout() {},
    watchAppClock() {}, syncCompanionPresentation() {}, publishAppVisibility() {},
    ensureWindowExpanded() { events.push('expand'); }
  });
  const flags = source.slice(source.indexOf('const isDev ='), source.indexOf('const APP_ID ='));
  const windows = source.slice(source.indexOf('function createWindow()'), source.indexOf('function createTray()'));
  vm.runInContext(flags + '\n' + windows, context);
  if (earlyOpen) context.showMainWindow();
  context.createWindow();
  return { win: context.mainWindow, open: context.showMainWindow, events, context };
}

test('login loads the app and keeps audio active without opening a window', () => {
  const { win, open, events } = launch(['--hidden']);
  assert.equal(win.isVisible(), false);
  assert.equal(win.options.webPreferences.backgroundThrottling, false);
  assert.ok(win.options.webPreferences.additionalArguments.includes('--olanga-speech-worker'));
  assert.equal(win.file, path.join(root, 'index.html'));
  win.emit('ready-to-show');
  win.webContents.emit('did-finish-load');
  assert.deepEqual(events, []);
  assert.equal(win.isVisible(), false);
  open();
  assert.deepEqual(events, ['show', 'expand', 'focus']);
  win.emit('close', { preventDefault() {} });
  win.webContents.emit('did-finish-load');
  assert.equal(win.isVisible(), false);
  assert.equal(events.length, 3);
  open();
  assert.equal(win.isVisible(), true);
});

test('opening from the tray during page load does not wait for first paint or show twice', () => {
  const { win, open, events } = launch(['--hidden']);
  open();
  assert.equal(win.isVisible(), true);
  win.webContents.emit('did-finish-load');
  win.emit('ready-to-show');
  assert.deepEqual(events, ['show', 'expand', 'focus', 'expand']);
});

test('a second launch before window creation overrides a hidden login', () => {
  const { win, events, context } = launch(['--hidden'], { earlyOpen: true });
  assert.notEqual(win.options.paintWhenInitiallyHidden, false);
  win.emit('ready-to-show');
  assert.deepEqual(events, ['expand', 'show']);
  assert.equal(context.pendingMainWindowShow, false);
});

test('normal and post-update launches still paint once and open automatically', () => {
  for (const flag of [null, '--updated', '--update-recovery']) {
    const { win, events } = launch(flag ? ['--hidden', flag] : []);
    assert.notEqual(win.options.paintWhenInitiallyHidden, false);
    assert.equal(win.isVisible(), false);
    win.emit('ready-to-show');
    win.emit('ready-to-show');
    assert.deepEqual(events, flag ? ['expand', 'show', 'focus'] : ['expand', 'show']);
  }
});

test('a hidden or minimized navigation restores audio scheduling before scripts load without showing the window', () => {
  const { win, open, events } = launch(['--hidden']);
  const address = pathToFileURL(win.file).href;
  const scheduled = [];
  win.webContents.setBackgroundThrottling = value => scheduled.push(value);
  win.webContents.emit('did-navigate', {}, address);
  win.webContents.emit('did-navigate', {}, address);
  assert.deepEqual(scheduled, [false, false]);
  assert.deepEqual(events, []);
  assert.equal(win.isVisible(), false);
  open();
  win.webContents.emit('did-navigate', {}, address);
  assert.equal(scheduled.length, 2, 'visible pages keep their existing policy');
  win.isMinimized = () => true;
  win.webContents.emit('did-navigate', {}, address);
  assert.deepEqual(scheduled, [false, false, false]);
  assert.deepEqual(events, ['show', 'expand', 'focus']);
});

test('navigation scheduling ignores other pages and retired windows', () => {
  const { win, context } = launch(['--hidden']);
  const address = pathToFileURL(win.file).href;
  win.webContents.setBackgroundThrottling = () => assert.fail('unexpected scheduling change');
  win.webContents.emit('did-navigate', {}, 'about:blank');
  win.webContents.emit('did-navigate', {}, address + '?other');
  win.isDestroyed = () => true;
  win.webContents.emit('did-navigate', {}, address);
  win.isDestroyed = () => false;
  context.createWindow();
  win.webContents.emit('did-navigate', {}, address);
});

test('other platforms keep the existing audio preference without a navigation override', () => {
  const { win } = launch(['--hidden'], { platform: 'linux' });
  assert.equal(win.options.webPreferences.backgroundThrottling, false);
  assert.equal(win.webContents.listenerCount('did-navigate'), 0);
});

test('isolated launches never unmute or open a real window', () => {
  for (const args of [[], ['--hidden'], ['--hidden', '--updated']]) {
    const { win, events, open } = launch(args, { isolated: true });
    win.emit('ready-to-show');
    open();
    assert.equal(win.muted, true);
    assert.equal(win.isVisible(), false);
    assert.deepEqual(events, []);
  }
});
