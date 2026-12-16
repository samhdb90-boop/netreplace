/**
 * Typed message protocol between extension UI (popup/manager) and the
 * background worker. All document mutation goes through docOp (single
 * writer: the background). The master switch is a doc field mutated by the
 * dedicated setMaster op so it survives as a preference.
 */

import type {
  ActivityEvent,
  AttachState,
  ConfigDoc,
  Rule,
  RuleScope,
  ScopeKind,
  SessionInfo,
  WhyInfo,
} from './types';

export type DocOp =
  | { op: 'upsertRule'; rule: Rule }
  | { op: 'deleteRule'; id: string }
  | { op: 'moveRule'; id: string; dir: -1 | 1 }
  | { op: 'duplicateRule'; id: string }
  | { op: 'setRuleEnabled'; id: string; enabled: boolean }
  | { op: 'bulkSetEnabled'; ids: string[]; enabled: boolean }
  | { op: 'setRuleScope'; id: string; scope: RuleScope }
  | { op: 'bulkSetScope'; ids: string[]; kind: ScopeKind }
  | { op: 'bindRuleTab'; id: string; tabId: number | null }
  | { op: 'setMaster'; on: boolean }
  | { op: 'setResume'; resume: boolean }
  | { op: 'addGroup'; name: string }
  | { op: 'renameGroup'; id: string; name: string }
  | { op: 'setGroupEnabled'; id: string; enabled: boolean }
  | { op: 'deleteGroup'; id: string }
  | { op: 'addProfile'; name: string }
  | { op: 'renameProfile'; id: string; name: string }
  | { op: 'deleteProfile'; id: string }
  | { op: 'setActiveProfile'; id: string }
  | { op: 'updateSettings'; settings: Partial<ConfigDoc['settings']> }
  | { op: 'rememberTarget'; origin: string; target: Rule['target'] }
  | { op: 'importJson'; json: string }
  | {
      op: 'restoreRule';
      rule: Rule;
      /** Every profile the rule belonged to + its index there. */
      memberships: { profileId: string; index: number }[];
    };

export type Request =
  | { kind: 'getState'; tabId: number }
  | { kind: 'setMaster'; on: boolean }
  | { kind: 'stopAll' }
  | { kind: 'getDoc' }
  | { kind: 'docOp'; op: DocOp }
  | { kind: 'getActivity' }
  | { kind: 'clearActivity' }
  | { kind: 'resetCounters' }
  | { kind: 'whyNot'; tabId: number }
  | { kind: 'test'; rule: Rule; sample: string; meta: SampleMeta }
  | { kind: 'getCapabilities' }
  | { kind: 'openWithRules'; url: string }
  | { kind: 'resetAndOpen'; mode: 'site'; url?: string }
  | { kind: 'trace'; enabled: boolean }
  | { kind: 'openManager' };

export interface SampleMeta {
  destinationOrigin: string;
  method: string;
  path: string;
  mediaType: string | null;
}

/** Host-permission coverage for the rules the user enabled. */
export interface Coverage {
  /** Any enabled 'all'-scope rule needs broad host permission. */
  needsAllHosts: boolean;
  /** Broad http(s) host access currently granted. */
  allGranted: boolean;
  /** Origins required by enabled site/selected-scope rules. */
  requiredOrigins: string[];
  /** Of those, the ones NOT currently granted. */
  missingOrigins: string[];
}

export interface StateReply {
  ok: boolean;
  master: boolean;
  resume: boolean;
  /** Interception work exists (enabled + browser-supported rules). */
  hasWork: boolean;
  /** This tab's attachment state. */
  session: AttachState | 'off';
  topOrigin: string | null;
  siteHost: string;
  sessions: SessionInfo[];
  /** Rules that could apply in this tab's context. */
  applicableRules: number;
  enabledRules: number;
  replacements: number;
  /** Applied replacements per rule id (from the activity ring). */
  ruleHits: Record<string, number>;
  coverage: Coverage;
  capabilities: Record<Rule['target'], string>;
  suggestedTarget: Rule['target'];
  error?: string;
}

export interface TestReply {
  ok: boolean;
  text?: string;
  replacements?: number;
  outcomes?: {
    ruleName: string;
    outcome: string;
    replacements: number;
    reason?: string;
  }[];
  error?: string;
}

export type Reply =
  | {
      ok: true;
      doc?: ConfigDoc;
      state?: StateReply;
      activity?: ActivityEvent[];
      why?: WhyInfo;
      test?: TestReply;
      capabilities?: Record<Rule['target'], string>;
      /** requestHosts reply. */
      granted?: boolean;
      /** resetAndOpen reply. */
      reset?: { ok: boolean; partial: boolean; failures: string[] };
      /** trace reply / getState tracing state. */
      traceUntil?: number;
    }
  | { ok: false; error: string };

/** Broadcast events pushed to open views. */
export type PushEvent =
  | { kind: 'sessionsChanged'; sessions: SessionInfo[] }
  | { kind: 'docChanged' }
  | { kind: 'activityChanged'; replacements: number };
