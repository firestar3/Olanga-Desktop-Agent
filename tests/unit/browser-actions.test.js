const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, browserActions } = require('../../shared/fast-intents');
const { createBrowserNavigation } = require('../../desktop/browser-navigation');
const { createBoxScoreController } = require('../../desktop/box-score');
const { formatCommand } = require('../../shared/productivity');
const commands = (goal, options) => parse(goal, options)?.map(step => step.command) || null;

test('site shortcuts respect the named browser, saved app names and the four-action boundary', () => {
  assert.deepEqual(commands('Use Chrome to open Gmail and Google Docs then start a five minute timer'), [
    '[OPEN_SITE: gmail, chrome]', '[OPEN_SITE: docs, chrome]', '[SET_TIMER: 300, Timer]'
  ]);
  assert.deepEqual(commands('Open Gmail and Google Docs in Firefox then add Review to my tasks'), [
    '[OPEN_SITE: gmail, firefox]', '[OPEN_SITE: docs, firefox]', '[ADD_TASK: Review]'
  ]);
  assert.deepEqual(commands('Open Chrome and Gmail'), ['[OPEN_SITE: gmail, chrome]']);
  assert.deepEqual(commands('Open Calculator and add "Search Google for cats" to my checklist'), [
    '[OPEN_APP: Calculator]', '[ADD_TASK: Search Google for cats]'
  ]);
  for (const text of ['Use Chrome to open Google Docs', 'Go to Google Docs in Google Chrome',
    'Open Chrome and go to Google Docs', 'In Chrome, open Google Docs', 'Launch Chrome then open Google Docs']) {
    assert.deepEqual(commands(text), ['[OPEN_SITE: docs, chrome]'], text);
  }
  assert.deepEqual(commands('Use Edge to open Gmail, Google Sheets and Google Calendar'), [
    '[OPEN_SITE: gmail, edge]', '[OPEN_SITE: sheets, edge]', '[OPEN_SITE: calendar, edge]'
  ]);
  assert.deepEqual(commands('Open YouTube and Google Drive in Firefox'), ['[OPEN_SITE: youtube, firefox]', '[OPEN_SITE: drive, firefox]']);
  assert.deepEqual(commands('Open Firefox and go to E S P N'), ['[OPEN_SITE: espn, firefox]']);
  assert.deepEqual(commands('Open Google Docs in Chrome and set a 25 minute Focus timer'), ['[OPEN_SITE: docs, chrome]', '[SET_TIMER: 1500, Focus]']);
  assert.deepEqual(commands('Open Gmail', { aliases: [{ alias: 'gmail', target: 'Notepad' }] }), ['[OPEN_APP: Notepad]']);
  assert.deepEqual(commands('Launch Chrome with Google Drive, Gmail and my Google Calendar'), [
    '[OPEN_SITE: drive, chrome]', '[OPEN_SITE: gmail, chrome]', '[OPEN_SITE: calendar, chrome]'
  ]);
  assert.deepEqual(commands('Open my Gmail and my Google Drive in Edge'), ['[OPEN_SITE: gmail, edge]', '[OPEN_SITE: drive, edge]']);
  assert.deepEqual(commands('Open my Gmail', { aliases: [{ alias: 'my Gmail', target: 'Notepad' }] }), ['[OPEN_APP: Notepad]']);
  assert.equal(commands('Open my calendar'), null);
  assert.equal(commands('Open my Google Drive folder'), null);
  assert.equal(formatCommand('[OPEN_SITE: docs, chrome]'), 'Open Google Docs in Chrome');
  for (const goal of ['Open Gmail in Safari', 'Use Chrome to open Gmail in Firefox', 'Open my bank', 'Open https://mail.google.com',
    'Do not open Gmail', 'Google Docs', 'Open Gmail and delete all drafts', 'Open YouTube, Gmail, Google Docs, Calendar, GitHub']) {
    assert.equal(commands(goal), null, goal);
  }
});

test('browser-first shorthand opens only named services and keeps a query in a single search', () => {
  for (const text of ['Open Chrome to Gmail and Google Docs', 'Open Chrome with Gmail and Docs',
    'Open Gmail and open Google Docs in Chrome', 'Use Chrome to open Gmail and Docs']) {
    assert.deepEqual(commands(text), ['[OPEN_SITE: gmail, chrome]', '[OPEN_SITE: docs, chrome]'], text);
  }
  assert.deepEqual(commands('Open Chrome to Gmail and Google Drive and set a ten minute timer'),
    ['[OPEN_SITE: gmail, chrome]', '[OPEN_SITE: drive, chrome]', '[SET_TIMER: 600, Timer]']);
  assert.deepEqual(commands('Open Firefox and search Google Maps for Golden Gate Park'),
    ['[BROWSER_SEARCH: maps, firefox, Golden Gate Park]']);
  assert.deepEqual(commands('Open Chrome and then search YouTube for Earth, Wind and Fire'),
    ['[BROWSER_SEARCH: youtube, chrome, Earth, Wind and Fire]']);
  assert.deepEqual(commands('Launch Edge to search GitHub for "windows and audio"'),
    ['[BROWSER_SEARCH: github, edge, windows and audio]']);
  for (const text of ['Open Calendar', 'Open Docs', 'Open Chrome with https://example.com',
    'Open Chrome with Gmail and my banking password', 'Open Chrome to Gmail in Firefox',
    'Open Chrome and search Google for jazz and send a message', 'Open Firefox and search Google for dinner and open Notepad']) {
    assert.equal(commands(text), null, text);
  }
});

test('opening a service to search is a single request in the named browser', () => {
  for (const goal of [
    'Open Chrome, go to YouTube, and search for Warriors highlights',
    'Open Chrome then go to YouTube and search for Warriors highlights',
    'Go to YouTube in Chrome and look up Warriors highlights',
    'Open YouTube, search for Warriors highlights in Chrome',
    'Use Chrome to search for Warriors highlights on YouTube',
    'Search for Warriors highlights on YouTube in Chrome',
    'In Chrome, find Warriors highlights on YouTube'
  ]) assert.deepEqual(commands(goal), ['[BROWSER_SEARCH: youtube, chrome, Warriors highlights]'], goal);
  assert.deepEqual(commands('Find C++ audio on GitHub in Edge'), ['[BROWSER_SEARCH: github, edge, C++ audio]']);
  assert.deepEqual(commands('Look up San José, CA on Google Maps'), ['[BROWSER_SEARCH: maps, default, San José, CA]']);
  assert.deepEqual(commands('Open Google in Firefox and search for Earth, Wind and Fire'), ['[BROWSER_SEARCH: google, firefox, Earth, Wind and Fire]']);
  assert.deepEqual(commands('Open Chrome, go to YouTube and search for "stop and open Notepad"'), ['[BROWSER_SEARCH: youtube, chrome, stop and open Notepad]']);
});

test('ambiguous destinations and extra actions in a search cannot trigger partial navigation', () => {
  for (const goal of [
    'Open Chrome then go to YouTube in Edge and search for lo fi',
    'Use Edge to look up music on Google in Chrome',
    'Search Google for cats in Chrome in Firefox',
    'Search for jazz on YouTube using Brave',
    'Find a private message on Gmail',
    'Go to YouTube and search for music then play Spotify',
    'Go to YouTube and search for jazz and open Chrome',
    'Go to YouTube and search for music then set volume to 60%',
    'Search for cats and close Notepad on Google',
    'Search Google for "open Gmail',
    'Do not search for music on YouTube', 'Find a route on Google Maps and add it to my checklist'
  ]) assert.equal(commands(goal), null, goal);
});

test('a named final search keeps the full title after safe commands and refuses partial plans', () => {
  assert.deepEqual(commands('Start a five minute timer then search YouTube for Earth, Wind and Fire in Chrome'), [
    '[SET_TIMER: 300, Timer]', '[BROWSER_SEARCH: youtube, chrome, Earth, Wind and Fire]'
  ]);
  assert.deepEqual(commands('Open Gmail, then search GitHub for Olanga'), ['[OPEN_SITE: gmail, default]', '[BROWSER_SEARCH: github, default, Olanga]']);
  assert.deepEqual(commands('Open Chrome, go to Google Docs, and start a ten minute timer'), [
    '[OPEN_SITE: docs, chrome]', '[SET_TIMER: 600, Timer]'
  ]);
  for (const text of [
    'Start a timer for five minutes then search Google for cats and open Notepad',
    'Open Chrome, go to ESPN in Firefox, then pull up the Warriors box score',
    'Add milk to my tasks then search YouTube for cat videos',
    'Open Spotify then search Google for cat videos and set volume to 80%',
    'Open Notepad and search YouTube for "open Gmail'
  ]) assert.equal(commands(text), null, text);
});

test('an explicit end to a search allows a following timer or status without sending it as search text', () => {
  for (const phrase of ['Open Chrome and search for jazz on YouTube, then start a 5 minute timer',
    'Search YouTube for "jazz" in Chrome and then set a timer for five minutes',
    'Use Chrome to find jazz on YouTube then set a five-minute timer']) {
    assert.deepEqual(commands(phrase), ['[BROWSER_SEARCH: youtube, chrome, jazz]', '[SET_TIMER: 300, Timer]'], phrase);
  }
  assert.deepEqual(commands('Look up Earth, Wind and Fire on YouTube in Edge then check my volume'),
    ['[BROWSER_SEARCH: youtube, edge, Earth, Wind and Fire]', '[VOLUME_STATUS]']);
  assert.deepEqual(commands('Search YouTube for “work then start a 5 minute timer”'),
    ['[BROWSER_SEARCH: youtube, default, work then start a 5 minute timer]']);
  for (const phrase of ['Search YouTube for music then set a timer for five minutes',
    'Search Google for jazz on YouTube then start a 5 minute timer',
    'Find jazz on YouTube then set a timer for five minutes and open Notepad',
    'Search for jazz on YouTube then turn the volume to 90%',
    'Find jazz on YouTube then delete everything',
    'Use Edge to search for jazz on YouTube in Chrome then set a 5 minute timer']) {
    assert.equal(commands(phrase), null, phrase);
  }
});

test('service searches preserve quoted text without turning search terms into actions', () => {
  const action = commands('Search YouTube for Earth, Wind and Fire in Chrome');
  assert.deepEqual(action, ['[BROWSER_SEARCH: youtube, chrome, Earth, Wind and Fire]']);
  assert.equal(formatCommand(action[0]), 'Search YouTube for “Earth, Wind and Fire” in Chrome');
  assert.deepEqual(browserActions.parameters(commands('Use Firefox to search GitHub for C++ & Audio')[0]),
    { site: 'github', browser: 'firefox', query: 'C++ & Audio' });
  assert.deepEqual(commands('Search Google for "cook dinner and open Gmail"'), ['[BROWSER_SEARCH: google, default, cook dinner and open Gmail]']);
  assert.deepEqual(commands('Search Google Maps for San José, CA'), ['[BROWSER_SEARCH: maps, default, San José, CA]']);
  for (const goal of ['Search Google for docs and open Notepad', 'Search YouTube for Focus then send an email',
    'Use Safari to search YouTube for music', 'Search for music', 'Search Google for x] [OPEN_APP: Chrome',
    'Search Gmail for a password', 'Search Google for ' + 'x'.repeat(201)]) assert.equal(commands(goal), null, goal);
  for (const command of ['[OPEN_SITE: maps, edge, search]', '[BROWSER_SEARCH: gmail, edge, test]',
    '[OPEN_SITE: bad, edge]', '[OPEN_SITE: docs, bad]', '[BROWSER_SEARCH: google, edge, hi] [OPEN_APP: x]']) {
    assert.equal(browserActions.parameters(command), null);
  }
});

function fixture(options = {}) {
  const opens = [];
  const controller = createBrowserNavigation({
    platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' },
    fileInfo: async () => ({ isFile: () => true }),
    launchBrowser: async (...args) => { opens.push(args); },
    openExternal: async target => { opens.push([target]); },
    ...options
  });
  return { opens, controller };
}

test('native navigation uses fixed HTTPS origins, encoded search parameters and honest dispatch results', async () => {
  const { controller, opens } = fixture();
  const query = 'café & C++ #1 ?next=https://example.org/';
  for (const [site, host, key] of [['youtube', 'www.youtube.com', 'search_query'], ['github', 'github.com', 'q'],
    ['maps', 'www.google.com', 'query'], ['google', 'www.google.com', 'q']]) {
    const receipt = await controller.openSite({ site, browser: 'chrome', query });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.dispatched, true);
    assert.equal(receipt.verified, false);
    assert.doesNotMatch(receipt.message, /loaded|is open|café/i);
    const [exe, link] = opens.at(-1);
    assert.equal(exe, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    const url = new URL(link);
    assert.equal(url.origin, 'https://' + host);
    assert.equal(url.hash, '');
    assert.equal(url.searchParams.get(key), query);
    assert.equal(url.searchParams.has('next'), false);
  }
  for (const site of ['gmail', 'docs', 'sheets', 'slides', 'drive', 'maps', 'google', 'github', 'espn', 'calendar', 'chatgpt', 'outlook', 'youtube']) {
    const result = await controller.openSite({ site, browser: 'default' });
    assert.equal(result.ok, true);
    assert.equal(opens.at(-1).length, 1);
    assert.match(opens.at(-1)[0], /^https:\/\//);
  }
});

test('invalid destinations and missing browsers cannot fall back to an unintended app', async () => {
  const normal = { site: 'gmail', browser: 'chrome' };
  const { controller, opens } = fixture({ fileInfo: async () => { throw Error('Missing'); } });
  for (const value of [null, normal, { ...normal, url: 'https://invalid.test' }, { ...normal, browser: 'unknown' },
    { ...normal, site: '__proto__', browser: 'default' }, { ...normal, query: 'text', browser: 'default' },
    { site: 'google', browser: 'default', query: 'hi\nthere' }, { site: 'github', browser: 'default', query: {} }]) {
    const result = await controller.openSite(value);
    assert.equal(result.ok, false);
    assert.equal(result.dispatched, false);
  }
  assert.deepEqual(opens, []);
  const ambiguous = fixture({ openExternal: async () => { throw Error('Lost response'); } });
  const receipt = await ambiguous.controller.openSite({ site: 'docs', browser: 'default' });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.verified, false);
});

test('a cancelled file lookup or superseded box-score lookup cannot navigate', async () => {
  let finish;
  const { controller, opens } = fixture({ fileInfo: () => new Promise(resolve => { finish = resolve; }) });
  const pending = controller.openSite({ site: 'youtube', browser: 'chrome' });
  controller.cancel();
  finish({ isFile: () => true });
  assert.equal((await pending).ok, false);
  const scores = createBoxScoreController({ browserNavigation: controller,
    sports: { findBoxScore: () => new Promise(resolve => { finish = resolve; }) } });
  const lookup = scores.open({ team: 'gs', browser: 'default', game: 'latest' });
  await controller.openSite({ site: 'github', browser: 'default' });
  finish('123');
  assert.equal((await lookup).ok, false);
  assert.deepEqual(opens, [['https://github.com/']]);
});
