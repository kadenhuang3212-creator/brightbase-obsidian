// Builds main.js. Inside the Brightbase app's folder it also packs the zip Brightbase offers for download.
// Run: npm run build
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'cjs',
  target: 'es2020',
  platform: 'browser',
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
  outfile: 'main.js',
  minify: false,
  legalComments: 'none',
  logLevel: 'info',
});

if (existsSync('../public')) {
  rmSync('dist', { recursive: true, force: true });
  mkdirSync('dist/brightbase-sync', { recursive: true });
  cpSync('main.js', 'dist/brightbase-sync/main.js');
  cpSync('manifest.json', 'dist/brightbase-sync/manifest.json');
  cpSync('styles.css', 'dist/brightbase-sync/styles.css');
  mkdirSync('../public/downloads', { recursive: true });
  rmSync('../public/downloads/brightbase-obsidian-plugin.zip', { force: true });
  execFileSync('zip', ['-rqX', '../../public/downloads/brightbase-obsidian-plugin.zip', 'brightbase-sync'], { cwd: 'dist' });
  console.log('Packed public/downloads/brightbase-obsidian-plugin.zip');
}
