'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = fs.readFileSync(path.join(__dirname, '../../js/productivity.js'), 'utf8');

// Run the review's real click and input handlers with a private clipboard.
function review(text, uncertain, writeText, { signal, mode = 'offline-general' } = {}) {
  const nodes = [];
  class Element extends EventTarget {
    constructor(tag) { super(); this.tag = tag; this.isConnected = true; nodes.push(this); }
    setAttribute(key, value) { this[key] = value; }
    append() {}
    prepend() {}
    before(sibling) { sibling.isConnected = this.isConnected; }
    querySelector() { return new Element('control'); }
    querySelectorAll() { return []; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    remove() { this.isConnected = false; }
    focus() { document.activeElement = this; }
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selection = this.value.slice(start, end);
    }
    select() { this.setSelectionRange(0, this.value.length); }
    click() { this.focus(); this.dispatchEvent(new Event('click')); this.onclick?.(); }
  }
  const window = { electronAPI: {} };
  const memory = new Map();
  const document = { body: new Element('body'), createElement: tag => new Element(tag), querySelector: () => null, getElementById: () => null };
  vm.runInNewContext(renderer, {
    window, navigator: { clipboard: { writeText } },
    document,
    localStorage: { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) },
    OlangaProductivity: require('../../shared/productivity'), OlangaIntents: require('../../shared/fast-intents'),
    OlangaDictation: require('../../shared/dictation')
  });
  window.OlangaWorkspace.preference('speechInput', mode);
  nodes.length = 0;
  const pending = window.reviewOfflineTranscript(text, signal, { uncertain });
  const button = label => nodes.find(node => node.tag === 'button' && node.textContent.startsWith(label));
  const field = tag => nodes.find(node => node.tag === tag);
  return { window, focused: () => document.activeElement, button, pending, hint: field('p'), input: field('textarea'), dialog: field('dialog') };
}

test('review protects unfinished input, including composition, and releases on all exit paths', async () => {
  for (const mode of ['offline', 'offline-general']) for (const end of ['Send request', 'Cancel', 'escape', 'abort']) {
    const controller = new AbortController();
    const { input, button, pending, dialog, window } = review('five minutes', [], async () => {}, { mode, signal: controller.signal });
    const edited = window.hasTranscriptEdits;
    assert.equal(edited(), false);
    input.dispatchEvent(new Event('compositionstart'));
    assert.equal(edited(), true);
    input.dispatchEvent(new Event('compositionend'));
    assert.equal(edited(), false);
    for (const value of ['', 'five minutes', 'fifteen minutes']) {
      input.value = value;
      input.dispatchEvent(new Event('input'));
      assert.equal(edited(), value !== 'five minutes');
    }
    if (end === 'escape') dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    else if (end === 'abort') controller.abort();
    else button(end).click();
    assert.equal(await pending, end === 'Send request' ? 'fifteen minutes' : null);
    assert.equal(edited(), false);
    input.dispatchEvent(new Event('input'));
    assert.equal(edited(), false, 'a detached control cannot block the next recording');
  }
});

test('formatting, corrections and copy preserve the review until the user restores the original', async () => {
  for (const [raw, change, undo] of [
    ['hello comma i will be there period', 'Format text', 'Undo formatting'],
    ['open calculator and said the volume two ninety five percent', 'Use', 'Restore original wording']
  ]) {
    const { input, button, pending, window } = review(raw, [], async () => {});
    assert.equal(window.hasTranscriptEdits(), false);
    button(change).click();
    assert.notEqual(input.value, raw);
    assert.equal(window.hasTranscriptEdits(), true);
    button('Copy text').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(window.hasTranscriptEdits(), true);
    button(undo).click();
    assert.equal(input.value, raw);
    assert.equal(window.hasTranscriptEdits(), false);
    button('Cancel').click();
    assert.equal(await pending, null);
  }
});

test('editing retires stale interruption audio at the first change, even with no intervening mic event', async () => {
  const raw = 'hello comic can we meet question mark';
  const { input, button, window, pending } = review(raw, [1], async () => {});
  let discarded = 0;
  window.OlangaAudioInput = { discardReviewAudio() { assert.equal(window.hasTranscriptEdits(), true); discarded++; } };
  button('Preview commas').click();
  assert.equal(discarded, 1);
  button('Undo formatting').click();
  input.dispatchEvent(new Event('compositionstart'));
  assert.equal(discarded, 2);
  input.value = 'Hello, can we meet?';
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new Event('compositionend'));
  input.value = 'Hello, can we meet tomorrow?';
  input.dispatchEvent(new Event('input'));
  button('Send request').click();
  assert.equal(await pending, 'Hello, can we meet tomorrow?');
  assert.equal(discarded, 2);
  assert.equal(window.hasTranscriptEdits(), false);
});

test('correcting a misheard pair unlocks punctuation without guessing a missing word', async () => {
  for (const [pair, uncertain] of [['comic and', [3]], ['comic in', [3]], ['comic and', []]]) {
    const raw = 'good morning ' + pair + ' we try again this afternoon question mark';
    const { input, button, pending } = review(raw, uncertain, async () => {});
    assert.equal(input.value, raw);
    assert.equal(button('Preview commas'), undefined);
    if (uncertain.length) {
      button('Check').click();
      assert.equal(input.selection, pair.split(' ')[1]);
    }
    const start = raw.indexOf(pair);
    input.setSelectionRange(start, start + pair.length);
    input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText' }));
    const corrected = raw.replace(pair, 'can');
    input.value = corrected;
    input.dispatchEvent(new Event('input'));
    const format = button('Format text');
    assert.ok(format?.isConnected && !format.hidden);
    format.click();
    assert.equal(input.value, 'Good morning, can we try again this afternoon?');
    button('Undo formatting').click();
    assert.equal(input.value, corrected);
    button('Cancel').click();
    assert.equal(await pending, null);
  }
});

test('a suggested greeting comma is optional, reversible and never replaces what was dictated on its own', async () => {
  const original = 'hello comic can you bring the coffee question mark';
  const copied = [];
  const { input, button, window, pending } = review(original, [1], async value => copied.push(value));
  assert.equal(input.value, original);
  assert.equal(window.hasTranscriptEdits(), false);
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  button('Preview commas').click();
  assert.equal(input.value, 'Hello, can you bring the coffee?');
  assert.equal(window.hasTranscriptEdits(), true);
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, [original, 'Hello, can you bring the coffee?']);
  button('Undo formatting').click();
  assert.equal(input.value, original);
  assert.equal(window.hasTranscriptEdits(), false);
  button('Check').click();
  assert.equal(input.selection, 'comic');
  button('Cancel').click();
  assert.equal(await pending, null);
});

test('checking an uncertain opening leaves the full transcript intact for Copy, Send or Cancel', async () => {
  for (const [raw, opening, exit] of [
    ["that don't cancel the timer or change the sound", 'that', 'Send request'],
    ['yeah how many points do the warriors for in the second half', 'yeah', 'Cancel']
  ]) {
    const copied = [];
    const { input, button, pending, dialog, window } = review(raw, [0], async text => copied.push(text));
    button('Check').click();
    assert.deepEqual([input.selectionStart, input.selectionEnd, input.selection], [0, opening.length, opening]);
    button('Copy text').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(copied, [raw]);
    assert.equal(input.value, raw);
    assert.equal(window.hasTranscriptEdits(), false);
    assert.equal(dialog.open, true);
    button(exit).click();
    assert.equal(await pending, exit === 'Cancel' ? null : raw);
  }
});

test('deleting a flagged opening keeps the next check on “not” and preserves the refusal through Copy and Send', async () => {
  const corrected = 'do not share the link until the whole team is ready';
  const copied = [];
  const { input, button, pending } = review('that ' + corrected, [0, 2], async text => copied.push(text));
  button('Check').click();
  assert.equal(input.selection, 'that');
  // Extend the selected word through its following space, then delete it.
  input.setSelectionRange(0, input.selectionEnd + 1);
  input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'deleteContentForward' }));
  input.value = input.value.slice(input.selectionEnd);
  input.setSelectionRange(0, 0);
  input.dispatchEvent(new Event('input'));
  button('Check').click();
  assert.deepEqual([input.selectionStart, input.selectionEnd, input.selection], [3, 6, 'not']);
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, [corrected]);
  button('Send request').click();
  assert.equal(await pending, corrected);
});

test('fixing a literal phrase unlocks formatting and undo keeps the manual correction', async () => {
  const raw = 'the first draft is ready period when can we review a question mark';
  const corrected = raw.replace('review a', 'review it');
  const copied = [];
  const { input, button, pending } = review(raw, [2, 10], async text => copied.push(text));
  assert.equal(button('Format text'), undefined);
  const replace = (start, end, text, composing = false) => {
    input.setSelectionRange(start, end);
    input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText', isComposing: composing }));
    input.value = input.value.slice(0, start) + text + input.value.slice(end);
    input.dispatchEvent(new Event('input'));
  };
  const at = raw.indexOf('a question');
  replace(at, at + 1, 'it');
  assert.equal(input.value, corrected);
  const format = button('Format text');
  assert.ok(format?.isConnected);
  format.click();
  assert.equal(input.value, 'The first draft is ready. When can we review it?');
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, [input.value]);
  button('Undo formatting').click();
  assert.equal(input.value, corrected);
  button('Check').click();
  assert.equal(input.selection, 'draft');
  replace(0, corrected.length, 'open calculator');
  assert.ok(format.hidden || !format.isConnected);
  format.click();
  assert.equal(input.value, 'open calculator');
  replace(0, input.value.length, 'we can meet tomorrow', true);
  assert.ok(format.hidden || !format.isConnected);
  button('Cancel').click();
  assert.equal(await pending, null);
});

test('extra spaces in a manual edit keep punctuation words literal', async () => {
  const raw = 'when can we review a question mark';
  const copied = [];
  const { input, button, pending, hint } = review(raw, [3], async value => copied.push(value));
  const at = raw.indexOf('a question');
  const edit = (start, end, text) => {
    input.setSelectionRange(start, end);
    input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText' }));
    input.value = input.value.slice(0, start) + text + input.value.slice(end);
    input.dispatchEvent(new Event('input'));
  };
  edit(at + 1, at + 1, ' ');
  assert.equal(button('Format text'), undefined);
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(hint.textContent, /Copied/);
  assert.deepEqual(copied, ['when can we review a  question mark']);
  edit(at, at + 1, 'it');
  button('Format text').click();
  assert.equal(input.value, 'When can we review it?');
  button('Undo formatting').click();
  assert.equal(input.value, 'when can we review it  question mark');
  edit(at, at + 2, 'a');
  const stale = button('Format text');
  assert.ok(!stale || stale.hidden);
  stale?.click();
  assert.equal(input.value, 'when can we review a  question mark');
  button('Check').click();
  assert.equal(input.selection, 'review');
  button('Cancel').click();
  assert.equal(await pending, null);
});

test('a literal period in a timetable or bill stays in the copied and submitted text', async () => {
  for (const raw of ['i have a free period after lunch', 'the billing period starts on friday']) {
    const copied = [];
    const { input, button, pending } = review(raw, [], async value => copied.push(value));
    assert.equal(button('Format text'), undefined);
    button('Copy text').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(input.value, raw);
    assert.deepEqual(copied, [raw]);
    button('Send request').click();
    assert.equal(await pending, raw);
  }
});

test('formatting and undo keep the user’s spelling at the start of a sentence', async () => {
  for (const [raw, name, formatted] of [
    ['iphone delivery is on friday period', 'iPhone', 'iPhone delivery is on Friday.'],
    ['please call on friday period ebay sent the label period', 'eBay', 'Please call on Friday. eBay sent the label.'],
    ['i saved it new line icloud Drive', 'iCloud', 'I saved it\niCloud Drive']
  ]) {
    const { input, button, pending } = review(raw, [], async () => {});
    const index = raw.indexOf(name.toLowerCase());
    input.setSelectionRange(index, index + name.length);
    input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText' }));
    const corrected = raw.replace(name.toLowerCase(), name);
    input.value = corrected;
    input.dispatchEvent(new Event('input'));
    button('Format text').click();
    assert.equal(input.value, formatted);
    button('Undo formatting').click();
    assert.equal(input.value, corrected);
    button('Send request').click();
    assert.equal(await pending, corrected);
  }
});

test('formatting and undo preserve a corrected name that sounds like an action', async () => {
  const raw = 'her name is share comma not share period';
  const spelling = 'her name is Cher comma not Share period';
  const { input, button, pending } = review(raw, [], async () => {});
  input.setSelectionRange(0, raw.length);
  input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertFromPaste' }));
  input.value = spelling;
  input.dispatchEvent(new Event('input'));
  const format = button('Format text');
  assert.ok(format?.isConnected && !format.hidden);
  format.click();
  assert.equal(input.value, 'Her name is Cher, not Share.');
  button('Undo formatting').click();
  assert.equal(input.value, spelling);
  button('Cancel').click();
  assert.equal(await pending, null);
});

test('a manual fix without word scores can be formatted but a command or preview cannot revive an old edit', async () => {
  for (const [raw, replacement, offer] of [
    ['the first draft is ready period when can we review a question mark', 'when can we review it question mark', true],
    ['a question mark', 'open spotify period', false],
    ['a question mark', 'the word comma period', false],
    ['open calculator and said the volume two ninety five percent', 'we can meet tomorrow', false]
  ]) {
    const { input, button, pending } = review(raw, [], async () => {});
    input.setSelectionRange(0, raw.length);
    input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertFromPaste' }));
    input.value = replacement;
    input.dispatchEvent(new Event('input'));
    const format = button('Format text');
    assert.equal(!!format?.isConnected && !format.hidden, offer, raw);
    if (offer) {
      format.click();
      assert.equal(input.value, 'When can we review it?');
      input.value = 'I edited the preview.';
      input.dispatchEvent(new Event('input'));
      assert.equal(format.isConnected, false);
      format.click();
      assert.equal(input.value, 'I edited the preview.');
    }
    button('Send request').click();
    assert.equal(await pending, input.value);
  }
});

test('corrections keep the original uncertain numbers visible through Copy and restore word selection on undo', async () => {
  for (const [raw, uncertain, corrected, words] of [
    ['open calculator and said the volume two ninety five percent', [6, 7, 8],
      'Open calculator and set the volume to 95%', ['two', 'ninety', 'five']],
    ['open notepad and started a twenty five minute timer', [5, 6],
      'Open notepad and start a twenty five minute timer', ['twenty', 'five']]
  ]) {
    const copied = [];
    const { button, pending, hint, input, dialog } = review(raw, uncertain, async value => copied.push(value));
    const originalHint = hint.textContent, check = button('Check');
    assert.equal(hint['aria-live'], 'polite');
    assert.equal(dialog['aria-describedby'], hint.id);
    button('Use').click();
    assert.equal(input.value, corrected);
    assert.equal(check.hidden, true);
    for (const word of words) assert.ok(hint.textContent.includes('“' + word + '”'), word);
    button('Copy text').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(copied, [corrected]);
    assert.match(hint.textContent, /Copied/);
    assert.match(hint.textContent, /“five”/);
    assert.equal(dialog.open, true);
    button('Restore original wording').click();
    assert.equal(input.value, raw);
    assert.equal(hint.textContent, originalHint);
    assert.equal(check.hidden, false);
    for (const word of words) { check.click(); assert.equal(input.selection, word); }
    button('Cancel').click();
    assert.equal(await pending, null);
  }
});

function composeValue(input, value, caret) {
  const event = type => Object.assign(new Event(type), { isComposing: true, inputType: 'insertCompositionText' });
  input.dispatchEvent(event('beforeinput'));
  input.value = value;
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(event('input'));
}

test('composing a checked name keeps the other word checks anchored through Copy and Send', async () => {
  const raw = 'i told lynn not to meet lynn at five';
  const copied = [];
  const { input, button, pending, window } = review(raw, [2, 3, 6, 8], async value => copied.push(value));
  const check = button('Check');
  check.click();
  const start = input.selectionStart;
  assert.equal(start, raw.indexOf('lynn'));
  input.dispatchEvent(new Event('compositionstart'));
  for (const candidate of ['l', 'lin', '林']) {
    composeValue(input, raw.replace('lynn', candidate), start + candidate.length);
    assert.equal(window.hasTranscriptEdits(), true);
    assert.equal(check.disabled, true);
  }
  input.dispatchEvent(new Event('compositionend'));
  const corrected = 'i told 林 not to meet lynn at five';
  assert.equal(input.value, corrected);
  assert.equal(check.isConnected, true);
  assert.equal(check.disabled, false);
  for (const word of ['not', 'lynn', 'five', 'not']) {
    check.click();
    assert.deepEqual([input.selectionStart, input.selection], [corrected.indexOf(word), word]);
  }
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, [corrected]);
  button('Send request').click();
  assert.equal(await pending, corrected);
  assert.equal(window.hasTranscriptEdits(), false);
});

test('cancelling a composition keeps checks and the next ordinary edit uses its own selection', async () => {
  const raw = 'i told lynn not to leave at five period';
  const { input, button, pending, window } = review(raw, [2, 3, 7], async () => {});
  const check = button('Check'), format = button('Format text');
  check.click();
  input.dispatchEvent(new Event('compositionstart'));
  composeValue(input, raw.replace('lynn', 'lin'), 10);
  assert.equal(format.disabled, true);
  composeValue(input, raw, 11);
  input.dispatchEvent(new Event('compositionend'));
  assert.equal(window.hasTranscriptEdits(), false);
  assert.equal(format.disabled, false);
  assert.equal(check.isConnected, true);
  check.click();
  assert.equal(input.selection, 'not');
  const at = raw.indexOf('five');
  input.setSelectionRange(at, at + 4);
  input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText' }));
  input.value = raw.replace('five', 'six');
  input.dispatchEvent(new Event('input'));
  check.click();
  assert.equal(input.selection, 'lynn');
  format.click();
  assert.equal(input.value, 'I told lynn not to leave at six.');
  button('Undo formatting').click();
  assert.equal(input.value, raw.replace('five', 'six'));
  button('Cancel').click();
  assert.equal(await pending, null);
});

test('a composition outside its selection or over a preview retires all stale tools', async () => {
  for (const preview of [false, true]) {
    const raw = 'i told lynn not to leave at five period';
    const { input, button, pending, window } = review(raw, [2, 3, 7], async () => {});
    const check = button('Check'), format = button('Format text');
    if (preview) format.click();
    const start = input.value.indexOf('lynn');
    input.setSelectionRange(start, start + 4);
    input.dispatchEvent(new Event('compositionstart'));
    const changed = preview ? 'I told 林 not to leave at five.' : 'we told 林 not to leave at six period';
    composeValue(input, changed, start + 1);
    input.dispatchEvent(new Event('compositionend'));
    assert.equal(window.hasTranscriptEdits(), true);
    assert.equal(check.isConnected, false);
    assert.equal(format.isConnected, false);
    format.click();
    assert.equal(input.value, changed);
    button('Send request').click();
    assert.equal(await pending, changed);
  }
});

test('manual composition retires preview warnings and preserves exactly the edited text', async () => {
  const { button, pending, hint, input } = review('i will not send the file at five period', [2, 7], async () => { throw Error('blocked'); });
  const originalHint = hint.textContent;
  button('Format text').click();
  assert.equal(input.value, 'I will not send the file at five.');
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.selection, input.value);
  assert.match(hint.textContent, /Ctrl\+C/);
  assert.match(hint.textContent, /“not”.*“five”/);
  input.dispatchEvent(Object.assign(new Event('beforeinput'), { isComposing: true, inputType: 'insertCompositionText' }));
  input.value = 'I will not send 林 the file at 5.';
  input.dispatchEvent(new Event('input'));
  assert.equal(hint.textContent, originalHint);
  button('Send request').click();
  assert.equal(await pending, 'I will not send 林 the file at 5.');
});

test('a correction without uncertain words keeps the ordinary review hint', async () => {
  const { button, pending, hint } = review('set my volume two forty percent', []);
  const originalHint = hint.textContent;
  button('Use').click();
  assert.equal(hint.textContent, originalHint);
  button('Send request').click();
  assert.equal(await pending, 'Set my volume to 40%');
});

test('a late Copy result cannot restore an uncertain preview after a manual correction', async () => {
  let finishCopy;
  const { button, pending, hint, input } = review('set my volume two forty percent', [4],
    () => new Promise(resolve => { finishCopy = resolve; }));
  const originalHint = hint.textContent, copy = button('Copy text');
  const edit = button('Use');
  edit.click();
  assert.match(hint.textContent, /“forty”/);
  copy.click();
  input.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText' }));
  input.value = 'Set my volume to 45%';
  input.dispatchEvent(new Event('input'));
  finishCopy();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hint.textContent, originalHint);
  assert.equal(copy.disabled, false);
  assert.equal(edit.isConnected, false);
  button('Send request').click();
  assert.equal(await pending, 'Set my volume to 45%');
});

test('a late Copy failure leaves a newer word check, insertion point or focused control alone', async () => {
  for (const interaction of ['check', 'cursor', 'button', 'composition', 'undo']) {
    let failCopy;
    const raw = 'set my volume two forty percent';
    const { button, pending, hint, input, focused } = review(raw, [4],
      () => new Promise((_resolve, reject) => { failCopy = () => reject(Error('blocked')); }));
    const copy = button('Copy text');
    copy.click();
    assert.equal(copy.disabled, true);
    if (interaction === 'check') button('Check').click();
    if (interaction === 'cursor') input.setSelectionRange(5, 5);
    if (interaction === 'button') button('Cancel').focus();
    if (interaction === 'composition') input.dispatchEvent(new Event('compositionstart'));
    if (interaction === 'undo') {
      button('Use').click();
      button('Restore original wording').click();
    }
    const before = [focused(), input.selectionStart, input.selectionEnd];
    failCopy();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([focused(), input.selectionStart, input.selectionEnd], before, interaction);
    assert.notEqual(input.selection, raw);
    if (interaction === 'check') assert.equal(input.selection, 'forty');
    assert.equal(copy.disabled, false);
    assert.doesNotMatch(hint.textContent, /copy the selected text/i);
    button('Cancel').click();
    assert.equal(await pending, null);
  }
});

test('a pending clipboard write cannot refocus or update a dismissed dictation', async () => {
  for (const blocked of [true, false]) {
    let finish;
    const { button, pending, hint, input, focused } = review('see you at five', [],
      () => new Promise((resolve, reject) => { finish = blocked ? reject : resolve; }));
    const before = hint.textContent;
    button('Copy text').click();
    button('Cancel').click();
    assert.equal(await pending, null);
    const afterCancel = focused();
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(focused(), afterCancel);
    assert.equal(hint.textContent, before);
    assert.notEqual(input.selection, input.value);
  }
});

test('a long preview limits the warning, never the copied text or the original word checks', async () => {
  const raw = 'i will call Sam ' + 'one '.repeat(195) + 'today';
  const formatted = 'I' + raw.slice(1) + '.';
  const copied = [];
  const { button, pending, hint, input } = review(raw, Array.from({ length: 200 }, (_, i) => i), async text => copied.push(text));
  const originalHint = hint.textContent;
  button('Format text').click();
  assert.equal(input.value, formatted);
  assert.match(hint.textContent, /“Sam”.*and 196 more.*Undo formatting/);
  assert.ok(hint.textContent.length < 250);
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(hint.textContent, /Copied.*196 more.*Undo formatting/);
  button('Undo formatting').click();
  assert.equal(input.value, raw);
  assert.equal(hint.textContent, originalHint);
  const check = button('Check');
  for (let i = 0; i < 200; i++) check.click();
  assert.equal(input.selection, 'today');
  button('Copy text').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, [formatted, raw]);
  button('Cancel').click();
  assert.equal(await pending, null);
});

test('an oversized uncertain word is counted without quoting a misleading fragment', async () => {
  const raw = 'i will call ' + 'x'.repeat(600) + ' tomorrow';
  const { button, pending, hint, input } = review(raw, [3]);
  button('Format text').click();
  assert.match(hint.textContent, /1 word\b.*Undo formatting/);
  assert.doesNotMatch(hint.textContent, /xxx/);
  button('Undo formatting').click();
  assert.equal(input.value, raw);
  button('Cancel').click();
  assert.equal(await pending, null);
});

test('a correction with many uncertain words keeps the amount and names the right undo control', async () => {
  const raw = 'open calculator and said the volume two ninety five percent';
  const { button, pending, hint, input } = review(raw, [0, 1, 3, 5, 6, 7, 8]);
  button('Use').click();
  assert.match(hint.textContent, /“ninety”.*“five”.*and 3 more.*Restore original wording/);
  assert.doesNotMatch(hint.textContent, /Check names/);
  assert.match(hint.textContent, /in the original\./);
  assert.ok(hint.textContent.length < 250);
  button('Restore original wording').click();
  assert.equal(input.value, raw);
  button('Cancel').click();
  assert.equal(await pending, null);
});
