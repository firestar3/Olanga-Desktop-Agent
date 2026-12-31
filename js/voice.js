/* ============================================
   OLANGA — VOICE PIPELINE
   Vosk wake word (offline), mic capture, VAD, WAV encoding
   ============================================ */

// ============================================
// VOSK WAKE WORD DETECTION (OFFLINE)
// ============================================
let microphonePreferredDeviceId = (() => { try { return String(localStorage.getItem('olanga_microphone_device') || '').slice(0, 256); } catch (_) { return ''; } })();
let audioInputSwitching = false;
let audioPhraseTest = null;
let audioReplyTesting = false;
let voskModelLoadPromise = null;
let voskLibraryLoadPromise = null;
let separateSpeechWorker = false;
let voskModelCleanup = null;
let voskIdleTimer = null;
let voskModelUsers = 0;
let voskReleaseAfterLoad = false;
let reloadWakeOnCapture = false;
const VOSK_IDLE_RELEASE_MS = 5000;

function loadVoskLibrary(original = false) {
  if (window.Vosk?.Model) return Promise.resolve(window.Vosk);
  if (voskLibraryLoadPromise) return voskLibraryLoadPromise;
  const prepared = !original && window.electronAPI?.hasSpeechWorker === true;
  const first = loadSpeechScript(prepared);
  voskLibraryLoadPromise = (prepared ? first.catch(() => loadSpeechScript(false)) : first)
    .finally(() => { voskLibraryLoadPromise = null; });
  return voskLibraryLoadPromise;
}

function loadSpeechScript(separate) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    // Both paths are local. Typed-only and muted startup load neither.
    script.src = separate ? './build/speech/vosk.js' : './node_modules/vosk-browser/dist/vosk.js';
    script.async = true;
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      script.onload = null; script.onerror = null;
      if (error) { script.remove(); reject(error); }
      else { separateSpeechWorker = separate; resolve(window.Vosk); }
    };
    const timeout = setTimeout(() => finish(new Error('The offline speech library took too long to load. Please try again.')), 15000);
    script.onload = () => finish(window.Vosk?.Model ? null : new Error('The offline speech library is unavailable. Please try again.'));
    script.onerror = () => finish(new Error('The offline speech library could not load. Please try again.'));
    try { document.head.appendChild(script); } catch (error) { finish(error); }
  });
}

function retainVoskModel() {
  voskModelUsers++;
  voskReleaseAfterLoad = false;
  clearTimeout(voskIdleTimer); voskIdleTimer = null;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    voskModelUsers--;
    scheduleIdleVoskRelease();
  };
}

function voskInUse() {
  // A remembered microphone preference is not an active capture lease.
  // Permission denial and device removal leave microphoneRequested true so
  // an explicit retry or devicechange can still recover the original input.
  return voskModelUsers > 0 || (microphoneRequested && !isMicMuted &&
    !!(microphoneResources || microphoneInitPromise || audioInputSwitching));
}

function scheduleIdleVoskRelease() {
  clearTimeout(voskIdleTimer); voskIdleTimer = null;
  voskReleaseAfterLoad = false;
  if (voskInUse()) return;
  // A cancelled offline request may release its lease while the shared model
  // is still loading. Release that late result too, unless another user joined.
  if (!voskModel) { voskReleaseAfterLoad = !!(voskModelLoadPromise || voskLibraryLoadPromise); return; }
  // Brief mute toggles stay instant. A sustained mute releases the worker's
  // model, decoded archive and WASM heap instead of retaining them all day.
  voskIdleTimer = setTimeout(() => {
    voskIdleTimer = null;
    if (voskInUse() || voskModelLoadPromise) return;
    const model = voskModel;
    if (!model || microphoneResources?.recognizer) return;
    reloadWakeOnCapture = microphoneRequested && !isMicMuted;
    retireVoskModel(model);
  }, VOSK_IDLE_RELEASE_MS);
}

// The bundled model may still claim to be ready after its worker stops.
// Remove it before a local retry can borrow the same unresponsive worker.
function retireVoskModel(model, message) {
  if (!model || model !== voskModel) return;
  voskModel = null;
  isVoskReady = false;
  voskModelCleanup?.();
  voskModelCleanup = null;
  window.OlangaOfflineSpeech?.setCommandPreparation?.(null);
  try { model.worker?.terminate(); } catch (_) {}
  const resources = microphoneResources;
  if (message && (resources?.model === model || (resources?.deferWake && !resources.recognizer))) {
    failMicrophoneRecognition(resources, message);
  }
}

function retireStalledVoskModel(model) {
  // The active transcription owns one lease. Protect any independent user.
  if (voskModelUsers > 1) return;
  retireVoskModel(model, 'Offline speech stopped responding. Mute and unmute the microphone to retry.');
}

async function initVosk({ microphone = false } = {}) {
    if (microphone && (isMicMuted || talkOnDemand)) return null;
    voskReleaseAfterLoad = false;
    if (!window.Vosk?.Model) await loadVoskLibrary();
    if (microphone && (isMicMuted || talkOnDemand)) return null;
    clearTimeout(voskIdleTimer); voskIdleTimer = null;
    if (voskModel?.ready) return voskModel;
    if (voskModelLoadPromise) return voskModelLoadPromise;
    console.log('[Olanga] Loading Vosk model from local tar.gz...');
    // The bundled 0.0.8 createModel wrapper does not reject model error events.
    // Observe both events directly, and share one load with the wake-word and
    // optional offline transcription paths. No API key is needed for this model.
    const first = createOfflineModel();
    // If loading a standalone worker is unavailable, retry once with the
    // original embedded worker. Share the retry across all waiting consumers.
    // A model error or timeout must not start a second load.
    const loading = separateSpeechWorker ? first.catch(async error => {
      if (!error.workerStartup) throw error;
      window.Vosk = undefined;
      separateSpeechWorker = false;
      if (microphone && (isMicMuted || talkOnDemand) && !voskModelUsers) return null;
      await loadVoskLibrary(true);
      if (microphone && (isMicMuted || talkOnDemand) && !voskModelUsers) return null;
      return createOfflineModel();
    }) : first;
    voskModelLoadPromise = loading.finally(() => { voskModelLoadPromise = null; });
    return voskModelLoadPromise;
}

function createOfflineModel() {
    return new Promise((resolve, reject) => {
      let model;
      try { model = new window.Vosk.Model('olanga-asset://local/vosk-model-v2.tar.gz', -1); }
      catch (cause) {
        const error = new Error('The offline speech worker could not start.', { cause });
        error.workerStartup = true;
        reject(error);
        return;
      }
      let settled = false;
      const removeFailureListeners = () => {
        model.removeEventListener('error', failed);
        model.worker?.removeEventListener?.('error', workerFailed);
        model.worker?.removeEventListener?.('messageerror', workerFailed);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        model.removeEventListener('load', loaded);
        if (error) {
          removeFailureListeners();
          // terminate() in 0.0.8 assumes a successfully constructed native
          // model; a startup failure must terminate its worker directly.
          try { model.worker.terminate(); } catch (_) {}
          isVoskReady = false;
          reject(error);
          return;
        }
        voskModel = model;
        voskModelCleanup = removeFailureListeners;
        isVoskReady = true;
        if (voskReleaseAfterLoad || (typeof isMicMuted !== 'undefined' && isMicMuted)) scheduleIdleVoskRelease();
        console.log('[Olanga] Vosk model loaded successfully.');
        resolve(model);
      };
      const loaded = event => finish(event.detail?.result ? null : new Error('The offline speech model could not load.'));
      const failed = event => {
        // Vosk forwards late errors for unregistered recognizers to the
        // model. Keep them away from both the listener and any newer turn.
        const id = event?.detail?.recognizerId;
        if (settled && event?.target === model && typeof id === 'string' && id &&
            model.recognizers?.has?.(id) === false) {
          event.stopImmediatePropagation();
          return;
        }
        const error = new Error(event?.detail?.error || event?.message || 'The offline speech worker stopped. Select your speech input again to retry.');
        if (!settled) { finish(error); return; }
        retireVoskModel(model, 'Offline speech stopped. Select your speech input again to retry.');
      };
      const workerFailed = event => {
        if (settled || !separateSpeechWorker) return failed(event);
        const error = new Error('The offline speech worker could not start.');
        error.workerStartup = true;
        finish(error);
      };
      const timeout = setTimeout(() => finish(new Error('The offline speech model took too long to load.')), 45000);
      model.addEventListener('load', loaded);
      model.addEventListener('error', failed);
      model.worker?.addEventListener?.('error', workerFailed);
      model.worker?.addEventListener?.('messageerror', workerFailed);
    });
}

// ============================================
// MICROPHONE + RAW PCM CAPTURE
// ============================================

let microphoneInitPromise = null;
let microphoneResources = null;
const openingMicrophones = new Set();
let microphoneMonitorFrame = null;
const MAX_RECORDING_SECONDS = 60;
let recordingSequence = 0;
let recordingSampleCount = 0;
let microphoneRecoveryNeeded = false;
let microphoneDeviceListenerInstalled = false;
let microphoneRequested = false;
let microphoneResumePromise = null;
let microphoneIdleTimer = null;
let microphoneVisualSubscription = null;
let microphoneScreenObserver = null;

// This preference belongs to this device, like microphone mute. A workspace
// restore or a web request must never switch a manual microphone to always on.
let talkOnDemand = typeof readAudioPreference === 'function' && readAudioPreference('olanga_talk_on_demand', true);
let manualInput = null;

function manualTalkHint() {
  if (!microphoneRequested) return 'Choose on-device speech or add a Gemini key in Settings to talk.';
  if (manualInput?.purpose === 'command') return 'Opening the microphone…';
  const shortcut = typeof pushToTalkStatus !== 'undefined' && pushToTalkStatus.registered ? ' or press ' + pushToTalkStatus.label : '';
  return 'Select Talk' + shortcut + ' to speak. The microphone is off between requests.';
}

// A quiet dictation can already have words before the level detector
// reports speech. Keep Review available through provisional revisions.
function reviewableDictationTurn() {
  return isRecording && recordingInputMode === 'offline-general' && currentState === State.LISTENING &&
    (hasSpokenDuringRecording || liveTranscript.reviewable) ? recordingSequence : 0;
}

function talkButtonAction(review) {
  if (review) return 'Review';
  if (manualInput?.purpose !== 'command') return 'Talk';
  return isRecording && hasSpokenDuringRecording ? 'Send' : 'Cancel';
}

function bindTalkButton(button) {
  if (!button) return;
  // A timeout or shortcut can replace the recording during a press. Match
  // both the original input and its action, even when the label repeats.
  const owner = () => manualInput ?? recordingSequence;
  let pressed = null;
  const remember = () => {
    pressed = { owner: owner(), action: talkButtonAction(reviewableDictationTurn()) };
  };
  button.addEventListener('pointerdown', remember);
  button.addEventListener('pointercancel', () => { pressed = null; });
  button.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.repeat) event.preventDefault();
    else remember();
  });
  button.addEventListener('click', () => {
    const turn = reviewableDictationTurn();
    const changed = pressed && (pressed.owner !== owner() || pressed.action !== talkButtonAction(turn));
    pressed = null;
    if (changed || button.hidden || button.disabled || (!talkOnDemand && !turn)) return;
    return handlePushToTalk();
  });
}

function renderTalkButton() {
  const button = typeof document !== 'undefined' && document.getElementById?.('manualTalkBtn');
  if (!button) return;
  const review = reviewableDictationTurn();
  button.hidden = !microphoneRequested || (!talkOnDemand && !review);
  const command = manualInput?.purpose === 'command';
  button.disabled = isMicMuted || !!manualInput && !command;
  const action = talkButtonAction(review);
  button.textContent = action;
  button.title = isMicMuted ? 'Unmute the microphone to talk' :
    action === 'Review' ? 'Finish listening and review your words' :
    action === 'Send' ? 'Send the recording now' :
    action === 'Cancel' ? 'Cancel voice input' : 'Start voice input';
}

function setTalkOnDemand(enabled) {
  if (typeof enabled !== 'boolean' || enabled === talkOnDemand) return;
  if (audioSetupBusy() || manualInput) throw new Error('Finish the current request or audio check before changing voice activation.');
  talkOnDemand = enabled;
  if (typeof saveAudioPreference === 'function') saveAudioPreference('olanga_talk_on_demand', enabled);
  if (enabled) {
    microphoneRecoveryNeeded = false;
    releaseMicrophoneResources(microphoneResources);
    scheduleIdleVoskRelease();
  } else if (microphoneRequested && !isMicMuted) refreshMicrophoneActivity();
  setState(State.IDLE);
}

function closeManualInput(purpose) {
  if (!manualInput || manualInput.purpose !== purpose) return;
  const owner = manualInput;
  manualInput = null;
  if (microphoneResources?.owner === owner) releaseMicrophoneResources(microphoneResources);
  else if (owner.opening) {
    // Permission can resolve before AudioWorklet.addModule settles. Stop the
    // native track now even when this graph has not been published yet.
    releaseMicrophoneResources(owner.opening);
    owner.opening = null;
  }
  currentRMS = 0;
  renderTalkButton();
  scheduleIdleVoskRelease();
}

async function openManualInput(purpose) {
  if (!talkOnDemand || !microphoneRequested || isMicMuted) throw new Error('Enable speech input and unmute the microphone first.');
  if (manualInput || microphoneResources || audioInputSwitching || audioReplyTesting || audioPhraseTest) {
    throw new Error('The microphone is already in use.');
  }
  // Bind the async device request to one press. Pressing again, muting or
  // switching modes during a permission prompt invalidates its result.
  const owner = manualInput = { purpose };
  const current = () => manualInput === owner && talkOnDemand && !isMicMuted &&
    currentState === State.IDLE && !window.OlangaDesktop?.isBusy?.();
  renderTalkButton();
  try {
    if (purpose === 'check') await initVosk();
    if (!current()) return false;
    const opened = await initializeMicrophoneResources({ quiet: true, canPublish: current, owner });
    if (!current()) return false;
    if (!opened) throw new Error('Couldn’t open the microphone. Check the input in Settings.');
    return true;
  } finally {
    if (manualInput === owner && (!current() || microphoneResources?.owner !== owner)) closeManualInput(purpose);
  }
}

async function startManualCommand() {
  setState(State.IDLE);
  let owner;
  try {
    const opening = openManualInput('command');
    owner = manualInput;
    if (typeof hint !== 'undefined') hint.textContent = manualTalkHint();
    if (owner && window.OlangaWorkspace?.speechInput?.()?.startsWith('offline')) {
      // Start loading during permission and graph setup. startRecording
      // joins this load if the first samples arrive before the model.
      initVosk().catch(() => {}).finally(scheduleIdleVoskRelease);
    }
    if (!await opening || owner !== manualInput) return;
    beginPushToTalk();
  } catch (error) {
    if (owner && owner === manualInput) closeManualInput('command');
    if (!manualInput && (currentState === State.IDLE || currentState === State.LISTENING)) setState(State.IDLE);
    showError(error.message || 'Couldn’t start voice input.');
  }
}

function microphoneVisualsVisible() {
  return (window.OlangaVisibility?.isVisible?.() ?? (typeof document === 'undefined' || !document.hidden)) &&
    (typeof mainScreen === 'undefined' || (!mainScreen?.hidden && !mainScreen?.classList.contains('hidden')));
}

function microphoneMonitorNeeded(resources) {
  // The production endpoint uses sample time and keeps running without frames.
  // Only listening displays a microphone waveform; speaking has its own CSS
  // animation. The legacy analyser still needs frames for its recording VAD.
  return !!resources && !isMicMuted && (!resources.endpoint ||
    (currentState === State.LISTENING && microphoneVisualsVisible()));
}

function refreshMicrophoneMonitor() {
  const resources = microphoneResources;
  const needed = microphoneMonitorNeeded(resources);
  if (needed && isRecording && recordingInputMode === 'offline-general' && localCapture) previewDictation();
  if (typeof waveBars !== 'undefined') {
    waveBars?.classList.toggle('wave-sampled', !!resources?.endpoint && needed &&
      !window.OlangaLiveConversation?.isActive?.() && !window.OlangaLocalSpeech?.isActive?.());
  }
  if (!needed && microphoneMonitorFrame !== null) {
    cancelAnimationFrame(microphoneMonitorFrame); microphoneMonitorFrame = null;
  }
  if (needed && microphoneMonitorFrame === null) monitorAudio();
}

// A Windows device can disappear while Web Audio is suspending or resuming.
// Bound both waits, and never carry a partial command across a replacement.
async function resumeMicrophoneGraph(resources, current, retry = true) {
  let timer, cancel;
  const deadline = new Promise(resolve => {
    cancel = () => resolve(false);
    timer = setTimeout(cancel, 4000);
  });
  resources.cancelResume = cancel;
  try {
    if (await Promise.race([restartAudioClock(resources, current), deadline])) return true;
  } catch (error) {
    // Only a broken audio clock merits another open. Never retry permission
    // failures, aborts, or a user-selected device that isn't available.
    retry = retry && ['Error', 'InvalidStateError', 'OperationError'].includes(error?.name);
  } finally {
    clearTimeout(timer);
    if (resources.cancelResume === cancel) resources.cancelResume = null;
  }
  if (microphoneResources !== resources || !current() || isMicMuted || talkOnDemand || !microphoneRequested) return false;
  const interrupted = currentState === State.LISTENING;
  const reopen = retry && !resources.owner && resources.stream.active !== false;
  window.OlangaLiveConversation?.stop?.();
  releaseMicrophoneResources(resources);
  if (interrupted || currentState === State.IDLE) setState(State.IDLE);
  if (!reopen) {
    showError('The microphone could not resume. Check microphone access and select your speech input again.');
    return false;
  }
  if (interrupted) showError('The microphone had to reconnect. Please repeat your request.');
  return initMicrophone();
}

async function restartAudioClock(resources, current) {
  await resources.suspendPromise;
  if (microphoneResources !== resources || isMicMuted || !current()) return false;
  if (resources.context.state === 'closed') return false;
  // Queue the boundary before restarting the audio clock. Otherwise the
  // first fresh packet can be discarded along with the pre-mute samples.
  const watch = discardLocalSpeechCapture({ beforeResume: true });
  if (microphoneResources !== resources) return false;
  if (resources.context.state === 'suspended') {
    // Multiple mute toggles can overlap one Windows device restart. Keep
    // its native promise, but give each unmute a fresh audio boundary.
    resources.resumePromise ??= Promise.resolve(resources.context.resume()).finally(() => { resources.resumePromise = null; });
    await resources.resumePromise;
  }
  if (microphoneResources !== resources) return false;
  if (isMicMuted) {
    if (resources.context.state === 'running') {
      resources.suspendPromise = Promise.resolve(resources.context.suspend?.()).catch(() => {});
      await resources.suspendPromise;
    }
    return false;
  }
  if (!current() || resources.context.state !== 'running') return false;
  if (resources.flushWhileSuspended) resumeCleanCapture(resources);
  else watch?.();
  refreshMicrophoneMonitor();
  return true;
}

function scheduleIdleMicrophoneRelease() {
  clearTimeout(microphoneIdleTimer); microphoneIdleTimer = null;
  const resources = microphoneResources;
  if (!isMicMuted || !resources) return;
  // Suspension stops Web Audio, but Windows capture and its audio-processing
  // service can keep running. Brief toggles reuse this graph; sustained mute
  // also closes native capture, independently of offline model leases.
  microphoneIdleTimer = setTimeout(() => {
    microphoneIdleTimer = null;
    if (isMicMuted && microphoneResources === resources) releaseMicrophoneResources(resources);
  }, VOSK_IDLE_RELEASE_MS);
}

function refreshCommandPreparation() {
  const resources = microphoneResources;
  const enabled = !isMicMuted && !talkOnDemand && resources?.context?.sampleRate === 16000 &&
    resources.stream?.active !== false && voskModel?.ready &&
    window.OlangaWorkspace?.speechInput?.() === 'offline';
  window.OlangaOfflineSpeech?.setCommandPreparation?.(enabled ? voskModel : null);
}

// At launch, use the same parallel setup as a cold unmute. Mute and
// push-to-talk-only preferences are already applied before this call.
function startConfiguredVoice() {
  if (isMicMuted || talkOnDemand) return initMicrophone();
  microphoneRequested = true;
  return refreshMicrophoneActivity();
}

function refreshMicrophoneActivity() {
  if (isMicMuted) {
    microphoneResumePromise = null;
    microphoneResources?.cancelResume?.();
    refreshCommandPreparation();
    cancelAudioPhraseTest('The microphone was muted.');
    if (manualInput) {
      if (manualInput.purpose === 'live') window.OlangaLiveConversation?.stop?.();
      if (manualInput) closeManualInput(manualInput.purpose);
    }
    // A suspended worklet cannot acknowledge a flush. Invalidate its
    // timer and keep old audio blocked through the next resume.
    if (microphoneResources) holdMicrophoneCapture(microphoneResources);
    currentRMS = 0;
    if (typeof waveBarEls !== 'undefined') updateWaveBars(0);
    refreshMicrophoneMonitor();
    const resources = microphoneResources;
    try {
      if (resources?.context.state === 'running') resources.suspendPromise = Promise.resolve(resources.context.suspend?.()).catch(() => {});
    } catch (_) {}
    scheduleIdleVoskRelease();
    scheduleIdleMicrophoneRelease();
    return;
  }
  if (talkOnDemand) { renderTalkButton(); return; }
  if (!microphoneRequested) { resetMicrophoneRecognition(); return; }
  clearTimeout(microphoneIdleTimer); microphoneIdleTimer = null;
  clearTimeout(voskIdleTimer); voskIdleTimer = null;
  if (microphoneResumePromise) return microphoneResumePromise;
  const pending = (async () => {
    try {
      const existing = microphoneResources;
      const current = () => microphoneResumePromise === pending;
      // Reuse short-mute capture. After a sustained mute, rebuild capture in
      // parallel with the model so push-to-talk need not wait for model load.
      const [, captured] = await Promise.all([
        initVosk({ microphone: true }),
        existing ? resumeMicrophoneGraph(existing, current) : initMicrophone()
      ]);
      if (!current()) return;
      if (isMicMuted || !captured || !microphoneResources) { scheduleIdleVoskRelease(); return; }
      const resources = microphoneResources;
      attachMicrophoneRecognizer(resources);
      if (resources.context.state === 'suspended' && !await resumeMicrophoneGraph(resources, current, false)) return;
      refreshMicrophoneMonitor();
      if (currentState === State.IDLE) setState(State.IDLE);
    } catch (error) {
      if (microphoneResumePromise !== pending || isMicMuted) return;
      if (!isVoskReady && window.OlangaWorkspace?.speechInput?.()?.startsWith('offline')) stopUnavailableSpeechInput();
      showError(error.message || 'Could not start voice input. Select your speech input again to retry.');
    } finally {
      if (microphoneResumePromise === pending) microphoneResumePromise = null;
    }
  })();
  microphoneResumePromise = pending;
  return pending;
}

function installMicrophoneDeviceRecovery() {
  if (microphoneDeviceListenerInstalled || !navigator.mediaDevices?.addEventListener) return;
  microphoneDeviceListenerInstalled = true;
  navigator.mediaDevices.addEventListener('devicechange', () => {
    // Only recover a graph the user already enabled. Never turn voice on, change
    // the selected recognizer, or unmute because a new device appeared.
    if (!microphoneRequested || talkOnDemand || !microphoneRecoveryNeeded || isMicMuted || microphoneInitPromise || microphoneResources) return;
    microphoneRecoveryNeeded = false;
    initMicrophone().then(ok => { if (!ok && microphoneRequested && !microphoneResources) microphoneRecoveryNeeded = true; });
  });
}

// Recognize a quiet, steady noise floor at the end of a local turn.
// Return squared level or zero. Inspect four 16 ms blocks per packet
// so a brief rise in level can reopen the listener.
function quietPacketPower(samples, room = null, broadband = false) {
  if (samples?.length !== 1024) return 0;
  const limit = room && !room.fan ? .25 : .016;
  let energy = 0, high = 0, loudest = 0, quietest = Infinity, peak = 0, last = samples[0];
  for (let i = 0; i < samples.length;) {
    const stop = i + 256;
    let block = 0;
    for (; i < stop; i++) {
      const x = samples[i];
      if (!Number.isFinite(x) || Math.abs(x) > limit) return 0;
      peak = Math.max(peak, Math.abs(x));
      block += x * x;
      high += (x - last) ** 2;
      last = x;
    }
    energy += block;
    loudest = Math.max(loudest, block);
    if (broadband) quietest = Math.min(quietest, block);
  }
  if (room) {
    if (loudest > .36 * energy) return 0;
    if (room.fan && (peak * peak * samples.length < 3 * energy || high < .14 * energy || high > .95 * energy)) return 0;
    if (broadband) {
      // Check each slice of a possible new noise floor without teaching
      // it to the listener. A tone, click or syllable breaks the pause.
      const power = energy / samples.length;
      if (quietest < .16 * energy || high < 1.75 * energy || high > 2.25 * energy ||
          peak * peak < 3 * power || peak * peak > 21 * power) return 0;
      return power;
    }
    // Compare the upper frequencies as well as volume with the steady
    // room measured before the greeting or at a reviewed pause.
    if (peak * peak > 21 * room.power || Math.abs(high / samples.length - room.detail) > .23 * room.detail) return 0;
    return energy / samples.length;
  }
  // The frequency ratio alone can admit a pure mid-band tone. A sine's
  // squared peak is twice its mean power, even at a steady level.
  if (loudest > .325 * energy || peak * peak * samples.length < 2.25 * energy) return 0;
  // Steady fan or ventilation noise carries more energy at low frequencies.
  // Reject clear tones, transients and brighter sounds.
  const soft = peak <= .0025 && energy <= samples.length * .00085 ** 2 && high >= energy && high <= 2.35 * energy;
  const steady = energy <= samples.length * .004 ** 2 && high >= .18 * energy && high <= .8 * energy;
  if (!soft && !steady) return 0;
  return energy / samples.length;
}

function quietCommandTail(chunks) {
  if (chunks.length < 8) return 0;
  let total = 0, min = Infinity, max = 0;
  for (let i = chunks.length - 8; i < chunks.length; ++i) {
    const power = quietPacketPower(chunks[i]);
    if (!power) return 0;
    min = Math.min(min, power);
    max = Math.max(max, power);
    total += power;
  }
  return max <= 1.28 * min ? total / 8 : 0;
}

// A heavily delayed dictation can be waiting behind a second decoder
// that hears only ventilation. Compare the level and high frequencies
// across the last half second before borrowing the same short pause.
function delayedDictationFan(chunks, total, decoded) {
  if (!Number.isSafeInteger(decoded) || decoded < 0 || decoded % FIRST_COMMAND_BLOCK ||
      total - decoded < 4 * FIRST_COMMAND_BLOCK || chunks.length < 8) return 0;
  let power = 0, detail = 0;
  const start = chunks.length - 8;
  for (let i = start; i < chunks.length; i++) {
    const samples = chunks[i];
    if (samples.length !== 1024) return 0;
    let previous = samples[0];
    for (let j = 0; j < samples.length; j++) {
      const x = samples[j];
      power += x * x;
      detail += (x - previous) ** 2;
      previous = x;
    }
  }
  power /= 8192;
  detail /= 8192;
  // Louder rumble can hide a very soft onset. Use the same RMS ceiling
  // as the normal low fan check and start immediately outside that band.
  if (!(power >= .0015 ** 2 && power <= .004 ** 2 && detail >= .18 * power && detail <= .8 * power)) return 0;
  const room = { power, detail, fan: true };
  for (let i = start; i < chunks.length; i++) {
    const measured = quietPacketPower(chunks[i], room);
    if (measured < .8 * power || measured > 1.2 * power) return 0;
  }
  return room;
}

// Only after a native result, at recording stop. Check every remaining
// sample and at least three preceding packets as a reference. Fall back
// to full recognition on level changes, tones, transients or short frames.
function quietAfterSegment(chunks, remaining) {
  if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining > 10 * 1024) return false;
  if (!remaining) return true;
  const count = Math.max(6, Math.ceil(remaining / 1024) + 3);
  if (chunks.length < count) return false;
  let sum = 0, low = Infinity, high = 0, peak = 0, loudest = 0;
  for (let i = chunks.length - count; i < chunks.length; i++) {
    const samples = chunks[i];
    if (samples?.length !== 1024) return false;
    let energy = 0, last = samples[0];
    for (let j = 0; j < samples.length;) {
      // Check short bursts that a packet average could hide.
      const end = j + 128;
      let block = 0, change = 0;
      for (; j < end; j++) {
        const x = samples[j];
        if (!Number.isFinite(x) || Math.abs(x) > .001) return false;
        block += x * x;
        peak = Math.max(peak, Math.abs(x));
        change += (x - last) ** 2;
        last = x;
      }
      if (change < 1.1 * block || change > 2.7 * block) return false;
      loudest = Math.max(loudest, block);
      energy += block;
    }
    low = Math.min(low, energy);
    high = Math.max(high, energy);
    sum += energy;
  }
  const power = sum / (count * 1024);
  return power <= .0005 ** 2 && high <= low * 1.28 && loudest <= 128 * power * 1.38 && peak ** 2 <= 6.25 * power;
}

// A digital gap between loud backgrounds can obscure the next wake.
// Only omit complete zero packets on a fresh, wordless dictation listener.
function silentFanGap(resources, samples, endFrame) {
  if (!resources.wordlessWake || resources.warmWake || resources.trackingInterruption ||
      resources.splitName || resources.submittedFrames < 25600 || resources.wakeGate.quietFrames > 2048 ||
      (samples.length !== 1024 && samples.length !== 2048)) return false;
  const room = resources.endpoint?.idleRoom;
  if (!room || !(room.detail > 0 && room.detail < room.power) || samples.some(x => x !== 0) ||
      window.OlangaWorkspace?.speechInput?.() !== 'offline-general') return false;
  // Verify the fan up to the last nonzero sample. The running room
  // estimate alone can survive several seconds of speech.
  const history = 8192 - samples.length;
  const prior = resources.preRoll?.next(endFrame - 8192, history);
  if (prior?.length !== history) {
    // A stalled worker can outlive the preceding fan in the ring. Only
    // use a check made for this very gap, never for a mixed or later batch.
    const start = resources.queuedFanStart;
    return start > 0 && endFrame - samples.length >= start && endFrame <= start + 2048 &&
      resources.preRoll?.startFrame > endFrame - 8192 && resources.preRoll.startFrame <= start &&
      resources.preRoll.endFrame >= endFrame;
  }
  let end = history;
  while (end >= 4096 && prior[end - 1] === 0) end--;
  // Preserve at least the third complete quiet packet. Longer omissions
  // can make an ordinary initial vowel sound like “hey”. Include any
  // partial trailing silence in the 256 ms fan-history check below.
  if (end < 4096) return false;
  for (let i = end - 4096; i < end; i += 1024) {
    const power = quietPacketPower(prior.subarray(i, i + 1024), room);
    if (power < .8 * room.power || power > 1.2 * room.power) return false;
  }
  return true;
}

// Keep enough trailing silence for Vosk to finalize the last word. After
// that, do not keep waking the worker for digitally silent input. The first
// non-silent packet, however quiet, always goes through in full.
function feedWakeRecognizer(resources, samples, endFrame = resources.frame) {
  const rate = resources.context.sampleRate;
  const free = !isRecording && !isWakeWordCapturing && !audioPhraseTest;
  if (resources.quietTail) {
    // Keep a quiet continuation in the existing ring for up to 640 ms.
    // A changed packet wakes the decoder immediately. Drain from the very
    // first packet in order, including any faint initial consonant.
    if (free && resources.deferWake && resources.trackingInterruption && !resources.replyThroughFrame &&
        currentState === State.THINKING) {
      const start = resources.preRoll.startFrame;
      const room = typeof resources.quietTail === 'object' ? resources.quietTail : null;
      const reference = room?.power ?? resources.quietTail;
      const power = quietPacketPower(samples, room);
      const ceiling = room?.fan ? Math.min(.004 ** 2, 1.15 * reference) : 1.15 * reference;
      if (endFrame - start <= 10 * 1024 && power >= .83 * reference && power <= ceiling &&
          window.OlangaOfflineSpeech?.getStatus?.()?.busy) return;
      if (start < endFrame - samples.length) {
        const first = resources.preRoll.next(start, 1024);
        if (first?.length === 1024) {
          samples = first;
          endFrame = start + first.length;
        }
      }
    }
    resources.quietTail = 0;
  }
  const gate = free && currentState === State.IDLE && resources.wakeGate;
  const silent = free && (!gate || resources.deferWake) && !samples.some(value => value !== 0);
  const restarting = resources.deferWake;
  if (resources.deferWake) {
    if (silent) return;
    attachMicrophoneRecognizer(resources);
  }
  if (!resources.recognizer || resources.roughSuspended) return;
  // A cloud request uses the recording, never the rough transcript, to run
  // actions. Bound this optional queue if the worker falls behind. Retire it
  // at the command boundary instead of dropping timing and reusing stale words.
  if (resources.packetEnds.length >= 32) {
    if (isRecording) {
      resources.roughSuspended = true;
      resetLiveTranscript();
    }
    return;
  }
  let lead = 0;
  if (gate) {
    const rewind = gate.inspect(samples, endFrame);
    if (rewind < 0) return;
    lead = restarting ? Math.ceil(rate * .032) : rewind;
    if (!lead && samples[0] === 0 && rate === 16000 && silentFanGap(resources, samples, endFrame)) {
      resources.fanGapEnd = endFrame;
      if (resources.preRoll.startFrame > endFrame - 8192) {
        // A later conversation should not inherit this one-off check.
        resources.fanGreeting = { until: endFrame + rate * 5 };
      }
      return;
    }
    resources.silenceFrames = 0;
  } else {
    resources.wakeGate?.reset();
    if (silent && resources.silenceFrames >= rate * 1.5) return;
    resources.silenceFrames = silent ? resources.silenceFrames + samples.length : 0;
    // During a local request the listener can start mid-greeting. Give
    // its first analysis windows the original silence before the onset.
    if (restarting && rate === 16000 && resources.trackingInterruption && !resources.replyThroughFrame &&
        currentState === State.THINKING && window.OlangaWorkspace?.speechInput?.() === 'offline') {
      lead = 768; // 48 ms at 16 kHz.
    }
  }
  if (lead > 0) {
    const length = lead + samples.length;
    const buffered = resources.preRoll?.next?.(endFrame - length, length);
    // With a new decoder, only actual digital silence can precede this
    // packet. Never cross a reset, include older speech or invent samples.
    if (buffered?.length === length && (!restarting || buffered.subarray(0, lead).every(value => value === 0))) {
      samples = buffered;
    }
  }
  // The worker clock advances only for submitted samples. Account for
  // suppressed audio, including gaps during replies, on the next input.
  resources.recognizerStartFrame = endFrame - samples.length - resources.submittedFrames;
  resources.submittedFrames += samples.length;
  // vosk-browser returns one result or partialresult per audio packet, in
  // order. Remember only the frame numbers, never an extra copy of the mic.
  const tracked = resources.trackingInterruption ||
    (currentState === State.IDLE && !audioPhraseTest && !isWakeWordCapturing);
  if (free && !tracked) resources.interruptionAudio = true;
  resources.packetEnds.push(isRecording ? -1 : tracked ? endFrame : 0);
  if (resources.packetEnds.at(-1) > 0) resources.wakeSubmittedAt = Date.now();
  resources.recognizer.acceptWaveformFloat(samples, rate);
  return true;
}

function listeningForInterruption() {
  return (currentState === State.SPEAKING || currentState === State.THINKING) &&
    !isRecording && !isWakeWordCapturing && !audioPhraseTest && isBargeInEnabled();
}

function retireStaleInterruption(resources) {
  if ((!resources.trackingInterruption && !resources.interruptionAudio) || listeningForInterruption()) return false;
  // Playback may leave a partial even when every reply has arrived. End
  // the utterance under its original ID before listening for idle wakes.
  const rate = resources.context.sampleRate;
  const short = resources.submittedFrames <= rate * 2;
  // During a long dictation finish the interruption listener may already
  // have decoded real audio. Keep its search graph for the next idle wake
  // only when the outstanding packet (if any) is still accounted for.
  const pending = resources.packetEnds;
  const primed = resources.trackingInterruption && isBargeInEnabled() && !resources.wakeProbe &&
    resources.submittedFrames >= rate * .448 && (pending.length === 0 ||
      (pending.length === 1 && pending[0] > 0 && pending[0] >= resources.preRoll?.startFrame &&
        pending[0] <= resources.preRoll.endFrame));
  const renew = currentState === State.IDLE && (!!resources.nextWake ||
    (short && (resources.warmWake || resources.interruptionAudio || primed)));
  resetMicrophoneRecognition({ deferWake: true, renew });
  return true;
}

// A reply check travels on the same channel as the outstanding result.
// Only delayed input reaches this path. The microphone clock supplies
// the next check, so ordinary listening needs no additional timer.
function checkWakeReply(resources, waiting) {
  const now = Date.now();
  const elapsed = now - resources.wakeSubmittedAt;
  if (elapsed < 1200 || isRecording || voskModelUsers) return false;
  const probe = resources.wakeProbe;
  const checked = probe?.frame === waiting;
  const expired = elapsed >= 8000 && waiting < resources.preRoll.startFrame;
  if (checked && probe.answeredAt == null && !expired) return false;
  if (window.OlangaOfflineSpeech?.getStatus?.()?.busy) return false;
  if (checked && probe.answeredAt != null) {
    if (now - probe.answeredAt < 350 || !canRecoverWake(resources)) return false;
    // The worker answered. Discard the incomplete input and let the
    // existing single reconnect reuse the model and microphone.
    failMicrophoneRecognition(resources);
    return true;
  }
  if (expired) {
    retireVoskModel(resources.model);
    failMicrophoneRecognition(resources, 'Wake word recognition stopped responding. Select your speech input again to retry.');
    return true;
  }
  const recognizer = resources.recognizer;
  if (!checked && currentState === State.IDLE && !resources.trackingInterruption &&
      resources.packetEnds.length === 1 && typeof recognizer?.checkReply === 'function' && canRecoverWake(resources)) {
    resources.wakeProbe = { frame: waiting };
    try { recognizer.checkReply(waiting); } catch { /* Keep the silent-worker deadline. */ }
  }
  return false;
}

function receiveMicrophoneSamples(resources, inputData) {
  if (microphoneResources !== resources || isMicMuted || !(inputData instanceof Float32Array)) return;
  resources.frame += inputData.length;
  if (resources.captureBarrier) { resources.preRoll?.clear(); return; }
  if (resources.wakeTiming?.stopped) return;
  const recordingAtEntry = isRecording;
  const live = window.OlangaLiveConversation;
  if (live?.isActive?.()) {
    resources.preRoll?.clear();
    resources.endpoint?.reset();
    live.acceptSamples(inputData, resources.context.sampleRate);
    return;
  }
  if (window.OlangaLocalSpeech?.isActive?.()) { resources.preRoll?.clear(); return; }
  if (talkOnDemand && !isRecording && !audioPhraseTest) return;
  retireStaleInterruption(resources);
  const waiting = resources.packetEnds?.at(-1);
  const idle = currentState === State.IDLE && !isWakeWordCapturing && !audioPhraseTest;
  // The command and interruption recognizers share a worker. While the
  // command is finishing, let only one interruption packet get ahead of it.
  // Drain from the existing ring even if the reply starts in the meantime.
  const interruptible = listeningForInterruption();
  if (interruptible && !resources.trackingInterruption && currentState === State.THINKING &&
      waiting === undefined && resources.preRoll?.next && window.OlangaOfflineSpeech?.getStatus?.()?.busy) {
    resources.preRoll.clear();
    resources.trackingInterruption = true;
    resources.replyThroughFrame = 0;
    resources.greetingFrame = null;
    resources.nameCheck = null;
  }
  // Spoken acknowledgments can play during THINKING. Never carry any of
  // that playback into the user's next recording, even if it has since ended.
  if (resources.trackingInterruption && (currentState === State.SPEAKING ||
      (typeof cancelAssistantAcknowledgement !== 'undefined' && cancelAssistantAcknowledgement))) {
    resources.replyThroughFrame = resources.frame;
  }
  const tracked = idle || resources.trackingInterruption;
  if (tracked) {
    // Keep one lookback before the pending local command. Reviewed
    // dictation can check that context only on its first word. Once a
    // name is pending, preserve its measured pause in the same ring.
    let retain = waiting, keepContext = false;
    if (idle && waiting > 0) {
      const mode = window.OlangaWorkspace?.speechInput?.();
      if (mode === 'offline') retain = wakeContextStart(resources, waiting);
      else if (mode === 'offline-general' && resources.fanGreeting?.frame) retain = resources.fanGreeting.frame;
      else if (mode === 'offline-general' && resources.splitName) {
        retain = (resources.splitName.name ?? waiting) - 3072;
      } else if (mode === 'offline-general' && resources.wordlessWake && resources.context.sampleRate === 16000) {
        keepContext = true;
      }
    }
    resources.preRoll?.push(inputData, resources.frame, retain, keepContext);
  }
  else if (!isRecording) resources.preRoll?.clear();
  const needsRecognition = currentState === State.IDLE || isWakeWordCapturing || interruptible ||
    (currentState === State.LISTENING && isRecording && !localCapture);
  // At most one wake packet is in flight. If it wakes Olanga, everything
  // after it belongs to the command and need never enter the wake worker.
  const queued = tracked && waiting > 0 && resources.preRoll?.next;
  if (queued && resources.frame - waiting >= resources.context.sampleRate * 1.2 && checkWakeReply(resources, waiting)) return;
  // The decoder can fall behind while the microphone keeps advancing.
  // Check once while the fan is still in the ring. Zero records a failed
  // check until the pending reply. Never keep a second copy of the audio.
  if (queued && idle && !isRecording && !resources.wakeTiming && inputData[0] === 0 && inputData.length === 1024 &&
      resources.context.sampleRate === 16000 && resources.wakeGate && resources.queuedFanStart == null) {
    resources.queuedFanStart = silentFanGap(resources, inputData, resources.frame) ? resources.frame - 1024 : 0;
  }
  if (!queued && !resources.wakeTiming && needsRecognition && isVoskReady && (resources.recognizer || resources.deferWake)) {
    try { feedWakeRecognizer(resources, inputData); }
    catch (_) { failMicrophoneRecognition(resources); }
  }
  if (isRecording && recordingAtEntry) {
    const remaining = Math.max(0, MAX_RECORDING_SECONDS * resources.context.sampleRate - recordingSampleCount);
    const chunk = inputData.slice(0, remaining);
    if (chunk.length) { pcmChunks.push(chunk); recordingSampleCount += chunk.length; localCapture?.push(chunk); }
  }
  if (resources.endpoint) {
    const offline = isRecording && (recordingInputMode === 'offline' || recordingInputMode === 'offline-general');
    const localText = offline && localCapture ? getLiveTranscript() : '';
    const result = resources.endpoint.process(inputData, { recording: isRecording, learnBackground: idle,
      offline, wordsHeard: !!localText,
      dictationChars: recordingInputMode === 'offline-general' ? localText.length : null,
      decodedSamples: liveTranscript.decodedSamples,
      // The last transcript change can lag behind the latest decoded audio.
      captureThrough: recordingInputMode === 'offline-general' ? localCapture?.decodedSamples : undefined,
      consistentWords: liveTranscript.extensions >= 2,
      endDelay: isRecording ? endOfSpeechDelay() : 1500,
      waitMs: typeof followUpTimer !== 'undefined' && followUpTimer ? 12000 : 4000 });
    currentRMS = result.rms * 100;
    // PCM arrives every ~64 ms. A display loop would redraw the same sample
    // 4–10 times, depending on the monitor. Keep capture independent of drawing.
    if (currentState === State.LISTENING && microphoneVisualsVisible()) updateWaveBars(currentRMS);
    if (isRecording && result.speech && !hasSpokenDuringRecording) {
      hasSpokenDuringRecording = true;
      if (talkOnDemand || recordingInputMode === 'offline-general') renderTalkButton();
      if (typeof followUpTimer !== 'undefined' && followUpTimer) { clearTimeout(followUpTimer); followUpTimer = null; }
    }
    if (isRecording && result.cancel) { cancelRecording(); setState(State.IDLE); }
    else if (isRecording && result.stop) stopRecording(result);
  }
  if (resources.wakeTiming?.words && recordingSampleCount >= resources.wakeTiming.lookahead) finishWakeTiming(resources);
  if (isRecording && recordingSampleCount >= MAX_RECORDING_SECONDS * resources.context.sampleRate) stopRecording();
}

function useLegacyMicrophoneProcessor(resources) {
  const processor = resources.context.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = event => { if (resources.processor === processor) receiveMicrophoneSamples(resources, event.inputBuffer.getChannelData(0)); };
  return processor;
}

function replaceCaptureWithLegacy(resources) {
  const previous = resources.processor, replacement = useLegacyMicrophoneProcessor(resources);
  resources.source.disconnect(previous); previous.disconnect();
  previous.onaudioprocess = null; previous.onprocessorerror = null;
  if (previous.port) previous.port.onmessage = null;
  resources.processor = replacement; scriptNode = replacement;
  resources.source.connect(replacement); replacement.connect(resources.gain);
  resumeCleanCapture(resources);
}

function holdMicrophoneCapture(resources) {
  resources.endpoint?.reset();
  clearTimeout(resources.captureFlushTimer);
  resources.captureFlushTimer = null;
  resources.captureFlushSequence = (resources.captureFlushSequence || 0) + 1;
  resources.captureBarrier = resources.captureFlushSequence;
  resources.flushWhileSuspended = false;
  // Retire the old listener now. Even a concurrent model load must wait for
  // fresh audio before publishing a new one or reporting wake readiness.
  resetMicrophoneRecognition();
  return resources.captureBarrier;
}

function resumeCleanCapture(resources) {
  if (resources.context.state === 'suspended' && !isMicMuted) {
    // Both the worklet port and the legacy processor may reset before
    // resume() resolves. Keep readiness gated on the audio clock as well.
    resources.flushWhileSuspended = true;
    return;
  }
  resources.flushWhileSuspended = false;
  clearTimeout(resources.captureFlushTimer);
  resources.captureFlushTimer = null;
  resources.captureBarrier = null;
  resetMicrophoneRecognition();
  if (currentState === State.IDLE && typeof refreshIdleHint === 'function') refreshIdleHint();
  if (listeningPromptVisible && userText.textContent === preparingPrompt && isRecording) userText.textContent = listeningPrompt;
}

// Drop speaker-era buffers and queued recognizer callbacks at both ends of
// local playback. This never changes the microphone or interruption settings.
function discardLocalSpeechCapture({ beforeResume = false } = {}) {
  const resources = microphoneResources;
  if (!resources || isMicMuted) return;
  const id = holdMicrophoneCapture(resources);
  const recover = () => {
    if (microphoneResources !== resources || resources.captureBarrier !== id) return;
    if (isRecording && resources.processor?.port) {
      cancelRecording();
      if (currentState === State.LISTENING) setState(State.IDLE);
      showError('Audio capture was interrupted. Please repeat your request.');
      if (microphoneResources !== resources) return;
    }
    try { replaceCaptureWithLegacy(resources); }
    catch (_) { microphoneRecoveryNeeded = true; releaseMicrophoneResources(resources); showError('Audio capture stopped. Select your speech input again.'); }
  };
  if (!resources.processor?.port) { recover(); return; }
  try { resources.processor.port.postMessage({ type: 'flush', id }); }
  catch (_) { recover(); return; }
  // A suspended audio device may take longer than the worklet timeout.
  // Allow it to restart first. A reply during resume needs no timer.
  const watch = () => {
    if (microphoneResources === resources && resources.captureBarrier === id) {
      resources.captureFlushTimer = setTimeout(recover, 500);
    }
  };
  if (beforeResume) return watch;
  watch();
}

// The rough transcript can shorten the pause and help choose a reply lane.
// A push-to-talk shortcut also requires a separate aligned final result from
// the command recognizer. The stripped display text alone cannot run a step.
let localCapture = null;
let recordingInputMode = null;
// True when the wake boundary could have swallowed a negative. Keep no
// text from the ambient listener and never splice its words into a request.
let wakeNegation = false;
const FIRST_COMMAND_BLOCK = 4096; // One streaming block in offline-speech.js at 16 kHz.
const WAKE_LOOKBACK_MS = 750;

function wakeContextStart(resources, frame) {
  const lookback = Math.ceil(resources.context.sampleRate * WAKE_LOOKBACK_MS / 1000);
  return Math.max(1, frame - lookback);
}
let liveTranscript = { finals: [], partial: '', cached: '', complete: false };

function resetLiveTranscript() {
  liveTranscript = { finals: [], partial: '', cached: '', complete: false };
}

function getLiveTranscript() {
  if (liveTranscript.cached === null) {
    const raw = [...liveTranscript.finals, liveTranscript.partial].join(' ');
    // Only the pause may use an internal gap before a known app.
    // Leading, trailing or multiple gaps can hide a qualifier.
    liveTranscript.complete = /\[unk\]/i.test(raw)
      ? typeof OlangaIntents !== 'undefined' && !!OlangaIntents.canEndAppLaunch?.(raw)
      : null;
    liveTranscript.cached = raw.replace(/\[unk\]/gi, ' ').replace(/\s+/g, ' ').trim();
  }
  return liveTranscript.cached;
}

// The chosen pause (1.5 s by default) ends a spoken request. A complete local
// command in the rough transcript needs only 60% of it, never under 600 ms.
function endOfSpeechDelay() {
  const base = typeof endOfSpeechMs === 'number' && endOfSpeechMs > 0 ? endOfSpeechMs : SILENCE_DURATION;
  // A complete command can be the first clause of a dictated sentence.
  if (recordingInputMode === 'offline-general') return base;
  return liveCommandComplete() ? Math.max(600, Math.round(base * 0.6)) : base;
}

function liveCommandComplete() {
  const text = getLiveTranscript();
  if (liveTranscript.complete === null) {
    liveTranscript.complete = !!text && typeof OlangaIntents !== 'undefined' && !!OlangaIntents.parse(text, window.OlangaWorkspace?.options?.());
  }
  return liveTranscript.complete;
}

// A handoff owns one replacement listener with a new event target. It
// cannot consume audio until it is attached to this same microphone/model.
function discardNextWake(resources) {
  const pending = resources.nextWake;
  resources.nextWake = null;
  try { pending?.recognizer.remove({ discard: true }); } catch (_) {}
}

function releaseMicrophoneResources(resources) {
  if (!resources || resources.released) return;
  resources.released = true;
  resources.cancelResume?.();
  clearWakeTiming(resources);
  cancelWakeRecovery(resources);
  if (audioPhraseTest?.resources === resources) cancelAudioPhraseTest('The microphone changed or disconnected.');
  clearTimeout(resources.captureFlushTimer); resources.captureBarrier = null;
  if (microphoneResources === resources) {
    clearTimeout(microphoneIdleTimer); microphoneIdleTimer = null;
    microphoneResources = null;
    if (manualInput && resources.owner === manualInput) {
      manualInput = null;
      currentRMS = 0;
      renderTalkButton();
    }
    refreshCommandPreparation();
    if (microphoneMonitorFrame !== null) cancelAnimationFrame(microphoneMonitorFrame);
    microphoneMonitorFrame = null;
    cancelRecording();
    scheduleIdleVoskRelease();
  }
  if (resources.owner?.opening === resources) resources.owner.opening = null;
  for (const [track, listener] of resources.trackListeners || []) track.removeEventListener?.('ended', listener);
  if (resources.processor) { resources.processor.onaudioprocess = null; resources.processor.onprocessorerror = null; if (resources.processor.port) resources.processor.port.onmessage = null; }
  resources.preRoll?.clear();
  for (const node of [resources.source, resources.processor, resources.gain, resources.analyser]) {
    try { node?.disconnect(); } catch (_) {}
  }
  discardNextWake(resources);
  try { resources.recognizer?.remove({ discard: true }); } catch (_) {}
  try { resources.stream?.getTracks().forEach(track => track.stop()); } catch (_) {}
  try { if (resources.context?.state !== 'closed') Promise.resolve(resources.context?.close()).catch(() => {}); } catch (_) {}
  if (micStream === resources.stream) micStream = null;
  if (audioContext === resources.context) audioContext = null;
  if (voskRecognizer === resources.recognizer) voskRecognizer = null;
  if (scriptNode === resources.processor) scriptNode = null;
  if (analyser === resources.analyser) analyser = null;
}

function attachMicrophoneRecognizer(resources) {
  if (resources.captureBarrier || (talkOnDemand && resources.owner?.purpose !== 'check')) return;
  if (isRecording && localCapture) { resources.deferWake = true; return; }
  if (isMicMuted || !voskModel?.ready || (resources.recognizer && resources.model === voskModel)) return;
  try { resources.recognizer?.remove({ discard: true }); } catch (_) {}
  resources.deferWake = false;
  resources.submittedFrames = 0;
  resources.wordlessWake = !resources.trackingInterruption;
  resources.queuedFanStart = null;
  resources.fanGreeting = null;
  resources.fanGapEnd = 0;
  resources.silenceFrames = 0;
  resources.packetEnds = [];
  resources.wakeProbe = null;
  resources.roughSuspended = false;
  resources.interruptionAudio = false;
  resources.interruptionRefusal = false;
  if (resources.nextWake?.model !== voskModel) discardNextWake(resources);
  resources.warmWake = !!resources.nextWake;
  resources.recognizer = resources.nextWake?.recognizer ||
    new voskModel.KaldiRecognizer(resources.context.sampleRate, undefined, { wake: true });
  resources.nextWake = null;
  cancelWakeRecovery(resources);
  reloadWakeOnCapture = false;
  resources.recognizerStartFrame = resources.frame || 0;
  resources.model = voskModel;
  const recognizer = resources.recognizer;
  const current = () => microphoneResources === resources && resources.recognizer === recognizer;
  resources.recognizer.setWords(true);
  const receive = (message, final) => {
    if (!current() || retireStaleInterruption(resources)) return;
    const heard = final ? message?.result?.text : message?.result?.partial;
    const firstWord = resources.wordlessWake && !!heard;
    if (heard !== '') resources.wordlessWake = false;
    const timing = resources.wakeTiming;
    if (timing) {
      if (!final || timing.words) return;
      const words = message?.result?.result;
      timing.finished = true;
      timing.lookahead = greetingLookahead(resources, timing, words);
      if (recordingSampleCount < timing.lookahead) timing.words = words;
      else finishWakeTiming(resources, words);
      return;
    }
    const through = resources.packetEnds.shift();
    if (resources.queuedFanStart != null && through >= resources.queuedFanStart + 2048) resources.queuedFanStart = null;
    resources.wakeProbe = null;
    if (isMicMuted || resources.roughSuspended || (through === -1 && !isRecording)) return;
    // A queued interruption or setup sample is never an idle wake command.
    if (through === 0 && currentState === State.IDLE && !audioPhraseTest && !isWakeWordCapturing) return;
    if (through > 0 && !resources.trackingInterruption && (currentState !== State.IDLE || audioPhraseTest || isWakeWordCapturing)) return;
    // Once a whole wake packet has expired, its remaining audio is unsafe.
    // Only a recognized idle greeting merits a notice. Discard everything else.
    if (through > 0 && through < resources.preRoll?.startFrame) {
      const matched = !resources.trackingInterruption && typeof heard === 'string' && heard &&
        Date.now() - lastIdleTime >= 1000 && getWakeVocabulary().idle?.test(heard);
      // When the ongoing request is still finishing, avoid constructing
      // another interruption listener just to decode digital silence.
      // The first nonzero packet opens a fresh listener in the same turn.
      resetMicrophoneRecognition({ deferWake: resources.trackingInterruption && currentState === State.THINKING });
      if (matched) void reportIncompleteWake();
      return;
    }
    if (resources.trackingInterruption && (final || typeof heard !== 'string' || !heard.trim())) {
      resources.greetingFrame = null;
      resources.nameCheck = null;
    }
    const boundary = resources.fanGreeting ? checkFanGreeting(resources, heard, final, through) : through;
    if (boundary !== null) handleVoskResult(heard, final, message?.result?.result, boundary, firstWord && boundary === through);
    if (resources.fanGapEnd && (heard || final)) resources.fanGapEnd = 0;
    if (final && current()) resources.interruptionRefusal = false;
    if (!(through > 0) || !current() || !resources.preRoll?.next) return;
    if (!resources.trackingInterruption && currentState !== State.IDLE) return;
    let frame = through;
    const batch = Math.ceil(resources.context.sampleRate * 0.128);
    while (frame < resources.preRoll.endFrame) {
      const chunk = resources.preRoll.next(frame, batch);
      if (!chunk) break;
      frame += chunk.length;
      try { if (feedWakeRecognizer(resources, chunk, frame)) break; }
      catch (_) { failMicrophoneRecognition(resources); break; }
    }
  };
  resources.recognizer.on('replycheck', message => {
    const probe = resources.wakeProbe;
    if (current() && probe && probe.answeredAt == null && message?.token === probe.frame &&
        resources.packetEnds[0] === probe.frame) probe.answeredAt = Date.now();
  });
  resources.recognizer.on('result', message => receive(message, true));
  resources.recognizer.on('partialresult', message => receive(message, false));
  resources.recognizer.on('error', () => {
    if (!current()) return;
    // Finalizing the greeting can fail independently of the command
    // decoder. Continue with the original boundary, just as on timeout.
    if (resources.wakeTiming) finishWakeTiming(resources);
    else failMicrophoneRecognition(resources);
  });
  if (microphoneResources === resources) {
    voskRecognizer = resources.recognizer;
    refreshCommandPreparation();
  }
}

function cancelWakeRecovery(resources) {
  const retry = resources.wakeRecovery;
  if (!retry) return;
  clearTimeout(retry.timer);
  resources.wakeRecovery = null;
}

// Reconnect a failed listener only on the same user-enabled audio graph.
// Never reopen a device, switch recognition modes or replay missed speech.
function canRecoverWake(resources) {
  return microphoneResources === resources && microphoneRequested && !isMicMuted &&
    !talkOnDemand && !resources.owner && !resources.released && !audioInputSwitching &&
    resources.stream?.active !== false && resources.context?.state !== 'closed';
}

function scheduleWakeRecovery(resources, message) {
  if (!canRecoverWake(resources) || resources.wakeRecovery) return false;
  const now = Date.now();
  if (now >= resources.lastWakeRecovery && now - resources.lastWakeRecovery < 60000) return false;
  const retry = resources.wakeRecovery = {};
  retry.timer = setTimeout(() => recoverWakeRecognition(resources, retry, message), 350);
  return true;
}

// A failed worker can leave capture available for push-to-talk. An explicit
// input change may retry immediately, without restarting a healthy listener.
function retryWakeOnInputChange() {
  const resources = microphoneResources;
  if (!resources || !canRecoverWake(resources) || resources.wakeRecovery || resources.recognizer ||
      resources.deferWake || resources.captureBarrier || audioSetupBusy() || window.OlangaLocalSpeech?.isActive?.()) return;
  const retry = resources.wakeRecovery = {};
  return recoverWakeRecognition(resources, retry, 'Wake word recognition stopped. Mute and unmute the microphone to retry.');
}

async function recoverWakeRecognition(resources, retry, message) {
  if (resources.wakeRecovery !== retry) return;
  if (!canRecoverWake(resources)) { resources.wakeRecovery = null; return; }
  resources.lastWakeRecovery = Date.now();
  try {
    if (!voskModel?.ready) await initVosk({ microphone: true });
    if (resources.wakeRecovery !== retry || !canRecoverWake(resources) || resources.recognizer || !voskModel?.ready) return;
    resources.wakeRecovery = null;
    resetMicrophoneRecognition();
    if (resources.recognizer && currentState === State.IDLE) setState(State.IDLE);
  } catch (_) {
    if (resources.wakeRecovery === retry && canRecoverWake(resources)) {
      if (currentState === State.IDLE) setState(State.IDLE);
      showError(message);
    }
  } finally {
    if (resources.wakeRecovery === retry) resources.wakeRecovery = null;
    scheduleIdleVoskRelease();
  }
}

function failMicrophoneRecognition(resources, message = 'Wake word recognition stopped. Mute and unmute the microphone to retry.') {
  if (audioPhraseTest?.resources === resources) cancelAudioPhraseTest('Local speech recognition stopped. Try the microphone check again after recognition recovers.');
  const recognizer = resources.recognizer;
  resources.recognizer = null;
  resources.packetEnds = [];
  resources.wakeProbe = null;
  resources.trackingInterruption = false;
  resources.interruptionAudio = false;
  resources.deferWake = false;
  resources.quietTail = 0;
  resources.queuedFanStart = null;
  resources.fanGreeting = null;
  resources.fanGapEnd = 0;
  resources.preRoll?.clear();
  discardNextWake(resources);
  resources.wakeGate?.reset();
  if (microphoneResources === resources) window.OlangaOfflineSpeech?.setCommandPreparation?.(null);
  resources.model = null;
  if (voskRecognizer === recognizer) voskRecognizer = null;
  try { recognizer?.remove({ discard: true }); } catch (_) {}
  if (!scheduleWakeRecovery(resources, message)) {
    if (currentState === State.IDLE && microphoneResources === resources) setState(State.IDLE);
    showError(message);
  } else if (currentState === State.IDLE && typeof hint !== 'undefined' && hint) {
    hint.textContent = 'Reconnecting wake word recognition…';
  }
}

function resetMicrophoneRecognition({ deferWake = false, renew = false } = {}) {
  const resources = microphoneResources;
  if (!resources) return;
  resources.quietTail = 0;
  resources.queuedFanStart = null;
  resources.fanGreeting = null;
  resources.fanGapEnd = 0;
  resources.splitName = null;
  clearWakeTiming(resources);
  if (isMicMuted || talkOnDemand) cancelWakeRecovery(resources);
  resources.preRoll?.clear();
  resources.wakeGate?.reset();
  if (isMicMuted && window.OlangaLiveConversation?.isActive?.()) window.OlangaLiveConversation.stop();
  const recognizer = resources.recognizer;
  resources.recognizer = null;
  // A removed worker can no longer acknowledge an in-flight packet. Leaving
  // its boundary here would queue all future idle audio behind it forever.
  resources.packetEnds = [];
  resources.wakeProbe = null;
  resources.trackingInterruption = false;
  resources.interruptionAudio = false;
  // A quiet interruption may never have opened the pending listener.
  // Preserve it only across that transition on the same active graph.
  const canRenew = renew && deferWake && !isMicMuted && !talkOnDemand &&
    resources.context.sampleRate === 16000 && voskModel?.ready;
  if (recognizer || !canRenew || resources.nextWake?.model !== voskModel) discardNextWake(resources);
  if (canRenew && recognizer && resources.model === voskModel) {
    try {
      const next = recognizer?.renewWake?.();
      if (next) resources.nextWake = { model: voskModel, recognizer: next };
    } catch { /* A normal fresh listener can take over instead. */ }
  }
  resources.model = null;
  if (voskRecognizer === recognizer) voskRecognizer = null;
  if (!resources.nextWake) {
    try { recognizer?.remove({ discard: true }); } catch (_) {}
  }
  resources.deferWake = deferWake && !isMicMuted;
  if (!isMicMuted && !resources.deferWake) {
    try { attachMicrophoneRecognizer(resources); }
    catch (_) { failMicrophoneRecognition(resources); }
  }
}

// Selecting cloud input without a key leaves no recognizer the user can
// speak to. Disconnect both published and still-opening streams. Keep the
// mute and activation preferences so a later valid selection restores them.
function stopUnavailableSpeechInput() {
  const wasListening = currentState === State.LISTENING;
  microphoneRequested = false;
  microphoneResumePromise = null;
  microphoneRecoveryNeeded = false;
  microphoneInitPromise = null;
  reloadWakeOnCapture = false;
  if (window.OlangaLiveConversation?.isActive?.()) window.OlangaLiveConversation.stop();
  if (wakeCaptureOpen) closeWakeWordCaptureScreen();
  cancelAudioPhraseTest('Voice input is off.');
  if (manualInput) closeManualInput(manualInput.purpose);
  for (const resources of openingMicrophones) {
    if (resources.stream) releaseMicrophoneResources(resources);
  }
  openingMicrophones.clear();
  releaseMicrophoneResources(microphoneResources);
  if (isRecording) cancelRecording();
  currentRMS = 0;
  scheduleIdleVoskRelease();
  renderTalkButton();
  if (currentState === State.IDLE || (wasListening && currentState === State.LISTENING)) setState(State.IDLE);
}

async function initMicrophone() {
  microphoneRequested = true;
  installMicrophoneDeviceRecovery();
  if (talkOnDemand) {
    renderTalkButton();
    if (currentState === State.IDLE) setState(State.IDLE);
    scheduleIdleVoskRelease();
    return true;
  }
  if (isMicMuted && !microphoneInitPromise) { scheduleIdleVoskRelease(); return true; }
  if (microphoneInitPromise) return microphoneInitPromise;
  if (microphoneResources && microphoneResources.stream.active !== false && microphoneResources.context.state !== 'closed') {
    attachMicrophoneRecognizer(microphoneResources);
    return true;
  }
  releaseMicrophoneResources(microphoneResources);
  // A replacement graph can reuse the same model. Cancel the old graph's
  // idle deadline now. A failed open schedules its own release below.
  clearTimeout(voskIdleTimer); voskIdleTimer = null;
  const pending = initializeMicrophoneResources().finally(() => {
    if (microphoneInitPromise === pending) microphoneInitPromise = null;
    if (!microphoneResources) scheduleIdleVoskRelease();
  });
  microphoneInitPromise = pending;
  return pending;
}

async function initializeMicrophoneResources({ deviceId = microphonePreferredDeviceId, quiet = false, canPublish = () => !talkOnDemand, owner = null } = {}) {
  const resources = { frame: 0, owner };
  // Permission and worklet startup can outlive a speech setting. Check this
  // exact request so a rapid re-enable cannot revive a superseded stream.
  openingMicrophones.add(resources);
  const cancelled = () => !openingMicrophones.has(resources) || (owner && !canPublish());
  try {
    resources.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: 16000 // Vosk works best at 16k
      }
    });
    if (cancelled()) { releaseMicrophoneResources(resources); return false; }
    if (owner) owner.opening = resources;
    resources.trackListeners = [];
    for (const track of resources.stream.getTracks()) {
      track.enabled = !isMicMuted;
      const ended = () => {
        if (microphoneResources !== resources) return;
        const wasListening = currentState === State.LISTENING;
        microphoneRecoveryNeeded = true;
        window.OlangaLiveConversation?.stop?.();
        releaseMicrophoneResources(resources);
        if (wasListening) setState(State.IDLE);
        showError('The microphone disconnected. Reconnect it to recover voice input, or select your speech input again.');
      };
      track.addEventListener?.('ended', ended);
      resources.trackListeners.push([track, ended]);
    }

    resources.context = new AudioContext({ sampleRate: 16000 });
    const sampleRate = resources.context.sampleRate;
    const endpointAPI = typeof OlangaVoiceEndpoint !== 'undefined' ? OlangaVoiceEndpoint : null;
    resources.endpoint = endpointAPI?.createEndpoint({ sampleRate });
    if (!owner) resources.preRoll = endpointAPI?.createPreRoll(sampleRate, WAKE_LOOKBACK_MS, 4000);
    if (resources.preRoll?.next) resources.wakeGate = endpointAPI?.createWakeGate?.(sampleRate);
    console.log(`[Olanga] AudioContext sample rate: ${sampleRate}`);

    attachMicrophoneRecognizer(resources);

    if (!resources.endpoint) {
      resources.analyser = resources.context.createAnalyser();
      resources.analyser.fftSize = 512;
    }

    if (resources.context.audioWorklet?.addModule && typeof AudioWorkletNode === 'function') {
      try {
        await resources.context.audioWorklet.addModule('js/audio-capture-worklet.js');
        if (cancelled()) { releaseMicrophoneResources(resources); return false; }
        resources.processor = new AudioWorkletNode(resources.context, 'olanga-capture');
        const processor = resources.processor;
        processor.port.onmessage = event => {
          if (microphoneResources !== resources || resources.processor !== processor) return;
          if (Number.isSafeInteger(event.data?.flushed)) {
            if (resources.captureBarrier === event.data.flushed) resumeCleanCapture(resources);
            return;
          }
          if (event.data?.gap) {
            if (resources.captureBarrier || window.OlangaLocalSpeech?.isActive?.()) return;
            if (audioPhraseTest) {
              cancelAudioPhraseTest('Audio capture was interrupted. Try the microphone check again.');
              return;
            }
            // Dropped audio must never be submitted as a complete command.
            cancelRecording(); resources.preRoll?.clear();
            window.OlangaLiveConversation?.stop?.('Audio capture was interrupted. Start again when ready.');
            if (currentState === State.LISTENING) setState(State.IDLE);
            resetMicrophoneRecognition();
            showError('Audio capture was interrupted. Please repeat your request.');
            return;
          }
          try { receiveMicrophoneSamples(resources, event.data?.samples); }
          finally { processor.port.postMessage('ack'); }
        };
        resources.processor.onprocessorerror = () => {
          if (microphoneResources !== resources || resources.processor !== processor) return;
          // A failed processor loses the same speech boundary as a capture gap.
          // Never carry its recognition, Live stream or setup check into recovery.
          cancelAudioPhraseTest('Audio capture was interrupted. Try the microphone check again.');
          cancelRecording();
          window.OlangaLiveConversation?.stop?.('Audio capture was interrupted. Start again when ready.');
          if (currentState === State.LISTENING) setState(State.IDLE);
          try {
            replaceCaptureWithLegacy(resources);
            showError('Audio capture recovered. Please repeat the interrupted request.');
          } catch (_) { microphoneRecoveryNeeded = true; releaseMicrophoneResources(resources); showError('Audio capture stopped. Select your speech input again.'); }
        };
      } catch (_) {
        if (cancelled()) { releaseMicrophoneResources(resources); return false; }
        resources.processor = useLegacyMicrophoneProcessor(resources);
      }
    } else resources.processor = useLegacyMicrophoneProcessor(resources);

    resources.source = resources.context.createMediaStreamSource(resources.stream);

    // The sample-clock endpoint already computes RMS for the waveform. Only
    // the legacy endpoint fallback needs a separate analyser/audio graph.
    if (resources.analyser) resources.source.connect(resources.analyser);

    // Connect: source → scriptProcessor → silent output (for PCM capture)
    // Must connect to destination for onaudioprocess to fire, but mute it
    resources.gain = resources.context.createGain();
    resources.gain.gain.value = 0;
    resources.source.connect(resources.processor);
    resources.processor.connect(resources.gain);
    resources.gain.connect(resources.context.destination);

    // Mute may have changed while the worklet module was loading, before this
    // graph was published as micStream and visible to the audio controls.
    for (const track of resources.stream.getTracks()) track.enabled = !isMicMuted;

    // Selecting an input may await Windows permission or graph setup. A new
    // recording/request in that interval retains its original capture graph.
    if (!canPublish()) { releaseMicrophoneResources(resources); return false; }
    // A device can end while addModule/permission setup is still pending.
    // Its ended listener cannot release the unpublished candidate graph.
    if (resources.stream.active === false || resources.stream.getTracks().some(track => track.readyState === 'ended')) {
      if (!microphoneResources) microphoneRecoveryNeeded = true;
      throw new Error('The microphone disconnected before capture was ready.');
    }

    if (owner) owner.opening = null;
    const previous = microphoneResources;
    microphoneResources = resources;
    microphoneRecoveryNeeded = false;
    micStream = resources.stream;
    audioContext = resources.context;
    analyser = resources.analyser || null;
    scriptNode = resources.processor;
    voskRecognizer = resources.recognizer || null;
    refreshCommandPreparation();
    if (previous && previous !== resources) releaseMicrophoneResources(previous);

    console.log('[Olanga] ✅ Microphone initialized');
    // Initialization may finish after a typed request started. Never overwrite
    // its THINKING/SPEAKING/LISTENING state with an unrelated microphone event.
    if (currentState === State.IDLE) setState(State.IDLE);
    if (!microphoneVisualSubscription && window.OlangaVisibility?.subscribe) {
      microphoneVisualSubscription = window.OlangaVisibility.subscribe(refreshMicrophoneMonitor);
    }
    if (!microphoneScreenObserver && typeof MutationObserver === 'function' && typeof mainScreen !== 'undefined' && mainScreen) {
      microphoneScreenObserver = new MutationObserver(refreshMicrophoneMonitor);
      microphoneScreenObserver.observe(mainScreen, { attributes: true, attributeFilter: ['class', 'hidden'] });
    }
    if (isMicMuted) refreshMicrophoneActivity();
    else {
      refreshMicrophoneMonitor();
      // A long disconnect can outlast the warm model. Reopen capture only
      // once, allow push-to-talk immediately, and attach to this graph alone.
      if (!owner && reloadWakeOnCapture && !microphoneResumePromise) {
        initVosk({ microphone: true }).then(model => {
          if (!model || isMicMuted || microphoneResources !== resources) return;
          attachMicrophoneRecognizer(resources);
          if (currentState === State.IDLE) setState(State.IDLE);
        }).catch(error => {
          if (!isMicMuted && microphoneResources === resources) showError(error.message || 'Could not resume wake-word recognition.');
        });
      }
    }
    return true;
  } catch (err) {
    releaseMicrophoneResources(resources);
    console.error('[Olanga] Mic init error:', err);
    if (!quiet && openingMicrophones.has(resources)) showError('Microphone access denied or unavailable.');
    return false;
  } finally {
    openingMicrophones.delete(resources);
  }
}

// ============================================
// VOSK RESULT HANDLER
// ============================================
// Wake settings are replaced as a group on load, add and remove. Compile
// once per settings revision instead of rebuilding patterns on each partial.
let wakeVocabulary;
function getWakeVocabulary() {
  const groups = typeof customWakeWordGroups === 'undefined' ? null : customWakeWordGroups;
  if (wakeVocabulary?.groups === groups) return wakeVocabulary;
  const idle = typeof getActiveWakeWords === 'function' ? getActiveWakeWords() : PRESET_WAKE_WORDS;
  const escape = phrase => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match the first greeting, preferring a longer custom phrase at the
  // same position. A second greeting must not hide an intervening refusal.
  const compile = list => {
    const phrases = [...list].sort((a, b) => b.length - a.length).map(escape);
    return phrases.length ? new RegExp('\\b(?:' + phrases.join('|') + ')\\b', 'i') : null;
  };
  wakeVocabulary = {
    groups, idle: compile(idle), interrupt: compile(getBargeInPhrases()),
    tokens: idle.map(phrase => phrase.toLowerCase().split(/\s+/))
  };
  return wakeVocabulary;
}

// Find the first refusal after a complete greeting, including a split
// apostrophe from wake normalization. Later greetings cannot move the cut
// past this word. Never retain the wake transcript.
function wakeRefusalBoundary(text, match) {
  if (!match) return text.length;
  const end = match.index + match[0].length;
  const offset = text.slice(end).search(/\b(?:no|not|never|don\s*(?:['’]\s*)?t)\b/i);
  return offset < 0 ? text.length : end + offset;
}

// A matched greeting can outlive the available audio under heavy load. Give
// the same fixed notice in the tray without starting a turn or using a provider.
async function reportIncompleteWake() {
  const notice = 'I missed the beginning. Please repeat your request.';
  showError(notice);
  const busy = () => window.OlangaTurns?.isActive?.() || window.OlangaDesktop?.isBusy?.() ||
    (typeof activeTimers !== 'undefined' && activeTimers.some(timer => timer.ringing));
  if (currentState !== State.IDLE || busy() || (typeof document !== 'undefined' && document.querySelector?.('dialog[open]'))) return;
  if (typeof isTtsMuted !== 'undefined' && isTtsMuted) {
    window.OlangaQuietReplies?.missedWake?.(notice);
    return;
  }
  if (typeof speakAssistantAcknowledgement !== 'function' ||
      (typeof isMuted !== 'undefined' && isMuted) || (typeof currentVolume !== 'undefined' && currentVolume <= 0)) return;
  const sequence = recordingSequence;
  setState(State.SPEAKING);
  try { await speakAssistantAcknowledgement(notice); }
  catch { /* The on-screen message remains available. */ }
  finally {
    if (sequence === recordingSequence && currentState === State.SPEAKING && !audioReplyTesting && !busy()) setState(State.IDLE);
  }
}

// The fan can stop while the user says the name. A new noise floor
// needs a verified digital gap, a stable prefix and four consistent
// packets spanning the name's first report. Use it only for this pause.
function changedDictationPause(ring, previous) {
  const { gap, name, prefix, prefixFrame, room } = previous;
  if (!gap || prefix !== 'a or' || name - prefixFrame < 3840 || name - gap > 24000 ||
      !(room.detail > 0 && room.detail < room.power)) return null;
  let min = Infinity, max = 0, sum = 0;
  for (let i = -3; i <= 0; i++) {
    const power = quietPacketPower(ring.next(name + i * 1024, 1024), room, true);
    if (power < .7 * room.power || power > 1.7 * room.power) return null;
    min = Math.min(min, power);
    max = Math.max(max, power);
    sum += power;
  }
  return max <= 1.28 * min ? { power: sum / 4 } : null;
}

// In a loud room the built-in “a olanga” can arrive in pieces. Require
// the name to survive another decoding step, with speech on both sides of
// a measured pause. Only reviewed on-device dictation uses this fallback.
function splitDictationName(resources, previous, text, frame, vocabulary, intro, firstWord) {
  if (!resources?.preRoll || resources.context.sampleRate !== 16000 || !Number.isSafeInteger(frame) ||
      frame <= 0 || resources.model !== voskModel || !voskModel?.ready ||
      window.OlangaWorkspace?.speechInput?.() !== 'offline-general' ||
      !vocabulary.tokens.some(words => words.length === 2 && words[0] === 'a' && words[1] === 'olanga')) return null;
  const ring = resources.preRoll;
  let introFrame;
  if (previous) {
    const valid = previous.vocabulary === vocabulary && previous.recognizer === resources.recognizer &&
      frame > previous.last && frame - previous.last <= 2048 && frame - previous.start <= 16000 &&
      previous.last >= ring.startFrame;
    if (previous.intro && (text === 'a' || text === 'a or')) {
      // The vowel starts its own route. Only a continuous, stable first
      // reading can also supply evidence for a later syllable.
      if (valid && text === 'a or' && !previous.prefix && frame - previous.start >= 3840) introFrame = previous.start;
      previous = null;
    } else if (!valid) return null;
  }
  // Require two nonadjacent loud windows. For a normal packet these
  // are 16 ms each. Check a possible late onset in 4 ms windows so a
  // brief click near the boundary cannot qualify as a syllable.
  function voicedPacket(at, room, length = 1024, pending = false) {
    const samples = ring.next(at, length, pending);
    if (samples?.length !== length) return false;
    const width = length / 4;
    let sum = 0, peak = 0, first = length, last = 0;
    for (let i = 0; i < length; i += width) {
      let energy = 0;
      for (let j = i; j < i + width; j++) {
        const power = samples[j] * samples[j];
        energy += power;
        if (length === 256) peak = Math.max(peak, power);
      }
      sum += energy;
      if (energy >= room.power * 3 * width) {
        first = Math.min(first, i);
        last = i;
      }
    }
    // For the short onset also reject isolated peaks, using the same
    // peak-to-mean power limit as the room measurement.
    return last - first >= 2 * width && Number.isFinite(sum) && sum >= room.power * 6 * length &&
      (length !== 256 || peak * length <= 28 * sum);
  }
  // A plosive can dominate the peak of a short syllable. Limit each
  // sample to six times the room RMS and count loud 4 ms intervals.
  function sustainedOnset(at, room, length = 512, minimum = 6) {
    const samples = ring.next(at, length);
    if (samples?.length !== length) return false;
    const ceiling = 36 * room.power;
    let total = 0, loud = 0, balanced = 0;
    for (let i = 0; i < length; i += 64) {
      let energy = 0, positive = 0;
      for (let j = i; j < i + 64; j++) {
        const x = samples[j];
        if (!Number.isFinite(x)) return false;
        const clipped = Math.min(x * x, ceiling);
        energy += clipped;
        if (length === 256 && x > 0) positive += clipped;
      }
      if (energy >= 3 * room.power * 64) {
        loud++;
        // Two taps can straddle several short windows. For this brief
        // test, require both polarities above the noise in two windows.
        if (length === 256 && Math.min(positive, energy - positive) >= room.power * 64) balanced++;
      }
      total += energy;
    }
    return loud >= minimum && total >= 6 * room.power * length && (length !== 256 || balanced >= 2);
  }
  if ((intro || text === 'a' || text === 'a or' || (previous && text === 'a a')) && !previous?.name) {
    if (previous?.prefix && previous.prefix !== text) return null;
    if (intro && previous && previous.intro !== text) return null;
    // A repeated vowel is a revision, never a wake phrase. Require the
    // first reading to persist for a decoder step before the change.
    if (text === 'a a' && !previous.prefix && frame - previous.start < 3840) return null;
    if (!previous) {
      const room = resources.endpoint?.idleRoom;
      if (!room) return null;
      if (intro && (!vocabulary.tokens.some(words => words.length === 2 && words[0] === 'he' && words[1] === 'olanga') ||
          vocabulary.tokens.some(words => (words.length > 2 && words[0] === 'a' && words[1] === 'a') ||
            (words[0] === 'he' && words[1] !== 'olanga')))) return null;
      // The less specific first reading needs strong speech in two of
      // the last three packets. Keep the usual six-packet window for “a”.
      let needed = intro ? 2 : 1;
      for (let i = 1; i <= (intro ? 3 : 6) && needed; i++) {
        if (voicedPacket(frame - i * 1024, room, 1024, firstWord)) needed--;
      }
      if (needed) return null;
      previous = { vocabulary, recognizer: resources.recognizer, room, start: frame };
      // Only the first words after the gap can carry this evidence.
      if (!intro && resources.fanGapEnd > 0 && frame > resources.fanGapEnd) previous.gap = resources.fanGapEnd;
      if (intro) previous.intro = text;
      if (introFrame) previous.introFrame = introFrame;
    }
    if (!intro && text !== 'a' && !previous.prefix) {
      previous.prefix = text;
      previous.prefixFrame = frame;
    }
  } else if (previous && (text === 'a or langa' || text === 'a or lanka' || text === 'a all anger')) {
    const repeated = text === 'a all anger';
    if (previous.intro) {
      // Only the full, stable sequence can qualify. A direct jump
      // from “he” to a similar name is ordinary speech.
      if (repeated || previous.prefix !== 'a a' || frame - previous.prefixFrame < 3840) return null;
    } else if (repeated !== (previous.prefix === 'a a') || (repeated && previous.last <= previous.prefixFrame)) return null;
    // Let a registered phrase finish before considering an alias.
    if (!previous.name && vocabulary.tokens.some(words =>
      words.length > 3 && words.slice(0, 3).join(' ') === text)) return null;
    if (previous.name && previous.variant !== text) return null;
    previous.variant = text;
    previous.name ??= frame;
    if (frame - previous.name >= 3840) {
      const { name } = previous;
      let room = previous.room, changed = false;
      const quiet = at => {
        const measured = quietPacketPower(ring.next(at, 1024), room, changed);
        return measured >= .8 * room.power && measured <= 1.2 * room.power;
      };
      for (let i = 1; i <= 3; i++) {
        if (quiet(name - i * 1024)) continue;
        room = changedDictationPause(ring, previous);
        if (!room) return null;
        changed = true;
        break;
      }
      // Preserve the entire measured pause if the room changed. A soft
      // first word could otherwise be mistaken for background.
      const cut = name - (changed ? 3072 : 2048);
      // Keep the normal packet test first. For a syllable starting late
      // in packet three or four, also check a window shifted by 32 ms.
      // Its first half must be inside the original four-packet limit.
      const count = Math.min(4, Math.floor((frame - name) / 1024));
      let uninterrupted = true;
      for (let i = 0; i < count; i++) {
        const at = name + i * 1024;
        if (voicedPacket(at, room) && (!changed || sustainedOnset(at, room, 1024))) {
          if (!uninterrupted && (changed || repeated || previous.intro || i === 3)) return null;
          return cut;
        }
        let onset = false;
        if (!repeated && i >= 2 && uninterrupted) {
          const brief = voicedPacket(at + 768, room, 256);
          // After a change in noise, the overlapping syllable must cover
          // three intervals, or all four when its peak is unusually high.
          onset = changed ? sustainedOnset(at + 768, room, 256, brief ? 3 : 4) :
            brief || (previous.intro && at + 1536 <= frame && sustainedOnset(at + 512, room));
        }
        if (onset) {
          if (at + 1536 > frame) {
            // The next reply must still contain the exact same name.
            // Don't read past the audio the decoder has examined.
            previous.last = frame;
            resources.splitName = previous;
            return null;
          }
          if (voicedPacket(at + 512, room) && (!changed || sustainedOnset(at + 512, room, 1024))) return cut;
        }
        uninterrupted = uninterrupted && quiet(at);
      }
      // A two-packet decoder reply can confirm the name at 320 ms.
      // Only a stable revised prefix and an unbroken pause qualify.
      // Use speech already in that reply. Never wait for packet five.
      if (uninterrupted && previous.introFrame && frame - previous.introFrame <= 16000 &&
          name - previous.prefixFrame >= 3840 && frame - name === 5120 &&
          sustainedOnset(frame - 512, room)) return name - 2048;
      return null;
    }
  } else return null;
  previous.last = frame;
  resources.splitName = previous;
  return null;
}

// After a delayed gap, “a” can be misheard as “hey” for one decoder step.
// Check only the first short partial when the fan audio has expired.
// Keep draining at the real worker position and start at the original word.
function checkFanGreeting(resources, text, final, through) {
  const pending = resources.fanGreeting;
  if (!pending.frame && text === '' && through > 0 && through <= pending.until) return through;
  resources.fanGreeting = null;
  if (!(through > 0) || currentState !== State.IDLE || !text || typeof text !== 'string' ||
      resources.trackingInterruption || window.OlangaWorkspace?.speechInput?.() !== 'offline-general') return through;
  const vocabulary = getWakeVocabulary();
  if (!pending.frame) {
    if (final || through > pending.until || !timedGreetingWord(text) || !vocabulary.idle?.test(text) ||
        Date.now() - lastIdleTime < 1000) return through;
    pending.frame = through;
    pending.vocabulary = vocabulary;
  } else {
    if (vocabulary !== pending.vocabulary || vocabulary.idle?.exec(text)?.index !== 0) return through;
    // Vosk can repeat a partial for 240 ms without updating the words.
    if (final || !timedGreetingWord(text) || through - pending.frame >= 3840) return pending.frame;
  }
  resources.fanGreeting = pending;
  return null;
}

// Only the first complete timed greeting can recover a boundary earlier
// than the ordinary lookback. A stale partial, a revised name, or mismatched
// word metadata must never pull older samples into a recording.
function timedDictationStart(resources, matched, text, words, through, frame) {
  if (matched?.index !== 0 || !Number.isSafeInteger(through) || through <= 0 ||
      resources?.context.sampleRate !== 16000 || resources.model !== voskModel || !voskModel?.ready ||
      window.OlangaWorkspace?.speechInput?.() !== 'offline-general' ||
      frame < resources.preRoll.contextStartFrame || frame < wakeContextStart(resources, through)) return false;
  const tokens = text.trim().split(/\s+/);
  if (tokens.length !== words.length) return false;
  let last = 0;
  for (let i = 0; i < tokens.length; i++) {
    const word = words[i];
    if (word?.word !== tokens[i] || !Number.isFinite(word.start) || !Number.isFinite(word.end) ||
        word.start < last || word.end <= word.start) return false;
    last = word.end;
  }
  const end = words[matched[0].split(/\s+/).length - 1]?.end;
  return resources.recognizerStartFrame + Math.ceil(last * 16000) <= through &&
    resources.recognizerStartFrame + Math.ceil(end * 16000) === frame;
}

function handleVoskResult(text, isFinal = false, words, throughFrame, firstWord = false) {
    const split = microphoneResources?.splitName;
    if (split) microphoneResources.splitName = null;
    // Setup speech is local evidence only. It never enters wake-word, assistant,
    // learning, command or provider paths, even if the phrase sounds like a task.
    if (audioPhraseTest) {
      if (!isMicMuted && typeof text === 'string' && text) {
        if (isFinal) { if (audioPhraseTest.finals.length < 32) audioPhraseTest.finals.push(text.slice(0, 500)); audioPhraseTest.partial = ''; }
        else audioPhraseTest.partial = text.slice(0, 500);
      }
      return;
    }
    if (audioInputSwitching || audioReplyTesting) return;
    if (window.OlangaLiveConversation?.isActive?.()) return;
    if (window.OlangaLocalSpeech?.isActive?.()) return;
    if (microphoneResources?.captureBarrier) return;
    if (isMicMuted || typeof text !== 'string' || (wakeCaptureOpen && !isWakeWordCapturing)) return;
    if (!text && (!isRecording || currentState !== State.LISTENING || isWakeWordCapturing)) return;
    if (talkOnDemand && !isRecording) return;

    if (isWakeWordCapturing) {
        handleWakeWordCaptureResult(text, isFinal);
        return;
    }

    if (currentState === State.LISTENING && isRecording) {
        const next = text.trim();
        // An empty revision withdraws only the tentative words, never a
        // preceding final segment such as "do not".
        if (isFinal && next) liveTranscript.finals.push(next);
        const partial = isFinal ? '' : next;
        if ((isFinal && next) || liveTranscript.partial !== partial) {
          if (recordingInputMode === 'offline-general' && localCapture && next !== liveTranscript.partial) {
            // Repeated replies can arrive between microphone packets. Date
            // each revision at its own decoder position, even during catch-up.
            const through = localCapture.decodedSamples, prior = liveTranscript.decodedSamples;
            const previous = liveTranscript.partial;
            const advanced = Number.isSafeInteger(through) && Number.isSafeInteger(prior) && prior > 0 && through - prior >= 4096;
            liveTranscript.extensions = advanced && previous && next.startsWith(previous + ' ') && !next.includes('[')
              ? Math.min(2, (liveTranscript.extensions || 0) + 1) : 0;
            liveTranscript.decodedSamples = through;
          }
          liveTranscript.partial = partial;
          liveTranscript.cached = null;
          if (recordingInputMode === 'offline-general' && localCapture) {
            if (!hasSpokenDuringRecording && !liveTranscript.reviewable && next && !/^(?:\[(?:unk|silence)\]\s*)+$/i.test(next)) {
              liveTranscript.reviewable = true;
              renderTalkButton();
            }
            previewDictation();
          }
        }
        return;
    }

    if (currentState === State.SPEAKING || currentState === State.THINKING) {
        handleBargeIn(text, throughFrame, isFinal);
        return;
    }

    if (currentState !== State.IDLE) return;
    if (Date.now() - lastIdleTime < 1000) return; // 1-second cooldown to prevent immediate re-triggering

    text = text.toLowerCase();
    // Background recognition text is private; never copy it into console logs.

    // Word-boundary match so "they" does not trigger on "hey"
    const vocabulary = getWakeVocabulary();
    const matched = vocabulary.idle?.exec(text);
    const intro = text === 'he' || text === 'he always';
    const recovered = !matched && !isFinal && (split || intro || text === 'a' || text === 'a or')
      ? splitDictationName(microphoneResources, split, text, throughFrame, vocabulary, intro, firstWord) : null;
    if (matched || recovered !== null) {
        console.log('[Olanga] Wake word detected locally.');

        // Start listening on the partial. On-device commands can refine the
        // packet boundary once the wake listener supplies a timed word.
        const wakeWords = Array.isArray(words) ? words : [];
        const limit = wakeRefusalBoundary(text, matched);
        const negativeGreeting = limit < text.length;
        const normalized = text.slice(0, limit).trim().split(/\s+/);
        let wakeEnd = recovered;
        for (const tokens of wakeWords.length ? vocabulary.tokens : []) {
          for (let i = 0; i <= normalized.length - tokens.length; i++) {
            if (!tokens.every((token, n) => normalized[i + n] === token)) continue;
            const end = i + tokens.length;
            const seconds = wakeWords[end - 1]?.end;
            if (!Number.isFinite(seconds) || seconds <= 0) continue;
            const candidate = microphoneResources?.recognizerStartFrame + Math.ceil(seconds * audioContext.sampleRate);
            if (Number.isSafeInteger(candidate) && (!(throughFrame > 0) || candidate <= throughFrame)) {
              wakeEnd = Math.max(wakeEnd ?? 0, candidate);
            }
          }
        }
        const timed = wakeEnd !== null;
        if (!timed && Number.isSafeInteger(throughFrame) && throughFrame > 0) wakeEnd = throughFrame;
        const timeGreeting = recovered !== null || (!isFinal && timedGreetingWord(normalized[0]) && wakeEnd === throughFrame);
        const resources = microphoneResources;
        const start = resources?.preRoll?.startFrame;
        const localTiming = timeGreeting && window.OlangaWorkspace?.speechInput?.() === 'offline';
        // Keep one bit of evidence, never the listener's words. Without a
        // timestamp only the local command decoder can recover the lead-in.
        const lostNegative = negativeGreeting && !timed && !(localTiming && canRefineWake(resources));
        const earlier = wakeEnd !== null && wakeEnd < start && firstWord && isFinal && timed &&
          timedDictationStart(resources, matched, text, wakeWords, throughFrame, wakeEnd);
        const lostStart = wakeEnd !== null && start > 0 && ((wakeEnd < start && !earlier) ||
          (localTiming && start > Math.max(resources.recognizerStartFrame, wakeContextStart(resources, wakeEnd))));
        if (lostNegative || lostStart) {
          resetMicrophoneRecognition();
          void reportIncompleteWake();
          return;
        }
        setState(State.LISTENING);
        if (startRecording({ afterFrame: wakeEnd, timeGreeting, negativeGreeting,
          dictationOrigin: recovered !== null || earlier ? resources : null, earlier }) === false) return;
        if (recordingInputMode === 'cloud' && typeof warmProviderConnection === 'function') warmProviderConnection();

        showListeningPrompt();
    }
}

const listeningPrompt = 'Listening...';
const preparingPrompt = 'Getting the microphone ready…';
const dictationHint = 'Pause to review your words.';
let listeningPromptVisible = false;
let dictationPreview = '';
function showListeningPrompt() {
  if (recordingInputMode === 'offline-general' && typeof hint !== 'undefined') {
    hint.textContent = dictationHint;
    hint.classList?.remove('hidden');
  }
  listeningPromptVisible = true;
  dictationPreview = '';
  userText.textContent = microphoneResources?.captureBarrier ? preparingPrompt : listeningPrompt;
  transcriptUser.classList.remove('hidden');
  transcriptAi.classList.add('hidden');
}

// Show only the current dictation on a visible home screen. The pending
// text is disposable and never becomes conversation history or a command.
function previewDictation() {
  if (!listeningPromptVisible || !microphoneVisualsVisible() ||
      userText.textContent !== (dictationPreview || listeningPrompt)) return;
  const text = [...liveTranscript.finals, liveTranscript.partial].join(' ').trim()
    .replace(/\[(?:unk|silence)\]/gi, '…').replace(/\s+/g, ' ');
  // Keep the beginning (which may include a refusal) and the latest words
  // in view. Full text remains available in the review dialog.
  const preview = text.length > 180
    ? text.slice(0, 60).replace(/\s+\S*$/, '') + ' … ' + text.slice(-110).replace(/^\S*\s+/, '')
    : text;
  if (dictationPreview === preview) return;
  dictationPreview = preview;
  userText.textContent = preview || listeningPrompt;
}

function clearListeningPrompt() {
  if (!listeningPromptVisible) return;
  listeningPromptVisible = false;
  const owned = userText.textContent === (dictationPreview || listeningPrompt) || userText.textContent === preparingPrompt;
  dictationPreview = '';
  if (!owned) return;
  userText.textContent = '';
  transcriptUser.classList.add('hidden');
}

// ============================================
// WAKE-WORD INTERRUPTION (BARGE-IN)
// ============================================

function isBargeInEnabled() {
  // While the user edits a transcript, retire in-flight wake results
  // and stop feeding the interruption decoder until the edit is resolved.
  return !talkOnDemand && typeof bargeInEnabled !== 'undefined' && bargeInEnabled === true &&
    !window.hasTranscriptEdits?.();
}

// Olanga's own voice can reach the microphone, so only a greeting followed by
// a name ("hey olanga") or a multi-word custom phrase interrupts a reply.
// Single words such as "hey" and fuzzy presets such as "a olanga" never do.
function getBargeInPhrases() {
  const custom = typeof getCustomWakePhrases === 'function' ? getCustomWakePhrases() : [];
  // Ordinary speech and other people’s names can resemble a wake phrase.
  // Only an explicit custom phrase may use those aliases to cancel a turn.
  const names = PRESET_WAKE_WORDS.filter(phrase =>
    /^(?:hey|hay|hail) \S/.test(phrase) && !/ (?:along the|longer|alonso)$/.test(phrase));
  return [...names, ...custom.filter(phrase => phrase.split(' ').length >= 2)];
}

// A decoder under load can first report "hey" after the next word
// has already begun. Only restore a short prefix when a clear dip and
// renewed speech both precede the reported boundary.
function earlierInterruptionFrame(resources, first, refusal = false) {
  if (resources.context.sampleRate !== 16000 || !resources.preRoll?.next) return first;
  const begin = first - 4096;
  if (begin < resources.preRoll.startFrame) return first;
  const data = resources.preRoll.next(begin, 4096);
  if (data?.length !== 4096) return first;
  let strong = 0, quiet = 0, voiced = 0, previous = Infinity;
  for (let i = 0; i < data.length;) {
    const end = i + 256;
    let power = 0;
    for (; i < end; i++) power += data[i] * data[i];
    if (!Number.isFinite(power)) return first;
    if (quiet >= 2) {
      if (voiced < 2) voiced = power > strong * .15 ? voiced + 1 : 0;
    } else {
      strong = Math.max(strong, power);
      // A very short refusal can straddle the two 16 ms slices. Only
      // after confirming a negative, measure the whole 32 ms dip as well.
      if (refusal && strong > 256 * .025 ** 2 && previous + power < strong / 8) quiet = 2;
      else if (strong > 256 * .025 ** 2 && power < strong * .04) quiet++;
      else quiet = 0;
      previous = power;
    }
  }
  return voiced >= 2 ? begin : first;
}

// A name may appear several packets after "hey". By then the user may
// already have said "don't". Keep only a frame number in the existing ring.
// Neither a greeting by itself nor a single phonetic guess can interrupt.
function localInterruptionStart(heard, frame) {
  const resources = microphoneResources;
  if (!resources?.trackingInterruption) return null;
  const first = resources.greetingFrame, check = resources.nameCheck;
  resources.greetingFrame = null;
  resources.nameCheck = null;
  if (currentState !== State.THINKING || resources.replyThroughFrame ||
      (typeof cancelAssistantAcknowledgement !== 'undefined' && cancelAssistantAcknowledgement) ||
      !Number.isSafeInteger(frame) || frame <= 0 || !heard.startsWith('hey') ||
      window.OlangaWorkspace?.speechInput?.() !== 'offline' || !window.OlangaOfflineSpeech?.getStatus?.()?.busy) return null;

  // "Hey all" is ordinary speech. If the decoder revises "hey or"
  // into it, keep the boundary only for a subsequent explicit name.
  if (check?.text === 'hey all' && !/^(?:hey all|hey or langa|hey olanga)$/.test(heard)) return null;
  // A frame retained only for a refusal cannot authorize a different name.
  if ((check?.confirmed || check?.text === 'hey lanka') &&
      heard !== check.text && !heard.startsWith(check.text + ' ')) return null;
  if (heard === 'hey' || heard === 'hey or') {
    resources.greetingFrame = first ?? frame;
    if (heard === 'hey or') resources.nameCheck = { text: heard, frame };
    return null;
  }
  if (!first || frame <= first || frame - first > resources.context.sampleRate * 0.75 ||
      first < resources.preRoll.startFrame) return null;
  if (heard === 'hey all' && (check?.text === 'hey or' || check?.text === 'hey all')) {
    resources.greetingFrame = first;
    resources.nameCheck = { text: heard, frame };
    return null;
  }
  // Vosk can revise the second word while the name is still being spoken.
  if (heard === 'hey the' || heard === 'hey to linger') {
    resources.greetingFrame = first;
    return null;
  }
  // A weak name can survive several replies from one decoder step. Do
  // not broaden normal activation. A rushed refusal has to extend a
  // stable name after a full 240 ms step, with a break before the verb.
  if (check?.confirmed && frame > check.confirmed && frame - check.confirmed <= 2048 &&
      frame - check.frame >= 3840 && resources.context.sampleRate === 16000 &&
      heard.startsWith(check.text + ' ') &&
      /^(?:don\s*(?:['’]\s*)?t|do not|never)\b/.test(heard.slice(check.text.length + 1)) &&
      !getWakeVocabulary().interrupt?.test(heard)) {
    const early = earlierInterruptionFrame(resources, first, true);
    return early < first ? { frame: early, refusal: true } : null;
  }
  if (heard === 'hey or langer' || heard === 'hey or lanka' || heard === 'hey lanka') {
    if (check?.text === heard && check.frame > first && frame > check.frame) {
      if (heard === 'hey or langer') return { frame: first };
      if (heard === 'hey or lanka' && !check.confirmed) {
        const early = earlierInterruptionFrame(resources, first);
        if (early < first) return { frame: early };
      }
      resources.greetingFrame = first;
      resources.nameCheck = { text: heard, frame: check.frame, confirmed: frame };
    } else {
      resources.greetingFrame = first;
      resources.nameCheck = { text: heard, frame };
    }
    return null;
  }
  return /^hey (?:olanga|langa|or langa|all anger)$/.test(heard)
    ? { frame: earlierInterruptionFrame(resources, first) } : null;
}

function handleBargeIn(text, throughFrame, isFinal) {
  if (!isBargeInEnabled()) return;
  const heard = normalizeWakePhrase(text);
  const greeting = isFinal ? null : localInterruptionStart(heard, throughFrame);
  const match = greeting === null ? getWakeVocabulary().interrupt?.exec(heard) : null;
  // A weak name cannot interrupt by itself. Keep only the fact that
  // the same utterance included a refusal. The decoder can retract all
  // its partial words before returning a clearer name without "don't".
  const prior = (!match || match.index > 0) && /^hey (?:(?:or )?lan[kg]a|or langer|all anger)\b/.exec(heard);
  const negativeAt = prior ? wakeRefusalBoundary(heard, prior) : heard.length;
  if (greeting === null && !match) {
    if (!isFinal && negativeAt < heard.length && microphoneResources) microphoneResources.interruptionRefusal = true;
    return;
  }
  // A second greeting must not remove an intervening refusal. A custom
  // phrase at the start still takes precedence over a shorter preset.
  const missedRefusal = microphoneResources?.interruptionRefusal ||
    wakeRefusalBoundary(heard, match) < heard.length || (match && negativeAt < match.index);
  const refusalOrigin = greeting?.refusal ? microphoneResources : null;
  // Without a confirmed early boundary only use samples after the entire
  // wake packet. Never reuse a tail that includes speech playback.
  const afterFrame = greeting?.frame ?? (currentState === State.THINKING && microphoneResources?.trackingInterruption &&
    Number.isSafeInteger(throughFrame) && throughFrame > microphoneResources.replyThroughFrame ? throughFrame : null);
  console.log('[Olanga] Wake word heard during a reply; interrupting.');
  // Stopping speech alone leaves a streamed Gemini turn running; cancel the
  // request the same way push-to-talk and Escape do so late chunks cannot
  // overwrite the next listen.
  if (typeof interruptAssistantForFollowUp === 'function') interruptAssistantForFollowUp();
  else if (typeof cancelAssistantRequest === 'function') cancelAssistantRequest();
  else if (typeof stopAssistantSpeech === 'function') stopAssistantSpeech();
  if (followUpTimer) { clearTimeout(followUpTimer); followUpTimer = null; }
  // The interruption packet itself is outside the new recording. An
  // unverified tail could reverse "don't play" into "play".
  if (missedRefusal) {
    resetMicrophoneRecognition();
    setState(State.IDLE);
    void reportIncompleteWake();
    return;
  }
  setState(State.LISTENING);
  if (startRecording({ afterFrame, localPreRollOnly: true, refusalOrigin }) === false) return;
  if (recordingInputMode === 'cloud' && typeof warmProviderConnection === 'function') warmProviderConnection();
  showListeningPrompt();
}

// Push-to-talk works like the wake word: it interrupts a reply or a pending
// request, and a second press while listening sends what was said so far.
function handlePushToTalk() {
  if (window.hasTranscriptEdits?.()) {
    window.electronAPI?.expandWindow?.();
    return;
  }
  if (window.OlangaLiveConversation?.isActive?.()) { window.OlangaLiveConversation.stop(); return; }
  if (wakeCaptureOpen || window.OlangaDesktop?.isBusy?.()) return;
  if (currentState === State.LISTENING && isRecording) {
    if (hasSpokenDuringRecording || reviewableDictationTurn()) stopRecording();
    else { cancelRecording(); setState(State.IDLE); }
    return;
  }
  if (talkOnDemand && manualInput) {
    if (manualInput.purpose === 'command') { closeManualInput('command'); setState(State.IDLE); }
    return;
  }
  if (isMicMuted || (talkOnDemand ? !microphoneRequested : !micStream || micStream.active === false)) {
    window.electronAPI?.expandWindow?.();
    document.getElementById('textCommandInput')?.focus();
    showError(isMicMuted ? 'The microphone is muted. Type your request, or unmute to talk.' : 'Voice input is off. Type your request, or choose a speech input in Settings.');
    return;
  }
  if (currentState === State.SPEAKING || currentState === State.THINKING) {
    if (typeof interruptAssistantForFollowUp === 'function') interruptAssistantForFollowUp();
    else if (typeof cancelAssistantRequest === 'function') cancelAssistantRequest();
    else if (typeof stopAssistantSpeech === 'function') stopAssistantSpeech();
  }
  if (followUpTimer) { clearTimeout(followUpTimer); followUpTimer = null; }
  if (talkOnDemand) return startManualCommand();
  beginPushToTalk();
}

function beginPushToTalk() {
  setState(State.LISTENING);
  if (startRecording({ pushToTalk: true }) === false) { closeManualInput('command'); return; }
  if (recordingInputMode === 'cloud' && typeof warmProviderConnection === 'function') warmProviderConnection();
  if (talkOnDemand && recordingInputMode !== 'offline-general' && typeof hint !== 'undefined') {
    hint.textContent = 'Speak now. Pause to send automatically.';
  }
  showListeningPrompt();
}

// ============================================
// CUSTOM WAKE WORD CAPTURE (type + 5 utterances)
// ============================================

const WAKE_CAPTURE_TARGET = 5;
let wakeCaptureSamples = [];
let wakeCaptureIntended = '';
let wakeCapturePhase = 'type'; // 'type' | 'record'
let wakeCaptureOpen = false;
let wakeCaptureLastAccepted = '';
let wakeCaptureLastAcceptedAt = 0;

function getWakeCaptureEls() {
  return {
    screen: document.getElementById('wakeWordCaptureScreen'),
    title: document.getElementById('wakeCaptureTitle'),
    progress: document.getElementById('wakeCaptureProgress'),
    status: document.getElementById('wakeCaptureStatus'),
    heard: document.getElementById('wakeCaptureHeard'),
    samples: document.getElementById('wakeCaptureSamples'),
    typeStep: document.getElementById('wakeCaptureTypeStep'),
    recordStep: document.getElementById('wakeCaptureRecordStep'),
    intendedInput: document.getElementById('wakeCaptureIntendedInput'),
    continueBtn: document.getElementById('wakeCaptureContinueBtn'),
    cancelBtn: document.getElementById('wakeCaptureCancelBtn'),
    doneBtn: document.getElementById('wakeCaptureDoneBtn')
  };
}

function renderWakeCaptureUi() {
  const els = getWakeCaptureEls();
  if (!els.samples) return;

  if (els.typeStep && els.recordStep) {
    els.typeStep.classList.toggle('hidden', wakeCapturePhase !== 'type');
    els.recordStep.classList.toggle('hidden', wakeCapturePhase !== 'record');
  }

  if (wakeCapturePhase === 'type') {
    if (els.title) els.title.textContent = 'Type your wake word';
    if (els.status) els.status.textContent = 'Enter the phrase you want Olanga to listen for.';
    if (els.progress) els.progress.textContent = '';
    return;
  }

  const count = wakeCaptureSamples.length;
  if (els.title) els.title.textContent = `Say “${wakeCaptureIntended}”`;
  if (els.progress) els.progress.textContent = `${count} / ${WAKE_CAPTURE_TARGET}`;
  if (els.status) {
    if (count >= WAKE_CAPTURE_TARGET) {
      els.status.textContent = 'All set — saving your typed phrase plus spoken variations.';
    } else {
      els.status.textContent = `Say “${wakeCaptureIntended}” clearly (${WAKE_CAPTURE_TARGET - count} left).`;
    }
  }

  els.samples.innerHTML = '';
  const typedItem = document.createElement('div');
  typedItem.className = 'wake-capture-sample is-intended';
  typedItem.textContent = `Typed: “${wakeCaptureIntended}”`;
  els.samples.appendChild(typedItem);

  wakeCaptureSamples.forEach((phrase, index) => {
    const item = document.createElement('div');
    item.className = 'wake-capture-sample';
    item.textContent = `${index + 1}. “${phrase}”`;
    els.samples.appendChild(item);
  });

  if (els.doneBtn) {
    els.doneBtn.disabled = count < WAKE_CAPTURE_TARGET;
  }
}

function handleWakeWordCaptureResult(text, isFinal) {
  if (wakeCapturePhase !== 'record') return;

  const normalized = normalizeWakePhrase(text);
  if (!normalized) return;

  const els = getWakeCaptureEls();
  if (els.heard) {
    els.heard.textContent = normalized;
  }

  // Only commit final utterances so partials don't burn a take.
  if (!isFinal) return;
  if (wakeCaptureSamples.length >= WAKE_CAPTURE_TARGET) return;

  // Ignore empty/very short finals and rapid duplicates from the same utterance.
  if (normalized.length < 2) return;
  const now = Date.now();
  if (
    normalized === wakeCaptureLastAccepted
    && now - wakeCaptureLastAcceptedAt < 1800
  ) {
    return;
  }

  wakeCaptureLastAccepted = normalized;
  wakeCaptureLastAcceptedAt = now;
  wakeCaptureSamples.push(normalized);
  console.log(`[Olanga] Wake capture sample ${wakeCaptureSamples.length} accepted.`);
  renderWakeCaptureUi();

  resetMicrophoneRecognition();

  if (wakeCaptureSamples.length >= WAKE_CAPTURE_TARGET) {
    finishWakeWordCapture();
  }
}

function beginWakeWordRecording() {
  const els = getWakeCaptureEls();
  const typed = normalizeWakePhrase(els.intendedInput?.value || '');
  if (talkOnDemand) { showError('Turn off push-to-talk only before recording a wake word.'); return; }
  if (isMicMuted) { showError('Unmute the microphone before recording a wake word.'); return; }
  if (typed.length < 2) {
    showError('Type a wake word of at least 2 characters first.');
    els.intendedInput?.focus();
    return;
  }

  if (!isVoskReady || !voskRecognizer) {
    showError('Wake word model is still loading. Try again in a moment.');
    return;
  }

  wakeCaptureIntended = typed;
  wakeCaptureSamples = [];
  wakeCaptureLastAccepted = '';
  wakeCaptureLastAcceptedAt = 0;
  wakeCapturePhase = 'record';
  isWakeWordCapturing = true;

  if (els.heard) els.heard.textContent = 'Listening…';
  if (els.doneBtn) els.doneBtn.disabled = true;
  renderWakeCaptureUi();

  resetMicrophoneRecognition();
}

function openWakeWordCaptureScreen() {
  if (typeof interruptAssistantForFollowUp === 'function') interruptAssistantForFollowUp();
  else if (typeof cancelAssistantRequest === 'function') cancelAssistantRequest();
  else if (typeof stopAssistantSpeech === 'function') stopAssistantSpeech();
  wakeCaptureOpen = true;
  wakeCaptureSamples = [];
  wakeCaptureIntended = '';
  wakeCapturePhase = 'type';
  wakeCaptureLastAccepted = '';
  wakeCaptureLastAcceptedAt = 0;
  isWakeWordCapturing = false; // don't feed Vosk until recording step

  // Pause normal assistant wake detection / UI.
  if (currentState === State.LISTENING) {
    try { cancelRecording(); } catch (_) {}
  }
  if (currentState === State.SPEAKING) {
    try { if (currentTTSAudio) currentTTSAudio.pause(); } catch (_) {}
    currentTTSAudio = null;
    try { synthesis.cancel(); } catch (_) {}
  }
  setState(State.IDLE, true);

  if (typeof screens === 'object' && screens) {
    Object.keys(screens).forEach((key) => {
      if (screens[key]) screens[key].classList.add('hidden');
    });
  }
  const floatingIconsWrapper = document.querySelector('.floating-icons');
  if (floatingIconsWrapper) floatingIconsWrapper.classList.remove('visible');

  const els = getWakeCaptureEls();
  if (els.screen) els.screen.classList.remove('hidden');
  if (els.intendedInput) {
    els.intendedInput.value = '';
    setTimeout(() => els.intendedInput.focus(), 50);
  }
  if (els.heard) els.heard.textContent = 'Listening…';
  if (els.doneBtn) els.doneBtn.disabled = true;
  renderWakeCaptureUi();
}

function closeWakeWordCaptureScreen(options = {}) {
  const returnToSettings = options.returnToSettings !== false;
  isWakeWordCapturing = false;
  wakeCaptureOpen = false;
  wakeCaptureSamples = [];
  wakeCaptureIntended = '';
  wakeCapturePhase = 'type';
  wakeCaptureLastAccepted = '';
  wakeCaptureLastAcceptedAt = 0;

  const els = getWakeCaptureEls();
  if (els.screen) els.screen.classList.add('hidden');

  if (returnToSettings) {
    // Return to Settings.
    if (typeof screens === 'object' && screens) {
      Object.keys(screens).forEach((key) => {
        if (screens[key]) screens[key].classList.add('hidden');
      });
    }
    if (settingsScreen) settingsScreen.classList.remove('hidden');
    if (typeof floatingIcons !== 'undefined') {
      floatingIcons.forEach((icon) => icon.classList.remove('active'));
    }
    const settingsIcon = document.querySelector('.floating-icon[data-screen="settingsScreen"]');
    if (settingsIcon) settingsIcon.classList.add('active');
    const floatingIconsWrapper = document.querySelector('.floating-icons');
    if (floatingIconsWrapper) floatingIconsWrapper.classList.add('visible');
    if (window.loadSettingsValues) window.loadSettingsValues();
    if (typeof renderCustomWakeWords === 'function') renderCustomWakeWords();
  }

  setState(State.IDLE, true);
}

function finishWakeWordCapture() {
  const spoken = wakeCaptureSamples.map(normalizeWakePhrase).filter(Boolean);
  const intended = normalizeWakePhrase(wakeCaptureIntended);
  // Typed phrase + up to 5 spoken variations (unique, max 6 total).
  const phrases = [...new Set([intended, ...spoken].filter(Boolean))].slice(0, 6);
  if (phrases.length === 0) {
    showError('No wake word phrases were captured. Try again.');
    closeWakeWordCaptureScreen();
    return;
  }

  const previous = customWakeWordGroups.slice();
  let group;
  try { group = addCustomWakeWordGroup(phrases, intended); }
  catch (error) {
    customWakeWordGroups = previous;
    showError('The wake word could not be saved. Free some storage and try again.');
    return;
  }
  if (typeof saveAppSettings === 'function') {
    saveAppSettings().catch(() => {});
  } else {
    try {
      const prefs = typeof collectPrefsFromUI === 'function' ? collectPrefsFromUI() : {};
      prefs.customWakeWordGroups = customWakeWordGroups;
      if (typeof persistAppPreferences === 'function') {
        persistAppPreferences(prefs).catch(() => {});
      }
    } catch (_) {}
  }

  console.log('[Olanga] Custom wake word saved.');
  closeWakeWordCaptureScreen();
}

function cancelWakeWordCapture(options) {
  closeWakeWordCaptureScreen(options);
}

// ============================================
// VOICE ACTIVITY DETECTION (For Ending Recording)
// ============================================

function monitorAudio() {
  microphoneMonitorFrame = null;
  if (!microphoneMonitorNeeded(microphoneResources)) return;
  if (currentState === State.THINKING || currentState === State.SPEAKING) {
    microphoneMonitorFrame = requestAnimationFrame(monitorAudio);
    return;
  }

  // Draw the last sample immediately after a restore or mode switch. The next
  // sample updates the waveform itself. Only legacy endpointing needs frames.
  if (microphoneResources.endpoint) {
    updateWaveBars(currentRMS);
    return;
  }
  if (!analyser) return;

  const dataArray = microphoneResources.visualSamples?.length === analyser.fftSize
    ? microphoneResources.visualSamples : (microphoneResources.visualSamples = new Uint8Array(analyser.fftSize));
  analyser.getByteTimeDomainData(dataArray);

  let sum = 0;
  for (let i = 0; i < dataArray.length; i++) {
    const val = (dataArray[i] - 128) / 128;
    sum += val * val;
  }
  currentRMS = Math.sqrt(sum / dataArray.length) * 100;

  if (microphoneVisualsVisible()) updateWaveBars(currentRMS);

  // VAD logic ONLY for stopping the recording once it has started
  if (currentState === State.LISTENING) {
      if (currentRMS > SPEECH_THRESHOLD) {
        silenceStartTime = null;
        if (!hasSpokenDuringRecording) {
            hasSpokenDuringRecording = true;
            speechStartTime = Date.now();
            if (followUpTimer) {
              clearTimeout(followUpTimer);
              followUpTimer = null;
            }
        }
      } else if (isRecording) {
        if (!silenceStartTime) {
          silenceStartTime = Date.now();
        }

        // Wait 4 seconds for them to START speaking, then the end-of-speech pause.
        const timeout = hasSpokenDuringRecording ? endOfSpeechDelay() : (followUpTimer ? 12000 : 4000);

        if (Date.now() - silenceStartTime > timeout) {
          if (hasSpokenDuringRecording && (Date.now() - speechStartTime) > MIN_SPEECH_DURATION) {
            stopRecording();
          } else {
            console.log('[Olanga] Recording timed out or too short (no speech), returning to IDLE');
            cancelRecording();
            setState(State.IDLE);
          }
        }
      }
  }

  // A legacy timeout may call setState(), which refreshes this monitor while
  // the current callback is still unwinding. Keep one frame in that case too.
  if (microphoneMonitorFrame === null) microphoneMonitorFrame = requestAnimationFrame(monitorAudio);
}

function updateWaveBars(rms) {
  if (typeof waveBarEls === 'undefined') return;
  if (currentState !== State.LISTENING && currentState !== State.IDLE) return;
  // If idle, don't show huge waves, just very tiny ones to indicate it's alive
  const scale = (currentState === State.LISTENING) ? 2 : 0.5;
  const floorOnly = !Number.isFinite(rms) || rms * scale <= 4;
  const time = floorOnly ? 0 : Date.now() * 0.005;
  waveBarEls.forEach((bar, i) => {
    const offset = floorOnly ? 0 : Math.sin(time + i * 0.7) * 0.5 + 0.5;
    const height = floorOnly ? 4 : Math.max(4, Math.min(28, Math.round(rms * scale * offset)));
    const transform = `scaleY(${height / 4})`;
    if (bar.style.transform !== transform) bar.style.transform = transform;
  });
}

// ============================================
// RECORDING CONTROLS
// ============================================

function beginLocalCapture(pushToTalk, dictationWake = null, nameLead = null) {
  const commands = recordingInputMode === 'offline';
  const pushShortcut = pushToTalk && commands && window.OlangaWorkspace?.quickSpeech?.() === true;
  const capture = window.OlangaOfflineSpeech?.startCapture?.({
    sampleRate: audioContext.sampleRate,
    mode: commands ? 'commands' : 'general',
    pushShortcut,
    reviewDictation: recordingInputMode === 'offline-general',
    dictationWake,
    nameLead,
    // Reviewed push-to-talk follows the same rules as a wake command.
    // A shortcut always needs independent word evidence from the full tail.
    canReuseEndpoint: commands && !pushShortcut && audioContext.sampleRate === 16000
      ? quietAfterSegment.bind(null, pcmChunks) : null,
    onText(text, final) {
      if (isRecording && localCapture === capture) handleVoskResult(text, final);
    }
  });
  localCapture = capture || null;
  for (const chunk of pcmChunks) localCapture?.push(chunk);
}

function clearWakeTiming(resources) {
  if (!resources.wakeTiming) return;
  clearTimeout(resources.wakeTiming.timer);
  resources.wakeTiming = null;
}

// When the name trails into a clear pause, restoring its last syllable can
// turn it into a word of its own. Look for a short sustained drop in level,
// without removing any part of the recording after the wake notification.
function afterGreetingPause(lead, chunks, sampleRate, prefix = 0, allowMore = false) {
  const width = Math.ceil(.016 * sampleRate);
  let peak = 0, quiet = 0, skip = 0, length = 0, energy = 0, elapsed = 0;
  // Look only at audio already received. A pause can start a little
  // after the packet, when the last syllable of the name crosses it.
  const limit = Math.min(lead.length + width * (prefix ? 28 : 20), width * 30);
  for (let i = -1; i < chunks.length; i++) {
    const chunk = i < 0 ? lead : chunks[i];
    for (const sample of chunk) {
      energy += sample * sample;
      if (++length < width) continue;
      peak = Math.max(peak, energy);
      quiet = energy < Math.min(width * .010 ** 2, peak / 16) ? quiet + 1 : 0;
      elapsed += length;
      // Before a hard consonant, a short closure can separate the name
      // from the request. Omit only the extra quick-greeting context.
      // Require 32 ms of quiet starting within the first 192 ms.
      if (quiet >= 2 && elapsed <= width * 14) skip = prefix;
      // A stop consonant can create a 64 ms dip inside the command.
      // Require 96 ms, allowing one window to straddle the boundary.
      if (quiet >= 6 && elapsed - quiet * width <= lead.length + width) return prefix + Math.min(lead.length, elapsed - width);
      // Across the boundary require a longer break. Keep every sample
      // after the original cut, even when the name overlaps that audio.
      if (quiet >= 8) return prefix + lead.length;
      if (elapsed >= limit) return skip;
      energy = length = 0;
    }
  }
  // Four to seven quiet windows can be a pause still in progress.
  // Only an unfinished first block may need another worklet packet.
  return allowMore && quiet >= 4 ? null : skip;
}

// Either built-in short greeting can overlap the start of a command.
// Only refine timing after the active vocabulary has matched a wake phrase.
function timedGreetingWord(word) {
  return word === 'hey' || word === 'hail';
}

function greetingCommandWord(word) {
  return /^p[al]/.test(word) ||
    /^(?:do|cancel|stop|open|launch|raise|turn|set|switch|go|lower|start|resume|no|not|don['’]?t|never)$/.test(word);
}

// A constant background can get folded into a "hey" timed from the
// very start of the listener. Require one continuous onset in the last
// 46 complete 16 ms windows, ending at the original cut.
function joinedGreetingStart(resources, frame, end) {
  const length = 46 * 256;
  const from = frame - length;
  if (from < resources.recognizerStartFrame) return null;
  const samples = resources.preRoll.next(from, length);
  if (samples?.length !== length) return null;
  let start = null, strong = false;
  for (let i = 0; i < length; i += 256) {
    let power = 0;
    for (let j = i; j < i + 256; j++) power += samples[j] * samples[j];
    if (!Number.isFinite(power)) return null;
    if (power < 256 * .01 ** 2) {
      if (start !== null) return null;
      continue;
    }
    // At least 96 ms of quiet, then a clear syllable before "hey" ends.
    if (i < 1536) return null;
    start ??= from + i;
    if (from + i + 256 <= end && power >= 256 * .025 ** 2) strong = true;
  }
  if (!strong || end - start < 1600 || end - start > 5280) return null;
  return start;
}

// A final timing reply for an already matched "hey" can cut through
// the name. A longer result can contain a command or refusal.
function earlyNameStart(resources, timing, words) {
  if (words.length > 2 || !PRESET_WAKE_WORDS.includes('hey longo')) return null;
  const [first, next] = words;
  if (first?.word !== 'hey' || ![first.start, first.end, first.conf].every(Number.isFinite) ||
      first.start < 0 || first.end - first.start < .1 || first.conf > 1) return null;
  const offset = resources.recognizerStartFrame;
  const end = offset + Math.round(first.end * 16000);
  const tail = timing.frame - end;
  if (tail < 2560 || tail > 5440) return null;
  let start = offset + Math.round(first.start * 16000);
  if (words.length === 1) {
    // No second word to corroborate the timing. Require the actual rise
    // to agree with the short word and leave at most one packet to wait.
    if (first.conf < .6 || first.start === 0 || first.end - first.start > .33 ||
        tail > 4160 || recordingSampleCount < 6144) return null;
    const rise = joinedGreetingStart(resources, timing.frame, end);
    if (rise === null || Math.abs(rise - start) > 1200) return null;
    start = rise;
  } else {
    if (first.conf < .85 || ![next?.start, next?.end, next?.conf].every(Number.isFinite) ||
        next.conf < 0 || next.conf >= .8 || next.end <= next.start ||
        Math.abs(first.end - next.start) > .031) return null;
    const lag = timing.frame - offset - Math.round(next.end * 16000);
    if (lag < -480 || lag > 1680) return null;
    // A weak, clipped "elaine" can be the start of the name in fan
    // noise. Never add it as a wake phrase or accept it as confirmation.
    const clipped = next.word === 'elaine' && next.conf < .5 && Math.abs(lag) <= 480 &&
      first.start === 0 && first.end > .75;
    if (!clipped && next.word !== 'all' && next.word !== 'or') return null;
    if (first.end - first.start > .33) {
      // A later cut could need audio restored to the fallback recording.
      // Leave it to recoverGreetingAudio and its refusal checks.
      if (first.start !== 0 || first.end <= .75 || tail > 4160) return null;
      start = joinedGreetingStart(resources, timing.frame, end);
      if (start === null) return null;
    }
  }
  const from = Math.max(resources.preRoll.startFrame, start - 1440);
  return from <= start && from >= 0 ? { from, end } : null;
}

// Require the sound to continue across the packet boundary and then
// fall quiet for 96 ms. Keep every sample after the original boundary.
// The extra context goes to the local command decoder only.
function isolatedNameLead(resources, timing) {
  if (!timing.early || timing.stopped || wakeNegation) return null;
  const { from, end } = timing.early;
  let total = 0, energy = 0, peak = 0, quiet = 0;
  for (const chunk of pcmChunks) {
    for (const sample of chunk) {
      energy += sample * sample;
      if (++total % 256) continue;
      peak = Math.max(peak, energy);
      if (energy < Math.min(256 * .01 ** 2, peak / 16)) quiet++;
      else {
        if (quiet >= 2) return null;
        quiet = 0;
      }
      if (quiet === 6) {
        const pause = timing.frame + total - quiet * 256;
        // The remaining syllable must last at least 96 ms. Expect
        // the full name to span 380–660 ms after "hey".
        if (peak < 256 * .025 ** 2 || pause - timing.frame < 1536 ||
            pause - end < 6080 || pause - end > 10560) return null;
        const count = timing.frame - from;
        const samples = resources.preRoll.next(from, count);
        return samples?.length === count ?
          { samples, heyEnd: (end - from) / 16000, pause: (pause - from) / 16000 } : null;
      }
      if (total >= 7168) return null;
      energy = 0;
    }
  }
  return null;
}

// A very early "hey" result can land inside the name. Keep recording
// immediately but let a short, joined greeting finish before restoring any
// optional pre-roll. Never delay a known command, a stop or a refusal.
function greetingLookahead(resources, timing, words) {
  if (timing.stopped || wakeNegation || resources.context.sampleRate !== 16000 ||
      !Array.isArray(words) || !words.length || !timedGreetingWord(words[0]?.word) ||
      words.some(w => greetingCommandWord(w?.word))) return 0;
  timing.early = earlyNameStart(resources, timing, words);
  if (timing.early) return 7168;
  if (words.length === 1) return 0;
  const [first, next] = words;
  const duration = Math.round((first.end - first.start) * 16000);
  const tail = timing.frame - resources.recognizerStartFrame - Math.ceil(first.end * 16000);
  // In the quick-greeting case, look up to 704 ms past "hey", capped at
  // seven 64 ms packets past the wake. A queued backlog needs no wait.
  if (duration >= 1600 && duration <= 3360 && tail >= 0 &&
      Math.abs(next?.start - first.end) <= .03 && next.end > next.start) {
    return Math.max(FIRST_COMMAND_BLOCK, Math.min(7168, 11264 - tail));
  }
  return FIRST_COMMAND_BLOCK;
}

function recoverGreetingAudio(resources, timing, words) {
  if (!Array.isArray(words) || !words.length) return;
  const rate = resources.context.sampleRate;
  const offset = resources.recognizerStartFrame;
  const valid = (word, rounding = 0) => Number.isFinite(word?.start) && Number.isFinite(word.end) &&
    word.start >= 0 && word.end > word.start && offset + word.start * rate < timing.frame &&
    offset + Math.ceil(word.end * rate) <= timing.frame + rounding;
  let command = timing.frame, trailingWord = false;
  // A final word can round slightly beyond the packet. Allow one 30 ms
  // step as a warning about that word, never as the end of the greeting.
  const rounding = Math.ceil(rate * .03);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!valid(word, rounding) || timing.frame - offset - word.end * rate > rate) continue;
    // A clipped "no" can come back as "know". Only treat that as a
    // warning at the cut itself, outside an ordinary "do you know" phrase.
    const nearCut = timing.frame - offset - word.end * rate <= rate * .3;
    if (i && nearCut) trailingWord = true;
    const uncertainNo = word.word === 'know' && i === words.length - 1 && nearCut &&
      !/^(?:i|we|you|they)$/.test(words[i - 1]?.word);
    // An unclear word separated from the name by a gap can be the
    // beginning of "don't". Only consider the last word when it ends
    // within one timing step of the cut. Keep its sound, never its guess.
    const previous = words[i - 1];
    const unclear = i >= 2 && i === words.length - 1 && !greetingCommandWord(word.word) &&
      Number.isFinite(word.conf) && word.conf >= 0 && word.conf < .5 &&
      Math.abs(timing.frame - offset - word.end * rate) <= rounding &&
      valid(previous) && word.start - previous.end >= .09;
    // At a packet cut, the first part of "do not" can sound like "dude".
    // Keep the full sound after the greeting and require a negative in the
    // independent transcript. Leave the same word elsewhere alone.
    const uncertainDo = nearCut && i === 1 && words.length === 2 && word.word === 'dude' &&
      timedGreetingWord(previous?.word) && valid(previous) && Math.abs(word.start - previous.end) <= .03;
    const negative = unclear || uncertainNo || uncertainDo || /^(?:no|not|don['’]?t|never)$/.test(word.word);
    if (negative) wakeNegation = true;
    // Preserve the onset of "play", "pause" or "paste" even when the
    // listener guessed a different ending. Only the command decoder
    // supplies transcript text. A wake word never supplies an action.
    if (negative || greetingCommandWord(word.word)) {
      command = Math.min(command, offset + Math.floor((word.start - .09) * rate));
    }
  }

  // If the decoder revised the greeting and kept hearing other words at
  // the cut, the remaining recording might contain only the positive half
  // of "don't play". Ask again instead of reaching into unverified audio.
  const first = words[0];
  const end = timedGreetingWord(first?.word) && valid(first) ? offset + Math.ceil(first.end * rate) : 0;
  if (end <= 0 || timing.frame - end > rate) {
    wakeNegation ||= trailingWord;
    return;
  }
  // Leave room for the name. Prefer more context for a short "don't",
  // and preserve at least 90 ms before a timed command when available.
  const name = end + Math.ceil(rate * (wakeNegation ? .20 : .26));
  const start = Math.max(end, Math.min(name, command), resources.preRoll.startFrame);
  if (start >= timing.frame) return;
  // A quick, unbroken greeting can absorb the beginning of "don't".
  // For a greeting up to seven timing steps long, scale the allowance for
  // the name with the greeting. Keep at least nine 16 ms windows.
  // Still test for a pause at the original position so an extra syllable
  // cannot be restored across a clear break.
  const checkPause = command === timing.frame && !wakeNegation;
  const duration = Math.round((first.end - first.start) * rate);
  let from = start;
  if (checkPause && duration >= rate * .10 && duration <= 7 * rounding &&
      valid(words[1], rounding) && Math.abs(words[1].start - first.end) <= .03) {
    const allowance = Math.max(Math.ceil(rate * .144), Math.ceil(duration * .8));
    from = Math.max(end + allowance, resources.preRoll.startFrame);
  }
  const lead = resources.preRoll.next(from, timing.frame - from);
  if (!lead || lead.length !== timing.frame - from) return;
  const prefix = start - from;
  const allowMore = timing.lookahead === FIRST_COMMAND_BLOCK && !timing.stopped &&
    recordingSampleCount === FIRST_COMMAND_BLOCK && !prefix;
  const skip = checkPause ? afterGreetingPause(prefix ? lead.subarray(prefix) : lead, pcmChunks, rate, prefix, allowMore) : 0;
  if (skip === null) {
    timing.words = words;
    timing.lookahead += 1024;
    return false;
  }
  if (skip === lead.length) return;
  pcmChunks.unshift(skip ? lead.subarray(skip) : lead);
  recordingSampleCount += lead.length - skip;
  resources.endpoint?.reset({ keepBackground: true });
  for (const chunk of pcmChunks) {
    if (resources.endpoint?.process(chunk, { recording: true, offline: true }).speech) hasSpokenDuringRecording = true;
  }
}

function finishWakeTiming(resources, words = resources.wakeTiming?.words) {
  const timing = resources.wakeTiming;
  if (!timing || resources !== microphoneResources) return;
  if (!isRecording || timing.turn !== recordingSequence) return clearWakeTiming(resources);
  if (isMicMuted || window.OlangaWorkspace?.speechInput?.() !== 'offline') {
    clearWakeTiming(resources);
    cancelRecording();
    if (currentState === State.LISTENING) setState(State.IDLE);
    return;
  }
  const nameLead = isolatedNameLead(resources, timing);
  if (!nameLead && recoverGreetingAudio(resources, timing, words) === false) return;
  clearWakeTiming(resources);
  beginLocalCapture(false, null, nameLead);
  resetMicrophoneRecognition({ deferWake: !!localCapture, renew: timing.finished });
  if (timing.stopped) stopRecording();
}

function canRefineWake(resources) {
  return resources?.preRoll?.next && typeof resources.recognizer?.retrieveFinalResult === 'function';
}

function startRecording({ afterFrame = null, pushToTalk = false, localPreRollOnly = false,
  timeGreeting = false, negativeGreeting = false, dictationOrigin = null, earlier = false, refusalOrigin = null } = {}) {
  if (window.OlangaLocalSpeech?.isActive?.()) window.OlangaLocalSpeech.stop();
  if (isRecording) return true;
  if (isMicMuted || !micStream || micStream.active === false || !audioContext || audioContext.state === 'closed') {
    if (currentState === State.LISTENING) setState(State.IDLE);
    return false;
  }
  // Cancelling the previous request can change input mode. Use the same
  // decision for both the buffered follow-up and the new recording.
  const mode = window.OlangaWorkspace?.speechInput?.() || window.OlangaWorkspace?.snapshot?.().speechInput || 'cloud';
  const origin = refusalOrigin || dictationOrigin;
  if (origin && (origin !== microphoneResources || mode !== (refusalOrigin ? 'offline' : 'offline-general') ||
      !origin.preRoll || (earlier ? origin.preRoll.contextStartFrame : origin.preRoll.startFrame) > afterFrame ||
      origin.preRoll.endFrame <= afterFrame ||
      (refusalOrigin && (!origin.trackingInterruption || origin.replyThroughFrame)))) {
    if (refusalOrigin) resetMicrophoneRecognition();
    if (currentState === State.LISTENING) setState(State.IDLE);
    if (refusalOrigin) void reportIncompleteWake();
    return false;
  }
  isRecording = true;
  recordingInputMode = mode;
  const offline = recordingInputMode === 'offline' || recordingInputMode === 'offline-general';
  const keepTail = Number.isFinite(afterFrame) && (!localPreRollOnly || offline);
  pcmChunks = keepTail ? (microphoneResources?.preRoll?.after(afterFrame, earlier && !!dictationOrigin) || []) : [];
  recordingSampleCount = pcmChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const resources = microphoneResources;
  const refine = timeGreeting && keepTail && recordingInputMode === 'offline' && canRefineWake(resources);
  wakeNegation = negativeGreeting || !!refusalOrigin;
  if (!refine) resources?.preRoll?.clear();
  microphoneResources?.endpoint?.reset({
    keepBackground: offline, bufferedSamples: mode === 'offline-general' ? recordingSampleCount : 0
  });
  speechStartTime = null;
  silenceStartTime = Date.now(); // Start silence timer immediately for the 5s timeout
  hasSpokenDuringRecording = false;
  resetLiveTranscript();
  for (const chunk of pcmChunks) {
    // A late greeting can leave the quiet part of a sentence in the ring.
    // Measure these packets once, before sending them to the decoder.
    if (microphoneResources?.endpoint?.process(chunk, {
      recording: true, offline, dictationChars: mode === 'offline-general' ? 0 : null
    }).speech) hasSpokenDuringRecording = true;
  }
  const turn = ++recordingSequence;
  if (hasSpokenDuringRecording && mode === 'offline-general') renderTalkButton();
  if (refine) {
    // Audio continues into pcmChunks during the worker round trip. Send it
    // once, in order, after the timing arrives or the deadline expires.
    const timer = setTimeout(() => {
      if (resources.wakeTiming?.turn === turn) finishWakeTiming(resources);
    }, 1500);
    resources.wakeTiming = { frame: afterFrame, turn, timer };
    try { resources.recognizer.retrieveFinalResult(); }
    catch (_) { finishWakeTiming(resources); }
    return true;
  }
  if (offline) {
    // Only a matched idle greeting can offer its graph to hands-free
    // dictation. Keep the exact original boundary. No earlier samples,
    // words or alternatives belong to the new recognizer.
    const dictationWake = timeGreeting && keepTail && !pushToTalk && !negativeGreeting &&
      recordingInputMode === 'offline-general' && resources?.model === voskModel
      ? resources.recognizer : null;
    beginLocalCapture(pushToTalk, dictationWake);
    if (!localCapture && !voskModel?.ready && (voskModelLoadPromise || voskLibraryLoadPromise)) {
      // A cold start can finish during the first request. Catch up using
      // this recording's owned samples, then stream future packets once.
      // Never retain a cancelled recording while waiting on a slow model.
      initVosk().then(() => {
        if (!isRecording || isMicMuted || recordingSequence !== turn || localCapture) return;
        beginLocalCapture(pushToTalk);
        if (localCapture) {
          resetLiveTranscript();
          resetMicrophoneRecognition({ deferWake: true });
        }
      }).catch(() => {}).finally(scheduleIdleVoskRelease);
    }
  }
  // Drop all pending wake callbacks. The local stream already supplies a
  // transcript, so create a fresh wake recognizer only on the first packet
  // that needs it (including interruptions while thinking or speaking).
  resetMicrophoneRecognition({ deferWake: !!localCapture });
  console.log('[Olanga] 🎙️ Recording user query started');
  return true;
}

function retireRecordingRecognizer() {
  const resources = microphoneResources;
  if (!resources?.recognizer || !resources.submittedFrames || localCapture) return;
  // Even after every pending reply has arrived, the decoder may still hold
  // the end of the user's request. Never interpret that tail as a new wake.
  resetMicrophoneRecognition({ deferWake: true });
}

function stopRecording(pause) {
  if (!isRecording) return;
  if (isMicMuted || !audioContext || audioContext.state === 'closed' || !micStream || micStream.active === false) {
    cancelRecording();
    if (currentState === State.LISTENING) setState(State.IDLE);
    return;
  }
  if (microphoneResources?.wakeTiming) {
    const timing = microphoneResources.wakeTiming;
    timing.stopped = true;
    if (timing.words) finishWakeTiming(microphoneResources);
    return;
  }
  if (recordingInputMode === 'offline-general' && typeof hint !== 'undefined' && hint.textContent === dictationHint) {
    hint.textContent = 'Finishing dictation…';
  }
  clearListeningPrompt();
  isRecording = false;
  recordingSampleCount = 0;

  console.log(`[Olanga] 🎙️ Recording stopped`);
  setState(State.THINKING);

  // Encode the captured chunks directly. Merging them first allocated another
  // full recording and copied every sample immediately before the request.
  const totalLength = pcmChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (totalLength === 0) {
    console.log('[Olanga] No audio data captured');
    cancelRecording();
    setState(State.IDLE);
    return;
  }

  const capturedChunks = pcmChunks;
  pcmChunks = [];
  speechStartTime = null;
  silenceStartTime = null;

  // Local streaming normally needs no WAV or decoder. Keep a lazy local
  // fallback until the worker returns the complete, final transcript.
  const sampleRate = audioContext.sampleRate;
  const capture = localCapture, inputMode = recordingInputMode, negative = wakeNegation;
  // A manual dictation stop might be followed immediately by more speech.
  // Only a measured pause can qualify dictation for the short quiet buffer.
  const settled = inputMode === 'offline' || (inputMode === 'offline-general' && pause?.stop === true);
  if (capture && settled && isBargeInEnabled() && sampleRate === 16000 &&
      microphoneResources?.deferWake && microphoneResources.preRoll?.next) {
    microphoneResources.quietTail = pause?.roomTail || quietCommandTail(capturedChunks);
    if (!microphoneResources.quietTail && inputMode === 'offline-general') {
      microphoneResources.quietTail = delayedDictationFan(capturedChunks, totalLength, capture.decodedSamples);
    }
  }
  wakeNegation = false;
  const needsReview = microphoneResources?.endpoint?.needsReview === true;
  retireRecordingRecognizer();
  localCapture = null;
  recordingInputMode = null;
  const rough = getLiveTranscript();
  resetLiveTranscript();
  // Recording data and the transcription lease now belong to this request.
  // Close Windows capture before waiting for local recognition or a provider.
  closeManualInput('command');
  if (inputMode === 'cloud' && !capture && typeof Uint8Array.prototype.toBase64 === 'function') {
    // Acknowledge before encoding. The native conversion reads the PCM WAV
    // directly, without a Blob copy, FileReader or data-URL prefix.
    const encodeBase64 = () => encodeWAVBytes(capturedChunks, sampleRate, totalLength).toBase64();
    processAudioBlobWithGemini(null, { rough, inputMode, wakeNegation: negative, encodeBase64 });
    return;
  }
  const encode = () => encodeWAVChunks(capturedChunks, sampleRate, totalLength);
  processAudioBlobWithGemini(capture ? null : encode(), { rough, capture, inputMode, needsReview, wakeNegation: negative, encode: capture ? encode : null });
}

function cancelRecording() {
  const hideReview = !talkOnDemand && isRecording && recordingInputMode === 'offline-general';
  wakeNegation = false;
  clearListeningPrompt();
  if (typeof followUpTimer !== 'undefined' && followUpTimer) { clearTimeout(followUpTimer); followUpTimer = null; }
  if (isRecording) retireRecordingRecognizer();
  localCapture?.cancel();
  localCapture = null;
  recordingInputMode = null;
  isRecording = false;
  recordingSampleCount = 0;
  pcmChunks = [];
  speechStartTime = null;
  silenceStartTime = null;
  hasSpokenDuringRecording = false;
  resetLiveTranscript();
  microphoneResources?.endpoint?.reset();
  microphoneResources?.preRoll?.clear();
  closeManualInput('command');
  if (hideReview) renderTalkButton();
}

// ============================================
// WAV ENCODER
// ============================================

function encodeWAV(samples, sampleRate) {
  return encodeWAVChunks([samples], sampleRate, samples.length);
}

function encodeWAVChunks(chunks, sampleRate, sampleCount) {
  return new Blob([encodeWAVBytes(chunks, sampleRate, sampleCount)], { type: 'audio/wav' });
}

function encodeWAVBytes(chunks, sampleRate, sampleCount = chunks.reduce((sum, chunk) => sum + chunk.length, 0)) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = sampleCount * (bitsPerSample / 8);
  const bufferSize = 44 + dataSize;

  const buffer = new ArrayBuffer(bufferSize);
  const view = new DataView(buffer);

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');

  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let writeOffset = 44;
  for (const samples of chunks) {
    for (let i = 0; i < samples.length; i++) {
      const value = samples[i];
      const s = value > 1 ? 1 : value < -1 ? -1 : value;
      view.setInt16(writeOffset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      writeOffset += 2;
    }
  }

  return new Uint8Array(buffer);
}

function writeString(view, offset, string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}

function cancelAudioPhraseTest(message) {
  if (audioPhraseTest) audioPhraseTest.finish(new Error(message));
}
function audioInputSnapshot() {
  const track = micStream?.getAudioTracks?.()[0] || micStream?.getTracks?.()[0];
  return { talkOnDemand, voiceEnabled: microphoneRequested, preferredDeviceId: microphonePreferredDeviceId, active: !!(micStream && micStream.active !== false && microphoneResources && microphoneResources.context?.state !== 'closed'), muted: !!isMicMuted,
    label: track?.label || '', level: isMicMuted ? 0 : Math.min(100, Math.max(0, Number(currentRMS) || 0)),
    resuming: !isMicMuted && !!microphoneResources?.captureBarrier,
    modelReady: !!isVoskReady && !microphoneResources?.captureBarrier && !!(microphoneResources?.recognizer || microphoneResources?.deferWake) };
}
function audioSetupBusy(ignoreSwitch = false) {
  return !!manualInput || (!ignoreSwitch && audioInputSwitching) || audioPhraseTest || audioReplyTesting || microphoneInitPromise || microphoneResumePromise || isRecording || isWakeWordCapturing || wakeCaptureOpen || currentState !== State.IDLE || window.OlangaTurns?.isActive?.() || window.OlangaLiveConversation?.isActive?.() || window.OlangaBackupCenter?.isBusy?.();
}
function runLocalPhraseTest(onReady) {
  const state = audioInputSnapshot();
  if (state.muted || !state.active || !state.modelReady) return Promise.reject(new Error('Enable and unmute voice input, then wait for offline recognition to be ready.'));
  if (typeof onReady === 'function') onReady();
  return new Promise((resolve, reject) => {
    resetMicrophoneRecognition();
    const test = { resources: microphoneResources, finals: [], partial: '', timer: null, finish(error) {
      if (audioPhraseTest !== test) return;
      clearTimeout(test.timer); audioPhraseTest = null;
      const heard = [...test.finals, test.partial].join(' ').replace(/\[unk\]/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
      discardLocalSpeechCapture();
      if (error) reject(error);
      else resolve({ heard, verified: heard.toLowerCase().replace(/[^a-z ]/g, '').trim() === 'olanga audio check', checkedAt: Date.now(), deviceId: microphonePreferredDeviceId, label: state.label });
    } };
    audioPhraseTest = test;
    test.timer = setTimeout(() => test.finish(), 5000);
  });
}

window.OlangaAudioInput = Object.freeze({
  snapshot: audioInputSnapshot,
  discardReviewAudio() {
    // An edit and Send can both happen between two microphone packets.
    // Detach the old listener before any of its queued results can arrive.
    if (microphoneResources) retireStaleInterruption(microphoneResources);
  },
  setTalkOnDemand,
  openLive: () => openManualInput('live'),
  closeLive: () => closeManualInput('live'),
  cancelOpening() {
    if (manualInput?.purpose === 'command' && !isRecording) closeManualInput('command');
  },
  async devices() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(device => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default').map(device => ({ deviceId: device.deviceId, label: device.label || 'Microphone' }));
  },
  async choose(id) {
    if (typeof id !== 'string' || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) throw new Error('Choose a valid microphone.');
    if (audioSetupBusy()) throw new Error('Finish the current request or audio check before changing microphone.');
    audioInputSwitching = true;
    try {
      const devices = await window.OlangaAudioInput.devices();
      if (id && !devices.some(device => device.deviceId === id)) throw new Error('That microphone is no longer connected. Refresh the list.');
      if (audioSetupBusy(true)) throw new Error('A new request started. Finish it before changing microphone.');
      const previous = microphonePreferredDeviceId;
      if (id === previous && (!microphoneRequested || isMicMuted || audioInputSnapshot().active)) return audioInputSnapshot();
      if (!window.OlangaMicrophonePreference) throw new Error('Microphone preferences are still loading.');
      await window.OlangaMicrophonePreference.save(id);
      let interrupted = !!audioSetupBusy(true), opened = true;
      // A mute while preferences were being saved cancels the need to open a
      // new graph. Selection never starts voice input the user left off.
      if (!interrupted && !talkOnDemand && microphoneRequested && !isMicMuted) opened = await initializeMicrophoneResources({ deviceId: id, quiet: true, canPublish: () => {
        const allowed = microphoneRequested && !isMicMuted && !audioSetupBusy(true); if (!allowed) interrupted = true; return allowed;
      } });
      if (interrupted || !opened) {
        microphonePreferredDeviceId = previous;
        try { await window.OlangaMicrophonePreference.save(previous); }
        catch (_) { throw new Error('The microphone change did not finish. Its saved selection could not be restored. Re-select your microphone when settings can be saved.'); }
        throw new Error(interrupted ? 'The microphone change was interrupted by another request or mute. The previous selection was retained.' : 'That microphone could not open. The previous microphone is still selected.');
      }
      microphonePreferredDeviceId = id;
      if (microphoneResources) discardLocalSpeechCapture();
      return audioInputSnapshot();
    } finally {
      audioInputSwitching = false;
      if (microphoneRequested && !microphoneResources) scheduleIdleVoskRelease();
    }
  },
  async testPhrase(onReady) {
    if (audioSetupBusy()) throw new Error('Finish the current request before checking the microphone.');
    if (!talkOnDemand) return runLocalPhraseTest(onReady);
    if (!await openManualInput('check')) throw new Error('The microphone check was cancelled.');
    try { return await runLocalPhraseTest(onReady); }
    finally { closeManualInput('check'); }
  },
  async testReply() {
    if (audioSetupBusy()) throw new Error('Finish the current request or audio check before testing speech.');
    if (isTtsMuted) throw new Error('Unmute spoken replies before testing speech.');
    audioReplyTesting = true;
    const engine = ttsEngine;
    try { const result = await speakResponse('This is Olanga. Your spoken reply check is ready.'); return { ...result, engine }; }
    finally { discardLocalSpeechCapture(); audioReplyTesting = false; if (!window.OlangaTurns?.isActive?.() && currentState === State.SPEAKING) setState(State.IDLE); }
  }
});
