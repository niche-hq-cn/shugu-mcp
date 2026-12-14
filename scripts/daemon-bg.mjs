#!/usr/bin/env node
/**
 * 后台拉起 Daemon（脱离当前 shell 的 stdout 句柄，避免命令行工具等待句柄关闭）。
 * 用法：node scripts/daemon-bg.mjs [--port 7480]
 */
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const logDir = path.join(repoRoot, 'temp');
mkdirSync(logDir, { recursive: true });

const out = openSync(path.join(logDir, 'daemon.out.log'), 'a');
const err = openSync(path.join(logDir, 'daemon.err.log'), 'a');

const child = spawn(process.execPath, [path.join(repoRoot, 'daemon', 'dist', 'index.js'), ...process.argv.slice(2)], {
  cwd: repoRoot,
  detached: true,
  stdio: ['ignore', out, err],
  windowsHide: true,
});
child.unref();
console.log(`daemon spawned: pid=${child.pid} log=${path.join(logDir, 'daemon.out.log')}`);
