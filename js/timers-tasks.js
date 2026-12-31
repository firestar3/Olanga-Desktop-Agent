/* ============================================
   OLANGA — TIMERS AND TASKS / CHECKLIST
   ============================================ */

// ============================================
// TIMER MANAGEMENT SUBSYSTEM
// ============================================

const TIMERS_STORAGE_KEY = 'olanga_timers';
// Reminders and alarms are timers with a spoken ring. Plain timers keep the
// original stored shape, so older versions still read them.
const TIMER_KINDS = new Set(['timer', 'reminder', 'alarm']);
const TIMER_NOT_SAVED = ' It could not be saved and will be lost if Olanga closes.';
let stopAlarmPlayback = null;
let localRecordSequence = 0;
let countdownTimeout = null;
let lastTimerOverlaySnapshot = '';

function publishTimerOverlay() {
  const api = window.electronAPI;
  if (!api?.setTimerOverlaySnapshot) return;
  const snapshot = OlangaTimerOverlay.normalizeSnapshot({
    enabled: typeof timerOverlayEnabled !== 'undefined' && timerOverlayEnabled,
    timers: activeTimers
  });
  const key = JSON.stringify(snapshot);
  if (key === lastTimerOverlaySnapshot) return;
  try {
    api.setTimerOverlaySnapshot(snapshot);
    lastTimerOverlaySnapshot = key;
  } catch (error) {
    console.warn('[Olanga] Could not update the timer card:', error.message);
  }
}

const timerHome = typeof mainScreen === 'undefined' ? null : mainScreen;
function timerDisplaysVisible() {
  return (window.OlangaVisibility ? window.OlangaVisibility.isVisible() : !document.hidden) &&
    !timerHome?.hidden && !timerHome?.classList.contains('hidden');
}

// All countdowns share one wakeup. The nearest deadline still fires in the
// tray; only visible countdown labels need a one-second refresh. A minute cap
// rechecks wall-clock adjustments without waking once per second per timer.
function scheduleTimerCountdowns() {
  clearTimeout(countdownTimeout);
  countdownTimeout = null;
  const now = Date.now();
  let remaining = Infinity;
  for (const timer of activeTimers) if (!timer.ringing && !timer.paused) remaining = Math.min(remaining, timer.endTime - now);
  if (remaining === Infinity) return;
  const delay = Math.max(0, Math.min(remaining, timerDisplaysVisible() ? 1000 : 60000));
  countdownTimeout = setTimeout(refreshTimerCountdowns, delay);
}

function refreshTimerCountdowns() {
  const now = Date.now();
  const visible = timerDisplaysVisible();
  let changed = false, advanced = false;
  for (const timer of activeTimers) {
    if (timer.ringing || timer.paused) continue;
    if (timer.endTime <= now) {
      changed = true;
      advanced ||= !!timer.nextTimer;
      ringTimer(timer);
    } else if (visible) updateTimerDisplay(timer);
  }
  // A clock jump can finish several countdowns together. Publish only
  // the final state and rebuild the list only when a label or ID changed.
  if (advanced) renderTimers();
  else if (changed) publishTimerOverlay();
  scheduleTimerCountdowns();
}

const unsubscribeTimerVisibility = window.OlangaVisibility?.subscribe(refreshTimerCountdowns);
const unsubscribeTimerClock = window.electronAPI?.onAppClockChanged?.(refreshTimerCountdowns);
// Settings, News and Notepad can cover the countdowns without hiding the
// window. Resume labels immediately on returning Home, including clock jumps.
const timerHomeObserver = timerHome && typeof MutationObserver === 'function'
  ? new MutationObserver(() => { if (activeTimers.length) refreshTimerCountdowns(); }) : null;
timerHomeObserver?.observe(timerHome, { attributes: true, attributeFilter: ['class', 'hidden'] });
if (!window.OlangaVisibility) document.addEventListener?.('visibilitychange', refreshTimerCountdowns);
window.addEventListener?.('focus', refreshTimerCountdowns);
window.addEventListener?.('beforeunload', () => {
  clearTimeout(countdownTimeout);
  unsubscribeTimerVisibility?.();
  unsubscribeTimerClock?.();
  timerHomeObserver?.disconnect();
  stopTimerAlarm();
}, { once: true });

function describeDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600), minutes = Math.floor((totalSeconds % 3600) / 60), seconds = totalSeconds % 60;
  const parts = [];
  if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  if (seconds || !parts.length) parts.push(`${seconds} second${seconds === 1 ? '' : 's'}`);
  return parts.join(' ');
}

function formatClock(time) {
  return new Date(time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function isPlainAlarm(timer) {
  return timer.kind === 'alarm' && ['alarm', 'wake up'].includes(timer.label.toLowerCase());
}

// Accepts "h:mm", "h:mm AM|PM" and an optional " tomorrow". Without AM/PM the
// sooner of the two matching times is chosen, never a time in the past.
function nextAlarmTime(spec, now = Date.now()) {
  const match = /^(1[0-2]|[1-9]):([0-5]\d)(?: (AM|PM))?( tomorrow)?$/i.exec(String(spec || '').trim());
  if (!match) return null;
  const hour = Number(match[1]) % 12, minute = Number(match[2]);
  const hours = match[3] ? [hour + (match[3].toUpperCase() === 'PM' ? 12 : 0)] : [hour, hour + 12];
  const today = new Date(now), candidates = [];
  for (const offset of match[4] ? [1] : [0, 1]) {
    for (const value of hours) {
      const time = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, value, minute, 0, 0).getTime();
      if (time > now) candidates.push(time);
    }
  }
  return candidates.length ? Math.min(...candidates) : null;
}

function nextLocalRecordId(records) {
  let id;
  do { id = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}-${++localRecordSequence}`; } while (records.some(record => record.id === id));
  return id;
}

function stopTimerAlarm() {
  if (alarmIntervalId !== null) clearInterval(alarmIntervalId);
  alarmIntervalId = null;
  if (stopAlarmPlayback) stopAlarmPlayback();
}

function validNextTimer(next) {
  return next && typeof next === 'object' && !Array.isArray(next) && Object.keys(next).length === 2 &&
    Number.isInteger(next.seconds) && next.seconds > 0 && next.seconds <= 86400 &&
    typeof next.label === 'string' && next.label.trim() && next.label.length <= 80 && !/[\x00-\x1f\[\]]/.test(next.label);
}

function saveTimers() {
  const notice = document.getElementById('timersSaveStatus');
  try {
    localStorage.setItem(TIMERS_STORAGE_KEY, JSON.stringify(activeTimers.map(({ id, endTime, label, kind, paused, remainingMs, nextTimer }) => ({
      id, endTime, label, ...(kind && kind !== 'timer' ? { kind } : {}),
      ...(paused ? { paused: true, remainingMs } : {}), ...(nextTimer ? { nextTimer } : {})
    }))));
    if (notice && !notice.hidden) notice.hidden = true;
    return true;
  } catch (error) {
    console.error('Failed to save timers:', error);
    if (notice) notice.hidden = false;
    return false;
  }
}

function startTimerCountdown(timerObj) {
  if (timerObj.paused) return;
  if (timerObj.endTime <= Date.now()) {
    // Only a restored record can already be due: every new duration is positive.
    ringTimer(timerObj, true);
    renderTimers();
  }
  scheduleTimerCountdowns();
}

function loadTimers() {
  // Repeated initialization must not create duplicate countdowns or alarms.
  clearTimeout(countdownTimeout);
  stopTimerAlarm();
  activeTimers = [];
  try {
    const stored = JSON.parse(localStorage.getItem(TIMERS_STORAGE_KEY) || '[]');
    const seen = new Set();
    if (Array.isArray(stored)) {
      for (const timer of stored) {
        if (!timer || typeof timer.id !== 'string' || !timer.id || seen.has(timer.id) ||
            !Number.isFinite(timer.endTime) || timer.endTime <= 0 || timer.endTime > 8640000000000000 ||
            typeof timer.label !== 'string' || !timer.label.trim()) continue;
        seen.add(timer.id);
        if (timer.paused === true && (!Number.isSafeInteger(timer.remainingMs) || timer.remainingMs < 0 || timer.remainingMs > 31536000000)) continue;
        const kind = TIMER_KINDS.has(timer.kind) ? timer.kind : 'timer';
        const nextTimer = kind === 'timer' && validNextTimer(timer.nextTimer) &&
          timer.endTime + timer.nextTimer.seconds * 1000 <= 8640000000000000 ? timer.nextTimer : null;
        activeTimers.push({ id: timer.id, endTime: timer.endTime, label: timer.label, kind, intervalId: null, ringing: false,
          ...(timer.paused === true ? { paused: true, remainingMs: timer.remainingMs } : {}), ...(nextTimer ? { nextTimer } : {}) });
      }
    }
  } catch (error) {
    console.error('Failed to load timers:', error);
  }
  const restoredAt = Date.now();
  for (const timer of activeTimers) if (!timer.paused && timer.endTime <= restoredAt) ringTimer(timer, true);
  renderTimers();
  scheduleTimerCountdowns();
}

function createTimer(durationSeconds, label = 'Timer', nextTimer = null) {
  if (nextTimer && (!validNextTimer(nextTimer) || !Number.isInteger(durationSeconds) || durationSeconds > 86400)) {
    return { ok: false, message: 'Give me two timer durations of up to 24 hours each.' };
  }
  const endTime = Date.now() + durationSeconds * 1000;
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
      !Number.isFinite(endTime) || endTime > 8640000000000000) {
    return { ok: false, message: 'The timer needs a valid duration greater than zero.' };
  }
  label = typeof label === 'string' && label.trim() ? label.trim() : 'Timer';
  const { saved, timerObj } = addTimerRecord(endTime, label, 'timer', nextTimer);
  const next = nextTimer ? ', then ' + nextTimer.label + ' for ' + describeDuration(nextTimer.seconds) : '';
  return { ok: true, timerId: timerObj.id, message: label + ' set for ' + describeDuration(durationSeconds) + next + '.' + (saved ? '' : TIMER_NOT_SAVED) };
}

function addTimerRecord(endTime, label, kind, nextTimer) {
  const timerObj = { id: nextLocalRecordId(activeTimers), endTime, label, kind, intervalId: null, ringing: false };
  if (nextTimer) timerObj.nextTimer = { seconds: nextTimer.seconds, label: nextTimer.label.trim() };
  activeTimers.push(timerObj);
  const saved = saveTimers();
  renderTimers();
  startTimerCountdown(timerObj);
  return { timerObj, saved };
}

function createReminder(durationSeconds, text) {
  if (typeof durationSeconds !== 'number' || !Number.isInteger(durationSeconds) || durationSeconds <= 0 || durationSeconds > 86400) {
    return { ok: false, message: 'Reminders can be set from one second to 24 hours ahead.' };
  }
  const label = typeof text === 'string' ? text.trim() : '';
  if (!label || label.length > 120) return { ok: false, message: 'Tell me what the reminder is for, in a short phrase.' };
  const { saved } = addTimerRecord(Date.now() + durationSeconds * 1000, label, 'reminder');
  return { ok: true, message: `I'll remind you in ${describeDuration(durationSeconds)}: ${label}.${saved ? '' : TIMER_NOT_SAVED}` };
}

function createAlarm(spec, label = 'Alarm') {
  const endTime = nextAlarmTime(spec);
  if (!endTime) return { ok: false, message: 'Tell me a time such as 7:30 AM, up to one day ahead.' };
  const text = typeof label === 'string' && label.trim() ? label.trim().slice(0, 120) : 'Alarm';
  const { timerObj, saved } = addTimerRecord(endTime, text, 'alarm');
  const when = `${formatClock(endTime)} ${new Date(endTime).toDateString() === new Date().toDateString() ? 'today' : 'tomorrow'}`;
  return { ok: true, message: `${isPlainAlarm(timerObj) ? `Alarm set for ${when}.` : `I'll remind you at ${when}: ${text}.`}${saved ? '' : TIMER_NOT_SAVED}` };
}

function describeTimerRing(timer, overdue) {
  const clock = isPlainAlarm(timer) ? formatClock(timer.endTime) : '';
  const ring = timer.kind === 'timer'
    ? { title: 'Timer finished', body: `${timer.label} is done.`, speech: null }
    : isPlainAlarm(timer)
      ? { title: 'Alarm', body: `It's ${clock}.`, speech: `It's ${clock}. Your alarm is going off.` }
      : { title: 'Reminder', body: timer.label, speech: `Reminder: ${timer.label}.` };
  if (overdue) return { title: ring.title, body: `${isPlainAlarm(timer) ? `Alarm for ${clock}` : timer.label} (due while Olanga was closed)`, speech: null };
  return ring;
}

// Speak only while the assistant is idle; the alarm sound follows the words so
// neither masks the other. Busy, muted or restored reminders keep the original
// alarm sound without speaking over another conversation.
function announceTimer(timerObj, text) {
  if (typeof speakResponse !== 'function' || typeof State === 'undefined' || typeof currentState === 'undefined' ||
      currentState !== State.IDLE || (typeof isTtsMuted !== 'undefined' && isTtsMuted)) return false;
  let speech;
  try { speech = Promise.resolve(speakResponse(text)); } catch (_) { speech = Promise.resolve(); }
  speech.catch(() => {}).finally(() => {
    if (timerObj.ringing && activeTimers.includes(timerObj)) playAlarmSoundLoop();
  });
  return true;
}

function ringTimer(timerObj, overdue = false) {
  if (timerObj.ringing || timerObj.paused) return;
  if (timerObj.nextTimer) {
    // Anchor to the deadline even after suspension. A new identity prevents
    // a stale cancellation or correction from targeting the next interval.
    const previous = timerObj.label, next = timerObj.nextTimer;
    timerObj.endTime += next.seconds * 1000;
    timerObj.label = next.label;
    timerObj.id = nextLocalRecordId(activeTimers);
    delete timerObj.nextTimer;
    const saved = saveTimers();
    if (timerObj.endTime > Date.now()) {
      const remaining = describeDuration(Math.ceil((timerObj.endTime - Date.now()) / 1000));
      const body = next.label + ' has ' + remaining + ' left.' + (saved ? '' : TIMER_NOT_SAVED);
      try { window.electronAPI?.notify?.({ title: previous + ' finished', body }); } catch (_) {}
      if (!overdue && !alarmIntervalId) playAlarmSound();
      return;
    }
    overdue = true;
  }
  timerObj.ringing = true;
  const ring = describeTimerRing(timerObj, overdue);
  try { window.electronAPI?.notify?.({ title: ring.title, body: ring.body }); } catch (_) {}
  if (!ring.speech || !announceTimer(timerObj, ring.speech)) playAlarmSoundLoop();

  const card = document.getElementById(`timer-card-${timerObj.id}`);
  if (card) {
    card.classList.add('ringing');
    const pause = card.querySelector('.timer-resume-btn');
    if (pause && pause === document.activeElement) card.querySelector('.timer-btn-close')?.focus({ preventScroll: true });
    pause?.remove?.();
    const timeEl = card.querySelector('.timer-time');
    if (timeEl) timeEl.textContent = '00:00';
  }
}

// One write, card update and deadline check for the entire removal.
function applyTimerRemoval(remaining, requireSave = false) {
  const previous = activeTimers;
  activeTimers = remaining;
  const saved = saveTimers();
  if (!saved && requireSave) {
    activeTimers = previous;
    return false;
  }
  // A ringing alarm must be dismissible even when storage is full.
  if (!remaining.some(timer => timer.ringing)) stopTimerAlarm();
  renderTimers();
  scheduleTimerCountdowns();
  return saved;
}

function cancelTimer(id) {
  const timer = activeTimers.find(item => item.id === id);
  if (timer) {
    const saved = applyTimerRemoval(activeTimers.filter(item => item !== timer));
    return { ok: saved, message: `${timer.label} cancelled.${saved ? '' : ' The change could not be saved; this timer may return when Olanga reopens.'}` };
  }
  return { ok: false, message: 'That timer is no longer active.' };
}

function cancelTimerByLabel(label, kind) {
  if (typeof label !== 'string' || !label.trim()) return { ok: false, message: 'Please specify the timer name.' };
  // A clarified follow-up passes the selected record's ID.
  const records = kind ? activeTimers.filter(item => (item.kind || 'timer') === kind) : activeTimers;
  const byId = records.find(timer => timer.id === label.trim());
  if (byId) return cancelTimer(byId.id);
  const lowercaseLabel = label.toLowerCase().trim();
  const matched = records.filter(t => t.label.toLowerCase().trim() === lowercaseLabel);
  if (matched.length > 1) return cancellationChoices(matched, `More than one timer is named "${label.trim()}". Which one should I cancel?`);
  if (matched.length === 1) return cancelTimer(matched[0].id);
  return { ok: false, message: `No active timer named "${label.trim()}" was found.` };
}

function timerNoun(timer) {
  if (timer.kind === 'timer') return timer.label.toLowerCase() === 'timer' ? 'Timer' : `${timer.label} timer`;
  return isPlainAlarm(timer) ? 'Alarm' : 'Reminder';
}

function describeActiveTimer(timer) {
  const next = timer.nextTimer ? ', then ' + timer.nextTimer.label + ' for ' + describeDuration(timer.nextTimer.seconds) : '';
  if (timer.paused) return `${timer.label}, paused${String(timer.id).startsWith('import-') ? ' after import' : ''} with ${formatTime(timer.remainingMs)} remaining` + next;
  if (timer.kind === 'alarm') return `${timer.label} at ${formatClock(timer.endTime)}`;
  return `${timer.label} with ${formatTime(Math.max(0, timer.endTime - Date.now()))} left` + next;
}

// Keep the original slots. Rebuilding a shorter list after deletion would make
// "the second one" refer to something the user was never offered.
function offeredRecords(target, records, offeredIds, field, { partial = true, exactOnly = false } = {}) {
  if (!Array.isArray(offeredIds) || !offeredIds.length || typeof target !== 'string') return [];
  const supplied = target.trim();
  const label = supplied.toLowerCase();
  if (!label) return [];
  const choices = records.filter(item => offeredIds.includes(item.id));
  const exact = choices.filter(item => item.id === supplied || item[field].trim().toLowerCase() === label);
  if (exactOnly) return exact;
  const ordinal = /^(?:(?:the|option|number|choice) )?(first|second|third|fourth|fifth|one|two|three|four|five|[1-5])(?: one| timer| task| alarm| reminder)?[.!?]?$/.exec(label);
  if (ordinal) {
    const index = Number(ordinal[1]) || ['first', 'second', 'third', 'fourth', 'fifth', 'one', 'two', 'three', 'four', 'five'].indexOf(ordinal[1]) % 5 + 1;
    const selected = choices.find(item => item.id === offeredIds[index - 1]);
    // A record named "Second" can itself be the first item in the list.
    if (exact.length && (exact.length !== 1 || exact[0] !== selected)) return [];
    return selected ? [selected] : [];
  }
  if (exact.length) return exact;
  const answer = label.replace(/[.!?]$/, '').replace(/^(?:the|my) /, '').replace(/ (?:one|timer|alarm|reminder|task)$/, '').trim();
  if (!answer || /^(?:it|this|that|yes|no|okay|one|either|both|all|them|those|\d+)$/.test(answer)) return [];
  const names = choices.filter(item => item[field].trim().toLowerCase() === answer);
  return names.length || !partial ? names : choices.filter(item => item[field].toLowerCase().includes(answer));
}

function findTimerForChange(text, offeredIds = activeTimers.map(timer => timer.id), exactOnly = false) {
  const matches = offeredRecords(text, activeTimers, offeredIds, 'label', { exactOnly });
  if (matches.length === 1) return { timer: matches[0] };
  if (matches.length > 1) return cancellationChoices(matches, 'Which timer do you mean?');
  return { ok: false, message: 'No active timer matches that name.' };
}

function cancellationChoices(timers, question) {
  const offered = timers.slice(0, 5);
  const options = offered.map(describeActiveTimer).join('; ');
  return { ok: false, clarification: true, candidateIds: offered.map(timer => timer.id),
    message: question + ' ' + options + '. Say the name or number.' };
}

// A timer, an alarm and a reminder can have the same label. Keep the
// requested kind through the selection, including any clarification.
function stopTimers(kind, silenceBell = false) {
  const records = !kind ? activeTimers : kind === 'ringing' ? activeTimers.filter(item => item.ringing) :
    activeTimers.filter(item => (item.kind || 'timer') === kind);
  let ringing = records.filter(timer => timer.ringing);
  if (!ringing.length && silenceBell) ringing = activeTimers.filter(timer => timer.ringing);
  if (ringing.length) {
    const dismissed = new Set(ringing);
    const saved = applyTimerRemoval(activeTimers.filter(item => !dismissed.has(item)));
    return { ok: saved, message: `${ringing.length === 1 ? `${timerNoun(ringing[0])} dismissed.` : `Dismissed ${ringing.length} alarms and timers.`}${saved ? '' : ' The change could not be saved; it may return when Olanga reopens.'}` };
  }
  if (!records.length) {
    const message = kind === 'ringing' ? 'Nothing is ringing.' :
      kind ? 'You have no active ' + kind + 's.' : 'You have no active timers, alarms or reminders.';
    return { ok: false, message };
  }
  if (records.length === 1) return cancelTimer(records[0].id);
  return cancellationChoices(records, 'Which one should I cancel?');
}

// Only countdowns can be adjusted. The order retained in a clarification
// belongs to the offered records, even if another timer starts or is removed.
function selectCountdown(target = '', offeredIds = null) {
  const clocks = activeTimers.filter(item => !item.kind || item.kind === 'timer');
  const label = target.trim().toLowerCase();
  if (offeredIds) return offeredRecords(target, clocks, offeredIds, 'label', { partial: false });
  if (!label) return clocks;
  const byId = clocks.find(item => item.id === target);
  return byId ? [byId] : clocks.filter(item => item.label.trim().toLowerCase() === label);
}

function changeCountdown({ change, target = '', seconds = 0 }) {
  const fail = message => ({ ok: false, message });
  const adjusts = change === 'extend' || change === 'shorten' || change === 'reset';
  if (!['check', 'pause', 'resume', 'extend', 'shorten', 'reset'].includes(change) ||
      !Number.isSafeInteger(seconds) || (adjusts ? seconds < 1 || seconds > 86400 : seconds !== 0) || typeof target !== 'string') {
    return fail('Please specify a timer and a valid duration.');
  }
  const matches = selectCountdown(target);
  if (!matches.length) return fail(target ? 'I couldn’t find that countdown.' : 'There are no countdown timers.');
  if (matches.length > 1) {
    const offered = matches.slice(0, 5);
    const choices = offered.map((clock, i) => (i + 1) + '. ' + describeActiveTimer(clock));
    return { ok: false, clarification: true, candidateIds: offered.map(clock => clock.id),
      message: 'Which timer? ' + choices.join('. ') + '. Say its name or number.' };
  }
  const timer = matches[0], name = timerNoun(timer);
  const now = Date.now();
  const remaining = timer.paused ? timer.remainingMs : Math.max(0, timer.endTime - now);
  const done = message => ({ ok: true, verified: true, timerId: timer.id, message });
  const left = ms => describeDuration(Math.ceil(ms / 1000));
  if (change === 'check') return done(remaining > 0
    ? name + (timer.paused ? ' is paused with ' : ' has ') + left(remaining) + ' left.' + (timer.nextTimer ? ' Then ' + timer.nextTimer.label + ' for ' + describeDuration(timer.nextTimer.seconds) + '.' : '') : name + ' has finished.');
  if ((timer.ringing || !remaining) && change !== 'extend') return fail(name + ' has finished. You can add time or dismiss it.');
  if (change === 'pause' && timer.paused) return done(name + ' is already paused.');
  if (change === 'resume' && !timer.paused) return done(name + ' is already running.');
  const next = { ...timer };
  const ms = change === 'reset' ? seconds * 1000 : remaining + (change === 'shorten' ? -1 : 1) * seconds * 1000;
  if (ms <= 0) return fail('That would end the timer. It still has ' + left(remaining) + ' left.');
  if (!Number.isSafeInteger(ms) || ms > 31536000000) return fail('The requested time is too long.');
  if (change === 'pause' || (timer.paused && change !== 'resume')) {
    next.paused = true;
    next.remainingMs = ms;
  } else {
    next.endTime = now + ms;
    next.ringing = false;
    delete next.paused;
    delete next.remainingMs;
  }
  const index = activeTimers.indexOf(timer);
  activeTimers[index] = next;
  if (!saveTimers()) {
    activeTimers[index] = timer;
    return fail('I couldn’t save the change. The original timer is unchanged.');
  }
  if (timer.ringing && !activeTimers.some(item => item.ringing)) stopTimerAlarm();
  renderTimers();
  scheduleTimerCountdowns();
  const action = next.paused ? ' is paused with ' : change === 'resume' ? ' resumed with ' : ' now has ';
  return done(name + action + left(ms) + ' left.');
}

function clearAllTimers() {
  const retained = activeTimers.filter(timer => timer.kind && timer.kind !== 'timer');
  if (retained.length === activeTimers.length) return { ok: true, message: 'There are no countdown timers to clear.' };
  if (!applyTimerRemoval(retained, true)) return { ok: false, message: 'I couldn’t save the change. Your timers are unchanged.' };
  return { ok: true, message: retained.length ? 'All countdown timers cleared. Alarms and reminders are unchanged.' : 'All timers cleared.' };
}

// Replacing a list must not strand a keyboard user on the document body.
// Preserve the record even when a different item is removed by voice.
function rememberListPosition(list, inputId) {
  const scroll = list.scrollTop;
  const active = document.activeElement;
  const row = active && list.contains?.(active) ? active.parentElement : null;
  const index = row ? Array.prototype.indexOf.call(list.children, row) : -1;
  return () => {
    list.scrollTop = scroll;
    if (index < 0 || active === document.activeElement) return;
    const same = document.getElementById(row.id);
    const target = same || list.children[Math.min(index, list.children.length - 1)];
    const control = target?.getElementsByClassName(active.className)[0] ||
      target?.querySelector('button, input') || document.getElementById(inputId);
    control?.focus({ preventScroll: true });
  };
}

function syncClearButton(buttonId, disabled, inputId) {
  const button = document.getElementById(buttonId);
  if (!button || button.disabled === disabled) return;
  const hadFocus = disabled && document.activeElement === button;
  button.disabled = disabled;
  if (hadFocus) document.getElementById(inputId)?.focus({ preventScroll: true });
}

function renderTimers() {
  publishTimerOverlay();
  if (!timersContainer) return;
  syncClearButton('timersClearBtn', !activeTimers.some(timer => !timer.kind || timer.kind === 'timer'), 'timerInput');
  const restore = rememberListPosition(timersContainer, 'timerInput');
  timersContainer.innerHTML = '';

  if (activeTimers.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'timers-empty';
    emptyEl.textContent = 'No active timers';
    timersContainer.appendChild(emptyEl);
    restore();
    return;
  }

  activeTimers.forEach(timer => {
    const card = document.createElement('div');
    card.className = `timer-card ${timer.ringing ? 'ringing' : ''}`;
    card.id = `timer-card-${timer.id}`;
    card.dataset.kind = timer.kind || 'timer';

    const remainingMs = timer.endTime - Date.now();
    const formatted = formatTime(timer.paused ? timer.remainingMs : Math.max(0, remainingMs));
    const status = timer.paused ? '<span class="timer-status">Paused</span>' : '';
    const when = timer.kind === 'alarm' ? `<span class="timer-when">${escapeHTML(formatClock(timer.endTime))}</span>` :
      timer.nextTimer ? `<span class="timer-when">Next · ${escapeHTML(timer.nextTimer.label)} ${formatTime(timer.nextTimer.seconds * 1000)}</span>` : '';

    card.innerHTML = `
      <div class="timer-info">
        <div class="timer-caption"><span class="timer-label">${escapeHTML(timer.label)}</span>${status}</div>${when}
        <span class="timer-time">${formatted}</span>
      </div>
      <button type="button" class="timer-btn-close">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      </button>
    `;

    card.querySelector('.timer-label').title = timer.label;
    const closeBtn = card.querySelector('.timer-btn-close');
    closeBtn.title = 'Dismiss ' + timer.label;
    closeBtn.setAttribute('aria-label', closeBtn.title);
    closeBtn.addEventListener('click', () => {
      const result = cancelTimer(timer.id);
      if (!result.ok && typeof showError === 'function') showError(result.message);
    });

    if (!timer.ringing && (timer.paused || timer.kind === 'timer')) {
      const toggle = document.createElement('button');
      const verb = timer.paused ? 'Resume' : 'Pause';
      toggle.type = 'button';
      toggle.className = 'timer-resume-btn';
      toggle.title = verb + ' ' + timer.label;
      toggle.setAttribute('aria-label', toggle.title);
      toggle.innerHTML = '<svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">' +
        (timer.paused ? '<path d="M5 3L17 10L5 17Z"/>' : '<rect x="4" y="3" width="4" height="14" rx="1"/><rect x="12" y="3" width="4" height="14" rx="1"/>') + '</svg>';
      toggle.addEventListener('click', () => {
        const result = timer.paused && (timer.kind !== 'timer' || !timer.remainingMs)
          ? resumeImportedTimer(timer.id)
          : changeCountdown({ change: timer.paused ? 'resume' : 'pause', target: timer.id });
        if (!result.ok && typeof showError === 'function') showError(result.message);
      });
      card.insertBefore(toggle, closeBtn);
    }
    timersContainer.appendChild(card);
  });
  restore();
}

function updateTimerDisplay(timerObj) {
  const card = document.getElementById(`timer-card-${timerObj.id}`);
  if (!card) return;

  const timeEl = card.querySelector('.timer-time');
  if (!timeEl) return;

  const remainingMs = timerObj.endTime - Date.now();
  const text = formatTime(remainingMs > 0 ? remainingMs : 0);
  if (timeEl.textContent !== text) timeEl.textContent = text;
}

function formatTime(ms) {
  const totalSecs = Math.ceil(ms / 1000);
  const hrs = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;

  let result = '';
  if (hrs > 0) {
    result += (hrs < 10 ? '0' + hrs : hrs) + ':';
  }
  result += (mins < 10 ? '0' + mins : mins) + ':';
  result += (secs < 10 ? '0' + secs : secs);
  return result;
}

function parseTimerInput(input) {
  if (typeof input !== 'string') return 0;
  const cleaned = input.toLowerCase().trim();
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) return Number.isFinite(Number(cleaned)) ? Number(cleaned) : 0;
  const token = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gy;
  let position = 0, seconds = 0;
  while (position < cleaned.length) {
    token.lastIndex = position;
    const match = token.exec(cleaned);
    if (!match) return 0;
    seconds += Number(match[1]) * (/^h/.test(match[2]) ? 3600 : /^m/.test(match[2]) ? 60 : 1);
    position = token.lastIndex;
    const separator = /^\s*(?:,\s*)?(?:and\s+)?/.exec(cleaned.slice(position))[0];
    position += separator.length;
    if (position === cleaned.length && /,|and/.test(separator)) return 0;
  }
  return Number.isFinite(seconds) ? seconds : 0;
}

function playAlarmSound() {
  // A suspended audio device may never finish starting. Keep at most one pulse
  // alive, and release it on dismissal or timeout before attempting another.
  if (stopAlarmPlayback) return;
  let ctx, osc, gain;
  let watchdog;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(watchdog);
    if (stopAlarmPlayback === release) stopAlarmPlayback = null;
    try { osc?.disconnect(); } catch (_) {}
    try { gain?.disconnect(); } catch (_) {}
    try { if (ctx && ctx.state !== 'closed') Promise.resolve(ctx.close()).catch(() => {}); } catch (_) {}
  };
  stopAlarmPlayback = release;
  watchdog = setTimeout(release, 5000);
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') {
      Promise.resolve(ctx.resume()).catch(error => {
        release();
        console.error('Failed to resume alarm sound:', error);
      });
    }
    osc = ctx.createOscillator();
    gain = ctx.createGain();
    osc.onended = release;

    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);

    gain.gain.setValueAtTime(0.5, ctx.currentTime);
    const now = ctx.currentTime;

    gain.gain.setValueAtTime(0.5, now);
    gain.gain.exponentialRampToValueAtTime(0.01, now + 0.15);

    gain.gain.setValueAtTime(0.5, now + 0.3);
    gain.gain.exponentialRampToValueAtTime(0.01, now + 0.45);

    gain.gain.setValueAtTime(0.5, now + 0.6);
    gain.gain.exponentialRampToValueAtTime(0.01, now + 0.75);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + 1.0);
  } catch (err) {
    release();
    console.error('Failed to play alarm sound:', err);
  }
}

function playAlarmSoundLoop() {
  if (alarmIntervalId) return;

  playAlarmSound();

  alarmIntervalId = setInterval(() => {
    const stillRinging = activeTimers.some(t => t.ringing);
    if (stillRinging) {
      // Beeps would keep end-of-speech detection from finishing a spoken
      // "stop", so they pause while the user's voice is being recorded.
      const listening = typeof State !== 'undefined' && typeof currentState !== 'undefined' && currentState === State.LISTENING;
      if (!listening) playAlarmSound();
    } else {
      stopTimerAlarm();
    }
  }, 2000);
}

// ============================================
// TASK / CHECKLIST MANAGEMENT SUBSYSTEM
// ============================================

function saveTasks() {
  try {
    localStorage.setItem('olanga_tasks', JSON.stringify(activeTasks));
    return true;
  } catch (error) {
    console.error('Failed to save tasks:', error);
    return false;
  }
}

// Task references and page cursors expire whenever the checklist changes.
let checklistRevision = 0;
function loadTasks() {
  checklistRevision++;
  try {
    const stored = JSON.parse(localStorage.getItem('olanga_tasks') || '[]');
    const seen = new Set();
    activeTasks = Array.isArray(stored) ? stored.filter(task => {
      if (!task || typeof task.id !== 'string' || !task.id || seen.has(task.id) || typeof task.text !== 'string' || !task.text.trim()) return false;
      seen.add(task.id);
      return true;
    }).map(task => ({ id: task.id, text: task.text, completed: task.completed === true, dueDate: typeof task.dueDate === 'string' ? task.dueDate : null })) : [];
  } catch (error) {
    console.error('Failed to load tasks:', error);
    activeTasks = [];
  }
}

function finishTaskChange(message, previous, changedId) {
  const saved = saveTasks();
  if (!saved) activeTasks = previous;
  else checklistRevision++;
  // Even on failure, reset a checkbox the browser already toggled.
  renderTasks(changedId);
  const failure = 'The checklist change could not be saved. Nothing was changed.';
  const container = document.getElementById('tasksContainer');
  if (container) {
    let notice = document.getElementById('tasksSaveStatus');
    if (!notice) { notice = document.createElement('p'); notice.id = 'tasksSaveStatus'; notice.setAttribute('role', 'status'); container.appendChild(notice); }
    notice.textContent = saved ? '' : failure;
    notice.hidden = saved;
  }
  return { ok: saved, message: saved ? message : failure, ...(saved && changedId ? { taskId: changedId } : {}) };
}

function findTaskForChange(idOrText) {
  if (typeof idOrText !== 'string' || !idOrText.trim()) return { ok: false, message: 'Please specify the task name.' };
  const target = idOrText.trim().toLowerCase();
  const byId = activeTasks.find(task => task.id === idOrText);
  if (byId) return { task: byId };
  const exact = activeTasks.filter(task => task.text.toLowerCase().trim() === target);
  const matches = exact.length ? exact : activeTasks.filter(task => task.text.toLowerCase().includes(target));
  if (matches.length === 1) return { task: matches[0] };
  if (matches.length > 1) {
    const offered = matches.slice(0, 5);
    const options = offered.map((task, index) => {
      const text = task.text.replace(/[\r\n\[\]]+/g, ' ').trim();
      return (index + 1) + '. ' + (text.length > 80 ? text.slice(0, 79) + '…' : text);
    });
    return { ok: false, clarification: true, candidateIds: offered.map(task => task.id),
      message: `More than one task matches "${idOrText.trim()}". ${options.join('. ')}. Say the name or number.` };
  }
  return { ok: false, message: `No task matching "${idOrText.trim()}" was found.` };
}

function describeTaskDue(date) {
  return typeof OlangaIntents !== 'undefined' && OlangaIntents.taskDates ? OlangaIntents.taskDates.describe(date) : date;
}

function addTask(text, dueDate = null) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, message: 'The task needs a name.' };
  const id = nextLocalRecordId(activeTasks);
  const previous = activeTasks.slice();

  activeTasks.push({
    id,
    text: text.trim(),
    completed: false,
    dueDate: typeof dueDate === 'string' && dueDate.trim() ? dueDate.trim() : null
  });

  return finishTaskChange(`Added "${text.trim()}" to your checklist.${typeof dueDate === 'string' && dueDate.trim() ? ` Due ${describeTaskDue(dueDate.trim())}.` : ''}`, previous, id);
}

function removeTask(idOrText) {
  const match = findTaskForChange(idOrText);
  if (!match.task) return match;
  const previous = activeTasks.slice();
  activeTasks.splice(activeTasks.indexOf(match.task), 1);
  return finishTaskChange(`Removed "${match.task.text}" from your checklist.`, previous, match.task.id);
}

function clearAllTasks() {
  const previous = activeTasks;
  activeTasks = [];
  return finishTaskChange('Your checklist is clear.', previous);
}

function setTaskDue(idOrText, dueDate) {
  const match = findTaskForChange(idOrText);
  if (!match.task) return match;
  const previous = activeTasks.slice();
  const due = typeof dueDate === 'string' && dueDate.trim() ? dueDate.trim() : null;
  activeTasks[activeTasks.indexOf(match.task)] = { ...match.task, dueDate: due };
  return finishTaskChange(due ? `"${match.task.text}" is due ${describeTaskDue(due)}.` : `Cleared the due date for "${match.task.text}".`, previous, match.task.id);
}

function toggleTaskComplete(id) {
  const task = activeTasks.find(t => t.id === id);
  if (task) return completeTask(id, !task.completed);
}

function completeTask(idOrText, markDone = true) {
  const match = findTaskForChange(idOrText);
  if (!match.task) return match;
  const previous = activeTasks.slice();
  activeTasks[activeTasks.indexOf(match.task)] = { ...match.task, completed: !!markDone };
  return finishTaskChange(`Marked "${match.task.text}" ${markDone ? 'complete' : 'incomplete'}.`, previous, match.task.id);
}

function updateTaskRow(item, task) {
  item.querySelector('.task-checkbox').checked = task.completed;
  item.querySelector('.task-text').classList.toggle('completed', task.completed);
  const due = item.querySelector('.task-due');
  const date = task.dueDate ? 'Due ' + task.dueDate : '';
  if (date !== due.textContent) due.textContent = date;
  due.hidden = !date;
}

function createTaskRow(task) {
  const item = document.createElement('div');
  item.className = 'task-item';
  item.id = `task-item-${task.id}`;
  item.innerHTML = `
    <input type="checkbox" class="task-checkbox" />
    <div class="task-content">
      <span class="task-text"></span>
      <span class="task-due"></span>
    </div>
    <button type="button" class="task-delete-btn">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="3 6 5 6 21 6"></polyline>
        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
      </svg>
    </button>
  `;
  const text = item.querySelector('.task-text');
  text.textContent = text.title = task.text;
  const checkbox = item.querySelector('.task-checkbox');
  checkbox.setAttribute('aria-label', task.text);
  checkbox.addEventListener('change', () => toggleTaskComplete(task.id));
  const remove = item.querySelector('.task-delete-btn');
  remove.title = 'Delete ' + task.text;
  remove.setAttribute('aria-label', remove.title);
  remove.addEventListener('click', () => removeTask(task.id));
  updateTaskRow(item, task);
  return item;
}

function renderTasks(changedId) {
  const list = document.getElementById('tasksList');
  if (!list) return;
  syncClearButton('tasksClearBtn', activeTasks.length === 0, 'taskInput');
  if (changedId && activeTasks.length) {
    const task = activeTasks.find(record => record.id === changedId);
    const item = document.getElementById(`task-item-${changedId}`);
    if (item && item.parentElement === list) {
      if (task) updateTaskRow(item, task);
      else {
        const restore = rememberListPosition(list, 'taskInput');
        item.remove();
        restore();
      }
      return;
    }
    if (task && activeTasks.length > 1 && list.children.length === activeTasks.length - 1) {
      list.appendChild(createTaskRow(task));
      return;
    }
  }
  const restore = rememberListPosition(list, 'taskInput');
  if (activeTasks.length) {
    list.replaceChildren(...activeTasks.map(createTaskRow));
  } else {
    const empty = document.createElement('div');
    empty.className = 'tasks-empty';
    empty.textContent = 'Checklist is empty';
    list.replaceChildren(empty);
  }
  restore();
}


// Imported clocks never ring or count down until the user resumes each one.
function resumeImportedTimer(id) {
  const timer = activeTimers.find(item => item.id === id && item.paused);
  if (!timer) return { ok: false, message: 'This imported timer is no longer paused.' };
  const previous = { ...timer }; timer.endTime = Date.now() + Math.max(1000, timer.remainingMs); delete timer.paused; delete timer.remainingMs;
  if (!saveTimers()) { Object.assign(timer, previous); return { ok: false, message: 'The timer could not be resumed because the change could not be saved.' }; }
  renderTimers(); scheduleTimerCountdowns(); return { ok: true, message: timer.label + ' resumed.' };
}
function restoreLocalRecord(key, raw) {
  if (raw === null) localStorage.removeItem(key); else localStorage.setItem(key, raw);
  if (localStorage.getItem(key) !== raw) throw new Error('Restored local data could not be verified.');
}
window.OlangaTimersAdapter = {
  original: () => localStorage.getItem(TIMERS_STORAGE_KEY),
  portable: () => activeTimers.map(timer => ({ label: timer.label, kind: timer.kind || 'timer', ...(timer.nextTimer ? { nextTimer: { ...timer.nextTimer } } : {}), remainingMs: Math.max(0, Math.round(timer.paused ? timer.remainingMs : timer.endTime - Date.now())) })),
  replacePaused(items) {
    const before = localStorage.getItem(TIMERS_STORAGE_KEY), now = Date.now();
    const next = items.map((item, index) => ({ id: 'import-' + now + '-' + index, label: item.label, kind: item.kind, paused: true, ...(item.nextTimer ? { nextTimer: item.nextTimer } : {}), remainingMs: item.remainingMs, endTime: now + Math.max(1000, item.remainingMs) }));
    restoreLocalRecord(TIMERS_STORAGE_KEY, JSON.stringify(next)); loadTimers();
    return before;
  },
  rollback(raw) { restoreLocalRecord(TIMERS_STORAGE_KEY, raw); loadTimers(); }
};
window.OlangaChecklistAdapter = {
  original: () => localStorage.getItem('olanga_tasks'),
  portable: () => activeTasks.map(task => ({ id: task.id, text: task.text, completed: !!task.completed, dueDate: task.dueDate || null })),
  replace(items) { restoreLocalRecord('olanga_tasks', JSON.stringify(items)); loadTasks(); renderTasks(); },
  rollback(raw) { restoreLocalRecord('olanga_tasks', raw); loadTasks(); renderTasks(); }
};
