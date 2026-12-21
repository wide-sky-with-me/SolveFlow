import { prepareImageCodec } from '../../scripts/prepare-image-codec.mjs';
import { build } from 'esbuild';
import { dirname, extname, resolve } from 'node:path';
import { cp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { appearanceBootScript } from './src/browser/appearance-preference.ts';
await rm('dist', { recursive: true, force: true });
await mkdir('dist/public', { recursive: true });
await prepareImageCodec('dist/public');
// Apply the saved palette before paint while keeping script-src restricted to self.
await writeFile('dist/public/appearance-boot.js', appearanceBootScript());
// Decision: .agents/notes/implemented/architecture/2026-12-13-exam-entry-and-static-delivery.md
// esbuild retains the entire re-exported z namespace (including all locales).
// Use static namespace access to the same public exports only for our browser inputs.
const browserSchemas = {
  name: 'exam-browser-schemas',
  setup(builder) {
    const sources = new Set([resolve('src/browser'), resolve('../../packages/contracts/dist')]);
    builder.onLoad({ filter: /\.[jt]sx?$/ }, async ({ path }) => {
      if (!sources.has(dirname(path))) return;
      const source = await readFile(path, 'utf8');
      const contents = source.replace(/^import \{ z \} from (['"]zod['"]);$/m, 'import * as z from $1;');
      if (contents !== source) return { contents, loader: extname(path).slice(1) };
    });
  },
};
const browser = await build({ plugins: [browserSchemas], entryPoints: ['src/browser/main.tsx'], outdir: 'dist/public', bundle: true, splitting: true, platform: 'browser', jsx: 'automatic', format: 'esm', target: ['safari16', 'chrome110'], minify: true, entryNames: '[name]-[hash]', assetNames: '[name]-[hash]', loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file', '.svg': 'file' }, metafile: true, define: { 'process.env.NODE_ENV': '"production"' } });
for (const file of Object.keys(browser.metafile.inputs)) if (/packages\/(agent|config|db)\/|src\/server\//.test(file)) throw new Error('PRIVATE_SERVER_CODE_IN_BROWSER');
const entries = Object.entries(browser.metafile.outputs);
const entry = entries.find(([, output]) => output.entryPoint === 'src/browser/main.tsx');
if (!entry) throw new Error('Missing browser entry.');
const [js, { cssBundle: css, imports }] = entry;
// Fetch shared dependencies during HTML parsing, never preload authenticated workspaces.
const preloads = imports.filter(asset => asset.kind === 'import-statement').map(asset =>
  '<link rel="modulepreload" href="/' + asset.path.split('/').at(-1) + '">').join('');
const icon = Object.keys(browser.metafile.outputs).find(p => p.endsWith('.svg')) ?? 'icon.svg';
if (!js || !icon) throw new Error('Missing browser entry or brand asset.');
await writeFile('dist/public/index.html', `<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#f5f7fb"><meta name="robots" content="noindex,nofollow">${preloads}<script src="/appearance-boot.js"></script><title>SolveFlow · 考试工作台</title><link rel="icon" href="/${icon.split('/').at(-1)}" type="image/svg+xml">${css ? `<link rel="stylesheet" href="/${css.split('/').at(-1)}">` : ''}<script type="module" src="/${js.split('/').at(-1)}"></script><div id="root"><main class="loading" role="status">正在连接…</main></div></html>`);
await cp('src/browser/icon.svg', 'dist/public/icon.svg');
for (const file of await readdir('dist/public')) if (/\.(js|css|html|svg)$/.test(file)) {
  const bytes = await readFile('dist/public/' + file);
  await writeFile('dist/public/' + file + '.br', brotliCompressSync(bytes));
  await writeFile('dist/public/' + file + '.gz', gzipSync(bytes));
}
await build({ entryPoints: ['src/server/main.ts'], outfile: 'dist/server.mjs', bundle: true, platform: 'node', target: 'node24', format: 'esm', external: ['@solveflow/db', 'sharp', '@node-rs/argon2', 'pg', 'ws', 'redis'], minify: true, banner: { js: "import { createRequire as __createRequire } from 'node:module';const require=__createRequire(import.meta.url);" } });
await writeFile('dist/browser-manifest.json', JSON.stringify(browser.metafile));
console.log('Built managed exam browser and server.');
