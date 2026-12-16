import { grantsOrigin } from '../shared/scope';
/**
 * Global interception controller — owns the master switch, tab eligibility
 * and adapter lifecycle for the ACTIVE profile.
 *
 * Scope rules:
 *  - The master switch is the user's opt-in. OFF detaches every hook but
 *    keeps checked rules. ON with zero effective rules releases hooks too.
 *  - Eligible tabs are normal (non-incognito) http(s) tabs, plus tabs armed
 *    by "Open with rules" before they navigate.
 *  - Chromium: one debugger adapter per eligible tab. Firefox: one global
 *    webRequest registration, runtime-gated per event.
 *  - Where a rule applies is decided per request by the engine (rule scope),
 *    not by which tab was "started".
 *  - Interception never persists across restarts unless 'resume' is set.
 */

import type { AdapterSpec, SessionHooks, TabSessionAdapter } from '../adapters/contract';
import { ActivityRing } from '../shared/activity';
import { matrixFor } from '../shared/capabilities';
import { makeSnapshot } from '../shared/schema';
import { originOf } from '../shared/scope';
import type {
  AttachState,
  Rule,
  SessionInfo,
  WhyInfo,
} from '../shared/types';
import type { DocStore } from '../shared/store';

interface TabInfo {
  origin: string | null; // null → non-http(s) or unknown
  armed: boolean; // created by openWithRules, awaiting its first navigation
}

interface AttachEntry {
  state: AttachState;
  detail?: string;
  adapter: TabSessionAdapter;
  observingUntil?: number;
}

/** Per-tab counters + diagnostics — shared by per-tab and global adapters. */
interface TabStats {
  replacements: number;
  lastWhy: WhyInfo | null;
}

export class GlobalController {
  private attached = new Map<number, AttachEntry>();
  private tabs = new Map<number, TabInfo>();
  private stats = new Map<number, TabStats>();
  private globalAdapter: TabSessionAdapter | null = null;
  private globalActive = false;
  private suspended: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  readonly ring = new ActivityRing();
  traceUntil = 0;
  private traceTimer?: ReturnType<typeof setTimeout>;

  private async syncTrace(tabId: number, entry: AttachEntry): Promise<void> {
    if (!entry.adapter.trace || entry.state !== 'active') return;
    const origin = this.tabs.get(tabId)?.origin;
    const until = this.traceUntil > Date.now() && origin && grantsOrigin(this.grants, origin) &&
      makeSnapshot(this.store.doc).activeRules.some(r => r.target === 'request-body')
      ? this.traceUntil : 0;
    if ((entry.observingUntil ?? 0) === until) return;
    entry.observingUntil = until;
    await entry.adapter.trace(until);
  }

  setTrace(enabled: boolean): Promise<void> {
    return this.serial(async () => {
      clearTimeout(this.traceTimer);
      this.traceUntil = enabled ? Date.now() + 300_000 : 0;
      if (enabled) this.traceTimer = setTimeout(() => void this.setTrace(false), 300_000);
      await Promise.all([...this.attached].map(([id, e]) => this.syncTrace(id, e)));
      this.notify();
    });
  }

  constructor(
    private spec: AdapterSpec,
    private store: DocStore,
    private notify: () => void,
  ) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  private grants: string[] = [];
  private grantEpoch = 0;

  async refreshGrants(): Promise<void> {
    const epoch = ++this.grantEpoch;
    this.grants = [];
    const perms = await chrome.permissions.getAll().catch(() => ({ origins: [] }));
    if (epoch !== this.grantEpoch) return;
    this.grants = perms.origins ?? [];
    this.notify();
    this.docChanged();
  }

  async init(): Promise<void> {
    await this.refreshGrants();
    try {
      const all = await chrome.tabs.query({});
      for (const t of all) {
        if (t.id === undefined || t.incognito) continue;
        this.tabs.set(t.id, { origin: t.url ? originOf(t.url) : null, armed: false });
      }
    } catch {
      /* tabs API failure → stay empty; events will fill in */
    }
    await this.reconcile();
  }

  /* ------------------------------------------------------- master state */

  masterOn(): boolean {
    return this.store.doc.master.on;
  }

  /** Rules that could do work (enabled + supported on this browser). */
  private hasEffectiveRules(): boolean {
    const snap = makeSnapshot(this.store.doc);
    const matrix = matrixFor(this.spec.id);
    return this.grants.length > 0 && snap.activeRules.some((r) => {
      if (matrix[r.target] === 'unavailable') return false;
      if (r.scope.kind === 'tab') return r.scope.tabId !== undefined && this.tabs.has(r.scope.tabId);
      if (r.scope.kind === 'site') return grantsOrigin(this.grants, r.destinationOrigin);
      if (r.scope.kind === 'sites') return r.scope.origins.some(o => grantsOrigin(this.grants, o));
      return true;
    });
  }

  async setMaster(on: boolean): Promise<void> {
    if (!on && this.traceUntil) await this.setTrace(false);
    const saved = await this.store.apply({ op: 'setMaster', on });
    if (!saved.ok) throw new Error(saved.error);
    await this.reconcile();
  }

  async stopAll(): Promise<void> {
    if (this.traceUntil) await this.setTrace(false);
    const saved = await this.store.apply({ op: 'setMaster', on: false });
    await this.serial(() => this.detachAll());
    if (!saved.ok) throw new Error(saved.error);
  }

  /** Pause new transformations without detaching (used by Reset & open). */
  suspend(origin: string): void {
    this.suspended = origin;
  }

  async resume(): Promise<void> {
    this.suspended = null;
    await this.reconcile();
  }

  /* --------------------------------------------------------- tab events */

  onTabCreated(tab: { id?: number; incognito?: boolean; url?: string }): void {
    if (tab.id === undefined || tab.incognito) return;
    // Preserve an existing entry — openWithRules may have armed this tab
    // before the onCreated event is delivered.
    const prev = this.tabs.get(tab.id);
    this.tabs.set(tab.id, {
      origin: tab.url ? originOf(tab.url) : null,
      armed: prev?.armed ?? false,
    });
    void this.reconcile();
  }

  onTabUpdated(
    tabId: number,
    change: { url?: string },
    tab?: { incognito?: boolean; url?: string },
  ): void {
    if (tab?.incognito === true) {
      this.tabs.delete(tabId);
      this.stats.delete(tabId);
      void this.detachTab(tabId);
      return;
    }
    const info = this.tabs.get(tabId) ?? { origin: null, armed: false };
    if (change.url !== undefined || tab?.url !== undefined) {
      const url = change.url ?? tab?.url;
      info.origin = url ? originOf(url) : null;
      // Any real navigation (to an http(s) page OR a restricted page) ends
      // the armed window — don't stay armed on chrome:///about: pages.
      if (url && url !== 'about:blank') info.armed = false;
    }
    this.tabs.set(tabId, info);
    // A tab that became ineligible (navigated to a restricted page) is
    // detached; a newly-eligible tab is attached — navigation between http
    // sites keeps the adapter live so scopes apply across sites.
    void this.reconcile();
  }

  onTabRemoved(tabId: number): void {
    this.tabs.delete(tabId);
    this.stats.delete(tabId);
    void this.detachTab(tabId);
  }

  onTabReplaced(addedId: number, removedId: number): void {
    const info = this.tabs.get(removedId);
    this.tabs.delete(removedId);
    this.stats.delete(removedId); // don't leak counters from the replaced tab
    if (info) this.tabs.set(addedId, info);
    void this.serial(async () => {
      await this.detachTabInner(removedId);
      await this.reconcileInner();
    });
  }

  /* ----------------------------------------------------------- reconcile */

  private eligibleTabIds(): number[] {
    const out: number[] = [];
    for (const [id, info] of this.tabs) {
      if (info.origin !== null || info.armed) out.push(id);
    }
    return out;
  }

  /** Public for adapter runtime checks: an observed normal tab. */
  isTabEligible(tabId: number): boolean {
    const info = this.tabs.get(tabId);
    return info !== undefined && (info.origin !== null || info.armed);
  }

  private reconcile(): Promise<void> {
    return this.serial(() => this.reconcileInner());
  }

  private async reconcileInner(): Promise<void> {
    const need = this.masterOn() && this.hasEffectiveRules();
    if (this.spec.global === true) {
      if (need && this.globalAdapter === null) {
        this.globalAdapter = this.spec.create(0, this.makeHooks());
        try {
          await this.globalAdapter.start();
          this.globalActive = true;
        } catch (e) {
          this.globalAdapter = null;
          this.globalActive = false;
          console.warn('NetReplace: global adapter start failed', e);
        }
        this.notify();
      } else if (!need && this.globalAdapter !== null) {
        const a = this.globalAdapter;
        this.globalAdapter = null;
        this.globalActive = false;
        await a.stop().catch(() => undefined);
        this.notify();
      }
      return;
    }
    // Per-tab adapters (Chromium).
    for (const [tabId] of [...this.attached]) {
      if (!need || !this.eligibleTabIds().includes(tabId)) {
        await this.detachTabInner(tabId);
      }
    }
    if (need) {
      for (const tabId of this.eligibleTabIds()) {
        const cur = this.attached.get(tabId);
        if (cur && (cur.state === 'active' || cur.state === 'starting')) {
          await this.syncTrace(tabId, cur);
          continue;
        }
        if (cur && cur.state === 'degraded') continue; // no retry storms
        await this.attachTabInner(tabId, cur?.adapter);
      }
    }
  }

  private statsFor(tabId: number): TabStats {
    let s = this.stats.get(tabId);
    if (!s) {
      s = { replacements: 0, lastWhy: null };
      this.stats.set(tabId, s);
    }
    return s;
  }

  private async attachTabInner(
    tabId: number,
    existing?: TabSessionAdapter,
  ): Promise<void> {
    const adapter = existing ?? this.spec.create(tabId, this.makeHooks());
    const entry: AttachEntry = { state: 'starting', adapter };
    this.attached.set(tabId, entry);
    this.notify();
    try {
      await adapter.start();
      entry.state = 'active';
      await this.syncTrace(tabId, entry);
      delete entry.detail;
      // A doc revision may have landed mid-attach — refresh patterns once so
      // a stale buildPatterns() result can't outlive the revision.
      if (adapter.reconfigure) await adapter.reconfigure().catch(() => undefined);
    } catch (e) {
      entry.state = 'degraded';
      entry.detail = (e as Error).message;
      this.statsFor(tabId).lastWhy = {
        reason: 'debugger-disconnected',
        detail: entry.detail,
        action: 'This tab could not be attached — reload it or toggle master.',
      };
    }
    this.notify();
  }

  private async detachTabInner(tabId: number): Promise<void> {
    const entry = this.attached.get(tabId);
    if (!entry) return;
    this.attached.delete(tabId);
    this.notify();
    try {
      await entry.adapter.stop();
    } catch {
      /* release is best-effort */
    }
  }

  private detachTab(tabId: number): Promise<void> {
    return this.serial(() => this.detachTabInner(tabId));
  }

  private async detachAll(): Promise<void> {
    for (const tabId of [...this.attached.keys()]) await this.detachTabInner(tabId);
    if (this.globalAdapter) {
      const a = this.globalAdapter;
      this.globalAdapter = null;
      this.globalActive = false;
      await a.stop().catch(() => undefined);
    }
    this.notify();
  }

  /** Config revision changed: refresh interception patterns + re-evaluate. */
  docChanged(): void {
    void this.serial(async () => {
      for (const entry of this.attached.values()) {
        if (entry.state === 'active' && entry.adapter.reconfigure) {
          await entry.adapter.reconfigure().catch(() => undefined);
        }
      }
      await this.reconcileInner();
    });
  }

  /* ------------------------------------------------------------- queries */

  list(): SessionInfo[] {
    const out: SessionInfo[] = [];
    for (const [tabId, e] of this.attached) {
      out.push({
        tabId,
        topOrigin: this.tabs.get(tabId)?.origin ?? '',
        state: e.state,
        replacements: this.stats.get(tabId)?.replacements ?? 0,
        ...(e.detail !== undefined ? { detail: e.detail } : {}),
      });
    }
    if (this.spec.global === true && this.globalActive && out.length === 0) {
      // Global adapter reports a synthetic row so the UI can show coverage.
      out.push({ tabId: -1, topOrigin: '', state: 'active', replacements: this.totalReplacements() });
    }
    return out;
  }

  stateFor(tabId: number): AttachState | 'off' {
    if (this.spec.global === true)
      return this.globalActive ? 'active' : 'off';
    return this.attached.get(tabId)?.state ?? 'off';
  }

  sessionFor(tabId: number): SessionInfo | null {
    if (this.spec.global === true) {
      if (!this.globalActive) return null;
      return {
        tabId,
        topOrigin: this.tabs.get(tabId)?.origin ?? '',
        state: 'active',
        replacements: this.stats.get(tabId)?.replacements ?? 0,
      };
    }
    const e = this.attached.get(tabId);
    if (!e) return null;
    return {
      tabId,
      topOrigin: this.tabs.get(tabId)?.origin ?? '',
      state: e.state,
      replacements: this.stats.get(tabId)?.replacements ?? 0,
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
    };
  }

  totalReplacements(): number {
    let n = 0;
    for (const s of this.stats.values()) n += s.replacements;
    return n;
  }

  /** Rules that could match in this tab's context (scope-aware count). */
  applicableRules(tabId: number, topOrigin: string | null): number {
    const snap = makeSnapshot(this.store.doc);
    return snap.activeRules.filter((r) => ruleAppliesToContext(r, tabId, topOrigin)).length;
  }

  resetCounters(): void {
    this.ring.clear();
    for (const s of this.stats.values()) s.replacements = 0;
    this.notify();
  }

  /* --------------------------------------------------------- open/reset */

  /** Navigate only after the adapter is ready. Keep failures visible. */
  async openWithRules(url: string): Promise<{ ok: boolean; error?: string }> {
    const relevant = makeSnapshot(this.store.doc).activeRules.some(r =>
      r.scope.kind !== 'tab' && matrixFor(this.spec.id)[r.target] !== 'unavailable');
    if (!this.masterOn() || !relevant) {
      await chrome.tabs.create({ url });
      return { ok: true };
    }
    if (!this.hasEffectiveRules()) return { ok: false, error: 'Grant site access before opening with rules.' };
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    const id = tab.id;
    if (id === undefined) return { ok: false, error: 'Tab creation failed.' };
    this.tabs.set(id, { origin: null, armed: true });
    try {
      await this.reconcile();
      const entry = this.attached.get(id);
      const ready = this.spec.global ? this.globalActive : entry?.state === 'active';
      if (!grantsOrigin(this.grants, new URL(url).origin)) throw new Error('Grant site access before opening with rules.');
      if (!ready || !this.masterOn() || !this.tabs.get(id)?.armed)
        throw new Error(entry?.detail ?? 'Rules are not ready.');
      await chrome.tabs.update(id, { url, active: true });
      return { ok: true };
    } catch (e) {
      const current = await chrome.tabs.get(id).catch(() => null);
      if (current?.url === 'about:blank' && !current.pendingUrl)
        await chrome.tabs.remove(id).catch(() => undefined);
      return { ok: false, error: (e as Error).message };
    }
  }

  /* ------------------------------------------------------------- hooks */

  private makeHooks(): SessionHooks {
    return {
      snapshot: () => makeSnapshot(this.store.doc),
      gate: (tabId, destination) => {
        if (this.suspended && this.suspended === destination) return { ok: false, reason: 'suspended' };
        if (!this.masterOn()) return { ok: false, reason: 'master-off' };
        if (!this.isTabEligible(tabId) || !grantsOrigin(this.grants, destination))
          return { ok: false, reason: 'missing-permission' };
        if (this.spec.global === true) return { ok: this.globalActive };
        const e = this.attached.get(tabId);
        if (!e) return { ok: false, reason: 'no-session' };
        if (e.state === 'degraded') return { ok: false, reason: 'degraded' };
        return { ok: true };
      },
      isTabEligible: (tabId) => this.isTabEligible(tabId),
      updated: () => this.notify(),
      record: (tid, direction, method, destinationOrigin, outcomes, observation) => {
        const s = this.statsFor(tid);
        for (const o of outcomes) {
          this.ring.pushOutcome(
            { time: Date.now(), tabId: tid, origin: destinationOrigin, method, direction,
              observation: o.target === 'request-body' && o.outcome === 'applied' ? observation : undefined },
            o,
          );
          if (o.outcome === 'applied') s.replacements += o.replacements;
          if ((o.outcome === 'failed' || o.outcome === 'skipped') && o.reason) {
            s.lastWhy = {
              reason: reasonToWhy(o.reason),
              detail: o.reason,
              action: whyAction(reasonToWhy(o.reason)),
            };
          }
        }
        if (outcomes.length) this.notify();
      },
      note: (tid, direction, method, destinationOrigin, reason) => {
        this.ring.push({
          time: Date.now(),
          tabId: tid,
          origin: destinationOrigin,
          method,
          direction,
          ruleId: '',
          ruleName: '(stage)',
          replacements: 0,
          outcome: ['adapter-error', 'network-error', 'continue-rejected', 'trace-unavailable', 'trace-stop-failed'].includes(reason)
            ? 'failed' : 'skipped',
          reason,
        });
        this.statsFor(tid).lastWhy = {
          reason: reasonToWhy(reason),
          detail: reason,
          action: whyAction(reasonToWhy(reason)),
        };
        this.notify();
      },
      onInterruption: (tid, reason) => {
        const e = this.attached.get(tid);
        if (!e) return;
        e.state = 'degraded';
        e.detail = reason;
        this.statsFor(tid).lastWhy = {
          reason: 'debugger-disconnected',
          detail: reason,
          action: 'Toggle master OFF then ON, or reload the tab.',
        };
        this.notify();
        void e.adapter.stop().catch(() => undefined);
      },
      limits: () => {
        const st = this.store.doc.settings;
        return {
          maxBodyBytes: st.maxBodyBytes,
          maxBufferedBodies: st.maxBufferedBodies,
          maxEditsPerStage: st.maxEditsPerStage,
          matchBudgetMs: st.matchBudgetMs,
        };
      },
    };
  }

  /** Derive the "Why didn't it work?" answer for a tab. */
  whyFor(tabId: number, currentOrigin: string | null): WhyInfo {
    if (this.suspended && this.suspended === currentOrigin) {
      return {
        reason: 'stopped',
        detail: 'Interception is suspended while a site reset is in progress.',
        action: 'Wait for the reset to finish.',
      };
    }
    if (!this.masterOn()) {
      return {
        reason: 'stopped',
        detail: 'The master switch is OFF.',
        action: 'Turn NetReplace on in the popup.',
      };
    }
    const snap = makeSnapshot(this.store.doc);
    if (snap.activeRules.length === 0) {
      return {
        reason: 'no-match',
        detail: 'No rules are enabled in the active profile.',
        action: 'Enable or create a rule.',
      };
    }
    const e = this.attached.get(tabId);
    if (this.spec.global !== true) {
      const info = this.tabs.get(tabId);
      if (info !== undefined && info.origin === null && !info.armed) {
        return {
          reason: 'wrong-site',
          detail: 'This tab is on a restricted page.',
          action: 'NetReplace only intercepts http(s) tabs.',
        };
      }
      if (!e || e.state === 'degraded') {
        return {
          reason: 'debugger-disconnected',
          detail: e?.detail ?? 'This tab is not attached.',
          action: 'Toggle master OFF then ON, or reload the tab.',
        };
      }
    }
    const applicable = snap.activeRules.filter((r) =>
      ruleAppliesToContext(r, tabId, currentOrigin),
    );
    if (applicable.length === 0) {
      return {
        reason: 'no-match',
        detail: 'No enabled rule applies to this tab or its sites.',
        action: 'Check the rule scope menu in the editor.',
      };
    }
    const lastWhy = this.stats.get(tabId)?.lastWhy;
    if (lastWhy) return lastWhy;
    return {
      reason: 'no-events',
      detail: 'No eligible request was seen yet.',
      action: 'Trigger the request you expect the rule to match.',
    };
  }
}

/** Could this rule produce work in this tab context (for UI hints only —
 *  the engine performs the authoritative per-request check). */
function ruleAppliesToContext(
  r: Rule,
  tabId: number,
  topOrigin: string | null,
): boolean {
  switch (r.scope.kind) {
    case 'all':
      return true;
    case 'tab':
      return r.scope.tabId === tabId;
    case 'sites':
      return topOrigin !== null && r.scope.origins.includes(topOrigin);
    default: // 'site'
      return topOrigin !== null && r.destinationOrigin === topOrigin;
  }
}

function reasonToWhy(reason: string): WhyInfo['reason'] {
  if (reason.includes('permission') || reason.includes('not-approved')) return 'missing-permission';
  if (reason === 'no-match' || reason === 'field-missing') return 'no-match';
  if (reason === 'over-size-limit' || reason === 'output-over-limit') return 'size-limit';
  if (reason.includes('media') || reason.includes('compressed') || reason.includes('decode'))
    return 'unsupported-payload';
  if (reason.includes('debugger') || reason.includes('disconnected') || reason === 'degraded')
    return 'debugger-disconnected';
  if (reason === 'stopping' || reason === 'not-active' || reason === 'no-session'
    || reason === 'master-off' || reason === 'suspended') return 'stopped';
  if (reason === 'wrong-origin' || reason === 'destination-not-selected' || reason === 'wrong-tab')
    return 'wrong-site';
  return 'no-match';
}

function whyAction(r: WhyInfo['reason']): string {
  switch (r) {
    case 'stopped': return 'Turn the master switch on.';
    case 'wrong-site': return 'Adjust the rule scope to cover this site or tab.';
    case 'missing-permission': return 'Grant the site permission the rule needs.';
    case 'no-match': return 'Check Find text, scope and filters in the editor.';
    case 'unsupported-payload': return 'This payload type is not transformable (see LIMITATIONS).';
    case 'size-limit': return 'Raise the body size limit in Settings or narrow the rule.';
    case 'debugger-disconnected': return 'Toggle master OFF then ON, or reload the tab.';
    case 'no-events': return 'Trigger the request the rule should match.';
    case 'unsupported-target': return 'This browser cannot transform that target.';
  }
}
