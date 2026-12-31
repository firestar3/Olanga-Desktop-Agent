'use strict';

// A low motor tone with filtered air noise. Its peaks vary considerably
// even when its average level and pitch are stable.
function motorNoise(count, hz = 100, seed = 17413) {
  function uniform() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  }
  const output = new Float32Array(count);
  let air = 0;
  for (let i = 0; i < count; i++) {
    const noise = (uniform() + uniform() + uniform() + uniform() - 2) * Math.sqrt(3);
    air = 0.64 * air + 0.768 * noise;
    output[i] = 0.0035 * Math.sin(2 * Math.PI * hz * i / 16000) + 0.0022 * air;
  }
  return output;
}

module.exports = motorNoise;
