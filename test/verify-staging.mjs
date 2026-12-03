import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const modulePath = fileURLToPath(new URL('../bin/verify-staging.mjs', import.meta.url));
const sha = 'a1'.repeat(20);
const other = 'b2'.repeat(20);
const positive = { score: 100, factsTotal: 3, factsKept: 3 };
const negative = { score: 10, missing: [{}] };

function run(args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [modulePath, ...args], { timeout: 26_000 }, (error, stdout, stderr) => {
      if (error?.killed || (error && error.code !== 1)) return reject(error);
      try {
        assert.equal(stderr, '');
        resolve({ code: error?.code ?? 0, report: JSON.parse(stdout) });
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function serve(t, overrides = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = req.method === 'POST' ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const name = input ? (input.original === input.compressed ? 'verify-good' : 'verify-bad') : req.url;
    calls.push(name);
    if (input) {
      assert.equal(req.url, '/api/verify');
      assert.equal(input.original, 'Pilot shipment 517 contains 17 blue packages and is due 2027-01-18.');
      assert.equal(input.compressed, name === 'verify-good' ? input.original : 'No shipment data survived.');
    }
    const defaults = {
      '/health': { ok: true, revision: sha },
      '/api/health': { ok: true, revision: sha },
      'verify-good': positive,
      'verify-bad': negative,
    };
    res.setHeader('content-type', 'application/json');
    const override = overrides[name];
    if (typeof override === 'function') return override(res);
    res.end(JSON.stringify(override ?? defaults[name]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { calls, url: `http://127.0.0.1:${server.address().port}` };
}

function args(url, expected = sha) {
  return ['--base-url', url, '--expected-sha', expected];
}

const probes = ['/health', '/api/health', 'verify-good', 'verify-bad'];

test('passes all four probes and normalizes uppercase expected input', async (t) => {
  const { url, calls } = await serve(t);
  const { code, report } = await run(args(url, sha.toUpperCase()));
  assert.equal(code, 0);
  assert.deepEqual(report, {
    expectedRevision: sha,
    checks: [
      { name: '/health', status: 'pass', observedRevision: sha },
      { name: '/api/health', status: 'pass', observedRevision: sha },
      { name: 'verify-good', status: 'pass' },
      { name: 'verify-bad', status: 'pass' },
    ],
    ok: true,
  });
  assert.deepEqual(calls.sort(), [...probes].sort());
});

test('rejects invalid input without probing or echoing argument values', async (t) => {
  const { url, calls } = await serve(t);
  for (const [arguments_, expectedRevision] of [
    [[], null],
    [args(url, sha + '\n'), null],
    [args(url, 'abc'), null],
    [args(url.replace('://', '://user:secret@')), sha],
    [args(url.replace('://', '://@')), sha],
    [args('file:///etc/hosts'), sha],
    [[...args(url), '--base-url', url], sha],
  ]) {
    const { code, report } = await run(arguments_);
    assert.equal(code, 1);
    assert.equal(report.ok, false);
    assert.equal(report.expectedRevision, expectedRevision);
    assert.deepEqual(report.checks.map(({ name, status }) => [name, status]), [['input', 'fail']]);
    assert.doesNotMatch(JSON.stringify(report), /secret|etc\/hosts/);
  }
  assert.deepEqual(calls, []);
});

function redirect(location) {
  return res => res.writeHead(302, { location }).end();
}

const failures = [
  ['/health', { ok: true, revision: other }, 'Revision mismatch', other],
  ['/api/health', { ok: true, revision: other }, 'Revision mismatch', other],
  ['/health', { ok: true, revision: sha.toUpperCase() }, 'Revision mismatch', sha.toUpperCase()],
  ['/health', { ok: true }, 'Revision missing or malformed', null],
  ['/api/health', { ok: true }, 'Revision missing or malformed', null],
  ['/api/health', { ok: true, revision: 42 }, 'Revision missing or malformed', null],
  ['/health', { ok: false, revision: sha }, 'Health did not report ok=true', sha],
  ['/health', res => res.writeHead(503).end(), 'HTTP 503'],
  ['/api/health', res => res.end('sensitive raw invalid JSON'), 'Invalid JSON'],
  ['/health', redirect('/another-path'), 'Redirect rejected'],
  ['/api/health', redirect('http://127.0.0.1:1/'), 'Redirect rejected'],
  ['/health', res => {
    res.setHeader('content-encoding', 'gzip');
    res.end(gzipSync(JSON.stringify({ ok: true, revision: sha, pad: 'x'.repeat(65_536) })));
  }, 'Decoded response exceeds 64 KiB'],
  ['verify-good', { ...positive, factsKept: 1 }, 'Expected a perfect score with all facts retained'],
  ['verify-bad', { ...negative, missing: [] }, 'Expected a score below 100 and at least one missing fact'],
];

test('reports probe failures and still executes every probe', { concurrency: 4 }, async (t) => {
  await Promise.all(failures.map(([name, override, reason, observed]) =>
    t.test(`${name}: ${reason}`, async (t) => {
      const { url, calls } = await serve(t, { [name]: override });
      const { code, report } = await run(args(url));
      assert.equal(code, 1);
      assert.equal(report.ok, false);
      const failure = { name, status: 'fail', reason };
      if (observed !== undefined) failure.observedRevision = observed;
      assert.deepEqual(report.checks.filter(check => check.status === 'fail'), [failure]);
      assert.deepEqual(calls.sort(), [...probes].sort());
    })));
});

test('wrong expected revision reports both mismatches and both synthetic successes', async (t) => {
  const { url } = await serve(t);
  const { code, report } = await run(args(url, other));
  assert.equal(code, 1);
  assert.deepEqual(report.checks.map(check => check.reason ?? check.status),
    ['Revision mismatch', 'Revision mismatch', 'pass', 'pass']);
});

test('reports unreachable target without raw errors', async () => {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  const { code, report } = await run(args(url));
  assert.equal(code, 1);
  assert.deepEqual(report.checks.map(check => check.reason), probes.map(() => 'Request or response stream failed'));
});

test('one stalled response hits the overall deadline and other probes still pass', async (t) => {
  const { url } = await serve(t, { '/health': res => res.writeHead(200).flushHeaders() });
  const { code, report } = await run(args(url));
  assert.equal(code, 1);
  assert.deepEqual(report.checks.map(check => check.reason ?? check.status),
    ['Overall deadline exceeded', 'pass', 'pass', 'pass']);
});
