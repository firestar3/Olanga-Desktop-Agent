'use strict';

// Build-time only. Vosk's CPU-heavy BLAS operation is C += AᵀB. Evaluate
// four independent rows at once. Each lane has its own accumulator, in the
// original k order, with separately rounded f32 products and sums. Never use
// relaxed SIMD, horizontal reduction, or a fused multiply-add here.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { compactLabelSearch } = require('./speech-search');

const digest = '0f13920e74cb122d3f879b9bbfc9ad36b5f3d979a5f0510b7e2622767300a4ef';
const codeSize = 12429, functionSize = 1221053, body = 1221055, code = 1221060;
const insertAt = code + 315; // function 1912, after the original BLAS argument checks
const searchSize = 1838674, searchCode = searchSize + 5; // label lookup, function 2322
const uleb = value => value < 128 ? [value] : [(value & 127) | 128, ...uleb(value >>> 7)];

function kernel() {
  // Parameters and locals in the pinned sgemm. Leave $22 (stack pointer)
  // untouched, and only repurpose scratch locals after all guards succeed.
  const a = 6, b = 8, c = 11, alpha = 5, beta = 10;
  const m = 15, n = 21, k = 19, lda = 25, ldb = 24, ldc = 16;
  const aRows = [0, 1, 2, 3], bCols = [4, 5, 7, 9];
  const rows = 20, inner = 23, output = 26, firstA = 27, dest = 28;
  const sum = [32, 33, 34, 35], tile = [36, 37, 38, 39], temp = [40, 41, 42, 43];

  // Emit just the instructions used below. All local indices and memory
  // offsets fit in one byte. Memory access hints promise only 4-byte alignment.
  const get = i => [0x20, i], set = i => [0x21, i], tee = i => [0x22, i];
  const value = i => [0x41, i & 127]; // signed LEB for constants in [-64, 63]
  const add = 0x6a, sub = 0x6b, mul = 0x6c, and = 0x71, or = 0x72;
  const eqz = 0x45, gt = 0x4a, ge = 0x4e, select = 0x1b;
  const loop = [3, 0x40], then = [4, 0x40], end = 0x0b, repeat = [0x0d, 0];
  const simd = (op, ...args) => [0xfd, uleb(op), args];
  const load = ptr => [get(ptr), simd(0, 2, 0)];
  const splat = (ptr, offset) => [get(ptr), simd(9, 2, offset)];
  const store = simd(11, 2, 0), zero = simd(12, Array(16).fill(0));
  const fadd = simd(228), fmul = simd(230);
  const shuffle = (x, y, ...lanes) => [get(x), get(y),
    simd(13, lanes.map(i => [4 * i, 4 * i + 1, 4 * i + 2, 4 * i + 3]))];

  const copy = (to, from) => [get(from), set(to)];
  const advance = (i, amount) => [get(i), amount, add, set(i)];
  const decrement = (i, step) => [get(i), value(step), sub, tee(i)];
  const one = ptr => [get(ptr), 0x2a, 2, 0, 0x43, 0, 0, 128, 63, 0x5b]; // f32.load == 1
  // Bound the occupied byte ranges with 64-bit arithmetic. The scalar loop
  // must handle any aliased output in its original write order.
  const wide = i => [get(i), 0xad]; // i64.extend_i32_u
  const limit = (base, cols, stride, length) => [wide(base), get(cols), value(1), sub, 0xad,
    wide(stride), 0x7e, wide(length), 0x7c, 0x42, 2, 0x86, 0x7c]; // base + 4*((cols-1)*stride + length)
  const separate = (ptr, cols, stride) => [
    limit(ptr, cols, stride, k), wide(c), 0x58,
    limit(c, n, ldc, m), wide(ptr), 0x58, or // i64.le_u
  ];

  // Transpose four contiguous groups of k values from A into four vectors
  // of independent rows. Interleave pairs, then join their low/high halves.
  const transpose = [
    aRows.map((p, i) => [load(p), set(tile[i])]),
    [0, 2].map(i => [
      shuffle(tile[i], tile[i + 1], 0, 4, 1, 5), set(temp[i]),
      shuffle(tile[i], tile[i + 1], 2, 6, 3, 7), set(temp[i + 1])
    ]),
    [0, 1].map(i => [
      shuffle(temp[i], temp[i + 2], 0, 1, 4, 5), set(tile[2 * i]),
      shuffle(temp[i], temp[i + 2], 2, 3, 6, 7), set(tile[2 * i + 1])
    ])
  ];
  const accumulate = count => sum.map((s, col) => [get(s),
    tile.slice(0, count).map((t, j) => [get(t), splat(bCols[col], 4 * j), fmul, fadd]), set(s)]);
  const step = bytes => [...aRows, ...bCols].map(p => advance(p, value(bytes)));
  const tail = [
    get(k), value(3), and, tee(inner), then, loop,
      splat(aRows[0], 0), set(tile[0]),
      [1, 2, 3].map(i => [get(aRows[i]), get(tile[0]), simd(86, 2, 0, i), set(tile[0])]),
      accumulate(1), step(4), decrement(inner, 1), repeat,
    end, end
  ];
  const writeColumn = i => [get(dest), get(sum[i]), load(dest), fadd, store];
  return Buffer.from([
    // Transposed A, ordinary B, whole groups of four rows. Every other
    // operation falls through to the original function with locals intact.
    get(17), eqz, get(18), and,
    get(m), value(4), ge, and, get(m), value(3), and, eqz, and,
    get(n), value(4), ge, and, get(k), value(4), ge, and, then,
    one(alpha), one(beta), and, separate(a, m, lda), and, separate(b, n, ldb), and, then,
      [lda, ldb, ldc].map(s => [get(s), value(4), mul, set(s)]),
      copy(firstA, a),
      loop, // four columns of B and C
        copy(a, firstA), copy(rows, m), copy(output, c),
        loop, // four rows of A and C
          copy(aRows[0], a), copy(bCols[0], b),
          [1, 2, 3].map(i => [
            get(aRows[i - 1]), get(lda), add, set(aRows[i]),
            // A short final tile reuses a valid input column, never padding.
            get(bCols[i - 1]), get(ldb), add, get(bCols[i - 1]), get(n), value(i), gt, select, set(bCols[i])
          ]),
          sum.map(s => [zero, set(s)]),
          get(k), value(-4), and, set(inner),
          loop,
            transpose, accumulate(4), step(16), decrement(inner, 4), repeat,
          end,
          tail,
          copy(dest, output), writeColumn(0),
          [1, 2, 3].map(i => [get(n), value(i), gt, then, advance(dest, get(ldc)), writeColumn(i), end]),
          advance(a, [get(lda), value(4), mul]), advance(output, value(16)),
          decrement(rows, 4), repeat,
        end,
        advance(b, [get(ldb), value(4), mul]), advance(c, [get(ldc), value(4), mul]),
        decrement(n, 4), value(0), gt, repeat,
      end,
      0x0c, 2, // return via the original stack restoration
    end, end
  ].flat(Infinity));
}

function accelerated(original) {
  assert.equal(crypto.createHash('sha256').update(original).digest('hex'), digest,
    'Review the pinned speech matrix layout before changing the decoder.');
  assert.equal(original.subarray(functionSize, code).toString('hex'), 'c11802027d117f');
  assert.equal(original.subarray(insertAt, insertAt + 5).toString('hex'), '200f450d00');
  assert.equal(original.subarray(searchSize, searchCode).toString('hex'), '900501047f');
  const instructions = kernel(), search = compactLabelSearch();
  // Keep the shared spans aligned to complete base64 groups. Extra
  // instructions are nops in the fallback part of each function.
  const pad = n => Buffer.alloc((3 - n % 3) % 3, 1);
  const padding = pad(instructions.length + 2), searchPadding = pad(search.length);
  const matrixBytes = 2 + instructions.length + padding.length;
  const searchBytes = search.length + searchPadding.length;
  const binary = Buffer.concat([
    original.subarray(0, codeSize), Buffer.from(uleb(2522506 + matrixBytes + searchBytes)),
    original.subarray(codeSize + 4, functionSize), Buffer.from(uleb(3137 + matrixBytes)),
    Buffer.from([3]), original.subarray(body + 1, code), Buffer.from([12, 0x7b]), // 12 v128 locals
    original.subarray(code, insertAt), instructions, padding, original.subarray(insertAt, searchSize),
    Buffer.from(uleb(656 + searchBytes)), original.subarray(searchSize + 2, searchCode),
    search, searchPadding, original.subarray(searchCode)
  ]);
  assert.equal(binary.length, original.length + matrixBytes + searchBytes);
  assert.ok(WebAssembly.validate(binary), 'Invalid speech decoder build');
  return { binary, matrixBytes };
}

// This probe runs once in the local worker. Engines without f32x4.splat
// keep the original scalar decoder, including the original binary loader.
function supportsVectors() {
  try {
    return WebAssembly.validate(Uint8Array.of(
      0, 97, 115, 109, 1, 0, 0, 0,
      1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
      10, 11, 1, 9, 0, 67, 0, 0, 0, 0, 253, 19, 11
    ));
  } catch (_) { return false; }
}

function addDecoderKernels(worker) {
  const prefix = 'data:application/octet-stream;base64,';
  const marker = 'wasmBinaryFile="' + prefix;
  const start = worker.indexOf(marker);
  assert.ok(start >= 0 && start === worker.lastIndexOf(marker), 'Missing embedded decoder');
  const from = start + marker.length;
  const end = worker.indexOf('";', from);
  assert.ok(end > from);
  const encoded = worker.slice(from, end);
  const { binary, matrixBytes } = accelerated(Buffer.from(encoded, 'base64'));
  const fast = binary.toString('base64');
  // Share the unmodified bytes instead of shipping two multi-megabyte
  // decoders. Only the fallback engine has to join the original spans.
  const left = pos => 4 * Math.floor(pos / 3);
  const right = pos => 4 * Math.ceil(pos / 3);
  const a = left(codeSize), b = right(codeSize + 4);
  const c = left(functionSize), d = right(insertAt);
  const e = left(searchSize), f = right(searchCode);
  const first = 4 * (matrixBytes / 3), total = fast.length - encoded.length;
  const slice = (i, j) => 'wasmBinaryFile.slice(' + (i ? prefix.length + i : 0) +
    (j === undefined ? '' : ',' + (prefix.length + j)) + ')';
  const original = [slice(0, a),
    JSON.stringify(encoded.slice(a, b)), slice(b, c),
    JSON.stringify(encoded.slice(c, d)), slice(d + first, e + first),
    JSON.stringify(encoded.slice(e, f)), slice(f + total)].join(' + ');
  return worker.slice(0, from) + fast + '";if (!(' + supportsVectors.toString() +
    ')()) { wasmBinaryFile = ' + original + '; }' + worker.slice(end + 2);
}

module.exports = { addDecoderKernels };
