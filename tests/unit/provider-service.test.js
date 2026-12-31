const test = require('node:test');
const assert = require('node:assert/strict');
const { createProviderService, validateRequest, LIMITS } = require('../../desktop/provider-service');

const body = () => ({ contents: [{ role: 'user', parts: [{ text: 'A private test prompt.' }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 500, thinkingConfig: { thinkingLevel: 'LOW' } } });
const request = (extra = {}) => ({ requestId: 'test-request', model: 'gemini-3.5-flash', body: body(), ...extra });
const response = (text = 'Hello world', extra = {}) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], ...extra }), { status: 200, headers: { 'content-type': 'application/json' } });
function fixture(options = {}) {
  const calls = [], delays = [];
  const service = createProviderService({
    getCredentials: async () => ({ keys: ['saved-secret-key'], rotation: false }),
    sleep: async ms => { delays.push(ms); },
    ...options,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return options.fetchImpl ? options.fetchImpl(url, init, calls.length) : response(); }
  });
  return { service, calls, delays };
}

test('the main service reads saved credentials and uses only the fixed endpoint and header', async () => {
  const h = fixture({ fetchImpl: async () => response('', { candidates: [{ content: { parts: [{ text: 'private reasoning', thought: true }, { text: 'Hello ' }, { text: 'world' }] } }] }) });
  const result = await h.service.generate(request());
  assert.equal(result.text, 'Hello world');
  assert.equal(h.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent');
  assert.equal(h.calls[0].init.headers['x-goog-api-key'], 'saved-secret-key');
  assert.equal(h.calls[0].init.redirect, 'error');
  assert.ok(!JSON.stringify(result).includes('saved-secret-key'));
  assert.ok(!h.calls[0].url.includes('saved-secret-key'));
  h.service.dispose();
});

test('validation rejects credential/endpoint injection and unsupported request capabilities before reading keys', async () => {
  let reads = 0;
  const h = fixture({ getCredentials: () => { reads++; return { keys: [] }; } });
  for (const bad of [request({ apiKey: 'renderer-key' }), request({ url: 'https://other.example' }), request({ model: '../secret' }), request({ model: 'arbitrary-model' }), request({ body: { ...body(), tools: [{ functionDeclarations: [] }] } }), request({ body: { ...body(), contents: [{ parts: [{ file_data: { file_uri: 'https://private.example' } }] }] } }), request({ timeoutMs: 90001 }), request({ keyIndex: -1 })]) {
    const result = await h.service.generate(bad); assert.equal(result.ok, false); assert.equal(result.error.code, 'invalid-request');
  }
  assert.equal(reads, 0); assert.equal(h.calls.length, 0);
});

test('bounded audio, screenshots, JSON schemas and Google Search remain supported', () => {
  const values = body();
  values.system_instruction = { parts: [{ text: 'System instruction.' }] };
  values.contents[0].parts.push({ inline_data: { mime_type: 'audio/wav', data: 'YWJj' } }, { inline_data: { mime_type: 'image/png', data: 'YWJj' } });
  values.tools = [{ google_search: {} }];
  values.generationConfig.responseMimeType = 'application/json';
  values.generationConfig.responseSchema = { type: 'OBJECT', properties: { ready: { type: 'BOOLEAN' } } };
  assert.equal(JSON.parse(validateRequest(request({ body: values })).json).contents[0].parts.length, 3);
  for (const bad of [
    { ...values, contents: [{ parts: [{ text: 'x'.repeat(LIMITS.text + 1) }] }] },
    { ...values, contents: [{ parts: [{ inline_data: { mime_type: 'image/png', data: 'A'.repeat(8000001) } }] }] },
    { ...values, contents: [{ role: 'system', parts: [{ text: 'bad' }] }] },
    { ...values, generationConfig: { maxOutputTokens: 999999 } },
    { ...values, contents: [{ parts: [{ inline_data: { mime_type: 'application/pdf', data: 'YWJj' } }] }] }
  ]) assert.throws(() => validateRequest(request({ body: bad })));
});

test('429 rotates saved keys and preserves the exact body without replaying any actions', async () => {
  const h = fixture({ getCredentials: () => ({ keys: ['first-key', 'second-key'], rotation: true }), fetchImpl: async (_url, _init, call) => call === 1 ? new Response('quota', { status: 429 }) : response('Ready') });
  const result = await h.service.generate(request());
  assert.equal(result.text, 'Ready'); assert.equal(result.keyIndex, 1);
  assert.deepEqual(h.calls.map(call => call.init.headers['x-goog-api-key']), ['first-key', 'second-key']);
  assert.equal(h.calls[0].init.body, h.calls[1].init.body);
  assert.deepEqual(h.delays, []);
});

const quota = (quotaId, retryDelay) => new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for saved-secret-key', details: [
  { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId }] },
  ...(retryDelay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] : [])
] } }), { status: 429, headers: { 'content-type': 'application/json' } });

test('429 stops retrying when Google reports a daily quota or a longer wait, and says when to try again', async () => {
  const minute = fixture({ fetchImpl: async () => quota('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '21.4s') });
  const waited = await minute.service.generate(request());
  assert.equal(waited.error.code, 'rate-limit');
  assert.match(waited.error.message, /about 22 seconds/);
  assert.equal(minute.calls.length, 1); assert.deepEqual(minute.delays, []);
  assert.deepEqual([minute.service.status().recent[0].rateLimit, minute.service.status().recent[0].retryMs], ['minute', 21400]);

  const daily = fixture({ fetchImpl: async () => quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '3600s') });
  const exhausted = await daily.service.generate(request());
  assert.match(exhausted.error.message, /daily limit/);
  assert.equal(daily.calls.length, 1);
  assert.ok(!/saved-secret|Quota exceeded/.test(JSON.stringify([exhausted, daily.service.status()])));

  const short = fixture({ fetchImpl: async () => quota('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '1.5s') });
  assert.equal((await short.service.generate(request())).error.status, 429);
  assert.equal(short.calls.length, 3); assert.deepEqual(short.delays, [1500, 2000]);

  const rotated = fixture({ getCredentials: () => ({ keys: ['first-key', 'second-key'], rotation: true }), fetchImpl: async (_url, _init, call) => call === 1 ? quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier') : response('Ready') });
  assert.equal((await rotated.service.generate(request())).keyIndex, 1);
});

test('configured rotation releases an unused quota response before retrying without reading its body', async () => {
  for (const streaming of [false, true]) {
    let reads = 0, releases = 0;
    const seen = [];
    const h = fixture({
      getCredentials: () => ({ keys: ['key-one', 'key-two'], rotation: true }),
      fetchImpl: async (_url, _init, call) => {
        if (call === 1) return { status: 429, body: {
          getReader() { reads++; throw new Error('The quota details do not affect the next configured attempt'); },
          cancel() { releases++; }
        } };
        assert.equal(releases, 1);
        return streaming ? sse([part('Ready')]) : response('Ready');
      }
    });
    const result = await h.service.generate(request(), streaming ? text => seen.push(text) : undefined);
    assert.equal(result.text, 'Ready');
    assert.equal(reads, 0);
    assert.equal(releases, 1);
    assert.equal(result.keyIndex, 1);
    assert.deepEqual(seen, streaming ? ['Ready'] : []);
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[0].init.body, h.calls[1].init.body);
    assert.equal(h.service.status().active, 0);
    assert.deepEqual(h.delays, []);
  }
});

test('the last permitted attempt keeps the quota explanation even with more saved keys', async () => {
  const h = fixture({
    getCredentials: () => ({ keys: ['first-key', 'second-key', 'third-key', 'fourth-key'], rotation: true }),
    fetchImpl: async (_url, _init, call) => call === 3
      ? quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier')
      : new Response('quota', { status: 429 })
  });
  const result = await h.service.generate(request());
  assert.equal(result.error.status, 429);
  assert.match(result.error.message, /daily/i);
  assert.equal(h.service.status().recent[0].rateLimit, 'daily');
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.delays, []);
});

test('a retry that cannot fit returns the provider error immediately and frees the slot', async () => {
  for (const status of [429, 503]) {
    let now = 20;
    const h = fixture({
      now: () => now,
      fetchImpl: async () => {
        now += status === 429 ? 600 : 1100;
        return status === 429 ? quota('PerMinute', '1.4s') : new Response('busy', { status });
      }
    });
    const result = await h.service.generate(request({ timeoutMs: 2000 }));
    assert.equal(result.error.status, status);
    if (status === 429) assert.equal(h.service.status().recent[0].retryMs, 1400);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.delays, []);
    assert.equal(h.service.status().active, 0);
  }
});

test('late credential reads cannot dispatch a request and the same ID is reusable', async () => {
  for (const stream of [false, true]) {
    let now = 0;
    const h = fixture({
      now: () => now,
      getCredentials: () => { now += 1000; return { keys: ['test-key'] }; },
      fetchImpl: async () => stream ? sse([part('Ready')]) : response('Ready')
    });
    const seen = [];
    const receive = stream ? delta => seen.push(delta) : null;
    const late = await h.service.generate(request({ timeoutMs: 1000 }), receive);
    assert.equal(h.calls.length, 0);
    assert.equal(late.error.code, 'timeout');
    assert.equal(h.service.status().recent[0].attempts, 0);
    assert.equal(h.service.status().active, 0);
    const fresh = await h.service.generate(request({ timeoutMs: 1001 }), receive);
    assert.equal(fresh.text, 'Ready');
    assert.deepEqual(seen, stream ? ['Ready'] : []);
    assert.equal(h.calls.length, 1);
  }
});

test('a response that arrives after the deadline is closed without reading', async () => {
  for (const status of [200, 429, 503]) {
    let now = 0, reads = 0, released = 0;
    const h = fixture({
      now: () => now,
      fetchImpl: () => {
        now += 1100;
        return { status, ok: status === 200,
          text() { reads++; return JSON.stringify(part('Late')); },
          body: { cancel() { released++; } } };
      }
    });
    const result = await h.service.generate(request({ timeoutMs: 1000 }));
    assert.equal(reads, 0);
    assert.equal(released, 1);
    assert.equal(result.error.code, 'timeout');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].init.signal.aborted, true);
    assert.equal(h.service.status().active, 0);
  }
});

test('late body data cannot reach the caller while the timeout callback is queued', async () => {
  for (const stream of [false, true]) {
    let now = 0, cancelled = 0, reads = 0;
    const late = new Response(new ReadableStream({
      pull(controller) {
        if (++reads > 1) return controller.close();
        now = 1001;
        const text = JSON.stringify(part('Late'));
        controller.enqueue(new TextEncoder().encode(stream ? 'data: ' + text + '\n\ndata: [DONE]\n\n' : text));
      },
      cancel() { cancelled++; }
    }, { highWaterMark: 0 }));
    const h = fixture({ now: () => now, fetchImpl: async () => late });
    const seen = [];
    const result = await h.service.generate(request({ timeoutMs: 1000 }), stream ? t => seen.push(t) : null);
    assert.equal(result.error.code, 'timeout');
    assert.deepEqual(seen, []);
    assert.equal(cancelled, 1);
    assert.equal(late.body.locked, false);
    assert.equal(h.service.status().active, 0);
  }
});

test('a busy stream consumer cannot receive expired deltas buffered in the same packet', async () => {
  let now = 0;
  const h = fixture({
    now: () => now,
    fetchImpl: async () => sse([part('On time'), part('Expired')], { split: 4096 })
  });
  const seen = [];
  const result = await h.service.generate(request({ timeoutMs: 1000 }), text => { seen.push(text); now += 1010; });
  assert.deepEqual(seen, ['On time']);
  assert.equal(result.error.code, 'timeout');
  assert.equal(h.service.status().active, 0);
});

test('a delayed event loop cannot start another provider call after the retry deadline', async () => {
  let now = 30;
  const h = fixture({
    now: () => now, sleep: async ms => { assert.equal(ms, 1000); now += 3000; },
    fetchImpl: async () => new Response('busy', { status: 503 })
  });
  const result = await h.service.generate(request({ timeoutMs: 2500 }));
  assert.equal(result.error.status, 503);
  assert.equal(h.calls.length, 1);
  assert.equal(h.service.status().active, 0);
});

test('Stop during disposal of a quota response cancels the pending retry', async () => {
  const h = fixture({
    getCredentials: () => ({ keys: ['first-key', 'second-key'], rotation: true }),
    fetchImpl: async () => ({ status: 429, body: { cancel() { h.service.cancel('test-request'); } } })
  });
  const result = await h.service.generate(request());
  assert.equal(result.error.name, 'AbortError');
  assert.equal(h.calls.length, 1);
  assert.equal(h.service.status().active, 0);
});

test('a stalled 429 body cannot hold a request past its timeout', async () => {
  let cancelled = 0;
  const stalled = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 429 });
  const h = fixture({ fetchImpl: async () => stalled });
  assert.equal((await h.service.generate(request({ timeoutMs: 30 }))).error.code, 'timeout');
  assert.equal(cancelled, 1); assert.equal(stalled.body.locked, false);
  assert.equal(h.service.status().active, 0);
});

test('503 uses bounded existing backoff, or returns immediately to the caller for model fallback', async () => {
  for (const allowFallback of [false, true]) {
    const h = fixture({ fetchImpl: async () => new Response('temporary', { status: 503 }) });
    const result = await h.service.generate(request({ allowFallback }));
    assert.equal(result.error.status, 503);
    assert.equal(h.calls.length, allowFallback ? 1 : 3);
    assert.deepEqual(h.delays, allowFallback ? [] : [1000, 2000]);
  }
});

test('authentication, 404 and network errors are generic and never echo provider bodies, keys or prompts', async () => {
  for (const status of [401, 403, 404, 500]) {
    const h = fixture({ fetchImpl: async () => new Response('PRIVATE saved-secret-key A private test prompt.', { status }) });
    const result = await h.service.generate(request());
    assert.equal(result.error.status, status); assert.equal(h.calls.length, 1);
    assert.ok(!/PRIVATE|saved-secret|private test/.test(JSON.stringify(result)));
    assert.ok(!/PRIVATE|saved-secret|private test/.test(JSON.stringify(h.service.status())));
  }
  const h = fixture({ fetchImpl: async () => { throw Object.assign(new Error('Fetch failed for saved-secret-key'), { code: 'authentication' }); } });
  assert.equal((await h.service.generate(request())).error.code, 'network');
  assert.ok(!JSON.stringify(h.service.status()).includes('saved-secret-key'));
});

test('missing or unreadable saved credentials fail before HTTP', async () => {
  for (const getCredentials of [() => ({ keys: [] }), () => { throw new Error('secret path and credential'); }]) {
    const h = fixture({ getCredentials });
    const result = await h.service.generate(request());
    assert.equal(result.ok, false); assert.match(result.error.code, /credential/);
    assert.ok(!result.error.message.includes('secret path'));
    assert.equal(h.calls.length, 0);
  }
});

test('reloading releases only that document’s slots and ignores its late transport callbacks', async t => {
  const page = {}, other = {}, open = [], disposed = [];
  const h = fixture({ fetchImpl: (_, init) => new Promise(resolve => open.push({ resolve, signal: init.signal })) });
  t.after(() => h.service.dispose());
  const send = (i, owner) => h.service.generate(request({ requestId: 'op-' + i }), null, owner);
  const first = Array.from({ length: LIMITS.concurrency - 1 }, (_, i) => send(i, page));
  const last = send(7, other);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.service.status().active, LIMITS.concurrency);
  h.service.cancelOwner(page);
  assert.equal(h.service.status().active, 1);
  const retry = send(0, other);
  for (const pending of first) assert.equal((await pending).error.code, 'cancelled');
  assert.equal(h.service.status().active, 2);
  assert.equal(h.service.cancel('op-0', page).cancelled, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(open.length, first.length + 2);
  for (const [index, item] of open.entries()) {
    assert.equal(item.signal.aborted, index < first.length);
    if (item.signal.aborted) item.resolve({ body: { cancel() { disposed.push(index); } } });
    else item.resolve(response('Ready.'));
  }
  assert.equal((await retry).text, 'Ready.');
  assert.equal((await last).text, 'Ready.');
  assert.equal(disposed.length, first.length);
  const state = h.service.status();
  assert.equal(state.active, 0);
  assert.equal(state.totals.cancelled, first.length);
  assert.equal(state.totals.succeeded, 2);
});

test('cancelling one stalled generation frees capacity before its replacement arrives', async t => {
  const page = {};
  const h = fixture({ getCredentials: () => new Promise(() => {}) });
  t.after(() => h.service.dispose());
  const first = h.service.generate(request(), null, page);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.service.cancel('test-request', page).cancelled, true);
  assert.equal(h.service.status().active, 0);
  const next = h.service.generate(request(), null, page);
  assert.equal((await first).error.code, 'cancelled');
  assert.equal(h.service.status().active, 1);
  h.service.cancelOwner(page);
  assert.equal((await next).error.code, 'cancelled');
  assert.equal(h.calls.length, 0);
});

test('connection warmup is anonymous, throttled, and cancelled on reload or shutdown', async t => {
  let now = 0, reads = 0, released = 0;
  const page = {}, held = [];
  const h = fixture({ now: () => now, getCredentials: () => { reads++; },
    fetchImpl: () => new Promise(resolve => held.push(() => resolve({ body: { cancel() { released++; } } }))) });
  t.after(() => h.service.dispose());
  h.service.warm(page);
  h.service.warm(page);
  assert.equal(h.calls.length, 1);
  const { url, init } = h.calls[0];
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(init.method, 'HEAD');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers, undefined);
  assert.equal(init.body, undefined);
  h.service.cancelOwner({});
  assert.equal(init.signal.aborted, false);
  h.service.cancelOwner(page);
  assert.equal(init.signal.aborted, true);
  now = 14999;
  h.service.warm(page);
  assert.equal(h.calls.length, 1);
  now++;
  h.service.warm(page);
  assert.equal(h.calls.length, 2);
  held[0]();
  await new Promise(resolve => setImmediate(resolve));
  h.service.dispose();
  assert.equal(h.calls[1].init.signal.aborted, true);
  held[1]();
  await new Promise(resolve => setImmediate(resolve));
  now += 20000;
  h.service.warm(page);
  assert.equal(h.calls.length, 2);
  assert.equal(reads, 0);
  assert.equal(released, 2);
  assert.equal(h.service.status().totals.requests, 0);
});

test('abort settles a stalled HTTP call, releases concurrency and rejects late replies', async () => {
  let release, signal;
  const h = fixture({ fetchImpl: async (_url, init) => { signal = init.signal; return new Promise(resolve => { release = resolve; }); } });
  const pending = h.service.generate(request());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.service.cancel('test-request').cancelled, true);
  const result = await pending;
  assert.equal(result.error.name, 'AbortError'); assert.equal(signal.aborted, true); assert.equal(h.service.status().active, 0);
  release(response('Late result'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.service.status().totals.succeeded, 0);
});

test('cancellation while reading credentials never starts HTTP', async () => {
  let release;
  const h = fixture({ getCredentials: () => new Promise(resolve => { release = resolve; }) });
  const pending = h.service.generate(request());
  await new Promise(resolve => setImmediate(resolve));
  h.service.cancel('test-request'); assert.equal((await pending).error.name, 'AbortError');
  release({ keys: ['saved-secret-key'] }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.length, 0);
});

test('cancelling backoff prevents another HTTP attempt', async () => {
  let sleeping;
  const reached = new Promise(resolve => { sleeping = resolve; });
  const h = fixture({ fetchImpl: async () => new Response('quota', { status: 429 }), sleep: async () => { sleeping(); return new Promise(() => {}); } });
  const pending = h.service.generate(request()); await reached;
  h.service.cancel('test-request'); assert.equal((await pending).error.name, 'AbortError');
  assert.equal(h.calls.length, 1);
});

test('service timeout bounds a non-cooperative fetch and duplicate/concurrent calls cannot queue silently', async () => {
  const h = fixture({ fetchImpl: () => new Promise(() => {}) });
  const pending = Array.from({ length: LIMITS.concurrency }, (_, index) => h.service.generate(request({ requestId: `request-${index}`, timeoutMs: 20 })));
  assert.equal((await h.service.generate(request({ requestId: 'request-0' }))).error.code, 'busy');
  assert.equal((await h.service.generate(request({ requestId: 'overflow' }))).error.code, 'busy');
  const results = await Promise.all(pending);
  assert.ok(results.every(result => result.error.code === 'timeout'));
  assert.equal(h.service.status().active, 0);
});

test('invalid/oversized, truncated and empty responses never produce successful text', async () => {
  for (const fetchImpl of [
    async () => new Response('not json'),
    async () => new Response('x'.repeat(LIMITS.responseBytes + 1)),
    async () => response('unfinished', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'unfinished' }] } }] }),
    async () => response('', { candidates: [] })
  ]) {
    const h = fixture({ fetchImpl });
    assert.equal((await h.service.generate(request())).ok, false);
  }
});

test('usage counts are bounded metadata with no prompts, output text or credentials', async () => {
  const h = fixture({ fetchImpl: async () => response('PRIVATE GENERATED TEXT', { usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 8, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 18 } }) });
  for (let index = 0; index < LIMITS.recent + 2; index++) await h.service.generate(request({ requestId: `usage-${index}` }));
  const status = h.service.status();
  assert.equal(status.recent.length, LIMITS.recent);
  assert.equal(status.totals.requests, LIMITS.recent + 2);
  assert.equal(status.totals.inputTokens, (LIMITS.recent + 2) * 12);
  assert.equal(status.totals.cachedTokens, (LIMITS.recent + 2) * 8);
  assert.equal(status.recent[0].cachedTokens, 8);
  assert.equal(status.totals.outputTokens, (LIMITS.recent + 2) * 4);
  assert.ok(!/private|saved-secret|GENERATED/i.test(JSON.stringify(status)));
  status.recent[0].model = 'mutated'; assert.notEqual(h.service.status().recent[0].model, 'mutated');
});

test('dispose aborts active requests and prevents new HTTP work', async () => {
  const h = fixture({ fetchImpl: () => new Promise(() => {}) });
  const pending = h.service.generate(request()); await new Promise(resolve => setImmediate(resolve));
  h.service.dispose(); assert.equal((await pending).error.name, 'AbortError');
  assert.equal((await h.service.generate(request())).error.code, 'unavailable');
});

test('provider rejects oversized headers while cancelling the unread HTTP body', async () => {
  let cancelled = 0;
  const http = new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-length': String(LIMITS.responseBytes + 1) } });
  const h = fixture({ fetchImpl: async () => http });
  const result = await h.service.generate(request());
  assert.equal(result.error.code, 'invalid-response');
  assert.equal(cancelled, 1);
  assert.equal(http.body.locked, false);
});

test('provider cancels a response arriving after request cancellation', async () => {
  let release, cancelled = 0;
  const h = fixture({ fetchImpl: () => new Promise(resolve => { release = resolve; }) });
  const pending = h.service.generate(request());
  await new Promise(resolve => setImmediate(resolve));
  h.service.cancel('test-request');
  assert.equal((await pending).error.code, 'cancelled');
  const late = new Response(new ReadableStream({ cancel() { cancelled++; } }));
  release(late);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.equal(late.body.locked, false);
  assert.equal(h.service.status().totals.succeeded, 0);
});

test('provider releases response readers after both success and a stalled-body timeout', async () => {
  const complete = response('Complete');
  const success = fixture({ fetchImpl: async () => complete });
  assert.equal((await success.service.generate(request())).text, 'Complete');
  assert.equal(complete.body.locked, false);
  let cancelled = 0;
  const stalled = new Response(new ReadableStream({ cancel() { cancelled++; } }));
  const failure = fixture({ fetchImpl: async () => stalled });
  assert.equal((await failure.service.generate(request({ timeoutMs: 10 }))).error.code, 'timeout');
  assert.equal(cancelled, 1);
  assert.equal(stalled.body.locked, false);
});

// Server-sent events delivered in small byte slices so event boundaries,
// multi-byte characters and JSON bodies are split across reads.
function sse(events, { split = 7, hold = false } = {}) {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''));
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return hold ? new Promise(() => {}) : controller.close();
      controller.enqueue(bytes.slice(offset, offset + split)); offset += split;
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const part = (text, extra = {}) => ({ candidates: [{ content: { parts: [{ text, ...extra }] } }] });

test('response cancellation cost stays constant as the same bytes arrive in smaller chunks', async () => {
  for (const stream of [false, true]) {
    const data = JSON.stringify(part('Text split across packets ✓'));
    const bytes = new TextEncoder().encode(stream ? 'data: ' + data + '\n\n' : data);
    const counts = [];
    for (const width of [bytes.length, 1]) {
      let offset = 0, attached = 0;
      const active = new Set();
      const h = fixture({ fetchImpl: (_url, { signal }) => {
        const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
        // The credential lookup can finish detaching an earlier listener here.
        signal.addEventListener = (type, listener, options) => {
          active.add(listener);
          attached++;
          add(type, listener, options);
        };
        signal.removeEventListener = (type, listener, options) => {
          active.delete(listener);
          remove(type, listener, options);
        };
        return new Response(new ReadableStream({
          pull(controller) {
            if (offset >= bytes.length) return controller.close();
            controller.enqueue(bytes.subarray(offset, offset + width));
            offset += width;
          }
        }));
      } });
      const out = await h.service.generate(request(), stream ? () => {} : null);
      assert.equal(out.text, 'Text split across packets ✓');
      assert.equal(active.size, 0);
      counts.push(attached);
    }
    assert.equal(counts[1], counts[0]);
  }
});

test('a cancelled body reader cannot publish late data into another request with the same ID', async () => {
  for (const stream of [false, true]) {
    const started = Promise.withResolvers(), delayed = Promise.withResolvers();
    let reads = 0, released = 0, closed = 0;
    const reader = {
      read() { reads++; started.resolve(); return delayed.promise; },
      cancel() { closed++; return new Promise(() => {}); },
      releaseLock() { released++; }
    };
    const h = fixture({ fetchImpl: (_url, _init, call) => call === 1
      ? { ok: true, status: 200, body: { getReader: () => reader } }
      : stream ? sse([part('Fresh')]) : response('Fresh') });
    const seen = [], receive = stream ? text => seen.push(text) : null;
    const first = h.service.generate(request(), receive);
    await started.promise;
    assert.equal(h.service.cancel('test-request').cancelled, true);
    const next = h.service.generate(request(), receive);
    assert.equal((await first).error.code, 'cancelled');
    assert.equal(closed, 1);
    assert.equal(released, 1);
    delayed.resolve({ done: false, value: new TextEncoder().encode('data: ' + JSON.stringify(part('Late')) + '\n\n') });
    assert.equal((await next).text, 'Fresh');
    assert.equal(reads, 1);
    assert.deepEqual(seen, stream ? ['Fresh'] : []);
    assert.equal(h.service.status().active, 0);
  }
});

test('multi-line data survives mixed line endings, even with one byte per read', async () => {
  const bytes = new TextEncoder().encode(
    ': keep-alive\r\ndata: {"candidates":\rdata: [{"content":{"parts":[{"text":"café "}]}}]}\r\n\n'
    + 'data:' + JSON.stringify(part('ready')) + '\r\rdata: [DONE]\n\n'
    + 'data: invalid trailing packet\n\n'
  );
  for (const step of [1, 13, bytes.length]) {
    const h = fixture({ fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += step) controller.enqueue(bytes.subarray(i, i + step));
        controller.close();
      }
    })) });
    const deltas = [];
    const result = await h.service.generate(request(), delta => deltas.push(delta));
    assert.deepEqual(deltas, ['café ', 'ready']);
    assert.equal(result.text, 'café ready');
    h.service.dispose();
  }
});

test('streaming and ordinary replies keep spaces between visible parts and skip hidden parts', async () => {
  const parts = [
    null, { text: '  First ' }, { thought: true, text: 'private' }, { text: 42 },
    { text: 'line.\n' }, {}, { text: 'Second line.  ' }
  ];
  const data = { candidates: [{ content: { parts } }] };
  const h = fixture({ fetchImpl: async (_url, _init, call) => call === 1 ? response('', data) : sse([data]) });
  const ordinary = await h.service.generate(request());
  const deltas = [];
  const streamed = await h.service.generate(request(), delta => deltas.push(delta));
  assert.equal(ordinary.text, 'First line.\nSecond line.');
  assert.equal(streamed.text, ordinary.text);
  assert.deepEqual(deltas, ['  First line.\nSecond line.  ']);
  h.service.dispose();
});

test('streamed replies deliver ordered text without thoughts and keep usage accounting', async () => {
  const events = [part('private plan', { thought: true }), part('Canberra is '), part('the capital — café. '), { candidates: [{ content: { parts: [{ text: 'Anything else?' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 9, totalTokenCount: 49 } }];
  const h = fixture({ fetchImpl: async () => sse(events) });
  const deltas = [];
  const result = await h.service.generate(request(), delta => deltas.push(delta));
  assert.deepEqual(deltas, ['Canberra is ', 'the capital — café. ', 'Anything else?']);
  assert.equal(result.text, 'Canberra is the capital — café. Anything else?');
  assert.equal(result.truncated, false);
  assert.equal(h.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse');
  assert.equal(h.service.status().totals.inputTokens, 40);
  assert.ok(!deltas.join('').includes('private plan'));
});

test('stream completion releases an open connection immediately and ignores any subsequent packets', async () => {
  for (const ending of ['\n', '\r\n', '\r']) {
    const packet = [': heartbeat', 'event: message', 'data: {"candidates":',
      'data: [{"content":{"parts":[{"text":"Ready ☀"}]},"finishReason":"MAX_TOKENS"}]}', '',
      'data: {"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":3}}', '',
      'data: [DONE]', '', ''].join(ending);
    for (const split of [1, 7, 1024]) {
      const raw = new TextEncoder().encode(packet);
      let offset = 0, cancelled = 0, released = 0;
      const reader = {
        async read() {
          if (offset >= raw.length) throw new Error('A completed response must not block waiting for another byte.');
          const start = offset;
          offset += split;
          return { done: false, value: raw.subarray(start, offset) };
        },
        cancel() { cancelled++; },
        releaseLock() { released++; }
      };
      const h = fixture({ fetchImpl: async () => ({ ok: true, status: 200, body: { getReader: () => reader } }) });
      const seen = [];
      const result = await h.service.generate(request(), delta => seen.push(delta));
      assert.deepEqual(seen, ['Ready ☀']);
      assert.equal(result.ok, true);
      assert.equal(result.truncated, true);
      assert.equal(result.usage.inputTokens, 12);
      assert.equal(result.usage.outputTokens, 3);
      assert.equal(h.service.status().active, 0);
      assert.equal(cancelled, 1);
      assert.equal(released, 1);
    }
  }
  const h = fixture({ fetchImpl: async () => new Response('data: ' + JSON.stringify(part('[DONE]')) +
    '\n\ndata: [DONE]\n\ndata: ' + JSON.stringify(part('after')) + '\n\n') });
  const seen = [];
  assert.equal((await h.service.generate(request(), delta => seen.push(delta))).text, '[DONE]');
  assert.deepEqual(seen, ['[DONE]']);
});

test('cancellation at a sentence boundary suppresses later deltas in the same network packet', async () => {
  const h = fixture({ fetchImpl: async () => sse([part('First.'), part('Second.'), part('Third.')], { split: 4096 }) });
  const seen = [];
  const result = await h.service.generate(request(), delta => {
    seen.push(delta);
    h.service.cancel('test-request');
  });
  assert.deepEqual(seen, ['First.']);
  assert.equal(result.ok, false);
  assert.equal(result.error.name, 'AbortError');
  assert.equal(h.service.status().active, 0);
  assert.equal(h.calls.length, 1);
});

test('streamed replies reject an oversized length before locking the body', async () => {
  let reads = 0, cancelled = false;
  const h = fixture({ fetchImpl: async () => ({
    status: 200, ok: true, headers: new Headers({ 'content-length': String(LIMITS.responseBytes + 1) }),
    body: { getReader() { reads++; }, cancel() { cancelled = true; } }
  }) });
  const result = await h.service.generate(request(), () => {});
  assert.equal(result.error.code, 'invalid-response');
  assert.equal(reads, 0);
  assert.equal(cancelled, true);
});

test('split and unterminated events preserve the received words through end of stream', async () => {
  const long = 'ü漢🙂'.repeat(1300);
  const raw = new TextEncoder().encode(': ping\r\n\r\ndata: ' + JSON.stringify(part(long)) + '\n\ndata:' + JSON.stringify(part(' last')));
  const h = fixture({ fetchImpl: async () => new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < raw.length; offset += 13) controller.enqueue(raw.subarray(offset, offset + 13));
      controller.close();
    }
  })) });
  const seen = [];
  assert.equal((await h.service.generate(request(), delta => seen.push(delta))).text, long + ' last');
  assert.deepEqual(seen, [long, ' last']);
});

test('streams retry only before text arrives and report cancellation, errors, size and length stops', async () => {
  const retried = fixture({ getCredentials: () => ({ keys: ['first-key', 'second-key'], rotation: true }), fetchImpl: async (_url, _init, call) => call === 1 ? new Response('quota', { status: 429 }) : sse([part('Ready.')]) });
  const seen = [];
  assert.equal((await retried.service.generate(request(), delta => seen.push(delta))).keyIndex, 1);
  assert.deepEqual(seen, ['Ready.']);

  const held = fixture({ fetchImpl: async () => sse([part('First sentence. ')], { hold: true }) });
  const partial = [];
  const pending = held.service.generate(request(), delta => { partial.push(delta); held.service.cancel('test-request'); });
  const cancelled = await pending;
  assert.equal(cancelled.ok, false); assert.equal(cancelled.error.name, 'AbortError');
  assert.deepEqual(partial, ['First sentence. ']);
  assert.equal(held.service.status().active, 0);

  const failed = fixture({ fetchImpl: async () => sse([part('Partial. '), { error: { code: 503, message: 'overloaded' } }]) });
  assert.equal((await failed.service.generate(request(), () => {})).error.code, 'unavailable');
  const oversized = fixture({ fetchImpl: async () => sse([part('x'.repeat(LIMITS.responseBytes))], { split: 65536 }) });
  assert.equal((await oversized.service.generate(request(), () => {})).error.code, 'invalid-response');
  const empty = fixture({ fetchImpl: async () => sse([part('thinking', { thought: true })]) });
  assert.equal((await empty.service.generate(request(), () => {})).error.code, 'empty-response');
  const long = fixture({ fetchImpl: async () => sse([{ candidates: [{ content: { parts: [{ text: 'Cut off' }] }, finishReason: 'MAX_TOKENS' }] }]) });
  const truncated = await long.service.generate(request(), () => { throw new Error('Renderer closed'); });
  assert.equal(truncated.ok, true); assert.equal(truncated.truncated, true); assert.equal(truncated.text, 'Cut off');
});

function rendererBridge(api) {
  const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
  const context = { window: { electronAPI: api }, OlangaGemini: require('../../shared/gemini-request'), AbortController, DOMException, currentKeyIndex: 0, fetch: () => { throw new Error('Renderer HTTP must not run'); } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/assistant.js'), 'utf8'), context);
  return context;
}

test('renderer retains the request interface while main owns HTTP and credentials', async () => {
  const h = fixture(); const payloads = [];
  const context = rendererBridge({ providerGenerate: payload => { payloads.push(payload); return h.service.generate(JSON.parse(JSON.stringify(payload))); }, providerCancel: id => h.service.cancel(id) });
  assert.equal(await context.callGeminiGenerate('gemini-3.5-flash', body()), 'Hello world');
  assert.equal(h.calls.length, 1);
  assert.deepEqual(Object.keys(payloads[0]).sort(), ['allowFallback', 'body', 'keyIndex', 'model', 'requestId', 'timeoutMs']);
  assert.equal(Object.hasOwn(context, 'apiKey'), false, 'The request adapter does not require any renderer credential');
});

test('renderer abort cancels main HTTP and cannot return a late successful answer', async () => {
  const h = fixture({ fetchImpl: () => new Promise(() => {}) });
  const context = rendererBridge({ providerGenerate: payload => h.service.generate(JSON.parse(JSON.stringify(payload))), providerCancel: id => h.service.cancel(id) });
  const controller = new AbortController();
  const pending = context.callGeminiGenerate('gemini-3.5-flash', body(), { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.service.status().active, 0);
});

test('renderer preserves main failure statuses used by existing model fallback', async () => {
  const context = rendererBridge({ providerGenerate: async () => ({ ok: false, keyIndex: 1, error: { name: 'Error', status: 503, code: 'unavailable', message: 'Temporarily unavailable.' } }) });
  await assert.rejects(context.callGeminiGenerate('gemini-3.5-flash', body(), { allowFallback: true }), { status: 503, code: 'unavailable' });
  assert.equal(context.currentKeyIndex, 0, 'A response cannot select an index outside the current renderer key list.');
});

test('a disconnected cancellation bridge still settles the renderer immediately', async () => {
  const context = rendererBridge({ providerGenerate: () => new Promise(() => {}), providerCancel: () => { throw new Error('Bridge disconnected'); } });
  const controller = new AbortController();
  const pending = context.callGeminiGenerate('gemini-3.5-flash', body(), { signal: controller.signal });
  controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
});
