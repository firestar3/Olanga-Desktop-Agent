const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../../shared/turn-lifecycle');
const corrections = require('../../shared/turn-corrections');

function fixture() {
  let time = 0, seq = 0;
  const pending = new Map(), changes = [], stalls = [], timeouts = [];
  const lifecycle = create({ now: () => time, schedule: (fn, delay) => { const id = ++seq; pending.set(id, { fn, at: time + delay }); return id; }, unschedule: id => pending.delete(id), timeoutMs: 100, stallMs: 10, onChange: value => changes.push(value), onStall: value => stalls.push(value), onTimeout: value => timeouts.push(value) });
  const advance = ms => { time += ms; for (const [id, timer] of [...pending]) if (timer.at <= time) { pending.delete(id); timer.fn(); } };
  return { lifecycle, advance, pending, changes, stalls, timeouts };
}
test('actions, actual playback onset and playback completion have distinct timestamps', () => {
  const { lifecycle: turn, advance } = fixture();
  const id = turn.begin(); advance(2); turn.actionsFinished(id); advance(3); turn.phase(id, 'speaking');
  assert.equal(turn.snapshot().playbackStartedAt, null);
  advance(4); turn.playbackStarted(id); advance(5); turn.playbackStarted(id); turn.playbackFinished(id, 'completed'); turn.finish(id, 'completed');
  assert.deepEqual([turn.snapshot().actionsFinishedAt, turn.snapshot().playbackStartedAt, turn.snapshot().playbackFinishedAt], [2, 9, 14]);
});
test('progress snapshots are independent of the input, earlier events and nested metadata', () => {
  const { lifecycle: turn, changes } = fixture();
  const id = turn.begin();
  const original = [{ operation: 'OPEN_APP', state: 'working', command: '[OPEN_APP: Notepad]', metadata: { labels: ['Notes'] } }];
  turn.steps(id, original);
  original[0].state = 'failed';
  original[0].metadata.labels.push('other');
  changes.at(-1).steps[0].command = '[OPEN_APP: Calculator]';
  const snapshot = turn.snapshot();
  assert.equal(snapshot.steps[0].state, 'working');
  assert.equal(snapshot.steps[0].command, '[OPEN_APP: Notepad]');
  assert.deepEqual(snapshot.steps[0].metadata.labels, ['Notes']);
  snapshot.steps[0].metadata.labels.length = 0;
  turn.finish(id, 'cancelled');
  assert.equal(turn.snapshot().steps[0].state, 'uncertain');
  assert.deepEqual(turn.snapshot().steps[0].metadata.labels, ['Notes']);
  assert.equal(changes.at(-2).steps[0].state, 'working');
});

test('a stalled stage reports a bounded terminal outcome and ignores late completion', () => {
  const { lifecycle: turn, advance, stalls, timeouts, pending } = fixture(); const id = turn.begin();
  turn.steps(id, [{ state: 'completed', command: '[OPEN_APP: Spotify]' }, { state: 'working', command: '[VOLUME_SET: 75]' }]);
  advance(11); assert.equal(stalls.length, 1); advance(89);
  assert.equal(timeouts.length, 1); assert.equal(turn.snapshot().outcome, 'timed-out');
  assert.equal(turn.snapshot().steps[0].state, 'completed');
  assert.equal(turn.finish(id, 'completed'), false); assert.equal(pending.size, 0);
});
test('cancellation and supersession cannot be overwritten by stale speech or timers', () => {
  const { lifecycle: turn, advance, timeouts } = fixture(); const old = turn.begin(); turn.finish(old, 'cancelled'); const next = turn.begin();
  turn.playbackStarted(old); turn.playbackFinished(old, 'completed'); turn.finish(old, 'completed');
  assert.equal(turn.snapshot().id, next); assert.equal(turn.snapshot().playbackStartedAt, null);
  turn.finish(next, 'failed'); advance(200); assert.equal(timeouts.length, 0); assert.equal(turn.snapshot().outcome, 'failed');
});
test('review time does not count as a stalled operation; resuming work re-arms deadline', () => {
  const { lifecycle: turn, advance, timeouts } = fixture(); const id = turn.begin(); turn.phase(id, 'awaiting-review'); advance(1000);
  assert.equal(timeouts.length, 0); turn.phase(id, 'working'); advance(100); assert.equal(timeouts.length, 1);
});
test('volume correction requires one recent explicit target and never replays other steps', () => {
  const steps = corrections.createPlan(['[OPEN_APP: Spotify]', '[VOLUME_SET: 75]']); steps[0].state = 'completed';
  const result = corrections.resolve('actually, 30%', { steps, at: 100, now: 200 });
  assert.equal(result.command, '[VOLUME_SET: 30]'); assert.equal(result.index, 1); assert.equal(steps[0].state, 'completed');
  assert.equal(corrections.resolve('30', { steps, at: 100, now: 200 }), null);
  assert.equal(corrections.resolve('actually 30', { steps: [], now: 200 }).kind, 'clarify');
  assert.equal(corrections.resolve('actually 30', { steps, at: 100, now: 70000 }).kind, 'clarify');
  assert.equal(corrections.resolve('actually 130', { steps, at: 100, now: 200 }).kind, 'clarify');
  assert.equal(corrections.resolve('actually 30', { steps: [...steps, steps[1]], at: 100, now: 200 }).kind, 'clarify');
});
test('numeric and spoken corrections preserve the original volume action and distinguish duration from level', () => {
  const steps = corrections.createPlan(['[OPEN_APP: Notepad]', '[VOLUME_SET: 75]', '[SET_TIMER: 60, Focus]']);
  const plan = { steps, at: 10, now: 15 };
  for (const phrase of ['actually thirty percent', 'no, make that thirty', 'instead set it to thirty percent', 'actually, 30%']) {
    assert.equal(corrections.resolve(phrase, plan).command, '[VOLUME_SET: 30]', phrase);
  }
  assert.equal(corrections.resolve('actually seventy-five percent', plan).command, '[VOLUME_SET: 75]');
  assert.equal(corrections.resolve('actually, make that twenty minutes', plan).command, '[SET_TIMER: 1200, Focus]');
  assert.equal(corrections.resolve('make it 1 minute and 30 seconds instead', plan).index, 2);
  assert.equal(corrections.resolve('actually 30', { ...plan, now: 1 }).kind, 'clarify');
  assert.equal(corrections.resolve('actually thirty and open Chrome', plan), null);
  assert.equal(corrections.resolve('actually half', plan), null);
  assert.equal(corrections.inline('Open Spotify and set volume to seventy-five percent, actually make that thirty percent.'), 'Open Spotify and set volume to 30%');
  assert.equal(corrections.inline('set volume to fifty percent, actually five minutes'), 'set volume to fifty percent, actually five minutes');
  assert.equal(steps[2].command, '[SET_TIMER: 60, Focus]');
});

test('selective timer cancellation only identifies an undispatched unambiguous step', () => {
  const steps = corrections.createPlan(['[OPEN_APP: Spotify]', '[SET_TIMER: 60, Focus]']); steps[0].state = 'completed';
  const result = corrections.resolve('Keep Spotify open, but cancel the timer', { steps, at: 1, now: 2 });
  assert.equal(result.kind, 'cancel-pending'); assert.equal(result.index, 1); assert.equal(steps[0].state, 'completed');
  for (const phrase of ['cancel the pending timer', 'skip that queued timer step', 'please cancel the timer', 'could you skip the timer please?']) {
    assert.equal(corrections.resolve(phrase, { steps, at: 1, now: 2 }).kind, 'cancel-pending', phrase);
  }
  assert.equal(corrections.resolve('cancel timer called Pending', { steps, at: 1, now: 2 }), null);
  steps[1].state = 'completed';
  assert.equal(corrections.resolve('cancel the timer', { steps, at: 1, now: 2 }).kind, 'clarify');
});
test('inline correction changes only the final explicit volume target', () => {
  assert.equal(corrections.inline('open Spotify and set volume to 75%, actually 30'), 'open Spotify and set volume to 30%');
  assert.equal(corrections.inline('open Spotify and volume to 75 then delete 30'), 'open Spotify and volume to 75 then delete 30');
});
