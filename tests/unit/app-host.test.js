const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { APP_CATALOG } = require('../../shared/app-catalog');
const { createAppController } = require('../../desktop/app-controller');
const { buildAppWorker } = require('../../scripts/build-windows-helpers');
const greeting = 'OLANGA_APPS_V1 ' + createHash('sha256').update(JSON.stringify(APP_CATALOG)).digest('hex') + '\r\n';
const expectedWindow = { appId: 'notepad', processId: 42, windowHandle: '9007199254740993' };
const receipt = { ok: true, verified: true, ...expectedWindow, windowCount: 1, status: 'already-open', message: 'Notepad is open.' };

function fixture(t, options = {}) {
  const workers = [];
  const controller = createAppController({
    appHost: 'fixture.exe', platform: 'win32', timeoutMs: 3000, ...options,
    spawnProcess(file, args, flags) {
      const native = file === 'fixture.exe';
      if (native && options.broken) throw new Error('Missing.');
      if (native) assert.deepEqual(args, []);
      else assert.ok(args.includes('-File'));
      assert.equal(flags.windowsHide, true);
      assert.equal(flags.shell, false);
      const worker = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), native,
        kill() { this.killed = true; },
        respond(payload, id = 1) { this.stdout.write(JSON.stringify({ id, ...payload }) + '\n'); }
      });
      workers.push(worker);
      return worker;
    }
  });
  t.after(() => controller.dispose());
  return { workers, controller };
}

test('a late catalog greeting under memory pressure still opens once without starting a script', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(os, 'freemem', () => 512 * 1024 ** 2);
  const { workers, controller } = fixture(t, { timeoutMs: 10000 });
  const pending = controller.tryOpenNative('Notepad');
  const [worker] = workers;
  t.mock.timers.tick(2250);
  t.mock.timers.tick(250);
  t.mock.timers.tick(1100);
  assert.equal(worker.stdin.read(), null);
  worker.stdout.write(greeting);
  assert.equal(worker.stdin.read().toString(), '1\topen\tnotepad\t-\t0\t0\t12000\n');
  t.mock.timers.tick(2000);
  worker.respond({ result: receipt });
  assert.equal((await pending).verified, true);
  assert.equal(workers.length, 1);
  assert.equal(worker.stdin.read(), null);
});

test('the fast launcher verifies the catalog before sending a name-free request and preserves full window handles', async t => {
  const { workers, controller } = fixture(t);
  const request = controller.open('Notepad');
  const [worker] = workers;
  worker.stdout.write(greeting.slice(0, 8));
  assert.equal(worker.stdin.read(), null);
  worker.stdout.write(greeting.slice(8));
  assert.equal(worker.stdin.read().toString(), '1\topen\tnotepad\t-\t0\t0\t12000\n');
  worker.respond({ result: receipt });
  assert.equal((await request).ok, true);
  const move = controller.arrange({ appName: 'notepad', layout: 'right', expectedWindow });
  assert.equal(worker.stdin.read().toString(), '2\tarrange\tnotepad\tright\t42\t9007199254740993\t12000\n');
  worker.respond({ event: 'dispatched' }, 2);
  worker.respond({ result: { ...receipt, status: 'arranged', layout: 'right', windowHandle: '9007199254740992' } }, 2);
  assert.equal((await move).status, 'window-changed');
  assert.equal(workers.length, 1);
});

test('preparing the next step observes only a real native dispatch, never a handoff or stale reply', async t => {
  for (const mode of ['good', 'throw', 'handoff', 'cancel']) {
    const { controller, workers } = fixture(t);
    const stop = new AbortController();
    let prepared = 0;
    const request = controller.tryOpenNative('Spotify', stop.signal, () => {
      prepared++;
      if (mode === 'throw') throw new Error('Preparation unavailable');
    });
    const worker = workers[0];
    worker.stdout.write(greeting);
    assert.equal(prepared, 0);
    if (mode === 'handoff') worker.respond({ event: 'handoff' });
    else if (mode === 'cancel') stop.abort();
    else {
      worker.respond({ event: 'dispatched' });
      assert.equal(prepared, 1);
      worker.respond({ result: { ...receipt, appId: 'spotify', status: 'opened', alreadyOpen: false } });
    }
    const result = await request;
    worker.respond({ event: 'dispatched' });
    if (mode === 'handoff' || mode === 'cancel') assert.equal(prepared, 0);
    else {
      assert.equal(prepared, 1);
      assert.equal(result.verified, true);
    }
  }
});

test('Spotify uses the verified catalog launcher and hands off only an untouched request', async t => {
  for (const mode of ['open', 'already', 'unavailable', 'package', 'lost', 'cancel', 'disposed', 'wrong-app', 'bad-id', 'late-handoff']) {
    const { controller, workers } = fixture(t, { broken: mode === 'unavailable' });
    const stop = new AbortController();
    const request = controller.tryOpenNative('Spotify', stop.signal);
    if (mode === 'unavailable') {
      assert.equal(await request, null);
      assert.equal(workers.length, 0);
      continue;
    }
    const [worker] = workers;
    worker.stdout.write(greeting);
    assert.equal(worker.stdin.read().toString(), '1\topen\tspotify\t-\t0\t0\t12000\n');
    const result = { ...receipt, appId: 'spotify', message: 'Spotify is open.' };
    if (mode === 'open' || mode === 'late-handoff') worker.respond({ event: 'dispatched' });
    if (mode === 'package' || mode === 'late-handoff') worker.respond({ event: 'handoff' });
    else if (mode === 'lost') worker.emit('close');
    else if (mode === 'cancel') stop.abort();
    else if (mode === 'disposed') controller.dispose();
    else if (mode === 'bad-id') worker.respond({ result }, 5);
    else if (mode === 'wrong-app') worker.respond({ result: receipt });
    else worker.respond({ result: { ...result, status: mode === 'open' ? 'opened' : 'already-open' } });
    const opened = await request;
    if (mode === 'package') assert.equal(opened, null);
    else if (mode === 'open' || mode === 'already') {
      assert.equal(opened.verified, true);
      assert.equal(opened.appId, 'spotify');
      assert.equal(opened.windowHandle, expectedWindow.windowHandle);
    } else {
      assert.equal(opened.ok, false, mode);
      assert.equal(opened.dispatched, true, mode);
    }
    assert.equal(workers.length, 1);
  }
});

test('a cancelled native-only launch cannot fall through to Search or affect a different pending app', async t => {
  const { controller, workers } = fixture(t);
  const abort = new AbortController();
  const open = controller.open('notepad');
  const second = controller.tryOpenNative('spotify', abort.signal);
  abort.abort();
  assert.equal((await second).status, 'cancelled');
  workers[0].stdout.write(greeting);
  workers[0].respond({ result: receipt });
  assert.equal((await open).ok, true);
  assert.equal((await controller.tryOpenNative('spotify', abort.signal)).status, 'cancelled');
  assert.equal(await controller.tryOpenNative('unknown app'), null);
  assert.equal(workers.length, 2);
  assert.equal(workers[1].stdin.read(), null);
  assert.equal(workers[1].killed, true);
});

test('only an unsent request or clean handoff may use the original app adapter', async t => {
  for (const mode of ['missing', 'startup', 'stale', 'unsupported', 'cancel', 'startup-timeout']) {
    const { workers, controller } = fixture(t, { broken: mode === 'missing', handshakeMs: 20 });
    const request = controller.open('notepad');
    const [worker] = workers;
    if (mode === 'startup') worker.emit('error', new Error('Windows could not start this process.'));
    if (mode === 'stale') worker.stdout.write('OLANGA_APPS_V1 old\n');
    if (mode === 'unsupported') {
      worker.stdout.write(greeting);
      worker.respond({ event: 'handoff' });
    }
    if (mode === 'startup-timeout') await new Promise(resolve => setTimeout(resolve, 60));
    if (mode === 'cancel') {
      controller.cancel();
      worker.stdout.write(greeting);
      worker.emit('close');
      assert.equal((await request).dispatched, false);
      assert.equal(workers.length, 1);
      assert.equal(worker.stdin.read(), null);
      continue;
    }
    if (mode !== 'missing') {
      assert.equal(worker.killed, true);
      worker.respond({ result: { ...receipt, message: 'Stale receipt.' } });
      worker.emit('close');
    }
    const backup = workers.at(-1);
    assert.equal(backup.native, false, mode);
    assert.equal(JSON.parse(backup.stdin.read()).app.id, 'notepad');
    backup.respond({ result: receipt });
    assert.equal((await request).message, receipt.message);
  }
});

test('out-of-range process and window ids never reach a launcher', async t => {
  const { workers, controller } = fixture(t);
  for (const change of [{ processId: 2147483648 }, { windowHandle: '9223372036854775808' }]) {
    const result = await controller.arrange({ appName: 'notepad', layout: 'left', expectedWindow: { ...expectedWindow, ...change } });
    assert.equal(result.status, 'invalid-window');
  }
  assert.equal(workers.length, 0);
});

test('an uncertain launch or move can never be retried through PowerShell', async t => {
  for (const mode of ['disconnect', 'reject', 'handoff', 'cancel', 'invalid']) {
    const { workers, controller } = fixture(t);
    const action = controller.open('notepad');
    const [worker] = workers;
    worker.stdout.write(greeting);
    if (mode === 'cancel') controller.cancel();
    else if (mode === 'disconnect') worker.emit('error', new Error());
    else if (mode === 'invalid') worker.stdout.write('malformed\n');
    else {
      worker.respond({ event: 'dispatched' });
      if (mode === 'reject') worker.emit('exit');
      else worker.respond({ event: 'handoff' });
      worker.emit('close');
    }
    const result = await action;
    assert.equal(result.ok, false);
    assert.equal(result.dispatched, true, mode);
    assert.equal(workers.length, 1);
  }
});

test('search, discovery and custom fixture catalogs never go to the native launcher', async t => {
  for (const mode of ['search', 'discovery', 'custom']) {
    const { workers, controller } = fixture(t, mode === 'custom' ? { catalog: APP_CATALOG.slice() } : {});
    const result = mode === 'discovery' ? controller.listCapabilities() : controller.open(mode === 'custom' ? 'notepad' : 'My Photo Editor');
    assert.equal(workers[0].native, false);
    controller.dispose();
    assert.equal((await result).ok, false);
  }
});

test('the compiled launcher handles real catalog commands on a fully simulated Windows desktop', {
  skip: process.platform !== 'win32', timeout: 60000
}, async t => {
  const root = path.resolve(__dirname, '../..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'olanga-fixture-app-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
  const output = path.join(dir, 'simulation.exe');
  buildAppWorker({ root, output, simulatedSystem: path.join(root, 'tests/fixtures/fake-app-system.cs') });
  let spawns = 0;
  function instance(mode) {
    const controller = createAppController({
      appHost: output, timeoutMs: 9000, startupTimeoutMs: 100,
      spawnProcess(file, args, flags) {
        assert.equal(file, output, 'No real application helper allowed');
        spawns++;
        return spawn(file, args, { ...flags, env: { ...process.env, OLANGA_APP_SCENARIO: mode } });
      }
    });
    t.after(() => controller.dispose());
    return controller;
  }
  const launches = instance('launch');
  for (const app of APP_CATALOG) {
    const receipt = await launches.open(app.name);
    assert.equal(receipt.status, 'opened', app.id + ': ' + receipt.message);
    assert.equal(receipt.appId, app.id);
    assert.equal(receipt.windowHandle, expectedWindow.windowHandle);
    assert.equal(receipt.verified, true);
    assert.equal((await launches.open(app.id)).status, 'already-open');
  }
  for (const [layout, left, right] of [['left', -1601, -801], ['right', -801, 0], ['maximize', -1601, 0]]) {
    const receipt = await launches.arrange({ appName: 'notepad', layout, expectedWindow });
    assert.equal(receipt.status, 'arranged', layout);
    assert.deepEqual(receipt.bounds, { left, top: -100, right, bottom: 780 });
    assert.equal(receipt.verified, true);
  }
  assert.equal(spawns, 1);
  launches.dispose();
  for (const [mode, app, status] of [
    ['switched', 'notepad', 'already-open'], ['multiple', 'chrome', 'already-open'],
    ['registered', 'chrome', 'already-open'], ['package', 'notepad', 'already-open'],
    ['discord', 'discord', 'already-open'], ['explorer', 'explorer', 'already-open'],
    ['missing', 'chrome', 'missing-app'], ['timeout', 'notepad', 'window-timeout'],
    ['replace', 'notepad', 'window-changed']
  ]) {
    const controller = instance(mode);
    const result = await controller.open(app);
    assert.equal(result.status, status, mode + ': ' + result.message);
    if (mode === 'switched' || mode === 'multiple') assert.equal(result.focused, false);
    if (mode === 'timeout') assert.equal(result.dispatched, true);
    controller.dispose();
  }
  for (const [mode, status, dispatched] of [
    ['spoof', 'missing-window', false], ['lookalike', 'missing-window', false], ['gone', 'missing-window', false],
    ['multiple', 'ambiguous-window', false], ['replace', 'window-changed', false], ['pin', 'window-changed', false],
    ['after-restore', 'window-changed', true], ['after-move', 'window-changed', true], ['no-move', 'layout-unverified', true]
  ]) {
    const controller = instance(mode);
    const result = await controller.arrange({ appName: mode === 'lookalike' ? 'discord' : 'notepad', layout: 'right',
      ...(mode === 'pin' ? { expectedWindow: { ...expectedWindow, processId: 100 } } : {}) });
    assert.equal(result.status, status, mode + ': ' + result.message);
    assert.equal(result.dispatched, dispatched);
    assert.equal(result.verified, false);
    controller.dispose();
  }
  for (const input of [
    '1\topen\tC:\\Fixture\\Start.exe\t-\t0\t0\t100', '1\topen\tchrome\t-\t0\t0\t100\t--switch',
    '1\tclose\tnotepad\t-\t0\t0\t100', '1\tarrange\tnotepad\tleft\t42\t0\t100',
    '1\topen\tchrome\t-\t0\t0\t0', '1\tarrange\tword\tresize\t0\t0\t100', 'x'.repeat(200)
  ]) {
    const run = spawnSync(output, [], { input: input + '\n', timeout: 5000, encoding: 'utf8', windowsHide: true });
    assert.equal(run.stdout, greeting);
    assert.equal(run.status, 1, input);
  }
});
