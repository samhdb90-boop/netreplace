/**
 * Versioned configuration document: validation, defaults, migration,
 * import/export, and snapshot construction. Storage adapters own IO.
 */

import { DEFAULT_SETTINGS, LIMITS, clampSettings } from './limits';
import type {
  ConfigDoc,
  ConfigSnapshot,
  Profile,
  Rule,
  RuleGroup,
  RuleTarget,
  Settings,
} from './types';
import { validateRule } from './engine/transform';
import { RULE_TARGETS, SCOPE_KINDS } from './types';
import type { RuleScope, ScopeKind } from './types';
import { originOf } from './scope';

export const DOC_VERSION = 2 as const;
/** Storage key stays 'v1' — it names the slot, not the schema version. */
export const STORAGE_KEY = 'netreplace.doc.v1';
/** Pre-migration backup slot (written once before a v1→v2 migrate persists). */
export const BACKUP_KEY = 'netreplace.doc.v1.backup';

let idCounter = 0;
export function newId(prefix: string): string {
  const rand = new Uint32Array(2);
  (globalThis.crypto as Crypto).getRandomValues(rand);
  idCounter = (idCounter + 1) & 0xffff;
  return `${prefix}${rand[0]!.toString(16).padStart(8, '0')}${rand[1]!
    .toString(16)
    .padStart(8, '0')}${idCounter.toString(16).padStart(4, '0')}`;
}

export function defaultDoc(): ConfigDoc {
  const p: Profile = { id: newId('p_'), name: 'Default', ruleIds: [] };
  return {
    version: DOC_VERSION,
    revision: 0,
    profiles: [p],
    groups: [],
    rules: {},
    activeProfileId: p.id,
    master: { on: false, resume: false },
    settings: { ...DEFAULT_SETTINGS },
  };
}

export function newRule(origin: string, scopeKind: ScopeKind = 'site'): Rule {
  return {
    id: newId('r_'),
    name: 'New rule',
    enabled: true,
    group: '',
    target: 'response-body',
    scope: { kind: scopeKind, origins: scopeKind === 'sites' && origin !== '' ? [origin] : [] },
    destinationOrigin: origin,
    path: null,
    methods: 'all',
    mediaTypes: 'all',
    headerName: null,
    selector: { kind: 'whole', value: '' },
    find: '',
    replace: '',
    mode: 'literal',
    caseSensitive: true,
    replaceAll: true,
  };
}

/* ------------------------------------------------------------- validate */

type V = { ok: true } | { ok: false; err: string };
const ok: V = { ok: true };
const bad = (err: string): V => ({ ok: false, err });

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validId(id: unknown, prefix: string): boolean {
  return typeof id === 'string' && new RegExp(`^${prefix}_[0-9a-f]{16,}$`).test(id);
}

export function checkRule(raw: unknown, seenIds: Set<string>): V {
  if (!isObj(raw)) return bad('rule is not an object');
  const r = raw as Partial<Rule>;
  if (!validId(r.id, 'r')) return bad('rule id invalid');
  if (seenIds.has(r.id!)) return bad(`duplicate rule id ${r.id}`);
  seenIds.add(r.id!);
  if (typeof r.name !== 'string' || r.name.length > 200) return bad('rule name invalid');
  if (typeof r.enabled !== 'boolean') return bad('rule.enabled not boolean');
  if (typeof r.group !== 'string') return bad('rule.group not string');
  if (!RULE_TARGETS.includes(r.target as RuleTarget)) return bad('rule.target invalid');
  if (typeof r.destinationOrigin !== 'string') return bad('rule.destinationOrigin invalid');
  if (r.path !== null && r.path !== undefined) {
    if (!isObj(r.path)) return bad('rule.path invalid');
    if (r.path.kind !== 'exact' && r.path.kind !== 'prefix') return bad('rule.path.kind');
    if (typeof r.path.value !== 'string' || !r.path.value.startsWith('/') || /[?#]/.test(r.path.value))
      return bad('rule.path.value');
  }
  if (r.methods !== 'all') {
    if (!Array.isArray(r.methods) || r.methods.length === 0)
      return bad('rule.methods invalid');
    for (const m of r.methods)
      if (typeof m !== 'string' || !/^[A-Z]+$/.test(m)) return bad('rule.methods entry');
  }
  if (r.mediaTypes !== 'all') {
    if (!Array.isArray(r.mediaTypes)) return bad('rule.mediaTypes invalid');
    for (const m of r.mediaTypes)
      if (typeof m !== 'string' || m.length > 100) return bad('rule.mediaTypes entry');
  }
  if (r.headerName !== null && typeof r.headerName !== 'string')
    return bad('rule.headerName invalid');
  if (!isObj(r.selector)) return bad('rule.selector invalid');
  if (!['whole', 'json-pointer', 'form-field'].includes(r.selector.kind as string))
    return bad('rule.selector.kind invalid');
  if (typeof r.selector.value !== 'string') return bad('rule.selector.value invalid');
  if (r.selector.allFields !== undefined && typeof r.selector.allFields !== 'boolean')
    return bad('rule.selector.allFields not boolean');
  // Scope: kind + origins set validated strictly; tabId is runtime-only.
  if (r.scope !== undefined) {
    if (!isObj(r.scope) || !SCOPE_KINDS.includes(r.scope.kind as ScopeKind))
      return bad('rule.scope.kind invalid');
    if (r.scope.origins !== undefined) {
      if (!Array.isArray(r.scope.origins)) return bad('rule.scope.origins not array');
      for (const o of r.scope.origins)
        if (typeof o !== 'string' || originOf(o) !== o) return bad('rule.scope.origins entry');
    }
    if (r.scope.tabId !== undefined && typeof r.scope.tabId !== 'number')
      return bad('rule.scope.tabId invalid');
  }
  if (typeof r.find !== 'string') return bad('rule.find invalid');
  if (typeof r.replace !== 'string') return bad('rule.replace invalid');
  if (r.find.length > LIMITS.maxPatternChars) return bad('rule.find too long');
  if (r.mode !== 'literal' && r.mode !== 'regex') return bad('rule.mode invalid');
  if (typeof r.caseSensitive !== 'boolean') return bad('rule.caseSensitive invalid');
  if (typeof r.replaceAll !== 'boolean') return bad('rule.replaceAll invalid');
  // Engine-level checks (regex compilability, origins, etc.)
  const errs = validateRule(normalizeRule(r));
  if (errs.length) return bad(`rule ${r.id}: ${errs.join('; ')}`);
  return ok;
}

function normalizeScope(raw: Partial<Rule>['scope'], legacyOrigin: string): RuleScope {
  const kind =
    raw && SCOPE_KINDS.includes(raw.kind as ScopeKind) ? (raw.kind as ScopeKind) : 'site';
  const origins: string[] = [];
  if (kind === 'sites') {
    const seen = new Set<string>();
    for (const o of raw?.origins ?? []) {
      if (typeof o === 'string' && originOf(o) === o && !seen.has(o)) {
        seen.add(o);
        origins.push(o);
      }
    }
    if (origins.length === 0 && originOf(legacyOrigin) === legacyOrigin)
      origins.push(legacyOrigin);
  }
  const scope: RuleScope = { kind, origins };
  if (kind === 'tab' && typeof raw?.tabId === 'number' && Number.isInteger(raw.tabId))
    scope.tabId = raw.tabId;
  return scope;
}

export function normalizeRule(r: Partial<Rule>): Rule {
  const destinationOrigin = r.destinationOrigin ?? '';
  return {
    id: r.id ?? newId('r_'),
    name: r.name ?? 'New rule',
    enabled: r.enabled ?? true,
    ...(r.reviewScope === true ? { reviewScope: true } : {}),
    group: r.group ?? '',
    target: r.target ?? 'response-body',
    scope: normalizeScope(r.scope, destinationOrigin),
    destinationOrigin,
    path: r.path ?? null,
    methods: r.methods ?? 'all',
    mediaTypes: r.mediaTypes ?? 'all',
    headerName: r.headerName ?? null,
    selector: {
      kind: r.selector?.kind ?? 'whole',
      value: r.selector?.value ?? '',
      ...(r.selector?.allFields !== undefined ? { allFields: r.selector.allFields } : {}),
    },
    find: r.find ?? '',
    replace: r.replace ?? '',
    mode: r.mode ?? 'literal',
    caseSensitive: r.caseSensitive ?? true,
    replaceAll: r.replaceAll ?? true,
  };
}

export type DocValidation =
  | { ok: true; doc: ConfigDoc; migrated: boolean }
  | { ok: false; errors: string[] };

/** Validate and normalize a raw stored document. Never throws.
 *  Accepts doc versions 1 (migrated: rules gain 'site' scope preserving their
 *  recorded destinationOrigin; master off) and 2. IDs, order, names and group
 *  membership are preserved exactly. */
export function validateDoc(raw: unknown): DocValidation {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['document is not an object'] };
  if (raw.version !== 1 && raw.version !== DOC_VERSION)
    return { ok: false, errors: [`unsupported version ${String(raw.version)}`] };
  const migrated = raw.version === 1;

  const ruleIds = new Set<string>();
  const rules: Record<string, Rule> = {};
  const rawRules = raw.rules;
  if (!isObj(rawRules)) return { ok: false, errors: ['rules is not an object'] };
  const ruleEntries = Object.entries(rawRules);
  if (ruleEntries.length > LIMITS.maxRules)
    errors.push(`too many rules (max ${LIMITS.maxRules})`);
  for (const [key, val] of ruleEntries.slice(0, LIMITS.maxRules)) {
    const c = checkRule(val, ruleIds);
    if (!c.ok) {
      errors.push(c.err);
      continue;
    }
    const rule = normalizeRule(val as Partial<Rule>);
    if (key !== rule.id) {
      errors.push(`rule key ${key} does not match id ${rule.id}`);
      continue;
    }
    // 'tab' bindings are session-only — stale tabIds never survive load/import.
    if (rule.scope.kind === 'tab') delete rule.scope.tabId;
    if (migrated) {
      rule.reviewScope = true;
      rule.scope = { kind: 'site', origins: [] };
    }
    rules[rule.id] = rule;
  }

  const groups: RuleGroup[] = [];
  if (Array.isArray(raw.groups)) {
    const seen = new Set<string>();
    for (const g of raw.groups.slice(0, LIMITS.maxGroups)) {
      if (!isObj(g) || typeof g.id !== 'string' || typeof g.name !== 'string') {
        errors.push('invalid group');
        continue;
      }
      if (seen.has(g.id)) {
        errors.push('duplicate group id');
        continue;
      }
      seen.add(g.id);
      groups.push({ id: g.id, name: g.name, enabled: g.enabled !== false });
    }
  } else if (raw.groups !== undefined) errors.push('groups not array');
  const groupIds = new Set(groups.map((g) => g.id));
  for (const r of Object.values(rules)) {
    if (r.group !== '' && !groupIds.has(r.group)) {
      errors.push(`rule ${r.id} references missing group`);
      r.group = '';
    }
  }

  const profiles: Profile[] = [];
  if (Array.isArray(raw.profiles)) {
    for (const p of raw.profiles.slice(0, LIMITS.maxProfiles)) {
      if (
        !isObj(p) ||
        typeof p.id !== 'string' ||
        typeof p.name !== 'string' ||
        !Array.isArray(p.ruleIds)
      ) {
        errors.push('invalid profile');
        continue;
      }
      profiles.push({
        id: p.id,
        name: p.name,
        ruleIds: p.ruleIds.filter((id): id is string => typeof id === 'string' && id in rules),
      });
    }
  } else errors.push('profiles not array');
  if (profiles.length === 0) {
    const p: Profile = { id: newId('p_'), name: 'Default', ruleIds: Object.keys(rules) };
    profiles.push(p);
  }
  let activeProfileId = typeof raw.activeProfileId === 'string' ? raw.activeProfileId : '';
  if (!profiles.some((p) => p.id === activeProfileId)) activeProfileId = profiles[0]!.id;

  const settings: Settings = clampSettings(isObj(raw.settings) ? raw.settings : {});
  const revision = typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  // Master switch: v1 docs and missing fields → OFF. 'tab' scopes keep their
  // kind but drop stale tabIds — the binding is session-only and must be
  // rebound after a restart.
  const master = {
    on: !migrated && isObj(raw.master) && raw.master.on === true,
    resume: !migrated && isObj(raw.master) && raw.master.resume === true,
  };

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    migrated,
    doc: {
      version: DOC_VERSION,
      revision,
      profiles,
      groups,
      rules,
      activeProfileId,
      master,
      settings,
    },
  };
}

/** Ordered, enabled rules of the active profile with group toggles applied. */
export function makeSnapshot(doc: ConfigDoc): ConfigSnapshot {
  const groupEnabled = new Map(doc.groups.map((g) => [g.id, g.enabled]));
  const profile = doc.profiles.find((p) => p.id === doc.activeProfileId) ?? doc.profiles[0];
  const activeRules: Rule[] = [];
  for (const id of profile?.ruleIds ?? []) {
    const r = doc.rules[id];
    if (!r || !r.enabled || r.reviewScope) continue;
    if (r.group !== '' && groupEnabled.get(r.group) === false) continue;
    activeRules.push(r);
  }
  return { doc, activeRules };
}

/* --------------------------------------------------------- import/export */

export interface ExportDoc {
  format: 'netreplace-rules';
  version: number;
  exportedAt: string;
  profiles: Profile[];
  groups: RuleGroup[];
  rules: Record<string, Rule>;
}

export function exportConfig(doc: ConfigDoc): string {
  const rules: Record<string, Rule> = {};
  for (const [k, r] of Object.entries(doc.rules)) {
    // 'tab' bindings are session-only — export the scope but not the tabId.
    rules[k] = r.scope.kind === 'tab' ? { ...r, scope: { kind: 'tab', origins: [] } } : r;
  }
  const out: ExportDoc = {
    format: 'netreplace-rules',
    version: DOC_VERSION,
    exportedAt: new Date().toISOString(),
    profiles: doc.profiles,
    groups: doc.groups,
    rules,
  };
  return JSON.stringify(out, null, 2);
}

export interface ImportPreview {
  ok: boolean;
  errors: string[];
  rules: number;
  conflicts: string[];
  profileName: string;
}

/**
 * Dry-run validation of an import payload: strict schema, size/count limits,
 * unique ids, valid references, engine checks.
 */
export function previewImport(
  jsonText: string,
  existingIds: Set<string> = new Set(),
): {
  preview: ImportPreview;
  apply?: (doc: ConfigDoc) => ConfigDoc;
} {
  const errors: string[] = [];
  if (new TextEncoder().encode(jsonText).length > LIMITS.maxImportBytes) {
    return {
      preview: { ok: false, errors: ['import exceeds size limit'], rules: 0, conflicts: [], profileName: '' },
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (e) {
    return {
      preview: { ok: false, errors: [`invalid JSON: ${(e as Error).message}`], rules: 0, conflicts: [], profileName: '' },
    };
  }
  if (!isObj(raw) || raw.format !== 'netreplace-rules')
    return {
      preview: { ok: false, errors: ['not a NetReplace export file'], rules: 0, conflicts: [], profileName: '' },
    };
  if (raw.version !== DOC_VERSION)
    return {
      preview: { ok: false, errors: [`unsupported format version ${String(raw.version)}`], rules: 0, conflicts: [], profileName: '' },
    };

  const seen = new Set<string>();
  const rules: Record<string, Rule> = {};
  const rawRules = raw.rules;
  if (!isObj(rawRules))
    return { preview: { ok: false, errors: ['missing rules object'], rules: 0, conflicts: [], profileName: '' } };
  const ruleEntries = Object.entries(rawRules);
  if (ruleEntries.length > LIMITS.maxRules) errors.push(`too many rules (max ${LIMITS.maxRules})`);
  for (const [key, val] of ruleEntries.slice(0, LIMITS.maxRules)) {
    const c = checkRule(val, seen);
    if (!c.ok) {
      errors.push(c.err);
      continue;
    }
    const rule = normalizeRule(val as Partial<Rule>);
    if (key !== rule.id) {
      errors.push(`rule key ${key} does not match id ${rule.id}`);
      continue;
    }
    if (rule.scope.kind === 'tab') delete rule.scope.tabId;
    rules[rule.id] = rule;
  }
  if (Object.keys(rules).length === 0 && errors.length === 0)
    errors.push('no rules in file');

  const conflicts: string[] = [];
  for (const id of Object.keys(rules))
    if (existingIds.has(id)) conflicts.push(`${id} (id collision → gets a fresh id)`);
  const profileName =
    isObj(raw) && Array.isArray(raw.profiles) && isObj(raw.profiles[0]) &&
    typeof raw.profiles[0].name === 'string'
      ? `Imported: ${raw.profiles[0].name}`
      : `Imported ${new Date().toISOString().slice(0, 19)}`;

  const preview: ImportPreview = {
    ok: errors.length === 0,
    errors,
    rules: Object.keys(rules).length,
    conflicts,
    profileName,
  };
  if (!preview.ok) return { preview };

  return {
    preview,
    apply: (doc: ConfigDoc) => {
      // Import lands as a NEW inactive profile. Id collisions get fresh ids.
      const next: ConfigDoc = {
        ...doc,
        profiles: doc.profiles.slice(),
        groups: doc.groups.slice(),
        rules: { ...doc.rules },
        revision: doc.revision + 1,
      };
      const importedIds: string[] = [];
      const groupMap = new Map<string, string>();
      if (Array.isArray(raw.groups)) {
        for (const g of raw.groups as RuleGroup[]) {
          if (!isObj(g) || typeof g.id !== 'string') continue;
          const nid = next.groups.some((x) => x.id === g.id) ? newId('g_') : g.id;
          groupMap.set(g.id, nid);
          if (!next.groups.some((x) => x.id === nid))
            next.groups.push({ id: nid, name: String(g.name), enabled: g.enabled !== false });
        }
      }
      for (const [key, rule] of Object.entries(rules)) {
        const id = key in next.rules ? newId('r_') : key;
        next.rules[id] = {
          ...rule,
          id,
          enabled: false, // imported rules start disabled
          group: groupMap.get(rule.group) ?? '',
        };
        importedIds.push(id);
      }
      const p: Profile = { id: newId('p_'), name: profileName, ruleIds: importedIds };
      next.profiles.push(p);
      // Active profile unchanged; imported profile is inactive by design.
      return next;
    },
  };
}
