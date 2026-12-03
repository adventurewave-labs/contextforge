'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { resolveRevision } = require('../server/lib/revision');
const { version } = require('../package.json');

const sha = 'a1'.repeat(20);
const other = 'b2'.repeat(20);
const uuid = 'e190c0b9-61c8-48df-a42b-38aa004b815b';

test('startup revision source combinations', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-revision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'stamp');
  const malformed = ['abc', ' '.repeat(40), sha + '\n', uuid, 'é'.repeat(40)];
  const cases = [
    [undefined, undefined, undefined],
    ['', undefined, undefined],
    [sha.toUpperCase(), undefined, sha],
    [undefined, sha.toUpperCase(), sha],
    [sha, sha.toUpperCase(), sha],
    [sha, other, undefined],
    ...malformed.map(value => [value, sha, undefined]),
    ...['', ...malformed].map(value => [sha, value, undefined]),
  ];
  for (const [provider, stamp, expected] of cases) {
    fs.rmSync(file, { force: true });
    if (stamp !== undefined) fs.writeFileSync(file, stamp);
    const warnings = [];
    assert.equal(resolveRevision(provider, file, message => warnings.push(message)), expected);
    assert.equal(warnings.length, expected ? 0 : 1);
    assert.ok(warnings.every(message => !message.includes(uuid)));
  }

  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(resolveRevision(sha, file, () => {}), undefined);
  fs.rmdirSync(file);
  fs.symlinkSync('missing', file);
  assert.equal(resolveRevision(sha, file, () => {}), undefined);
  fs.unlinkSync(file);
  fs.writeFileSync(file, sha, { mode: 0 });
  assert.equal(resolveRevision(sha, file, () => {}), undefined);
});

test('both health aliases expose the same startup revision and preserve unstamped fields', async () => {
  process.env.PORT = '0';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-revision-http-'));
  process.env.CONTEXTFORGE_DB = path.join(dir, 'test.db');
  try {
    for (const [input, expected] of [['', undefined], [sha.toUpperCase(), sha], [uuid, undefined]]) {
      process.env.RAILWAY_GIT_COMMIT_SHA = input;
      const modulePath = require.resolve('../server/index');
      delete require.cache[modulePath];
      const { start, shutdown } = require(modulePath);
      const server = await start();
      try {
        process.env.RAILWAY_GIT_COMMIT_SHA = other;
        for (const endpoint of ['/health', '/api/health']) {
          const response = await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`);
          assert.equal(response.status, 200);
          const body = await response.json();
          assert.equal(body.ok, true);
          assert.equal(body.version, version);
          assert.ok(['sqlite', 'memory'].includes(body.stats.storage));
          assert.equal(body.revision, expected);
          assert.equal(Object.hasOwn(body, 'revision'), expected !== undefined);
          assert.equal(body.node, process.version);
          assert.equal(typeof body.memory.heapUsedMb, 'number');
          assert.equal(typeof body.uptime, 'number');
        }
      } finally {
        await shutdown('test');
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
