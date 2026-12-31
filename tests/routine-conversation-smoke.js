// Conversational routine acceptance in the production renderer. Only transcript
// and speech output are fixtures; actual routine review/selection/dispatch runs.
const { app, BrowserWindow, ipcMain, session, net } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const output = path.resolve(__dirname, '../build/qa/routine-conversation'); fs.mkdirSync(output, { recursive: true });
app.disableHardwareAcceleration(); app.setPath('userData', fs.mkdtempSync(path.join(output, 'profile-'))); if (!process.argv.includes('--hidden')) process.argv.push('--hidden');
const report = { passed: false, runtime: process.versions.electron, checks: [], forbidden: [], errors: [], fallback: [] };
const forbidden = new Set(['provider-generate','provider-generate-stream','nvidia-tts-config','nvidia-tts-synthesize','open-app','close-app','arrange-app','play-spotify','media-control','desktop-capture','desktop-run','desktop-undo','fetch-news-bundle','check-release','update-download','update-install','set-open-at-login']);
const scoreLookups = [];
const siteLookups = [];
let layoutFixture = null;
let mediaFixture = null;
const fixtureWindow = name => ({ appId: name.toLowerCase(), processId: name === 'Chrome' ? 101 : 102, windowHandle: name === 'Chrome' ? '201' : '202' });
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, callback) => handle(channel, (event, ...args) => {
  if (mediaFixture && channel === 'media-control') {
    mediaFixture.push({ action: args[0], spotify: args[1], level: args[2] });
    return { ok: true, verified: true, message: 'Fixture playback confirmed.' };
  }
  if (layoutFixture && (channel === 'open-app' || channel === 'arrange-app')) {
    layoutFixture.push([channel, args[0]]);
    const appName = channel === 'open-app' ? args[0] : args[0].appName;
    return { ok: true, verified: true, message: 'Fixture window ready.', windowCount: 1, ...fixtureWindow(appName) };
  }
  if (channel === 'open-site') {
    siteLookups.push(args[0]);
    return { ok: true, verified: false, dispatched: true, message: 'Requested fixture tab.' };
  }
  if (channel === 'open-box-score') {
    scoreLookups.push(args[0]);
    return { ok: true, verified: false, dispatched: true, message: 'Sent the ESPN link to Chrome.' };
  }
  if (forbidden.has(channel)) { report.forbidden.push(channel); throw Error('Fixture blocked ' + channel); }
  return callback(event, ...args);
});
globalThis.fetch = net.fetch = async () => { report.forbidden.push('network'); throw Error('Fixture network disabled'); };
app.on('web-contents-created', (_event, contents) => { contents.on('preload-error', (_e, _file, error) => report.errors.push(error.message)); contents.on('render-process-gone', (_e, details) => report.errors.push(details.reason)); });
app.whenReady().then(() => { session.defaultSession.setPermissionCheckHandler(() => false); session.defaultSession.setPermissionRequestHandler((_contents, permission, reply) => { report.forbidden.push('permission:' + permission); reply(false); }); session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*','https://*/*'] }, (_request, reply) => { report.forbidden.push('renderer-network'); reply({ cancel: true }); }); });
let main, finished = false; const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const evaluate = async (fn, ...args) => { const code = '(() => { try { return Promise.resolve((' + fn.toString() + ')(...' + JSON.stringify(args) + ')).then(value => ({value}), error => ({fixtureError:error.stack||error.message})); } catch(error) { return {fixtureError:error.stack||error.message}; } })()'; const result = await main.webContents.executeJavaScript(code, true); if (result?.fixtureError) throw Error(result.fixtureError); return result?.value; };
async function until(fn, label) { for (let i = 0; i < 240; i++) { if (await fn()) return; await pause(25); } throw Error(label); }
async function say(text) { return evaluate(async text => { window.fixtureTranscript = text; await processAudioBlobWithGemini(new Blob(['fixture-only']), { rough: text }); return { response: aiText.textContent, tasks: activeTasks.map(item => item.text), review: window.OlangaRoutineControl.hasReview(), run: OlangaWorkspace.snapshot().runs.at(-1) }; }, text); }
async function check(name, fn) { await fn(); report.checks.push(name); }
async function reset() { await evaluate(() => { cancelAssistantRequest(); window.cancelRoutineReviews(); document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()); applyAssistantCommands = fixtureActualDispatch; clearAllTasks(); const routine = OlangaWorkspace.snapshot().routines.find(item => item.name === 'Fixture focus'); window.fixtureRoutine = OlangaWorkspace.saveRoutine({ id: routine?.id, name: 'Fixture focus', lines: ['Add Alpha fixture task to my checklist','Add Beta fixture task to my checklist','Add Gamma fixture task to my checklist'] }, OlangaIntents.parse); setState(State.IDLE); }); }
function finish(code) { if (finished) return; finished = true; report.passed = code === 0; fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2)); app.exit(code); }
setTimeout(() => { report.error = 'Routine fixture exceeded 90 seconds'; finish(1); }, 90000).unref(); process.on('uncaughtException', error => { report.error = error.stack; finish(1); }); process.on('unhandledRejection', error => { report.error = error.stack; finish(1); });
require('../main');
app.whenReady().then(async () => { try {
  await until(() => { main = BrowserWindow.getAllWindows().find(win => /index\.html$/.test(win.webContents.getURL())); return main && !main.webContents.isLoading(); }, 'Renderer missing');
  await until(() => evaluate(() => !!window.OlangaRoutineControl && !!window.OlangaConversationalControls && !!window.OlangaTurns && window.OlangaAppInitialized === true), 'Routine controls missing');
  await evaluate(() => {
    isMicMuted = true; isTtsMuted = true; apiKey = 'fixture-key-never-saved'; streamRepliesEnabled = false;
    document.getElementById('startLocalBtn').click(); window.fixtureFallback = []; window.fixtureSpoken = []; window.fixtureAlerts = [];
    window.alert = message => fixtureAlerts.push(message); window.confirm = () => true; warmProviderConnection = () => {};
    transcribeAssistantAudio = async () => fixtureTranscript;
    speakResponse = async text => { fixtureSpoken.push(text); return { ok: true, status: 'muted' }; };
    speakResponseAndThen = async (text, callback) => { fixtureSpoken.push(text); callback(); return { ok: true, status: 'muted' }; };
    sendTextToGemini = async goal => { fixtureFallback.push(goal); throw Error('Unexpected provider fallback: ' + goal); };
    window.fixtureActualDispatch = applyAssistantCommands;
  });
  await check('Spoken create routine opens the actual editor with the requested name and no actions', async () => {
    const state = await say('Create a routine called Fixture focus'); assert.match(state.response, /routine editor is open/i); assert.deepEqual(state.tasks, []);
    assert.deepEqual(await evaluate(() => ({ open: document.getElementById('workspaceDialog').open, name: document.getElementById('routineName').value, focus: document.activeElement.id })), { open: true, name: 'Fixture focus', focus: 'routineLines' });
    await evaluate(() => { document.getElementById('routineLines').value = 'Add Alpha fixture task to my checklist\nAdd Beta fixture task to my checklist\nAdd Gamma fixture task to my checklist'; document.getElementById('routineForm').requestSubmit(); document.getElementById('workspaceDialog').close(); });
    assert.equal(await evaluate(() => OlangaWorkspace.snapshot().routines.length), 1);
  });
  await check('Spoken routine navigation preserves an unsaved new routine draft without dispatch', async () => {
    await say('Create a routine called Draft to keep');
    const lines = 'Add Draft fixture task to my checklist';
    await evaluate(lines => { document.getElementById('routineLines').value = lines; }, lines);
    for (const phrase of ['Show my routines', 'Open routines', 'Take me to the routines tab']) {
      const state = await say(phrase);
      assert.match(state.response, /Your routines are Fixture focus/); assert.deepEqual(state.tasks, []);
      assert.deepEqual(await evaluate(() => ({ name: document.getElementById('routineName').value, lines: document.getElementById('routineLines').value, open: document.getElementById('workspaceDialog').open })), { name: 'Draft to keep', lines, open: true });
    }
    assert.equal(await evaluate(() => OlangaWorkspace.snapshot().routines.length), 1);
    await evaluate(() => document.getElementById('workspaceDialog').close());
  });
  await check('Spoken routine navigation preserves the edited routine identity when saving', async () => {
    const originalId = await evaluate(() => OlangaWorkspace.snapshot().routines[0].id);
    await say('Edit my Fixture focus routine');
    const lines = 'Add Edited fixture task to my checklist';
    await evaluate(lines => { document.getElementById('routineLines').value = lines; }, lines);
    const state = await say('Show my routines'); assert.deepEqual(state.tasks, []);
    await evaluate(() => { document.getElementById('routineForm').requestSubmit(); document.getElementById('workspaceDialog').close(); });
    const routines = await evaluate(() => OlangaWorkspace.snapshot().routines);
    assert.equal(routines.length, 1); assert.equal(routines[0].id, originalId); assert.equal(routines[0].name, 'Fixture focus'); assert.deepEqual(routines[0].lines, [lines]);
  });
  await check('Exact-name spoken run opens review; skip step two changes selection before approved dispatch', async () => {
    await reset(); let state = await say('Run routine Fixture focus.'); assert.equal(state.review, true); assert.deepEqual(state.tasks, []);
    state = await say('Skip step two'); assert.match(state.response, /Step 2 excluded/); assert.equal(state.review, true);
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.routine-review[open] input')].map(item => item.checked)), [true,false,true]);
    state = await say('Run selected steps'); assert.deepEqual(state.tasks, ['Alpha fixture task','Gamma fixture task']); assert.equal(state.review, false); assert.equal(state.run.state, 'completed');
  });
  await check('Spoken include restores a previously excluded step without running anything early', async () => {
    await reset(); await say('Run routine Fixture focus'); await say('Skip step two'); await say('Include step two');
    assert.equal(await evaluate(() => activeTasks.length), 0); const state = await say('Yes, run selected steps'); assert.deepEqual(state.tasks, ['Alpha fixture task','Beta fixture task','Gamma fixture task']);
  });
  await check('Cancelling the spoken review dispatches no step and a missing exact name never guesses', async () => {
    await reset(); await say('Run routine Fixture focus'); const cancelled = await say('Cancel'); assert.deepEqual(cancelled.tasks, []); assert.equal(cancelled.review, false);
    const missing = await say('Run routine Fixture'); assert.match(missing.response, /No routine with that name/); assert.deepEqual(missing.tasks, []);
  });
  await check('Deselecting every step refuses confirmation without dispatch and can recover by including one', async () => {
    await reset(); await say('Run routine Fixture focus'); for (const step of ['one','two','three']) await say('Skip step ' + step);
    let state = await say('Run selected steps'); assert.match(state.response, /Select at least one/); assert.deepEqual(state.tasks, []); assert.equal(state.review, true);
    await say('Include step three'); state = await say('Run selected steps'); assert.deepEqual(state.tasks, ['Gamma fixture task']);
  });
  await check('A changed saved routine invalidates an already spoken review', async () => {
    await reset(); await say('Run routine Fixture focus'); await evaluate(() => OlangaWorkspace.saveRoutine({ ...fixtureRoutine, lines: ['Add Changed fixture task to my checklist'] }, OlangaIntents.parse));
    const state = await say('Run selected steps'); assert.match(state.response, /changed after review/); assert.deepEqual(state.tasks, []);
  });
  await check('A review older than five minutes refuses spoken confirmation', async () => {
    await reset(); await say('Run routine Fixture focus'); await evaluate(() => { window.fixtureNow = Date.now; Date.now = () => fixtureNow() + 301000; });
    try { const state = await say('Run selected steps'); assert.match(state.response, /review has expired/); assert.deepEqual(state.tasks, []); } finally { await evaluate(() => { Date.now = fixtureNow; }); }
  });
  await check('Repeated UI confirmation cannot execute any routine step twice', async () => {
    await reset(); await say('Run routine Fixture focus');
    await evaluate(() => { const button = [...document.querySelectorAll('.routine-review[open] button')].find(item => item.textContent === 'Run selected steps'); button.click(); button.click(); });
    await until(() => evaluate(() => OlangaWorkspace.snapshot().runs.at(-1)?.state === 'completed'), 'Double-confirm run never finished');
    assert.deepEqual(await evaluate(() => activeTasks.map(item => item.text)), ['Alpha fixture task','Beta fixture task','Gamma fixture task']);
  });
  await check('Duplicate spoken confirmation after completion cannot dispatch or ask a provider to reinterpret approval', async () => {
    const before = await evaluate(() => activeTasks.map(item => item.text)); const state = await say('Run selected steps');
    assert.deepEqual(state.tasks, before); assert.equal(state.review, false); assert.match(state.response, /(?:no|fresh|open|review)/i);
  });
  await check('Cancelling during an awaited step prevents the undispatched remaining steps', async () => {
    await reset(); await say('Run routine Fixture focus');
    await evaluate(() => { applyAssistantCommands = async (command, request) => { if (command.includes('Beta fixture')) { window.fixtureHeldStep = true; await new Promise(resolve => { window.fixtureRelease = resolve; }); } return fixtureActualDispatch(command, request); }; window.fixtureTranscript = 'Run selected steps'; window.fixturePendingRun = processAudioBlobWithGemini(new Blob(['fixture']), { rough: fixtureTranscript }); });
    await until(() => evaluate(() => !!window.fixtureHeldStep), 'Second step never paused');
    await say('Cancel'); await evaluate(async () => { fixtureRelease(); await fixturePendingRun; applyAssistantCommands = fixtureActualDispatch; });
    assert.deepEqual(await evaluate(() => activeTasks.map(item => item.text)), ['Alpha fixture task']);
  });
  await check('Unfinished-step review retries only failed or unstarted work and retains completed actions', async () => {
    await reset(); await say('Run routine Fixture focus');
    await evaluate(() => { applyAssistantCommands = async (command, request) => command.includes('Beta fixture') ? { spokenResponse: 'Fixture step failed.', results: [{ ok: false, message: 'Fixture step failed.' }] } : fixtureActualDispatch(command, request); });
    let state = await say('Run selected steps'); assert.deepEqual(state.tasks, ['Alpha fixture task']); assert.equal(state.run.state, 'failed');
    await evaluate(() => { applyAssistantCommands = fixtureActualDispatch; }); state = await say('Review unfinished steps'); assert.equal(state.review, true);
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.routine-review[open] label span')].map(item => item.textContent.includes('Alpha fixture'))), [false,false]);
    state = await say('Run selected steps'); assert.deepEqual(state.tasks, ['Alpha fixture task','Beta fixture task','Gamma fixture task']); assert.equal(new Set(state.tasks).size, 3);
  });
  await check('The Spotify target survives review while corrections change only undispatched steps', async () => {
    await reset();
    mediaFixture = [];
    try {
      await evaluate(() => {
        OlangaWorkspace.saveRoutine({ name: 'Sound check', lines: [
          'Pause', 'Play Spotify', 'Set the volume to forty percent', 'Set a timer for five minutes called Practice'
        ] }, OlangaIntents.parse);
        spotifyContextUntil = 0;
      });
      for (const cancel of [false, true]) {
        const proposed = await say('Run my Sound check routine');
        assert.equal(proposed.review, true);
        assert.match(proposed.response, /on Spotify/i);
        await say('Skip step one');
        await evaluate(() => {
          window.releasePlayer = null;
          applyAssistantCommands = async (command, request) => {
            if (command === '[MEDIA_PLAY]') await new Promise(resolve => { window.releasePlayer = resolve; });
            return fixtureActualDispatch(command, request);
          };
          window.fixtureTranscript = 'Run selected steps';
          window.fixturePendingRun = processAudioBlobWithGemini(new Blob(['fixture']), { rough: fixtureTranscript });
        });
        await until(() => evaluate(() => typeof window.releasePlayer === 'function'), 'Player did not enter the simulated wait');
        const saved = await evaluate(async cancel => {
          await processTextCommandWithGemini('Actually make it twenty percent');
          await processTextCommandWithGemini(cancel ? 'Cancel the pending timer' : 'Actually make it ten minutes');
          releasePlayer();
          await fixturePendingRun;
          applyAssistantCommands = fixtureActualDispatch;
          return OlangaWorkspace.snapshot().runs.at(-1);
        }, cancel);
        assert.deepEqual(mediaFixture.splice(0), [
          { action: 'MEDIA_PLAY', spotify: true, level: undefined },
          { action: 'VOLUME_SET', spotify: false, level: 20 }
        ]);
        assert.deepEqual(saved.steps.map(step => step.state), ['skipped', 'completed', 'completed', cancel ? 'skipped' : 'completed']);
        assert.equal(saved.steps[2].command, '[VOLUME_SET: 20]');
        assert.equal(saved.steps[3].command, cancel ? '[SET_TIMER: 300, Practice]' : '[SET_TIMER: 600, Practice]');
        assert.equal(await evaluate(() => activeTimers.filter(item => item.label === 'Practice').length), 1);
      }
      await say('Cancel the Practice timer');
    } finally { mediaFixture = null; }
  });
  await check('Polite spoken create, selection and confirmation stay local and preserve one-shot review', async () => {
    await reset();
    let state = await say('Olanga, can you please create a routine called Polite fixture?');
    assert.match(state.response, /routine editor is open/i); assert.deepEqual(state.tasks, []);
    assert.equal(await evaluate(() => document.getElementById('routineName').value), 'Polite fixture');
    await evaluate(() => document.getElementById('workspaceDialog').close());
    state = await say('Could you please run my Fixture focus routine?'); assert.equal(state.review, true);
    state = await say('Olanga, please skip step two'); assert.match(state.response, /Step 2 excluded/); assert.deepEqual(state.tasks, []);
    state = await say('Can you please run selected steps?'); assert.deepEqual(state.tasks, ['Alpha fixture task','Gamma fixture task']);
    state = await say('Can you please run selected steps?'); assert.match(state.response, /no open review/); assert.deepEqual(state.tasks, ['Alpha fixture task','Gamma fixture task']);
  });
  await check('Direct runs require a local choice, skip a second request and never apply to a workspace resume', async () => {
    await reset();
    const labels = await evaluate(() => {
      openOlangaWorkspace('1');
      const row = [...document.querySelectorAll('#routineList .workspace-item')].find(item => item.textContent.includes('Fixture focus'));
      [...row.querySelectorAll('button')].find(item => item.textContent.startsWith('Run when I ask')).click();
      const review = document.getElementById('routinePermissionReview');
      const items = [...review.querySelectorAll('li')].map(item => item.textContent);
      review.querySelector('button:last-child').click();
      return items;
    });
    assert.equal(labels.length, 3);
    assert.match(labels[1], /Beta fixture/);
    await until(() => evaluate(() => !document.getElementById('routinePermissionReview')), 'Permission review did not finish');
    await evaluate(() => { document.getElementById('workspaceDialog').close(); });
    assert.deepEqual(await evaluate(() => activeTasks.map(task => task.text)), []);
    const state = await say('Could you run my Fixture focus routine?');
    assert.equal(state.review, false);
    assert.equal(state.run.state, 'completed');
    assert.deepEqual(state.tasks, ['Alpha fixture task','Beta fixture task','Gamma fixture task']);
    assert.equal(await evaluate(() => OlangaTurns.snapshot().outcome), 'completed');
    const previousCount = await evaluate(() => OlangaWorkspace.snapshot().runs.length);
    const viaWorkspace = await evaluate(async () => {
      const result = await OlangaWorkspaceRoutines.review(fixtureRoutine.id);
      const open = OlangaRoutineControl.hasReview();
      cancelRoutineReviews();
      return { open, status: result.status, count: OlangaWorkspace.snapshot().runs.length };
    });
    assert.deepEqual(viaWorkspace, { open: true, status: 'awaiting-review', count: previousCount });
    await evaluate(() => {
      openOlangaWorkspace('1');
      const row = [...document.querySelectorAll('#routineList .workspace-item')].find(item => item.textContent.includes('Fixture focus'));
      [...row.querySelectorAll('button')].find(item => item.textContent === 'Always review').click();
      document.getElementById('workspaceDialog').close();
    });
    assert.equal((await say('Run routine Fixture focus')).review, true);
    assert.equal(await evaluate(() => OlangaWorkspace.snapshot().runs.length), previousCount);
    await say('Cancel');
  });
  await check('Long one-off requests wait for selection, run only once, and never create saved routine data', async () => {
    await reset();
    const saved = () => evaluate(() => {
      const { runs, routines } = OlangaWorkspace.snapshot();
      return { runs, routines };
    });
    const before = await saved();
    const text = ['A','B','C','D','E'].map(letter => 'Add Fixture ' + letter + ' to my checklist').join(' then ');
    let state = await say(text);
    assert.equal(state.review, true); assert.deepEqual(state.tasks, []);
    assert.deepEqual(await saved(), before);
    await say('Cancel');
    state = await say('Run selected steps');
    assert.equal(state.review, false); assert.deepEqual(state.tasks, []);
    state = await say(text);
    assert.equal(state.review, true); assert.deepEqual(state.tasks, []);
    await say('Skip step two');
    state = await say('Run selected steps');
    assert.equal(state.review, false);
    assert.deepEqual(state.tasks, ['Fixture A', 'Fixture C', 'Fixture D', 'Fixture E']);
    assert.deepEqual((await say('Run selected steps')).tasks, state.tasks);
    assert.deepEqual(await saved(), before);
  });
  await check('A mixed layout, timer and checklist request preserves speech selection across all six steps', async () => {
    await reset();
    layoutFixture = [];
    try {
      const goal = 'Open Chrome and Notepad side by side, set a 25-minute timer called Focus, then add Review the draft to my tasks';
      let state = await say(goal);
      assert.equal(state.review, true);
      assert.equal(await evaluate(() => document.querySelectorAll('.routine-review[open] input').length), 6);
      assert.deepEqual(layoutFixture, []);
      assert.equal(await evaluate(() => activeTimers.length), 0);
      await say('Skip step six');
      state = await say('Run selected steps');
      assert.deepEqual(layoutFixture, [
        ['open-app', 'Chrome'], ['arrange-app', { appName: 'Chrome', layout: 'left', expectedWindow: fixtureWindow('Chrome') }],
        ['open-app', 'Notepad'], ['arrange-app', { appName: 'Notepad', layout: 'right', expectedWindow: fixtureWindow('Notepad') }]
      ]);
      assert.deepEqual(state.tasks, []);
      assert.deepEqual(await evaluate(() => activeTimers.map(t => t.label)), ['Focus']);
      await evaluate(() => clearAllTimers());
    } finally { layoutFixture = null; }
  });
  await check('Voice controls a single verified window through consecutive turns and asks after a context change', async () => {
    await reset();
    layoutFixture = [];
    try {
      await say('Open Notepad');
      await say('Put it on the left');
      await say('Snap it to the other side');
      await say('Maximize it');
      assert.deepEqual(layoutFixture, [
        ['open-app', 'Notepad'],
        ...['left', 'right', 'maximize'].map(layout => ['arrange-app', { appName: 'Notepad', layout, expectedWindow: fixtureWindow('Notepad') }])
      ]);
      await say('What time is it?');
      const question = await say('Put it on the right');
      assert.match(question.response, /Which app should I move/);
      assert.equal(layoutFixture.length, 4);
      await say('Chrome');
      assert.deepEqual(layoutFixture.at(-1), ['arrange-app', { appName: 'Chrome', layout: 'right' }]);
    } finally { layoutFixture = null; }
  });
  await check('Dated tasks, corrections and filtered pages use local actions through the voice pipeline', async () => {
    await reset();
    await say('Add Review the draft to my checklist for tomorrow');
    const due = await evaluate(() => OlangaIntents.taskDates.resolve('friday'));
    await say('Actually make that Friday');
    assert.equal(await evaluate(() => activeTasks[0].dueDate), due);
    assert.match((await say('What is due Friday?')).response, /Review the draft/);
    await say('Mark it done');
    assert.equal(await evaluate(() => document.querySelector('.task-checkbox').checked), true);
    await say('Reopen it');
    assert.equal(await evaluate(() => document.querySelector('.task-checkbox').checked), false);
    await evaluate(() => {
      for (let i = 1; i <= 6; i++) addTask('Agenda ' + i, OlangaIntents.taskDates.resolve('friday'));
    });
    assert.match((await say('What is due Friday?')).response, /1 through 5 of 7/);
    assert.match((await say('Next tasks')).response, /6 through 7 of 7.*Agenda 6/);
    assert.match((await say('Mark it done')).response, /Which task/);
    assert.equal(await evaluate(() => activeTasks.some(task => task.completed)), false);
  });
  await check('Named timer controls, follow-up wording and the card button all use the same countdown', async () => {
    await reset();
    await say('Start a 25 minute Focus timer and a 5 minute Break timer');
    const deadlines = await evaluate(() => activeTimers.map(timer => timer.endTime));
    assert.equal(deadlines.length, 2);
    await say('Pause Focus');
    const paused = await evaluate(() => ({ ms: activeTimers[0].remainingMs, title: document.querySelector('.timer-resume-btn')?.title }));
    assert.ok(paused.ms > 0);
    assert.equal(paused.title, 'Resume Focus');
    await say('Add five minutes');
    assert.equal(await evaluate(() => activeTimers[0].remainingMs), paused.ms + 300000);
    await say('Resume it');
    assert.equal(await evaluate(() => document.querySelector('.timer-resume-btn')?.title), 'Pause Focus');
    await evaluate(() => {
      const button = document.querySelector('.timer-resume-btn');
      button.focus();
      button.click();
    });
    assert.equal(await evaluate(() => activeTimers[0].paused), true);
    assert.equal(await evaluate(() => document.activeElement?.title), 'Resume Focus');
    assert.equal(await evaluate(() => document.querySelector('.timer-status').textContent), 'Paused');
    await evaluate(() => document.activeElement.click());
    assert.equal(await evaluate(() => !!activeTimers[0].paused), false);
    assert.equal(await evaluate(() => document.activeElement?.title), 'Pause Focus');
    assert.equal(await evaluate(() => activeTimers[1].endTime), deadlines[1]);
    await evaluate(() => clearAllTimers());
  });
  await check('A checklist edit keeps unrelated rows, focus and scroll position even when storage fails', async () => {
    await reset();
    const result = await evaluate(() => {
      for (let i = 0; i < 45; i++) addTask('Draft ' + i);
      const list = document.getElementById('tasksList');
      const first = list.firstElementChild;
      const last = list.lastElementChild;
      list.scrollTop = list.scrollHeight;
      const box = last.querySelector('.task-checkbox');
      box.focus();
      const scroll = list.scrollTop;
      box.click();
      const same = first === list.firstElementChild && last === list.lastElementChild;
      const checked = activeTasks.at(-1).completed && box.checked;
      const save = saveTasks;
      try {
        saveTasks = () => false;
        box.click();
      } finally { saveTasks = save; }
      const rollback = box.checked && activeTasks.at(-1).completed && !document.getElementById('tasksSaveStatus').hidden;
      const focus = document.activeElement === box && list.scrollTop === scroll;
      const remove = last.querySelector('.task-delete-btn');
      remove.focus();
      remove.click();
      const adjacent = document.activeElement === list.lastElementChild.querySelector('.task-delete-btn');
      const input = document.getElementById('taskInput');
      input.focus();
      addTask('<img src=x>', '<b>deadline</b>');
      const safe = !list.querySelector('img, b') && document.activeElement === input;
      return { same, checked, rollback, focus, adjacent, safe };
    });
    assert.deepEqual(result, { same: true, checked: true, rollback: true, focus: true, adjacent: true, safe: true });
  });
  await check('Live receipts preserve row focus, update the correct request and clear private details on close', async () => {
    await reset();
    const result = await evaluate(() => {
      const store = OlangaWorkspace;
      store.clearActivity();
      for (let k = 0; k < 40; k++) store.finish(store.begin(), 'completed');
      openOlangaWorkspace();
      const list = document.getElementById('activityList');
      const previous = list.firstElementChild;
      const focused = previous.querySelector('button');
      focused.focus();
      const first = store.begin(), second = store.begin();
      const operation = store.step(first, 'ADD_TASK');
      store.receipt(first, operation, 'completed', 'Private receipt');
      store.finish(first, 'completed');
      const summary = {
        length: list.children.length,
        previous: previous === list.children[2],
        focus: document.activeElement === focused,
        inOrder: list.children[1].textContent.includes('Private receipt') && !list.firstElementChild.textContent.includes('Private receipt'),
        cancelCount: [...list.querySelectorAll('button')].filter(button => button.textContent === 'Cancel request').length
      };
      store.finish(second, 'cancelled');
      summary.finished = !list.textContent.includes('Cancel request');
      document.getElementById('workspaceDialog').close();
      return summary;
    });
    assert.deepEqual(result, { length: 40, previous: true, focus: true, inOrder: true, cancelCount: 1, finished: true });
    await until(() => evaluate(() => !document.getElementById('activityList').childNodes.length), 'Closed dialog retained activity');
    await evaluate(() => OlangaWorkspace.clearActivity());
  });
  await check('A multi-site command and an explicit search keep their browser and query in the preload bridge', async () => {
    await reset();
    const pair = await say('Use Chrome to open Gmail and Google Docs');
    assert.match(pair.response, /Requested fixture tab.*Requested fixture tab/);
    const search = await say('Search YouTube for Earth, Wind and Fire in Firefox');
    assert.match(search.response, /Requested fixture tab/);
    assert.deepEqual(siteLookups, [
      { site: 'gmail', browser: 'chrome' }, { site: 'docs', browser: 'chrome' },
      { site: 'youtube', browser: 'firefox', query: 'Earth, Wind and Fire' }
    ]);
  });
  await check('An explicit browser and team survive renderer parsing and the preload bridge', async () => {
    const state = await say('Use Chrome to open the Warriors box scores on ESPN');
    assert.match(state.response, /Sent the ESPN link to Chrome/);
    assert.deepEqual(scoreLookups, [{ team: 'gs', browser: 'chrome', game: 'latest' }]);
  });
  report.fallback = await evaluate(() => fixtureFallback); assert.deepEqual(report.fallback, []); assert.deepEqual(report.forbidden, []); assert.deepEqual(report.errors, []); finish(0);
} catch (error) { report.error = error.stack; try { report.state = await evaluate(() => ({ response: aiText.textContent, fallback: fixtureFallback, tasks: activeTasks, review: document.querySelector('.routine-review[open]')?.textContent, turn: OlangaTurns.snapshot() })); } catch (_) {} finish(1); } });
