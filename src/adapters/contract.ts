/**
 * Browser-adapter contract. The background controller owns master state,
 * tab eligibility and scope policy; adapters translate browser interception
 * events into pure engine calls.
 *
 * An adapter MUST:
 *  - transform traffic only while hooks.gate(tabId) returns ok,
 *  - re-check the gate per request (mid-traffic toggles take effect live),
 *  - never fabricate traffic — pass through immediately when ineligible,
 *  - give every intercepted exchange one owner and exactly one resolution,
 *  - report every outcome through hooks.record (sanitized).
 */

import type { ConfigSnapshot, RuleOutcome, Settings } from '../shared/types';
import type { Observation } from '../shared/diagnostics';

export interface AuthorizeResult {
  ok: boolean;
  reason?: string;
}

export interface SessionHooks {
  /** Immutable config view for THIS stage (re-fetched per exchange — rule
   *  edits and toggles apply live without reattaching). */
  snapshot(): ConfigSnapshot;
  /** Runtime gate: master ON, not suspended, tab eligible & attached. */
  gate(tabId: number, destination: string): AuthorizeResult;
  /** Whether the tab is an eligible normal (non-incognito) tab. Global
   *  adapters use this to filter events for tabs they should never touch. */
  isTabEligible(tabId: number): boolean;
  /** Activity record (sanitized — no paths/bodies/header values). */
  record(
    tabId: number,
    direction: 'request' | 'response',
    method: string,
    destinationOrigin: string,
    outcomes: RuleOutcome[],
    observation?: Observation,
  ): void;
  /** Live observation update — lets listeners repaint trace rows. */
  updated?(): void;
  /** One-off stage skip/failure with a short reason. */
  note(
    tabId: number,
    direction: 'request' | 'response',
    method: string,
    destinationOrigin: string,
    reason: string,
  ): void;
  /** Adapter lost its interception channel (debugger detached, etc). */
  onInterruption(tabId: number, reason: string): void;
  /** Current user-tunable limits. */
  limits(): Pick<
    Settings,
    'maxBodyBytes' | 'maxBufferedBodies' | 'maxEditsPerStage' | 'matchBudgetMs'
  >;
}

export interface TabSessionAdapter {
  start(): Promise<void>;
  /** Stop admitting new transformations, drain safely, release resources. */
  stop(): Promise<void>;
  /** Called after a config revision change so the adapter can refresh
   *  interception patterns without a full stop/start. Optional — adapters
   *  that re-derive everything per request may omit it. */
  reconfigure?(): Promise<void>;
  /** Enable/disable network-outcome tracing (Network domain) until a
   *  timestamp; 0 disables. Optional — global adapters may omit it. */
  trace?(until: number): Promise<void>;
}

export interface AdapterSpec {
  id: 'chromium' | 'firefox';
  /** True when the adapter registers its interception globally (Firefox
   *  webRequest) rather than per tab — the controller creates exactly one
   *  instance and relies on gate/isTabEligible at runtime. */
  global?: boolean;
  create(tabId: number, hooks: SessionHooks): TabSessionAdapter;
}
