#!/usr/bin/env node
/** Dev loop: Vite dev server + Electron window pointed at it. */
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import net from 'node:net';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const viteBin = path.join(root, 'node_modules/vite/bin/vite.js');
const electronBin = path.join(root, 'node_modules/.bin/electron');

const vite = spawn(process.execPath, [viteBin], {cwd: root, stdio: 'inherit'});

function portOpen(port) {
  return new Promise(resolve => {
    const s = net.connect({host: '127.0.0.1', port});
    const done = ok => { s.removeAllListeners(); s.destroy(); resolve(ok); };
    s.setTimeout(300);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

let electron = null;
for (let i = 0; i < 60; i++) {
  await new Promise(r => setTimeout(r, 250));
  if (await portOpen(5174))
    break;
}

const extra = process.argv.slice(2);
electron = spawn(electronBin, ['--no-sandbox', path.join(root, 'dist/desktop.cjs'), '--dev-url=http://127.0.0.1:5174', '--windowed', ...extra], {
  cwd: root,
  stdio: 'inherit',
});

const cleanup = () => {
  electron?.kill('SIGTERM');
  vite.kill('SIGTERM');
  process.exit(0);
};
electron.on('exit', cleanup);
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
