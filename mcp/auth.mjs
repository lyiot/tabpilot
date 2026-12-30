import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getAuthDir() {
  if (process.env.TABPILOT_AUTH_DIR || process.env.CHROME_BRIDGE_AUTH_DIR) {
    return process.env.TABPILOT_AUTH_DIR || process.env.CHROME_BRIDGE_AUTH_DIR;
  }
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'tabpilot');
}

export function getTokenFilePath(port) {
  return path.join(getAuthDir(), `token-${port}.json`);
}

export function computeBuildHash() {
  const files = ['auth.mjs', 'ws-mini.mjs', 'bridge-daemon.mjs'];
  const hash = crypto.createHash('sha256');
  for (const f of files) {
    try {
      hash.update(fs.readFileSync(path.join(__dirname, f)));
    } catch {
      hash.update(f);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Atomically write per-user daemon token file (write temp + rename)
 * so concurrent readers never observe truncated JSON or stale tokens.
 */
export function ensureLocalToken(port) {
  const dir = getAuthDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = getTokenFilePath(port);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const token = crypto.randomBytes(32).toString('hex');
  const data = {
    token,
    port,
    pid: process.pid,
    buildHash: computeBuildHash(),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return data;
}

export function readLocalToken(port) {
  try {
    const raw = fs.readFileSync(getTokenFilePath(port), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === 'string' && parsed.token.length >= 32) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
