const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(join(__dirname, '../progress.js'), 'utf8');

function browser(seed = {}) {
  const storage = new Map(Object.entries(seed));
  const progress = runInNewContext(source + '\n;theatreProgress', {
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value)
    },
    window: { dispatchEvent() {} },
    Event
  });
  return { ...progress, storage };
}

const plain = value => JSON.parse(JSON.stringify(value));

test('legacy visitor data inherits into one account without leaking on exit', () => {
  const legacy = { collection: '["ben"]', loot19: '[0]', ends19: '[1]', pass19: 'true',
    read19: '["ben"]', parallelRead: '["0:1"]', rewriteV2: '[{"key":"intro","path":["intro"]}]',
    seen: 'true', cast: 'black' };
  const progress = browser(legacy);
  const visitor = plain(progress.snapshot());
  progress.select('first', true);
  progress.store.collection = '["ben","icy"]';
  progress.store.ends19 = '[1,2]';
  progress.select('guest');
  assert.deepEqual(plain(progress.snapshot()), visitor);
  progress.select('second', true);
  assert.deepEqual(plain(progress.snapshot()), visitor);
  progress.select('first', false);
  assert.deepEqual(plain(progress.snapshot().collection), ['ben', 'icy']);
  assert.deepEqual(plain(progress.snapshot().ends19), [1, 2]);
});

test('merging a stale save preserves permissions, discovers new items and respects newer preferences', () => {
  const { merge } = browser();
  const cloud = {
    cast: 'white', seen: false, preferenceTimes: { cast: 140, seen: 91 },
    pass19: true, collection: ['ben'], read19: ['icy'], loot19: [0, 2], ends19: [0],
    rewriteV2: [{ key: 'intro/seed', path: ['intro', 'seed'], flags: { questioned: true } }]
  };
  const device = {
    cast: 'black', seen: true, preferenceTimes: { cast: 130, seen: 100 },
    pass19: false, collection: ['icy'], read19: ['ben'], loot19: [2, 4], parallelRead: ['0:2'],
    rewriteV2: [{ key: 'intro/seed', path: ['intro', 'seed'], flags: { questioned: true } },
      { key: 'intro/watch', path: ['intro', 'watch'], flags: {} }]
  };
  const merged = plain(merge(cloud, device));
  assert.deepEqual(merged, plain(merge(device, cloud)));
  assert.deepEqual(merged, plain(merge(merged, device)));
  assert.deepEqual(merged.collection, ['ben', 'icy']);
  assert.deepEqual(merged.read19, ['ben', 'icy']);
  assert.deepEqual(merged.loot19, [0, 2, 4]);
  assert.deepEqual(merged.ends19, [0]);
  assert.deepEqual(merged.parallelRead, ['0:2']);
  assert.equal(merged.pass19, true);
  assert.equal(merged.rewriteV2.length, 2);
  assert.equal(merged.cast, 'white');
  assert.equal(merged.seen, true);
});

test('an offline mutation remains in the account namespace after a reload', () => {
  let browserState = browser({ collection: 'malformed', loot19: '[0]' });
  browserState.select('first', true);
  browserState.store.loot19 = '[0,3]';
  browserState.store.pass19 = 'true';
  browserState = browser(Object.fromEntries(browserState.storage));
  assert.equal(browserState.store.loot19, '[0]');
  browserState.select('first', false);
  assert.equal(browserState.store.loot19, '[0,3]');
  assert.equal(browserState.store.pass19, 'true');
});
