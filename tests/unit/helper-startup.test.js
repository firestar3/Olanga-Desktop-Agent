'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { watchWorkerStartup } = require('../../desktop/helper-startup');

function clock(t, { low = false, busy = false, missing = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  t.mock.method(os, 'cpus', () => {
    calls++;
    if (missing) throw Error('Counters unavailable');
    return [{ times: { user: calls * (busy ? 95 : 35), idle: calls * (busy ? 5 : 65), sys: 0, nice: 0, irq: 0 } }];
  });
  t.mock.method(os, 'freemem', () => {
    if (missing) throw Error('Memory counters unavailable');
    return (low ? 512 : 2048) * 1024 ** 2;
  });
  return { tick: ms => t.mock.timers.tick(ms), reads: () => calls };
}

test('ready workers and caller-supplied deadlines never sample the system', t => {
  const { tick, reads } = clock(t, { low: true });
  let timeouts = 0;
  const stop = watchWorkerStartup(() => timeouts++);
  tick(100);
  stop();
  watchWorkerStartup(() => timeouts++, 2500);
  tick(2499);
  assert.equal(timeouts, 0);
  tick(1);
  assert.equal(timeouts, 1);
  tick(10000);
  assert.equal(reads(), 0);
});

for (const mode of ['normal', 'missing', 'busy', 'low']) {
  test('native startup is bounded when resource checks report ' + mode, t => {
    const { tick } = clock(t, { [mode]: true });
    let timeouts = 0;
    watchWorkerStartup(() => timeouts++);
    tick(2250);
    tick(249);
    assert.equal(timeouts, 0);
    tick(1);
    const extended = mode === 'busy' || mode === 'low';
    assert.equal(timeouts, extended ? 0 : 1);
    tick(2499);
    assert.equal(timeouts, extended ? 0 : 1);
    tick(1);
    tick(10000);
    assert.equal(timeouts, 1);
  });
}

test('cancelling a late worker clears either part of its startup wait', t => {
  const { tick } = clock(t, { busy: true });
  for (const after of [0, 250]) {
    const cancel = watchWorkerStartup(() => assert.fail('Cancelled worker cannot hand off'));
    tick(2250);
    tick(after);
    cancel();
    tick(12000);
  }
});
