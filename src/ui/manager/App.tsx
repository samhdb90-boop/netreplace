/**
 * Manage rules — full-page UI: profiles, groups, search/filter, bulk
 * enable, ordering (drag & drop / buttons / Alt+arrows), masked find
 * patterns, editor panel, sample testing, import/export, activity log,
 * settings. All mutations go through docOp (single writer: background);
 * the view re-syncs on pushed docChanged/activityChanged events.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ActivityEvent,
  ConfigDoc,
  Rule,
  RuleTarget,
  Theme,
} from '../../shared/types';
import { RULE_TARGETS, SCOPE_KINDS } from '../../shared/types';
import type { ScopeKind } from '../../shared/types';
import { LIMITS } from '../../shared/limits';
import { exportConfig, makeSnapshot, newRule, previewImport } from '../../shared/schema';
import type { ImportPreview } from '../../shared/schema';
import { validatePresetUrl } from '../../shared/scope';
import {
  CHROMIUM_CAPS,
  FIREFOX_CAPS,
  SCOPE_LABELS,
  TARGET_LABELS,
} from '../../shared/capabilities';
import { RuleEditor } from '../components/RuleEditor';
import { diffPair, ruleProblems } from '../editor-utils';
import {
  docOp,
  getActiveTab,
  getDoc,
  onPush,
  send,
  testRule,
} from '../client';
import { explain, report } from '../../shared/diagnostics';

function downloadLog(events: ActivityEvent[]) {
  const url = URL.createObjectURL(new Blob([report(events)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'NetReplace-diagnostics-' + Date.now() + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const MASK = '••••••';
const CAPS = navigator.userAgent.includes('Firefox') ? FIREFOX_CAPS : CHROMIUM_CAPS;
const KiB = 1024;

function fmtTime(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function applyThemeAttr(t: Theme): void {
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = t;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function App() {
  const [doc, setDoc] = useState<ConfigDoc | null>(null);
  const [traceUntil, setTraceUntil] = useState(0);
  const [filterLog, setFilterLog] = useState('all');
  const activityPanel = useRef<HTMLDetailsElement>(null);
  const [changingTrace, setChangingTrace] = useState(false);
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [topOrigin, setTopOrigin] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [targetFilter, setTargetFilter] = useState<'all' | RuleTarget>('all');
  const [enabledOnly, setEnabledOnly] = useState(false);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [dragId, setDragId] = useState<string | null>(null);

  const [draft, setDraft] = useState<Rule | null>(null);
  const [testSample, setTestSample] = useState('{"id":"445","reference":"445"}');
  const [testResult, setTestResult] = useState<{
    text: string;
    total: number;
    lines: string[];
    sample: string;
  } | null>(null);
  const [testing, setTesting] = useState(false);

  const [imp, setImp] = useState<{ json: string; preview: ImportPreview } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [undo, setUndo] = useState<{
    rule: Rule;
    memberships: { profileId: string; index: number }[];
  } | null>(null);
  const undoTimer = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const allRef = useRef<HTMLInputElement | null>(null);

  /* ------------------------------------------------------------- loading */

  const refresh = useCallback(async () => {
    const [d, a] = await Promise.all([getDoc(), send({kind: 'getActivity'})]);
    setDoc(d);
    if (a.ok) {
      setActivity(a.activity ?? []);
      setTraceUntil(a.traceUntil ?? 0);
    }
    setRevealed(new Set()); // re-mask secrets on every reload
    if (d) {
      // Selection may only contain rules of the ACTIVE profile.
      const prof = d.profiles.find((p) => p.id === d.activeProfileId) ?? d.profiles[0];
      const ids = new Set(prof?.ruleIds ?? []);
      setSelected((prev) => new Set([...prev].filter((id) => ids.has(id))));
    }
  }, []);

  useEffect(() => {
    void refresh();
    void (async () => {
      const tab = await getActiveTab();
      let origin: string | null = null;
      try {
        origin = tab?.url ? new URL(tab.url).origin : null;
      } catch {
        origin = null;
      }
      setTopOrigin(origin);
    })();
    return onPush(() => void refresh());
  }, [refresh]);

  useEffect(() => {
    if (doc) applyThemeAttr(doc.settings.theme);
  }, [doc]);

  useEffect(
    () => () => {
      if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
    },
    [],
  );

  /* ----------------------------------------------------------- derived */

  const profile =
    doc?.profiles.find((p) => p.id === doc.activeProfileId) ?? doc?.profiles[0] ?? null;

  /** Rules of the active profile in priority order. */
  const orderedRules = useMemo(() => {
    if (!doc || !profile) return [] as Rule[];
    const out: Rule[] = [];
    for (const id of profile.ruleIds) {
      const r = doc.rules[id];
      if (r) out.push(r);
    }
    return out;
  }, [doc, profile]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orderedRules.filter((r) => {
      if (enabledOnly && !r.enabled) return false;
      if (targetFilter !== 'all' && r.target !== targetFilter) return false;
      if (q !== '') {
        const hay = [
          r.name,
          r.find,
          r.replace,
          r.destinationOrigin,
          r.headerName ?? '',
          SCOPE_LABELS[r.scope.kind],
          ...r.scope.origins,
        ]
          .join('\n')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [orderedRules, search, targetFilter, enabledOnly]);

  const allVisibleSelected = visible.length > 0 && visible.every((r) => selected.has(r.id));

  useEffect(() => {
    if (allRef.current)
      allRef.current.indeterminate = !allVisibleSelected && visible.some((r) => selected.has(r.id));
  }, [allVisibleSelected, visible, selected]);

  /* ------------------------------------------------------------- helpers */

  const run = useCallback(
    async (p: Promise<string | null>) => {
      const err = await p;
      setError(err);
      void refresh();
    },
    [refresh],
  );

  /** Move a rule to an absolute index inside the active profile via adjacent swaps. */
  const moveTo = useCallback(
    async (id: string, targetIndex: number) => {
      if (!profile) return;
      let i = profile.ruleIds.indexOf(id);
      if (i < 0) return;
      const t = clamp(targetIndex, 0, profile.ruleIds.length - 1);
      while (i < t) {
        const e = await docOp({ op: 'moveRule', id, dir: 1 });
        if (e) {
          setError(e);
          return;
        }
        i++;
      }
      while (i > t) {
        const e = await docOp({ op: 'moveRule', id, dir: -1 });
        if (e) {
          setError(e);
          return;
        }
        i--;
      }
      void refresh();
    },
    [profile, refresh],
  );

  const deleteRule = useCallback(
    async (r: Rule) => {
      if (!doc) return;
      // deleteRule strips the id from ALL profiles — record every
      // membership + position so undo restores the full prior state.
      const memberships = doc.profiles
        .filter((p) => p.ruleIds.includes(r.id))
        .map((p) => ({ profileId: p.id, index: p.ruleIds.indexOf(r.id) }));
      const err = await docOp({ op: 'deleteRule', id: r.id });
      if (err) {
        setError(err);
        return;
      }
      if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
      setUndo({ rule: r, memberships });
      undoTimer.current = window.setTimeout(() => setUndo(null), 8000);
      void refresh();
    },
    [doc, refresh],
  );

  const undoDelete = useCallback(async () => {
    if (!undo) return;
    if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
    const { rule, memberships } = undo;
    setUndo(null);
    const err = await docOp({ op: 'restoreRule', rule, memberships });
    if (err) setError(err);
    void refresh();
  }, [undo, refresh]);

  const saveDraft = useCallback(async () => {
    if (!draft) return;
    const problems = ruleProblems(draft);
    if (problems.length) {
      setError(problems.join('; '));
      return;
    }
    const err = await docOp({ op: 'upsertRule', rule: draft });
    if (err) {
      setError(err);
      return;
    }
    setDraft(null);
    setError(null);
    void refresh();
  }, [draft, refresh]);

  /** Preview every enabled+group-enabled rule over the shared sample, in order. */
  const runAllTests = useCallback(async () => {
    if (!doc) return;
    setTesting(true);
    setTestResult(null);
    let text = testSample;
    let total = 0;
    const lines: string[] = [];
    for (const r of makeSnapshot(doc).activeRules) {
      const meta = {
        destinationOrigin:
          (r.scope.kind === 'sites' ? r.scope.origins[0] : undefined) ||
          r.destinationOrigin ||
          topOrigin ||
          'http://practice.local',
        method: 'POST',
        path: r.path?.value ?? '/',
        mediaType: r.target.endsWith('-body')
          ? r.selector.kind === 'form-field'
            ? 'application/x-www-form-urlencoded'
            : 'application/json'
          : null,
      };
      const rep = await testRule(r, text, meta);
      if (!rep) {
        lines.push(`${r.name}: test failed`);
        continue;
      }
      if (typeof rep.text === 'string') text = rep.text;
      total += rep.replacements ?? 0;
      for (const o of rep.outcomes ?? []) {
        if (o.outcome !== 'applied')
          lines.push(`${o.ruleName}: ${o.outcome}${o.reason ? ` (${o.reason})` : ''}`);
      }
    }
    setTestResult({ text, total, lines, sample: testSample });
    setTesting(false);
  }, [doc, testSample, topOrigin]);

  const doExport = useCallback(() => {
    if (!doc) return;
    const blob = new Blob([exportConfig(doc)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'netreplace-rules.json';
    a.click();
    URL.revokeObjectURL(url);
  }, [doc]);

  const onImportFile = useCallback(
    async (f: File | undefined) => {
      if (!f) return;
      if (f.size > LIMITS.maxImportBytes) {
        setError(`Import file too large (max ${Math.round(LIMITS.maxImportBytes / 1024)} KiB)`);
        return;
      }
      const text = await f.text();
      const res = previewImport(text, new Set(Object.keys(doc?.rules ?? {})));
      setImp({ json: text, preview: res.preview });
    },
    [doc],
  );

  const confirmImport = useCallback(async () => {
    if (!imp) return;
    const err = await docOp({ op: 'importJson', json: imp.json });
    if (err) setError(err);
    else {
      setNotice(
        `${imp.preview.rules} rule(s) imported into profile "${imp.preview.profileName}" — ` +
          'it is inactive; pick it in the profile selector to enable the rules.',
      );
      setImp(null);
    }
    void refresh();
  }, [imp, refresh]);

  const setTheme = useCallback(
    (t: Theme) => {
      applyThemeAttr(t); // immediate, before the pushed doc arrives
      void run(docOp({ op: 'updateSettings', settings: { theme: t } }));
    },
    [run],
  );

  /* -------------------------------------------------------------- render */

  const tracing = traceUntil > Date.now();
  const visibleLog = activity.filter(e => filterLog === 'all' ||
    (filterLog === 'requests' ? e.direction === 'request' :
      e.outcome === 'failed' || (e.observation?.status ?? 0) >= 400 ||
      ['network-failure', 'cancelled', 'unavailable'].includes(e.observation?.result ?? '') ||
      e.observation?.validation.startsWith('invalid'))).reverse();
  const testDiff = testResult ? diffPair(testResult.sample, testResult.text) : null;

  return (
    <div>
      <header className="top">
        <h1>NetReplace — Manage rules</h1>
        <button className="small" onClick={() => {
          if (!activityPanel.current) return;
          activityPanel.current.open = true;
          activityPanel.current.scrollIntoView({block: 'start'});
        }}>Diagnostics{tracing ? ' · ON' : ''}</button>
        <label className="visually-hidden" htmlFor="profile-sel">
          Active profile
        </label>
        <select
          id="profile-sel"
          aria-label="Active profile"
          value={profile?.id ?? ''}
          onChange={(e) => void run(docOp({ op: 'setActiveProfile', id: e.target.value }))}
        >
          {doc?.profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <button
          className="small"
          onClick={() => {
            const name = window.prompt('New profile name');
            if (name) void run(docOp({ op: 'addProfile', name }));
          }}
        >
          Add profile
        </button>
        <button
          className="small"
          disabled={!profile}
          onClick={() => {
            if (!profile) return;
            const name = window.prompt('Rename profile', profile.name);
            if (name) void run(docOp({ op: 'renameProfile', id: profile.id, name }));
          }}
        >
          Rename
        </button>
        <button
          className="small danger"
          disabled={!doc || doc.profiles.length <= 1}
          onClick={() => {
            if (!profile || !doc || doc.profiles.length <= 1) return;
            if (window.confirm(`Delete profile "${profile.name}"?`))
              void run(docOp({ op: 'deleteProfile', id: profile.id }));
          }}
        >
          Delete
        </button>
        <span className="spacer" />
        <button className="small" onClick={doExport} disabled={!doc}>
          Export
        </button>
        <button className="small" onClick={() => fileRef.current?.click()}>
          Import…
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="visually-hidden"
          aria-label="Import rules file"
          onChange={(e) => {
            void onImportFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <label className="visually-hidden" htmlFor="theme-sel">
          Theme
        </label>
        <select
          id="theme-sel"
          aria-label="Theme"
          value={doc?.settings.theme ?? 'system'}
          onChange={(e) => setTheme(e.target.value as Theme)}
        >
          <option value="light">Light</option>
          <option value="dark">Dark</option>
          <option value="system">System</option>
        </select>
      </header>

      {error && (
        <div className="banner err" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <div className="banner" role="status">
          {notice}
          <button className="small linkish" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {imp && (
        <div className={imp.preview.ok ? 'banner' : 'banner err'} role="status">
          <strong>Import preview</strong> — {imp.preview.rules} rule
          {imp.preview.rules === 1 ? '' : 's'} as profile "{imp.preview.profileName}"
          {imp.preview.conflicts.length > 0 && (
            <div className="warn-text small">
              Conflicts: {imp.preview.conflicts.join('; ')}
            </div>
          )}
          {imp.preview.errors.length > 0 && (
            <div className="err-text small">{imp.preview.errors.join('; ')}</div>
          )}
          <div className="row" style={{ marginTop: 6 }}>
            <button
              className="small primary"
              disabled={!imp.preview.ok}
              onClick={() => void confirmImport()}
            >
              Confirm import
            </button>
            <button className="small" onClick={() => setImp(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Groups */}
      <div className="groups-bar" role="group" aria-label="Rule groups">
        <span className="muted small shrink">Groups:</span>
        {doc?.groups.map((g) => (
          <span key={g.id} className={`chip${g.enabled ? '' : ' warn'}`}>
            <label className="row shrink small" style={{ margin: 0 }}>
              <input
                type="checkbox"
                checked={g.enabled}
                aria-label={`Enable group ${g.name}`}
                onChange={(e) =>
                  void run(docOp({ op: 'setGroupEnabled', id: g.id, enabled: e.target.checked }))
                }
              />
              {g.name}
            </label>
            <button
              aria-label={`Rename group ${g.name}`}
              title="Rename group"
              onClick={() => {
                const name = window.prompt('Rename group', g.name);
                if (name) void run(docOp({ op: 'renameGroup', id: g.id, name }));
              }}
            >
              ✎
            </button>
            <button
              aria-label={`Delete group ${g.name}`}
              title="Delete group"
              onClick={() => void run(docOp({ op: 'deleteGroup', id: g.id }))}
            >
              ×
            </button>
          </span>
        ))}
        <button
          className="small"
          onClick={() => {
            const name = window.prompt('New group name');
            if (name) void run(docOp({ op: 'addGroup', name }));
          }}
        >
          + group
        </button>
      </div>

      {/* Filter toolbar */}
      <div className="toolbar">
        <div className="field">
          <label htmlFor="f-search">Search rules</label>
          <input
            id="f-search"
            type="text"
            value={search}
            placeholder="name, find, replace, origin, header"
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="f-target">Target</label>
          <select
            id="f-target"
            value={targetFilter}
            onChange={(e) => setTargetFilter(e.target.value as 'all' | RuleTarget)}
          >
            <option value="all">All targets</option>
            {RULE_TARGETS.map((t) => (
              <option key={t} value={t}>
                {TARGET_LABELS[t]}
              </option>
            ))}
          </select>
        </div>
        <label className="row shrink small" style={{ margin: 0 }}>
          <input
            type="checkbox"
            checked={enabledOnly}
            onChange={(e) => setEnabledOnly(e.target.checked)}
          />
          Enabled only
        </label>
        <span className="spacer" />
        <button
          className="small"
          disabled={selected.size === 0}
          onClick={() => void run(docOp({ op: 'bulkSetEnabled', ids: [...selected], enabled: true }))}
        >
          Enable selected ({selected.size})
        </button>
        <button
          className="small"
          disabled={selected.size === 0}
          onClick={() =>
            void run(docOp({ op: 'bulkSetEnabled', ids: [...selected], enabled: false }))
          }
        >
          Disable selected
        </button>
        <select
          aria-label="Change scope for selected rules"
          value=""
          disabled={selected.size === 0}
          onChange={(e) => {
            const kind = e.target.value as ScopeKind | '';
            if (kind === '') return;
            const names = orderedRules
              .filter((r) => selected.has(r.id))
              .map((r) => `• ${r.name} (now ${SCOPE_LABELS[r.scope.kind]})`)
              .join('\n');
            const extra =
              kind === 'all'
                ? '\n\nAll sites applies to every permitted http(s) destination.'
                : kind === 'tab'
                  ? '\n\nThis tab binds to a live tab — bind it again in the popup.'
                  : '';
            if (
              window.confirm(
                `Change scope of ${selected.size} rule(s) to "${SCOPE_LABELS[kind]}"?\n\n${names}${extra}`,
              )
            ) {
              void run(docOp({ op: 'bulkSetScope', ids: [...selected], kind }));
            }
            e.target.value = '';
          }}
        >
          <option value="">Scope…</option>
          {SCOPE_KINDS.map((k) => (
            <option key={k} value={k}>
              {SCOPE_LABELS[k]}
            </option>
          ))}
        </select>
        <button
          className="small primary"
          onClick={() =>
            setDraft(
              topOrigin
                ? newRule(topOrigin, doc?.settings.defaultScope ?? 'site')
                : newRule('', doc?.settings.defaultScope ?? 'site'),
            )
          }
        >
          New rule
        </button>
      </div>

      {/* Rules table */}
      <table className="rules">
        <thead>
          <tr>
            <th scope="col">
              <input
                ref={allRef}
                type="checkbox"
                aria-label="Select all visible rules"
                checked={allVisibleSelected}
                onChange={() => {
                  const next = new Set(selected);
                  if (allVisibleSelected) for (const r of visible) next.delete(r.id);
                  else for (const r of visible) next.add(r.id);
                  setSelected(next);
                }}
              />
            </th>
            <th scope="col">On</th>
            <th scope="col">Name</th>
            <th scope="col">Target</th>
            <th scope="col">Find</th>
            <th scope="col">Replace</th>
            <th scope="col">Scope</th>
            <th scope="col">Order</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 && (
            <tr>
              <td colSpan={9} className="muted">
                {orderedRules.length === 0
                  ? 'No rules in this profile yet — use "New rule".'
                  : 'No rules match the current filter.'}
              </td>
            </tr>
          )}
          {visible.map((r) => {
            const idx = orderedRules.indexOf(r);
            const shown = revealed.has(r.id);
            return (
              <tr
                key={r.id}
                tabIndex={0}
                draggable
                className={dragId === r.id ? 'dragging' : selected.has(r.id) ? 'selected' : ''}
                aria-label={`Rule ${r.name}`}
                onDragStart={(e) => {
                  setDragId(r.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', r.id);
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const src = dragId ?? e.dataTransfer.getData('text/plain');
                  if (src && src !== r.id && profile)
                    void moveTo(src, profile.ruleIds.indexOf(r.id));
                  setDragId(null);
                }}
                onDragEnd={() => setDragId(null)}
                onKeyDown={(e) => {
                  if (e.altKey && e.key === 'ArrowUp') {
                    e.preventDefault();
                    void run(docOp({ op: 'moveRule', id: r.id, dir: -1 }));
                  } else if (e.altKey && e.key === 'ArrowDown') {
                    e.preventDefault();
                    void run(docOp({ op: 'moveRule', id: r.id, dir: 1 }));
                  }
                }}
              >
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Select rule ${r.name}`}
                    checked={selected.has(r.id)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.target.checked) next.add(r.id);
                      else next.delete(r.id);
                      setSelected(next);
                    }}
                  />
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Enable rule ${r.name}`}
                    checked={r.enabled}
                    onChange={(e) =>
                      void run(
                        docOp({ op: 'setRuleEnabled', id: r.id, enabled: e.target.checked }),
                      )
                    }
                  />
                </td>
                <td>{r.name}</td>
                <td className="small">{TARGET_LABELS[r.target]}</td>
                <td className="mono small">
                  <button
                    className="linkish"
                    aria-label={shown ? `Hide find for ${r.name}` : `Reveal find for ${r.name}`}
                    title={shown ? 'Hide' : 'Reveal'}
                    onClick={() => {
                      const next = new Set(revealed);
                      if (shown) next.delete(r.id);
                      else next.add(r.id);
                      setRevealed(next);
                    }}
                  >
                    {shown ? '🙈' : '👁'}
                  </button>{' '}
                  {shown ? r.find : MASK}
                </td>
                <td className="mono small">{shown ? r.replace : MASK}</td>
                <td className="mono small">
                  {r.reviewScope ? 'Review and save · ' : ''}{SCOPE_LABELS[r.scope.kind]}
                  {r.scope.kind === 'site' && ` · ${r.destinationOrigin || '—'}`}
                  {r.scope.kind === 'sites' && ` · ${r.scope.origins.length}`}
                  {r.scope.kind === 'tab' &&
                    (r.scope.tabId !== undefined ? ` · tab ${r.scope.tabId}` : ' · unbound')}
                  {r.path ? ` ${r.path.kind === 'prefix' ? '/' : '='}${r.path.value}` : ''}
                </td>
                <td className="nowrap">
                  <button
                    className="small"
                    aria-label={`move up ${r.name}`}
                    disabled={idx <= 0}
                    onClick={() => void run(docOp({ op: 'moveRule', id: r.id, dir: -1 }))}
                  >
                    ↑
                  </button>{' '}
                  <button
                    className="small"
                    aria-label={`move down ${r.name}`}
                    disabled={idx < 0 || idx >= orderedRules.length - 1}
                    onClick={() => void run(docOp({ op: 'moveRule', id: r.id, dir: 1 }))}
                  >
                    ↓
                  </button>
                </td>
                <td className="nowrap">
                  <button
                    className="small"
                    onClick={() =>
                      setDraft({ ...r, scope: { ...r.scope, origins: [...r.scope.origins] } })
                    }
                  >
                    Edit
                  </button>{' '}
                  <button
                    className="small"
                    title="Copies start disabled"
                    onClick={() => void run(docOp({ op: 'duplicateRule', id: r.id }))}
                  >
                    Duplicate
                  </button>{' '}
                  <button className="small danger" onClick={() => void deleteRule(r)}>
                    Delete
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted small">
        Tip: reorder by dragging a row, the ↑/↓ buttons, or focus a row and press
        Alt+↑ / Alt+↓. Duplicated rules start disabled.
      </p>

      {/* Editor panel */}
      {draft && (
        <div className="editor-panel section" aria-label="Rule editor">
          <RuleEditor
            key={draft.id}
            rule={draft}
            doc={doc}
            topOrigin={topOrigin}
            caps={CAPS}
            onChange={setDraft}
          />
          <div className="row" style={{ marginTop: 8 }}>
            <button className="small primary" onClick={() => void saveDraft()}>
              Save
            </button>
            <button className="small" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Shared sample test */}
      <div className="section">
        <div className="field">
          <label htmlFor="test-sample">Shared sample (preview only — never sent anywhere)</label>
          <textarea
            id="test-sample"
            rows={3}
            value={testSample}
            onChange={(e) => setTestSample(e.target.value)}
          />
        </div>
        <div className="row">
          <button className="small" onClick={() => void runAllTests()} disabled={testing || !doc}>
            {testing ? 'Testing…' : 'Test active rules'}
          </button>
          {testResult && (
            <span className="chip ok">
              {testResult.total} total replacement{testResult.total === 1 ? '' : 's'}
            </span>
          )}
        </div>
        {testResult?.lines.map((l, i) => (
          <p key={i} className="warn-text small" style={{ margin: '4px 0' }}>
            {l}
          </p>
        ))}
        {testDiff && testResult && (
          <div className="sample-box" aria-live="polite" style={{ marginTop: 6 }}>
            {testDiff.afterSegs.map((s, i) =>
              s.kind === 'add' ? <mark key={i}>{s.t}</mark> : <span key={i}>{s.t}</span>,
            )}
          </div>
        )}
      </div>

      {/* Activity */}
      <details className="section" ref={activityPanel} style={{scrollMarginTop: 70}}>
        <summary>
          Activity log · Diagnostics <span className="muted small">({activity.length} / {LIMITS.activityRing})</span>
        </summary>
        <p className="muted small">Newest first · Kept in memory until cleared, evicted or the background worker restarts.
          Applied means the browser accepted an edit. Even HTTP 200 can contain an application error.</p>
        {CAPS === CHROMIUM_CAPS && <div className="banner">
          <button className="small" disabled={changingTrace} onClick={async () => {
            setChangingTrace(true);
            const reply = await send({kind: 'trace', enabled: !tracing});
            if (!reply.ok) setError('Could not change HTTP tracing.');
            await refresh();
            setChangingTrace(false);
          }}>{tracing ? 'Stop HTTP trace' : 'Start HTTP trace (5 min)'}</button>
          <span className="small"> {tracing ? 'Active until ' + fmtTime(traceUntil) + '. ' : ''}
            Chrome sends network events for attached tabs with site access. Only edited requests are linked to HTTP results.
            No request or response contents are saved in the log.</span>
        </div>}
        <p className="muted small">Export omits sites, tab IDs, rule names and raw errors. It includes event times and counts.</p>
        <div className="row" style={{ margin: '8px 0' }}>
          <button
            className="small"
            onClick={() => {
              void send({ kind: 'clearActivity' }).then(() => void refresh());
            }}
          >
            Clear log
          </button>
          <button
            className="small"
            onClick={() => {
              void send({ kind: 'resetCounters' }).then(() => void refresh());
            }}
          >
            Reset counters
          </button>
          <select aria-label="Filter activity" value={filterLog} onChange={e => setFilterLog(e.target.value)}>
            <option value="all">All events</option>
            <option value="requests">Requests</option>
            <option value="errors">Errors and warnings</option>
          </select>
          <button className="small" disabled={!visibleLog.length} onClick={() => downloadLog(visibleLog)}>
            Export redacted JSON ({visibleLog.length})
          </button>
        </div>
        <div style={{overflowX: 'auto', maxHeight: '60vh'}}>
        {visibleLog.length === 0 ? (
          <p className="muted small">No events in this view.</p>
        ) : (
          <table className="rules">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Tab</th>
                <th scope="col">Origin</th>
                <th scope="col">Method</th>
                <th scope="col">Dir</th>
                <th scope="col">Rule</th>
                <th scope="col">Repl.</th>
                <th scope="col">Outcome</th>
                <th scope="col">Diagnostics</th>
              </tr>
            </thead>
            <tbody>
              {visibleLog.map((e) => (
                <tr key={e.seq}>
                  <td className="mono small">{fmtTime(e.time)}</td>
                  <td className="small">{e.tabId}</td>
                  <td className="mono small">{e.origin}</td>
                  <td className="small">{e.method}</td>
                  <td className="small">{e.target ?? e.direction}</td>
                  <td className="small">{e.ruleName}</td>
                  <td className="small">{e.replacements}</td>
                  <td>
                    <span
                      className={`chip ${
                        e.outcome === 'applied' ? 'ok' : e.outcome === 'failed' ? 'err' : 'warn'
                      }`}
                    >
                      {e.outcome}
                    </span>
                  </td>
                  <td className="small muted">{explain(e)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        </div>
      </details>

      {/* Settings */}
      <div className="section">
        <h2 style={{ fontSize: 15 }}>Settings</h2>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div className="field">
            <label htmlFor="s-body">Max body size (KiB)</label>
            <SettingNumber
              id="s-body"
              min={1}
              max={5120}
              docKey={doc?.revision ?? 0}
              value={doc ? Math.round(doc.settings.maxBodyBytes / KiB) : 1024}
              onCommit={(v) => {
                const kib = clamp(Math.floor(v || 0), 1, 5120);
                void run(docOp({ op: 'updateSettings', settings: { maxBodyBytes: kib * KiB } }));
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="s-buf">Max buffered bodies</label>
            <SettingNumber
              id="s-buf"
              min={1}
              max={32}
              docKey={doc?.revision ?? 0}
              value={doc?.settings.maxBufferedBodies ?? 8}
              onCommit={(v) => {
                const n = clamp(Math.floor(v || 0), 1, 32);
                void run(docOp({ op: 'updateSettings', settings: { maxBufferedBodies: n } }));
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="s-budget">Match budget (ms)</label>
            <SettingNumber
              id="s-budget"
              min={25}
              max={10000}
              docKey={doc?.revision ?? 0}
              value={doc?.settings.matchBudgetMs ?? 400}
              onCommit={(v) => {
                const n = clamp(Math.floor(v || 0), 25, 10000);
                void run(docOp({ op: 'updateSettings', settings: { matchBudgetMs: n } }));
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="s-theme">Theme</label>
            <select
              id="s-theme"
              value={doc?.settings.theme ?? 'system'}
              onChange={(e) => setTheme(e.target.value as Theme)}
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
              <option value="system">System</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="s-scope">Default scope for new rules</label>
            <select
              id="s-scope"
              value={doc?.settings.defaultScope ?? 'site'}
              onChange={(e) =>
                void run(
                  docOp({
                    op: 'updateSettings',
                    settings: { defaultScope: e.target.value as ScopeKind },
                  }),
                )
              }
            >
              {SCOPE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {SCOPE_LABELS[k]}
                </option>
              ))}
            </select>
          </div>
          <label className="row shrink small" style={{ margin: 0 }}>
            <input
              type="checkbox"
              checked={doc?.master.resume ?? false}
              onChange={(e) => void run(docOp({ op: 'setResume', resume: e.target.checked }))}
            />
            Resume ON after browser restart
          </label>
        </div>
        <div className="row" style={{ alignItems: 'flex-end', marginTop: 8 }}>
          <div className="field" style={{ flex: 1 }}>
            <label htmlFor="s-preset">Reset &amp; open preset URL</label>
            <input
              id="s-preset"
              className="mono"
              key={`preset-${doc?.revision ?? 0}`}
              defaultValue={doc?.settings.resetPresetUrl ?? ''}
              placeholder="https://example.test/dashboard"
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== '' && validatePresetUrl(v) === null) {
                  setError(
                    'Preset must be an absolute http(s) URL with no credentials.',
                  );
                  return;
                }
                void run(docOp({ op: 'updateSettings', settings: { resetPresetUrl: v } }));
              }}
            />
            <p className="muted small">
              Used by "Reset &amp; open" in the popup: clears cookies/site data
              for this origin (browsingData permission asked at first use),
              then opens the page with rules active. History is never touched.
            </p>
          </div>
        </div>
      </div>

      {/* Undo toast */}
      {undo && (
        <div className="toast" role="status">
          <span className="small">
            Deleted "{undo.rule.name}".
          </span>
          <button className="small" onClick={() => void undoDelete()}>
            Undo
          </button>
          <button
            className="small linkish"
            aria-label="Dismiss"
            onClick={() => {
              if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
              setUndo(null);
            }}
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}

/** Uncontrolled number input — controlled-by-stale-doc inputs fight the
 *  user mid-typing (each render reverts to the old value). Commits on blur
 *  or Enter; resets when the doc revision changes (docKey). */
function SettingNumber(props: {
  id: string;
  min: number;
  max: number;
  value: number;
  docKey: number;
  onCommit: (v: number) => void;
}) {
  return (
    <input
      id={props.id}
      key={props.docKey}
      type="number"
      min={props.min}
      max={props.max}
      defaultValue={props.value}
      onBlur={(e) => props.onCommit(Number(e.target.value))}
      onKeyDown={(e) => {
        if (e.key === 'Enter')
          props.onCommit(Number((e.target as HTMLInputElement).value));
      }}
    />
  );
}
