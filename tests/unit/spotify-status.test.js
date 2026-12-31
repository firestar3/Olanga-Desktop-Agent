const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { createMediaController } = require('../../desktop/media-controller');
const { buildSpotifyObserver } = require('../../scripts/build-windows-helpers');

const status = { action: 'STATUS', spotifyOnly: true };
function setup(t) {
  const workers = [];
  const controller = createMediaController({
    platform: 'win32', statusHost: 'observer.exe', timeoutMs: 2500,
    spawnProcess(executable, args, options) {
      assert.equal(options.windowsHide, true);
      assert.equal(options.shell, false);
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

test('the observer is lazy, restricted to Spotify status and accepts split and Unicode receipts', async t => {
  const { workers, controller } = setup(t);
  for (const payload of [{ action: 'PLAY' }, { action: 'VOLUME_SET', level: 25 }, { action: 'STATUS' }, { ...status, term: 'Song' }]) {
    await assert.rejects(controller.execute(payload), /Only Spotify status/);
  }
  assert.equal(workers.length, 0);
  const first = controller.execute(status);
  const [worker] = workers;
  assert.equal(worker.executable, 'observer.exe');
  assert.deepEqual(worker.args, []);
  assert.equal(worker.stdin.read(), null);
  worker.stdout.write('OLANGA_SPOTIFY_V1\r\n');
  assert.equal(worker.stdin.read().toString(), '1\tSTATUS\n');
  worker.stdout.write('1\tClosed\t:');
  worker.stdout.write('\t:\r\n');
  const none = await first;
  assert.equal(none.verified, true);
  assert.equal(none.reason, 'no-session');
  const second = controller.execute(status);
  await assert.rejects(controller.execute(status), /still running/);
  assert.equal(worker.stdin.read().toString(), '2\tSTATUS\n');
  const title = '音楽\nSong\t💿';
  worker.stdout.write('2\tPlaying\t:' + Buffer.from(title).toString('base64') + '\t:\n');
  const music = await second;
  assert.equal(music.title, title);
  assert.equal(music.artist, '');
  assert.equal(music.verified, true);
  assert.equal(music.source, 'spotify');
  assert.equal(workers.length, 1);
});

test('a read failure falls back once and never widens the observer to playback or other sessions', async t => {
  for (const failure of ['exit', '1\tUnavailable\t:\t:', '1\tPaused\t:invalid!\t:', '42\tClosed\t:\t:', '1\tClosed\t:\t:\textra']) {
    const { workers, controller } = setup(t);
    const pending = controller.execute(status);
    const [original] = workers;
    original.stdout.write('OLANGA_SPOTIFY_V1\n');
    assert.equal(original.stdin.read().toString(), '1\tSTATUS\n');
    if (failure === 'exit') original.emit('exit', 1);
    else original.stdout.write(failure + '\n');
    const backup = workers[1];
    assert.equal(original.killed, true);
    assert.ok(backup.args.includes('-File'));
    assert.deepEqual(JSON.parse(backup.stdin.read()), { ...status, term: '', id: 1 });
    original.stdout.write('1\tClosed\t:\t:\n');
    original.emit('close');
    backup.stdout.write(JSON.stringify({ id: 1, result: { ok: true, verified: true, message: 'Song', title: 'Song' } }) + '\n');
    assert.equal((await pending).title, 'Song');
    await assert.rejects(controller.execute({ action: 'PLAY' }), /Only Spotify status/);
    const next = controller.execute(status);
    backup.emit('exit');
    await assert.rejects(next, /disconnected/);
    assert.equal(workers.length, 2);
  }
});

test('closing Home while the observer is still starting suppresses delayed fallback and new reads', async t => {
  const { workers, controller } = setup(t);
  const read = controller.execute(status);
  controller.dispose();
  workers[0].stdout.write('OLANGA_SPOTIFY_V1\n');
  workers[0].emit('exit');
  await assert.rejects(read, /cancelled/);
  await assert.rejects(controller.execute(status), /closing/);
  assert.equal(workers[0].stdin.read(), null);
  assert.equal(workers.length, 1);
});

test('the compiled observer reads only the two Spotify identities, bounds metadata and rejects other verbs', {
  skip: process.platform !== 'win32', timeout: 45000
}, async t => {
  const root = path.resolve(__dirname, '../..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'olanga-fixture-status-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
  const output = path.join(dir, 'fixture.exe');
  buildSpotifyObserver({ root, output, sessionSource: path.join(root, 'tests/fixtures/fake-spotify-sessions.cs') });
  for (const mode of ['desktop', 'store', 'closed', 'empty', 'long']) {
    const controller = createMediaController({
      statusHost: output, timeoutMs: 5000,
      spawnProcess(executable, args, options) {
        assert.equal(executable, output, 'No live Windows session allowed');
        return spawn(executable, args, { ...options, env: { ...process.env, OLANGA_FAKE_STATUS: mode } });
      }
    });
    try {
      const result = await controller.execute(status);
      if (mode === 'closed') assert.equal(result.reason, 'no-session');
      else if (mode === 'empty') assert.equal(result.ok, false);
      else if (mode === 'long') assert.equal(result.title.length, 512);
      else {
        assert.equal(result.title, 'Sól\t"星空"\n🎵');
        assert.equal(result.artist, 'Florence + The Machine');
        assert.equal(result.status, mode === 'store' ? 'Paused' : 'Playing');
      }
    } finally { controller.dispose(); }
  }
  for (const mode of ['timeout', 'error', 'unsupported']) {
    const result = spawnSync(output, [], { input: '1\t' + (mode === 'unsupported' ? 'PLAY' : 'STATUS') + '\n',
      windowsHide: true, timeout: 8000, encoding: 'utf8', env: { ...process.env, OLANGA_FAKE_STATUS: mode } });
    assert.equal(result.status, mode === 'unsupported' ? 1 : 2);
    assert.equal(result.stdout.replace(/\r/g, ''), 'OLANGA_SPOTIFY_V1\n' + (mode === 'unsupported' ? '' : '1\tUnavailable\t:\t:\n'));
    assert.equal(result.stderr, '');
  }
});
