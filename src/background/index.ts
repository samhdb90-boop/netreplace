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
import { grantsOrigin, originOf, validatePresetUrl } from '../shared/scope';
import { makeSnapshot } from '../shared/schema';
import { DocStore } from '../shared/store';
import { runBodyStage, runHeaderStage } from '../shared/engine/transform';
import type { StageMeta } from '../shared/types';
import { isFirefox } from '../shared/api';
import { clearSite } from './reset';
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
chrome.permissions.onAdded.addListener(() => void sessions.refreshGrants());
chrome.permissions.onRemoved.addListener(() => void sessions.refreshGrants());

/* ------------------------------------------------------------- coverage */

async function coverage(): Promise<Coverage> {
  const snap = makeSnapshot(store.doc);
  const needsAll = snap.activeRules.some((r) => r.scope.kind === 'all' || r.scope.kind === 'tab');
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

let resetting = false;

async function resetAndOpen(raw: string): Promise<Reply> {
  const url = validatePresetUrl(raw);
  if (!url) return { ok: false, error: 'Invalid reset URL' };
  if (resetting) return { ok: false, error: 'Reset already running' };
  resetting = true;
  try {
    const has = await chrome.permissions.contains({ permissions: ['browsingData'] });
    if (!has) return { ok: false, error: 'Reset permission missing' };
    sessions.suspend(url.origin);
    const result = await clearSite(TARGET, url.href, (opts, data) =>
      chrome.browsingData.remove(opts, data)).finally(() => sessions.resume());
    if (!result.ok) return { ok: true, reset: result };
    const opened = await sessions.openWithRules(url.href);
    if (!opened.ok) return { ok: false, error: 'Reset completed. ' + opened.error + ' Retry with Open with rules.' };
    return { ok: true, reset: result };
  } finally {
    resetting = false;
    broadcast();
  }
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
      case 'trace':
        await sessions.setTrace(req.enabled === true);
        return { ok: true, traceUntil: sessions.traceUntil };
      case 'getActivity':
        return { ok: true, activity: sessions.ring.entries(), traceUntil: sessions.traceUntil };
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
        if (req.mode !== 'site') return { ok: false, error: 'Only site reset is supported' };
        return await resetAndOpen(req.url ?? store.doc.settings.resetPresetUrl);
      }
      case 'test': {
        const snap = {
          doc: store.doc,
          activeRules: [{ ...req.rule, enabled: true }],
        };
        const meta: StageMeta = {
          tabId: req.rule.scope.kind === 'tab' ? (req.rule.scope.tabId ?? -1) : -1,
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
  if (req.kind === 'resetAndOpen' || req.kind === 'openWithRules' || req.kind === 'trace') {
    const trusted = ['popup/index.html', 'manager/index.html'].some(
      path => _sender.url === chrome.runtime.getURL(path));
    if (_sender.id !== chrome.runtime.id || !trusted) {
      sendResponse({ ok: false, error: 'Open the NetReplace popup first' });
      return false;
    }
  }
  void handle(req).then(sendResponse);
  return true; // async response
});
