// Local-only quality check: bundled Vosk + a Windows-generated WAV. No cloud
// request, microphone, playback, app launch, or system volume change occurs.
// Run: electron tests/offline-speech-smoke.js [--compare-grammar]
const { app, BrowserWindow, protocol, net, session } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const readline = require('node:readline');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'build', 'qa');
const command = 'Open Spotify and raise the volume to 75%';
const compareGrammar = process.argv.includes('--compare-grammar');
const reportName = compareGrammar ? 'offline-speech-grammar-comparison' : 'offline-speech-smoke';
// Keep the expected plans independent from the parser being exercised.
const openSpotify = [command, ['[open_app: spotify]', '[volume_set: 75]']];
const examples = compareGrammar ? [
  openSpotify,
  ['Play Spotify and raise the volume to seventy five percent', ['[media_play]', '[volume_set: 75]']],
  ['Launch Notepad and set the volume to 23 percent', ['[open_app: notepad]', '[volume_set: 23]']],
  ['Pause the music', ['[media_pause]']],
  ['Resume playback and lower the volume to forty two percent', ['[media_play]', '[volume_set: 42]']],
  ['Set a timer for seven minutes', ['[set_timer: 420, timer]']],
  ['Open calculator then start a timer for ninety seconds', ['[open_app: calculator]', '[set_timer: 90, timer]']],
  ['Next track and open Firefox', ['[media_next]', '[open_app: firefox]']],
  ['Open the Warriors box score on ESPN in Chrome', ['[open_box_score: gs, chrome, latest]']],
  ['Mark the second one done', { selection: 'the second one', operation: 'COMPLETE_TASK' }],
  ['Do not mark the second one done', null],
  ['What is the weather in Seattle tomorrow?', null],
  ['Open Chrome and find the Warriors box score on ESPN', ['[open_box_score: gs, chrome, latest]']],
  ['How much time is left on my kitchen timer', ['[change_timer: check, 0, kitchen]']],
  ['Do not pause my kitchen timer', null]
] : [openSpotify];
fs.mkdirSync(output, { recursive: true });
app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(output, 'offline-speech-profile-')));
protocol.registerSchemesAsPrivileged([{ scheme: 'olanga-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
const report = { command, compareGrammar, startedAt: new Date().toISOString(), passed: false, network: [], checks: [],
  coverage: { bundledModel: true, realAudioDecode: true, physicalMicrophone: false, providerCalls: false, desktopActions: false, speechPlayback: false } };
let browser;
function check(name, passed, detail) {
  report.checks.push({ name, passed: !!passed, ...(detail === undefined ? {} : { detail }) });
}
async function makeFixtures() {
  const started = performance.now();
  const prompts = examples.map(([text], index) => ({
    text, filename: path.join(output, compareGrammar ? `offline-command-fixture-${index}.wav` : 'offline-speech-fixture.wav')
  }));
  // Load System.Speech once. Each phrase still gets a fresh synthesizer and
  // an independent 15-second deadline. Send paths and phrases only as data.
  const script = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
while ($null -ne ($line = [Console]::ReadLine())) {
    $item = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)))
    $offlineFixtureVoice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try {
        $offlineFixtureVoice.SetOutputToWaveFile($item.filename)
        $offlineFixtureVoice.Speak($item.text)
    } finally { $offlineFixtureVoice.Dispose() }
    [Console]::WriteLine('ready')
}`;
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let outputCount = 0;
    let error = '';
    const timer = setTimeout(() => fail(new Error('WAV generation timed out.')), 15000);
    function fail(reason) {
      clearTimeout(timer);
      child.kill();
      reject(reason);
    }
    child.once('error', fail);
    child.stdout.once('error', fail);
    child.stdin.once('error', fail);
    child.stderr.on('data', chunk => { if (error.length < 300) error += chunk.toString(); });
    const progress = readline.createInterface({ input: child.stdout });
    progress.on('line', line => {
      if (line !== 'ready' || outputCount >= prompts.length) return fail(new Error('Unexpected speech fixture response.'));
      outputCount++;
      timer.refresh();
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0 && outputCount === prompts.length) resolve();
      else reject(new Error(`WAV generation failed (${code}, ${outputCount}/${prompts.length}): ${error.slice(0, 300)}`));
    });
    child.stdin.end(prompts.map(item => Buffer.from(JSON.stringify(item)).toString('base64')).join('\n') + '\n');
  });
  report.generationMs = performance.now() - started;
  return prompts.map(({ text, filename }, index) => {
    const wav = fs.readFileSync(filename);
    report.fixture = { path: filename, bytes: wav.length, source: 'Windows System.Speech.Synthesis; no microphone' };
    (report.fixtures ||= []).push({ command: text, ...report.fixture });
    return { command: text, audio: wav.toString('base64'), expectedActions: examples[index][1] };
  });
}

app.whenReady().then(async () => {
  try {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      report.network.push({ url: details.url, blocked: true }); callback({ cancel: true });
    });
    protocol.handle('olanga-asset', async request => {
      if (new URL(request.url).pathname !== '/vosk-model-v2.tar.gz') return new Response('Not found', { status: 404 });
      const response = await net.fetch(pathToFileURL(path.join(root, 'vosk-model-v2.tar.gz')).href);
      const headers = new Headers(response.headers); headers.set('Access-Control-Allow-Origin', '*');
      return new Response(response.body, { status: response.status, headers });
    });
    const fixtures = await makeFixtures();
    const filename = path.join(output, 'offline-speech-smoke.html');
    require('../scripts/build-speech-runtime')();
    const script = relative => `<script src="${pathToFileURL(path.join(root, relative)).href}"></script>`;
    fs.writeFileSync(filename, `<!doctype html><title>Offline speech verification</title><script>let voskModel = null; let isVoskReady = false;</script>${script('build/speech/vosk.js')}${script('shared/nba.js')}${script('shared/browser-actions.js')}${script('shared/task-dates.js')}${script('shared/fast-intents.js')}${script('js/voice.js')}${script('js/offline-speech.js')}`);
    browser = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    browser.webContents.on('console-message', (event, ...legacy) => {
      const message = event?.message || legacy[1];
      if (message && /error|failed/i.test(message)) (report.rendererMessages ||= []).push(String(message).slice(0, 1000));
    });
    await browser.loadFile(filename);
    const result = await browser.webContents.executeJavaScript(`(async () => {
      const fixtures = ${JSON.stringify(fixtures)};
      const blobs = fixtures.map(fixture => new Blob([Uint8Array.from(atob(fixture.audio), character => character.charCodeAt(0))], {type: 'audio/wav'}));
      const decoders = [];
      const NativeAudioContext = window.AudioContext;
      window.AudioContext = function(config) { const decoder = new NativeAudioContext(config); decoders.push(decoder); return decoder; };
      const runs = [];
      let modelLoadMs;
      if (${compareGrammar}) { const started = performance.now(); await initVosk(); modelLoadMs = performance.now() - started; }
      for (const [index, fixture] of fixtures.entries()) {
        const variants = ${compareGrammar}
          ? [{mode:'general'}, {mode:'commands'}]
          : [{mode:'commands',temperature:'cold'}, {mode:'commands',temperature:'warm'}, {mode:'general',temperature:'warm'}];
        for (const variant of variants) {
          const started = performance.now();
          const transcript = await window.OlangaOfflineSpeech.transcribe(blobs[index], {mode:variant.mode});
          const elapsedMs = performance.now() - started;
          // General dictation can suggest a correction for review. The app
          // never executes that suggestion as if the user had spoken it.
          const correction = variant.mode === 'general' && !${compareGrammar}
            ? OlangaIntents.suggestDictationCorrection(transcript) : null;
          runs.push({ ...variant, command: fixture.command, expectedActions: fixture.expectedActions, transcript, elapsedMs,
            correction, correctionActions: correction && OlangaIntents.parse(correction)?.map(action => action.command.toLowerCase()),
            actions: OlangaIntents.parse(transcript)?.map(action => action.command.toLowerCase()) || OlangaIntents.taskDates.followUp(transcript),
            status: window.OlangaOfflineSpeech.getStatus(), nativeRecognizerCount: voskModel.recognizers.size });
        }
      }
      const controller = new AbortController();
      const pending = window.OlangaOfflineSpeech.transcribe(blobs[0], {signal: controller.signal}).then(() => 'unexpected-success', error => error.name);
      controller.abort();
      const cancellation = await pending;
      return { runs, modelLoadMs, cancellation, finalStatus: window.OlangaOfflineSpeech.getStatus(), nativeRecognizerCount: voskModel.recognizers.size,
        decoderStates: decoders.map(decoder => decoder.state) };
    })()`);
    Object.assign(report, result);
    check('Cold and warm recognition produced text', result.runs.every(run => !!run.transcript.trim()));
    for (const run of result.runs) run.actionsMatch = JSON.stringify(run.actions) === JSON.stringify(run.expectedActions);
    if (compareGrammar) {
      report.comparison = ['general', 'commands'].map(mode => {
        const runs = result.runs.filter(run => run.mode === mode && run.expectedActions);
        return { mode, correctCommands: runs.filter(run => run.actionsMatch).length, totalCommands: runs.length,
          meanMs: runs.reduce((sum, run) => sum + run.elapsedMs, 0) / runs.length,
          outOfScope: result.runs.filter(run => run.mode === mode && !run.expectedActions).map(run => ({ transcript: run.transcript, actions: run.actions })) };
      });
      check('Command grammar preserves the requested plans and rejects non-commands', result.runs.filter(run => run.mode === 'commands').every(run => run.actionsMatch), report.comparison);
    } else {
      const commands = result.runs.filter(run => run.mode === 'commands');
      const original = result.runs.find(run => run.mode === 'general');
      check('Cold and warm commands produce both exact Spotify and 75 percent actions',
        commands.length === 2 && commands.every(run => run.actionsMatch), commands);
      check('Dictation preserves the original or offers the exact correction for review without a raw action',
        original?.actionsMatch || (original?.actions === null && original.correction === command &&
          JSON.stringify(original.correctionActions) === JSON.stringify(original.expectedActions)), original);
    }
    check('Recognizers are removed after both recordings and cancellation', result.nativeRecognizerCount === 0 && result.runs.every(run => run.nativeRecognizerCount === 0));
    check('All audio decoding contexts are closed', result.decoderStates.every(state => state === 'closed'));
    check('Cancellation settles without leaving work active', result.cancellation === 'AbortError' && !result.finalStatus.busy);
    check('No remote network request was attempted', report.network.length === 0);
    // Compare with already-recorded cloud evidence only. This harness never
    // reads credentials or submits a recording to the provider.
    const priorCloud = path.join(output, 'voice-command-audio-smoke.json');
    if (fs.existsSync(priorCloud)) {
      const baseline = JSON.parse(fs.readFileSync(priorCloud, 'utf8'));
      if (baseline.command === command && baseline.passed && baseline.turn?.transcript) {
        const firstAction = baseline.turn.events?.find(event => event.type === 'action-started');
        report.previousCloudEvidence = { source: priorCloud, recordedAt: baseline.finishedAt || baseline.startedAt, transcript: baseline.turn.transcript,
          turnToFirstActionMs: firstAction ? firstAction.at - baseline.turn.startedAt : null,
          note: 'Prior run; turn-to-first-action includes routing overhead and is not a pure transcription benchmark.' };
      }
    }
    report.passed = report.checks.every(item => item.passed);
  } catch (error) {
    report.error = error.message;
  } finally {
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, `${reportName}.json`), JSON.stringify(report, null, 2));
    if (browser && !browser.isDestroyed()) browser.destroy();
    console.log(JSON.stringify(report, null, 2));
    app.exit(report.passed ? 0 : 1);
  }
});
setTimeout(() => { report.error = 'Offline speech smoke timed out.'; fs.writeFileSync(path.join(output, `${reportName}.json`), JSON.stringify(report, null, 2)); app.exit(1); }, 180000).unref();
