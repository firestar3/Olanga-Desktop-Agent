const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const endpoint = require('../../shared/voice-endpoint');
const motorNoise = require('../helpers/motor-noise');
const steadyHiss = require('../helpers/steady-hiss');
function fixture({ workletFailure = false } = {}) {
  const calls = { fallback: 0, records: [], errors: [], acks: 0, flushes: [], requests: 0 }, nodes = [], listeners = new Map();
  const track = { enabled: true, stop() {}, addEventListener(name, fn) { this[name] = fn; }, removeEventListener(name) { delete this[name]; } };
  const stream = { active: true, getTracks: () => [track] };
  const node = () => ({ connect() {}, disconnect() {} });
  class Context {
    constructor() { this.sampleRate = 16000; this.state = 'running'; this.audioWorklet = { addModule: async () => { if (workletFailure) throw new Error('Unsupported'); } }; }
    createAnalyser() { return node(); } createMediaStreamSource() { return node(); } createGain() { return { ...node(), gain: {} }; }
    createScriptProcessor() { calls.fallback++; return node(); } close() { this.state = 'closed'; }
  }
  class Worklet {
    constructor() { Object.assign(this, node()); this.port = { postMessage: message => { if (message === 'ack') calls.acks++; else calls.flushes.push(message); } }; nodes.push(this); }
  }
  const context = vm.createContext({ window: {}, navigator: { mediaDevices: { getUserMedia: async () => { calls.requests++; return stream; }, addEventListener: (name, fn) => listeners.set(name, fn) } },
    AudioContext: Context, AudioWorkletNode: Worklet, Float32Array, OlangaVoiceEndpoint: endpoint, Blob, setTimeout, clearTimeout,
    console: { log() {}, error() {} }, micStream: null, audioContext: null, analyser: null, scriptNode: null, voskRecognizer: null,
    voskModel: { ready: false }, isVoskReady: false, isMicMuted: false, isRecording: false, isWakeWordCapturing: false,
    currentState: 'idle', State: { IDLE: 'idle', THINKING: 'thinking', LISTENING: 'listening', SPEAKING: 'speaking' }, followUpTimer: null,
    SILENCE_DURATION: 1500, endOfSpeechMs: 1500, pcmChunks: [], currentRMS: 0, hasSpokenDuringRecording: false,
    setState: value => { context.currentState = value; }, cancelAnimationFrame() {}, showError: value => calls.errors.push(value),
    processAudioBlobWithGemini: value => calls.records.push(value) });
  // Cover the Blob fallback regardless of the Node version on the test runner.
  vm.runInContext('delete Uint8Array.prototype.toBase64', context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/voice.js'), 'utf8'), context);
  context.monitorAudio = () => {};
  return { context, calls, nodes, track, listeners };
}
async function wakeFixture() {
  const f = fixture();
  const { context } = f;
  const recognizers = [];
  const ui = { classList: { add() {}, remove() {} } };
  Object.assign(context, {
    isVoskReady: true, lastIdleTime: 0, PRESET_WAKE_WORDS: ['hey olanga'],
    normalizeWakePhrase: text => text.toLowerCase().trim(),
    userText: {}, transcriptAi: ui, transcriptUser: ui,
    voskModel: { ready: true, KaldiRecognizer: class {
      constructor() { this.handlers = {}; this.sent = []; recognizers.push(this); }
      setWords() {}
      remove(options) { this.discarded = options?.discard; }
      on(name, fn) { this.handlers[name] = fn; }
      acceptWaveformFloat(data) { this.sent.push(data); }
    } }
  });
  await context.initMicrophone();
  const feed = (length, value) => f.nodes[0].port.onmessage({ data: { samples: new Float32Array(length).fill(value) } });
  const reply = partial => recognizers[0].handlers.partialresult({ result: { partial } });
  return { ...f, recognizers, feed, reply };
}

test('only a quiet, complete reference and quiet remainder can reuse an offline final segment', () => {
  const { context: { quietAfterSegment: quiet } } = fixture();
  const packets = Array.from({ length: 13 }, () => new Float32Array(1024));
  assert.equal(quiet([], 0), true);
  assert.equal(quiet(packets, 10 * 1024), true);
  for (const count of [-1, NaN, 3.5, 10 * 1024 + 1]) assert.equal(quiet(packets, count), false);
  assert.equal(quiet(packets.slice(1), 10 * 1024), false);
  assert.equal(quiet(packets.slice(0, 5), 1), false);
  packets.at(-1)[1] = 1e-7;
  assert.equal(quiet(packets, 1), false);
  let seed = 17;
  for (const frame of packets) {
    for (let i = 0; i < frame.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      frame[i] = (seed / 2147483648 - 1) * .00065;
    }
  }
  assert.equal(quiet(packets, 10 * 1024), true);
  const sample = packets[0][700];
  packets[0][700] = .00101;
  assert.equal(quiet(packets, 10 * 1024), false);
  packets[0][700] = sample;
  // Treat a change in level as possible speech even below the peak limit.
  for (let i = 0; i < 256; i++) packets.at(-1)[i] *= 1.52;
  assert.equal(quiet(packets, 3073), false);
  packets[12] = packets[12].subarray(0, 1023);
  assert.equal(quiet(packets, 1), false);
  packets[12] = new Float32Array(1024).fill(NaN);
  assert.equal(quiet(packets, 1), false);
});

test('stable but tonal noise and an isolated faint consonant stay on the full decoder', () => {
  const { context: { quietAfterSegment: quiet } } = fixture();
  const packets = Array.from({ length: 10 }, (_, i) =>
    Float32Array.from({ length: 1024 }, (_, j) => .0004 * Math.sin((1024 * i + j) * Math.PI / 64)));
  assert.equal(quiet(packets, 7 * 1024), false);
  let seed = 11;
  for (const frame of packets) for (let i = 0; i < frame.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    frame[i] = (seed / 2147483648 - 1) * .0005;
  }
  assert.equal(quiet(packets, 7 * 1024), true);
  // Eight milliseconds of extra signal, well below the absolute peak limit.
  for (let i = 0; i < 128; i++) packets.at(-1)[i] *= 1.32;
  assert.equal(quiet(packets, 7 * 1024), false);
});

test('the fast endpoint only uses current, unambiguous speech and releases it at reset', () => {
  const { context: c } = fixture();
  c.currentState = 'listening';
  c.isRecording = true;
  let count = 0, available = true;
  c.OlangaIntents = { parse(text) {
    count++;
    return available && text === 'pause spotify' ? [{}] : null;
  } };
  c.handleVoskResult('pause spotify');
  assert.equal(c.endOfSpeechDelay(), 900);
  assert.equal(c.endOfSpeechDelay(), 900);
  assert.equal(count, 1);
  c.handleVoskResult('');
  assert.equal(c.getLiveTranscript(), '');
  assert.equal(c.endOfSpeechDelay(), 1500);
  c.handleVoskResult('pause spotify');
  c.handleVoskResult('', true);
  assert.equal(c.getLiveTranscript(), '');
  c.handleVoskResult('[unk] pause spotify');
  assert.equal(c.getLiveTranscript(), 'pause spotify');
  assert.equal(c.endOfSpeechDelay(), 1500);
  c.handleVoskResult('pause spotify');
  assert.equal(c.endOfSpeechDelay(), 900);
  c.resetLiveTranscript();
  available = false;
  c.handleVoskResult('pause spotify');
  assert.equal(c.endOfSpeechDelay(), 1500, 're-evaluate options on the next turn');
});

test('one internal gap before a known app can only shorten the listening pause', () => {
  const { context: c } = fixture();
  c.currentState = 'listening';
  c.isRecording = true;
  c.OlangaIntents = require('../../shared/fast-intents');
  c.window.OlangaWorkspace = { options: () => ({ aliases: [{ alias: 'work', target: 'Notepad' }] }) };
  for (const phrase of ['open [unk] notepad', 'launch [unk] google chrome', 'open [unk] Spotify']) {
    c.handleVoskResult(phrase);
    assert.equal(c.endOfSpeechDelay(), 900, phrase);
    assert.equal(c.OlangaIntents.parse(phrase), null, phrase);
    assert.equal(c.OlangaIntents.pushShortcut(phrase, phrase, []), null, phrase);
  }
  for (const phrase of ['[unk] open notepad', 'open notepad [unk]', 'open [unk] work',
    'open [unk] notepad and play Spotify', 'play [unk] spotify', 'open [unk] [unk] chrome',
    'un [unk] mute the volume', 'set volume to [unk] seventy percent', 'open google [unk] chrome']) {
    c.handleVoskResult(phrase);
    assert.equal(c.endOfSpeechDelay(), 1500, phrase);
  }
  c.handleVoskResult('open [unk] notepad');
  assert.equal(c.endOfSpeechDelay(), 900);
  c.handleVoskResult('');
  assert.equal(c.endOfSpeechDelay(), 1500);
});

test('withdrawing a partial preserves earlier final words and a completed negation', () => {
  const { context: c } = fixture();
  c.currentState = 'listening';
  c.isRecording = true;
  c.OlangaIntents = require('../../shared/fast-intents');
  c.handleVoskResult('do not', true);
  c.handleVoskResult('pause spotify');
  assert.equal(c.getLiveTranscript(), 'do not pause spotify');
  c.handleVoskResult('');
  assert.equal(c.getLiveTranscript(), 'do not');
  c.handleVoskResult('mute the volume', true);
  assert.equal(c.getLiveTranscript(), 'do not mute the volume');
  assert.equal(c.endOfSpeechDelay(), 1500);
});

test('visible dictation previews revisions and respects the full pause after a command-like clause', async () => {
  for (const mode of ['offline-general', 'offline']) {
    const { context: c, feed } = await wakeFixture();
    c.OlangaIntents = require('../../shared/fast-intents');
    c.window.OlangaWorkspace = { speechInput: () => mode };
    let onText, visible = true, writes = 0, shown = '';
    c.window.OlangaVisibility = { isVisible: () => visible };
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      onText = options.onText;
      return { push() {}, cancel() {} };
    } };
    c.userText = { set textContent(text) { writes++; shown = text; }, get textContent() { return shown; } };
    c.currentState = 'listening';
    c.startRecording({ pushToTalk: true });
    c.showListeningPrompt();
    feed(1024, .1);
    onText('open spotify', false);
    const dictation = mode === 'offline-general';
    assert.equal(shown, dictation ? 'open spotify' : 'Listening...');
    assert.equal(c.endOfSpeechDelay(), dictation ? 1500 : 900);
    const before = writes;
    onText('open spotify', false);
    assert.equal(writes, before);
    onText('do not', true);
    onText('open [unk] until', false);
    assert.equal(shown, dictation ? 'do not open … until' : 'Listening...');
    onText('', false);
    assert.equal(shown, dictation ? 'do not' : 'Listening...');
    visible = false;
    onText('background words', false);
    assert.equal(shown, dictation ? 'do not' : 'Listening...');
    visible = true;
    onText('one two three four '.repeat(24) + 'the end', false);
    assert.ok(shown.length <= 180);
    if (dictation) assert.match(shown, /^do not .* … .*the end$/);
    c.cancelRecording();
    assert.equal(shown, '');
    onText('late words', true);
    assert.equal(shown, '');
  }
});

async function reviewButtonFixture(mode = 'offline-general') {
  const { context: c, feed, reply } = await wakeFixture();
  const handlers = {}, submissions = [], sent = [];
  const button = { addEventListener(name, fn) { handlers[name] = fn; } };
  let text, visible = true;
  c.document = { getElementById: key => key === 'manualTalkBtn' ? button : null };
  c.window.OlangaVisibility = { isVisible: () => visible };
  c.window.OlangaWorkspace = { speechInput: () => mode };
  c.window.OlangaOfflineSpeech = { startCapture(options) {
    text = options.onText;
    return { push: pcm => sent.push(pcm), cancel() {} };
  } };
  c.processAudioBlobWithGemini = (blob, state) => submissions.push(state);
  c.setState = state => { c.currentState = state; c.renderTalkButton(); };
  const start = () => { c.setState('listening'); c.startRecording(); c.showListeningPrompt(); };
  c.renderTalkButton();
  return { c, button, feed, reply, start, sent, submissions, handlers,
    text: (...args) => text(...args),
    show(next) { visible = next; c.refreshMicrophoneMonitor(); } };
}

test('hands-free dictation replaces the idle hint while leaving other modes and newer messages alone', async () => {
  for (const mode of ['offline-general', 'offline', 'cloud']) {
    const f = await reviewButtonFixture(mode);
    const old = 'Say your wake word to start';
    let hidden = true;
    f.c.hint = { textContent: old, classList: { remove(name) { if (name === 'hidden') hidden = false; } } };
    f.start();
    f.feed(1024, .2);
    assert.equal(f.c.hint.textContent, mode === 'offline-general' ? 'Pause to review your words.' : old);
    assert.equal(hidden, mode !== 'offline-general');
    f.c.hint.textContent = 'Reconnecting…';
    f.c.stopRecording();
    assert.equal(f.c.hint.textContent, 'Reconnecting…');
  }
  const f = await reviewButtonFixture();
  f.c.hint = { textContent: '' };
  f.start();
  f.feed(1024, .2);
  f.c.stopRecording();
  assert.equal(f.c.hint.textContent, 'Finishing dictation…');
});

test('the talk shortcut finishes a quiet local draft even before the first loud packet', async () => {
  const f = await reviewButtonFixture();
  f.start();
  f.feed(1024, .001);
  f.text('do not', true);
  f.text('open spotify', false);
  assert.equal(f.c.hasSpokenDuringRecording, false);
  assert.equal(f.c.userText.textContent, 'do not open spotify');
  f.c.handlePushToTalk();
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].inputMode, 'offline-general');
  assert.equal(f.submissions[0].rough, 'do not open spotify');
  assert.equal(f.submissions[0].encode().size, 44 + 2048);
  assert.equal(f.button.hidden, true);
});

test('returning to Home restores the latest dictation once, without waiting for another word', async () => {
  const f = await reviewButtonFixture();
  f.start();
  f.show(false);
  f.text('do not', true);
  f.text('change my plans', false);
  assert.equal(f.c.userText.textContent, 'Listening...');
  f.show(true);
  assert.equal(f.c.userText.textContent, 'do not change my plans');
  f.show(false);
  f.text('a later revision', false);
  f.c.userText.textContent = 'A newer message';
  f.show(true);
  assert.equal(f.c.userText.textContent, 'A newer message');
  f.c.cancelRecording();
  assert.equal(f.button.hidden, true);
  f.show(true);
  f.text('an obsolete revision', true);
  assert.equal(f.c.userText.textContent, 'A newer message');
});

test('Review ends only the current dictation, preserves the original audio and ignores a stale press', async () => {
  const f = await reviewButtonFixture();
  f.c.bindTalkButton(f.button);
  f.start();
  f.feed(1024, .001);
  f.text('[unk]', false);
  assert.equal(f.button.hidden, true);
  f.text('hello', false);
  assert.equal(f.button.hidden, false);
  assert.equal(f.button.textContent, 'Review');
  assert.match(f.button.title, /review/i);
  f.text('', false);
  assert.equal(f.button.textContent, 'Review', 'a withdrawn partial cannot turn Review into Cancel');
  f.handlers.pointerdown();
  f.c.cancelRecording();
  f.start();
  f.feed(1024, .2);
  f.feed(1024, .01);
  assert.equal(f.button.hidden, false);
  f.handlers.click({});
  assert.equal(f.c.isRecording, true);
  f.handlers.keydown({ key: ' ' });
  f.handlers.click({});
  assert.equal(f.c.isRecording, false);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].encode().size, 44 + 4096);
  assert.equal(f.button.hidden, true);
  f.handlers.click({});
  assert.equal(f.submissions.length, 1);
  assert.equal(f.c.currentState, 'thinking');
});

test('a buffered dictation can be reviewed on the first frame, commands and cloud keep their controls', async () => {
  for (const mode of ['offline-general', 'offline', 'cloud']) {
    const f = await reviewButtonFixture(mode);
    f.feed(1024, .12);
    f.feed(1024, .13);
    f.reply('hey olanga');
    assert.equal(f.c.isRecording, true);
    assert.equal(f.button.hidden, mode !== 'offline-general');
    if (mode === 'offline-general') assert.equal(f.button.textContent, 'Review');
    f.c.cancelRecording();
    assert.equal(f.button.hidden, true);
  }
});

test('a silent shortcut press still cancels when only unknown sounds were detected', async () => {
  for (const marker of ['[unk]', '[SILENCE]', '[unk] [silence]', '[Silence][unk]']) {
    const f = await reviewButtonFixture();
    f.start();
    f.feed(1024, .001);
    f.text(marker, false);
    assert.equal(f.button.hidden, true, marker);
    assert.doesNotMatch(f.c.userText.textContent, /\[silence\]/i);
    f.c.handlePushToTalk();
    assert.equal(f.c.isRecording, false);
    assert.equal(f.c.currentState, 'idle');
    assert.equal(f.submissions.length, 0);
  }
  const f = await reviewButtonFixture();
  f.start();
  f.feed(1024, .001);
  f.text('[unk] do not', false);
  assert.equal(f.button.textContent, 'Review');
  assert.equal(f.button.hidden, false);
  assert.match(f.c.userText.textContent, /do not/);
});

test('a short digital gap after an idle fan preserves the first nonzero sample and the wake clock', async () => {
  for (const kind of ['single', 'queued', 'mixed']) {
    const { context: c, nodes, recognizers, feed, reply } = await wakeFixture();
    c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
    c.window.OlangaOfflineSpeech = { startCapture() { return { push() {}, cancel() {} }; } };
    const push = samples => nodes[0].port.onmessage({ data: { samples } });
    const fan = motorNoise(48 * 1024).map(x => x * 8);
    const resources = vm.runInContext('microphoneResources', c);
    const worker = recognizers[0];
    for (let i = 0; i < fan.length; i += 1024) {
      push(fan.subarray(i, i + 1024));
      if (kind === 'single' || i + 1024 < fan.length) reply('');
    }
    const before = worker.sent.length;
    assert.equal(before, 48);
    // A queued reply drains two worklet packets at a time. If either
    // contains audio, both must go to the worker in the same message.
    const soft = new Float32Array(1024);
    soft[1022] = 1e-7;
    const blocks = kind === 'mixed' ? 4 : 2;
    for (let i = 0; i < blocks; i++) push(i === 3 ? soft : new Float32Array(1024));
    if (kind !== 'single') reply('');
    if (kind !== 'mixed') {
      assert.equal(worker.sent.length, before, kind);
      assert.equal(resources.packetEnds.length, 0);
      push(soft);
    }
    const delivered = kind === 'mixed' ? new Float32Array(2048) : soft;
    if (kind === 'mixed') delivered.set(soft, 1024);
    assert.deepEqual(worker.sent.at(-1), delivered);
    const skipped = 2048;
    assert.equal(resources.recognizerStartFrame, skipped);
    assert.equal(resources.packetEnds[0], fan.length + skipped + delivered.length);
    feed(1024, .1);
    reply('hey olanga');
    assert.equal(c.isRecording, true);
    assert.equal(c.pcmChunks.length, 1);
    assert.ok(c.pcmChunks[0].every(value => value === Math.fround(.1)));
    c.cancelRecording();
  }
});

test('fan transitions keep the third silent packet even when the worker is catching up', async () => {
  for (const queued of [false, true]) {
    const { context: c, nodes, recognizers, feed, reply } = await wakeFixture();
    c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
    const res = vm.runInContext('microphoneResources', c);
    const fan = motorNoise(48 * 1024).map(x => x * 8);
    for (let i = 0; i < fan.length; i += 1024) {
      nodes[0].port.onmessage({ data: { samples: fan.subarray(i, i + 1024) } });
      if (!queued || i + 1024 < fan.length) reply('');
    }
    const { sent } = recognizers[0];
    const before = sent.length, size = queued ? 2048 : 1024;
    for (let i = 0; i < (queued ? 4 : 3); i++) feed(1024, 0);
    if (queued) reply('');
    assert.equal(sent.length, before + 1);
    assert.deepEqual(sent.at(-1), new Float32Array(size));
    assert.equal(res.recognizerStartFrame, 2048);
    assert.equal(res.packetEnds[0], fan.length + 2048 + size);
    feed(1024, .03);
    reply('');
    assert.equal(sent.length, before + 2);
    assert.equal(res.recognizerStartFrame, 2048);
    assert.ok(sent.at(-1).every(value => value === Math.fround(.03)));
  }
});

test('a delayed fan reply uses the original gap and preserves the following audio', async () => {
  for (const kind of ['quiet', 'third', 'mixed', 'partial', 'transient', 'warm', 'commands', 'late word']) {
    const { context: c, nodes, recognizers, reply } = await wakeFixture();
    let mode = 'offline-general';
    c.window.OlangaWorkspace = { speechInput: () => mode };
    const resources = vm.runInContext('microphoneResources', c);
    const { sent } = recognizers[0];
    const push = samples => nodes[0].port.onmessage({ data: { samples } });
    const fan = motorNoise(48 * 1024).map(x => x * 8);
    if (kind === 'transient') fan[fan.length - 117] = .4;
    for (let i = 0; i < fan.length; i += 1024) {
      push(fan.subarray(i, i + 1024));
      if (i + 1024 < fan.length) reply('');
    }
    const before = sent.length;
    const queued = new Float32Array(14 * 1024);
    queued.fill(.03, (kind === 'third' ? 3 : 2) * 1024);
    if (kind === 'mixed') queued[2047] = 1e-12;
    if (kind === 'late word') queued[0] = -.02;
    for (let i = 0; i < queued.length; i += 1024) push(queued.subarray(i, i + 1024));
    // The preceding fan has expired. Only the queued input remains.
    assert.equal(resources.preRoll.startFrame, fan.length);
    if (kind === 'warm') resources.warmWake = true;
    if (kind === 'commands') mode = 'offline';
    reply(kind === 'partial' ? 'wait' : '');
    const skipped = kind === 'quiet' || kind === 'third' ? 2048 : 0;
    assert.equal(resources.recognizerStartFrame, skipped, kind);
    while (resources.packetEnds.length) reply('');
    const samples = sent.slice(before);
    assert.equal(samples.length, (queued.length - skipped) / 2048);
    for (const [i, packet] of samples.entries()) {
      const start = skipped + i * 2048;
      assert.deepEqual(packet, queued.subarray(start, start + 2048), kind);
    }
  }
});

test('a backed-up silent input checks a failed fan history only once per pending reply', async () => {
  const { context: c, nodes, feed, reply } = await wakeFixture();
  c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
  const resources = vm.runInContext('microphoneResources', c);
  const fan = motorNoise(48 * 1024).map(x => x * 8);
  fan[fan.length - 1] = .4;
  for (let i = 0; i < fan.length; i += 1024) {
    nodes[0].port.onmessage({ data: { samples: fan.subarray(i, i + 1024) } });
    if (i + 1024 < fan.length) reply('');
  }
  const next = resources.preRoll.next;
  let reads = 0;
  resources.preRoll.next = (...args) => { reads++; return next(...args); };
  for (let i = 0; i < 28; i++) feed(1024, 0);
  assert.equal(reads, 1);
  reply('');
  assert.equal(resources.recognizerStartFrame, 0);
  c.resetMicrophoneRecognition();
  assert.equal(resources.queuedFanStart, null);
});

async function delayedFanFixture(behind = 14) {
  const fixture = await wakeFixture();
  const { context: c, nodes, feed, reply } = fixture;
  c.PRESET_WAKE_WORDS = ['hey', 'hail', 'hey olanga'];
  c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
  c.window.OlangaOfflineSpeech = { startCapture() { return { push() {}, cancel() {} }; } };
  const resources = vm.runInContext('microphoneResources', c);
  const fan = motorNoise(48 * 1024).map(x => x * 8);
  for (let i = 0; i < fan.length; i += 1024) {
    nodes[0].port.onmessage({ data: { samples: fan.subarray(i, i + 1024) } });
    if (i + 1024 < fan.length) reply('');
  }
  for (let i = 0; i < behind; i++) feed(1024, i < 2 ? 0 : .03);
  while (resources.packetEnds.length) reply('');
  assert.equal(resources.recognizerStartFrame, 2048);
  return { ...fixture, resources };
}

test('a provisional hey after a delayed fan gap can be withdrawn without starting a recording', async () => {
  for (const revised of ['a laptop', '', 'another example']) {
    const { context: c, feed, reply, calls } = await delayedFanFixture();
    for (let i = 0; i < 4; i++) {
      feed(1024, .1);
      reply('hey');
      assert.equal(c.isRecording, false);
    }
    feed(1024, .07);
    reply(revised);
    assert.equal(c.currentState, 'idle');
    assert.equal(c.isRecording, false);
    assert.equal(calls.errors.length, 0);
    assert.equal(calls.records.length, 0);
    feed(1024, .1);
    reply('hey olanga');
    assert.equal(c.isRecording, true, 'an unrelated greeting works immediately');
    assert.equal(c.pcmChunks.length, 0);
    c.cancelRecording();
  }
});

test('a confirmed first word retains the original audio boundary while the wake worker catches up', async () => {
  for (const [next, packets] of [['hail', 4], ['hey', 4], ['hey olanga', 1], ['hey', 20]]) {
    const { context: c, feed, reply, resources } = await delayedFanFixture();
    feed(1024, .075);
    const start = resources.frame;
    reply('hey');
    assert.equal(c.isRecording, false);
    for (let i = 0; i < packets; i++) {
      feed(1024, .01 + i / 200);
      if (packets === 20 || i + 1 === packets) continue;
      reply('hey');
      assert.equal(c.isRecording, false);
    }
    if (packets === 20) {
      reply('hey');
      assert.equal(c.isRecording, false);
      feed(1024, .11);
      assert.equal(resources.preRoll.startFrame, start);
      reply('hey');
      assert.equal(c.isRecording, false);
    }
    reply(next);
    assert.equal(c.isRecording, true);
    assert.equal(c.pcmChunks.length, packets === 20 ? 21 : packets);
    for (const [i, chunk] of c.pcmChunks.entries()) {
      assert.equal(chunk.length, 1024);
      assert.ok(chunk.every(x => x === Math.fround(.01 + i / 200)));
    }
    c.cancelRecording();
  }
});

test('ordinary greetings and fresh fan history bypass delayed-prefix checks', async () => {
  for (const kind of ['recent', 'later', 'complete', 'reset']) {
    const { context: c, feed, recognizers, resources } = await delayedFanFixture(kind === 'recent' ? 3 : 14);
    if (kind === 'reset') c.resetMicrophoneRecognition();
    const reply = partial => recognizers.at(-1).handlers.partialresult({ result: { partial } });
    if (kind === 'later') for (let i = 0; i < 80; i++) {
      feed(1024, .03);
      if (resources.packetEnds.length) reply('');
    }
    feed(1024, .1);
    reply(kind === 'complete' ? 'hey olanga' : 'hey');
    assert.equal(c.isRecording, true, kind);
    c.cancelRecording();
  }
});

test('an unresolved fan greeting cannot lose a refusal or cross a listener reset', async () => {
  for (const kind of ['refusal', 'reset', 'expired']) {
    const { context: c, feed, reply, resources, recognizers, calls } = await delayedFanFixture();
    feed(1024, .08);
    const start = resources.frame;
    reply('hey');
    assert.equal(c.isRecording, false);
    if (kind === 'reset') {
      c.resetMicrophoneRecognition({ deferWake: true });
      assert.equal(resources.fanGreeting, null);
      assert.equal(resources.queuedFanStart, null);
      feed(1024, .05);
      reply('hey olanga');
      assert.equal(c.isRecording, false);
      recognizers.at(-1).handlers.partialresult({ result: { partial: 'hey' } });
      assert.equal(c.isRecording, true);
      assert.equal(c.pcmChunks.length, 0);
      c.cancelRecording();
    } else {
      for (let i = 0; i < (kind === 'expired' ? 66 : 1); i++) feed(1024, .04);
      if (kind === 'expired') assert.ok(resources.preRoll.startFrame > start);
      reply(kind === 'expired' ? 'hey olanga' : 'hey do not share');
      assert.equal(c.isRecording, false);
      assert.equal(calls.errors.length, 1);
      assert.match(calls.errors[0], /repeat/i);
    }
    assert.equal(calls.records.length, 0);
  }
});

test('a fan gap never suppresses a pending word, a voice change, commands or an ordinary pause', async () => {
  for (const kind of ['partial', 'final', 'unknown', 'transient', 'soft', 'cloud', 'offline', 'short',
    'warm', 'setup', 'nonzero', 'no history', 'long silence']) {
    const { context: c, nodes, recognizers, feed, reply } = await wakeFixture();
    c.window.OlangaWorkspace = { speechInput: () => ['cloud', 'offline'].includes(kind) ? kind : 'offline-general' };
    const resources = vm.runInContext('microphoneResources', c);
    const worker = recognizers[0];
    const fan = motorNoise((kind === 'short' ? 23 : 48) * 1024).map(x => x * (kind === 'soft' ? 1 : 8));
    if (kind === 'transient') fan[fan.length - 50] = .5;
    for (let i = 0; i < fan.length; i += 1024) {
      const delivered = worker.sent.length;
      nodes[0].port.onmessage({ data: { samples: fan.subarray(i, i + 1024) } });
      if (worker.sent.length === delivered) continue;
      if (i === 32 * 1024 && kind === 'final') worker.handlers.result({ result: { text: 'hello' } });
      else if (i === 33 * 1024 && kind === 'unknown') worker.handlers.partialresult({});
      else reply(kind === 'partial' && i === 34 * 1024 ? 'please wait' : '');
    }
    if (kind === 'no history') resources.preRoll.clear();
    if (kind === 'warm') resources.warmWake = true;
    if (kind === 'setup') c.isWakeWordCapturing = true;
    const before = worker.sent.length;
    if (kind === 'long silence') {
      let reads = 0;
      const next = resources.preRoll.next;
      resources.preRoll.next = (...args) => { reads++; return next(...args); };
      for (let i = 0; i < 40; i++) {
        const sent = worker.sent.length;
        feed(1024, 0);
        if (sent < worker.sent.length) reply('');
      }
      assert.equal(worker.sent.length, before + 22);
      assert.equal(reads, 2, 'only the first two silent packets inspect the fan');
      feed(1024, .03);
      assert.equal(worker.sent.at(-1).length, 3072);
      assert.ok(worker.sent.at(-1).subarray(0, 2048).every(x => x === 0));
    } else {
      feed(1024, kind === 'nonzero' ? 1e-8 : 0);
      assert.equal(worker.sent.length, before + 1, kind);
      if (kind === 'soft') {
        const replay = worker.sent.at(-1);
        assert.deepEqual(replay.subarray(0, -1024), fan.subarray(before * 1024));
        assert.ok(replay.subarray(-1024).every(x => x === 0));
      } else assert.equal(worker.sent.at(-1).length, 1024, kind);
    }
  }
});

test('hands-free speech ends over the same loud fan without giving it to the automatic action path', async () => {
  for (const mode of ['offline', 'offline-general']) {
    const { context: c, nodes, reply, feed, recognizers } = await wakeFixture();
    let saved;
    const capture = { push() {}, cancel() {}, finish() {} };
    c.window.OlangaWorkspace = { speechInput: () => mode };
    c.window.OlangaOfflineSpeech = { startCapture() { return capture; } };
    c.processAudioBlobWithGemini = (blob, options) => { saved = options; };
    const sound = motorNoise(1024 * 90).map(x => x * 8);
    const background = i => nodes[0].port.onmessage({ data: { samples: sound.subarray(i * 1024, (i + 1) * 1024) } });
    for (let i = 0; i < 48; i++) {
      background(i);
      reply('');
    }
    assert.equal(recognizers[0].sent.length, 48);
    feed(1024, .09);
    reply('hey olanga');
    assert.equal(c.isRecording, true);
    feed(1024, .085);
    for (let i = 48; i < 71; i++) background(i);
    assert.equal(c.isRecording, true);
    for (let i = 71; i < 80 && c.isRecording; i++) background(i);
    assert.equal(c.isRecording, false);
    assert.equal(saved.capture, capture);
    assert.equal(saved.inputMode, mode);
    assert.equal(saved.needsReview, true);
  }
});

test('dictation finishes a changed background only after the decoder catches up and keeps every packet', async () => {
  for (const delayed of [false, true]) {
    const { context: c, nodes, reply, feed, calls } = await wakeFixture();
    const push = samples => nodes[0].port.onmessage({ data: { samples } });
    const fan = motorNoise(48 * 1024).map(x => x * 7);
    const hiss = steadyHiss(80 * 1024);
    const captured = [], expected = [], submitted = [];
    let onText, through = 0;
    const capture = { push: samples => captured.push(samples), finish() {}, cancel() {}, get decodedSamples() { return through; } };
    c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
    c.window.OlangaOfflineSpeech = { startCapture(options) { onText = options.onText; return capture; } };
    c.processAudioBlobWithGemini = (_blob, options) => submitted.push(options);
    for (let i = 0; i < fan.length; i += 1024) {
      push(fan.subarray(i, i + 1024));
      reply('');
    }
    feed(1024, .09);
    if (!delayed) reply('hey olanga');
    for (let i = 0; i < 8; ++i) {
      expected.push(new Float32Array(1024).fill(.1));
      push(expected.at(-1));
    }
    if (delayed) reply('hey olanga');
    assert.equal(c.isRecording, true);
    through = 8192;
    onText('please do not cancel', false);
    for (let i = 0; i < 80 && c.isRecording; i++) {
      if (i < 44) assert.equal(submitted.length, 0);
      else through = Math.floor(expected.length / 4) * 4096;
      if (i === 44) onText('please do not change', false);
      expected.push(hiss.subarray(i * 1024, (i + 1) * 1024));
      push(expected.at(-1));
    }
    assert.equal(c.isRecording, false);
    assert.ok(expected.length > 8 + 44 + 11, 'keep the late correction');
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].needsReview, true);
    assert.equal(submitted[0].inputMode, 'offline-general');
    assert.equal(submitted[0].rough, 'please do not change');
    assert.equal(submitted[0].capture, capture);
    assert.equal(captured.length, expected.length);
    for (let i = 0; i < expected.length; ++i) assert.deepEqual(captured[i], expected[i]);
    assert.equal(calls.errors.length, 0);
  }
});

test('only on-device dictation follows a softer voice while new words are arriving', async () => {
  for (const [mode, grows] of [['offline-general', true], ['offline-general', false], ['offline', true]]) {
    const { context: c, feed } = await wakeFixture();
    let onText;
    c.window.OlangaWorkspace = { speechInput: () => mode };
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      onText = options.onText;
      return { push() {}, cancel() {}, finish() {} };
    } };
    c.currentState = 'listening';
    c.endOfSpeechMs = 900;
    c.startRecording();
    feed(1024, .09);
    onText('my notes', false);
    for (let i = 0; i < 48 && c.isRecording; i++) {
      if (grows && i % 5 === 4) onText('my notes ' + 'next '.repeat(Math.ceil(i / 5)), false);
      feed(1024, i % 2 ? .009 : .003);
    }
    assert.equal(c.isRecording, mode === 'offline-general' && grows);
    for (let i = 0; i < 20 && c.isRecording; i++) feed(1024, .003);
    assert.equal(c.isRecording, false);
  }
});

test('a late wake counts soft buffered dictation once while the first decoder result is pending', async () => {
  for (const delayed of [true, false]) {
    const { context: c, reply, feed, chunks } = await delayedGreeting('offline-general',
      i => i <= 14 ? .09 : i % 2 ? .003 : .009, 30);
    let onText, through = delayed ? 0 : 16384;
    c.window.OlangaOfflineSpeech.startCapture = options => {
      onText = options.onText;
      return { push: chunk => chunks.push(chunk), finish() {}, cancel() {}, get decodedSamples() { return through; } };
    };
    c.endOfSpeechMs = 900;
    reply('hey');
    assert.equal(chunks.length, 18);
    feed(1024, .003);
    assert.equal(c.isRecording, delayed);
    if (!delayed) continue;
    for (let i = 0; i < 16; i++) feed(1024, i % 2 ? .003 : .009);
    assert.equal(c.isRecording, true);
    assert.equal(chunks.length, 35);
    through = 12288;
    onText('please buy apples', false);
    for (let i = 0; i < 8; i++) feed(1024, .003);
    assert.equal(c.isRecording, true);
    for (let i = 0; i < 10 && c.isRecording; i++) feed(1024, .003);
    assert.equal(c.isRecording, false);
  }
});

test('dictation dates new words at the changed block and clears evidence after a revision or a new turn', async () => {
  const { context: c, feed } = await wakeFixture();
  let report, through = 0;
  c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
  c.window.OlangaOfflineSpeech = { startCapture(options) {
    report = options.onText;
    return { push() {}, cancel() {}, get decodedSamples() { return through; } };
  } };
  const frames = [];
  const detector = vm.runInContext('microphoneResources.endpoint', c);
  const process = detector.process;
  detector.process = (samples, options) => { frames.push(options); return process(samples, options); };
  c.currentState = 'listening';
  c.startRecording();
  for (const words of ['my', 'my notes', 'my notes for', 'my notes for']) {
    through += 4096;
    report(words, false);
  }
  feed(1024, .03);
  assert.equal(frames.at(-1).decodedSamples, 3 * 4096);
  assert.equal(frames.at(-1).captureThrough, 4 * 4096);
  assert.equal(frames.at(-1).consistentWords, true);
  through += 4096;
  report('my notice for tomorrow', false);
  feed(1024, .03);
  assert.equal(frames.at(-1).decodedSamples, 5 * 4096);
  assert.equal(frames.at(-1).consistentWords, false);
  c.cancelRecording();
  c.startRecording();
  feed(1024, .03);
  assert.equal(frames.at(-1).decodedSamples, undefined);
  assert.equal(frames.at(-1).consistentWords, false);
  c.cancelRecording();
});

test('a repeated vowel in a split name requires a stable revision, a pause and new speech', async () => {
  for (const trial of ['dictation', 'click', 'no prefix', 'no pause', 'one vowel', 'no voice', 'no follow-up',
    'one packet', 'longer', 'name change', 'ordinary', 'custom', 'mode', 'offline', 'cloud', 'final']) {
    const { context: c, nodes, reply, recognizers } = await wakeFixture();
    c.PRESET_WAKE_WORDS = ['hey', 'a olanga'];
    if (trial === 'custom') c.getActiveWakeWords = () => ['a olanga', 'a all anger computer'];
    let mode = ['offline', 'cloud'].includes(trial) ? trial : 'offline-general';
    let starts = 0;
    c.window.OlangaWorkspace = { speechInput: () => mode };
    c.window.OlangaOfflineSpeech = { startCapture(o) {
      assert.equal(o.mode, 'general');
      assert.equal(o.reviewDictation, true);
      starts++;
      return { push() {}, cancel() {} };
    } };
    const fan = motorNoise(76 * 1024).map(x => x * 8);
    let offset = 0;
    const part = (text, speech = false, final = false) => {
      const samples = fan.subarray(offset, offset + 1024);
      if (speech === 'click') samples.fill(.6, 249, 265);
      else if (speech) for (let i = 0; i < 1024; i++) samples[i] += .16 * Math.sin(i * Math.PI / 32);
      offset += 1024;
      nodes[0].port.onmessage({ data: { samples } });
      if (final) recognizers[0].handlers.result({ result: { text } });
      else reply(text);
    };
    for (let i = 0; i < 50; ++i) part('');
    for (let i = 0; i < 4; ++i) part(trial === 'no prefix' ? '' : 'a', trial !== 'no voice');
    const vowel = trial === 'ordinary' ? 'a or' : 'a a';
    part(trial === 'one vowel' ? 'a' : vowel);
    const start = offset;
    part(vowel, trial === 'no pause');
    const name = 'a all anger';
    part(name);
    part(trial === 'longer' ? 'a a longer' : name);
    part(trial === 'name change' ? 'a or langa' : name);
    part(name);
    assert.equal(c.isRecording, false, trial);
    if (trial === 'mode') mode = 'cloud';
    part(trial === 'one packet' ? 'a all' : name,
      trial === 'click' ? 'click' : trial !== 'no follow-up', trial === 'final');
    assert.equal(c.isRecording, trial === 'dictation', trial);
    assert.equal(starts, Number(trial === 'dictation'), trial);
    if (starts) {
      const actual = Float32Array.from(c.pcmChunks.flatMap(x => Array.from(x)));
      assert.deepEqual(actual, fan.subarray(start, offset));
      c.cancelRecording();
    }
  }
});

test('a revised greeting needs three stable stages, surrounding speech and a clear dictation pause', async () => {
  for (const trial of ['first', 'second', 'ordinary', 'brief', 'no revision', 'different', 'withdrawn',
    'overlap', 'late click', 'lost overlap', 'broken overlap',
    'vowel lost', 'other name', 'one beat', 'one click', 'noise', 'no speech', 'refusal', 'one reply',
    'longer greeting', 'longer vowel', 'custom', 'no preset', 'offline', 'cloud', 'expired']) {
    const { context: c, nodes, reply, calls } = await wakeFixture();
    c.PRESET_WAKE_WORDS = ['hey', 'a olanga'];
    if (trial !== 'no preset') c.PRESET_WAKE_WORDS.push('he olanga');
    if (trial === 'longer greeting') c.PRESET_WAKE_WORDS.push('he always calls');
    if (trial === 'longer vowel') c.PRESET_WAKE_WORDS.push('a a test');
    if (trial === 'custom') c.PRESET_WAKE_WORDS.push('a or langa test');
    c.window.OlangaWorkspace = { speechInput: () => ['cloud', 'offline'].includes(trial) ? trial : 'offline-general' };
    let starts = 0;
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      assert.equal(options.mode, 'general');
      assert.equal(options.reviewDictation, true);
      starts++;
      return { push() {}, cancel() {} };
    } };
    const fan = motorNoise(80 * 1024).map(x => x * 8);
    let offset = 0;
    const part = (text, speech = false) => {
      const samples = fan.subarray(offset, offset + 1024);
      const from = speech === 'late' ? 512 : 0;
      if (speech === 'late click') samples.fill(.6, 883, 898);
      else if (speech === 'click') samples.fill(.6, 249, 265);
      else if (speech) for (let i = from; i < 1024; i++) samples[i] += .16 * Math.sin(i * Math.PI / 32);
      offset += 1024;
      nodes[0].port.onmessage({ data: { samples } });
      reply(text);
    };
    for (let i = 0; i < 50; i++) part('');
    const intro = trial === 'second' ? 'he' : 'he always';
    const vowel = trial === 'ordinary' ? 'a or' : 'a a';
    const name = trial === 'second' ? 'a or lanka' : trial === 'other name' ? 'a all anger' : 'a or langa';
    part('', trial === 'one click' ? 'click' : trial !== 'one beat');
    part(intro, true);
    for (let i = 1; i < (trial === 'expired' ? 9 : trial === 'brief' ? 2 : 4); i++) {
      part(trial === 'different' ? 'he' : trial === 'withdrawn' ? '' : intro, true);
    }
    const stage = trial === 'no revision' ? intro : vowel;
    part(stage, true);
    part(stage);
    part(trial === 'vowel lost' ? '' : stage, trial === 'noise');
    const cut = offset;
    part(trial === 'one reply' ? name : stage);
    part(name);
    const late = trial.includes('overlap') || trial === 'late click';
    part(name, late ? trial === 'broken overlap' && 'click' : trial !== 'no speech');
    part(trial === 'refusal' ? name + " don't" : name);
    part(name);
    assert.equal(c.isRecording, false, trial);
    part(name, late && (trial === 'late click' ? 'late click' : 'late'));
    if (late) {
      assert.equal(c.isRecording, false, trial);
      part(trial === 'lost overlap' ? '' : name, true);
    }
    const accepted = ['first', 'second', 'ordinary', 'overlap'].includes(trial);
    assert.equal(c.isRecording, accepted, trial);
    assert.equal(starts, Number(accepted), trial);
    if (accepted) {
      const samples = Float32Array.from(c.pcmChunks.flatMap(chunk => Array.from(chunk)));
      assert.deepEqual(samples, fan.subarray(cut, offset));
      c.cancelRecording();
    }
    assert.equal(calls.records.length, 0, trial);
  }
});

test('a stable revised name can use a sustained syllable already in a paired decoder reply', async () => {
  for (const trial of ['fourth', 'fifth', 'ordinary', 'one beat', 'short prefix', 'early', 'pause',
    'pair', 'spike', 'brief', 'sixth', 'new spelling', 'earlier refusal', 'new vocabulary', 'cloud']) {
    const { context: c, nodes, reply, calls } = await wakeFixture();
    c.PRESET_WAKE_WORDS = ['hey', 'he olanga', 'a olanga'];
    let mode = 'offline-general', starts = 0;
    c.window.OlangaWorkspace = { speechInput: () => mode };
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      assert.equal(options.reviewDictation, true);
      assert.equal(options.mode, 'general');
      starts++;
      return { push() {}, cancel() {} };
    } };
    const audio = motorNoise(80 * 1024).map(x => x * 8);
    let offset = 0;
    const part = (text, sound) => {
      const packet = audio.subarray(offset, offset + 1024);
      if (sound === 'voice' || sound === 'burst' || sound === 'brief') {
        // The first 32 ms are quiet. A short peak test sees only two
        // neighboring intervals at the end of the burst.
        const from = sound === 'voice' ? 0 : sound === 'brief' ? 640 : 512;
        for (let i = from; i < 1024; i++) {
          if (sound === 'voice' || i < 768 || (i >= 832 && i < 960)) packet[i] += .16 * Math.sin(i * Math.PI / 32);
        }
      } else if (sound === 'pair') packet.fill(.7, 608, 672).fill(.7, 864, 928);
      else if (sound === 'spike') packet.fill(.8, 882, 894);
      offset += 1024;
      nodes[0].port.onmessage({ data: { samples: packet } });
      if (text !== undefined) reply(text);
    };
    for (let i = 0; i < 50; i++) part('');
    const intro = trial === 'ordinary' ? '' : 'he';
    part('', trial === 'one beat' ? '' : 'voice');
    part(intro, 'voice');
    part(trial === 'earlier refusal' ? "he didn't" : intro);
    part(intro);
    part(intro);
    if (trial === 'new vocabulary') c.customWakeWordGroups = [{}];
    const prefix = trial === 'fourth' ? 'a a' : 'a or';
    const name = 'a or lanka';
    part(trial === 'short prefix' ? intro : prefix, 'voice');
    part(prefix);
    part(prefix);
    const cut = offset;
    part(prefix);
    part(name);
    part(name);
    part(name, trial === 'pause' ? 'spike' : '');
    // Holding the third reply batches packets four and five. A reply
    // covering only packet four cannot wait for a later onset.
    if (trial === 'early') {
      part(name); part(name); part(name, 'burst');
    } else {
      part();
      part(undefined, trial === 'fourth' ? 'burst' : '');
      const fifth = trial === 'fourth' ? 'voice' : trial === 'sixth' ? '' :
        ['pair', 'spike', 'brief'].includes(trial) ? trial : 'burst';
      part(undefined, fifth);
      reply(name);
      assert.equal(c.isRecording, false, trial);
      if (trial === 'cloud') mode = 'cloud';
      reply(trial === 'new spelling' ? 'a or langa' : name);
      if (trial === 'sixth') part(name, 'voice');
    }
    const accepted = trial === 'fourth' || trial === 'fifth';
    assert.equal(starts, Number(accepted), trial);
    assert.equal(c.isRecording, accepted, trial);
    if (accepted) {
      const kept = Float32Array.from(c.pcmChunks.flatMap(a => Array.from(a)));
      assert.deepEqual(kept, audio.subarray(cut, offset));
      c.cancelRecording();
    }
    assert.deepEqual(calls.records, []);
  }
});

test('only a confirmed split name over a real pause can start a reviewed local dictation', async () => {
  const core = fs.readFileSync(path.join(__dirname, '../../js/core.js'), 'utf8');
  const wakeWords = core.slice(core.indexOf('function getCustomWakePhrases'), core.indexOf('function loadCustomWakeWordGroups'));
  for (const kind of ['dictation', 'variant', 'fourth packet', 'late click', 'broken pause', 'spelling change',
    'no prefix', 'no voice', 'no pause', 'no follow-up',
    'click first', 'click last', 'one guess', 'longer custom',
    'rewrite', 'deleted', 'custom', 'renamed', 'no preset', 'switched', 'cloud', 'offline']) {
    const { context: c, calls, nodes, reply } = await wakeFixture();
    const captures = [];
    let mode = ['offline', 'cloud'].includes(kind) ? kind : 'offline-general';
    c.PRESET_WAKE_WORDS = kind === 'no preset' ? ['hey'] : ['hey', 'a olanga'];
    c.customWakeWordGroups = [];
    if (kind === 'custom' || kind === 'longer custom') {
      c.customWakeWordGroups = [{ phrases: [kind === 'custom' ? 'a or langa' : 'a or langa computer'] }];
      vm.runInContext(wakeWords, c);
    }
    if (kind === 'switched') c.setState = value => {
      c.currentState = value;
      mode = 'cloud';
    };
    c.window.OlangaWorkspace = { speechInput: () => mode };
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      captures.push(options);
      return { push() {}, cancel() {} };
    } };
    const fan = motorNoise(80 * 1024).map(x => x * 8);
    let offset = 0;
    const feed = (words, level = 0) => {
      const packet = fan.subarray(offset, offset + 1024);
      if (level === 'click') packet.fill(.6, 249, 265);
      else if (level) for (let i = 0; i < 1024; i++) packet[i] += level * Math.sin(i * Math.PI / 32);
      offset += 1024;
      nodes[0].port.onmessage({ data: { samples: packet } });
      reply(words);
    };
    for (let i = 0; i < 49; i++) feed('');
    const prefix = kind === 'no prefix' ? '' : kind === 'variant' ? 'a' : 'a or';
    if (kind === 'variant') {
      feed('', .15);
      for (let i = 0; i < 3; i++) feed('');
    }
    const first = kind === 'no voice' || kind === 'variant' ? 0 : .15;
    feed(prefix, kind === 'click first' ? 'click' : first);
    feed(prefix);
    const cut = offset;
    feed(prefix, kind === 'no pause' ? .1 : 0);
    const name = kind === 'variant' ? 'a or lanka' : 'a or langa';
    feed(name);
    if (kind === 'custom') {
      assert.equal(c.isRecording, true, 'an explicit custom phrase takes priority');
      assert.equal(c.pcmChunks.length, 0);
      c.cancelRecording();
      continue;
    }
    if (kind === 'renamed') c.customWakeWordGroups = [{}];
    const late = ['fourth packet', 'late click', 'broken pause'].includes(kind);
    const next = late || kind === 'no follow-up' || kind === 'click last' ? 0 : .14;
    const revision = kind === 'deleted' ? '' : kind === 'rewrite' ? 'a or longer' : name;
    feed(revision, kind === 'click last' || kind === 'broken pause' ? 'click' : next);
    feed(name, next);
    feed(name, next);
    assert.equal(c.isRecording, false, kind);
    feed(kind === 'one guess' ? 'a or langa i' : kind === 'spelling change' ? 'a or lanka' : name,
      kind === 'late click' ? 'click' : late ? .14 : next);
    const shouldWake = kind === 'dictation' || kind === 'variant' || kind === 'fourth packet';
    assert.equal(c.isRecording, shouldWake, kind);
    if (shouldWake) {
      assert.equal(captures[0].reviewDictation, true);
      const kept = Float32Array.from(c.pcmChunks.flatMap(chunk => Array.from(chunk)));
      assert.deepEqual(kept, fan.subarray(cut, offset));
      c.cancelRecording();
      c.setState('idle');
    } else assert.equal(captures.length, 0, kind);
    assert.equal(calls.records.length, 0, kind);
    assert.equal(c.currentState === 'listening' && !c.isRecording, false, kind);
  }
});

test('a delayed prefix preserves the pause only for a pending reviewed dictation name', async () => {
  for (const kind of ['prefix', 'late', 'late quiet', 'withdrawn', 'switched', 'unrelated', 'gap']) {
    const { context: c, nodes, reply, calls } = await wakeFixture();
    const current = vm.runInContext('microphoneResources', c);
    const media = motorNoise(82 * 1024).map(x => x * 8);
    let offset = 0, starts = 0, mode = 'offline-general';
    c.PRESET_WAKE_WORDS = ['hey', 'a olanga'];
    c.window.OlangaWorkspace = { speechInput: () => mode };
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      assert.equal(options.reviewDictation, true);
      starts++;
      return { push() {}, cancel() {} };
    } };
    const packet = voiced => {
      const data = media.subarray(offset, offset + 1024);
      if (voiced) for (let i = 0; i < data.length; i++) data[i] += .16 * Math.sin(i * Math.PI / 32);
      nodes[0].port.onmessage({ data: { samples: data } });
      offset += 1024;
    };
    for (let i = 0; i < 49; i++) { packet(false); reply(''); }
    const late = kind.startsWith('late');
    packet(kind !== 'late quiet');
    const first = offset;
    // When the first reply arrives 896 ms late, only its own packet has the vowel.
    for (let i = 1; i <= (late ? 14 : 9); i++) packet(late ? i >= 10 : i <= 2);
    const prefix = kind === 'unrelated' ? 'away' : 'a';
    reply(prefix);
    reply(kind === 'withdrawn' ? '' : prefix);
    if (kind === 'switched') mode = 'cloud';
    // 704 ms of queued audio leaves only 46 ms of ordinary lookback.
    for (let i = 0; i < (late ? 1 : 6); i++) packet(true);
    if (kind === 'gap') current.preRoll.clear();
    if (kind === 'unrelated' || kind === 'withdrawn' || kind === 'switched') {
      assert.equal(current.preRoll.startFrame, offset - 12000);
    }
    reply(prefix);
    reply(prefix);
    for (let i = 0; i < 3; i++) packet(true);
    const name = 'a or lanka';
    reply(name);
    reply(name);
    assert.equal(c.isRecording, false);
    for (let i = 0; i < 4; i++) packet(true);
    reply(name);
    assert.equal(starts, Number(kind === 'prefix' || kind === 'late'), kind);
    if (starts) {
      const kept = Float32Array.from(c.pcmChunks.flatMap(data => Array.from(data)));
      assert.deepEqual(kept, media.subarray(first + 6 * 1024, offset));
      c.cancelRecording();
    }
    assert.deepEqual(calls.records, []);
  }
});

async function changedFanGreeting(kind) {
  const { context: c, nodes, reply, calls } = await wakeFixture();
  const mic = vm.runInContext('microphoneResources', c);
  const captures = [], audio = [];
  let mode = 'offline-general';
  c.PRESET_WAKE_WORDS = ['hey', 'a olanga'];
  if (kind === 'custom') c.PRESET_WAKE_WORDS.push('a or langa computer');
  c.window.OlangaWorkspace = { speechInput: () => mode };
  c.window.OlangaOfflineSpeech = { startCapture(options) {
    captures.push(options);
    return { push(block) { audio.push(block); }, cancel() {} };
  } };
  const push = data => nodes[0].port.onmessage({ data: { samples: data } });
  const fan = motorNoise(48 * 1024).map(x => x * 6.5);
  for (let i = 0; i < fan.length; i += 1024) {
    push(fan.subarray(i, i + 1024));
    reply('');
  }
  const gap = new Float32Array(1024);
  if (kind === 'nonzero') gap[128] = 1e-7;
  for (let i = 0; i < 2; i++) {
    push(gap);
    if (mic.packetEnds.length) reply('');
  }
  const hiss = steadyHiss(48 * 1024);
  let offset = 0;
  const feed = (words, tone) => {
    const block = hiss.subarray(offset, offset + 1024);
    offset += 1024;
    if (tone === 'click') block.fill(.7, 844, 853);
    if (tone === 'taps') block.fill(.7, 785, 789).fill(.7, 980, 984);
    if (tone === 'two clicks') block.fill(.85, 64, 68).fill(.85, 800, 804);
    if (tone === 'two taps') block.fill(.7, 785, 793).fill(.7, 980, 988);
    if (tone === 'offset taps') block.fill(.155, 808, 840).fill(-.155, 936, 968);
    if (tone === 'drift') for (let j = 0; j < block.length; j++) block[j] *= 1.23;
    if (tone === 'tone') for (let j = 0; j < block.length; j++) block[j] = .03 * Math.sin(j * Math.PI / 2);
    if (tone === 'voice' || tone === 'onset') {
      const start = tone === 'voice' ? 0 : 768;
      for (let j = start; j < block.length; j++) block[j] += .12 * Math.sin(j * Math.PI / 32);
      if (tone === 'onset') block[916] = .84; // a plosive above the ordinary peak limit
    }
    push(block);
    if (words !== undefined) reply(words);
  };
  if (kind === 'expired') for (let i = 0; i < 20; i++) feed('');
  if (kind === 'unrelated') feed('earlier words');
  if (kind === 'reset') {
    c.resetMicrophoneRecognition();
    assert.ok(!mic.fanGapEnd);
    return;
  }
  const prefix = kind === 'vowel only' ? 'a' : 'a or';
  const name = kind === 'queued' ? 'a or lanka' : 'a or langa';
  feed(prefix, 'voice');
  feed(prefix, 'voice');
  const cut = offset;
  feed(prefix, ['click', 'drift', 'tone'].includes(kind) ? kind : null);
  feed(prefix);
  feed(name);
  feed(name);
  feed(name, kind === 'broken pause' ? 'click' : null);
  feed(name);
  if (kind === 'cloud' || kind === 'offline') mode = kind;
  if (kind === 'lost audio') mic.preRoll.clear();
  const late = ['queued', 'taps', 'two taps', 'offset taps', 'withdrawn', 'changed name', 'too late'].includes(kind);
  const revision = kind === 'refusal' ? "a or langa don't cancel" : name;
  const pulse = ['two taps', 'offset taps', 'two clicks', 'taps'].includes(kind);
  const quiet = kind === 'no follow-up' || kind === 'too late';
  feed(late ? undefined : revision, pulse ? kind : quiet ? null : late ? 'onset' : 'voice');
  if (late) {
    for (let i = 0; i < 7; i++) feed(undefined, 'voice');
    reply(name);
    if (mic.packetEnds.length) reply(kind === 'withdrawn' ? '' : kind === 'changed name' ? 'a or lanka' : name);
  }
  const expected = kind === 'ordinary' || kind === 'queued';
  assert.equal(c.isRecording, expected, kind);
  assert.equal(captures.length, Number(expected), kind);
  if (expected) {
    assert.equal(captures[0].reviewDictation, true);
    assert.equal(captures[0].mode, 'general');
    const received = Float32Array.from(audio.flatMap(block => Array.from(block)));
    assert.deepEqual(received, hiss.subarray(cut, offset));
    assert.ok(mic.endpoint.idleRoom.detail < mic.endpoint.idleRoom.power);
    c.cancelRecording();
  }
  assert.deepEqual(calls.records, []);
  assert.deepEqual(calls.errors, []);
}

test('a split greeting can span a verified fan change and keeps the entire pause', async () => {
  await changedFanGreeting('ordinary');
});

test('a delayed plosive needs the same name on both replies after a fan change', async () => {
  await changedFanGreeting('queued');
});

for (const kind of ['two clicks', 'two taps', 'offset taps']) {
  test(`${kind} cannot stand in for speech after a change in room sound`, () => changedFanGreeting(kind));
}

test('a new background alone cannot authorize a split name or bypass review', async () => {
  for (const kind of ['nonzero', 'unrelated', 'expired', 'reset', 'click', 'drift', 'tone', 'broken pause',
    'no follow-up', 'taps', 'too late', 'vowel only', 'withdrawn', 'changed name', 'refusal', 'custom',
    'lost audio', 'offline', 'cloud']) await changedFanGreeting(kind);
});

test('a stalled split name keeps the measured pause and checks a syllable across packet edges', async () => {
  for (const kind of ['third', 'fourth', 'late', 'click', 'tap', 'key', 'two spikes', 'silence',
    'broken pause', 'rewrite', 'expired', 'cloud']) {
    const { context: c, nodes, reply, calls } = await wakeFixture();
    let mode = 'offline-general', starts = 0;
    c.PRESET_WAKE_WORDS = ['hey', 'a olanga'];
    c.window.OlangaWorkspace = { speechInput: () => mode };
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      assert.equal(options.reviewDictation, true);
      starts++;
      return { push() {}, cancel() {} };
    } };
    const media = motorNoise(88 * 1024).map(x => x * 8);
    const current = vm.runInContext('microphoneResources', c);
    let offset = 0;
    const packet = (words, start = 1024) => {
      const data = media.subarray(offset, offset + 1024);
      if (start === 'click') data.fill(.85, 872, 884);
      else if (start === 'tap') data.fill(.18, 887, 907);
      else if (start === 'key') data.fill(.14, 882, 914);
      else if (start === 'two spikes') data.fill(.7, 817, 821).fill(.7, 979, 983);
      else for (let i = start; i < 1024; i++) data[i] += .16 * Math.sin(i * Math.PI / 32);
      offset += 1024;
      nodes[0].port.onmessage({ data: { samples: data } });
      if (words !== undefined) reply(words);
    };
    for (let i = 0; i < 49; i++) packet('');
    packet('a or', 0);
    packet('a or');
    const cut = offset;
    const name = kind === 'third' ? 'a or lanka' : 'a or langa';
    packet('a or');
    packet(name);
    packet(name, kind === 'broken pause' ? 'click' : 1024);
    packet(name);
    packet(name, kind === 'third' ? 512 : 1024);
    const short = ['click', 'tap', 'key', 'two spikes'].includes(kind);
    const onset = kind === 'third' ? 0 : short ? kind : kind === 'late' ? 1024 : 768;
    packet(undefined, onset);
    // At the ordinary 750 ms limit the recording's first 18 ms would
    // already be gone. No new response is required from the microphone.
    for (let i = 0; i < 6; i++) packet(undefined, kind === 'silence' ? 1024 : 0);
    assert.equal(c.isRecording, false);
    if (kind === 'expired') current.preRoll.clear();
    if (kind === 'cloud') mode = 'cloud';
    reply(name);
    if (!starts && current.packetEnds.length) reply(kind === 'rewrite' ? 'a or longer' : name);
    const match = kind === 'third' || kind === 'fourth';
    assert.equal(starts, Number(match), kind);
    assert.equal(c.isRecording, match, kind);
    if (match) {
      const kept = Float32Array.from(c.pcmChunks.flatMap(data => Array.from(data)));
      assert.deepEqual(kept, media.subarray(cut, offset));
      c.cancelRecording();
    }
    assert.deepEqual(calls.records, []);
  }
});

test('several replies in one microphone interval retain a soft phrase only across distinct decoder blocks', async () => {
  for (const kind of ['distinct', 'one block', 'reversed', 'rewrite']) {
    const { context: c, nodes, reply, calls } = await wakeFixture();
    let report, through = 0;
    c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
    c.window.OlangaOfflineSpeech = { startCapture(options) {
      report = options.onText;
      return { push() {}, cancel() {}, get decodedSamples() { return through; } };
    } };
    const fan = motorNoise(120 * 1024).map(x => x * 8);
    const feed = i => nodes[0].port.onmessage({ data: { samples: fan.subarray(1024 * i, 1024 * (i + 1)) } });
    for (let i = 0; i < 48; i++) { feed(i); reply(''); }
    c.currentState = 'listening';
    c.startRecording();
    for (let i = 48; i < 60; i++) feed(i);
    const words = kind === 'rewrite' ? ['my', 'I said', 'my notes today'] : ['my', 'my notes', 'my notes today'];
    for (let i = 0; i < words.length; i++) {
      through = kind === 'one block' ? 12288 : kind === 'reversed' ? (3 - i) * 4096 : (i + 1) * 4096;
      report(words[i], false);
    }
    feed(60);
    assert.equal(c.hasSpokenDuringRecording, kind === 'distinct', kind);
    for (let i = 61; i < 120 && c.isRecording; i++) feed(i);
    assert.equal(c.isRecording, false, kind);
    assert.equal(calls.records.length, kind === 'distinct' ? 1 : 0, kind);
    if (kind === 'distinct') assert.equal(vm.runInContext('microphoneResources.endpoint.needsReview', c), true);
  }
});

for (const [size, idle, end, backlog] of [[1024, 52, 3.33, 8], [4096, 12, 3.09, 1]]) {
  test(`a timed wake inside a ${size}-sample packet keeps the exact tail without treating the fan as speech`, async () => {
    for (const kind of ['voice', 'extensions', 'static', 'rewrite']) {
      const { context: c, nodes, recognizers, reply } = await wakeFixture();
      const boundary = Math.ceil(end * 16000);
      const sound = motorNoise(160000).map(x => x * 8);
      // A real first word can fit wholly in the 992- or 3808-sample fragment.
      if (kind === 'voice') sound.fill(.09, boundary, (idle + 1) * size);
      let report, through = 0, at = 0, received = boundary;
      const requests = [];
      c.processAudioBlobWithGemini = (_, options) => requests.push(options);
      c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
      c.window.OlangaOfflineSpeech = { startCapture(options) {
        report = options.onText;
        return {
          push(samples) {
            assert.deepEqual(samples, sound.subarray(received, received + samples.length), kind);
            received += samples.length;
          },
          cancel() {},
          get decodedSamples() { return through; }
        };
      } };
      const feed = () => {
        const samples = sound.subarray(at, at + size);
        at += size;
        nodes[0].port.onmessage({ data: { samples } });
      };
      for (let i = 0; i < idle; i++) { feed(); reply(''); }
      for (let i = 0; i <= backlog; i++) feed();
      recognizers[0].handlers.result({ result: { text: 'hey olanga', result: [
        { word: 'hey', start: 2.49, end: 2.70, conf: 1 },
        { word: 'olanga', start: 2.70, end, conf: 1 }
      ] } });
      assert.equal(c.isRecording, true, kind);
      assert.equal(c.pcmChunks[0].length, (idle + 1) * size - boundary, kind);
      assert.equal(received, at, kind);
      while (at - boundary < 3 * 4096) feed();
      const revisions = kind === 'extensions' ? ['my', 'my notes', 'my notes today'] :
        kind === 'rewrite' ? ['my', 'your bag', 'their bags now'] : ['my notes', 'my notes', 'my notes'];
      for (const words of revisions) { through += 4096; report(words, false); }
      feed();
      const expected = kind === 'voice' || kind === 'extensions';
      assert.equal(c.hasSpokenDuringRecording, expected, kind);
      while (c.isRecording && at - boundary < 80000) feed();
      assert.equal(c.isRecording, false, kind);
      assert.equal(received, at, kind);
      assert.equal(requests.length, Number(expected), kind);
      if (expected) assert.equal(requests[0].needsReview, true, kind);
    }
  });
}

test('Live audio invalidates a room estimate before local recording can resume', async () => {
  const { context: c, nodes, reply } = await wakeFixture();
  const motor = motorNoise(60 * 1024).map(x => x * 8);
  const feed = i => nodes[0].port.onmessage({ data: { samples: motor.subarray(i * 1024, (i + 1) * 1024) } });
  for (let i = 0; i < 45; i++) { feed(i); reply(''); }
  let sent = 0;
  c.window.OlangaLiveConversation = { isActive: () => true, acceptSamples() { sent++; } };
  feed(45);
  assert.equal(sent, 1);
  delete c.window.OlangaLiveConversation;
  c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
  c.currentState = 'listening';
  c.startRecording();
  feed(46);
  assert.equal(c.hasSpokenDuringRecording, true);
  c.cancelRecording();
});

test('dictation never overwrites a newer message and clears its preview at stop', async () => {
  for (const newer of [true, false]) {
    const { context: c, reply, requests } = await delayedGreeting('offline-general');
    let onText;
    c.window.OlangaOfflineSpeech.startCapture = options => {
      onText = options.onText;
      return { push() {}, cancel() {} };
    };
    reply('hey');
    onText('words under review', false);
    assert.equal(c.userText.textContent, 'words under review');
    if (newer) c.userText.textContent = 'A newer message';
    onText('later revision', false);
    c.stopRecording();
    assert.equal(c.userText.textContent, newer ? 'A newer message' : '');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].rough, 'later revision');
    assert.equal(c.getLiveTranscript(), '');
  }
});

test('a cancelled or timed-out wake removes only its own listening placeholder', async () => {
  for (const newer of [false, true]) {
    const { context, feed, reply } = await wakeFixture();
    let hidden = true;
    context.transcriptUser = { classList: { add() { hidden = true; }, remove() { hidden = false; } } };
    feed(1024, 0.18); reply('hey olanga');
    assert.equal(context.userText.textContent, 'Listening...');
    assert.equal(hidden, false);
    if (newer) context.userText.textContent = 'A newer message';
    for (let i = 0; i < 70; i++) feed(1024, 0);
    assert.equal(context.isRecording, false);
    assert.equal(context.currentState, 'idle');
    assert.equal(hidden, !newer);
    assert.equal(context.userText.textContent, newer ? 'A newer message' : '');
  }
});

test('idle noise is suppressed with a local lead-in and none of it leaks into a partial-wake recording', async () => {
  const { context, feed, recognizers, reply } = await wakeFixture();
  const worker = recognizers[0];
  for (let i = 0; i < 500; i++) {
    const before = worker.sent.length;
    feed(1024, 0.0004);
    if (worker.sent.length > before) reply('');
  }
  assert.equal(worker.sent.length, 24);
  feed(1024, 0.001); // A small increase, still below the recording threshold.
  const resumed = worker.sent.at(-1);
  assert.equal(resumed.length, 3072);
  assert.equal(resumed[0], Math.fround(0.0004));
  assert.equal(resumed.at(-1), Math.fround(0.001));
  feed(1024, 0.25);
  reply('hey olanga');
  assert.equal(context.isRecording, true);
  assert.equal(context.pcmChunks.length, 1);
  assert.equal(context.pcmChunks[0][0], 0.25);
  for (let i = 0; i < 8; i++) feed(1024, 0.0003);
  assert.equal(context.pcmChunks.length, 9);
  context.cancelRecording();
});

test('deferred wake starts with bounded local silence, preserving the packet and word boundary', async () => {
  for (const final of [false, true]) {
    const { context, recognizers, feed } = await wakeFixture();
    context.resetMicrophoneRecognition({ deferWake: true });
    for (let i = 0; i < 150; i++) feed(1024, 0);
    assert.equal(recognizers.length, 1, 'silence does not create a worker');
    feed(1024, -0.75);
    const worker = recognizers.at(-1);
    assert.equal(worker.sent.length, 1);
    const first = worker.sent[0];
    assert.equal(first.length, 512 + 1024);
    assert.ok(first.subarray(0, 512).every(value => value === 0));
    assert.ok(first.subarray(512).every(value => value === -0.75));
    feed(1024, 0.25);
    if (final) worker.handlers.result({ result: { text: 'hey olanga', result: [{ end: 0.05 }, { end: 0.096 }] } });
    else worker.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(context.isRecording, true);
    assert.equal(context.pcmChunks.length, 1);
    assert.equal(context.pcmChunks[0].length, 1024);
    assert.ok(context.pcmChunks[0].every(value => value === 0.25));
    context.cancelRecording();
  }
});

test('a wake restart does not manufacture a lead-in or carry voice across a reset', async () => {
  for (const length of [0, 128]) {
    const { context, recognizers, feed } = await wakeFixture();
    feed(1024, 0.125);
    context.resetMicrophoneRecognition({ deferWake: true });
    if (length) feed(length, 0);
    feed(1024, 0.5);
    assert.equal(recognizers.length, 2, 'a retired packet must not block the first new packet');
    recognizers[0].handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(context.isRecording, false);
    const first = recognizers.at(-1).sent[0];
    assert.equal(first.length, 1024);
    assert.ok(first.every(value => value === 0.5));
  }
});

test('a slow wake decoder skips a motor backlog and receives the complete onset before the command', async () => {
  const { context, nodes, recognizers, feed, reply } = await wakeFixture();
  const worker = recognizers[0];
  const audio = motorNoise(64 * 1024);
  const deliver = packet => nodes[0].port.onmessage({ data: { samples: packet } });

  // Keep the first 64 ms pending. The rest drains two packets at a time.
  // The 4 second backlog still fits including the wake and command.
  for (let i = 0; i < 59; i++) deliver(audio.slice(i * 1024, (i + 1) * 1024));
  feed(1024, 0.25);
  feed(1024, 0.3);
  feed(1024, 0.4);
  feed(1024, 0.5);
  assert.equal(worker.sent.length, 1);
  let replies = 0;
  while (worker.sent.at(-1).at(-1) !== Math.fround(0.3) && replies++ < 32) reply('');
  assert.ok(worker.sent.length < 30, 'catch-up must avoid decoding the entire motor sound');
  const wake = worker.sent.at(-1);
  assert.equal(wake.length, 7168 + 2048);
  assert.deepEqual(wake.subarray(0, 7168), audio.subarray(59 * 1024 - 7168, 59 * 1024));
  assert.ok(wake.subarray(7168, 8192).every(x => x === 0.25));
  assert.ok(wake.subarray(8192).every(x => x === Math.fround(0.3)));
  reply('hey olanga');
  assert.equal(worker.discarded, true);
  assert.equal(context.isRecording, true);
  assert.equal(context.pcmChunks.length, 2);
  assert.ok(context.pcmChunks[0].every(x => x === Math.fround(0.4)));
  assert.ok(context.pcmChunks[1].every(x => x === 0.5));
  context.cancelRecording();
});

test('a late partial wake starts at the acknowledged packet and preserves the complete queued request exactly once', async () => {
  const { context, recognizers, feed, reply } = await wakeFixture();
  feed(1024, -0.75); // Ambient audio.
  feed(2048, -0.5);  // Wake phrase.
  for (let i = 0; i < 35; i++) feed(1024, 0.25);
  assert.equal(recognizers[0].sent.length, 1);
  reply('');
  assert.equal(recognizers[0].sent.length, 2);
  assert.ok(recognizers[0].sent[1].every(sample => sample === -0.5));
  reply('hey olanga');
  assert.equal(context.isRecording, true);
  assert.equal(context.pcmChunks.length, 35);
  assert.ok(context.pcmChunks.every(chunk => chunk.every(sample => sample === 0.25)));
  assert.ok(context.hasSpokenDuringRecording);
  assert.equal(recognizers[0].sent.length, 2);
  reply('hey olanga');
  feed(1024, 0.5);
  assert.equal(context.pcmChunks.length, 36);
  assert.equal(context.pcmChunks.at(-1)[0], 0.5);
});

test('a wake backlog overrun never submits an incomplete command or leaves the next wake unresponsive', async () => {
  const { context, recognizers, feed, reply } = await wakeFixture();
  feed(1024, -0.25);
  for (let i = 0; i < 65; i++) feed(1024, 0.25);
  reply('hey olanga');
  assert.equal(context.isRecording, false);
  assert.equal(recognizers.length, 2);
  feed(1024, 0.75);
  assert.equal(recognizers[1].sent.length, 1);
  recognizers[1].handlers.partialresult({ result: { partial: 'hey olanga' } });
  assert.equal(context.isRecording, true);
  assert.equal(context.pcmChunks.length, 0);
});

test('only a matched idle greeting gets a repeat prompt when the entire wake packet has expired', async () => {
  for (const heard of ['weather report', '', 'hey olanga']) {
    const { context, calls, feed, reply, recognizers } = await wakeFixture();
    for (let i = 0; i < 66; i++) feed(1024, .15);
    reply(heard);
    assert.equal(calls.errors.length, Number(heard === 'hey olanga'));
    assert.equal(recognizers.length, 2);
    assert.equal(context.isRecording, false);
    assert.equal(calls.records.length, 0);
  }
});

async function wakeReplyFixture() {
  const testMic = await wakeFixture();
  const { context: c, recognizers, feed } = testMic;
  const rec = recognizers[0], probes = [], retries = [];
  let now = 10000;
  c.Date = class extends Date { static now() { return now; } };
  c.setTimeout = (fn, ms) => { if (ms === 350) retries.push(fn); return 1; };
  c.clearTimeout = () => {};
  rec.checkReply = token => probes.push(token);
  const tick = n => {
    for (let i = 0; i < n; i++) { now += 64; feed(1024, .2); }
  };
  feed(1024, .4);
  return { ...testMic, rec, probes, retries, tick };
}

test('a missing idle wake reply reconnects on the same model without replaying the lost request', async () => {
  const { context: c, calls, recognizers, feed, rec, probes, retries, tick, reply } = await wakeReplyFixture();
  const model = c.voskModel;
  tick(18);
  assert.deepEqual(probes, []);
  tick(3);
  assert.equal(probes.length, 1);
  rec.handlers.replycheck({ token: probes[0] + 1 });
  tick(9);
  assert.equal(rec.discarded, undefined);
  rec.handlers.replycheck({ token: probes[0] });
  tick(5);
  assert.equal(rec.discarded, undefined, 'a result in the grace period still belongs to this decoder');
  rec.handlers.replycheck({ token: probes[0] });
  tick(1);
  assert.equal(rec.discarded, true);
  assert.equal(retries.length, 1);
  assert.equal(probes.length, 1);
  reply('hey olanga');
  assert.equal(c.isRecording, false);
  await retries[0]();
  assert.equal(c.voskModel, model);
  assert.equal(calls.requests, 1);
  assert.equal(recognizers.length, 2);
  assert.equal(recognizers[1].sent.length, 0);
  rec.handlers.replycheck({ token: probes[0] });
  feed(1024, .75);
  assert.equal(recognizers[1].sent.length, 1);
  recognizers[1].handlers.partialresult({ result: { partial: 'hey olanga' } });
  assert.equal(c.isRecording, true);
  assert.equal(c.pcmChunks.length, 0);
  assert.deepEqual(calls.errors, []);
  c.cancelRecording();
});

test('a real wake result or a stale check cannot trigger an early restart on a slow worker', async () => {
  for (const confirmed of [false, true]) {
    const { context: c, rec, probes, retries, tick, reply } = await wakeReplyFixture();
    tick(24);
    assert.equal(probes.length, 1);
    if (confirmed) rec.handlers.replycheck({ token: probes[0] });
    tick(4);
    reply('');
    assert.equal(rec.sent.length, 2);
    tick(21);
    assert.equal(probes.length, 2);
    assert.notEqual(probes[0], probes[1]);
    rec.handlers.replycheck({ token: probes[0] });
    tick(9);
    assert.equal(rec.discarded, undefined);
    assert.equal(retries.length, 0);
    assert.equal(c.isRecording, false);
  }
});

test('a wake probe is sent only for a stalled idle listener and never retires a leased model', async () => {
  const { context: c, rec, probes, tick, retries } = await wakeReplyFixture();
  const release = c.retainVoskModel();
  tick(30);
  assert.equal(probes.length, 0);
  release();
  tick(1);
  assert.equal(probes.length, 1);
  rec.handlers.replycheck({ token: probes[0] });
  c.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: true }) };
  tick(112);
  assert.equal(rec.discarded, undefined);
  assert.equal(retries.length, 0);
  c.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: false }) };
  tick(1);
  assert.equal(retries.length, 1);
  assert.equal(c.isVoskReady, true);
});

test('an unanswered or failed wake probe keeps the original silent-worker timeout', async () => {
  for (const fail of [false, true]) {
    const { context: c, rec, probes, retries, tick } = await wakeReplyFixture();
    if (fail) rec.checkReply = token => { probes.push(token); throw new Error('unavailable'); };
    tick(124);
    assert.equal(probes.length, 1);
    assert.equal(rec.discarded, undefined);
    tick(2);
    assert.equal(retries.length, 1);
    assert.equal(c.isVoskReady, false);
    assert.equal(rec.discarded, true);
  }
});

test('a completely silent worker cannot strand wake listening or replay the backlog on recovery', async () => {
  const { context: c, calls, recognizers, feed, reply } = await wakeFixture();
  let now = 10000, retry, terminated = 0;
  c.Date = class extends Date { static now() { return now; } };
  c.setTimeout = (fn, ms) => { if (ms === 350) retry = fn; return 1; };
  c.clearTimeout = () => {};
  const replacement = { ...c.voskModel };
  c.voskModel.worker = { terminate: () => terminated++ };
  c.initVosk = async () => { c.voskModel = replacement; c.isVoskReady = true; return replacement; };
  feed(1024, 0.4);
  for (let i = 0; i < 130; i++) { now += 64; feed(1024, .2); }
  assert.equal(terminated, 1);
  assert.equal(c.voskRecognizer, null);
  assert.equal(typeof retry, 'function');
  reply('hey olanga');
  assert.equal(c.isRecording, false);
  await retry();
  assert.equal(calls.requests, 1);
  assert.equal(recognizers.length, 2);
  assert.equal(recognizers[1].sent.length, 0);
  feed(1024, .75);
  assert.equal(recognizers[1].sent.length, 1);
  recognizers[1].handlers.partialresult({ result: { partial: 'hey olanga' } });
  assert.equal(c.isRecording, true);
  assert.equal(c.pcmChunks.length, 0);
  assert.deepEqual(calls.errors, []);
});

async function delayedGreeting(mode = 'offline', sample = i => i / 64, lastPacket = 30) {
  const fixture = await wakeFixture();
  const { context, recognizers, feed, reply } = fixture;
  const chunks = [], requests = [];
  const state = { mode, timing: 0, starts: 0 };
  context.PRESET_WAKE_WORDS = ['hey', 'hey olanga'];
  context.window.OlangaWorkspace = { speechInput: () => state.mode };
  context.window.OlangaOfflineSpeech = { startCapture() {
    state.starts++;
    return { push: chunk => chunks.push(chunk), cancel() {} };
  } };
  context.processAudioBlobWithGemini = (blob, metadata) => requests.push(metadata);
  const listener = recognizers[0];
  listener.retrieveFinalResult = () => { state.timing++; };
  const send = (i) => feed(1024, sample(i));
  for (let i = 1; i < 12; ++i) { send(i); reply(''); }
  // Packet 12 triggers the partial. The default backlog is 1.15 seconds.
  for (let i = 12; i <= lastPacket; ++i) send(i);
  const finish = (result = [{ word: 'hey', start: .04, end: .25, conf: 1 }, { word: "don't", start: .54, end: .75, conf: .9 }]) =>
    listener.handlers.result({ result: { text: result.map(w => w.word).join(' '), result } });
  return { ...fixture, chunks, state, requests, send, finish };
}

test('a late wake gives the local decoder time to recover a soft buffered phrase, never silence', async () => {
  for (const kind of ['words', 'stalled', 'quiet', 'caught up']) {
    const voice = kind !== 'quiet';
    const { context: c, reply, feed, chunks, requests } = await delayedGreeting('offline-general',
      i => i <= 12 ? .09 : voice && i >= 14 && i <= 21 ? .005 : 0, 73);
    let onText;
    let through = kind === 'caught up' ? 15 * 4096 : 0;
    c.window.OlangaOfflineSpeech.startCapture = options => {
      onText = options.onText;
      return { push: chunk => chunks.push(chunk), finish() {}, cancel() {}, get decodedSamples() { return through; } };
    };
    reply('hey');
    assert.equal(chunks.length, 61);
    assert.equal(c.hasSpokenDuringRecording, false);
    feed(1024, 0);
    feed(1024, 0);
    assert.equal(c.isRecording, kind === 'words' || kind === 'stalled', kind);
    if (kind === 'words') {
      through = 12288;
      onText('do not open', false);
      feed(1024, 0);
      assert.equal(c.isRecording, false);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].needsReview, true);
      assert.equal(requests[0].inputMode, 'offline-general');
      assert.equal(chunks.length, 64);
    } else {
      for (let i = 2; i < 12 && c.isRecording; i++) feed(1024, 0);
      assert.equal(c.isRecording, false);
      assert.equal(requests.length, 0);
    }
  }
});

test('a late timed dictation wake keeps the exact start of a refusal inside the four-second ring', async () => {
  for (const last of [30, 66, 67, 73]) {
    const { context: c, finish, calls, chunks, requests } = await delayedGreeting('offline-general', i => i / 128, last);
    finish();
    const fits = last * 1024 - 4000 <= 64000;
    assert.equal(c.isRecording, fits, String(last));
    if (fits) {
      assert.equal(chunks.length, last - 3);
      assert.equal(chunks[0].length, 96);
      assert.ok(chunks.every((chunk, i) => chunk.every(x => x === (i + 4) / 128)));
      assert.equal(vm.runInContext('wakeNegation', c), true);
      c.cancelRecording();
    } else {
      assert.equal(chunks.length, 0);
      assert.match(calls.errors[0], /repeat/i);
    }
    assert.equal(requests.length, 0);
  }
});

test('queued dictation uses the decoder clock after idle silence, including the partial first packet', async () => {
  const { context: c, recognizers, feed } = await wakeFixture();
  const chunks = [];
  c.PRESET_WAKE_WORDS = ['hey'];
  c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
  c.window.OlangaOfflineSpeech = { startCapture({ reviewDictation }) {
    assert.equal(reviewDictation, true);
    return { push: chunk => chunks.push(chunk), cancel() {} };
  } };
  c.resetMicrophoneRecognition({ deferWake: true });
  for (let i = 0; i < 150; i++) feed(1024, 0);
  for (let i = 1; i <= 30; i++) {
    feed(1024, i / 64);
    if (i < 12) recognizers.at(-1).handlers.partialresult({ result: { partial: '' } });
  }
  const worker = recognizers.at(-1);
  assert.equal(worker.sent[0].length, 1536);
  worker.handlers.result({ result: { text: 'hey notes', result: [
    { word: 'hey', start: .04, end: .25 }, { word: 'notes', start: .3, end: .75 }
  ] } });
  assert.equal(c.isRecording, true);
  assert.equal(chunks[0].length, 608);
  assert.ok(chunks.every((chunk, i) => chunk.every(x => x === (i + 4) / 64)));
  assert.equal(chunks.reduce((n, chunk) => n + chunk.length, 0), 30 * 1024 - (4000 - 512));
  c.cancelRecording();
});

test('an expired wake boundary is never extended by stale or incomplete dictation metadata', async () => {
  for (const kind of ['different word', 'missing time', 'reversed', 'withdrawn', 'mode change', 'reset', 'cloud', 'untimed']) {
    const { context: c, recognizers, state, requests, reply, chunks } =
      await delayedGreeting(kind === 'cloud' ? 'cloud' : 'offline-general');
    if (kind === 'withdrawn') reply('hello');
    if (kind === 'mode change' || kind === 'reset') {
      const setState = c.setState;
      c.setState = next => {
        setState(next);
        if (next === 'listening') {
          if (kind === 'mode change') state.mode = 'cloud';
          else c.resetMicrophoneRecognition({ deferWake: true });
        }
      };
    }
    if (kind === 'untimed') {
      reply('hey');
      assert.equal(chunks.length, 18);
      assert.ok(chunks[0].every(x => x === 13 / 64));
      c.cancelRecording();
      continue;
    }
    const result = [{ word: kind === 'different word' ? 'they' : 'hey', start: .04, end: .25 },
      { word: 'notes', start: kind === 'reversed' ? .2 : .3, end: .75 }];
    if (kind === 'missing time') delete result[1].end;
    recognizers[0].handlers.result({ result: { text: 'hey notes', result } });
    assert.equal(c.isRecording, false, kind);
    assert.equal(chunks.length, 0, kind);
    assert.equal(requests.length, 0, kind);
  }
});

test('a delayed wake cannot submit the positive tail after overwriting the start of a refusal', async () => {
  // 61 packets wait behind the wake. Only 96 ms of earlier audio is left
  // in the four-second ring, including just the very end of the name.
  const { context, calls, state, requests, chunks, recognizers, feed, reply, finish } =
    await delayedGreeting('offline', () => .25, 73);
  reply('hey all angles');
  finish([{ word: 'hey', start: .1, end: .246, conf: .68 }, { word: 'language', start: .29, end: .696, conf: .95 }]);
  if (context.isRecording) context.stopRecording();
  assert.equal(requests.length, 0);
  assert.equal(state.starts, 0);
  assert.equal(state.timing, 0);
  assert.equal(chunks.length, 0);
  assert.equal(context.currentState, 'idle');
  assert.match(calls.errors[0], /repeat/i);
  assert.equal(recognizers.length, 2);
  feed(1024, .5);
  recognizers[1].handlers.partialresult({ result: { partial: 'hey olanga' } });
  assert.equal(context.isRecording, true);
  feed(1024, .125);
  context.stopRecording();
  assert.equal(requests.length, 1);
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].every(value => value === .125));
});

test('a clipped wake gives just one local retry prompt and cannot override a newer turn', async () => {
  for (const mode of ['voice', 'quiet', 'busy', 'dialog', 'failed', 'superseded']) {
    const { context: c, requests, state, reply, calls } = await delayedGreeting('offline', () => .25, 73);
    const spoken = [], quiet = [];
    let finish, active = mode === 'busy';
    c.isTtsMuted = mode === 'quiet';
    c.window.OlangaTurns = { isActive: () => active };
    c.window.OlangaQuietReplies = { missedWake: text => quiet.push(text) };
    c.document = { querySelector: () => mode === 'dialog' ? {} : null };
    c.speakAssistantAcknowledgement = text => {
      spoken.push(text);
      if (mode === 'failed') throw new Error('No local voice');
      return new Promise(resolve => { finish = resolve; });
    };
    reply('hey');
    assert.equal(requests.length, 0);
    assert.equal(state.starts, 0);
    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], /repeat/i);
    assert.deepEqual(quiet, mode === 'quiet' ? calls.errors : []);
    const useVoice = ['voice', 'failed', 'superseded'].includes(mode);
    assert.deepEqual(spoken, useVoice ? calls.errors : []);
    if (finish) assert.equal(c.currentState, 'speaking');
    if (mode === 'superseded') active = true;
    finish?.(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.currentState, mode === 'superseded' ? 'speaking' : 'idle');
  }
});

test('a full wake buffer still covers the first word when all required context fits', async () => {
  const { context, calls, requests, reply, finish, state, chunks } = await delayedGreeting('offline', () => .1, 62);
  reply('hey');
  finish();
  context.stopRecording();
  assert.deepEqual(calls.errors, []);
  assert.equal(state.starts, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].wakeNegation, true);
  assert.equal(chunks.reduce((n, c) => n + c.length, 0), 62 * 1024 - 7200);
});

test('a final wake timestamp older than the retained audio cannot submit a partial request', async () => {
  for (const mode of ['cloud', 'offline-general', 'offline']) {
    const { context, calls, state, requests, recognizers } = await delayedGreeting(mode, () => .15, 72);
    recognizers[0].handlers.result({ result: { text: 'hey olanga', result: [
      { word: 'hey', start: .01, end: .17 }, { word: 'olanga', start: .18, end: .48 }
    ] } });
    if (context.isRecording) context.stopRecording();
    assert.equal(requests.length, 0, mode);
    assert.equal(state.starts, 0, mode);
    assert.equal(context.currentState, 'idle');
    assert.match(calls.errors[0], /repeat/i);
  }
});

test('a greeting first recognized in a late negative final asks for a repeat and accepts the next wake', async () => {
  for (const timed of [true, false]) {
    const { context, calls, state, requests, recognizers, reply, feed, finish } =
      await delayedGreeting('offline', () => .125, 12);
    context.PRESET_WAKE_WORDS = ['hey', 'hail', 'hey olanga'];
    // The decoder keeps up, but only revises the opening to "hail" after
    // the greeting and refusal have both left the ordinary lookback.
    reply('a');
    for (const [partial, count] of [['a lanka', 7], ['a lanka do not turn the volume up', 36]]) {
      for (let i = 0; i < count; i++) {
        feed(1024, .125);
        reply(partial);
      }
    }
    assert.equal(context.isRecording, false);
    feed(1024, .125);
    const text = 'hail lanka do not turn the volume up';
    if (timed) finish(text.split(' ').map((word, i) => ({ word, start: i * .36, end: (i + 1) * .36, conf: .9 })));
    else recognizers[0].handlers.result({ result: { text } });

    assert.equal(context.isRecording, false);
    assert.equal(context.currentState, 'idle');
    assert.equal(state.starts, 0);
    assert.equal(requests.length, 0);
    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], /repeat/i);
    feed(1024, .25);
    recognizers.at(-1).handlers.partialresult({ result: { partial: 'hey' } });
    assert.equal(context.isRecording, true);
    context.cancelRecording();
  }
});

test('a refusal in the wake packet cannot send the remaining words to cloud or dictation', async () => {
  for (const mode of ['cloud', 'offline-general', 'offline']) {
    for (const heard of ["hey don't", 'hey olanga do not', 'olanga never', 'hey, don’t', 'olanga no', "hey don't hey", 'hey olanga do not olanga', 'hey don t', "hey don 't", "hey don' t"]) {
      const { context, requests, calls, state, reply, recognizers, feed } = await delayedGreeting(mode);
      context.PRESET_WAKE_WORDS = ['hey', 'hey olanga', 'olanga'];
      if (mode === 'offline') recognizers[0].retrieveFinalResult = undefined;
      let warmed = 0;
      context.warmProviderConnection = () => warmed++;
      reply(heard);
      if (context.isRecording) context.stopRecording();
      assert.equal(requests.length, 0, mode + ' ' + heard);
      assert.equal(warmed, 0);
      assert.equal(state.starts, 0);
      assert.equal(calls.errors.length, 1);
      assert.match(calls.errors[0], /repeat/i);
      assert.equal(context.currentState, 'idle');
      assert.equal(recognizers.length, 2);
      feed(1024, .25);
      recognizers[1].handlers.partialresult({ result: { partial: 'hey' } });
      assert.equal(context.isRecording, true);
      context.cancelRecording();
    }
  }
});

test('a timed greeting keeps the recording boundary and the refusal flag in all speech modes', async () => {
  for (const [mode, native] of [['cloud', true], ['cloud', false], ['offline-general'], ['offline']]) {
    // At packet 15 the 250 ms timestamp still fits in the 750 ms window
    // retained by cloud and dictation. Older timestamps are tested above.
    const { context, requests, finish } = await delayedGreeting(mode, undefined, 15);
    if (native) vm.runInContext('Uint8Array.prototype.toBase64 = () => "fixture";', context);
    finish();
    assert.equal(context.isRecording, true);
    assert.equal(context.pcmChunks.reduce((n, v) => n + v.length, 0), 15 * 1024 - 4000);
    context.stopRecording();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].wakeNegation, true, mode);
    assert.equal(!!requests[0].encodeBase64, !!native);
  }
});

test('a repeated greeting before a refusal keeps the last safe word boundary', async () => {
  const { context, requests, finish } = await delayedGreeting('cloud', undefined, 15);
  finish([{ word: 'hey', start: .04, end: .11 }, { word: 'hey', start: .14, end: .25 },
    { word: "don't", start: .32, end: .55 }, { word: 'hey', start: .55, end: .71 }]);
  assert.equal(context.pcmChunks.reduce((n, v) => n + v.length, 0), 15 * 1024 - 4000);
  context.stopRecording();
  assert.equal(requests[0].wakeNegation, true);
});

test('a later wake word cannot move a timed boundary past a refusal', async () => {
  for (const mode of ['offline', 'offline-general', 'cloud']) {
    const { context, requests, finish } = await delayedGreeting(mode, undefined, 15);
    finish([{ word: 'hey', start: .04, end: .11 }, { word: 'olanga', start: .11, end: .25 },
      { word: "don't", start: .32, end: .55 }, { word: 'hey', start: .55, end: .71 }]);
    assert.equal(context.isRecording, true);
    assert.equal(context.pcmChunks.reduce((n, v) => n + v.length, 0), 15 * 1024 - 4000);
    context.stopRecording();
    assert.equal(requests[0].wakeNegation, true);
  }
});

test('a negative before or within the wake phrase is not part of the following request', async () => {
  for (const [wake, heard] of [['hey', 'no hey'], ['hey', 'hey notepad'], ['no way', 'no way'], ['hey', 'hey notes']]) {
    const { context, requests, calls, reply } = await delayedGreeting('cloud');
    context.PRESET_WAKE_WORDS = [wake];
    reply(heard);
    assert.equal(context.isRecording, true, heard);
    assert.equal(context.pcmChunks[0][0], 13 / 64);
    context.stopRecording();
    assert.equal(requests.length, 1);
    assert.equal(!!requests[0].wakeNegation, false);
    assert.deepEqual(calls.errors, []);
  }
});

test('both built-in short greetings protect a negative across a revised or delayed wake result', async () => {
  for (const [partial, final] of [
    ['hail', 'hail'], ['hail', 'hey'], ['hey', 'hail'], ["hail don't", 'hail'], ["hail don't", 'hailing'],
  ]) {
    const { context, reply, finish, chunks, requests, state } = await delayedGreeting();
    context.PRESET_WAKE_WORDS = ['hey', 'hail'];
    reply(partial);
    assert.equal(state.timing, 1, partial);
    const words = [{ word: final, start: .04, end: .25 }];
    if (!partial.includes("don't")) words.push({ word: "don't", start: .54, end: .75 });
    finish(words);
    context.stopRecording();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].wakeNegation, true, partial);
    assert.equal(requests[0].rough, '');
    const start = final === 'hailing' ? 12 * 1024 : 7200;
    assert.equal(chunks.reduce((n, c) => n + c.length, 0), 30 * 1024 - start, final);
  }
});

test('a partial hail must already be an active wake phrase to request any timing', async () => {
  for (const [active, text] of [[['hey'], 'hail'], [['hey', 'hail'], 'hailing'], [['hey', 'hail'], 'hailstone']]) {
    const { context, reply, state, chunks } = await delayedGreeting();
    context.PRESET_WAKE_WORDS = active;
    reply(text);
    assert.equal(context.isRecording, false);
    assert.equal(state.timing, 0);
    assert.equal(chunks.length, 0);
  }
});

test('a lone timed hey needs a matching onset, a continuing syllable and a complete pause', async () => {
  for (const kind of ['match', 'already queued', 'early', 'uncertain', 'nan', 'above one', 'negative time',
    'misaligned', 'short', 'late', 'missing', 'gap', 'weak', 'no pause', 'stop', 'refusal', 'not active']) {
    const level = i => {
      if (kind === 'gap' && i === 11) return .004;
      if (i < 7 || ((i === 18 || i === 19) && kind !== 'no pause')) return .004;
      return kind === 'weak' && i < 10 ? .018 : .13;
    };
    const { context: c, state, reply, send, finish, chunks, requests } = await delayedGreeting('offline', level, 12);
    if (kind !== 'not active') c.PRESET_WAKE_WORDS.push('hey longo');
    const speech = c.window.OlangaOfflineSpeech;
    const start = speech.startCapture;
    let lead;
    speech.startCapture = options => { lead = options.nameLead; return start(options); };
    reply('hey');
    assert.equal(c.isRecording, true);
    const last = kind === 'already queued' ? 21 : kind === 'early' ? 17 : 18;
    for (let i = 13; i <= last; i++) send(i);
    const first = { word: 'hey', start: .34, end: .56, conf: .62 };
    if (kind === 'negative time') first.start = -.01;
    if (kind === 'misaligned') first.start = .3;
    if (kind === 'short') first.start = .48;
    if (kind === 'late') first.end = .5;
    if (kind === 'uncertain') first.conf = .5;
    if (kind === 'nan') first.conf = NaN;
    if (kind === 'above one') first.conf = 1.1;
    const words = kind === 'missing' ? [] : [first];
    if (kind === 'refusal') words.push({ word: "don't", start: .56, end: .75, conf: 1 });
    finish(words);
    if (kind === 'match' || kind === 'stop') assert.equal(state.starts, 0, kind);
    else if (kind !== 'no pause') assert.equal(state.starts, 1, kind);
    if (kind === 'stop') c.stopRecording();
    else for (let i = last + 1; i <= 22; i++) send(i);
    assert.equal(state.starts, 1, kind);
    if (kind === 'match' || kind === 'already queued') {
      assert.equal(lead?.samples.length, 6 * 1024 + 1440);
      assert.equal(lead.heyEnd, .266);
      assert.equal(lead.pause, .794);
      assert.deepEqual(chunks.map(chunk => chunk[0]), Array.from({ length: 10 }, (_, i) => Math.fround(level(i + 13))));
      c.stopRecording();
      assert.equal(requests[0].encode().size, 44 + 10 * 1024 * 2);
    } else {
      assert.equal(lead, null, kind);
      if (kind === 'refusal') {
        c.stopRecording();
        assert.equal(requests[0].wakeNegation, true);
      } else if (kind !== 'stop') c.cancelRecording();
    }
  }
});

test('a fan folded into the first hey needs a single measured rise and the same name checks', async () => {
  for (const kind of ['joined', 'clipped name', 'other name', 'confident name', 'unfinished name',
    'earlier speech', 'pre-cut pause', 'late', 'soft', 'not zero', 'uncertain', 'refusal', 'no pause']) {
    const level = i => {
      if (kind === 'earlier speech' && i === 82) return .09;
      if (kind === 'pre-cut pause' && i === 88) return .004;
      if (i < 84 || (i === 96 || i === 97) && kind !== 'no pause') return .004;
      return i <= 90 && kind === 'soft' ? .018 : .13;
    };
    const { context: c, send, reply, finish, chunks, requests, state } = await delayedGreeting('offline', level, 12);
    c.PRESET_WAKE_WORDS.push('hey longo');
    const speech = c.window.OlangaOfflineSpeech;
    const start = speech.startCapture;
    let lead;
    speech.startCapture = options => { lead = options.nameLead; return start(options); };
    for (let i = 13; i <= 90; i++) { reply(''); send(i); }
    reply('hey');
    assert.equal(c.isRecording, true);
    const end = kind === 'late' ? 5.46 : 5.524;
    const clipped = kind.endsWith('name');
    const word = clipped ? kind === 'other name' ? 'allen' : 'elaine' : kind === 'refusal' ? "don't" : 'or';
    const duration = clipped && kind !== 'unfinished name' ? .21 : .15;
    finish([{ word: 'hey', start: kind === 'not zero' ? .1 : 0, end, conf: kind === 'uncertain' ? .42 : 1 },
      { word, start: end, end: end + duration, conf: clipped && kind !== 'confident name' ? .4 : .52 }]);
    for (let i = 91; i <= 100; i++) send(i);
    assert.equal(state.starts, 1, kind);
    if (kind === 'joined' || kind === 'clipped name') {
      assert.equal(lead?.samples.length, 7 * 1024 + 1440);
      assert.equal(lead.heyEnd, .302);
      assert.equal(lead.pause, .858);
      assert.equal(lead.samples[0], Math.fround(.004));
      assert.equal(lead.samples.at(-1), Math.fround(.13));
      assert.deepEqual(chunks.map(chunk => chunk[0]), Array.from({ length: 10 }, (_, i) => Math.fround(level(91 + i))));
      c.stopRecording();
      assert.equal(requests[0].encode().size, 44 + 10 * 1024 * 2);
    } else {
      assert.equal(lead, null, kind);
      if (kind === 'refusal') {
        c.stopRecording();
        assert.equal(requests[0].wakeNegation, true);
      } else c.cancelRecording();
    }
  }
});

test('only a verified, interrupted name can give extra local context without changing the recording', async () => {
  for (const variant of ['all', 'or', 'long', 'elaine', 'certain', 'no pause', 'too short', 'stop', 'invalid', 'not active', 'negative']) {
    const level = i => variant !== 'no pause' && i <= 18 && i >= (variant === 'too short' ? 13 : 17) ? .002 : i / 64;
    const { context: c, state, reply, send, finish, chunks, requests } = await delayedGreeting('offline', level, 12);
    if (variant !== 'not active') c.PRESET_WAKE_WORDS.push('hey longo');
    const speech = c.window.OlangaOfflineSpeech;
    const original = speech.startCapture;
    let lead;
    speech.startCapture = options => { lead = options.nameLead; return original(options); };
    reply('hey');
    assert.equal(c.isRecording, true);
    const next = ['or', 'long', 'elaine'].includes(variant) ? variant : variant === 'negative' ? "don't" : 'all';
    finish([{ word: 'hey', conf: 1, start: .285, end: .525 },
      { word: next, conf: variant === 'certain' ? .94 : variant === 'elaine' ? .4 : .52, start: .525,
        end: variant === 'invalid' ? NaN : variant === 'elaine' ? .75 : .705 }]);
    if (variant === 'stop') c.stopRecording();
    else for (let i = 13; i <= 22; i++) send(i);
    if (variant === 'all' || variant === 'or') {
      assert.equal(lead.samples.length, 12288 - 3120);
      assert.equal(lead.heyEnd, .33);
      assert.equal(lead.pause, .829);
      assert.equal(lead.samples[0], level(4));
      assert.equal(lead.samples.at(-1), level(12));
      assert.deepEqual(chunks.map(chunk => chunk[0]),
        Array.from({ length: 10 }, (_, i) => Math.fround(level(i + 13))));
      assert.equal(c.pcmChunks.length, 10);
      c.stopRecording();
      assert.equal(requests[0].encode().size, 44 + 10 * 1024 * 2);
    } else {
      assert.equal(lead, null, variant);
      c.cancelRecording();
    }
    assert.equal(state.starts, 1);
  }
});

test('a local greeting starts listening immediately and recovers a clipped word before delivering live audio once', async () => {
  const { context, state, send, reply, finish, chunks, requests } = await delayedGreeting();
  reply('hey');
  assert.equal(context.currentState, 'listening');
  assert.equal(context.isRecording, true);
  assert.equal(state.timing, 1);
  assert.equal(state.starts, 0);
  send(31);
  send(32);
  finish();
  assert.equal(state.starts, 1);
  send(33);
  finish(); // A stale result cannot start a second session or duplicate the prefix.
  let index = 7200; // Preserve 90 ms before the negative word at 540 ms.
  for (const chunk of chunks) {
    for (const sample of chunk) assert.equal(sample, (1 + Math.floor(index++ / 1024)) / 64);
  }
  assert.equal(index, 33 * 1024);
  assert.equal(state.starts, 1);
  context.stopRecording();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].wakeNegation, true);
});

test('a pause after the name excludes its last syllable without dropping any queued command audio', async () => {
  for (const lastVoice of [10, 11, 12]) {
    const { context, reply, finish, chunks } = await delayedGreeting('offline',
      i => i > lastVoice && i <= 14 ? .003 : i / 64);
    reply('hey');
    finish([{ word: 'hey', start: .04, end: .25 }, { word: 'langa', start: .25, end: .64 }]);
    assert.ok(chunks.length > 0);
    const samples = chunks.flatMap(chunk => Array.from(chunk));
    const first = samples.indexOf(15 / 64);
    assert.ok(first >= 2048, 'keep even the silence following the acknowledged packet');
    assert.ok(samples.slice(0, first).every(value => value === Math.fround(.003)), 'no syllable from the name');
    assert.equal(samples.length - first, 16 * 1024);
    for (let i = first; i < samples.length; i++) assert.equal(samples[i], (15 + Math.floor((i - first) / 1024)) / 64);
    context.cancelRecording();
  }
});

test('a brief closure at the wake boundary cannot strip the first word of a short request', async () => {
  const { context, reply, finish, chunks } = await delayedGreeting('offline', i => i === 12 ? .003 : i / 64);
  reply('hey');
  finish([{ word: 'hey', start: .04, end: .252 }, { word: 'language', start: .26, end: .65 }]);
  // The final 64 ms before the wake notification can be a stop within
  // “pause the music”. Preserve the speech on both sides of it.
  assert.equal(chunks[0].length, 4 * 1024);
  assert.equal(chunks[0][0], 9 / 64);
  assert.equal(chunks[0][3071], 11 / 64);
  assert.equal(chunks[0][3072], Math.fround(.003));
  assert.equal(chunks[1][0], 13 / 64);
  context.cancelRecording();
});

test('a long pause just beyond the wake packet avoids restoring the name but leaves the whole recording intact', async () => {
  for (const gapPackets of [1, 3]) {
    const value = i => i > 13 && i <= 13 + gapPackets ? .003 : i / 64;
    const { context, reply, finish, chunks } = await delayedGreeting('offline', value);
    reply('hey');
    finish([{ word: 'hey', start: 0, end: .25 }, { word: 'to', start: .25, end: .33 },
      { word: 'linger', start: .33, end: .72 }]);
    const original = Array.from({ length: 18 }, (_, i) => Math.fround(value(13 + i)));
    assert.deepEqual(chunks.slice(-18).map(c => c[0]), original);
    if (gapPackets === 1) assert.ok(chunks.length > 18, 'a short break could fall inside a request');
    else assert.equal(chunks.length, 18, 'the name ends after the packet');
    context.cancelRecording();
  }
});

test('a partial pause at the end of the first block can finish without restoring the name', async () => {
  const words = [
    { word: 'hey', start: 0, end: .33625, conf: 1 },
    { word: 'the', start: .33625, end: .42186, conf: .58 },
    { word: 'length', start: .42186, end: .754, conf: .56 }
  ];
  for (const action of ['continue', 'short', 'no-gap', 'negative', 'verb', 'stop', 'cancel']) {
    const f = await delayedGreeting('offline', i => i <= 14 ? .13 : .004, 14);
    const { context: c, feed, reply, finish, chunks, state } = f;
    reply('hey');
    const override = action === 'negative' ? "don't" : action === 'verb' ? 'pause' : '';
    finish(override ? [...words.slice(0, -1), { ...words[2], word: override }] : words);
    const last = action === 'no-gap' ? .12 : .004;
    // The first 16 ms of packet 15 still belongs to the name. The seven
    // quiet windows that follow are one short of a confirmed pause.
    const packet = new Float32Array(1024).fill(last);
    packet.fill(.023, 0, 256);
    f.nodes[0].port.onmessage({ data: { samples: packet } });
    feed(1024, last);
    if (override || action === 'no-gap') {
      assert.equal(state.starts, 1);
      assert.ok(chunks.length > 4);
    } else {
      assert.equal(state.starts, 0);
      if (action === 'stop') {
        c.stopRecording();
        assert.equal(state.starts, 1);
        assert.ok(chunks.length > 4);
        assert.equal(c.isRecording, false);
        continue;
      }
      if (action === 'cancel') {
        c.cancelRecording();
        feed(1024, last);
        assert.equal(state.starts, 0);
        continue;
      }
      const extra = action === 'short' ? .12 : .004;
      feed(1024, extra);
      assert.equal(state.starts, 1);
      assert.equal(chunks.length === 5, action === 'continue');
      assert.deepEqual(chunks.slice(-5).map(c => c[0]), [.13, .13, .023, last, extra].map(Math.fround));
    }
    c.cancelRecording();
  }
});

test('a fast wake result can use the first command block to separate the name from the request', async () => {
  const sample = i => i > 13 && i <= 16 ? .003 : i / 64;
  const { context, state, send, reply, finish, chunks } = await delayedGreeting('offline', sample, 13);
  reply('hey');
  assert.ok(context.isRecording);
  finish([{ word: 'hey', start: .04, end: .252 }, { word: 'linger', start: .26, end: .74 }]);
  assert.equal(chunks.length, 0, 'no decision while the name is still audible');
  send(14); send(15); send(16);
  assert.equal(state.starts, 1, 'start on the first complete 4096-sample block');
  send(17);
  assert.deepEqual(chunks.map(c => c[0]), [13 / 64, ...Array(3).fill(Math.fround(.003)), 17 / 64]);
  assert.equal(chunks.reduce((count, chunk) => count + chunk.length, 0), 5 * 1024);
  context.cancelRecording();
});

test('a finalized wake can hand off once, without letting old speech or callbacks into idle', async () => {
  for (const kind of ['direct', 'silence', 'speech', 'mute', 'model', 'reset', 'error', 'fallback']) {
    const { context: c, recognizers, reply, finish, feed, state } = await delayedGreeting();
    const first = recognizers[0];
    let renewals = 0;
    first.renewWake = () => {
      renewals++;
      if (kind === 'fallback') throw Error('No extension');
      return new c.voskModel.KaldiRecognizer();
    };
    c.window.OlangaOfflineSpeech.getStatus = () => ({ busy: true });
    c.bargeInEnabled = true;
    reply('hey');
    if (kind === 'error') first.handlers.error();
    else finish();
    assert.equal(renewals, kind === 'error' ? 0 : 1);
    assert.equal(state.starts, 1);
    const next = recognizers[1];
    if (kind === 'error' || kind === 'fallback') {
      assert.equal(first.discarded, true);
      assert.equal(next, undefined);
    } else {
      assert.equal(first.discarded, undefined);
      assert.equal(next.sent.length, 0);
    }
    c.stopRecording();
    if (kind === 'silence' || kind === 'speech') {
      feed(1024, kind === 'silence' ? 0 : .23);
      assert.equal(next.sent.length, Number(kind === 'speech'));
      next.renewWake = () => new c.voskModel.KaldiRecognizer();
    }
    c.currentState = 'idle';
    if (kind === 'mute') {
      c.isMicMuted = true;
      c.setTimeout = () => 0;
      c.refreshMicrophoneActivity();
      assert.equal(next.discarded, true);
      assert.equal(c.voskRecognizer, null);
      continue;
    }
    if (kind === 'model') c.voskModel = { ...c.voskModel };
    if (kind === 'reset') c.resetMicrophoneRecognition({ deferWake: true });
    feed(1024, .32);
    const active = recognizers.at(-1);
    assert.equal(c.voskRecognizer, active);
    if (kind === 'silence' || kind === 'direct') assert.equal(active, next);
    if (kind === 'speech') {
      assert.notEqual(active, next);
      next.handlers.partialresult({ result: { partial: 'hey' } });
    }
    if (kind === 'model' || kind === 'reset') assert.equal(next.discarded, true);
    reply('hey');
    assert.equal(c.isRecording, false);
    assert.equal(active.sent.length, 1);
    assert.equal(active.sent[0].length, 1024);
    assert.equal(active.sent[0][0], Math.fround(.32));
    active.handlers.partialresult({ result: { partial: 'hey' } });
    assert.equal(c.isRecording, true);
    c.cancelRecording();
  }
});

test('a fast local result inside the name can see the following pause without cutting the recording', async () => {
  for (const packets of [13, 19]) {
    const value = i => i > 16 && i <= 19 ? .003 : i / 64;
    const { context, state, reply, send, finish, chunks } = await delayedGreeting('offline', value, packets);
    reply('hey');
    assert.equal(context.isRecording, true);
    finish([{ word: 'hey', start: .25, end: .45 }, { word: 'all', start: .45, end: .69 }]);
    if (packets === 13) {
      for (let i = 14; i <= 17; ++i) send(i);
      assert.equal(state.starts, 0, 'only 64 ms of quiet has arrived');
      send(18); send(19);
    }
    assert.equal(state.starts, 1);
    send(20);
    assert.deepEqual(chunks.map(c => c[0]), Array.from({ length: 8 }, (_, i) => Math.fround(value(13 + i))));
    context.cancelRecording();
  }
});

test('stop, cancellation and negative speech do not wait for a quick greeting to finish', async () => {
  for (const mode of ['cancel', 'stop', 'negative', 'verb']) {
    const { context, state, reply, finish, chunks, requests } = await delayedGreeting('offline', undefined, 16);
    reply('hey');
    const word = mode === 'negative' ? "don't" : mode === 'verb' ? 'play' : 'all';
    finish([{ word: 'hey', start: .25, end: .45 }, { word, start: .45, end: .69 }]);
    if (mode === 'cancel' || mode === 'stop') assert.equal(state.starts, 0);
    else assert.equal(state.starts, 1);
    if (mode === 'cancel') {
      context.cancelRecording();
      assert.equal(chunks.length, 0);
      assert.equal(requests.length, 0);
    } else {
      context.stopRecording();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].wakeNegation, mode === 'negative');
      assert.equal(chunks.at(-1)[0], 16 / 64);
    }
  }
});

test('a partial first command block is flushed on stop and discarded on cancellation or input changes', async () => {
  for (const reason of ['stop', 'timeout', 'switch', 'cancel', 'mute', 'gap']) {
    const { context, state, send, reply, finish, chunks, nodes, requests } = await delayedGreeting('offline', undefined, 13);
    let timeout;
    context.setTimeout = (fn, ms) => { if (ms === 1500) timeout = fn; return 1; };
    context.clearTimeout = () => {};
    reply('hey');
    finish([{ word: 'hey', start: .04, end: .252 }, { word: 'linger', start: .26, end: .74 }]);
    if (reason === 'switch') state.mode = 'cloud';
    if (reason === 'mute') context.isMicMuted = true;
    if (reason === 'gap') nodes[0].port.onmessage({ data: { gap: true } });
    if (reason === 'cancel') context.cancelRecording();
    if (reason === 'timeout') timeout();
    if (reason === 'stop' || reason === 'timeout') context.stopRecording();
    timeout();
    for (let i = 14; i <= 18; ++i) send(i);
    const submitted = reason === 'stop' || reason === 'timeout';
    assert.equal(state.starts, submitted ? 1 : 0, reason);
    assert.equal(requests.length, submitted ? 1 : 0, reason);
    assert.equal(context.isRecording, false, reason);
    if (submitted) {
      assert.equal(chunks[0].length, 4096);
      assert.equal(chunks[0][0], 9 / 64);
      assert.equal(chunks.at(-1)[0], 13 / 64);
    }
  }
});

test('revising the greeting cannot erase a negative or recover audio before a verified boundary', async () => {
  for (const [partial, final, expected] of [
    ["hey don't", [], true],
    ['hey', [{ word: 'hailing', start: .04, end: .3 }, { word: 'never', start: .4, end: .7 }], true],
    ['hey', [{ word: 'hailing', start: .04, end: .3 }, { word: 'not', start: .62, end: .78 }], true],
    ['hey', [{ word: 'hailing', start: .04, end: .3 }, { word: 'not', start: .77, end: .78 }], false],
    ['hey', [{ word: 'he', start: .02, end: .22 }, { word: 'know', start: .5, end: .67 }], true],
    ['hey', [{ word: 'hey', start: .02, end: .54 }, { word: 'you', start: .55, end: .65 },
      { word: 'know', start: .65, end: .74 }], false],
    ['hey', [{ word: 'he', start: .04, end: .21 }, { word: 'will', start: .21, end: .3 },
      { word: 'linger', start: .3, end: .7 }], true],
    ['hey', [{ word: 'hailing', start: .04, end: .2 }, { word: 'know', start: .2, end: .32 }], false],
    ['hey', [{ word: 'hailing', start: .04, end: .3 }, { word: 'not', start: .4, end: 2 }], false],
    ['hey', [{ word: 'hey', start: null, end: .2 }], false]
  ]) {
    const { context, reply, finish, chunks, requests } = await delayedGreeting();
    reply(partial);
    finish(final);
    context.stopRecording();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].wakeNegation, expected);
    assert.equal(chunks.length, 18);
    assert.equal(chunks[0][0], 13 / 64);
  }
});

test('a short misheard “do” cut off immediately after a greeting cannot lose a possible negative', async () => {
  const first = { word: 'hey', start: .368, end: .548 };
  const clipped = { word: 'dude', start: .548, end: .728, conf: .75 };
  for (const [words, guard] of [
    [[first, clipped], true],
    [[{ ...first, word: 'hail' }, clipped], true],
    [[first, { ...clipped, word: 'do' }], false],
    [[first, { ...clipped, word: 'play' }], false],
    [[first, { ...clipped, start: .65 }], false],
    [[first, { ...clipped, end: 4 }], false],
    [[first, clipped, { word: 'please', start: .728, end: .762 }], false],
    [[{ word: 'hey', start: .04, end: .16 }, { ...clipped, start: .16, end: .34 }], false]
  ]) {
    const { context, reply, finish, chunks, requests } = await delayedGreeting();
    reply('hey');
    finish(words);
    context.stopRecording();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].wakeNegation, guard, JSON.stringify(words));
    assert.equal(requests[0].rough, '');
    if (guard) {
      const start = Math.ceil(first.end * 16000);
      assert.equal(chunks.reduce((n, chunk) => n + chunk.length, 0), 30 * 1024 - start);
    }
  }
});

test('a low-confidence word cut off after a gap cannot turn a missed negative into a positive', async () => {
  const word = { word: 'good', start: .65, end: .77, conf: .16 };
  for (const [last, expected] of [
    [word, true], [{ ...word, word: 'another' }, true], [{ ...word, word: 'pause' }, false],
    [{ ...word, conf: .9 }, false], [{ ...word, conf: null }, false], [{ ...word, conf: NaN }, false],
    [{ ...word, start: .52 }, false], [{ ...word, end: .68 }, false], [{ ...word, end: 3 }, false]
  ]) {
    const { context, reply, finish, chunks, requests } = await delayedGreeting();
    reply('hey');
    finish([{ word: 'hey', start: .08, end: .41 }, { word: 'or', start: .41, end: .5 }, last]);
    context.stopRecording();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].wakeNegation, expected, JSON.stringify(last));
    if (expected) {
      const start = Math.floor((last.start - .09) * 16000);
      assert.equal(chunks.reduce((n, chunk) => n + chunk.length, 0), 30 * 1024 - start);
      assert.equal(requests[0].rough, '');
    }
  }
});

test('an unbroken quick greeting keeps the onset of a word absorbed into the name', async () => {
  const name = [{ word: 'or', start: .33, end: .42 }, { word: 'lanka', start: .42, end: .69 }];
  for (const [begin, tail, lead] of [
    [.15, name, .144], [.15, [name[0]], .144], [.06, name, .26], [.3, name, .26], [.15, [], .26],
    [.12, name, .168], [.125, name, .164], [.20, name, .144],
    [.15, [{ ...name[0], end: 3 }], .26], [.15, [{ ...name[0], start: .14 }], .26],
    [.15, [{ ...name[0], start: .39 }], .26]
  ]) {
    const { context, reply, finish, chunks, requests } = await delayedGreeting();
    reply('hey or');
    finish([{ word: 'hey', start: begin, end: .33 }, ...tail]);
    context.stopRecording();
    let index = 5280 + Math.ceil(lead * 16000);
    for (const chunk of chunks) {
      for (const sample of chunk) assert.equal(sample, (1 + Math.floor(index++ / 1024)) / 64);
    }
    assert.equal(index, 30 * 1024);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].rough, '');
    assert.equal(requests[0].wakeNegation, false);
  }
});

test('a brief quiet closure keeps the usual lead and never cuts into a quick request', async () => {
  // The burst of air before “play” can follow a brief dip near the
  // boundary. Discard only the extra name context, never the usual lead.
  for (const [quietPacket, expectedStart] of [[11, 9440], [13, 9440], [16, 7584]]) {
    const { context, reply, finish, chunks, requests } = await delayedGreeting('offline',
      i => i === quietPacket ? .002 : i / 64);
    reply('hey');
    finish([{ word: 'hey', start: .15, end: .33 }, { word: 'lang', start: .33, end: .69 }]);
    context.stopRecording();
    let index = expectedStart;
    for (const chunk of chunks) {
      for (const sample of chunk) {
        const packet = 1 + Math.floor(index++ / 1024);
        assert.equal(sample, packet === quietPacket ? Math.fround(.002) : packet / 64);
      }
    }
    assert.equal(index, 30 * 1024);
    assert.equal(requests[0].wakeNegation, false);
  }
});

test('a real pause still excludes the name after a quick greeting', async () => {
  const { context, reply, finish, chunks } = await delayedGreeting('offline',
    i => i > 10 && i <= 14 ? .002 : i / 64);
  reply('hey');
  finish([{ word: 'hey', start: .15, end: .33 }, { word: 'language', start: .33, end: .63 }]);
  const samples = chunks.flatMap(c => Array.from(c));
  const first = samples.indexOf(15 / 64);
  assert.ok(first >= 2048);
  assert.ok(samples.slice(0, first).every(v => v === Math.fround(.002)));
  assert.equal(samples.length - first, 16 * 1024);
  context.cancelRecording();
});

test('a clipped word after a short greeting keeps its audio without supplying any command text', async () => {
  for (const [word, end] of [['play', .64], ['place', .772], ['pause', .64], ['past', .787],
    ['paste', .77], ['plan', .76], ['cancel', .782]]) {
    const { context, reply, finish, chunks, requests } = await delayedGreeting();
    reply('hey');
    finish([{ word: 'hey', start: .06, end: .35 }, { word, start: .35, end }]);
    context.stopRecording();
    assert.equal(chunks.reduce((length, chunk) => length + chunk.length, 0), 30 * 1024 - 5600, word);
    assert.equal(chunks[0][0], 6 / 64);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].rough, '', word);
    assert.equal(requests[0].wakeNegation, false);
  }
});

test('a delayed worker preserves the whole normal wake buffer for an early verb', async () => {
  const { context, reply, finish, chunks } = await delayedGreeting();
  reply('hey play');
  finish([{ word: 'hey', start: .01, end: .12 }, { word: 'play', start: .12, end: .4 },
    { word: 'spotify', start: .4, end: .75 }]);
  let index = 1920;
  for (const chunk of chunks) {
    for (const sample of chunk) assert.equal(sample, (1 + Math.floor(index++ / 1024)) / 64);
  }
  assert.equal(index, 30 * 1024);
  context.cancelRecording();
});

test('a stalled or failed timing request releases a stopped capture exactly once and ignores late audio', async () => {
  for (const reason of ['timeout', 'error', 'muted', 'dropped']) {
    const { context, state, send, reply, nodes, finish, chunks, recognizers, requests } = await delayedGreeting();
    let timeout;
    context.setTimeout = (fn, ms) => { if (ms === 1500) timeout = fn; return 1; };
    context.clearTimeout = () => {};
    reply('hey');
    context.stopRecording();
    send(31);
    if (reason === 'muted') context.isMicMuted = true;
    if (reason === 'dropped') nodes[0].port.onmessage({ data: { gap: true } });
    if (reason === 'error') recognizers[0].handlers.error();
    else timeout();
    assert.equal(context.isRecording, false, reason);
    finish();
    timeout();
    const submitted = reason === 'error' || reason === 'timeout';
    assert.equal(state.starts, submitted ? 1 : 0, reason);
    assert.equal(requests.length, submitted ? 1 : 0, reason);
    assert.equal(chunks.length, submitted ? 18 : 0, reason);
    if (submitted) assert.equal(chunks.at(-1).at(-1), 30 / 64);
  }
});

test('a missing, malformed or revised greeting never extends a recording into ambient sound', async () => {
  for (const result of [[], [{ word: 'other', start: .1, end: .21 }], [{ word: 'hey', start: .1, end: .05 }],
    [{ word: 'hey', start: .1, end: NaN }], [{ word: 'hey', start: .1, end: 45 }]]) {
    const { context, state, reply, finish, chunks, requests } = await delayedGreeting();
    reply('hey');
    context.stopRecording();
    finish(result);
    assert.equal(state.starts, 1);
    assert.deepEqual(chunks.map(c => c[0]), Array.from({ length: 18 }, (_, i) => (i + 13) / 64));
    assert.equal(requests.length, 1);
    assert.ok(!requests[0].wakeNegation);
  }
});

test('only a matched hands-free dictation passes its listener and only the post-wake recording', async () => {
  for (const kind of ['matched', 'manual', 'no boundary', 'custom', 'negative', 'command']) {
    const { context: c, reply, recognizers, finish } = await delayedGreeting(kind === 'command' ? 'offline' : 'offline-general');
    let lease;
    const samples = [];
    c.window.OlangaOfflineSpeech.startCapture = options => {
      lease = options.dictationWake;
      return { push: chunk => samples.push(chunk), cancel() {} };
    };
    if (kind === 'manual') c.startRecording({ pushToTalk: true });
    else if (kind === 'no boundary') c.handleVoskResult('hey', false);
    else if (kind === 'custom') { c.PRESET_WAKE_WORDS = ['hello there']; reply('hello there'); }
    else if (kind === 'negative') reply("hey don't");
    else { reply('hey'); if (kind === 'command') finish(); }
    if (kind === 'matched') {
      assert.equal(lease, recognizers[0]);
      assert.equal(samples.length, 18);
      for (let i = 0; i < samples.length; i++) assert.ok(samples[i].every(v => v === (i + 13) / 64));
    } else assert.equal(lease ?? null, null, kind);
    c.cancelRecording();
  }
});

test('wake timestamps stay out of cloud and dictation recordings and cannot revive cancelled audio', async () => {
  for (const reason of ['cloud', 'offline-general', 'cancel', 'switch', 'throw']) {
    const mode = ['cloud', 'offline-general'].includes(reason) ? reason : 'offline';
    const { context, state, reply, finish, chunks, recognizers, requests } = await delayedGreeting(mode);
    if (reason === 'throw') recognizers[0].retrieveFinalResult = () => { throw Error('decoder stopped'); };
    reply('hey');
    if (reason === 'cancel') context.cancelRecording();
    if (reason === 'switch') state.mode = 'cloud';
    finish();
    if (mode !== 'offline') assert.equal(state.timing, 0);
    if (reason === 'switch' || reason === 'cancel') {
      assert.equal(context.isRecording, false, reason);
      assert.equal(state.starts, 0, reason);
      assert.equal(requests.length, 0, reason);
    } else {
      assert.equal(context.pcmChunks[0][0], 13 / 64, reason);
      if (chunks.length) assert.equal(chunks[0][0], 13 / 64, reason);
      context.cancelRecording();
    }
  }
});

test('a partial without a packet boundary cannot reuse ambient samples', async () => {
  const { context, feed } = await wakeFixture();
  feed(1024, -0.25); feed(1024, 0.75);
  context.handleVoskResult('hey olanga', false);
  assert.equal(context.isRecording, true);
  assert.equal(context.pcmChunks.length, 0);
});

// A quiet tail at the end of an on-device request must not keep scheduling
// the idle listener ahead of the command that is still being transcribed.
async function finishingCommand({ mode = 'offline', tail = 'quiet', busy = true, packets = 8 } = {}) {
  const fixture = await wakeFixture();
  const { context, nodes, feed } = fixture;
  let seed = 0x1a318;
  const quiet = () => Float32Array.from({ length: 1024 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 2147483648 - 1) * .0008;
  });
  const submit = samples => nodes[0].port.onmessage({ data: { samples } });
  const commands = [];
  context.bargeInEnabled = true;
  context.window.OlangaWorkspace = { speechInput: () => mode };
  context.window.OlangaOfflineSpeech = {
    getStatus: () => ({ busy }),
    startCapture: () => {
      const parts = [];
      commands.push(parts);
      return { push: chunk => parts.push(chunk), cancel() {} };
    }
  };
  context.currentState = 'listening';
  context.startRecording({ pushToTalk: true });
  feed(1024, .1);
  feed(1024, .1);
  for (let i = 0; i < packets; i++) {
    const a = Array.isArray(tail) ? tail[i] : quiet();
    if (tail === 'spike' && i === 4) a[400] = .03;
    if (tail === 'tone') a.forEach((_, j) => { a[j] = .0006 * Math.sin(j * .1); });
    if (tail === 'louder') a.forEach((v, j) => { a[j] = v * 4; });
    if (tail === 'rise' && i === 3) a.forEach((v, j) => { a[j] = v * 1.4; });
    submit(a);
  }
  context.stopRecording();
  assert.equal(context.currentState, 'thinking');
  return { ...fixture, quiet, submit, commands };
}

test('a measured dictation pause defers steady noise but sends the entire start of an interruption', async () => {
  for (const loud of [true, false]) {
    const { context: c, nodes, recognizers, reply, feed } = await wakeFixture();
    const submit = samples => nodes[0].port.onmessage({ data: { samples } });
    const fan = motorNoise(1024 * 100).map(x => x * 8);
    let seed = 104;
    const packet = i => loud ? fan.slice(i * 1024, (i + 1) * 1024) : Float32Array.from({ length: 1024 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 2147483648 - 1) * .0008;
    });
    let busy = false;
    c.bargeInEnabled = true;
    c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
    c.window.OlangaOfflineSpeech = {
      getStatus: () => ({ busy }),
      startCapture() { busy = true; return { push() {}, cancel() {} }; }
    };
    for (let i = 0; i < 48; i++) {
      const before = recognizers[0].sent.length;
      submit(packet(i));
      if (recognizers[0].sent.length > before) reply('');
    }
    c.currentState = 'listening';
    c.startRecording();
    feed(1024, .09);
    for (let i = 48; i < 72; i++) submit(packet(i));
    assert.equal(c.currentState, 'thinking');
    const held = Array.from({ length: 6 }, (_, i) => packet(72 + i));
    held.forEach(submit);
    assert.equal(recognizers.length, 1);
    const start = packet(78).fill(.07);
    submit(start);
    assert.equal(recognizers.length, 2);
    const listener = recognizers[1], expected = new Float32Array(7 * 1024);
    [...held, start].forEach((samples, i) => expected.set(samples, i * 1024));
    let next = 0;
    for (const audio of listener.sent) {
      assert.deepEqual(audio, expected.subarray(next, next + audio.length));
      next += audio.length;
      listener.handlers.partialresult({ result: { partial: '' } });
    }
    assert.equal(next, expected.length);
  }
});

async function finishingFanDictation({ decoded = 8192, manual = false, mode = 'offline-general', gain = 1.15, change } = {}) {
  const f = await wakeFixture();
  const { context: c, nodes, feed } = f;
  const state = { busy: true };
  const fan = motorNoise(24 * 1024, 90).map(x => x * gain);
  const packet = i => fan.slice(i * 1024, (i + 1) * 1024);
  const submit = samples => nodes[0].port.onmessage({ data: { samples } });
  c.bargeInEnabled = true;
  c.window.OlangaWorkspace = { speechInput: () => mode };
  c.window.OlangaOfflineSpeech = {
    getStatus: () => state,
    startCapture: () => ({ push() {}, cancel() {}, decodedSamples: decoded })
  };
  c.currentState = 'listening';
  c.startRecording({ pushToTalk: true });
  for (let i = 0; i < 16; i++) feed(1024, .1);
  for (let i = 0; i < 8; i++) {
    const part = packet(i);
    change?.(part, i);
    submit(part);
  }
  if (manual) c.stopRecording();
  else c.stopRecording({ stop: true });
  assert.equal(c.currentState, 'thinking');
  return { ...f, submit, packet, state };
}

test('a lagging dictation can finish ahead of steady fan noise without losing an interruption', async () => {
  for (const kind of ['start', 'soft', 'tone', 'step', 'ceiling', 'decoder', 'limit']) {
    const { recognizers, submit, packet, state } = await finishingFanDictation();
    const count = kind === 'limit' ? 10 : 5;
    const held = Array.from({ length: count }, (_, i) => packet(8 + i));
    held.forEach(submit);
    assert.equal(recognizers.length, 1, kind);
    const next = packet(8 + count);
    if (kind === 'start') next[51] = .017;
    // Slightly over .004 RMS while still within 15% of the room power.
    if (kind === 'ceiling') next.forEach((x, i) => { next[i] = x * 1.108; });
    if (kind === 'soft') {
      for (let i = 192; i < 704; i++) next[i] += .006 * Math.sin(i * Math.PI / 20);
    }
    if (kind === 'tone') next.forEach((_, i) => { next[i] = .00545 * Math.sin(i * Math.PI / 5); });
    if (kind === 'step') next.forEach((x, i) => { next[i] = x * 1.3; });
    if (kind === 'decoder') state.busy = false;
    submit(next);
    assert.equal(recognizers.length, 2, kind);
    const listener = recognizers[1];
    const expected = new Float32Array((held.length + 1) * 1024);
    [...held, next].forEach((s, i) => expected.set(s, i * 1024));
    let at = 0;
    for (const samples of listener.sent) {
      assert.ok(samples.length <= 2048);
      assert.deepEqual(samples, expected.subarray(at, at + samples.length));
      at += samples.length;
      listener.handlers.partialresult({ result: { partial: '' } });
    }
    assert.equal(at, expected.length, kind);
  }
});

test('manual stops, smaller backlogs and changing sounds never enable the delayed fan check', async () => {
  const tone = a => a.forEach((_, j) => { a[j] = .00545 * Math.sin(j * Math.PI / 5); });
  const controls = [
    { mode: 'offline' }, { manual: true }, { gain: 1.5 }, { decoded: 12288 }, { decoded: -4096 }, { decoded: NaN },
    { decoded: 8191 }, { decoded: 32768 }, { change: tone },
    { change(a, i) { if (i === 2) a[8] = -.017; } },
    { change(a, i) { if (i >= 4) a.forEach((x, j) => { a[j] = x * 1.4; }); } }
  ];
  for (const opts of controls) {
    const { recognizers, submit, packet } = await finishingFanDictation(opts);
    const reason = opts.change === tone ? 'tone' : JSON.stringify(opts);
    const first = packet(8);
    submit(first);
    assert.deepEqual(recognizers[1]?.sent, [first], reason);
  }
});

test('quiet input does not queue a new wake worker ahead of a finishing command', async () => {
  const { context, recognizers, quiet, submit, commands } = await finishingCommand();
  const floor = Array.from({ length: 6 }, quiet);
  floor.forEach(submit);
  assert.equal(recognizers.length, 1);
  const start = quiet();
  start[25] += .008; // A soft consonant, below the normal recording threshold.
  submit(start);
  assert.equal(recognizers.length, 2, 'dispatch on the first changed packet');
  const listener = recognizers[1];
  assert.equal(listener.sent.length, 1);
  const expected = new Float32Array(7 * 1024);
  for (const [i, chunk] of [...floor, start].entries()) expected.set(chunk, 1024 * i);
  const reply = partial => listener.handlers.partialresult({ result: { partial } });
  let sent = 0;
  for (let i = 0; sent < expected.length; ++i) {
    const packet = listener.sent[i];
    assert.ok(packet && packet.length <= 2048, 'drain one bounded packet per reply');
    assert.deepEqual(packet, expected.subarray(sent, sent + packet.length));
    sent += packet.length;
    if (sent < expected.length) reply('');
  }
  assert.equal(sent, expected.length);
  const followUp = quiet().fill(.25);
  submit(followUp);
  reply('hey olanga');
  assert.equal(context.currentState, 'listening');
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[1], [followUp]);
  context.cancelRecording();
});

test('steady ventilation can wait for the command, but the first change releases every packet in order', async () => {
  const motor = motorNoise(15 * 1024, 90);
  const parts = Array.from({ length: 15 }, (_, i) => motor.slice(i * 1024, (i + 1) * 1024));
  for (const type of ['start', 'stop', 'tone', 'volume']) {
    const { recognizers, submit } = await finishingCommand({ tail: parts.slice(0, 8) });
    const buffered = parts.slice(8, 14);
    buffered.forEach(submit);
    assert.equal(recognizers.length, 1);
    const next = parts[14].slice();
    if (type === 'start') next[32] = .017;
    if (type === 'stop') next.fill(0);
    if (type === 'tone') next.forEach((_, i) => { next[i] = Math.sin(i * .12) * .0046; });
    if (type === 'volume') next.forEach((x, i) => { next[i] = x * 1.2; });
    submit(next);
    assert.equal(recognizers.length, 2, type);
    const listener = recognizers[1];
    const expected = new Float32Array(7 * 1024);
    [...buffered, next].forEach((part, i) => expected.set(part, i * 1024));
    let at = 0;
    for (const block of listener.sent) {
      assert.deepEqual(block, expected.subarray(at, at + block.length));
      at += block.length;
      listener.handlers.partialresult({ result: { partial: '' } });
    }
    assert.equal(at, expected.length, type);
  }
});

test('a continuous low signal begins decoding before the wake ring can overwrite even one sample', async () => {
  const { recognizers, quiet, submit } = await finishingCommand();
  const input = Array.from({ length: 20 }, quiet);
  input.slice(0, 10).forEach(submit);
  assert.equal(recognizers.length, 1);
  submit(input[10]);
  const listener = recognizers[1];
  assert.equal(listener.sent.length, 1);
  input.slice(11).forEach(submit);
  const expected = new Float32Array(input.length * 1024);
  input.forEach((chunk, index) => expected.set(chunk, index * 1024));
  let at = 0;
  for (let i = 0; at < expected.length; i++) {
    const chunk = listener.sent[i];
    assert.ok(chunk && chunk.length <= 2048);
    assert.deepEqual(chunk, expected.subarray(at, at + chunk.length));
    at += chunk.length;
    listener.handlers.partialresult({ result: { partial: '' } });
  }
  assert.equal(at, expected.length);
});

test('manual dictation and unconfirmed noise never defer an interruption', async () => {
  for (const options of [{ mode: 'offline-general' }, { busy: false }, { packets: 7 },
    { tail: 'louder' }, { tail: 'spike' }, { tail: 'rise' }, { tail: 'tone' }]) {
    const { recognizers, quiet, submit } = await finishingCommand(options);
    const next = quiet();
    submit(next);
    assert.deepEqual(recognizers[1]?.sent, [next], JSON.stringify(options));
  }
});

test('a quiet interruption buffer cannot carry earlier audio across playback or a change of state', async () => {
  for (const state of ['speaking', 'acknowledgment', 'idle', 'disabled', 'reset']) {
    const { context, recognizers, quiet, submit } = await finishingCommand();
    for (let i = 0; i < 8; i++) submit(quiet());
    assert.equal(recognizers.length, 1);
    if (state === 'acknowledgment') context.cancelAssistantAcknowledgement = () => {};
    else if (state === 'reset') context.resetMicrophoneRecognition({ deferWake: true });
    else if (state === 'disabled') context.bargeInEnabled = false;
    else context.currentState = state;
    const next = quiet().fill(.15);
    submit(next);
    if (state === 'disabled') {
      assert.equal(recognizers.length, 1);
      context.bargeInEnabled = true;
      submit(next);
    }
    assert.deepEqual(recognizers[1]?.sent, [next], state);
  }
});

test('interruptions share the offline worker one packet at a time and drain in order', async () => {
  const { context, feed, recognizers, reply } = await wakeFixture();
  let busy = true;
  context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy }) };
  context.bargeInEnabled = true;
  context.currentState = 'thinking';
  const worker = recognizers[0];
  for (let i = 0; i < 48; i++) feed(1024, (i + 1) / 64);
  assert.equal(worker.sent.length, 1, 'the command worker has at most one interruption packet ahead');
  busy = false;
  context.currentState = 'speaking';
  for (let i = 0; i < worker.sent.length; i++) {
    assert.ok(i < 48);
    reply('');
    assert.ok(worker.sent.length <= i + 2);
  }
  let offset = 0;
  for (const chunk of worker.sent) {
    assert.ok(chunk.length <= 2048);
    for (const sample of chunk) assert.equal(sample, (Math.floor(offset++ / 1024) + 1) / 64);
  }
  assert.equal(offset, 48 * 1024);
  assert.equal(context.isRecording, false);
  feed(1024, 0.5);
  reply('hey olanga');
  assert.equal(context.isRecording, true);
  assert.equal(context.pcmChunks.length, 0, 'previous reply audio stays out of the new recording');
  context.cancelRecording();
});

test('a delayed wake during local thinking keeps the follow-up once, starting after the confirmed packet', async () => {
  const { context, feed, reply, recognizers } = await wakeFixture();
  const received = [];
  context.bargeInEnabled = true;
  context.currentState = 'thinking';
  context.window.OlangaWorkspace = { speechInput: () => 'offline' };
  context.window.OlangaOfflineSpeech = {
    getStatus: () => ({ busy: true }),
    startCapture: () => ({ push: packet => received.push(packet), cancel() {} })
  };
  feed(1024, 0.125);
  feed(1024, 0.25);
  feed(1024, 0.5);
  feed(1024, 0.625);
  assert.equal(recognizers[0].sent.length, 1);
  reply('hey olanga');
  assert.equal(context.isRecording, true);
  assert.equal(context.pcmChunks.length, 3);
  feed(1024, 0.75);
  reply('hey olanga'); // A late event from the retired recognizer.
  assert.deepEqual(received.map(packet => packet[0]), [0.25, 0.5, 0.625, 0.75]);
  assert.ok(received.every(packet => packet.length === 1024 && packet.every(v => v === packet[0])));
  context.cancelRecording();
});

async function pendingInterruption(mode = 'offline') {
  const f = await wakeFixture();
  const { context } = f;
  const packets = [];
  context.bargeInEnabled = true;
  context.currentState = 'thinking';
  context.window.OlangaWorkspace = { speechInput: () => mode };
  context.window.OlangaOfflineSpeech = {
    getStatus: () => ({ busy: true }),
    startCapture: () => ({ push: packet => packets.push(packet), cancel() {} })
  };
  return { ...f, packets };
}

test('an edited review ignores an in-flight wake and pauses interruption work until edits are resolved', async () => {
  for (const busy of [true, false]) {
    const { context, recognizers, feed, reply } = await pendingInterruption('offline-general');
    context.window.OlangaOfflineSpeech.getStatus = () => ({ busy });
    let edited = false, interrupted = 0;
    context.window.hasTranscriptEdits = () => edited;
    context.interruptAssistantForFollowUp = () => { interrupted++; };
    feed(1024, .125);
    const first = recognizers[0];
    assert.equal(first.sent.length, 1);
    edited = true;
    reply('hey olanga');
    context.handleBargeIn('hey olanga', 1024, false);
    assert.equal(interrupted, 0);
    assert.equal(context.currentState, 'thinking');
    assert.equal(context.isRecording, false);
    for (let i = 0; i < 64; i++) feed(1024, .25);
    assert.equal(recognizers.reduce((count, listener) => count + listener.sent.length, 0), 1);
    edited = false;
    feed(1024, .5);
    reply('hey olanga');
    assert.equal(interrupted, 0, 'old worker replies cannot take over after restoring the text');
    const next = recognizers.at(-1);
    assert.notEqual(next, first);
    assert.equal(next.sent.length, 1);
    assert.ok(next.sent[0].every(x => x === .5));
    next.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(interrupted, 1);
    assert.equal(context.isRecording, true);
    context.cancelRecording();
  }
});

test('a wake reply queued before a quick edit cannot interrupt the submitted text', async () => {
  for (const busy of [true, false]) {
    const { context, recognizers, feed, reply } = await pendingInterruption('offline-general');
    context.window.OlangaOfflineSpeech.getStatus = () => ({ busy });
    let edited = false, interrupted = 0;
    context.window.hasTranscriptEdits = () => edited;
    context.interruptAssistantForFollowUp = () => { interrupted++; };
    feed(1024, .125);
    assert.equal(recognizers[0].sent.length, 1);
    edited = true;
    context.window.OlangaAudioInput.discardReviewAudio?.();
    // The user sends the edit before either an audio packet or a reply.
    edited = false;
    reply('hey olanga');
    assert.equal(interrupted, 0);
    assert.equal(context.currentState, 'thinking');
    assert.equal(context.isRecording, false);
    assert.equal(recognizers.length, 1, 'no eager replacement decoder');
    feed(1024, .25);
    assert.equal(recognizers.length, 2);
    assert.ok(recognizers[1].sent[0].every(x => x === .25));
    recognizers[1].handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(interrupted, 1);
    assert.equal(context.isRecording, true);
    context.cancelRecording();
  }
});

test('push-to-talk brings unsent edits back into view without replacing them', async () => {
  const { context, calls } = await pendingInterruption('offline-general');
  let edited = true, interrupted = 0, expanded = 0;
  context.window.hasTranscriptEdits = () => edited;
  context.interruptAssistantForFollowUp = () => { interrupted++; };
  context.window.electronAPI = { expandWindow() { expanded++; } };
  context.handlePushToTalk();
  assert.equal(interrupted, 0);
  assert.equal(expanded, 1);
  assert.equal(context.currentState, 'thinking');
  assert.equal(context.isRecording, false);
  assert.deepEqual(calls.errors, []);
  edited = false;
  context.handlePushToTalk();
  assert.equal(interrupted, 1);
  assert.equal(context.isRecording, true);
  context.cancelRecording();
});

test('a restarting local interruption uses only available digital silence, once', async () => {
  for (const condition of ['silent', 'short', 'cloud', 'offline-general', 'speaking', 'acknowledgment', 'reset']) {
    const { context, recognizers, feed } = await pendingInterruption(
      ['cloud', 'offline-general'].includes(condition) ? condition : undefined);
    context.resetMicrophoneRecognition({ deferWake: true });
    if (condition === 'acknowledgment') context.cancelAssistantAcknowledgement = () => {};
    feed(condition === 'short' ? 128 : 1024, 0);
    if (condition === 'speaking') context.currentState = 'speaking';
    if (condition === 'reset') context.resetMicrophoneRecognition({ deferWake: true });
    feed(1024, .25);
    const listener = recognizers.at(-1);
    const first = listener.sent[0];
    const lead = condition === 'silent' ? 768 : 0;
    assert.equal(first.length, 1024 + lead, condition);
    assert.ok(first.subarray(0, lead).every(x => x === 0));
    assert.ok(first.subarray(lead).every(x => x === .25));
    listener.handlers.partialresult({ result: { partial: '' } });
    feed(1024, .125);
    assert.deepEqual(listener.sent[1], new Float32Array(1024).fill(.125));
  }
});

test('a rushed interruption can keep an early verb without replaying preceding audio twice', async () => {
  for (const [name, repeat] of [['hey langa', false], ['hey all anger', false], ['hey or lanka', true]]) {
    const { context, feed, reply, packets } = await pendingInterruption();
    feed(1024, .625); reply('');
    for (const value of [.25, 0, .125]) { feed(1024, value); reply(''); }
    feed(1024, .1875);
    for (let i = 1; i <= 6; i++) feed(1024, i / 16);
    reply('hey');
    reply(name);
    if (repeat) {
      assert.equal(context.isRecording, false);
      reply(name);
    }
    assert.equal(context.isRecording, true, name);
    feed(1024, .5);
    assert.deepEqual(packets.map(chunk => chunk[0]), [.25, 0, .125, .1875, 1/16, 2/16, 3/16, 4/16, 5/16, 6/16, .5]);
    assert.ok(packets.every(chunk => chunk.length === 1024 && chunk.every(x => x === chunk[0])));
    context.cancelRecording();
  }
});

async function rushedRefusal({ name = 'hey or lanka', after = name + " don't", quiet = true,
  middle = name, mode = 'offline', cancel, custom = [], late = false, expired = false, speaking = false, repeated = true } = {}) {
  const f = await pendingInterruption(mode);
  const { context: c, nodes, feed, reply } = f;
  const requests = [];
  let cancelled = 0, warmed = 0;
  c.getCustomWakePhrases = () => custom;
  c.interruptAssistantForFollowUp = () => { cancelled++; cancel?.(c); };
  c.processAudioBlobWithGemini = (_, meta) => requests.push(meta);
  c.warmProviderConnection = () => warmed++;
  // One quieter 16 ms slice is not enough for the ordinary replay path.
  // The two slices together form a 32 ms break before the rushed refusal.
  feed(1024, .625); reply('');
  feed(1024, .25); reply('');
  const packet = new Float32Array(1024).fill(.15);
  if (quiet) { packet.fill(.07, 0, 256); packet.fill(.035, 256, 512); }
  nodes[0].port.onmessage({ data: { samples: packet } }); reply('');
  feed(1024, .1875); reply('');
  feed(1024, .125);
  for (let i = 0; i < (expired ? 16 : 7); i++) feed(1024, .125);
  reply('hey');
  reply(name);
  if (repeated) reply(middle);
  if (late) for (let i = 0; i < 5; i++) { feed(2048, .125); reply(name); }
  if (speaking) c.currentState = 'speaking';
  assert.equal(cancelled, 0, 'a weak name alone cannot cancel the turn');
  reply(after);
  return { ...f, cancelled, warmed, requests };
}

test('a stable rushed local refusal keeps the early word and requires negative transcription', async () => {
  for (const name of ['hey lanka', 'hey or lanka']) {
    for (const suffix of ["don't", "don't raise", "don 't", 'don t', 'don’t play', 'do not play', 'never open']) {
      const { context: c, packets, requests, cancelled, warmed } =
        await rushedRefusal({ name, after: name + ' ' + suffix });
      assert.equal(cancelled, 1, name);
      assert.equal(warmed, 0);
      assert.equal(c.isRecording, true);
      assert.equal(packets[0][0], .25);
      assert.equal(packets.reduce((n, row) => n + row.length, 0), 11 * 1024);
      c.stopRecording();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].wakeNegation, true);
      assert.equal(requests[0].inputMode, 'offline');
      assert.equal(requests[0].rough, '');
    }
  }
});

test('a rushed refusal cannot widen positive, uncertain or non-local interruption matching', async () => {
  for (const variant of [
    { quiet: false }, { middle: 'hey lanka' }, { middle: '' }, { repeated: false }, { late: true }, { expired: true },
    { after: 'hey or lanka play' }, { after: 'hey or lanka notes' }, { after: 'hey or lanka longer' },
    { after: 'hey or lanka' }, { after: "hey lanka don't" }, { name: 'hey linda' }, { name: 'hey language' },
    { name: 'hey lanka', after: 'hey langa' }, { name: 'hey lanka', after: 'hey all anger' },
    { after: 'hey or langa' }, { name: 'hey lanka', middle: 'hey langa' },
    { mode: 'cloud' }, { mode: 'offline-general' }, { speaking: true }
  ]) {
    const { cancelled, warmed, context: c, packets } = await rushedRefusal(variant);
    assert.equal(cancelled, 0, JSON.stringify(variant));
    assert.equal(c.isRecording, false);
    assert.equal(warmed, 0);
    assert.equal(packets.length, 0);
  }
});

test('a later exact or custom wake cannot remove the refusal after an interrupted name', async () => {
  for (const name of ['hey or lanka', 'hey lanka']) {
    for (const after of ["don't hey olanga", 'do not open chrome', 'never hey olanga', 'don t open chrome']) {
      for (const change of [true, false]) {
        const cancel = c => { if (change) c.window.OlangaWorkspace.speechInput = () => 'cloud'; };
        const { context: c, cancelled, requests, warmed, calls } =
          await rushedRefusal({ name, after: name + ' ' + after, custom: ['open chrome'], cancel });
        assert.equal(cancelled, 1);
        assert.equal(c.isRecording, false);
        assert.equal(warmed, 0);
        assert.equal(requests.length, 0);
        assert.match(calls.errors[0], /repeat/i);
      }
    }
  }
});

test('a revised interruption cannot lose an earlier refusal when the name becomes clearer', async () => {
  for (const mode of ['offline', 'offline-general', 'cloud']) {
    for (const correction of ['hey olanga', 'open chrome']) {
      for (const final of [false, true]) {
        const { context: c, calls, packets, requests, feed, reply, recognizers, cancelled } =
          await rushedRefusal({ quiet: false, mode, custom: ['open chrome'] });
        assert.equal(cancelled, 0);
        let warmed = 0, interrupted = 0;
        c.warmProviderConnection = () => warmed++;
        c.interruptAssistantForFollowUp = () => interrupted++;
        feed(1024, .25);
        if (final) recognizers[0].handlers.result({ result: { text: correction } });
        else reply(correction);
        assert.equal(interrupted, 1);
        assert.equal(c.isRecording, false, mode + ' ' + correction);
        assert.equal(warmed, 0);
        assert.equal(packets.length + requests.length, 0);
        assert.match(calls.errors[0], /repeat/i);
      }
    }
  }
});

test('an empty partial cannot discard an interruption refusal before the final result', async () => {
  for (const phrase of ["hey langa don't", 'hey lanka do not', 'hey or langer never', 'hey all anger don t']) {
    const { context: c, calls, feed, reply } = await pendingInterruption('cloud');
    c.currentState = 'speaking';
    let warmed = 0;
    c.warmProviderConnection = () => warmed++;
    for (const partial of [phrase, '', 'hey', 'hey olanga']) {
      feed(1024, .1);
      reply(partial);
    }
    assert.equal(warmed, 0, phrase);
    assert.equal(c.isRecording, false, phrase);
    assert.match(calls.errors[0], /repeat/i);
  }
});

test('a previous sentence, unrelated name or retired recognizer cannot block the next interruption', async () => {
  for (const boundary of ['empty final', 'final', 'new listener', 'ordinary name', 'notes']) {
    const { context: c, calls, feed, reply, recognizers } = await pendingInterruption('cloud');
    let warmed = 0;
    c.warmProviderConnection = () => warmed++;
    feed(1024, .1);
    reply(boundary === 'ordinary name' ? "hey linda don't" : boundary === 'notes' ? 'hey lanka notes' : "hey lanka don't");
    assert.equal(c.isRecording, false);
    assert.deepEqual(calls.errors, []);
    if (boundary === 'empty final' || boundary === 'final') {
      feed(1024, .1);
      recognizers[0].handlers.result({ result: { text: boundary === 'final' ? "hey lanka don't" : '' } });
    }
    if (boundary === 'new listener') {
      c.resetMicrophoneRecognition();
      reply("hey lanka don't");
    }
    feed(1024, .1);
    recognizers.at(-1).handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(c.isRecording, true, boundary);
    assert.equal(warmed, 1);
    assert.deepEqual(calls.errors, []);
    c.cancelRecording();
  }
});

test('a change of speech input or lost audio during cancellation keeps a rushed refusal private', async () => {
  for (const cancel of [
    c => { c.window.OlangaWorkspace.speechInput = () => 'cloud'; },
    c => { c.window.OlangaWorkspace.speechInput = () => 'offline-general'; },
    c => { c.setState = state => {
      c.currentState = state;
      if (state === 'listening') c.window.OlangaWorkspace.speechInput = () => 'cloud';
    }; },
    c => c.resetMicrophoneRecognition()
  ]) {
    const { context: c, requests, cancelled, warmed, calls } = await rushedRefusal({ cancel });
    assert.equal(cancelled, 1);
    assert.equal(warmed, 0);
    assert.equal(c.isRecording, false);
    assert.equal(requests.length, 0);
    assert.match(calls.errors[0], /repeat/i);
  }
});

test('a withdrawn, changing, or unrelated name cannot cancel a request', async () => {
  for (const [words, gap] of [
    [['hey', '', 'hey langa'], true],
    [['hey', 'hey or langer', 'hey or lanka'], true],
    [['hey', 'hey or lanka', 'hey or langer'], true],
    [['hey', 'hey or lanka', '', 'hey or lanka'], true],
    [['hey', 'hey or lanka', 'hey or lanka'], false],
    [['hey', 'hey all', 'hey all anger'], true],
    [['hey or', 'hey all', 'hey all anger'], true],
    [['hey or', 'hey all', 'hey all of you'], false]
  ]) {
    const { context, feed, reply } = await pendingInterruption();
    for (const value of [.25, gap ? 0 : .25, .125]) { feed(1024, value); reply(''); }
    for (const word of words) { feed(1024, .1875); reply(word); }
    assert.equal(context.isRecording, false, JSON.stringify(words));
  }
});

test('a revised greeting keeps the first boundary only when the explicit name follows', async () => {
  const { context, feed, reply, packets } = await pendingInterruption();
  for (const [word, power] of [['hey', .25], ['hey or', .5], ['hey all', .125], ['hey all', .25], ['hey or langa', .75]]) {
    feed(1024, power);
    reply(word);
  }
  assert.equal(context.isRecording, true);
  assert.deepEqual(packets.map(chunk => chunk[0]), [.5, .125, .25, .75]);
  context.cancelRecording();
});

test('two local wake partials preserve the word before the full name result, including a negation', async () => {
  for (const [prefix, middle, complete] of [
    ['hey', 'hey the', 'hey langa'],
    ['hey or', 'hey or', 'hey all anger'],
    ['hey or', 'hey or', 'hey or langa'],
    ['hey or', 'hey or langer', 'hey or langer'],
    ['hey', 'hey', 'hey olanga']
  ]) {
    const { context, feed, reply } = await wakeFixture();
    context.bargeInEnabled = true;
    context.currentState = 'thinking';
    const packets = [];
    context.window.OlangaWorkspace = { speechInput: () => 'offline' };
    context.window.OlangaOfflineSpeech = {
      getStatus: () => ({ busy: true }),
      startCapture: () => ({ push: packet => packets.push(packet[0]), cancel() {} })
    };
    for (let i = 1; i <= 9; ++i) feed(1024, i / 16);
    reply(prefix);
    reply(middle);
    assert.equal(context.isRecording, false, prefix);
    reply(complete);
    assert.equal(context.isRecording, true, complete);
    feed(1024, 10 / 16);
    assert.deepEqual(packets, [2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => n / 16), complete);
    context.cancelRecording();
  }
});

test('an interruption that already contains a refusal stops the old turn without submitting the tail', async () => {
  for (const state of ['thinking', 'speaking']) {
    for (const mode of ['cloud', 'offline-general', 'offline']) {
      for (const [phrase, final] of [
        ["hey olanga don't", false], ['hey olanga don’t play', false], ['hey olanga dont open', true],
        ["hello buddy don 't", true], ["hello buddy don' t", false],
        ['hello buddy do not', true], ['no way never', false], ['hey olanga no hey olanga', true]
      ]) {
        const { context: c, calls, recognizers, feed, reply } = await wakeFixture();
        c.currentState = state;
        c.bargeInEnabled = true;
        c.getCustomWakePhrases = () => ['hello buddy', 'no way'];
        c.normalizeWakePhrase = text => text.toLowerCase().replace(/[^\w\s']/g, ' ').replace(/\s+/g, ' ').trim();
        c.window.OlangaWorkspace = { speechInput: () => mode };
        c.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: true }) };
        let interrupts = 0, warmed = 0;
        c.interruptAssistantForFollowUp = () => interrupts++;
        c.warmProviderConnection = () => warmed++;
        c.followUpTimer = setTimeout(() => {}, 1000);
        for (let i = 0; i < 8; ++i) feed(1024, .12);
        if (final) recognizers[0].handlers.result({ result: { text: phrase } });
        else reply(phrase);
        const name = state + ' ' + mode + ' ' + phrase;
        assert.equal(interrupts, 1, name);
        assert.equal(c.followUpTimer, null, name);
        assert.equal(c.currentState, 'idle', name);
        assert.equal(c.isRecording, false, name);
        assert.equal(warmed, 0, name);
        assert.equal(recognizers.length, 2, name);
        assert.equal(calls.errors.length, 1, name);
        assert.match(calls.errors[0], /repeat/i);
        reply('hey olanga');
        assert.equal(c.isRecording, false, 'old recognizer cannot restart capture');
        assert.deepEqual(calls.records, []);
        feed(1024, .12);
        recognizers[1].handlers.partialresult({ result: { partial: 'hey olanga' } });
        assert.equal(c.isRecording, true, 'ready for a clean new instruction');
        c.cancelRecording();
      }
    }
  }
});

test('words before or within an explicit interruption phrase do not count as a refusal', async () => {
  for (const words of ['no way', 'no hey olanga', 'hey olanga no worries', 'hey olanga notepad', 'hey olanga notes']) {
    const { context: c, feed, reply, calls } = await wakeFixture();
    c.getCustomWakePhrases = () => ['no way', 'hey olanga no worries'];
    c.currentState = 'speaking';
    c.bargeInEnabled = true;
    c.window.OlangaWorkspace = { speechInput: () => 'cloud' };
    let warmed = 0;
    c.warmProviderConnection = () => warmed++;
    for (let i = 0; i < 8; i++) feed(1024, .1);
    reply(words);
    assert.equal(c.isRecording, true, words);
    assert.equal(warmed, 1);
    assert.deepEqual(calls.errors, []);
    c.cancelRecording();
  }
});

test('ambiguous preset phrases alone cannot interrupt replies, and explicit multi-word choices still can', async () => {
  for (const phrase of ['hey or longer', 'hey longer', 'hail longer', 'hey along the', 'hail along the', 'hey alonso']) {
    for (const custom of [false, true]) {
      const { context, feed, reply } = await wakeFixture();
      context.PRESET_WAKE_WORDS = ['hey', 'hey olanga', phrase];
      context.getCustomWakePhrases = () => custom ? [phrase] : [];
      context.bargeInEnabled = true;
      context.currentState = 'thinking';
      context.window.OlangaWorkspace = { speechInput: () => 'offline' };
      context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: true }) };
      for (let i = 0; i < 8; ++i) feed(1024, .1);
      reply('hey');
      reply(phrase);
      if (!custom) reply(phrase + ' road');
      assert.equal(context.isRecording, custom, phrase);
      assert.ok(context.getWakeVocabulary().idle.test(phrase));
      if (custom) context.cancelRecording();
    }
  }
});

test('an uncertain name must persist across two separate packets of the same silent pending request', async () => {
  for (const reason of ['no greeting', 'different word', 'new sentence', 'speaking', 'idle worker', 'late']) {
    const { context, feed, reply, recognizers } = await wakeFixture();
    context.bargeInEnabled = true;
    context.currentState = 'thinking';
    let busy = true;
    context.window.OlangaWorkspace = { speechInput: () => 'offline' };
    context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy }) };
    for (let i = 0; i < 24; ++i) feed(1024, .1);
    if (reason !== 'no greeting') reply('hey or');
    if (reason === 'late') for (let i = 0; i < 4; i++) reply('hey or');
    reply('hey or langer');
    assert.equal(context.isRecording, false, reason);
    if (reason === 'new sentence') recognizers[0].handlers.result({ result: { text: '' } });
    if (reason === 'different word') reply('hey or longer');
    if (reason === 'speaking') context.currentState = 'speaking';
    if (reason === 'idle worker') busy = false;
    reply('hey or langer');
    assert.equal(context.isRecording, false, reason);
  }
});

test('a phonetic interruption requires recent, continuous evidence from a silent local command', async () => {
  for (const reason of ['no prefix', 'old prefix', 'other words', 'other sentence', 'cloud', 'dictation', 'speech',
    'acknowledgment', 'disabled', 'idle worker', 'unrelated', 'suffix', 'embedded']) {
    const { context, feed, reply, recognizers } = await wakeFixture();
    let interruptions = 0;
    context.interruptAssistantForFollowUp = () => { interruptions++; };
    context.bargeInEnabled = true;
    context.currentState = 'thinking';
    context.window.OlangaWorkspace = { speechInput: () => reason === 'cloud' ? 'cloud' : reason === 'dictation' ? 'offline-general' : 'offline' };
    context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: reason !== 'idle worker' }) };
    for (let i = 0; i < 24; ++i) feed(1024, 0.125);
    if (reason !== 'no prefix') reply('hey');
    if (reason === 'old prefix') for (let n = 0; n < 8; n++) reply('hey');
    if (reason === 'other words') reply('hey everyone');
    if (reason === 'other sentence') recognizers[0].handlers.result({ result: { text: '' } });
    if (reason === 'speech') context.currentState = 'speaking';
    if (reason === 'acknowledgment') context.cancelAssistantAcknowledgement = () => {};
    if (reason === 'disabled') context.bargeInEnabled = false;
    const words = { unrelated: 'hey lana', suffix: 'hey langa play', embedded: 'someone said hey langa' };
    reply(words[reason] || 'hey langa');
    assert.equal(interruptions, 0, reason);
    assert.equal(context.isRecording, false, reason);
  }
});

test('playback, spoken acknowledgments and cloud input never inherit an interruption backlog', async () => {
  for (const reason of ['speaking', 'acknowledgment', 'cloud', 'switch to cloud']) {
    const { context, feed, reply } = await wakeFixture();
    context.bargeInEnabled = true;
    context.currentState = 'thinking';
    let mode = reason === 'cloud' ? 'cloud' : 'offline-general';
    context.window.OlangaWorkspace = { speechInput: () => mode };
    if (reason === 'switch to cloud') context.interruptAssistantForFollowUp = () => { mode = 'cloud'; };
    context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: true }) };
    feed(1024, 0.125);
    if (reason === 'speaking') context.currentState = 'speaking';
    if (reason === 'acknowledgment') context.cancelAssistantAcknowledgement = () => {};
    feed(1024, 0.25);
    context.currentState = 'thinking';
    context.cancelAssistantAcknowledgement = null;
    feed(1024, 0.5);
    reply('hey olanga');
    assert.equal(context.isRecording, true, reason);
    if (reason === 'switch to cloud') assert.equal(mode, 'cloud');
    assert.equal(context.pcmChunks.length, 0, reason);
    context.cancelRecording();
  }
});

test('idle wake cannot complete a partial heard during playback or a non-local request', async () => {
  for (const state of ['speaking', 'thinking']) for (const late of [false, true]) {
    const { context, feed, recognizers, reply } = await wakeFixture();
    context.bargeInEnabled = true;
    context.currentState = state;
    context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: false }) };
    feed(1024, 0.125);
    let renewed;
    if (late) recognizers[0].renewWake = () => (renewed = new context.voskModel.KaldiRecognizer());
    if (!late) reply('hey');
    context.currentState = 'idle';
    if (late) reply('hey olanga');
    feed(1024, 0.5);
    // A decoder can revise "hey" in the result for the next idle packet.
    reply('hey olanga');
    assert.equal(context.isRecording, false, state);
    const wake = recognizers.at(-1);
    if (late) assert.equal(wake, renewed);
    else assert.equal(recognizers[0].discarded, true);
    assert.notEqual(wake, recognizers[0]);
    assert.equal(wake.sent.length, 1);
    assert.ok(wake.sent[0].every(sample => sample === 0.5));
    feed(1024, 0.75);
    wake.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(context.isRecording, true);
    assert.equal(context.pcmChunks.length, 1);
    assert.ok(context.pcmChunks[0].every(sample => sample === 0.75));
    context.cancelRecording();
  }
});

test('an expired interruption does not start a second decoder over digital silence', async () => {
  for (const next of ['thinking', 'idle']) {
    const { context: c, feed, calls, recognizers, reply } = await wakeFixture();
    c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
    c.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: c.currentState === 'thinking' }) };
    c.bargeInEnabled = true;
    c.currentState = 'thinking';
    feed(1024, .09);
    for (let i = 0; i < 66; i++) feed(1024, 0);
    reply('hey olanga');
    const stale = recognizers[0];
    assert.equal(stale.discarded, true);
    assert.equal(recognizers.length, 1);
    for (let i = 0; i < 8; i++) feed(1024, 0);
    c.currentState = next;
    feed(1024, 0);
    assert.equal(recognizers.length, 1);
    feed(1024, .000001);
    assert.equal(recognizers.length, 2);
    const fresh = recognizers[1];
    assert.equal(fresh.sent.length, 1);
    assert.ok(fresh.sent[0].subarray(-1024).every(x => x === Math.fround(.000001)));
    assert.ok(fresh.sent[0].subarray(0, -1024).every(x => x === 0));
    stale.handlers.result({ result: { text: 'hey olanga' } });
    assert.equal(c.isRecording, false);
    assert.deepEqual(calls.errors, []);
    assert.deepEqual(calls.records, []);
  }
});

test('late interruption packets cannot become idle wake words or cross into the next command', async () => {
  for (const late of [false, true]) {
    const { context, feed, recognizers, reply } = await wakeFixture();
    context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: true }) };
    context.bargeInEnabled = true;
    context.currentState = 'thinking';
    feed(1024, 0.125);
    feed(1024, 0.25);
    context.currentState = 'idle';
    if (!late) reply('hey olanga');
    feed(1024, 0.5);
    if (late) reply('hey olanga');
    assert.equal(context.isRecording, false);
    assert.equal(recognizers[0].sent.length, 1);
    const wake = recognizers.at(-1);
    assert.notEqual(wake, recognizers[0]);
    assert.equal(wake.sent.length, 1);
    assert.ok(wake.sent[0].every(sample => sample === 0.5));
    feed(1024, 0.75);
    wake.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(context.isRecording, true);
    assert.equal(context.pcmChunks.length, 1);
    assert.ok(context.pcmChunks[0].every(sample => sample === 0.75));
    context.cancelRecording();
  }
});

async function trackedWakeAfterDictation(frames = 7 * 1024) {
  const fixture = await finishingCommand({ mode: 'offline-general' });
  const { context, recognizers, feed } = fixture;
  // Leave the last packet in flight as the previous request finishes.
  for (let start = 0; start < frames; start += 1024) {
    feed(Math.min(1024, frames - start), .125);
    if (start + 1024 < frames) recognizers[1].handlers.partialresult({ result: { partial: '' } });
  }
  const old = recognizers[1];
  assert.equal(old.sent.reduce((sum, chunk) => sum + chunk.length, 0), frames);
  context.window.OlangaOfflineSpeech.getStatus = () => ({ busy: false });
  return { ...fixture, old };
}

test('a fresh interruption listener can renew at 448 ms through two seconds without passing speech to idle', async () => {
  for (const order of ['reply first', 'audio first', 'drained', 'two seconds']) {
    const { context: c, old, feed, commands, calls } = await trackedWakeAfterDictation(order === 'two seconds' ? 32000 : 7 * 1024);
    let renewed;
    old.renewWake = () => (renewed = new c.voskModel.KaldiRecognizer());
    if (order === 'drained') old.handlers.partialresult({ result: { partial: 'hey' } });
    c.currentState = 'idle';
    if (order === 'reply first') old.handlers.partialresult({ result: { partial: 'hey olanga' } });
    feed(1024, .5);
    old.handlers.result({ result: { text: 'hey olanga' } });
    old.handlers.error();
    assert.ok(renewed, order);
    assert.equal(c.voskRecognizer, renewed);
    assert.equal(c.isRecording, false);
    assert.deepEqual(renewed.sent, [new Float32Array(1024).fill(.5)]);
    feed(1024, .75);
    renewed.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(c.isRecording, true);
    assert.deepEqual(commands[1], [new Float32Array(1024).fill(.75)]);
    assert.deepEqual(calls.errors, []);
    c.cancelRecording();
  }
});

test('an ineligible or failed interruption handoff leaves a clean working wake listener', async () => {
  for (const reason of ['short', 'long', 'disabled', 'overrun', 'probe', 'future', 'multiple', 'model', 'reset', 'failed']) {
    const frames = reason === 'short' ? 6 * 1024 : reason === 'long' ? 32 * 1024 : 7 * 1024;
    const { context: c, old, feed, commands } = await trackedWakeAfterDictation(frames);
    let attempts = 0;
    old.renewWake = () => { attempts++; throw new Error('Handoff unavailable'); };
    if (reason === 'disabled') c.bargeInEnabled = false;
    if (reason === 'overrun') for (let i = 0; i < 64; i++) feed(1024, .25);
    if (reason === 'probe') vm.runInContext('microphoneResources.wakeProbe = { frame: microphoneResources.frame }', c);
    if (reason === 'future') vm.runInContext('microphoneResources.packetEnds[0]++', c);
    if (reason === 'multiple') vm.runInContext('microphoneResources.packetEnds.push(microphoneResources.frame)', c);
    if (reason === 'model') c.voskModel = { ...c.voskModel };
    if (reason === 'reset') c.resetMicrophoneRecognition({ deferWake: true });
    c.currentState = 'idle';
    feed(1024, .5);
    old.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(attempts, Number(reason === 'failed'), reason);
    assert.equal(old.discarded, true, reason);
    assert.equal(c.isRecording, false, reason);
    assert.deepEqual(c.voskRecognizer.sent, [new Float32Array(1024).fill(.5)], reason);
    c.voskRecognizer.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(c.isRecording, true, reason);
    assert.deepEqual(commands[1], [], reason);
    c.cancelRecording();
  }
});

test('discard an overrun or disabled interruption without interrupting or submitting a partial request', async () => {
  for (const disable of [true, false]) {
    const { context, feed, recognizers, reply } = await wakeFixture();
    context.window.OlangaOfflineSpeech = { getStatus: () => ({ busy: true }) };
    context.bargeInEnabled = true;
    context.currentState = 'thinking';
    for (let i = 0; i < (disable ? 4 : 66); i++) feed(1024, 0.2);
    if (disable) context.bargeInEnabled = false;
    reply('hey olanga');
    assert.equal(context.isRecording, false);
    assert.equal(recognizers[0].sent.length, 1);
    context.bargeInEnabled = true;
    feed(1024, 0.3);
    const next = recognizers.at(-1);
    assert.notEqual(next, recognizers[0]);
    assert.equal(next.sent.length, 1);
    next.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(context.isRecording, true);
    context.cancelRecording();
  }
});

test('a stalled rough transcript cannot grow its queue, truncate the recording or wake the next turn', async () => {
  for (const cancel of [true, false]) {
    const { context, recognizers, feed, calls } = await wakeFixture();
    context.currentState = 'listening';
    context.startRecording();
    const old = recognizers.at(-1);
    for (let i = 0; i < 100; i++) feed(1024, 0.25);
    assert.equal(old.sent.length, 32);
    assert.equal(context.pcmChunks.length, 100);
    old.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(context.getLiveTranscript(), '');
    if (cancel) context.cancelRecording();
    else context.stopRecording();
    if (cancel) assert.equal(calls.records.length, 0);
    else assert.equal(calls.records[0].size, 44 + 1024 * 100 * 2);
    context.currentState = 'idle';
    old.handlers.result({ result: { text: 'hey olanga' } });
    feed(1024, 0);
    assert.equal(recognizers.at(-1), old, 'Digital silence needs no new decoder');
    feed(1024, 0.25);
    feed(1024, 0.25);
    const next = recognizers.at(-1);
    assert.notEqual(next, old);
    assert.equal(next.sent.length, 1, 'Single-packet wake backpressure must be restored');
    assert.equal(context.isRecording, false);
    next.handlers.partialresult({ result: { partial: 'hey olanga' } });
    assert.equal(context.isRecording, true);
    assert.equal(context.pcmChunks.length, 1);
    assert.deepEqual(calls.errors, []);
  }
});

test('a fully drained command recognizer cannot carry an unfinished phrase across a turn', async () => {
  const { context, recognizers, feed } = await wakeFixture();
  context.currentState = 'listening';
  context.startRecording();
  const old = recognizers.at(-1);
  feed(1024, 0.5);
  old.handlers.partialresult({ result: { partial: 'hey' } });
  assert.equal(context.getLiveTranscript(), 'hey');
  context.cancelRecording();
  context.currentState = 'idle';
  feed(1024, 0.25);
  old.handlers.partialresult({ result: { partial: 'hey olanga' } });
  assert.notEqual(recognizers.at(-1), old);
  assert.equal(context.isRecording, false);
});

test('quiet speech is rescued for local review only, including words that arrive late', async () => {
  for (const mode of ['offline', 'offline-general', 'cloud', 'no evidence', 'unknown']) {
    const { context, feed } = await wakeFixture();
    const events = [];
    const inputMode = mode === 'offline-general' || mode === 'cloud' ? mode : 'offline';
    context.window.OlangaWorkspace = { speechInput: () => inputMode };
    let transcript;
    context.window.OlangaOfflineSpeech = {
      startCapture(options) {
        transcript = options.onText;
        return { push() {}, cancel() {} };
      }
    };
    context.processAudioBlobWithGemini = (_blob, options) => events.push(options);
    context.currentState = 'listening';
    context.startRecording({ pushToTalk: true });
    feed(1024, 0);
    for (let i = 0; i < 8; i++) feed(1024, 0.005);
    for (let i = 0; i < 15; i++) feed(1024, 0);
    assert.equal(context.hasSpokenDuringRecording, false);
    if (mode === 'cloud') context.handleVoskResult('open chrome');
    else if (mode !== 'no evidence') transcript(mode === 'unknown' ? '[unk]' : 'open chrome', false);
    for (let i = 0; i < 64 && context.isRecording; i++) feed(1024, 0);
    assert.equal(context.isRecording, false, mode);
    if (mode.startsWith('offline')) {
      assert.equal(events.length, 1);
      assert.equal(events[0].inputMode, mode);
      assert.equal(events[0].rough, 'open chrome');
      assert.equal(events[0].needsReview, true);
    } else assert.equal(events.length, 0, mode);
  }
});

test('worklet capture ends a complete recording without an animation frame and retains the trailing audio', async () => {
  const f = fixture(); await f.context.initMicrophone(); assert.equal(f.calls.fallback, 0);
  f.context.currentState = 'listening'; f.context.startRecording();
  const feed = samples => f.nodes[0].port.onmessage({ data: { samples } });
  feed(new Float32Array(3200).fill(.1)); feed(new Float32Array(24000));
  assert.equal(f.calls.records.length, 1); assert.equal(f.calls.records[0].size, 44 + 27200 * 2);
  assert.equal(f.calls.acks, 2); assert.equal(f.context.currentState, 'thinking');
});

test('chunked WAV encoding matches contiguous PCM byte for byte without a merged float allocation', async () => {
  const f = fixture();
  const input = Float32Array.from([0, 1, -1, .25, -.25, 1.2, -1.2, NaN, Infinity, -Infinity, 1 / 32768]);
  const chunks = [input.subarray(0, 3), new Float32Array(0), input.subarray(3, 7), input.subarray(7)];
  for (const rate of [8000, 16000, 44100, 48000]) {
    const contiguous = new Uint8Array(await f.context.encodeWAV(input, rate).arrayBuffer());
    const chunked = new Uint8Array(await f.context.encodeWAVChunks(chunks, rate).arrayBuffer());
    assert.deepEqual(chunked, contiguous);
    const view = new DataView(chunked.buffer);
    assert.equal(view.getUint32(24, true), rate);
    assert.equal(view.getUint32(40, true), input.length * 2);
    const expected = [0, 32767, -32768, 8191, -8192, 32767, -32768, 0, 32767, -32768, 0];
    assert.deepEqual(expected.map((_, index) => view.getInt16(44 + index * 2, true)), expected);
  }
  const empty = await f.context.encodeWAVChunks([], 16000).arrayBuffer();
  assert.equal(empty.byteLength, 44);
});

test('native WAV submission is lazy, matches the fallback bytes and never wraps the samples in a Blob', async () => {
  const { context, nodes } = fixture();
  await context.initMicrophone();
  context.base64 = bytes => Buffer.from(bytes).toString('base64');
  vm.runInContext('Uint8Array.prototype.toBase64 = function() { return base64(this); };', context);
  const samples = [new Float32Array([1, -1, 1.2, -1.4, 0, .125]), new Float32Array(1001).fill(.2)];
  const reference = Buffer.from(await context.encodeWAVChunks(samples, 16000).arrayBuffer()).toString('base64');
  context.Blob = class { constructor() { throw Error('Unexpected Blob'); } };
  let submitted, writes = 0;
  const encode = context.encodeWAVBytes;
  context.encodeWAVBytes = (...args) => { writes++; return encode(...args); };
  context.processAudioBlobWithGemini = (blob, options) => { submitted = { blob, options }; };
  context.currentState = 'listening'; context.startRecording();
  for (const chunk of samples) nodes[0].port.onmessage({ data: { samples: chunk } });
  context.stopRecording();
  assert.equal(writes, 0);
  assert.equal(submitted.blob, null);
  assert.equal(submitted.options.inputMode, 'cloud');
  assert.equal(submitted.options.encodeBase64(), reference);
  assert.equal(writes, 1);
});

test('recording submission encodes the original owned packets without allocating a merged float recording', async () => {
  const f = fixture(); await f.context.initMicrophone();
  f.context.currentState = 'listening'; f.context.startRecording();
  f.nodes[0].port.onmessage({ data: { samples: new Float32Array(3200).fill(.1) } });
  f.nodes[0].port.onmessage({ data: { samples: new Float32Array(1000).fill(.2) } });
  const owned = vm.runInContext('pcmChunks.slice()', f.context);
  let encoded;
  const encode = f.context.encodeWAVChunks;
  f.context.encodeWAVChunks = (chunks, rate, length) => { encoded = { chunks, rate, length }; return encode(chunks, rate, length); };
  f.context.stopRecording();
  assert.equal(encoded.rate, 16000); assert.equal(encoded.length, 4200);
  assert.equal(encoded.chunks.length, 2);
  assert.equal(encoded.chunks[0], owned[0]); assert.equal(encoded.chunks[1], owned[1]);
  assert.equal(f.calls.records.length, 1); assert.equal(f.calls.records[0].size, 44 + 8400);
});
test('worklet startup and processor failures use the original capture path without submitting partial speech', async () => {
  const fallback = fixture({ workletFailure: true }); await fallback.context.initMicrophone(); assert.equal(fallback.calls.fallback, 1);
  const f = fixture(); await f.context.initMicrophone(); f.context.currentState = 'listening'; f.context.startRecording();
  f.nodes[0].port.onmessage({ data: { samples: new Float32Array(3200).fill(.1) } });
  f.nodes[0].onprocessorerror();
  assert.equal(f.calls.fallback, 1); assert.equal(f.calls.records.length, 0); assert.equal(f.context.isRecording, false);
});
test('capture gaps cancel instead of sending damaged audio and device recovery never unmutes', async () => {
  const f = fixture(); await f.context.initMicrophone(); f.context.currentState = 'listening'; f.context.startRecording();
  f.nodes[0].port.onmessage({ data: { gap: true } }); assert.equal(f.context.isRecording, false); assert.equal(f.calls.records.length, 0);
  f.context.isMicMuted = true; f.track.ended(); f.listeners.get('devicechange')(); await Promise.resolve();
  assert.equal(f.calls.requests, 1); assert.equal(f.context.isMicMuted, true);
  f.context.isMicMuted = false; f.listeners.get('devicechange')(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.requests, 2); assert.equal(f.context.currentState, 'idle');
});
function stalledCapture() {
  let Processor;
  const messages = [];
  const context = vm.createContext({
    Float32Array,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (message, transfer) => messages.push(structuredClone(message, { transfer })) };
      }
    },
    registerProcessor: (_name, ctor) => { Processor = ctor; }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/audio-capture-worklet.js'), 'utf8'), context);
  const processor = new Processor();
  return {
    messages,
    feed(value, size = 1024) { processor.process([[new Float32Array(size).fill(value)]]); },
    reply(data = 'ack') { processor.port.onmessage({ data }); }
  };
}

test('brief renderer stalls drain in order with at most eight microphone packets in flight', () => {
  const f = stalledCapture();
  for (let i = 0; i < 24; i++) f.feed(i);
  assert.equal(f.messages.length, 8);
  for (let i = 0; i < 16; i++) {
    f.reply();
    assert.equal(f.messages.length, 9 + i);
    if (i < 12) f.feed(24 + i);
  }
  for (let i = 0; i < 20; i++) f.reply();
  f.feed(36);
  assert.equal(f.messages.length, 37);
  for (const [i, message] of f.messages.entries()) {
    assert.equal(message.samples.length, 1024);
    assert.ok(message.samples.every(value => value === i));
  }
});

test('a playback flush drops every staged packet before acknowledging and discards the partial packet', () => {
  const f = stalledCapture();
  for (let i = 0; i < 24; i++) f.feed(i + 1);
  f.feed(25, 128);
  f.reply({ type: 'flush', id: 7 });
  for (let i = 0; i < 8; i++) f.reply();
  f.feed(26);
  assert.equal(f.messages.length, 10);
  assert.equal(f.messages[8].flushed, 7);
  assert.ok(f.messages[9].samples.every(value => value === 26));
});

test('a stall beyond the capture limit discards the entire unsent tail and reports one gap', () => {
  const f = stalledCapture();
  for (let i = 0; i < 25; i++) f.feed(i);
  for (let i = 0; i < 8; i++) f.reply();
  f.feed(25);
  f.feed(26);
  assert.equal(f.messages.length, 11);
  assert.equal(f.messages[8].gap, true);
  assert.equal(f.messages[9].samples[0], 25);
  assert.equal(f.messages[10].samples[0], 26);
});

test('worklet batches samples in order and bounds unacknowledged data', () => {
  let Processor; const messages = [];
  const context = vm.createContext({ Float32Array, AudioWorkletProcessor: class { constructor() { this.port = { postMessage: message => messages.push(message) }; } }, registerProcessor: (_name, ctor) => { Processor = ctor; } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/audio-capture-worklet.js'), 'utf8'), context);
  const processor = new Processor();
  for (let i = 0; i < 100; i++) processor.process([[new Float32Array(1024).fill(i)]]);
  assert.equal(messages.length, 8); assert.equal(messages[0].samples[0], 0); assert.equal(messages[7].samples[0], 7);
  processor.port.onmessage({ data: 'ack' }); processor.process([[new Float32Array(1024).fill(100)]]);
  assert.equal(messages[8].gap, true); assert.equal(messages[9].samples[0], 100);
});

test('worklet transfers each full packet once, reuses dropped storage, and clears queued speech on flush', () => {
  let Processor, allocations = 0, views = 0; const messages = [], transferred = [];
  class CountedFloat32Array extends Float32Array {
    constructor(...args) { super(...args); if (!(args[0] instanceof ArrayBuffer)) allocations++; }
    subarray(...args) { views++; return super.subarray(...args); }
  }
  const context = vm.createContext({ Float32Array: CountedFloat32Array, AudioWorkletProcessor: class {
    constructor() { this.port = { postMessage: (message, transfer = []) => {
      if (message.samples) { assert.equal(transfer.length, 1); assert.equal(transfer[0], message.samples.buffer); transferred.push(transfer[0]); }
      messages.push(structuredClone(message, { transfer }));
    } }; }
  }, registerProcessor: (_name, ctor) => { Processor = ctor; } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/audio-capture-worklet.js'), 'utf8'), context);
  const processor = new Processor(), quantum = new CountedFloat32Array(128).fill(.25), before = allocations;
  for (let index = 0; index < 64; index++) processor.process([[quantum]]);
  assert.equal(messages.length, 8); assert.equal(allocations - before, 8, 'Ordinary capture allocates no spare packets');
  for (let index = 0; index < 800; index++) processor.process([[quantum]]);
  assert.equal(messages.length, 8); assert.equal(allocations - before, 24, 'A sustained stall cannot keep allocating packets');
  assert.equal(views, 0, 'Complete render quanta create no subarray views');
  assert.ok(transferred.every(buffer => buffer.byteLength === 0), 'The sender no longer owns transferred buffers');
  assert.ok(messages.every(message => message.samples.length === 1024 && message.samples.every(value => value === .25)));
  processor.port.onmessage({ data: 'ack' });
  const varied = Float32Array.from({ length: 1100 }, (_, index) => index / 2000);
  processor.process([[varied]]);
  assert.equal(messages[8].gap, true);
  assert.deepEqual([...messages[9].samples], [...varied.subarray(0, 1024)]);
  assert.equal(processor.offset, 76);
  const owned = processor.buffer;
  processor.port.onmessage({ data: { type: 'flush', id: 4 } });
  assert.equal(processor.buffer, owned); assert.equal(processor.offset, 0); assert.ok(owned.every(value => value === 0));
  assert.equal(messages[10].flushed, 4);
  processor.port.onmessage({ data: 'ack' });
  for (let index = 0; index < 8; index++) processor.process([[new Float32Array(128).fill(.5)]]);
  assert.equal(messages[11].samples.length, 1024); assert.ok(messages[11].samples.every(value => value === .5));
});

test('local speaker playback never enters wake recognition or microphone pre-roll', async () => {
  const f = fixture(); let accepted = 0, active = true;
  f.context.window.OlangaLocalSpeech = { isActive: () => active };
  f.context.voskModel = { ready: true, KaldiRecognizer: class { setWords() {} on() {} remove() {} acceptWaveformFloat() { accepted++; } } };
  f.context.isVoskReady = true; await f.context.initMicrophone();
  f.nodes[0].port.onmessage({ data: { samples: new Float32Array(1024).fill(.1) } });
  assert.equal(accepted, 0); assert.equal(vm.runInContext('microphoneResources.preRoll.after(0).length', f.context), 0);
  active = false; f.nodes[0].port.onmessage({ data: { samples: new Float32Array(1024).fill(.1) } });
  assert.equal(accepted, 1); assert.equal(f.calls.acks, 2); assert.equal(f.context.isMicMuted, false);
});

test('a worklet flush discards its partial speaker batch before acknowledging the boundary', () => {
  let Processor; const messages = [];
  const context = vm.createContext({ Float32Array, AudioWorkletProcessor: class { constructor() { this.port = { postMessage: message => messages.push(message) }; } }, registerProcessor: (_name, ctor) => { Processor = ctor; } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/audio-capture-worklet.js'), 'utf8'), context);
  const processor = new Processor(); processor.process([[new Float32Array(512).fill(.1)]]);
  processor.port.onmessage({ data: { type: 'flush', id: 7 } });
  processor.process([[new Float32Array(1024).fill(.2)]]);
  assert.equal(messages.length, 2); assert.equal(messages[0].flushed, 7);
  assert.ok(messages[1].samples.every(value => Math.abs(value - .2) < .0001));
});

test('a second unmute during a slow resume accepts only the most recent clean audio and keeps one graph', async () => {
  const { context: c, calls, nodes, recognizers, feed } = await wakeFixture();
  c.window.Vosk = { Model: class {} };
  const graph = c.audioContext;
  const pending = [], deadlines = [];
  const schedule = c.setTimeout;
  c.setTimeout = (run, ms) => ms === 500 ? (deadlines.push(run), run) : schedule(run, ms);
  graph.suspend = async () => { graph.state = 'suspended'; };
  graph.resume = () => new Promise(resolve => pending.push(() => { graph.state = 'running'; resolve(); }));
  const toggle = muted => { c.isMicMuted = muted; return c.refreshMicrophoneActivity(); };
  await toggle(true); const first = toggle(false); await new Promise(resolve => setImmediate(resolve));
  const old = calls.flushes.at(-1).id;
  assert.equal(deadlines.length, 0, 'The worklet timeout starts only when audio can run');
  await toggle(true); const second = toggle(false); await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 1, 'Share the in-flight native resume');
  pending[0](); await Promise.all([first, second]);
  const latest = calls.flushes.at(-1).id;
  assert.notEqual(latest, old);
  assert.equal(deadlines.length, 1);
  nodes[0].port.onmessage({ data: { flushed: old } }); feed(1024, .1);
  assert.equal(c.voskRecognizer, null);
  nodes[0].port.onmessage({ data: { flushed: latest } }); feed(1024, .2);
  assert.equal(c.voskRecognizer, recognizers[1]);
  assert.equal(recognizers.length, 2);
  assert.equal(recognizers[1].sent[0][0], Math.fround(.2));
  assert.equal(calls.fallback, 0);
  assert.equal(calls.requests, 1);
});

test('a talk shortcut during a flush captures the first clean packet or cancels on timeout', async () => {
  for (const mode of ['ack', 'timeout', 'cancel']) {
    const { context: c, calls, nodes, feed } = await wakeFixture();
    const schedule = c.setTimeout;
    let timeout;
    c.setTimeout = (run, ms) => ms === 500 ? (timeout = run) : schedule(run, ms);
    c.discardLocalSpeechCapture();
    c.handlePushToTalk();
    assert.equal(c.isRecording, true);
    assert.match(c.userText.textContent, /Getting the microphone ready/);
    feed(1024, .1);
    assert.equal(c.pcmChunks.length, 0);
    if (mode === 'timeout') timeout();
    if (mode === 'cancel') c.handlePushToTalk();
    nodes[0].port.onmessage?.({ data: { flushed: calls.flushes.at(-1).id } });
    if (mode === 'ack') {
      assert.equal(c.userText.textContent, 'Listening...');
      feed(1024, .2);
      assert.equal(c.pcmChunks.length, 1);
      assert.equal(c.pcmChunks[0][0], Math.fround(.2));
      c.cancelRecording();
    } else {
      assert.equal(c.isRecording, false);
      assert.equal(c.currentState, 'idle');
      assert.equal(c.userText.textContent, '');
      assert.equal(calls.errors.length, mode === 'timeout' ? 1 : 0);
    }
    assert.equal(calls.records.length, 0);
  }
});

test('a warm microphone exposes one new recognizer only after the worklet confirms the new audio', async () => {
  const { context: c, calls, nodes, recognizers, feed, reply } = await wakeFixture();
  c.window.Vosk = { Model: class {} };
  c.isMicMuted = true; c.refreshMicrophoneActivity();
  c.isMicMuted = false; await c.refreshMicrophoneActivity();
  const ready = () => c.window.OlangaAudioInput.snapshot().modelReady;
  const acknowledge = id => nodes[0].port.onmessage({ data: { flushed: id } });
  const id = calls.flushes.at(-1).id;
  assert.equal(ready(), false);
  assert.equal(c.voskRecognizer, null);
  await c.initMicrophone(); c.resetMicrophoneRecognition();
  acknowledge(id - 1); feed(1024, .1); reply('hey olanga');
  assert.equal(recognizers.length, 1);
  assert.equal(c.isRecording, false);
  assert.equal(ready(), false);
  acknowledge(id); acknowledge(id);
  assert.equal(ready(), true);
  assert.equal(recognizers.length, 2);
  assert.equal(c.voskRecognizer, recognizers[1]);
  feed(1024, .2);
  assert.equal(recognizers[1].sent.length, 1);
  assert.deepEqual(recognizers[1].sent[0], new Float32Array(1024).fill(.2));
  c.currentState = 'listening'; assert.equal(c.startRecording(), true);
  recognizers[1].handlers.partialresult({ result: { partial: 'stale' } });
  recognizers[2].handlers.partialresult({ result: { partial: 'fresh request' } });
  assert.equal(c.getLiveTranscript(), 'fresh request');
  assert.deepEqual(calls.errors, []);
});

test('muting a pending flush keeps the worklet and ignores its old timeout and reply on resume', async () => {
  const { context: c, calls, nodes, recognizers } = await wakeFixture();
  c.window.Vosk = { Model: class {} };
  const schedule = c.setTimeout;
  let expire;
  c.setTimeout = (run, ms) => ms === 500 ? (expire = run) : schedule(run, ms);
  c.discardLocalSpeechCapture();
  const stale = calls.flushes.at(-1).id;
  c.isMicMuted = true; c.refreshMicrophoneActivity();
  c.discardLocalSpeechCapture();
  assert.equal(calls.flushes.length, 1, 'Suspended audio cannot service a flush');
  expire();
  assert.equal(calls.fallback, 0);
  c.isMicMuted = false; await c.refreshMicrophoneActivity();
  nodes[0].port.onmessage({ data: { flushed: stale } });
  assert.equal(c.voskRecognizer, null);
  nodes[0].port.onmessage({ data: { flushed: calls.flushes.at(-1).id } });
  assert.equal(c.voskRecognizer, recognizers[1]);
  assert.equal(calls.requests, 1);
  assert.deepEqual(calls.errors, []);
});

test('queued speaker PCM, stale flush acknowledgements and old recognition callbacks cannot escape the local playback boundary', async () => {
  const f = fixture(), recognizers = []; let results = 0, accepted = 0, active = true;
  f.context.window.OlangaLocalSpeech = { isActive: () => active };
  f.context.voskModel = { ready: true, KaldiRecognizer: class {
    constructor() { this.handlers = {}; recognizers.push(this); } setWords() {} on(name, handler) { this.handlers[name] = handler; } remove() {}
    acceptWaveformFloat() { accepted++; }
  } }; f.context.isVoskReady = true; f.context.handleVoskResult = () => { results++; };
  await f.context.initMicrophone(); const old = recognizers[0], receive = f.nodes[0].port.onmessage;
  f.context.discardLocalSpeechCapture(); const first = f.calls.flushes.at(-1).id;
  active = false; const during = recognizers.at(-1); f.context.discardLocalSpeechCapture(); const second = f.calls.flushes.at(-1).id;
  old.handlers.result({ result: { text: 'hey olanga' } }); during.handlers.partialresult({ result: { partial: 'hey olanga' } });
  receive({ data: { flushed: first } }); receive({ data: { samples: new Float32Array(1024).fill(.1) } });
  assert.equal(accepted, 0); assert.equal(results, 0); assert.equal(vm.runInContext('microphoneResources.preRoll.after(0).length', f.context), 0);
  const waiting = recognizers.at(-1); receive({ data: { flushed: second } });
  waiting.handlers.result({ result: { text: 'hey olanga' } }); assert.equal(results, 0);
  receive({ data: { samples: new Float32Array(1024).fill(.2) } }); assert.equal(accepted, 1);
  recognizers.at(-1).handlers.result({ result: { text: 'fresh user speech' } }); assert.equal(results, 1);
  assert.equal(vm.runInContext('microphoneResources.preRoll.after(0).length', f.context), 1); assert.equal(f.context.isMicMuted, false);
});

test('a lost flush acknowledgement falls back safely and obsolete processor callbacks cannot reenter capture', async () => {
  const f = fixture(); await f.context.initMicrophone(); const oldReceive = f.nodes[0].port.onmessage;
  f.context.discardLocalSpeechCapture();
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(f.calls.fallback, 1); assert.equal(vm.runInContext('microphoneResources.captureBarrier', f.context), null);
  f.context.currentState = 'listening'; f.context.startRecording();
  oldReceive({ data: { samples: new Float32Array(3200).fill(.1) } });
  assert.equal(f.context.pcmChunks.length, 0);
  const processor = f.context.scriptNode, oldLegacy = processor.onaudioprocess;
  f.context.discardLocalSpeechCapture(); assert.equal(f.calls.fallback, 2);
  oldLegacy({ inputBuffer: { getChannelData: () => new Float32Array(3200).fill(.1) } }); assert.equal(f.context.pcmChunks.length, 0);
  f.context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(3200).fill(.1) } });
  assert.equal(f.context.pcmChunks.length, 1); assert.equal(f.context.isMicMuted, false); assert.equal(f.calls.requests, 1);
});


function recognitionFixture() {
  const f = fixture(), recognizers = [], heard = [];
  f.context.voskModel = { ready: true, KaldiRecognizer: class {
    constructor() { this.handlers = {}; recognizers.push(this); }
    setWords() {} on(name, handler) { this.handlers[name] = handler; }
    remove() { this.removed = true; } acceptWaveformFloat() {}
  } };
  f.context.isVoskReady = true;
  f.context.handleVoskResult = text => heard.push(text);
  return { ...f, recognizers, heard };
}

test('processor recovery replaces recognition and ignores obsolete processor errors and audio', async () => {
  const f = recognitionFixture(); await f.context.initMicrophone();
  f.context.currentState = 'listening'; f.context.startRecording();
  const before = f.recognizers.at(-1), failed = f.nodes[0];
  const oldFailure = failed.onprocessorerror, oldReceive = failed.port.onmessage;
  oldReceive({ data: { samples: new Float32Array(3200).fill(.1) } });
  oldFailure();
  assert.notEqual(f.recognizers.at(-1), before, 'Recovered capture must own a new recognizer');
  assert.equal(before.removed, true);
  before.handlers.result({ result: { text: 'old wake phrase' } });
  before.handlers.partialresult({ result: { partial: 'old partial speech' } });
  assert.deepEqual(f.heard, []);
  f.recognizers.at(-1).handlers.result({ result: { text: 'fresh speech' } });
  assert.deepEqual(f.heard, ['fresh speech']);
  assert.equal(f.calls.records.length, 0); assert.equal(f.context.isRecording, false);
  assert.equal(f.calls.fallback, 1); const errors = f.calls.errors.length;
  oldFailure();
  assert.equal(f.calls.fallback, 1, 'A queued error from the obsolete processor must be ignored');
  assert.equal(f.calls.errors.length, errors);
  f.context.currentState = 'listening'; f.context.startRecording();
  oldReceive({ data: { samples: new Float32Array(3200).fill(.1) } });
  assert.equal(f.context.pcmChunks.length, 0);
  f.context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(3200).fill(.1) } });
  assert.equal(f.context.pcmChunks.length, 1); assert.equal(f.calls.requests, 1);
});

test('processor failure stops Live before recovered capture can stream across its discontinuity', async () => {
  const f = fixture(); let active = true, streamed = 0; const stopped = [];
  f.context.window.OlangaLiveConversation = {
    isActive: () => active, acceptSamples() { streamed++; },
    stop(message) { stopped.push(message); active = false; }
  };
  await f.context.initMicrophone(); f.context.currentState = 'listening';
  f.nodes[0].port.onmessage({ data: { samples: new Float32Array(1024).fill(.1) } });
  assert.equal(streamed, 1);
  f.nodes[0].onprocessorerror();
  assert.equal(active, false);
  assert.deepEqual(stopped, ['Audio capture was interrupted. Start again when ready.']);
  assert.equal(f.context.currentState, 'idle'); assert.equal(f.calls.fallback, 1);
  f.context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(.1) } });
  assert.equal(streamed, 1); assert.equal(f.calls.records.length, 0);
});

for (const cause of ['processor failure', 'a capture gap']) {
  test(`a phrase check interrupted by ${cause} rejects instead of reporting a healthy microphone`, async () => {
    const f = recognitionFixture(); await f.context.initMicrophone();
    const phrase = f.context.window.OlangaAudioInput.testPhrase();
    // A complete phrase before the discontinuity must not conceal the failure.
    vm.runInContext("audioPhraseTest.finals.push('olanga audio check')", f.context);
    const outcome = phrase.then(value => ({ value }), error => ({ error }));
    try {
      if (cause === 'processor failure') f.nodes[0].onprocessorerror();
      else f.nodes[0].port.onmessage({ data: { gap: true } });
      const result = await Promise.race([outcome, new Promise(resolve => setTimeout(() => resolve({ pending: true }), 100))]);
      assert.match(result.error?.message || '', /audio capture was interrupted/i);
      assert.equal(vm.runInContext('audioPhraseTest', f.context), null);
      assert.equal(f.calls.records.length, 0); assert.equal(f.context.isMicMuted, false);
    } finally { f.context.cancelAudioPhraseTest('Fixture finished.'); await outcome; }
  });
}
