'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { assets, compile, releaseStaging } = require('../../scripts/build-speech-runtime');

test('the pinned speech host creates the local worker beside its script and preserves audio samples', () => {
  const files = assets();
  assert.match(files['LICENSE.txt'], /Apache License/);
  assert.ok(files['vosk.js'].length < 50000);
  new vm.Script(files['vosk-worker.js']);
  const calls = [];
  class Worker {
    constructor(url) { this.url = url.href; }
    addEventListener(type, callback) { if (type === 'message') this.message = callback; }
    postMessage(message) { calls.push(message); }
  }
  const page = vm.createContext({ URL, Worker, crypto: globalThis.crypto, Float32Array, EventTarget, CustomEvent,
    document: { currentScript: { src: 'file:///C:/Olanga%20Control/build/speech/vosk.js' } } });
  vm.runInContext(files['vosk.js'], page);
  page.document.currentScript = null;
  const model = new page.Vosk.Model('olanga-asset://local/vosk-model-v2.tar.gz', -1);
  assert.equal(model.worker.url, 'file:///C:/Olanga%20Control/build/speech/vosk-worker.js');
  model.worker.message({ data: { event: 'load', result: true } });
  const recognizer = new model.KaldiRecognizer(16000);
  const input = Float32Array.of(-1, -.123456, 0, .5, 1);
  const copy = input.slice();
  recognizer.acceptWaveformFloat(input, 16000);
  assert.deepEqual(input, copy);
  assert.deepEqual(calls.at(-1).data, input.map(x => x * 32768));
  assert.notEqual(calls.at(-1).finish, true);
  recognizer.acceptFinalWaveformFloat(input, 16000);
  assert.equal(calls.at(-1).action, 'audioChunk');
  assert.equal(calls.at(-1).finish, true);
  assert.deepEqual(calls.at(-1).data, input.map(x => x * 32768));
  assert.deepEqual(input, copy);
  // The local PCM reader refills its packet after the worker replies.
  input.fill(0);
  assert.deepEqual(calls.at(-1).data, copy.map(x => x * 32768));
  assert.deepEqual(calls.at(-2).data, copy.map(x => x * 32768));
  recognizer.checkReply(7);
  assert.deepEqual({ ...calls.at(-1) }, { action: 'checkReply', recognizerId: recognizer.id, token: 7 });
  recognizer.remove();
  assert.equal(model.recognizers.size, 0);
  assert.equal(calls.at(-1).discard, false);
  const abandoned = new model.KaldiRecognizer(16000);
  abandoned.remove({ discard: true });
  assert.equal(model.recognizers.size, 0);
  assert.equal(calls.at(-1).action, 'remove');
  assert.equal(calls.at(-1).recognizerId, abandoned.id);
  assert.equal(calls.at(-1).discard, true);
  assert.equal(abandoned.renewWake(), null);
  for (const [rate, grammar, options] of [[16000], [48000, undefined, { wake: true }], [16000, '["hey"]', { wake: true }]]) {
    const plain = new model.KaldiRecognizer(rate, grammar, options);
    assert.equal(plain.renewWake(), null);
    plain.remove({ discard: true });
  }
  const listener = new model.KaldiRecognizer(16000, undefined, { wake: true });
  let old = 0, fresh = 0;
  listener.on('result', () => old++);
  const next = listener.renewWake();
  next.on('result', () => fresh++);
  assert.equal(listener.renewWake(), null);
  assert.notEqual(next.id, listener.id);
  assert.equal(model.recognizers.size, 1);
  assert.equal(calls.at(-1).previousWake, listener.id);
  assert.equal(calls.at(-1).recognizerId, next.id);
  model.worker.message({ data: { event: 'result', recognizerId: listener.id, result: { text: 'old' } } });
  assert.deepEqual([old, fresh], [0, 0]);
  model.worker.message({ data: { event: 'result', recognizerId: next.id, result: { text: 'new' } } });
  assert.deepEqual([old, fresh], [0, 1]);
  const dictation = next.renewWake('dictation');
  assert.equal(calls.at(-1).wake, false);
  assert.equal(calls.at(-1).previousWake, next.id);
  assert.equal(dictation.renewWake(), null, 'a dictation graph is never a source');
  const posted = calls.length;
  next.remove({ discard: true });
  assert.equal(calls.length, posted, 'retiring a transferred listener cannot discard the new owner');
  dictation.remove({ discard: true });
  assert.equal(model.recognizers.size, 0);
  assert.throws(() => compile('a future or damaged release'), /speech dependency changed/);
});

test('the embedded WASM bytes load without a URL fetch and older engines keep their loader', async () => {
  const source = assets()['vosk-worker.js'];
  const start = source.indexOf('function getBinaryPromise(){');
  const end = source.indexOf('function createWasm()', start);
  assert.ok(start >= 0 && end > start);
  const [, prefix, encoded] = /wasmBinaryFile="(data:application\/octet-stream;base64,)([A-Za-z0-9+/=]+)"/.exec(source);
  const url = prefix + encoded;
  const bytes = Buffer.from(encoded, 'base64');
  const calls = [];
  const context = {
    ENVIRONMENT_IS_WORKER: true, wasmBinaryFile: url, dataURIPrefix: prefix,
    wasmBinary: null, isDataURI: name => name.startsWith(prefix),
    Uint8Array: { fromBase64(value) { calls.push('decode'); return Buffer.from(value, 'base64'); } },
    fetch: async name => { calls.push(name === url ? 'fetch' : 'different'); return { ok: true, arrayBuffer: () => bytes }; },
    getBinary: () => { calls.push('override'); return context.wasmBinary; }
  };
  const getBinary = vm.runInNewContext(source.slice(start, end) + '\ngetBinaryPromise', context);
  assert.deepEqual(await getBinary(), bytes);
  assert.deepEqual(calls, ['decode']);
  context.wasmBinary = Uint8Array.of(1, 2, 3);
  assert.equal(await getBinary(), context.wasmBinary);
  context.wasmBinary = null;
  context.wasmBinaryFile = 'other';
  assert.equal(await getBinary(), bytes);
  context.wasmBinaryFile = url;
  delete context.Uint8Array.fromBase64;
  assert.equal(await getBinary(), bytes);
  assert.deepEqual(calls, ['decode', 'override', 'different', 'fetch']);
});

test('speech heap growth remains bounded above 80 MiB without limiting large allocations or retries', () => {
  const worker = assets()['vosk-worker.js'];
  const begin = worker.indexOf('function _emscripten_resize_heap(');
  const end = worker.indexOf('var ENV=', begin);
  assert.ok(begin >= 0 && end > begin);
  const attempts = [];
  const context = {
    HEAPU8: { length: 0 },
    alignUp: (n, alignment) => Math.ceil(n / alignment) * alignment,
    emscripten_realloc_buffer: n => { attempts.push(n); return attempts.length >= 3; }
  };
  const resize = vm.runInNewContext(worker.slice(begin, end) + '\n_emscripten_resize_heap;', context);
  const mib = 1024 * 1024;
  context.HEAPU8.length = 60 * mib;
  assert.equal(resize(60 * mib + 1), true);
  assert.equal(attempts[0], 72 * mib);
  attempts.length = 0;
  context.HEAPU8.length = 120 * mib;
  assert.equal(resize(120 * mib + 1), true);
  assert.deepEqual(attempts, [126 * mib, 123 * mib, 121.5 * mib]);
  assert.equal(resize(162 * mib + 1), true);
  assert.equal(attempts.at(-1), 162 * mib + 65536);
  assert.equal(resize(2147483649), false);
  assert.equal(attempts.length, 4);
});

test('a reply check uses the same worker queue and never decodes or finalizes audio', () => {
  const self = { addEventListener(type, fn) { if (type === 'message') this.receive = fn; } };
  const source = assets()['vosk-worker.js'];
  vm.runInNewContext(source.replace('new RecognizerWorker();', 'self.worker = new RecognizerWorker();'), { self });
  const sent = [];
  self.postMessage = value => sent.push(value);
  self.receive({ data: { action: 'checkReply', recognizerId: 'pending', token: 42 } });
  assert.deepEqual(sent.map(x => ({ ...x })), [{ event: 'replycheck', recognizerId: 'pending', token: 42 }]);
  assert.equal(self.worker.recognizers.size, 0);
});

test('wake renewal clears the audio buffer and rebases both segment and final word times', async () => {
  const self = { addEventListener() {} };
  const source = assets()['vosk-worker.js'];
  vm.runInNewContext(source.replace('new RecognizerWorker();', 'self.worker = new RecognizerWorker();'), { self });
  const worker = self.worker;
  const heap = new Float32Array(16002);
  let created = 0, deleted = 0, finals = 0, freed = 0, endpoint = false, error = false;
  const text = JSON.stringify({ text: 'hey', result: [{ word: 'hey', start: .999997, end: 1.21 }] });
  worker.Vosk = { HEAPF32: heap, _malloc: () => 4, _free() { freed++; },
    Recognizer: class {
      constructor() { created++; }
      SetWords() {}
      AcceptWaveform() { return endpoint; }
      PartialResult() { return '{"partial":"hey"}'; }
      Result() { return text; }
      FinalResult() { finals++; if (error) throw Error('decoder failed'); return text; }
      delete() { deleted++; }
    }
  };
  const start = async (id, previousWake) => {
    await worker.createRecognizer({ recognizerId: id, sampleRate: 16000, wake: true, previousWake });
    await worker.setConfiguration({ key: 'words', value: true, recognizerId: id });
    return worker.recognizers.get(id);
  };
  const send = (id, length) => worker.processAudioChunk({ recognizerId: id,
    sampleRate: 16000, data: new Float32Array(length).fill(11) });
  const first = await start('one');
  await send('one', 16000);
  await worker.retrieveFinalResult('one');
  assert.equal(await start('two', 'one'), first);
  assert.equal(worker.recognizers.size, 1);
  assert.equal(worker.recognizers.has('one'), false);
  assert.equal(heap.some(value => value !== 0), false);
  assert.deepEqual([created, deleted, finals, freed], [1, 0, 1, 1]);
  endpoint = true;
  const segment = await send('two', 4096);
  assert.deepEqual({ ...segment.result.result[0] }, { word: 'hey', start: 0, end: .21 });
  assert.equal(segment.recognizerId, 'two');
  endpoint = false;
  await send('two', 4096);
  const final = await worker.retrieveFinalResult('two');
  assert.deepEqual({ ...final.result.result[0] }, { word: 'hey', start: 0, end: .21 });
  assert.equal(final.recognizerId, 'two');
  assert.equal(await start('three', 'two'), first);
  assert.equal(first.offset, 24192);
  await send('three', 1024);
  assert.equal(await start('four', 'three'), first);
  assert.equal(finals, 3, 'a short active interruption must finalize first');
  assert.equal(first.offset, 25216);

  // A finalization failure and an endpoint with no new speech both get
  // fresh decoders. The request can continue without any previous words.
  await send('four', 1024);
  error = true;
  const fresh = await start('five', 'four');
  assert.notEqual(fresh, first);
  assert.equal(fresh.offset, undefined);
  assert.equal(deleted, 1);
  error = false; endpoint = true;
  await send('five', 1024);
  await worker.retrieveFinalResult('five');
  const afterEndpoint = await start('six', 'five');
  assert.notEqual(afterEndpoint, fresh);
  assert.equal(deleted, 2);
  endpoint = false;
  await send('six', 1024);
  afterEndpoint.samples = 16000 * 90 + 1;
  assert.notEqual(await start('seven', 'six'), afterEndpoint);
  assert.equal(deleted, 3);
  await worker.removeRecognizer('seven', true);
  assert.equal(worker.recognizers.size, 0);
  assert.equal(created, deleted);
});

test('a failed or malformed recognition result can never become the next wake or dictation engine', async () => {
  const self = { addEventListener() {} };
  const source = assets()['vosk-worker.js'];
  vm.runInNewContext(source.replace('new RecognizerWorker();', 'self.worker = new RecognizerWorker();'), { self });
  const worker = self.worker;
  const heap = new Float32Array(64);
  let fault, deleted = 0;
  const fail = () => { throw Error('decoder fault'); };
  worker.Vosk = { HEAPF32: heap, _malloc: () => 4, _free() {},
    Recognizer: class {
      SetWords() {}
      AcceptWaveform() { return fault === 'accept' ? fail() : fault === 'endpoint'; }
      PartialResult() {
        if (fault === 'partial') fail();
        return fault === 'shape' ? '{}' : '{"partial":"hey"}';
      }
      Result() { return 'invalid'; }
      FinalResult() {
        if (fault === 'final') fail();
        return fault === 'handoff' || fault === 'invalid' ? '{"error":true}' : '{"text":"hey"}';
      }
      delete() { deleted++; }
    }
  };
  const send = () => worker.processAudioChunk({ recognizerId: 'original', sampleRate: 16000, data: Float32Array.of(3, 7) });
  for (const mode of ['accept', 'endpoint', 'partial', 'shape', 'final', 'invalid', 'handoff']) {
    for (const wake of [true, false]) {
      fault = mode;
      const before = deleted;
      await worker.createRecognizer({ recognizerId: 'original', sampleRate: 16000, wake: true });
      await worker.setConfiguration({ recognizerId: 'original', key: 'words', value: true });
      const first = worker.recognizers.get('original');
      if (mode === 'handoff') await send();
      else {
        if (mode === 'invalid' || mode === 'final') {
          await send();
          await assert.rejects(worker.retrieveFinalResult('original'));
        } else await assert.rejects(send());
        fault = null;
        // Even a valid packet queued before the renderer saw the error
        // cannot turn this same decoder back into a transfer candidate.
        await assert.rejects(send());
      }
      await worker.createRecognizer({ recognizerId: 'next', sampleRate: 16000, previousWake: 'original', wake });
      assert.notEqual(first, worker.recognizers.get('next'), mode);
      assert.equal(worker.recognizers.size, 1);
      assert.equal(heap.some(x => x !== 0), false);
      assert.equal(deleted, before + 1);
      await worker.removeRecognizer('next', true);
    }
  }
});

test('discarding a wake releases native resources once and leaves the command final intact', async () => {
  const source = assets()['vosk-worker.js'];
  const self = { addEventListener(type, fn) { if (type === 'message') this.receive = fn; } };
  vm.runInNewContext(source.replace('new RecognizerWorker();', 'self.worker = new RecognizerWorker();'), { self });
  const worker = self.worker;
  const events = [];
  worker.Vosk = { _free(address) { events.push('free ' + address); } };
  for (const [id, buffAddr] of [['wake', 10], ['command', 20], ['normal', 30]]) {
    worker.recognizers.set(id, { id, buffAddr, buffSize: 32, recognizer: {
      FinalResult() { events.push('final ' + id); return JSON.stringify({ text: id }); },
      delete() { events.push('delete ' + id); }
    } });
  }
  const send = (action, recognizerId, discard) => new Promise(resolve => {
    self.postMessage = resolve;
    self.receive({ data: { action, recognizerId, discard } });
  });
  assert.equal((await send('remove', 'wake', true)).event, 'discarded');
  assert.equal((await send('remove', 'wake', true)).event, 'error');
  assert.deepEqual(events, ['free 10', 'delete wake']);
  const final = await send('retrieveFinalResult', 'command');
  assert.equal(final.result.text, 'command');
  assert.equal((await send('remove', 'command', true)).event, 'discarded');
  assert.equal((await send('remove', 'normal')).result.text, 'normal');
  assert.equal(worker.recognizers.size, 0);
  assert.deepEqual(events.slice(2), ['final command', 'free 20', 'delete command', 'final normal', 'free 30', 'delete normal']);
});

test('the last audio block yields one final reply without computing a partial hypothesis', async () => {
  const self = { addEventListener(type, fn) { if (type === 'message') this.receive = fn; } };
  const source = assets()['vosk-worker.js'];
  vm.runInNewContext(source.replace('new RecognizerWorker();', 'self.worker = new RecognizerWorker();'), { self });
  const worker = self.worker;
  const heap = new Float32Array(16);
  worker.Vosk = { HEAPF32: heap, _malloc: () => 4, _free() {} };
  const calls = [];
  let endpoint = false;
  worker.recognizers.set('test', { id: 'test', sampleRate: 16000, recognizer: {
    AcceptWaveform(ptr, length) {
      assert.equal(ptr, 4);
      assert.equal(length, 2);
      assert.deepEqual(Array.from(heap.slice(1, 3)), [1024, -1024]);
      calls.push('accept');
      return endpoint;
    },
    Result() { calls.push('endpoint'); return '{"text":"complete"}'; },
    FinalResult() { calls.push('final'); return '{"text":"last word"}'; },
    PartialResult() { calls.push('partial'); return '{"partial":"pending"}'; }
  } });
  const receive = (finish, recognizerId = 'test') => new Promise(resolve => {
    self.postMessage = resolve;
    self.receive({ data: { action: 'audioChunk', sampleRate: 16000, recognizerId, data: Float32Array.of(1024, -1024), finish } });
  });
  assert.equal((await receive(false)).event, 'partialresult');
  assert.equal((await receive('yes')).event, 'partialresult');
  const last = await receive(true);
  assert.equal(last.event, 'result');
  assert.equal(last.result.text, 'last word');
  assert.equal(last.recognizerId, 'test');
  endpoint = true;
  assert.equal((await receive(true)).result.text, 'complete');
  assert.equal((await receive(true, 'retired')).event, 'error');
  assert.deepEqual(calls, ['accept', 'partial', 'accept', 'partial', 'accept', 'final', 'accept', 'endpoint']);
});

function fixture() {
  const large = new Uint8Array(71000), heap = new Uint8Array(95000), small = new Uint8Array(10);
  const mount = { mountpoint: '/vosk' };
  const file = contents => ({ mode: 'file', contents, mount });
  const root = { mount, mode: 'dir', contents: { small: file(small), heap: file(heap),
    graph: { mode: 'dir', contents: { model: file(large), otherView: file(large.subarray(1)) } } } };
  const unmounted = [];
  const FS = {
    streams: [null, { node: { mount: { mountpoint: '/dev' } } }],
    lookupPath(path) { assert.equal(path, '/vosk/model'); return { node: root }; },
    isFile: mode => mode === 'file', isDir: mode => mode === 'dir',
    unmount(path) { assert.equal(large.byteLength, 71000); unmounted.push(path); }
  };
  return { run: () => releaseStaging({ FS, HEAPU8: heap }, '/vosk', '/vosk/model'), FS, root, large, small, heap, unmounted };
}

test('release only the private model file buffers after a successful unmount', () => {
  const f = fixture();
  f.run();
  assert.deepEqual(f.unmounted, ['/vosk']);
  assert.equal(f.large.byteLength, 0);
  assert.equal(f.small.byteLength, 10);
  assert.equal(f.heap.byteLength, 95000);
});

test('open files, unexpected mounts and unmount failures never discard their backing store', () => {
  for (const fault of ['open', 'mount', 'unmount']) {
    const f = fixture();
    if (fault === 'open') f.FS.streams.push({ node: f.root.contents.small });
    if (fault === 'mount') f.root.mount.mountpoint = '/another';
    if (fault === 'unmount') {
      f.FS.unmount = () => { throw Error('busy'); };
      assert.throws(f.run, /busy/);
    } else f.run();
    assert.deepEqual(f.unmounted, []);
    assert.equal(f.large.byteLength, 71000);
  }
});
