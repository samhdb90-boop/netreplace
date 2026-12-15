import { describe, expect, it } from 'vitest';
import {
  defaultDoc,
  exportConfig,
  makeSnapshot,
  newId,
  newRule,
  previewImport,
  validateDoc,
} from '../../src/shared/schema';
import { validatePresetUrl } from '../../src/shared/scope';
import type { Rule } from '../../src/shared/types';

const R = (p: Partial<Rule> = {}): Rule => ({
  ...newRule('http://a.test'),
  id: p.id ?? newId('r_'),
  find: 'x',
  replace: 'y',
  ...p,
});

describe('validateDoc', () => {
  it('round-trips a default doc', () => {
    const v = validateDoc(JSON.parse(JSON.stringify(defaultDoc())));
    expect(v.ok).toBe(true);
  });
  it('rejects wrong version / missing parts', () => {
    expect(validateDoc({ version: 2 }).ok).toBe(false);
    expect(validateDoc(null).ok).toBe(false);
    expect(validateDoc({ version: 1, rules: {} }).ok).toBe(false); // profiles missing
  });
  it('drops rules failing validation, keeps the rest', () => {
    const doc = defaultDoc();
    const good = R({ name: 'good' });
    const badRule = { ...R({ name: 'bad' }), find: '' };
    doc.rules[good.id] = good;
    doc.rules[badRule.id] = badRule;
    doc.profiles[0]!.ruleIds = [good.id, badRule.id];
    const v = validateDoc(JSON.parse(JSON.stringify(doc)));
    // bad find='' → engine validation error → doc invalid OR rule dropped
    // (our validator reports errors → ok:false)
    expect(v.ok).toBe(false);
  });
  it('clamps settings', () => {
    const doc = defaultDoc();
    (doc.settings as { maxBodyBytes: number }).maxBodyBytes = 999 * 1024 * 1024;
    const v = validateDoc(JSON.parse(JSON.stringify(doc)));
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.doc.settings.maxBodyBytes).toBe(5 * 1024 * 1024);
  });
});

describe('makeSnapshot ordering & group toggles', () => {
  it('ordered active rules; disabled group excludes', () => {
    const doc = defaultDoc();
    const g = { id: newId('g_'), name: 'g', enabled: false };
    doc.groups.push(g);
    const a = R({ name: 'a' });
    const b = R({ name: 'b', enabled: false });
    const c = R({ name: 'c', group: g.id });
    for (const r of [a, b, c]) {
      doc.rules[r.id] = r;
      doc.profiles[0]!.ruleIds.push(r.id);
    }
    const snap = makeSnapshot(doc);
    expect(snap.activeRules.map((r) => r.name)).toEqual(['a']);
    g.enabled = true;
    const snap2 = makeSnapshot(doc);
    expect(snap2.activeRules.map((r) => r.name)).toEqual(['a', 'c']);
  });
});

describe('import/export', () => {
  it('export → import round trip into new inactive profile', () => {
    const doc = defaultDoc();
    const r = R({ name: 'mine' });
    doc.rules[r.id] = r;
    doc.profiles[0]!.ruleIds.push(r.id);
    const json = exportConfig(doc);

    const fresh = defaultDoc();
    const { preview, apply } = previewImport(json);
    expect(preview.ok).toBe(true);
    expect(preview.rules).toBe(1);
    const next = apply!(fresh);
    expect(next.profiles).toHaveLength(2);
    expect(next.activeProfileId).toBe(fresh.activeProfileId); // still default
    const imported = next.rules[r.id]!;
    expect(imported.enabled).toBe(false); // imported rules start disabled
    const snap = makeSnapshot(next);
    expect(snap.activeRules).toHaveLength(0); // inactive profile → nothing runs
  });

  it('rejects malformed payloads', () => {
    expect(previewImport('not json').preview.ok).toBe(false);
    expect(previewImport('{"format":"other"}').preview.ok).toBe(false);
    const bad = JSON.stringify({
      format: 'netreplace-rules',
      version: 1,
      rules: { x: { id: 'bad', find: 'a' } },
    });
    expect(previewImport(bad).preview.ok).toBe(false);
  });

  it('id collisions get fresh ids; existing data intact on failure', () => {
    const doc = defaultDoc();
    const r = R();
    doc.rules[r.id] = r;
    doc.profiles[0]!.ruleIds.push(r.id);
    const { apply } = previewImport(exportConfig(doc));
    const next = apply!(doc);
    const ids = Object.keys(next.rules);
    expect(new Set(ids).size).toBe(ids.length);
    expect(next.rules[r.id]).toBeDefined();
    expect(next.profiles).toHaveLength(2);
    const importedProfile = next.profiles[1]!;
    expect(importedProfile.ruleIds[0]).not.toBe(r.id); // remapped on collision
  });
});

describe('v1→v2 migration', () => {
  function v1doc() {
    const doc = defaultDoc();
    // Shape a legacy v1 document: no scope/master/new settings.
    (doc as { version: number }).version = 1;
    delete (doc as { master?: unknown }).master;
    delete (doc.settings as { defaultScope?: unknown }).defaultScope;
    delete (doc.settings as { allSitesExplained?: unknown }).allSitesExplained;
    delete (doc.settings as { resetPresetUrl?: unknown }).resetPresetUrl;
    const r = R({ name: 'legacy', destinationOrigin: 'https://legacy.test' });
    delete (r as Partial<Rule>).scope;
    doc.rules[r.id] = r;
    doc.profiles[0]!.ruleIds.push(r.id);
    return { doc, ruleId: r.id };
  }

  it('migrates v1 rules to This-site scope, master OFF, ids preserved', () => {
    const { doc, ruleId } = v1doc();
    const v = validateDoc(JSON.parse(JSON.stringify(doc)));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.migrated).toBe(true);
    const rule = v.doc.rules[ruleId]!;
    expect(rule.scope).toEqual({ kind: 'site', origins: [] });
    expect(rule.reviewScope).toBe(true);
    expect(makeSnapshot(v.doc).activeRules).toEqual([]);
    expect(rule.destinationOrigin).toBe('https://legacy.test');
    expect(v.doc.master).toEqual({ on: false, resume: false });
    expect(v.doc.profiles[0]!.ruleIds).toContain(ruleId); // order preserved
    expect(v.doc.settings.defaultScope).toBe('site');
  });

  it('strips stale tab bindings on load and export', () => {
    const doc = defaultDoc();
    const r = R({ scope: { kind: 'tab', origins: [], tabId: 42 } });
    doc.rules[r.id] = r;
    doc.profiles[0]!.ruleIds.push(r.id);
    const v = validateDoc(JSON.parse(JSON.stringify(doc)));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.doc.rules[r.id]!.scope.tabId).toBeUndefined();
    const exported = JSON.parse(exportConfig(v.doc));
    expect(exported.rules[r.id].scope.tabId).toBeUndefined();
  });

  it('validates sites scope origin entries', () => {
    const doc = defaultDoc();
    const r = R({ scope: { kind: 'sites', origins: ['https://a.test', 'not a url'] } });
    doc.rules[r.id] = r;
    const v = validateDoc(JSON.parse(JSON.stringify(doc)));
    expect(v.ok).toBe(false);
  });
});

describe('validatePresetUrl', () => {
  it('accepts absolute http(s) URLs', () => {
    expect(validatePresetUrl('https://a.test/x')?.href).toBe('https://a.test/x');
    expect(validatePresetUrl('http://127.0.0.1:18080/')?.hostname).toBe('127.0.0.1');
  });
  it('rejects credentials and non-http schemes', () => {
    expect(validatePresetUrl('https://u:p@a.test/')).toBeNull();
    expect(validatePresetUrl('file:///etc/passwd')).toBeNull();
    expect(validatePresetUrl('javascript:alert(1)')).toBeNull();
    expect(validatePresetUrl('chrome://extensions')).toBeNull();
    expect(validatePresetUrl('')).toBeNull();
    expect(validatePresetUrl('/relative/path')).toBeNull();
  });
});
