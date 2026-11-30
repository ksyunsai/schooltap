'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const {message} = require('./voice-messages.js');

test('each supported language and direction has twenty distinct named confirmations', () => {
  for (const [language, name] of [['ko-KR', '이소이'], ['en-US', 'Emma']]) {
    for (const event of ['BOARD', 'ALIGHT']) {
      const lines = Array.from({length:20}, (_, i) => message(event, name, language, i));
      assert.equal(new Set(lines).size, 20);
      assert.ok(lines.every(line => line.includes(name) && !line.includes('{name}')));
      assert.equal(lines[19], message(event, name, language, 19));
    }
  }
});

test('unknown events and unnamed tags are silent and names are treated literally', () => {
  for (const event of ['duplicate', 'unknown_tag', '', '__proto__']) {
    assert.equal(message(event, '이소이', 'ko', 0), '');
  }
  for (const name of ['', '   ', undefined, null, {}]) {
    assert.equal(message('BOARD', name, 'en', 0), '');
  }
  assert.equal(message('BOARD', '  $& Kim  ', 'en', 0), '$& Kim is on board.');
});

test('browser export picks a random fallback only for a missing or invalid saved index', () => {
  const context = vm.createContext({window:{}});
  vm.runInContext('Math.random = () => 0.999999', context);
  vm.runInContext(fs.readFileSync(require.resolve('./voice-messages.js'), 'utf8'), context);
  const browserMessage = context.window.SchoolTapRideVoice.message;
  const last = message('ALIGHT', 'Emma', 'en', 19);
  for (const index of [undefined, null, -1, 20, '0', 3.1]) {
    assert.equal(browserMessage('ALIGHT', 'Emma', 'en', index), last);
  }
  assert.equal(browserMessage('ALIGHT', 'Emma', 'en', 0), 'Emma got off the bus.');
});
