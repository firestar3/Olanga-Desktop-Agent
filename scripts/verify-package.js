const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const asar = require('@electron/asar');
const root = path.resolve(__dirname, '..');
const preview = process.argv.includes('--preview');
const buildDir = process.env.OLANGA_BUILD_DIR || (preview ? 'build/preview' : 'dist');
const resources = path.join(path.resolve(root, buildDir), 'win-unpacked/resources');
const archive = path.join(resources, 'app.asar');
const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
for (const [name, contents] of Object.entries(require('./build-speech-runtime').assets())) {
  const file = path.join('build', 'speech', name);
  assert.equal(hash(asar.extractFile(archive, file)), hash(contents), 'Missing or stale local speech asset: ' + name);
}
const files = ['icon.png', 'assets/icons/icon.ico', 'assets/icons/tray.ico', 'main.js', 'preload.js', 'index.html', 'styles.css', 'settings.css', 'backup-center.css', 'news.css', 'PRIVACY.md', 'assets/fonts/Outfit.ttf', 'assets/fonts/OFL.txt', 'node_modules/vosk-browser/dist/vosk.js', 'desktop-workflows.css', 'status-indicator.html', 'status-indicator.js', 'status-indicator.css', 'status-indicator-preload.js'];
function addDirectory(folder) { for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) { const file = folder + '/' + entry.name; if (entry.isDirectory()) addDirectory(file); else if (entry.isFile()) files.push(file); } }
files.push('companion-cards.css');
for (const folder of ['js', 'shared', 'desktop', 'extensions']) addDirectory(folder);
files.push('docs/PHONE_REMOTE.md');
for (const file of files.filter(file => file.startsWith('extensions/'))) assert.equal(hash(fs.readFileSync(path.join(resources, file))), hash(fs.readFileSync(path.join(root, file))), 'Missing or stale installable companion file: ' + file);
for (const file of files) {
  const source = fs.readFileSync(path.join(root, file));
  const packaged = asar.extractFile(archive, path.normalize(file));
  assert.equal(hash(packaged), hash(source), 'Missing or stale packaged file: ' + file);
}
for (const helper of fs.readdirSync(path.join(root, 'desktop')).filter(file => file.endsWith('.ps1'))) {
  assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/desktop', helper)), 'Native helper is not unpacked: ' + helper);
}
assert.equal(hash(fs.readFileSync(path.join(resources, 'app.asar.unpacked/desktop/system-audio.cs'))),
  hash(fs.readFileSync(path.join(root, 'desktop/system-audio.cs'))), 'Fallback volume control is missing or stale');
const windowsInterop = path.join(resources, 'app.asar.unpacked/desktop/Olanga.Windows.dll');
assert.equal(hash(fs.readFileSync(path.join(resources, 'app.asar.unpacked/desktop/app-native.cs'))),
  hash(fs.readFileSync(path.join(root, 'desktop/app-native.cs'))), 'Window interop source is missing or stale');
if (process.platform === 'win32') {
  assert.ok(fs.statSync(windowsInterop).size > 0, 'Compiled window interop is missing');
  const appCatalog = JSON.stringify(require('../shared/app-catalog').APP_CATALOG);
  for (const [worker, protocol] of [
    ['Olanga.Volume.exe', 'OLANGA_VOLUME_V1'], ['Olanga.SpotifyStatus.exe', 'OLANGA_SPOTIFY_V1'],
    ['Olanga.Playback.exe', 'OLANGA_PLAYBACK_V2'],
    ['app.asar.unpacked/desktop/Olanga.Apps.exe', 'OLANGA_APPS_V1 ' + hash(appCatalog)]
  ]) {
    const greeting = require('node:child_process').execFileSync(path.join(resources, worker), [],
      { input: '', encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(greeting.trim(), protocol, 'Packaged worker is unavailable: ' + worker);
  }
}
assert.equal(hash(fs.readFileSync(path.join(resources, 'vosk-model-v2.tar.gz'))), hash(fs.readFileSync(path.join(root, 'vosk-model-v2.tar.gz'))), 'Offline model is missing or stale');
const unpackedTray = path.join(resources, 'app.asar.unpacked/assets/icons/tray.ico');
assert.equal(hash(fs.readFileSync(unpackedTray)), hash(fs.readFileSync(path.join(root, 'assets/icons/tray.ico'))), 'Native tray icon is missing or stale');
const installedPackage = JSON.parse(asar.extractFile(archive, 'package.json').toString());
assert.equal(installedPackage.version, require('../package.json').version);
assert.equal(installedPackage.olangaChannel, preview ? 'preview' : undefined, 'Unexpected package channel');
if (preview) {
  require('./verify-icons').verifyIcons({ root, packaged: true, unpackedOnly: true, buildDir });
  console.log('Verified separate preview channel and embedded Windows app and tray icons.');
}
console.log('Verified ' + files.length + ' packaged source files, native helpers, offline model and version ' + installedPackage.version + '.');
