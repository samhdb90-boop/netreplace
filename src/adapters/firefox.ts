/**
 * Firefox adapter: blocking webRequest for header edits and
 * webRequest.filterResponseData for response bodies.
 *
 * - GLOBAL registration (no tabId listener filter): webRequest listeners
 *   are registered once while the master is ON and work exists. Every event
 *   is gated at runtime — master state, tab eligibility, and the rule's own
 *   scope decide per request.
 * - Request-body rewrite is NOT attempted (Firefox exposes no supported
 *   path — capability matrix says 'unavailable').
 * - Response bodies are buffered whole (<= maxBodyBytes), transformed with
 *   the shared engine, written once, filter closed. On overflow the original
 *   chunks flush in order exactly once and the remainder passes through.
 * - Filters are always closed/disconnected on completion, cancellation or
 *   error.
 */

import type { AdapterSpec, SessionHooks, TabSessionAdapter } from './contract';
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
  isBodyMediaEligible,
  ruleMatchesMeta,
  charsetOf,
} from '../shared/engine/filters';
import { originOf, pathOf } from '../shared/scope';
import { browserApi } from '../shared/api';

interface StreamFilter {
  write(data: ArrayBuffer | Uint8Array): void;
  close(): void;
  disconnect(): void;
  suspend(): void;
  resume(): void;
  ondata: ((ev: { data: ArrayBuffer }) => void) | null;
  onstop: ((ev: unknown) => void) | null;
  onstart: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  status: string;
  error?: string;
}

interface WebRequestFilter {
  filterResponseData(requestId: string): StreamFilter;
}

interface HeaderEntry {
  name: string;
  value?: string;
  binaryValue?: number[];
}

interface BeforeSendDetails {
  requestId: string;
  url: string;
  method: string;
  tabId: number;
  requestHeaders?: HeaderEntry[];
}

interface HeadersReceivedDetails {
  requestId: string;
  url: string;
  method: string;
  tabId: number;
  statusCode: number;
  statusLine?: string;
  responseHeaders?: HeaderEntry[];
}

export class FirefoxGlobalAdapter implements TabSessionAdapter {
  private stopping = false;
  private api = browserApi();
  private filters = new Map<StreamFilter, () => void>();
  private bufferedBodies = 0;
  private registered = false;

  constructor(private hooks: SessionHooks) {}

  private limits(): EngineLimits & { maxBodyBytes: number; maxBufferedBodies: number } {
    const l = this.hooks.limits();
    return {
      maxEditsPerStage: l.maxEditsPerStage,
      matchBudgetMs: l.matchBudgetMs,
      maxBodyBytes: l.maxBodyBytes,
      maxBufferedBodies: l.maxBufferedBodies,
    };
  }

  private headerValue(h: HeaderEntry): string {
    if (h.value !== undefined) return h.value;
    if (h.binaryValue) {
      return Array.from(h.binaryValue)
        .map((b) => String.fromCharCode(b))
        .join('');
    }
    return '';
  }

  private meta(
    url: string,
    method: string,
    tabId: number,
    direction: 'request' | 'response',
    headers: HeaderEntry[],
    status: number | null,
  ): StageMeta {
    const get = (name: string): string | null => {
      const l = name.toLowerCase();
      for (const h of headers) if (h.name.toLowerCase() === l) return this.headerValue(h);
      return null;
    };
    const cl = get('content-length');
    return {
      tabId,
      topOrigin: '',
      destinationOrigin: originOf(url) ?? '',
      method: method.toUpperCase(),
      path: pathOf(url),
      mediaType: mediaEssence(get('content-type')),
      direction,
      declaredLength: cl !== null && /^\d+$/.test(cl) ? parseInt(cl, 10) : null,
      contentEncoding: get('content-encoding')?.toLowerCase() ?? null,
      status,
    };
  }

  /* --------------------------------------------------- request headers */

  private onBeforeSendHeaders = (
    details: BeforeSendDetails,
  ): { requestHeaders?: HeaderEntry[] } | undefined => {
    if (this.stopping) return undefined;
    const tabId = details.tabId;
    if (tabId < 0 || !this.hooks.isTabEligible(tabId)) return undefined;
    const g = this.hooks.gate(tabId, originOf(details.url) ?? '');
    if (!g.ok) return undefined;
    const meta = this.meta(
      details.url,
      details.method,
      tabId,
      'request',
      details.requestHeaders ?? [],
      null,
    );
    const snap = this.hooks.snapshot();
    if (!snap.activeRules.some((r) => r.target === 'request-header')) return undefined;
    const outcomes: RuleOutcome[] = [];
    const headers = (details.requestHeaders ?? []).map((h) => ({ ...h }));
    let changed = false;
    for (const h of headers) {
      const name = h.name;
      const cur = this.headerValue(h);
      if (!headerNameEditable(name).ok) continue;
      const r = runHeaderStage(snap, meta, name, cur, this.limits());
      outcomes.push(...r.outcomes);
      if (r.replacements > 0 && headerValueSafe(r.value)) {
        h.value = r.value;
        delete h.binaryValue;
        changed = true;
      }
    }
    this.hooks.record(tabId, 'request', meta.method, meta.destinationOrigin, outcomes);
    return changed ? { requestHeaders: headers } : undefined;
  };

  /* -------------------------------------------------- response headers */

  private onHeadersReceived = (
    details: HeadersReceivedDetails,
  ): { responseHeaders?: HeaderEntry[] } | undefined => {
    if (this.stopping) return undefined;
    const tabId = details.tabId;
    if (tabId < 0 || !this.hooks.isTabEligible(tabId)) return undefined;
    const g = this.hooks.gate(tabId, originOf(details.url) ?? '');
    if (!g.ok) return undefined;
    const headers = details.responseHeaders ?? [];
    const meta = this.meta(
      details.url,
      details.method,
      tabId,
      'response',
      headers,
      details.statusCode,
    );

    const snap = this.hooks.snapshot();
    const wantHeaderEdits = snap.activeRules.some((r) => r.target === 'response-header');
    const wantBodyEdits = snap.activeRules.some((r) =>
      r.target === 'response-body' && ruleMatchesMeta(r, meta).ok);

    // Late filters cannot guarantee coverage of optimized cached scripts.
    const charset = charsetOf(headers.find(h => h.name.toLowerCase() === 'content-type')?.value);
    if (wantBodyEdits && isBodyMediaEligible(meta.mediaType) && meta.method !== 'HEAD' &&
        (!charset || charset === 'utf-8' || charset === 'utf8') &&
        details.statusCode >= 200 && ![204, 205, 206].includes(details.statusCode) &&
        (details.statusCode < 300 || details.statusCode >= 400) &&
        !headers.some(h => h.name.toLowerCase() === 'content-range' ||
          (h.name.toLowerCase() === 'content-disposition' && /attachment/i.test(h.value ?? ''))))
      this.attachBodyFilter(details, meta);

    if (!wantHeaderEdits) return undefined;
    const outcomes: RuleOutcome[] = [];
    const out = headers.map((h) => ({ ...h }));
    let changed = false;
    for (const h of out) {
      const name = h.name;
      const cur = this.headerValue(h);
      if (!headerNameEditable(name).ok) continue;
      const r = runHeaderStage(snap, meta, name, cur, this.limits());
      outcomes.push(...r.outcomes);
      if (r.replacements > 0 && headerValueSafe(r.value)) {
        h.value = r.value;
        delete h.binaryValue;
        changed = true;
      }
    }
    this.hooks.record(tabId, 'response', meta.method, meta.destinationOrigin, outcomes);
    return changed ? { responseHeaders: out } : undefined;
  };

  /* ---------------------------------------------------- response body */

  private attachBodyFilter(details: HeadersReceivedDetails, meta: StageMeta): void {
    const lim = this.limits();
    // Preflight: known-oversized or encoded bodies need no buffering.
    if (meta.declaredLength !== null && meta.declaredLength > lim.maxBodyBytes) return;
    if (meta.contentEncoding && meta.contentEncoding !== 'identity') return;
    if (this.bufferedBodies >= lim.maxBufferedBodies) {
      this.hooks.note(meta.tabId, 'response', meta.method, meta.destinationOrigin, 'buffer-limit');
      return;
    }

    const wr = this.api.webRequest as unknown as WebRequestFilter;
    let filter: StreamFilter;
    try {
      filter = wr.filterResponseData(details.requestId);
    } catch {
      return; // request can't be filtered (e.g. cached/background)
    }

    this.bufferedBodies++;
    let finished = false;
    const chunks: ArrayBuffer[] = [];
    let total = 0;
    let overflowed = false;

    const release = () => {
      if (!finished) {
        finished = true;
        this.filters.delete(filter);
        this.bufferedBodies--;
      }
    };

    filter.ondata = (ev: { data: ArrayBuffer }) => {
      if (overflowed) {
        // Already flushed originals: pass through exactly once.
        filter.write(ev.data);
        return;
      }
      total += ev.data.byteLength;
      if (total > lim.maxBodyBytes) {
        // Over limit mid-stream: flush originals in order, pass remainder.
        overflowed = true;
        for (const c of chunks) filter.write(c);
        chunks.length = 0;
        filter.write(ev.data);
        return;
      }
      chunks.push(ev.data);
    };

    const initialDoc = this.hooks.snapshot().doc;
    filter.onstop = () => {
      try {
        if (!overflowed) {
          const whole = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            whole.set(new Uint8Array(c), off);
            off += c.byteLength;
          }
          const snap = this.hooks.snapshot();
          if (snap.doc !== initialDoc || !this.hooks.gate(meta.tabId, meta.destinationOrigin).ok) {
            filter.write(whole);
            return;
          }
          const r = bodyBytesStage(snap, meta, whole, lim, lim);
          this.hooks.record(meta.tabId, 'response', meta.method, meta.destinationOrigin, r.outcomes);
          const finalBytes = r.changed && r.body ? r.body : whole;
          filter.write(finalBytes);
        }
      } catch {
        // On any failure preserve originals byte-for-byte.
        try {
          for (const c of chunks) filter.write(c);
        } catch {
          /* filter already closed */
        }
      } finally {
        try {
          filter.close();
        } catch {
          try {
            filter.disconnect();
          } catch {
            /* already gone */
          }
        }
        release();
      }
    };

    const flushOriginal = () => {
      try {
        for (const c of chunks) filter.write(c);
      } catch {
        /* closed */
      }
      try {
        filter.disconnect();
      } catch {
        /* gone */
      }
      release();
    };
    filter.onerror = flushOriginal;
    this.filters.set(filter, flushOriginal);
  }

  async start(): Promise<void> {
    if (this.registered) return;
    this.stopping = false;
    const wr = this.api.webRequest;
    try {
      wr.onBeforeSendHeaders.addListener(
        this.onBeforeSendHeaders as never,
        { urls: ['http://*/*', 'https://*/*'] },
        ['blocking', 'requestHeaders'],
      );
      wr.onHeadersReceived.addListener(
        this.onHeadersReceived as never,
        { urls: ['http://*/*', 'https://*/*'] },
        ['blocking', 'responseHeaders'],
      );
    } catch (e) {
      // Unwind partial registration — don't leak a passthrough listener.
      try {
        wr.onBeforeSendHeaders.removeListener(this.onBeforeSendHeaders as never);
      } catch {
        /* not registered */
      }
      throw e;
    }
    this.registered = true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const wr = this.api.webRequest;
    try {
      wr.onBeforeSendHeaders.removeListener(this.onBeforeSendHeaders as never);
      wr.onHeadersReceived.removeListener(this.onHeadersReceived as never);
    } catch {
      /* already removed */
    }
    // Flush & release any in-flight filters.
    for (const flush of [...this.filters.values()]) flush();
    this.filters.clear();
    this.bufferedBodies = 0;
    this.registered = false;
  }
}

export const firefoxAdapter: AdapterSpec = {
  id: 'firefox',
  global: true,
  create(_tabId: number, hooks: SessionHooks): TabSessionAdapter {
    return new FirefoxGlobalAdapter(hooks);
  },
};
