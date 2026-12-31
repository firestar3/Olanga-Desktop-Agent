const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
if (lock.version !== pkg.version || lock.packages[''].version !== pkg.version) throw new Error('Package and lockfile versions differ');
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== 'v' + pkg.version) throw new Error('Release tag must match package.json version');
const required = ['main.js', 'preload.js', 'index.html', 'styles.css', 'settings.css', 'backup-center.css', 'news.css', 'PRIVACY.md', 'assets/fonts/Outfit.ttf', 'assets/fonts/OFL.txt', 'desktop-workflows.css', 'status-indicator.html', 'status-indicator.js', 'status-indicator.css', 'status-indicator-preload.js', 'desktop/automation.js', 'desktop/input-helper.ps1', 'desktop/status-overlay.js', 'shared/quick-actions.js', 'shared/action-plan.js', 'js/desktop-workflows.js', 'icon.png', 'assets/icons/icon.ico', 'assets/icons/orb.svg', 'vosk-model-v2.tar.gz'];
required.push('companion-cards.css', 'js/companion-cards.js', 'desktop/sports-service.js');
required.push('shared/task-dates.js', 'shared/browser-actions.js', 'shared/nba.js', 'desktop/browser-navigation.js', 'desktop/box-score.js');
required.push('desktop/app-host.cs', 'desktop/app-target.cs', 'desktop/app-system.cs');
required.push('scripts/build-speech-runtime.js', 'scripts/speech-matrix.js', 'scripts/speech-search.js', 'docs/VOSK_BROWSER_LICENSE.txt');
required.push('desktop/nvidia-tts.js');
if (pkg.build.beforePack !== './scripts/build-speech-runtime.js' ||
    !pkg.build.files.some(entry => entry.from === 'build/speech' && entry.to === 'build/speech' &&
      ['vosk.js', 'vosk-worker.js', 'LICENSE.txt'].every(name => entry.filter?.includes(name)))) {
  throw new Error('Missing offline speech runtime in package configuration');
}
required.push('desktop/app-native.cs', 'desktop/system-audio.cs', 'desktop/volume-host.cs', 'desktop/spotify-status.cs', 'scripts/build-windows-helpers.js');
required.push('desktop/helper-startup.js', 'desktop/media-runtime.cs', 'desktop/playback-host.cs', 'desktop/spotify-window.cs');
for (const file of required) {
  if (!fs.existsSync(path.join(root, file))) throw new Error('Missing application asset: ' + file);
}
require('./verify-icons').verifyIcons({ root });
for (const file of ['assets/icons/icon.ico', 'icon.png', 'status-indicator.js', 'status-indicator.css', 'desktop-workflows.css', 'desktop/**/*', 'extensions/**/*', 'docs/PHONE_REMOTE.md', 'settings.css', 'backup-center.css', 'news.css', 'PRIVACY.md', 'assets/fonts/**/*']) {
  if (!pkg.build.files.includes(file)) throw new Error('Missing packaged asset: ' + file);
}
if (!pkg.build.files.includes('companion-cards.css')) throw new Error('Missing packaged companion styles');
if (!pkg.build.asarUnpack.includes('desktop/*.ps1')) throw new Error('Native helper must be outside ASAR');
if (!pkg.build.asarUnpack.includes('desktop/app-native.cs') || !pkg.build.asarUnpack.includes('desktop/system-audio.cs') || pkg.build.afterPack !== './scripts/build-windows-helpers.js') {
  throw new Error('Windows media helpers and the volume fallback must be packaged');
}
if (!pkg.build.extraResources.some(item => item.from === 'extensions' && item.to === 'extensions')) throw new Error('Companions must be accessible outside ASAR for installation');
const modelHeader = Buffer.alloc(2);
const modelFile = fs.openSync(path.join(root, 'vosk-model-v2.tar.gz'), 'r');
fs.readSync(modelFile, modelHeader, 0, 2, 0);
fs.closeSync(modelFile);
if (modelHeader[0] !== 0x1f || modelHeader[1] !== 0x8b) throw new Error('Vosk model must be a gzip archive, not a Git LFS pointer');
let count = 0;
function checkDirectory(relative) {
  for (const item of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const file = path.join(relative, item.name);
    if (item.isDirectory()) checkDirectory(file);
    else if (item.name.endsWith('.js')) checkFile(file);
  }
}
function checkFile(file) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, file)], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(file + ': ' + (result.stderr || result.error?.message));
  count++;
}
for (const file of ['main.js', 'preload.js', 'status-indicator.js', 'status-indicator-preload.js']) checkFile(file);
for (const dir of ['js', 'shared', 'desktop', 'extensions']) checkDirectory(dir);
console.log('Checked ' + count + ' JavaScript files, release version and installer assets.');
