const path = require('node:path');
const { spawn } = require('node:child_process');
const { watchWorkerStartup } = require('./helper-startup');
const { APP_CATALOG, normalizeAppName, findApp, safeSearchName } = require('../shared/app-catalog');

function createAppController({ spawnProcess = spawn, platform = process.platform, timeoutMs = 18000, idleTimeoutMs = 8000, startupTimeoutMs = 12000, catalog = APP_CATALOG,
  appHost = null, handshakeMs } = {}) {
  // User-provided app names can never become host paths, arguments or a
  // replacement catalog. Custom test adapters stay on the script transport.
  const protocol = appHost && catalog === APP_CATALOG
    ? 'OLANGA_APPS_V1 ' + require('node:crypto').createHash('sha256').update(JSON.stringify(APP_CATALOG)).digest('hex') : null;
  const pending = new Map();
  let sequence = 0;
  let disposed = false;

  function failed(message, status, extra = {}) { return { ok: false, verified: false, status, message, ...extra }; }
  // Keep at most one idle helper for short bursts of open/arrange actions.
  // Each job still performs a fresh path and window identity check. Discovery
  // and the Search fallback use private, single-use processes.
  let idle = null;
  function retire(session) {
    if (!session || session.closed) return;
    session.closed = true;
    clearTimeout(session.timer);
    if (idle === session) idle = null;
    try { session.worker.kill(); } catch { /* The process may already have exited. */ }
  }
  function acquire(reusable, native) {
    if (reusable && idle && idle.native === native) {
      const session = idle;
      idle = null;
      clearTimeout(session.timer);
      const child = session.worker;
      if (!child.killed && child.exitCode == null && !child.stdin.destroyed && !child.stdout.destroyed) return session;
      retire(session);
    }
    const executable = native ? appHost : path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const helper = path.join(__dirname, 'app-helper.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const args = native ? [] : ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper];
    if (reusable && !native) args.push('-KeepAlive');
    const worker = spawnProcess(executable, args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const session = { worker, native, ready: !native };
    const stop = (status, message) => {
      if (session.closed) return;
      if (session.fail) session.fail(status, message);
      else retire(session);
    };
    const disconnect = () => stop('helper-error', 'Windows app control disconnected.');
    worker.on('error', () => stop('helper-error', 'Windows app control could not start.'));
    worker.on('close', () => stop('helper-exited', 'Windows app control stopped without confirming the request.'));
    worker.stdin.on('error', disconnect);
    worker.stdout.on('error', disconnect);
    worker.stdout.on('end', disconnect);
    worker.stderr.on('error', disconnect);
    worker.stderr.resume();
    worker.stdout.setEncoding('utf8');
    worker.stdout.on('data', chunk => {
      if (session.receive) session.receive(chunk);
      else if (chunk.trim()) retire(session);
    });
    return session;
  }
  function release(session, reusable) {
    if (!session || session.closed) return;
    session.fail = session.receive = null;
    if (!reusable || disposed || idle) { retire(session); return; }
    idle = session;
    session.timer = setTimeout(() => { if (idle === session) retire(session); }, idleTimeoutMs);
    session.timer.unref?.();
  }

  function execute(request, { cancellable = true, nativeOnly = false, signal, onDispatch } = {}) {
    if (disposed) return Promise.resolve(failed('App control is unavailable because Olanga is closing.', 'unavailable'));
    if (platform !== 'win32') return Promise.resolve(failed('App control currently requires Windows.', 'unsupported-platform'));
    if (signal?.aborted) return Promise.resolve(failed('App action cancelled.', 'cancelled', { dispatched: false }));
    if (nativeOnly && (!protocol || !request.app)) return Promise.resolve(null);
    return new Promise(resolve => {
      const id = ++sequence;
      const reusable = !!request.app && idleTimeoutMs > 0;
      let session, timer, settled = false, buffer = '', dispatched = false;
      let cancelStartup, sent = false;
      const possiblyDispatched = () => dispatched || !!(sent && session?.native);
      const finish = (result, valid = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cancelStartup?.();
        pending.delete(id);
        signal?.removeEventListener('abort', cancel);
        // A package-only handoff may use a private script worker. Do not
        // keep it around in place of the native worker for the next burst.
        const canReuse = reusable && valid && result.ok && result.verified === true && (!protocol || session?.native);
        release(session, canReuse);
        resolve(result);
      };
      const abort = status => {
        const changed = possiblyDispatched();
        const message = changed ? 'App action cancelled. The app may already have opened or moved.' : 'App action cancelled.';
        finish(failed(status === 'cancelled' ? message : 'The app did not confirm the request before the deadline.', status, { dispatched: changed }));
      };
      const cancel = () => abort('cancelled');
      signal?.addEventListener('abort', cancel, { once: true });
      pending.set(id, { abort, cancellable });
      timer = setTimeout(() => abort('timeout'), timeoutMs);
      // The same id, timer and cancellation handle span the fallback. Never
      // try the script after a lost native receipt, even without an event.
      function retryWithScript() {
        if (settled) return;
        cancelStartup?.();
        retire(session);
        session = null;
        buffer = '';
        sent = false;
        if (nativeOnly) return finish(null);
        start(false);
      }
      function start(native) {
        try { session = acquire(reusable, native); }
        catch {
          if (native) return retryWithScript();
          return finish(failed('Windows app control could not start.', 'helper-error', { dispatched }));
        }
        const connected = session;
        connected.fail = (status, message) => {
          if (settled || session !== connected) return;
          if (native && !sent) return retryWithScript();
          finish(failed(message, status, { dispatched: possiblyDispatched() }));
        };
        const send = () => {
          if (sent || settled || session !== connected) return;
          const wait = Math.min(12000, Math.max(100, Math.round(startupTimeoutMs)));
          const input = native
            ? [id, request.operation, request.app.id, request.layout || '-', request.expectedWindow?.processId || 0,
              request.expectedWindow?.windowHandle || '0', wait].join('\t')
            : JSON.stringify({ ...request, id, startupTimeoutMs: wait });
          sent = true;
          try {
            if (reusable) connected.worker.stdin.write(input + '\n');
            else connected.worker.stdin.end(input + '\n');
          } catch { connected.fail('helper-error', 'Windows app control disconnected.'); }
        };
        session.receive = chunk => {
          if (settled || session !== connected) return;
          buffer += chunk;
          if (buffer.length > 256000 && !sent) return retryWithScript();
          if (buffer.length > 256000) return finish(failed('The app helper returned an invalid response.', 'invalid-result', { dispatched: possiblyDispatched() }));
          let newline;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            if (!connected.ready) {
              if (line !== protocol || buffer.trim()) return retryWithScript();
              cancelStartup?.();
              connected.ready = true;
              send();
              return;
            }
            let envelope;
            try { envelope = JSON.parse(line); } catch { return finish(failed('The Windows app helper could not initialize.', 'invalid-result', { dispatched: possiblyDispatched() })); }
            if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.id !== id) return finish(failed('The app helper returned an unexpected response.', 'invalid-result', { dispatched: possiblyDispatched() }));
            if (envelope.event === 'dispatched' && !dispatched && !envelope.result) {
              dispatched = true;
              // Preparation can fail independently of the requested app launch.
              if (native && onDispatch) { try { onDispatch(); } catch {} }
              continue;
            }
            if (native && envelope.event === 'handoff' && !dispatched && !buffer.trim() && Object.keys(envelope).length === 2) return retryWithScript();
            if (envelope.event !== undefined) return finish(failed('Unexpected app event.', 'invalid-result', { dispatched: possiblyDispatched() }));
            const result = envelope.result;
            if (!result || typeof result.ok !== 'boolean' || typeof result.message !== 'string') return finish(failed('The app helper did not return a valid receipt.', 'invalid-result', { dispatched: possiblyDispatched() }));
            if (request.operation === 'discover') {
              if (!result.ok || !Array.isArray(result.apps)) return finish(failed(result.message, 'discovery-failed'));
              if (result.apps.length !== catalog.length || result.apps.some(app => !app || typeof app !== 'object' || Array.isArray(app) || typeof app.id !== 'string' || typeof app.installed !== 'boolean' || typeof app.available !== 'boolean' || !Number.isInteger(app.windowCount) || app.windowCount < 0 || !['running', 'installed', 'missing', 'ambiguous'].includes(app.status))) return finish(failed('The app capability report was invalid.', 'invalid-result'));
              const byId = new Map(result.apps.map(app => [app.id, app]));
              if (byId.size !== catalog.length || catalog.some(app => !byId.has(app.id))) return finish(failed('The app capability report was incomplete.', 'invalid-result'));
              return finish({ ok: true, platform, message: 'App capabilities checked.', apps: catalog.map(app => {
                const found = byId.get(app.id);
                return { id: app.id, name: app.name, aliases: [...app.aliases], installed: found.installed === true, available: found.available === true, status: found.status, reason: found.reason || '', operations: ['open', 'arrange'], verification: app.id === 'spotify' ? 'spotify-window' : 'window-and-process', windowCount: Number.isInteger(found.windowCount) ? found.windowCount : 0 };
              }), fallback: { operation: 'open', verification: 'unverified', method: 'windows-search' } });
            }
            if (native && result.ok && request.operation === 'open' &&
                (!['opened', 'already-open'].includes(result.status) || (result.status === 'opened' && !dispatched))) {
              return finish(failed('Windows did not verify the app launch.', 'unverified', { dispatched: true }));
            }
            if (result.ok && request.app && (result.verified !== true || result.appId !== request.app.id || !validWindowIdentity(result, request.app) || !Number.isInteger(result.windowCount) || result.windowCount < 1)) return finish(failed('Windows did not verify the expected app window.', 'unverified', { dispatched: possiblyDispatched() }));
            const expected = request.expectedWindow;
            if (result.ok && expected && (result.processId !== expected.processId || result.windowHandle !== expected.windowHandle)) {
              return finish(failed('Windows returned a different window. Check its position before trying again.', 'window-changed', { dispatched: true }));
            }
            if (result.ok && request.operation === 'arrange' && (result.windowCount !== 1 || result.status !== 'arranged' || result.layout !== request.layout || !result.bounds || !['left', 'top', 'right', 'bottom'].every(key => Number.isSafeInteger(result.bounds[key])) || result.bounds.right <= result.bounds.left || result.bounds.bottom <= result.bounds.top)) return finish(failed('Windows did not verify the requested window layout.', 'unverified', { dispatched: possiblyDispatched() }));
            if (result.ok && !request.app && result.verified !== false) return finish(failed('Windows Search cannot verify an unknown app.', 'invalid-result', { dispatched: possiblyDispatched() }));
            if (buffer.trim()) return finish(failed('The app helper returned extra data.', 'invalid-result', { dispatched: possiblyDispatched() }));
            return finish({ ...result, dispatched: dispatched || result.dispatched === true }, true);
          }
        };
        if (connected.ready) send();
        else {
          cancelStartup = watchWorkerStartup(() => {
            if (session === connected && !sent) retryWithScript();
          }, handshakeMs);
        }
      }
      start(!!protocol && !!request.app);
    });
  }

  return {
    // A caller with its own adapter may handle only an untouched request.
    // A missing reply after dispatch always returns a failure receipt.
    tryOpenNative(appName, signal, onDispatch) {
      return execute({ operation: 'open', app: findApp(appName, catalog) }, { nativeOnly: true, signal, onDispatch });
    },
    async open(appName) {
      let name, app;
      try { name = normalizeAppName(appName); app = findApp(name, catalog); if (!app) name = safeSearchName(name); } catch (error) { return failed(error.message, 'invalid-app'); }
      return execute(app ? { operation: 'open', app } : { operation: 'search', name });
    },
    async arrange(payload) {
      if (!payload || !['left', 'right', 'maximize'].includes(payload.layout)) return failed('Choose a supported layout: left, right, or maximize.', 'unsupported-layout');
      let app;
      try { app = findApp(payload.appName, catalog); } catch (error) { return failed(error.message, 'invalid-app'); }
      if (!app) return failed('Window arrangement is available only for apps with a known adapter.', 'unsupported-app');
      const request = { operation: 'arrange', app, layout: payload.layout };
      if (Object.hasOwn(payload, 'expectedWindow')) {
        const target = payload.expectedWindow;
        if (!validWindowIdentity(target, app)) return failed('I could not identify the original window. Name the app again.', 'invalid-window');
        request.expectedWindow = { appId: app.id, processId: target.processId, windowHandle: target.windowHandle };
      }
      return execute(request);
    },
    listCapabilities: () => execute({ operation: 'discover', apps: catalog }, { cancellable: false }),
    cancel: () => { for (const item of [...pending.values()]) if (item.cancellable) item.abort('cancelled'); },
    dispose: () => { disposed = true; retire(idle); for (const item of [...pending.values()]) item.abort('cancelled'); },
  };
}


function validWindowIdentity(target, app) {
  return !!target && target.appId === app.id && Number.isInteger(target.processId) &&
    target.processId > 0 && target.processId <= 0x7fffffff &&
    typeof target.windowHandle === 'string' && /^[1-9]\d{0,18}$/.test(target.windowHandle) &&
    BigInt(target.windowHandle) <= 0x7fffffffffffffffn;
}
module.exports = { createAppController, validWindowIdentity };
