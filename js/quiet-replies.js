/* The corner receives finished replies and fixed, argument-free progress labels. */
(() => {
  const api = window.electronAPI;
  const toggle = document.getElementById('quietRepliesToggle');
  const key = 'olanga_quiet_replies';
  let allowed = true;
  try { allowed = localStorage.getItem(key) !== 'false'; } catch {}
  const enabled = () => allowed && isTtsMuted;
  function publish(text = '', review = false) {
    api?.setQuietReply?.({ enabled: enabled(), text: enabled() ? text : '', review });
  }
  const sync = () => publish();
  window.OlangaQuietReplies = {
    sync,
    missedWake(notice) { if (enabled()) publish(notice); }
  };
  if (toggle) {
    toggle.checked = allowed;
    toggle.addEventListener('change', () => {
      allowed = toggle.checked;
      try { localStorage.setItem(key, String(allowed)); } catch { showError('This setting applies until you quit Olanga.'); }
      sync();
    });
  }
  if (!api?.setQuietReply) return;
  sync();
  window.addEventListener('olanga:personal-restore-start', sync);
  const hasDialog = () => !!document.querySelector('dialog[open]');
  const reviewText = 'Open Olanga to review this step before continuing.';
  const labels = {
    OPEN_APP: 'Opening the app…', ARRANGE_APP: 'Positioning the window…', CLOSE_APP: 'Closing the app…',
    OPEN_SITE: 'Opening the page…', BROWSER_SEARCH: 'Starting the search…', OPEN_BOX_SCORE: 'Finding the box score…',
    NBA_SCORE: 'Checking ESPN…', TIMER_SEQUENCE: 'Starting the first timer…', CHANGE_TIMER: 'Checking the timer…',
    MEDIA_PLAY: 'Checking playback…', MEDIA_PAUSE: 'Pausing playback…', MEDIA_STATUS: 'Checking the player…',
    SET_TIMER: 'Starting the timer…', ADD_TASK: 'Adding the task…', DAILY_BRIEFING: 'Preparing your briefing…'
  };
  let lastProgress = null;
  let stoppingId = null;
  function showProgress(turn) {
    if (!turn.quietId || !Array.isArray(turn.steps) || !turn.steps.length) return;
    const running = turn.steps.filter(step => step.state === 'working');
    if (!running.length) return;
    const op = running[0].operation;
    const stage = labels[op] || (op.startsWith('SPOTIFY_') ? 'Checking Spotify…' :
      op.startsWith('VOLUME_') ? 'Checking Windows volume…' : 'Working…');
    const volumeAndMusic = running.length === 2 && running.some(step => step.operation === 'VOLUME_SET') &&
      running.some(step => step.operation === 'MEDIA_PLAY' || step.operation.startsWith('SPOTIFY_'));
    let text = stage;
    if (volumeAndMusic) text = 'Checking playback and volume…';
    else if (turn.steps.length > 1) {
      const index = turn.steps.indexOf(running[0]);
      const laterComplete = turn.steps.slice(index + 1).some(step => step.state === 'completed');
      text = laterComplete ? stage : 'Step ' + (index + 1) + ' of ' + turn.steps.length + '. ' + stage;
    }
    if (lastProgress?.id === turn.quietId && lastProgress.text === text) return;
    lastProgress = { id: turn.quietId, text };
    api.setQuietReply({ enabled: true, progressFor: turn.quietId, text });
  }
  window.OlangaTurns.subscribe(turn => {
    if (!enabled() || !turn) return;
    if (!turn.outcome) return showProgress(turn);
    lastProgress = null;
    if (turn.outcome === 'cancelled') {
      if (stoppingId && turn.quietId === stoppingId) return;
      if (turn.missedSpeech) return publish(turn.missedSpeech);
      return sync();
    }
    if (turn.outcome === 'timed-out') return publish(turn.detail || 'That step timed out. Check the result before retrying.');
    const review = turn.reviewRequired || hasDialog();
    publish(turn.resultText || (review ? reviewText : ''), review);
  });
  api.onQuietStop?.(id => {
    if (!enabled() || !Number.isSafeInteger(id) || id < 1) return;
    const turn = window.OlangaTurns.snapshot();
    if (!turn || turn.outcome || turn.quietId !== id) return;
    if (hasDialog() || turn.reviewRequired) return publish(reviewText, true);
    let message;
    stoppingId = id;
    try { message = window.OlangaTurns.cancelQuiet(id); }
    finally { stoppingId = null; }
    if (message) publish(message);
    else publish('Open Olanga to check this request.', true);
  });
  api.onQuietCommand?.(async (text, quietId) => {
    if (!enabled() || typeof text !== 'string' || !text.trim() || text.length > 1000) return sync();
    if (hasDialog()) return publish(reviewText, true);
    const waitingForAnswer = currentState === State.LISTENING && followUpTimer && !hasSpokenDuringRecording;
    if (window.OlangaTurns.isActive() || window.OlangaDesktop?.isBusy?.() || window.OlangaLiveConversation?.isActive?.() || (currentState !== State.IDLE && !waitingForAnswer)) {
      return publish('Finish your current request first, then try again.');
    }
    try {
      // Use the same parser, request lifecycle and confirmation gates as Home.
      const options = { fromBubble: true };
      if (Number.isSafeInteger(quietId) && quietId > 0) options.quietId = quietId;
      await processTextCommandWithGemini(text.trim(), options);
      if (enabled() && hasDialog()) {
        const turn = window.OlangaTurns.snapshot();
        if (!turn?.reviewRequired && !turn?.resultText) publish(reviewText, true);
      }
    } catch {
      if (enabled()) publish('I couldn’t finish that. Open Olanga to check what happened.');
    }
  });
})();
