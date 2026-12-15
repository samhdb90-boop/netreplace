/**
 * Single-writer document store. Only the background worker mutates the doc;
 * UI views send DocOps and subscribe to docChanged events. Writes carry a
 * monotonically increasing revision to catch lost updates.
 */

import {
  BACKUP_KEY,
  STORAGE_KEY,
  checkRule,
  defaultDoc,
  newId,
  previewImport,
  validateDoc,
} from './schema';
import { clampSettings, LIMITS } from './limits';
import type { ConfigDoc, Rule, RuleScope, ScopeKind } from './types';
import type { DocOp } from './messages';
import { originOf } from './scope';

export interface StoreResult {
  ok: boolean;
  error?: string;
}

export class DocStore {
  doc: ConfigDoc = defaultDoc();
  private listeners = new Set<() => void>();
  private writeQueue: Promise<void> = Promise.resolve();

  async load(): Promise<void> {
    const got = await chrome.storage.local.get(STORAGE_KEY);
    const raw = got[STORAGE_KEY];
    if (raw === undefined) {
      await this.persist();
      return;
    }
    const v = validateDoc(raw);
    if (v.ok) {
      // Keep a verbatim backup of the pre-migration document (one-time).
      if (v.migrated) {
        try {
          const existing = await chrome.storage.local.get(BACKUP_KEY);
          if (existing[BACKUP_KEY] === undefined)
            await chrome.storage.local.set({ [BACKUP_KEY]: raw });
        } catch {
          /* backup is best-effort — never block startup on it */
        }
      }
      this.doc = v.doc;
      // Interception is a memory-only state: unless the user opted into
      // resume-after-restart, a loaded doc always starts with master OFF.
      if (!this.doc.master.resume) this.doc.master.on = false;
      if (v.migrated) await this.persist();
    } else {
      console.warn('NetReplace: stored doc failed validation, resetting', v.errors);
      // Quarantine the bad doc rather than silently destroying it.
      try {
        await chrome.storage.local.set({ [`${STORAGE_KEY}.bad`]: raw });
      } catch {
        /* storage may be unavailable — still reset */
      }
      await this.persist();
    }
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  private async persist(): Promise<void> {
    await this.save(this.doc);
  }

  private async save(next: ConfigDoc): Promise<void> {
    const disk = structuredClone(next);
    for (const rule of Object.values(disk.rules)) delete rule.scope.tabId;
    await chrome.storage.local.set({ [STORAGE_KEY]: disk });
    this.doc = next;
    this.notify();
  }

  /** Serialize mutations through one queue → single writer semantics. */
  apply(op: DocOp): Promise<StoreResult> {
    const p = this.writeQueue.then(() => this.applyInner(op));
    this.writeQueue = p.then(() => undefined, () => undefined);
    return p;
  }

  private async applyInner(op: DocOp): Promise<StoreResult> {
    let d = structuredClone(this.doc);
    const prof = () => d.profiles.find((p) => p.id === d.activeProfileId)!;

    switch (op.op) {
      case 'upsertRule': {
        // Persist only validated rules — a malformed rule stored here would
        // fail the next load()'s validateDoc and reset the entire doc.
        const c = checkRule(op.rule, new Set());
        if (!c.ok) return { ok: false, error: c.err };
        const rule = { ...op.rule };
        delete rule.reviewScope;
        if (!d.rules[rule.id]) prof().ruleIds.push(rule.id);
        d.rules[rule.id] = rule;
        break;
      }
      case 'deleteRule': {
        if (!d.rules[op.id]) return { ok: false, error: 'no such rule' };
        delete d.rules[op.id];
        for (const p of d.profiles)
          p.ruleIds = p.ruleIds.filter((id) => id !== op.id);
        break;
      }
      case 'moveRule': {
        const ids = prof().ruleIds;
        const i = ids.indexOf(op.id);
        const j = i + op.dir;
        if (i < 0 || j < 0 || j >= ids.length) return { ok: false, error: 'cannot move' };
        [ids[i], ids[j]] = [ids[j]!, ids[i]!];
        break;
      }
      case 'duplicateRule': {
        const src = d.rules[op.id];
        if (!src) return { ok: false, error: 'no such rule' };
        const copy: Rule = {
          ...src,
          id: newRuleId(),
          name: `${src.name} (copy)`,
          enabled: false, // duplicates start disabled
          // A copied tab-scope loses the binding — it's tied to the live tab.
          scope:
            src.scope.kind === 'tab'
              ? { kind: 'tab', origins: [] }
              : { ...src.scope, origins: [...src.scope.origins] },
        };
        d.rules[copy.id] = copy;
        const ids = prof().ruleIds;
        const at = ids.indexOf(op.id);
        ids.splice(at < 0 ? ids.length : at + 1, 0, copy.id);
        break;
      }
      case 'setRuleEnabled': {
        const r = d.rules[op.id];
        if (!r) return { ok: false, error: 'no such rule' };
        if (r.reviewScope && op.enabled) return { ok: false, error: 'Review scope by editing and saving the rule first.' };
        r.enabled = op.enabled;
        break;
      }
      case 'setMaster': {
        d.master.on = op.on;
        break;
      }
      case 'setResume': {
        // Restart behavior only — the CURRENT session is untouched. When
        // resume is false, load() forces master OFF on the next start.
        d.master.resume = op.resume;
        break;
      }
      case 'setRuleScope': {
        const r = d.rules[op.id];
        if (!r) return { ok: false, error: 'no such rule' };
        const scope = normalizeScopeOp(op.scope, r.destinationOrigin);
        if (!scope) return { ok: false, error: 'invalid scope' };
        r.scope = scope;
        break;
      }
      case 'bulkSetScope': {
        for (const id of op.ids) {
          const r = d.rules[id];
          if (!r) continue;
          const scope = scopeForKind(op.kind, r.destinationOrigin, r.scope);
          if (scope) r.scope = scope;
        }
        break;
      }
      case 'bindRuleTab': {
        const r = d.rules[op.id];
        if (!r) return { ok: false, error: 'no such rule' };
        if (r.scope.kind !== 'tab') return { ok: false, error: 'rule is not tab-scoped' };
        if (op.tabId === null) delete r.scope.tabId;
        else r.scope.tabId = op.tabId;
        break;
      }
      case 'bulkSetEnabled': {
        for (const id of op.ids) {
          const r = d.rules[id];
          if (r && !r.reviewScope) r.enabled = op.enabled;
        }
        break;
      }
      case 'addGroup': {
        d.groups.push({ id: newGroupId(), name: op.name, enabled: true });
        break;
      }
      case 'renameGroup': {
        const g = d.groups.find((x) => x.id === op.id);
        if (!g) return { ok: false, error: 'no such group' };
        g.name = op.name;
        break;
      }
      case 'setGroupEnabled': {
        const g = d.groups.find((x) => x.id === op.id);
        if (!g) return { ok: false, error: 'no such group' };
        g.enabled = op.enabled;
        break;
      }
      case 'deleteGroup': {
        d.groups = d.groups.filter((x) => x.id !== op.id);
        for (const r of Object.values(d.rules)) if (r.group === op.id) r.group = '';
        break;
      }
      case 'addProfile': {
        d.profiles.push({ id: newProfileId(), name: op.name, ruleIds: [] });
        break;
      }
      case 'renameProfile': {
        const p = d.profiles.find((x) => x.id === op.id);
        if (!p) return { ok: false, error: 'no such profile' };
        p.name = op.name;
        break;
      }
      case 'deleteProfile': {
        if (d.profiles.length <= 1) return { ok: false, error: 'cannot delete last profile' };
        d.profiles = d.profiles.filter((x) => x.id !== op.id);
        if (d.activeProfileId === op.id) d.activeProfileId = d.profiles[0]!.id;
        break;
      }
      case 'setActiveProfile': {
        if (!d.profiles.some((x) => x.id === op.id)) return { ok: false, error: 'no such profile' };
        d.activeProfileId = op.id;
        break;
      }
      case 'updateSettings': {
        d.settings = clampSettings({ ...d.settings, ...op.settings });
        break;
      }
      case 'rememberTarget': {
        d.settings.lastTargetByOrigin[op.origin] = op.target;
        if (Object.keys(d.settings.lastTargetByOrigin).length > LIMITS.maxRules)
          d.settings.lastTargetByOrigin = {};
        break;
      }
      case 'importJson': {
        const p = previewImport(op.json, new Set(Object.keys(d.rules)));
        if (!p.preview.ok || !p.apply)
          return { ok: false, error: p.preview.errors.join('; ') || 'import failed' };
        d = p.apply(d);
        break;
      }
      case 'restoreRule': {
        // Undo-delete: re-add the rule to every profile it belonged to, at
        // its recorded (clamped) position — deleteRule strips membership
        // from ALL profiles, so plain upsertRule would lose it.
        const c = checkRule(op.rule, new Set());
        if (!c.ok) return { ok: false, error: c.err };
        d.rules[op.rule.id] = op.rule;
        for (const m of op.memberships) {
          const p = d.profiles.find((x) => x.id === m.profileId);
          if (!p || p.ruleIds.includes(op.rule.id)) continue;
          const at = Math.min(Math.max(0, m.index), p.ruleIds.length);
          p.ruleIds.splice(at, 0, op.rule.id);
        }
        if (!d.profiles.some((p) => p.ruleIds.includes(op.rule.id)))
          prof().ruleIds.push(op.rule.id); // no recorded membership → append active
        break;
      }
      default:
        return { ok: false, error: `unknown op ${(op as { op: string }).op}` };
    }
    if (op.op !== 'importJson') d.revision++;
    try {
      await this.save(d);
    } catch (e) {
      // Never activate an unsaved edit. OFF must still work on a full disk.
      if (op.op === 'setMaster' && !op.on) {
        this.doc = d;
        this.notify();
      }
      return { ok: false, error: `persist failed: ${(e as Error).message}` };
    }
    return { ok: true };
  }
}

// Local id helpers (schema.newId requires crypto; identical format).
const newRuleId = () => newId('r_');
const newGroupId = () => newId('g_');
const newProfileId = () => newId('p_');

/** Validate an incoming scope object for setRuleScope. */
function normalizeScopeOp(s: RuleScope, recordedOrigin: string): RuleScope | null {
  switch (s.kind) {
    case 'all':
      return { kind: 'all', origins: [] };
    case 'site':
      return { kind: 'site', origins: [] };
    case 'tab': {
      const out: RuleScope = { kind: 'tab', origins: [] };
      if (typeof s.tabId === 'number' && Number.isInteger(s.tabId)) out.tabId = s.tabId;
      return out;
    }
    case 'sites': {
      const seen = new Set<string>();
      const origins: string[] = [];
      for (const o of s.origins ?? []) {
        if (typeof o === 'string' && originOf(o) === o && !seen.has(o)) {
          seen.add(o);
          origins.push(o);
        }
      }
      if (origins.length === 0 && originOf(recordedOrigin) === recordedOrigin)
        origins.push(recordedOrigin);
      if (origins.length === 0) return null;
      return { kind: 'sites', origins };
    }
    default:
      return null;
  }
}

/** Build a scope for bulkSetScope — keeps a 'sites' rule's origin set when it
 *  already has one, otherwise seeds it with the recorded destination. */
function scopeForKind(
  kind: ScopeKind,
  recordedOrigin: string,
  current: RuleScope,
): RuleScope | null {
  if (kind === 'sites' && current.kind === 'sites' && current.origins.length > 0)
    return current;
  return normalizeScopeOp(
    { kind, origins: current.kind === 'sites' ? current.origins : [] },
    recordedOrigin,
  );
}
