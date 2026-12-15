/** Shared helpers for rule editing UIs (popup + manager). */

import type { Rule } from '../shared/types';
import { scanJson, unescapePointerSegment } from '../shared/engine/jsonp';
import { parseForm } from '../shared/engine/form';
import { validateRule } from '../shared/engine/transform';
import { headerNameEditable } from '../shared/engine/filters';

export interface LeafOption {
  pointer: string;
  kind: string;
  preview: string;
}

/** Leaf pointers (strings + scalars) for the JSON preset picker. */
export function jsonLeaves(sample: string): LeafOption[] {
  const scan = scanJson(sample);
  if (!scan.ok) return [];
  const out: LeafOption[] = [];
  for (const n of scan.nodes.values()) {
    if (n.pointer === '') continue;
    if (n.kind === 'string')
      out.push({ pointer: n.pointer, kind: 'string', preview: n.decoded!.slice(0, 60) });
    else if (n.kind !== 'object' && n.kind !== 'array')
      out.push({ pointer: n.pointer, kind: n.kind, preview: n.raw! });
  }
  // display deepest leaf first-level order: sort by pointer for stable list
  out.sort((a, b) => a.pointer.localeCompare(b.pointer));
  return out;
}

export function lastPointerSegment(pointer: string): string {
  const seg = pointer.slice(pointer.lastIndexOf('/') + 1);
  return unescapePointerSegment(seg);
}

export function formFields(sample: string): string[] {
  try {
    const names = parseForm(sample).map((f) => f.name);
    return [...new Set(names)];
  } catch {
    return [];
  }
}

/** Common prefix/suffix diff of two strings → render segments. */
export function diffPair(
  before: string,
  after: string,
): { beforeSegs: Seg[]; afterSegs: Seg[] } {
  let i = 0;
  const maxPre = Math.min(before.length, after.length);
  while (i < maxPre && before[i] === after[i]) i++;
  let j = 0;
  const maxSuf = Math.min(before.length - i, after.length - i);
  while (j < maxSuf && before[before.length - 1 - j] === after[after.length - 1 - j]) j++;
  const beforeMid = before.slice(i, before.length - j);
  const afterMid = after.slice(i, after.length - j);
  const pre = before.slice(0, i);
  const suf = before.slice(before.length - j);
  return {
    beforeSegs: ([
      { t: pre, kind: 'same' },
      { t: beforeMid, kind: 'del' },
      { t: suf, kind: 'same' },
    ] as Seg[]).filter((s) => s.t !== ''),
    afterSegs: ([
      { t: pre, kind: 'same' },
      { t: afterMid, kind: 'add' },
      { t: suf, kind: 'same' },
    ] as Seg[]).filter((s) => s.t !== ''),
  };
}

export interface Seg {
  t: string;
  kind: 'same' | 'del' | 'add';
}

/** All validation problems for a rule + header policy + store schema. */
export function ruleProblems(rule: Rule): string[] {
  const errs = validateRule(rule);
  if (rule.name.length > 200) errs.push('Rule name must be ≤ 200 characters');
  if (rule.methods !== 'all' && rule.methods.length === 0)
    errs.push('Select at least one method (or all)');
  if (rule.mediaTypes !== 'all') {
    for (const m of rule.mediaTypes)
      if (m.length > 100) errs.push(`Content type too long (≤ 100 chars): ${m.slice(0, 40)}…`);
  }
  if (rule.target.endsWith('-header') && rule.headerName) {
    const c = headerNameEditable(rule.headerName);
    if (!c.ok) errs.push(c.reason!);
  }
  return errs;
}

/** Readable one-line summary, e.g. "Change all 445 to 543 in JSON sent to this site under /orders." */
export function summarize(rule: Rule): string {
  const what: Record<Rule['target'], string> = {
    'request-body': 'data sent to this site',
    'response-body': 'data received by this page',
    'request-header': `request header ${rule.headerName ?? ''}`,
    'response-header': `response header ${rule.headerName ?? ''}`,
  };
  const scope = rule.replaceAll ? 'all' : 'the first';
  const mode = rule.mode === 'regex' ? 'matches of regex' : 'occurrences of';
  const sel =
    rule.selector.kind === 'json-pointer'
      ? ` in field ${rule.selector.value}`
      : rule.selector.kind === 'form-field'
        ? ` in form field "${rule.selector.value}"`
        : '';
  const where = rule.path
    ? ` under ${rule.path.value}${rule.path.kind === 'prefix' ? '…' : ''}`
    : '';
  const site =
    rule.scope.kind === 'all'
      ? ' on any site'
      : rule.scope.kind === 'sites'
        ? ` on ${rule.scope.origins.length} selected site${rule.scope.origins.length === 1 ? '' : 's'}`
        : rule.scope.kind === 'tab'
          ? ' in this tab'
          : ` on ${rule.destinationOrigin || 'this site'}`;
  return `Change ${scope} ${mode} "${rule.find}" to "${rule.replace}" in ${what[rule.target]}${sel}${where}${site}.`;
}
