const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const endpoint = require('../../shared/voice-endpoint');

class Events {
  constructor() { this.listeners = new Map(); }
  addEventListener(name, callback) { if (!this.listeners.has(name)) this.listeners.set(name, new Set()); this.listeners.get(name).add(callback); }
  removeEventListener(name, callback) { this.listeners.get(name)?.delete(callback); }
  emit(name, detail) { for (const callback of [...(this.listeners.get(name) || [])]) callback({ type: name, detail }); }
}

function fixture({ muted = false, legacy = false, workletSetup, captureFailure = false } = {}) {
  const calls = { models: [], recognizers: [], contexts: [], requests: 0, terminated: 0, removed: 0, errors: [], analyses: [], waveWrites: 0, accepted: 0, stopped: 0 };
  const timers = new Map(), frames = new Map(); let sequence = 0, visible = true, visibilityListener, screenHidden = false, screenListener;
  const node = () => ({ connect() {}, disconnect() {} });
  class Context {
    constructor() { this.sampleRate = 16000; this.state = 'running'; if (workletSetup) this.audioWorklet = { addModule: typeof workletSetup === 'function' ? workletSetup : () => workletSetup }; calls.contexts.push(this); }
    createAnalyser() { return { ...node(), getByteTimeDomainData: samples => { calls.analyses.push(samples); samples.fill(128); } }; }
    createScriptProcessor() { return node(); }
    createMediaStreamSource() { return node(); }
    createGain() { return { ...node(), gain: {} }; }
    close() { this.state = 'closed'; return Promise.resolve(); }
    suspend() { this.state = 'suspended'; return Promise.resolve(); }
    resume() { this.state = 'running'; return Promise.resolve(); }
  }
  class Recognizer extends Events {
    constructor() { super(); this.handlers = {}; calls.recognizers.push(this); }
    setWords() {} on(name, handler) { this.handlers[name] = handler; }
    remove() { calls.removed++; }
    acceptWaveformFloat() { calls.accepted++; }
  }
  class Model extends Events {
    constructor() {
      super(); this.ready = false; this.KaldiRecognizer = Recognizer;
      this.worker = Object.assign(new Events(), { terminate: () => { calls.terminated++; } });
      calls.models.push(this);
    }
    load() { this.ready = true; this.emit('load', { result: true }); }
  }
  let track;
  const createStream = () => {
    const current = { enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; calls.stopped++; }, addEventListener(name, callback) { this[name] = callback; }, removeEventListener(name) { delete this[name]; } };
    track = current;
    return { get active() { return current.readyState === 'live'; }, getTracks: () => [current] };
  };
  const context = vm.createContext({
    window: { Vosk: { Model }, OlangaVisibility: { isVisible: () => visible, subscribe: listener => { visibilityListener = listener; listener(); return () => {}; } } },
    console: { log() {}, error() {} }, Float32Array, Uint8Array, AudioContext: Context,
    AudioWorkletNode: class { constructor() { Object.assign(this, node()); this.port = { postMessage() {} }; } },
    navigator: { mediaDevices: { getUserMedia: async () => { calls.requests++; if (captureFailure) throw new Error('Fixture capture unavailable'); return createStream(); }, addEventListener(type, fn) { if (type === 'devicechange') calls.deviceChange = fn; } } },
    mainScreen: { classList: { contains: () => screenHidden } },
    MutationObserver: class { constructor(callback) { screenListener = callback; } observe() {} },
    setTimeout: (callback, ms) => { timers.set(++sequence, { callback, ms }); return sequence; }, clearTimeout: id => timers.delete(id),
    requestAnimationFrame: callback => { frames.set(++sequence, callback); return sequence; }, cancelAnimationFrame: id => frames.delete(id),
    isMicMuted: muted, isVoskReady: false, voskModel: null, voskRecognizer: null, micStream: null, audioContext: null, analyser: null, scriptNode: null,
    isRecording: false, isWakeWordCapturing: false, pcmChunks: [], currentRMS: 0, hasSpokenDuringRecording: false, followUpTimer: null, SILENCE_DURATION: 1500, SPEECH_THRESHOLD: 6,
    currentState: 'idle', State: { IDLE: 'idle', LISTENING: 'listening', THINKING: 'thinking', SPEAKING: 'speaking' },
    waveBars: { classList: { toggle(name, enabled) { if (name === 'wave-sampled') calls.sampling = enabled; } } },
    waveBarEls: [{ style: { value: '', get transform() { return this.value; }, set transform(value) { this.value = value; calls.waveWrites++; } } }],
    setState: value => { context.currentState = value; context.refreshMicrophoneMonitor?.(); }, showError: message => calls.errors.push(message),
    ...(legacy ? {} : { OlangaVoiceEndpoint: endpoint })
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/voice.js'), 'utf8'), context);
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return { context, calls, timers, frames, get track() { return track; }, settle,
    async start() { const pending = context.initVosk({ microphone: true }); calls.models.at(-1)?.load(); await pending; await context.initMicrophone(); },
    mute(value) { context.isMicMuted = value; if (track) track.enabled = !value; context.refreshMicrophoneActivity(); },
    expireIdle() { for (const [id, timer] of [...timers]) if (timer.ms === 5000) { timers.delete(id); timer.callback(); } },
    visible(value) { visible = value; visibilityListener?.(); },
    screen(value) { screenHidden = !value; screenListener?.(); },
    frame() { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(); }
  };
}

test('configured startup makes push-to-talk available while the model loads and catches up only the current recording', async () => {
  const f = fixture(), c = f.context;
  const sent = [];
  c.window.OlangaWorkspace = { speechInput: () => 'offline' };
  c.window.OlangaOfflineSpeech = {
    startCapture: () => c.voskModel?.ready ? { push: data => sent.push(data[0]), cancel() {} } : null
  };
  const boot = c.startConfiguredVoice();
  assert.equal(f.calls.models.length, 1);
  assert.equal(f.calls.requests, 1);
  await f.settle();
  assert.equal(c.isVoskReady, false);
  assert.equal(c.micStream.active, true);
  const feed = amplitude => c.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(amplitude) } });
  c.setState('listening');
  c.startRecording({ pushToTalk: true });
  feed(.125);
  c.cancelRecording();
  c.startRecording({ pushToTalk: true });
  feed(.25);
  feed(.5);
  assert.deepEqual(sent, []);
  f.calls.models[0].load();
  await boot;
  await f.settle();
  feed(.75);
  assert.deepEqual(sent, [.25, .5, .75]);
  assert.equal(c.currentState, 'listening');
  assert.equal(c.voskRecognizer, null);
  assert.equal(f.calls.models.length, 1);
  c.cancelRecording(); c.setState('idle');
  feed(.125);
  assert.equal(f.calls.accepted, 1, 'wake recognition works after the first command');
});

test('muted and manual startup request neither native input nor a decoder', async () => {
  for (const manual of [false, true]) {
    const f = fixture({ muted: !manual }), c = f.context;
    if (manual) c.setTalkOnDemand(true);
    await c.startConfiguredVoice();
    assert.equal(f.calls.requests, 0);
    assert.equal(f.calls.models.length, 0);
    assert.equal(c.window.OlangaAudioInput.snapshot().voiceEnabled, true);
    assert.equal(c.micStream, null);
  }
});

test('an interrupted cold start cannot revive capture after a key is removed or a recognizer fails', async () => {
  for (const fail of [true, false]) {
    const f = fixture(), c = f.context;
    c.window.OlangaWorkspace = { speechInput: () => 'offline' };
    const boot = c.startConfiguredVoice();
    await f.settle();
    assert.equal(f.track.readyState, 'live');
    if (fail) f.calls.models[0].emit('error', { error: 'Voice failed' });
    else { c.stopUnavailableSpeechInput(); f.calls.models[0].load(); }
    await boot; await f.settle(); f.expireIdle();
    assert.equal(c.micStream, null);
    assert.equal(f.track.readyState, 'ended');
    assert.equal(c.voskRecognizer, null);
    assert.equal(c.voskModel, null);
    assert.equal(f.calls.errors.length, fail ? 1 : 0);
  }
});

test('muted startup loads no model or microphone and unmute initializes one reusable graph', async () => {
  const f = fixture({ muted: true }); await f.start();
  assert.equal(f.calls.models.length, 0); assert.equal(f.calls.requests, 0); assert.equal(f.frames.size, 0);
  f.mute(false); f.mute(false);
  assert.equal(f.calls.models.length, 1); f.calls.models[0].load(); await f.settle();
  assert.equal(f.calls.requests, 1); assert.equal(f.calls.contexts.length, 1);
  assert.equal(f.context.isMicMuted, false); assert.equal(f.context.audioContext.state, 'running');
  assert.equal(f.frames.size, 0); assert.deepEqual(f.calls.errors, []);
});

test('sustained mute releases native capture and unmute reloads model and capture concurrently', async () => {
  const f = fixture(); await f.start(); const graph = f.context.audioContext, track = f.track;
  f.mute(true);
  assert.equal(graph.state, 'suspended'); assert.equal(f.context.voskRecognizer, null); assert.equal(f.frames.size, 0);
  f.expireIdle();
  assert.equal(f.calls.terminated, 1); assert.equal(f.context.voskModel, null); assert.equal(f.context.isVoskReady, false);
  assert.equal(track.readyState, 'ended'); assert.equal(graph.state, 'closed');
  assert.equal(f.context.micStream, null); assert.equal(f.context.audioContext, null);
  f.expireIdle(); assert.equal(f.calls.stopped, 1, 'An old timer cannot close capture twice');
  f.mute(false);
  assert.equal(f.calls.models.length, 2); assert.equal(f.calls.requests, 2, 'Capture opens while the model is loading');
  f.calls.models[1].load(); await f.settle();
  assert.notEqual(f.context.audioContext, graph); assert.equal(f.context.audioContext.state, 'running');
  assert.equal(f.track.readyState, 'live'); assert.equal(f.track.enabled, true);
  assert.equal(f.context.isVoskReady, true); assert.notEqual(f.context.voskRecognizer, null);
  assert.equal(f.frames.size, 0); assert.deepEqual(f.calls.errors, []);
});

test('push-to-talk preserves the first words while the wake model reloads after a sustained mute', async () => {
  const f = fixture(); await f.start(); f.mute(true); f.expireIdle();
  f.mute(false); await f.settle();
  assert.equal(f.context.audioContext.state, 'running'); assert.equal(f.context.isVoskReady, false);
  f.context.currentState = 'listening'; assert.equal(f.context.startRecording(), true);
  const samples = new Float32Array(1024).fill(.1);
  f.context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => samples } });
  assert.equal(f.context.pcmChunks.length, 1); assert.deepEqual(f.context.pcmChunks[0], samples);
  f.calls.models[1].load(); await f.settle();
  assert.equal(f.context.currentState, 'listening'); assert.equal(f.context.isRecording, true); assert.equal(f.context.pcmChunks.length, 1);
  assert.equal(f.context.isVoskReady, true); assert.notEqual(f.context.voskRecognizer, null); assert.deepEqual(f.calls.errors, []);
});

test('short mute toggles retain the warm model and offline users prevent worker termination until released', async () => {
  const f = fixture(); await f.start();
  f.mute(true); f.mute(false); await f.settle(); f.expireIdle();
  assert.equal(f.calls.models.length, 1); assert.equal(f.calls.terminated, 0);
  const release = f.context.retainVoskModel(); f.mute(true); f.expireIdle();
  assert.equal(f.calls.terminated, 0);
  release(); release(); f.expireIdle();
  assert.equal(f.calls.terminated, 1); assert.equal(vm.runInContext('voskModelUsers', f.context), 0);
});

test('muting during parallel reload disables late capture and releases its unused resources', async () => {
  const f = fixture({ muted: true }); await f.start(); f.mute(false); f.mute(true);
  f.calls.models[0].load(); await f.settle();
  assert.equal(f.calls.requests, 1); assert.equal(f.context.isMicMuted, true);
  assert.equal(f.track.enabled, false); assert.equal(f.context.audioContext.state, 'suspended');
  assert.equal(f.context.voskRecognizer, null);
  f.expireIdle(); assert.equal(f.calls.terminated, 1); assert.equal(f.calls.stopped, 1);
  assert.equal(f.context.micStream, null); assert.deepEqual(f.calls.errors, []);
});

test('mute wins a pending AudioContext resume and stale recognizer callbacks remain inert', async () => {
  const f = fixture(); await f.start(); const old = f.calls.recognizers[0]; let complete, heard = 0;
  f.context.handleVoskResult = () => { heard++; };
  f.mute(true);
  f.context.audioContext.resume = () => new Promise(resolve => { complete = () => { f.context.audioContext.state = 'running'; resolve(); }; });
  f.mute(false); await f.settle(); assert.equal(typeof complete, 'function'); f.mute(true); complete(); await f.settle();
  old.handlers.result({ result: { text: 'old command' } });
  assert.equal(heard, 0); assert.equal(f.context.audioContext.state, 'suspended'); assert.equal(f.context.isMicMuted, true);
});

test('unmute waits for an in-flight suspension before resuming so a late suspend cannot strand capture', async () => {
  const f = fixture(); await f.start(); let complete;
  f.context.audioContext.suspend = () => new Promise(resolve => { complete = () => { f.context.audioContext.state = 'suspended'; resolve(); }; });
  f.mute(true); f.mute(false); await f.settle();
  assert.equal(typeof complete, 'function'); complete(); await f.settle();
  assert.equal(f.context.audioContext.state, 'running'); assert.equal(f.context.isMicMuted, false); assert.deepEqual(f.calls.errors, []);
});

test('an early worklet flush waits for the audio clock and a late device restart cannot replace clean capture', async () => {
  for (const delayed of [false, true]) {
    const f = fixture({ workletSetup: Promise.resolve() }), c = f.context;
    await f.start(); const graph = c.audioContext, port = c.scriptNode.port;
    let resume, flush;
    port.postMessage = message => { if (message.type === 'flush') flush = message.id; };
    f.mute(true);
    graph.resume = () => new Promise(resolve => { resume = () => { if (graph.state !== 'closed') graph.state = 'running'; resolve(); }; });
    f.mute(false); await f.settle();
    assert.ok(flush);
    port.onmessage({ data: { flushed: flush } });
    assert.equal(c.window.OlangaAudioInput.snapshot().modelReady, false);
    assert.equal(c.voskRecognizer, null);
    if (delayed) {
      [...f.timers.values()].find(timer => timer.ms === 4000).callback();
      await f.settle(); await f.settle();
    }
    const active = c.audioContext;
    resume(); await f.settle(); await f.settle();
    assert.equal(c.audioContext, active);
    assert.equal(active.state, 'running');
    assert.equal(active === graph, !delayed);
    assert.ok(c.voskRecognizer);
    assert.equal(f.calls.requests, delayed ? 2 : 1);
    assert.equal(f.calls.recognizers.length, 2);
    assert.equal(f.timers.size, 0);
    assert.deepEqual(f.calls.errors, []);
  }
});

test('a stuck suspension cannot block unmute or let a failed replacement open in a loop', async () => {
  for (const denied of [false, true]) {
    const f = fixture(), c = f.context; await f.start();
    const graph = c.audioContext;
    let complete;
    graph.suspend = () => new Promise(resolve => { complete = resolve; });
    f.mute(true);
    let replacementAttempts = 0;
    const open = c.navigator.mediaDevices.getUserMedia;
    c.navigator.mediaDevices.getUserMedia = async details => {
      replacementAttempts++;
      if (denied) throw new Error('Access denied');
      return open(details);
    };
    f.mute(false); await f.settle();
    [...f.timers.values()].find(timer => timer.ms === 4000).callback();
    await f.settle(); await f.settle(); complete(); await f.settle();
    assert.equal(replacementAttempts, 1);
    assert.equal(graph.state, 'closed');
    assert.equal(!!c.voskRecognizer, !denied);
    assert.equal(!!c.micStream, !denied);
    assert.equal(f.calls.errors.length, denied ? 1 : 0);
    f.expireIdle();
    assert.equal(f.calls.terminated, denied ? 1 : 0);
    assert.equal(f.timers.size, 0);
  }
});

test('resume rebuilds a closed or broken audio graph once without reloading the speech model', async () => {
  for (const failure of ['closed', 'rejected', 'stalled']) {
    const f = fixture(), c = f.context; await f.start();
    const graph = c.audioContext, track = f.track;
    f.mute(true);
    if (failure === 'closed') await graph.close();
    else if (failure === 'rejected') graph.resume = async () => { throw new Error('Audio hardware unavailable'); };
    else graph.resume = () => new Promise(() => {});
    f.mute(false);
    await f.settle();
    if (failure === 'stalled') {
      const deadline = [...f.timers.values()].find(timer => timer.ms === 4000);
      assert.ok(deadline, 'A stalled device should not hold the voice controls indefinitely');
      deadline.callback();
    }
    await f.settle();
    assert.equal(graph.state, 'closed', failure);
    assert.equal(track.readyState, 'ended');
    assert.equal(f.calls.models.length, 1);
    assert.equal(f.calls.requests, 2);
    assert.equal(f.calls.stopped, 1);
    assert.notEqual(c.audioContext, graph);
    assert.equal(c.audioContext.state, 'running');
    assert.ok(c.voskRecognizer);
    assert.equal(c.window.OlangaAudioInput.snapshot().resuming, false);
    assert.deepEqual(f.calls.errors, []);
    assert.equal(f.timers.size, 0);
  }
});

test('muting, disconnecting or denying audio during a rejected resume never reopens the device', async () => {
  for (const action of ['mute', 'disconnect', 'deny', 'disable']) {
    const f = fixture(), c = f.context; await f.start();
    const graph = c.audioContext;
    let rejectResume;
    graph.resume = () => new Promise((_, reject) => { rejectResume = reject; });
    f.mute(true); f.mute(false); await f.settle();
    if (action === 'mute') f.mute(true);
    if (action === 'disconnect') f.track.ended();
    if (action === 'disable') c.stopUnavailableSpeechInput();
    rejectResume(Object.assign(new Error('Audio permission denied'), { name: 'NotAllowedError' }));
    await f.settle(); f.expireIdle();
    assert.equal(f.calls.requests, 1, action);
    assert.equal(c.voskRecognizer, null);
    assert.equal(c.micStream, null);
    assert.equal(f.calls.errors.length, ['disconnect', 'deny'].includes(action) ? 1 : 0);
    assert.equal(f.timers.size, 0);
  }
});

test('an old audio packet or a second request cannot survive a failed restart during push-to-talk', async () => {
  const f = fixture(), c = f.context; await f.start();
  const graph = c.audioContext; let rejectResume;
  f.mute(true);
  graph.resume = () => new Promise((_, reject) => { rejectResume = reject; });
  f.mute(false); await f.settle();
  c.currentState = 'listening'; assert.equal(c.startRecording(), true);
  rejectResume(new Error('Windows audio service restarted'));
  await f.settle(); await f.settle();
  assert.equal(f.calls.requests, 2);
  assert.equal(c.currentState, 'idle');
  assert.equal(c.isRecording, false);
  assert.equal(c.pcmChunks.length, 0);
  assert.equal(c.audioContext.state, 'running');
  assert.equal(f.calls.errors.length, 1);
  assert.match(f.calls.errors[0], /repeat/i);
});

test('a microphone disconnected during pending resume cannot be reused or overwrite the disconnect error', async () => {
  const f = fixture(); await f.start(); const graph = f.context.audioContext; let complete;
  f.mute(true); graph.resume = () => new Promise(resolve => { complete = resolve; });
  f.mute(false); await f.settle(); f.track.ended(); complete(); await f.settle();
  assert.equal(f.context.micStream, null); assert.equal(graph.state, 'closed'); assert.equal(f.frames.size, 0);
  assert.equal(f.calls.errors.length, 1); assert.match(f.calls.errors[0], /disconnected/);
});

test('mute during delayed worklet setup is applied to the published track and suspended graph', async () => {
  let complete;
  const f = fixture({ workletSetup: new Promise(resolve => { complete = resolve; }) });
  const pending = f.start(); await f.settle(); assert.equal(f.context.micStream, null);
  f.context.isMicMuted = true; f.context.refreshMicrophoneActivity();
  complete(); await pending;
  assert.equal(f.track.enabled, false); assert.equal(f.context.audioContext.state, 'suspended'); assert.equal(f.context.voskRecognizer, null);
  assert.equal(f.frames.size, 0); assert.deepEqual(f.calls.errors, []);
});

test('a cancelled offline lease releases a late model even when microphone voice was never requested', async () => {
  const f = fixture(); const release = f.context.retainVoskModel(), pending = f.context.initVosk();
  release(); f.calls.models[0].load(); await pending; f.expireIdle();
  assert.equal(f.calls.terminated, 1); assert.equal(f.context.voskModel, null); assert.equal(f.calls.requests, 0);
});

test('a replacement offline lease protects a late model after an earlier consumer cancelled', async () => {
  const f = fixture(); const release = f.context.retainVoskModel(), pending = f.context.initVosk();
  release(); const replacement = f.context.retainVoskModel();
  f.calls.models[0].load(); await pending; f.expireIdle(); assert.equal(f.calls.terminated, 0);
  replacement(); f.expireIdle(); assert.equal(f.calls.terminated, 1);
});

test('hidden microphone waveform stops frames without stopping capture, and visible waveform reuses capture RMS', async () => {
  const f = fixture(); await f.start(); const graph = f.context.audioContext;
  assert.equal(f.context.analyser, null); f.visible(false); f.context.setState('listening'); const writes = f.calls.waveWrites;
  f.frame(); assert.equal(f.frames.size, 0); assert.equal(f.calls.waveWrites, writes); assert.equal(graph.state, 'running');
  f.context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(.1) } });
  assert.ok(f.context.currentRMS > 9); assert.equal(f.calls.waveWrites, writes);
  f.visible(true); assert.equal(f.frames.size, 0); assert.ok(f.calls.waveWrites > writes); assert.equal(f.calls.analyses.length, 0);
  assert.equal(f.calls.sampling, true, 'sampled listening suppresses the fallback animation');
});

test('idle, thinking, speaking and other screens do no microphone visual work while capture remains available', async () => {
  const f = fixture(); await f.start();
  f.context.bargeInEnabled = true;
  const feed = () => f.context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(.1) } });
  assert.equal(f.frames.size, 0); assert.equal(f.calls.waveWrites, 0);
  feed(); assert.equal(f.calls.accepted, 1);
  for (const state of ['thinking', 'speaking', 'idle']) {
    f.context.setState(state); f.frame(); feed();
    assert.equal(f.frames.size, 0); assert.equal(f.calls.waveWrites, 0);
  }
  assert.equal(f.calls.accepted, 4, 'Wake and interruption samples do not depend on waveform rendering');
  f.context.setState('listening'); assert.equal(f.frames.size, 0); assert.equal(f.calls.sampling, true);
  f.screen(false); const writes = f.calls.waveWrites; f.frame(); feed();
  assert.equal(f.frames.size, 0); assert.equal(f.calls.waveWrites, writes);
  f.screen(true); assert.equal(f.frames.size, 0); assert.equal(f.calls.sampling, true);
  f.context.setState('thinking'); assert.equal(f.frames.size, 0); assert.equal(f.calls.sampling, false);
  assert.equal(f.context.audioContext.state, 'running');
});

test('silent waveform frames do not repeat identical DOM writes and retain immediate level updates', async () => {
  const f = fixture(); await f.start(); f.context.setState('listening');
  const first = f.calls.waveWrites;
  for (let index = 0; index < 120; index++) f.frame();
  assert.equal(first, 1); assert.equal(f.calls.waveWrites, first);
  f.context.Date = { now: () => 0 };
  f.context.updateWaveBars(100);
  assert.ok(f.calls.waveWrites > first);
  f.context.updateWaveBars(0);
  assert.equal(f.context.waveBarEls[0].style.transform, 'scaleY(1)');
});

test('waveform uses fresh audio without a frame loop or layout writes, and suspends with the view', async () => {
  const f = fixture(); await f.start(); f.context.Date = { now: () => 0 };
  f.context.setState('listening');
  const wave = f.context.waveBarEls[0].style;
  const feed = level => f.context.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(level) } });
  feed(.24); assert.equal(wave.transform, 'scaleY(6)');
  const writes = f.calls.waveWrites;
  for (let i = 0; i < 144; i++) f.frame();
  assert.equal(f.calls.waveWrites, writes); assert.equal(f.frames.size, 0);
  feed(.24); assert.equal(f.calls.waveWrites, writes, 'an unchanged level needs no new transform');
  f.screen(false); feed(0);
  assert.equal(f.calls.sampling, false); assert.equal(f.calls.waveWrites, writes);
  f.screen(true); assert.equal(wave.transform, 'scaleY(1)');
  feed(.9); assert.equal(wave.transform, 'scaleY(7)');
  assert.equal(wave.height, undefined);
});

test('legacy endpoint analyser reuses its sample buffer and retains endpoint frames when hidden', async () => {
  const f = fixture({ legacy: true }); await f.start(); f.frame(); f.frame();
  assert.ok(f.calls.analyses.length >= 3); assert.ok(f.calls.analyses.every(samples => samples === f.calls.analyses[0]));
  f.visible(false); f.frame(); assert.equal(f.frames.size, 1); assert.equal(f.context.audioContext.state, 'running');
});

test('legacy no-speech timeout keeps exactly one monitor after its state transition', async () => {
  const f = fixture({ legacy: true }); await f.start();
  let now = 1000; f.context.Date = { now: () => now };
  f.context.setState('listening'); f.context.startRecording(); f.visible(false);
  now = 6000; f.frame();
  assert.equal(f.context.isRecording, false); assert.equal(f.context.currentState, 'idle');
  assert.equal(f.frames.size, 1);
});

function libraryFixture() {
  const scripts = [], models = [], timers = new Map(); let sequence = 0;
  class Model extends Events {
    constructor() { super(); this.worker = new Events(); models.push(this); }
    load() { this.ready = true; this.emit('load', { result: true }); }
  }
  const context = vm.createContext({ window: {}, voskModel: null, isVoskReady: false, isMicMuted: false,
    document: { createElement: name => ({ tagName: name, remove() { this.removed = true; } }), head: { appendChild: script => scripts.push(script) } },
    console: { log() {} }, setTimeout: (callback, ms) => { timers.set(++sequence, { callback, ms }); return sequence; }, clearTimeout: id => timers.delete(id) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/voice.js'), 'utf8'), context);
  return { context, scripts, models, timers, Model, async settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); } };
}

test('parallel voice consumers load one fixed local library and one shared model, while existing library stubs bypass DOM loading', async () => {
  const f = libraryFixture();
  const first = f.context.initVosk(), second = f.context.initVosk();
  assert.equal(f.scripts.length, 1); assert.equal(f.scripts[0].tagName, 'script');
  assert.equal(f.scripts[0].src, './node_modules/vosk-browser/dist/vosk.js');
  f.context.window.Vosk = { Model: f.Model }; f.scripts[0].onload(); await f.settle();
  assert.equal(f.models.length, 1); f.models[0].load();
  assert.equal(await first, f.models[0]); assert.equal(await second, f.models[0]);
  assert.equal(await f.context.initVosk(), f.models[0]); assert.equal(f.scripts.length, 1); assert.equal(f.timers.size, 0);
});

test('a separate worker load failure falls back once for all voice consumers', async () => {
  for (const fault of ['script', 'constructor', 'worker']) {
    const f = libraryFixture();
    f.context.window.electronAPI = { hasSpeechWorker: true };
    const first = f.context.initVosk(), second = f.context.initVosk();
    assert.equal(f.scripts.length, 1);
    assert.equal(f.scripts[0].src, './build/speech/vosk.js');
    if (fault === 'script') f.scripts[0].onerror();
    else {
      f.context.window.Vosk = { Model: fault === 'constructor' ? class { constructor() { throw Error('Missing worker'); } } : f.Model };
      f.scripts[0].onload(); await f.settle();
      if (fault === 'worker') {
        let closed = false;
        f.models[0].worker.terminate = () => { closed = true; };
        f.models[0].worker.emit('error');
        assert.equal(closed, true);
      }
    }
    await f.settle();
    assert.equal(f.scripts.length, 2);
    assert.equal(f.scripts[1].src, './node_modules/vosk-browser/dist/vosk.js');
    f.context.window.Vosk = { Model: f.Model }; f.scripts[1].onload(); await f.settle();
    const model = f.models.at(-1); model.load();
    assert.equal(await first, model); assert.equal(await second, model);
    assert.equal(await f.context.initVosk(), model);
    assert.equal(f.timers.size, 0);
    assert.equal(f.models.length, fault === 'worker' ? 2 : 1);
  }
});

test('a genuine model error never retries in a second worker and mute stops pending fallback', async () => {
  for (const fault of ['model', 'mute']) {
    const f = libraryFixture();
    f.context.window.electronAPI = { hasSpeechWorker: true };
    const request = f.context.initVosk({ microphone: true });
    f.context.window.Vosk = { Model: f.Model }; f.scripts[0].onload(); await f.settle();
    if (fault === 'model') {
      f.models[0].emit('error', { error: 'Unusable model' });
      await assert.rejects(request, /Unusable model/);
    } else {
      f.context.isMicMuted = true;
      f.models[0].worker.emit('error');
      assert.equal(await request, null);
    }
    assert.equal(f.scripts.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('library failures and timeout remove the failed script, settle all waiters and allow a clean retry', async () => {
  for (const failure of ['error', 'missing-export', 'timeout']) {
    const f = libraryFixture(), first = f.context.initVosk(), second = f.context.initVosk();
    const rejected = Promise.all([assert.rejects(first, /offline speech library/), assert.rejects(second, /offline speech library/)]);
    if (failure === 'error') f.scripts[0].onerror();
    else if (failure === 'missing-export') f.scripts[0].onload();
    else [...f.timers.values()].find(timer => timer.ms === 15000).callback();
    await rejected; assert.equal(f.scripts[0].removed, true); assert.equal(f.timers.size, 0); assert.equal(f.models.length, 0);
    const retry = f.context.initVosk(); assert.equal(f.scripts.length, 2);
    f.context.window.Vosk = { Model: f.Model }; f.scripts[1].onload(); await f.settle(); f.models[0].load();
    assert.equal(await retry, f.models[0]); assert.equal(f.timers.size, 0);
  }
});

test('mute during lazy script loading prevents a late library completion from allocating a microphone model', async () => {
  const f = libraryFixture(); const pending = f.context.initVosk({ microphone: true });
  f.context.isMicMuted = true; f.context.window.Vosk = { Model: f.Model }; f.scripts[0].onload();
  assert.equal(await pending, null); assert.equal(f.models.length, 0); assert.equal(f.timers.size, 0);
});

test('an offline cancellation during lazy library loading also releases its subsequently loaded model', async () => {
  const f = libraryFixture(); let terminated = 0;
  const release = f.context.retainVoskModel(), pending = f.context.initVosk(); release();
  f.context.window.Vosk = { Model: f.Model }; f.scripts[0].onload(); await f.settle();
  f.models[0].worker.terminate = () => { terminated++; }; f.models[0].load(); await pending;
  [...f.timers.values()].find(timer => timer.ms === 5000).callback();
  assert.equal(terminated, 1); assert.equal(f.context.voskModel, null);
});

test('recording starts a fresh native recognizer and ignores the previous wake transcript', async () => {
  const f = fixture(); await f.start();
  const old = f.calls.recognizers[0], heard = [];
  f.context.handleVoskResult = text => heard.push(text);
  f.context.currentState = 'listening';
  assert.equal(f.context.startRecording(), true);
  old.handlers.partialresult({ result: { partial: 'old wake words' } });
  old.handlers.result({ result: { text: 'old wake words' } });
  assert.deepEqual(heard, [], 'Pending wake callbacks cannot contaminate the new request');
  assert.equal(f.calls.removed, 1);
  assert.equal(f.calls.recognizers.length, 2);
  f.calls.recognizers[1].handlers.partialresult({ result: { partial: 'fresh command' } });
  assert.deepEqual(heard, ['fresh command']);
  assert.equal(f.context.audioContext.state, 'running');
  assert.equal(f.calls.requests, 1, 'Resetting recognition must not reopen capture');
});

test('offline model users do not keep a muted native capture device alive', async () => {
  const f = fixture(); await f.start(); const release = f.context.retainVoskModel();
  f.mute(true); f.expireIdle();
  assert.equal(f.calls.terminated, 0, 'An offline transcription keeps its shared model');
  assert.equal(f.calls.stopped, 1, 'The unused microphone is independent of the offline lease');
  assert.equal(f.context.micStream, null);
  release(); f.expireIdle(); assert.equal(f.calls.terminated, 1);
});

test('short mute keeps native capture warm and cancels its release when unmuted', async () => {
  const f = fixture(); await f.start(); const graph = f.context.audioContext, track = f.track;
  f.mute(true); f.mute(false); await f.settle(); f.expireIdle();
  assert.equal(f.calls.stopped, 0); assert.equal(f.context.audioContext, graph); assert.equal(f.track, track);
  assert.equal(graph.state, 'running'); assert.equal(f.calls.requests, 1); assert.equal(f.calls.models.length, 1);
});

test('a failed cold capture opens once and leaves an actionable error without a second permission attempt', async () => {
  const f = fixture({ muted: true, captureFailure: true }); await f.start(); f.mute(false);
  f.calls.models[0].load(); await f.settle();
  assert.equal(f.calls.requests, 1); assert.equal(f.context.micStream, null); assert.equal(f.context.audioContext, null);
  assert.equal(f.calls.errors.length, 1); assert.match(f.calls.errors[0], /Microphone access denied or unavailable/);
});

test('failed microphone startup releases an unused wake worker without retrying permission', async () => {
  const f = fixture({ captureFailure: true }); await f.start();
  assert.equal(f.calls.terminated, 0); assert.equal(f.context.isVoskReady, true);
  f.expireIdle(); assert.equal(f.calls.terminated, 1); assert.equal(f.context.voskModel, null);
  f.calls.deviceChange(); await f.settle(); assert.equal(f.calls.requests, 1);
  assert.equal(f.calls.models.length, 1);
});

test('a failed unmute that finishes before model loading releases the late worker', async () => {
  const f = fixture({ muted: true, captureFailure: true }); await f.start();
  f.mute(false); await f.settle(); f.calls.models[0].load(); await f.settle();
  f.expireIdle(); assert.equal(f.calls.terminated, 1); assert.equal(f.context.voskModel, null);
  assert.equal(f.calls.requests, 1);
});

test('short disconnects retain wake, long disconnects release it and reconnect without opening capture twice', async () => {
  for (const cold of [false, true]) {
    const f = fixture(); await f.start(); const first = f.context.voskModel;
    f.track.ended(); if (cold) f.expireIdle();
    assert.equal(f.calls.terminated, cold ? 1 : 0);
    f.calls.deviceChange(); f.calls.deviceChange(); await f.settle();
    assert.equal(f.calls.requests, 2); assert.equal(f.context.audioContext.state, 'running');
    if (cold) {
      assert.equal(f.context.voskRecognizer, null);
      f.calls.models[1].load(); await f.settle();
    }
    f.expireIdle(); assert.equal(f.calls.models.length, cold ? 2 : 1);
    assert.equal(f.context.voskModel === first, !cold);
    assert.equal(f.context.window.OlangaAudioInput.snapshot().modelReady, true);
    assert.equal(f.context.isMicMuted, false);
  }
});

test('a disconnected wake worker survives an active offline transcription and releases after its final lease', async () => {
  const f = fixture(); await f.start(); const release = f.context.retainVoskModel();
  f.track.ended(); f.expireIdle(); assert.equal(f.calls.terminated, 0);
  release(); f.expireIdle(); assert.equal(f.calls.terminated, 1);
});

test('muting during device recovery never publishes a late wake recognizer', async () => {
  const f = fixture(); await f.start(); f.track.ended(); f.expireIdle();
  f.calls.deviceChange(); await f.settle(); f.mute(true); f.calls.models[1].load(); await f.settle();
  assert.equal(f.context.voskRecognizer, null); assert.equal(f.track.enabled, false);
  f.expireIdle(); assert.equal(f.calls.terminated, 2); assert.equal(f.context.micStream, null);
});


test('a device ending before worklet setup finishes cannot publish a dead microphone graph', async () => {
  let complete;
  const f = fixture({ workletSetup: new Promise(resolve => { complete = resolve; }) });
  const pending = f.start(); await f.settle();
  f.track.stop(); f.track.ended(); complete(); await pending;
  assert.equal(f.context.micStream, null); assert.equal(f.context.audioContext, null); assert.equal(f.context.voskRecognizer, null);
  assert.equal(f.calls.contexts[0].state, 'closed'); assert.equal(f.frames.size, 0);
  assert.equal(f.calls.removed, f.calls.recognizers.length, 'The unpublished recognizer is released too');
  assert.equal(f.calls.errors.length, 1); assert.match(f.calls.errors[0], /Microphone access denied or unavailable/);
});

test('a lost command reply retires only its own worker and shares recovery with the wake listener', async () => {
  const f = fixture();
  const c = f.context;
  Object.assign(c, { AbortController, DOMException });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/offline-speech.js'), 'utf8'), c);
  await f.start();
  const original = c.voskModel;
  const stream = c.micStream;
  const offline = c.window.OlangaOfflineSpeech;
  const fire = ms => {
    const [id, timer] = [...f.timers].find(([, t]) => t.ms === ms);
    f.timers.delete(id);
    return timer.callback();
  };
  const capture = offline.startCapture({ sampleRate: 16000, mode: 'general' });
  capture.push(new Float32Array(4096));
  const failed = assert.rejects(capture.finish(), /stopped responding/);
  await f.settle();
  assert.equal(f.calls.accepted, 1);
  fire(8000);
  fire(350);
  await failed;
  assert.equal(c.isVoskReady, false);
  assert.equal(c.voskModel, null);
  assert.equal(c.voskRecognizer, null);
  assert.equal(f.calls.terminated, 1);
  assert.equal(offline.getStatus().busy, false);
  assert.equal(vm.runInContext('voskModelUsers', c), 0);
  const fallback = c.initVosk();
  const resume = fire(350);
  assert.equal(f.calls.models.length, 2);
  f.calls.models[1].load();
  await Promise.all([resume, fallback]);
  c.retireStalledVoskModel(original);
  assert.equal(c.voskModel, f.calls.models[1]);
  assert.ok(c.voskRecognizer);
  assert.equal(c.micStream, stream);
  assert.equal(f.calls.requests, 1);
  assert.equal(f.calls.terminated, 1);
  assert.equal(f.calls.accepted, 1, 'no buffered wake audio was replayed');
  assert.deepEqual(f.calls.errors, []);
});

test('a stalled recognizer cannot retire a worker on loan to another decoder', async () => {
  const f = fixture();
  await f.start();
  const c = f.context;
  const original = c.voskModel;
  const first = c.retainVoskModel(), second = c.retainVoskModel();
  c.retireStalledVoskModel(original);
  assert.equal(c.voskModel, original);
  assert.equal(f.calls.terminated, 0);
  first();
  second();
  f.mute(true);
  f.expireIdle();
  assert.equal(f.calls.terminated, 1);
});

async function listeningSettings() {
  const f = fixture();
  const c = f.context;
  let mode = 'offline';
  c.apiKey = '';
  c.OlangaPrefs = require('../../shared/prefs-schema');
  c.document = { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} };
  c.window.OlangaWorkspace = {
    speechInput: () => mode,
    snapshot: () => ({ speechInput: mode }),
    preference(key, value) { assert.equal(key, 'speechInput'); mode = value; }
  };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/settings.js'), 'utf8'), c);
  await f.start();
  f.select = value => c.changeSpeechInput({ value });
  f.failTwice = async () => {
    f.calls.models[0].worker.emit('error');
    const [id, timer] = [...f.timers].find(([, t]) => t.ms === 350);
    f.timers.delete(id);
    const recovery = timer.callback();
    f.calls.models[1].load();
    await recovery;
    assert.ok(c.voskRecognizer);
    f.calls.models[1].worker.emit('messageerror');
    assert.equal(c.voskRecognizer, null);
    assert.equal([...f.timers.values()].some(t => t.ms === 350), false);
  };
  return f;
}

test('changing speech input can retry an exhausted wake worker on the same live microphone', async () => {
  const f = await listeningSettings();
  const { context: c, calls } = f;
  const stream = c.micStream;
  await f.failTwice();
  const retry = f.select('offline-general');
  assert.equal(calls.models.length, 3);
  await f.select('offline');
  assert.equal(calls.models.length, 3);
  calls.models[2].load();
  await retry;
  assert.equal(c.voskRecognizer, calls.recognizers[2]);
  assert.equal(c.micStream, stream);
  assert.equal(calls.requests, 1);
  assert.equal(calls.stopped, 0);
  assert.equal(calls.accepted, 0);
  assert.equal(calls.errors.length, 1);
  calls.models[2].worker.emit('error');
  assert.equal([...f.timers.values()].some(t => t.ms === 350), false, 'manual retry cannot start an automatic retry loop');
});

test('an explicit wake retry cannot restore a muted or disabled input after a late load', async () => {
  for (const mute of [true, false]) {
    const f = await listeningSettings();
    await f.failTwice();
    const retry = f.select('offline-general');
    assert.equal(f.calls.models.length, 3);
    if (mute) f.mute(true);
    else await f.select('cloud');
    f.calls.models[2].load();
    await retry;
    await f.settle();
    assert.equal(f.context.voskRecognizer, null);
    assert.equal(f.calls.recognizers.length, 2);
    assert.equal(f.calls.requests, 1);
    assert.equal(f.calls.errors.length, 1);
    f.expireIdle();
    assert.equal(f.context.micStream, null);
    assert.equal(f.context.voskModel, null);
  }
});

test('input changes leave active recognition, intentional deferral and other voice owners alone', async () => {
  const f = await listeningSettings();
  const c = f.context;
  const recognizer = c.voskRecognizer;
  await f.select('offline-general');
  assert.equal(c.voskRecognizer, recognizer);
  c.resetMicrophoneRecognition({ deferWake: true });
  await f.select('offline');
  assert.equal(c.voskRecognizer, null);
  assert.equal(f.calls.recognizers.length, 1);
  c.resetMicrophoneRecognition();
  await f.failTwice();
  c.isRecording = true;
  await f.select('offline-general');
  c.isRecording = false;
  c.window.OlangaLiveConversation = { isActive: () => true };
  await f.select('offline');
  c.window.OlangaLiveConversation = null;
  f.mute(true);
  await f.select('offline-general');
  assert.equal(f.calls.models.length, 2);
  assert.equal(f.calls.requests, 1);
  assert.equal(c.voskRecognizer, null);
});

async function manualFixture(options) {
  const f = fixture(options), { context: c, calls } = f;
  const node = () => ({ classList: { add() {}, remove() {} }, textContent: '' });
  const talk = node();
  Object.assign(c, {
    userText: node(), transcriptUser: node(), transcriptAi: node(), hint: node(), Blob,
    document: { getElementById: id => id === 'manualTalkBtn' ? talk : null },
    processAudioBlobWithGemini(blob, state) {
      // The OS device must already be closed at the transcription boundary.
      assert.equal(c.micStream, null);
      assert.equal(c.audioContext, null);
      calls.recordings.push({ blob, state });
    }
  });
  calls.recordings = [];
  const api = c.window.OlangaAudioInput;
  api.setTalkOnDemand(true);
  await f.start();
  const feed = amplitude => c.scriptNode.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(amplitude) } });
  return Object.assign(f, { api, feed, talk });
}

test('removing speech configuration closes capture, clears the follow-up timeout and releases Vosk without changing mute', async () => {
  const f = fixture(), c = f.context;
  await f.start();
  c.currentState = 'listening';
  c.startRecording();
  c.followUpTimer = c.setTimeout(() => assert.fail('stale follow-up'), 12000);
  const old = f.track;
  c.stopUnavailableSpeechInput();
  assert.equal(c.currentState, 'idle');
  assert.equal(c.isRecording, false);
  assert.equal(c.followUpTimer, null);
  assert.equal(c.isMicMuted, false);
  assert.equal(old.readyState, 'ended');
  assert.equal(c.window.OlangaAudioInput.snapshot().voiceEnabled, false);
  f.mute(true); f.mute(false); f.calls.deviceChange(); await f.settle();
  assert.equal(f.calls.requests, 1);
  f.expireIdle();
  assert.equal(f.calls.terminated, 1);
  assert.equal(c.micStream, null);
});

test('an obsolete permission or worklet result cannot replace a newly enabled microphone', async () => {
  for (const pendingStage of ['permission', 'worklet']) {
    let resolve, first = true;
    const pending = new Promise(done => { resolve = done; });
    const f = fixture({ workletSetup: () => {
      if (first && pendingStage === 'worklet') { first = false; return pending; }
      return Promise.resolve();
    } });
    const c = f.context, devices = c.navigator.mediaDevices;
    if (pendingStage === 'permission') {
      const get = devices.getUserMedia;
      devices.getUserMedia = async () => {
        const stream = await get();
        if (first) { first = false; await pending; }
        return stream;
      };
    }
    const old = c.initMicrophone();
    await f.settle();
    const before = f.track;
    c.stopUnavailableSpeechInput();
    if (pendingStage === 'worklet') assert.equal(before.readyState, 'ended');
    assert.equal(await c.initMicrophone(), true);
    const current = c.micStream;
    assert.equal(f.calls.requests, 2);
    resolve();
    assert.equal(await old, false, pendingStage);
    assert.equal(before.readyState, 'ended');
    assert.equal(c.micStream, current);
    assert.equal(current.active, true);
    assert.deepEqual(f.calls.errors, []);
  }
});

test('turning voice off during a manual recording closes the track without submitting it', async () => {
  const f = await manualFixture(), c = f.context;
  await c.handlePushToTalk();
  f.feed(0.20);
  c.stopUnavailableSpeechInput();
  assert.equal(c.isRecording, false);
  assert.equal(f.track.readyState, 'ended');
  assert.equal(f.talk.hidden, true);
  assert.equal(f.api.snapshot().talkOnDemand, true);
  assert.deepEqual(f.calls.recordings, []);
  await c.initMicrophone();
  assert.equal(f.talk.hidden, false);
  assert.equal(c.micStream, null);
});

test('manual mode starts cold, opens once per press and closes before transcription without a wake decoder', async () => {
  const { api, context: c, calls, feed, talk } = await manualFixture();
  assert.equal(api.snapshot().voiceEnabled, true);
  assert.equal(talk.hidden, false);
  assert.equal(calls.requests, 0);
  c.handleVoskResult('hey olanga', false, null, 200);
  assert.equal(c.isRecording, false);
  for (const stop of ['button', 'endpoint', 'cancel', 'no speech']) {
    await c.handlePushToTalk();
    assert.equal(api.snapshot().active, true);
    assert.equal(c.isRecording, true);
    assert.equal(talk.textContent, 'Cancel');
    assert.throws(() => api.setTalkOnDemand(false), /Finish/);
    if (stop === 'button' || stop === 'endpoint') {
      feed(.15);
      assert.equal(talk.textContent, 'Send');
    }
    if (stop === 'button' || stop === 'cancel') c.handlePushToTalk();
    else for (let i = 0; i < 80 && c.isRecording; i++) feed(0);
    assert.equal(api.snapshot().active, false);
    assert.equal(talk.textContent, 'Talk');
    assert.equal(calls.contexts.at(-1).state, 'closed');
    c.setState(c.State.IDLE);
  }
  assert.equal(calls.requests, 4);
  assert.equal(calls.stopped, 4);
  assert.equal(calls.models.length, 0);
  assert.equal(calls.recordings.length, 2);
  assert.equal(calls.recordings[0].blob.size, 44 + 2048);
  assert.deepEqual(calls.errors, []);
});

async function manualButtonFixture() {
  const fixture = await manualFixture();
  const handlers = {};
  fixture.talk.addEventListener = (name, fn) => { handlers[name] = fn; };
  fixture.context.bindTalkButton(fixture.talk);
  return { ...fixture, handlers };
}

test('releasing Cancel or Send after a pause cannot reopen the microphone', async () => {
  for (const speech of [false, true]) {
    const { context: c, feed, calls, talk, handlers } = await manualButtonFixture();
    await handlers.click();
    if (speech) feed(.15);
    assert.equal(talk.textContent, speech ? 'Send' : 'Cancel');
    handlers.pointerdown();
    for (let i = 0; i < 80 && c.isRecording; i++) feed(0);
    assert.equal(talk.textContent, 'Talk');
    assert.equal(c.isRecording, false);
    await handlers.click();
    assert.equal(calls.requests, 1, 'a stale release must leave the microphone closed');
    assert.equal(calls.stopped, 1);
    assert.equal(calls.recordings.length, Number(speech));
  }
});

test('holding Space cannot cancel a later manual recording with the same button label', async () => {
  const { context: c, calls, talk, handlers } = await manualButtonFixture();
  await handlers.click();
  handlers.keydown({ key: ' ' });
  assert.equal(talk.textContent, 'Cancel');
  c.handlePushToTalk();
  await c.handlePushToTalk();
  assert.equal(talk.textContent, 'Cancel');
  await handlers.click();
  assert.equal(c.isRecording, true);
  assert.equal(calls.stopped, 1);
  handlers.pointerdown();
  await handlers.click();
  assert.equal(c.isRecording, false);
  assert.equal(calls.stopped, 2);
  assert.deepEqual(calls.recordings, []);
});

test('a held Cancel cannot become Send when speech arrives before release', async () => {
  const { context: c, feed, calls, talk, handlers } = await manualButtonFixture();
  await handlers.click();
  handlers.pointerdown();
  assert.equal(talk.textContent, 'Cancel');
  feed(.15);
  assert.equal(talk.textContent, 'Send');
  await handlers.click();
  assert.equal(c.isRecording, true);
  assert.deepEqual(calls.recordings, []);
  handlers.pointerdown();
  await handlers.click();
  assert.equal(calls.recordings.length, 1);
  assert.equal(calls.stopped, 1);
});

test('manual dictation offers Review without sending, reopening the microphone or changing automatic pauses', async () => {
  const { context: c, feed, calls, talk, handlers } = await manualButtonFixture();
  c.window.OlangaWorkspace = { speechInput: () => 'offline-general' };
  await c.handlePushToTalk();
  assert.equal(talk.textContent, 'Cancel');
  assert.match(c.hint.textContent, /review/i);
  assert.doesNotMatch(c.hint.textContent, /send/i);
  feed(.12);
  assert.equal(talk.textContent, 'Review');
  assert.equal(c.endOfSpeechDelay(), 1500);
  handlers.pointerdown();
  for (let i = 0; i < 48 && c.isRecording; i++) feed(0);
  assert.equal(calls.recordings.length, 1);
  assert.equal(calls.recordings[0].state.inputMode, 'offline-general');
  assert.equal(talk.textContent, 'Talk');
  handlers.click({});
  assert.equal(calls.requests, 1, 'releasing a held button after automatic stop must not start a second recording');
  assert.equal(calls.stopped, 1);
});

test('a cancelled permission request cannot publish its stream, even after a new press', async () => {
  for (const reason of ['mute', 'button', 'typed', 'escape']) {
    const f = await manualFixture(), { api, context: c, calls } = f;
    const media = c.navigator.mediaDevices, get = media.getUserMedia;
    let answer;
    media.getUserMedia = () => new Promise(resolve => { answer = () => resolve(get()); });
    const old = c.handlePushToTalk();
    assert.equal(c.isRecording, false);
    if (reason === 'mute') { f.mute(true); f.mute(false); }
    else if (reason === 'button') c.handlePushToTalk();
    else if (reason === 'typed') c.setState(c.State.THINKING);
    else api.cancelOpening();
    media.getUserMedia = get;
    if (reason !== 'typed') await c.handlePushToTalk();
    const active = c.micStream;
    answer(); await old;
    assert.equal(c.micStream, active);
    assert.equal(c.isRecording, reason !== 'typed');
    assert.equal(calls.stopped, 1);
    c.cancelRecording();
    assert.equal(c.micStream, null);
    assert.equal(calls.stopped, calls.requests);
    assert.equal(calls.recordings.length, 0);
    assert.deepEqual(calls.errors, []);
  }
});

test('manual input never reopens on a device change, unmute or input selection', async () => {
  const f = await manualFixture(), { api, context: c, calls } = f;
  c.navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'audioinput', label: 'External', deviceId: 'alt' }];
  c.window.OlangaMicrophonePreference = { async save() {} };
  await api.choose('alt');
  assert.equal(api.snapshot().preferredDeviceId, 'alt');
  assert.equal(calls.requests, 0);
  await c.handlePushToTalk();
  f.track.ended();
  calls.deviceChange(); f.mute(true); f.mute(false);
  await f.settle();
  assert.equal(calls.requests, 1);
  assert.equal(c.micStream, null);
  assert.equal(calls.models.length, 0);
  api.setTalkOnDemand(false);
  assert.equal(calls.models.length, 1);
  calls.models[0].load(); await f.settle();
  assert.ok(c.micStream?.active);
  assert.ok(c.voskRecognizer);
  api.setTalkOnDemand(true);
  assert.equal(c.micStream, null);
  f.expireIdle();
  assert.equal(calls.terminated, 1);
});

test('a cold manual decoder picks up exactly the samples already spoken, then follows the live stream', async () => {
  const f = await manualFixture(), { context: c, calls, feed } = f;
  const sent = [];
  const capture = { push: pcm => sent.push(pcm[0]), cancel: () => assert.fail('a submitted stream was cancelled') };
  c.window.OlangaWorkspace = { speechInput: () => 'offline' };
  c.window.OlangaOfflineSpeech = { startCapture: () => c.voskModel?.ready ? capture : null };
  await c.handlePushToTalk();
  feed(.25); feed(.5);
  assert.deepEqual(sent, []);
  calls.models[0].load(); await f.settle();
  feed(.75);
  assert.deepEqual(sent, [.25, .5, .75]);
  c.handlePushToTalk();
  assert.equal(calls.recordings[0].state.capture, capture);
  assert.equal(calls.recordings[0].state.encode().size, 44 + 3 * 2048);
  assert.equal(calls.recognizers.length, 0);
  f.expireIdle();
  assert.equal(calls.terminated, 1);
});

test('manual phrase check explicitly borrows the microphone and never starts a command', async () => {
  const f = await manualFixture(), { context: c, api, calls } = f;
  let ready = 0;
  const result = api.testPhrase(() => ready++);
  assert.equal(calls.requests, 0);
  calls.models[0].load(); await f.settle();
  assert.equal(ready, 1);
  c.handleVoskResult('olanga audio check', true);
  f.expireIdle();
  assert.equal((await result).verified, true);
  assert.equal(api.snapshot().active, false);
  assert.equal(calls.stopped, 1);
  assert.equal(calls.recordings.length, 0);
  const interrupted = api.testPhrase();
  await f.settle();
  f.mute(true);
  await assert.rejects(interrupted, /muted/);
  assert.equal(c.micStream, null);
  assert.equal(calls.stopped, 2);
});

test('manual cancellation stops an unpublished microphone while the worklet is still loading', async () => {
  let resolve;
  const f = await manualFixture({ workletSetup: new Promise(done => { resolve = done; }) });
  const pending = f.context.handlePushToTalk();
  await f.settle();
  assert.equal(f.track.readyState, 'live');
  f.api.cancelOpening();
  assert.equal(f.track.readyState, 'ended');
  assert.equal(f.calls.contexts[0].state, 'closed');
  resolve(); await pending;
  assert.equal(f.context.micStream, null);
  assert.equal(f.calls.stopped, 1);
  assert.equal(f.calls.recordings.length, 0);
});

test('permission denial and failed recording startup close manual input and leave it retryable', async () => {
  for (const captureFailure of [true, false]) {
    const { context: c, calls, api } = await manualFixture({ captureFailure });
    const original = c.startRecording;
    if (!captureFailure) c.startRecording = () => { throw new Error('No recording.'); };
    await c.handlePushToTalk();
    assert.equal(c.micStream, null);
    assert.equal(c.currentState, 'idle');
    assert.equal(calls.errors.length, 1);
    assert.equal(calls.stopped, captureFailure ? 0 : 1);
    assert.equal(api.snapshot().active, false);
    c.startRecording = original;
    await c.handlePushToTalk();
    assert.equal(calls.requests, 2);
    assert.equal(c.isRecording, !captureFailure);
    c.cancelRecording();
  }
});
