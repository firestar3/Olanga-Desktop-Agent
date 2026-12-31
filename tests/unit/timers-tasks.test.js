const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../../js/timers-tasks.js'), 'utf8');

function harness(store = new Map(), start = 100000) {
  let now = start, nextInterval = 0, alarms = 0;
  const overlaySnapshots = [];
  const intervals = new Map(), timeouts = new Map(), listeners = new Map();
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const context = vm.createContext({
    Date: Clock, console: { log() {}, error() {}, warn() {} },
    mainScreen: { classList: { contains: () => false } },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { listeners.set('home', this.callback); }
      disconnect() { listeners.delete('home'); }
    },
    OlangaTimerOverlay: require('../../shared/timer-overlay'), timerOverlayEnabled: false, window: {
      addEventListener(name, fn) { listeners.set(name, fn); },
      electronAPI: {
        setTimerOverlaySnapshot(snapshot) { overlaySnapshots.push(JSON.parse(JSON.stringify(snapshot))); },
        onAppClockChanged(fn) { listeners.set('native-clock', fn); return () => listeners.delete('native-clock'); }
      }
    },
    activeTimers: [], activeTasks: [], alarmIntervalId: null, timersContainer: null,
    document: { hidden: false, getElementById() { return null; }, addEventListener(name, fn) { listeners.set(name, fn); } },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
    setInterval(fn, delay) { const id = ++nextInterval; intervals.set(id, { fn, delay }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, delay) { const id = ++nextInterval; timeouts.set(id, { fn, delay, at: now + delay }); return id; },
    clearTimeout(id) { timeouts.delete(id); }
  });
  vm.runInContext(source, context);
  context.playAlarmSound = () => { alarms++; };
  return { context, store, intervals, timeouts, listeners, overlaySnapshots, get alarms() { return alarms; }, jumpClock(ms) { now += ms; },
    advance(ms) {
      now += ms;
      const repeating = [...intervals];
      for (const [id, timer] of [...timeouts]) if (timeouts.has(id) && timer.at <= now) { timeouts.delete(id); timer.fn(); }
      for (const [id, interval] of repeating) if (intervals.has(id)) interval.fn();
    }
  };
}

test('consecutive timers advance at the first deadline, refresh the card and ring only at the final deadline', () => {
  const fx = harness(), notices = [];
  const { context: c, overlaySnapshots } = fx;
  c.window.electronAPI.notify = notice => notices.push(notice);
  c.timerOverlayEnabled = true;
  const first = c.createTimer(10, 'Focus', { seconds: 5, label: 'Break' });
  assert.match(first.message, /10 seconds, then Break for 5 seconds/);
  assert.match(c.changeCountdown({ change: 'check' }).message, /Then Break/);
  assert.equal(fx.timeouts.size, 1);
  fx.advance(10000);
  assert.equal(c.activeTimers.length, 1);
  const next = c.activeTimers[0];
  assert.notEqual(next.id, first.timerId);
  assert.equal(next.label, 'Break');
  assert.equal(next.endTime, 115000);
  assert.equal(next.nextTimer, undefined);
  assert.equal(next.ringing, false);
  assert.equal(overlaySnapshots.at(-1).timers[0].label, 'Break');
  assert.equal(fx.intervals.size, 0);
  assert.equal(fx.alarms, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /Break has 5 seconds left/);
  assert.equal(c.cancelTimer(first.timerId).ok, false);
  fx.advance(5000);
  assert.equal(next.ringing, true);
  assert.equal(notices.length, 2);
  assert.equal(fx.intervals.size, 1);
  assert.equal(fx.timeouts.size, 0);
  c.stopTimers();
  assert.equal(c.activeTimers.length, 0);
  assert.equal(fx.intervals.size, 0);
});

test('suspending or restarting across an interval never extends the second timer or repeats a missed chime', () => {
  for (const restart of [false, true]) for (const elapsed of [12000, 16000]) {
    let fx = harness();
    fx.context.createTimer(10, 'Focus', { label: 'Break', seconds: 5 });
    if (restart) {
      fx = harness(fx.store, 100000 + elapsed);
      fx.context.loadTimers();
    } else fx.advance(elapsed);
    const next = fx.context.activeTimers[0];
    assert.equal(next.label, 'Break');
    assert.equal(next.endTime, 115000);
    assert.equal(next.ringing, elapsed >= 15000);
    assert.equal(fx.alarms, restart && elapsed < 15000 ? 0 : 1);
    assert.equal(fx.intervals.size, Number(elapsed >= 15000));
    assert.equal(JSON.parse(fx.store.get('olanga_timers'))[0].nextTimer, undefined);
  }
});

test('edits, paused import, resume and cancellation apply to one sequence, invalid metadata stays inert', () => {
  const first = harness();
  const c = first.context;
  c.createTimer(15, 'Focus', { label: 'Break', seconds: 5 });
  first.advance(2000);
  c.changeCountdown({ change: 'pause' });
  c.changeCountdown({ change: 'extend', seconds: 7 });
  const imported = harness();
  const d = imported.context;
  d.window.OlangaTimersAdapter.replacePaused(c.window.OlangaTimersAdapter.portable());
  imported.advance(60000);
  assert.equal(imported.alarms, 0);
  assert.equal(d.activeTimers[0].remainingMs, 20000);
  assert.equal(d.activeTimers[0].nextTimer.seconds, 5);
  d.changeCountdown({ change: 'resume' });
  imported.advance(20000);
  assert.equal(d.activeTimers[0].label, 'Break');
  c.cancelTimer(c.activeTimers[0].id);
  first.advance(60000);
  assert.equal(first.alarms, 0);
  assert.equal(c.activeTimers.length, 0);
  assert.equal(c.createTimer(10, 'Focus', { label: 'Break', seconds: 0 }).ok, false);
  first.store.set('olanga_timers', JSON.stringify([{ id: 'test', endTime: 200000, label: 'Tea',
    nextTimer: { seconds: 300, label: 'Bad', command: 'open app' } }]));
  c.loadTimers();
  assert.equal(c.activeTimers[0].nextTimer, undefined);
});

test('pause, precise adjustment, restore and resume retain the same countdown and a single deadline', () => {
  const first = harness();
  const { context } = first;
  context.timerOverlayEnabled = true;
  const started = context.createTimer(90, 'Tea');
  assert.equal(started.message, 'Tea set for 1 minute 30 seconds.');
  first.advance(12789);
  assert.equal(context.changeCountdown({ change: 'pause', target: 'Tea' }).ok, true);
  assert.equal(context.activeTimers[0].remainingMs, 77211);
  assert.equal(first.overlaySnapshots.at(-1).timers[0].paused, true);
  assert.equal(first.timeouts.size, 0);
  first.advance(200000);
  assert.equal(first.alarms, 0);
  assert.equal(context.changeCountdown({ change: 'pause' }).ok, true);
  assert.equal(context.changeCountdown({ change: 'extend', seconds: 300 }).ok, true);
  assert.equal(context.activeTimers[0].remainingMs, 377211);
  assert.match(context.changeCountdown({ change: 'check' }).message, /paused with 6 minutes 18 seconds/);
  const reopened = harness(first.store, 800000);
  const c = reopened.context;
  c.loadTimers();
  assert.equal(c.activeTimers[0].id, started.timerId);
  assert.equal(c.activeTimers[0].remainingMs, 377211);
  assert.equal(reopened.timeouts.size, 0);
  assert.equal(c.changeCountdown({ change: 'resume' }).ok, true);
  assert.equal(c.changeCountdown({ change: 'shorten', seconds: 300 }).ok, true);
  assert.equal(c.activeTimers[0].endTime, 877211);
  assert.equal(c.activeTimers[0].paused, undefined);
  reopened.advance(77210);
  assert.equal(reopened.alarms, 0);
  assert.equal(reopened.timeouts.size, 1);
  reopened.advance(1);
  assert.equal(reopened.alarms, 1);
  assert.equal(c.changeCountdown({ change: 'pause' }).ok, false);
  assert.equal(c.changeCountdown({ change: 'extend', seconds: 10 }).ok, true);
  assert.equal(c.activeTimers[0].ringing, false);
  assert.equal(reopened.intervals.size, 0);
  reopened.advance(10000);
  assert.equal(reopened.alarms, 2);
});

test('absolute countdown corrections preserve pause state and identity across reload', () => {
  const app = harness();
  const id = app.context.createTimer(600, 'Study').timerId;
  app.advance(13000);
  const changed = app.context.changeCountdown({ change: 'reset', seconds: 75, target: id });
  assert.equal(changed.timerId, id);
  assert.match(changed.message, /1 minute 15 seconds/);
  app.context.changeCountdown({ change: 'pause', target: id });
  app.advance(200000);
  assert.equal(app.context.changeCountdown({ change: 'reset', seconds: 1200, target: id }).ok, true);
  assert.equal(app.context.changeCountdown({ change: 'reset', seconds: 0, target: id }).ok, false);
  const restored = harness(app.store, 800000);
  restored.context.loadTimers();
  assert.equal(restored.context.activeTimers.length, 1);
  const [timer] = restored.context.activeTimers;
  assert.equal(timer.id, id);
  assert.equal(timer.label, 'Study');
  assert.equal(timer.paused, true);
  assert.equal(timer.remainingMs, 1200000);
  assert.equal(restored.timeouts.size, 0);
});

test('countdown edits never touch alarms or reminders and roll back invalid or unsaved mutations', () => {
  const app = harness(), { context, store } = app;
  context.createReminder(120, 'Tea');
  context.createAlarm('7:00 AM', 'Tea');
  assert.equal(context.changeCountdown({ change: 'pause', target: 'Tea' }).ok, false);
  context.createTimer(60, 'Tea');
  const before = store.get('olanga_timers');
  const original = context.activeTimers[2];
  for (const operation of [{ change: 'extend', seconds: 86401 }, { change: 'shorten', seconds: 60 },
    { change: 'shorten', seconds: -1 }, { change: 'clear' }, { change: 'pause', seconds: 1 }]) {
    assert.equal(context.changeCountdown(operation).ok, false);
  }
  context.localStorage.setItem = () => { throw new Error('Quota'); };
  for (const change of ['pause', 'extend', 'shorten']) {
    const result = context.changeCountdown({ change, target: 'Tea', seconds: change === 'pause' ? 0 : 1 });
    assert.equal(result.ok, false);
    assert.match(result.message, /unchanged/);
    assert.equal(context.activeTimers[2], original);
    assert.equal(context.activeTimers[2].paused, undefined);
  }
  assert.equal(store.get('olanga_timers'), before);
  assert.equal(app.timeouts.size, 1);
  app.advance(60000);
  assert.equal(app.alarms, 1);
});

test('numbered timer choices keep their identity after a list change', () => {
  const { context } = harness();
  const first = context.createTimer(60, 'Focus').timerId;
  const second = context.createTimer(120, 'Focus').timerId;
  const response = context.changeCountdown({ change: 'pause', target: 'Focus' });
  assert.equal(response.clarification, true);
  assert.deepEqual([...response.candidateIds], [first, second]);
  assert.equal(context.selectCountdown('Focus', response.candidateIds).length, 2);
  context.cancelTimer(first);
  context.createTimer(240, 'Work');
  assert.equal(context.selectCountdown('first', response.candidateIds).length, 0);
  assert.equal(context.selectCountdown('Work', response.candidateIds).length, 0);
  assert.equal(context.selectCountdown('the second one', response.candidateIds)[0].id, second);
});

test('changing tabs stops hidden countdown work without delaying rings or restoring stale labels', () => {
  const app = harness(), { context, listeners } = app;
  const delay = () => [...app.timeouts.values()][0]?.delay;
  context.createTimer(400, 'Cooking');
  const label = { textContent: '' };
  context.document.getElementById = () => ({ querySelector: () => label, classList: { add() {} } });
  assert.equal(delay(), 1000);
  context.mainScreen.classList.contains = name => name === 'hidden'; listeners.get('home')();
  assert.equal(delay(), 60000);
  app.advance(60000); assert.equal(label.textContent, '');
  context.mainScreen.classList.contains = () => false; listeners.get('home')();
  assert.equal(delay(), 1000); assert.equal(label.textContent, '05:40');
  context.mainScreen.hidden = true; listeners.get('home')();
  for (let i = 0; i < 5; i++) app.advance(60000);
  assert.equal(delay(), 40000); assert.equal(label.textContent, '05:40');
  app.advance(40000); assert.equal(label.textContent, '00:00'); assert.equal(app.alarms, 1);
  listeners.get('beforeunload')(); assert.equal(listeners.has('home'), false);
});

test('timer overlay receives mutations without publishing ordinary countdown ticks', () => {
  const app = harness();
  app.context.createTimer(60, 'Tea');
  assert.deepEqual(app.overlaySnapshots.at(-1), { enabled: false, timers: [], total: 0 });
  app.context.timerOverlayEnabled = true;
  app.context.publishTimerOverlay();
  assert.equal(app.overlaySnapshots.at(-1).timers[0].label, 'Tea');
  assert.equal(app.overlaySnapshots.at(-1).timers[0].endTime, 160000);
  const published = app.overlaySnapshots.length;
  app.advance(1000);
  app.context.renderTimers();
  assert.equal(app.overlaySnapshots.length, published, 'unchanged records are deduplicated even when the view renders');
  app.context.document.hidden = true;
  app.listeners.get('visibilitychange')();
  app.advance(59000);
  assert.equal(app.overlaySnapshots.at(-1).timers[0].ringing, true, 'hidden deadline still publishes its ringing transition');
  app.context.cancelTimerByLabel('Tea');
  assert.deepEqual(app.overlaySnapshots.at(-1), { enabled: true, timers: [], total: 0 });
  app.context.createTimer(30, 'One');
  app.context.createTimer(40, 'Two');
  app.context.clearAllTimers();
  assert.deepEqual(app.overlaySnapshots.at(-1), { enabled: true, timers: [], total: 0 });
});

test('timer overlay restore reports overdue records and failed resume stays paused', () => {
  const paused = { id: 'paused', label: 'Imported', endTime: 80000, paused: true, remainingMs: 60000 };
  const store = new Map([['olanga_timers', JSON.stringify([{ id: 'overdue', label: 'Tea', endTime: 90000 }, paused])]]);
  const app = harness(store);
  app.context.timerOverlayEnabled = true;
  app.context.loadTimers();
  const restored = app.overlaySnapshots.at(-1);
  assert.equal(restored.timers[0].id, 'overdue');
  assert.equal(restored.timers[0].ringing, true);
  assert.equal(restored.timers[1].paused, true);
  app.context.cancelTimer('overdue');
  const published = app.overlaySnapshots.length;
  app.context.localStorage.setItem = () => { throw new Error('disk full'); };
  assert.equal(app.context.resumeImportedTimer('paused').ok, false);
  assert.equal(app.overlaySnapshots.length, published);
  assert.equal(app.overlaySnapshots.at(-1).timers[0].paused, true);
  app.context.timerOverlayEnabled = false;
  app.context.publishTimerOverlay();
  assert.deepEqual(app.overlaySnapshots.at(-1), { enabled: false, timers: [], total: 0 });
});

test('timer deadlines survive restart, ring when due, and stay dismissed after another restart', () => {
  const first = harness();
  assert.equal(first.context.createTimer(60, 'Tea').ok, true);
  const persisted = JSON.parse(first.store.get('olanga_timers'));
  assert.deepEqual(Object.keys(persisted[0]).sort(), ['endTime', 'id', 'label']);
  const restarted = harness(first.store, 120000);
  restarted.context.loadTimers();
  assert.equal(restarted.context.activeTimers[0].endTime, 160000);
  restarted.advance(39000);
  assert.equal(restarted.alarms, 0);
  restarted.advance(1000);
  assert.equal(restarted.alarms, 1);
  assert.equal(restarted.context.activeTimers[0].ringing, true);
  assert.equal(restarted.context.cancelTimerByLabel('tea').ok, true);
  assert.equal(restarted.intervals.size, 0);
  const final = harness(first.store, 200000);
  final.context.loadTimers();
  assert.equal(final.context.activeTimers.length, 0);
  assert.equal(final.alarms, 0);
});

test('a simultaneous wake publishes one final card and a dismissal writes only once', () => {
  for (const restored of [false, true]) {
    const timers = Array.from({ length: 60 }, (_, i) => ({ id: 't' + i, label: 'Timer ' + i, endTime: 101000 }));
    timers.push({ id: 'later', kind: 'reminder', label: 'Stretch', endTime: 400000 });
    const app = harness(new Map([['olanga_timers', JSON.stringify(timers)]]), restored ? 102000 : 100000);
    const notices = [];
    app.context.timerOverlayEnabled = true;
    app.context.window.electronAPI.notify = data => notices.push(data);
    app.context.loadTimers();
    if (!restored) {
      app.overlaySnapshots.length = 0;
      app.advance(2000);
    }
    assert.equal(app.overlaySnapshots.length, 1);
    assert.equal(app.overlaySnapshots[0].timers.every(t => t.ringing), true);
    assert.equal(notices.length, 60);
    assert.equal(app.intervals.size, 1);
    let writes = 0;
    app.context.localStorage.setItem = (key, value) => { writes++; app.store.set(key, value); };
    assert.equal(app.context.stopTimers().ok, true);
    assert.equal(writes, 1);
    assert.equal(app.overlaySnapshots.length, 2);
    assert.deepEqual(JSON.parse(app.store.get('olanga_timers')), [timers.at(-1)]);
    assert.equal(app.intervals.size, 0);
    assert.equal(app.timeouts.size, 1);
    app.advance(300000);
    assert.equal(app.context.activeTimers[0].ringing, true);
  }
});

test('overdue timers ring on reopening with one shared alarm and no duplicate intervals', () => {
  const first = harness();
  first.context.createTimer(1, 'Tea');
  first.context.createTimer(2, 'Laundry');
  first.context.createTimer(60, 'Work');
  const reopened = harness(first.store, 110000);
  reopened.context.loadTimers();
  assert.equal(reopened.context.activeTimers.filter(timer => timer.ringing).length, 2);
  assert.equal(reopened.alarms, 1);
  assert.deepEqual([...reopened.intervals.values()].map(item => item.delay), [2000]);
  assert.deepEqual([...reopened.timeouts.values()].map(item => item.delay), [1000]);
  reopened.context.loadTimers();
  assert.equal(reopened.intervals.size, 1);
  assert.equal(reopened.timeouts.size, 1);
  reopened.context.clearAllTimers();
  assert.equal(reopened.intervals.size, 0);
  assert.equal(reopened.timeouts.size, 0);
  assert.equal(first.store.get('olanga_timers'), '[]');
});

test('many countdowns share one wakeup, sleep in the tray, and still ring at exact fractional deadlines', () => {
  const app = harness();
  for (let i = 0; i < 50; i++) app.context.createTimer(120 + i, `Timer ${i}`);
  assert.equal(app.intervals.size, 0);
  assert.equal(app.timeouts.size, 1);
  assert.equal([...app.timeouts.values()][0].delay, 1000);
  app.context.document.hidden = true;
  app.listeners.get('visibilitychange')();
  assert.equal([...app.timeouts.values()][0].delay, 60000);
  app.context.createTimer(0.25, 'Quick');
  assert.equal([...app.timeouts.values()][0].delay, 250);
  app.advance(249);
  assert.equal(app.alarms, 0);
  app.advance(1);
  assert.equal(app.alarms, 1);
  assert.equal(app.context.activeTimers.find(timer => timer.label === 'Quick').ringing, true);
  app.context.cancelTimerByLabel('Quick');
  assert.equal(app.intervals.size, 0, 'the shared audible alarm stops');
  app.context.document.hidden = false;
  app.listeners.get('visibilitychange')();
  assert.equal([...app.timeouts.values()][0].delay, 1000);
  app.context.clearAllTimers();
  assert.equal(app.timeouts.size, 0);
});

test('a wall-clock jump or restore delivers each elapsed deadline once and cancellation disarms it', () => {
  const app = harness();
  app.context.document.hidden = true;
  app.context.createTimer(120, 'Tea');
  app.context.createTimer(180, 'Laundry');
  app.advance(240000);
  assert.equal(app.context.activeTimers.filter(timer => timer.ringing).length, 2);
  assert.equal(app.alarms, 1);
  assert.equal(app.timeouts.size, 0);
  app.listeners.get('focus')();
  assert.equal(app.alarms, 1);
  app.context.clearAllTimers();
  app.context.createTimer(0.25, 'Cancelled');
  app.context.cancelTimerByLabel('Cancelled');
  app.advance(250);
  assert.equal(app.alarms, 1);
  assert.equal(app.timeouts.size, 0);
});

test('native clock-change and resume notifications wake a hidden deadline immediately without polling', () => {
  const app = harness();
  app.context.document.hidden = true;
  app.context.createTimer(120, 'Tea');
  assert.equal([...app.timeouts.values()][0].delay, 60000);
  app.jumpClock(180000);
  assert.equal(app.alarms, 0, 'no timeout or focus event has fired');
  app.listeners.get('native-clock')({ reason: 'system-time' });
  assert.equal(app.alarms, 1);
  assert.equal(app.context.activeTimers[0].ringing, true);
  app.listeners.get('native-clock')({ reason: 'resume' });
  assert.equal(app.alarms, 1, 'duplicate native events do not redeliver');
  app.context.clearAllTimers();
  app.context.createTimer(120, 'Later');
  app.jumpClock(-60000);
  app.listeners.get('native-clock')({ reason: 'system-time' });
  assert.equal(app.context.activeTimers[0].ringing, false, 'a backward clock change never rings early');
  app.listeners.get('beforeunload')();
  assert.equal(app.timeouts.size, 0);
  assert.equal(app.listeners.has('native-clock'), false);
});

test('invalid timer storage cannot break startup or discard valid neighboring timers', () => {
  for (const raw of ['{', '{}', 'null', '[null, 4, {}]']) {
    const app = harness(new Map([['olanga_timers', raw]]));
    assert.doesNotThrow(() => app.context.loadTimers());
    assert.equal(app.context.activeTimers.length, 0);
    assert.equal(app.store.get('olanga_timers'), raw, 'Loading must not overwrite damaged storage');
  }
  const app = harness(new Map([['olanga_timers', JSON.stringify([
    { id: 'ok', endTime: 130000, label: 'Work' }, { id: 'ok', endTime: 130000, label: 'Duplicate' },
    { id: 'bad', endTime: 'tomorrow', label: 'Bad' }, { id: 'blank', endTime: 130000, label: '' }
  ])]]));
  app.context.loadTimers();
  assert.equal(app.context.activeTimers.length, 1);
  assert.equal(app.context.activeTimers[0].label, 'Work');
});

test('invalid durations create no timers and failed persistence preserves a working timer with an honest receipt', () => {
  const app = harness();
  for (const seconds of [0, -5, NaN, Infinity, '60', 1e20, null]) assert.equal(app.context.createTimer(seconds).ok, false);
  assert.equal(app.context.activeTimers.length, 0);
  app.context.localStorage.setItem = () => { throw new Error('Storage full'); };
  const result = app.context.createTimer(1, 'Tea');
  assert.equal(result.ok, true);
  assert.match(result.message, /could not be saved/);
  app.advance(1000);
  assert.equal(app.alarms, 1);
  assert.equal(app.context.cancelTimerByLabel('Tea').ok, false);
  assert.equal(app.context.activeTimers.length, 0);
  assert.equal(app.context.cancelTimerByLabel('Missing').ok, false);
});

test('manual duration parsing preserves whole and compound units and handles decimals without multiplying the wrong digit', () => {
  const { context } = harness();
  for (const [input, seconds] of [['60', 60], ['1h30m', 5400], ['2m30s', 150], ['1.5h', 5400], ['2.5 minutes', 150], ['1 hour, 30 minutes and 5 seconds', 5405], ['0.5', 0.5]]) {
    assert.equal(context.parseTimerInput(input), seconds, input);
  }
  for (const input of ['-5m', '1h30', '5 bananas', '1m later', '1.5.2h', '1h and', '1h,', '', null]) {
    assert.equal(context.parseTimerInput(input), 0, String(input));
  }
});

test('checklist operations prefer exact names, retain unique partial names, and never guess between matches', () => {
  const { context } = harness();
  context.addTask('Buy milk for work');
  context.addTask('Buy milk');
  context.addTask('Call Alex');
  assert.equal(context.completeTask('buy milk').ok, true);
  assert.equal(context.activeTasks[0].completed, false);
  assert.equal(context.activeTasks[1].completed, true);
  assert.equal(context.setTaskDue('Alex', 'Friday').ok, true);
  assert.equal(context.activeTasks[2].dueDate, 'Friday');
  for (const mutate of [value => context.removeTask(value), value => context.completeTask(value), value => context.setTaskDue(value, 'Monday')]) {
    const before = JSON.stringify(context.activeTasks);
    assert.match(mutate('Buy').message, /More than one/);
    assert.equal(mutate('').ok, false);
    assert.equal(mutate('Missing').ok, false);
    assert.equal(JSON.stringify(context.activeTasks), before);
  }
  assert.equal(context.removeTask('work').ok, true);
  assert.equal(context.activeTasks.length, 2);
});

test('duplicate task names require a stable ID and completion can be reversed after reload', () => {
  const first = harness();
  first.context.addTask('Read', 'Friday');
  first.context.addTask('Read');
  assert.equal(first.context.completeTask('Read').ok, false);
  const id = first.context.activeTasks[1].id;
  assert.equal(first.context.completeTask(id).ok, true);
  const second = harness(first.store);
  second.context.loadTasks();
  assert.equal(second.context.activeTasks[1].completed, true);
  assert.equal(second.context.completeTask(id, false).ok, true);
  assert.equal(second.context.activeTasks[1].completed, false);
  assert.equal(second.context.removeTask(id).ok, true);
  assert.equal(second.context.activeTasks.length, 1);
  assert.equal(second.context.activeTasks[0].dueDate, 'Friday');
});

test('checklist loads survive corrupt data and preserve valid entries without rewriting storage', () => {
  for (const raw of ['null', '{}', '{', '[null, 7, {}]']) {
    const app = harness(new Map([['olanga_tasks', raw]]));
    assert.doesNotThrow(() => app.context.loadTasks());
    assert.equal(app.context.activeTasks.length, 0);
    assert.equal(app.store.get('olanga_tasks'), raw);
  }
  const app = harness(new Map([['olanga_tasks', JSON.stringify([
    { id: 'a', text: 'Read', completed: true, dueDate: 'Friday' }, null,
    { id: 'b', text: 'Call', completed: 'false', dueDate: {} }, { id: 'a', text: 'Duplicate' }
  ])]]));
  app.context.loadTasks();
  assert.equal(app.context.activeTasks.length, 2);
  assert.equal(app.context.activeTasks[0].completed, true);
  assert.equal(app.context.activeTasks[1].completed, false);
  assert.equal(app.context.activeTasks[1].dueDate, null);
});

test('storage errors cannot crash timer/checklist initialization and failed checklist changes roll back', () => {
  const { context } = harness();
  context.localStorage.getItem = context.localStorage.setItem = () => { throw new Error('Storage unavailable'); };
  assert.doesNotThrow(() => { context.loadTimers(); context.loadTasks(); });
  const result = context.addTask('Read');
  assert.equal(result.ok, false);
  assert.match(result.message, /could not be saved.*Nothing was changed/);
  assert.equal(context.activeTasks.length, 0);
});

test('duplicate timer names require selection and never cancel several timers implicitly', () => {
  const app = harness();
  app.context.createTimer(60, 'Tea'); app.context.createTimer(120, 'Tea');
  const before = app.store.get('olanga_timers');
  const result = app.context.cancelTimerByLabel('tea');
  assert.equal(result.ok, false); assert.equal(result.clarification, true);
  assert.equal(app.context.activeTimers.length, 2);
  assert.equal(app.store.get('olanga_timers'), before);
  assert.equal(app.context.cancelTimer(app.context.activeTimers[1].id).ok, true);
  assert.equal(app.context.activeTimers[0].endTime, 160000);
});

test('same-tick records retain distinct identities even with repeated random output and after reload', () => {
  const app = harness(); vm.runInContext('Math.random = () => 0;', app.context);
  app.context.addTask('One'); app.context.addTask('Two');
  app.context.createTimer(60, 'One'); app.context.createTimer(120, 'Two');
  assert.equal(new Set([...app.context.activeTasks, ...app.context.activeTimers].map(item => item.id)).size, 4);
  const next = harness(app.store); vm.runInContext('Math.random = () => 0;', next.context);
  next.context.loadTasks(); next.context.loadTimers(); next.context.addTask('Three'); next.context.createTimer(180, 'Three');
  assert.equal(new Set(next.context.activeTasks.map(item => item.id)).size, 3);
  assert.equal(new Set(next.context.activeTimers.map(item => item.id)).size, 3);
});

test('every checklist mutation preserves memory and durable records after a save failure', () => {
  const app = harness();
  app.context.addTask('Read', 'Friday');
  const id = app.context.activeTasks[0].id, before = JSON.stringify(app.context.activeTasks), stored = app.store.get('olanga_tasks');
  app.context.localStorage.setItem = () => { throw new Error('Storage full'); };
  for (const change of [() => app.context.addTask('New'), () => app.context.removeTask(id), () => app.context.clearAllTasks(), () => app.context.setTaskDue(id, 'Monday'), () => app.context.completeTask(id), () => app.context.toggleTaskComplete(id)]) {
    const result = change(); assert.equal(result.ok, false); assert.match(result.message, /Nothing was changed/);
    assert.equal(JSON.stringify(app.context.activeTasks), before); assert.equal(app.store.get('olanga_tasks'), stored);
  }
});

const sixAm = new Date(2020, 8, 26, 6, 0, 0).getTime();
const hours = value => value * 3600000;
// Values created inside the vm context have their own prototypes.
const plain = value => JSON.parse(JSON.stringify(value));

test('alarm times resolve to the next matching moment without guessing a past time', () => {
  const { context } = harness(new Map(), sixAm);
  for (const [spec, offset] of [['7:00 AM', hours(1)], ['5:00 AM', hours(23)], ['7:00', hours(1)], ['5:00', hours(11)], ['12:00', hours(6)], ['12:00 AM', hours(18)], ['7:00 AM tomorrow', hours(25)], ['5:30 pm', hours(11.5)]]) {
    assert.equal(context.nextAlarmTime(spec, sixAm), sixAm + offset, spec);
  }
  for (const spec of ['13:00', '0:30 AM', '7', '7:60 PM', 'tomorrow', '', null]) assert.equal(context.nextAlarmTime(spec, sixAm), null, String(spec));
});

test('reminders and alarms persist their kind while plain timers keep the original stored shape', () => {
  const first = harness(new Map(), sixAm);
  assert.match(first.context.createReminder(600, 'call mom').message, /remind you in 10 minutes: call mom/);
  assert.match(first.context.createAlarm('7:00 AM', 'Alarm').message, /Alarm set for 7:00 AM today/);
  assert.match(first.context.createAlarm('5:00 AM', 'take vitamins').message, /remind you at 5:00 AM tomorrow: take vitamins/);
  first.context.createTimer(60, 'Tea');
  const stored = JSON.parse(first.store.get('olanga_timers'));
  assert.deepEqual(stored.map(item => item.kind ?? 'timer'), ['reminder', 'alarm', 'alarm', 'timer']);
  assert.deepEqual(Object.keys(stored[3]).sort(), ['endTime', 'id', 'label']);
  const reopened = harness(first.store, sixAm + 1000);
  reopened.context.loadTimers();
  assert.deepEqual(plain(reopened.context.activeTimers.map(timer => [timer.kind, timer.endTime - sixAm])), [['reminder', 600000], ['alarm', hours(1)], ['alarm', hours(23)], ['timer', 60000]]);
  for (const [seconds, text] of [[0, 'x'], [86401, 'x'], [1.5, 'x'], ['60', 'x'], [60, ''], [60, 'x'.repeat(121)]]) assert.equal(first.context.createReminder(seconds, text).ok, false);
  assert.equal(first.context.createAlarm('25:00', 'Alarm').ok, false);
});

test('a due reminder speaks once while idle, then rings, and notifies outside the window', async () => {
  const app = harness(new Map(), sixAm);
  const spoken = [], notices = [];
  let finishSpeech;
  Object.assign(app.context, { State: { IDLE: 'idle' }, currentState: 'idle', isTtsMuted: false, speakResponse: text => { spoken.push(text); return new Promise(resolve => { finishSpeech = resolve; }); } });
  app.context.window.electronAPI = { notify: notice => notices.push(notice) };
  app.context.createReminder(60, 'call mom');
  app.advance(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spoken, ['Reminder: call mom.']);
  assert.deepEqual(plain(notices), [{ title: 'Reminder', body: 'call mom' }]);
  assert.equal(app.alarms, 0, 'The alarm waits until the reminder has been spoken');
  finishSpeech(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.alarms, 1);
  app.context.currentState = 'thinking';
  app.context.createAlarm('7:00 AM', 'Alarm');
  app.advance(hours(1));
  assert.equal(spoken.length, 1, 'A busy assistant is never interrupted by a spoken alarm');
  assert.deepEqual(plain(notices.at(-1)), { title: 'Alarm', body: "It's 7:00 AM." });
});

test('restored reminders ring without speaking and a dismissed reminder never starts its alarm late', async () => {
  const first = harness(new Map(), sixAm);
  first.context.createReminder(60, 'stretch');
  const reopened = harness(first.store, sixAm + hours(1));
  const spoken = [], notices = [];
  Object.assign(reopened.context, { State: { IDLE: 'idle' }, currentState: 'idle', speakResponse: text => { spoken.push(text); } });
  reopened.context.window.electronAPI = { notify: notice => notices.push(notice) };
  reopened.context.loadTimers();
  assert.deepEqual(spoken, []);
  assert.equal(reopened.alarms, 1);
  assert.match(notices[0].body, /stretch \(due while Olanga was closed\)/);
  const live = harness(new Map(), sixAm);
  let finishSpeech;
  Object.assign(live.context, { State: { IDLE: 'idle' }, currentState: 'idle', speakResponse: () => new Promise(resolve => { finishSpeech = resolve; }) });
  live.context.createReminder(1, 'stretch');
  live.advance(1000);
  assert.equal(live.context.stopTimers().ok, true);
  finishSpeech(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.alarms, 0);
});

test('clearing countdowns preserves reminders, alarms and their deadlines after reopening', () => {
  const app = harness(new Map(), sixAm);
  app.context.createTimer(5, 'Tea');
  app.context.createTimer(600, 'Laundry');
  app.context.createReminder(15, 'Tea');
  app.context.createAlarm('6:01 AM', 'Alarm');
  const cleared = app.context.clearAllTimers();
  assert.equal(cleared.ok, true);
  assert.match(cleared.message, /alarms and reminders are unchanged/i);
  assert.equal(app.context.activeTimers.length, 2);
  const reopened = harness(app.store, sixAm);
  reopened.context.loadTimers();
  assert.deepEqual(plain(reopened.context.activeTimers.map(item => item.kind)), ['reminder', 'alarm']);
  reopened.advance(5000);
  assert.equal(reopened.alarms, 0);
  reopened.advance(10000);
  assert.equal(reopened.context.activeTimers[0].ringing, true);
  reopened.context.stopTimers('reminder');
  reopened.advance(45000);
  assert.equal(reopened.context.activeTimers[0].kind, 'alarm');
  assert.equal(reopened.context.activeTimers[0].ringing, true);
});

test('a failed bulk timer save leaves both the display and ticking deadline intact', () => {
  const app = harness(new Map(), sixAm);
  app.context.createTimer(2, 'Tea');
  app.context.createReminder(120, 'Stretch');
  app.context.localStorage.setItem = () => { throw new Error('Disk full'); };
  assert.equal(app.context.clearAllTimers().ok, false);
  assert.equal(app.context.activeTimers.length, 2);
  app.advance(2000);
  assert.equal(app.context.activeTimers[0].ringing, true);
  assert.equal(app.context.activeTimers[1].ringing, false);
});

test('clearing a timer does not silence a reminder that is already ringing', () => {
  const app = harness(new Map(), sixAm);
  app.context.createTimer(120, 'Work');
  app.context.createReminder(1, 'Stretch');
  app.advance(1000);
  assert.equal(app.intervals.size, 1);
  assert.equal(app.context.clearAllTimers().ok, true);
  assert.equal(app.context.activeTimers[0].ringing, true);
  assert.equal(app.intervals.size, 1);
  assert.equal(app.context.stopTimers('alarm', true).ok, true);
  assert.equal(app.intervals.size, 0);
});

test('stopping alarms dismisses only ringing records, cancels a single record, and asks when unclear', () => {
  const app = harness(new Map(), sixAm);
  assert.match(app.context.stopTimers().message, /no active timers/);
  app.context.createTimer(60, 'Tea');
  assert.match(app.context.stopTimers().message, /Tea cancelled/);
  app.context.createTimer(1, 'Tea'); app.context.createAlarm('7:00 AM', 'Alarm'); app.context.createReminder(600, 'call mom');
  app.advance(1000);
  const dismissed = app.context.stopTimers();
  assert.equal(dismissed.ok, true); assert.match(dismissed.message, /Tea timer dismissed/);
  assert.deepEqual(plain(app.context.activeTimers.map(timer => timer.label)), ['Alarm', 'call mom']);
  const unclear = app.context.stopTimers();
  assert.equal(unclear.clarification, true); assert.match(unclear.message, /Alarm at 7:00 AM; call mom with/);
  assert.equal(app.context.activeTimers.length, 2);
  const match = app.context.findTimerForChange('the call mom one');
  assert.equal(match.timer.label, 'call mom');
  assert.equal(app.context.cancelTimerByLabel(match.timer.id).ok, true);
  assert.deepEqual(plain(app.context.activeTimers.map(timer => timer.label)), ['Alarm']);
  assert.equal(app.context.findTimerForChange('laundry').ok, false);
});

test('alarm contexts are released on completion, resume rejection, and audio setup failure', async () => {
  for (const mode of ['end', 'resume-failure', 'setup-failure']) {
    let closed = 0, disconnected = 0, oscillator;
    const app = harness();
    vm.runInContext(source.slice(source.indexOf('function playAlarmSound()'), source.indexOf('function playAlarmSoundLoop()')), app.context);
    app.context.window.AudioContext = class {
      state = mode === 'resume-failure' ? 'suspended' : 'running';
      currentTime = 0;
      resume() { return Promise.reject(new Error('Device unavailable')); }
      createOscillator() {
        oscillator = { frequency: { setValueAtTime() {} }, connect() {}, disconnect() { disconnected++; }, start() {}, stop() {} };
        return oscillator;
      }
      createGain() {
        if (mode === 'setup-failure') throw new Error('Device unavailable');
        return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() { disconnected++; } };
      }
      close() { closed++; this.state = 'closed'; return Promise.resolve(); }
    };
    app.context.playAlarmSound();
    if (mode === 'end') { oscillator.onended(); oscillator.onended(); }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, 1, mode);
    assert.equal(disconnected, mode === 'setup-failure' ? 1 : 2, mode);
  }
});

test('a hung audio resume cannot accumulate contexts and dismissal closes pending audio', () => {
  let created = 0, closed = 0, watchdog;
  const app = harness();
  vm.runInContext(source.slice(source.indexOf('function playAlarmSound()'), source.indexOf('function playAlarmSoundLoop()')), app.context);
  const schedule = app.context.setTimeout;
  app.context.setTimeout = (fn, delay) => {
    if (delay === 5000) { watchdog = fn; return 'watchdog'; }
    return schedule(fn, delay);
  };
  app.context.window.AudioContext = class {
    state = 'suspended'; currentTime = 0;
    constructor() { created++; }
    resume() { return new Promise(() => {}); }
    createOscillator() { return { frequency: { setValueAtTime() {} }, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} }; }
    close() { closed++; this.state = 'closed'; return Promise.resolve(); }
  };
  app.context.createTimer(1, 'Tea');
  for (let i = 0; i < 6; i++) app.advance(2000);
  assert.equal(created, 1);
  watchdog();
  assert.equal(closed, 1);
  app.advance(2000);
  assert.equal(created, 2);
  app.context.cancelTimerByLabel('Tea');
  assert.equal(closed, 2);
  assert.equal(app.intervals.size, 0);
});

test('imported overdue timers remain paused across reopen and only explicit resume starts a countdown', () => {
  const app = harness(); app.context.window.OlangaTimersAdapter.replacePaused([{ label: 'Imported alarm', kind: 'alarm', remainingMs: 0 }]);
  assert.equal(app.context.activeTimers[0].paused, true); assert.equal(app.alarms, 0); assert.equal(app.timeouts.size, 0);
  const reopened = harness(app.store, 900000); reopened.context.loadTimers(); reopened.advance(100000);
  assert.equal(reopened.alarms, 0); assert.equal(reopened.context.activeTimers[0].paused, true);
  assert.equal(reopened.context.resumeImportedTimer(reopened.context.activeTimers[0].id).ok, true);
  reopened.advance(999); assert.equal(reopened.alarms, 0); reopened.advance(1); assert.equal(reopened.alarms, 1);
});

test('a failed imported-timer resume stays paused in memory and durable storage without alerting', () => {
  const app = harness(); app.context.window.OlangaTimersAdapter.replacePaused([{ label: 'Imported focus', kind: 'timer', remainingMs: 1000 }]);
  const before = app.store.get('olanga_timers'); app.context.localStorage.setItem = () => { throw Error('full'); };
  assert.equal(app.context.resumeImportedTimer(app.context.activeTimers[0].id).ok, false); assert.equal(app.context.activeTimers[0].paused, true); assert.equal(app.store.get('olanga_timers'), before); app.advance(100000); assert.equal(app.alarms, 0);
});
