#!/usr/bin/env node
/**
 * Build a minimal server release bundle.
 *
 * The server only needs the built core/server/frontend/web packages, their
 * workspace manifests (for dependency installation in Docker), runtime
 * resources, and the local Arabic metadata index. Desktop/mobile/TV packages
 * and source files are intentionally excluded.
 *
 * Usage:
 *   node scripts/build-server-bundle.mjs [--skip-build]
 *
 * Output:
 *   out/aiostreams-server-<version>/        (Docker build context)
 *   out/aiostreams-server-<version>.tar.gz  (upload this to the server)
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf8')
).version;
const skipBuild = process.argv.includes('--skip-build');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed with exit code ${result.status}`
    );
  }
}

function copyRequired(source, destination) {
  const from = join(root, source);
  if (!existsSync(from)) {
    throw new Error(`Required bundle input is missing: ${source}`);
  }
  const to = join(destination, source);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true });
}

if (!skipBuild) {
  for (const pkg of ['core', 'server', 'frontend', 'web']) {
    run('pnpm', ['-F', pkg, 'run', 'build']);
  }
}

run(process.execPath, [join(root, 'scripts', 'generateMetadata.cjs')]);

const outDir = join(root, 'out');
const stage = join(outDir, `aiostreams-server-${version}`);
const archive = join(outDir, `aiostreams-server-${version}.tar.gz`);

rmSync(stage, { recursive: true, force: true });
rmSync(archive, { force: true });
mkdirSync(stage, { recursive: true });

const files = [
  'LICENSE',
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  '.quantum-elcinema-index.json',
  'packages/core/package.json',
  'packages/core/dist',
  'packages/server/package.json',
  'packages/server/dist',
  'packages/server/src/static',
  'packages/frontend/package.json',
  'packages/frontend/dist',
  'packages/ui/package.json',
  'packages/web/package.json',
  'packages/web/dist',
  'resources',
  'scripts',
];
for (const file of files) copyRequired(file, stage);
copyRequired('patches', stage);
copyRequired('Dockerfile.server', stage);
copyRequired('Dockerfile.overlay', stage);
cpSync(join(stage, 'Dockerfile.server'), join(stage, 'Dockerfile'));
rmSync(join(stage, 'Dockerfile.server'));

// Source maps are not needed at runtime; dropping them keeps the bundle small.
function pruneMaps(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) pruneMaps(full);
    else if (entry.endsWith('.js.map')) unlinkSync(full);
  }
}
for (const pkg of ['core', 'server', 'frontend', 'web']) {
  pruneMaps(join(stage, 'packages', pkg, 'dist'));
}

writeFileSync(
  join(stage, '.dockerignore'),
  [
    'node_modules',
    '**/node_modules',
    '.git',
    '.env',
    'data',
    'out',
    '**/*.tsbuildinfo',
  ].join('\n')
);

run('tar', ['-czf', archive, '-C', stage, '.']);
const sizeMb = (statSync(archive).size / 1024 / 1024).toFixed(1);
console.log(`Server bundle ready: ${archive} (${sizeMb} MB)`);
console.log(`Docker context: ${stage}`);
