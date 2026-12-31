'use strict';

const { test } = require('node:test');
const { EventEmitter, getEventListeners } = require('node:events');
const assert = require('node:assert/strict');
const { constants } = require('node:http2');
const zlib = require('node:zlib');
const { createNvidiaTts } = require('../../desktop/nvidia-tts');

const tick = () => new Promise(resolve => setImmediate(resolve));
function frame(data, compress) {
  const bytes = compress ? compress(Buffer.from(data)) : Buffer.from(data);
  const header = Buffer.alloc(5);
  header[0] = compress ? 1 : 0;
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}
const sample = () => frame([10, 2, 30, 0]);

// Use the real encoders, parser, session pool and retry logic. Only the
// HTTP/2 connection and function list are simulated. Nothing leaves Node.
function fixture(t, options = {}) {
  const calls = [], sessions = [], owner = {}, discoveries = [];
  const connect = authority => {
    assert.equal(authority, 'https://grpc.nvcf.nvidia.com:443');
    const client = new EventEmitter();
    sessions.push(client);
    client.close = () => { client.closed = true; client.emit('close'); };
    client.request = headers => {
      const req = Object.assign(new EventEmitter(), { headers, client, resets: [] });
      req.close = code => { req.resets.push(code); req.emit('close'); };
      req.end = body => { req.body = body; calls.push(req); };
      req.finish = (data = sample(), trailers = { 'grpc-status': '0' }, status = 200) => {
        req.emit('response', { ':status': status });
        req.emit('data', data.subarray(0, 3));
        req.emit('data', data.subarray(3));
        req.emit('trailers', trailers);
        req.emit('end');
        req.emit('close');
      };
      req.fail = (code, message) => req.finish(Buffer.alloc(0), { 'grpc-status': code, 'grpc-message': message });
      return req;
    };
    return client;
  };
  const service = createNvidiaTts({ connect, fetchImpl: async (url, { signal }) => {
    discoveries.push(signal);
    return { ok: true, json: async () => ({ functions: [{ id: 'alternate', name: 'Magpie' }] }) };
  }, ...options });
  t.after(() => service.dispose());
  const speak = (requestId, caller = owner, extra = {}) => service.synthesize(caller,
    { requestId, apiKey: 'fake', text: 'Olanga fixture.', functionId: 'demo', ...extra });
  return { speak, service, calls, sessions, owner, discoveries };
}

test('cancel closes exactly one pending stream without affecting the session or next reply', async t => {
  const { speak, calls, sessions, owner, service } = fixture(t);
  const one = speak('speech-a'), two = speak('speech-b');
  assert.equal(calls.length, 2);
  assert.match(calls[0].headers[':path'], /\/Synthesize$/);
  assert.equal(calls[0].headers['function-id'], 'demo');
  assert.equal(calls[0].headers['grpc-timeout'], '12000m');
  assert.equal(calls[0].headers.authorization, 'Bearer fake');
  assert.equal(calls[0].body.readUInt32BE(1), calls[0].body.length - 5);
  assert.ok(calls[0].body.includes('Olanga fixture.'));
  assert.ok(calls[0].body.includes('Magpie-Multilingual.EN-US.Sofia'));
  assert.equal(calls[0].body.includes('speech-a'), false, 'local IDs never go to the voice service');
  assert.equal(service.cancel({}, 'speech-a'), false);
  assert.equal(service.cancel(owner, 'speech-a'), true);
  assert.equal(service.cancel(owner, 'speech-a'), false);
  await assert.rejects(one, { name: 'AbortError' });
  assert.deepEqual(calls[0].resets, [constants.NGHTTP2_CANCEL]);
  assert.deepEqual(calls[1].resets, []);
  calls[0].finish();
  calls[0].emit('error', new Error('Late error'));
  calls[1].finish();
  assert.deepEqual(await two, Buffer.from([30, 0]));
  assert.equal(service.cancel(owner, 'speech-b'), false);
  const three = speak('speech-c');
  calls[2].finish();
  await three;
  assert.equal(sessions.length, 1);
  assert.equal(getEventListeners(sessions[0], 'error').length, 1, 'per-call listeners were removed');
});

test('a renderer reload retires its config and voice requests including those without ids', async t => {
  const { speak, calls, owner, service } = fixture(t);
  const config = service.configure(owner, 'fake', 'demo');
  const first = speak(undefined);
  const other = speak('second-owner', {});
  await tick();
  service.cancelOwner(owner);
  await Promise.all([config, first].map(p => assert.rejects(p, { name: 'AbortError' })));
  assert.deepEqual(calls.map(c => c.resets.length), [1, 0, 1]);
  calls[1].finish();
  assert.deepEqual(await other, Buffer.from([30, 0]));
  assert.equal(calls.length, 3);
});

test('reject duplicate and invalid active ids without overwriting a live request', async t => {
  const { speak, calls, service, owner } = fixture(t);
  const first = speak('original');
  await assert.rejects(speak('original'), /already running/);
  for (const value of ['', null, 1, {}, 'a b', 'x'.repeat(101)]) await assert.rejects(speak(value), /Invalid speech/);
  assert.equal(calls.length, 1);
  assert.equal(service.cancel(owner, 'original'), true);
  await assert.rejects(first, { name: 'AbortError' });
});

test('shutdown closes the session, stops in-flight synthesis and rejects future work', async t => {
  const { speak, calls, sessions, service } = fixture(t);
  const now = speak('active');
  service.dispose();
  await assert.rejects(now, { name: 'AbortError' });
  await assert.rejects(speak('next'), /closing/);
  assert.equal(calls[0].resets.length, 1);
  assert.equal(sessions[0].closed, true);
  assert.equal(calls.length, 1);
});

test('a service retry can be cancelled during backoff and makes no extra call', async t => {
  const { speak, calls, service, owner } = fixture(t);
  const pending = speak('retry');
  calls[0].fail('4', 'Unavailable');
  await tick();
  assert.equal(service.cancel(owner, 'retry'), true);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls.length, 1);
});

test('aborting function discovery never starts a late synthesis', async t => {
  let seen;
  const { speak, calls, service, owner } = fixture(t, { fetchImpl: async (_, { signal }) => {
    seen = signal;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const work = speak('discover', owner, { functionId: '' });
  await tick();
  calls[0].fail('5', 'Function%20not%20found%20for%20account');
  await tick();
  assert.equal(seen.aborted, false);
  service.cancel(owner, 'discover');
  await assert.rejects(work, { name: 'AbortError' });
  assert.equal(seen.aborted, true);
  assert.equal(calls.length, 1);
});

test('account discovery and configuration preserve fallback, compressed frames and PCM order', async t => {
  const { speak, calls, service, discoveries, owner } = fixture(t);
  const first = speak('lookup', owner, { functionId: '' });
  await tick();
  calls[0].fail('5', 'Function%20not%20found%20for%20account');
  await tick();
  assert.equal(calls[1].headers['function-id'], 'alternate');
  calls[1].finish(Buffer.concat([frame([10, 2, 1, 2, 10, 2, 3, 4]), frame([10, 2, 5, 6], zlib.gzipSync), frame([10, 2, 7, 8], zlib.deflateSync)]));
  assert.deepEqual(await first, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
  const next = speak('again', owner, { functionId: '' });
  await tick();
  assert.equal(calls[2].headers['function-id'], 'alternate');
  assert.equal(discoveries.length, 1);
  calls[2].finish();
  await next;
  const config = service.configure(owner, 'fake', 'demo');
  await tick();
  assert.match(calls[3].headers[':path'], /GetRivaSynthesisConfig$/);
  calls[3].finish(frame([]));
  assert.deepEqual(await config, { functionId: 'demo', modelConfig: [] });
});

test('a session failure disconnects the broken client without leaking the previous request', async t => {
  const { speak, sessions, calls } = fixture(t);
  const one = speak('first');
  sessions[0].emit('error', new Error('Connection closed'));
  await assert.rejects(one, /Connection closed/);
  assert.equal(sessions[0].closed, true);
  const next = speak('second');
  assert.equal(sessions.length, 2);
  sessions[0].emit('goaway');
  calls[1].finish();
  await next;
  assert.equal(sessions[1].closed, undefined);
});

test('idle close never races pending speech and reconnects after the final request', async t => {
  const { speak, sessions, calls } = fixture(t, { idleMs: 5 });
  const one = speak('first'), two = speak('second');
  calls[0].finish();
  await one;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(sessions[0].closed, undefined);
  calls[1].finish();
  await two;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(sessions[0].closed, true);
  const next = speak('third');
  assert.equal(sessions.length, 2);
  calls[2].finish();
  await next;
});

test('closed, incomplete and malformed upstream replies fail before playback', async t => {
  const { speak, calls } = fixture(t);
  for (const [i, [complete, expected]] of [
    [c => c.emit('close'), /closed/],
    [c => c.emit('aborted'), /closed/],
    [c => c.fail('7', 'bad%code'), /gRPC 7/],
    [c => c.finish(sample(), {}, 403), /HTTP 403/],
    [c => c.finish(Buffer.alloc(0)), /No audio/],
    [c => c.finish(Buffer.concat([sample(), Buffer.from([0])])), /truncated/i],
    [c => c.finish(Buffer.concat([sample(), sample().subarray(0, 7)])), /truncated/i],
    [c => c.finish(frame([10, 8, 1, 2])), /truncated/i],
    [c => c.finish(frame([10, 2, 1, 2, 17, 3])), /truncated/i],
    [c => c.finish(frame([10, 0])), /No audio/],
    [c => c.finish(frame([10, 1, 1])), /incomplete/i]
  ].entries()) {
    const work = speak('bad-' + i);
    complete(calls.at(-1));
    await assert.rejects(work, expected);
  }
});
