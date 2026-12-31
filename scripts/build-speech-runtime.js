'use strict';

// Split the pinned vosk-browser bundle at build time. Keep the upstream API,
// model and persistent cache intact.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { addDecoderKernels } = require('./speech-matrix');
const root = path.resolve(__dirname, '..');
const fingerprint = '29504515526e974f4cb053cf08811c4de5fb2a74007c0a5a957db50eaa8d5d0c';
const notice = `/* vosk-browser 0.0.8 by Ciaran O'Reilly, Apache-2.0. See LICENSE.txt.
 * Modified by Olanga for a separate worker, lower staging memory, deterministic
 * SIMD matrix multiplication, compact label search, conditional audio logging,
 * wake graph reuse, final packets, reply checks and optional transcript disposal. */\n`;

// Runs inside the dedicated, single-model worker, after IDBFS has synced
// and the model constructor has copied the files into native memory. Never
// unlink the cached files, detach the WASM heap or close an active stream.
function releaseStaging(module, storagePath, modelPath) {
  const fs = module.FS;
  if (typeof ArrayBuffer.prototype.transfer !== 'function') return;
  if (fs.streams.some(s => s?.node?.mount?.mountpoint === storagePath)) return;
  const buffers = new Set();
  function visit(node) {
    if (fs.isDir(node.mode)) {
      for (const child of Object.values(node.contents)) visit(child);
    } else if (fs.isFile(node.mode)) {
      const data = node.contents;
      if (data instanceof Uint8Array && data.byteLength >= 65536 &&
          data.buffer instanceof ArrayBuffer && data.buffer !== module.HEAPU8.buffer) {
        buffers.add(data.buffer);
      }
    }
  }
  const folder = fs.lookupPath(modelPath).node;
  if (folder.mount?.mountpoint !== storagePath) return;
  visit(folder);
  fs.unmount(storagePath);
  // Merely dropping references leaves the large backing stores allocated
  // until a later collection, which can be hours away on a quiet PC.
  for (const buffer of buffers) buffer.transfer(0);
}

function replaceOnce(source, marker, replacement) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0 && start === source.lastIndexOf(marker), 'Unexpected speech bundle format');
  return source.slice(0, start) + replacement + source.slice(start + marker.length);
}

// A completed wake and a later wake can share Vosk's expensive search
// graph. FinalResult resets the utterance. Result alone is an endpoint
// inside a continuous stream, so it cannot authorize a handoff.
function renewWake(worker, previousId, id, wake) {
  const old = worker.recognizers.get(previousId);
  if (!old?.wake) return false;
  worker.recognizers.delete(previousId);
  if (old.buffAddr != null) {
    const from = old.buffAddr / 4;
    worker.Vosk.HEAPF32.fill(0, from, from + old.buffSize / 4);
    worker.freeBuffer(old);
  }
  // Keep the native clock short enough for sub-sample accuracy. Never
  // transfer a grammar, dictation, endpoint or failed decoding session.
  if (old.words && old.samples > 0 && old.samples <= 90 * 16000 &&
      (old.state === 'final' || old.state === 'running')) {
    try {
      if (old.state === 'running') readHypothesis(old, 'FinalResult');
      old.state = 'ready';
      old.wake = wake;
      old.offset = old.samples;
      old.id = id;
      worker.recognizers.set(id, old);
      return true;
    } catch { /* Construct a clean recognizer below. */ }
  }
  old.recognizer.delete();
  return false;
}

// The next worker message can already be queued when decoding fails.
// Only allow a transfer after the native call and its reply both succeed.
function readHypothesis(entry, method) {
  const previous = entry.state;
  if (entry.wake) {
    if (previous === 'failed') throw new Error('Wake recognition stopped');
    entry.state = 'failed';
  }
  const json = entry.recognizer[method]();
  const partial = method === 'PartialResult';
  const reply = partial ? JSON.parse(json) : wakeResult(json, entry);
  if (entry.wake) {
    if (typeof reply?.[partial ? 'partial' : 'text'] !== 'string') {
      throw new Error('Invalid wake recognition result');
    }
    entry.state = method === 'FinalResult' && previous === 'running' ? 'final' : previous;
  }
  return reply;
}

// Vosk reports absolute time even after FinalResult. Normalize word times
// for each new listener, preserving any fractional alignment away from
// the usual 30 ms steps. No text or samples enter the next turn.
function wakeResult(json, entry) {
  const reply = JSON.parse(json);
  if (entry.offset && Array.isArray(reply.result)) {
    const seconds = value => {
      const frame = value * 16000 - entry.offset;
      if (Math.abs(frame) < .25) return 0;
      const step = Math.round(frame / 480) * 480;
      return (Math.abs(frame - step) < .25 ? step : frame) / 16000;
    };
    for (const word of reply.result) {
      if (Number.isFinite(word?.start)) word.start = seconds(word.start);
      if (Number.isFinite(word?.end)) word.end = seconds(word.end);
    }
  }
  return reply;
}

// The old listener is unregistered synchronously. Even an already queued
// callback cannot arrive on the replacement's event target.
function addWakeRenewal(host, worker) {
  host = replaceOnce(host, 'constructor(sampleRate, grammar) {',
    'constructor(sampleRate, grammar, options) {');
  host = replaceOnce(host, 'model.registerRecognizer(this);', `this.wake = options?.wake === true && sampleRate === 16000 && !grammar;
                model.registerRecognizer(this);`);
  host = replaceOnce(host, 'action: "create",', `action: "create",
                    ...((this.wake || options?.previousWake) && { wake: this.wake, previousWake: options.previousWake }),`);
  host = replaceOnce(host, 'model.unregisterRecognizer(this.id);',
    'if (this.transferred) return;\n                model.unregisterRecognizer(this.id);');
  host = replaceOnce(host, 'checkReply(token) {', `renewWake(purpose = 'wake') {
                if (!this.wake || !model.recognizers.has(this.id)) return null;
                const next = new model.KaldiRecognizer(16000, undefined, { wake: purpose === 'wake', previousWake: this.id });
                this.transferred = true;
                model.unregisterRecognizer(this.id);
                return next;
            }
            checkReply(token) {`);
  worker = replaceOnce(worker, 'class RecognizerWorker {',
    renewWake.toString() + '\n' + wakeResult.toString() + '\n' + readHypothesis.toString() + '\nclass RecognizerWorker {');
  worker = replaceOnce(worker, 'createRecognizer({ recognizerId, sampleRate, grammar, }) {',
    'createRecognizer({ recognizerId, sampleRate, grammar, wake, previousWake }) {');
  worker = replaceOnce(worker, 'let recognizer;', `wake = wake === true && sampleRate === 16000 && !grammar;
                    if (previousWake && sampleRate === 16000 && !grammar &&
                        renewWake(this, previousWake, recognizerId, wake)) return;
                    let recognizer;`);
  worker = replaceOnce(worker, 'this.recognizers.set(recognizerId, {',
    'this.recognizers.set(recognizerId, { wake,');
  worker = replaceOnce(worker, 'if (recognizer.recognizer.AcceptWaveform(recognizer.buffAddr, data.length)) {',
    `if (recognizer.state === 'failed') throw new Error('Wake recognition stopped');
                if (recognizer.wake) recognizer.state = 'failed';
                const endpoint = recognizer.recognizer.AcceptWaveform(recognizer.buffAddr, data.length);
                if (recognizer.wake) {
                    recognizer.samples = (recognizer.samples || 0) + data.length;
                    recognizer.state = endpoint ? 'endpoint' : 'running';
                }
                if (endpoint) {`);
  for (const method of ['PartialResult', 'Result', 'FinalResult']) {
    const call = 'recognizer.recognizer.' + method + '()';
    assert.equal(worker.split(call).length - 1, method === 'FinalResult' ? 2 : 1);
    worker = worker.replaceAll(call, "readHypothesis(recognizer, '" + method + "')");
  }
  for (const key of ['json', 'finalResult']) {
    const parse = 'result: JSON.parse(' + key + ')';
    assert.equal(worker.split(parse).length - 1, 2);
    worker = worker.replaceAll(parse, 'result: ' + key);
  }
  return { host, worker };
}

function compile(source) {
  assert.equal(crypto.createHash('sha256').update(source).digest('hex'), fingerprint,
    'The speech dependency changed. Review the worker build before updating its fingerprint.');
  const embedded = /var WorkerFactory = createBase64WorkerFactory\('([A-Za-z0-9+/=]+)', null, false\);/.exec(source);
  assert.ok(embedded, 'Missing embedded speech worker');
  let worker = addDecoderKernels(Buffer.from(embedded[1], 'base64').toString('utf8'));
  const url = 'const workerURL = new URL("vosk-worker.js", document.currentScript.src);';
  let host = replaceOnce(source, embedded[0], url + '\n    function WorkerFactory() { return new Worker(workerURL); }');
  host = replaceOnce(host, 'const data = buffer.map((value) => value * 0x8000);',
    'const data = new Float32Array(buffer.length);\n                for (let i = 0; i < buffer.length; i++) data[i] = buffer[i] * 0x8000;');
  // The pinned decoder is already in this worker as a base64 data URL.
  // Decode it directly instead of asking Chromium to parse and fetch a
  // multi-megabyte URL on each cold start. Keep the original loader for
  // browsers without the native decoder and for explicit binary overrides.
  const binary = 'function getBinaryPromise(){';
  worker = replaceOnce(worker, binary, binary + `if (!wasmBinary && isDataURI(wasmBinaryFile) && typeof Uint8Array.fromBase64 === "function") {
    return Promise.resolve().then(function () {
      return Uint8Array.fromBase64(wasmBinaryFile.slice(dataURIPrefix.length));
    });
  }`);
  // The model already occupies a large heap. At 120 MiB the stock 20%
  // growth step can commit another 24 MiB for a small allocation. Grow in
  // smaller steps after staging. Keep the Emscripten limit, requested size,
  // page alignment and backoff path unchanged.
  worker = replaceOnce(worker, 'oldSize*(1+.2/cutDown)',
    'oldSize*(1+(oldSize >= 80*1024*1024 ? .05 : .2)/cutDown)');
  worker = replaceOnce(worker, 'this.logger.debug(JSON.stringify(message));',
    'if (this.logger.getLogLevel() >= 3) this.logger.debug(JSON.stringify(message));');
  // The pinned worker runs the decoder synchronously, then posts its
  // result in a microtask. A later message on the same port cannot pass
  // that result. No microphone data is sent with a reply check.
  const terminate = 'if (ClientMessage.isTerminateMessage(message)) {';
  worker = replaceOnce(worker, terminate, `if (message.action === "checkReply") {
                ctx.postMessage({ event: "replycheck", recognizerId: message.recognizerId, token: message.token });
                return;
            }
            ` + terminate);
  // An explicit last packet has no later audio. If AcceptWaveform found
  // an endpoint, its Result already contains the finished segment. Otherwise
  // finalize there, without decoding a partial or bouncing via the renderer.
  host = replaceOnce(host, 'acceptWaveformFloat(buffer, sampleRate) {',
    `checkReply(token) {
                model.postMessage({ action: "checkReply", recognizerId: this.id, token });
            }
            acceptFinalWaveformFloat(buffer, sampleRate) {
                this.acceptWaveformFloat(buffer, sampleRate, true);
            }
            acceptWaveformFloat(buffer, sampleRate, finish = false) {`);
  host = replaceOnce(host, 'action: "audioChunk",', 'action: "audioChunk", finish: finish === true,');
  worker = replaceOnce(worker, 'processAudioChunk({ recognizerId, data, sampleRate, }) {',
    'processAudioChunk({ recognizerId, data, sampleRate, finish }) {');
  worker = replaceOnce(worker, 'json = recognizer.recognizer.PartialResult();',
    'if (finish === true) return this.retrieveFinalResult(recognizerId);\n                    json = recognizer.recognizer.PartialResult();');
  // The wake and command decoders share a worker. After a wake, finalizing
  // its abandoned transcript blocks the first command packet. Opt in only
  // when the caller is done with the recognizer. Normal remove() and explicit
  // retrieveFinalResult() retain their upstream behavior.
  host = replaceOnce(host, 'remove() {', 'remove(options) {');
  host = replaceOnce(host, 'action: "remove",', 'action: "remove", discard: options?.discard === true,');
  worker = replaceOnce(worker, 'this.removeRecognizer(message.recognizerId)',
    'this.removeRecognizer(message.recognizerId, message.discard === true)');
  worker = replaceOnce(worker, 'removeRecognizer(recognizerId) {', 'removeRecognizer(recognizerId, discard = false) {');
  const removeAt = worker.indexOf('removeRecognizer(recognizerId, discard = false) {');
  worker = worker.slice(0, removeAt) + replaceOnce(worker.slice(removeAt),
    'const finalResult = recognizer.recognizer.FinalResult();',
    'const finalResult = discard ? null : recognizer.recognizer.FinalResult();');
  worker = replaceOnce(worker, 'this.recognizers.delete(recognizerId);',
    'this.recognizers.delete(recognizerId);\n                if (discard) return { event: "discarded", recognizerId };');
  ({ host, worker } = addWakeRenewal(host, worker));
  const construct = 'this.model = new this.Vosk.Model(modelPath);';
  worker = replaceOnce(worker, construct, construct + `
                    try { (${releaseStaging.toString()})(this.Vosk, storagePath, modelPath); }
                    catch (_) { /* Cleanup must never block a successfully loaded model. */ }`);
  return { 'vosk.js': notice + host, 'vosk-worker.js': notice + worker };
}

function assets() {
  const source = fs.readFileSync(path.join(root, 'node_modules/vosk-browser/dist/vosk.js'), 'utf8');
  return { ...compile(source), 'LICENSE.txt': fs.readFileSync(path.join(root, 'docs/VOSK_BROWSER_LICENSE.txt'), 'utf8') };
}

function buildSpeechRuntime() {
  const output = path.join(root, 'build', 'speech');
  const files = assets();
  fs.mkdirSync(output, { recursive: true });
  for (const [name, contents] of Object.entries(files)) fs.writeFileSync(path.join(output, name), contents);
}

if (require.main === module) buildSpeechRuntime();
module.exports = Object.assign(buildSpeechRuntime, { assets, compile, releaseStaging });
