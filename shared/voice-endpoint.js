/* Sample-clock endpointing shared by the capture paths and deterministic tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OlangaVoiceEndpoint = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // A loud fan can exceed the normal speech threshold all day. Compare
  // energy and high frequencies with the room before the greeting. Keep
  // running averages and their durations, never microphone audio.
  function createRoomProfile(sampleRate) {
    const settle = 1600;
    let power = 0, detail = 0, away = 0;
    let hissEdge = 0;
    let nextPower = 0, nextDetail = 0, stable = 0;
    function reset() {
      power = detail = away = nextPower = nextDetail = stable = hissEdge = 0;
    }
    function similar(mean, edge, reference, high) {
      return Math.abs(mean - reference) < .28 * reference && Math.abs(edge - high) < .28 * high;
    }

    // Return zero for a mismatch, otherwise the power corrected for a
    // small change in fan speed. Only the idle path updates this profile.
    function measure(samples, mean, learning, first = false) {
      if (!learning) hissEdge = 0;
      if (!power && !stable && mean <= .014 ** 2) return 0;
      // A timed wake can end inside a packet. Compare that first
      // fragment with an established room, never use it to learn one.
      const fragment = first && samples.length >= 256 && samples.length < 4096;
      if (sampleRate !== 16000 || (!fragment && samples.length !== 1024 && samples.length !== 4096)) {
        if (learning) reset();
        return 0;
      }
      let edge = 0, peak = 0, last = samples[0];
      let steady = mean > .014 ** 2 && mean < .056 ** 2;
      // Reject tones, impulses and varying speech in 16 ms windows.
      for (let i = 0; steady && i < samples.length;) {
        let sum = 0;
        // Fold a short trailing slice into the preceding 16 ms window.
        const count = samples.length - i < 384 ? samples.length - i : 256;
        const end = i + count;
        for (; i < end; i++) {
          const value = samples[i], delta = value - last;
          last = value;
          edge += delta * delta;
          sum += value * value;
          peak = Math.max(peak, value * value);
        }
        steady = sum >= .4 * count * mean && sum <= 1.85 * count * mean;
      }
      edge /= samples.length;
      steady = steady && peak >= 3 * mean && peak <= 28 * mean && edge >= .09 * mean && edge <= 2.4 * mean;
      const same = steady && similar(mean, edge, power, detail);
      if (!learning) {
        if (!steady) return 0;
        // A fan can speed up a little. Only credit a louder room when
        // both the power and the upper frequencies rose together.
        const level = mean / power, change = edge / detail;
        if (!same && (level > 1.65 || level < .58 || change > 1.65 || change < .58 ||
            Math.abs(level - change) > .35)) {
          // A steady hiss can replace the low fan sound during a greeting.
          // Reuse the window checks above. Never train the room on a turn.
          if (!first && detail < power && level >= .7 && level <= 1.7 &&
              edge >= 1.75 * mean && edge <= 2.25 * mean) hissEdge = edge;
          return 0;
        }
        return mean / Math.min(1.49, Math.max(1, change));
      }

      const ms = samples.length / 16;
      if (same) {
        away = stable = 0;
        power += (mean - power) * (ms / settle);
        detail += (edge - detail) * (ms / settle);
      } else {
        // A greeting can interrupt a familiar background for three seconds.
        // During that time a different steady fan can qualify in parallel.
        if (power && (away += ms) > 3000) power = detail = away = 0;
        if (!steady) { stable = 0; return 0; }
        if (!similar(mean, edge, nextPower, nextDetail)) stable = 0;
        stable = Math.min(settle, stable + ms);
        nextPower += (mean - nextPower) * (ms / stable);
        nextDetail += (edge - nextDetail) * (ms / stable);
        if (!power && stable >= settle) {
          power = nextPower;
          detail = nextDetail;
          away = stable = 0;
        }
      }
      return 0;
    }
    return {
      measure, reset, get power() { return power; }, get hissEdge() { return hissEdge; },
      snapshot() { return { power, detail }; }
    };
  }

  function createEndpoint({ sampleRate, threshold = 0.06 } = {}) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw new Error('Invalid capture rate');
    const block = Math.ceil(sampleRate * 0.016);
    const background = createRoomProfile(sampleRate);
    let matched, residual, lastHigh, clearSpeech, changes, reviewRoom, faintPhrase;
    let hissTime, hissPower, hissBlock, hissHold;
    let noise = 0.004, elapsed, quiet, voiced, speech;
    let softFloor, softVoiced, softQuiet, recovered;
    let bufferedEnd, softOpeningUntil;
    // In dictation a normal opening can be followed by many much softer
    // words. Track the levels of 16 ms windows only in that quiet tail.
    // Keep a few numbers, never an extra audio buffer.
    let delayedOpening;
    let windows, highest, high2, high3, lowest, low2, pulse, contrast, covered, pendingTail, longest, advanced;
    function resetTail(chars = 0) {
      windows = highest = high2 = high3 = pulse = covered = pendingTail = advanced = 0;
      lowest = low2 = Infinity;
      contrast = delayedOpening = false;
      longest = chars;
    }
    function inspectTail(power, at) {
      if (power > highest) { high3 = high2; high2 = highest; highest = power; }
      else if (power > high2) { high3 = high2; high2 = power; }
      else if (power > high3) high3 = power;
      if (power < lowest) { low2 = lowest; lowest = power; }
      else if (power < low2) low2 = power;
      if (++windows < 10) return;
      // Compare the third loudest window to the second quietest. A click
      // or one quiet gap alone cannot qualify. Require two varying groups
      // in 800 ms and discount the final 32 ms of the group.
      if (high3 > Math.max(.0023 ** 2, low2 * 1.9)) {
        if (at >= 320 && pulse && at - pulse <= 800) covered = at - 32;
        if (high3 > Math.max(.004 ** 2, low2 * 3)) contrast = true;
        pulse = at;
      }
      windows = highest = high2 = high3 = 0;
      lowest = low2 = Infinity;
    }
    function reset({ keepBackground = false, bufferedSamples = 0 } = {}) {
      if (!keepBackground) background.reset();
      matched = residual = lastHigh = changes = 0;
      hissPower = hissBlock = hissTime = hissHold = 0;
      clearSpeech = reviewRoom = faintPhrase = false;
      resetTail();
      elapsed = quiet = voiced = softVoiced = softQuiet = 0;
      speech = recovered = false;
      softFloor = null;
      bufferedEnd = sampleRate === 16000 && Number.isSafeInteger(bufferedSamples) &&
        bufferedSamples > 0 && bufferedSamples <= 4 * sampleRate ? bufferedSamples / 16 : 0;
      softOpeningUntil = 0;
    }
    reset();
    // Inspect low-level speech in small windows even on the legacy path,
    // which delivers 256 ms packets. Rise slowly with steady room noise and
    // fall quickly in the short gaps between syllables.
    function inspectQuietWindow(energy, length) {
      const level = Math.sqrt(energy / length);
      const ms = length * 1000 / sampleRate;
      if (softFloor === null || level < softFloor) softFloor = level;
      else softFloor += (level - softFloor) * (ms / 2000);
      if (level > Math.max(0.002, softFloor * 2.5)) {
        softVoiced += ms;
        softQuiet = 0;
      } else softQuiet += ms;
    }
    function process(samples, { recording = false, learnBackground = true, endDelay = 1500, waitMs = 4000,
      offline = false, wordsHeard = false, dictationChars = null, decodedSamples, captureThrough,
      consistentWords = false } = {}) {
      let energy = 0;
      const first = elapsed === 0;
      const watchSoft = recording && offline && (!speech || recovered);
      // The fallback recorder delivers 256 ms at once. Its first quiet
      // packet can already contain several syllables. Inspect it in this
      // pass too. A loud packet resets the measurements below.
      const tailing = recording && offline && dictationChars !== null && speech && !recovered &&
        (quiet > 0 || ((dictationChars === 0 || delayedOpening) && sampleRate === 16000 && samples.length === 4096));
      const stride = watchSoft || tailing ? block : samples.length;
      for (let start = 0; start < samples.length; start += stride) {
        const end = Math.min(start + stride, samples.length);
        let sum = 0;
        for (let i = start; i < end; i++) {
          const value = Number.isFinite(samples[i]) ? samples[i] : 0;
          sum += value * value;
        }
        // A few samples left by a timed greeting can sit on a zero
        // crossing. They cannot establish the level of a quiet microphone.
        if (watchSoft && (!first || end - start >= block / 2)) inspectQuietWindow(sum, end - start);
        else if (tailing && end - start === block) inspectTail(sum / block, quiet + end * 1000 / sampleRate);
        energy += sum;
      }
      const rms = samples.length ? Math.sqrt(energy / samples.length) : 0;
      // Never let a loud environment raise the original speech threshold: that
      // could turn a quiet voice into silence. Learn only probable background.
      const limit = Math.min(threshold, Math.max(0.018, noise * 3));
      const high = rms > limit;
      if (!high && !speech) noise = noise * 0.99 + rms * 0.01;
      if (!recording) {
        if (learnBackground) background.measure(samples, rms * rms, true);
        else background.reset();
        return { rms, active: high, speech: false, stop: false, cancel: false };
      }
      const ms = samples.length * 1000 / sampleRate;
      elapsed += ms;
      const room = offline ? background.power : 0;
      const matchedPower = room && background.measure(samples, rms * rms, false, first);
      const active = high && !matchedPower;
      if (room) {
        if (high) lastHigh = elapsed;
        if (matchedPower) {
          matched += ms;
          residual += (matchedPower - residual) * (ms / Math.min(matched, 768));
        } else matched = residual = 0;
      }
      if (active) {
        voiced += ms;
        quiet = 0;
        // A single small departure from the usual fan level can be a gust.
        // A clear word still starts the turn on its first packet.
        if (room && rms * rms >= 1.9 * room) clearSpeech = true;
        changes++;
        if (voiced >= 60 && (!room || clearSpeech || changes >= 2)) speech = true;
      } else {
        changes = 0;
        quiet += ms;
      }
      // Even one soft word matters when the local decoder heard it.
      // It may have arrived a few packets after the brief change in sound.
      if (!speech && room && voiced >= 60 && wordsHeard) speech = reviewRoom = true;
      // A quiet headset can fall below the normal threshold even when Vosk
      // has decoded the words. Require a rise over the recording's floor in
      // multiple windows and a local transcript. A soft turn must be reviewed.
      const softRise = watchSoft && !speech && softVoiced >= 120;
      if (softRise && wordsHeard) speech = recovered = true;
      if (recovered) quiet = active ? 0 : softQuiet;
      let silence = quiet;
      let timedOut = elapsed >= waitMs;
      if (offline && dictationChars !== null) {
        const waitingForWords = !room && !wordsHeard && dictationChars === 0 && sampleRate === 16000 &&
          Number.isSafeInteger(captureThrough) && captureThrough >= 0 && captureThrough % 4096 === 0 &&
          captureThrough <= elapsed * 16;
        // A late wake can replay nearly four seconds before decoding starts.
        // Only arm at the exact end of a buffered rise back to quiet. Give
        // the decoder its first three blocks of live time to supply words.
        // Empty replies never move this deadline or count as speech.
        if (elapsed === bufferedEnd && softRise && !room && !wordsHeard && dictationChars === 0 &&
            softQuiet >= 64 && rms <= .002) softOpeningUntil = elapsed + 768;
        if (timedOut && waitingForWords && elapsed < softOpeningUntil && elapsed - captureThrough / 16 >= 768) {
          timedOut = false;
        }
        if (active) {
          resetTail(dictationChars);
          // The decoder can catch up by one block before the first quiet
          // fallback packet. Remember its lag without crediting any silence.
          delayedOpening = samples.length === 4096 && waitingForWords && elapsed - captureThrough / 16 >= 768;
        } else {
          // Require the transcript to advance after the voice softened.
          // Fluctuating noise or a repeated partial cannot hold the mic
          // open. Credit at most 384 ms past the latest new wording.
          if (wordsHeard && dictationChars > longest) {
            longest = dictationChars;
            // A busy worker can report earlier speech after the room has
            // already fallen quiet. Count the block it actually decoded.
            const through = Number.isSafeInteger(decodedSamples) ? decodedSamples * 1000 / sampleRate : 0;
            const lag = room && matched && through > 0 && through <= elapsed
              ? elapsed - through : 0;
            const progress = Math.max(0, quiet - lag);
            // Several decoder replies can arrive between two microphone
            // packets. The transcript tracks extensions across distinct
            // 256 ms blocks even when we see only the last revision here.
            const growing = advanced > 0 && progress - advanced >= 256;
            const phrase = consistentWords && through >= 3 * 256;
            if (!speech && room && matched >= 512 && through > 0 && through <= elapsed && dictationChars >= 8 &&
                (phrase || (growing && residual > room * 1.08))) {
              speech = reviewRoom = faintPhrase = true;
            }
            advanced = progress;
          }
          if (tailing && advanced >= 112) {
            silence -= Math.min(covered, advanced + 384);
          } else if (tailing && !longest && waitingForWords) {
            // Count all completed blocks, including empty results. Open a
            // margin for fading speech at three blocks of lag. One reply can
            // take that back to two. Keep the time already earned when the
            // decoder catches up, without restarting the clock on each reply.
            const lag = elapsed - captureThrough / 16;
            const continuing = pendingTail || (delayedOpening && quiet === ms);
            if (lag >= (continuing ? 512 : 768)) pendingTail = Math.min(quiet, 2048);
            if (contrast) silence -= Math.min(covered, pendingTail);
          }
        }
      }
      const delay = Math.max(600, Number.isFinite(endDelay) ? endDelay : 1500);
      let stop = speech && elapsed >= 500 && silence >= delay;
      if (stop && room) {
        // A quiet dictation can keep advancing over the same fan. Leave
        // time for two more decoder blocks after the last new wording.
        if (advanced && quiet - advanced < (faintPhrase ? delay : 560)) stop = false;
        else if (elapsed - lastHigh < delay) {
          // A background-assisted stop needs an uninterrupted match and
          // little excess energy at the end of the pause. Require review.
          const extra = clearSpeech ? 0 : 400;
          stop = matched >= Math.max(1200, delay + extra) && residual <= room * 1.075;
          if (stop) reviewRoom = true;
        }
      }
      // Only reviewed local dictation can finish over a changed background.
      // A level step, a transient or a slow drift breaks the run. Require
      // three more decoded blocks past the latest word or correction.
      const hissEdge = room && dictationChars !== null && clearSpeech && speech && background.hissEdge;
      if (hissEdge) {
        const hiss = rms * rms;
        // A single worklet packet can spike even in stationary air noise.
        // Only give it that margin if the high frequencies rose as well.
        const surge = hissTime >= 512 && ms === 64 && hissEdge >= 1.95 * hiss && hiss > 1.2 * hissPower;
        if (hissTime && Math.abs(hiss - hissPower) > (surge ? .28 : .2) * hissPower) hissTime = 0;
        if (!hissTime) hissBlock = hissHold = 0;
        // A quiet vowel can raise the level without a corresponding rise
        // in high frequencies. Give the decoder another block past it.
        if (hissTime && (surge || (hiss > 1.055 * hissPower && hissEdge < 1.88 * hiss))) {
          hissHold = elapsed + 256;
        }
        hissTime += ms;
        hissPower += (hiss - hissPower) * (ms / hissTime);
        hissBlock += hiss * ms;
        if (hissTime % 512 === 0) {
          if (Math.abs(hissBlock / 512 - hissPower) > .055 * hissPower) hissTime = 0;
          hissBlock = 0;
        }
        const minimum = dictationChars >= 8 ? 2304 : 3072;
        const pending = hissTime % 512;
        if (hissTime >= Math.max(minimum, delay + 512) && wordsHeard && dictationChars > 0 &&
            (!pending || Math.abs(hissBlock / pending - hissPower) <= .055 * hissPower) &&
            Number.isSafeInteger(decodedSamples) && decodedSamples > 0 && decodedSamples % 4096 === 0 &&
            Number.isSafeInteger(captureThrough) && captureThrough % 4096 === 0 &&
            captureThrough >= decodedSamples + 3 * 4096 && captureThrough <= elapsed * 16 &&
            elapsed * 16 - captureThrough <= 8192 && captureThrough >= hissHold * 16) {
          stop = reviewRoom = true;
        }
      } else if (hissTime) hissTime = 0;
      const roomTail = stop && reviewRoom && matched >= 1200 ? background.snapshot() : null;
      return { rms, active, speech, stop, roomTail, cancel: !speech && timedOut };
    }
    return {
      process, reset,
      get needsReview() { return recovered || reviewRoom; },
      get idleRoom() { return background.power ? background.snapshot() : null; }
    };
  }

  // A quiet motor produces a repeating low note underneath air noise. Its
  // individual peaks can vary even while its spectrum stays stable. Track
  // the shape of the autocorrelation only on normal 64 ms worklet packets.
  function createFanDetector() {
    const reduced = new Float32Array(256);
    const profile = new Float64Array(16);
    const current = new Float64Array(16);
    let packets = 0, level = 0, detail = 0, lastChange = 0, drift = 0;
    function reset() {
      if (packets) profile.fill(0);
      packets = level = detail = lastChange = drift = 0;
    }
    function matches(samples, mean, edge, peak, largest) {
      // Exclude tones, loud sound, transients, sustained silence and hiss.
      if (samples.length !== 1024 || mean < 0.00225 ** 2 || mean > 0.0043 ** 2 ||
          edge < 0.13 * mean || edge > 0.52 * mean || peak < 4 * mean ||
          peak > 19 * mean || largest > 1.55 * mean) {
        reset();
        return false;
      }
      // Average to 4 kHz. Compare lags from 0.5 to 8 ms independently of
      // signal level. Reuse the scratch space and erase the audio immediately.
      for (let i = 0, j = 0; i < reduced.length; i++, j += 4) {
        reduced[i] = (samples[j] + samples[j + 1] + samples[j + 2] + samples[j + 3]) * 0.25;
      }
      let dot = 0, power = 0, reference = 0;
      for (let k = 0; k < profile.length; k++) {
        const lag = (k + 1) * 2;
        let sum = 0;
        for (let i = lag; i < reduced.length; i++) sum += reduced[i] * reduced[i - lag];
        const value = sum / ((reduced.length - lag) * mean);
        current[k] = value;
        dot += value * profile[k];
        power += value * value;
        reference += profile[k] * profile[k];
      }
      reduced.fill(0);
      if (power < 0.18 ** 2 * profile.length || power > 0.53 ** 2 * profile.length) {
        reset();
        return false;
      }
      // Reject a sharp change immediately. Accumulate smaller departures
      // so a quiet voice under a fan does not become the new floor.
      const change = packets ? 1 - dot / Math.sqrt(power * reference) : 0;
      if (packets >= 3) drift = Math.max(0, 0.7 * drift + 0.96 - dot / reference);
      if (packets && (mean > 1.28 * level || mean < 0.73 * level || edge > 1.25 * detail ||
          edge < 0.75 * detail || largest > 1.55 * level || change > 0.018 ||
          change + lastChange > 0.024 || drift > 0.19)) {
        reset();
        return false;
      }
      lastChange = change;
      packets = Math.min(44, packets + 1);
      const weight = 1 / Math.min(40, packets);
      level += (mean - level) * weight;
      detail += (edge - detail) * weight;
      for (let k = 0; k < profile.length; k++) profile[k] += (current[k] - profile[k]) * weight;
      // Require 2.8 seconds of agreement. Positive correlation at 1.5 ms
      // and negative correlation at 4 ms select a low, persistent hum.
      return packets === 44 && level < 0.00365 ** 2 && profile[2] > 0.07 && profile[7] < -0.12 &&
        reference > 0.22 ** 2 * profile.length && reference < 0.38 ** 2 * profile.length;
    }
    return { matches, reset };
  }

  // A fan can sit just above the quiet gate all day. Learn its level only
  // on the 16 kHz wake path. Require 2.5 s of consistent broadband noise
  // before pausing the decoder. All limits below compare squared levels.
  function createSteadyFloor(sampleRate, noisePadding) {
    const fan = createFanDetector();
    // Seven worklet packets (448 ms) still fit in the 750 ms wake ring
    // alongside even a 256 ms fallback packet. No new audio is held back.
    const fanPadding = Math.ceil(sampleRate * 0.448);
    const block = Math.ceil(sampleRate * 0.016);
    const settle = Math.ceil(sampleRate * 2.5);
    let crest = 0, power = 0, detail = 0, baseline = 0, frames = 0;
    function reset() { fan.reset(); crest = power = detail = baseline = frames = 0; }
    function inspect(samples) {
      if (sampleRate !== 16000 || samples.length < block * 2 || samples.length > 4096 || samples.length % block) {
        reset();
        return 0;
      }
      // First differences track changes in high frequencies without an FFT.
      // Inspect 16 ms blocks so a short attack cannot hide in the average.
      let total = 0, high = 0, peak = 0, largest = 0;
      let last = samples[0];
      for (let start = 0; start < samples.length; start += block) {
        const end = start + block;
        let energy = 0;
        for (let i = start; i < end; i++) {
          const x = samples[i];
          if (!Number.isFinite(x) || Math.abs(x) > 0.027) { reset(); return 0; }
          const delta = x - last;
          last = x;
          energy += x * x;
          high += delta * delta;
          peak = Math.max(peak, x * x);
        }
        largest = Math.max(largest, energy / (end - start));
        total += energy;
      }
      const mean = total / samples.length, edge = high / samples.length;
      const stable = broadband(samples.length, mean, edge, peak, largest);
      if (fan.matches(samples, mean, edge, peak, largest)) return fanPadding;
      return stable ? noisePadding : 0;
    }
    function broadband(length, mean, edge, peak, largest) {
      // Reject loud input, hum, pure tones, spikes and uneven packets.
      if (mean < 0.00225 ** 2 || mean > 0.012 ** 2 || edge < 0.08 * mean || edge > 2.35 * mean ||
          peak < 2.35 * mean || peak > 8 * mean || largest > mean * 1.35) {
        frames = 0;
        return false;
      }
      // Check against both the recent average and the original level to
      // avoid following a slow rise in volume into speech.
      if (!frames || mean < power * 0.79 || mean > power * 1.21 ||
          edge < detail * 0.74 || edge > detail * 1.26 ||
          mean < baseline * 0.74 || mean > baseline * 1.26 ||
          peak > crest * 1.06 || peak < crest * 0.85 || peak > 7.6 * power || largest > 1.35 * power) {
        crest = peak; baseline = power = mean;
        detail = edge;
        frames = length;
        return false;
      }
      crest += (peak - crest) * 0.10;
      power += (mean - power) * 0.10;
      detail += (edge - detail) * 0.10;
      frames = Math.min(settle, frames + length);
      return frames >= settle;
    }
    return { inspect, reset };
  }

  // Suppress only a sustained, low and steady input while listening for the
  // wake phrase. A rise from the learned floor opens the gate even when it
  // is much quieter than the recording endpoint. Never gate a command.
  function createWakeGate(sampleRate) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw new Error('Invalid capture rate');
    const settle = Math.ceil(sampleRate * 1.5);
    // One wake-worker backlog batch (two normal 64 ms packets). Use the
    // same lead-in after digital silence and steady room tone so restarting
    // the decoder doesn't depend on the sound card's silence floor.
    const padding = Math.ceil(sampleRate * 0.128);
    // Allow a quiet consonant an extra packet of context over a fan.
    const noisePadding = 2 * padding;
    const stationary = createSteadyFloor(sampleRate, noisePadding);
    const quietBlock = 256; // 16 ms at 16 kHz
    let quiet = 0, floor = null, held = 0, previous = null, ambientPeak = 0;
    function reset() {
      stationary.reset();
      quiet = held = ambientPeak = 0;
      floor = previous = null;
    }
    // Return -1 to skip this packet, otherwise the number of contiguous
    // preceding samples to recover from the existing in-memory wake buffer.
    function inspect(samples, endFrame) {
      // A delayed wake worker drains two 64 ms worklet packets at once.
      // Classify them in order but keep one worker message and one boundary.
      if (sampleRate !== 16000 || samples.length !== 2048) return inspectPacket(samples, endFrame);
      const first = inspectPacket(samples.subarray(0, 1024), endFrame - 1024);
      const second = inspectPacket(samples.subarray(1024), endFrame);
      if (first < 0 && second < 0) return -1;
      // Sending either half sends both. Never count the first half twice or
      // replay the second half on the next wake after it was already sent.
      held = 0;
      return first < 0 ? Math.max(0, second - 1024) : first;
    }
    function inspectPacket(samples, endFrame) {
      if (previous !== endFrame - samples.length) reset();
      previous = endFrame;
      // A quiet microphone can still cross 0.005 dozens of times per second.
      // Distinguish its usual peaks from an isolated spike or short attack.
      const size = samples.length;
      const standardPacket = sampleRate === 16000 && (size === 1024 || size === 2048 || size === 4096);
      const limit = standardPacket ? 0.009 : 0.005;
      let sum = 0, peak = 0, blockStart = 0, loudest = 0;
      for (let i = 0; i < size; i++) {
        const x = samples[i];
        const amplitude = Math.abs(x);
        if (!Number.isFinite(x) || amplitude > limit) { sum = Infinity; break; }
        peak = Math.max(peak, amplitude);
        sum += x * x;
        if ((i + 1) % quietBlock === 0) {
          loudest = Math.max(loudest, sum - blockStart);
          blockStart = sum;
        }
      }
      const mean = sum / Math.max(1, size);
      const spike = peak > 0.005 && (peak * peak > 19.5 * mean ||
        (floor !== null && (peak > floor * 4.4 || peak > ambientPeak * 1.42 || loudest > quietBlock * floor * floor * 1.42)));
      const rms = spike ? Infinity : Math.sqrt(mean);
      if (rms > 0.00225) {
        const retain = stationary.inspect(samples);
        if (retain) {
          held = Math.min(retain, held + samples.length);
          return -1;
        }
      } else stationary.reset();
      // Reopen also when the fan stops. Never carry its withheld frames
      // across a change to the quieter gate.
      const riseLimit = standardPacket && floor >= 0.0011 ? 1.12 : 1.65;
      const rising = floor !== null && rms > Math.max(0.00006, floor * riseLimit);
      if (rms > 0.00225 || rising || (held > 0 && quiet === 0)) {
        const rewind = held;
        held = quiet = 0;
        floor = rms <= 0.00225 ? rms : null;
        ambientPeak = floor === null ? 0 : peak;
        return rewind;
      }
      ambientPeak = floor === null ? peak : ambientPeak * 0.9 + peak * 0.1;
      floor = floor === null ? rms : floor * 0.90 + rms * 0.10;
      // Give a noisier floor longer to settle. If a quiet input crosses
      // into this band, replay its pending tail now and only once.
      const noisy = standardPacket && ambientPeak > 0.0038;
      if (quiet < (noisy ? sampleRate * 2.5 : settle)) {
        const rewind = held;
        held = 0;
        quiet += size;
        return rewind;
      }
      held = Math.min(noisy ? noisePadding : padding, held + size);
      return -1;
    }
    return { inspect, reset, get quietFrames() { return quiet; } };
  }

  function createPreRoll(sampleRate, milliseconds = 750, maxPendingMs = 0) {
    const normal = Math.ceil(sampleRate * Math.min(1000, Math.max(0, milliseconds)) / 1000);
    const capacity = Math.max(normal, Math.ceil(sampleRate * Math.min(4000, Math.max(0, maxPendingMs)) / 1000));
    // Retain one fixed sample buffer. The wake listener runs all day; allocating
    // and trimming a copied chunk on every packet creates avoidable GC pressure.
    const buffer = new Float32Array(capacity);
    const packetEnds = [];
    let write = 0, count = 0, stored = 0, end = 0;
    function clear() { if (stored) buffer.fill(0); write = count = stored = 0; packetEnds.length = 0; }
    function push(samples, endFrame, pendingFrame = null, keepContext = false) {
      // Never join audio across a capture discontinuity. Normal packets are
      // contiguous, but recovery/flush boundaries may discard earlier samples.
      if (stored && endFrame - samples.length !== end) clear();
      end = endFrame;
      if (!capacity || !samples.length) return;
      const length = Math.min(samples.length, capacity), start = samples.length - length;
      const first = Math.min(length, capacity - write);
      // The usual packet fits intact. Only make temporary views for a
      // wraparound or when the input is larger than the ring.
      buffer.set(first === samples.length ? samples : samples.subarray(start, start + first), write);
      if (first < length) buffer.set(samples.subarray(start + first), 0);
      write = (write + length) % capacity;
      // The public tail still starts at the waiting packet. A delayed first
      // dictation reply can also need the preceding lookback. Keep it in
      // the same ring without exposing it to wake replay or ordinary reads.
      const extra = Number.isSafeInteger(pendingFrame) && pendingFrame > 0 ? endFrame - pendingFrame : 0;
      const available = Math.min(capacity, stored + length);
      count = Math.min(capacity, count + length, Math.max(normal, extra));
      stored = keepContext && extra > 0 ? Math.min(available, normal + extra) : count;
      if (stored < available) {
        const from = (write - available + capacity) % capacity;
        const discard = available - stored;
        buffer.fill(0, from, Math.min(capacity, from + discard));
        if (from + discard > capacity) buffer.fill(0, 0, from + discard - capacity);
      }
      packetEnds.push(endFrame);
      while (packetEnds.length && packetEnds[0] <= endFrame - stored) packetEnds.shift();
    }
    // A recording must own its samples after the ring is cleared or reused.
    function read(start, length) {
      if (start + length <= capacity) return buffer.slice(start, start + length);
      const samples = new Float32Array(length);
      const first = capacity - start;
      samples.set(buffer.subarray(start));
      samples.set(buffer.subarray(0, length - first), first);
      return samples;
    }
    // The worker consumes contiguous audio in bounded batches. A stale
    // boundary must never silently splice the end of a different utterance.
    function next(frame, maxLength, includeContext = false) {
      const size = includeContext ? stored : count;
      if (!size || !Number.isSafeInteger(frame) || frame < end - size || frame >= end ||
          !Number.isSafeInteger(maxLength) || maxLength < 1) return null;
      const length = Math.min(end - frame, maxLength);
      const start = (write - (end - frame) + capacity) % capacity;
      return read(start, length);
    }
    function after(frame, includeContext = false) {
      const size = includeContext ? stored : count;
      if (!size || !Number.isFinite(frame) || frame >= end || (includeContext && frame < end - size)) return [];
      const skip = Math.max(0, Math.trunc(frame - (end - size))), result = [];
      let from = end - size + skip, start = (write - size + skip + capacity) % capacity;
      // Preserve packet boundaries: recording startup feeds these chunks to
      // the RMS endpoint, where merging speech and silence changes decisions.
      for (const packetEnd of packetEnds) {
        const length = packetEnd - from;
        if (length <= 0) continue;
        result.push(read(start, length));
        from = packetEnd; start = (start + length) % capacity;
      }
      return result;
    }
    return { push, after, next, clear, get endFrame() { return end; },
      get startFrame() { return end - count; }, get contextStartFrame() { return end - stored; } };
  }
  return { createEndpoint, createWakeGate, createPreRoll };
});
