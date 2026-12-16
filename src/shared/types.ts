/**
 * NetReplace shared data model. Everything in src/shared must stay free of
 * browser APIs so the rule engine remains pure and unit-testable.
 */

export type RuleTarget =
  | 'request-body'
  | 'response-body'
  | 'request-header'
  | 'response-header';

export type MatchMode = 'literal' | 'regex';
export type SelectorKind = 'whole' | 'json-pointer' | 'form-field';
export type PathKind = 'exact' | 'prefix';
export type Theme = 'light' | 'dark' | 'system';
export type Capability = 'supported' | 'unavailable' | 'restricted' | 'unverified';

export const RULE_TARGETS: readonly RuleTarget[] = [
  'request-body',
  'response-body',
  'request-header',
  'response-header',
] as const;

export const KNOWN_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;
export type KnownMethod = (typeof KNOWN_METHODS)[number];

export interface PathCondition {
  kind: PathKind;
  value: string; // always starts with '/', no query/fragment
}

export interface Selector {
  kind: SelectorKind;
  /** '' for 'whole'; RFC 6901 pointer for 'json-pointer'; decoded field name for 'form-field'. */
  value: string;
  /** form-field only: true applies to every repeated field, false to the first. */
  allFields?: boolean;
}

/**
 * Where a rule applies. 'all' = any permitted http(s) destination in eligible
 * normal tabs; 'sites' = an editable set of destination origins; 'site' = the
 * exact destination origin recorded at save (destinationOrigin); 'tab' = only
 * the tab bound at runtime (session-only — rebind required after restart or
 * import).
 */
export type ScopeKind = 'all' | 'sites' | 'site' | 'tab';

export const SCOPE_KINDS: readonly ScopeKind[] = ['all', 'sites', 'site', 'tab'] as const;

export interface RuleScope {
  kind: ScopeKind;
  /** 'sites': the editable destination set. 'site': unused (destinationOrigin
   *  is the single origin). 'all'/'tab': empty. */
  origins: string[];
  /** 'tab' scope only — runtime binding, never exported. */
  tabId?: number;
}

export interface Rule {
  reviewScope?: boolean;
  id: string; // stable: 'r' + 16 lowercase hex
  name: string;
  enabled: boolean;
  group: string; // group id or ''
  target: RuleTarget;
  scope: RuleScope;
  /** The destination origin recorded at save — the 'site' scope target and a
   *  convenience default for 'sites'. No wildcards. */
  destinationOrigin: string;
  path: PathCondition | null;
  /** Uppercase HTTP methods, or 'all'. A rule never matches a method not listed. */
  methods: string[] | 'all';
  /** Body rules only: media type essence list, or 'all'. Header rules ignore this. */
  mediaTypes: string[] | 'all';
  /** Header rules only: the named header whose value is edited. */
  headerName: string | null;
  selector: Selector;
  find: string;
  replace: string;
  mode: MatchMode;
  caseSensitive: boolean;
  replaceAll: boolean;
}

export interface RuleGroup {
  id: string;
  name: string;
  enabled: boolean;
}

export interface Profile {
  id: string;
  name: string;
  /** Ordered rule IDs — table order is priority. */
  ruleIds: string[];
}

export interface Settings {
  /** Bytes. Default 1 MiB, hard cap 5 MiB. */
  maxBodyBytes: number;
  /** Edits committed per stage. Cap 10_000. */
  maxEditsPerStage: number;
  /** Max characters in a find pattern. Cap 1024. */
  maxPatternChars: number;
  /** Simultaneous buffered bodies across all tabs. Default 8. */
  maxBufferedBodies: number;
  /** Per-stage wall-clock budget in ms for matching work. */
  matchBudgetMs: number;
  theme: Theme;
  /** Remembered last successful target choice per exact origin. */
  lastTargetByOrigin: Record<string, RuleTarget>;
  /** Default scope offered for NEW rules. Never retroactively broadens. */
  defaultScope: ScopeKind;
  /** True once the user has been shown the All-sites explanation — the offer
   *  "Use All sites for future rules" is shown at most once. */
  allSitesExplained: boolean;
  /** Reset & open preset: validated absolute http(s) URL, '' = unset. */
  resetPresetUrl: string;
}

export interface MasterSwitch {
  /** Interception switch for the active profile. OFF preserves checked rules. */
  on: boolean;
  /** Resume ON automatically after a browser restart (opt-in). */
  resume: boolean;
}

export interface ConfigDoc {
  version: 2;
  /** Monotonic revision; single-writer optimistic concurrency check. */
  revision: number;
  profiles: Profile[];
  groups: RuleGroup[];
  rules: Record<string, Rule>;
  activeProfileId: string;
  master: MasterSwitch;
  settings: Settings;
}

/** Immutable view of the doc handed to a processing stage. */
export interface ConfigSnapshot {
  doc: ConfigDoc;
  /** Ordered, enabled, group-enabled rules for the active profile. */
  activeRules: Rule[];
}

/** Stage input metadata. Only origin + path (no query/fragment/credentials). */
export interface StageMeta {
  tabId: number;
  /** Top-level document origin approved for this tab session. */
  topOrigin: string;
  /** Exact origin the request goes to. */
  destinationOrigin: string;
  method: string;
  /** Path only: no query, no fragment, begins with '/'. */
  path: string;
  /** Content-type essence, lowercased, parameters stripped, or null. */
  mediaType: string | null;
  direction: 'request' | 'response';
  /** Declared content-length if known (pre-check only, never trusted). */
  declaredLength: number | null;
  /** Content-encoding essence, lowercased, or null. */
  contentEncoding: string | null;
  /** Response status for response stages, else null. */
  status: number | null;
}

export type RuleOutcomeKind = 'applied' | 'skipped' | 'failed';

export interface RuleOutcome {
  ruleId: string;
  ruleName: string;
  target: RuleTarget;
  replacements: number;
  outcome: RuleOutcomeKind;
  reason?: string;
}

export interface HeaderEdit {
  name: string;
  newValue: string;
}

export interface StageResult {
  /** True only when every planned change validated and committed. */
  changed: boolean;
  /** Replacement body when changed (never mutated input). */
  body?: Uint8Array;
  /** Header value edits to apply (name → new value). */
  headerEdits: HeaderEdit[];
  /** Count of committed replacements across all rules this stage. */
  replacements: number;
  outcomes: RuleOutcome[];
  /** Stage-level skip reason when no rule ran (e.g. 'unsupported-payload'). */
  reason?: string;
}

export interface ActivityEvent {
  target?: RuleTarget;
  observation?: import('./diagnostics').Observation;
  seq: number;
  time: number;
  tabId: number;
  /** Destination origin only — never path/query/credentials. */
  origin: string;
  method: string;
  direction: 'request' | 'response';
  ruleId: string;
  ruleName: string;
  replacements: number;
  outcome: RuleOutcomeKind;
  /** Short reason code, e.g. 'no-match', 'over-limit', 'invalid-json'. */
  reason?: string;
}

export type SessionState =
  | 'off'
  | 'starting'
  | 'active'
  | 'stopping'
  | 'permission-needed'
  | 'disconnected';

/** Per-tab attachment state under the global master switch. */
export type AttachState = 'armed' | 'starting' | 'active' | 'degraded';

export interface SessionInfo {
  tabId: number;
  topOrigin: string;
  state: AttachState;
  replacements: number;
  /** Last attach/health error, e.g. 'another-debugger'. */
  detail?: string;
}

/** Reason codes surfaced by the "Why didn't it work?" view. */
export type WhyReason =
  | 'stopped'
  | 'wrong-site'
  | 'missing-permission'
  | 'no-match'
  | 'unsupported-payload'
  | 'size-limit'
  | 'debugger-disconnected'
  | 'no-events'
  | 'unsupported-target';

export interface WhyInfo {
  reason: WhyReason;
  detail: string;
  /** One relevant next action for the user. */
  action: string;
}
