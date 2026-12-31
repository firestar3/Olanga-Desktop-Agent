const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture({ engine = 'windows', synthesize = async () => ({ audioBase64: 'AAAAAA==' }), hold = false, windowsResult = true } = {}) {
  const spoken = [], played = [], states = [], pending = [];
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, atob, Blob, Uint8Array, ArrayBuffer, DataView, AbortController,
    window: { electronAPI: { nvidiaTtsSynthesize: synthesize } }, OlangaConversation: require('../../shared/conversation'),
    synthesis: { cancel() {} }, currentTTSAudio: null, nvidiaApiKey: 'test', defaultNvidiaVoiceName: 'Aria', ttsRate: 1,
    isTtsMuted: false, ttsEngine: engine, State: { IDLE: 'idle', SPEAKING: 'speaking' }, setState: value => states.push(value)
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/tts.js'), 'utf8'), context);
  context.getSelectedNvidiaVoiceConfig = () => ({ voiceName: 'Aria', languageCode: 'en-US' });
  // Windows speech settles when finished or when stopAssistantSpeech cancels it.
  context.__spoken = text => new Promise(resolve => {
    spoken.push(text);
    const finish = () => resolve(windowsResult);
    context.__cancel = () => resolve(false);
    if (hold) pending.push(finish); else setImmediate(finish);
  });
  vm.runInContext('speakWithWindowsTts = (text, callback, options) => { const running = __spoken(text); options?.onStart?.(); cancelAssistantPlayback = () => __cancel(); return running; };', context);
  context.playSpeechChunk = async (blob, options) => { played.push(blob); options?.onStart?.(); return true; };
  return { context, spoken, played, states, pending };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a service-side cancellation during reload never hands a streamed answer to Windows speech', async () => {
  const { context, spoken, played } = fixture({ engine: 'magpie', synthesize: async () => ({ cancelled: true }) });
  const stream = context.createSpeechStream();
  stream.push('Old window. Second sentence. ');
  assert.equal(await stream.end('Old window. Second sentence.'), false);
  assert.equal(stream.failed, false);
  assert.deepEqual(spoken, []);
  assert.deepEqual(played, []);
  assert.equal(vm.runInContext('magpieUnavailableUntil', context), 0);
  assert.equal(vm.runInContext('speakingWatchdog', context), null);
});

test('short audio from a slow voice service keeps one more sentence ready without a fourth active request', async () => {
  const requests = [], pending = [], playing = [];
  let now = 100000;
  const { context } = fixture({ engine: 'magpie', synthesize: ({ text }) => {
    requests.push(text);
    return new Promise(resolve => pending.push(() => resolve({ audioBase64: 'AAAAAA==' })));
  } });
  context.Date = { now: () => now };
  context.pcmToWav = () => ({ size: 44 + 22050 }); // 500 ms, mono 16-bit at 22050 Hz
  context.playSpeechChunk = () => new Promise(resolve => playing.push(() => resolve(true)));
  const stream = context.createSpeechStream();
  const parts = ['One short reply.', 'Here is another.', 'And another.', 'One more.', 'Last one.'];
  stream.push(parts.join(' ') + ' ');
  assert.deepEqual(requests, parts.slice(0, 3));
  try {
    now += 1100;
    pending.shift()();
    await tick();
    assert.equal(playing.length, 1, 'start playback immediately');
    assert.deepEqual(requests, parts.slice(0, 4), 'start the fourth request before the first clip finishes');
    assert.equal(pending.length, 3, 'three in flight with one already playing');
    now += 500;
    playing.shift()();
    await tick();
    assert.equal(pending.length, 3, 'a slow next clip cannot open a fourth slot');
    assert.equal(requests.length, 4);
    pending.shift()();
    await tick();
    assert.deepEqual(requests, parts);
    assert.equal(pending.length, 3);
  } finally {
    context.stopAssistantSpeech();
    for (const release of pending.concat(playing)) release();
  }
});

test('Magpie starts the first sentence immediately and keeps at most two more ahead', async () => {
  const requests = [], played = [], finish = [];
  const { context } = fixture({ engine: 'magpie', synthesize: async ({ text }) => {
    requests.push(text);
    return { audioBase64: Buffer.from([requests.length, 0]).toString('base64') };
  } });
  context.playSpeechChunk = async blob => {
    played.push(new Uint8Array(await blob.arrayBuffer())[44]);
    return new Promise(resolve => finish.push(() => resolve(true)));
  };
  const stream = context.createSpeechStream();
  const sentences = Array.from({ length: 32 }, (_, i) => 'Sentence number ' + (i + 1) + '.');
  stream.push(sentences[0] + ' ');
  assert.deepEqual(requests, sentences.slice(0, 1), 'no batching delay for the first sentence');
  stream.push(sentences.slice(1, 20).join(' ') + ' ');
  const done = stream.end(sentences.join(' '));
  for (let i = 0; i < sentences.length; i++) {
    await tick();
    assert.deepEqual(requests, sentences.slice(0, i + 3));
    assert.equal(finish.length, 1);
    finish.shift()();
  }
  assert.equal(await done, true);
  assert.deepEqual(played, sentences.map((_, i) => i + 1));
});

test('Stop, mute and replacement settle a stalled speech stream in the same turn', async () => {
  for (const reason of ['stop', 'mute', 'replace']) {
    const requests = [];
    const { context, spoken, played } = fixture({ engine: 'magpie', synthesize: ({ text }) =>
      new Promise(resolve => requests.push({ text, resolve })) });
    const stream = context.createSpeechStream();
    stream.push('Old reply. Next part. Last part. ');
    let stopped;
    stream.done.then(result => { stopped = result; });
    if (reason === 'mute') context.isTtsMuted = true;
    const next = reason === 'replace' ? context.createSpeechStream() : context.stopAssistantSpeech();
    await tick();
    try {
      assert.equal(stopped, false, reason);
      assert.equal(stream.failed, false);
      assert.equal(vm.runInContext('magpieUnavailableUntil', context), 0);
      assert.equal(vm.runInContext('magpieAudioCache.size', context), 0);
      stream.push('A late sentence. ');
      assert.equal(requests.length, 3);
      assert.equal(await stream.end('Old reply.'), false);
    } finally {
      next?.cancel();
      for (const request of requests) request.resolve({ audioBase64: 'AAAAAA==' });
      await tick();
    }
    assert.deepEqual(played, []);
    assert.deepEqual(spoken, []);
    assert.equal(vm.runInContext('magpieAudioCache.size', context), 0);
  }
});

test('a cancelled generation cannot poison the next stream or discard an already usable reply', async () => {
  const pending = [];
  const { context, played, spoken } = fixture({ engine: 'magpie', synthesize: () =>
    new Promise(resolve => pending.push(resolve)) });
  const old = context.createSpeechStream();
  old.push('Try again. ');
  const next = context.createSpeechStream();
  next.push('Try again. ');
  try {
    assert.equal(pending.length, 2, 'the abandoned request belongs only to the old stream');
    pending[0]({ audioBase64: 'AAAAAA==' });
    await tick();
    assert.deepEqual(played, []);
    pending[1]({ audioBase64: 'AAAAAA==' });
    assert.equal(await next.end('Try again.'), true);
    const repeat = context.createSpeechStream();
    assert.equal(await repeat.end('Try again.'), true);
    assert.equal(pending.length, 2, 'settled WAV still hot');
    assert.equal(played.length, 2);
    assert.equal(played[0], played[1]);
    assert.deepEqual(spoken, []);
  } finally {
    context.stopAssistantSpeech();
    for (const finish of pending) finish({ audioBase64: 'AAAAAA==' });
  }
});

test('a rejected lookahead uses Windows once for the remaining sentences with no new remote work', async () => {
  const requests = [];
  const { context, played, spoken } = fixture({ engine: 'magpie', synthesize: async ({ text }) => {
    requests.push(text);
    if (text === 'Second part.') throw new Error('Capacity');
    return { audioBase64: 'AAAAAA==' };
  } });
  const parts = ['First part.', 'Second part.', 'Third part.', 'Fourth part.', 'Last part.'];
  const stream = context.createSpeechStream();
  stream.push(parts.join(' ') + ' ');
  assert.equal(await stream.end(parts.join(' ')), true);
  assert.deepEqual(requests, parts.slice(0, 3));
  assert.deepEqual(spoken, parts.slice(1));
  assert.equal(played.length, 1);
});

test('a cancelled Windows queue leaves the new speech watchdog armed', async () => {
  const { context, spoken, pending } = fixture({ hold: true });
  const old = context.createSpeechStream();
  old.push('Old thought. ');
  const next = context.createSpeechStream();
  next.push('New thought. ');
  const watchdog = vm.runInContext('speakingWatchdog', context);
  try {
    await tick();
    assert.deepEqual(spoken, ['Old thought.', 'New thought.']);
    assert.equal(await old.done, false);
    assert.ok(watchdog);
    assert.equal(vm.runInContext('speakingWatchdog', context), watchdog);
    pending[1]();
    assert.equal(await next.end('New thought.'), true);
    assert.equal(vm.runInContext('speakingWatchdog', context), null);
  } finally { context.stopAssistantSpeech(); }
});

test('a streamed reply speaks each sentence in order as soon as it is complete', async () => {
  const { context, spoken, states } = fixture();
  let starts = 0;
  const stream = context.createSpeechStream({ onStart: () => starts++ });
  stream.push('Canberra is the capital. It was ');
  await tick();
  assert.deepEqual(spoken, ['Canberra is the capital.']);
  stream.push('chosen in 1908! Anything **else**?');
  assert.equal(await stream.end('Canberra is the capital. It was chosen in 1908! Anything **else**? Just ask.'), true);
  assert.deepEqual(spoken, ['Canberra is the capital.', 'It was chosen in 1908!', 'Anything else?', 'Just ask.']);
  assert.equal(starts, 1);
  assert.deepEqual(states, ['speaking']);
});

test('stopping speech ends the stream without speaking later sentences', async () => {
  const { context, spoken, pending } = fixture({ hold: true });
  const stream = context.createSpeechStream();
  stream.push('First sentence. Second sentence. ');
  await tick();
  assert.deepEqual(spoken, ['First sentence.']);
  context.stopAssistantSpeech();
  assert.equal(await stream.done, false);
  assert.equal(stream.failed, false, 'A user interruption is distinct from a playback failure');
  stream.push('Third sentence. ');
  pending.forEach(finish => finish());
  await tick();
  assert.deepEqual(spoken, ['First sentence.']);
  assert.equal(await stream.end('First sentence. Second sentence. Third sentence.'), false);
});

test('failed Windows playback settles false and never sends queued or later sentences', async () => {
  for (const rejected of [false, true]) {
    const { context, spoken } = fixture({ windowsResult: false });
    if (rejected) context.__spoken = async text => { spoken.push(text); throw new Error('Speech failed'); };
    const stream = context.createSpeechStream();
    stream.push('First sentence. Second sentence. ');
    assert.equal(await stream.done, false);
    assert.equal(stream.failed, true);
    stream.push('Third sentence. ');
    assert.equal(await stream.end('First sentence. Second sentence. Third sentence.'), false);
    await tick();
    assert.deepEqual(spoken, ['First sentence.']);
    assert.equal(vm.runInContext('speakingWatchdog', context), null);
  }
});

test('interrupted Magpie playback cannot count as a completed stream or replay in Windows', async () => {
  const { context, spoken, played } = fixture({ engine: 'magpie' });
  context.playSpeechChunk = async blob => { played.push(blob); return false; };
  const stream = context.createSpeechStream();
  stream.push('First sentence. Second sentence. ');
  assert.equal(await stream.end('First sentence. Second sentence.'), false);
  assert.equal(stream.failed, true);
  assert.equal(played.length, 1);
  assert.deepEqual(spoken, []);
});

test('a muted voice completes silently and a newer reply supersedes an older stream', async () => {
  const muted = fixture();
  muted.context.isTtsMuted = true;
  const silent = muted.context.createSpeechStream();
  silent.push('Nothing to hear. ');
  assert.equal(await silent.end('Nothing to hear.'), true);
  assert.deepEqual(muted.spoken, []);
  const { context, spoken } = fixture({ hold: true });
  const older = context.createSpeechStream();
  older.push('Old reply. ');
  const newer = context.createSpeechStream();
  assert.equal(await older.done, false);
  newer.push('New reply. ');
  await tick();
  assert.deepEqual(spoken, ['Old reply.', 'New reply.']);
});

test('Magpie sentences synthesize ahead of playback and a failure continues in the Windows voice', async () => {
  const requests = [];
  const { context, played, spoken } = fixture({ engine: 'magpie', synthesize: async ({ text }) => { requests.push(text); if (text.startsWith('Second')) throw new Error('Unavailable'); return { audioBase64: 'AAAAAA==' }; } });
  const stream = context.createSpeechStream();
  stream.push('First part. Second part. Third part. ');
  assert.deepEqual(requests, ['First part.', 'Second part.', 'Third part.'], 'All complete sentences start synthesizing immediately');
  assert.equal(await stream.end('First part. Second part. Third part.'), true);
  assert.equal(played.length, 1);
  assert.deepEqual(spoken, ['Second part.', 'Third part.']);
  assert.ok(vm.runInContext('magpieUnavailableUntil', context) > Date.now());
});
