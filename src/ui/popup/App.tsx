/**
 * Popup v2: a compact control surface — master switch, profile, search,
 * rule list (checked state + scope + target + regex + hits + edit), bulk
 * enable/disable and ordering, sticky footer with Reset & open.
 *
 * Opening the popup NEVER attaches anything. Toggling the master switch or
 * a rule checkbox applies live, without page reload.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AttachState, ConfigDoc, Rule, ScopeKind, WhyInfo } from '../../shared/types';
import { newRule, makeSnapshot } from '../../shared/schema';
import { originOf, validatePresetUrl } from '../../shared/scope';
import { matrixFor, SCOPE_LABELS, TARGET_LABELS } from '../../shared/capabilities';
import { ruleProblems } from '../editor-utils';
import { RuleEditor } from '../components/RuleEditor';
import {
  docOp,
  getActiveTab,
  getDoc,
  getState,
  getWhy,
  onPush,
  requestOrigins,
  send,
  type StateReply,
} from '../client';

const STATE_META: Record<AttachState | 'off', { label: string; cls: string }> = {
  off: { label: 'Off', cls: '' },
  armed: { label: 'Armed', cls: 'warn' },
  starting: { label: 'Starting', cls: 'warn' },
  active: { label: 'Active', cls: 'ok' },
  degraded: { label: 'Degraded', cls: 'err' },
};

export function App() {
  const [tab, setTab] = useState<chrome.tabs.Tab | null>(null);
  const [state, setState] = useState<StateReply | null>(null);
  const [doc, setDoc] = useState<ConfigDoc | null>(null);
  const [draft, setDraft] = useState<Rule | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [why, setWhy] = useState<WhyInfo | null>(null);
  const [showWhy, setShowWhy] = useState(false);
  const [search, setSearch] = useState('');
  const [resetMsg, setResetMsg] = useState<string | null>(null);

  const isChromium = !navigator.userAgent.includes('Firefox');

  const refresh = useCallback(async () => {
    const t = await getActiveTab();
    setTab(t);
    if (!t?.id) {
      setError('No active tab');
      return;
    }
    const [s, d] = await Promise.all([getState(t.id), getDoc()]);
    setState(s);
    setDoc(d);
    setError((e) => (e === 'No active tab' ? null : e));
  }, []);

  useEffect(() => {
    void refresh();
    return onPush(() => void refresh());
  }, [refresh]);

  const topOrigin = useMemo(
    () => (tab?.url ? originOf(tab.url) : null),
    [tab],
  );

  const snap = useMemo(() => (doc ? makeSnapshot(doc) : null), [doc]);
  const rules = useMemo(() => {
    if (!doc) return [];
    const q = search.trim().toLowerCase();
    // List every rule of the active profile in order — checkboxes are the UI.
    const profile = doc.profiles.find((p) => p.id === doc.activeProfileId);
    const rows = (profile?.ruleIds ?? [])
      .map((id) => doc.rules[id])
      .filter((r): r is Rule => r !== undefined);
    if (q === '') return rows;
    return rows.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.find.toLowerCase().includes(q) ||
        (SCOPE_LABELS[r.scope.kind] ?? '').toLowerCase().includes(q) ||
        TARGET_LABELS[r.target].toLowerCase().includes(q),
    );
  }, [doc, snap, search]);

  const hasAllScope = useMemo(
    () => (snap ? snap.activeRules.some((r) => r.scope.kind === 'all') : false),
    [snap],
  );

  /* ------------------------------------------------------------- actions */

  const missingGrants = useCallback((): string[] => {
    if (!state) return [];
    return state.coverage.missingOrigins;
  }, [state]);

  const toggleMaster = useCallback(
    async (on: boolean) => {
      setError(null);
      if (on) {
        // Host grants come first — requested from this click so the browser
        // prompt is a direct consequence of the user's gesture.
        const missing = missingGrants();
        const needsAll = state?.coverage.needsAllHosts === true && !state.coverage.allGranted;
        if (missing.length > 0 || needsAll) {
          const granted = await requestOrigins(
            needsAll ? ['*'] : missing, // '*' → broad http(s) host patterns
          );
          if (!granted) {
            // Partial grant is fine — rules outside the grant simply don't
            // fire; keep going so granted scopes still work.
            setError('Permission was not granted — rules needing it stay inactive.');
          }
        }
      }
      const r = await send({ kind: 'setMaster', on });
      if (!r.ok) setError((r as { error?: string }).error ?? 'toggle failed');
      void refresh();
    },
    [missingGrants, state, refresh],
  );

  const toggleRule = useCallback(
    async (r: Rule, enabled: boolean) => {
      setError(await docOp({ op: 'setRuleEnabled', id: r.id, enabled }));
      void refresh();
    },
    [refresh],
  );

  const bulk = useCallback(
    async (enabled: boolean) => {
      if (!rules.length) return;
      setError(await docOp({ op: 'bulkSetEnabled', ids: rules.map((r) => r.id), enabled }));
      void refresh();
    },
    [rules, refresh],
  );

  const move = useCallback(
    async (id: string, dir: -1 | 1) => {
      await docOp({ op: 'moveRule', id, dir });
      void refresh();
    },
    [refresh],
  );

  const stopAll = useCallback(async () => {
    const reply = await send({ kind: 'stopAll' });
    setError(reply.ok ? null : reply.error);
    void refresh();
  }, [refresh]);

  const bindThisTab = useCallback(
    async (r: Rule) => {
      if (!tab?.id) return;
      await docOp({ op: 'bindRuleTab', id: r.id, tabId: tab.id });
      void refresh();
    },
    [tab, refresh],
  );

  const useAllForFuture = useCallback(async () => {
    await docOp({ op: 'updateSettings', settings: { defaultScope: 'all', allSitesExplained: true } });
    void refresh();
  }, [refresh]);

  const preset = doc?.settings.resetPresetUrl || topOrigin || '';
  const target = validatePresetUrl(preset);
  const openTarget = async (clear: boolean) => {
    if (!target || busy) return;
    setResetMsg(null);
    setBusy(true);
    try {
      if (clear) {
        const key = 'resetApproval.v1';
        // Only an explicitly configured preset can retain one-click approval.
        const remembered = doc?.settings.resetPresetUrl && localStorage.getItem(key) === target.origin;
        if (!remembered) {
          const warning = isChromium
            ? 'Cookies on sibling subdomains may also be cleared. Cache and site storage will be removed.'
            : 'Cookies and site storage on this hostname may be cleared across ports. HTTP cache is retained.';
          if (!window.confirm('Reset ' + target.origin + '?\n' + warning +
            '\nOther open tabs can restore data. History stays intact.' +
            (doc?.settings.resetPresetUrl ? '\nFuture clicks for this preset site will reset it immediately.' : ''))) return;
        }
        const granted = await chrome.permissions.request({ permissions: ['browsingData'] });
        if (!granted) {
          setResetMsg('Reset permission denied. No data cleared.');
          return;
        }
        if (doc?.settings.resetPresetUrl) localStorage.setItem(key, target.origin);
      }
      const reply = await send(clear
        ? { kind: 'resetAndOpen', mode: 'site', url: target.href }
        : { kind: 'openWithRules', url: target.href });
      if (!reply.ok) setResetMsg(reply.error);
      else if (reply.reset && !reply.reset.ok)
        setResetMsg('Reset incomplete. Failed categories: ' + reply.reset.failures.join(', ') +
          '. Use Open with rules to continue without clearing again.');
    } catch (e) {
      setResetMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const saveRule = useCallback(
    async () => {
      if (!draft) return;
      const errs = ruleProblems(draft);
      if (errs.length) {
        setError(errs.join('; '));
        return;
      }
      if (draft.replace === '' && draft.find !== '') {
        const yes = window.confirm(
          'Blank "Replace with" removes the matched text entirely. Continue?',
        );
        if (!yes) return;
      }
      setBusy(true);
      const err = await docOp({ op: 'upsertRule', rule: draft });
      setBusy(false);
      if (err) {
        setError(err);
        return;
      }
      if (draft.scope.kind === 'all' && doc && !doc.settings.allSitesExplained) {
        await docOp({ op: 'updateSettings', settings: { allSitesExplained: true } });
      }
      if (topOrigin)
        await docOp({ op: 'rememberTarget', origin: topOrigin, target: draft.target });
      setDraft(null);
      setEditingId(null);
      void refresh();
    },
    [draft, doc, topOrigin, refresh],
  );

  const beginNew = useCallback(() => {
    const scope: ScopeKind = doc?.settings.defaultScope ?? 'site';
    const r = newRule(topOrigin ?? '', scope);
    if (scope === 'tab' && tab?.id !== undefined) r.scope.tabId = tab.id;
    if (topOrigin && doc) {
      const last = doc.settings.lastTargetByOrigin[topOrigin];
      r.target = last ?? state?.suggestedTarget ?? 'response-body';
    }
    setDraft(r);
    setEditingId('new');
  }, [topOrigin, doc, state, tab]);

  const beginEdit = useCallback(
    (r: Rule) => {
      setDraft({ ...r, scope: { ...r.scope, origins: [...r.scope.origins] } });
      setEditingId(r.id);
    },
    [],
  );

  const toggleWhy = useCallback(async () => {
    if (!showWhy && tab?.id) setWhy(await getWhy(tab.id));
    setShowWhy(!showWhy);
  }, [showWhy, tab]);

  const sessState = state?.session ?? 'off';
  const meta = STATE_META[sessState] ?? STATE_META.off;
  const master = state?.master ?? false;


  /* -------------------------------------------------------------- render */

  return (
    <div className="popup">
      <header>
        <h1>NetReplace</h1>
        <span className={`chip ${meta.cls}`} role="status">{meta.label}</span>
        <label className="row shrink small master" title="Master switch — ON intercepts traffic in eligible tabs">
          <input
            type="checkbox"
            checked={master}
            onChange={(e) => void toggleMaster(e.target.checked)}
          />
          {master ? 'ON' : 'OFF'}
        </label>
      </header>

      <div className="site small">
        {topOrigin ? (
          <>Site: <span className="mono">{new URL(topOrigin).host}</span></>
        ) : (
          <span className="muted">No http(s) page on this tab</span>
        )}
        {hasAllScope && (
          <span className="chip warn" style={{ marginLeft: 6 }} title="At least one enabled rule applies to all sites">
            All sites
          </span>
        )}
      </div>

      {error && (
        <div className="banner err" role="alert">
          {error}
        </div>
      )}
      {resetMsg && (
        <div className="banner" role="status">
          {resetMsg}
        </div>
      )}

      {master && isChromium && (
        <p className="muted small">
          Your browser shows a "debugging this browser" notice while NetReplace
          is on — that's how Chromium intercepts traffic.
        </p>
      )}
      {master && state && !state.hasWork && (
        <p className="muted small">
          Master is ON but no supported rules are enabled — nothing is hooked.
        </p>
      )}
      {state?.coverage.needsAllHosts && !state.coverage.allGranted && (
        <div className="banner">
          Cross-site rules only work on granted sites.
          <button className="small" onClick={() => void requestOrigins(['*']).then(refresh)}>Grant HTTP(S) access</button>
        </div>
      )}
      {state && state.coverage.missingOrigins.length > 0 && (
        <div className="banner">
          Missing site permission for{' '}
          <span className="mono">{state.coverage.missingOrigins.join(', ')}</span> —
          matching rules stay inactive until granted.
          <div className="row" style={{ marginTop: 6 }}>
            <button
              className="small primary"
              onClick={() => {
                void requestOrigins(state.coverage.missingOrigins).then(refresh);
              }}
            >
              Grant site access
            </button>
          </div>
        </div>
      )}

      {doc && doc.profiles.length > 1 && (
        <div className="field">
          <label htmlFor="pp-profile">Profile</label>
          <select
            id="pp-profile"
            value={doc.activeProfileId}
            onChange={(e) => void docOp({ op: 'setActiveProfile', id: e.target.value }).then(refresh)}
          >
            {doc.profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
      )}

      {/* Rule list: checked state, scope, target, regex, hits, edit, order */}
      <div className="row" style={{ marginTop: 6 }}>
        <input
          aria-label="Search rules"
          placeholder="Search rules…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <div className="row small" style={{ marginTop: 4 }}>
        <button className="small" onClick={() => void bulk(true)}>Enable all</button>
        <button className="small" onClick={() => void bulk(false)}>Disable all</button>
        <button className="small primary" onClick={beginNew}>New rule</button>
      </div>

      <ul className="rule-list" role="list">
        {rules.length === 0 && (
          <li className="muted small" role="listitem">
            {search ? 'No rules match the search.' : 'No rules yet — create one.'}
          </li>
        )}
        {rules.map((r, i) => {
          const hits = state?.ruleHits[r.id] ?? 0;
          const unboundTab = r.scope.kind === 'tab' && r.scope.tabId === undefined;
          return (
            <li key={r.id} className={`rule-row${r.enabled ? '' : ' off'}`} role="listitem">
              <input
                type="checkbox"
                disabled={r.reviewScope || state?.capabilities[r.target] === 'unavailable'}
                checked={r.enabled && !r.reviewScope}
                aria-label={`Enable ${r.name}`}
                onChange={(e) => void toggleRule(r, e.target.checked)}
              />
              <button className="rule-main" onClick={() => beginEdit(r)} title="Edit rule">
                <span className="rule-name">{r.name}</span>
                <span className="rule-meta small muted">
                  {SCOPE_LABELS[r.scope.kind]} · {TARGET_LABELS[r.target]}
                  {r.mode === 'regex' ? ' · regex' : ''}
                  {hits > 0 ? ` · ${hits} hit${hits === 1 ? '' : 's'}` : ''}
                  {unboundTab ? ' · unbound' : ''}
                  {r.reviewScope && ' · Review scope and save'}
                  {state?.capabilities[r.target] === 'unavailable' && ' · unavailable'}
                  {r.group && doc?.groups.some(g => g.id === r.group && !g.enabled) && ' · group off'}
                </span>
              </button>
              {unboundTab && (
                <button
                  className="small"
                  title="Bind this rule to the current tab"
                  onClick={() => void bindThisTab(r)}
                >
                  Bind
                </button>
              )}
              <span className="rule-order">
                <button
                  className="tiny"
                  aria-label={`Move ${r.name} up`}
                  disabled={i === 0}
                  onClick={() => void move(r.id, -1)}
                >
                  ↑
                </button>
                <button
                  className="tiny"
                  aria-label={`Move ${r.name} down`}
                  disabled={i === rules.length - 1}
                  onClick={() => void move(r.id, 1)}
                >
                  ↓
                </button>
              </span>
            </li>
          );
        })}
      </ul>

      {doc && !doc.settings.allSitesExplained && (
        <div className="row small" style={{ marginTop: 4 }}>
          <button className="small linkish" onClick={() => void useAllForFuture()}>
            Use All sites for future rules
          </button>
        </div>
      )}

      {editingId !== null && draft && (
        <div className="section">
          <RuleEditor
            rule={draft}
            doc={doc}
            topOrigin={topOrigin}
            tabId={tab?.id}
            caps={
              (state?.capabilities as Record<Rule['target'], string>) ??
              matrixFor(isChromium ? 'chromium' : 'firefox')
            }
            onChange={setDraft}
          />
          <div className="row" style={{ marginTop: 8 }}>
            <button className="small primary" onClick={() => void saveRule()} disabled={busy}>
              Save
            </button>
            <button
              className="small"
              onClick={() => {
                setDraft(null);
                setEditingId(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {showWhy && why && (
        <div className="banner">
          <strong>{why.detail}</strong>
          <div className="small" style={{ marginTop: 4 }}>→ {why.action}</div>
        </div>
      )}

      <div className="small reset-target">
        {target ? (
          <>{doc?.settings.resetPresetUrl ? 'Preset' : 'Current site'} · <strong>{target.origin}</strong>
            <button className="small" disabled={busy} onClick={() => void openTarget(false)}>
              {master && state?.hasWork ? 'Open with rules' : 'Open only'}
            </button>
          </>
        ) : 'Open a website or set a preset URL in Manage.'}
      </div>
      <footer className="sticky">
        <button className="small" disabled={busy || !target} onClick={() => void openTarget(true)}>
          Reset &amp; open
        </button>
        <button className="small" onClick={() => void send({ kind: 'openManager' })}>
          Manage
        </button>
        <button className="small linkish" onClick={() => void toggleWhy()}>
          Why?
        </button>
        <button className="small danger" onClick={() => void stopAll()}>
          Stop all
        </button>
      </footer>
    </div>
  );
}
