/**
 * Chromium adapter: chrome.debugger + CDP Fetch interception, per tab.
 *
 * - Attach only to the selected tab (flat target, protocol 1.3).
 * - Fetch.enable patterns are narrowed to the hosts of authorized
 *   destination origins (urlPattern can't express ports — the runtime
 *   origin check enforces the exact port).
 * - Request stage: header edits + body rewrites via continueRequest
 *   (postData is base64 on the wire).
 * - Response stage: header-only edits via continueResponse when the
 *   protocol accepts it; otherwise, and for body edits,
 *   getResponseBody → engine → fulfillRequest preserving status/headers.
 * - Every paused exchange has exactly one resolution; late events for a
 *   resolved requestId are ignored.
 */

import type {
  AdapterSpec,
  AuthorizeResult,
  SessionHooks,
  TabSessionAdapter,
} from './contract';
import type { RuleOutcome, StageMeta } from '../shared/types';
import {
  bodyBytesStage,
  runHeaderStage,
  type EngineLimits,
} from '../shared/engine/transform';
import {
  headerNameEditable,
  headerValueSafe,
  mediaEssence,
  ruleDirection,
  ruleMatchesMeta,
  charsetOf,
  isBodyMediaEligible,
} from '../shared/engine/filters';
import { originOf, pathOf } from '../shared/scope';
import { call } from '../shared/api';
import { inspectBody, networkCode, type Observation } from '../shared/diagnostics';

type FetchStage = 'request' | 'response';

interface HeaderEntry {
  name: string;
  value: string;
}

interface PausedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
}

interface RequestPausedParams {
  requestId: string;
  request: PausedRequest;
  frameId?: string;
  resourceType?: string;
  responseErrorReason?: string;
  responseStatusCode?: number;
  responseStatusText?: string;
  responseHeaders?: HeaderEntry[];
  redirectedRequestId?: string;
  networkId?: string;
}

interface Pause {
  stage: FetchStage;
  expired: boolean;
  /** True once a continue/fulfill command has been accepted by the browser —
   *  the finally path uses it to guarantee every pause gets a resolution. */
  resolved: boolean;
  done: Promise<void>;
  finish: () => void;
  timer: ReturnType<typeof setTimeout>;
}

const PAUSE_TIMEOUT_MS = 30_000;
/** getResponseBody wait bound — must stay under PAUSE_TIMEOUT_MS so the
 *  watchdog still owns expiry of genuinely stuck exchanges. */
const BODY_READ_TIMEOUT_MS = 12_000;
/** Max time stop()/reconfigure() waits for in-flight pauses to settle. */
const DRAIN_TIMEOUT_MS = 8_000;

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function b64encode(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK)
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function headerGet(entries: HeaderEntry[], name: string): string | null {
  const lower = name.toLowerCase();
  for (const h of entries) if (h.name.toLowerCase() === lower) return h.value;
  return null;
}

function objHeaderGet(headers: Record<string, string>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) if (k.toLowerCase() === lower) return headers[k]!;
  return null;
}

class ChromiumTabAdapter implements TabSessionAdapter {
  private pauses = new Map<string, Pause>();
  private bufferedBodies = 0;
  private stopping = false;
  private attached = false;
  private target: chrome.debugger.Debuggee;

  constructor(
    private tabId: number,
    private hooks: SessionHooks,
  ) {
    this.target = { tabId };
  }

  private traceUntil = 0;
  private pending = new Map<string, { info: Observation; start: number; timer: ReturnType<typeof setTimeout> }>();

  private finish(id: string, result: Observation['result'], status?: number, code?: string): void {
    const item = this.pending.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    this.pending.delete(id);
    item.info.result = result;
    if (code) item.info.networkCode = code;
    if (status !== undefined) item.info.status = status;
    item.info.elapsedMs = Math.max(0, Date.now() - item.start);
    this.hooks.updated?.();
  }

  private endTrace(): void {
    this.traceUntil = 0;
    for (const id of this.pending.keys()) this.finish(id, 'unavailable');
  }

  async trace(until: number): Promise<void> {
    if (!this.attached || this.stopping) return;
    const enable = until > Date.now();
    if (!enable) this.endTrace();
    try {
      await this.send(enable ? 'Network.enable' : 'Network.disable',
        enable ? { maxPostDataSize: 0 } : {});
      if (enable) this.traceUntil = until;
    } catch {
      this.endTrace();
      this.hooks.note(this.tabId, 'request', '', '', enable ? 'trace-unavailable' : 'trace-stop-failed');
    }
  }

  private observe(id: string | undefined, info: Observation): void {
    if (this.traceUntil <= Date.now()) return;
    if (!id) { info.result = 'unavailable'; return; }
    if (this.pending.has(id)) this.finish(id, 'unavailable');
    if (this.pending.size >= 100) this.finish(this.pending.keys().next().value!, 'unavailable');
    info.result = 'pending';
    this.pending.set(id, { info, start: Date.now(),
      timer: setTimeout(() => this.finish(id, 'unavailable'), 60_000) });
  }

  private onEvent = (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ): void => {
    if (source.tabId !== this.tabId) return;
    if (method.startsWith('Network.') && this.traceUntil > Date.now() && this.pending.size) {
      // Only retain a numeric status or a fixed outcome for an already edited request.
      const event = params as { requestId?: string; errorText?: string; corsErrorStatus?: object; response?: { status?: number };
        redirectResponse?: { status?: number }; canceled?: boolean } | undefined;
      const id = event?.requestId;
      if (!id || !this.pending.has(id)) return;
      if (method === 'Network.loadingFailed') {
        this.finish(id, event?.canceled ? 'cancelled' : 'network-failure', undefined,
          event?.corsErrorStatus ? 'CORS' : networkCode(event?.errorText));
      } else {
        const status = method === 'Network.responseReceived' ? event?.response?.status :
          method === 'Network.requestWillBeSent' ? event?.redirectResponse?.status : undefined;
        if (status && Number.isInteger(status) && status >= 100 && status <= 599)
          this.finish(id, 'response', status);
      }
      return;
    }
    if (method === 'Fetch.requestPaused') {
      this.handlePaused(params as RequestPausedParams).catch(() => {
        const p = params as RequestPausedParams;
        this.hooks.note(this.tabId, p.responseStatusCode !== undefined || p.responseErrorReason
          ? 'response' : 'request', '', '', 'adapter-error');
      });
    }
    // Fetch.authRequired: not handled — continueWithAuth untouched.
  };

  private onDetach = (source: chrome.debugger.Debuggee): void => {
    if (source.tabId !== this.tabId) return;
    this.attached = false;
    this.endTrace();
    this.hooks.onInterruption(this.tabId, 'debugger-disconnected');
  };

  private limits(): EngineLimits & { maxBodyBytes: number; maxBufferedBodies: number } {
    const l = this.hooks.limits();
    return {
      maxEditsPerStage: l.maxEditsPerStage,
      matchBudgetMs: l.matchBudgetMs,
      maxBodyBytes: l.maxBodyBytes,
      maxBufferedBodies: l.maxBufferedBodies,
    };
  }

  private gate(origin: string): AuthorizeResult {
    return this.hooks.gate(this.tabId, origin);
  }

  /**
   * Fetch.enable urlPatterns, narrowed to the hosts each rule scope can
   * reach. urlPattern can't express ports — the runtime origin check in the
   * engine enforces the exact origin. Per-stage host sets: a request-stage
   * rule only contributes its destinations to request patterns.
   *  - 'all'   → every host (the master switch is the opt-in)
   *  - 'sites' → each host in the rule's selected set
   *  - 'site'  → the recorded destination host
   *  - 'tab'   → every host, but only on the tab the rule is bound to
   */
  private buildPatterns(): Record<string, unknown>[] {
    const snap = this.hooks.snapshot();
    const reqHosts = new Set<string>();
    const respHosts = new Set<string>();
    const addHosts = (ruleHost: string | null, set: Set<string>): void => {
      set.add(ruleHost === null ? '*' : ruleHost);
    };
    for (const r of snap.activeRules) {
      const set = ruleDirection(r) === 'request' ? reqHosts : respHosts;
      const host = (o: string): string | null => {
        try {
          return new URL(o).host;
        } catch {
          return null;
        }
      };
      switch (r.scope.kind) {
        case 'all':
          addHosts(null, set);
          break;
        case 'sites':
          for (const o of r.scope.origins) addHosts(host(o), set);
          break;
        case 'tab':
          if (r.scope.tabId === this.tabId) addHosts(null, set);
          break;
        default: // 'site'
          addHosts(host(r.destinationOrigin), set);
      }
    }
    // A wildcard in a set absorbs the specific hosts in that set.
    if (reqHosts.has('*')) {
      reqHosts.clear();
      reqHosts.add('*');
    }
    if (respHosts.has('*')) {
      respHosts.clear();
      respHosts.add('*');
    }
    const patterns: Record<string, unknown>[] = [];
    for (const host of reqHosts)
      patterns.push({ urlPattern: `*://${host}/*`, requestStage: 'Request' });
    for (const host of respHosts)
      patterns.push({ urlPattern: `*://${host}/*`, requestStage: 'Response' });
    return patterns;
  }

  private patternsKey = '';

  /** Refresh Fetch.enable patterns after a config revision change. */
  async reconfigure(): Promise<void> {
    if (!this.attached || this.stopping) return;
    const patterns = this.buildPatterns();
    const key = JSON.stringify(patterns);
    if (key === this.patternsKey) return;
    try {
      if (patterns.length === 0) {
        // Zero applicable work: release interception hooks, keep the
        // debugger session so re-enabling rules needs no reattach. The wait
        // is bounded — a hung sendCommand must not deadlock reconfigure.
        await Promise.race([
          Promise.all([...this.pauses.values()].map(p => p.done)),
          delay(DRAIN_TIMEOUT_MS),
        ]);
        this.releasePauses();
        await this.send('Fetch.disable', {});
      } else {
        await this.send('Fetch.enable', { patterns });
      }
      this.patternsKey = key;
    } catch {
      this.hooks.onInterruption(this.tabId, 'reconfiguration-failed');
      return;
    }
  }

  async start(): Promise<void> {
    if (this.attached) return;
    await call<void>((cb) => chrome.debugger.attach(this.target, '1.3', cb));
    this.attached = true;
    chrome.debugger.onEvent.addListener(this.onEvent);
    chrome.debugger.onDetach.addListener(this.onDetach);
    try {
      // No applicable rules → no Fetch.enable (an empty patterns list's
      // interception semantics are version-dependent — don't rely on them).
      const patterns = this.buildPatterns();
      this.patternsKey = JSON.stringify(patterns);
      if (patterns.length > 0) await this.send('Fetch.enable', { patterns });
    } catch (e) {
      // Never leave a half-attached debugger session behind.
      chrome.debugger.onEvent.removeListener(this.onEvent);
      chrome.debugger.onDetach.removeListener(this.onDetach);
      try {
        await call<void>((cb) => chrome.debugger.detach(this.target, cb));
      } catch {
        /* best effort */
      }
      this.attached = false;
      throw e;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.endTrace();
    // A body read owns its pause until the browser settles the command —
    // but a hung sendCommand must not deadlock shutdown; detach anyway.
    await Promise.race([
      Promise.all([...this.pauses.values()].map(p => p.done)),
      delay(DRAIN_TIMEOUT_MS),
    ]);
    this.releasePauses();
    // 2) Disable our Fetch domain and release only OUR session.
    try {
      if (this.attached) await this.send('Fetch.disable', {});
    } catch {
      /* session may already be gone */
    }
    try {
      if (this.attached)
        await call<void>((cb) => chrome.debugger.detach(this.target, cb));
    } catch {
      /* already detached */
    }
    chrome.debugger.onEvent.removeListener(this.onEvent);
    chrome.debugger.onDetach.removeListener(this.onDetach);
    this.attached = false;
  }

  private send(method: string, params: Record<string, unknown>): Promise<unknown> {
    return call<unknown>((cb) =>
      chrome.debugger.sendCommand(this.target, method, params, (r) => cb(r)),
    );
  }

  /**
   * Send a pause-resolution command and mark the pause resolved on success.
   * Returns false on failure so callers can fall back — an unresolved pause
   * hangs the underlying request forever (user-visible breakage).
   */
  private async resolve(requestId: string, method: string, params: Record<string, unknown>): Promise<boolean> {
    const p = this.pauses.get(requestId);
    if (p?.resolved) return true; // watchdog or an earlier resolution owns it
    // Own the pause BEFORE the async send: a command was dispatched, so a
    // late watchdog must not emit a second one. On failure we hand the
    // ownership back so the fallback paths can still retry the release.
    if (p) p.resolved = true;
    try {
      await this.send(method, params);
      return true;
    } catch {
      if (p) p.resolved = false;
      return false;
    }
  }

  private async continuePassthrough(requestId: string, _stage: FetchStage): Promise<void> {
    // continueRequest legally releases both request- and response-stage pauses.
    if (!(await this.resolve(requestId, 'Fetch.continueRequest', { requestId }))) {
      this.hooks.note(this.tabId, _stage, '', '', 'continue-rejected');
      throw new Error('continueRequest rejected');
    }
  }

  private meta(p: RequestPausedParams, stage: FetchStage): StageMeta {
    const dest = originOf(p.request.url) ?? '';
    let mediaType: string | null = null;
    let contentEncoding: string | null = null;
    let declaredLength: number | null = null;
    if (stage === 'request') {
      mediaType = mediaEssence(objHeaderGet(p.request.headers, 'content-type'));
      contentEncoding = objHeaderGet(p.request.headers, 'content-encoding');
      const cl = objHeaderGet(p.request.headers, 'content-length');
      if (cl !== null && /^\d+$/.test(cl)) declaredLength = parseInt(cl, 10);
    } else {
      const hs = p.responseHeaders ?? [];
      mediaType = mediaEssence(headerGet(hs, 'content-type'));
      contentEncoding = headerGet(hs, 'content-encoding');
      const cl = headerGet(hs, 'content-length');
      if (cl !== null && /^\d+$/.test(cl)) declaredLength = parseInt(cl, 10);
    }
    return {
      tabId: this.tabId,
      topOrigin: '',
      destinationOrigin: dest,
      method: (p.request.method || 'GET').toUpperCase(),
      path: pathOf(p.request.url),
      mediaType,
      direction: stage === 'request' ? 'request' : 'response',
      declaredLength,
      contentEncoding: contentEncoding?.toLowerCase() ?? null,
      status: stage === 'response' ? (p.responseStatusCode ?? null) : null,
    };
  }

  private track(requestId: string, stage: FetchStage): Pause | null {
    if (this.pauses.has(requestId)) {
      // Duplicate event for an owned request — keep first owner.
      return null;
    }
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const pause: Pause = {
      stage, done, finish, expired: false, resolved: false,
      // A pause must never outlive its watchdog: if nothing has resolved it
      // by PAUSE_TIMEOUT_MS, take ownership and release the browser request.
      // The in-flight handler's late resolution then no-ops via resolve()'s
      // resolved guard (single-owner invariant).
      timer: setTimeout(() => {
        pause.expired = true;
        if (pause.resolved) return;
        pause.resolved = true;
        this.send('Fetch.continueRequest', { requestId }).then(
          () => this.hooks.note(this.tabId, stage, '', '', 'slow-browser-command'),
          () => this.hooks.note(this.tabId, stage, '', '', 'unresolved-pause'),
        );
      }, PAUSE_TIMEOUT_MS),
    };
    this.pauses.set(requestId, pause);
    return pause;
  }

  private untrack(requestId: string, p: Pause): void {
    p.finish();
    clearTimeout(p.timer);
    this.pauses.delete(requestId);
  }

  /** Teardown after a bounded drain: stop orphaned timers/bookkeeping on
   *  pauses whose sendCommand never came back (CDP-side state dies with the
   *  detach anyway). */
  private releasePauses(): void {
    for (const p of this.pauses.values()) {
      clearTimeout(p.timer);
      p.finish();
    }
    this.pauses.clear();
  }

  private async handlePaused(p: RequestPausedParams): Promise<void> {
    const requestId = p.requestId;
    const stage: FetchStage =
      p.responseStatusCode !== undefined || p.responseErrorReason !== undefined
        ? 'response'
        : 'request';
    const pause = this.track(requestId, stage);
    if (pause === null) return; // duplicate event — not ours to resolve again
    try {
      const meta = this.meta(p, stage);
      const g = this.gate(meta.destinationOrigin);
      if (!g.ok) {
        this.hooks.note(this.tabId, meta.direction, meta.method, meta.destinationOrigin, g.reason ?? 'out-of-scope');
        await this.continuePassthrough(requestId, stage);
        return;
      }
      if (p.responseErrorReason || meta.destinationOrigin === '') {
        this.hooks.note(this.tabId, meta.direction, meta.method, '', p.responseErrorReason ? 'network-error' : 'unknown-origin');
        await this.continuePassthrough(requestId, stage);
        return;
      }
      if (this.stopping) {
        await this.continuePassthrough(requestId, stage);
        return;
      }
      if (stage === 'request') await this.handleRequestStage(requestId, p, meta);
      else await this.handleResponseStage(requestId, p, meta);
    } finally {
      // Guaranteed resolution: ANY path that left the pause unresolved must
      // still release the browser request — a dangling pause hangs the page.
      if (!pause.resolved) {
        try {
          await this.send('Fetch.continueRequest', { requestId });
          pause.resolved = true;
        } catch {
          this.hooks.note(this.tabId, stage, '', '', 'unresolved-pause');
        }
      }
      const tracked = this.pauses.get(requestId);
      if (tracked) this.untrack(requestId, tracked);
      else {
        pause.finish();
        clearTimeout(pause.timer);
      }
    }
  }

  /* ------------------------------------------------------ request stage */

  private async handleRequestStage(
    requestId: string,
    p: RequestPausedParams,
    meta: StageMeta,
  ): Promise<void> {
    const snap = this.hooks.snapshot();
    const lim = this.limits();
    const outcomes: RuleOutcome[] = [];
    const wantHeaderEdits = snap.activeRules.some(
      (r) => r.target === 'request-header',
    );
    const wantBodyEdits = snap.activeRules.some((r) => r.target === 'request-body');

    // Header edits on the request header list.
    let headerChanged = false;
    const headers: HeaderEntry[] = [];
    if (wantHeaderEdits) {
      // CDP may join same-name headers with '\n' — split back into entries so
      // re-emitted headers preserve wire semantics.
      for (const [name, value] of Object.entries(p.request.headers))
        for (const part of value.split('\n')) headers.push({ name, value: part });
      for (const h of headers) {
        if (!headerNameEditable(h.name).ok) continue;
        const r = runHeaderStage(snap, meta, h.name, h.value, lim);
        outcomes.push(...r.outcomes);
        if (r.replacements > 0 && headerValueSafe(r.value) && h.value !== r.value) {
          h.value = r.value;
          headerChanged = true;
        }
      }
    }

    // Body rewrite — only when we actually HAVE the complete post body.
    let newPostData: string | null = null;
    let observation: Observation | undefined;
    const charset = charsetOf(objHeaderGet(p.request.headers, 'content-type'));
    if (wantBodyEdits && charset && !['utf-8', 'utf8'].includes(charset)) {
      this.hooks.note(this.tabId, 'request', meta.method, meta.destinationOrigin, 'unsupported-charset');
    } else if (wantBodyEdits && p.request.postData !== undefined) {
      if (p.request.postData.includes('�')) {
        // CDP delivered a lossy rendering of the body — never rewrite it.
        this.hooks.note(this.tabId, 'request', meta.method, meta.destinationOrigin, 'postdata-lossy');
      } else {
        const bodyBytes = new TextEncoder().encode(p.request.postData);
        const r = bodyBytesStage(snap, meta, bodyBytes, lim, lim);
        if (r.reason) this.hooks.note(this.tabId, 'request', meta.method, meta.destinationOrigin, r.reason);
        for (const o of r.outcomes) {
          outcomes.push(!r.changed && o.outcome === 'applied'
            ? { ...o, outcome: 'skipped', reason: 'no-net-change', replacements: 0 } : o);
        }
        if (r.changed && r.body) {
          newPostData = b64encode(r.body);
          observation = inspectBody(meta.mediaType, p.request.postData, new TextDecoder().decode(r.body));
        }
      }
    } else if (wantBodyEdits && p.request.hasPostData === true) {
      // Body exists but was not delivered — never guess or rebuild.
      this.hooks.note(this.tabId, 'request', meta.method, meta.destinationOrigin, 'missing-postdata');
    } else if (wantBodyEdits && ['POST', 'PUT', 'PATCH'].includes(meta.method)) {
      this.hooks.note(this.tabId, 'request', meta.method, meta.destinationOrigin, 'no-body');
    }


    const params: Record<string, unknown> = { requestId };
    if (newPostData !== null) params.postData = newPostData;
    if (headerChanged) params.headers = headers;
    if (observation) this.observe(p.networkId, observation);
    // If the parametrized continue is rejected, retry bare — some Chrome
    // versions refuse postData on certain request types; the request must
    // still be released rather than left paused.
    if (!(await this.resolve(requestId, 'Fetch.continueRequest', params))) {
      this.hooks.note(this.tabId, 'request', meta.method, meta.destinationOrigin, 'continue-rejected');
      await this.resolve(requestId, 'Fetch.continueRequest', { requestId });
      if (observation && p.networkId) this.finish(p.networkId, 'unavailable');
      return;
    }
    this.hooks.record(this.tabId, 'request', meta.method, meta.destinationOrigin, outcomes, observation);
  }

  /* ----------------------------------------------------- response stage */

  private async handleResponseStage(
    requestId: string,
    p: RequestPausedParams,
    meta: StageMeta,
  ): Promise<void> {
    const snap = this.hooks.snapshot();
    const lim = this.limits();
    const outcomes: RuleOutcome[] = [];
    const wantHeaderEdits = snap.activeRules.some((r) => r.target === 'response-header');
    const wantBodyEdits = snap.activeRules.some((r) =>
      r.target === 'response-body' && ruleMatchesMeta(r, meta).ok);

    const headers: HeaderEntry[] = (p.responseHeaders ?? []).map((h) => ({
      name: h.name,
      value: h.value,
    }));
    const status = p.responseStatusCode ?? 200;

    // Preflight size: declared length can't guarantee a hard cap — also check
    // actual bytes after getResponseBody.
    const cl = headerGet(headers, 'content-length');
    if (wantBodyEdits && cl !== null && /^\d+$/.test(cl) && parseInt(cl, 10) > lim.maxBodyBytes) {
      this.hooks.note(this.tabId, 'response', meta.method, meta.destinationOrigin, 'over-size-limit');
      await this.continuePassthrough(requestId, 'response');
      return;
    }

    // Compute header edits first (cheap, no body fetch).
    const editedHeaders = headers.map((h) => ({ ...h }));
    if (wantHeaderEdits) {
      for (const h of editedHeaders) {
        if (!headerNameEditable(h.name).ok) continue;
        const r = runHeaderStage(snap, meta, h.name, h.value, lim);
        outcomes.push(...r.outcomes);
        if (r.replacements > 0 && headerValueSafe(r.value) && h.value !== r.value) {
          h.value = r.value;
        }
      }
    }
    const headerChanged = editedHeaders.some(
      (h, i) => h.value !== headers[i]!.value,
    );

    if (!wantBodyEdits && !headerChanged) {
      // Nothing to do — release promptly.
      this.hooks.record(this.tabId, 'response', meta.method, meta.destinationOrigin, outcomes);
      await this.continuePassthrough(requestId, 'response');
      return;
    }

    if (!wantBodyEdits && headerChanged) {
      // Header-only edit: prefer continueResponse (no body round-trip). The
      // body stays original → keep length/validators; only hop-by-hop fields
      // are unsafe to re-emit.
      if (
        await this.resolve(requestId, 'Fetch.continueResponse', {
          requestId,
          responseCode: status,
          ...(p.responseStatusText ? { responsePhrase: p.responseStatusText } : {}),
          responseHeaders: editedHeaders.filter((h) => !HOP_BY_HOP.has(h.name.toLowerCase())),
        })
      ) {
        this.hooks.record(this.tabId, 'response', meta.method, meta.destinationOrigin, outcomes);
        return;
      }
      // continueResponse unsupported → fall through to the verified
      // equivalent: getResponseBody + fulfillRequest with original body.
    }

    const charset = charsetOf(headerGet(headers, 'content-type'));
    if (!isBodyMediaEligible(meta.mediaType) || (charset && charset !== 'utf-8' && charset !== 'utf8') ||
        (meta.contentEncoding && meta.contentEncoding !== 'identity') || meta.method === 'HEAD' ||
        status < 200 || [204, 205, 206].includes(status) || (status >= 300 && status < 400) ||
        headerGet(headers, 'content-range') || /attachment/i.test(headerGet(headers, 'content-disposition') ?? '')) {
      this.hooks.note(this.tabId, 'response', meta.method, meta.destinationOrigin, 'unsupported-media-or-encoding');
      return this.continuePassthrough(requestId, 'response');
    }
    if (this.bufferedBodies >= lim.maxBufferedBodies) {
      this.hooks.note(this.tabId, 'response', meta.method, meta.destinationOrigin, 'buffer-limit');
      await this.continuePassthrough(requestId, 'response');
      return;
    }
    this.bufferedBodies++;
    try {
      // getResponseBody waits for the complete download — on slow, streamed
      // or cached responses it can stall far past the app's own timeout,
      // so bound it: on timeout we release the pause untouched.
      const res = (await Promise.race([
        this.send('Fetch.getResponseBody', { requestId }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('body-read-timeout')), BODY_READ_TIMEOUT_MS),
        ),
      ])) as { body: string; base64Encoded: boolean };
      if (this.stopping || this.pauses.get(requestId)?.expired || !this.gate(meta.destinationOrigin).ok ||
          snap.doc !== this.hooks.snapshot().doc) {
        return this.continuePassthrough(requestId, 'response');
      }
      const bytes = res.base64Encoded
        ? b64decode(res.body)
        : new TextEncoder().encode(res.body);
      if (bytes.length > lim.maxBodyBytes) {
        this.hooks.note(this.tabId, 'response', meta.method, meta.destinationOrigin, 'over-size-limit');
        return this.continuePassthrough(requestId, 'response');
      }

      const r = bodyBytesStage(snap, meta, bytes, lim, lim);
      outcomes.push(...r.outcomes);
      if (!r.changed && !headerChanged) {
        this.hooks.record(this.tabId, 'response', meta.method, meta.destinationOrigin, outcomes);
        return this.continuePassthrough(requestId, 'response');
      }
      const finalBytes = r.changed && r.body ? r.body : bytes;
      // We hold decoded bytes either way — always reconcile (fresh length,
      // no stale encoding/validators/hop-by-hop fields).
      const finalHeaders = reconcileHeaders(editedHeaders, finalBytes.length);
      if (
        !(await this.resolve(requestId, 'Fetch.fulfillRequest', {
          requestId,
          responseCode: status,
          ...(p.responseStatusText ? { responsePhrase: p.responseStatusText } : {}),
          responseHeaders: finalHeaders,
          body: b64encode(finalBytes),
        }))
      ) {
        this.hooks.note(this.tabId, 'response', meta.method, meta.destinationOrigin, 'fulfill-rejected');
        await this.continuePassthrough(requestId, 'response');
        return;
      }
      this.hooks.record(this.tabId, 'response', meta.method, meta.destinationOrigin, outcomes);
    } catch {
      // Reading/fulfilling failed: try to release the pause unchanged rather
      // than leaving it hanging.
      this.hooks.note(this.tabId, 'response', meta.method, meta.destinationOrigin, 'adapter-error');
      try {
        await this.continuePassthrough(requestId, 'response');
      } catch {
        /* request already resolved or detached */
      }
    } finally {
      this.bufferedBodies--;
    }
  }
}

/**
 * After a body read: fix length, drop stale validators/encodings and
 * hop-by-hop fields. Forwarding e.g. `transfer-encoding: chunked` on a
 * fulfilled response corrupts the wire message (framing mismatch).
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'alt-svc',
]);

function reconcileHeaders(headers: HeaderEntry[], newLen: number): HeaderEntry[] {
  const out: HeaderEntry[] = [];
  for (const h of headers) {
    const lower = h.name.toLowerCase();
    if (lower === 'content-length') continue; // re-added below
    if (lower === 'content-encoding') continue; // we decoded → send identity
    if (lower === 'etag') continue; // stale validator
    if (lower === 'content-md5') continue;
    if (HOP_BY_HOP.has(lower)) continue;
    out.push(h);
  }
  out.push({ name: 'Content-Length', value: String(newLen) });
  return out;
}

export const chromiumAdapter: AdapterSpec = {
  id: 'chromium',
  create(tabId: number, hooks: SessionHooks): TabSessionAdapter {
    return new ChromiumTabAdapter(tabId, hooks);
  },
};
