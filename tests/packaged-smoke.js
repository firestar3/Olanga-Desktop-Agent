// Launch the built Windows executable with an isolated profile. The loopback
// debugging connection inspects only this test process, never another app.
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const updateLaunchArguments = process.argv.slice(2).filter(value => value.startsWith('--update-launch'));
assert.ok(updateLaunchArguments.length <= 1 && updateLaunchArguments.every(value => /^--update-launch=(updated|recovery)$/.test(value)), 'Use --update-launch=updated or --update-launch=recovery');
const updateLaunch = updateLaunchArguments[0]?.split('=')[1] || null;
const preview = process.argv.includes('--preview') || process.env.OLANGA_EXPECT_PREVIEW === '1';
assert.ok(!preview || !updateLaunch, 'Previews do not install updates');
const reportName = preview ? 'preview-smoke' : updateLaunch ? `packaged-smoke-${updateLaunch}` : 'packaged-smoke';
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'build', 'qa');
fs.mkdirSync(output, { recursive: true });
const profile = fs.mkdtempSync(path.join(output, 'packaged-profile-'));
const executable = path.join(path.resolve(root, process.env.OLANGA_BUILD_DIR || (preview ? 'build/preview' : 'dist')), 'win-unpacked', 'Olanga.exe');
if (preview) {
  const archive = path.join(path.dirname(executable), 'resources', 'app.asar');
  const metadata = JSON.parse(require('@electron/asar').extractFile(archive, 'package.json'));
  assert.equal(metadata.olangaChannel, 'preview', 'Only a preview build can use the preview smoke test');
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { passed: false, version: require('../package.json').version, isolatedProfile: profile, launchMode: updateLaunch || 'hidden',
  coverage: { builtExecutable: true, packagedRenderer: true, packagedPreload: true, launchVisibility: true, localSetup: true, localPersistence: true, terminalRemoved: true, microphone: false, providerCalls: false }, checks: [], rendererErrors: [] };
let child, socket, log = '';
const pending = new Map();
let sequence = 0;
function check(name, condition) { report.checks.push({ name, passed: !!condition }); assert.ok(condition, name); }
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 10000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function waitForRenderer(previousDocument = null) {
  let state, lastError;
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      state = await evaluate(`({
        document: window.__packagedSmokeDocument || null,
        readyState: document.readyState,
        assistant: typeof processTextCommandWithGemini === 'function',
        preferences: document.querySelectorAll('#quickActionsEditor fieldset').length === 5,
        workspace: !!window.OlangaWorkspace,
        workbench: typeof window.OlangaWorkbench?.addPage === 'function',
        schedules: typeof window.OlangaScheduleStore?.add === 'function'
      })`);
      if ((!previousDocument || state.document !== previousDocument) && state.readyState === 'complete' &&
          state.assistant && state.preferences && state.workspace && state.workbench && state.schedules) return state;
    } catch (error) { lastError = error.message; /* A reload may replace the execution context. */ }
    await pause(100);
  }
  throw new Error('Packaged renderer did not finish initialization: ' + JSON.stringify({ state, lastError }));
}
async function reloadRenderer() {
  // Page.reload returns before navigation. Old timer/task globals can still be
  // readable until the replacement document starts parsing its scripts.
  const token = 'packaged-document-' + Date.now() + '-' + Math.random();
  await evaluate(`window.__packagedSmokeDocument = ${JSON.stringify(token)}`);
  await send('Page.reload');
  await waitForRenderer(token);
}
async function stop() {
  if (socket?.readyState === WebSocket.OPEN) socket.close();
  if (child && child.exitCode === null) {
    // Only the process tree created above is terminated; a running user copy
    // uses another PID and another profile.
    await new Promise(resolve => {
      const stopper = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      stopper.once('error', resolve); stopper.once('exit', resolve);
    });
  }
}
(async () => {
  let deadline;
  try {
    assert.equal(process.platform, 'win32'); assert.ok(fs.existsSync(executable), 'Build the app before running this smoke');
    const port = await freePort();
    const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
    const updateArguments = updateLaunch ? [updateLaunch === 'updated' ? '--updated' : '--update-recovery'] : [];
    child = spawn(executable, ['--hidden', ...(preview ? ['--preview-test'] : []), ...updateArguments, '--disable-gpu', '--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: environment });
    child.stdout.on('data', value => { log += value; }); child.stderr.on('data', value => { log += value; });
    child.on('error', error => { report.launchError = error.message; });
    const work = async () => {
      let target;
      for (let attempt = 0; attempt < 120; attempt++) {
        if (report.launchError || child.exitCode !== null) throw new Error(report.launchError || 'Packaged app exited before inspection');
        try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => /app\.asar[\\/]index\.html$/.test(item.url)); } catch (_) { /* Debug endpoint is still starting. */ }
        if (target && log.includes(profile)) break;
        await pause(100);
      }
      check('Executable uses the isolated profile', log.includes('[Main] userData: ' + profile));
      check('Packaged index loaded from app.asar', !!target?.webSocketDebuggerUrl);
      socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
      socket.addEventListener('message', event => {
        const message = JSON.parse(String(event.data));
        if (message.method === 'Runtime.exceptionThrown') {
          const details = message.params.exceptionDetails;
          report.rendererErrors.push(details.exception?.description || details.text);
        }
        const item = pending.get(message.id);
        if (!item) return; pending.delete(message.id);
        message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result);
      });
      await send('Runtime.enable'); await send('Page.enable');
      await send('Network.enable'); await send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
      await waitForRenderer();
      check('Packaged renderer finishes loading settings, workbench and schedules', true);
      report.electronVersion = await evaluate("navigator.userAgent.match(/Electron\\/([0-9.]+)/)?.[1] || null");
      check('Packaged Electron runtime matches the pinned application dependency', report.electronVersion === require('../package.json').devDependencies.electron);
      check('Packaged companion cards and score preferences are available with isolated preload APIs', await evaluate(`!!window.OlangaCompanionCards && !!document.getElementById('companionMusicCard') && !!document.getElementById('sportsLiveOnlyToggle') && typeof electronAPI.getSportsSnapshot === 'function' && typeof electronAPI.getMediaSnapshot === 'function' && [...document.styleSheets].some(sheet => sheet.href?.endsWith('/companion-cards.css'))`));
      check('Packaged timer card includes its helper and preload bridge and starts opted out', await evaluate(`typeof window.OlangaTimerOverlay?.normalizeSnapshot === 'function' && typeof window.OlangaTimerOverlay?.remainingText === 'function' && typeof electronAPI.setTimerOverlaySnapshot === 'function' && typeof electronAPI.onOpenTimers === 'function' && !!document.getElementById('timerOverlayEnabledToggle') && !document.getElementById('timerOverlayEnabledToggle').checked && timerOverlayEnabled === false`));
      check('Packaged app exposes initialized readiness, organized memory and direct News controls', await evaluate("window.OlangaAppInitialized === true && typeof OlangaWorkspace.subscribeMemory === 'function' && !!document.getElementById('newsUnreadOnlyToggle') && !!document.getElementById('coreConnectionTestBtn') && ![...document.querySelectorAll('button')].some(node => /new conversation/i.test(node.textContent))"));
      const font = await evaluate("(async () => { await document.fonts.ready; return [...document.fonts].some(face => face.family === 'Outfit' && face.status === 'loaded'); })()");
      check('Packaged Outfit font loads offline from the app bundle', font);
      await evaluate("document.getElementById('setupPrivacyBtn').click(); document.getElementById('privacyFullNotice').open = true; void 0");
      let notice = '';
      for (let attempt = 0; attempt < 80; attempt++) {
        notice = await evaluate("document.getElementById('privacyFullNoticeBody').textContent");
        if (notice.includes('Provider policies and retention')) break;
        await pause(50);
      }
      check('Packaged full privacy notice is readable offline before setup', notice.includes('Provider policies and retention') && notice.length > 5000);
      await evaluate("document.getElementById('settingsReturnToSetupBtn').click(); void 0");
      let visibility;
      for (let attempt = 0; attempt < 40; attempt++) {
        visibility = await evaluate('window.electronAPI.getAppVisibility()');
        if (visibility?.visible === !!updateLaunch) break;
        await pause(50);
      }
      report.initialVisibility = visibility;
      report.electron = await evaluate("navigator.userAgent.match(/Electron\\/([\\d.]+)/)?.[1]");
      check('Built application uses the exact locked Electron runtime', report.electron === require('../package-lock.json').packages['node_modules/electron'].version);
      check(updateLaunch ? `Packaged ${updateArguments[0]} launch overrides --hidden and shows the app` : 'Ordinary packaged --hidden launch stays in the tray', visibility?.visible === !!updateLaunch);
      const boot = await evaluate(`({ node: typeof process, require: typeof require, offline: typeof window.OlangaOfflineSpeech?.transcribe, provider: typeof window.electronAPI?.providerGenerate, undo: typeof window.electronAPI?.undoDesktopEdit, apps: typeof window.electronAPI?.listAppCapabilities, workbench: typeof window.openOlangaWorkbench, sessions: typeof window.electronAPI?.workSessionCapture, phone: typeof window.electronAPI?.phoneStatus })`);
      check('Packaged preload exposes new capabilities with renderer isolation', boot.node === 'undefined' && boot.require === 'undefined' && [boot.offline, boot.provider, boot.undo, boot.apps, boot.workbench, boot.sessions, boot.phone].every(value => value === 'function'));
      const terminal = await evaluate(`({
        panel: !!document.getElementById('terminalScreen'),
        controls: document.querySelectorAll('[data-feature="terminalScreen"], [data-screen="terminalScreen"]').length,
        optional: OlangaPrefs.OPTIONAL_FEATURES.includes('terminalScreen'),
        script: [...document.scripts].some(script => /[\\/]terminal\\.js(?:[?#]|$)/i.test(script.src)),
        renderer: [typeof initializeTerminal, typeof executeTerminalCommand, typeof terminalTabsData],
        preload: Object.keys(window.electronAPI).filter(key => /terminal/i.test(key) || key === 'executeCommand')
      })`);
      check('Packaged renderer has no Terminal panel, setting, script or command implementation', !terminal.panel && terminal.controls === 0 && !terminal.optional && !terminal.script && terminal.renderer.every(value => value === 'undefined'));
      check('Packaged preload exposes no Terminal session API', terminal.preload.length === 0);
      await evaluate(`document.getElementById('startLocalBtn').click(); void 0`);
      const local = await evaluate(`({ visible: !document.getElementById('mainScreen').classList.contains('hidden'), key: !!apiKey, mic: !!micStream, input: OlangaWorkspace.snapshot().speechInput })`);
      check('Keyless startup works without opening a microphone', local.visible && !local.key && !local.mic && local.input === 'cloud');
      check('Packaged browser parser preserves the selected app without making a live request', await evaluate(`(() => {
        const actions = OlangaIntents.parse('Open Gmail and Google Docs in Chrome and start a five minute timer');
        return actions?.length === 3 && actions[0].command === '[OPEN_SITE: gmail, chrome]' &&
          actions[1].command === '[OPEN_SITE: docs, chrome]' && actions[2].command === '[SET_TIMER: 300, Timer]' &&
          typeof window.electronAPI.openSite === 'function';
      })()`));
      check('Native WAV encoding is byte-identical in the shipped Electron runtime', await evaluate(`(async () => {
        const samples = [new Float32Array([0, -1, 1, -.224, .812]), new Float32Array(2561).fill(.355)];
        const raw = encodeWAVBytes(samples, 16000);
        return typeof raw.toBase64 === 'function' && raw.toBase64() === await blobToBase64(encodeWAVChunks(samples, 16000));
      })()`));
      check('Packaged local checklist adds, corrects, reads and completes a single dated task', await evaluate(`(async () => {
        isTtsMuted = true;
        await processTextCommandWithGemini('Add Verify the archive to my checklist due tomorrow');
        const first = activeTasks[0];
        if (!first || first.dueDate !== OlangaIntents.taskDates.resolve('tomorrow')) return false;
        await processTextCommandWithGemini('Actually, make that Friday');
        await processTextCommandWithGemini('What is due Friday?');
        if (!aiText.textContent.includes('Verify the archive')) return false;
        await processTextCommandWithGemini('Mark it done');
        const valid = activeTasks[0].completed && activeTasks[0].id === first.id &&
          activeTasks[0].dueDate === OlangaIntents.taskDates.resolve('friday');
        clearAllTasks();
        return valid;
      })()`));
      check('Packaged conversational memory learns and revises without a provider', await evaluate(`(async () => {
        isTtsMuted = true;
        await processTextCommandWithGemini('I live in Seattle');
        const original = OlangaWorkspace.snapshot().facts.find(fact => fact.slot === 'city');
        await processTextCommandWithGemini('I now live in Boston');
        const changed = OlangaWorkspace.snapshot().facts.find(fact => fact.slot === 'city');
        return original && changed?.id === original.id && changed.text === 'I live in Boston' && changed.source === 'conversation';
      })()`));
      check('Packaged enabled local recall uses current memory with zero provider requests', await evaluate(`(async () => {
        OlangaWorkspace.preference('factsEnabled', true);
        const before = await electronAPI.providerStatus();
        await processTextCommandWithGemini('Where do I live?');
        const originalAnswer = aiText.textContent;
        const fact = OlangaWorkspace.snapshot().facts.find(item => item.slot === 'city');
        if (!fact || originalAnswer !== 'You live in Boston.' || transcriptAi.classList.contains('hidden')) return false;
        OlangaWorkspace.updateFact(fact.id, 'I live in Portland');
        await processTextCommandWithGemini('Where do I live?');
        const after = await electronAPI.providerStatus();
        return aiText.textContent === 'You live in Portland.' && !transcriptAi.classList.contains('hidden') &&
          OlangaTurns.snapshot().outcome === 'completed' && !apiKey && !before.configured && !after.configured &&
          before.totals.requests === 0 && after.totals.requests === 0;
      })()`));
      check('Packaged learned-memory notices clear when their fact is deleted', await evaluate(`(() => {
        const fact = OlangaWorkspace.snapshot().facts.find(item => item.slot === 'city');
        OlangaWorkspace.deleteFact(fact.id);
        const notice = document.querySelector('.memory-insight'); return notice.hidden && !/Boston|Portland/.test(notice.textContent) && !/Boston|Portland/.test(aiText.textContent) && !OlangaTurns.snapshot().canRepeatResult;
      })()`));
      check('Packaged checklist context module is bundled and the actual prompt stays bounded under load', await evaluate(`(() => {
        if (typeof OlangaChecklistContext?.select !== 'function' || typeof OlangaChecklistContext.needsTargetClarification !== 'function' ||
            ![...document.scripts].some(script => script.src.endsWith('/shared/checklist-context.js'))) return false;
        const previousTasks = activeTasks;
        const request = beginAssistantRequest();
        try {
          activeTasks = Array.from({ length: 500 }, (_, index) => ({ id: 'packaged-load-' + index,
            text: ('Packaged load item ' + index + ' detailed checklist context ').repeat(24), completed: index % 3 === 0, dueDate: null }));
          activeTasks[499] = { id: 'packaged-exact-target', text: 'Packaged quarterly review', completed: false, dueDate: null };
          request.goal = 'Explain photosynthesis';
          const unrelated = buildHistoryContext();
          if (unrelated.includes('RELEVANT CHECKLIST DATA') || unrelated.includes('Packaged load item')) return false;
          request.goal = 'Summarize my checklist';
          const prompt = buildHistoryContext(), lines = prompt.split('\\n');
          const label = lines.findIndex(line => line.startsWith('RELEVANT CHECKLIST DATA'));
          if (label < 0) return false;
          const serialized = lines[label + 1], selected = JSON.parse(serialized);
          if (serialized.length > 6000 || !selected.tasks.length || selected.tasks.length > 20 ||
              selected.totalCount !== 500 || selected.omittedCount !== 500 - selected.tasks.length) return false;
          if (!lines[label].includes('omitted items still exist')) return false;
          request.goal = 'Show my tasks about Packaged quarterly review';
          const exactLines = buildHistoryContext().split('\\n');
          const exact = JSON.parse(exactLines[exactLines.findIndex(line => line.startsWith('RELEVANT CHECKLIST DATA')) + 1]);
          return exact.tasks.some(task => task.id === 'packaged-exact-target' && task.text === 'Packaged quarterly review') &&
            JSON.stringify(exact).length <= 6000 && activeTasks.length === 500;
        } finally { activeTasks = previousTasks; cancelAssistantRequest(); }
      })()`));
      check('Packaged voice control opens the exact routine editor without executing', await evaluate(`(async () => {
        await processTextCommandWithGemini('Create a routine named Packaged review');
        return document.getElementById('workspaceDialog').open && !document.querySelector('[data-workspace-page="1"]').hidden && document.getElementById('routineName').value === 'Packaged review' && !activeTasks.some(item => item.text === 'Packaged routine task');
      })()`));
      check('Packaged routine review runs once only after an explicit spoken-style confirmation', await evaluate(`(async () => {
        OlangaWorkspace.saveRoutine({name:'Packaged review',lines:['Add Packaged routine task to my checklist']},OlangaIntents.parse);
        await processTextCommandWithGemini('Run routine Packaged review');
        if(!OlangaRoutineControl.hasReview() || activeTasks.some(item=>item.text==='Packaged routine task'))return false;
        await processTextCommandWithGemini('Run selected steps');
        await processTextCommandWithGemini('Run selected steps');
        return activeTasks.filter(item=>item.text==='Packaged routine task').length===1 && /no open review/i.test(aiText.textContent);
      })()`));
      check('Packaged backup, history and guided audio modules are available without enabling capture', await evaluate("!!OlangaBackupCenter && typeof openOlangaNotesHistory === 'function' && typeof OlangaAudioInput.testPhrase === 'function' && !!document.getElementById('audioSetupSection') && !micStream"));
      check('Windows volume transport is available without touching the audio device', await evaluate('electronAPI.hasVolumeWorker === true'));
      if (!updateLaunch) {
        check('A hidden Home cannot start a Spotify session read', await evaluate(
          "(async () => (await electronAPI.getMediaSnapshot()).reason === 'inactive')()"));
      }
      check('On-device shortcuts are opt-in and start hidden in cloud mode', await evaluate(
        "!OlangaWorkspace.quickSpeech() && document.getElementById('quickSpeechSetting').hidden && !document.getElementById('quickSpeechToggle').checked"));
      const update = await evaluate('window.electronAPI.getUpdateState()');
      if (preview) {
        check('Local preview disables update installation and uses separate preferences', update.preview === true &&
          !update.canInstall && !update.canDownload && await evaluate(`(async () => {
            const info = await electronAPI.getAppInfo();
            const login = await electronAPI.getOpenAtLogin();
            return info.preview && info.packaged && login.supported === false;
          })()`));
      }
      check('Packaged updater starts idle with no automatic download or install', update.phase === 'idle' && update.status === 'not-checked' && update.installedVersion === report.version && !update.canDownload && !update.canInstall && update.bytesReceived === 0 && update.automaticUpdatesEnabled === false);
      await evaluate("(() => { OlangaSettingsNavigation.open('user'); for (const [id, value] of Object.entries({ appearanceAccentSelect: 'rose', appearanceContrastSelect: 'strong', appearanceGlowSelect: 'subtle', appearanceMotionSelect: 'reduced', responseStyleSelect: 'concise', preferredAddressInput: 'Fixture' })) { const control = document.getElementById(id); control.value = value; control.dispatchEvent(new Event('change', { bubbles: true })); } })()");
      await evaluate("document.getElementById('timerOverlayEnabledToggle').click(); void 0");
      for (let attempt = 0; attempt < 80; attempt++) {
        if (await evaluate("document.getElementById('preferencesSaveStatus').dataset.state === 'saved'")) break;
        await pause(50);
      }
      check('Packaged appearance preferences save without a provider', await evaluate("document.getElementById('preferencesSaveStatus').dataset.state === 'saved' && document.documentElement.dataset.accent === 'rose' && document.documentElement.dataset.contrast === 'strong' && document.documentElement.dataset.glow === 'subtle' && document.documentElement.dataset.reduceMotion === 'true'"));
      check('Packaged timer card preference saves through the actual settings control', await evaluate("timerOverlayEnabled === true && document.getElementById('timerOverlayEnabledToggle').checked && localStorage.getItem('olanga_timer_overlay_enabled') === 'true'"));
      await evaluate("document.querySelector('[data-screen=mainScreen]').click(); void 0");
      const created = await evaluate(`(() => { const timer = createTimer(1800, 'Packaged fixture'); const task = addTask('Packaged fixture'); return timer.ok && task.ok; })()`);
      check('Packaged local timer and task save successfully', created);
      const timerDeadline = await evaluate("activeTimers.find(item => item.label === 'Packaged fixture').endTime");
      await reloadRenderer();
      let restored;
      for (let attempt = 0; attempt < 80; attempt++) {
        try { restored = await evaluate(`({ timer: activeTimers.some(item => item.label === 'Packaged fixture'), task: activeTasks.some(item => item.text === 'Packaged fixture'), visible: !document.getElementById('mainScreen').classList.contains('hidden'), mic: !!micStream })`); } catch (_) { /* New renderer globals are still loading. */ }
        if (restored?.timer && restored?.task && restored?.visible) break;
        await pause(100);
      }
      check('Packaged reload restores local setup, timers and tasks', restored?.timer && restored?.task && restored?.visible && !restored?.mic);
      check('Packaged timer card stays enabled after reload with the original timer deadline', await evaluate(`timerOverlayEnabled === true && document.getElementById('timerOverlayEnabledToggle').checked && activeTimers.find(item => item.label === 'Packaged fixture')?.endTime === ${timerDeadline}`));
      check('All four packaged appearance preferences survive a complete renderer reload', await evaluate("document.documentElement.dataset.accent === 'rose' && document.documentElement.dataset.contrast === 'strong' && document.documentElement.dataset.glow === 'subtle' && document.documentElement.dataset.motion === 'reduced' && Object.entries({ appearanceAccentSelect: 'rose', appearanceContrastSelect: 'strong', appearanceGlowSelect: 'subtle', appearanceMotionSelect: 'reduced' }).every(([id, value]) => document.getElementById(id).value === value)"));
      check('Packaged response preferences survive reload', await evaluate("OlangaResponsePreferences.snapshot().responseStyle === 'concise' && OlangaResponsePreferences.snapshot().preferredAddress === 'Fixture'"));
      const provider = await evaluate('window.electronAPI.providerStatus()');
      check('No saved credential or provider request in test profile', !provider.configured && provider.totals.requests === 0);
      const optional = await evaluate(`(async () => ({ phone: await electronAPI.phoneStatus(), companions: await electronAPI.companionList(), phoneGuide: await electronAPI.workbenchGuide('phone'), companionGuide: await electronAPI.workbenchGuide('companions') }))()`);
      check('Optional servers stay off and packaged setup guides are available', !optional.phone.active && !optional.companions.running && optional.phoneGuide.includes('HTTPS') && optional.companionGuide.includes('VS Code'));
      const schedules = await evaluate(`(() => { window.OlangaScheduleStore.add({title:'Packaged schedule',kind:'reminder',repeat:'once',onceAt:Date.now()+3600000}); return window.OlangaScheduleStore.snapshot().items; })()`);
      check('Packaged schedule saves through its bounded store', schedules.length === 1);
      await reloadRenderer();
      const restoredSchedules = await evaluate('window.OlangaScheduleStore.snapshot().items');
      check('Packaged schedule keeps its ID and deadline after a complete renderer reload', isDeepStrictEqual(restoredSchedules, schedules));
      // Load both recognizers in the installed bundle before publishing.
      // Update launches use the same bundle and check restart behavior separately.
      if (!updateLaunch) {
        check('Typed-only startup leaves the offline decoder unloaded', await evaluate('!window.Vosk && !voskModel && !micStream'));
        check('Separate packaged speech worker loads and decodes without opening the microphone', await evaluate(`(async () => {
          const release = retainVoskModel();
          try {
            const model = await initVosk();
            if (!separateSpeechWorker || !model?.ready || micStream) return false;
            for (const grammar of [undefined, '["pause","resume","[unk]"]']) {
              const rec = new model.KaldiRecognizer(16000, grammar);
              try {
                await new Promise((resolve, reject) => {
                  rec.addEventListener('error', () => reject(new Error('Packaged speech decoder failed')));
                  rec.addEventListener('partialresult', resolve);
                  rec.addEventListener('result', resolve);
                  rec.acceptWaveformFloat(new Float32Array(1024), 16000);
                });
              } finally { rec.remove(); }
            }
            return model.recognizers.size === 0 && !micStream;
          } finally { release(); }
        })()`));
      }
      check('Packaged startup and reloads have no uncaught renderer errors', report.rendererErrors.length === 0);
      report.passed = true;
    };
    await Promise.race([work(), new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Packaged smoke exceeded 45 seconds')), 45000); })]);
  } catch (error) { report.error = error.message; }
  finally {
    clearTimeout(deadline); await stop();
    for (const item of pending.values()) item.reject(new Error('Test ended')); pending.clear();
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, reportName + '.log'), log);
    const filename = path.join(output, reportName + '.json'); fs.writeFileSync(filename, JSON.stringify(report, null, 2));
    console.log(`Packaged smoke ${report.passed ? 'passed' : 'failed'}: ${filename}`);
    if (report.error) console.error(report.error);
    process.exitCode = report.passed ? 0 : 1;
  }
})();
