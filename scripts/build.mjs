/**
 * Build both extension distributions:
 *   dist/chromium — MV3 service worker build (chrome.debugger/CDP Fetch)
 *   dist/firefox  — MV3 background-scripts build (webRequest/filterResponseData)
 * Optionally --package → release/*.zip + START-HERE.
 *
 * Output is unminified so reviewers can read exactly what runs.
 */

import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeIcons } from './icons.mjs';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const TARGETS = ['chromium', 'firefox'];
const doPackage = process.argv.includes('--package');

for (const target of TARGETS) {
  const out = resolve(root, 'dist', target);

  // 1) UI bundle (popup + manager pages share the UI code).
  await build({
    root: resolve(root, 'src/ui'),
    base: './',
    plugins: [react()],
    logLevel: 'warn',
    build: {
      outDir: out,
      emptyOutDir: true,
      minify: false,
      sourcemap: true,
      target: 'es2022',
      rollupOptions: {
        input: {
          popup: resolve(root, 'src/ui/popup/index.html'),
          manager: resolve(root, 'src/ui/manager/index.html'),
        },
      },
    },
  });

  // 2) Background bundle (single classic script — works as MV3 service worker
  //    on Chromium and as a background script on Firefox).
  await build({
    root,
    logLevel: 'warn',
    define: { __TARGET__: JSON.stringify(target) },
    build: {
      outDir: out,
      emptyOutDir: false,
      minify: false,
      sourcemap: true,
      target: 'es2022',
      lib: {
        entry: resolve(root, 'src/background/index.ts'),
        formats: ['iife'],
        name: 'netreplace_bg',
      },
      rollupOptions: {
        output: { entryFileNames: 'background.js', inlineDynamicImports: true },
      },
    },
  });

  // 3) Manifest + icons. NR_TEST_HOSTS=1 bakes loopback host permissions into
  //    the manifest for automated e2e ONLY (normal builds use runtime grants).
  const { readFileSync, writeFileSync } = await import('node:fs');
  const mf = JSON.parse(readFileSync(resolve(root, 'manifest', `${target}.json`), 'utf8'));
  if (process.env.NR_TEST_HOSTS === '1') {
    mf.host_permissions = ['http://127.0.0.1:18080/*', 'http://127.0.0.1:18081/*'];
    // Pre-grant browsingData so the Reset & open flow is e2e-testable;
    // production builds keep it in optional_permissions.
    if (target === 'chromium') mf.permissions = [...(mf.permissions ?? []), 'browsingData'];
  }
  writeFileSync(resolve(out, 'manifest.json'), JSON.stringify(mf, null, 2));
  writeIcons(resolve(out, 'icons'));

  console.log(`built dist/${target}`);
}

if (doPackage) {
  execSync(`node "${resolve(root, 'scripts/package.mjs')}"`, { stdio: 'inherit', cwd: root });
}
