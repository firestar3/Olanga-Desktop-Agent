const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { createMediaActions, createMediaController } = require('../../desktop/media-controller');
const { buildPlaybackWorker } = require('../../scripts/build-windows-helpers');

const play = { action: 'PLAY', spotifyOnly: true };
const greeting = 'OLANGA_PLAYBACK_V2\n';
function fixture(t, options = {}) {
  const workers = [];
  const controller = createMediaActions({
    platform: 'win32', playbackHost: 'playback.exe', volumeHost: 'volume.exe', ...options,
    spawnProcess(executable, args, settings) {
      assert.equal(settings.shell, false);
      assert.equal(settings.windowsHide, true);
      const worker = Object.assign(new EventEmitter(), {
        executable, args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.killed = true; }
      });
      workers.push(worker);
      return worker;
    }
  });
  t.after(() => controller.dispose());
  return { workers, controller };
}

test('playback is lazy, independent of volume and reuses only one transport process', async t => {
  const { workers, controller } = fixture(t);
  assert.equal(workers.length, 0);
  const pending = controller.execute(play);
  const worker = workers[0];
  assert.equal(worker.executable, 'playback.exe');
  assert.deepEqual(worker.args, []);
  assert.equal(worker.stdin.read(), null);
  worker.stdout.write('OLANGA_PLAY');
  assert.equal(worker.stdin.read(), null);
  worker.stdout.write('BACK_V2\r\n');
  assert.equal(worker.stdin.read().toString(), '1\tPLAY\tspotify\n');
  await assert.rejects(controller.execute({ action: 'NEXT' }), /still running/);
  const volume = controller.execute({ action: 'VOLUME_SET', level: 75 });
  assert.equal(workers[1].executable, 'volume.exe');
  workers[1].stdout.write('OLANGA_VOLUME_V1\n');
  assert.match(workers[1].stdin.read().toString(), /VOLUME_SET\t75/);
  workers[1].stdout.write('1\tok\t75\t0\tVolume set.\n');
  assert.equal((await volume).ok, true);
  worker.stdout.write('1\tPLAY\tspotify\tOK\tPlaying\t:U29uZw==\t:\n');
  assert.equal((await pending).title, 'Song');
  const paused = controller.execute({ action: 'PAUSE' });
  assert.equal(worker.stdin.read().toString(), '2\tPAUSE\tmedia\n');
  worker.stdout.write('2\tPAUSE\tmedia\tOK\tPaused\t:U29uZw==\t:\n');
  assert.equal((await paused).message, 'Playback paused.');
  assert.equal(workers.length, 2);
  const search = controller.execute({ action: 'SONG', term: 'Real title' });
  assert.equal(worker.killed, true);
  assert.ok(workers[2].args.includes('-File'));
  const original = JSON.parse(workers[2].stdin.read().toString());
  assert.equal(original.action, 'SONG');
  assert.equal(original.term, 'Real title');
  workers[2].stdout.write(JSON.stringify({ id: original.id, result: { ok: false, message: 'Not found' } }) + '\n');
  assert.equal((await search).ok, false);
});

test('a missing Spotify session can start one verified window and resume without PowerShell', async t => {
  let opened, launches = 0;
  const { workers, controller } = fixture(t, {
    tryOpenSpotify: () => new Promise(resolve => { launches++; opened = resolve; })
  });
  const pending = controller.execute(play);
  const player = workers[0];
  player.stdout.write(greeting);
  assert.equal(player.stdin.read().toString(), '1\tPLAY\tspotify\n');
  player.stdout.write('1\tPLAY\tspotify\tCOLD\n');
  assert.equal(launches, 1);
  assert.equal(player.stdin.read(), null);
  await assert.rejects(controller.execute({ action: 'PAUSE' }), /still running/);
  const level = controller.execute({ action: 'VOLUME_SET', level: 75 });
  workers[1].stdout.write('OLANGA_VOLUME_V1\n1\tok\t75\t0\tVolume set.\n');
  assert.equal((await level).verified, true);
  opened({ ok: true, verified: true, appId: 'spotify' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(player.stdin.read().toString(), '2\tPLAY\tspotify\n');
  player.stdout.write('2\tPLAY\tspotify\tOK\tPlaying\t:U29uZw==\t:\n');
  assert.equal((await pending).title, 'Song');
  assert.equal(workers.length, 2);
  assert.equal(launches, 1);
});

test('a cold session can hand off once without repeating a verified launch or trusting caller flags', async t => {
  for (const mode of ['store', 'ready', 'no-hook', 'manager-error']) {
    let launches = 0;
    const { workers, controller } = fixture(t, mode === 'no-hook' ? {} : {
      tryOpenSpotify: async () => {
        launches++;
        return mode === 'store' ? null : { ok: true, verified: true, appId: 'spotify' };
      }
    });
    const pending = controller.execute({ ...play, spotifyWindowVerified: true });
    const worker = workers[0];
    worker.stdout.write(greeting);
    worker.stdout.write('1\tPLAY\tspotify\t' + (mode === 'manager-error' ? 'DEFER' : 'COLD') + '\n');
    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'ready') worker.stdout.write('2\tPLAY\tspotify\tCOLD\n');
    assert.equal(workers.length, 2, mode);
    assert.equal(worker.killed, true);
    const fallback = workers[1];
    const sent = JSON.parse(fallback.stdin.read().toString());
    assert.equal(sent.action, 'PLAY');
    assert.equal(sent.spotifyOnly, true);
    assert.equal(sent.spotifyWindowVerified, mode === 'ready' ? true : undefined);
    assert.equal(launches, ['ready', 'store'].includes(mode) ? 1 : 0);
    fallback.stdout.write(JSON.stringify({ id: sent.id, result: { ok: false, message: 'Still no session.' } }) + '\n');
    assert.equal((await pending).ok, false);
  }
});

test('only a newly launched Spotify window gets bounded session discovery before the fallback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const scenario of ['shows-up', 'still-missing', 'already-open', 'declined', 'unknown', 'cancel', 'deadline', 'late']) {
    let launches = 0;
    const { workers, controller } = fixture(t, {
      timeoutMs: scenario === 'deadline' ? 60 : 5000,
      tryOpenSpotify: async () => {
        launches++;
        const fresh = scenario !== 'already-open';
        return { ok: true, verified: true, appId: 'spotify', status: fresh ? 'opened' : 'already-open',
          alreadyOpen: !fresh, dispatched: fresh };
      }
    });
    const pending = controller.execute(play);
    pending.catch(() => {});
    const native = workers[0];
    native.stdout.write(greeting);
    const reply = (id, result) => {
      const line = id + '\tPLAY\tspotify';
      assert.equal(native.stdin.read()?.toString(), line + '\n', scenario);
      native.stdout.write(line + '\t' + result + '\n');
    };
    reply(1, 'COLD');
    await new Promise(resolve => setImmediate(resolve));
    reply(2, 'COLD');
    if (scenario !== 'already-open') {
      assert.equal(workers.length, 1, scenario);
      assert.equal(native.stdin.read(), null, 'do not spin');
      if (scenario === 'cancel') controller.cancel();
      if (scenario === 'late') native.stdout.write('2\tPLAY\tspotify\tOK\tPlaying\t:U29uZw==\t:\n');
      t.mock.timers.tick(80);
      if (['deadline', 'cancel', 'late'].includes(scenario)) {
        await assert.rejects(pending, /cancelled|too long|invalid media/i);
        t.mock.timers.tick(1000);
        assert.equal(workers.length, 1, scenario);
        assert.equal(native.stdin.read(), null);
        assert.equal(native.killed, true);
      } else if (scenario === 'declined' || scenario === 'unknown') {
        reply(3, scenario === 'declined' ? 'REJECTED' : 'UNCONFIRMED');
        const result = await pending;
        assert.equal(result.ok, false);
        assert.equal(result.dispatched === true, scenario === 'unknown');
        t.mock.timers.tick(1000);
        assert.equal(workers.length, 1, 'no retry after a write');
      } else {
        reply(3, 'COLD');
        t.mock.timers.tick(159);
        assert.equal(native.stdin.read(), null);
        t.mock.timers.tick(1);
        reply(4, scenario === 'shows-up' ? 'OK\tPlaying\t:U29uZw==\t:' : 'COLD');
        if (scenario === 'shows-up') {
          assert.equal((await pending).title, 'Song');
          assert.equal(workers.length, 1);
        }
      }
    }
    if (scenario === 'already-open' || scenario === 'still-missing') {
      assert.equal(workers.length, 2, scenario);
      const fallback = workers[1], sent = JSON.parse(fallback.stdin.read().toString());
      assert.deepEqual(sent, { ...play, term: '', spotifyWindowVerified: true, id: scenario === 'already-open' ? 2 : 4 });
      fallback.stdout.write(JSON.stringify({ id: sent.id, result: { ok: false, message: 'Sign in first.' } }) + '\n');
      assert.equal((await pending).ok, false);
    }
    assert.equal(launches, 1);
    controller.dispose();
  }
});

test('late, unverified and lost launch receipts can never trigger a second launch or an extra Play', async t => {
  for (const mode of ['cancel', 'timeout', 'lost', 'bad-app', 'unverified', 'error', 'stale', 'dispose']) {
    let signal, finish, fail;
    const { workers, controller } = fixture(t, {
      timeoutMs: mode === 'timeout' ? 25 : 5000,
      tryOpenSpotify: input => {
        signal = input;
        return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      }
    });
    const done = controller.execute(play).catch(error => error);
    const worker = workers[0];
    worker.stdout.write(greeting);
    worker.stdin.read();
    worker.stdout.write('1\tPLAY\tspotify\tCOLD\n');
    assert.ok(signal);
    if (mode === 'cancel') controller.cancel();
    else if (mode === 'dispose') controller.dispose();
    else if (mode === 'lost') worker.emit('close');
    else if (mode === 'stale') worker.stdout.write('1\tPLAY\tspotify\tDEFER\n');
    else if (mode === 'bad-app') finish({ ok: true, verified: true, appId: 'other' });
    else if (mode === 'unverified') finish({ ok: false, verified: false, dispatched: true, message: 'No window.' });
    else if (mode === 'error') fail(new Error('Lost reply.'));
    const result = await done;
    assert.ok(result instanceof Error || result.ok === false, mode);
    if (['lost', 'timeout', 'cancel', 'dispose', 'stale'].includes(mode)) assert.equal(signal.aborted, true, mode);
    finish({ ok: true, verified: true, appId: 'spotify' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(worker.stdin.read(), null);
    assert.equal(workers.length, 1);
  }
});

test('only an untouched request can transfer to the existing Spotify launch path', async t => {
  for (const preflight of ['cold', 'error', 'old-version']) {
    const { workers, controller } = fixture(t);
    const pending = controller.execute(play);
    const worker = workers[0];
    if (preflight === 'cold') {
      worker.stdout.write(greeting);
      assert.equal(worker.stdin.read().toString(), '1\tPLAY\tspotify\n');
      worker.stdout.write('1\tPLAY\tspotify\tDEFER\n');
    } else if (preflight === 'error') worker.emit('error', new Error('unavailable'));
    else worker.stdout.write('OLD_WORKER\n');
    assert.equal(worker.killed, true);
    const fallback = workers[1];
    assert.ok(fallback.args.includes('-File'));
    const first = JSON.parse(fallback.stdin.read().toString());
    assert.deepEqual(first, { ...play, id: 1, term: '' });
    worker.emit('exit', 1);
    fallback.stdout.write(JSON.stringify({ id: 1, result: { ok: true, verified: true, message: 'Playing' } }) + '\n');
    assert.equal((await pending).verified, true);
    const next = controller.execute({ action: 'NEXT' });
    assert.equal(JSON.parse(fallback.stdin.read().toString()).action, 'NEXT');
    controller.cancel();
    await assert.rejects(next, /cancelled/);
    assert.equal(workers.length, 2);
  }
});

test('only a playback write with an unknown outcome is excluded from recovery', async t => {
  const { workers, controller } = fixture(t);
  for (const [index, [action, kind, uncertain]] of [
    ['NEXT', 'UNCONFIRMED', true], ['NEXT', 'REJECTED', false], ['NEXT', 'UNAVAILABLE', false],
    ['PLAY_PAUSE', 'UNCONFIRMED', true], ['STATUS', 'UNCONFIRMED', false], ['PREV', 'NONE', false]
  ].entries()) {
    const pending = controller.execute({ action, spotifyOnly: true });
    const worker = workers[0];
    if (!index) worker.stdout.write(greeting);
    const line = (index + 1) + '\t' + action + '\tspotify';
    assert.equal(worker.stdin.read().toString(), line + '\n');
    worker.stdout.write(line + '\t' + kind + '\n');
    const receipt = await pending;
    assert.equal(receipt.ok, false);
    assert.equal(receipt.dispatched === true, uncertain, kind);
    assert.equal(worker.stdin.read(), null);
  }
  assert.equal(workers.length, 1);
});

test('uncertain playback is never retried after dispatch or accepted for the wrong scope, state or command', async t => {
  for (const fault of ['lost', 'cancel', '2\tPLAY\tspotify\tDEFER', '1\tNEXT\tspotify\tDEFER',
    '1\tPLAY\tmedia\tCOLD', '1\tNEXT\tspotify\tCOLD', '1\tPLAY\tspotify\tCOLD\textra',
    '1\tPLAY\tmedia\tDEFER', '1\tPLAY\tspotify\tOK\tPaused\t:\t:', '1\tPLAY\tspotify\tOK\tPlaying\t:?\t:',
    '1\tPLAY\tspotify\tOK\tPlaying\t:\t:\textra', '1\tPLAY\tspotify\tDEFER\textra']) {
    const { workers, controller } = fixture(t);
    const pending = controller.execute(play);
    const worker = workers[0];
    worker.stdout.write(greeting);
    assert.equal(worker.stdin.read().toString(), '1\tPLAY\tspotify\n');
    if (fault === 'lost') worker.emit('exit', 1);
    else if (fault === 'cancel') controller.cancel();
    else worker.stdout.write(fault + '\n');
    await assert.rejects(pending, /invalid|disconnected|cancelled/);
    worker.stdout.write('1\tPLAY\tspotify\tDEFER\n');
    assert.equal(workers.length, 1);
    assert.equal(worker.stdin.read(), null);
  }
});

test('Spotify startup uses only the single catalog window and cannot reuse its identity on another turn', async t => {
  for (const scenario of ['verified', 'multiple', 'changed', 'cancel', 'disconnect', 'stale', 'declined']) {
    const target = { processId: 23, windowHandle: '4294967298', windowCount: scenario === 'multiple' ? 2 : 1 };
    const { controller, workers } = fixture(t, {
      tryOpenSpotify: async () => ({ ok: true, verified: true, appId: 'spotify', status: 'already-open',
        alreadyOpen: true, dispatched: false, ...target })
    });
    const pending = controller.execute({ ...play, windowProof: [111, '222'], spotifyWindowVerified: true });
    pending.catch(() => {});
    const worker = workers[0];
    worker.stdout.write(greeting);
    assert.equal(worker.stdin.read().toString(), '1\tPLAY\tspotify\n');
    worker.stdout.write('1\tPLAY\tspotify\tCOLD\n');
    await new Promise(resolve => setImmediate(resolve));
    const line = '2\tPLAY\tspotify' + (scenario === 'multiple' ? '' : '\t23\t4294967298');
    assert.equal(worker.stdin.read()?.toString(), line + '\n');
    if (scenario === 'cancel' || scenario === 'disconnect' || scenario === 'stale') {
      if (scenario === 'cancel') controller.cancel();
      else if (scenario === 'disconnect') worker.emit('exit');
      else worker.stdout.write('2\tPLAY\tspotify\t23\t9999\tUNCONFIRMED\n');
      await assert.rejects(pending, /cancelled|disconnected|invalid/i);
      worker.stdout.write(line + '\tDEFER\n');
    } else {
      const result = { verified: 'OK\tPlaying\t:U29uZw==\t:', multiple: 'COLD', changed: 'NOTREADY', declined: 'UNCONFIRMED' }[scenario];
      worker.stdout.write(line + '\t' + result + '\n');
      const receipt = await pending;
      assert.equal(receipt.ok, scenario === 'verified');
      assert.equal(receipt.dispatched === true, scenario === 'declined');
      if (scenario === 'multiple') assert.match(receipt.message, /multiple|more than one/i);
      const next = controller.execute(play);
      assert.equal(worker.stdin.read()?.toString(), '3\tPLAY\tspotify\n');
      worker.stdout.write('3\tPLAY\tspotify\tREJECTED\n');
      assert.equal((await next).ok, false);
    }
    assert.equal(workers.length, 1, scenario);
    assert.equal(worker.stdin.read(), null);
  }
});

test('native playback cancellation and helper expiry cannot disturb another request', async t => {
  const { workers, controller } = fixture(t, { idleTimeoutMs: 20 });
  const first = controller.execute(play);
  controller.cancel();
  await assert.rejects(first, /cancelled/);
  const request = controller.execute({ action: 'NEXT' });
  workers[0].stdout.write(greeting);
  workers[0].emit('exit');
  assert.equal(workers[0].stdin.read(), null);
  workers[1].stdout.write(greeting);
  assert.equal(workers[1].stdin.read().toString(), '2\tNEXT\tmedia\n');
  workers[1].stdout.write('2\tNEXT\tmedia\tREJECTED\n');
  assert.equal((await request).ok, false);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(workers[1].killed, true);
  assert.equal(workers.length, 2);
  assert.throws(() => createMediaController({ playbackHost: 'one', statusHost: 'two' }), /separate/);
});

test('the compiled playback worker checks the original session, metadata, refusals and missing players', {
  skip: process.platform !== 'win32', timeout: 150000
}, async t => {
  const root = path.resolve(__dirname, '../..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'olanga-playback-test-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
  const output = path.join(dir, 'fixture.exe');
  buildPlaybackWorker({ root, output, sessionSource: path.join(root, 'tests/fixtures/fake-playback.cs') });
  const check = async (mode, action, spotifyOnly = true) => {
    let trace = '', closed, receipt, starts = 0;
    const controller = createMediaController({
      playbackHost: output, timeoutMs: 16000, startupTimeoutMs: 10000,
      tryOpenSpotify: async () => {
        starts++;
        return { ok: true, verified: true, appId: 'spotify', status: 'opened', alreadyOpen: false, dispatched: true,
          processId: 23, windowHandle: '4294967298', windowCount: 1 };
      },
      spawnProcess(executable, args, options) {
        assert.equal(executable, output, 'Only the fake player can run');
        const worker = spawn(output, args, { ...options, env: { ...process.env, OLANGA_FAKE_PLAYER: mode } });
        closed = new Promise(resolve => worker.once('close', resolve));
        worker.stderr.on('data', chunk => { trace += chunk; });
        return worker;
      }
    });
    try { receipt = await controller.execute({ action, spotifyOnly }); }
    finally { controller.dispose(); await closed; }
    assert.equal(starts, mode.startsWith('ui-') || ['cold', 'delayed', 'autoplay'].includes(mode) ? 1 : 0);
    return { receipt, trace: trace.trim() };
  };
  for (const [mode, action, ok, verb, status] of [
    ['cold', 'PLAY', true, 'PLAY', 'Playing'],
    ['delayed', 'PLAY', true, 'PLAY', 'Playing'], ['autoplay', 'PLAY', true, '', 'Playing'],
    ['late-title', 'PLAY', true, '', 'Playing'], ['user-paused', 'PLAY', false, ''], ['no-title', 'PLAY', false, ''],
    ['playing', 'PLAY', true, '', 'Playing'], ['paused', 'PAUSE', true, '', 'Paused'],
    ['paused', 'PLAY', true, 'PLAY', 'Playing'], ['store', 'PLAY_PAUSE', true, 'PLAY', 'Playing'],
    ['playing', 'PLAY_PAUSE', true, 'PAUSE', 'Paused'], ['paused', 'NEXT', true, 'NEXT', 'Paused'],
    ['same-title', 'PREV', true, 'PREV', 'Paused'], ['playing', 'PREV', true, 'PREV', 'Playing'],
    ['stopped', 'STATUS', true, '', 'Stopped'], ['missing', 'PAUSE', false, ''],
    ['rejected', 'PLAY', false, 'PLAY'], ['error', 'PLAY', false, 'PLAY'],
    ['read-error', 'PLAY', false, 'PLAY'], ['unavailable', 'NEXT', false, '']
  ]) {
    const { receipt, trace } = await check(mode, action);
    assert.equal(receipt.ok, ok, mode);
    assert.equal(receipt.verified, ok, mode);
    if (!ok) assert.equal(receipt.dispatched === true, ['error', 'read-error'].includes(mode), mode);
    assert.equal(receipt.source, 'spotify');
    assert.doesNotMatch(receipt.message, /Private/);
    assert.equal(trace, verb ? (mode === 'store' ? 'SpotifyAB.SpotifyMusic_test!Spotify' : 'Spotify.exe') + ':' + verb : '', mode);
    if (ok) assert.equal(receipt.status, status);
    if (mode === 'user-paused') assert.match(receipt.message, /changed.+left it alone/i);
    if (mode === 'late-title') assert.equal(receipt.title, 'Now playing');
    if (mode === 'same-title') assert.equal(receipt.artist, 'Other');
    if (mode === 'paused' && action === 'PLAY') assert.equal(receipt.title, 'Sun\t\u2600\nDay');
    if (mode === 'paused' && action === 'NEXT') assert.match(receipt.message, /Selected Second.*paused/);
  }
  for (const [mode, ok, trace] of [
    ['ui-button', true, 'Spotify button:PLAY'], ['ui-late', true, 'Spotify.exe:PLAY'],
    ['ui-busy', true, 'Spotify button:PLAY'], ['ui-race', true, ''],
    ['ui-multiple', false, ''], ['ui-changing', false, ''],
    ['ui-throw', false, 'Spotify button:PLAY'], ['ui-read-error', false, 'Spotify button:PLAY']
  ]) {
    const result = await check(mode, 'PLAY');
    assert.equal(result.receipt.ok, ok, mode);
    assert.equal(result.receipt.verified, ok, mode);
    assert.equal(result.trace, trace, mode);
    assert.equal(result.receipt.dispatched === true, !ok && !!trace, mode);
    assert.doesNotMatch(result.receipt.message, /Private/);
    if (ok) {
      assert.equal(result.receipt.status, 'Playing');
      assert.ok(result.receipt.title);
    }
  }
  const switched = await check('switch', 'PAUSE', false);
  assert.equal(switched.receipt.ok, false, 'Another paused player is not proof');
  assert.equal(switched.receipt.dispatched, true);
  assert.equal(switched.trace, 'browser:PAUSE');
  for (const input of ['1\tOPEN\tspotify', '1\tVOLUME_SET\t75', '2\tPLAY\tbad', '-4\tPLAY\tmedia', '1\tNEXT\tmedia\textra',
    '1\tPLAY\tspotify\t23\t4294967298', '1\tPLAY\tmedia\t23\t100', '3\tNEXT\tspotify\t2\t3']) {
    const child = spawnSync(output, [], { input: input + '\n', encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(child.status, 1);
    assert.equal(child.stdout.trim(), greeting.trim());
    assert.equal(child.stderr, '');
  }
  // Even after a valid COLD preflight, reject stale ids, bad target data
  // and other verbs before the fixture ever sees a window.
  for (const next of ['1\tPLAY\tspotify\t23\t4294967298', '2\tNEXT\tspotify\t23\t4294967298',
    '2\tPLAY\tmedia\t23\t4294967298', '2\tPLAY\tspotify\t0\t42', '2\tPLAY\tspotify\t23\t-1']) {
    const child = spawnSync(output, [], {
      input: '1\tPLAY\tspotify\n' + next + '\n', encoding: 'utf8', windowsHide: true, timeout: 10000,
      env: { ...process.env, OLANGA_FAKE_PLAYER: 'ui-button' }
    });
    assert.equal(child.status, 1, next);
    assert.equal(child.stdout.replaceAll('\r', ''), greeting + '1\tPLAY\tspotify\tCOLD\n');
    assert.equal(child.stderr, '');
  }
});
