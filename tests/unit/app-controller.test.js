const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { APP_CATALOG, findApp } = require('../../shared/app-catalog');
const { createAppController } = require('../../desktop/app-controller');

function fixture(options = {}) {
  const workers = [];
  const controller = createAppController({ platform: 'win32', ...options, spawnProcess(executable, args, spawnOptions) {
    assert.equal(spawnOptions.shell, false);
    assert.equal(spawnOptions.windowsHide, true);
    assert.ok(args.includes('-File'));
    assert.ok(!args.includes('-Command'));
    const worker = new EventEmitter();
    worker.stdout = new PassThrough(); worker.stderr = new PassThrough(); worker.stdin = new PassThrough();
    worker.stdin.on('data', bytes => { worker.request = JSON.parse(bytes); });
    worker.kill = () => { worker.killed = true; };
    worker.reply = result => worker.stdout.write(JSON.stringify({ id: worker.request.id, result }) + '\n');
    worker.dispatched = () => worker.stdout.write(JSON.stringify({ id: worker.request.id, event: 'dispatched' }) + '\n');
    workers.push(worker);
    return worker;
  } });
  return { controller, workers };
}

function verified(appId = 'chrome', extra = {}) {
  return { ok: true, verified: true, appId, status: 'opened', message: 'The app is open.', processId: 123, windowHandle: '456', windowCount: 1, ...extra };
}

test('every current app fast intent has a known adapter and aliases share identity', () => {
  for (const name of ['spotify', 'discord', 'chrome', 'google chrome', 'edge', 'microsoft edge', 'firefox', 'notepad', 'calculator', 'word', 'excel', 'powerpoint', 'outlook', 'teams', 'slack', 'vs code', 'visual studio code', 'file explorer']) assert.ok(findApp(name), name);
  assert.equal(findApp(' Google   Chrome ').id, 'chrome');
  assert.equal(new Set(APP_CATALOG.map(app => app.id)).size, APP_CATALOG.length);
});

test('known names select static targets and successful launch requires window identity', async () => {
  const { controller, workers } = fixture({ idleTimeoutMs: 0 });
  const opening = controller.open('Google Chrome');
  assert.equal(workers[0].request.operation, 'open');
  assert.equal(workers[0].request.app.id, 'chrome');
  assert.equal(workers[0].request.name, undefined);
  workers[0].dispatched();
  workers[0].reply(verified());
  assert.deepEqual(await opening, { ...verified(), dispatched: true });
  assert.equal(workers[0].killed, true);
  for (const bad of [
    verified('edge'), verified('chrome', { verified: false }),
    verified('chrome', { processId: 0 }), verified('chrome', { windowHandle: '0' }),
    verified('chrome', { windowCount: 0 }),
  ]) {
    const pending = controller.open('Chrome');
    workers.at(-1).reply(bad);
    assert.equal((await pending).ok, false);
  }
  controller.dispose();
});

test('one warm helper confirms four distinct layout steps without sharing request state or listeners', async () => {
  const { controller, workers } = fixture();
  const bounds = { left: 0, top: 0, right: 500, bottom: 800 };
  for (const [name, layout, appId] of [['Chrome', 'left', 'chrome'], ['Notepad', 'right', 'notepad']]) {
    const open = controller.open(name);
    assert.equal(workers.length, 1);
    const worker = workers[0];
    const openId = worker.request.id;
    worker.dispatched();
    worker.reply(verified(appId));
    assert.equal((await open).dispatched, true);
    const move = controller.arrange({ appName: name, layout });
    assert.equal(workers.length, 1);
    assert.ok(worker.request.id > openId);
    assert.equal(worker.request.app.id, appId);
    assert.equal(worker.request.layout, layout);
    worker.reply(verified(appId, { status: 'arranged', layout, bounds }));
    const result = await move;
    assert.equal(result.ok, true);
    assert.equal(result.dispatched, false);
    assert.equal(worker.stdout.listenerCount('data'), 1);
    assert.equal(worker.listenerCount('close'), 1);
    assert.equal(worker.killed, undefined);
  }
  controller.dispose();
  assert.equal(workers[0].killed, true);
});

test('a stale receipt, cancellation, stream failure and idle exit retire only the associated app worker', async () => {
  const { controller, workers } = fixture();
  const first = controller.open('Chrome');
  const id = workers[0].request.id;
  workers[0].reply(verified());
  await first;
  const second = controller.open('Notepad');
  workers[0].stdout.write(JSON.stringify({ id, result: verified() }) + '\n');
  assert.equal((await second).status, 'invalid-result');
  assert.equal(workers[0].killed, true);
  const third = controller.open('Chrome');
  workers[1].reply(verified());
  await third;
  workers[1].emit('close', 0);
  const next = controller.open('Chrome');
  workers[2].reply(verified());
  await next;
  const cancel = controller.arrange({ appName: 'Chrome', layout: 'left' });
  workers[2].dispatched();
  controller.cancel();
  const cancelled = await cancel;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.dispatched, true);
  const replacement = controller.open('Chrome');
  workers[2].emit('close', 0);
  workers[2].stdout.write('not a reply\n');
  assert.equal(workers[3].killed, undefined);
  workers[3].stdout.emit('error', Error('broken pipe'));
  assert.equal((await replacement).status, 'helper-error');
  assert.equal(workers[3].killed, true);
  controller.dispose();
});

test('only one idle app worker survives concurrent jobs and its expiry never kills an active request', async () => {
  const { controller, workers } = fixture({ idleTimeoutMs: 15 });
  const one = controller.open('Chrome'), two = controller.open('Notepad');
  assert.equal(workers.length, 2);
  workers[0].reply(verified());
  workers[1].reply(verified('notepad'));
  await Promise.all([one, two]);
  assert.equal(workers[0].killed, undefined);
  assert.equal(workers[1].killed, true);
  const three = controller.open('Chrome');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(workers[0].killed, undefined);
  workers[0].reply(verified());
  await three;
  const search = controller.open('Example Editor');
  assert.equal(workers.length, 3);
  assert.equal(workers[2].request.operation, 'search');
  workers[2].reply({ ok: true, verified: false, message: 'Sent.' });
  await search;
  assert.equal(workers[2].killed, true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(workers[0].killed, true);
  controller.dispose();
});

test('Windows app helper accepts multiple independent read-only empty catalog checks without inspecting any windows', { skip: process.platform !== 'win32' }, () => {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const helper = path.resolve(__dirname, '../../desktop/app-helper.ps1');
  const input = [21, 22, 23, 24].map(id => JSON.stringify({ id, operation: 'discover', apps: [] })).join('\n') + '\n';
  const output = execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-KeepAlive'], { input, encoding: 'utf8', timeout: 60000, windowsHide: true });
  const receipts = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(receipts.map(item => item.id), [21, 22, 23, 24]);
  for (const receipt of receipts) { assert.equal(receipt.result.ok, true); assert.deepEqual(receipt.result.apps, []); }
});

test('missing known app is an honest failure and never falls back to Search', async () => {
  const { controller, workers } = fixture();
  const pending = controller.open('Word');
  const missing = { ok: false, verified: false, status: 'missing-app', message: 'Word is not installed.' };
  workers[0].reply(missing);
  assert.deepEqual(await pending, { ...missing, dispatched: false });
  assert.equal(workers.length, 1);
  assert.equal(workers[0].request.operation, 'open');
});

test('unknown app names retain an explicitly unverified data-only Search fallback', async () => {
  const { controller, workers } = fixture();
  const pending = controller.open("Example App's Editor");
  assert.equal(workers[0].request.operation, 'search');
  assert.equal(workers[0].request.name, "Example App's Editor");
  workers[0].reply({ ok: true, verified: false, status: 'dispatched', dispatched: true, message: 'Requested through Windows Search; not verified.' });
  assert.equal((await pending).verified, false);
  for (const name of ['powershell -Command calc', 'cmd /c calc', 'cmd calc', 'Chrome --incognito', 'C:\\Windows\\notepad.exe', 'https://example.com', 'App; calc', 'App\nCalculator', '[OPEN_APP: Chrome]']) assert.equal((await controller.open(name)).status, 'invalid-app', name);
  assert.equal(workers.length, 1);
});

test('cancellation fences delayed receipts and preserves possible-dispatch evidence', async () => {
  const { controller, workers } = fixture();
  const old = controller.open('Chrome');
  workers[0].dispatched();
  controller.cancel();
  assert.equal((await old).status, 'cancelled');
  assert.equal((await old).dispatched, true);
  assert.match((await old).message, /may already/);
  const current = controller.open('Chrome');
  workers[0].reply(verified());
  workers[0].emit('close', 0);
  assert.equal(workers[1].killed, undefined);
  workers[1].reply(verified('chrome', { alreadyOpen: true, status: 'already-open', windowCount: 2, focused: false }));
  assert.equal((await current).windowCount, 2);
});

test('timeout and helper startup failure always settle with a failure receipt', async () => {
  const { controller, workers } = fixture({ timeoutMs: 10 });
  const result = await controller.open('Chrome');
  assert.equal(result.status, 'timeout');
  assert.equal(workers[0].killed, true);
  const unavailable = createAppController({ platform: 'win32', spawnProcess() { throw new Error('Unavailable'); } });
  assert.equal((await unavailable.open('Chrome')).status, 'helper-error');
});

test('malformed app envelopes and capability rows settle without event-handler exceptions', async () => {
  for (const envelope of [null, [], 1, 'unexpected']) {
    const { controller, workers } = fixture();
    const pending = controller.open('Chrome');
    assert.doesNotThrow(() => workers[0].stdout.write(JSON.stringify(envelope) + '\n'));
    assert.equal((await pending).status, 'invalid-result');
    controller.dispose();
  }
  const apps = APP_CATALOG.map(app => ({ id: app.id, installed: false, available: false, status: 'missing', windowCount: 0 }));
  for (const rows of [[null], apps.map((app, index) => index ? app : null), apps.map((app, index) => index ? app : { ...app, windowCount: -1 }), apps.map((app, index) => index ? app : { ...app, installed: 'yes' }), apps.map((app, index) => index ? app : { ...app, id: apps[1].id })]) {
    const { controller, workers } = fixture();
    const pending = controller.listCapabilities();
    assert.doesNotThrow(() => workers[0].reply({ ok: true, message: 'Checked.', apps: rows }));
    assert.equal((await pending).status, 'invalid-result');
    controller.dispose();
  }
});

test('helper termination errors cannot leave app cancellation unsettled', async () => {
  const { controller, workers } = fixture();
  const pending = controller.open('Chrome');
  workers[0].kill = () => { throw new Error('already exited'); };
  assert.doesNotThrow(() => controller.cancel());
  assert.equal((await pending).status, 'cancelled');
});

test('arrangement accepts only static layouts and known adapters', async () => {
  const { controller, workers } = fixture();
  for (const payload of [{ appName: 'Chrome', layout: '1,2,3,4' }, { appName: 'Chrome', layout: 'left; calc' }, { appName: 'Unknown', layout: 'left' }]) assert.equal((await controller.arrange(payload)).ok, false);
  assert.equal(workers.length, 0);
  const pending = controller.arrange({ appName: 'Google Chrome', layout: 'left', x: 999, script: 'ignored' });
  assert.equal(workers[0].request.operation, 'arrange');
  assert.equal(workers[0].request.layout, 'left');
  assert.equal(workers[0].request.x, undefined);
  assert.equal(workers[0].request.script, undefined);
  workers[0].reply({ ok: false, verified: false, status: 'ambiguous-window', message: 'Multiple windows are open.' });
  assert.equal((await pending).status, 'ambiguous-window');
  const incorrect = controller.arrange({ appName: 'Chrome', layout: 'left' });
  workers[1].reply(verified('chrome', { status: 'arranged', layout: 'right', bounds: { left: 0, top: 0, right: 500, bottom: 800 } }));
  assert.equal((await incorrect).ok, false);
});

test('follow-up layout checks the adapter, process and window both before dispatch and on readback', async () => {
  const { controller, workers } = fixture({ idleTimeoutMs: 0 });
  const expectedWindow = { appId: 'chrome', processId: 123, windowHandle: '456' };
  const request = { appName: 'Google Chrome', layout: 'left' };
  for (const bad of [null, {}, [], { ...expectedWindow, appId: 'edge' }, { ...expectedWindow, processId: -1 },
    { ...expectedWindow, processId: 1.2 }, { ...expectedWindow, windowHandle: 456 }, { ...expectedWindow, windowHandle: '456,123' }]) {
    const result = await controller.arrange({ ...request, expectedWindow: bad });
    assert.equal(result.status, 'invalid-window');
  }
  assert.equal(workers.length, 0);
  for (const changed of [{ processId: 987 }, { windowHandle: '987' }, null]) {
    const promise = controller.arrange({ ...request, expectedWindow: { ...expectedWindow, title: 'Private' } });
    const worker = workers.at(-1);
    assert.deepEqual(worker.request.expectedWindow, expectedWindow);
    worker.reply(verified('chrome', { status: 'arranged', layout: 'left', bounds: { left: 0, top: 0, right: 500, bottom: 800 }, ...changed }));
    const result = await promise;
    assert.equal(result.ok, !changed);
    if (changed) {
      assert.equal(result.status, 'window-changed');
      assert.equal(result.dispatched, true);
    }
  }
  controller.dispose();
});

test('discovery is read-only, distinguishes unavailable apps, and survives turn cancellation', async () => {
  const { controller, workers } = fixture();
  const pending = controller.listCapabilities();
  assert.equal(workers[0].request.operation, 'discover');
  controller.cancel();
  assert.equal(workers[0].killed, undefined);
  workers[0].reply({ ok: true, message: 'Checked.', apps: APP_CATALOG.map((app, index) => ({ id: app.id, installed: index === 0, available: index === 0, status: index === 0 ? 'installed' : 'missing', windowCount: 0 })) });
  const result = await pending;
  assert.equal(result.apps.length, APP_CATALOG.length);
  assert.equal(result.apps[0].installed, true);
  assert.equal(result.apps[1].available, false);
  assert.deepEqual(result.apps[1].operations, ['open', 'arrange']);
  assert.equal(result.fallback.verification, 'unverified');
});

test('Windows app helper and its native interop compile without issuing an action', { skip: process.platform !== 'win32' }, () => {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = execFileSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve(__dirname, '../../desktop/app-helper.ps1')], { input: '', encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(output.trim(), '');
});

test('native arrangement and focus honor changing windows and the foreground app', { skip: process.platform !== 'win32' }, () => {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const helper = path.resolve(__dirname, '../../desktop/app-helper.ps1').replace(/'/g, "''");
  // Execute the production PowerShell orchestration with fake native methods;
  // no actual window, pointer, foreground focus or process is touched.
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
public static class OlangaAppNative {
  public class Rect { public int Left=0, Top=0, Right=1000, Bottom=800; }
  public static bool Restored; public static int Moves;
  public static int Foreground = 100;
  public static int FocusCalls = 0;
  public static IntPtr GetForegroundWindow() { return new IntPtr(Foreground); }
  public static bool Focus(long handle) { FocusCalls++; return true; }
  public static Rect WorkArea(long handle) { return new Rect(); }
  public static bool ShowWindowAsync(IntPtr handle,int command) { Restored=true; return true; }
  public static bool SetWindowPos(IntPtr handle,IntPtr after,int x,int y,int width,int height,uint flags) { Moves++; return true; }
  public static Rect Bounds(long handle) { return new Rect { Right=500 }; }
  public static bool IsZoomed(IntPtr handle) { return false; }
}
'@
$tokens=$null; $errors=$null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${helper}',[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw 'App helper did not parse' }
foreach ($definition in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in @('Invoke-KnownApp','Test-SameAppWindow','New-AppFailure') },$true)) { Invoke-Expression $definition.Extent.Text }
function Resolve-AppTarget($App) { return @{ kind='executable'; path='fixture.exe' } }
function Send-Dispatched($Request) { $script:dispatched++ }
function Start-Sleep { param($Milliseconds) }
function Get-AppWindows($App,$Target) {
  $script:reads++
  if ($script:scenario -eq 'open-other-app') { [OlangaAppNative]::Foreground=200 }
  if ($script:scenario -eq 'open-replaced' -and $script:reads -gt 1) { return @(@{ Handle=999; ProcessId=123 }) }
  if ($script:scenario -eq 'open-ambiguous') { return @(@{ Handle=100; ProcessId=123 },@{ Handle=101; ProcessId=123 }) }
  if ([OlangaAppNative]::Restored) {
    if ($script:scenario -eq 'missing') { return @() }
    if ($script:scenario -eq 'process') { return @(@{ Handle=100; ProcessId=999 }) }
    if ($script:scenario -eq 'handle') { return @(@{ Handle=999; ProcessId=123 }) }
    if ($script:scenario -eq 'multiple') { return @(@{ Handle=100; ProcessId=123 },@{ Handle=200; ProcessId=123 }) }
    if ($script:scenario -eq 'after-move' -and [OlangaAppNative]::Moves -gt 0) { return @() }
  }
  return @(@{ Handle=100; ProcessId=123 })
}
$results = @()
foreach ($script:scenario in @('stable','missing','process','handle','multiple','after-move','previous-handle','previous-process','previous-app','pinned')) {
  [OlangaAppNative]::Restored=$false; [OlangaAppNative]::Moves=0; $script:dispatched=0
  $request = @{ operation='arrange'; layout='left'; app=@{ id='fixture'; name='Fixture' } }
  if ($script:scenario -like 'previous-*' -or $script:scenario -eq 'pinned') {
    $request.expectedWindow = @{ appId='fixture'; windowHandle='100'; processId=123 }
    if ($script:scenario -eq 'previous-handle') { $request.expectedWindow.windowHandle = '999' }
    if ($script:scenario -eq 'previous-process') { $request.expectedWindow.processId = 999 }
    if ($script:scenario -eq 'previous-app') { $request.expectedWindow.appId = 'another' }
  }
  $receipt = Invoke-KnownApp $request
  $results += @{ scenario=$script:scenario; receipt=$receipt; moves=[OlangaAppNative]::Moves; restored=[OlangaAppNative]::Restored; dispatched=$script:dispatched }
}
foreach ($script:scenario in @('open-stable','open-replaced','open-other-app','open-ambiguous')) {
  [OlangaAppNative]::Restored=$false
  [OlangaAppNative]::Foreground=50
  [OlangaAppNative]::FocusCalls=0
  $script:reads=0
  $receipt=Invoke-KnownApp @{ operation='open'; app=@{ id='fixture'; name='Fixture' } }
  $results += @{ scenario=$script:scenario; receipt=$receipt; focusCalls=[OlangaAppNative]::FocusCalls }
}
$results | ConvertTo-Json -Depth 6 -Compress
`;
  const output = execFileSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  const results = JSON.parse(output.trim());
  assert.equal(results.length, 14);
  for (const result of results) {
    if (result.scenario.startsWith('open-')) {
      assert.equal(result.focusCalls, result.scenario === 'open-stable' ? 1 : 0, result.scenario);
      assert.equal(result.receipt.ok, result.scenario !== 'open-replaced');
      if (result.scenario === 'open-replaced') assert.equal(result.receipt.status, 'window-changed');
      continue;
    }
    if (result.scenario.startsWith('previous-')) {
      assert.equal(result.receipt.status, 'window-changed');
      assert.equal(result.dispatched, 0);
      assert.equal(result.restored, false);
      assert.equal(result.moves, 0);
      continue;
    }
    assert.equal(result.dispatched, 1);
    if (['stable', 'pinned'].includes(result.scenario)) { assert.equal(result.receipt.ok, true); assert.equal(result.moves, 1); }
    else {
      assert.equal(result.receipt.ok, false, result.scenario);
      assert.equal(result.receipt.status, 'window-changed');
      assert.equal(result.receipt.dispatched, true, 'Restoring a window is already an external effect');
      assert.equal(result.moves, result.scenario === 'after-move' ? 1 : 0, 'Do not move a changed or ambiguous window');
    }
  }
});
