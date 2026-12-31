const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Force resampling for decoder lifecycle tests. Native 16 kHz has separate coverage.
function wav(seconds = 1, sampleRate = 22050, channels = 1) {
  const bytes = new ArrayBuffer(44 + Math.ceil(seconds * sampleRate) * channels * 2);
  const view = new DataView(bytes);
  const tag = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  tag(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); tag(36, 'data'); view.setUint32(40, bytes.byteLength - 44, true);
  return { size: bytes.byteLength, arrayBuffer: async () => bytes };
}

class Events {
  constructor() { this.listeners = new Map(); }
  addEventListener(name, callback) { if (!this.listeners.has(name)) this.listeners.set(name, new Set()); this.listeners.get(name).add(callback); }
  removeEventListener(name, callback) { this.listeners.get(name)?.delete(callback); }
  emit(name, detail) { for (const callback of [...(this.listeners.get(name) || [])]) callback({ type: name, detail }); }
  get listenerCount() { return [...this.listeners.values()].reduce((total, callbacks) => total + callbacks.size, 0); }
}

function fixture(options = {}) {
  const calls = { decoders: 0, closed: 0, modelLoads: 0, recognizers: [], chunks: [], final: 0, removed: 0, retained: 0, released: 0 };
  const length = options.length || 8193;
  const decoded = options.decoded || { length, duration: length / 16000, sampleRate: 16000, numberOfChannels: 1, getChannelData: () => new Float32Array(length).fill(0.25) };
  const timers = new Map();
  let nextTimer = 0;
  class Recognizer extends Events {
    constructor(sampleRate, grammar) { super(); this.sampleRate = sampleRate; this.grammar = grammar; calls.recognizers.push(this); options.onRecognizer?.(this); }
    acceptWaveformFloat(samples, rate) {
      calls.chunks.push({ samples: Array.from(samples), rate });
      if (options.holdRecognition) return;
      const message = options.messages?.shift() || { event: 'partialresult', result: { partial: 'ignore partial' } };
      queueMicrotask(() => this.emit(message.event, message));
    }
    setWords(value) { calls.words = value; }
    retrieveFinalResult() { calls.final++; queueMicrotask(() => this.emit('result', { event: 'result', result: { result: options.words, text: options.final ?? 'raise the volume to seventy five percent' } })); }
    remove(options) { calls.removed++; this.discarded = options?.discard; }
  }
  const model = Object.assign(new Events(), { ready: true, KaldiRecognizer: Recognizer, worker: new Events() });
  const context = {
    AbortController, DOMException, Float32Array, ArrayBuffer, DataView, Uint8Array, console, performance,
    setTimeout(callback, ms) {
      const id = ++nextTimer;
      timers.set(id, Object.assign(() => { timers.delete(id); callback(); }, { ms }));
      return id;
    },
    clearTimeout: id => timers.delete(id),
    voskModel: model, voskModelLoadPromise: null,
    initVosk: async () => { calls.modelLoads++; return model; },
    retainVoskModel: () => { calls.retained++; return () => { calls.released++; }; },
    window: { AudioContext: class {
      constructor(config) { assert.equal(config.sampleRate, 16000); calls.decoders++; }
      decodeAudioData() { return options.decodePromise || Promise.resolve(decoded); }
      close() { calls.closed++; return options.close?.(calls.closed) || Promise.resolve(); }
    } }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/offline-speech.js'), 'utf8'), context);
  return { api: context.window.OlangaOfflineSpeech, context, calls, timers, model };
}

test('a live dictation can claim a new decoder from its wake, never from a previous dictation', async () => {
  for (const kind of ['supported', 'old', 'failure', 'commands', 'unreviewed']) {
    const { api, calls, model } = fixture({ final: 'the meeting starts at noon' });
    const requests = [];
    const listener = { renewWake(purpose) {
      requests.push(purpose);
      if (kind === 'failure') throw Error('transfer failed');
      return new model.KaldiRecognizer(16000);
    } };
    const capture = api.startCapture({ mode: kind === 'commands' ? 'commands' : 'general',
      sampleRate: 16000, reviewDictation: kind !== 'unreviewed', dictationWake: kind === 'old' ? {} : listener });
    capture.push(Float32Array.of(.25, -.5));
    assert.equal(await capture.finish(), 'the meeting starts at noon');
    assert.deepEqual(requests, ['supported', 'failure'].includes(kind) ? ['dictation'] : []);
    assert.equal(calls.recognizers.length, 1);
    assert.equal(calls.removed, 1);
    assert.deepEqual(calls.chunks[0].samples, [.25, -.5]);
    assert.equal(calls.released, 1);
    assert.equal(calls.recognizers[0].discarded, true);
    const next = api.startCapture({ mode: 'general', sampleRate: 16000, reviewDictation: true });
    assert.equal(calls.recognizers.length, 2);
    assert.notEqual(calls.recognizers[1], calls.recognizers[0]);
    next.cancel();
  }
});

test('the name pronunciation is confined to a timed, hands-free command and requires matching evidence', async () => {
  for (const variant of ['match', 'uncertain', 'short', 'first', 'second', 'pause', 'overlap', 'missing', 'unknown', 'only', 'shortcut', 'general', 'oversized']) {
    const nameLead = { samples: new Float32Array(variant === 'oversized' ? 12001 : 9216).fill(.125), heyEnd: .33, pause: .84 };
    const tail = variant === 'unknown' ? "[unk] don't play" : variant === 'only' ? '' : "don't play";
    const final = ('hey longo ' + tail).trim();
    const words = [
      { word: 'hey', start: .09, end: variant === 'first' ? .52 : .33, conf: 1 },
      { word: 'longo', start: variant === 'second' ? .54 : .36,
        end: variant === 'pause' ? .69 : variant === 'short' ? .54 : .87, conf: variant === 'uncertain' ? .6 : 1 }
    ];
    if (tail) words.push(...tail.split(' ').map((word, i) =>
      ({ word, start: variant === 'overlap' ? .71 : .96 + i * .15, end: 1.1 + i * .15, conf: 1 })));
    const { api, calls } = fixture({ final, words: variant === 'missing' ? undefined : words });
    const eligible = !['shortcut', 'general', 'oversized'].includes(variant);
    const capture = api.startCapture({ mode: variant === 'general' ? 'general' : 'commands',
      pushShortcut: variant === 'shortcut', sampleRate: 16000, nameLead });
    capture.push(new Float32Array(4096).fill(.25));
    const transcript = await capture.finish();
    assert.equal(transcript, ['match', 'unknown', 'only'].includes(variant) ? tail : final, variant);
    assert.equal(JSON.parse(calls.recognizers[0].grammar || '[]').includes('hey longo'), eligible);
    assert.deepEqual(calls.chunks.map(c => c.samples.length), eligible ? [9216, 4096] : [4096]);
    assert.equal(calls.chunks.at(-1).samples[0], .25);
    assert.equal(capture.takeShortcutWords(), null);
    assert.equal(api.getStatus().lastRun.audioSeconds, 4096 / 16000);
    assert.equal(calls.removed, 1);
  }
});

test('a greeting lead keeps the actual quiet-tail offset and never trims a later segment', async () => {
  const result = { text: 'hey longo stop', result: [
    { word: 'hey', start: .09, end: .33, conf: 1 }, { word: 'longo', start: .33, end: .81, conf: 1 },
    { word: 'stop', start: .95, end: 1.3, conf: 1 }
  ] };
  const { api, calls, timers, model } = fixture({ messages: [
    { event: 'partialresult', result: { partial: 'hey' } },
    ...Array.from({ length: 2 }, () => ({ event: 'result', result }))
  ] });
  api.setCommandPreparation(model);
  firePreparation(timers);
  const lengths = [], live = [];
  const recording = api.startCapture({ mode: 'commands', sampleRate: 16000,
    nameLead: { samples: new Float32Array(9216), heyEnd: .33, pause: .82 },
    canReuseEndpoint(length) { lengths.push(length); return length === 321; },
    onText(text) { live.push(text); } });
  recording.push(new Float32Array(2 * 4096 + 321));
  assert.equal(await recording.finish(), 'stop hey longo stop');
  assert.deepEqual(live, ['', 'stop', 'hey longo stop']);
  assert.equal(calls.recognizers[0].discarded, true);
  assert.equal(calls.recognizers.length, 2);
  assert.deepEqual(lengths, [4417, 321]);
  assert.equal(calls.final, 0);
  api.setCommandPreparation(null);
});

test('a verified quiet remainder reuses the last native result only after recording stops', async () => {
  for (const remaining of [0, 123, 8197]) {
    const { api, calls, timers } = fixture({ messages: [
      { event: 'result', result: { text: 'do not pause' } }
    ] });
    const inspected = [];
    const capture = api.startCapture({ mode: 'commands', sampleRate: 16000,
      canReuseEndpoint(size) { inspected.push(size); return true; } });
    capture.push(new Float32Array(4096 + remaining));
    assert.equal(await capture.finish(), 'do not pause');
    assert.deepEqual(inspected, [remaining]);
    assert.equal(calls.chunks.length, 1);
    assert.equal(calls.final, 0);
    assert.equal(calls.released, 1);
    assert.equal(calls.removed, 1);
    assert.equal(timers.size, 0);
    assert.equal(api.getStatus().busy, false);
  }
});

test('a later partial invalidates reuse even if the partial disappears before stop', async () => {
  for (const partial of ['', 'not', '[unk]', undefined]) {
    const { api, calls } = fixture({ messages: [
      { event: 'result', result: { text: 'open chrome' } },
      { event: 'partialresult', result: { partial } },
      { event: 'partialresult', result: { partial: '' } }
    ], final: 'no stop' });
    const inspected = [];
    const capture = api.startCapture({ mode: 'commands', sampleRate: 16000,
      canReuseEndpoint(size) { inspected.push(size); return true; } });
    capture.push(new Float32Array(3 * 4096));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.chunks.length, 3);
    assert.deepEqual(inspected, []);
    const ok = partial === '';
    assert.equal(await capture.finish(), ok ? 'open chrome' : 'open chrome no stop');
    assert.deepEqual(inspected, ok ? [8192] : []);
    assert.equal(calls.final, ok ? 0 : 1);
  }
});

test('never skip a correction on uncertain audio, an unknown segment, dictation, or a shortcut', async () => {
  for (const reason of ['changes', 'throws', 'missing', 'general', 'shortcut', 'unknown', 'empty', 'partial']) {
    const first = reason === 'empty' ? '' : reason === 'unknown' ? 'pause [unk]' : 'pause';
    const { api, calls } = fixture({ messages: [reason === 'partial' ?
      { event: 'partialresult', result: { partial: first } } : { event: 'result', result: { text: first } },
      { event: 'partialresult', result: { partial: 'no' } }
    ], final: 'no keep playing' });
    let inspected = 0;
    const capture = api.startCapture({ sampleRate: 16000, mode: reason === 'general' ? 'general' : 'commands',
      pushShortcut: reason === 'shortcut', canReuseEndpoint: reason === 'missing' ? undefined : () => {
        inspected++;
        if (reason === 'throws') throw new Error('missing audio');
        return reason !== 'changes';
      } });
    capture.push(new Float32Array(8192));
    const prefix = reason === 'partial' ? '' : first;
    assert.equal(await capture.finish(), (prefix + ' no keep playing').trim(), reason);
    assert.equal(inspected, Number(reason === 'changes' || reason === 'throws'), reason);
    assert.equal(calls.chunks.length, 2);
    assert.equal(calls.final, 1);
  }
});

test('offline transcription joins finalized segments and flushes the tail without duplicated partials', async () => {
  const { api, calls, timers } = fixture({ messages: [{ event: 'result', result: { text: 'open spotify and' } }] });
  const text = await api.transcribe(wav());
  assert.equal(text, 'open spotify and raise the volume to seventy five percent');
  assert.deepEqual(calls.chunks.map(chunk => chunk.samples.length), [4096, 4096, 1]);
  assert.ok(calls.chunks.every(chunk => chunk.rate === 16000 && chunk.samples.every(sample => sample === 0.25)));
  assert.equal(calls.final, 1);
  assert.equal(calls.removed, 1);
  assert.equal(calls.retained, 1); assert.equal(calls.released, 1);
  assert.equal(calls.closed, 1);
  assert.equal(calls.recognizers[0].listenerCount, 0);
  assert.equal(timers.size, 0);
  assert.equal(api.getStatus().busy, false);
  assert.equal(api.getStatus().recognizers, 0);
  const commands = require('../../shared/fast-intents').parse(text);
  assert.deepEqual(commands.map(action => action.command), ['[OPEN_APP: spotify]', '[VOLUME_SET: 75]']);
});

test('quiet dictation after a louder opening gets one private, levelled pass only over background noise', async () => {
  for (const variant of ['normal', 'quiet-room', 'constant', 'all-soft', 'commands', 'general', 'cancel', 'dictation']) {
    const { api, calls, timers } = fixture({ final: 'never start the timer' });
    const session = () => api.startCapture({ mode: variant === 'commands' ? 'commands' : 'general', sampleRate: 16000,
      reviewDictation: variant !== 'general' });
    const capture = session();
    const opening = new Float32Array(4096).fill(variant === 'all-soft' ? .012 : .095);
    const quiet = new Float32Array(4096).fill(variant === 'quiet-room' ? .0005 : .003);
    if (variant !== 'constant') {
      for (let i = 0; i < 4096; i += 512) quiet.fill(variant === 'normal' ? .09 : .012, i, i + 256);
    }
    const samples = Array.from(quiet);
    capture.push(opening);
    for (let i = 0; i < 2; i++) {
      capture.push(quiet.subarray(0, 1913));
      capture.push(quiet.subarray(1913));
    }
    const tail = new Float32Array(723).fill(.004);
    tail[0] = .98;
    capture.push(tail);
    if (variant === 'cancel') {
      capture.cancel();
      const next = session();
      next.push(quiet);
      await next.finish();
      assert.equal(calls.chunks.length, 1);
      assert.deepEqual(calls.chunks[0].samples, samples);
      continue;
    }
    assert.equal(await capture.finish(), 'never start the timer');
    assert.equal(calls.chunks.length, 4);
    assert.equal(calls.recognizers.length, 1);
    assert.deepEqual(calls.chunks[0].samples, Array.from(opening));
    assert.deepEqual(calls.chunks[1].samples, samples);
    const late = calls.chunks[2].samples;
    if (variant === 'dictation') {
      assert.ok(late[1024] > .06 && late[1024] <= 9 * samples[1024]);
      assert.ok(late[0] < late[1024], 'ease into the new level');
    } else assert.deepEqual(late, samples, variant);
    assert.deepEqual(calls.chunks[3].samples, Array.from(tail));
    assert.deepEqual(Array.from(quiet), samples, 'original PCM stays available for recovery');
    assert.equal(capture.takeShortcutWords(), null);
    assert.equal(timers.size, 0);
  }
});

test('dictation progress follows completed decoder replies even when captured audio is queued', async () => {
  const { api, calls } = fixture({ holdRecognition: true });
  const reports = [];
  const capture = api.startCapture({ mode: 'general', sampleRate: 16000, reviewDictation: true,
    onText: text => reports.push([text, capture.decodedSamples]) });
  capture.push(new Float32Array(4 * 4096));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  assert.equal(capture.decodedSamples, 0);
  assert.equal(calls.chunks.length, 1);
  const recognizer = calls.recognizers[0];
  recognizer.emit('partialresult', { event: 'partialresult', result: { partial: 'my' } });
  await tick();
  assert.equal(capture.decodedSamples, 4096);
  recognizer.emit('result', { event: 'result', result: { text: 'my notes' } });
  await tick();
  assert.equal(capture.decodedSamples, 8192);
  assert.deepEqual(reports, [['my', 4096], ['my notes', 8192]]);
  // A final without aligned word scores turned off confidence checks.
  recognizer.emit('partialresult', { event: 'partialresult', result: { partial: 'for tomorrow' } });
  await tick();
  assert.equal(capture.decodedSamples, 12288);
  capture.cancel();
  recognizer.emit('result', { event: 'result', result: { text: 'late' } });
  await tick();
  assert.equal(reports.length, 3);
  const next = api.startCapture({ mode: 'general', sampleRate: 16000, reviewDictation: true });
  assert.equal(next.decodedSamples, 0);
  next.cancel();
});

test('word checks come from one reviewed dictation pass and cannot authorize shortcuts', async () => {
  const final = 'try this in crow';
  const words = final.split(' ').map(word => ({ word, conf: word === 'crow' ? 0.46 : 1 }));
  for (const variant of ['review', 'standard', 'commands', 'withdrawn', 'changed', 'unknown', 'unavailable']) {
    const messages = [{ event: 'partialresult', result: { partial: 'try this in chrome' } }];
    if (variant === 'withdrawn') messages.push({ event: 'partialresult', result: { partial: '' } });
    if (variant === 'changed') messages.push({ event: 'partialresult', result: { partial: 'open this in chrome' } });
    const { api, calls, timers } = fixture({ messages, final, words: variant === 'unknown' ? [{ word: 'try', conf: 0.5 }] : words,
      onRecognizer(r) { if (variant === 'unavailable') r.setWords = () => { throw Error('no word scores'); }; } });
    const blocks = messages.length;
    const capture = api.startCapture({ mode: variant === 'commands' ? 'commands' : 'general', sampleRate: 16000,
      reviewDictation: variant !== 'standard' });
    assert.equal(capture.takeDictationReview(), null);
    capture.push(new Float32Array(4096 * blocks));
    assert.equal(await capture.finish(), final);
    const review = capture.takeDictationReview();
    if (['review', 'withdrawn', 'changed'].includes(variant)) {
      assert.deepEqual([...review.uncertain], [3]);
      assert.deepEqual(review.alternative && { ...review.alternative }, variant === 'review' ? { index: 3, word: 'chrome' } : null);
    } else assert.equal(review, null, variant);
    assert.equal(capture.takeDictationReview(), null);
    assert.equal(capture.takeShortcutWords(), null);
    assert.equal(calls.recognizers.length, 1);
    assert.equal(calls.chunks.length, blocks);
    assert.equal(calls.final, 1);
    assert.equal(calls.removed, 1);
    assert.equal(timers.size, 0);
    assert.doesNotMatch(JSON.stringify(api.getStatus()), /chrome|crow|conf|uncertain/);
  }
});

test('a second complete dictation segment can supply a break without any uncertain words', async () => {
  const segment = text => text.split(' ').map(word => ({ word, conf: 1 }));
  const first = 'the meeting starts at noon', final = 'will you be there';
  const { api } = fixture({ final, words: segment(final), messages: [
    { event: 'result', result: { text: first, result: segment(first) } }
  ] });
  const capture = api.startCapture({ mode: 'general', sampleRate: 16000, reviewDictation: true });
  capture.push(new Float32Array(4096));
  assert.equal(await capture.finish(), first + ' ' + final);
  const data = capture.takeDictationReview();
  assert.deepEqual([...data.uncertain], []);
  assert.deepEqual([...data.breaks], [5]);
  assert.equal(capture.takeDictationReview(), null);
  assert.doesNotMatch(JSON.stringify(api.getStatus()), /meeting|noon|breaks|uncertain/);
});

test('dictation aligns multiple segments and drops the evidence on cancellation or malformed words', async () => {
  const final = 'not today';
  for (const variant of ['split', 'cancel', 'word', 'confidence', 'range', 'long']) {
    const words = [{ word: 'not', conf: 1 }, { word: 'today', conf: 0.53 }];
    if (variant === 'word') words[0].word = 'no';
    if (variant === 'confidence') words[0].conf = NaN;
    if (variant === 'range') words[0].conf = -1;
    const prefix = variant === 'long' ? 'hello '.repeat(199).trim() : 'hello';
    const { api, calls, timers } = fixture({ final, words, messages: [
      { event: 'result', result: { text: prefix, result: prefix.split(' ').map(word => ({ word, conf: 0.4 })) } },
      { event: 'partialresult', result: { partial: 'not tomorrow' } }
    ] });
    const capture = api.startCapture({ mode: 'general', sampleRate: 16000, reviewDictation: true });
    capture.push(new Float32Array(8192));
    if (variant === 'cancel') {
      await new Promise(resolve => setImmediate(resolve));
      capture.cancel();
      await assert.rejects(capture.finish(), { name: 'AbortError' });
    } else assert.equal(await capture.finish(), prefix + ' ' + final);
    const review = capture.takeDictationReview();
    if (variant === 'split') {
      assert.deepEqual([...review.uncertain], [0, 2]);
      assert.equal(review.alternative, null);
    } else assert.equal(review, null);
    assert.equal(calls.removed, 1);
    assert.equal(timers.size, 0);
  }
});

test('push-to-talk word evidence is local to one complete capture and consumed once', async () => {
  const words = [{ word: 'open', conf: 1, start: 0, end: .3 }, { word: 'chrome', conf: 1, start: .3, end: .75 }];
  for (const [mode, pushShortcut, split, unknown] of [
    ['commands', true, false], ['commands', false, false], ['general', true, false],
    ['commands', true, true], ['commands', true, false, true]
  ]) {
    const messages = Array.from({ length: 4 }, () => ({ event: 'partialresult', result: { partial: unknown ? 'open [unk] chrome' : 'open chrome' } }));
    if (split) messages[0] = { event: 'result', result: { text: 'no', result: [] } };
    const { api, calls } = fixture({ final: 'open chrome', words, messages });
    const capture = api.startCapture({ mode, sampleRate: 16000, pushShortcut });
    assert.equal(capture.takeShortcutWords(), null);
    capture.push(new Float32Array(12800).fill(0.1));
    assert.equal(await capture.finish(), split ? 'no open chrome' : 'open chrome');
    const requested = mode === 'commands' && pushShortcut;
    assert.equal(!!calls.words, requested);
    assert.deepEqual(capture.takeShortcutWords(), requested && !split && !unknown ? words : null);
    assert.equal(capture.takeShortcutWords(), null);
    assert.doesNotMatch(JSON.stringify(api.getStatus()), /chrome|conf|words/);
  }
});

function firePreparation(timers) {
  assert.equal(timers.size, 1);
  const [[id, fn]] = timers;
  timers.delete(id);
  fn();
}

test('only one empty command decoder can be prepared and each recording consumes a fresh one', async () => {
  const { api, calls, timers, model } = fixture({ final: 'pause' });
  api.setCommandPreparation(model);
  api.setCommandPreparation(model);
  firePreparation(timers);
  assert.equal(api.getStatus().prepared, true);
  assert.equal(api.getStatus().busy, false);
  assert.equal(calls.chunks.length, 0);
  assert.equal(calls.retained, 0, 'Preparation cannot keep an idle worker alive');
  for (let i = 0; i < 3; i++) {
    const capture = api.startCapture({ mode: 'commands', sampleRate: 16000 });
    assert.equal(calls.recognizers.length, i + 1);
    assert.equal(api.getStatus().prepared, false);
    capture.push(new Float32Array(1200).fill(0.2));
    assert.equal(await capture.finish(), 'pause');
    assert.equal(calls.recognizers[i].listenerCount, 0);
    assert.equal(calls.removed, i + 1);
    firePreparation(timers);
  }
  api.setCommandPreparation(null);
  assert.equal(calls.removed, 4);
  assert.ok(calls.recognizers.every(recognizer => recognizer.discarded === true));
  assert.equal(calls.final, 3, 'Only the three completed commands need a final transcript');
  assert.equal(api.getStatus().prepared, false);
  assert.equal(timers.size, 0);
  assert.equal(calls.retained, calls.released);
});

test('preparation clears on disable, model replacement or decoder failure and never serves general dictation', () => {
  const { api, calls, timers, model } = fixture();
  api.setCommandPreparation(model);
  api.setCommandPreparation(null);
  assert.equal(timers.size, 0);
  assert.equal(calls.recognizers.length, 0);
  api.setCommandPreparation(model);
  firePreparation(timers);
  calls.recognizers[0].emit('error', { error: 'worker refused preparation' });
  assert.equal(api.getStatus().prepared, false);
  assert.equal(calls.removed, 1);
  assert.equal(timers.size, 0, 'No endless idle retries');
  api.setCommandPreparation(model);
  firePreparation(timers);
  api.setCommandPreparation({ ...model });
  assert.equal(calls.removed, 2);
  api.setCommandPreparation(model);
  firePreparation(timers);
  const dictation = api.startCapture({ mode: 'general', sampleRate: 16000 });
  assert.equal(calls.removed, 3);
  assert.equal(calls.recognizers.at(-1).grammar, undefined);
  api.setCommandPreparation(null);
  dictation.cancel();
  assert.equal(timers.size, 0);
  assert.equal(calls.removed, 4);
});

test('on-device microphone transcription works during speech, flushes once and skips both WAV decoding and another model load', async () => {
  const partials = [];
  const { api, calls, timers, model } = fixture({ messages: [
    { event: 'partialresult', result: { partial: 'please' } },
    { event: 'result', result: { text: 'play spotify and' } }
  ] });
  const capture = api.startCapture({ mode: 'commands', sampleRate: 16000, onText: (text, final) => partials.push([text, final]) });
  assert.ok(capture);
  assert.equal(api.getStatus().recognizers, 1);
  assert.equal(api.startCapture({ mode: 'commands', sampleRate: 16000 }), null);
  assert.ok(calls.recognizers[0].grammar.includes('play spotify'));
  const samples = new Float32Array(3072).fill(0.25);
  capture.push(samples); capture.push(samples);
  samples.fill(-0.5);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.chunks.length, 1);
  assert.equal(calls.final, 0);
  assert.ok(calls.chunks[0].samples.every(sample => sample === 0.25));
  capture.push(samples);
  const pending = capture.finish(new AbortController().signal);
  capture.push(samples); // Recorder tail that arrived after submission.
  assert.equal(await pending, 'play spotify and raise the volume to seventy five percent');
  await assert.rejects(capture.finish(), { name: 'AbortError' });
  capture.cancel();
  assert.deepEqual(partials, [['please', false], ['play spotify and', true], ['ignore partial', false]]);
  assert.deepEqual(calls.chunks.map(c => c.samples.length), [4096, 4096, 1024]);
  assert.equal(calls.chunks[1].samples[2047], 0.25);
  assert.equal(calls.chunks[1].samples[2048], -0.5);
  assert.deepEqual([calls.final, calls.modelLoads, calls.decoders, calls.removed, calls.released], [1, 0, 0, 1, 1]);
  assert.equal(model.listenerCount + model.worker.listenerCount + timers.size + calls.recognizers[0].listenerCount, 0);
  assert.equal(api.getStatus().busy, false);
  assert.equal(api.getStatus().lastRun.streaming, true);
});

test('a short last block can be finalized once, after all earlier segments, in both local modes', async () => {
  for (const mode of ['commands', 'general']) {
    for (const speech of ['stream', 'recording']) {
      const ends = [];
      const { api, calls } = fixture({
        length: 4099, messages: [{ event: 'result', result: { text: 'do not' } }],
        onRecognizer(rec) {
          rec.acceptFinalWaveformFloat = (samples, rate) => {
            ends.push([Array.from(samples), rate]);
            queueMicrotask(() => rec.emit('result', { event: 'result', result: { text: 'open chrome' } }));
          };
        }
      });
      let text;
      if (speech === 'stream') {
        const capture = api.startCapture({ mode, sampleRate: 16000 });
        const data = new Float32Array(4099).fill(.5);
        capture.push(data);
        data.fill(-.25);
        text = await capture.finish();
      } else text = await api.transcribe(wav(), { mode });
      assert.equal(text, 'do not open chrome');
      assert.equal(calls.chunks.length, 1);
      assert.equal(calls.chunks[0].samples.length, 4096);
      const sample = speech === 'stream' ? .5 : .25;
      assert.deepEqual(ends, [[[sample, sample, sample], 16000]]);
      assert.equal(calls.final, 0);
      assert.equal(calls.removed, 1);
      assert.equal(calls.released, 1);
      assert.equal(api.getStatus().busy, false);
    }
  }
});

test('reviewed dictation waits through grace for both the first block and the final audio', async () => {
  for (const end of [{ text: 'open chrome' }, { text: '' }, { alternatives: [{ text: '', confidence: 1 }] }]) {
    const tail = [];
    const { api, calls, timers } = fixture({ holdRecognition: true, onRecognizer(rec) {
      rec.acceptFinalWaveformFloat = samples => tail.push(samples.length);
    } });
    const capture = api.startCapture({ mode: 'general', sampleRate: 16000, reviewDictation: true });
    capture.push(new Float32Array(4096 + 1024));
    const pending = capture.finish();
    const rec = calls.recognizers[0];
    for (const result of [{ text: 'do not' }, end]) {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(tail, result === end ? [1024] : []);
      [...timers.values()].find(timer => timer.ms === 8000)();
      assert.ok([...timers.values()].some(timer => timer.ms === 350));
      rec.emit('result', { event: 'result', result });
    }
    assert.equal(await pending, end.text ? 'do not open chrome' : 'do not');
    assert.equal(calls.chunks.length, 1);
    assert.equal(calls.final, 0);
    assert.equal(timers.size + rec.listenerCount, 0);
  }
});

test('a malformed final segment rejects the entire stream for local retry instead of losing words', async () => {
  const prefix = { text: 'do not', result: [{ word: 'do', conf: 1 }, { word: 'not', conf: .5 }] };
  for (const fault of ['first', 'tail', 'flush']) {
    const { api, calls, timers } = fixture({
      messages: [{ event: 'result', result: fault === 'first' ? { result: prefix.result } : prefix }],
      onRecognizer(rec) {
        rec.acceptFinalWaveformFloat = () => rec.emit('result', {
          event: 'result', result: fault === 'tail' ? { text: null } : { text: 'open chrome' }
        });
        rec.retrieveFinalResult = () => rec.emit('result', { event: 'result', result: { alternatives: [] } });
      }
    });
    const capture = api.startCapture({ mode: 'general', sampleRate: 16000, reviewDictation: true });
    capture.push(new Float32Array(fault === 'flush' ? 4096 : 4096 + 1024));
    const request = new AbortController();
    await assert.rejects(capture.finish(request.signal), { name: 'Error', message: /invalid final result/i }, fault);
    assert.equal(request.signal.aborted, false, 'the caller can still retry with the original audio');
    assert.equal(capture.takeDictationReview(), null);
    assert.equal(capture.takeShortcutWords(), null);
    assert.equal(calls.removed, 1);
    assert.equal(api.getStatus().busy, false);
    assert.equal(timers.size + calls.recognizers[0].listenerCount, 0);
  }
});

test('ranked text may be reviewed but its scores cannot authorize a command shortcut', async () => {
  const words = [{ word: 'pause', conf: 1, start: .1, end: .5 }];
  for (const confirmed of [false, true]) {
    const messages = [{ event: 'partialresult', result: { partial: 'pause' } }];
    if (confirmed) messages.push({ event: 'result', result: { text: 'pause', result: words } });
    const alternatives = confirmed ? [{ text: '', confidence: 1 }]
      : [{ text: 'pause', confidence: 1, result: words }, { text: 'do not pause', confidence: .9 }];
    const { api } = fixture({ messages, onRecognizer(rec) {
      rec.retrieveFinalResult = () => rec.emit('result', { event: 'result', result: { alternatives } });
    } });
    const capture = api.startCapture({ mode: 'commands', sampleRate: 16000, pushShortcut: true });
    capture.push(new Float32Array(messages.length * 4096));
    assert.equal(await capture.finish(), 'pause');
    assert.equal(capture.takeShortcutWords(), null);
  }
});

test('a withdrawn, incomplete or superseded partial cannot authorize a push-to-talk shortcut', async () => {
  const words = [{ word: 'pause', conf: 1, start: .1, end: .5 }];
  const partial = value => ({ event: 'partialresult', result: { partial: value } });
  const end = text => ({ event: 'result', result: { text, result: words } });
  for (const [reason, middle, final, allow] of [
    ['withdrawn', [partial('')], 'pause', false],
    ['malformed', [partial(undefined)], 'pause', false],
    ['empty boundary', [end('')], 'pause', false],
    ['later negative', [end('pause'), partial('do not')], '', false],
    ['unknown ending', [end('pause'), partial('[unk]'), partial('')], '', false],
    ['missing ending', [end('pause'), partial(null)], '', false],
    ['silence after confirmation', [end('pause'), partial('')], '', true],
    ['fresh agreement', [partial(''), partial('pause')], 'pause', true]
  ]) {
    const messages = [partial('pause'), ...middle];
    const { api } = fixture({ words, final, messages });
    const capture = api.startCapture({ sampleRate: 16000, mode: 'commands', pushShortcut: true });
    capture.push(new Float32Array(messages.length * 4096));
    assert.equal(await capture.finish(), 'pause', reason);
    assert.deepEqual(capture.takeShortcutWords(), allow ? words : null, reason);
    assert.equal(capture.takeShortcutWords(), null);
  }
});

test('a final audio shortcut cannot replace the independent partial used by push-to-talk', async () => {
  const words = [{ word: 'pause' }];
  const { api, calls } = fixture({
    words, final: 'pause', messages: [{ event: 'partialresult', result: { partial: 'pause' } }],
    onRecognizer(rec) { rec.acceptFinalWaveformFloat = () => assert.fail('shortcut requires both results'); }
  });
  const capture = api.startCapture({ sampleRate: 16000, mode: 'commands', pushShortcut: true });
  capture.push(new Float32Array(128));
  assert.equal(await capture.finish(), 'pause');
  assert.deepEqual(capture.takeShortcutWords(), words);
  assert.equal(calls.final, 1);
});

test('a final audio packet handles legacy partials, errors, cancellation and late results', async () => {
  for (const event of ['partialresult', 'cancel', 'error', 'throw']) {
    let endCalls = 0;
    const request = new AbortController();
    const { api, calls, model, timers } = fixture({ final: 'do not pause', onRecognizer(rec) {
      rec.acceptFinalWaveformFloat = () => {
        endCalls++;
        if (event === 'throw') throw new Error('transfer failed');
        if (event === 'cancel') request.abort();
        else rec.emit(event, { event, error: 'decoder failed', result: { partial: 'pause' } });
      };
    } });
    const capture = api.startCapture({ mode: 'commands', sampleRate: 16000 });
    capture.push(new Float32Array(32));
    const done = capture.finish(request.signal);
    if (event === 'partialresult') assert.equal(await done, 'do not pause');
    else await assert.rejects(done, /failed|cancel|abort/i);
    assert.equal(endCalls, 1);
    const rec = calls.recognizers[0];
    rec.emit('result', { event: 'result', result: { text: 'pause' } });
    assert.equal(calls.final, event === 'partialresult' ? 1 : 0);
    assert.equal(calls.removed, 1);
    assert.equal(calls.released, 1);
    assert.equal(rec.listenerCount + model.listenerCount + model.worker.listenerCount + timers.size, 0);
    assert.equal(api.getStatus().busy, false);
  }
});

test('an ordered reply check catches a missing decoder message before the long timeout', async () => {
  for (const mode of ['stream', 'legacy final', 'combined final', 'file']) {
    const checks = [];
    const { context, model, timers, calls, api } = fixture({
      holdRecognition: mode === 'stream' || mode === 'file',
      onRecognizer(recognizer) {
        if (mode === 'legacy final') recognizer.retrieveFinalResult = () => {};
        if (mode === 'combined final') recognizer.acceptFinalWaveformFloat = () => {};
        recognizer.checkReply = token => checks.push(token);
      }
    });
    const retired = [];
    context.retireStalledVoskModel = value => retired.push(value);
    let pending;
    if (mode === 'file') pending = api.transcribe(wav());
    else {
      const capture = api.startCapture({ mode: 'commands', sampleRate: 16000 });
      capture.push(new Float32Array(4097));
      pending = capture.finish();
    }
    const failed = assert.rejects(pending, /stopped responding/);
    await new Promise(resolve => setImmediate(resolve));
    const rec = calls.recognizers[0];
    assert.deepEqual(checks, []);
    assert.equal(timers.size, 2);
    const check = [...timers.values()].find(t => t.ms === 1200);
    assert.ok(check, mode);
    check();
    assert.equal(checks.length, 1);
    assert.equal(timers.size, 2);
    rec.emit('replycheck', { token: checks[0] + 1 });
    assert.ok(![...timers.values()].some(t => t.ms === 350));
    rec.emit('replycheck', { token: checks[0] });
    const grace = [...timers.values()].find(t => t.ms === 350);
    assert.ok(grace);
    assert.deepEqual(retired, []);
    grace();
    await failed;
    assert.deepEqual(retired, mode === 'file' ? [model] : []);
    assert.equal(calls.removed, 1);
    assert.equal(calls.released, 1);
    assert.equal(timers.size + rec.listenerCount + model.listenerCount + model.worker.listenerCount, 0);
  }
});

test('a delayed decoder result wins during grace and stale checks cannot affect the next packet', async () => {
  const checks = [];
  const { context, api, timers, calls } = fixture({ holdRecognition: true, final: 'pause',
    onRecognizer(rec) { rec.checkReply = token => checks.push(token); } });
  let retired = 0;
  context.retireStalledVoskModel = () => retired++;
  const capture = api.startCapture({ mode: 'general', sampleRate: 16000 });
  capture.push(new Float32Array(2 * 4096));
  const pending = capture.finish();
  const rec = calls.recognizers[0];
  const tick = ms => [...timers.values()].find(t => t.ms === ms)();
  for (const text of ['do', 'not']) {
    await new Promise(resolve => setImmediate(resolve));
    tick(1200);
    if (text === 'not') {
      assert.notEqual(checks[0], checks[1]);
      rec.emit('replycheck', { token: checks[0] });
      assert.ok(![...timers.values()].some(t => t.ms === 350));
      rec.emit('replycheck', { token: checks[1] });
      assert.ok([...timers.values()].some(t => t.ms === 350));
    }
    rec.emit('result', { event: 'result', result: { text } });
  }
  assert.equal(await pending, 'do not pause');
  assert.equal(retired, 0);
  assert.equal(timers.size + rec.listenerCount, 0);
});

test('a slow or unsupported reply check keeps the original deadline and respects cancellation', async () => {
  for (const scenario of ['silent', 'throws', 'cancel', 'delayed timer']) {
    let now = 0;
    const checks = [];
    const { context, api, timers, calls } = fixture({ holdRecognition: true, onRecognizer(rec) {
      rec.checkReply = token => {
        checks.push(token);
        if (scenario === 'throws') throw new Error('worker gone');
      };
    } });
    context.performance = { now: () => now };
    let retired = 0;
    context.retireStalledVoskModel = () => retired++;
    const capture = api.startCapture({ mode: 'commands', sampleRate: 16000 });
    capture.push(new Float32Array(4096));
    const pending = capture.finish();
    const cancelled = scenario === 'cancel';
    const failed = assert.rejects(pending, cancelled ? { name: 'AbortError' } : /stopped responding/);
    await new Promise(resolve => setImmediate(resolve));
    const rec = calls.recognizers[0];
    now = scenario === 'delayed timer' ? 8900 : 1580;
    [...timers.values()].find(t => t.ms === 1200)();
    if (scenario !== 'delayed timer') {
      assert.equal(checks.length, 1);
      const rest = [...timers.values()].find(t => t.ms === 8000 - now);
      assert.ok(rest);
      if (cancelled) capture.cancel();
      rest();
    } else assert.equal(checks.length, 0);
    rec.emit('replycheck', { token: checks[0] });
    if (!cancelled) [...timers.values()].find(t => t.ms === 350)();
    await failed;
    assert.equal(retired, cancelled ? 0 : 1);
    assert.equal(timers.size + rec.listenerCount, 0);
  }
});

test('normal recognition sends no reply checks', async () => {
  let checked = 0;
  const { api, timers, calls } = fixture({ final: 'open spotify',
    onRecognizer(rec) { rec.checkReply = () => checked++; } });
  const capture = api.startCapture({ mode: 'commands', sampleRate: 16000 });
  capture.push(new Float32Array(6 * 4096 + 1));
  assert.equal(await capture.finish(), 'open spotify');
  assert.equal(calls.chunks.length, 7);
  assert.equal(checked, 0);
  assert.equal(timers.size + calls.recognizers[0].listenerCount, 0);
});

test('a silent command worker cannot pin the recording or leave a dead model in the local retry path', async () => {
  for (const mode of ['stream', 'legacy final', 'combined final', 'file']) {
    const options = {
      holdRecognition: mode === 'stream' || mode === 'file',
      onRecognizer(recognizer) {
        if (mode === 'legacy final') recognizer.retrieveFinalResult = () => {};
        if (mode === 'combined final') recognizer.acceptFinalWaveformFloat = () => {};
      }
    };
    const { context, calls, timers, api, model } = fixture(options);
    const lost = [];
    context.retireStalledVoskModel = m => lost.push(m);
    let pending;
    if (mode === 'file') pending = api.transcribe(wav());
    else {
      const capture = api.startCapture({ mode: 'commands', sampleRate: 16000 });
      capture.push(new Float32Array(4097));
      pending = capture.finish();
    }
    const failed = assert.rejects(pending, /stopped responding/);
    await new Promise(resolve => setImmediate(resolve));
    const timer = [...timers.values()].find(t => t.ms === 8000);
    assert.ok(timer, mode);
    timer();
    assert.equal(lost.length, 0);
    const grace = [...timers.values()].find(t => t.ms === 350);
    assert.ok(grace);
    grace();
    await failed;
    assert.deepEqual(lost, [model]);
    assert.equal(api.getStatus().busy, false);
    assert.equal(calls.removed, 1);
    assert.equal(calls.released, 1);
    assert.equal(timers.size + calls.recognizers[0].listenerCount + model.listenerCount + model.worker.listenerCount, 0);
    grace();
    calls.recognizers[0].emit('result', { event: 'result', result: { text: 'late request' } });
    assert.equal(lost.length, 1);
  }
});

test('a delayed reply within the grace period protects the next packet and keeps every word', async () => {
  const { context, calls, timers, api } = fixture({ holdRecognition: true, final: 'pause' });
  let retired = 0;
  context.retireStalledVoskModel = () => retired++;
  const capture = api.startCapture({ mode: 'general', sampleRate: 16000 });
  capture.push(new Float32Array(4 * 4096));
  const pending = capture.finish();
  let late;
  for (const word of ['no', 'please', 'do', 'not']) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timers.size, 2, 'only one in-flight packet and the overall deadline');
    late?.();
    const timeout = [...timers.values()].find(t => t.ms === 8000);
    assert.ok(timeout);
    timeout();
    late = [...timers.values()].find(t => t.ms === 350);
    assert.ok(late);
    calls.recognizers[0].emit('result', { event: 'result', result: { text: word } });
  }
  assert.equal(await pending, 'no please do not pause');
  late();
  assert.equal(retired, 0);
  assert.equal(calls.chunks.length, 4);
  assert.equal(timers.size, 0);
});

test('cancelling a stalled packet protects the current model and a subsequent request', async () => {
  const { context, timers, api } = fixture({ holdRecognition: true });
  let retired = 0;
  context.retireStalledVoskModel = () => retired++;
  const options = { mode: 'commands', sampleRate: 16000 };
  const first = api.startCapture(options);
  first.push(new Float32Array(4096));
  await new Promise(resolve => setImmediate(resolve));
  const stalled = [...timers.values()].find(t => t.ms === 8000);
  assert.ok(stalled);
  stalled();
  const late = [...timers.values()].find(t => t.ms === 350);
  assert.ok(late);
  first.cancel();
  const next = api.startCapture(options);
  stalled();
  late();
  assert.equal(retired, 0);
  assert.equal(api.getStatus().recognizers, 1);
  next.cancel();
  assert.equal(timers.size, 0);
});

test('local microphone stream errors, cancellation and deadlines discard stale recognizers without disturbing a successor', async () => {
  for (const cause of ['cancel', 'request', 'worker', 'timeout', 'long']) {
    const { api, calls, timers, model } = fixture({ holdRecognition: true });
    const options = { mode: 'general', sampleRate: 16000 };
    const capture = api.startCapture(options);
    const request = new AbortController();
    capture.push(new Float32Array(4097));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.recognizers[0].grammar, undefined);
    if (cause === 'long') capture.push(new Float32Array(60 * 16000));
    const completion = assert.rejects(capture.finish(request.signal), /cancel|worker|too long|overlong/i);
    if (cause === 'request') request.abort();
    if (cause === 'cancel') capture.cancel();
    if (cause === 'worker') model.worker.emit('error', {});
    if (cause === 'timeout') [...timers.values()][0]();
    const next = api.startCapture(options);
    assert.ok(next);
    calls.recognizers[0].emit('result', { result: { text: 'stale' } });
    await completion;
    assert.equal(api.getStatus().recognizers, 1);
    next.cancel();
    assert.equal(calls.final, 0);
    assert.ok(calls.recognizers.every(recognizer => recognizer.discarded === true));
    assert.equal(calls.retained, 2);
    assert.equal(calls.removed, 2);
    assert.equal(calls.released, 2);
    assert.equal(model.listenerCount + model.worker.listenerCount + timers.size + calls.recognizers[0].listenerCount, 0);
  }
});

test('unready models, unsupported rates and modes leave the recording for the normal local decoder', () => {
  const { api, calls, model } = fixture();
  assert.equal(api.startCapture({ sampleRate: 48000, mode: 'commands' }), null);
  assert.equal(api.startCapture({ sampleRate: 16000, mode: 'cloud' }), null);
  model.ready = false;
  assert.equal(api.startCapture({ sampleRate: 16000, mode: 'commands' }), null);
  assert.equal(calls.retained + calls.modelLoads + calls.recognizers.length, 0);
});

test('16 kHz PCM recovery sends the same signed samples and chunk boundaries without a decoder', async () => {
  for (const channels of [1, 2]) {
    for (const frames of [1, 4096, 8193, 16000]) {
      const input = wav(frames / 16000, 16000, channels);
      const view = new DataView(await input.arrayBuffer());
      const values = [-32768, 32767, 0, -1, 1, 42, -20181, 985];
      // Reference values decoded by the bundled Chromium AudioContext.
      const reference = [-1, 1, 0, -0.000030517578125, 0.000030518509447574615,
        0.0012817773967981339, -0.615875244140625, 0.03006073087453842];
      const expected = [];
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let channel = 0; channel < channels; channel++) {
          const index = (i + channel * 3) % values.length;
          view.setInt16(44 + (i * channels + channel) * 2, values[index], true);
          sum += reference[index];
        }
        expected.push(Math.fround(sum / channels));
      }
      const { api, calls, timers, context } = fixture({ final: 'open spotify' });
      delete context.window.AudioContext;
      assert.equal(await api.transcribe(input), 'open spotify');
      assert.equal(calls.decoders, 0);
      assert.deepEqual(calls.chunks.flatMap(row => row.samples), expected);
      assert.equal(calls.chunks.length, Math.ceil(frames / 4096));
      assert.ok(calls.chunks.every(row => row.rate === 16000));
      assert.equal(api.getStatus().lastRun.audioSeconds, frames / 16000);
      assert.equal(calls.final, 1);
      assert.equal(calls.removed, 1);
      assert.equal(timers.size, 0);
    }
  }
});

test('cancelling direct PCM recovery does not send later packets or leak its recognizer', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const { api, calls, timers } = fixture({ holdRecognition: true, onRecognizer: started });
  const pending = api.transcribe(wav(60, 16000, 2), { mode: 'commands' });
  const recognizer = await ready;
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  api.cancel();
  await rejected;
  recognizer.emit('result', { event: 'result', result: { text: 'stale' } });
  assert.equal(calls.decoders, 0);
  assert.equal(calls.chunks.length, 1);
  assert.equal(calls.final, 0);
  assert.equal(calls.removed, 1);
  assert.equal(calls.released, 1);
  assert.equal(timers.size, 0);
});

test('invalid native-rate headers and duplicate chunks never reach the model', async () => {
  const { api, calls } = fixture();
  for (const fault of ['size', 'rate', 'align', 'extra']) {
    let bytes = await wav(1, 16000).arrayBuffer();
    if (fault === 'size') new DataView(bytes).setUint32(40, 32001, true);
    if (fault === 'rate') new DataView(bytes).setUint32(28, 1, true);
    if (fault === 'align') new DataView(bytes).setUint16(32, 4, true);
    if (fault === 'extra') {
      const longer = new Uint8Array(bytes.byteLength + 10);
      longer.set(new Uint8Array(bytes));
      longer.set(new Uint8Array(bytes, 36, 4), bytes.byteLength);
      new DataView(longer.buffer).setUint32(bytes.byteLength + 4, 2, true);
      bytes = longer.buffer;
      new DataView(bytes).setUint32(4, bytes.byteLength - 8, true);
    }
    await assert.rejects(api.transcribe({ size: bytes.byteLength, arrayBuffer: async () => bytes }), /WAV|PCM/);
  }
  assert.equal(calls.decoders, 0);
  assert.equal(calls.modelLoads, 0);
});

test('stereo channels are averaged before recognition and silence stays empty', async () => {
  const decoded = { length: 4, duration: 4 / 16000, sampleRate: 16000, numberOfChannels: 2,
    getChannelData: channel => new Float32Array(4).fill(channel ? -0.2 : 0.8) };
  const { api, calls } = fixture({ decoded, final: '' });
  assert.equal(await api.transcribe(wav()), '');
  assert.ok(calls.chunks[0].samples.every(sample => Math.abs(sample - 0.3) < 0.00001));
});

test('command grammar is explicit, covers the complete percentage range, and retains unknown words', async () => {
  const { api, calls, context } = fixture({ final: 'open [unk]' });
  context.window.OlangaNBA = require('../../shared/nba');
  assert.equal(await api.transcribe(wav()), 'open [unk]');
  assert.equal(calls.recognizers[0].grammar, undefined, 'General transcription remains the default');
  assert.equal(await api.transcribe(wav(), { mode: 'commands' }), 'open [unk]', 'Unknown tokens must not be silently repaired');
  const grammar = JSON.parse(calls.recognizers[1].grammar);
  assert.ok(grammar.includes('[unk]'));
  for (const verb of ['play', 'pause', 'resume', 'stop', 'continue']) {
    for (const prefix of ["don't", 'do not', 'never', 'please', "please don't"]) {
      assert.ok(grammar.includes(`${prefix} ${verb} spotify`));
    }
  }
  for (const phrase of ['play a song by', 'the next track by', 'the previous track by', 'in the future']) {
    assert.ok(grammar.includes(phrase), phrase);
  }
  for (const phrase of ['put on spotify', 'put spotify on', 'spotify for me', 'windows volume', 'pc volume',
    'computer audio', 'desktop volume', 'my speakers', 'turn the volume up to', "don't put", 'do not use',
    'if i ask', 'unless i say', "don't un mute", 'do not raise']) assert.ok(grammar.includes(phrase), phrase);
  assert.ok(!grammar.some(phrase => /\b(?:unmute|76ers)\b/.test(phrase)), 'No tokens missing from the bundled speech vocabulary');
  for (const phrase of ['un mute the volume', 'please un mute the volume', 'do not un mute the volume',
    'turn the sound back on', 'how are the sixers doing', 'philadelphia seventy sixers box score']) {
    assert.ok(grammar.includes(phrase), phrase);
  }
  for (const phrase of ['open spotify', 'launch notepad', 'next track', 'pause the music', 'resume playback', 'and then',
    'do not', "don't", 'please do not', 'instead', 'pause the timer', 'resume focus', 'side by side', 'and notepad',
    'all my timers', 'active timers', 'running timers',
    'next tasks', 'my overdue tasks', 'what is due', 'on the left', 'and raise the volume', 'open google docs',
    'and gmail', 'golden state warriors box score', 'on espn in chrome', 'what do you remember',
    'and find the', 'to find the', 'do not find', 'on my kitchen timer', 'on my focus timer',
    'search for the', 'the live game', 'for their last game', 'how long is left', 'is my timer still running',
    'how are the warriors doing', 'when do the lakers play next', 'box scores on e s p n', 'open that box score',
    'put them side by side', 'swap their positions', 'do not swap', 'followed by', 'and another for',
    'raise the volume by', 'at seventy five percent', 'add five minutes to', 'at one hour', 'add thirty seconds to', 'at five minutes',
    'try firefox instead', 'open it in chrome', 'play spotify at twenty percent', 'google docs in edge',
    'mark the second one done', 'check the third task off', 'reopen the first one', 'move the fifth task to',
    'make the fourth one due', 'do not mark', 'do not reopen', 'the sixth',
    'set the volume to zero percent', 'raise the volume to seventy five percent', 'set the volume to one hundred percent',
    'set a timer for seven minutes', 'start a ninety seconds timer']) assert.ok(grammar.includes(phrase), phrase);
  assert.equal(grammar.filter(phrase => /^set the volume to .+ percent$/.test(phrase)).length, 101);
  assert.ok(calls.recognizers[1].grammar.length < 120000);
  assert.equal(api.getStatus().lastRun.mode, 'commands');
  await assert.rejects(api.transcribe(wav(), { mode: 'automatic' }), /Unknown offline/);
});

test('invalid, oversized, or overlong recordings are rejected before audio decode or model work', async () => {
  const { api, calls } = fixture();
  for (const input of [null, { size: 0, arrayBuffer() {} }, { size: 9 * 1024 * 1024, arrayBuffer() { throw new Error('Should not read'); } },
    { size: 44, arrayBuffer: async () => new ArrayBuffer(44) }, wav(61)]) {
    await assert.rejects(api.transcribe(input), /recording|WAV|60 seconds/);
  }
  assert.equal(calls.decoders, 0);
  assert.equal(calls.modelLoads, 0);
  assert.equal(calls.recognizers.length, 0);
});

test('cancellation while decoding settles promptly and never allocates a recognizer when decode returns late', async () => {
  let finishDecode;
  const { api, calls } = fixture({ decodePromise: new Promise(resolve => { finishDecode = resolve; }) });
  const controller = new AbortController();
  const pending = api.transcribe(wav(), { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  controller.abort();
  await rejected;
  finishDecode({});
  await Promise.resolve();
  assert.equal(calls.closed, 1);
  assert.equal(calls.recognizers.length, 0);
  assert.equal(api.getStatus().busy, false);
});

test('decode failures release their context and do not load a model', async () => {
  const failure = Promise.reject(new Error('Unsupported audio encoding'));
  failure.catch(() => {});
  const { api, calls } = fixture({ decodePromise: failure });
  await assert.rejects(api.transcribe(wav()), /Unsupported audio encoding/);
  assert.equal(calls.closed, 1);
  assert.equal(calls.modelLoads, 0);
  assert.match(api.getStatus().lastError, /Unsupported audio encoding/);
  assert.equal(api.getStatus().busy, false);
});

test('a failed decoder close is retried during cleanup and cannot continue with a leaked audio context', async () => {
  const { api, calls } = fixture({ close: attempt => attempt === 1 ? Promise.reject(new Error('Decoder close failed')) : Promise.resolve() });
  await assert.rejects(api.transcribe(wav()), /Decoder close failed/);
  assert.equal(calls.closed, 2); assert.equal(calls.modelLoads, 0); assert.equal(calls.recognizers.length, 0);
  assert.equal(api.getStatus().busy, false); assert.equal(api.getStatus().decoding, false);
});

test('conflicting WAV headers cannot bypass pre-decode duration and format validation', async () => {
  for (const malformed of ['size', 'byteRate', 'duplicateFormat']) {
    let bytes = await wav().arrayBuffer();
    if (malformed === 'size') new DataView(bytes).setUint32(4, 12, true);
    if (malformed === 'byteRate') new DataView(bytes).setUint32(28, 1, true);
    if (malformed === 'duplicateFormat') {
      const extended = new Uint8Array(bytes.byteLength + 24);
      extended.set(new Uint8Array(bytes)); extended.set(new Uint8Array(bytes, 12, 24), bytes.byteLength);
      bytes = extended.buffer;
      new DataView(bytes).setUint32(4, bytes.byteLength - 8, true);
    }
    const { api, calls } = fixture();
    await assert.rejects(api.transcribe({ size: bytes.byteLength, arrayBuffer: async () => bytes }), /WAV|PCM/);
    assert.equal(calls.decoders, 0); assert.equal(calls.modelLoads, 0);
  }
});

test('cancellation releases an active recognizer and a late worker result cannot complete the request', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const { api, calls } = fixture({ holdRecognition: true, onRecognizer: started });
  const pending = api.transcribe(wav());
  const recognizer = await ready;
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  api.cancel();
  await rejected;
  recognizer.emit('result', { event: 'result', result: { text: 'stale command' } });
  assert.equal(calls.removed, 1);
  assert.equal(recognizer.listenerCount, 0);
  assert.equal(calls.final, 0);
});

test('a newer transcription supersedes the old request without the old cleanup clearing its status', async () => {
  const options = { holdRecognition: true };
  const { api, calls } = fixture(options);
  const old = api.transcribe(wav());
  const rejected = assert.rejects(old, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  options.holdRecognition = false;
  const text = await api.transcribe(wav());
  await rejected;
  assert.equal(text, 'raise the volume to seventy five percent');
  assert.equal(calls.recognizers.length, 2);
  assert.equal(calls.removed, 2);
  assert.equal(api.getStatus().busy, false);
});

test('an already-aborted stale call does not cancel the current recognition', async () => {
  const { api, calls } = fixture({ holdRecognition: true });
  const pending = api.transcribe(wav());
  const cancellation = assert.rejects(pending, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(api.transcribe(wav(), { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls.removed, 0);
  assert.equal(api.getStatus().busy, true);
  api.cancel();
  await cancellation;
});

test('worker failure and missing results both settle and release resources', async () => {
  for (const timeout of [false, true]) {
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const { api, calls, timers } = fixture({ holdRecognition: true, onRecognizer: started });
    const pending = api.transcribe(wav());
    const rejected = assert.rejects(pending, timeout ? /too long/ : /native recognition failed/);
    const recognizer = await ready;
    if (timeout) [...timers.values()][0]();
    else recognizer.emit('error', { error: 'native recognition failed' });
    await rejected;
    assert.equal(calls.removed, 1);
    assert.equal(calls.closed, 1);
    assert.equal(timers.size, 0);
    assert.equal(api.getStatus().busy, false);
  }
});

test('fatal worker and model errors settle active transcription without waiting for its deadline', async () => {
  for (const source of ['worker-error', 'worker-messageerror', 'model-error']) {
    const { api, model, calls, timers } = fixture({ holdRecognition: true });
    const pending = api.transcribe(wav());
    const rejected = assert.rejects(pending, /offline speech worker stopped|model crashed/);
    await new Promise(resolve => setImmediate(resolve));
    if (source === 'model-error') model.emit('error', { error: 'model crashed' });
    else model.worker.emit(source.slice(7), {});
    await rejected;
    assert.equal(calls.removed, 1); assert.equal(model.listenerCount, 0); assert.equal(model.worker.listenerCount, 0);
    assert.equal(timers.size, 0); assert.equal(api.getStatus().busy, false);
  }
});

test('an error from a removed recognizer cannot retire the model or cancel another transcription', async () => {
  const models = [];
  class Model extends EventTarget {
    constructor() {
      super();
      this.recognizers = new Map([['active', {}]]);
      this.worker = Object.assign(new EventTarget(), { terminate: () => { this.terminated = true; } });
      models.push(this);
    }
  }
  const context = { window: { Vosk: { Model } }, voskModel: null, isVoskReady: false,
    console: { log() {} }, setTimeout: () => 1, clearTimeout() {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/voice.js'), 'utf8'), context);
  for (const id of [undefined, '', 'active']) {
    const pending = context.initVosk();
    const model = models.at(-1);
    model.ready = true;
    model.dispatchEvent(new CustomEvent('load', { detail: { result: true } }));
    assert.equal(await pending, model);
    let errors = 0;
    model.addEventListener('error', () => errors++);
    const fail = recognizerId => model.dispatchEvent(new CustomEvent('error', {
      detail: { event: 'error', recognizerId, error: 'decoder failure' }
    }));
    fail('retired');
    assert.equal(context.voskModel, model);
    assert.ok(context.isVoskReady && !model.terminated);
    assert.equal(errors, 0);
    fail(id);
    assert.equal(context.voskModel, null);
    assert.equal(context.isVoskReady, false);
    assert.equal(model.terminated, true);
    assert.equal(errors, 1);
  }
});

test('shared model loading is keyless, deduplicated, and failure leaves a retryable loader', async () => {
  const models = [];
  const timers = new Map();
  let nextTimer = 0;
  class Model extends Events {
    constructor(url) { super(); this.url = url; this.worker = Object.assign(new Events(), { terminate: () => { this.terminated = true; } }); models.push(this); }
  }
  const context = { window: { Vosk: { Model } }, voskModel: null, isVoskReady: false,
    console: { log() {} }, setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; }, clearTimeout: id => timers.delete(id) };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/voice.js'), 'utf8'), context);
  const first = context.initVosk(), second = context.initVosk();
  assert.equal(models.length, 1);
  assert.equal(models[0].url, 'olanga-asset://local/vosk-model-v2.tar.gz');
  const failures = Promise.all([assert.rejects(first, /missing model/), assert.rejects(second, /missing model/)]);
  models[0].emit('error', { error: 'missing model' });
  await failures;
  assert.equal(models[0].terminated, true);
  assert.equal(models[0].listenerCount, 0);
  const retry = context.initVosk();
  models[1].ready = true;
  models[1].emit('load', { result: true });
  assert.equal(await retry, models[1]);
  assert.equal(await context.initVosk(), models[1]);
  assert.equal(context.isVoskReady, true);
  assert.equal(models.length, 2);
  assert.equal(timers.size, 0);
  models[1].worker.emit('error', {});
  assert.equal(context.voskModel, null); assert.equal(context.isVoskReady, false);
  assert.equal(models[1].terminated, true); assert.equal(models[1].listenerCount, 0); assert.equal(models[1].worker.listenerCount, 0);
  const failedRetry = context.initVosk();
  const rejected = assert.rejects(failedRetry, /offline speech worker stopped/);
  models[2].worker.emit('messageerror', {});
  await rejected;
  assert.equal(models[2].terminated, true); assert.equal(models[2].listenerCount, 0); assert.equal(models[2].worker.listenerCount, 0);
  assert.equal(timers.size, 0);
});

function microphoneFixture(options = {}) {
  const calls = { requests: 0, contexts: 0, stopped: 0, closed: 0, recognizers: 0, removed: 0, fed: 0, monitors: 0, errors: [], instances: [], recordings: [] };
  const track = { enabled: true, listeners: new Map(), stop() { calls.stopped++; }, addEventListener(name, callback) { this.listeners.set(name, callback); }, removeEventListener(name) { this.listeners.delete(name); } };
  const stream = { active: true, getTracks: () => [track] };
  const node = () => ({ connect() {}, disconnect() {} });
  class AudioContext {
    constructor() { calls.contexts++; this.sampleRate = 16000; this.state = 'running'; }
    createAnalyser() { return node(); }
    createScriptProcessor() { return node(); }
    createMediaStreamSource() { return node(); }
    createGain() { if (options.failGraph) throw new Error('Audio graph unavailable'); return { ...node(), gain: {} }; }
    close() { calls.closed++; this.state = 'closed'; return Promise.resolve(); }
  }
  const context = {
    window: {}, console: { log() {}, error() {}, warn() {} }, navigator: { mediaDevices: { getUserMedia() { calls.requests++; return options.streamPromise || Promise.resolve(stream); } } },
    AudioContext, Float32Array, Blob, setTimeout, clearTimeout, micStream: null, audioContext: null, analyser: null, scriptNode: null, voskRecognizer: null,
    voskModel: { ready: true, KaldiRecognizer: class {
      constructor() { calls.recognizers++; this.handlers = {}; calls.instances.push(this); }
      setWords() {} on(name, callback) { this.handlers[name] = callback; } remove() { calls.removed++; }
      acceptWaveformFloat() { if (options.failFeed) throw new Error('Recognizer failed'); calls.fed++; }
    } },
    isVoskReady: true, isMicMuted: false, isWakeWordCapturing: false, isRecording: false, pcmChunks: [], currentState: 'thinking',
    State: { IDLE: 'idle', THINKING: 'thinking', SPEAKING: 'speaking', LISTENING: 'listening' }, setState: state => { context.currentState = state; },
    showError: error => calls.errors.push(error), cancelAnimationFrame() {}, processAudioBlobWithGemini: blob => calls.recordings.push(blob)
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/voice.js'), 'utf8'), context);
  context.monitorAudio = () => { calls.monitors++; };
  return { context, calls, stream, track };
}

test('command preparation follows the connected microphone, voice mode and mute state', async () => {
  const { context, track } = microphoneFixture();
  const models = [];
  let mode = 'cloud';
  context.window.OlangaWorkspace = { speechInput: () => mode };
  context.window.OlangaOfflineSpeech = { setCommandPreparation(model) { models.push(model); } };
  await context.initMicrophone();
  assert.equal(models.at(-1), null);
  mode = 'offline-general';
  context.refreshCommandPreparation();
  assert.equal(models.at(-1), null);
  mode = 'offline';
  context.refreshCommandPreparation();
  assert.equal(models.at(-1), context.voskModel);
  context.isMicMuted = true;
  context.refreshMicrophoneActivity();
  assert.equal(models.at(-1), null);
  context.isMicMuted = false;
  await context.refreshMicrophoneActivity();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(models.at(-1), context.voskModel);
  track.listeners.get('ended')();
  assert.equal(models.at(-1), null);
});

test('a crashed shared worker releases wake recognition and an explicit retry reuses the microphone graph', async () => {
  const { context, calls } = microphoneFixture();
  const Recognizer = context.voskModel.KaldiRecognizer;
  const models = [];
  class Model extends Events {
    constructor() {
      super(); this.ready = false; this.KaldiRecognizer = Recognizer;
      this.worker = Object.assign(new Events(), { terminate: () => { this.terminated = true; } });
      models.push(this);
    }
  }
  context.window.Vosk = { Model }; context.voskModel = null; context.isVoskReady = false;
  context.setTimeout = setTimeout; context.clearTimeout = clearTimeout;
  const first = context.initVosk(); models[0].ready = true; models[0].emit('load', { result: true }); await first;
  await context.initMicrophone();
  models[0].worker.emit('error', {});
  assert.equal(context.voskModel, null); assert.equal(context.voskRecognizer, null); assert.equal(context.isVoskReady, false);
  assert.equal(calls.removed, 1); assert.equal(calls.stopped, 0); assert.equal(calls.errors.length, 0);
  assert.ok(vm.runInContext('microphoneResources.wakeRecovery', context));
  const retry = context.initVosk(); models[1].ready = true; models[1].emit('load', { result: true }); await retry;
  await context.initMicrophone();
  assert.equal(calls.requests, 1); assert.equal(calls.contexts, 1); assert.equal(calls.recognizers, 2);
  assert.equal(calls.monitors, 1); assert.equal(context.currentState, 'thinking');
  assert.equal(vm.runInContext('microphoneResources.wakeRecovery', context), null, 'explicit recovery supersedes the delayed attempt');
});

test('concurrent and repeated microphone initialization reuses resources without changing an active request', async () => {
  let allowMicrophone;
  const { context, calls, stream } = microphoneFixture({ streamPromise: new Promise(resolve => { allowMicrophone = resolve; }) });
  const first = context.initMicrophone(), second = context.initMicrophone();
  assert.equal(calls.requests, 1);
  allowMicrophone(stream);
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(await context.initMicrophone(), true);
  assert.equal(calls.contexts, 1);
  assert.equal(calls.recognizers, 1);
  assert.equal(calls.monitors, 1);
  assert.equal(context.currentState, 'thinking');
  const event = { inputBuffer: { getChannelData: () => new Float32Array([0.25]) } };
  context.currentState = 'idle'; context.isMicMuted = true; context.isRecording = true;
  context.scriptNode.onaudioprocess(event);
  assert.equal(calls.fed, 0);
  assert.equal(context.pcmChunks.length, 0);
  context.isMicMuted = false;
  context.scriptNode.onaudioprocess(event);
  assert.equal(calls.fed, 1);
  assert.equal(context.pcmChunks.length, 1);
});

test('microphone initialization failure releases partial resources and a retry starts exactly one working graph', async () => {
  const options = { failGraph: true };
  const { context, calls } = microphoneFixture(options);
  assert.equal(await context.initMicrophone(), false);
  assert.equal(calls.stopped, 1);
  assert.equal(calls.closed, 1);
  assert.equal(calls.removed, 1);
  assert.equal(calls.monitors, 0);
  assert.equal(context.micStream, null);
  assert.equal(context.audioContext, null);
  assert.equal(context.voskRecognizer, null);
  options.failGraph = false;
  assert.equal(await context.initMicrophone(), true);
  assert.equal(await context.initMicrophone(), true);
  assert.equal(calls.requests, 2);
  assert.equal(calls.contexts, 2);
  assert.equal(calls.recognizers, 2);
  assert.equal(calls.monitors, 1);
  assert.equal(calls.errors.length, 1);
  assert.equal(context.currentState, 'thinking');
});

test('microphone permission resolving after mute leaves its track disabled and creates no wake recognizer', async () => {
  let permit;
  const { context, calls, stream, track } = microphoneFixture({ streamPromise: new Promise(resolve => { permit = resolve; }) });
  const pending = context.initMicrophone();
  context.isMicMuted = true; permit(stream); await pending;
  assert.equal(track.enabled, false); assert.equal(calls.recognizers, 0);
  assert.equal(context.currentState, 'thinking');
});

test('replaced wake recognizer callbacks cannot inject old input after mute or recovery', async () => {
  const { context, calls } = microphoneFixture(); const heard = [];
  context.handleVoskResult = text => heard.push(text);
  await context.initMicrophone(); const first = calls.instances[0];
  context.isMicMuted = true; context.resetMicrophoneRecognition();
  context.isMicMuted = false; context.resetMicrophoneRecognition();
  first.handlers.result({ result: { text: 'stale command' } });
  first.handlers.partialresult({ result: { partial: 'stale wake word' } });
  calls.instances[1].handlers.result({ result: { text: 'fresh command' } });
  assert.deepEqual(heard, ['fresh command']); assert.equal(calls.removed, 1);
});

test('wake recognizer errors release the failed instance and allow an explicit retry', async () => {
  for (const synchronous of [false, true]) {
    const options = { failFeed: synchronous };
    const { context, calls } = microphoneFixture(options); await context.initMicrophone();
    if (synchronous) {
      context.currentState = 'idle';
      context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array([.1]) } });
    } else calls.instances[0].handlers.error({ error: 'Worker recognition failed' });
    assert.equal(calls.removed, 1); assert.equal(context.voskRecognizer, null); assert.equal(calls.errors.length, 0);
    assert.ok(vm.runInContext('microphoneResources.wakeRecovery', context));
    options.failFeed = false; context.resetMicrophoneRecognition();
    assert.equal(calls.recognizers, 2); assert.notEqual(context.voskRecognizer, null);
  }
});

test('a crashed voice model recovers once on the same session, including a deferred listener', async () => {
  for (const deferred of [false, true]) for (const reason of ['normal', 'mute', 'close', 'failed']) {
    const { calls, context: c } = microphoneFixture();
    const Recognizer = c.voskModel.KaldiRecognizer, models = [];
    let retry;
    c.setTimeout = (fn, ms) => { if (ms === 350) retry = fn; return 1; };
    c.clearTimeout = () => {};
    class Model extends Events {
      constructor() {
        super(); this.ready = false; this.KaldiRecognizer = Recognizer;
        this.worker = Object.assign(new Events(), { terminate: () => { this.terminated = true; } });
        models.push(this);
      }
    }
    c.window.Vosk = { Model }; c.voskModel = null; c.isVoskReady = false;
    const loading = c.initVosk(); models[0].ready = true; models[0].emit('load', { result: true }); await loading;
    await c.initMicrophone();
    c.currentState = 'idle';
    if (deferred) c.resetMicrophoneRecognition({ deferWake: true });
    models[0].worker.emit('error', {});
    assert.equal(models[0].terminated, true);
    assert.equal(c.voskRecognizer, null);
    const reconnecting = retry();
    assert.equal(models.length, 2);
    if (reason === 'mute') { c.isMicMuted = true; c.resetMicrophoneRecognition(); }
    if (reason === 'close') c.stopUnavailableSpeechInput();
    models[1].ready = reason !== 'failed'; models[1].emit('load', { result: models[1].ready });
    await reconnecting;
    assert.equal(calls.requests, 1);
    assert.equal(calls.contexts, 1);
    assert.equal(calls.recordings.length, 0);
    if (reason === 'normal') {
      assert.ok(c.voskRecognizer);
      assert.equal(calls.recognizers, 2);
      retry = null;
      models[1].worker.emit('error', {});
      assert.equal(retry, null, 'a persistent failure cannot create a restart loop');
      assert.match(calls.errors[0], /Select your speech input again/);
    } else {
      assert.equal(c.voskRecognizer, null);
      assert.equal(calls.errors.length, reason === 'failed' ? 1 : 0);
    }
  }
});

test('only reviewed push-to-talk commands can reuse a verified silent tail', async () => {
  for (const [mode, quick, rate, reuse] of [
    ['offline', false, 16000, true], ['offline', true, 16000, false],
    ['offline', false, 48000, false], ['offline-general', false, 16000, false]
  ]) {
    const { context } = microphoneFixture();
    await context.initMicrophone();
    context.audioContext.sampleRate = rate;
    let capture;
    context.window.OlangaWorkspace = { speechInput: () => mode, quickSpeech: () => quick };
    context.window.OlangaOfflineSpeech = { startCapture(options) {
      capture = options;
      return { push() {}, cancel() {} };
    } };
    context.currentState = 'listening';
    context.startRecording({ pushToTalk: true });
    assert.equal(capture.pushShortcut, quick);
    assert.equal(typeof capture.canReuseEndpoint === 'function', reuse);
    if (reuse) {
      for (let i = 0; i < 8; i++) context.pcmChunks.push(new Float32Array(1024));
      assert.equal(capture.canReuseEndpoint(4096), true);
      context.pcmChunks.at(-1)[500] = .002;
      assert.equal(capture.canReuseEndpoint(4096), false);
    }
    context.cancelRecording();
  }
});

test('streamed local input replaces duplicate recognition, ignores stale callbacks and releases on disconnect', async () => {
  const { context, calls, track } = microphoneFixture();
  await context.initMicrophone();
  const push = () => context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(0.5) } });
  const streams = [];
  context.window.OlangaWorkspace = { speechInput: () => 'offline', quickSpeech: () => true };
  context.window.OlangaOfflineSpeech = { startCapture(options) {
    const stream = { options, samples: 0, push(chunk) { this.samples += chunk.length; }, cancel() { this.cancelled = true; } };
    streams.push(stream);
    return stream;
  } };
  context.currentState = 'listening';
  context.startRecording(); push();
  assert.equal(streams[0].options.mode, 'commands');
  assert.equal(streams[0].options.pushShortcut, false);
  assert.equal(calls.fed, 0);
  assert.equal(streams[0].samples, 1024);
  streams[0].options.onText('pause', false);
  assert.equal(context.getLiveTranscript(), 'pause');
  context.cancelRecording(); context.startRecording({ pushToTalk: true });
  assert.equal(streams[1].options.pushShortcut, true);
  assert.ok(streams[0].cancelled);
  streams[0].options.onText('play', true);
  assert.equal(context.getLiveTranscript(), '');
  push(); track.listeners.get('ended')();
  assert.ok(streams[1].cancelled);
  assert.equal(calls.recordings.length, 0);
});

test('the command recognizer yields to a fresh wake listener on idle or the first permitted interruption', async () => {
  for (const interrupt of [true, false]) {
    const { context, calls } = microphoneFixture();
    await context.initMicrophone();
    const push = () => context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(0.4) } });
    const heard = [];
    context.handleVoskResult = text => heard.push(text);
    context.bargeInEnabled = interrupt;
    context.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
    context.window.OlangaOfflineSpeech = { startCapture() { return { push() {}, cancel() {} }; } };
    context.currentState = 'listening';
    context.startRecording(); push();
    assert.equal(calls.recognizers, 1);
    assert.equal(calls.removed, 1);
    assert.equal(calls.fed, 0);
    calls.instances[0].handlers.result({ result: { text: 'stale wake' } });
    context.stopRecording(); push();
    assert.equal(calls.recognizers, interrupt ? 2 : 1);
    assert.equal(calls.fed, interrupt ? 1 : 0);
    context.currentState = 'idle';
    push(); push();
    assert.equal(calls.recognizers, interrupt ? 3 : 2);
    assert.equal(calls.removed, interrupt ? 2 : 1);
    assert.equal(calls.fed, interrupt ? 3 : 2);
    if (interrupt) {
      calls.instances[1].handlers.result({ result: { text: 'old interruption' } });
      assert.deepEqual(heard, []);
    }
    calls.instances.at(-1).handlers.result({ result: { text: 'new wake' } });
    assert.deepEqual(heard, ['new wake']);
    assert.equal(calls.requests, 1);
  }
});

test('idle digital silence stops worker traffic after the endpoint tail, without gating quiet speech or recording', async () => {
  const { context, calls } = microphoneFixture(); await context.initMicrophone();
  const push = (amplitude = 0) => context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1600).fill(amplitude) } });
  context.currentState = 'idle';
  for (let i = 0; i < 600; i++) push();
  assert.equal(calls.fed, 15);
  push(0.000001);
  assert.equal(calls.fed, 16);
  assert.equal(vm.runInContext('microphoneResources.recognizerStartFrame', context), 585 * 1600);
  for (let i = 0; i < 20; i++) push();
  assert.equal(calls.fed, 31);
  context.currentState = 'listening'; context.startRecording();
  for (let i = 0; i < 20; i++) push();
  assert.equal(calls.fed, 51);
  assert.equal(context.pcmChunks.length, 20);
  context.cancelRecording();
});

test('microphone disconnection discards recording data, releases the graph, and cannot submit stale audio', async () => {
  const { context, calls, track } = microphoneFixture(); await context.initMicrophone();
  context.currentState = 'listening'; assert.equal(context.startRecording(), true);
  context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array([.1, .2]) } });
  track.listeners.get('ended')();
  assert.equal(context.isRecording, false); assert.equal(context.pcmChunks.length, 0);
  assert.equal(context.audioContext, null); assert.equal(context.micStream, null);
  assert.equal(calls.closed, 1); assert.equal(calls.removed, calls.recognizers, 'Every wake/recording recognizer is released'); assert.equal(track.listeners.size, 0);
  context.stopRecording(); assert.equal(calls.recordings.length, 0); assert.equal(context.currentState, 'idle');
});

test('continuous input submits one bounded 60-second recording and releases its PCM buffer', async () => {
  const { context, calls } = microphoneFixture(); await context.initMicrophone();
  context.currentState = 'listening'; context.startRecording();
  const samples = new Float32Array(16000).fill(.1);
  for (let second = 0; second < 65; second++) context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => samples } });
  assert.equal(calls.recordings.length, 1); assert.equal(calls.recordings[0].size, 44 + 60 * 16000 * 2);
  assert.equal(context.isRecording, false); assert.equal(context.pcmChunks.length, 0); assert.equal(context.currentState, 'thinking');
  const wav = new DataView(await calls.recordings[0].arrayBuffer());
  assert.equal(wav.getUint32(24, true), 16000); assert.equal(wav.getUint32(40, true), 60 * 16000 * 2);
});

test('muted or disconnected recording paths never submit retained audio', async () => {
  const { context, calls, stream } = microphoneFixture(); await context.initMicrophone();
  context.currentState = 'listening'; context.isMicMuted = true;
  assert.equal(context.startRecording(), false); assert.equal(context.isRecording, false);
  context.isMicMuted = false; context.currentState = 'listening'; context.startRecording();
  context.pcmChunks = [new Float32Array([.1])]; stream.active = false;
  context.stopRecording();
  assert.equal(calls.recordings.length, 0); assert.equal(context.pcmChunks.length, 0); assert.equal(context.currentState, 'idle');
});

test('wake enrollment cancels the prior request and does not treat typed-phrase setup as wake listening', () => {
  const { context } = microphoneFixture(); let cancelled = 0, recordings = 0;
  Object.assign(context, {
    cancelAssistantRequest() { cancelled++; }, document: { getElementById: () => null, querySelector: () => null },
    lastIdleTime: 0, PRESET_WAKE_WORDS: ['hey'], userText: {}, transcriptUser: { classList: { remove() {} } }, transcriptAi: { classList: { add() {} } }
  });
  context.startRecording = () => { recordings++; return true; };
  context.openWakeWordCaptureScreen(); context.handleVoskResult('hey', true);
  assert.equal(cancelled, 1); assert.equal(recordings, 0);
  context.cancelWakeWordCapture({ returnToSettings: false }); context.handleVoskResult('hey', true);
  assert.equal(recordings, 1);
});

test('a failed custom wake-word save cannot leave an unsaved active phrase behind', () => {
  const { context, calls } = microphoneFixture();
  Object.assign(context, { customWakeWordGroups: [], normalizeWakePhrase: text => text.trim().toLowerCase(),
    addCustomWakeWordGroup(phrases) { context.customWakeWordGroups.push({ phrases }); throw new Error('Storage full'); }
  });
  vm.runInContext("wakeCaptureIntended = 'hello assistant'; wakeCaptureSamples = ['hello assistant']; isWakeWordCapturing = true;", context);
  context.finishWakeWordCapture();
  assert.equal(context.customWakeWordGroups.length, 0); assert.equal(context.isWakeWordCapturing, true);
  assert.match(calls.errors[0], /could not be saved/);
});
