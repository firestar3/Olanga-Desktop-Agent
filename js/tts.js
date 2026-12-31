/* ============================================
   OLANGA — TEXT-TO-SPEECH (NVIDIA Magpie via main process)
   Voice catalog, playback, and follow-up listening windows
   ============================================ */

// Curated English Magpie voices only (base speakers, no emotion variants).
const BEST_ENGLISH_VOICES = [
  { value: 'Magpie-Multilingual.EN-US.Sofia', label: 'Sofia', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Aria', label: 'Aria', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Mia', label: 'Mia', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Jason', label: 'Jason', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Leo', label: 'Leo', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Ray', label: 'Ray', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Louise', label: 'Louise', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Diego', label: 'Diego', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Isabela', label: 'Isabela', languageCode: 'en-US' },
  { value: 'Magpie-Multilingual.EN-US.Pascal', label: 'Pascal', languageCode: 'en-US' }
];

const ALLOWED_ENGLISH_VOICE_IDS = new Set(BEST_ENGLISH_VOICES.map(voice => voice.value));

function saveVoicePreference(key, value) {
  try { localStorage.setItem(key, value); }
  catch (error) { console.warn('[Olanga] Voice preference applies for this session only:', error.message); }
}

function initVoiceSettings() {
  if (ttsEngineSelect) {
    ttsEngineSelect.value = ttsEngine;
    ttsEngineSelect.addEventListener('change', (e) => {
      setTtsEngine(e.target.value);
    });
  }

  // Drop any previously saved non-English / emotion voice.
  if (!ALLOWED_ENGLISH_VOICE_IDS.has(nvidiaVoiceName)) {
    nvidiaVoiceName = defaultNvidiaVoiceName;
    saveVoicePreference('olanga_nvidia_voice', nvidiaVoiceName);
  }

  if (nvidiaVoiceSelect) {
    nvidiaVoiceSelect.addEventListener('change', (e) => {
      const nextVoice = e.target.value.trim() || defaultNvidiaVoiceName;
      nvidiaVoiceName = ALLOWED_ENGLISH_VOICE_IDS.has(nextVoice) ? nextVoice : defaultNvidiaVoiceName;
      saveVoicePreference('olanga_nvidia_voice', nvidiaVoiceName);
    });
  }

  // Always populate the curated list immediately so Settings never stays on
  // the HTML placeholder "Loading voices...".
  refreshVoiceCatalog();
  updateMagpieSettingsVisibility();
}

function setTtsEngine(engine) {
  ttsEngine = engine === 'magpie' ? 'magpie' : 'windows';
  saveVoicePreference('olanga_tts_engine', ttsEngine);
  if (ttsEngineSelect) {
    ttsEngineSelect.value = ttsEngine;
  }
  updateMagpieSettingsVisibility();
  if (ttsEngine === 'magpie') {
    refreshVoiceCatalog();
  }
}

function updateMagpieSettingsVisibility() {
  if (!magpieVoiceSettings) return;
  const showMagpie = ttsEngine === 'magpie';
  magpieVoiceSettings.style.display = showMagpie ? '' : 'none';
  if (showMagpie) {
    const needsPopulate = !nvidiaVoiceSelect
      || nvidiaVoiceSelect.options.length <= 1
      || (nvidiaVoiceSelect.options.length === 1 && !nvidiaVoiceSelect.options[0].value);
    if (needsPopulate) {
      refreshVoiceCatalog();
    }
  }
}

function updateTtsRateLabel(value) {
  if (ttsRateValue) {
    ttsRateValue.textContent = `${Number.parseFloat(value).toFixed(2)}x`;
  }
}

function normalizeLanguageCode(languageCode) {
  if (!languageCode) return 'en-US';
  const parts = String(languageCode).split(/[-_]/);
  if (parts.length !== 2) return String(languageCode);
  return `${parts[0].toLowerCase()}-${parts[1].toUpperCase()}`;
}

function inferVoiceLanguageCode(voiceName) {
  if (!voiceName) return 'en-US';
  const match = String(voiceName).match(/\.([A-Za-z]{2}[-_][A-Za-z]{2})\./);
  if (match) return normalizeLanguageCode(match[1]);
  return 'en-US';
}

function englishVoiceCatalog() {
  return BEST_ENGLISH_VOICES.map(voice => ({
    languageCode: voice.languageCode,
    voiceName: voice.value,
    label: voice.label,
    isBase: true
  }));
}

function populateVoiceSelect(selectElement, options, selectedValue, emptyLabel) {
  if (!selectElement) return '';

  selectElement.innerHTML = '';
  if (options.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = emptyLabel;
    selectElement.appendChild(option);
    selectElement.disabled = true;
    return '';
  }

  selectElement.disabled = false;
  for (const optionData of options) {
    const option = document.createElement('option');
    option.value = optionData.value;
    option.textContent = optionData.label;
    selectElement.appendChild(option);
  }

  if (selectedValue && options.some(option => option.value === selectedValue)) {
    selectElement.value = selectedValue;
  } else {
    selectElement.value = options[0].value;
  }

  return selectElement.value;
}

function refreshVoiceCatalog() {
  // Always present the curated English top-10 list (no network call).
  try {
    nvidiaVoiceCatalog = englishVoiceCatalog();
    const selectedVoice = ALLOWED_ENGLISH_VOICE_IDS.has(nvidiaVoiceName)
      ? nvidiaVoiceName
      : defaultNvidiaVoiceName;
    const resolvedVoice = populateVoiceSelect(
      nvidiaVoiceSelect,
      BEST_ENGLISH_VOICES,
      selectedVoice,
      'No Magpie voices found'
    );
    if (resolvedVoice) {
      nvidiaVoiceName = resolvedVoice;
      saveVoicePreference('olanga_nvidia_voice', nvidiaVoiceName);
    }
  } catch (error) {
    console.warn('[Olanga] Voice list refresh failed:', error.message);
    if (nvidiaVoiceSelect) {
      nvidiaVoiceSelect.innerHTML = '';
      const option = document.createElement('option');
      option.value = defaultNvidiaVoiceName;
      option.textContent = 'Sofia';
      nvidiaVoiceSelect.appendChild(option);
      nvidiaVoiceSelect.disabled = false;
      nvidiaVoiceName = defaultNvidiaVoiceName;
    }
  }
}

function getSelectedNvidiaVoiceConfig() {
  const selected = nvidiaVoiceCatalog.find(voice => voice.voiceName === nvidiaVoiceName);
  if (selected) return selected;
  const fallback = BEST_ENGLISH_VOICES.find(voice => voice.value === nvidiaVoiceName) || BEST_ENGLISH_VOICES[0];
  return {
    languageCode: fallback.languageCode,
    voiceName: fallback.value,
    label: fallback.label
  };
}

let speakingWatchdog = null;

function clearSpeakingWatchdog() {
  if (speakingWatchdog) {
    clearTimeout(speakingWatchdog);
    speakingWatchdog = null;
  }
}

function armSpeakingWatchdog(ms = 60000, onTimeout) {
  clearSpeakingWatchdog();
  speakingWatchdog = setTimeout(() => {
    speakingWatchdog = null;
    console.warn('[Olanga] Speaking watchdog fired — forcing exit from SPEAKING');
    if (typeof onTimeout === 'function') {
      onTimeout();
      return;
    }
    if (cancelAssistantPlayback) cancelAssistantPlayback();
    try {
      if (currentTTSAudio) currentTTSAudio.pause();
    } catch (_) {}
    currentTTSAudio = null;
    try { synthesis.cancel(); } catch (_) {}
    if (currentState === State.SPEAKING) setState(State.IDLE);
  }, ms);
}

// Plays one synthesized chunk. Resolves true when it finished on its own and
// false when it was interrupted. Playback failures reject, so the queue can
// recover the unsaid reply instead of treating a broken player as cancellation.
function playSpeechChunk(blob, { isFinal, onFinal, onStart }) {
  return new Promise((resolve, reject) => {
    const audioUrl = URL.createObjectURL(blob);
    let audio;
    try {
      audio = new Audio(audioUrl);
      audio.volume = isMuted ? 0 : currentVolume;
      audio.playbackRate = Number.isFinite(ttsRate) ? ttsRate : 1;
    } catch (error) { URL.revokeObjectURL(audioUrl); reject(error); return; }
    currentTTSAudio = audio;

    let finished = false;
    let playbackStarted = false;
    const listeners = [];
    const listen = (event, handler) => {
      listeners.push([event, handler]);
      audio.addEventListener(event, handler);
    };
    const finish = (interrupted, error) => {
      if (finished) return;
      finished = true;
      if (currentTTSAudio === audio) clearSpeakingWatchdog();
      if (cancelAssistantPlayback === cancel) cancelAssistantPlayback = null;
      for (const [event, handler] of listeners) audio.removeEventListener(event, handler);
      if (error) {
        error.speechStarted = playbackStarted || audio.currentTime > 0;
        try { audio.pause(); } catch (_) {}
      }
      URL.revokeObjectURL(audioUrl);
      if (currentTTSAudio === audio) currentTTSAudio = null;
      if (!interrupted && isFinal) {
        onFinal();
      }
      if (error) reject(error);
      else resolve(!interrupted);
    };
    const cancel = () => {
      finish(true);
      try { audio.pause(); } catch (_) {}
    };
    cancelAssistantPlayback = cancel;

    listen('playing', () => {
      if (finished || playbackStarted) return;
      playbackStarted = true;
      try { onStart?.(); } catch (_) {}
    });
    listen('ended', () => finish(false));
    listen('error', (error) => {
      console.error('[Olanga] TTS playback error:', error);
      finish(true, new Error('Speech audio playback failed'));
    });
    // Escape and the wake-word interrupt pause the element rather than calling
    // in here, and a paused element never fires 'ended' — treat it as an
    // interruption so the queue stops instead of waiting forever.
    listen('pause', () => {
      if (!audio.ended) finish(true);
    });

    // Safety: if 'ended' never fires, leave speaking state after estimated duration.
    const onTimeout = () => finish(true, new Error('Speech audio playback timed out'));
    armSpeakingWatchdog(45000, onTimeout);
    listen('loadedmetadata', () => {
      if (finished) return;
      const durationMs = Number.isFinite(audio.duration) && audio.duration > 0
        ? (audio.duration * 1000) / (Number.isFinite(ttsRate) && ttsRate > 0 ? ttsRate : 1) + 2500
        : 45000;
      armSpeakingWatchdog(Math.min(Math.max(durationMs, 5000), 120000), onTimeout);
    });

    try {
      audio.play().catch((error) => {
        console.error('[Olanga] TTS autoplay error:', error);
        finish(true, new Error(error.message || 'Speech audio could not start'));
      });
    } catch (error) {
      finish(true, new Error(error.message || 'Speech audio could not start'));
    }
  });
}

const SPEECH_CHUNK_TARGET_CHARS = 220;

// Magpie synthesizes a whole request before returning any audio, so a long
// reply means a long silence. Splitting on sentence boundaries lets playback
// start after the first sentence while the rest is still being generated.
function splitIntoSpeechChunks(text, targetChars = SPEECH_CHUNK_TARGET_CHARS) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= targetChars) return [clean];

  const sentences = clean.match(/[^.!?…]+[.!?…]+\s*|[^.!?…]+$/g) || [clean];
  const packed = [];
  let current = '';
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece) continue;
    if (!current) {
      current = piece;
    } else if ((`${current} ${piece}`).length <= targetChars) {
      current = `${current} ${piece}`;
    } else {
      packed.push(current);
      current = piece;
    }
  }
  if (current) packed.push(current);

  // A single sentence can still exceed the target; break those on word bounds.
  return packed.flatMap((chunk) => (
    chunk.length <= targetChars * 2 ? [chunk] : splitOnWordBoundaries(chunk, targetChars)
  ));
}

function splitOnWordBoundaries(text, targetChars) {
  const chunks = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    if (current && (`${current} ${word}`).length > targetChars) {
      chunks.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// Bumped for every new Magpie reply so a superseded queue stops itself.
let magpieSpeechSequence = 0;
let speechRequestSequence = 0;
let speechRequestId = 0;
let cancelAssistantAcknowledgement = null;
let cancelAssistantPlayback = null;
let cancelAssistantSynthesis = null;
const magpieAudioCache = new Map();
const MAGPIE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const MAGPIE_CACHE_MAX_ENTRIES = 24;
// Final-response prefetches belong to one waiting turn. Only explicitly
// approved generic receipts can reuse cache; personal speech stays transient.
const preparedAssistantResponses = new WeakMap();
const pendingAssistantResponses = new Set();
const cancelledAssistantResponses = new WeakSet();

function stopAssistantSpeech({ preservePrepared } = {}) {
  if (isTtsMuted) magpieAudioCache.clear();
  speechRequestSequence++;
  magpieSpeechSequence++;
  for (const record of pendingAssistantResponses) if (record.handle !== preservePrepared) record.cancel();
  cancelAssistantAcknowledgement?.();
  if (cancelAssistantSynthesis) cancelAssistantSynthesis();
  if (cancelAssistantPlayback) cancelAssistantPlayback();
  try { synthesis.cancel(); } catch (_) {}
  if (currentTTSAudio) {
    try { currentTTSAudio.pause(); } catch (_) {}
    currentTTSAudio = null;
  }
  clearSpeakingWatchdog();
}

// Start immediately on the local voice. A ready result may replace an
// unstarted acknowledgement. Once audible, always let it finish.
function speakAssistantAcknowledgement(text, signal, { onStart } = {}) {
  const message = String(text || '').trim();
  if (!message || isTtsMuted || isMuted || currentVolume <= 0 || signal?.aborted) {
    return Promise.resolve(false);
  }

  stopAssistantSpeech();
  const sequence = speechRequestSequence;
  return new Promise((resolve) => {
    let utterance;
    let watchdog;
    let settled = false, started = false;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal?.removeEventListener('abort', interrupt);
      if (utterance) {
        utterance.onstart = null;
        utterance.onend = null;
        utterance.onerror = null;
      }
      if (cancelAssistantAcknowledgement === cancel) cancelAssistantAcknowledgement = null;
      resolve(completed);
    };
    const interrupt = () => {
      if (settled) return;
      const ownsSpeech = sequence === speechRequestSequence && cancelAssistantAcknowledgement === cancel;
      finish(false);
      if (ownsSpeech) {
        try { synthesis.cancel(); } catch (_) {}
      }
    };

    const cancel = () => finish(false);
    cancel.yieldToResult = (owner, localVoice = false) => {
      // Windows may already be speaking before the onstart event arrives.
      if (!owner || owner !== signal || owner.aborted || started || settled ||
          cancelAssistantAcknowledgement !== cancel || (localVoice && !utterance?.voice) || synthesis.speaking !== false) return;
      interrupt();
    };
    cancelAssistantAcknowledgement = cancel;
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      utterance = new SpeechSynthesisUtterance(message);
      const voice = pickWindowsVoice();
      if (voice) utterance.voice = voice;
      utterance.rate = Number.isFinite(ttsRate) && ttsRate > 0 ? ttsRate : 1;
      utterance.volume = currentVolume;
      const words = message.split(/\s+/).length;
      const acknowledgementMs = Math.min(12000, Math.max(5000, Math.ceil(words * 450 / utterance.rate + 2000)));
      utterance.onstart = () => {
        if (settled || started || signal?.aborted) return;
        started = true;
        clearTimeout(watchdog);
        watchdog = setTimeout(interrupt, acknowledgementMs);
        try { onStart?.(); } catch (_) {}
      };
      utterance.onend = () => finish(true);
      utterance.onerror = () => finish(false);
      // A silent Windows queue should not hold the real result for the full
      // duration of an acknowledgement. Keep the full allowance once speaking.
      watchdog = setTimeout(() => {
        if (settled || started) return;
        if (synthesis.speaking) {
          clearTimeout(watchdog);
          watchdog = setTimeout(interrupt, acknowledgementMs);
        } else interrupt();
      }, 1500);
      if (signal?.aborted) { interrupt(); return; }
      // The platform default voice can speak while getVoices() is still empty.
      synthesis.speak(utterance);
    } catch (error) {
      console.warn('[Olanga] Acknowledgement speech unavailable:', error.message);
      interrupt();
    }
  });
}

function speechCancelledError() { return Object.assign(new Error('Speech cancelled'), { name: 'AbortError' }); }

function resetMagpieAudio() {
  // Never put credentials in a cache key. Old requests cannot repopulate a
  // cleared map because cacheMagpieAudio checks entry identity on settlement.
  magpieAudioCache.clear();
  magpieUnavailableUntil = 0;
}

function magpieCacheKey(text, voice) {
  return JSON.stringify([voice.voiceName, voice.languageCode, text]);
}

// Short text can still produce seconds of uncompressed audio. Keep one
// in-flight request per key and evict cold, settled WAVs by their actual size.
function cacheMagpieAudio(key, audio, owner) {
  if (magpieAudioCache.size >= MAGPIE_CACHE_MAX_ENTRIES) magpieAudioCache.delete(magpieAudioCache.keys().next().value);
  const entry = { audio, size: 0, owner };
  magpieAudioCache.set(key, entry);
  audio.then(blob => {
    if (magpieAudioCache.get(key) !== entry) return;
    if (blob.size > MAGPIE_CACHE_MAX_BYTES) { magpieAudioCache.delete(key); return; }
    entry.owner = null;
    entry.size = blob.size;
    let bytes = 0;
    for (const record of magpieAudioCache.values()) bytes += record.size;
    for (const [candidate, record] of magpieAudioCache) {
      if (bytes <= MAGPIE_CACHE_MAX_BYTES) break;
      if (record.size) { magpieAudioCache.delete(candidate); bytes -= record.size; }
    }
  }, () => { if (magpieAudioCache.get(key) === entry) magpieAudioCache.delete(key); });
}

function getMagpieAudio(text, voiceConfig, { cache = true, signal } = {}) {
  if (signal?.aborted) return Promise.reject(speechCancelledError());
  const cacheKey = magpieCacheKey(text, voiceConfig);
  const cacheable = cache && text.length <= 180;
  const entry = cacheable && magpieAudioCache.get(cacheKey);
  // A stream may share its own pending audio. Other streams can reuse the
  // completed WAV, but must never depend on a previous turn's cancellation.
  if (entry && (!entry.owner || entry.owner === signal)) {
    magpieAudioCache.delete(cacheKey);
    magpieAudioCache.set(cacheKey, entry);
    return entry.audio;
  }
  const api = window.electronAPI;
  const requestId = globalThis.crypto?.randomUUID?.() || `speech-${Date.now()}-${++speechRequestId}`;
  let timeout, abort, cancelled = false;
  const cancelRemote = () => {
    if (cancelled) return;
    cancelled = true;
    try { api.nvidiaTtsCancel?.(requestId)?.catch?.(() => {}); } catch (_) { /* The window may be closing. */ }
  };
  let request;
  try {
    request = api.nvidiaTtsSynthesize({ requestId, audioFormat: 'pcm16', apiKey: nvidiaApiKey, text,
      voiceName: voiceConfig.voiceName || defaultNvidiaVoiceName, languageCode: voiceConfig.languageCode || 'en-US' });
  } catch (error) { return Promise.reject(error); }
  const interrupted = new Promise((_, reject) => {
    abort = () => { reject(speechCancelledError()); cancelRemote(); };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timeout = setTimeout(() => {
      reject(new Error('Magpie TTS timed out'));
      cancelRemote();
    }, text.length <= 180 ? 8000 : 20000);
  });
  const audio = Promise.race([request, interrupted]).then(result => {
    if (signal?.aborted || result?.cancelled) throw speechCancelledError();
    const audioBytes = result?.pcm ?? decodeBase64ToUint8Array(result?.audioBase64 || '');
    if (!(audioBytes instanceof Uint8Array) || audioBytes.byteLength % 2) throw new Error('Invalid Magpie PCM audio');
    if (!audioBytes.length) throw new Error('Magpie returned empty audio');
    return pcmToWav(audioBytes, 22050, 1, 16);
  }).finally(() => { clearTimeout(timeout); signal?.removeEventListener('abort', abort); });
  if (cacheable) cacheMagpieAudio(cacheKey, audio, signal);
  return audio;
}

// Start only the verified reply's first chunk while its local acknowledgment
// finishes. The opaque handle is consumed once by the normal playback path.
function isReusableAssistantSpeechReceipt(text) {
  // Complete, fixed-format receipts only: no task labels, song titles, memory
  // details, arbitrary app names or generated prose enter this reusable cache.
  const value = String(text || '').trim();
  return value.length > 0 && value.length <= 180 && /^(?:(?:System volume is \d{1,3}(?:\.\d{1,2})?%|System audio is (?:muted|unmuted)|Playback (?:paused|resumed|is already paused)|Music is already playing|Your liked songs are playing now|(?:Spotify|Discord|Chrome|Google Chrome|Edge|Microsoft Edge|Firefox|Notepad|Calculator|Word|Excel|PowerPoint|Outlook|Teams|Slack|Visual Studio Code|File Explorer) is open|It has multiple windows open|Windows kept the current app in front|Muted|Okay)\.(?:\s+|$))+$/i.test(value);
}

function prepareAssistantResponseSpeech(text, { signal, memorySensitive = false } = {}) {
  if (signal?.aborted || isTtsMuted || !text?.trim()) return null;
  const acknowledgement = cancelAssistantAcknowledgement;
  if (ttsEngine !== 'magpie' || Date.now() < magpieUnavailableUntil) {
    acknowledgement?.yieldToResult(signal, true);
    return null;
  }
  if (!nvidiaApiKey) return null;
  const chunks = splitIntoSpeechChunks(text);
  if (!chunks.length) return null;
  const reusable = memorySensitive !== true && isReusableAssistantSpeechReceipt(text);
  if (!reusable && chunks[0].length <= 180) {
    // A repeated reply may already be playable. Peek only, without creating
    // a request or retaining personal text in a prepared-response handle.
    if (acknowledgement && !memorySensitive && magpieAudioCache.size) {
      const key = magpieCacheKey(chunks[0], getSelectedNvidiaVoiceConfig());
      if (magpieAudioCache.get(key)?.size) acknowledgement.yieldToResult(signal);
    }
    return null;
  }
  const voiceConfig = getSelectedNvidiaVoiceConfig(), controller = new AbortController();
  const handle = Object.freeze({});
  const record = { handle, text: String(text), chunk: chunks[0], voiceName: voiceConfig.voiceName, languageCode: voiceConfig.languageCode,
    key: nvidiaApiKey, audio: null, cancelled: false, released: false, signal };
  record.release = () => {
    if (record.released) return;
    record.released = true;
    signal?.removeEventListener('abort', record.cancel);
    pendingAssistantResponses.delete(record);
    preparedAssistantResponses.delete(handle);
    record.text = ''; record.chunk = ''; record.key = ''; record.audio = null;
  };
  record.discard = () => { controller.abort(); record.release(); };
  record.cancel = () => { record.cancelled = true; cancelledAssistantResponses.add(handle); record.discard(); };
  signal?.addEventListener('abort', record.cancel, { once: true });
  preparedAssistantResponses.set(handle, record); pendingAssistantResponses.add(record);
  record.audio = getMagpieAudio(chunks[0], voiceConfig, { cache: reusable, signal: controller.signal });
  // Synthesis may fail before the acknowledgment ends. Keep that same failure
  // for playback's existing fallback instead of issuing another remote request.
  record.audio.then(() => {
    if (!acknowledgement || acknowledgement !== cancelAssistantAcknowledgement || record.released ||
        isTtsMuted || ttsEngine !== 'magpie' || record.key !== nvidiaApiKey || Date.now() < magpieUnavailableUntil) return;
    const voice = getSelectedNvidiaVoiceConfig();
    if (voice.voiceName === record.voiceName && voice.languageCode === record.languageCode) {
      acknowledgement.yieldToResult(signal);
    }
  }).catch(() => {});
  return handle;
}

function discardPreparedAssistantSpeech(handle) {
  preparedAssistantResponses.get(handle)?.cancel();
}

function takePreparedAssistantSpeech(handle, text, chunk, voiceConfig) {
  const record = preparedAssistantResponses.get(handle);
  if (!record) { if (handle) throw speechCancelledError(); return null; }
  if (record.cancelled || record.signal?.aborted || record.text !== String(text) || record.chunk !== chunk ||
      record.key !== nvidiaApiKey || record.voiceName !== voiceConfig.voiceName || record.languageCode !== voiceConfig.languageCode) {
    record.discard(); return null;
  }
  preparedAssistantResponses.delete(handle);
  return record;
}

function prepareAssistantSpeech(text) {
  if (isTtsMuted || ttsEngine !== 'magpie' || !nvidiaApiKey || Date.now() < magpieUnavailableUntil) return;
  getMagpieAudio(text, getSelectedNvidiaVoiceConfig()).catch(() => {});
}

async function speakWithNvidiaTts(text, callback, { onStart, preparedSpeech } = {}) {
  if (!nvidiaApiKey) {
    throw new Error('NVIDIA API key is missing');
  }

  const chunks = splitIntoSpeechChunks(text);
  if (chunks.length === 0) {
    throw new Error('Nothing to speak');
  }

  const voiceConfig = getSelectedNvidiaVoiceConfig();
  const prepared = takePreparedAssistantSpeech(preparedSpeech, text, chunks[0], voiceConfig);
  if (cancelAssistantSynthesis) cancelAssistantSynthesis();
  const token = ++magpieSpeechSequence;
  const requestSequence = speechRequestSequence;
  let interrupted = false;
  const generation = new AbortController();
  let cancelGeneration;
  const cancelled = new Promise(resolve => {
    cancelGeneration = () => { interrupted = true; resolve(null); generation.abort(); };
  });
  cancelAssistantSynthesis = cancelGeneration;
  const isCurrent = () => !interrupted && !prepared?.cancelled && token === magpieSpeechSequence && requestSequence === speechRequestSequence;

  const synthesize = chunk => {
    const audio = getMagpieAudio(chunk, voiceConfig, { signal: generation.signal });
    // Prefetch can fail while the previous chunk is still playing. Handle its
    // rejection now and let the ordered loop recover when it reaches the chunk.
    audio.catch(() => {});
    return audio;
  };

  let finished = false;
  const finishSpeaking = (completed = true) => {
    if (!isCurrent() || finished) return;
    finished = true;
    clearSpeakingWatchdog();
    console.log('[Olanga] Done speaking (Magpie TTS)');
    if (callback) callback(completed);
    else setState(State.IDLE);
  };

  const resumeWithWindows = async (index, error) => {
    if (!isCurrent()) return false;
    magpieUnavailableUntil = Date.now() + MAGPIE_COOLDOWN_MS;
    console.warn('[Olanga] Continuing the remaining reply with Windows TTS:', error.message);
    // Audio has no word boundary timestamps. If part of this chunk was heard,
    // announce the repetition and replay that chunk so no result is omitted.
    const notice = error.speechStarted ? 'The audio was interrupted. Repeating that part. ' : '';
    armSpeakingWatchdog(60000, () => {
      if (!isCurrent()) return;
      if (cancelAssistantPlayback) cancelAssistantPlayback();
      try { synthesis.cancel(); } catch (_) {}
      finishSpeaking(false);
    });
    await speakWithWindowsTts(notice + chunks.slice(index).join(' '), finishSpeaking, { onStart });
    return false; // Preserve the Magpie cooldown after recovery.
  };

  const abandon = (promise) => {
    // Nothing will await a discarded synthesis; swallow its rejection.
    if (promise) promise.catch(() => {});
  };

  try {
  // Always keep the next chunk synthesizing while the current one plays.
  let pending = prepared?.audio || synthesize(chunks[0]);

  for (let index = 0; index < chunks.length; index += 1) {
    let blob;
    try {
      blob = await Promise.race([pending, cancelled]);
    } catch (error) {
      if (!isCurrent()) return true;
      // A reload can cancel the service before the renderer starts unloading.
      // Never hand a cancelled utterance to the fallback voice.
      if (error.name === 'AbortError') { stopAssistantSpeech(); return false; }
      if (index === 0) throw error; // let the Windows fallback take the whole reply
      return resumeWithWindows(index, error);
    }

    if (index === 0) prepared?.release();
    if (!isCurrent()) return true; // a newer reply took over

    pending = index + 1 < chunks.length ? synthesize(chunks[index + 1]) : null;

    let completed;
    try {
      completed = await playSpeechChunk(blob, {
        isFinal: index === chunks.length - 1,
        onFinal: finishSpeaking,
        onStart
      });
    } catch (error) {
      abandon(pending);
      return resumeWithWindows(index, error);
    }

    if (!completed || !isCurrent()) {
      abandon(pending);
      return true;
    }
  }

  return true;
  } finally {
    generation.abort();
    prepared?.release();
    if (cancelAssistantSynthesis === cancelGeneration) cancelAssistantSynthesis = null;
  }
}

function pickWindowsVoice() {
  const voices = synthesis.getVoices() || [];
  if (voices.length === 0) return null;

  const preferredNames = [
    /microsoft zira/i,
    /microsoft david/i,
    /microsoft mark/i,
    /microsoft aria/i,
    /microsoft jenny/i,
    /microsoft.*english/i,
    /narrator/i,
    /^en[-_]?us/i
  ];

  for (const pattern of preferredNames) {
    const match = voices.find(v => pattern.test(v.name) || pattern.test(v.lang || ''));
    if (match) return match;
  }

  return voices.find(v => (v.lang || '').toLowerCase().startsWith('en')) || voices[0];
}

function speakWithWindowsTts(text, callback, { onStart } = {}) {
  const sequence = speechRequestSequence;
  return new Promise((resolve) => {
    let utterance;
    let voiceTimer, startTimer;
    let voiceListener;
    let settled = false;
    let playbackStarted = false;
    const cleanup = () => {
      clearTimeout(voiceTimer);
      clearTimeout(startTimer);
      if (voiceListener) synthesis.removeEventListener('voiceschanged', voiceListener);
      voiceTimer = null;
      voiceListener = null;
    };
    const finish = (completed = true, notify = true) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (utterance) {
        utterance.onstart = null;
        utterance.onend = null;
        utterance.onerror = null;
      }
      if (cancelAssistantPlayback === cancel) {
        cancelAssistantPlayback = null;
        clearSpeakingWatchdog();
      }
      try {
        if (notify && sequence === speechRequestSequence) {
          if (callback) callback(completed);
          else setState(State.IDLE);
        }
      } finally { resolve(completed); }
    };
    // Windows is allowed to omit the cancellation event. Settle the owner
    // ourselves before cancelling native speech, and ignore its late events.
    const cancel = () => finish(false, false);
    if (cancelAssistantPlayback) cancelAssistantPlayback();
    cancelAssistantPlayback = cancel;

    const fail = error => {
      console.error('[Olanga] Windows TTS failed:', error);
      finish(false);
    };

    try {
      synthesis.cancel();
      utterance = new SpeechSynthesisUtterance(text);
      const voice = pickWindowsVoice();
      if (voice) utterance.voice = voice;
      utterance.rate = Number.isFinite(ttsRate) ? ttsRate : 1;
      utterance.volume = isMuted ? 0 : currentVolume;
      utterance.onstart = () => {
        if (settled || playbackStarted || sequence !== speechRequestSequence) return;
        playbackStarted = true;
        clearTimeout(startTimer);
        try { onStart?.(); } catch (_) {}
      };
      utterance.onend = () => {
        console.log('[Olanga] Done speaking (Windows TTS)');
        finish();
      };
      utterance.onerror = (event) => {
        console.error('[Olanga] Windows TTS error:', event.error || event);
        const interrupted = ['canceled', 'interrupted'].includes(event.error);
        finish(false, !interrupted);
      };

      const start = () => {
        // The normal playback watchdog allows a long answer. Fail sooner if
        // Windows never produces audio or a native error, without replaying it.
        startTimer = setTimeout(() => {
          if (settled || playbackStarted || sequence !== speechRequestSequence || synthesis.speaking) return;
          utterance.onstart = utterance.onend = utterance.onerror = null;
          try { synthesis.cancel(); } catch (_) {}
          finish(false);
        }, 4000);
        synthesis.speak(utterance);
      };

      // Voices can load asynchronously on Windows; wait briefly if needed.
      if ((synthesis.getVoices() || []).length === 0) {
        let started = false;
        const retry = () => {
          if (started || settled) return;
          started = true;
          cleanup();
          if (sequence !== speechRequestSequence) { cancel(); return; }
          try {
            const delayedVoice = pickWindowsVoice();
            if (delayedVoice) utterance.voice = delayedVoice;
            start();
          } catch (error) { fail(error); }
        };
        voiceListener = retry;
        synthesis.addEventListener('voiceschanged', retry, { once: true });
        voiceTimer = setTimeout(retry, 250);
      } else {
        start();
      }
    } catch (error) {
      fail(error);
    }
  });
}

// NVIDIA's hosted Magpie worker can be unavailable for stretches at a time, and
// every attempt costs the full request deadline before anything is spoken. After
// a failure, use the Windows voice outright for a while so replies stay instant.
const MAGPIE_COOLDOWN_MS = 5 * 60 * 1000;
let magpieUnavailableUntil = 0;

async function speakWithSelectedEngine(text, callback, { onStart, preparedSpeech } = {}) {
  const sequence = speechRequestSequence;
  let completed = false;
  const finish = (ok = true) => { completed = ok; if (sequence === speechRequestSequence && callback) callback(ok); };
  const options = { preparedSpeech, onStart: () => { if (sequence === speechRequestSequence) onStart?.(); } };
  if (ttsEngine === 'magpie') {
    if (!nvidiaApiKey) {
      throw new Error('Add an NVIDIA API key in Settings to use Magpie TTS, or switch to Windows voice.');
    }

    if (Date.now() < magpieUnavailableUntil) {
      const result = await speakWithWindowsTts(text, finish, options);
      return result === true;
    }

    try {
      const completedWithMagpie = await speakWithNvidiaTts(text, finish, options);
      if (sequence === speechRequestSequence && completedWithMagpie) magpieUnavailableUntil = 0;
      return completed && sequence === speechRequestSequence;
    } catch (err) {
      if (sequence !== speechRequestSequence || err.name === 'AbortError') return false;
      magpieUnavailableUntil = Date.now() + MAGPIE_COOLDOWN_MS;
      console.warn(
        `[Olanga] Magpie TTS failed, using the Windows voice for ${MAGPIE_COOLDOWN_MS / 60000} min:`,
        err.message
      );
      if (typeof showError === 'function') {
        showError('Magpie voice unavailable — using the Windows voice for now');
      }
      const result = await speakWithWindowsTts(text, finish, options);
      return result === true;
    }
  }

  return speakWithWindowsTts(text, finish, options);
}

// Speaks a response then fires a callback once done
async function speakResponseAndThen(text, callback, { onStart, preparedSpeech } = {}) {
  if (preparedSpeech && !preparedAssistantResponses.has(preparedSpeech)) return { status: 'cancelled' };
  stopAssistantSpeech({ preservePrepared: preparedSpeech });
  const sequence = speechRequestSequence;
  if (isTtsMuted) {
    discardPreparedAssistantSpeech(preparedSpeech);
    clearSpeakingWatchdog();
    if (callback) callback();
    else setState(State.IDLE);
    return { status: 'muted' };
  }

  setState(State.SPEAKING);
  armSpeakingWatchdog(60000);
  try {
    const completed = await speakWithSelectedEngine(text, (ok = true) => {
      if (sequence !== speechRequestSequence) return;
      clearSpeakingWatchdog();
      if (ok && callback) callback();
      else setState(State.IDLE);
    }, { onStart, preparedSpeech });
    return { status: sequence !== speechRequestSequence || preparedSpeech && cancelledAssistantResponses.has(preparedSpeech) ? 'cancelled' : completed ? 'completed' : 'failed' };
  } catch (err) {
    if (sequence !== speechRequestSequence) return;
    console.error('[Olanga] TTS failed:', err.message);
    clearSpeakingWatchdog();
    showError(err.message || 'TTS failed');
    setState(State.IDLE);
    return { status: 'failed' };
  } finally { discardPreparedAssistantSpeech(preparedSpeech); }
}

async function speakResponse(text, { onStart, preparedSpeech } = {}) {
  if (preparedSpeech && !preparedAssistantResponses.has(preparedSpeech)) return { status: 'cancelled' };
  stopAssistantSpeech({ preservePrepared: preparedSpeech });
  const sequence = speechRequestSequence;
  if (isTtsMuted) {
    discardPreparedAssistantSpeech(preparedSpeech);
    clearSpeakingWatchdog();
    setState(State.IDLE);
    return { status: 'muted' };
  }

  setState(State.SPEAKING);
  armSpeakingWatchdog(60000);
  try {
    const completed = await speakWithSelectedEngine(text, () => {
      if (sequence !== speechRequestSequence) return;
      clearSpeakingWatchdog();
      setState(State.IDLE);
    }, { onStart, preparedSpeech });
    return { status: sequence !== speechRequestSequence || preparedSpeech && cancelledAssistantResponses.has(preparedSpeech) ? 'cancelled' : completed ? 'completed' : 'failed' };
  } catch (e) {
    if (sequence !== speechRequestSequence) return;
    console.error('[Olanga] TTS failed:', e.message);
    clearSpeakingWatchdog();
    showError(e.message || 'TTS failed');
    setState(State.IDLE);
    return { status: 'failed' };
  } finally { discardPreparedAssistantSpeech(preparedSpeech); }
}

// ============================================
// STREAMED REPLIES
// ============================================

// Speaks a reply sentence by sentence while it is still being generated.
// Stopping speech (Escape, mute, the wake word or a newer reply) ends the
// stream; `done` resolves true only when every sentence has finished.
function createSpeechStream({ onStart } = {}) {
  stopAssistantSpeech();
  const sequence = speechRequestSequence;
  const splitter = OlangaConversation.createSentenceSplitter();
  const voiceConfig = getSelectedNvidiaVoiceConfig();
  const queue = [];
  let received = '', ended = false, started = false, pumping = false, settled = false, failed = false;
  let useWindows = ttsEngine !== 'magpie' || !nvidiaApiKey || Date.now() < magpieUnavailableUntil;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const current = () => sequence === speechRequestSequence;
  const playbackStart = () => {
    if (!current() || started) return;
    started = true;
    try { onStart?.(); } catch (_) {}
  };
  const generation = new AbortController();
  const settle = value => {
    if (settled) return;
    settled = true;
    if (cancelAssistantSynthesis === interrupt) cancelAssistantSynthesis = null;
    queue.length = 0;
    if (!value) generation.abort();
    resolveDone(value);
  };
  const interrupt = () => settle(false);
  cancelAssistantSynthesis = interrupt;

  // Always start the first sentence immediately. A fast reader can finish
  // two short clips before a slow service returns the next one. Only open
  // an extra slot after playback has freed one of the three network slots.
  let slowestMs = 0;
  function prepareAhead() {
    if (useWindows || isTtsMuted || !current() || settled) return;
    const limit = queue[0]?.shortBuffer ? 4 : 3;
    for (let i = 0; i < Math.min(queue.length, limit); i++) {
      const item = queue[i];
      if (item.rejected) break;
      if (item.audio) continue;
      const sent = Date.now();
      item.audio = getMagpieAudio(item.text, voiceConfig, { signal: generation.signal });
      item.audio.then(blob => {
        slowestMs = Math.max(slowestMs, Date.now() - sent);
        // Magpie delivers mono 16-bit PCM at 22050 Hz with a 44-byte WAV header.
        item.durationMs = Math.max(0, blob.size - 44) * 1000 / (22050 * 2);
      }, () => { item.rejected = true; });
    }
  }

  const enqueue = sentences => {
    for (const sentence of sentences) {
      const text = sentence.replace(/[*_`#]+/g, '').trim();
      if (!text) continue;
      queue.push({ text });
    }
    prepareAhead();
    pump();
  };

  async function speakItem(item) {
    if (isTtsMuted) return true;
    if (!started) setState(State.SPEAKING);
    if (!useWindows && item.audio) {
      try {
        const blob = await item.audio;
        if (!current()) return false;
        const rate = Number.isFinite(ttsRate) && ttsRate > 0 ? ttsRate : 1;
        const ahead = (queue[1]?.durationMs ?? item.durationMs) + (queue[2]?.durationMs ?? item.durationMs);
        const playback = playSpeechChunk(blob, { isFinal: false, onFinal() {}, onStart: playbackStart });
        if (slowestMs > Math.max(250, ahead / rate)) {
          item.shortBuffer = true;
          prepareAhead();
        }
        return await playback;
      } catch (error) {
        if (!current()) return false;
        if (error.name === 'AbortError') { stopAssistantSpeech(); return false; }
        useWindows = true;
        generation.abort();
        magpieUnavailableUntil = Date.now() + MAGPIE_COOLDOWN_MS;
        console.warn('[Olanga] Continuing the streamed reply with Windows TTS:', error.message);
      }
    }
    const rate = Number.isFinite(ttsRate) && ttsRate > 0 ? ttsRate : 1;
    armSpeakingWatchdog(Math.min(60000, 4000 + item.text.length * 90 / rate), () => {
      if (cancelAssistantPlayback) cancelAssistantPlayback();
      try { synthesis.cancel(); } catch (_) {}
    });
    try { return await speakWithWindowsTts(item.text, () => {}, { onStart: playbackStart }); }
    finally { if (current()) clearSpeakingWatchdog(); }
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (current() && !settled && queue.length) {
        if (await speakItem(queue[0]) !== true) {
          failed = current();
          settle(false);
          break;
        }
        queue.shift();
        prepareAhead();
      }
    } catch (error) {
      console.warn('[Olanga] Streamed speech stopped:', error.message);
      failed = current();
      settle(false);
    } finally { pumping = false; }
    if (!current()) settle(false);
    else if (ended && !failed && !queue.length) settle(true);
  }

  return {
    done,
    get started() { return started; },
    get failed() { return failed; },
    push(text) {
      if (ended || settled || !current() || typeof text !== 'string' || !text) return;
      received += text;
      enqueue(splitter.push(text));
    },
    // The final reply is authoritative: any tail that never arrived as a
    // partial update is spoken before the stream completes.
    end(finalText) {
      if (!ended) {
        ended = true;
        if (!current() || failed) settle(false);
        else {
          // The parser trims the answer before appending a local follow-up.
          // Ignore only trailing whitespace when matching an already-spoken
          // prefix; changed words must never replay or become a new suffix.
          const prefix = typeof finalText === 'string' && finalText.startsWith(received) ? received : received.trimEnd();
          const tail = typeof finalText === 'string' && finalText.startsWith(prefix) ? finalText.slice(prefix.length) : '';
          enqueue([...splitter.push(tail), ...splitter.flush()]);
        }
      }
      return done;
    },
    cancel() { if (current()) stopAssistantSpeech(); settle(false); }
  };
}

// ============================================
// FOLLOW-UP LISTENING WINDOWS
// ============================================

function startFollowUpWindow(durationMs = FOLLOW_UP_WINDOW) {
  if (followUpTimer) {
    clearTimeout(followUpTimer);
    followUpTimer = null;
  }

  setState(State.LISTENING);
  followUpTimer = setTimeout(() => {
    followUpTimer = null;
    if (currentState === State.LISTENING) {
      setState(State.IDLE);
    }
  }, durationMs);
}

function cancelFollowUpWindow() {
  if (followUpTimer) {
    clearTimeout(followUpTimer);
    followUpTimer = null;
  }
}

function pcmToWav(pcmBytes, sampleRate, numChannels, bitDepth) {
  const byteRate = sampleRate * numChannels * (bitDepth / 8);
  const blockAlign = numChannels * (bitDepth / 8);
  const dataSize = pcmBytes.length;
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);

  function writeString(offset, string) {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  }

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  // Blob snapshots the exact view. Keep just the header separate so large
  // replies never need a second full-size PCM array before playback.
  return new Blob([buffer, pcmBytes], { type: 'audio/wav' });
}

function decodeBase64ToUint8Array(base64Text) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64Text);
  const binary = atob(base64Text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
