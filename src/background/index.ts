/**
 * NetReplace background entry (Chromium service worker + Firefox event page).
 * All listeners register synchronously at top level — an async gap would let
 * the worker sleep through the first event.
 *
 * v2: a global master switch drives interception. Per-tab "sessions" are now
 * attach states reconciled from the master + tab eligibility + rule scopes.
 */

import { chromiumAdapter } from '../adapters/chromium';
import { firefoxAdapter } from '../adapters/firefox';
import { matrixFor } from '../shared/capabilities';
import type { Coverage, Reply, Request, StateReply } from '../shared/messages';
import { originOf, validatePresetUrl } from '../shared/scope';
import { makeSnapshot } from '../shared/schema';
import { DocStore } from '../shared/store';
import { runBodyStage, runHeaderStage } from '../shared/engine/transform';
import type { StageMeta } from '../shared/types';
import { isFirefox } from '../shared/api';
import { GlobalController } from './sessions';

declare const __TARGET__: 'chromium' | 'firefox';
const TARGET: 'chromium' | 'firefox' =
  typeof __TARGET__ === 'undefined' ? (isFirefox() ? 'firefox' : 'chromium') : __TARGET__;

const store = new DocStore();
const loadedP = store.load();

const sessions = new GlobalController(
  TARGET === 'firefox' ? firefoxAdapter : chromiumAdapter,
  store,
  broadcast,
);

function broadcast(): void {
  // Toolbar badge mirrors the master switch at a glance.
  void chrome.action
    .setBadgeText({ text: sessions.masterOn() ? 'ON' : '' })
    .catch(() => undefined);
  if (sessions.masterOn())
    void chrome.action.setBadgeBackgroundColor({ color: '#137333' }).catch(() => undefined);
  void chrome.runtime
    .sendMessage({ kind: 'sessionsChanged', sessions: sessions.list() })
    .catch(() => undefined);
  void chrome.runtime.sendMessage({ kind: 'docChanged' }).catch(() => undefined);
  void chrome.runtime
    .sendMessage({ kind: 'activityChanged', replacements: sessions.ring.replacements })
    .catch(() => undefined);
}

store.onChange(() => {
  broadcast();
  sessions.docChanged();
});

loadedP.then(() => sessions.init()).catch(() => undefined);

/* -------------------------------------------------------- tab lifecycle */

chrome.tabs.onCreated.addListener((t) => sessions.onTabCreated(t));

chrome.tabs.onUpdated.addListener((tabId, change, tab) =>
  sessions.onTabUpdated(tabId, change as { url?: string }, tab),
);

chrome.tabs.onRemoved.addListener((tabId) => sessions.onTabRemoved(tabId));

if (chrome.tabs.onReplaced !== undefined) {
  chrome.tabs.onReplaced.addListener((added, removed) =>
    sessions.onTabReplaced(added, removed),
  );
}

// Permission grants change coverage → patterns may broaden/narrow.
chrome.permissions.onAdded.addListener(() => void sessions.docChanged());
chrome.permissions.onRemoved.addListener(() => void sessions.docChanged());

/* ------------------------------------------------------------- coverage */

/** Does the granted pattern list cover the exact origin o? */
function grantsOrigin(patterns: string[], o: string): boolean {
  let url: URL;
  try {
    url = new URL(o);
  } catch {
    return false;
  }
  const scheme = url.protocol.replace(':', '');
  for (const p of patterns) {
    if (p === '<all_urls>' || p === '*://*/*') return true;
    const m = /^(\*|http|https):\/\/(\*|\*\.[^/]+|[^/]+)\/\*$/.exec(p);
    if (!m) continue;
    const [, ps, ph] = m;
    if (ps !== '*' && ps !== scheme) continue;
    if (ph === '*') return true;
    const [phost] = ph!.split(':');
    if (phost!.startsWith('*.')) {
      const base = phost!.slice(2);
      if (url.hostname === base || url.hostname.endsWith(`.${base}`)) return true;
    } else if (url.hostname === phost) {
      return true;
    }
  }
  return false;
}

async function coverage(): Promise<Coverage> {
  const snap = makeSnapshot(store.doc);
  const needsAll = snap.activeRules.some((r) => r.scope.kind === 'all');
  const required = new Set<string>();
  for (const r of snap.activeRules) {
    if (r.scope.kind === 'site' && r.destinationOrigin !== '')
      required.add(r.destinationOrigin);
    if (r.scope.kind === 'sites')
      for (const o of r.scope.origins) required.add(o);
  }
  let granted: string[] = [];
  try {
    const perms = await chrome.permissions.getAll();
    granted = perms.origins ?? [];
  } catch {
    /* report gaps as missing */
  }
  const missing: string[] = [];
  for (const o of required) if (!grantsOrigin(granted, o)) missing.push(o);
  const allGranted =
    granted.includes('<all_urls>') ||
    granted.includes('*://*/*') ||
    (granted.includes('http://*/*') && granted.includes('https://*/*'));
  return {
    needsAllHosts: needsAll,
    allGranted,
    requiredOrigins: [...required],
    missingOrigins: missing,
  };
}

/* ------------------------------------------------------------ reset flow */

/** Data categories cleared by Reset & open (history excluded on purpose). */
const RESET_DATA: Record<string, boolean> = {
  cookies: true,
  localStorage: true,
  indexedDB: true,
  serviceWorkers: true,
  cacheStorage: true,
  fileSystems: true,
  webSQL: true,
};

interface ResetOutcome {
  ok: boolean;
  partial: boolean;
  failures: string[];
}

async function removeDataFor(url: URL, mode: 'site' | 'all'): Promise<ResetOutcome> {
  const failures: string[] = [];
  const origins = mode === 'site' ? [url.origin] : undefined;
  const hostnames = mode === 'site' ? [url.hostname] : undefined;
  // Try progressively smaller category sets — engines disagree on which
  // data types exist and which accept origin filters.
  let remaining = { ...RESET_DATA };
  for (let i = 0; i < 4; i++) {
    try {
      // `hostnames` is Firefox-only — Chrome's RemovalOptions rejects it.
      const opts: Record<string, unknown> =
        origins !== undefined
          ? TARGET === 'firefox'
            ? { origins, hostnames: hostnames!, since: 0 }
            : { origins, since: 0 }
          : { since: 0 };
      await chrome.browsingData.remove(
        opts as chrome.browsingData.RemovalOptions,
        remaining as chrome.browsingData.DataTypeSet,
      );
      return { ok: true, partial: failures.length > 0, failures };
    } catch (e) {
      const msg = (e as Error).message || 'browsingData.remove failed';
      if (msg.includes('not supported') || msg.includes('unknown') || msg.includes('Invalid')) {
        // Drop the named category and retry.
        const m = /dataToRemove\.(\w+)/.exec(msg);
        const key = m?.[1];
        if (key && key in remaining) {
          failures.push(key);
          delete remaining[key];
          continue;
        }
        // Unknown specific category → fall back to the safe minimal set.
        failures.push(msg);
        remaining = { cookies: true, localStorage: true };
      } else {
        failures.push(msg);
        break;
      }
    }
  }
  const succeeded = Object.keys(failures).length < Object.keys(RESET_DATA).length;
  return { ok: succeeded && failures.length === 0, partial: failures.length > 0, failures };
}

async function resetAndOpen(
  mode: 'site' | 'all',
  urlOverride?: string,
): Promise<ResetOutcome> {
  const preset =
    urlOverride !== undefined && urlOverride !== ''
      ? urlOverride
      : store.doc.settings.resetPresetUrl;
  const u = validatePresetUrl(preset);
  if (u === null) return { ok: false, partial: false, failures: ['no valid preset URL'] };
  sessions.suspend();
  let result: ResetOutcome;
  try {
    result = await removeDataFor(u, mode);
  } finally {
    // Resume BEFORE opening so the armed tab can attach — suspension must
    // gate transforms, not arming.
    await sessions.resume();
  }
  // Always open the preset — a partial reset still clears most data and the
  // user asked for the page; unsupported categories ride along in failures.
  return openPresetAfterReset(result, preset);
}

async function openPresetAfterReset(result: ResetOutcome, preset: string): Promise<ResetOutcome> {
  const opened = await sessions.openWithRules(preset);
  if (!opened.ok) {
    result.ok = false;
    result.partial = true;
    result.failures.push(`open: ${opened.error ?? 'failed'}`);
  }
  return result;
}

/* --------------------------------------------------------- message router */

async function handle(req: Request): Promise<Reply> {
  await loadedP;
  try {
    switch (req.kind) {
      case 'getState': {
        const tab = await chrome.tabs.get(req.tabId).catch(() => null);
        const topOrigin = tab?.url ? originOf(tab.url) : null;
        const snap = makeSnapshot(store.doc);
        const matrix = matrixFor(TARGET);
        const ruleHits: Record<string, number> = {};
        for (const ev of sessions.ring.entries()) {
          if (ev.ruleId !== '' && ev.outcome === 'applied')
            ruleHits[ev.ruleId] = (ruleHits[ev.ruleId] ?? 0) + ev.replacements;
        }
        const state: StateReply = {
          ok: true,
          master: store.doc.master.on,
          resume: store.doc.master.resume,
          hasWork: snap.activeRules.some((r) => matrix[r.target] !== 'unavailable'),
          session: sessions.stateFor(req.tabId),
          topOrigin,
          siteHost: topOrigin ? new URL(topOrigin).host : '',
          sessions: sessions.list(),
          applicableRules: sessions.applicableRules(req.tabId, topOrigin),
          enabledRules: snap.activeRules.length,
          replacements: sessions.sessionFor(req.tabId)?.replacements ?? 0,
          ruleHits,
          coverage: await coverage(),
          capabilities: matrix,
          suggestedTarget:
            (topOrigin && store.doc.settings.lastTargetByOrigin[topOrigin]) ||
            'response-body',
        };
        return { ok: true, state };
      }
      case 'setMaster': {
        await sessions.setMaster(req.on);
        broadcast();
        return { ok: true };
      }
      case 'stopAll': {
        await sessions.stopAll();
        broadcast();
        return { ok: true };
      }
      case 'getDoc':
        return { ok: true, doc: store.doc };
      case 'docOp': {
        const r = await store.apply(req.op);
        return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'op failed' };
      }
      case 'getActivity':
        return { ok: true, activity: sessions.ring.entries() };
      case 'clearActivity':
        sessions.ring.clear();
        broadcast();
        return { ok: true };
      case 'resetCounters':
        sessions.resetCounters();
        broadcast();
        return { ok: true };
      case 'whyNot': {
        const tab = await chrome.tabs.get(req.tabId).catch(() => null);
        const cur = tab?.url ? originOf(tab.url) : null;
        return { ok: true, why: sessions.whyFor(req.tabId, cur) };
      }
      case 'getCapabilities':
        return { ok: true, capabilities: matrixFor(TARGET) };
      case 'openWithRules': {
        if (validatePresetUrl(req.url) === null)
          return { ok: false, error: 'invalid URL' };
        const r = await sessions.openWithRules(req.url);
        return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'open failed' };
      }
      case 'resetAndOpen': {
        const has = await chrome.permissions.contains({ permissions: ['browsingData'] });
        if (!has) return { ok: false, error: 'browsingData permission not granted' };
        const reset = await resetAndOpen(req.mode, req.url);
        broadcast();
        return { ok: true, reset };
      }
      case 'test': {
        const snap = {
          doc: store.doc,
          activeRules: [{ ...req.rule, enabled: true }],
        };
        const meta: StageMeta = {
          tabId: -1,
          topOrigin: req.meta.destinationOrigin,
          destinationOrigin: req.meta.destinationOrigin,
          method: req.meta.method,
          path: req.meta.path,
          mediaType: req.meta.mediaType,
          direction: req.rule.target.startsWith('request') ? 'request' : 'response',
          declaredLength: null,
          contentEncoding: null,
          status: null,
        };
        const limits = {
          maxEditsPerStage: store.doc.settings.maxEditsPerStage,
          matchBudgetMs: store.doc.settings.matchBudgetMs,
        };
        if (req.rule.target.endsWith('-header')) {
          const headerName = req.rule.headerName ?? 'X-Test';
          const r = runHeaderStage(snap, meta, headerName, req.sample, limits);
          return {
            ok: true,
            test: {
              ok: true,
              text: r.value,
              replacements: r.replacements,
              outcomes: r.outcomes.map((o) => ({
                ruleName: o.ruleName,
                outcome: o.outcome,
                replacements: o.replacements,
                ...(o.reason !== undefined ? { reason: o.reason } : {}),
              })),
            },
          };
        }
        const r = runBodyStage(snap, meta, req.sample, limits);
        return {
          ok: true,
          test: {
            ok: true,
            text: r.text,
            replacements: r.replacements,
            outcomes: r.outcomes.map((o) => ({
              ruleName: o.ruleName,
              outcome: o.outcome,
              replacements: o.replacements,
              ...(o.reason !== undefined ? { reason: o.reason } : {}),
            })),
          },
        };
      }
      case 'openManager': {
        await chrome.tabs.create({ url: chrome.runtime.getURL('manager/index.html') });
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown message' };
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

chrome.runtime.onMessage.addListener((req: Request, _sender, sendResponse) => {
  void handle(req).then(sendResponse);
  return true; // async response
});
