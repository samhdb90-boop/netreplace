/**
 * Pure match-and-replace engine. No browser APIs, no storage, no networking —
 * preview and live execution run the exact same code path.
 *
 * Stage model (atomic per rule):
 *  1. Filters are evaluated against the ORIGINAL stage metadata.
 *  2. Eligible rules run top-to-bottom; each sees the previous output.
 *  3. A rule collects all planned edits first; exceeding budgets or a failed
 *     post-validation rolls back that rule only (its outcome is 'failed').
 *  4. Only committed edits count as replacements.
 */

import type {
  ConfigSnapshot,
  Rule,
  RuleOutcome,
  StageMeta,
  StageResult,
} from '../types';
import { LIMITS } from '../limits';
import {
  BudgetExhausted,
  RegexError,
  SafeRegex,
  expandReplacement,
  makeBudget,
  type ExecBudget,
} from './regex';
import { isValidPointer, scanJson } from './jsonp';
import { editFormFields } from './form';
import { checkXml } from './xml';
import {
  isBodyMediaEligible,
  isFormMedia,
  isJsonMedia,
  isXmlMedia,
  ruleMatchesMeta,
} from './filters';

export interface EngineLimits {
  maxEditsPerStage: number;
  matchBudgetMs: number;
}

export const DEFAULT_ENGINE_LIMITS: EngineLimits = {
  maxEditsPerStage: LIMITS.maxEditsPerStage,
  matchBudgetMs: LIMITS.matchBudgetMs,
};

interface MatchSpan {
  index: number;
  text: string;
  replacement: string;
}

interface RuleApply {
  ok: boolean;
  /** Number of planned edits when ok; 0 for no-match; edits committed. */
  count: number;
  text?: string;
  reason?: string;
}

/** Compile the pattern for regex mode; returns an error string on failure,
 *  null for literal mode (no compilation needed). */
export function compilePattern(rule: Rule): SafeRegex | null | string {
  if (rule.find.length === 0) return 'empty-find';
  if (rule.find.length > LIMITS.maxPatternChars) return 'pattern-too-long';
  if (rule.mode === 'regex') {
    try {
      return SafeRegex.compile(rule.find, { caseSensitive: rule.caseSensitive });
    } catch (e) {
      return e instanceof RegexError ? `regex: ${e.message}` : 'regex-error';
    }
  }
  return null; // literal
}

/** Length-preserving single-code-unit fold — matches SafeRegex's foldChar
 *  semantics and, unlike toLowerCase(), never changes string length, so
 *  indexOf offsets on the folded text are valid splice offsets. */
function foldUnits(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const l = s[i]!.toLowerCase();
    out += l.length === 1 ? l : s[i]!;
  }
  return out;
}

function collectLiteral(
  haystack: string,
  needle: string,
  caseSensitive: boolean,
  max: number,
): MatchSpan[] | 'limit' {
  const spans: MatchSpan[] = [];
  const hay = caseSensitive ? haystack : foldUnits(haystack);
  const ndl = caseSensitive ? needle : foldUnits(needle);
  let i = 0;
  for (;;) {
    const at = hay.indexOf(ndl, i);
    if (at < 0) break;
    spans.push({ index: at, text: haystack.slice(at, at + needle.length), replacement: '' });
    if (spans.length > max) return 'limit';
    i = at + Math.max(1, needle.length);
  }
  return spans;
}

function collectRegex(
  re: SafeRegex,
  haystack: string,
  replace: string,
  budget: ExecBudget,
  max: number,
): MatchSpan[] | 'limit' | 'error' {
  const spans: MatchSpan[] = [];
  try {
    for (const m of re.matches(haystack, budget)) {
      let rep: string;
      try {
        rep = expandReplacement(replace, m);
      } catch {
        return 'error'; // missing capture group
      }
      spans.push({ index: m.index, text: m.text, replacement: rep });
      if (spans.length > max) return 'limit';
    }
  } catch (e) {
    if (e instanceof BudgetExhausted) return 'error';
    throw e;
  }
  return spans;
}

function collectMatches(
  rule: Rule,
  text: string,
  budget: ExecBudget,
  max: number,
): MatchSpan[] | 'limit' | 'error' | 'regex-error' {
  if (rule.mode === 'literal') {
    const spans = collectLiteral(text, rule.find, rule.caseSensitive, max);
    if (spans === 'limit') return 'limit';
    for (const s of spans) s.replacement = rule.replace; // literal: $ and \ verbatim
    if (!rule.replaceAll && spans.length > 1) spans.length = 1;
    return spans;
  }
  const compiled = compilePattern(rule);
  if (typeof compiled === 'string') return 'regex-error';
  const spans = collectRegex(compiled as SafeRegex, text, rule.replace, budget, max);
  if (spans === 'limit' || spans === 'error') return spans;
  if (!rule.replaceAll && spans.length > 1) spans.length = 1;
  return spans;
}

function spliceSpans(text: string, spans: MatchSpan[]): string {
  if (spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const s of spans) {
    out += text.slice(cursor, s.index);
    out += s.replacement;
    cursor = s.index + s.text.length;
  }
  out += text.slice(cursor);
  return out;
}

const SCALAR_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$|^true$|^false$|^null$/;

/** Apply one rule to one text scope. Atomic: returns new text or a reason. */
function applyRuleToScope(
  rule: Rule,
  scopeText: string,
  budget: ExecBudget,
  editBudgetLeft: number,
): { text: string; count: number; reason?: string; overBudget?: boolean } {
  const found = collectMatches(rule, scopeText, budget, editBudgetLeft);
  if (found === 'limit') return { text: scopeText, count: 0, reason: 'edit-limit', overBudget: true };
  if (found === 'error' || found === 'regex-error')
    return { text: scopeText, count: 0, reason: found === 'error' ? 'match-error' : 'invalid-regex' };
  if (found.length === 0) return { text: scopeText, count: 0, reason: 'no-match' };
  return { text: spliceSpans(scopeText, found), count: found.length };
}

/** Apply a body rule to the intermediate text (selector aware). */
function applyBodyRule(
  rule: Rule,
  text: string,
  meta: StageMeta,
  budget: ExecBudget,
  editBudgetLeft: number,
): RuleApply {
  const sel = rule.selector;

  if (sel.kind === 'whole') {
    const r = applyRuleToScope(rule, text, budget, editBudgetLeft);
    if (r.reason) return { ok: false, count: 0, reason: r.reason };
    return { ok: true, count: r.count, text: r.text };
  }

  if (sel.kind === 'json-pointer') {
    if (!isJsonMedia(meta.mediaType))
      return { ok: false, count: 0, reason: 'wrong-media-type' };
    if (!isValidPointer(sel.value))
      return { ok: false, count: 0, reason: 'bad-pointer' };
    const scan = scanJson(text);
    if (!scan.ok) return { ok: false, count: 0, reason: 'invalid-json' };
    const node = scan.nodes.get(sel.value);
    if (!node) return { ok: false, count: 0, reason: 'field-missing' };
    // Ambiguity: reject editing inside an object with duplicate keys.
    for (const amb of scan.ambiguous) {
      if (sel.value === amb || sel.value.startsWith(amb + '/'))
        return { ok: false, count: 0, reason: 'ambiguous-duplicate-key' };
    }
    if (node.kind === 'string') {
      const r = applyRuleToScope(rule, node.decoded!, budget, editBudgetLeft);
      if (r.reason) return { ok: false, count: 0, reason: r.reason };
      const enc = JSON.stringify(r.text);
      return {
        ok: true,
        count: r.count,
        text: text.slice(0, node.start) + enc + text.slice(node.end),
      };
    }
    if (node.kind === 'object' || node.kind === 'array')
      return { ok: false, count: 0, reason: 'pointer-is-container' };
    // scalar: whole-value match required, same-type replacement.
    const raw = node.raw!;
    const found = collectMatches(rule, raw, budget, 1);
    if (typeof found === 'string')
      return { ok: false, count: 0, reason: found === 'limit' ? 'edit-limit' : 'match-error' };
    if (
      found.length !== 1 ||
      found[0]!.index !== 0 ||
      found[0]!.text.length !== raw.length
    )
      return { ok: false, count: 0, reason: 'scalar-requires-whole-value' };
    const rep = found[0]!.replacement;
    if (!SCALAR_RE.test(rep))
      return { ok: false, count: 0, reason: 'invalid-scalar-replacement' };
    const repKind = scalarKind(rep);
    if (repKind !== node.kind)
      return { ok: false, count: 0, reason: 'scalar-type-mismatch' };
    return {
      ok: true,
      count: 1,
      text: text.slice(0, node.start) + rep + text.slice(node.end),
    };
  }

  // form-field
  if (!isFormMedia(meta.mediaType))
    return { ok: false, count: 0, reason: 'wrong-media-type' };
  try {
    let changed = 0;
    let fail: string | null = null;
    const r = editFormFields(text, sel.value, sel.allFields !== false, (decoded) => {
      if (fail) return null;
      const res = applyRuleToScope(
        rule,
        decoded,
        budget,
        editBudgetLeft - changed,
      );
      if (res.reason) {
        // Atomic rule semantics: 'no-match' merely skips this field, any
        // other reason aborts the whole rule with no committed edits.
        if (res.reason !== 'no-match') fail = res.reason;
        return null;
      }
      changed += res.count;
      return res.text;
    });
    if (fail) return { ok: false, count: 0, reason: fail };
    if (changed === 0) return { ok: false, count: 0, reason: 'no-match' };
    return { ok: true, count: changed, text: r.text };
  } catch (e) {
    return { ok: false, count: 0, reason: `form-parse: ${(e as Error).message}` };
  }
}

function scalarKind(raw: string): 'number' | 'boolean' | 'null' | 'string' {
  if (raw === 'true' || raw === 'false') return 'boolean';
  if (raw === 'null') return 'null';
  return 'number';
}

/** Validate a rule statically (used by editor + import + preview). */
export function validateRule(rule: Rule): string[] {
  const errs: string[] = [];
  if (rule.find.length === 0) errs.push('Find must not be empty');
  if (rule.find.length > LIMITS.maxPatternChars) errs.push('Find pattern too long');
  if (rule.mode === 'regex') {
    try {
      SafeRegex.compile(rule.find, { caseSensitive: rule.caseSensitive });
    } catch (e) {
      errs.push(`regex: ${(e as Error).message}`);
    }
  }
  const targetHeader = rule.target.endsWith('-header');
  if (targetHeader && (rule.headerName === null || rule.headerName.trim() === ''))
    errs.push('Header rules require a field name');
  if (targetHeader && rule.headerName) {
    const check = /[^\x20-\x7e]/.test(rule.headerName);
    if (check) errs.push('Header name contains invalid characters');
  }
  if (rule.selector.kind === 'json-pointer' && !isValidPointer(rule.selector.value))
    errs.push('Invalid RFC 6901 JSON pointer');
  // Scope validation: 'all' needs no destination; 'site' and the recording
  // origin need a well-formed http(s) origin; 'sites' needs ≥1 valid origin.
  if (rule.scope.kind === 'sites' && rule.scope.origins.length === 0)
    errs.push('Selected sites scope needs at least one destination origin');
  // 'tab' scope without a bound tab is valid at rest — it simply never
  // matches until the user binds it to a tab again. 'tab' and 'all' don't
  // REQUIRE a destination origin (tab matching is tabId-only, 'all' matches
  // everything) — but if one is recorded it must still be well-formed.
  const originsToCheck =
    rule.scope.kind === 'sites' ? rule.scope.origins : [rule.destinationOrigin];
  const originRequired = rule.scope.kind === 'site' || rule.scope.kind === 'sites';
  if (originRequired || rule.destinationOrigin !== '') {
    // A recorded destinationOrigin must be well-formed whenever present —
    // including on 'sites' rules where scope.origins does the matching.
    const list =
      rule.scope.kind === 'sites' && rule.destinationOrigin !== ''
        ? [...originsToCheck, rule.destinationOrigin]
        : originsToCheck;
    for (const o of list) {
      try {
        const u = new URL(o);
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
          errs.push(
            "Destination origin must be http(s) — or pick 'All sites' scope to match everything",
          );
        if (u.username || u.password || u.pathname !== '/' || u.search !== '' || u.hash !== '')
          errs.push('Destination origin must be scheme://host[:port] only');
      } catch {
        errs.push(
          "Invalid destination origin — or pick 'All sites' scope to match everything",
        );
      }
    }
  }
  if (rule.path && (!rule.path.value.startsWith('/') || /[?#]/.test(rule.path.value)))
    errs.push('Path condition must start with / and contain no query/fragment');
  return errs;
}

/** Media-aware post-validation for a committed intermediate body.
 *  Validity is enforced only when the stage INPUT was well-formed — a body
 *  that already fails parsing is treated as plain text (there is no
 *  structural validity left to preserve). */
function postValidate(
  mediaType: string | null,
  inputText: string,
  outputText: string,
): string | null {
  if (isJsonMedia(mediaType)) {
    if (!scanJson(inputText).ok) return null;
    const scan = scanJson(outputText);
    if (!scan.ok) return `invalid-json-result: ${scan.error}`;
  }
  if (isXmlMedia(mediaType)) {
    if (!checkXml(inputText).ok) return null;
    const c = checkXml(outputText);
    if (!c.ok) return `invalid-xml-result: ${c.error}`;
  }
  return null;
}

/**
 * Run all eligible body rules for this stage against `text`.
 * Returns the final text (unchanged when nothing committed).
 */
export function runBodyStage(
  snapshot: ConfigSnapshot,
  meta: StageMeta,
  text: string,
  limits: EngineLimits = DEFAULT_ENGINE_LIMITS,
): { text: string; replacements: number; outcomes: RuleOutcome[] } {
  const outcomes: RuleOutcome[] = [];
  let current = text;
  let replacements = 0;
  let editsLeft = limits.maxEditsPerStage;
  const budget = makeBudget(limits.matchBudgetMs, text.length);
  const wantTarget = meta.direction === 'request' ? 'request-body' : 'response-body';

  for (const rule of snapshot.activeRules) {
    if (rule.target !== wantTarget || !rule.enabled) continue;
    const f = ruleMatchesMeta(rule, meta);
    if (!f.ok) {
      outcomes.push({
        ruleId: rule.id,
        ruleName: rule.name,
        target: rule.target,
        replacements: 0,
        outcome: 'skipped',
        reason: f.reason,
      });
      continue;
    }
    const r = applyBodyRule(rule, current, meta, budget, editsLeft);
    if (!r.ok) {
      outcomes.push({
        ruleId: rule.id,
        ruleName: rule.name,
        target: rule.target,
        replacements: 0,
        outcome: r.reason === 'no-match' ? 'skipped' : 'failed',
        reason: r.reason,
      });
      continue;
    }
    // Post-validate committed output for structured media.
    const bad = postValidate(meta.mediaType, current, r.text!);
    if (bad !== null) {
      outcomes.push({
        ruleId: rule.id,
        ruleName: rule.name,
        target: rule.target,
        replacements: 0,
        outcome: 'failed',
        reason: bad,
      });
      continue;
    }
    current = r.text!;
    replacements += r.count;
    editsLeft -= r.count;
    outcomes.push({
      ruleId: rule.id,
      ruleName: rule.name,
      target: rule.target,
      replacements: r.count,
      outcome: 'applied',
    });
    if (editsLeft <= 0) break;
  }
  return { text: current, replacements, outcomes };
}

/**
 * Apply the ordered header rules for this stage to one header value.
 * Returns the new value plus committed count (0 → unchanged).
 */
export function runHeaderStage(
  snapshot: ConfigSnapshot,
  meta: StageMeta,
  headerName: string,
  headerValue: string,
  limits: EngineLimits = DEFAULT_ENGINE_LIMITS,
): { value: string; replacements: number; outcomes: RuleOutcome[] } {
  const outcomes: RuleOutcome[] = [];
  let current = headerValue;
  let replacements = 0;
  let editsLeft = limits.maxEditsPerStage;
  const budget = makeBudget(limits.matchBudgetMs, headerValue.length);
  const wantTarget = meta.direction === 'request' ? 'request-header' : 'response-header';

  for (const rule of snapshot.activeRules) {
    if (rule.target !== wantTarget || !rule.enabled) continue;
    // Header-name check FIRST: a rule for a different header produces no
    // outcome at all — otherwise every request floods the activity ring
    // with headers × rules scope-miss entries.
    if (rule.headerName === null || rule.headerName.toLowerCase() !== headerName.toLowerCase())
      continue; // not this header — not an outcome worth logging
    const f = ruleMatchesMeta(rule, meta);
    if (!f.ok) {
      outcomes.push({
        ruleId: rule.id, ruleName: rule.name, target: rule.target,
        replacements: 0, outcome: 'skipped', reason: f.reason,
      });
      continue;
    }
    const r = applyRuleToScope(rule, current, budget, editsLeft);
    if (r.reason) {
      outcomes.push({
        ruleId: rule.id, ruleName: rule.name, target: rule.target,
        replacements: 0,
        outcome: r.reason === 'no-match' ? 'skipped' : 'failed',
        reason: r.reason,
      });
      continue;
    }
    current = r.text!;
    replacements += r.count;
    editsLeft -= r.count;
    outcomes.push({
      ruleId: rule.id, ruleName: rule.name, target: rule.target,
      replacements: r.count, outcome: 'applied',
    });
    if (editsLeft <= 0) break;
  }
  return { value: current, replacements, outcomes };
}

/** Convert a raw body through the stage: decode → rules → validate → encode.
 *  Returns null when the stage is ineligible (caller passes through). */
export function bodyBytesStage(
  snapshot: ConfigSnapshot,
  meta: StageMeta,
  body: Uint8Array,
  settings: { maxBodyBytes: number },
  limits: EngineLimits = DEFAULT_ENGINE_LIMITS,
): StageResult {
  const empty = (reason: string): StageResult => ({
    changed: false, headerEdits: [], replacements: 0, outcomes: [], reason,
  });
  if (!isBodyMediaEligible(meta.mediaType)) return empty('unsupported-media');
  if (meta.contentEncoding && meta.contentEncoding !== 'identity')
    return empty('compressed-body');
  if (meta.method === 'HEAD') return empty('head-method');
  if (
    meta.status !== null &&
    (meta.status < 200 || meta.status === 204 || meta.status === 205 || meta.status === 304)
  )
    return empty('bodyless-status');
  if (body.length > settings.maxBodyBytes) return empty('over-size-limit');

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return empty('decode-failed');
  }
  const r = runBodyStage(snapshot, meta, text, limits);
  if (r.text === text) {
    return { changed: false, headerEdits: [], replacements: 0, outcomes: r.outcomes };
  }
  const out = new TextEncoder().encode(r.text);
  if (out.length > LIMITS.maxBodyBytesCap) return empty('output-over-limit');
  return { changed: true, body: out, headerEdits: [], replacements: r.replacements, outcomes: r.outcomes };
}

/** Preview helper — identical code path as live execution. */
export function previewText(
  snapshot: ConfigSnapshot,
  meta: StageMeta,
  text: string,
): { text: string; replacements: number; outcomes: RuleOutcome[] } {
  return runBodyStage(snapshot, meta, text);
}
