import { parseArgs } from 'node:util';

const MAX_BYTES = 64 * 1024;
const DEADLINE_MS = 20_000;
const SHIPMENT = 'Pilot shipment 517 contains 17 blue packages and is due 2027-01-18.';
const FACT_FREE = 'No shipment data survived.';

function isSha(value) {
  return typeof value === 'string' && value.length === 40 && /^[a-f0-9]{40}$/i.test(value);
}

function parseBase(value) {
  // A base must identify an HTTP(S) origin. Reject even empty userinfo.
  if (!value || value !== value.trim() || !/^https?:\/\/[^/@?#\\\s]+\/?$/i.test(value)) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

class ProbeFailure extends Error {}

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new ProbeFailure('Invalid JSON');
  const bytes = Buffer.alloc(MAX_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_BYTES - length) {
        throw new ProbeFailure('Decoded response exceeds 64 KiB');
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } catch {
    throw new ProbeFailure('Invalid JSON');
  }
}

function fail(name, reason, extra = {}) {
  return { name, status: 'fail', reason, ...extra };
}

async function probe(base, signal, name, path, check, compressed) {
  try {
    const options = { signal, redirect: 'manual' };
    if (compressed !== undefined) {
      options.method = 'POST';
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify({ original: SHIPMENT, compressed });
    }
    const response = await fetch(new URL(path, base), options);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      return fail(name, status >= 300 && status < 400 ? 'Redirect rejected' : `HTTP ${status}`);
    }
    const body = await readJson(response);
    return check(name, body);
  } catch (error) {
    const reason = error instanceof ProbeFailure ? error.message
      : signal.aborted ? 'Overall deadline exceeded' : 'Request or response stream failed';
    return fail(name, reason);
  }
}

function checkHealth(expected) {
  return (name, body) => {
    const observedRevision = isSha(body?.revision) ? body.revision.toLowerCase() : null;
    const observed = { observedRevision };
    if (body?.ok !== true) return fail(name, 'Health did not report ok=true', observed);
    if (observedRevision === null) return fail(name, 'Revision missing or malformed', observed);
    if (body.revision !== expected) return fail(name, 'Revision mismatch', observed);
    return { name, status: 'pass', ...observed };
  };
}

function checkGood(name, body) {
  if (body?.score === 100 && Number.isInteger(body.factsTotal)
      && body.factsTotal > 0 && body.factsKept === body.factsTotal) {
    return { name, status: 'pass' };
  }
  return fail(name, 'Expected a perfect score with all facts retained');
}

function checkBad(name, body) {
  if (Number.isFinite(body?.score) && body.score < 100
      && Array.isArray(body.missing) && body.missing.length > 0) {
    return { name, status: 'pass' };
  }
  return fail(name, 'Expected a score below 100 and at least one missing fact');
}

async function run() {
  let values;
  try {
    // Collect repetitions so a repeated option never silently selects a target.
    ({ values } = parseArgs({ options: {
      'base-url': { type: 'string', multiple: true },
      'expected-sha': { type: 'string', multiple: true },
    } }));
  } catch {
    return { expectedRevision: null, checks: [fail('input', 'Expected --base-url and --expected-sha')], ok: false };
  }

  const sha = values['expected-sha'];
  const expectedRevision = sha?.length === 1 && isSha(sha[0]) ? sha[0].toLowerCase() : null;
  const urls = values['base-url'];
  const base = urls?.length === 1 ? parseBase(urls[0]) : null;
  if (!expectedRevision || !base) {
    const reason = expectedRevision ? 'Expected one HTTP(S) base origin without credentials'
      : 'Expected one full 40-character hexadecimal Git SHA';
    return { expectedRevision, checks: [fail('input', reason)], ok: false };
  }

  const signal = AbortSignal.timeout(DEADLINE_MS);
  const health = checkHealth(expectedRevision);
  const checks = await Promise.all([
    probe(base, signal, '/health', '/health', health),
    probe(base, signal, '/api/health', '/api/health', health),
    probe(base, signal, 'verify-good', '/api/verify', checkGood, SHIPMENT),
    probe(base, signal, 'verify-bad', '/api/verify', checkBad, FACT_FREE),
  ]);
  return { expectedRevision, checks, ok: checks.every(check => check.status === 'pass') };
}

const report = await run();
console.log(JSON.stringify(report));
process.exitCode = report.ok ? 0 : 1;
