const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createMediaActions, createMediaController } = require('../../desktop/media-controller');
const { buildAudioWorker } = require('../../scripts/build-windows-helpers');

function fixture(options = {}, create = createMediaActions) {
  const workers = [];
  const controller = create({
    platform: 'win32', volumeHost: 'fixture-volume.exe', timeoutMs: 2000, ...options,
    spawnProcess(executable, args, spawnOptions) {
      const native = executable === 'fixture-volume.exe' || executable === 'fixture-status.exe';
      if (options.launchError && native) throw new Error('Not available');
      if (native) assert.deepEqual(args, []);
      else assert.ok(args.includes('-File'));
      assert.equal(spawnOptions.shell, false);
      assert.equal(spawnOptions.windowsHide, true);
      const worker = Object.assign(new EventEmitter(), {
        native, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), input: [],
        kill() { this.killed = true; }
      });
      worker.stdin.on('data', data => worker.input.push(data.toString()));
      workers.push(worker);
      return worker;
    }
  });
  return { controller, workers };
}

test('a slow native volume startup keeps the action deadline and sends the target only after the greeting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(os, 'freemem', () => 384 * 1024 ** 2);
  for (const timeoutMs of [3000, 8000]) {
    const { workers, controller } = fixture({ timeoutMs });
    const pending = controller.execute({ action: 'VOLUME_SET', level: 30 });
    const [worker] = workers;
    t.mock.timers.tick(2250);
    t.mock.timers.tick(250);
    t.mock.timers.tick(600);
    assert.deepEqual(worker.input, []);
    worker.stdout.write('OLANGA_VOLUME_V1\n');
    if (timeoutMs === 3000) {
      await assert.rejects(pending, /too long/);
      assert.deepEqual(worker.input, []);
    } else {
      assert.deepEqual(worker.input, ['1\tVOLUME_SET\t30\n']);
      worker.stdout.write('1\tok\t30\t0\tConfirmed.\n');
      assert.equal((await pending).volume, 30);
    }
    t.mock.timers.tick(5000);
    assert.equal(workers.length, 1);
    controller.dispose();
  }
});

test('the packaged volume transport waits for readiness and keeps playback separate', async t => {
  const { controller, workers } = fixture();
  t.after(() => controller.dispose());
  const playback = controller.execute({ action: 'PLAY', spotifyOnly: true });
  const volume = controller.execute({ action: 'VOLUME_SET', level: 75 });
  assert.equal(workers.length, 2);
  const [player, audio] = workers;
  assert.equal(player.native, false);
  assert.equal(audio.native, true);
  assert.equal(audio.input.length, 0);
  audio.stdout.write('OLANGA_');
  assert.equal(audio.input.length, 0);
  audio.stdout.write('VOLUME_V1\r\n');
  assert.deepEqual(audio.input, ['1\tVOLUME_SET\t75\n']);
  audio.stdout.write('1\tok\t75\t0\tConfirmed.\r\n');
  assert.deepEqual(await volume, { ok: true, verified: true, message: 'Confirmed.', volume: 75, muted: false, source: 'system' });
  await assert.rejects(controller.execute({ action: 'VOLUME_UP' }), /still running/);
  player.stdout.write('{"id":1,"result":{"ok":true,"verified":true,"message":"Playing."}}\n');
  await playback;
  const status = controller.execute({ action: 'VOLUME_STATUS', term: 'Ignored argument' });
  assert.deepEqual(audio.input.slice(1), ['2\tVOLUME_STATUS\t\n']);
  audio.stdout.write('2\tok\t74.75\t0\tPlaying.\n');
  assert.equal((await status).volume, 74.75);
  assert.equal(workers.length, 2);
});

test('a startup failure can use the original worker only before input was written', async t => {
  for (const failure of ['spawn', 'exit', 'bad-version', 'timeout']) {
    const { controller, workers } = fixture({ launchError: failure === 'spawn', startupTimeoutMs: 12 });
    t.after(() => controller.dispose());
    const result = controller.execute({ action: 'VOLUME_MUTE' });
    const first = workers[0];
    if (failure === 'exit') first.emit('error', new Error('Missing'));
    if (failure === 'bad-version') first.stdout.write('OLANGA_VOLUME_OLD\n');
    if (failure === 'timeout') await new Promise(resolve => setTimeout(resolve, 35));
    if (failure !== 'spawn') {
      assert.ok(first.killed);
      first.stdout.write('OLANGA_VOLUME_V1\n');
      assert.deepEqual(first.input, []);
    }
    const fallback = workers.at(-1);
    assert.equal(fallback.native, false);
    assert.equal(fallback.input.length, 1);
    assert.equal(JSON.parse(fallback.input[0]).action, 'VOLUME_MUTE');
    fallback.stdout.write('{"id":1,"result":{"ok":true,"verified":true,"message":"Muted."}}\n');
    assert.equal((await result).ok, true);
  }
});

test('a temporary fallback retires with its process and never replays a write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const readOnly of [false, true]) {
    for (const end of ['idle', 'disconnect', 'cancel']) {
      const options = readOnly ? { statusHost: 'fixture-status.exe', volumeHost: null } : {};
      const { controller, workers } = fixture({ ...options, idleTimeoutMs: 20 }, createMediaController);
      t.after(() => controller.dispose());
      const command = readOnly ? { action: 'STATUS', spotifyOnly: true } : { action: 'VOLUME_MUTE' };
      const first = controller.execute(command);
      const native = workers[0];
      native.emit('error', new Error('Transient startup error'));
      const fallback = workers[1];
      assert.ok(native.killed);
      assert.deepEqual(native.input, []);
      assert.equal(fallback.native, false);
      const settle = id => fallback.stdout.write(JSON.stringify({
        id, result: { ok: true, verified: true, message: 'Confirmed.' }
      }) + '\n');
      settle(1);
      await first;
      const nextId = 3;
      if (end === 'idle') {
        const warm = controller.execute(command);
        assert.equal(workers.length, 2, 'reuse the warm fallback');
        settle(2);
        await warm;
        t.mock.timers.tick(21);
      } else {
        const pending = controller.execute(command);
        if (end === 'disconnect') fallback.emit('exit');
        else controller.cancel();
        await assert.rejects(pending, /cancelled|disconnected/);
      }
      assert.ok(fallback.killed);
      assert.equal(workers.length, 2, 'no automatic retry');
      assert.deepEqual(fallback.input.map(line => JSON.parse(line).id), [1, 2]);
      const current = controller.execute(command);
      current.catch(() => {});
      const restarted = workers[2];
      assert.equal(restarted.native, true, end + ' must restore the installed helper for the next request');
      settle(2);
      assert.deepEqual(restarted.input, []);
      restarted.stdout.write(readOnly ? 'OLANGA_SPOTIFY_V1\n' : 'OLANGA_VOLUME_V1\n');
      assert.deepEqual(restarted.input, [nextId + (readOnly ? '\tSTATUS\n' : '\tVOLUME_MUTE\t\n')]);
      restarted.stdout.write(nextId + (readOnly ? '\tPlaying\t:U29uZw==\t:\n' : '\tok\t45\t1\tMuted.\n'));
      assert.equal((await current).ok, true);
    }
  }
});

test('a prepared volume helper waits for the real request and never guesses the level', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const scenario of ['ready', 'late', 'failure', 'uncertain', 'wrong-app', 'empty', 'stop', 'cancel-next', 'expired', 'unavailable', 'nothing', 'instant', 'early-stop']) {
    let launch, dispatched;
    const { controller, workers } = fixture({
      tryOpenSpotify: (_signal, callback) => {
        dispatched = callback;
        return new Promise(resolve => { launch = resolve; });
      }
    });
    t.after(() => controller.dispose());
    const opened = controller.execute({ action: 'OPEN', spotifyOnly: true }, { prepareVolume: scenario !== 'nothing' });
    opened.catch(() => {});
    assert.equal(workers.length, 0, 'the window launch has not started');
    if (scenario === 'nothing') {
      assert.equal(dispatched, undefined);
      launch({ ok: true, verified: true, appId: 'spotify', message: 'Open.' });
      await opened;
      assert.equal(workers.length, 0);
      continue;
    }
    assert.equal(typeof dispatched, 'function');
    dispatched();
    dispatched();
    t.mock.timers.tick(79);
    assert.equal(workers.length, 0, 'do not prepare during a fast open');
    if (scenario === 'instant' || scenario === 'early-stop') {
      if (scenario === 'early-stop') controller.cancel();
      launch({ ok: true, verified: true, appId: 'spotify', message: 'Open.' });
      if (scenario === 'early-stop') await assert.rejects(opened, /cancelled/);
      else await opened;
      t.mock.timers.tick(1);
      assert.equal(workers.length, 0);
      continue;
    }
    t.mock.timers.tick(1);
    assert.equal(workers.length, 1);
    const worker = workers[0];
    assert.ok(worker.native);
    if (scenario === 'unavailable') worker.emit('exit');
    else if (scenario !== 'late') worker.stdout.write('OLANGA_VOLUME_V1\n');
    assert.deepEqual(worker.input, []);
    assert.equal(workers.length, 1, 'preparation must not launch PowerShell');
    await assert.rejects(controller.execute({ action: 'VOLUME_SET', level: 75 }), /still running/);
    if (scenario === 'stop') controller.cancel();
    launch({ appId: scenario === 'wrong-app' ? 'other' : 'spotify', ok: scenario !== 'failure',
      verified: !['failure', 'uncertain'].includes(scenario), message: scenario === 'empty' ? ' ' : 'Window result.' });
    if (scenario === 'stop') await assert.rejects(opened, /cancelled/);
    else {
      const result = await opened;
      assert.equal(result.ok, !['failure', 'uncertain', 'wrong-app', 'empty'].includes(scenario), scenario);
      if (['uncertain', 'wrong-app', 'empty'].includes(scenario)) assert.equal(result.dispatched, true);
    }
    dispatched();
    assert.deepEqual(worker.input, [], 'verification itself is never the volume command');
    if (scenario === 'cancel-next') controller.cancel();
    if (scenario === 'expired') t.mock.timers.tick(11000);
    if (['failure', 'uncertain', 'wrong-app', 'empty', 'stop', 'cancel-next', 'expired'].includes(scenario)) {
      assert.ok(worker.killed, scenario);
      assert.equal(workers.length, 1);
      continue;
    }
    const level = controller.execute({ action: 'VOLUME_SET', level: 43 });
    const actual = workers.at(-1);
    assert.equal(workers.length, scenario === 'unavailable' ? 2 : 1);
    assert.equal(actual.native, true);
    if (scenario === 'unavailable' || scenario === 'late') {
      assert.deepEqual(actual.input, []);
      actual.stdout.write('OLANGA_VOLUME_V1\n');
    }
    assert.deepEqual(actual.input, ['1\tVOLUME_SET\t43\n']);
    actual.stdout.write('1\tok\t43\t0\tConfirmed.\n');
    assert.equal((await level).volume, 43);
  }
});

test('lost replies, bad readbacks and cancellation cannot replay a dispatched volume change', async t => {
  for (const problem of ['exit', 'cancel', 'before-ready', 'malformed', 'mismatch', 'muted', 'wrong-id', 'no-level']) {
    const { controller, workers } = fixture();
    t.after(() => controller.dispose());
    const result = controller.execute({ action: 'VOLUME_SET', level: 75 });
    const worker = workers[0];
    if (problem !== 'before-ready') worker.stdout.write('OLANGA_VOLUME_V1\n');
    if (['before-ready', 'cancel'].includes(problem)) controller.cancel();
    else if (problem === 'exit') worker.emit('exit', 1);
    else worker.stdout.write(({
      malformed: 'garbled', mismatch: '1\tok\t25\t0\tWrong.',
      muted: '1\tok\t75\t1\tMuted.', 'wrong-id': '8\tok\t75\t0\tWrong.',
      'no-level': '1\tok\t\t0\tNo level.'
    })[problem] + '\n');
    await assert.rejects(result, /cancelled|disconnected|could not be verified/);
    worker.stdout.write('OLANGA_VOLUME_V1\n');
    assert.equal(worker.input.length, problem === 'before-ready' ? 0 : 1);
    assert.equal(workers.length, 1);
    assert.ok(worker.killed);
  }
});

test('the volume worker rejects unrelated actions and unbounded data before launch', async t => {
  const { controller, workers } = fixture({}, createMediaController);
  t.after(() => controller.dispose());
  await assert.rejects(controller.execute({ action: 'PLAY' }), /Only system volume/);
  for (const level of [-1, NaN, 101, null, '25\n1\tVOLUME_MUTE\t']) {
    await assert.rejects(controller.execute({ action: 'VOLUME_SET', level }), /between/);
  }
  for (const action of ['VOLUME_RAISE_BY', 'VOLUME_LOWER_BY']) {
    for (const level of [undefined, null, '6', NaN, Infinity, -8, 0, 12.3, 101]) {
      await assert.rejects(controller.execute({ action, level }), /between/);
    }
  }
  assert.deepEqual(workers, []);
});

test('fallback adjusts the same simulated output and leaves a muted speaker muted', { skip: process.platform !== 'win32' }, t => {
  const root = path.resolve(__dirname, '../..');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'olanga-simulated-volume-'));
  const helper = path.join(folder, 'media-helper.ps1'), device = path.join(folder, 'system-audio.cs');
  t.after(() => {
    for (const file of [device, helper]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(folder);
  });
  // This isolated folder has no Core Audio implementation. The only
  // available device class is the same fake as in the compiled-host test.
  fs.copyFileSync(path.join(root, 'tests/fixtures/fake-audio-device.cs'), device);
  fs.copyFileSync(path.join(root, 'desktop/media-helper.ps1'), helper);
  const cases = [
    ['RAISE_BY', 17, 37, true], ['LOWER_BY', 50, 0, true],
    ['SET', 64.5, 64.5, false], ['LOWER_BY', 7, 57.5, false], ['RAISE_BY', 55, 100, false],
    ['LOWER_BY', 0], ['RAISE_BY', 1.5], ['RAISE_BY', 101], ['LOWER_BY', '10'], ['STATUS', null, 100, false]
  ];
  const input = cases.map(([action, level], id) => JSON.stringify({ action: 'VOLUME_' + action, level, id })).join('\n') + '\n';
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', helper],
    { input, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line).result);
  assert.equal(replies.length, cases.length);
  for (const [i, [, , volume, muted]] of cases.entries()) {
    const result = replies[i];
    if (volume === undefined) {
      assert.equal(result.ok, false);
      assert.equal(result.dispatched, false);
    }
    else assert.deepEqual([result.ok, result.verified, result.volume, result.muted], [true, true, volume, muted], result.message);
  }

  // The fake changes the level, then throws. The next invalid request
  // must not inherit the previous write's uncertainty.
  const fault = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', helper], {
    input: [7, 0, null].map((level, i) => JSON.stringify({
      action: level === null ? 'VOLUME_STATUS' : 'VOLUME_RAISE_BY', level, id: i + 1
    })).join('\n') + '\n',
    env: { ...process.env, TEST_AUDIO: 'read-error' }, encoding: 'utf8', windowsHide: true, timeout: 30000
  });
  assert.equal(fault.status, 0, fault.stderr);
  const [lost, invalid, current] = fault.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line).result);
  assert.deepEqual([lost.ok, lost.dispatched], [false, true]);
  assert.deepEqual([invalid.ok, invalid.dispatched], [false, false]);
  assert.deepEqual([current.verified, current.volume, current.muted], [true, 27, true]);
});

test('the compiled host reads back simulated output, detects failed writes and handles a missing endpoint', {
  skip: process.platform !== 'win32', timeout: 90000
}, async t => {
  const root = path.resolve(__dirname, '../..');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'olanga-test-audio-'));
  const output = path.join(folder, 'Fixture.exe');
  t.after(() => {
    if (fs.existsSync(output)) fs.unlinkSync(output);
    fs.rmdirSync(folder);
  });
  buildAudioWorker({ root, output, deviceSource: path.join(root, 'tests/fixtures/fake-audio-device.cs') });
  for (const scenario of ['normal', 'stuck', 'offline', 'read-error']) {
    let exited;
    const controller = createMediaActions({ volumeHost: output, startupTimeoutMs: 10000, spawnProcess(executable, args, options) {
      // Never launch a real device backend, even if the fake helper fails.
      assert.equal(executable, output);
      const worker = spawn(executable, args, { ...options, env: { ...process.env, TEST_AUDIO: scenario } });
      exited = new Promise(resolve => worker.once('close', resolve));
      return worker;
    } });
    try {
      const run = (action, level) => controller.execute({ action: 'VOLUME_' + action, level });
      if (scenario === 'normal') {
        const raised = await run('RAISE_BY', 17);
        assert.deepEqual([raised.volume, raised.muted, raised.verified], [37, true, true]);
        const lowered = await run('LOWER_BY', 50);
        assert.deepEqual([lowered.volume, lowered.muted, lowered.verified], [0, true, true]);
        assert.equal((await run('RAISE_BY', 100)).volume, 100);
      }
      const result = await run('SET', 75);
      if (scenario !== 'normal') {
        assert.equal(result.ok, false);
        assert.equal(result.verified, false);
        assert.equal(result.volume, scenario === 'stuck' ? 20 : undefined);
        assert.equal(result.dispatched === true, scenario !== 'offline', scenario);
        const status = await run('STATUS');
        assert.notEqual(status.dispatched, true);
        continue;
      }
      assert.deepEqual([result.volume, result.muted, result.verified], [75, false, true]);
      for (const [action, muted] of [['MUTE_ON', true], ['MUTE_ON', true], ['MUTE', false], ['MUTE', true], ['MUTE_OFF', false]]) {
        const changed = await run(action);
        assert.deepEqual([changed.volume, changed.muted, changed.verified], [75, muted, true]);
      }
      assert.equal((await run('UP')).volume, 85);
      assert.equal((await run('DOWN')).volume, 75);
      assert.equal((await run('SET', 99.5)).volume, 99.5);
      const change = await run('LOWER_BY', 57);
      assert.deepEqual([change.volume, change.muted, change.verified], [42.5, false, true]);
      assert.equal((await run('RAISE_BY', 58)).volume, 100);
      assert.equal((await run('UP')).volume, 100);
      assert.equal((await run('SET', 0)).volume, 0);
      assert.equal((await run('DOWN')).volume, 0);
      assert.equal((await run('STATUS')).volume, 0);
    } finally {
      controller.dispose();
      await exited;
    }
  }
});
