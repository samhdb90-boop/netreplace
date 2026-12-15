/**
 * Package dist/* into installable archives:
 *   release/NetReplace-Chromium.zip — manifest.json at archive root
 *   release/NetReplace-Firefox.zip  — for about:debugging temporary install
 * Copies docs/START-HERE.md beside the archives.
 */

import archiver from 'archiver';
import { createWriteStream, copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const release = resolve(root, 'release');
mkdirSync(release, { recursive: true });

async function zipDir(srcDir, outFile) {
  if (!existsSync(srcDir)) throw new Error(`${srcDir} does not exist — run npm run build first`);
  await new Promise((res, rej) => {
    const out = createWriteStream(outFile);
    const zip = archiver('zip', { zlib: { level: 9 } });
    out.on('close', res);
    zip.on('error', rej);
    zip.pipe(out);
    zip.directory(srcDir, false); // manifest.json at archive root
    void zip.finalize();
  });
  console.log(`wrote ${outFile}`);
}

await zipDir(resolve(root, 'dist/chromium'), resolve(release, 'NetReplace-Chromium.zip'));
await zipDir(resolve(root, 'dist/firefox'), resolve(release, 'NetReplace-Firefox.zip'));

for (const doc of ['START-HERE.md']) {
  const src = resolve(root, 'docs', doc);
  if (existsSync(src)) copyFileSync(src, resolve(release, doc));
}
console.log('release ready');
