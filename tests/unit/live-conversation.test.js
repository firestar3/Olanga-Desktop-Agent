const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
function fixture(options = {}) {
  const calls = { starts: 0, stops: [], audio: [], closed: 0, playback: 0, interrupted: 0 }, listeners = new Map(), intervals = new Map();
  let receive;
  class AudioContext {
    constructor() { this.currentTime = 0; } resume() { return options.resumePromise || Promise.resolve(); } close() { calls.closed++; return Promise.resolve(); }
    createBuffer(_channels, length, rate) {
      calls.samples = new Float32Array(length);
      return { duration: length / rate, getChannelData(index) { assert.equal(index, 0); return calls.samples; } };
    }
    createBufferSource() { return { connect() {}, disconnect() {}, start() { calls.playback++; }, stop() { calls.interrupted++; } }; }
  }
  const context = vm.createContext({ window: { addEventListener() {}, electronAPI: {
    conversationLiveStart: async () => { calls.starts++; return options.startPromise || { ok: true, sessionId: 'fixture' }; },
    conversationLiveStop: async value => calls.stops.push(value),
    conversationLiveAudio: async value => { calls.audio.push(value); },
    onConversationLiveEvent: fn => { receive = fn; return () => { receive = null; }; }
  } }, document: { addEventListener: (name, fn) => listeners.set(name, fn) }, AudioContext,
    setInterval: fn => { const key = {}; intervals.set(key, fn); return key; }, clearInterval: key => intervals.delete(key),
    Float32Array, Uint8Array, DataView, btoa: value => Buffer.from(value, 'binary').toString('base64'), atob: value => Buffer.from(value, 'base64').toString('binary'),
    isMicMuted: false, isTtsMuted: false, micStream: { active: true }, currentState: 'idle', State: { IDLE: 'idle', LISTENING: 'listening', SPEAKING: 'speaking' },
    setState: state => { context.currentState = state; }, resetMicrophoneRecognition() {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/tts.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/live-conversation.js'), 'utf8'), context);
  return { context, api: context.window.OlangaLiveConversation, calls, listeners, intervals, event: value => receive?.({ sessionId: 'fixture', ...value }) };
}
test('manual mode opens a microphone only for explicit Live use and closes it on stop or startup failure', async () => {
  for (const scenario of ['start', 'denied', 'cancelled', 'rejected']) {
    const f = fixture(scenario === 'rejected' ? { startPromise: { ok: false } } : {});
    let opened = 0, closed = 0;
    f.context.micStream = null;
    f.context.window.OlangaAudioInput = {
      snapshot: () => ({ talkOnDemand: true }),
      async openLive() {
        opened++;
        if (scenario === 'denied') throw new Error('No microphone.');
        f.context.micStream = { active: true };
        return true;
      },
      closeLive() { closed++; f.context.micStream = null; }
    };
    const running = f.api.start({ model: 'fixture' });
    if (scenario === 'cancelled') await f.api.stop();
    if (['rejected', 'denied'].includes(scenario)) await assert.rejects(running);
    else await running;
    if (scenario === 'start') { assert.equal(f.api.isActive(), true); await f.api.stop(); }
    assert.equal(f.api.isActive(), false);
    assert.equal(f.context.micStream, null);
    assert.equal(opened, 1);
    assert.equal(closed, 1);
    assert.equal(f.calls.starts, ['rejected', 'start'].includes(scenario) ? 1 : 0);
  }
});

test('Live sends no audio before explicit start and stops on Escape without dispatching desktop actions', async () => {
  const f = fixture(); f.api.acceptSamples(new Float32Array(20), 16000); assert.equal(f.calls.starts, 0); assert.equal(f.calls.audio.length, 0);
  await f.api.start({ model: 'gemini-3.8-live' }); f.api.acceptSamples(new Float32Array([.5, -.5]), 16000); await Promise.resolve();
  assert.equal(f.calls.audio.length, 1); assert.equal(f.calls.audio[0].audioBase64, '/z8AwA==');
  f.event({ type: 'audio', sampleRate: 24000, audioBase64: 'AAA=' }); assert.equal(f.calls.playback, 1);
  f.listeners.get('keydown')({ key: 'Escape' }); assert.equal(f.api.isActive(), false); assert.equal(f.calls.interrupted, 1);
  assert.equal(f.calls.stops.length, 1); f.api.acceptSamples(new Float32Array(20), 16000); assert.equal(f.calls.audio.length, 1);
});
test('Live uses native byte conversion when available and preserves signed PCM at the edges', async () => {
  const f = fixture();
  let decoded = 0, encoded = 0;
  f.context.Uint8Array = class extends Uint8Array {
    static fromBase64(value) {
      decoded++;
      const raw = Buffer.from(value, 'base64');
      return Buffer.concat([Buffer.alloc(2, 7), raw, Buffer.alloc(2, 9)]).subarray(2, 2 + raw.length);
    }
    toBase64() { encoded++; return Buffer.from(this).toString('base64'); }
  };
  f.context.btoa = f.context.atob = () => { throw new Error('Unexpected binary string'); };
  await f.api.start();
  f.api.acceptSamples(Float32Array.of(-2, -0.5, NaN, 0.5, 2, Infinity), 16000);
  assert.equal(encoded, 1);
  const packet = f.calls.audio[0].audioBase64;
  const raw = Buffer.from(packet, 'base64');
  const pcm = [-32768, -16384, 0, 16383, 32767, 0];
  assert.deepEqual(pcm.map((_, i) => raw.readInt16LE(i * 2)), pcm);
  f.event({ type: 'audio', sampleRate: 24000, audioBase64: packet });
  assert.equal(decoded, 1);
  assert.deepEqual([...f.calls.samples], pcm.map(value => value / 32768));
  assert.equal(f.calls.playback, 1);
  await f.api.stop();
});

test('Live discards buffered microphone packets at mute or disconnect before the next monitor tick', async () => {
  for (const exit of ['muted', 'disconnected', 'removed']) {
    const f = fixture();
    await f.api.start();
    let release;
    f.context.window.electronAPI.conversationLiveAudio = value => {
      f.calls.audio.push(value);
      return new Promise(resolve => { release = resolve; });
    };
    f.api.acceptSamples(Float32Array.of(0.5), 16000);
    f.api.acceptSamples(Float32Array.of(-0.5), 16000);
    if (exit === 'muted') f.context.isMicMuted = true;
    if (exit === 'disconnected') f.context.micStream.active = false;
    if (exit === 'removed') f.context.micStream = null;
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.audio.length, 1, exit);
    assert.equal(f.api.isActive(), false);
    assert.equal(f.calls.stops.length, 1);
    assert.equal(f.intervals.size, 0);
  }
});

test('Live stops on an odd or oversized PCM frame and bounds data before decoding it', async () => {
  for (const value of ['AA==', 'A'.repeat(699056)]) {
    const f = fixture();
    let decodes = 0;
    f.context.decodeBase64ToUint8Array = text => { decodes++; return Buffer.from(text, 'base64'); };
    await f.api.start();
    f.event({ type: 'audio', sampleRate: 24000, audioBase64: value });
    assert.equal(decodes, value.length > 699052 ? 0 : 1);
    assert.equal(f.calls.playback, 0);
    assert.equal(f.api.isActive(), false);
  }
});

test('Live cancellation during setup cannot reactivate recording and late events cannot play', async () => {
  let ready; const f = fixture({ startPromise: new Promise(resolve => { ready = resolve; }) });
  const pending = f.api.start({ model: 'gemini-3.8-live' }); await Promise.resolve();
  f.api.stop(); ready({ ok: true, sessionId: 'fixture' }); await pending;
  assert.equal(f.api.isActive(), false); assert.equal(f.context.currentState, 'idle');
  f.event({ type: 'audio', sampleRate: 24000, audioBase64: 'AAA=' }); assert.equal(f.calls.playback, 0);
});
test('Live preserves mute settings and clears queued speech when output is muted', async () => {
  const f = fixture(); f.context.isMicMuted = true; await assert.rejects(f.api.start({ model: 'gemini-3.8-live' }), /Unmute/); assert.equal(f.calls.starts, 0);
  f.context.isMicMuted = false; await f.api.start({ model: 'gemini-3.8-live' });
  f.event({ type: 'audio', sampleRate: 24000, audioBase64: 'AAA=' });
  f.context.isTtsMuted = true; for (const fn of f.intervals.values()) fn(); assert.equal(f.calls.interrupted, 1);
  f.event({ type: 'audio', sampleRate: 24000, audioBase64: 'AAA=' }); assert.equal(f.calls.playback, 1);
  f.context.isMicMuted = true; for (const fn of f.intervals.values()) fn(); assert.equal(f.api.isActive(), false);
  assert.equal(f.context.isMicMuted, true); assert.equal(f.context.isTtsMuted, true);
});
test('stopping an inactive preview never interrupts a normal assistant turn', async () => {
  const f = fixture(); f.context.currentState = 'speaking'; await f.api.stop();
  assert.equal(f.context.currentState, 'speaking'); assert.equal(f.calls.stops.length, 0);
});

test('cancellation while audio playback initializes cannot open a late Live connection', async () => {
  let resume; const f = fixture({ resumePromise: new Promise(resolve => { resume = resolve; }) });
  const pending = f.api.start({ model: 'gemini-3.8-live' }); await Promise.resolve();
  await f.api.stop(); resume(); await pending;
  assert.equal(f.calls.starts, 0); assert.equal(f.api.isActive(), false); assert.equal(f.context.currentState, 'idle');
});
