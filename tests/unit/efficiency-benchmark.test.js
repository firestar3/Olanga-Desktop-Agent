const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadModules } = require('../efficiency-benchmark');

test('efficiency timings load the current parser and store with their own dependencies exactly once', () => {
  const reads = new Set();
  const { store, intents, sources } = loadModules(file => {
    assert.ok(!reads.has(file), file);
    reads.add(file);
    return fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
  }, 'checkout');
  const actions = intents.parse('Play Spotify and raise the volume to 75%');
  assert.deepEqual(Array.from(actions, a => a.command), ['[MEDIA_PLAY]', '[VOLUME_SET: 75]']);
  assert.equal(typeof store.defaults, 'function');
  assert.deepEqual(new Set(Object.keys(sources)), reads);
  for (const name of ['fast-intents', 'nba', 'task-dates', 'browser-actions', 'productivity', 'memory-learning']) {
    assert.ok(reads.has('shared/' + name + '.js'), name);
  }
});

test('benchmark loads only modules used in the selected revision and refuses other dependencies', () => {
  const build = name => loadModules(file => {
    if (file === 'shared/fast-intents.js') return 'module.exports = { parse() {return "' + name + '"} };';
    if (file === 'shared/productivity.js') return 'module.exports = require("./memory-learning");';
    if (file === 'shared/memory-learning.js') return 'module.exports = {id:"' + name + '"};';
    assert.fail(file);
  }, name);
  const old = build('old'), next = build('next');
  assert.equal(old.intents.parse(), 'old');
  assert.equal(next.store.id, 'next');
  assert.equal(Object.keys(old.sources).length, 3);
  assert.equal(old.store.id, 'old');
  assert.throws(() => loadModules(() => 'require("node:fs")', 'fixture'), /Unexpected dependency/);
});
