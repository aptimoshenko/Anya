#!/usr/bin/env node
import {build} from 'esbuild';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, {recursive: true});

const args = new Set(process.argv.slice(2));
const skipWeb = args.has('--no-web');

await build({
  entryPoints: [path.join(root, 'src/desktop/main.ts')],
  outfile: path.join(dist, 'desktop.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  sourcemap: false,
  legalComments: 'none',
});
console.log('[build] desktop main -> dist/desktop.cjs');

await build({
  entryPoints: [path.join(root, 'src/desktop/preload.ts')],
  outfile: path.join(dist, 'preload.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  sourcemap: false,
  legalComments: 'none',
});
console.log('[build] preload -> dist/preload.cjs');

await build({
  entryPoints: [path.join(root, 'src/desktop/deep-worker.ts')],
  outfile: path.join(dist, 'deep-worker.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['essentia.js', '@audio/beat'],
  sourcemap: false,
  legalComments: 'none',
});
console.log('[build] deep-worker -> dist/deep-worker.mjs');

await build({
  entryPoints: [path.join(root, 'tools/engine-cli/cli.ts')],
  outfile: path.join(dist, 'engine-cli.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: false,
  legalComments: 'none',
  banner: {js: '#!/usr/bin/env node'},
});
console.log('[build] engine-cli -> dist/engine-cli.cjs');

if (!skipWeb) {
  const viteBin = path.join(root, 'node_modules/vite/bin/vite.js');
  const result = spawnSync(process.execPath, [viteBin, 'build'], {cwd: root, stdio: 'inherit'});
  if (result.status !== 0)
    process.exit(result.status ?? 1);
  console.log('[build] renderer -> dist/web');
}
