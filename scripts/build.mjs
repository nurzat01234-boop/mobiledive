import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const entryFile = path.join(rootDir, 'src', 'cli.js');
const outFile = path.join(rootDir, 'dist', 'mobiledive.mjs');

await fs.mkdir(path.dirname(outFile), { recursive: true });

await esbuild.build({
  entryPoints: [entryFile],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __mobilediveCreateRequire } from 'node:module';",
      'const require = __mobilediveCreateRequire(import.meta.url);',
    ].join('\n'),
  },
});

await fs.chmod(outFile, 0o755);
const stat = await fs.stat(outFile);
console.log(`Built single-file bundle: ${outFile} (${(stat.size / 1024).toFixed(1)} KB)`);
