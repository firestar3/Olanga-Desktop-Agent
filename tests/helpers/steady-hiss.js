'use strict';

// Reproducible broadband air noise, about .021 RMS at 16 kHz.
function steadyHiss(length) {
  let seed = 733;
  const sample = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
  return Float32Array.from({ length }, () => (sample() + sample() + sample() + sample() - 2) * .036);
}

module.exports = steadyHiss;
