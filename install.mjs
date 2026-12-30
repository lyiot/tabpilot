#!/usr/bin/env node
/**
 * Zero-dependency cross-platform installer & diagnostics CLI for TabPilot (Windows / macOS / Linux).
 *
 * Usage:
 *   node install.mjs                       # Install Antigravity plugin (~/.gemini/config/plugins/tabpilot)
 *   node install.mjs --client codex        # Print Codex CLI TOML config (~/.codex/config.toml)
 *   node install.mjs --client claude       # Print Claude Code / Desktop JSON MCP snippet
 *   node install.mjs --client cursor       # Print Cursor JSON MCP snippet
 *   node install.mjs --print-mcp           # Print universal JSON MCP snippet
 *   node install.mjs --doctor              # Run full local environment & live bridge diagnostics
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBuildHash, readLocalToken } from './mcp/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, 'mcp', 'server.mjs');
const extensionDir = path.join(__dirname, 'extension');
const pluginSrcDir = path.join(__dirname, 'plugin');
const pluginDestDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'tabpilot');
const PORT = Number(process.env.TABPILOT_PORT || process.env.CHROME_BRIDGE_PORT || 19222);

// Use absolute Node.js binary path so GUI apps on macOS/Linux (nvm/fnm/volta) never hit ENOENT
const nodeExec = process.execPath;

const mcpSnippet = {
  mcpServers: {
    tabpilot: {
      command: nodeExec,
      args: [serverPath],
    },
  },
};

function tomlString(s) {
  return JSON.stringify(String(s));
}

function formatCodexToml() {
  return [
    '# Add this block to ~/.codex/config.toml',
    '[mcp_servers.tabpilot]',
    `command = ${tomlString(nodeExec)}`,
    `args = [${tomlString(serverPath)}]`,
  ].join('\n');
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1].toLowerCase();
  }
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1).toLowerCase();
  return null;
}

function httpGetHealth(port) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        timeout: 1500,
        headers: { Host: `127.0.0.1:${port}` },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve({ ok: res.statusCode === 200, status: res.statusCode, data });
          } catch {
            resolve({ ok: false, status: res.statusCode, data: null });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.code || err.message }));
    req.end();
  });
}

async function runDoctor() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  let issues = 0;

  console.log(`TabPilot Doctor (repo v${pkg.version})`);
  console.log('='.repeat(48));

  const check = (ok, label, detail) => {
    if (!ok) issues += 1;
    console.log(`[${ok ? 'OK' : 'WARN'}] ${label}: ${detail}`);
  };

  check(nodeMajor >= 20, 'Node.js', `${process.versions.node} (${nodeExec})`);
  check(fs.existsSync(serverPath), 'MCP Server', serverPath);
  check(fs.existsSync(path.join(extensionDir, 'manifest.json')), 'Extension', `v${manifest.version} at ${extensionDir}`);

  const installedPluginJson = path.join(pluginDestDir, 'plugin.json');
  if (fs.existsSync(installedPluginJson)) {
    const p = JSON.parse(fs.readFileSync(installedPluginJson, 'utf8'));
    const versionMatch = p.version === pkg.version;
    check(
      versionMatch,
      'Antigravity Plugin',
      versionMatch ? `v${p.version} installed at ${pluginDestDir}` : `v${p.version} (stale vs repo v${pkg.version}; run node install.mjs)`
    );
  } else {
    check(false, 'Antigravity Plugin', `not installed at ${pluginDestDir} (run: node install.mjs)`);
  }

  const expectedHash = computeBuildHash();
  const tokenInfo = readLocalToken(PORT);
  const healthRes = await httpGetHealth(PORT);

  if (healthRes.ok && healthRes.data) {
    const h = healthRes.data;
    const hashMatch = h.buildHash === expectedHash;
    const pidMatch = Boolean(tokenInfo && tokenInfo.token && tokenInfo.pid === h.pid);
    check(
      hashMatch,
      'Local Bridge Daemon',
      `127.0.0.1:${PORT} (PID ${h.pid}, v${h.version || '?'}, hash ${hashMatch ? 'up-to-date' : 'stale - will auto-upgrade on next MCP call'})`
    );
    check(pidMatch, 'Auth Token', pidMatch ? `valid token matches daemon PID ${h.pid}` : 'token missing or PID mismatch');
    const extConnected = Boolean(h.extension && h.extension.connected);
    const extVer = h.extension && h.extension.version ? h.extension.version : '?';
    const extPaused = Boolean(h.extension && h.extension.paused);
    const browserCount = Array.isArray(h.browsers) ? h.browsers.length : extConnected ? 1 : 0;
    check(
      extConnected,
      'Chrome Extension',
      extConnected
        ? `connected (${browserCount} browser profile(s), ext v${extVer}, paused=${extPaused})`
        : `daemon running, but Chrome extension not connected (load unpacked from ${extensionDir})`
    );
  } else {
    console.log(`[INFO] Local Bridge Daemon: not currently running on 127.0.0.1:${PORT} (starts automatically when MCP client invokes TabPilot)`);
  }

  console.log('');
  console.log(issues === 0 ? 'All checks passed! TabPilot is healthy.' : `Finished with ${issues} warning(s).`);
  process.exit(issues === 0 ? 0 : 1);
}

function syncDirClean(src, dest, preserveRootFiles = new Set()) {
  const syncRecursive = (sDir, dDir, isRoot) => {
    fs.mkdirSync(dDir, { recursive: true });
    const srcEntries = fs.readdirSync(sDir, { withFileTypes: true });
    const srcNames = new Set(srcEntries.map((e) => e.name));

    for (const existing of fs.readdirSync(dDir, { withFileTypes: true })) {
      if (isRoot && preserveRootFiles.has(existing.name)) continue;
      if (!srcNames.has(existing.name)) {
        try {
          fs.rmSync(path.join(dDir, existing.name), { recursive: true, force: true });
        } catch {
          // Ignore locked handles on Windows while host app watches directory
        }
      }
    }

    for (const entry of srcEntries) {
      const s = path.join(sDir, entry.name);
      const d = path.join(dDir, entry.name);
      if (entry.isDirectory()) {
        syncRecursive(s, d, false);
      } else {
        fs.copyFileSync(s, d);
      }
    }
  };
  syncRecursive(src, dest, true);
}

if (process.argv.includes('--doctor')) {
  await runDoctor();
}

const client = getArgValue('--client');

if (process.argv.includes('--print-mcp') || client === 'claude' || client === 'cursor') {
  console.log(JSON.stringify(mcpSnippet, null, 2));
  if (process.argv.includes('--print-mcp')) {
    console.error('\nTip: For OpenAI Codex CLI (~/.codex/config.toml), run: node install.mjs --client codex');
  }
  process.exit(0);
}

if (client === 'codex') {
  console.log(formatCodexToml());
  process.exit(0);
}

console.log('Installing TabPilot plugin for Google Antigravity...');
syncDirClean(pluginSrcDir, pluginDestDir, new Set(['mcp_config.json']));
fs.writeFileSync(path.join(pluginDestDir, 'mcp_config.json'), JSON.stringify(mcpSnippet, null, 2) + '\n', 'utf8');

console.log('');
console.log('Done! Antigravity plugin installed to:');
console.log(`  ${pluginDestDir}`);
console.log(`  Node runtime: ${nodeExec}`);
console.log('');
console.log('Next step (10 seconds) — Load the browser extension in Chrome / Edge / Brave / Arc:');
console.log('  1. Open chrome://extensions');
console.log('  2. Enable "Developer mode" (top-right)');
console.log('  3. Click "Load unpacked" and select:');
console.log(`     ${extensionDir}`);
console.log('');
console.log('Other MCP clients & diagnostics:');
console.log('  Codex CLI (~/.codex/config.toml): node install.mjs --client codex');
console.log('  Claude Code / Cursor (JSON):      node install.mjs --print-mcp');
console.log('  Health check:                     node install.mjs --doctor');
