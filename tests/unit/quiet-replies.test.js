'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const setting = 'olanga_quiet_replies';
function fixture({ muted = true, optOut = false, assistant = false, bridge = true } = {}) {
  const messages = [], commands = [], errors = [], listeners = new Map();
  const values = new Map(optOut ? [[setting, 'false']] : []);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const toggle = { addEventListener(type, callback) { this[type] = callback; } };
  const state = { dialog: false, desktop: false, live: false, active: false, micStarts: 0 };
  let receive, notify, stop;
  const window = {
    addEventListener(type, callback) { listeners.set(type, [...(listeners.get(type) || []), callback]); },
    electronAPI: bridge ? {
      setQuietReply(value) { messages.push({ ...value }); },
      onQuietCommand(callback) { receive = callback; },
      onQuietStop(callback) { stop = callback; }
    } : undefined,
    OlangaDesktop: { isBusy: () => state.desktop, cancel() {} },
    OlangaLiveConversation: { isActive: () => state.live },
    OlangaTurns: { subscribe(callback) { notify = callback; }, isActive: () => state.active, snapshot: () => null }
  };
  const context = vm.createContext({
    window, localStorage: storage, isTtsMuted: muted,
    document: {
      getElementById: id => id === 'quietRepliesToggle' ? toggle : null,
      querySelector: selector => selector === 'dialog[open]' && state.dialog ? {} : null
    },
    State: { IDLE: 'idle', THINKING: 'thinking', LISTENING: 'listening', SPEAKING: 'speaking' },
    currentState: 'idle', followUpTimer: null, hasSpokenDuringRecording: false,
    showError(message) { errors.push(message); },
    async processTextCommandWithGemini(text, options) { commands.push([text, { ...options }]); }
  });
  function load(file) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../js/' + file + '.js'), 'utf8'), context, { filename: file + '.js' });
  }
  if (assistant) {
    const node = () => ({ textContent: '', classList: { add() {}, remove() {} } });
    const store = require('../../shared/productivity').createStore(storage);
    window.OlangaWorkspace = store;
    window.OlangaActivity = store;
    Object.assign(context, {
      AbortController, DOMException, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} },
      OlangaIntents: require('../../shared/fast-intents'), OlangaGemini: require('../../shared/gemini-request'),
      OlangaTurnLifecycle: require('../../shared/turn-lifecycle'), OlangaTurnCorrections: require('../../shared/turn-corrections'),
      OlangaMemoryLearning: require('../../shared/memory-learning'), OlangaConversationalControls: require('../../shared/conversational-controls'),
      apiKey: '', apiKeys: [], apiKeyRotation: false, nvidiaApiKey: '', currentKeyIndex: 0,
      conversationHistory: [], activeTimers: [], activeTasks: [], isMicMuted: false, micStream: {}, isRecording: false,
      userText: node(), aiText: node(), transcriptUser: node(), transcriptAi: node(), hint: node(),
      userCity: '', userState: '', userCountry: '',
      setState(next) { context.currentState = next; },
      startRecording() { state.micStarts++; return false; },
      async speakResponse() { context.currentState = 'idle'; return { status: 'muted' }; },
      async speakResponseAndThen(text, callback) { callback(); return { status: 'muted' }; }
    });
    load('assistant-controls');
    load('assistant');
  }
  load('quiet-replies');
  return {
    context, window, toggle, state, messages, commands, errors, notify, receive, stop, values,
    last: () => messages.at(-1),
    restore: () => listeners.get('olanga:personal-restore-start').forEach(fn => fn())
  };
}

test('only enabled quiet replies publish a missed wake notice and never send a command', () => {
  for (const options of [{}, { optOut: true }, { muted: false }]) {
    const f = fixture(options);
    const count = f.messages.length;
    f.window.OlangaQuietReplies.missedWake('Please repeat your request.');
    const shown = !options.optOut && options.muted !== false;
    assert.equal(f.messages.length, count + Number(shown));
    if (shown) assert.deepEqual(f.last(), { enabled: true, text: 'Please repeat your request.', review: false });
    assert.equal(f.commands.length, 0);
  }
});

test('quiet replies require both muted speech and the user setting, and clear immediately when either changes', async () => {
  const f = fixture({ optOut: true });
  assert.equal(f.toggle.checked, false);
  assert.equal(f.last().enabled, false);
  await f.receive('Open Chrome');
  f.notify({ outcome: 'completed', resultText: 'Private note' });
  assert.equal(f.commands.length, 0);
  assert.ok(f.messages.every(m => m.text === ''));
  f.toggle.checked = true;
  f.toggle.change();
  assert.equal(f.values.get(setting), 'true');
  assert.equal(f.last().enabled, true);
  f.context.isTtsMuted = false;
  f.window.OlangaQuietReplies.sync();
  f.notify({ outcome: 'completed', resultText: 'Not for the corner' });
  await f.receive('Pause it');
  assert.equal(f.commands.length, 0);
  assert.deepEqual(f.last(), { enabled: false, text: '', review: false });
  f.toggle.checked = false;
  f.toggle.change();
  assert.equal(f.values.get(setting), 'false');
});

test('only terminal results appear, with cancellation, timeout and restore clearing stale content', () => {
  const f = fixture();
  f.notify({ phase: 'planning', resultText: 'An intermediate transcript' });
  f.notify({ phase: 'working', detail: 'Provider internals' });
  assert.equal(f.messages.length, 1);
  for (const outcome of ['completed', 'unverified', 'failed', 'awaiting-input']) {
    f.notify({ outcome, resultText: 'Visible receipt', detail: 'Private detail', steps: ['secret'] });
    assert.deepEqual(f.last(), { enabled: true, text: 'Visible receipt', review: false });
  }
  f.notify({ outcome: 'cancelled', resultText: 'Stale content' });
  assert.equal(f.last().text, '');
  f.notify({ outcome: 'cancelled', missedSpeech: 'Please try again.', resultText: 'Previous answer' });
  assert.deepEqual(f.last(), { enabled: true, text: 'Please try again.', review: false });
  f.notify({ outcome: 'cancelled', detail: 'Private internal detail' });
  assert.equal(f.last().text, '');
  f.notify({ outcome: 'timed-out', resultText: 'Incomplete answer', detail: 'This stage timed out.' });
  assert.equal(f.last().text, 'This stage timed out.');
  f.restore();
  assert.equal(f.last().text, '');
});

test('the corner never takes over a busy session or a spoken answer in progress', async () => {
  const f = fixture();
  for (const key of ['active', 'desktop', 'live']) {
    f.state[key] = true;
    await f.receive('Open Notepad');
    f.state[key] = false;
  }
  for (const state of ['listening', 'thinking', 'speaking']) {
    f.context.currentState = state;
    await f.receive('Pause it');
  }
  Object.assign(f.context, { currentState: 'listening', followUpTimer: 7, hasSpokenDuringRecording: true });
  await f.receive('Pause it');
  assert.equal(f.commands.length, 0);
  f.context.hasSpokenDuringRecording = false;
  await f.receive('  Pause it.  ');
  assert.deepEqual(f.commands, [['Pause it.', { fromBubble: true }]]);
});

test('input is bounded, modal confirmations cannot run in the corner, and exception details stay private', async () => {
  const f = fixture();
  for (const text of [null, 1, {}, '   ', 'x'.repeat(1001)]) await f.receive(text);
  f.state.dialog = true;
  await f.receive('Confirm');
  assert.equal(f.last().review, true);
  assert.equal(f.commands.length, 0);
  f.state.dialog = false;
  f.context.processTextCommandWithGemini = async () => { throw Error('Private exception details'); };
  await f.receive('Help');
  assert.ok(f.last().text);
  assert.doesNotMatch(f.last().text, /Private exception/);
});

test('preferences work without a native bridge and remain effective when storage writes fail', () => {
  const f = fixture({ bridge: false });
  f.context.localStorage.setItem = () => { throw Error('Storage unavailable'); };
  f.toggle.checked = false;
  f.toggle.change();
  assert.equal(f.errors.length, 1);
  assert.equal(f.receive, undefined);
  assert.equal(f.messages.length, 0);
});

test('the real typed route completes both local actions, then carries Spotify context into a corner follow-up', async () => {
  const f = fixture({ assistant: true });
  const media = [];
  f.window.electronAPI.mediaControl = async (command, spotifyOnly, level) => {
    media.push([command, spotifyOnly, level]);
    if (command === 'VOLUME_SET') return { ok: true, verified: true, source: 'system', message: 'System volume is 75%.' };
    return { ok: true, verified: true, source: 'spotify', message: command === 'MEDIA_PLAY' ? 'Playing Dawn.' : 'Playback paused.' };
  };
  await f.receive('Play Spotify and raise the volume to 75%.');
  assert.equal(f.last().text, 'Playing Dawn. System volume is 75%.');
  await f.receive('Pause it.');
  assert.equal(f.last().text, 'Playback paused.');
  assert.deepEqual(media.map(([name]) => name), ['MEDIA_PLAY', 'VOLUME_SET', 'MEDIA_PAUSE']);
  assert.equal(media[1][2], 75);
  assert.equal(media[2][1], true);
  assert.deepEqual(f.errors, []);
});

test('the corner shows argument-free progress and Stop belongs to exactly one typed turn', async () => {
  const f = fixture({ assistant: true });
  const actions = [];
  let opened;
  f.window.electronAPI.openApp = name => { actions.push(name); return new Promise(resolve => { opened = resolve; }); };
  f.window.electronAPI.mediaControl = async name => { actions.push(name); return { ok: true, verified: true, message: 'Volume confirmed.' }; };
  const pending = f.receive('Open Spotify and set volume to 75%', 32);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, ['Spotify']);
  assert.deepEqual(f.last(), { enabled: true, progressFor: 32, text: 'Step 1 of 2. Opening the app…' });
  f.stop(31);
  assert.equal(f.window.OlangaTurns.isActive(), true);
  f.stop(32);
  assert.equal(f.window.OlangaTurns.isActive(), false);
  assert.equal(f.context.currentState, 'idle');
  assert.match(f.last().text, /stopped waiting.*may still finish/i);
  const stopped = f.last();
  opened({ ok: true, verified: true, message: 'Late success.' });
  await pending;
  f.stop(32);
  assert.equal(f.last(), stopped);
  assert.deepEqual(actions, ['Spotify']);
  const next = f.context.processTextCommandWithGemini('Open Notepad');
  await new Promise(resolve => setImmediate(resolve));
  f.stop(32);
  assert.equal(f.window.OlangaTurns.isActive(), true);
  opened({ ok: true, verified: true, message: 'Notepad open.' });
  await next;
  assert.equal(f.last().text, 'Notepad open.');
});

test('a muted score question shows what is being checked and then the result', async () => {
  const f = fixture({ assistant: true });
  f.window.electronAPI.readNbaScore = async () => ({ ok: true, verified: true, message: 'The Warriors lead the Lakers.' });
  await f.receive('How are the Warriors doing?', 83);
  assert.deepEqual(f.messages.filter(item => item.progressFor === 83).map(item => item.text), ['Checking ESPN…']);
  assert.equal(f.last().text, 'The Warriors lead the Lakers.');
});

test('a muted pending reply updates its step label once and ends with the verified result', async () => {
  const f = fixture({ assistant: true });
  f.window.electronAPI.openApp = async () => ({ ok: true, verified: true, message: 'Spotify is open.' });
  f.window.electronAPI.mediaControl = async () => ({ ok: true, verified: true, message: 'Volume confirmed.' });
  await f.receive('Open Spotify and set volume to 60%', 87);
  assert.deepEqual(f.messages.filter(item => item.progressFor === 87).map(item => item.text),
    ['Step 1 of 2. Opening the app…', 'Step 2 of 2. Checking Windows volume…']);
  assert.equal(f.last().text, 'Spotify is open. Volume confirmed.');
  f.stop(87);
  assert.equal(f.last().text, 'Spotify is open. Volume confirmed.');
});

test('a typed corner question can confirm a memory correction without activating the microphone', async () => {
  const f = fixture({ assistant: true });
  f.window.OlangaWorkspace.rememberFact('I live in Seattle');
  await f.receive('I now live in Portland');
  assert.match(f.last().text, /Should I replace/);
  assert.equal(f.last().review, false);
  assert.equal(f.context.currentState, 'idle');
  assert.equal(f.state.micStarts, 0);
  await f.receive('yes');
  assert.equal(f.window.OlangaWorkspace.snapshot().facts[0].text, 'I live in Portland');
  assert.equal(f.state.micStarts, 0);
  assert.deepEqual(f.errors, []);
});

test('opening a routine retains its specific step summary instead of replacing it with a generic review notice', async () => {
  const f = fixture({ assistant: true });
  const summary = 'Ready to run Focus. Start timer: 25 minutes; Add task: Review comments. Say run selected steps or cancel.';
  const requested = [];
  f.window.reviewOlangaRoutine = async name => {
    requested.push(name);
    f.state.dialog = true;
    return { ok: true, message: summary };
  };
  await f.receive('Run my Focus routine.');
  assert.deepEqual(requested, ['Focus']);
  assert.equal(f.window.OlangaTurns.snapshot().outcome, 'awaiting-input');
  assert.equal(f.window.OlangaTurns.snapshot().resultText, summary);
  assert.deepEqual(f.last(), { enabled: true, text: summary, review: true });
  assert.equal(f.messages.filter(m => m.text).length, 1);
  assert.equal(f.state.micStarts, 0);
  assert.deepEqual(f.errors, []);
});

test('desktop tasks require an in-app review even before the native dialog has appeared', async () => {
  const f = fixture({ assistant: true });
  const goals = [];
  f.window.OlangaDesktop.start = goal => goals.push(goal);
  await f.receive('Desktop task: Shorten the draft');
  assert.deepEqual(goals, ['Shorten the draft']);
  assert.equal(f.last().review, true);
  assert.match(f.last().text, /confirmation/);
  assert.equal(f.window.OlangaTurns.snapshot().outcome, 'awaiting-input');
  assert.equal(f.state.micStarts, 0);
});

// Run the isolated overlay renderer without Electron or a real display.
function corner() {
  const calls = [], elements = new Map();
  let snapshot;
  function element(id) {
    if (!elements.has(id)) {
      const node = {
        value: '', dataset: {}, style: { setProperty() {} }, classList: { toggle() {} },
        contains: () => false, setAttribute() {}, replaceChildren() {},
        addEventListener(type, fn) { this[type] = fn; },
        focus() { document.activeElement = this; },
        querySelector: selector => element(id + ' ' + selector)
      };
      elements.set(id, node);
    }
    return elements.get(id);
  }
  const document = Object.assign(element('document'), {
    documentElement: element('root'), body: element('body'), getElementById: element,
    hasFocus: () => true, activeElement: null
  });
  const window = {
    addEventListener() {},
    olangaSideLight: {
      ready() {}, onSnapshot(fn) { snapshot = fn; },
      sendReply(id, text) { calls.push(['send', id, text]); },
      stopReply(id) { calls.push(['stop', id]); },
      openReply(id) { calls.push(['open', id]); },
      dismissReply(id) { calls.push(['dismiss', id]); }
    }
  };
  const code = fs.readFileSync(path.join(__dirname, '../../status-indicator.js'), 'utf8');
  vm.runInNewContext(code, { window, document, clearTimeout }, { filename: 'status-indicator.js' });
  function show(reply, visible = true, hasQuietReply = !!reply) {
    const geometry = { reply: { x: 20, y: 25, width: 280, height: 150 } };
    snapshot({ state: 'idle', quietEnabled: true, visible, reply, geometry, hasQuietReply });
  }
  return { element, show, calls, document };
}

test('corner presents plain text without seizing focus, preserves a draft during temporary hiding, and clears it on dismissal', () => {
  const f = corner();
  const input = f.element('replyInput'), message = f.element('replyText');
  const reply = { id: 1, text: '<b>Literal text</b>' };
  f.show(reply);
  assert.equal(message.textContent, reply.text);
  assert.equal(f.document.activeElement, null);
  input.value = 'My draft';
  input.input();
  f.show(null, false, true);
  assert.equal(message.textContent, '');
  assert.equal(f.element('quietReply').hidden, true);
  f.show(reply);
  assert.equal(input.value, 'My draft');
  f.document.keydown({ key: 'Escape', preventDefault() {} });
  assert.deepEqual(f.calls, [['dismiss', 1]]);
  f.show(null, false);
  assert.equal(input.value, '');
});

test('progress stays in the existing bubble and stopping cannot trigger a second send', () => {
  const f = corner();
  const stop = f.element('replyStop');
  f.show({ id: 5, text: 'Working…', pending: true });
  assert.equal(stop.hidden, false);
  assert.equal(f.element('replyForm').hidden, true);
  f.show({ id: 5, text: 'Step 2 of 3. Opening the app…', pending: true });
  assert.match(f.element('replyText').textContent, /Step 2/);
  stop.click(); stop.click();
  f.show({ id: 5, text: 'Stopping…', pending: true, stopping: true });
  stop.click();
  f.show({ id: 6, text: 'Stopped.' });
  assert.equal(f.element('replyForm').hidden, false);
  assert.equal(stop.hidden, true);
  stop.click();
  assert.deepEqual(f.calls, [['stop', 5]]);
});

test('only deliberate composition focuses the input, and pending or review bubbles cannot submit a command', () => {
  const f = corner();
  const input = f.element('replyInput'), form = f.element('replyForm');
  const submit = () => form.submit({ preventDefault() {} });
  f.show({ id: 4, text: 'What can I help with?', compose: true });
  assert.equal(f.document.activeElement, input);
  submit();
  input.value = '  How much time is left?  ';
  input.input();
  submit();
  f.show({ id: 5, text: 'Working', pending: true });
  assert.equal(input.readOnly, true);
  assert.equal(input.value, '');
  submit();
  f.show({ id: 6, text: 'Review this task', review: true });
  assert.equal(form.hidden, true);
  input.value = 'yes';
  input.input();
  submit();
  f.element('replyReview').click();
  assert.deepEqual(f.calls, [['send', 4, 'How much time is left?'], ['open', 6]]);
});
