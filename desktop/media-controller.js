const path = require('node:path');
const { spawn } = require('node:child_process');
const { watchWorkerStartup } = require('./helper-startup');
const { isLikedSongs } = require('../shared/fast-intents');
const { validWindowIdentity } = require('./app-controller');

const ACTIONS = new Set(['OPEN', 'LIKED', 'SONG', 'ALBUM', 'PLAYLIST', 'ARTIST', 'LIBRARY', 'RELOAD', 'PLAY', 'PAUSE', 'PLAY_PAUSE', 'NEXT', 'PREV', 'STATUS', 'VOLUME_SET', 'VOLUME_STATUS', 'VOLUME_RAISE_BY', 'VOLUME_LOWER_BY', 'VOLUME_UP', 'VOLUME_DOWN', 'VOLUME_MUTE', 'VOLUME_MUTE_ON', 'VOLUME_MUTE_OFF']);
function normalizeMediaRequest(payload) {
  if (!payload || typeof payload !== 'object' || !ACTIONS.has(payload.action)) throw new Error('Unsupported media action.');
  const term = typeof payload.term === 'string' ? payload.term.trim() : '';
  if (term.length > 300 || /[\x00-\x1f]/.test(term)) throw new Error('Invalid Spotify search.');
  if (['SONG', 'ALBUM', 'PLAYLIST', 'ARTIST', 'LIBRARY'].includes(payload.action) && !term) throw new Error('Name the music you want to play.');
  const action = ['PLAYLIST', 'LIBRARY'].includes(payload.action) && isLikedSongs(term) ? 'LIKED' : payload.action;
  const request = { action, term, spotifyOnly: payload.spotifyOnly === true || ['OPEN', 'LIKED', 'SONG', 'ALBUM', 'PLAYLIST', 'ARTIST', 'LIBRARY', 'RELOAD'].includes(action) };
  if (action === 'VOLUME_SET') {
    if (typeof payload.level !== 'number' || !Number.isFinite(payload.level) || payload.level < 0 || payload.level > 100) throw new Error('Volume must be a number between 0 and 100.');
    request.level = payload.level;
  } else if (action === 'VOLUME_RAISE_BY' || action === 'VOLUME_LOWER_BY') {
    if (!Number.isInteger(payload.level) || payload.level < 1 || payload.level > 100) throw new Error('Volume adjustment must be between 1 and 100 whole points.');
    request.level = payload.level;
  }
  return request;
}

function volumeReply(line, pending) {
  // The worker emits five bounded fields. The device percentage is read back
  // after every change and a successful set must match the requested level.
  const fields = line.split('\t');
  if (fields.length !== 5 || !pending?.sent) throw new Error('Missing volume receipt.');
  const [id, status, value, mute, message] = fields;
  const unavailable = status === 'unavailable' && value === '' && mute === '';
  const failed = status === 'error' || unavailable;
  if (id !== String(pending.id) || (!failed && status !== 'ok') || !message || message.length > 300) throw new Error('Invalid volume receipt.');
  const result = { source: 'system', ok: !failed, verified: !failed, message };
  // A failed readback or a lost acknowledgement can follow a real write.
  // Never offer those changes for another adjustment in recovery.
  if (failed && !unavailable && pending.request.action !== 'VOLUME_STATUS') result.dispatched = true;
  if (failed && value === '' && mute === '') return { id: pending.id, result };
  const level = Number(value);
  if (!/^\d{1,3}(?:\.\d+)?$/.test(value) || level > 100 || !/^[01]$/.test(mute)) throw new Error('Invalid output state.');
  result.volume = level;
  result.muted = mute === '1';
  const request = pending.request;
  if (!failed && (
    request.action === 'VOLUME_SET' && (Math.abs(level - request.level) > 0.5 || (request.level > 0 && result.muted)) ||
    request.action === 'VOLUME_MUTE_ON' && !result.muted ||
    request.action === 'VOLUME_MUTE_OFF' && result.muted
  )) throw new Error('Output state did not match.');
  return { id: pending.id, result };
}

const PLAYER_STATES = new Set(['Closed', 'Playing', 'Paused', 'Stopped', 'Opened', 'Changing']);

function decodeTrackField(value) {
  if (!value || value.length > 2049 || !value.startsWith(':')) throw new Error('Invalid track metadata.');
  const bytes = Buffer.from(value.slice(1), 'base64');
  if (':' + bytes.toString('base64') !== value) throw new Error('Invalid track metadata.');
  return bytes.toString('utf8');
}

function statusReply(line, pending) {
  const [id, status, titleValue, artistValue, ...extra] = line.split('\t');
  if (extra.length || !pending?.sent || id !== String(pending.id) || !PLAYER_STATES.has(status)) {
    throw new Error('Unavailable Spotify status.');
  }
  const title = decodeTrackField(titleValue), artist = decodeTrackField(artistValue);
  const state = { status, source: 'spotify' };
  if (status === 'Closed') return { id: pending.id, result: { ...state, ok: false, verified: true, reason: 'no-session', message: 'No active Spotify session.' } };
  if (!title.trim()) return { id: pending.id, result: { ...state, ok: false, verified: false, message: 'Spotify is not reporting a song right now.' } };
  return { id: pending.id, result: { ...state, ok: true, verified: true, title, artist, message: title } };
}

const PLAYBACK_ACTIONS = new Set(['PLAY', 'PAUSE', 'PLAY_PAUSE', 'NEXT', 'PREV', 'STATUS']);

function playbackLine({ id, request, windowProof, discoveryChecks }) {
  const fields = [id, request.action, request.spotifyOnly ? 'spotify' : 'media'];
  // Only a catalog response can supply these fields. First exhaust the
  // cheap session checks before loading Windows accessibility support.
  if (windowProof && !discoveryChecks) fields.push(...windowProof);
  return fields.join('\t');
}

function playbackReply(line, pending) {
  const invalid = () => { throw new Error('Unexpected Windows playback result.'); };
  if (!pending?.sent) invalid();
  const { id, request } = pending;
  const prefix = playbackLine(pending) + '\t';
  if (!line.startsWith(prefix)) invalid();
  const fields = line.slice(prefix.length).split('\t');
  const [kind, status, titleValue, artistValue] = fields;
  const { action, spotifyOnly } = request;
  const source = spotifyOnly ? 'spotify' : 'media';
  const fail = (message, dispatched = false) => ({
    id, result: { ok: false, verified: false, source, message, ...(dispatched ? { dispatched: true } : {}) }
  });
  if (fields.length === 1) {
    // The worker can explicitly hand back an untouched request only during
    // session discovery. An uncertain write must never go to a second player.
    if (kind === 'DEFER') return { id, deferred: true };
    if (kind === 'COLD' && spotifyOnly && action === 'PLAY') {
      if (pending.multipleWindows) return fail('More than one Spotify window is open. Choose a song in Spotify first.');
      if (pending.windowProof && !pending.discoveryChecks) invalid();
      return { id, deferred: true, missingSession: true };
    }
    if (kind === 'NOTREADY' && pending.windowProof && !pending.discoveryChecks) {
      return fail('Spotify is open, but I couldn’t find a playable session. Sign in or choose a song in Spotify.');
    }
    if (kind === 'NONE') {
      const message = 'No active music player is available. Open Spotify, sign in, and choose a song first.';
      return action === 'STATUS'
        ? { id, result: { ok: false, verified: true, status: 'Closed', source, reason: 'no-session', message } }
        : fail(message);
    }
    if (kind === 'CHANGED' && spotifyOnly && action === 'PLAY') return fail('Spotify playback changed while I was checking. I left it alone.');
    if (kind === 'REJECTED') return fail('The player declined that change. Check for a sign-in prompt or playback restriction.');
    if (kind === 'UNAVAILABLE') return fail('Windows could not read the player. Check that it is responding.');
    if (kind === 'UNCONFIRMED') return fail('The player did not confirm that change. Check Spotify for a sign-in prompt or playback restriction.', action !== 'STATUS');
    invalid();
  }
  if (fields.length !== 4 || !PLAYER_STATES.has(status)) invalid();
  const title = decodeTrackField(titleValue), artist = decodeTrackField(artistValue);
  const playing = status === 'Playing', paused = status === 'Paused';
  let message;
  if (action === 'STATUS') {
    if (kind !== 'STATUS') invalid();
    if (!title.trim()) return fail('The player is not reporting a song right now.');
    const name = title + (artist ? ' by ' + artist : '');
    message = playing ? 'Playing ' + name + '.' : paused ? name + ' is paused.' :
      status === 'Stopped' ? name + ' has stopped.' : name + '. The player has not confirmed playback.';
  } else {
    const skip = action === 'NEXT' || action === 'PREV';
    if (!playing && !paused || (action === 'PAUSE' && !paused) || (action === 'PLAY' && !playing)) invalid();
    if (skip && !title.trim()) invalid();
    if (spotifyOnly && playing && !title.trim()) return fail('Spotify is not reporting a playable song yet. Choose a song in Spotify, then ask me to play it.', kind === 'OK');
    if (kind === 'ALREADY' && (action === 'PLAY' || action === 'PAUSE')) {
      message = playing ? 'Music is already playing.' : 'Playback is already paused.';
    } else if (kind === 'OK') {
      if (paused) message = skip ? 'Selected ' + title + '. Playback is paused.' : 'Playback paused.';
      else message = title ? 'Playing ' + title + '.' : 'Playback resumed.';
    } else invalid();
  }
  return { id, result: { ok: true, verified: true, source, message, title, artist, status } };
}

function createMediaController({ spawnProcess = spawn, platform = process.platform, timeoutMs, idleTimeoutMs = 25000,
  volumeHost = null, statusHost = null, playbackHost = null, tryOpenSpotify = null, startupTimeoutMs } = {}) {
  if ([volumeHost, statusHost, playbackHost].filter(Boolean).length > 1) throw new Error('The media workers have separate capabilities.');
  let host = volumeHost || statusHost;
  const greeting = volumeHost ? 'OLANGA_VOLUME_V1' : playbackHost ? 'OLANGA_PLAYBACK_V2' : 'OLANGA_SPOTIFY_V1';
  let child = null;
  let pending = null;
  let sequence = 0;
  let buffer = '';
  let idleTimer = null;
  let disposed = false;
  let waitingForHost = false;
  let preparedVolume = false;
  let cancelStartup = null;
  function clearStartup() {
    cancelStartup?.();
    cancelStartup = null;
  }
  function stop(message = 'Media request cancelled.') {
    clearTimeout(idleTimer);
    clearStartup();
    const previous = child;
    child = null;
    // A transient startup fallback lasts only for that worker's lifetime.
    // A later request gets the native helper again. No in-flight write is retried.
    host = volumeHost || statusHost;
    waitingForHost = false;
    preparedVolume = false;
    buffer = '';
    if (pending) {
      const job = pending;
      pending = null;
      clearTimeout(job.timer);
      clearTimeout(job.discoveryTimer);
      job.launch?.abort();
      job.reject(new Error(message));
    }
    try { previous?.kill(); } catch { /* The child may already have exited. */ }
  }
  function writeRequest() {
    const current = pending;
    if (!current || current.sent || waitingForHost) return;
    const { id, request } = current;
    const line = !host ? JSON.stringify({ ...request, id }) : playbackHost ? playbackLine(current) : statusHost
      ? [id, 'STATUS'].join('\t') : [id, request.action, request.level ?? ''].join('\t');
    // An error after this boundary has an uncertain physical outcome. Never
    // replay it, including a relative adjustment or mute toggle.
    current.sent = true;
    try { child.stdin.write(line + '\n'); }
    catch { useFallback(); }
  }
  function useFallback() {
    // After dispatch only the read-only observer can safely retry. A worker
    // disconnect cannot tell us whether a transport or volume change ran.
    if (!host || !pending || (pending.sent && !statusHost)) return stop('Windows media control disconnected.');
    clearStartup();
    const previous = child;
    child = null;
    buffer = '';
    host = null;
    pending.sent = false;
    waitingForHost = false;
    try { previous?.kill(); } catch {}
    // Keep the original promise, cancellation handle and deadline.
    try { connect(); writeRequest(); }
    catch { stop('Windows media control could not start.'); }
  }
  // A missing session is a preflight result, never a playback receipt.
  // Keep this job's original deadline and volume slot while Windows opens
  // the verified catalog entry. A new id rejects late discovery packets.
  async function openForPlayback(job) {
    job.launch = new AbortController();
    try {
      const opened = await tryOpenSpotify(job.launch.signal);
      if (pending !== job) return;
      job.launch = null;
      if (opened === null) return useFallback();
      if (opened?.ok !== true || opened.verified !== true || opened.appId !== 'spotify') {
        return stop((opened?.ok === false && opened.message) || 'Windows did not verify the Spotify window.');
      }
      job.request.spotifyWindowVerified = true;
      job.multipleWindows = opened.windowCount > 1;
      if (opened.windowCount === 1 && validWindowIdentity(opened, { id: 'spotify' })) {
        job.windowProof = [opened.processId, opened.windowHandle];
      }
      // A freshly created Spotify window can appear just before Windows
      // publishes its media session. An existing window gets no added wait.
      if (opened.status === 'opened' && opened.alreadyOpen === false && opened.dispatched === true) {
        job.discoveryChecks = 2;
      }
      job.id = ++sequence;
      writeRequest();
    } catch {
      if (pending === job) stop('Windows could not confirm that Spotify opened.');
    }
  }
  function connect() {
    if (child) return;
    const helper = path.join(__dirname, 'media-helper.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const executable = host || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = host ? [] : ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper];
    waitingForHost = !!host;
    const worker = spawnProcess(executable, args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    child = worker;
    if (waitingForHost) {
      cancelStartup = watchWorkerStartup(() => {
        if (child === worker && waitingForHost) useFallback();
      }, startupTimeoutMs);
    }
    worker.stdout.setEncoding('utf8');
    worker.stdout.on('data', chunk => {
      if (child !== worker) return;
      buffer += chunk;
      if (buffer.length > 64000) return stop('Invalid media helper response.');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        if (waitingForHost) {
          if (line !== greeting) return useFallback();
          clearStartup();
          waitingForHost = false;
          writeRequest();
          if (child !== worker) return;
          continue;
        }
        let result;
        try {
          if (!host) result = JSON.parse(line);
          else if (playbackHost) result = playbackReply(line, pending);
          else result = statusHost ? statusReply(line, pending) : volumeReply(line, pending);
        } catch {
          if (host && statusHost) return useFallback();
          return stop('Windows returned an invalid media result. The requested change could not be verified.');
        }
        if (!result || typeof result !== 'object' || Array.isArray(result) || !pending || result.id !== pending.id) return stop('Unexpected media helper response.');
        if (host && playbackHost && result.deferred) {
          if (buffer.trim()) return stop('Unexpected media helper response.');
          pending.sent = false;
          if (result.missingSession && tryOpenSpotify && !pending.request.spotifyWindowVerified) {
            void openForPlayback(pending);
            return;
          }
          if (result.missingSession && pending.discoveryChecks > 0) {
            // COLD explicitly means no transport write took place. Only this
            // preflight may run again, under the same deadline and cancel
            // handle. Each probe has a new id so stale answers cannot match.
            const job = pending;
            const delay = job.discoveryChecks-- === 2 ? 80 : 160;
            job.discoveryTimer = setTimeout(() => {
              if (pending !== job) return;
              job.id = ++sequence;
              writeRequest();
            }, delay);
            return;
          }
          return useFallback();
        }
        const current = pending;
        pending = null;
        clearTimeout(current.timer);
        if (idleTimeoutMs > 0) {
          idleTimer = setTimeout(() => { if (child === worker && !pending) stop(); }, idleTimeoutMs);
          idleTimer.unref?.();
        }
        const receipt = result.result;
        if (!receipt || typeof receipt !== 'object' || typeof receipt.ok !== 'boolean' || typeof receipt.message !== 'string') {
          current.reject(new Error('Invalid media helper result.'));
        } else if (receipt.ok && receipt.verified !== true) {
          const dispatched = !['STATUS', 'VOLUME_STATUS'].includes(current.request.action);
          current.resolve({ ...receipt, dispatched, ok: false, verified: false, message: 'Windows did not verify that media change. Please check the player or volume.' });
        } else {
          current.resolve(receipt);
        }
      }
    });
    worker.stderr.resume();
    const disconnected = () => {
      if (child !== worker) return;
      if (waitingForHost || (host && statusHost)) useFallback();
      else stop('Windows media control disconnected.');
    };
    worker.on('error', disconnected);
    worker.on('exit', disconnected);
    worker.on('close', disconnected);
    worker.stdin.on('error', disconnected);
    worker.stdout.on('error', disconnected);
    worker.stderr.on('error', disconnected);
    worker.stdout.on('end', disconnected);
  }
  return {
    // Preparing this worker only starts its input loop. It does not open
    // an endpoint or receive a level until a verified launch is followed by
    // a separate volume request. Never prepare a PowerShell process.
    prepareVolume() {
      if (disposed || !volumeHost || child || pending || platform !== 'win32') return;
      try { connect(); } catch { stop(); return; }
      const worker = child;
      preparedVolume = true;
      const discard = () => {
        if (child === worker && preparedVolume && !pending) stop();
      };
      idleTimer = setTimeout(discard, 10000);
      idleTimer.unref?.();
      return discard;
    },
    async execute(payload) {
      if (disposed) throw new Error('Media control is unavailable because Olanga is closing.');
      const request = normalizeMediaRequest(payload);
      if (volumeHost && !request.action.startsWith('VOLUME_')) throw new Error('Only system volume requests can use this worker.');
      if (statusHost && (request.action !== 'STATUS' || !request.spotifyOnly || request.term)) throw new Error('Only Spotify status can use this worker.');
      if (platform !== 'win32') return { ok: false, message: 'Media control currently requires Windows.' };
      if (pending) throw new Error('A media request is still running.');
      clearTimeout(idleTimer);
      preparedVolume = false;
      if (playbackHost) {
        const supported = PLAYBACK_ACTIONS.has(request.action) && !request.term;
        // Keep a warm fallback for searches or a recently launched player.
        // Never keep two transport processes alive just to switch protocols.
        if (child && host && !supported) stop();
        if (!child) host = supported ? playbackHost : null;
      }
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        // Spotify may need to launch and publish a media session before an
        // explicit resume can be verified. Other media actions keep their
        // existing deadline; a caller-supplied deadline still wins.
        const budget = timeoutMs ?? (request.action === 'PLAY' && request.spotifyOnly ? 35000 : 22000);
        const timer = setTimeout(() => stop('Windows media control took too long to respond. The requested change could not be verified.'), budget);
        pending = { id, timer, resolve, reject, request, sent: false };
        try { connect(); writeRequest(); }
        catch { useFallback(); }
      });
    },
    cancel: () => { if (pending || preparedVolume) stop(); },
    dispose: () => { disposed = true; stop(); }
  };
}

// A slow Spotify launch can spend seconds waiting for the Windows media
// session. Only an absolute volume target can run independently. Keep the
// ordinary single-worker path for quick responses and all other requests.
function createMediaActions(options = {}) {
  // Neither controller starts a process until its first request. Release
  // their workers after a burst instead of retaining Windows audio handles
  // for the remainder of the app session.
  const { volumeHost, playbackHost, tryOpenSpotify, ...shared } = options;
  const player = createMediaController({ ...shared, playbackHost, tryOpenSpotify });
  const volume = createMediaController({ idleTimeoutMs: 10000, ...shared, volumeHost });
  let active = null;
  let volumeRequest = null;
  let disposed = false;
  return {
    async execute(payload, { prepareVolume = false } = {}) {
      if (disposed) throw new Error('Media control is unavailable because Olanga is closing.');
      const request = normalizeMediaRequest(payload);
      if (volumeRequest) throw new Error('A volume request is still running.');
      if (request.action === 'VOLUME_SET' && active?.allowVolume) {
        const result = volumeRequest = volume.execute(request);
        try { return await result; }
        finally { if (volumeRequest === result) volumeRequest = null; }
      }
      if (active) throw new Error('A media request is still running.');
      const current = active = {
        allowVolume: request.spotifyOnly && ['PLAY', 'LIKED', 'SONG', 'ALBUM', 'PLAYLIST', 'ARTIST', 'LIBRARY'].includes(request.action)
      };
      const worker = volumeHost && request.action.startsWith('VOLUME_') ? volume : player;
      try {
        if (request.action === 'OPEN' && !request.term && tryOpenSpotify) {
          // Reuse the catalog worker without freeing the media slot. A
          // Store-only install may need the original Spotify URI adapter.
          current.launch = new AbortController();
          const onDispatch = volumeHost && prepareVolume === true ? () => {
            // Skip fast opens. The helper only completes its handshake while
            // the app catalog waits for the real window. No target is sent.
            if (disposed || active !== current || current.preparation) return;
            current.preparation = setTimeout(() => {
              if (active === current && !disposed) current.discard = volume.prepareVolume();
            }, 80);
            current.preparation.unref?.();
          } : undefined;
          const opened = await tryOpenSpotify(current.launch.signal, onDispatch);
          if (disposed || active !== current) throw new Error('Media request cancelled.');
          if (opened !== null) {
            const valid = opened?.ok === false ||
              (opened?.ok === true && opened.verified === true && opened.appId === 'spotify');
            if (!valid || typeof opened.message !== 'string' || !opened.message.trim()) {
              return { ok: false, verified: false, dispatched: true, source: 'spotify',
                message: 'Windows did not confirm that Spotify opened. Check its window before trying again.' };
            }
            if (opened.ok) current.discard = null;
            return { ...opened, source: 'spotify' };
          }
        }
        return await worker.execute(request);
      } finally {
        clearTimeout(current.preparation);
        current.discard?.();
        if (active === current) active = null;
      }
    },
    cancel() {
      active?.launch?.abort();
      active = null;
      volumeRequest = null;
      player.cancel();
      volume.cancel();
    },
    dispose() {
      disposed = true;
      active?.launch?.abort();
      player.dispose();
      volume.dispose();
    }
  };
}

module.exports = { createMediaController, createMediaActions, normalizeMediaRequest };
