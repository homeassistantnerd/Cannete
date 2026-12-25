import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { build as viteBuild } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist', 'com.canette.resolve');
const helperSrc = path.join(
  rootDir,
  'native',
  'canette-helper',
  'target',
  'release',
  'canette-helper.exe',
);

function listFilesRecursive(dir, base = dir) {
  const results = [];
  for (const entry of readdirSync(dir).sort()) {
    const fullPath = path.join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      results.push(...listFilesRecursive(fullPath, base));
    } else {
      results.push(path.relative(base, fullPath));
    }
  }
  return results;
}

async function main() {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  await viteBuild({
    configFile: path.join(rootDir, 'vite.config.ts'),
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'electron', 'main.ts')],
    outfile: path.join(outDir, 'main.js'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    external: ['electron', './WorkflowIntegration.node'],
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'electron', 'preload.ts')],
    outfile: path.join(outDir, 'preload.js'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    external: ['electron'],
  });

  for (const file of ['manifest.xml', 'package.json']) {
    cpSync(path.join(rootDir, 'plugin', file), path.join(outDir, file));
  }

  if (existsSync(helperSrc)) {
    const binDir = path.join(outDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    cpSync(helperSrc, path.join(binDir, 'canette-helper.exe'));
  } else {
    console.log(`Note: ${path.relative(rootDir, helperSrc)} not found; skipping native helper copy.`);
  }

  console.log(`\nStaged ${path.relative(rootDir, outDir)}:`);
  for (const relPath of listFilesRecursive(outDir)) {
    console.log(`  - ${relPath}`);
  }
}

main().catch((err) => {
  console.error('Failed to stage plugin:', err);
  process.exit(1);
});
