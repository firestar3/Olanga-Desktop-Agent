const test = require('node:test');
const assert = require('node:assert/strict');
const { createEndpoint, createWakeGate, createPreRoll } = require('../../shared/voice-endpoint');
const motorNoise = require('../helpers/motor-noise');
const steadyHiss = require('../helpers/steady-hiss');
const samples = (ms, amplitude = 0, rate = 16000) => new Float32Array(ms * rate / 1000).fill(amplitude);

test('wake gating needs steady low noise and reopens on a faint rise or short transient', () => {
  for (const rate of [8000, 16000, 48000]) {
    for (const trigger of [0.0009, 0.0023, 0.1, 'transient']) {
      const gate = createWakeGate(rate);
      let end = 0;
      const process = data => gate.inspect(data, end += data.length);
      const quiet = samples(20, 0.0004, rate);
      for (let i = 0; i < 75; i++) assert.equal(process(quiet), 0);
      for (let i = 0; i < 200; i++) assert.equal(process(quiet), -1);
      const rising = samples(20, trigger === 'transient' ? 0.0004 : trigger, rate);
      if (trigger === 'transient') rising[0] = -0.006;
      assert.equal(process(rising), Math.ceil(rate * 0.128));
      assert.equal(process(quiet), 0);
    }
  }
});

test('wake restarts on an equal sample boundary after silence and room noise', () => {
  for (const packet of [256, 1024, 2048, 4096]) {
    for (const baseline of [0, 0.0004, 0.0015]) {
      const gate = createWakeGate(16000);
      let frame = 0;
      const feed = value => gate.inspect(new Float32Array(packet).fill(value), frame += packet);
      while (frame < 16000 * 3) feed(baseline);
      assert.equal(feed(0.05), 2048);
      assert.equal(feed(0.05), 0);
    }
  }
});

test('wake gating stays open in louder environments and forgets all context across capture gaps', () => {
  const gate = createWakeGate(16000);
  let end = 0;
  const process = data => gate.inspect(data, end += data.length);
  for (let i = 0; i < 200; i++) assert.equal(process(samples(20, 0.003)), 0);
  process(samples(3000, 0.0005));
  assert.equal(process(samples(100, 0.0005)), -1);
  end += 32;
  assert.equal(process(samples(20, 0.2)), 0);
  process(samples(3000, 0.0005));
  assert.equal(process(samples(100, 0.0005)), -1);
  gate.reset();
  assert.equal(process(samples(20, 0.2)), 0);
  assert.throws(() => createWakeGate(0));
});

function roomNoise(size, seed = 8173) {
  return Float32Array.from({ length: size }, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return (seed / 2147483648 - 1) * 0.009;
  });
}

test('steady broadband noise can rest the idle decoder and restores even a soft onset', () => {
  for (const size of [1024, 2048, 4096]) {
    const gate = createWakeGate(16000);
    const audio = roomNoise(size * 64);
    const preRoll = createPreRoll(16000);
    let end = 0;
    for (let i = 0; i < 64; i++) {
      const frame = audio.subarray(end, end + size);
      preRoll.push(frame, end += size);
      const decision = gate.inspect(frame, end);
      if (end < 40000) assert.equal(decision, 0);
      if (end > 48000) assert.equal(decision, -1);
    }
    const onset = roomNoise(size);
    onset[17] = 0.012;
    preRoll.push(onset, end += size);
    const rewind = gate.inspect(onset, end);
    assert.equal(rewind, 4096);
    assert.deepEqual(preRoll.next(end - size - rewind, size + rewind),
      Float32Array.from([...audio.subarray(-rewind), ...onset]));
    assert.equal(gate.inspect(onset, end + size), 0);
  }
});

test('quiet microphones with natural peaks rest and rewind on a soft 16 ms attack', () => {
  for (const size of [1024, 2048, 4096]) {
    // Seeded Gaussian room tone with occasional peaks above the fixed limit.
    let seed = 8173;
    const uniform = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) + 0.5) / 4294967296;
    const packet = Float32Array.from({ length: size },
      () => 0.00165 * Math.sqrt(-2 * Math.log(uniform())) * Math.sin(2 * Math.PI * uniform()));
    assert.ok(packet.some(x => Math.abs(x) > 0.005));
    const gate = createWakeGate(16000);
    let frame = 0;
    const feed = data => gate.inspect(data, frame += size);
    while (frame < 60000) {
      const result = feed(packet);
      if (frame <= 40000) assert.equal(result, 0);
      if (frame > 48000) assert.equal(result, -1);
    }
    const soft = packet.slice();
    for (let i = 0; i < 180; i++) soft[i] += 0.0028 * Math.sin(i * 0.035);
    assert.equal(feed(soft), 4096);
    assert.equal(feed(soft), 0);
  }
});

test('an isolated spike opens the quiet gate and changing noise levels cannot replay audio twice', () => {
  const gate = createWakeGate(16000);
  let frame = 0;
  const feed = peak => {
    const packet = new Float32Array(1024).fill(0.0016);
    packet[31] = peak;
    return gate.inspect(packet, frame += packet.length);
  };
  for (let i = 0; i < 27; i++) feed(0.0016);
  assert.equal(feed(0.006), 2048);
  gate.reset();
  for (let i = 0; i < 27; i++) feed(0.0037);
  assert.equal(feed(0.00498), 2048);
  assert.equal(feed(0.00498), 0);
  assert.equal(feed(0.02), 0);
});

test('a changed noise floor reopens immediately and never rewinds across gaps or restarts', () => {
  for (const trigger of ['quiet', 'volume', 'tone', 'invalid', 'gap', 'reset']) {
    const packet = roomNoise(1024);
    const gate = createWakeGate(16000);
    let frame = 0;
    const feed = data => gate.inspect(data, frame += data.length);
    for (let i = 0; i < 50; i++) feed(packet);
    assert.equal(feed(packet), -1);
    const changed = packet.slice();
    if (trigger === 'quiet') changed.fill(0.0004);
    if (trigger === 'volume') for (let i = 0; i < changed.length; i++) changed[i] *= 0.7;
    if (trigger === 'tone') changed.sort();
    if (trigger === 'invalid') changed[100] = NaN;
    if (trigger === 'gap') frame += 1;
    if (trigger === 'reset') gate.reset();
    assert.equal(feed(changed), ['gap', 'reset'].includes(trigger) ? 0 : 4096, trigger);
    assert.equal(feed(packet), 0);
  }
});

test('variable sound, tones and unsupported capture formats do not train a steady floor', () => {
  const tone = Float32Array.from({ length: 1024 }, (_, i) => 0.009 * Math.sin(i * 0.05));
  const alternating = roomNoise(1024);
  for (const [rate, packet] of [[48000, alternating], [16000, tone], [16000, roomNoise(256)],
    [16000, roomNoise(937)], [16000, roomNoise(8192)], [16000, samples(64, 0.006)]]) {
    const gate = createWakeGate(rate);
    for (let i = 1; i * packet.length < rate * 6; i++) assert.equal(gate.inspect(packet, i * packet.length), 0);
  }
  const gate = createWakeGate(16000);
  let end = 0;
  for (let i = 0; i < 120; i++) {
    const packet = alternating.map(x => x * (1 + 0.33 * Math.sin(i * 0.29)));
    assert.equal(gate.inspect(packet, end += packet.length), 0);
  }
});

test('a repeating motor under uneven air noise can rest only after a sustained match', () => {
  const audio = motorNoise(160 * 1024);
  const gate = createWakeGate(16000);
  let skipped = 0;
  for (let i = 0; i < audio.length; i += 1024) {
    const end = i + 1024;
    const result = gate.inspect(audio.subarray(i, end), end);
    if (end < 16000 * 2.8) assert.equal(result, 0);
    if (result < 0) skipped++;
  }
  assert.ok(skipped > 80, 'the idle worker should rest for most of this sample');
});

test('a quiet voice under a motor keeps every sample, including the soft onset and ending', () => {
  for (const offset of [0, 197, 889]) {
    const audio = motorNoise(120 * 1024);
    const start = 64 * 1024 + offset;
    const stop = start + 16000;
    for (let i = start; i < stop; i++) {
      const t = (i - start) / 16000;
      const level = Math.min(1, t * 6, (1 - t) * 8) * 0.0022;
      audio[i] += level * (Math.sin(2 * Math.PI * (191 + 45 * t) * t) + 0.7 * Math.sin(2 * Math.PI * 483 * t));
    }
    const gate = createWakeGate(16000);
    const ring = createPreRoll(16000);
    let previous = 0, sent = 0;
    for (let i = 0; i < audio.length; i += 1024) {
      const end = i + 1024;
      const packet = audio.subarray(i, end);
      ring.push(packet, end);
      const rewind = gate.inspect(packet, end);
      if (i === 63 * 1024) assert.equal(rewind, -1);
      if (rewind < 0) continue;
      const from = i - rewind;
      assert.ok(from >= previous, 'audio must not be replayed twice');
      if (rewind) assert.deepEqual(ring.next(from, end - from), audio.subarray(from, end));
      sent += Math.max(0, Math.min(end, stop) - Math.max(from, start));
      previous = end;
    }
    assert.equal(sent, stop - start);
  }
});

test('motor detection forgets its history across a reset, gap, transient or packet size change', () => {
  const audio = motorNoise(70 * 1024);
  for (const reason of ['reset', 'gap', 'spike', 'fallback', 'invalid']) {
    const gate = createWakeGate(16000);
    let end = 0;
    while (end < 64 * 1024) {
      const packet = audio.subarray(end, end + 1024);
      const result = gate.inspect(packet, end += packet.length);
      if (end === 64 * 1024) assert.equal(result, -1);
    }
    const next = audio.slice(end, end + (reason === 'fallback' ? 4096 : 1024));
    if (reason === 'reset') gate.reset();
    if (reason === 'gap') end += 128;
    if (reason === 'spike') next[911] = 0.04;
    if (reason === 'invalid') next[6] = NaN;
    const rewind = gate.inspect(next, end += next.length);
    assert.equal(rewind, reason === 'gap' || reason === 'reset' ? 0 : 7168, reason);
    assert.equal(gate.inspect(audio.subarray(0, 1024), end + 1024), 0, reason);
  }
});

test('speech-like pitch changes and higher tones do not teach the motor detector to pause', () => {
  const high = motorNoise(160 * 1024, 230);
  const low = motorNoise(high.length, 100);
  const second = motorNoise(high.length, 140);
  const pitchChanges = Float32Array.from(low, (x, i) => Math.floor(i / 3072) % 2 ? x : second[i]);
  for (const audio of [high, pitchChanges]) {
    const gate = createWakeGate(16000);
    for (let i = 0; i < audio.length; i += 1024) {
      assert.equal(gate.inspect(audio.subarray(i, i + 1024), i + 1024), 0);
    }
  }
});

test('wake catch-up classifies paired packets without withholding or replaying either half twice', () => {
  const sound = motorNoise(1024 * 96);
  for (const onset of [0, 1024]) {
    const gate = createWakeGate(16000);
    const ring = createPreRoll(16000);
    let end = 0;
    function feed(data) {
      end += data.length;
      ring.push(data, end);
      return gate.inspect(data, end);
    }
    while (end < 64 * 1024) {
      const result = feed(sound.subarray(end, end + 2048));
      if (end === 44 * 1024) assert.equal(result, 0, 'a single quiet half cannot suppress a pair');
      if (end === 46 * 1024 || end === 64 * 1024) assert.equal(result, -1);
    }
    const packet = sound.slice(end, end + 2048);
    packet[onset + 500] = 0.08;
    const rewind = feed(packet);
    assert.equal(rewind, 7168 - onset);
    const restored = ring.next(end - packet.length - rewind, packet.length + rewind);
    assert.deepEqual(restored.subarray(0, rewind), sound.subarray(end - packet.length - rewind, end - packet.length));
    assert.deepEqual(restored.subarray(rewind), packet);
    assert.equal(feed(packet), 0, 'speech already delivered must never be replayed');
  }
});

test('a quiet second half sent with the preceding packet is not replayed on a following attack', () => {
  const gate = createWakeGate(16000);
  const sound = motorNoise(1024 * 44);
  for (let end = 2048; end <= sound.length; end += 2048) {
    assert.equal(gate.inspect(sound.subarray(end - 2048, end), end), 0);
  }
  assert.equal(gate.inspect(new Float32Array(1024).fill(0.1), sound.length + 1024), 0);
});

test('endpoint follows captured samples without animation frames or wall-clock timers', () => {
  const endpoint = createEndpoint({ sampleRate: 16000 });
  assert.equal(endpoint.process(samples(200, .1), { recording: true }).speech, true);
  assert.equal(endpoint.process(samples(1490), { recording: true }).stop, false);
  assert.equal(endpoint.process(samples(10), { recording: true }).stop, true);
  endpoint.reset();
  assert.equal(endpoint.process(samples(3990), { recording: true }).cancel, false);
  assert.equal(endpoint.process(samples(10), { recording: true }).cancel, true);
});
function loudRoom(size, scale = 8) {
  const noise = motorNoise(size * 160).map(value => value * scale);
  let i = 0;
  return () => {
    const packet = noise.subarray(i, i + size);
    i += size;
    assert.equal(packet.length, size);
    return packet;
  };
}

test('local speech can end over a familiar loud fan without sending that uncertain turn directly', () => {
  for (const size of [1024, 4096]) {
    const step = size / 16;
    const fan = loudRoom(size);
    const endpoint = createEndpoint({ sampleRate: 16000 });
    for (let ms = 0; ms < 3000; ms += step) endpoint.process(fan());
    // The greeting does not erase the much longer room sample.
    for (let ms = 0; ms < 640; ms += step) endpoint.process(samples(step, .08));
    endpoint.reset({ keepBackground: true });
    const options = { recording: true, offline: true };
    assert.equal(endpoint.process(samples(step, .09), options).speech, true);
    let elapsed = 0, stop = false;
    while (!stop && elapsed < 2400) {
      assert.equal(endpoint.needsReview, false);
      stop = endpoint.process(fan(), options).stop;
      elapsed += step;
    }
    assert.ok(stop && elapsed >= 1500 && elapsed < 1500 + 2 * step);
    assert.equal(endpoint.needsReview, true);
    endpoint.reset();
    assert.equal(endpoint.needsReview, false);
    assert.equal(endpoint.process(fan(), options).speech, true);
  }
});

test('a familiar fan alone times out and a normal silent pause keeps its original deadline', () => {
  const ep = createEndpoint({ sampleRate: 16000 });
  const fan = loudRoom(1024);
  for (let i = 0; i < 40; i++) ep.process(fan());
  ep.reset({ keepBackground: true });
  const options = { recording: true, offline: true, waitMs: 4000 };
  for (let i = 1; i <= 63; i++) {
    const frame = ep.process(fan(), options);
    assert.equal(frame.speech || frame.stop, false);
    assert.equal(frame.cancel, i === 63);
  }
  ep.reset({ keepBackground: true });
  assert.equal(ep.process(samples(64, .08), options).speech, true);
  for (let i = 0; i < 9; i++) ep.process(fan(), options);
  assert.equal(ep.process(samples(1490), options).stop, false);
  assert.equal(ep.process(samples(10), options).stop, true);
  assert.equal(ep.needsReview, false);
});

test('a short pre-roll fragment does not set the microphone floor at a zero crossing', () => {
  for (const tail of [1, 3, 127, 513, 769, 1023]) {
    const fan = loudRoom(1024);
    const ep = createEndpoint({ sampleRate: 16000 });
    for (let n = 0; n < 36; ++n) ep.process(fan());
    ep.reset({ keepBackground: true });
    const first = fan().slice(-tail);
    first.fill(0, first.length - Math.min(tail, 3));
    ep.process(first, { recording: true, offline: true });
    for (let i = 0; i < 17; i++) {
      const out = ep.process(fan(), { recording: true, offline: true, wordsHeard: i >= 4 });
      assert.equal(out.speech, false, tail);
    }
  }
});

test('changing rooms can qualify a fresh fan during the old greeting window', () => {
  for (const size of [1024, 4096]) {
    const step = size / 16;
    for (const kind of ['steady', 'brief', 'speech', 'return']) {
      const old = loudRoom(size, 7), next = loudRoom(size, 14);
      const ep = createEndpoint({ sampleRate: 16000 });
      for (let i = 0; i < 2600; i += step) ep.process(old());
      ep.process(samples(step));
      for (let i = 0; i < (kind === 'steady' ? 3700 : 1200); i += step) ep.process(next());
      if (kind === 'speech') {
        ep.process(samples(step, .08));
        for (let i = 0; i < 960; i += step) ep.process(next());
      }
      const room = kind === 'return' ? old : next;
      ep.reset({ keepBackground: true });
      const options = { recording: true, offline: true };
      ep.process(samples(step, .09), options);
      let stop = false;
      for (let ms = 0; ms < 2200 && !stop; ms += step) stop = ep.process(room(), options).stop;
      assert.equal(stop, kind === 'steady' || kind === 'return', kind);
      assert.equal(ep.needsReview, stop);
    }
  }
});

test('a stronger low motor note or a modest fan speed increase can still end a reviewed turn', () => {
  for (const step of [64, 256]) {
    for (const increase of [true, false]) {
      const size = step * 16;
      const fan = motorNoise(160000).map((x, i) => 8 * x + (increase ? 0 : .028 * Math.sin(i * Math.PI / 80)));
      const ep = createEndpoint({ sampleRate: 16000 });
      let i = 0;
      while (i < 48000) {
        ep.process(fan.subarray(i, i + size));
        i += size;
      }
      ep.reset({ keepBackground: true });
      const options = { recording: true, offline: true };
      ep.process(samples(step, .08), options);
      let stop = false;
      for (let ms = 0; ms < 3500 && !stop; ms += step) {
        const block = fan.slice(i, i + size);
        if (increase) for (let j = 0; j < size; j++) block[j] *= 1.2;
        stop = ep.process(block, options).stop;
        i += size;
      }
      assert.equal(stop && ep.needsReview, true, `${step} ms, increase ${increase}`);
    }
  }
});

test('faint dictation under a learned fan needs independent decoder evidence and review', () => {
  for (const size of [1024, 4096]) {
    for (const kind of ['stronger', 'faint', 'static', 'fan', 'same block', 'commands']) {
      const ep = createEndpoint({ sampleRate: 16000 });
      const fan = loudRoom(size);
      const idle = Math.ceil(48000 / size) * size;
      for (let t = 0; t < idle; t += size) ep.process(fan());
      ep.reset({ keepBackground: true });
      const strength = kind === 'stronger' ? .025 : kind === 'fan' ? 0 : .008;
      let exit;
      for (let t = 0; t < 90000; t += size) {
        const packet = fan();
        for (let k = 0; k < packet.length && t + k < 44800; k++) {
          const phase = 2 * Math.PI * (idle + t + k) / 16000;
          const note = Math.sin(137 * phase) + .3 * Math.sin(274 * phase) + .15 * Math.sin(411 * phase);
          packet[k] += strength * (.52 + .47 * Math.sin(3.76 * phase)) * note;
        }
        const through = Math.floor(t / 4096) * 4096;
        const length = through < 8192 ? 0 : kind === 'static' ? 6 : 4 * Math.floor(Math.min(44800, through) / 5600);
        const result = ep.process(packet, { recording: true, offline: true, wordsHeard: !!length,
          decodedSamples: kind === 'same block' ? 4096 : through,
          dictationChars: kind === 'commands' ? null : length,
          consistentWords: kind !== 'fan' && length >= 12 });
        if (result.stop || result.cancel) {
          exit = result.stop ? 'stop' : 'cancel';
          if (result.stop) assert.ok(t + size >= 44800 && ep.needsReview);
          break;
        }
      }
      assert.equal(exit, ['stronger', 'faint'].includes(kind) ? 'stop' : 'cancel', kind);
    }
  }
});

test('late dictation words from before an uninterrupted fan pause do not extend it', () => {
  for (const decodedSamples of [1024, 25 * 1024, undefined, -1, NaN, 70000]) {
    const fan = loudRoom(1024);
    const ep = createEndpoint({ sampleRate: 16000 });
    for (let i = 0; i < 48; i++) ep.process(fan());
    ep.reset({ keepBackground: true });
    const options = { recording: true, offline: true, dictationChars: 0 };
    ep.process(samples(64, .08), options);
    for (let i = 0; i < 23; i++) assert.equal(ep.process(fan(), options).stop, false);
    const late = ep.process(fan(), { ...options, wordsHeard: true, dictationChars: 12, decodedSamples });
    assert.equal(late.stop, decodedSamples === 1024, String(decodedSamples));
    assert.equal(!!late.roomTail, late.stop);
    assert.equal(ep.needsReview, late.stop);
  }
});

test('a growing dictation over a fan gets time to finish, a frozen transcript cannot hold it open', () => {
  const ep = createEndpoint({ sampleRate: 16000 });
  const fan = loudRoom(1024);
  for (let i = 0; i < 45; i++) ep.process(fan());
  ep.reset({ keepBackground: true });
  const options = { recording: true, offline: true, wordsHeard: true, dictationChars: 5, endDelay: 900 };
  ep.process(samples(64, .085), options);
  for (let i = 0; i < 45; i++) {
    if (i % 6 === 0) options.dictationChars += 4;
    assert.equal(ep.process(fan(), options).stop, false);
  }
  let stopped = false;
  for (let i = 0; i < 20 && !stopped; i++) stopped = ep.process(fan(), options).stop;
  assert.equal(stopped, true);
  assert.equal(ep.needsReview, true);
});

test('reviewed dictation can end when a new steady hiss replaces a fan during the greeting', () => {
  for (const size of [1024, 4096]) {
    for (const [endDelay, length] of [[900, 18], [1500, 18], [2700, 18], [1500, 2]]) {
      const ep = createEndpoint({ sampleRate: 16000 });
      const room = loudRoom(size, 7);
      for (let i = 0; i < 32000; i += size) ep.process(room());
      const before = ep.idleRoom;
      assert.ok(before && before.detail < before.power);
      ep.reset({ keepBackground: true });
      const opts = { recording: true, offline: true, dictationChars: 0, endDelay };
      ep.process(new Float32Array(127), opts);
      ep.process(samples(512, .09), opts);
      const hiss = steadyHiss(65536);
      let ended = false;
      for (let i = 0; i < hiss.length; i += size) {
        const elapsed = (i + size) / 16;
        const frame = ep.process(hiss.subarray(i, i + size), { ...opts, wordsHeard: true,
          dictationChars: length, decodedSamples: 8192, captureThrough: 8192 + Math.floor(i / 4096) * 4096 });
        assert.deepEqual(ep.idleRoom, before);
        if (!frame.stop) continue;
        assert.ok(elapsed >= Math.max(length < 8 ? 3072 : 2304, endDelay + 512) && elapsed < 4000);
        assert.equal(ep.needsReview, true);
        assert.equal(frame.roomTail, null, 'the old motor cannot describe the new room');
        ended = true;
        break;
      }
      assert.equal(ended, true);
      ep.reset();
      assert.equal(ep.needsReview, false);
      assert.equal(ep.idleRoom, null);
    }
  }
});

test('a different sound needs steady audio, clear speech and recent decoder progress to end a turn', () => {
  const size = 1024;
  const hiss = steadyHiss(size * 80);
  for (const kind of ['cloud', 'command', 'unknown', 'no words', 'no voice', 'tone', 'modulated',
    'clicks', 'drift', 'stale', 'missing', 'ahead', 'misaligned', 'revising', 'nonfinite', 'expired']) {
    const ep = createEndpoint({ sampleRate: 16000 });
    const room = loudRoom(size, 7);
    if (kind !== 'unknown') for (let i = 0; i < 44; i++) ep.process(room());
    if (kind === 'expired') for (let i = 0; i < 50; i++) ep.process(samples(64));
    ep.reset({ keepBackground: true });
    const opts = { recording: true, offline: kind !== 'cloud', dictationChars: kind === 'command' ? null : kind === 'no words' ? 0 : 12,
      wordsHeard: kind !== 'no words', decodedSamples: 8192 };
    if (kind !== 'no voice') ep.process(samples(512, .09), opts);
    for (let i = 0; i < 80; i++) {
      const packet = hiss.slice(i * size, (i + 1) * size);
      if (kind === 'tone') for (let j = 0; j < size; j++) packet[j] = .032 * Math.sin(j * .6);
      if (kind === 'modulated' && i % 8 < 4) for (let j = 0; j < size; j++) packet[j] *= 1.25;
      if (kind === 'clicks' && i % 21 === 0) packet[512] = .32;
      if (kind === 'drift') for (let j = 0; j < size; j++) packet[j] *= 1 + (i % 32) * .006;
      const clock = Math.floor(i / 4) * 4096 + (kind === 'no voice' ? 0 : 8192);
      if (kind === 'no voice') {
        // No transcript can arrive before the decoder has seen its audio.
        opts.wordsHeard = clock >= 8192;
        opts.dictationChars = opts.wordsHeard ? 12 : 0;
        opts.decodedSamples = opts.wordsHeard ? 8192 : undefined;
      }
      opts.captureThrough = kind === 'stale' ? 12288 : kind === 'missing' ? undefined :
        kind === 'ahead' ? clock + 8192 : kind === 'misaligned' ? clock + 1 : clock;
      if (kind === 'revising') opts.decodedSamples = clock; // same length, different wording
      if (kind === 'nonfinite') opts.decodedSamples = NaN;
      assert.equal(ep.process(packet, opts).stop, false, kind);
    }
    assert.equal(ep.needsReview, false, kind);
  }
});

test('a renewed syllable and a late refusal reset the changing-room stop', () => {
  const ep = createEndpoint({ sampleRate: 16000 });
  const fan = loudRoom(1024, 7);
  for (let i = 0; i < 40; i++) ep.process(fan());
  ep.reset({ keepBackground: true });
  const opts = { recording: true, offline: true, wordsHeard: true, dictationChars: 15, decodedSamples: 8192 };
  ep.process(samples(512, .09), opts);
  const hiss = steadyHiss(96 * 1024);
  let stopped = -1;
  for (let i = 0; i < 96; i++) {
    const packet = hiss.slice(i * 1024, (i + 1) * 1024);
    if (i === 34) for (let j = 256; j < 1024; j++) packet[j] += .02 * Math.sin(j / 18);
    opts.captureThrough = 8192 + Math.floor(i / 4) * 4096;
    if (i === 68) opts.decodedSamples = opts.captureThrough;
    if (ep.process(packet, opts).stop) { stopped = i; break; }
  }
  assert.ok(stopped >= 80 && stopped < 96, String(stopped));
  assert.equal(ep.needsReview, true);
});

for (const size of [1024, 4096]) {
  for (const kind of ['quiet vowel', 'level rise']) {
    test(`a ${kind} at the end of a ${size}-sample noise packet delays a reviewed stop`, () => {
      const ep = createEndpoint({ sampleRate: 16000 });
      const fan = loudRoom(size, 7);
      for (let i = 0; i < 32000; i += size) ep.process(fan());
      ep.reset({ keepBackground: true });
      const opts = { recording: true, offline: true, dictationChars: 0 };
      ep.process(samples(512, .09), opts);
      const deadline = 2304 * 16;
      // Both onsets pass the broad steady-noise check. The level change
      // is in the last half of an unfinished 512 ms window.
      const noise = kind === 'quiet vowel' ? steadyHiss(81920) :
        Float32Array.from({ length: 81920 }, (_, i) => i % 4 === 1 ? (i % 8 === 1 ? .042 : -.042) : 0);
      if (kind === 'quiet vowel') {
        const gain = size === 4096 ? .018 : .009;
        for (let j = deadline - 1024; j < deadline; j++) noise[j] += gain * Math.sin(j * Math.PI / 64);
      } else {
        for (let j = deadline - 4096; j < deadline; j++) noise[j] *= Math.sqrt(1.1);
      }
      opts.wordsHeard = true;
      opts.dictationChars = 18;
      opts.decodedSamples = 8192;
      let ended = false;
      for (let i = 0; i < noise.length; i += size) {
        opts.captureThrough = 8192 + Math.floor(i / 4096) * 4096;
        if (i === deadline) opts.decodedSamples = opts.captureThrough; // new wording, same length
        const frame = ep.process(noise.subarray(i, i + size), opts);
        if (!frame.stop) continue;
        assert.ok(i >= deadline + 3 * 4096, 'include the correction and three decoded blocks after it');
        assert.equal(ep.needsReview, true);
        assert.equal(frame.roomTail, null);
        ended = true;
        break;
      }
      assert.equal(ended, true);
    });
  }
}

test('a short broadband rise gives the decoder time without restarting the entire pause', () => {
  for (const rise of [1.22, 1.32]) {
    const ep = createEndpoint({ sampleRate: 16000 });
    const fan = loudRoom(1024, 7);
    for (let i = 0; i < 40; i++) ep.process(fan());
    ep.reset({ keepBackground: true });
    const opts = { recording: true, offline: true, dictationChars: 0 };
    ep.process(samples(512, .09), opts);
    opts.wordsHeard = true;
    opts.dictationChars = 14;
    opts.decodedSamples = 8192;
    const hiss = Float32Array.from({ length: 1024 }, (_, i) => i % 4 === 1 ? (i % 8 === 1 ? .042 : -.042) : 0);
    let stopped = 0;
    for (let i = 0; i < 80; i++) {
      opts.captureThrough = 8192 + Math.floor(i / 4) * 4096;
      const packet = i === 35 ? hiss.map(x => x * Math.sqrt(rise)) : hiss;
      if (ep.process(packet, opts).stop) { stopped = (i + 1) * 64; break; }
    }
    if (rise < 1.28) assert.ok(stopped > 2304 + 256 && stopped <= 3072, String(stopped));
    else assert.ok(stopped >= 2 * 2304, String(stopped));
    assert.equal(ep.needsReview, true);
  }
});

test('the room estimate never learns speech, playback, brief noise or a new sound mid-turn', () => {
  for (const cause of ['cloud', 'unsupported', 'brief', 'disabled', 'tone', 'expired', 'other']) {
    const sampleRate = cause === 'unsupported' ? 44100 : 16000;
    const ep = createEndpoint({ sampleRate });
    const fan = loudRoom(1024);
    for (let i = 0; i < (cause === 'brief' ? 20 : 45); i++) {
      ep.process(cause === 'tone' ? samples(64, .026) : fan(), { learnBackground: cause !== 'disabled' });
    }
    if (cause === 'expired') for (let i = 0; i < 50; i++) ep.process(samples(64));
    ep.reset({ keepBackground: true });
    const options = { recording: true, offline: cause !== 'cloud' };
    assert.equal(ep.process(samples(100, .085, sampleRate), options).speech, true, cause);
    for (let i = 0; i < 105; i++) {
      const packet = cause === 'other' ? samples(64, .026) : fan();
      assert.equal(ep.process(packet, options).stop, false, cause);
    }
    assert.equal(ep.needsReview, false);
  }
});

test('a brief change over a loud fan needs supporting words and always goes to review', () => {
  const ep = createEndpoint({ sampleRate: 16000 });
  const fan = loudRoom(1024);
  for (let i = 0; i < 45; i++) ep.process(fan());
  ep.reset({ keepBackground: true });
  const options = { recording: true, offline: true };
  assert.equal(ep.process(samples(64, .03), options).speech, false);
  assert.equal(ep.process(fan(), options).speech, false);
  assert.equal(ep.process(fan(), { ...options, wordsHeard: true }).speech, true);
  assert.equal(ep.needsReview, true);
});

test('noise adaptation cannot suppress a previously audible voice or shorten a continued phrase', () => {
  const endpoint = createEndpoint({ sampleRate: 16000 });
  for (let i = 0; i < 300; i++) endpoint.process(samples(20, .01));
  assert.equal(endpoint.process(samples(200, .07), { recording: true }).speech, true);
  assert.equal(endpoint.process(samples(800, .005), { recording: true }).stop, false);
  endpoint.process(samples(150, .04), { recording: true });
  assert.equal(endpoint.process(samples(1400), { recording: true }).stop, false);
  assert.equal(endpoint.process(samples(100), { recording: true }).stop, true);
});
test('brief noise does not become speech and explicit follow-up keeps the longer start window', () => {
  const endpoint = createEndpoint({ sampleRate: 48000 });
  assert.equal(endpoint.process(samples(10, .9, 48000), { recording: true }).speech, false);
  assert.equal(endpoint.process(samples(4000, 0, 48000), { recording: true, waitMs: 12000 }).cancel, false);
  assert.equal(endpoint.process(samples(8000, 0, 48000), { recording: true, waitMs: 12000 }).cancel, true);
});
test('a soft local turn needs sustained activity and words, retains elapsed silence and requires review', () => {
  for (const rate of [16000, 48000]) {
    const gate = createEndpoint({ sampleRate: rate });
    const step = (ms, volume, wordsHeard = false) => gate.process(samples(ms, volume, rate), { recording: true, offline: true, wordsHeard });
    step(64, .0002);
    assert.equal(step(64, .004, true).speech, false);
    assert.equal(step(64, .005).speech, false);
    assert.equal(step(600, .0005, true).speech, true);
    assert.equal(gate.needsReview, true);
    assert.equal(step(64, .004, true).stop, false);
    assert.equal(step(1499, 0, true).stop, false);
    assert.equal(step(1, 0).stop, true);
    gate.reset();
    assert.equal(gate.needsReview, false);
    assert.equal(step(64, .08, true).speech, true);
    assert.equal(gate.needsReview, false);
    assert.equal(step(1500, 0).stop, true);
  }
});

test('quiet phrases do not fade into the noise estimate in either capture path', () => {
  for (const frames of [1024, 4096]) {
    const gate = createEndpoint({ sampleRate: 16000 });
    const process = (data, wordsHeard = false) => gate.process(data, { recording: true, offline: true, wordsHeard, endDelay: 900 });
    const block = new Float32Array(frames);
    process(block);
    for (let i = 0; i < 16000 * 8 / frames; i++) {
      // Short gaps between syllables vanish when averaged over a full packet.
      for (let k = 0; k < frames; k++) block[k] = k % 1024 < 256 ? .0002 : .005;
      const result = process(block, i >= 3);
      assert.equal(result.stop || result.cancel, false);
    }
    assert.equal(gate.needsReview, true);
    assert.equal(process(samples(899)).stop, false);
    assert.equal(process(samples(1)).stop, true);
  }
});

test('dictation can soften mid-sentence without sending a clipped ending', () => {
  for (const rate of [16000, 48000]) for (const packet of [64, 256]) {
    const endpoint = createEndpoint({ sampleRate: rate });
    const process = (pcm, dictationChars) => endpoint.process(pcm, {
      recording: true, offline: true, wordsHeard: true, dictationChars, endDelay: 900
    });
    assert.ok(process(samples(128, .09, rate), 5).speech);
    for (let t = 0; t < 4096; t += packet) {
      const pcm = samples(packet, .003, rate);
      for (let i = 0; i < pcm.length; i++) {
        if ((Math.floor(t / 16) + Math.floor(i / (rate * .016))) % 8 < 4) pcm[i] = .009;
      }
      const result = process(pcm, 5 + 4 * Math.floor(t / 384));
      assert.equal(result.stop || result.cancel, false, 'the quiet words must finish');
    }
    assert.equal(process(samples(500, .003, rate), 60).stop, false);
    assert.equal(process(samples(500, .003, rate), 60).stop, true);
    endpoint.reset();
    assert.equal(process(samples(128, .09, rate), 5).speech, true);
    assert.equal(process(samples(900, .003, rate), 5).stop, true);
  }
});

test('steady backgrounds, repeated words, command audio and the cloud keep the original pause', () => {
  for (const kind of ['fan', 'tone', 'silence', 'click', 'keys', 'static text', 'revision', 'no words', 'commands', 'cloud']) {
    const endpoint = createEndpoint({ sampleRate: 16000 });
    const feed = (pcm, count) => endpoint.process(pcm, { recording: true, offline: kind !== 'cloud',
      wordsHeard: kind !== 'no words', dictationChars: kind === 'commands' ? null : count, endDelay: 1024 });
    feed(samples(128, .08), 12);
    const noise = motorNoise(16384);
    let result;
    for (let t = 0; t < 16; t++) {
      const pcm = noise.slice(t * 1024, (t + 1) * 1024);
      if (kind === 'silence') pcm.fill(0);
      else if (kind === 'tone') pcm.fill(.009);
      else if (kind === 'click' || kind === 'keys') {
        if (t === 9 || (kind === 'keys' && t % 3 === 2)) pcm.fill(.015, 0, 128);
      } else if (kind !== 'fan') {
        pcm.fill(.01, 0, 512);
        pcm.fill(.001, 512);
      }
      const length = kind === 'static text' ? 12 : kind === 'revision' ? 12 - t % 5 : 12 + t;
      result = feed(pcm, length);
      assert.equal(result.stop, t === 15, kind + ' ' + t);
    }
  }
});

for (const packet of [64, 256]) {
  test(`a late wake gives a buffered soft dictation time to reach review in ${packet} ms packets`, () => {
    const buffered = packet === 64 ? 3904 : 3840;
    const gate = createEndpoint({ sampleRate: 16000 });
    const options = { recording: true, offline: true, dictationChars: 0 };
    for (const reply of ['words', 'timed word', 'stalled', 'empty replies', 'caught up']) {
      const initial = reply === 'timed word' ? 608 : 0;
      gate.reset({ bufferedSamples: buffered * 16 + initial });
      // The whole phrase finished before the wake listener reported its match.
      if (initial) gate.process(new Float32Array(initial), options);
      for (let ms = 0; ms < buffered; ms += packet) {
        const result = gate.process(samples(packet, ms >= packet && ms < packet + 512 ? .005 : 0), options);
        assert.equal(result.speech || result.cancel || result.stop, false);
      }
      for (let live = packet; live <= 768; live += packet) {
        const wordsHeard = (reply === 'words' || reply === 'timed word') && live === 512;
        const captureThrough = reply === 'caught up' && live >= 512 ? 16 * 4096
          : reply === 'stalled' ? 0 : Math.floor(live / 256) * 4096;
        const result = gate.process(samples(packet), { ...options, captureThrough,
          wordsHeard, dictationChars: wordsHeard ? 11 : 0 });
        assert.equal(result.cancel, !wordsHeard && (live === 768 || (reply === 'caught up' && live === 512)),
          `${reply} at +${live} ms`);
        assert.equal(result.speech, wordsHeard);
        assert.equal(result.stop, wordsHeard);
        assert.equal(gate.needsReview, wordsHeard);
        if (result.stop || result.cancel) break;
      }
    }
  });
}

test('soft startup time requires the original buffered phrase and a delayed dictation clock', () => {
  const clocks = { missing: undefined, negative: -4096, fractional: .5, unaligned: 4095,
    ahead: 17 * 4096, recent: 13 * 4096 };
  for (const kind of ['normal', 'reset', 'short', 'oversized', 'fractional buffer', 'wrong rate',
    'commands', 'cloud', 'silence', 'click', 'steady', 'fan', 'known room', ...Object.keys(clocks)]) {
    const rate = kind === 'wrong rate' ? 48000 : 16000;
    const gate = createEndpoint({ sampleRate: rate });
    const buffered = 3904 * rate / 1000;
    const sizes = { normal: 0, short: 1024, oversized: 64001, 'fractional buffer': buffered + .5 };
    const fan = kind === 'fan' || kind === 'known room' ? loudRoom(1024) : null;
    if (fan) {
      for (let i = 0; i < 48; i++) gate.process(fan());
      assert.ok(gate.idleRoom);
    }
    gate.reset({ keepBackground: true, bufferedSamples: sizes[kind] ?? buffered });
    const options = { recording: true, offline: kind !== 'cloud', dictationChars: kind === 'commands' ? null : 0 };
    if (kind === 'reset') {
      gate.process(samples(64), options);
      gate.process(samples(512, .005), options);
      gate.process(samples(3328), options);
      gate.reset();
    }
    const length = kind === 'silence' ? 0 : kind === 'click' ? 64 : kind === 'steady' ? 3904 : 512;
    for (let ms = 0; ms < 3904; ms += 64) {
      const packet = kind === 'fan' ? fan() : samples(64, ms >= 64 && ms < 64 + length ? .005 : 0, rate);
      gate.process(packet, options);
    }
    const captureThrough = Object.hasOwn(clocks, kind) ? clocks[kind] : 0;
    for (const expired of [false, true]) {
      const result = gate.process(samples(64, 0, rate), { ...options, captureThrough });
      assert.equal(result.cancel, expired, kind);
      assert.equal(result.speech || result.stop || gate.needsReview, false, kind);
    }
  }
});

test('a slow first dictation result leaves room for fading speech on both capture paths', () => {
  for (const packet of [64, 256]) for (const captureThrough of [0, 8192]) {
    const gate = createEndpoint({ sampleRate: 16000 });
    const step = (pcm, chars = 0) => gate.process(pcm, {
      recording: true, offline: true, endDelay: 900, wordsHeard: chars > 0, dictationChars: chars, captureThrough
    });
    assert.equal(step(samples(384, .09)).speech, true);
    const quiet = samples(packet, .003);
    for (let i = 0; i < quiet.length; i += 1024) quiet.fill(.009, i, i + 512);
    for (let ms = 0; ms < 4096; ms += packet) {
      const chars = ms < 2304 ? 0 : 4 + Math.floor((ms - 2304) / 384) * 6;
      assert.equal(step(quiet, chars).stop, false, `packet ${packet} at ${ms} ms`);
    }
    assert.equal(step(samples(512), 36).stop, false);
    assert.equal(step(samples(512), 36).stop, true);
    gate.reset();
    step(samples(384, .09));
    assert.equal(step(samples(900, .003)).stop, true);
  }
});

test('an empty decoder queue cannot hold a pause and a stalled one gets bounded time only in dictation', () => {
  for (const mode of ['stalled', 'recent', 'unavailable', 'malformed', 'negative', 'future', 'fractional',
    'wrong rate', 'commands', 'cloud', 'unchanged words', 'silence', 'steady', 'click', 'keys', 'weak variation']) {
    const rate = mode === 'wrong rate' ? 48000 : 16000;
    const gate = createEndpoint({ sampleRate: rate });
    const progress = { recent: 16384, unavailable: undefined, malformed: NaN, negative: -4096,
      future: 49152, fractional: 1 };
    const through = Object.hasOwn(progress, mode) ? progress[mode] : 0;
    const step = pcm => gate.process(pcm, {
      recording: true, offline: mode !== 'cloud', endDelay: 1024, captureThrough: through,
      wordsHeard: mode === 'unchanged words', dictationChars: mode === 'commands' ? null : mode === 'unchanged words' ? 9 : 0
    });
    step(samples(128, .09, rate));
    let at = 0;
    for (let i = 1; i <= 52; i++) {
      const pcm = samples(64, mode === 'silence' ? 0 : .003, rate);
      if (mode === 'click' || mode === 'keys') {
        if (i === 4 || (mode === 'keys' && i % 4 === 0)) pcm.fill(.015, 0, 128);
      } else if (mode === 'steady') pcm.fill(.009);
      else if (mode !== 'silence') pcm.fill(mode === 'weak variation' ? .0045 : .009, 0, pcm.length / 2);
      if (step(pcm).stop) { at = i * 64; break; }
    }
    assert.equal(at, mode === 'stalled' ? 1024 + 2048 : 1024, mode);
  }
});

test('a long fallback packet can contain the first two quiet syllables', () => {
  const gate = createEndpoint({ sampleRate: 16000 });
  const step = (pcm, through) => gate.process(pcm, {
    recording: true, offline: true, endDelay: 700, dictationChars: 0, captureThrough: through
  });
  step(samples(256, .09), 0);
  const syllables = samples(256, .003);
  for (let i = 0; i < 4096; i += 1024) syllables.fill(.009, i, i + 512);
  step(syllables, 0);
  step(syllables, 0);
  assert.equal(step(samples(256, .003), 8192).stop, false);
  assert.equal(step(samples(512, .003), 16384).stop, true);
});

test('fallback dictation remembers a backlog at the last loud packet as the first replies arrive', () => {
  for (const mode of ['empty', 'partial', 'fully caught up', 'never delayed', 'untracked', 'steady', 'reset']) {
    const gate = createEndpoint({ sampleRate: 16000 });
    const step = (pcm, captureThrough, dictationChars = 0) => gate.process(pcm, {
      recording: true, offline: true, endDelay: 700, captureThrough, dictationChars, wordsHeard: dictationChars > 0
    });
    const loud = samples(256, .09), quiet = samples(256, .003);
    const fading = quiet.slice();
    for (let i = 0; i < fading.length; i += 1024) fading.fill(.009, i, i + 512);
    if (mode === 'reset') {
      for (let i = 0; i < 4; i++) step(loud, 0);
      gate.reset();
    }
    for (let i = 1; i <= 4; i++) {
      const through = mode === 'untracked' ? undefined : mode === 'never delayed' || mode === 'reset' ? i * 4096 : 0;
      step(loud, through);
    }
    const elapsed = 4;
    const lag = mode === 'fully caught up' ? 0 : 2;
    let result;
    for (let i = 1; i <= 3; i++) {
      // Two groups of quiet variation end before the third 256 ms packet.
      const pcm = i === 3 || mode === 'steady' ? quiet : fading;
      result = step(pcm, (elapsed + i - lag) * 4096, mode === 'partial' ? i * 4 : 0);
    }
    const supported = mode === 'empty' || mode === 'partial';
    assert.equal(result.stop, !supported, mode);
    if (supported) assert.equal(step(samples(768), (elapsed + 7) * 4096, 14).stop, true);
  }
});

test('empty replies cannot erase time already earned while the first word was delayed', () => {
  for (const resumes of [true, false]) {
    const gate = createEndpoint({ sampleRate: 16000 });
    const step = (pcm, captureThrough, count = 0) => gate.process(pcm, {
      recording: true, offline: true, endDelay: 900, wordsHeard: !!count, dictationChars: count, captureThrough
    });
    step(samples(384, .09), 0);
    const quiet = samples(64, .003);
    quiet.fill(.009, 0, 512);
    let stopped = 0;
    for (let ms = 64; ms <= 3200; ms += 64) {
      // The lag falls from 832 to 640 ms before the first nonempty reply.
      const through = ms <= 960 ? 8192 : ms === 1024 ? 12288 : Math.floor((ms + 128) / 256) * 4096;
      const words = resumes && ms >= 1408 ? 5 + Math.floor((ms - 1408) / 384) * 4 : 0;
      if (step(quiet, through, words).stop) { stopped = ms; break; }
    }
    if (resumes) {
      assert.equal(stopped, 0);
      assert.equal(step(samples(1024), 14 * 4096, 26).stop, true);
      continue;
    }
    // At 1,024 ms the lag is still two blocks. The next empty reply
    // catches up. From here the existing margin can no longer grow.
    assert.ok(stopped > 1408 && stopped <= 1024 + 900 + 64, 'caught up without words');
    gate.reset();
    step(samples(384, .09), 0);
    assert.equal(step(samples(900), 0).stop, true);
  }
});

test('a stalled dictation partial cannot keep extending the silence window', () => {
  const endpoint = createEndpoint({ sampleRate: 16000 });
  const step = (pcm, dictationChars) => endpoint.process(pcm, { recording: true, offline: true,
    wordsHeard: true, dictationChars, endDelay: 640 });
  step(samples(128, .09), 5);
  const varying = samples(64, .001);
  varying.fill(.009, 0, 512);
  let stopped = 0;
  for (let t = 64; t <= 3200; t += 64) {
    if (step(varying, t >= 512 ? 10 : 5).stop) { stopped = t; break; }
  }
  assert.ok(stopped > 640 && stopped <= 512 + 384 + 640);
});

test('cloud input, idle samples, constant hum, weak transients and missing words cannot activate soft speech', () => {
  for (const scenario of ['cloud', 'idle', 'hum', 'click', 'silence', 'no words', 'reset']) {
    const gate = createEndpoint({ sampleRate: 16000 });
    const step = (value, recording = true) => gate.process(samples(64, value), {
      recording, offline: scenario !== 'cloud', wordsHeard: scenario !== 'no words'
    });
    step(scenario === 'hum' ? .006 : 0);
    for (let i = 0; i < 6; i++) {
      const value = scenario === 'silence' || (scenario === 'click' && i !== 3) ? 0 : .006;
      step(value, scenario !== 'idle');
    }
    if (scenario === 'reset') gate.reset();
    let result;
    for (let i = 0; i < 65; i++) result = step(scenario === 'hum' ? .006 : 0);
    assert.equal(result.speech, false, scenario);
    assert.equal(result.cancel, true, scenario);
    assert.equal(gate.needsReview, false, scenario);
  }
});

test('pre-roll is bounded, copied, and only returns audio after a known wake boundary once consumed', () => {
  const ring = createPreRoll(16000, 750), first = samples(500, .1);
  ring.push(first, 8000); first.fill(0);
  ring.push(samples(500, .2), 16000);
  const tail = ring.after(12000);
  assert.equal(tail.reduce((sum, chunk) => sum + chunk.length, 0), 4000);
  assert.ok(tail[0][0] > .19);
  assert.equal(ring.after(0).reduce((sum, chunk) => sum + chunk.length, 0), 12000);
  assert.deepEqual(ring.after(null), []);
  ring.clear(); assert.deepEqual(ring.after(0), []);
});

test('pre-roll preserves exact chronology through wraparound, oversized packets and partial wake boundaries', () => {
  const ring = createPreRoll(16000, 25), capacity = 400;
  let captured = [], end = 0, seed = 23;
  for (let packet = 0; packet < 250; packet++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const length = seed % 700 + 1, chunk = Float32Array.from({ length }, (_, index) => end + index);
    end += length;
    captured = captured.concat([...chunk]).slice(-capacity);
    ring.push(chunk, end);
    chunk.fill(-1);
    for (const frame of [0, end - capacity, end - 237, end - 1, end, end + 1]) {
      const actual = ring.after(frame).flatMap(samples => [...samples]);
      const expected = frame >= end ? [] : captured.slice(Math.max(0, frame - (end - captured.length)));
      assert.deepEqual(actual, expected, `packet ${packet}, boundary ${frame}`);
    }
    const copy = ring.after(0); copy[0]?.fill(-2);
    assert.deepEqual(ring.after(0).flatMap(samples => [...samples]), captured);
    assert.equal(ring.endFrame, end);
  }
});

test('pre-roll clears discontinuous audio and supports an explicitly disabled buffer', () => {
  const ring = createPreRoll(16000, 25);
  ring.push(new Float32Array(100).fill(1), 100);
  ring.push(new Float32Array(100).fill(2), 250);
  assert.deepEqual(ring.after(0).flatMap(samples => [...samples]), Array(100).fill(2));
  ring.clear();
  ring.push(new Float32Array(50).fill(3), 300);
  assert.deepEqual(ring.after(0).flatMap(samples => [...samples]), Array(50).fill(3));
  for (const boundary of [undefined, null, NaN, Infinity]) assert.deepEqual(ring.after(boundary), []);
  const disabled = createPreRoll(16000, 0);
  disabled.push(new Float32Array(200).fill(1), 200);
  assert.deepEqual(disabled.after(0), []); assert.equal(disabled.endFrame, 200);
});

test('worker backlog retains only the waiting tail, samples it in bounded batches, and shrinks back on catch-up', () => {
  const ring = createPreRoll(16000, 750, 4000);
  const feed = (start, count, waiting) => {
    ring.push(Float32Array.from({ length: count }, (_, i) => start + i), start + count, waiting);
  };
  feed(0, 16000);
  assert.equal(ring.startFrame, 4000);
  feed(16000, 40000, 16000);
  assert.equal(ring.startFrame, 16000);
  assert.equal(ring.next(15999, 1024), null);
  assert.equal(ring.next(56000, 1024), null);
  assert.deepEqual([...ring.next(16000, 3)], [16000, 16001, 16002]);
  feed(56000, 16000, 24000);
  assert.equal(ring.startFrame, 24000);
  assert.deepEqual([...ring.next(63999, 3)], [63999, 64000, 64001]);
  assert.deepEqual([...ring.next(71998, 1024)], [71998, 71999]);
  assert.deepEqual(ring.after(63999).flatMap(a => [...a]), Array.from({ length: 8001 }, (_, i) => 63999 + i));
  feed(72000, 32000, 24000);
  assert.equal(ring.startFrame, 40000);
  assert.equal(ring.next(24000, 1024), null);
  feed(104000, 1024);
  assert.equal(ring.startFrame, 105024 - 12000);
  assert.equal(ring.next(40000, 1024), null);
  ring.clear();
  assert.equal(ring.next(105000, 20), null);
});

test('only an explicit pending read sees earlier context in the same bounded wake ring', () => {
  const ring = createPreRoll(16000, 750, 4000);
  const put = (from, n, waiting, context) => ring.push(
    Float32Array.from({ length: n }, (_, i) => from + i), from + n, waiting, context);
  put(0, 16000);
  put(16000, 41000, 16000, true);
  assert.equal(ring.startFrame, 16000);
  assert.equal(ring.contextStartFrame, 4000);
  assert.equal(ring.next(4000, 1), null);
  assert.equal(ring.after(4000)[0][0], 16000);
  assert.deepEqual([...ring.next(4000, 2, true)], [4000, 4001]);
  assert.deepEqual(ring.after(15998, true).map(p => [p.length, p[0]]), [[2, 15998], [41000, 16000]]);
  put(57000, 16000, 16000, true);
  assert.equal(ring.contextStartFrame, 9000);
  assert.deepEqual(ring.after(8999, true), []);
  assert.equal(ring.next(8999, 1, true), null);
  assert.equal(ring.next(9000, 1, true)[0], 9000);
  put(73000, 1024, 16000);
  assert.equal(ring.contextStartFrame, ring.startFrame);
  assert.equal(ring.next(9000, 1, true), null);
  put(74024, 1024, 16000, true);
  assert.equal(ring.next(9000, 1, true), null, 'retired context cannot return');
  put(76000, 1024, 16000, true);
  assert.equal(ring.contextStartFrame, 76000);
  ring.clear();
  assert.deepEqual(ring.after(76000, true), []);
  assert.equal(ring.contextStartFrame, ring.endFrame);
});

test('whole worklet packets need no temporary views on the four-second wake ring', () => {
  let views = 0;
  class Packet extends Float32Array {
    subarray(...args) { views++; return super.subarray(...args); }
  }
  const packet = new Packet(1024);
  const ring = createPreRoll(16000, 750, 4000);
  for (let i = 1; i <= 1000; i++) {
    ring.push(packet.fill(i), i * packet.length);
    if (i === 62) assert.equal(views, 0);
  }
  // Eight packets straddle a boundary. Eight others end exactly at it.
  assert.ok(views <= 16);
  packet.fill(-1);
  const tail = ring.next(1024000 - 2048, 2048);
  ring.clear();
  assert.ok(tail.slice(0, 1024).every(x => x === 999));
  assert.ok(tail.slice(1024).every(x => x === 1000));
});

test('fan analysis reuses one scratch buffer and erases raw audio after each packet', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const buffers = [];
  class Scratch extends Float32Array {
    constructor(...args) { super(...args); buffers.push(this); }
  }
  const context = vm.createContext({ Float32Array: Scratch });
  vm.runInContext(fs.readFileSync(require.resolve('../../shared/voice-endpoint'), 'utf8'), context);
  const gate = context.OlangaVoiceEndpoint.createWakeGate(16000);
  const audio = motorNoise(160 * 1024);
  let resting = 0;
  for (let i = 0; i < audio.length; i += 1024) {
    if (gate.inspect(audio.subarray(i, i + 1024), i + 1024) < 0) resting++;
    assert.ok(buffers[0].every(x => x === 0));
  }
  assert.ok(resting > 0);
  assert.equal(buffers.length, 1);
  assert.equal(buffers[0].length, 256);
});

test('steady wake pre-roll reuses one sample allocation until audio is requested', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  let allocations = 0, allocatedSamples = 0; const buffers = [];
  class CountedFloat32Array extends Float32Array {
    constructor(...args) { super(...args); if (!(args[0] instanceof ArrayBuffer)) { allocations++; allocatedSamples += this.length; buffers.push(this); } }
  }
  const context = vm.createContext({ Float32Array: CountedFloat32Array });
  vm.runInContext(fs.readFileSync(require.resolve('../../shared/voice-endpoint'), 'utf8'), context);
  const ring = context.OlangaVoiceEndpoint.createPreRoll(16000), packet = new Float32Array(1024).fill(.25);
  for (let index = 0; index < 1000; index++) ring.push(packet, (index + 1) * packet.length);
  assert.equal(allocations, 1); assert.equal(allocatedSamples, 12000);
  const returned = ring.after(1024000 - 5000);
  assert.equal(allocations, 1 + returned.length); assert.equal(allocatedSamples, 17000);
  ring.clear();
  assert.ok(buffers[0].every(sample => sample === 0), 'Mute/flush clears retained raw audio without waiting for GC');
  assert.ok(buffers[1].every(sample => sample === .25), 'Clearing pre-roll does not corrupt audio already handed to a recording');
});

test('pre-roll keeps capture packet boundaries so wake-tail endpoint decisions remain unchanged', () => {
  const ring = createPreRoll(16000), first = new Float32Array(1024).fill(.1), quiet = new Float32Array(1024);
  ring.push(first, 1024); ring.push(quiet, 2048); ring.push(quiet, 3072);
  const tail = ring.after(0);
  assert.deepEqual(tail.map(chunk => chunk.length), [1024, 1024, 1024]);
  const actual = createEndpoint({ sampleRate: 16000 }), expected = createEndpoint({ sampleRate: 16000 });
  assert.deepEqual(tail.map(chunk => actual.process(chunk, { recording: true })), [first, quiet, quiet].map(chunk => expected.process(chunk, { recording: true })));
  assert.deepEqual(ring.after(1700).map(chunk => chunk.length), [348, 1024]);
});
