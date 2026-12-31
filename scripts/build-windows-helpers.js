const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const windows = process.env.SystemRoot || 'C:\\Windows';
const framework = path.join(windows, 'Microsoft.NET/Framework64/v4.0.30319');
const metadata = path.join(windows, 'System32/WinMetadata');

function compile(output, inputs, target) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync(path.join(framework, 'csc.exe'), [
    '/nologo', '/target:' + target, '/platform:x64', '/optimize+', '/warnaserror+', '/out:' + output, ...inputs
  ], { windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
}

function build(output, inputs, protocol) {
  compile(output, inputs, 'exe');
  // Empty input exercises the executable without querying Windows devices.
  const greeting = execFileSync(output, [], { input: '', encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (greeting.trim() !== protocol) throw new Error(path.basename(output) + ' did not announce its protocol.');
}

function buildAudioWorker({ root, output, deviceSource = path.join(root, 'desktop/system-audio.cs') }) {
  build(output, [path.join(root, 'desktop/volume-host.cs'), deviceSource], 'OLANGA_VOLUME_V1');
}

function mediaReferences(sessionSource) {
  return sessionSource ? [sessionSource] : [
    path.join(framework, 'System.Runtime.WindowsRuntime.dll'), path.join(framework, 'System.Runtime.dll'),
    path.join(framework, 'System.Runtime.InteropServices.WindowsRuntime.dll'),
    path.join(metadata, 'Windows.Foundation.winmd'), path.join(metadata, 'Windows.Media.winmd')
  ].map(file => '/r:' + file);
}

function buildSpotifyObserver({ root, output, sessionSource }) {
  build(output, [path.join(root, 'desktop/spotify-status.cs'), path.join(root, 'desktop/media-runtime.cs'),
    ...mediaReferences(sessionSource)], 'OLANGA_SPOTIFY_V1');
}

function buildPlaybackWorker({ root, output, sessionSource }) {
  // Fake sessions also replace the window lookup. No fixture can resolve
  // or invoke a real control, even when given a Windows handle.
  const windowSource = sessionSource ? [] : [path.join(root, 'desktop/spotify-window.cs'),
    ...['UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll'].map(file => '/r:' + path.join(framework, 'WPF', file))];
  build(output, [path.join(root, 'desktop/playback-host.cs'), path.join(root, 'desktop/media-runtime.cs'),
    ...windowSource, ...mediaReferences(sessionSource)], 'OLANGA_PLAYBACK_V2');
}

function buildWindowInterop({ root, output }) {
  compile(output, [path.join(root, 'desktop/app-native.cs')], 'library');
}

function buildAppWorker({ root, output, simulatedSystem }) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const file = output + '.' + require('node:crypto').randomUUID() + '.json';
  const catalog = JSON.stringify(require('../shared/app-catalog').APP_CATALOG);
  const digest = require('node:crypto').createHash('sha256').update(catalog).digest('hex');
  fs.writeFileSync(file, catalog, { flag: 'wx' });
  try {
    // Tests replace both the process and window implementations at compile
    // time. The production worker can select only a bundled catalog entry.
    const system = simulatedSystem ? [simulatedSystem] : [
      path.join(root, 'desktop/app-system.cs'), '/r:' + path.join(path.dirname(output), 'Olanga.Windows.dll')
    ];
    build(output, [
      '/r:System.Web.Extensions.dll', '/resource:' + file + ',Olanga.Catalog.json',
      path.join(root, 'desktop/app-host.cs'), path.join(root, 'desktop/app-target.cs'), ...system
    ], 'OLANGA_APPS_V1 ' + digest);
  } finally { fs.unlinkSync(file); }
}

async function afterPack(context) {
  if (context.electronPlatformName !== 'win32' || process.platform !== 'win32') return;
  const root = path.resolve(__dirname, '..');
  const resources = path.join(context.appOutDir, 'resources');
  buildAudioWorker({ root, output: path.join(resources, 'Olanga.Volume.exe') });
  buildSpotifyObserver({ root, output: path.join(resources, 'Olanga.SpotifyStatus.exe') });
  buildPlaybackWorker({ root, output: path.join(resources, 'Olanga.Playback.exe') });
  buildWindowInterop({ root, output: path.join(resources, 'app.asar.unpacked/desktop/Olanga.Windows.dll') });
  buildAppWorker({ root, output: path.join(resources, 'app.asar.unpacked/desktop/Olanga.Apps.exe') });
}

module.exports = afterPack;
module.exports.buildAudioWorker = buildAudioWorker;
module.exports.buildSpotifyObserver = buildSpotifyObserver;
module.exports.buildPlaybackWorker = buildPlaybackWorker;
module.exports.buildWindowInterop = buildWindowInterop;
module.exports.buildAppWorker = buildAppWorker;
