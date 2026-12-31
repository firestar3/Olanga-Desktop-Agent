'use strict';

const os = require('node:os');

const STARTUP_MS = 2500;
const SAMPLE_MS = 250;

// Only sample a helper that's still starting near its deadline. Replacing
// an unscheduled native process with PowerShell under load can cost seconds.
function cpuTime() {
  try {
    let idle = 0, total = 0;
    for (const { times } of os.cpus()) {
      idle += times.idle;
      total += times.idle + times.user + times.nice + times.sys + times.irq;
    }
    return { idle, total };
  } catch { return null; }
}

function underPressure(before) {
  try { if (os.freemem() < 1024 ** 3) return true; } catch {}
  const after = before && cpuTime();
  if (!after || after.total <= before.total || after.idle < before.idle) return false;
  return (after.idle - before.idle) * 10 <= after.total - before.total;
}

// One timer at a time, one possible extension, and no change to the outer
// action deadline. A disconnect, a wrong greeting or Stop cancels the wait.
function watchWorkerStartup(expired, timeoutMs) {
  let timer;
  function arm(delay, callback) {
    timer = setTimeout(callback, delay);
    timer.unref?.();
  }
  if (timeoutMs !== undefined) arm(timeoutMs, expired);
  else arm(STARTUP_MS - SAMPLE_MS, () => {
    const before = cpuTime();
    arm(SAMPLE_MS, () => {
      if (underPressure(before)) arm(STARTUP_MS, expired);
      else expired();
    });
  });
  return () => clearTimeout(timer);
}

module.exports = { watchWorkerStartup };
