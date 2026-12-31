'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { format, previewCommas, uncertainRanges, remapWordChecks } = require('../../shared/dictation');
const { parse, suggestDictationCorrection } = require('../../shared/fast-intents');

test('dictated punctuation, line breaks and sentence case can be previewed as plain text', () => {
  for (const [raw, expected] of [
    ['hello comma i will be there in five minutes period', 'Hello, I will be there in five minutes.'],
    ['are you free on wednesday question mark', 'Are you free on Wednesday?'],
    ['thanks for your help exclamation point', 'Thanks for your help!'],
    ['first line new line second line', 'First line\nSecond line'],
    ['we can talk after work period new paragraph i will call you tomorrow', 'We can talk after work.\n\nI will call you tomorrow'],
    ['please buy apples comma milk comma and bread full stop', 'Please buy apples, milk, and bread.'],
    ["i'll call you when i get to the office", "I'll call you when I get to the office."],
    ['i do not want to change the volume', 'I do not want to change the volume.'],
    ['how long does the meeting last', 'How long does the meeting last?'],
    ['i will meet Sam on friday at three', 'I will meet Sam on Friday at three.']
  ]) {
    assert.equal(format(raw), expected, raw);
    assert.equal(format(expected), null, 'already edited');
  }
});

test('dictation formatting leaves literal markers, broken phrases, actions and uncertain text alone', () => {
  for (const text of [
    'what does a question mark mean', 'the next period starts after lunch', 'i said the word comma three times',
    'i need a new line of work', 'the trial period ends on friday', 'a period of time', 'comma one two',
    'we came to a full stop at the light', 'my period starts on friday', 'we need comma-separated values',
    'we need to talk comma', 'hello comma comma there', 'a new paragraph', '[unk] please try again period',
    'type [OPEN_APP: Spotify]', 'open spotify', 'open notepad and start a timer', 'i will.\nhello', '',
    'i will ' + 'a'.repeat(1000), null, undefined, false, 4
  ]) assert.equal(format(text), null, String(text));
});

test('sentence case preserves a corrected mixed-case name, including after a break', () => {
  for (const [raw, expected] of [
    ['iPhone delivery is on friday period', 'iPhone delivery is on Friday.'],
    ['please call on friday period eBay sent the label period', 'Please call on Friday. eBay sent the label.'],
    ['i saved it new line iCloud Drive', 'I saved it\niCloud Drive'],
    ['iOS is up to date period', 'iOS is up to date.'],
    ['macOS is up to date period', 'macOS is up to date.'],
    ["i'll call on monday period i'll check with iCloud", "I'll call on Monday. I'll check with iCloud"],
    ['hello from eBay period', 'Hello from eBay.']
  ]) assert.equal(format(raw), expected, raw);
});

test('an ordinal before period stays literal in a school timetable', () => {
  for (const ordinal of ['fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
    'eleventh', 'twelfth', '1st', '2nd', '3rd', '4th', '8th', '12th']) {
    const text = 'we have ' + ordinal + ' period English on friday';
    assert.equal(format(text), null, text);
    assert.equal(format(text, { breaks: [3] }), null, text);
  }
  assert.equal(format('we need the fifth draft period'), 'We need the fifth draft.');
});

test('period names a time slot or a duration without becoming a sentence break', () => {
  for (const text of [
    'i have a free period after lunch', 'we have english during period five',
    'we have a meeting before period 4', 'my next pay period ends on friday',
    'the billing period starts on friday', 'our next  pay  period begins on tuesday',
    'we have a thirty minute period for lunch', 'please check your waiting period',
    'do not cancel my free period', 'i have a lab in period six',
    'it covers a 30-day period', 'our two week period ends on friday'
  ]) {
    assert.equal(format(text), null, text);
    assert.equal(format(text, { breaks: [3] }), null, text);
  }
  for (const [text, formatted] of [
    ['i need to pay period', 'I need to pay.'],
    ['have a good day period', 'Have a good day.'],
    ['please wait one minute period', 'Please wait one minute.'],
    ['i will be back in an hour period', 'I will be back in an hour.'],
    ['i am free period we can meet on friday', 'I am free. We can meet on Friday'],
    ['i will check in period we can meet later', 'I will check in. We can meet later'],
    ['i am waiting period can you call me question mark', 'I am waiting. Can you call me?'],
    ['we can review billing period i will call tomorrow', 'We can review billing. I will call tomorrow']
  ]) assert.equal(format(text), formatted, text);
});

test('a space left by editing cannot turn literal punctuation into a command to format', () => {
  for (const raw of [
    'my  period starts on friday', 'i typed a   comma in the title',
    'when can we review a  question mark', 'i need a  new line of work',
    'we receive comma   separated values', 'the cooling  off period ends today',
    'please replace comma    with period', 'we have one period  of training'
  ]) {
    assert.equal(format(raw), null, raw);
    assert.equal(format(raw, { breaks: [2] }), null, raw);
  }
  assert.equal(format('i  will be home period'), 'I  will be home.');
  assert.equal(format('when can we review it  question mark'), 'When can we review it?');
});

test('previews protect numbers, names and literal punctuation through decoder pauses', () => {
  for (const raw of [
    'the invoice total is 18 period 65 dollars', 'i will pay 12 comma 345 dollars',
    'the invoice total is eighteen period sixty five dollars', 'my code is 49 full stop nine',
    'i will pay twelve comma 345 dollars', 'i owe twenty-five period fifty',
    'we used a three-period average', "we recorded each period's end", 'i work at new line cinema',
    'the warranty period starts on tuesday', 'we have a cooling-off period before cancelling',
    'we can review it during fourth period', 'i need to replace comma with period'
  ]) {
    assert.equal(format(raw), null, raw);
    assert.equal(format(raw, { breaks: [3] }), null, raw);
  }
  assert.equal(format('i will call Sam at 12 period'), 'I will call Sam at 12.');
  assert.equal(format('one comma two comma and three period'), 'One, two, and three.');
  assert.equal(format('chapter one comma two comma six comma or ten period'), 'Chapter one, two, six, or ten.');
  assert.equal(format('the value is 18 comma 345 comma and six cents'), null);
  assert.equal(format('the value is six comma nine'), null);
  assert.equal(format('we need 12 apples comma milk and bread period'), 'We need 12 apples, milk and bread.');
  assert.equal(format('send invoice 18 new line total 65 dollars'), 'Send invoice 18\nTotal 65 dollars');
});

test('conversational previews punctuate the question after a greeting and respect explicit marks', () => {
  for (const [raw, expected] of [
    ['hello could you call me on friday', 'Hello, could you call me on Friday?'],
    ['hi how are you', 'Hi, how are you?'],
    ['good morning did you get my message', 'Good morning, did you get my message?'],
    ["thanks i'll call you on tuesday", "Thanks, I'll call you on Tuesday."],
    ['would you like to meet after work', 'Would you like to meet after work?'],
    ['does this time work for you', 'Does this time work for you?'],
    ['hello comma can we talk tomorrow period', 'Hello, can we talk tomorrow.'],
    ['hello i will be there in five minutes period', 'Hello, I will be there in five minutes.'],
    ['good morning can we talk question mark', 'Good morning, can we talk?'],
    ['hello how are you full stop', 'Hello, how are you.'],
    ['hi please call tomorrow exclamation point', 'Hi, please call tomorrow!'],
    ['hello Sam can we talk question mark', 'Hello Sam can we talk?'],
    ['hi we can meet comma if it works period', 'Hi we can meet, if it works.'],
    ['hello Sam and welcome back', 'Hello Sam and welcome back.']
  ]) {
    assert.equal(format(raw), expected, raw);
    assert.equal(format(expected), null);
  }
  assert.equal(format('hi    can we'), null);
});

test('optional comma previews use word confidence and the surrounding spoken punctuation', () => {
  for (const [text, uncertain, expected] of [
    ['hello karma i will call tomorrow period', [1], 'Hello, I will call tomorrow.'],
    ['thanks calmer could you call me question mark', [1], 'Thanks, could you call me?'],
    ['please buy apples karma milk calmer and bread period', [3, 5], 'Please buy apples, milk, and bread.'],
    ['please buy apples com a milk calmer and bread period', [3, 4, 6], 'Please buy apples, milk, and bread.']
  ]) {
    assert.equal(previewCommas(text, { uncertain }), expected);
    assert.equal(previewCommas(text, { uncertain: [] }), null);
    assert.equal(previewCommas(text), null);
  }
  for (const [text, uncertain] of [
    ['hello karma how are you', [1]], ['hello Karma i will call tomorrow period', [1]],
    ['hello comma i feel calmer today period', [4]], ['hello karma is a name period', [1]],
    ['hello karma i will call tomorrow period', [0]], ['hello com a we are home period', [1]],
    ['hi karma i said the word comma period', [1]], ['i was calmer after work period', [2]],
    ['hello karma i know this period', [1, 1]], ['karma', [0]], [null, [1]]
  ]) assert.equal(previewCommas(text, { uncertain }), null, String(text));
});

test('a comma before can or could needs a single uncertain sound and a complete spoken question', () => {
  for (const [text, expected, index] of [
    ['good morning comic can we try again this afternoon question mark', 'Good morning, can we try again this afternoon?', 2],
    ['hello comic can you bring the coffee question mark', 'Hello, can you bring the coffee?', 1],
    ['thank you comic could i borrow your pen question mark', 'Thank you, could I borrow your pen?', 2]
  ]) {
    for (const word of [undefined, 'karma', 'comma', 'calmer']) {
      const evidence = { uncertain: [index], alternative: word ? { index, word } : null, breaks: [] };
      const original = JSON.stringify(evidence);
      assert.equal(previewCommas(text, evidence), expected);
      assert.equal(JSON.stringify(evidence), original);
    }
    for (const evidence of [undefined, {}, { uncertain: [] }, { uncertain: [index + 1] },
      { uncertain: [index, index + 1] }, { uncertain: [index], breaks: [index] },
      { uncertain: [index], alternative: { index, word: 'book' } },
      { uncertain: [index], alternative: { index: index + 1, word: 'comma' } }]) {
      assert.equal(previewCommas(text, evidence), null);
    }
    assert.match(format(text), /comic/);
  }
  for (const raw of ['hello comic books are fun period', 'hello comic can we question mark',
    'hello Comic can we talk question mark', 'hello comic can we use the word comma question mark',
    'hello comic can we meet new line tomorrow question mark', 'hello comic can we meet',
    'hello comic can you read the word period question mark', 'the comic can we talk question mark',
    'hello not can we talk question mark', 'hello comic can we go period']) {
    assert.equal(previewCommas(raw, { uncertain: [1] }), null, raw);
  }
});

test('a noisy greeting can offer a reversible comma without changing ordinary words', () => {
  const uncertain = [1];
  for (const word of ['comment', 'common', 'calm']) {
    const raw = 'hello ' + word + ' i will be there in five minutes period';
    assert.equal(previewCommas(raw, { uncertain }), 'Hello, I will be there in five minutes.');
    assert.equal(previewCommas(raw), null);
    assert.equal(previewCommas(raw, { uncertain: [2] }), null);
    assert.equal(format(raw), 'Hello ' + word + ' I will be there in five minutes.');
    assert.equal(previewCommas(raw.replace(' period', ''), { uncertain }), null);
  }
  assert.equal(previewCommas('hello comment i want calmer and bread period', { uncertain: [1, 4] }), null);
  assert.equal(previewCommas('hello common i need help period', { uncertain: [1, 3] }), null);
  for (const raw of ['hello Common i will call you period', 'hello comment on this period',
    'hi common sense is useful period', 'please comment i will read it period',
    'hello calm down please period', 'hi Calm i can help period', 'please calm i am here period',
    'hello calm and quiet period', 'hello can i will be there period',
    'hello comment i said the word comma period', 'please common milk comment and tea period']) {
    assert.equal(previewCommas(raw, { uncertain: [1] }), null, raw);
  }
});

test('a spoken ending can coexist with a natural sentence break or a corrected capital', () => {
  const text = 'we can leave after work are you coming on friday question mark';
  assert.equal(format(text, { breaks: [5] }), 'We can leave after work. Are you coming on Friday?');
  assert.equal(format(text), 'We can leave after work are you coming on Friday?');
  assert.equal(format('I will call after work period can we meet on tuesday', { breaks: [6] }),
    'I will call after work. Can we meet on Tuesday?');
  assert.equal(format('Could we move it to friday'), 'Could we move it to Friday?');
  assert.equal(format('I said the word comma three times'), null);
  assert.equal(format('The next period starts tomorrow'), null);
  assert.equal(format('i will call you comma can we meet on friday question mark', { breaks: [5] }),
    'I will call you, can we meet on Friday?');
  assert.equal(format('we can talk after work period new paragraph i will call tomorrow', { breaks: [6] }),
    'We can talk after work.\n\nI will call tomorrow');
  assert.equal(format('hello comma i will call tomorrow period', { breaks: [3] }),
    'Hello, I will call tomorrow.');
  assert.equal(format('what does a question mark mean', { breaks: [3] }), null);
});

test('multiple natural sentences can use confirmed decoder breaks without splitting fragments', () => {
  const raw = 'we can leave after work are you coming on friday';
  assert.equal(format(raw, { breaks: [5] }), 'We can leave after work. Are you coming on Friday?');
  assert.equal(format(raw), 'We can leave after work are you coming on Friday.');
  assert.equal(format('i will meet you after school', { breaks: [4] }), 'I will meet you after school.');
  assert.equal(format('do not open it', { breaks: [2] }), null);
  assert.equal(format('hello comma i will call tomorrow period', { breaks: [3] }), 'Hello, I will call tomorrow.');
  for (const breaks of [[0], [-1], [17], ['5'], [5, 5], [5, 4]]) assert.equal(format(raw, { breaks }), null);
});

test('a decoder pause cannot separate a negation from the statement it qualifies', () => {
  for (const lead of ['i do not think', "i really don't think", 'i never said that', 'i cannot believe that']) {
    const raw = lead + ' we should send the updated file today';
    assert.equal(format(raw, { breaks: [4] }), format(raw), raw);
    assert.equal(format(raw + ' period', { breaks: [4] }), format(raw), raw);
  }
  assert.equal(format('i do not agree period should we talk on friday', { breaks: [5] }),
    'I do not agree. Should we talk on Friday?');
});

test('a pause cannot split a condition or an informally transcribed refusal into a new instruction', () => {
  const leads = [
    'i really dont think', 'i really don t think', 'i didnt tell you', 'we wouldnt usually suggest', 'we didn t say',
    'i really don \' t think', 'we really shouldn t suggest', 'i really cant say', 'i really wont say',
    'i will pay five hundred only if', 'we should wait until', 'the plan works unless',
    'we need to know whether', 'i will reply when', 'i am calling because', 'we have a problem if'
  ];
  for (const lead of leads) {
    const text = lead + ' you send the invoice first';
    const split = { breaks: [lead.split(' ').length] };
    for (const ending of ['', ' period']) {
      assert.equal(format(text + ending, split), format(text + ending), text);
    }
  }
  assert.equal(format('i didnt agree to pay period should we talk on monday', { breaks: [6] }),
    'I didnt agree to pay. Should we talk on Monday?');
  assert.equal(format('we went to the event how was the concert', { breaks: [5] }),
    'We went to the event. How was the concert?');
});

test('a word check selects the original token even after repeated or long words', () => {
  const heard = "i'll  see   you after lunch after work";
  assert.deepEqual(uncertainRanges(heard, { uncertain: [0, 5] }), [
    { index: 0, start: 0, end: 4, word: "i'll" }, { index: 5, start: 28, end: 33, word: 'after' }
  ]);
  for (const uncertain of [null, [5, 1], [-1], [4, 4], [100], [0.1], ['0']]) {
    assert.deepEqual(uncertainRanges(heard, { uncertain }), []);
  }
});

test('correcting one occurrence preserves only untouched whole words and their positions', () => {
  const raw = 'hello hello i will call you on friday period';
  const checks = uncertainRanges(raw, { uncertain: [0, 1, 7] });
  const replace = (start, end, text) => {
    const value = raw.slice(0, start) + text + raw.slice(end);
    const kept = remapWordChecks(raw, value, checks, { start, end, type: 'insertText' });
    return kept.map(r => [r.index, r.start, value.slice(r.start, r.end)]);
  };
  assert.deepEqual(replace(0, 6, ''), [[1, 0, 'hello'], [7, 25, 'friday']]);
  assert.deepEqual(replace(6, 12, ''), [[0, 0, 'hello'], [7, 25, 'friday']]);
  assert.deepEqual(replace(6, 11, 'friend'), [[0, 0, 'hello'], [7, 32, 'friday']]);
  assert.deepEqual(replace(6, 6, '🙂 '), [[0, 0, 'hello'], [1, 9, 'hello'], [7, 34, 'friday']]);
  assert.deepEqual(replace(4, 7, ''), [[7, 28, 'friday']]);
  assert.deepEqual(replace(5, 6, ''), [[7, 30, 'friday']]);
  assert.deepEqual(replace(1, 1, 'e'), [[1, 7, 'hello'], [7, 32, 'friday']]);
  assert.deepEqual(replace(0, raw.length, 'hello'), []);
});

test('deletion direction and the original selection anchor each subsequent check', () => {
  const raw = 'see you you today';
  const checks = uncertainRanges(raw, { uncertain: [1, 2, 3] });
  const cut = (type, start) => remapWordChecks(raw, 'see you today', checks, { start, end: start, type });
  assert.deepEqual(cut('deleteWordBackward', 8).map(r => r.index), [2, 3]);
  assert.deepEqual(cut('deleteWordForward', 8).map(r => r.index), [1, 3]);
  const after = remapWordChecks('see you today', 'see you next week', cut('deleteWordForward', 8),
    { start: 8, end: 13, type: 'insertText' });
  assert.deepEqual(after, [checks[0]]);
  for (const selection of [null, { start: -1, end: 5 }, { start: 8, end: 5 }, { start: 4, end: 48 },
    { start: 4, end: 4, type: 'historyUndo' }, { start: 12, end: 17 }]) {
    assert.equal(remapWordChecks(raw, 'see you today', checks, selection), null);
  }
  assert.equal(remapWordChecks(raw, 'x'.repeat(1001), checks, { start: 0, end: raw.length }), null);
});

test('only a matching low-confidence browser revision can restore a prior score query', () => {
  const heard = 'open the warriors box score on e s p n in crow';
  const index = heard.split(' ').length - 1;
  const review = { uncertain: [index], alternative: { index, word: 'chrome' } };
  assert.equal(parse(heard), null);
  const edit = suggestDictationCorrection(heard, {}, review);
  assert.equal(edit, 'Open the warriors box score on ESPN in Chrome');
  assert.equal(parse(edit)[0].command, '[OPEN_BOX_SCORE: gs, chrome, latest]');
  assert.equal(parse(heard), null);
  for (const data of [undefined, {}, { ...review, uncertain: [] }, { ...review, alternative: { index: 1, word: 'chrome' } },
    { ...review, alternative: { index, word: 'edge' } }, { ...review, alternative: { index, word: 'calculator' } }]) {
    assert.equal(suggestDictationCorrection(heard, {}, data), null);
  }
  for (const extra of ['do not ', 'only ', 'if i say ', 'remember ', 'type ', "don't "]) {
    const input = extra + heard;
    const i = input.split(' ').length - 1;
    assert.equal(suggestDictationCorrection(input, {}, { uncertain: [i], alternative: { index: i, word: 'chrome' } }), null);
  }
});

test('extra review edits preserve the app, the exact level or duration, and any conditions', () => {
  for (const [heard, expected, commands] of [
    ['play spotify and said my windows volume two fifty percent', 'Play Spotify and set my windows volume to 50%', ['[MEDIA_PLAY]', '[VOLUME_SET: 50]']],
    ['put spot of i on and started twenty five minute timer', 'Put Spotify on and start a twenty five minute timer', ['[MEDIA_PLAY]', '[SET_TIMER: 1500, Timer]']],
    ['open spot of i for me and raise the volume two seventy five percent please', 'Open Spotify for me and raise the volume to 75%', ['[OPEN_APP: Spotify]', '[VOLUME_SET: 75]']],
    ['set the pc volume two forty percent', 'Set the pc volume to 40%', ['[VOLUME_SET: 40]']]
  ]) {
    assert.equal(parse(heard), null);
    const edit = suggestDictationCorrection(heard);
    assert.equal(edit, expected);
    assert.deepEqual(parse(edit).map(a => a.command), commands);
    assert.equal(parse(heard), null);
  }
  for (const text of [
    'play spotify and said my volume two percent', 'play spotify and said my volume two hundred percent',
    'put spot of i on if i ask', 'play spot if i for me', 'put spot of i on and started a thirty minute timer tomorrow',
    'never put spot of i on', 'put on spot of i and no timer', 'open chrome and started a timer for tomorrow',
    'play spot of i unless i say stop', 'reset the pc volume two twenty percent', 'play spotify and said my volume two ten percent and send'
  ]) assert.equal(suggestDictationCorrection(text), null, text);
});
