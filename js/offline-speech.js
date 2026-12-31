/* Optional local transcription with the already bundled vosk-browser 0.0.8.
   Load after voice.js. This module never selects a transcription mode or calls
   a provider; callers must explicitly opt into transcribe(). */
(function () {
  'use strict';
  const SAMPLE_RATE = 16000;
  const CHUNK_SAMPLES = 4096;
  const MAX_AUDIO_SECONDS = 60;
  const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
  const DEADLINE_MS = 90000;
  const REPLY_CHECK_MS = 1200;
  const REPLY_TIMEOUT_MS = 8000;
  const REPLY_GRACE_MS = 350;
  function numberWords(value) {
    const small = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
    const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
    if (value < 20) return small[value];
    if (value === 100) return 'one hundred';
    return tens[Math.floor(value / 10)] + (value % 10 ? ' ' + small[value % 10] : '');
  }

  function buildCommandGrammar() {
    // An optional recognizer vocabulary, never a transcript repair map. Vosk
    // may ignore words absent from the bundled acoustic model's lexicon; [unk]
    // must remain available rather than forcing every sound into an action.
    const phrases = new Set(['[unk]', 'and', 'then', 'and then', 'please', 'can you', 'could you', 'would you']);
    const apps = ['spotify', 'discord', 'chrome', 'google chrome', 'edge', 'microsoft edge', 'firefox', 'notepad', 'calculator',
      'word', 'excel', 'powerpoint', 'outlook', 'teams', 'slack', 'vs code', 'visual studio code', 'file explorer'];
    for (const verb of ['open', 'launch', 'start']) for (const app of apps) phrases.add(`${verb} ${app}`);
    for (const verb of ['pause', 'stop', 'resume', 'continue', 'play']) {
      phrases.add(verb);
      for (const target of ['the music', 'my music', 'the song', 'playback', 'spotify']) phrases.add(`${verb} ${target}`);
    }
    for (const phrase of ['next track', 'next song', 'skip', 'skip this song', 'previous track', 'previous song', 'volume up', 'volume down',
      'increase the volume', 'lower the volume', 'louder', 'quieter', 'restart spotify', 'reload spotify']) phrases.add(phrase);
    // Supply short word sequences for supported actions, follow-ups and
    // negation. Never insert personal task titles or contact names.
    const controls = [
      'do not', 'please do not', "don't", "don't do that", 'no', 'never mind', 'cancel', 'instead',
      'put them side by side', 'put it on the left', 'put it on the right', 'both windows', 'next to', 'arrange both windows',
      'swap them', 'swap their positions', 'switch sides', 'and put them', 'put chrome', 'put notepad',
      'and another for', 'and another one for', 'another timer for', 'a second timer for', 'followed by', 'called', 'named',
      'raise the volume by', 'lower the volume by', 'turn the volume down by', 'turn the volume up by', 'points',
      'play spotify at', 'percent volume', 'turn up the volume to', 'turn down the volume to', 'turn it down to', 'turn it up to',
      'no please', 'please never', 'do not try', 'do not use', 'do not open it', 'do not swap', 'do not put', 'if i', 'i was', 'not now', 'i said', 'would not',
      'what time is it', 'what is the date', 'what day is it', 'what is playing', 'what song is this',
      'what can you do', 'what can i say', 'give me my daily briefing', 'brief me', 'show my memories',
      'use the default browser', 'try the default browser instead', 'open that in my default browser',
      'what do you remember', 'what is the volume', 'check the volume', 'set the volume', 'percent',
      'turn it up', 'turn it down', 'play my liked songs',
      // The bundled model knows "un" and "mute" separately. Keep both
      // directions and the negative forms available for transcript review.
      'mute the volume', 'un mute the volume', 'please mute the volume', 'please un mute the volume',
      "don't mute the volume", "don't un mute the volume", 'do not mute the volume', 'do not un mute the volume',
      'turn the sound back on', 'turn the volume back on', 'do not turn the sound back on',
      'my microphone', 'the microphone', 'how do i',
      'actually make it', 'actually make that', 'change it to', 'move it to', 'the other side',
      'on the left', 'on the right', 'to the left', 'to the right', 'side by side', 'maximize it',
      'open the box score', 'show the box score', 'box score on espn', 'box scores on espn', 'the latest box score',
      'start a timer', 'set a timer', 'list timers', 'show my timers', 'pause the timer',
      'all my timers', 'active timers', 'running timers',
      'resume the timer', 'stop the timer', 'how much time is left', 'on my timer',
      'how long is left', 'how much time do i have left', 'is my timer still running',
      'add', 'to my timer', 'more minutes', 'take', 'off my timer', 'a minute', 'an hour',
      'show my tasks', 'list my tasks', 'my checklist', 'what is due', 'what is on my checklist',
      'my overdue tasks', 'next tasks', 'mark it done', 'check it off', 'reopen it',
      'today', 'tomorrow', 'this week', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'
    ];
    for (const phrase of controls) phrases.add(phrase);
    // Spoken positions refer to a recent checklist page. Keep titles out of the recognizer.
    for (const position of ['first', 'second', 'third', 'fourth', 'fifth']) {
      for (const item of ['one', 'task']) {
        const what = 'the ' + position + ' ' + item;
        phrases.add('mark ' + what + ' done');
        phrases.add('mark ' + what + ' complete');
        phrases.add('mark ' + what + ' incomplete');
        phrases.add('check ' + what + ' off');
        phrases.add('complete ' + what);
        phrases.add('reopen ' + what);
        phrases.add('move ' + what + ' to');
        phrases.add('make ' + what + ' due');
      }
    }
    for (const phrase of ['move that task to', 'the sixth', 'the seventh', 'the eighth', 'the ninth', 'the tenth',
      'do not mark', 'do not check', 'do not reopen', 'do not move', "don't check", "don't mark", "don't reopen",
      'if i say', 'i said do not', 'can i', 'how do i', 'what happens if', 'i was going to', 'would you explain']) {
      phrases.add(phrase);
    }
    for (const phrase of ['check the score', 'what is the score', 'what is the score of the', 'who is winning the',
      'when do they play next', 'what is the score now', 'open that box score', 'on e s p n in firefox', 'on e s p n in edge']) {
      phrases.add(phrase);
    }
    for (const team of window.OlangaNBA?.NBA_TEAMS || []) {
      const spokenName = team.name.toLowerCase().replace(/\b76ers$/, 'seventy sixers');
      const nickname = spokenName.split(' ').at(-1);
      phrases.add('how are the ' + nickname + ' doing');
      phrases.add('what is the ' + nickname + ' score');
      phrases.add('when do the ' + nickname + ' play next');
      phrases.add(spokenName + ' box score');
    }
    for (const browser of ['chrome', 'edge', 'firefox']) {
      phrases.add('use ' + browser + ' to open');
      phrases.add('on espn in ' + browser);
      phrases.add('in ' + browser);
      phrases.add('try ' + browser + ' instead');
      phrases.add('use ' + browser + ' instead');
      phrases.add('open it in ' + browser);
      phrases.add('open that in ' + browser);
    }
    for (const site of ['google docs', 'google sheets', 'google slides', 'google drive', 'google calendar', 'google maps', 'gmail', 'you tube', 'git hub', 'espn']) {
      phrases.add('open ' + site);
      phrases.add('and ' + site);
    }
    for (const label of ['focus', 'break', 'tea', 'work', 'study', 'kitchen']) {
      for (const verb of ['pause', 'resume', 'check']) phrases.add(verb + ' ' + label);
      phrases.add('minute ' + label + ' timer');
      phrases.add(label + ' timer');
      phrases.add('on my ' + label + ' timer');
    }
    for (const app of apps) {
      phrases.add(app + ' and');
      phrases.add('and ' + app);
      phrases.add('move ' + app);
      phrases.add('maximize ' + app);
    }
    for (const verb of ['set', 'raise', 'increase', 'lower', 'decrease', 'change', 'adjust']) {
      phrases.add('and ' + verb + ' the volume');
    }
    for (const browser of ['chrome', 'edge', 'firefox']) {
      phrases.add('open ' + browser + ' to');
      phrases.add('go to espn in ' + browser);
      for (const site of ['gmail', 'google docs', 'google calendar', 'you tube', 'google drive', 'git hub']) {
        phrases.add(site + ' in ' + browser);
      }
    }
    for (const phrase of ['on espn', 'box score on espn', 'box scores on espn', 'the box scores on espn',
      'game box score on espn', 'to open espn', 'go to espn', 'pull up the', 'and look up', 'and show me',
      'and find the', 'to find the', 'do not find',
      'search for the', 'bring up the', 'the last game', 'the live game', 'for their last game',
      'music at', 'my music at', 'spotify at', 'resume spotify at', 'play music at', 'play spotify at',
      'at ten percent', 'at twenty percent', 'at fifty percent', 'at seventy five percent']) phrases.add(phrase);
    for (let value = 0; value <= 100; value++) {
      const number = numberWords(value);
      phrases.add('at ' + number + ' percent');
      if (value % 5 === 0) phrases.add('play spotify at ' + number + ' percent');
      for (const verb of ['set', 'raise', 'increase', 'lower', 'decrease', 'change', 'adjust']) {
        phrases.add(`${verb} the volume to ${number} percent`);
        phrases.add(`${verb} volume to ${number}`);
      }
      if (value > 0) {
        for (const unit of ['seconds', 'minutes', ...(value <= 24 ? ['hours'] : [])]) {
          const duration = `${number} ${value === 1 ? unit.slice(0, -1) : unit}`;
          phrases.add(`set a timer for ${duration}`);
          phrases.add(`start a ${duration} timer`);
          // Offer “at five minutes” as a separate path so it does not become “add five minutes”.
          if (unit !== 'hours') phrases.add(`add ${duration} to`);
          phrases.add(`at ${duration}`);
        }
      }
    }
    // Dictation may spell out the network rather than use a single word.
    for (const spelling of ['e s p n', 'on e s p n', 'box score on e s p n', 'box scores on e s p n', 'on e s p n in chrome']) {
      phrases.add(spelling);
    }
    // Short transport requests need enough context to distinguish the
    // named player from background speech. Include refusals alongside
    // polite requests, keeping unknown audio and free text available.
    for (const verb of ['play', 'pause', 'resume', 'stop', 'continue']) {
      for (const target of ['spotify', 'spotify playback', 'the music']) {
        for (const prefix of ["don't", 'do not', 'never', 'please', "please don't"]) {
          phrases.add(`${prefix} ${verb} ${target}`);
        }
      }
    }
    for (const phrase of ['play the song', 'play the track', 'play music by', 'play a song by', 'play songs by',
      'the next track by', 'the previous track by', 'on spotify', 'in the future', 'for the future']) {
      phrases.add(phrase);
    }
    // Keep explicit device targets, delays and refusals in the vocabulary
    // together. A short missing word can reverse the requested action.
    for (const phrase of [
      'put on spotify', 'put spotify on', 'put on my music', 'put my music on', 'play something on spotify',
      'spotify for me', 'for me', 'for me and', 'my volume', 'set my volume', 'turn the volume up to',
      'windows volume', 'pc volume', 'desktop volume', 'computer volume', 'computer audio', 'windows audio',
      'computer speakers', 'my speakers', 'un mute my', 'mute my', 'check my',
      'later', 'tomorrow', 'in five minutes', 'unless', 'unless i', 'unless i say', 'if i ask', 'only if', 'if i say',
      "don't put", 'do not put', 'never put', 'do not use', "don't use", "don't turn", "don't raise", 'do not raise',
      "don't un mute", 'do not un mute', "don't open", 'do not open'
    ]) phrases.add(phrase);
    return JSON.stringify([...phrases]);
  }
  let commandGrammar;
  let active = null;
  let lastError = '';
  let lastRun = null;

  // One unused decoder, built only while the microphone is connected in
  // on-device command mode. It never receives samples before being claimed,
  // owns no worker lease and cannot be reused across requests or models.
  let preparationModel = null, prepared = null, preparationTimer = null;

  function takePrepared() {
    clearTimeout(preparationTimer);
    preparationTimer = null;
    const slot = prepared;
    prepared = null;
    slot?.recognizer.removeEventListener('error', slot.failed);
    return slot;
  }

  function discardPrepared() {
    const slot = takePrepared();
    try { slot?.recognizer.remove({ discard: true }); } catch (_) {}
  }

  function queuePreparation() {
    if (active || prepared || preparationTimer !== null || !preparationModel?.ready) return;
    const model = preparationModel;
    preparationTimer = setTimeout(() => {
      preparationTimer = null;
      if (active || prepared || preparationModel !== model || !model.ready) return;
      try {
        const recognizer = new model.KaldiRecognizer(SAMPLE_RATE, commandGrammar ??= buildCommandGrammar());
        const failed = () => { if (prepared?.recognizer === recognizer) discardPrepared(); };
        prepared = { model, recognizer, failed };
        recognizer.addEventListener('error', failed);
      } catch (_) {
        // Preparation is optional. A real request can still initialize normally.
        discardPrepared();
      }
    }, 500);
  }

  function setCommandPreparation(model) {
    if (model !== preparationModel) {
      discardPrepared();
      preparationModel = model;
    }
    queuePreparation();
  }

  const abortError = () => new DOMException('Offline transcription cancelled', 'AbortError');
  function assertActive(run) {
    if (run.controller.signal.aborted) throw run.controller.signal.reason || abortError();
    if (active !== run) throw abortError();
  }

  function validateWav(bytes) {
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength < 44 || bytes.byteLength > MAX_AUDIO_BYTES) throw new Error('The WAV recording is invalid or too large.');
    const view = new DataView(bytes);
    const tag = offset => String.fromCharCode(...new Uint8Array(bytes, offset, 4));
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Offline speech expects a PCM WAV recording.');
    if (view.getUint32(4, true) + 8 !== bytes.byteLength) throw new Error('The WAV recording has an inconsistent size.');
    let format = null, dataBytes = 0, dataChunks = 0;
    for (let offset = 12; offset + 8 <= bytes.byteLength;) {
      const size = view.getUint32(offset + 4, true);
      if (offset + 8 + size > bytes.byteLength) throw new Error('The WAV recording is truncated.');
      if (tag(offset) === 'fmt ' && size >= 16) {
        if (format) throw new Error('The WAV recording has conflicting format headers.');
        format = { encoding: view.getUint16(offset + 8, true), channels: view.getUint16(offset + 10, true),
          sampleRate: view.getUint32(offset + 12, true), byteRate: view.getUint32(offset + 16, true), frameBytes: view.getUint16(offset + 20, true), bits: view.getUint16(offset + 22, true) };
      }
      if (tag(offset) === 'data') {
        if (++dataChunks > 1) throw new Error('The WAV recording has conflicting audio data.');
        dataBytes = size;
      }
      offset += 8 + size + (size % 2);
    }
    if (!format || format.encoding !== 1 || format.bits !== 16 || ![1, 2].includes(format.channels) ||
        format.frameBytes !== format.channels * 2 || format.sampleRate < 8000 || format.sampleRate > 96000 ||
        format.byteRate !== format.sampleRate * format.frameBytes ||
        !dataBytes || dataBytes % format.frameBytes) throw new Error('Offline speech expects a mono or stereo 16-bit PCM WAV recording.');
    if (dataBytes / format.frameBytes / format.sampleRate > MAX_AUDIO_SECONDS) throw new Error('Offline speech supports recordings up to 60 seconds.');
    // Olanga's own fallback recordings already use the recognizer's format.
    // Keep resampling, extra metadata and nonstandard headers on Web Audio.
    if (format.sampleRate === SAMPLE_RATE && dataBytes === view.byteLength - 44 &&
        tag(12) === 'fmt ' && view.getUint32(16, true) === 16 && tag(36) === 'data') {
      return { view, length: dataBytes / format.frameBytes, channels: format.channels };
    }
    return null;
  }

  // Web Audio maps each signed endpoint to +/-1. It rounds the positive
  // scale to float32 before multiplying, then rounds each channel before
  // mixing. Use the same rounding so the recognizer gets identical samples.
  const PCM_POSITIVE_SCALE = Math.fround(1 / 32767);
  function pcmSample(value) {
    return value < 0 ? value / 32768 : Math.fround(value * PCM_POSITIVE_SCALE);
  }

  function pcmBlocks({ view, length, channels }) {
    // Only one packet can be in flight. Refill this buffer after its reply
    // instead of allocating a second copy of the full recording.
    const block = new Float32Array(Math.min(CHUNK_SAMPLES, length));
    return {
      length,
      read(offset) {
        const count = Math.min(CHUNK_SAMPLES, length - offset);
        let at = 44 + offset * channels * 2;
        if (channels === 1) {
          for (let i = 0; i < count; i++, at += 2) block[i] = pcmSample(view.getInt16(at, true));
        } else {
          for (let i = 0; i < count; i++, at += 4) {
            block[i] = (pcmSample(view.getInt16(at, true)) + pcmSample(view.getInt16(at + 2, true))) / 2;
          }
        }
        return count === block.length ? block : block.subarray(0, count);
      }
    };
  }

  function awaitAbortable(promise, signal) {
    return new Promise((resolve, reject) => {
      const abort = () => { cleanup(); reject(signal.reason || abortError()); };
      const cleanup = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
      if (signal.aborted) abort();
    });
  }

  // The installed worker emits one result/partialresult for each audioChunk.
  // Wait for each response before flushing: retrieveFinalResult also emits a
  // plain "result", with no distinct final flag. This avoids truncating at an
  // earlier silence endpoint or appending partial hypotheses twice.
  function recognizerResponse(run, send, final = false) {
    const { recognizer, controller: { signal } } = run;
    return new Promise((resolve, reject) => {
      let timer = null, checked = null;
      const events = final ? ['result', 'error'] : ['result', 'partialresult', 'error'];
      const clearWait = () => {
        clearTimeout(timer);
        timer = null;
        if (checked) recognizer.removeEventListener('replycheck', checked);
        checked = null;
      };
      const cleanup = () => {
        clearWait();
        for (const name of events) recognizer.removeEventListener(name, receive);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => { cleanup(); reject(signal.reason || abortError()); };
      const receive = event => {
        cleanup();
        const message = event.detail;
        if (event.type === 'error') reject(new Error(message?.error || 'Offline recognition failed.'));
        else resolve(message);
      };
      for (const name of events) recognizer.addEventListener(name, receive);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      // Check a slow call once. If the decoder is still busy it cannot
      // answer the check, so it keeps its original deadline. A matching
      // reply on the same ordered channel means the earlier reply is missing.
      const startGrace = (responsive = false) => {
        if (timer === null) return;
        clearWait();
        timer = setTimeout(() => {
          if (timer === null || active !== run || signal.aborted) return;
          try {
            // On a confirmed loss the worker is still answering. Drop the
            // streaming recognizer and replay on a new one. Retire the
            // whole model after a failed replay or an unanswered check.
            if ((!responsive || !run.streaming) && typeof retireStalledVoskModel === 'function') {
              retireStalledVoskModel(run.model);
            }
          } finally {
            run.controller.abort(new Error('Offline speech stopped responding. Please try again.'));
          }
        }, REPLY_GRACE_MS);
      };
      if (typeof recognizer.checkReply === 'function') {
        const deadline = performance.now() + REPLY_TIMEOUT_MS;
        timer = setTimeout(() => {
          if (timer === null) return;
          const remaining = deadline - performance.now();
          if (remaining <= 0) return startGrace();
          timer = setTimeout(startGrace, remaining);
          const token = run.checkToken = (run.checkToken || 0) + 1;
          checked = event => { if (event.detail?.token === token) startGrace(true); };
          recognizer.addEventListener('replycheck', checked);
          try { recognizer.checkReply(token); } catch { /* The original timeout still applies. */ }
        }, REPLY_CHECK_MS);
      } else timer = setTimeout(startGrace, REPLY_TIMEOUT_MS);
      try { send(); } catch (error) { cleanup(); reject(error); }
    });
  }

  function cancel() {
    active?.controller.abort(abortError());
  }

  function attachRecognizer(run, model, mode, dictationWake) {
    run.model = model;
    const modelFailed = event => run.controller.abort(new Error(event?.detail?.error || event?.message || 'The offline speech worker stopped. Please try again.'));
    model.addEventListener?.('error', modelFailed);
    model.worker?.addEventListener?.('error', modelFailed);
    model.worker?.addEventListener?.('messageerror', modelFailed);
    run.removeModelListeners = () => {
      model.removeEventListener?.('error', modelFailed);
      model.worker?.removeEventListener?.('error', modelFailed);
      model.worker?.removeEventListener?.('messageerror', modelFailed);
    };
    run.parts = [];
    let grammar = mode === 'commands' ? (commandGrammar ??= buildCommandGrammar()) : undefined;
    if (run.nameLead) {
      // Keep the name out of every ordinary command and shortcut grammar.
      grammar = JSON.stringify([...JSON.parse(grammar), 'hey longo']);
    }
    if (mode === 'commands' && !run.nameLead && prepared?.model === model) {
      run.recognizer = takePrepared().recognizer;
    } else {
      discardPrepared();
      // The split worker closes the previous utterance and rekeys the
      // graph before accepting the first dictation block. An older host
      // or a failed transfer uses the standard fresh decoder.
      if (mode === 'general' && dictationWake) {
        try { run.recognizer = dictationWake.renewWake?.('dictation'); } catch (_) {}
      }
      run.recognizer ??= new model.KaldiRecognizer(SAMPLE_RATE, grammar);
    }
  }

  function release(run) {
    if (run.closed) return;
    run.closed = true;
    run.removeModelListeners?.();
    run.removeModelListeners = null;
    run.model = null;
    if (run.recognizer) {
      // A successful run already got its final transcript. Cancelled
      // turns must not keep the next request waiting for another decode.
      try { run.recognizer.remove({ discard: true }); } catch (_) {}
      run.recognizer = null;
    }
    if (active === run) active = null;
    run.releaseModel?.();
    queuePreparation();
  }

  // Keep word positions for the editable transcript only. A partial may
  // support one alternate spelling in the same segment, never a new clause.
  function reviewSegment(review, text, words) {
    const tokens = text.split(/\s+/);
    if (!Array.isArray(words) || words.length !== tokens.length || review.count + tokens.length > 200) return null;
    let changed = -1;
    const previous = review.partial.split(' ');
    for (let i = 0; i < tokens.length; i++) {
      const word = words[i];
      if (word?.word !== tokens[i] || !Number.isFinite(word.conf) || word.conf < 0 || word.conf > 1) return null;
      if (word.conf < 0.65) review.uncertain.push(review.count + i);
      if (tokens[i] !== previous[i]) changed = changed === -1 ? i : -2;
    }
    review.alternative = !review.count && changed >= 0 && previous.length === tokens.length &&
      review.uncertain.includes(changed) ? { index: changed, word: previous[changed] } : null;
    if (review.count) review.breaks.push(review.count);
    review.count += tokens.length;
    review.partial = '';
    return review;
  }

  // Vosk knows "hey longo", one of the built-in wake pronunciations.
  // Remove it only when independent word times match the greeting and
  // its measured pause. Leave every uncertain or later word visible.
  function afterConfirmedName(text, words, lead) {
    if (!Array.isArray(words) || !/^hey longo(?: |$)/.test(text)) return text;
    const [hey, name, next] = words;
    const confident = w => Number.isFinite(w?.conf) && w.conf >= .85 && w.conf <= 1 && Number.isFinite(w.start) &&
      Number.isFinite(w.end) && w.start >= 0 && w.start < w.end;
    if (!confident(hey) || !confident(name) || hey.word !== 'hey' || name.word !== 'longo' ||
        hey.start > .18 || Math.abs(hey.end - lead.heyEnd) > .075 || Math.abs(name.start - hey.end) > .075 ||
        Math.abs(name.end - lead.pause) > .088 || name.end - name.start < .3) return text;
    const tail = text.slice('hey longo'.length).trim();
    if (!tail) return words.length === 2 ? '' : text;
    if (!Number.isFinite(next?.start) || next.start < Math.max(name.end, lead.pause + .032) ||
        next.word !== tail.split(' ', 1)[0]) return text;
    return tail;
  }

  function finishPart(run, result) {
    if (result?.text === undefined && Array.isArray(result?.alternatives)) {
      // A ranked reply supplies its first text for review only. Never
      // borrow its scores or a previous segment to authorize a shortcut.
      run.shortcut = null;
      result = { text: result.alternatives[0]?.text };
    }
    // Vosk reports silence as an empty string. A missing final transcript
    // must fail the stream so local recovery can replay the whole recording.
    if (typeof result?.text !== 'string') throw new Error('Offline speech returned an invalid final result. Please try again.');
    let text = result.text.trim();
    if (run.nameLead) {
      text = afterConfirmedName(text, result?.result, run.nameLead);
      run.nameLead = null;
    }
    if (!text) {
      if (run.review) run.review.partial = '';
      return '';
    }
    if (run.review) run.review = reviewSegment(run.review, text, result.result);
    run.parts.push(text);
    // A shortcut needs one complete utterance with aligned words. Never
    // splice together separate utterances or rely on the last partial alone.
    if (run.shortcut) {
      const words = result.result;
      run.shortcut.words = run.parts.length === 1 && run.shortcut.partial === text &&
        Array.isArray(words) && words.length <= 20 ? words : null;
    }
    return text;
  }

  async function recognizeChunk(run, samples, onText) {
    assertActive(run);
    const message = await recognizerResponse(run,
      () => run.recognizer.acceptWaveformFloat(samples, SAMPLE_RATE));
    assertActive(run);
    // The sample clock belongs to the recording. Incomplete confidence
    // metadata can disable word checks without stopping that clock.
    if (run.decodedSamples !== undefined) run.decodedSamples += samples.length;
    const final = message?.event === 'result';
    const text = final ? message.result?.text : message?.result?.partial;
    if (run.endpoint) {
      const endpoint = run.endpoint;
      endpoint.decoded += samples.length;
      // A non-empty partial or a malformed reply after the boundary means
      // there may be more speech. Only another native result can clear it.
      if (final || typeof text !== 'string' || text.trim()) {
        endpoint.through = final && typeof text === 'string' && text.trim() && !text.includes('[unk]')
          ? endpoint.decoded : 0;
      }
    }
    let live = text;
    if (final) live = finishPart(run, message.result);
    else if (run.review && !run.review.count) {
      run.review.partial = typeof text === 'string' && text.length <= 160 ? text.trim() : '';
    }
    if (run.shortcut) {
      // Only the latest partial in this segment can support its final.
      // Speech after a confirmed segment may be a correction, even if
      // the decoder later returns silence. Keep review in that case.
      const partial = !final && typeof text === 'string' ? text.trim() : '';
      run.shortcut.partial = partial;
      if (partial || typeof text !== 'string') run.shortcut.words = null;
    }
    // A tentative greeting may affect the pause timer only. The final
    // transcript always needs the independent word and pause checks.
    if (!final && run.nameLead && typeof text === 'string') {
      live = text === 'hey' ? '' : text.replace(/^hey longo(?: |$)/, '');
    }
    onText?.(typeof live === 'string' ? live : '', final);
  }

  async function flush(run, tail, onText) {
    assertActive(run);
    let final;
    const recognizer = run.recognizer;
    // A shortcut requires an independent partial matching the aligned
    // transcript. Keep both passes for that path and for older workers.
    if (tail && !run.shortcut && typeof recognizer.acceptFinalWaveformFloat === 'function') {
      const reply = await recognizerResponse(run,
        () => recognizer.acceptFinalWaveformFloat(tail, SAMPLE_RATE));
      assertActive(run);
      if (reply?.event === 'result') final = reply;
      // An older worker may ignore the finish flag. The samples have
      // already arrived, so flush that decoder without sending them again.
    } else if (tail) {
      await recognizeChunk(run, tail, onText);
      assertActive(run);
    }
    if (!final) {
      final = await recognizerResponse(run, () => recognizer.retrieveFinalResult(), true);
    }
    assertActive(run);
    finishPart(run, final?.result);
    return joinedParts(run);
  }

  function joinedParts(run) {
    return run.parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  // Adjust only the private 16 kHz block for a reviewed local dictation.
  // A loud start can mask much quieter words over a running fan. Look for
  // half a second at the lower level, with a measurable background and
  // several changing 16 ms windows. Never change the mic or the source PCM.
  function levelDictation(state, samples) {
    if (state.floor < .0015 ** 2 && state.gain === 1) return;
    let peak = 0, high = 0, low = Infinity;
    for (let i = 0; i < samples.length;) {
      let energy = 0;
      const end = Math.min(samples.length, i + 256);
      const length = end - i;
      for (; i < end; i++) {
        const value = samples[i];
        energy += value * value;
        peak = Math.max(peak, Math.abs(value));
      }
      if (length === 256) {
        low = Math.min(low, energy / 256);
        high = Math.max(high, energy / 256);
      }
    }
    state.floor = Math.min(state.floor, low);
    if (high >= .055 ** 2) state.opened = true;
    const quiet = high < .032 ** 2;
    let target = 1;
    if (state.opened && quiet && state.floor >= .0015 ** 2 && state.floor <= .0055 ** 2) {
      state.quiet += samples.length;
      if (state.quiet >= 8192 && high > 2.9 * low) {
        target = Math.max(1, Math.min(9, .097 / Math.sqrt(high), .67 / peak));
        state.hold = 3;
      } else if (state.hold) {
        state.hold--;
        target = state.gain;
      }
    } else {
      state.quiet = state.hold = 0;
    }
    const previous = state.gain;
    if (target === 1 && previous === 1) return;
    // Ease into a boost over 32 ms. Return within 6 ms for a louder word,
    // leaving headroom even if it starts at the very first sample.
    const ceiling = peak > 0 ? Math.max(1, .95 / peak) : 1;
    const from = Math.min(previous, ceiling);
    target = Math.min(target, ceiling);
    state.gain = target;
    const ramp = target > from ? 512 : 96;
    for (let i = 0; i < samples.length; i++) {
      samples[i] *= from + (target - from) * Math.min(1, (i + 1) / ramp);
    }
  }

  // Microphone audio already has the correct format. Recognize it as it
  // arrives, with one outstanding worker message. The caller keeps the
  // bounded recording for local recovery if the worker fails.
  function startCapture({ sampleRate, mode, onText, pushShortcut = false, reviewDictation = false, canReuseEndpoint, dictationWake, nameLead } = {}) {
    if (sampleRate !== SAMPLE_RATE || !['commands', 'general'].includes(mode) ||
        typeof voskModel === 'undefined' || !voskModel?.ready || active) return null;
    const run = { controller: new AbortController(), started: Date.now(), streaming: true };
    if (mode === 'commands' && !pushShortcut && nameLead?.samples instanceof Float32Array &&
        nameLead.samples.length > 0 && nameLead.samples.length <= .75 * SAMPLE_RATE &&
        Number.isFinite(nameLead.heyEnd) && Number.isFinite(nameLead.pause) &&
        nameLead.heyEnd > 0 && nameLead.heyEnd * SAMPLE_RATE < nameLead.samples.length &&
        nameLead.pause * SAMPLE_RATE > nameLead.samples.length && nameLead.pause - nameLead.heyEnd <= .66) {
      run.nameLead = { heyEnd: nameLead.heyEnd, pause: nameLead.pause };
    }
    const signal = run.controller.signal;
    run.releaseModel = typeof retainVoskModel === 'function' ? retainVoskModel() : null;
    active = run;
    lastError = '';
    try { attachRecognizer(run, voskModel, mode, reviewDictation ? dictationWake : null); }
    catch (_) { release(run); return null; }
    if (pushShortcut && mode === 'commands' && typeof run.recognizer.setWords === 'function') {
      try {
        run.recognizer.setWords(true);
        run.shortcut = { words: null, partial: '' };
      } catch { /* Without word evidence, keep the normal transcript review. */ }
    }
    if (mode === 'commands' && !pushShortcut && typeof canReuseEndpoint === 'function') {
      run.endpoint = { decoded: 0, through: 0, checked: 0, quiet: false };
    }
    if (mode === 'general' && reviewDictation && typeof run.recognizer.setWords === 'function') {
      try {
        run.recognizer.setWords(true);
        run.review = { uncertain: [], breaks: [], count: 0, partial: '', alternative: null };
        run.decodedSamples = 0;
      } catch { /* Older workers still provide the editable text. */ }
    }
    const level = run.review ? { opened: false, quiet: 0, hold: 0, gain: 1, floor: Infinity } : null;
    let completedWords = null, completedReview = null;
    let block = new Float32Array(CHUNK_SAMPLES);
    let count = 0, total = 0, submitted = false;
    let pending = Promise.resolve();
    const deadline = setTimeout(() => run.controller.abort(new Error('On-device recognition took too long.')), DEADLINE_MS);
    const cleanup = () => {
      clearTimeout(deadline);
      block = null;
      canReuseEndpoint = null;
      run.review = null;
      release(run);
    };
    signal.addEventListener('abort', cleanup, { once: true });
    const abort = () => run.controller.abort(abortError());
    // Check the entire recording after stop, including packets still queued
    // for the worker. Never drop audio while the user is still speaking.
    const reuseSegment = () => {
      const endpoint = run.endpoint;
      if (!submitted || !endpoint?.through) return false;
      if (endpoint.checked !== endpoint.through) {
        endpoint.checked = endpoint.through;
        try { endpoint.quiet = canReuseEndpoint(total - endpoint.through) === true; }
        catch { endpoint.quiet = false; }
      }
      return endpoint.quiet;
    };
    const enqueue = samples => {
      pending = pending.then(() => {
        if (signal.aborted || reuseSegment()) return;
        if (level) levelDictation(level, samples);
        return recognizeChunk(run, samples, onText);
      }).catch(error => run.controller.abort(error));
    };
    // Feed context once to the local decoder. Never include it in the
    // recording, its length, the fallback WAV or endpoint reuse checks.
    if (run.nameLead) {
      try {
        run.recognizer.setWords(true);
        if (run.endpoint) run.endpoint.decoded = -nameLead.samples.length;
        enqueue(nameLead.samples);
      } catch { run.nameLead = null; }
    }
    nameLead = null;
    return {
      cancel: abort,
      get decodedSamples() { return run.decodedSamples; },
      takeDictationReview() {
        const review = completedReview;
        completedReview = null;
        return review;
      },
      takeShortcutWords() {
        const words = completedWords;
        completedWords = null;
        return words;
      },
      push(samples) {
        if (submitted || signal.aborted) return;
        if (!(samples instanceof Float32Array) || (total += samples.length) > MAX_AUDIO_SECONDS * SAMPLE_RATE) {
          run.controller.abort(new Error('Invalid or overlong microphone recording.'));
          return;
        }
        for (let offset = 0; offset < samples.length;) {
          const n = Math.min(CHUNK_SAMPLES - count, samples.length - offset);
          block.set(n === samples.length ? samples : samples.subarray(offset, offset + n), count);
          offset += n;
          count += n;
          if (count === CHUNK_SAMPLES) {
            enqueue(block);
            block = new Float32Array(CHUNK_SAMPLES);
            count = 0;
          }
        }
      },
      async finish(requestSignal) {
        if (submitted) throw abortError();
        submitted = true;
        if (requestSignal?.aborted) abort();
        requestSignal?.addEventListener('abort', abort, { once: true });
        try {
          assertActive(run);
          if (!total) throw new Error('No microphone audio was captured.');
          await pending;
          assertActive(run);
          const tail = count ? block.subarray(0, count) : null;
          if (tail && level) levelDictation(level, tail);
          const transcript = reuseSegment() ? joinedParts(run) : await flush(run, tail, onText);
          assertActive(run);
          lastRun = { durationMs: Date.now() - run.started, audioSeconds: total / SAMPLE_RATE, sampleRate, mode, streaming: true };
          if (run.review?.uncertain.length || run.review?.breaks.length) {
            const { uncertain, alternative, breaks } = run.review;
            completedReview = { uncertain, alternative, breaks };
          }
          completedWords = run.shortcut?.words || null;
          run.shortcut = null;
          return transcript;
        } finally {
          requestSignal?.removeEventListener('abort', abort);
          signal.removeEventListener('abort', cleanup);
          cleanup();
        }
      }
    };
  }

  async function readRecording(run, bytes) {
    const pcm = validateWav(bytes);
    if (pcm) return pcmBlocks(pcm);
    const localSignal = run.controller.signal;
    const AudioDecoder = window.AudioContext || window.webkitAudioContext;
    if (!AudioDecoder) throw new Error('Audio decoding is unavailable on this device.');
    run.decoder = new AudioDecoder({ sampleRate: SAMPLE_RATE });
    const decoded = await awaitAbortable(run.decoder.decodeAudioData(bytes), localSignal);
    assertActive(run);
    if (!Number.isFinite(decoded.duration) || decoded.duration <= 0 || decoded.duration > MAX_AUDIO_SECONDS ||
        !Number.isInteger(decoded.length) || decoded.length <= 0 || decoded.length > SAMPLE_RATE * MAX_AUDIO_SECONDS ||
        decoded.sampleRate !== SAMPLE_RATE || ![1, 2].includes(decoded.numberOfChannels)) {
      throw new Error('Offline speech supports mono or stereo recordings up to 60 seconds.');
    }
    // decodeAudioData resamples to the context's requested 16 kHz. It never
    // needs a source node, output playback, or a microphone permission.
    const mono = new Float32Array(decoded.length);
    for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
      const samples = decoded.getChannelData(channel);
      for (let index = 0; index < mono.length; index++) {
        const sample = samples[index];
        if (!Number.isFinite(sample)) throw new Error('The audio recording contains invalid samples.');
        mono[index] += Math.max(-1, Math.min(1, sample)) / decoded.numberOfChannels;
      }
    }
    await awaitAbortable(run.decoder.close(), localSignal);
    run.decoder = null;
    assertActive(run);
    return { length: mono.length, read: offset => mono.subarray(offset, offset + CHUNK_SAMPLES) };
  }

  async function transcribe(blob, { signal, mode = 'general' } = {}) {
    if (signal?.aborted) throw abortError();
    if (!['general', 'commands'].includes(mode)) throw new Error('Unknown offline transcription mode.');
    if (!blob || typeof blob.arrayBuffer !== 'function' || !Number.isFinite(blob.size) || blob.size <= 0 || blob.size > MAX_AUDIO_BYTES) {
      throw new Error('Offline speech needs a nonempty audio recording smaller than 8 MB.');
    }
    cancel();
    const run = { controller: new AbortController(), recognizer: null, decoder: null, started: Date.now() };
    // A muted microphone may release its large shared worker. Keep it alive
    // until this request's recognizer has been removed, including cancellation.
    run.releaseModel = typeof retainVoskModel === 'function' ? retainVoskModel() : null;
    active = run;
    lastError = '';
    const abort = () => run.controller.abort(abortError());
    signal?.addEventListener('abort', abort, { once: true });
    const deadline = setTimeout(() => run.controller.abort(new Error('Offline transcription took too long. Please try a shorter recording.')), DEADLINE_MS);
    const localSignal = run.controller.signal;
    try {
      const bytes = await awaitAbortable(blob.arrayBuffer(), localSignal);
      assertActive(run);
      const recording = await readRecording(run, bytes);
      assertActive(run);
      const model = await awaitAbortable(initVosk(), localSignal);
      assertActive(run);
      attachRecognizer(run, model, mode);
      let offset = 0;
      for (; offset + CHUNK_SAMPLES < recording.length; offset += CHUNK_SAMPLES) {
        await recognizeChunk(run, recording.read(offset));
      }
      const transcript = await flush(run, recording.read(offset));
      assertActive(run);
      lastRun = { durationMs: Date.now() - run.started, audioSeconds: recording.length / SAMPLE_RATE, sampleRate: SAMPLE_RATE, mode };
      return transcript;
    } catch (error) {
      if (active === run && error.name !== 'AbortError') lastError = error.message || 'Offline transcription failed.';
      throw error;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
      if (run.decoder) {
        try { Promise.resolve(run.decoder.close()).catch(() => {}); } catch (_) {}
        run.decoder = null;
      }
      release(run);
    }
  }

  window.OlangaOfflineSpeech = Object.freeze({
    transcribe, startCapture, cancel, setCommandPreparation,
    getStatus: () => ({
      ready: typeof voskModel !== 'undefined' && !!voskModel?.ready,
      loading: (typeof voskModelLoadPromise !== 'undefined' && !!voskModelLoadPromise) ||
        (typeof voskLibraryLoadPromise !== 'undefined' && !!voskLibraryLoadPromise),
      busy: !!active, prepared: !!prepared, recognizers: active?.recognizer ? 1 : 0,
      decoding: !!active?.decoder, lastError, lastRun,
      maxAudioSeconds: MAX_AUDIO_SECONDS, maxAudioBytes: MAX_AUDIO_BYTES
    })
  });
})();
