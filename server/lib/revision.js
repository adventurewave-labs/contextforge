'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STAMP = path.join(__dirname, '..', '..', '.contextforge-revision');
const SHA = /^[0-9a-f]{40}$/i;

function normalize(value) {
  return typeof value === 'string' && value.length === 40 && SHA.test(value)
    ? value.toLowerCase() : undefined;
}

function readStamp(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== 40 || !(stat.mode & 0o444)) return null;
    const bytes = Buffer.alloc(41);
    const count = fs.readSync(fd, bytes);
    return count === 40 ? normalize(bytes.subarray(0, count).toString('latin1')) ?? null : null;
  } finally {
    fs.closeSync(fd);
  }
}

function resolveRevision(provider, stamp = STAMP, warn = console.warn) {
  const railway = normalize(provider);
  let baked;
  try {
    baked = readStamp(stamp);
  } catch {
    warn('Build revision omitted: stamp unreadable or non-regular');
    return undefined;
  }
  if (provider && !railway) {
    warn('Build revision omitted: malformed Railway Git commit');
  } else if (baked === null) {
    warn('Build revision omitted: malformed build stamp');
  } else if (railway && baked && railway !== baked) {
    warn('Build revision omitted: Railway Git commit conflicts with build stamp');
  } else if (railway || baked) {
    return railway || baked;
  } else {
    warn('Build revision omitted: no Railway Git commit or build stamp');
  }
  return undefined;
}

module.exports = { resolveRevision };
