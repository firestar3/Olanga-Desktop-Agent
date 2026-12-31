'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { assets } = require('../../scripts/build-speech-runtime');
const { addDecoderKernels } = require('../../scripts/speech-matrix');

const original = '0f13920e74cb122d3f879b9bbfc9ad36b5f3d979a5f0510b7e2622767300a4ef';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function decoder() {
  const source = assets()['vosk-worker.js'];
  const start = source.indexOf('var wasmBinaryFile;');
  const end = source.indexOf('if(!isDataURI(wasmBinaryFile)', start);
  assert.ok(start > 0 && end > start);
  const script = new vm.Script(source.slice(start, end) + '\nwasmBinaryFile');
  return validate => {
    const url = script.runInNewContext({ WebAssembly: { validate } });
    const prefix = 'data:application/octet-stream;base64,';
    assert.ok(url.startsWith(prefix));
    return Buffer.from(url.slice(prefix.length), 'base64');
  };
}

test('the speech build restores the exact original decoder when SIMD is unavailable', () => {
  const read = decoder();
  assert.equal(hash(read(() => false)), original);
  assert.equal(hash(read(() => { throw new Error('unavailable'); })), original);
  const fast = read(WebAssembly.validate);
  assert.notEqual(hash(fast), original);
  assert.ok(WebAssembly.validate(fast));
  assert.throws(() => addDecoderKernels('wasmBinaryFile="data:application/octet-stream;base64,AAAA";'),
    /pinned speech matrix/);
});

// Expose one existing function in a disposable copy of the decoder.
// No model, filesystem, microphone or speech mocks.
function instrument(binary, entry) {
  assert.equal(binary.subarray(6038, 6042).toString('hex'), '07a0011b');
  const extra = Buffer.from(entry);
  const copy = Buffer.concat([binary.subarray(0, 6201), extra, binary.subarray(6201)]);
  copy[6039] += extra.length;
  copy[6041]++;
  const module = new WebAssembly.Module(copy);
  const imports = {};
  for (const { module: from, name } of WebAssembly.Module.imports(module)) {
    (imports[from] ??= {})[name] = () => assert.fail('unexpected import ' + name);
  }
  return new WebAssembly.Instance(module, imports).exports;
}

function matrix(binary) {
  // Fortran SGEMM (1912)
  const { Ma: memory, mat } = instrument(binary, [3, 109, 97, 116, 0, 0xf8, 14]);
  const base = memory.buffer.byteLength;
  memory.grow(32);
  const values = new Float32Array(memory.buffer, base);
  const bits = new Int32Array(memory.buffer, base);
  return (m, n, k, { ta = 'T', tb = 'N', alpha = 1, beta = 1, pad = 0, alias, cancel } = {}) => {
    const lda = Math.max(1, ta === 'N' ? m : k) + pad;
    const ldb = Math.max(1, tb === 'N' ? k : n) + pad;
    const ldc = Math.max(1, m) + pad;
    const a = 33, b = a + lda * (ta === 'N' ? k : m) + 13;
    const out = b + ldb * (tb === 'N' ? n : k) + 11;
    const c = alias === 'A' ? a : alias === 'B' ? b : out;
    const length = out + ldc * n + 31;
    assert.ok(length <= values.length);
    bits.set([ta.charCodeAt(0), tb.charCodeAt(0), m, n, k, 0, 0, lda, 0, ldb, 0, 0, ldc]);
    values[5] = alpha;
    values[10] = beta;
    let seed = 19421;
    for (let i = 13; i < length; i++) {
      seed = Math.imul(seed, 1664525) + 1013904223 | 0;
      values[i] = i % 19 ? seed / (i % 7 ? 2 ** 31 : 2 ** 40) : -0;
    }
    if (cancel) {
      // Reassociating adjacent k values here changes the first output.
      values.set([1e12, 1, -1e12, 2], a);
      values.fill(1, b, b + 4);
    }
    const args = Array.from({ length: 13 }, (_, i) => base + 4 * (i === 6 ? a : i === 8 ? b : i === 11 ? c : i));
    mat(...args);
    return Buffer.from(bits.buffer, base, length * 4);
  };
}

test('eligible speech shapes reach the vector loop and unsupported shapes bypass it', () => {
  const fast = decoder()(WebAssembly.validate);
  // Trap at the first stride conversion, after the eligibility checks.
  // The assertion below must fail if all calls silently fall back to scalar.
  const stride = Buffer.from([0x20, 25, 0x41, 4, 0x6c, 0x21, 25]);
  const at = fast.indexOf(stride, 1221060 + 315);
  assert.ok(at >= 0 && at < 1221060 + 650);
  fast.fill(0, at, at + stride.length); // unreachable
  const run = matrix(fast);
  run(12, 8, 12, { alias: 'A' });
  run(12, 8, 12, { alias: 'B' });
  run(12, 8, 12, { alpha: -.5 });
  run(12, 8, 12, { ta: 'N' });
  run(7, 8, 12);
  assert.throws(() => run(96, 23, 640), WebAssembly.RuntimeError);
});

test('SIMD and scalar speech matrices match bit for bit, including padding and untouched inputs', () => {
  const read = decoder();
  const scalar = matrix(read(() => false));
  const fast = matrix(read(WebAssembly.validate));
  function check(...args) {
    assert.ok(fast(...args).equals(scalar(...args)), JSON.stringify(args));
  }
  for (const n of [4, 5, 6, 7, 8, 9]) {
    for (const k of [4, 5, 6, 7, 8, 11]) check(12, n, k, { pad: 3, cancel: true });
  }
  for (const shape of [[96, 8, 640], [96, 23, 640], [640, 24, 150], [2192, 8, 192]]) check(...shape);
  for (const shape of [[0, 4, 8], [4, 0, 8], [4, 8, 0], [7, 9, 5], [4, 1, 4], [4, 4, 3]]) check(...shape);
  for (const options of [{ ta: 'N' }, { tb: 'T' }, { alpha: 0 }, { alpha: -.5 }, { beta: 0 },
    { beta: 1.5 }, { alias: 'A' }, { alias: 'B' }]) check(12, 8, 12, options);
});

// Expose only the existing label lookup (2322) on this copy. Keep the
// decoder's real indirect function table and all iterator implementations.
function labels(binary) {
  const { Ma: memory, find } = instrument(binary, [4, 102, 105, 110, 100, 0, 0x92, 0x12]);
  const base = memory.buffer.byteLength;
  memory.grow(2);
  const view = new DataView(memory.buffer);
  const set = (p, n) => view.setInt32(p, n, true);
  const state = Buffer.from(memory.buffer, base, 512);
  const handle = base + 128, iter = base + 160, model = base + 256, table = base + 512;
  const array = base + 1024;
  const vtable = 70788;
  assert.deepEqual([12, 28, 36].map(i => view.getInt32(vtable + i, true)), [1239, 1243, 1245]);
  // A different vtable with the same valid methods exercises the fallback
  // without having to construct a second native object type.
  new Uint8Array(memory.buffer, table, 40).set(new Uint8Array(memory.buffer, vtable, 40));
  return (items, { lo = 0, hi = items.length - 1, key, epsilon = false,
    first = 0, flags = 0, kind = 'compact' }) => {
    state.fill(0xa6);
    view.setUint8(base + 88, flags & 1);
    view.setUint8(iter + 64, flags);
    set(handle, kind === 'plain' ? 0 : iter);
    set(handle + 4, array);
    set(iter, kind === 'other' ? table : vtable);
    set(iter + 20, model);
    set(iter + 32, first);
    set(iter + 36, epsilon ? -3 : 0);
    set(iter + 60, key & 1 ? lo : -1);
    set(model + 108, array);
    if (kind === 'plain') {
      items.forEach((n, i) => {
        set(array + 16 * i, n);
        set(array + 16 * i + 4, n + 1);
      });
    } else {
      items.slice(+epsilon).forEach((n, i) => set(array + 4 * (first + i), n));
    }
    return { position: find(base, handle, lo, hi, key), state };
  };
}

test('compact speech label searches match every changed iterator field and returned index', () => {
  const read = decoder();
  const stock = labels(read(() => false));
  const fast = labels(read(WebAssembly.validate));
  for (const kind of ['compact', 'other', 'plain']) {
    for (const n of [1, 2, 3, 7, 18, 97, 512]) {
      for (const epsilon of [false, true]) {
        const items = Array.from({ length: n }, (_, i) => i === 0 && epsilon ? 0 : 3 + (i >> 1) * 5);
        for (let i = 0; i < 72; i++) {
          const lo = i % 3 ? i % n : 0;
          const hi = i % 4 ? n - 1 : lo + ((17 * i) % (n - lo));
          const key = [-1, 0, items[lo], items[hi], items[lo] + 1, 2147483647, -2147483648, i * 9][i % 8];
          const args = { kind, lo, hi, key, epsilon, flags: i * 13, first: i % 17 };
          const a = stock(items, args), b = fast(items, args);
          assert.equal(b.position, a.position, JSON.stringify(args));
          assert.ok(a.state.equals(b.state), JSON.stringify(args));
        }
      }
    }
  }
});

test('only the pinned compact iterator takes the optimized search', () => {
  const fast = decoder()(WebAssembly.validate);
  const signature = Buffer.from([0x41, 0x84, 0xa9, 4, 0x46, 0x20, 2, 0x41, 0, 0x4e]);
  const start = fast.indexOf(signature, 1838674);
  assert.ok(start >= 1838674 && start < 1843000, 'missing guarded label search');
  const probe = fast.indexOf(Buffer.from([0x20, 5, 0x28, 2, 36, 0x41, 0, 0x47]), start);
  assert.ok(probe > start && probe < start + 80);
  fast.fill(0, probe, probe + 8); // unreachable, with the following set consuming a polymorphic value
  const find = labels(fast);
  const items = [0, 3, 7, 11, 18];
  for (const kind of ['other', 'plain']) assert.equal(find(items, { key: 7, kind }).position, 2);
  assert.throws(() => find(items, { key: 7 }), WebAssembly.RuntimeError);
});
