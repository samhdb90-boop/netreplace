/**
 * Chromium end-to-end test (v2): installs dist/chromium (built with
 * NR_TEST_HOSTS=1 so loopback origins are pre-granted — a TEST-ONLY manifest
 * change), turns the master switch ON via extension messaging, and verifies
 * the server-side receipt — the real proof, not just extension logs.
 *
 * Scope coverage: site-scope rewrite + cross-origin isolation, all-sites
 * coverage across two origins, redirect-hop reevaluation, live mid-traffic
 * rule toggles, and 50 concurrent requests.
 *
 * Requires: `npm run build` with NR_TEST_HOSTS=1; the fixture server is
 * spawned by this file automatically.
 */

import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const DIST = join(ROOT, 'dist', 'chromium');
const SITE = 'http://127.0.0.1:18080';
const API = 'http://127.0.0.1:18081';

let server: ChildProcess;
let ctx: BrowserContext;
let extOrigin = '';
let profileDir = '';
let ruleSeq = 0;

async function waitServer(url: string, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok || r.status === 404) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`fixture server never answered ${url}`);
}

test.beforeAll(async () => {
  // Fail fast with a clear message when dist was built without the flag.
  const mf = JSON.parse(readFileSync(join(DIST, 'manifest.json'), 'utf8')) as {
    host_permissions?: string[];
  };
  if (!mf.host_permissions?.some((h) => h.includes('127.0.0.1')))
    throw new Error(
      'dist/chromium lacks test host_permissions — rebuild with `NR_TEST_HOSTS=1 npm run build`',
    );
  server = spawn('node', [join(ROOT, 'server', 'fixture.mjs')], { stdio: 'pipe' });
  await waitServer(`${SITE}/text`);
  profileDir = mkdtempSync(join(tmpdir(), 'nr-e2e-'));
  const profile = profileDir;
  ctx = await chromium.launchPersistentContext(profile, {
    // Bundled Chromium: branded Chrome >= 137 ignores --load-extension.
    headless: !!process.env.NR_CHROMIUM,
    ...(process.env.NR_CHROMIUM ? { executablePath: process.env.NR_CHROMIUM } : {}),
    args: [
      `--disable-extensions-except=${DIST}`,
      `--load-extension=${DIST}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
  // Find the extension's service worker → derive extension origin. The SW may
  // already be running by the time we get here, so check before waiting.
  const sw =
    ctx.serviceWorkers()[0] ??
    (await ctx.waitForEvent('serviceworker', { timeout: 15_000 }));
  // Node's URL.origin is 'null' for chrome-extension:// (non-special scheme).
  extOrigin = sw.url().slice(0, sw.url().indexOf('/', 'chrome-extension://'.length));
});

test.afterAll(async () => {
  await inExtensionPage(async () => {
    await chrome.runtime.sendMessage({ kind: 'stopAll' });
  }).catch(() => undefined);
  await ctx?.close();
  server?.kill();
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
});

// Rules persist in the doc across tests — delete them so earlier tests'
// scopes can't leak into later ones.
test.afterEach(async () => {
  await inExtensionPage(async () => {
    const d = await chrome.runtime.sendMessage({ kind: 'getDoc' });
    for (const id of Object.keys(d?.doc?.rules ?? {})) {
      await chrome.runtime.sendMessage({ kind: 'docOp', op: { op: 'deleteRule', id } });
    }
  }).catch(() => undefined);
});

/** Run a function inside an extension page (popup) as a normal tab. */
async function inExtensionPage<T, A = undefined>(
  fn: (arg: A) => Promise<T>,
  arg?: A,
): Promise<T> {
  const page = await ctx.newPage();
  await page.goto(`${extOrigin}/popup/index.html`);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return await page.evaluate(fn as (a: any) => Promise<T>, arg as any);
  } finally {
    await page.close();
  }
}

/** Poll a tab's attach state via getState until predicate or deadline. */
async function waitSession(pred: (session: string) => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await inExtensionPage(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18080/*' });
      if (tabs.length === 0) return 'off';
      const r = await chrome.runtime.sendMessage({ kind: 'getState', tabId: tabs[0]!.id! });
      return (r?.state?.session ?? 'off') as string;
    });
    if (pred(s)) return;
    if (Date.now() > deadline) throw new Error(`session state stuck at "${s}"`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Build a rule object; overrides merge onto sane defaults. */
function rule(p: Record<string, unknown>): Record<string, unknown> {
  const id = `r_e2e${String(++ruleSeq).padStart(13, '0')}`;
  return {
    id,
    name: `e2e ${id}`,
    enabled: true,
    group: '',
    target: 'response-body',
    scope: { kind: 'site', origins: [] },
    destinationOrigin: SITE,
    path: null,
    methods: 'all',
    mediaTypes: 'all',
    headerName: null,
    selector: { kind: 'whole', value: '' },
    find: '445',
    replace: '999',
    mode: 'literal',
    caseSensitive: true,
    replaceAll: true,
    ...p,
  };
}

/** Persist a rule and switch the master ON. */
async function upsertAndStart(r: Record<string, unknown>): Promise<void> {
  const out = await inExtensionPage(async (ruleObj: Record<string, unknown>) => {
    const u = await chrome.runtime.sendMessage({
      kind: 'docOp',
      op: { op: 'upsertRule', rule: ruleObj },
    });
    if (!u?.ok) return `upsert: ${JSON.stringify(u)}`;
    const m = await chrome.runtime.sendMessage({ kind: 'setMaster', on: true });
    if (!m?.ok) return `setMaster: ${JSON.stringify(m)}`;
    return null;
  }, r);
  if (out !== null) throw new Error(out ?? 'setup failed');
}

async function setEnabled(id: string, enabled: boolean): Promise<void> {
  await inExtensionPage(async ({ id, enabled }: { id: string; enabled: boolean }) => {
    await chrome.runtime.sendMessage({
      kind: 'docOp',
      op: { op: 'setRuleEnabled', id, enabled },
    });
  }, { id, enabled });
  // Give the pushed docChanged → reconfigure a beat.
  await new Promise((r) => setTimeout(r, 400));
}

test('request-body rule (This site): server receives replaced JSON exactly once', async () => {
  const demo = await ctx.newPage();
  await demo.goto(`${SITE}/`);
  const r = rule({ target: 'request-body', find: '445', replace: '543' });
  await upsertAndStart(r);
  await waitSession((s) => s === 'active');

  const resp = await demo.evaluate(async () => {
    const res = await fetch('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"id":"445","reference":"445"}',
    });
    return res.text();
  });
  expect(resp).toBe('{"id":"543","reference":"543"}');

  const receipts = (await (await fetch(`${SITE}/receipts`)).json()) as {
    bodyUtf8: string;
  }[];
  const echoPosts = receipts.filter((x) => x.bodyUtf8.includes('"id"'));
  expect(echoPosts).toHaveLength(1);
  expect(echoPosts[0]!.bodyUtf8).toBe('{"id":"543","reference":"543"}');
  await demo.close();
});

test('response-body rule (This site): page receives edited bytes', async () => {
  const demo = await ctx.newPage();
  await demo.goto(`${SITE}/`);
  const r = rule({ path: { kind: 'prefix', value: '/payload' } });
  await upsertAndStart(r);
  await waitSession((s) => s === 'active');
  const body = await demo.evaluate(async () => (await fetch('/payload')).text());
  expect(body).toBe('server says 999 for you');
  await demo.close();
});

test('This site scope does NOT touch a different destination origin', async () => {
  const demo = await ctx.newPage();
  await demo.goto(`${SITE}/`);
  await fetch(`${SITE}/receipts/clear`, { method: 'POST' });
  // Rule scoped strictly to the SITE origin; traffic to API must pass through.
  const r = rule({ target: 'request-body', find: '445', replace: '777' });
  await upsertAndStart(r);
  await waitSession((s) => s === 'active');

  await demo.evaluate(async (api) => {
    await fetch(`${api}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"id":"445"}',
    }).catch(() => undefined);
  }, API);
  await new Promise((r) => setTimeout(r, 300));

  const receipts = (await (await fetch(`${SITE}/receipts`)).json()) as {
    bodyUtf8: string;
    url?: string;
  }[];
  const apiPosts = receipts.filter((x) => x.bodyUtf8.includes('"id"'));
  expect(apiPosts.length).toBeGreaterThan(0);
  expect(apiPosts[0]!.bodyUtf8).toBe('{"id":"445"}'); // original, unmodified
  await demo.close();
});

test('All sites scope applies to both fixture origins', async () => {
  const demo = await ctx.newPage();
  await demo.goto(`${SITE}/`);
  const r = rule({
    scope: { kind: 'all', origins: [] },
    path: { kind: 'prefix', value: '/text' },
  });
  await upsertAndStart(r);
  await waitSession((s) => s === 'active');

  const a = await demo.evaluate(async () => (await fetch('/text')).text());
  const b = await demo.evaluate(async (api) => {
    const res = await fetch(`${api}/text`);
    return res.text();
  }, API);
  expect(a).toBe('The quick brown fox 999 jumps');
  expect(b).toBe('The quick brown fox 999 jumps');
  await demo.close();
});

test('redirect hop: final destination body is rewritten after 302', async () => {
  const demo = await ctx.newPage();
  await demo.goto(`${SITE}/`);
  const r = rule({ path: { kind: 'prefix', value: '/text' } });
  await upsertAndStart(r);
  await waitSession((s) => s === 'active');
  // /redirect → 302 → /text: the engine reevaluates URL/scope at the new hop.
  const body = await demo.evaluate(async () => (await fetch('/redirect')).text());
  expect(body).toBe('The quick brown fox 999 jumps');
  await demo.close();
});

test('mid-traffic toggle: disabling a rule applies live without reattach', async () => {
  const demo = await ctx.newPage();
  await demo.goto(`${SITE}/`);
  const r = rule({ path: { kind: 'prefix', value: '/text' } }) as { id: string };
  await upsertAndStart(r);
  await waitSession((s) => s === 'active');
  // Cache-buster query: path filter matches on pathname only, and this keeps
  // heuristic HTTP caching from serving a previously-rewritten body.
  let n = 0;
  const get = () =>
    demo.evaluate(async (i) => (await fetch(`/text?cb=${i}`)).text(), ++n);
  expect(await get()).toBe('The quick brown fox 999 jumps');

  await setEnabled(r.id, false);
  expect(await get()).toBe('The quick brown fox 445 jumps');

  await setEnabled(r.id, true);
  expect(await get()).toBe('The quick brown fox 999 jumps');
  await demo.close();
});

test('50 concurrent requests all pass through the pipeline', async () => {
  const demo = await ctx.newPage();
  await demo.goto(`${SITE}/`);
  const r = rule({ path: { kind: 'prefix', value: '/concurrent' } });
  await upsertAndStart(r);
  await waitSession((s) => s === 'active');
  const results = await demo.evaluate(async () => {
    const out = await Promise.all(
      Array.from({ length: 50 }, () => fetch('/concurrent').then((x) => x.text())),
    );
    return out;
  });
  for (const t of results) expect(t).toBe('ok 999');
  await demo.close();
});

test('reset clears site data and rewrites the first document', async () => {
  const seed = await ctx.newPage();
  await seed.goto(SITE + '/html');
  await seed.evaluate(() => {
    document.cookie = 'nr_fixture=present; path=/';
    localStorage.setItem('fixture', 'present');
  });
  await seed.goto(API + '/html');
  await seed.evaluate(() => localStorage.setItem('fixture', 'keep'));
  await upsertAndStart(rule({ path: { kind: 'exact', value: '/html' } }));
  const previous = new Set(ctx.pages());
  const out = await inExtensionPage(async (preset) => {
    const before = new Set((await chrome.tabs.query({})).map((t) => t.id));
    await chrome.runtime.sendMessage({
      kind: 'docOp',
      op: { op: 'updateSettings', settings: { resetPresetUrl: preset } },
    });
    const res = await chrome.runtime.sendMessage({ kind: 'resetAndOpen', mode: 'site' });
    if (!res?.ok) return { ok: false, error: `reply: ${JSON.stringify(res)}` };
    const reset = res.reset as { ok: boolean; failures: string[] } | undefined;
    if (reset !== undefined && reset.failures.length > 0 && reset.ok === false)
      return { ok: false, error: `reset: ${reset.failures.join(', ')}` };
    // tabs.query lags tabs.update — poll for the new tab to show the URL.
    const deadline = Date.now() + 8000;
    for (;;) {
      const after = await chrome.tabs.query({});
      const presetTab = after.find(
        (t) =>
          !before.has(t.id) &&
          (t.url?.startsWith(preset) || t.pendingUrl?.startsWith(preset)),
      );
      if (presetTab?.id !== undefined) {
        const st = await chrome.runtime.sendMessage({ kind: 'getState', tabId: presetTab.id });
        if (st?.state?.session === 'active') return { ok: true };
      }
      if (Date.now() > deadline) return { ok: false, error: 'preset tab never attached' };
      await new Promise((r2) => setTimeout(r2, 200));
    }
  }, `${SITE}/html`);
  expect(out.error).toBeUndefined();
  expect(out.ok).toBe(true);
  const presetPage = ctx.pages().find(p => !previous.has(p));
  expect(presetPage).toBeTruthy();
  await expect(presetPage!.locator('#count')).toHaveText('Status: 999 items');
  expect(await presetPage!.evaluate(() => localStorage.getItem('fixture'))).toBeNull();
  expect(await presetPage!.evaluate(() => document.cookie)).not.toContain('nr_fixture=');
  expect(await seed.evaluate(() => localStorage.getItem('fixture'))).toBe('keep');
  await seed.close();
  await presetPage!.close();
});

test('popup renders header, master switch and rule list', async () => {
  const page = await ctx.newPage();
  await page.goto(`${extOrigin}/popup/index.html`);
  await expect(page.locator('h1')).toHaveText('NetReplace', { timeout: 10_000 });
  await expect(page.locator('label.master')).toBeVisible();
  await expect(page.locator('ul.rule-list')).toBeVisible();
  await page.close();
});
