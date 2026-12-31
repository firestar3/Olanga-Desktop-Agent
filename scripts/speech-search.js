'use strict';

// Build-time specialization for the compact FST iterator in the pinned
// vosk-browser decoder. The full binary fingerprint and the function
// prologue are checked by speech-matrix.js before this code is inserted.
//
// The decoder searches sorted labels for each active state. Function 2322
// normally dispatches through SetFlags, Seek and Value on every probe.
// Only the compact acceptor at this vtable has the layout used below.
// Both labels are the same, and this search never requests weights or
// destination states. Leave all other iterators on their original path.
function compactLabelSearch() {
  const table = 0, epsilon = 1, low = 2, high = 3, key = 4;
  const iterator = 5, mid = 6, label = 7, less = 8;
  const get = i => [0x20, i], set = i => [0x21, i], tee = i => [0x22, i];
  const load = offset => [0x28, 2, offset], store = offset => [0x36, 2, offset];
  const zero = [0x41, 0], one = [0x41, 1], two = [0x41, 2];
  const compact = [0x41, 0x84, 0xa9, 4]; // i32.const 70788
  const block = [2, 0x40], loop = [3, 0x40], then = [4, 0x40], end = 0x0b;
  const eqz = 0x45, eq = 0x46, ne = 0x47, lt = 0x48, gt = 0x4a, le = 0x4c, ge = 0x4e;
  const add = 0x6a, sub = 0x6b, and = 0x71, or = 0x72, shl = 0x74, shr = 0x75, select = 0x1b;
  const read = index => [
    get(epsilon), get(index), eqz, and,
    4, 0x7f, zero, 5, // optional leading epsilon has no entry in the label array
      get(table), get(index), two, shl, add, load(0),
    end, set(label)
  ];
  return Buffer.from([
    get(1), load(0), tee(iterator), then,
    get(iterator), load(0), compact, eq,
    get(low), zero, ge, and, get(high), get(low), ge, and, then,
      get(iterator), load(20), then,
        get(iterator), load(36), zero, ne, set(epsilon),
        get(iterator), load(20), load(108), get(iterator), load(32), get(epsilon), sub,
        two, shl, add, set(table),
        // Match the initial two probes and the exact midpoint order. The
        // iterator retains the last label examined even on an unsuccessful
        // search, when it may differ from the returned position.
        block,
          read(low), get(key), get(label), le, 0x0d, 0,
          get(low), get(high), ge, 0x0d, 0,
          get(low), one, add, set(mid),
          read(mid), get(key), get(label), le, then, get(mid), set(low), 0x0c, 1, end,
          loop,
            get(high), get(low), sub, one, shr, get(low), add, set(mid),
            read(mid),
            get(high), get(mid), get(label), get(key), lt, tee(less), select, set(high),
            get(mid), one, add, get(low), get(less), select, set(low),
            get(high), get(low), gt, 0x0d, 0,
          end,
        end,
        // Value writes both labels. The final Seek sets only the position.
        // SetFlags(15, 15) restores the low nibble and preserves other bits.
        get(iterator), get(label), store(4), get(iterator), get(label), store(8),
        get(iterator), get(low), store(60),
        get(iterator), get(iterator), 0x2d, 0, 64, 0x41, 15, or, 0x3a, 0, 64,
        get(low), 0x0f,
      end,
    end, end
  ].flat(Infinity));
}

module.exports = { compactLabelSearch };
