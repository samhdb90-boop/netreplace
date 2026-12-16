/**
 * Shared rule editor: quick path on top, Advanced collapsed below.
 * Preview never sends a network request — it uses the same engine through
 * the background 'test' handler.
 */

import { useMemo, useState } from 'react';
import type { ConfigDoc, Rule, RuleScope, RuleTarget, ScopeKind } from '../../shared/types';
import { KNOWN_METHODS, SCOPE_KINDS } from '../../shared/types';
import { SCOPE_LABELS, TARGET_LABELS } from '../../shared/capabilities';
import { originOf } from '../../shared/scope';
import {
  diffPair,
  formFields,
  jsonLeaves,
  ruleProblems,
  summarize,
} from '../editor-utils';
import { inspectBody, reasonCode } from '../../shared/diagnostics';
import { testRule } from '../client';

export interface RuleEditorProps {
  rule: Rule;
  doc: ConfigDoc | null;
  topOrigin: string | null;
  /** Live tab id — needed to bind 'This tab' scope. */
  tabId?: number;
  caps: Record<RuleTarget, string>;
  onChange: (r: Rule) => void;
}

type Preset = 'text' | 'json' | 'form';

export function RuleEditor({ rule, doc, topOrigin, tabId, caps, onChange }: RuleEditorProps) {
  const set = <K extends keyof Rule>(k: K, v: Rule[K]) => onChange({ ...rule, [k]: v });
  const isHeader = rule.target.endsWith('-header');
  const [preset, setPreset] = useState<Preset>(
    rule.selector.kind === 'json-pointer' ? 'json' : rule.selector.kind === 'form-field' ? 'form' : 'text',
  );
  const [jsonSample, setJsonSample] = useState('');
  const [formSample, setFormSample] = useState('');
  const [sample, setSample] = useState(
    isHeader ? 'QA-Mode: 445' : '{"id":"445","reference":"445"}',
  );
  const [media, setMedia] = useState('application/json');
  const testMedia = isHeader ? null : rule.selector.kind === 'form-field'
    ? 'application/x-www-form-urlencoded' : rule.selector.kind === 'json-pointer' ? 'application/json' : media;
  const key = JSON.stringify([rule, testMedia, sample, topOrigin, tabId]);
  const [tested, setTested] = useState('');
  const [lastTest, setTestOut] = useState<{ text: string; count: number; skipped?: string } | null>(null);
  const testOut = tested === key ? lastTest : null;
  const [testing, setTesting] = useState(false);

  const problems = useMemo(() => ruleProblems(rule), [rule]);
  const leaves = useMemo(() => jsonLeaves(jsonSample), [jsonSample]);
  const fields = useMemo(() => formFields(formSample), [formSample]);
  const cap = caps[rule.target];

  const commitMedia = (raw: string) => {
    set(
      'mediaTypes',
      raw.trim() === ''
        ? 'all'
        : raw.split(',').map((s) => s.trim()).filter(Boolean),
    );
  };

  const choosePreset = (p: Preset) => {
    setPreset(p);
    if (p === 'text') set('selector', { kind: 'whole', value: '' });
    if (p === 'json') set('selector', { kind: 'json-pointer', value: rule.selector.kind === 'json-pointer' ? rule.selector.value : '' });
    if (p === 'form') set('selector', { kind: 'form-field', value: rule.selector.kind === 'form-field' ? rule.selector.value : '', allFields: true });
  };

  const commitOrigins = (raw: string) => {
    const origins = [...new Set(raw.split(',').map(part => part.trim()))];
    set('scope', { kind: 'sites', origins });
  };

  const runTest = async () => {
    setTested(key);
    setTesting(true);
    setTestOut(null);
    const meta = {
      destinationOrigin:
        (rule.scope.kind === 'sites' ? rule.scope.origins[0] : undefined) ||
        rule.destinationOrigin ||
        topOrigin ||
        'http://practice.local',
      method: 'POST',
      path: rule.path?.value ?? '/echo',
      mediaType: testMedia,
    };
    const r = await testRule(rule, sample, meta);
    setTesting(false);
    if (!r) {
      setTestOut({ text: sample, count: 0, skipped: 'test failed' });
      return;
    }
    const skipped = r.outcomes?.find((o) => o.outcome !== 'applied')?.reason;
    setTestOut({ text: r.text ?? sample, count: r.replacements ?? 0, ...(skipped ? { skipped } : {}) });
  };

  const check = testOut && !isHeader ? inspectBody(testMedia, sample, testOut.text) : null;
  const diff = testOut ? diffPair(sample, testOut.text) : null;

  return (
    <div>
      <div className="field">
        <label htmlFor="re-name">Rule name</label>
        <input
          id="re-name"
          maxLength={200}
          value={rule.name}
          onChange={(e) => set('name', e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="re-target">What to change</label>
        <select
          id="re-target"
          value={rule.target}
          onChange={(e) => set('target', e.target.value as RuleTarget)}
        >
          <optgroup label="Bodies">
            <option disabled={caps['request-body'] === 'unavailable'} value="request-body">{TARGET_LABELS['request-body']}</option>
            <option value="response-body">{TARGET_LABELS['response-body']}</option>
          </optgroup>
          <optgroup label="Headers">
            <option value="request-header">{TARGET_LABELS['request-header']}</option>
            <option value="response-header">{TARGET_LABELS['response-header']}</option>
          </optgroup>
        </select>
        {cap === 'unavailable' && (
          <p className="err-text small" role="alert">
            {TARGET_LABELS[rule.target]} is unavailable on this browser — this rule
            will stay inactive here.
          </p>
        )}
      </div>
      <div className="field">
        <label htmlFor="re-scope">Where it applies</label>
        <select
          id="re-scope"
          value={rule.scope.kind}
          onChange={(e) => set('scope', scopeFor(e.target.value as ScopeKind, rule, topOrigin, tabId))}
        >
          {SCOPE_KINDS.map((k) => (
            <option key={k} value={k}>
              {SCOPE_LABELS[k]}
            </option>
          ))}
        </select>
        {rule.scope.kind === 'all' && (
          <p className="muted small">
            Applies to permitted http(s) destinations in any eligible tab.
          </p>
        )}
        {rule.scope.kind === 'site' && (
          <input aria-label="Site origin" placeholder="https://example.com"
            value={rule.destinationOrigin} onChange={e => set('destinationOrigin', e.target.value)} />
        )}
        {rule.scope.kind === 'tab' && (
          <p className="muted small">
            Applies only to this tab, across any site, until the tab closes.
            The binding is session-only — rebind after a restart or import.
          </p>
        )}
        {rule.scope.kind === 'sites' && (
          <>
            <input
              className="mono"
              aria-label="Selected sites (comma-separated origins)"
              key={`sites-${rule.id}`}
              defaultValue={rule.scope.origins.join(', ')}
              placeholder="https://a.example, https://api.example"
              onChange={(e) => commitOrigins(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitOrigins((e.target as HTMLInputElement).value);
              }}
            />
            <p className="muted small">
              Comma-separated destination origins (scheme://host[:port]).
            </p>
          </>
        )}
      </div>
      {isHeader && (
        <div className="field">
          <label htmlFor="re-hname">Header field name</label>
          <input
            id="re-hname"
            value={rule.headerName ?? ''}
            placeholder="X-Demo"
            onChange={(e) => set('headerName', e.target.value)}
          />
          <p className="muted small">Find applies to the header's value, not its name.</p>
        </div>
      )}
      <div className="field">
        <label htmlFor="re-find">Find</label>
        <input
          id="re-find"
          className="mono"
          value={rule.find}
          onChange={(e) => set('find', e.target.value)}
          placeholder="445"
        />
      </div>
      <div className="field">
        <label htmlFor="re-replace">Replace with</label>
        <input
          id="re-replace"
          className="mono"
          value={rule.replace}
          onChange={(e) => set('replace', e.target.value)}
          placeholder="543"
        />
        {rule.replace === '' && rule.find !== '' && (
          <p className="warn-text small">
            A blank replacement removes the matched text entirely.
          </p>
        )}
      </div>
      <p className="muted small">{summarize(rule)}</p>

      {!isHeader && (
        <div className="field">
          <span className="label-like muted small" id="preset-label">Content type helper</span>
          <div className="row" role="group" aria-labelledby="preset-label">
            <button
              className={`small${preset === 'text' ? ' primary' : ''}`}
              onClick={() => choosePreset('text')}
            >
              Plain text
            </button>
            <button
              className={`small${preset === 'json' ? ' primary' : ''}`}
              onClick={() => choosePreset('json')}
            >
              Change a JSON field
            </button>
            <button
              className={`small${preset === 'form' ? ' primary' : ''}`}
              onClick={() => choosePreset('form')}
            >
              Change a form field
            </button>
          </div>
        </div>
      )}

      {preset === 'json' && !isHeader && (
        <div className="field">
          <label htmlFor="re-json-sample">Paste a synthetic JSON example</label>
          <textarea
            id="re-json-sample"
            rows={3}
            value={jsonSample}
            onChange={(e) => setJsonSample(e.target.value)}
            placeholder='{"id":"445","reference":"445"}'
          />
          {jsonSample !== '' && leaves.length === 0 && (
            <p className="err-text small">Not valid JSON — no fields found.</p>
          )}
          {leaves.length > 0 && (
            <select
              aria-label="Pick the JSON field"
              value={rule.selector.value}
              onChange={(e) => {
                const p = e.target.value;
                set('selector', { kind: 'json-pointer', value: p });
                const leaf = leaves.find((l) => l.pointer === p);
                if (leaf && rule.find === '') set('find', leaf.preview);
              }}
            >
              <option value="">— pick the field —</option>
              {leaves.map((l) => (
                <option key={l.pointer} value={l.pointer}>
                  {l.pointer} ({l.kind}: {l.preview})
                </option>
              ))}
            </select>
          )}
          {rule.selector.value !== '' && (
            <p className="muted small">Editing only the value at {rule.selector.value}.</p>
          )}
        </div>
      )}

      {preset === 'form' && !isHeader && (
        <div className="field">
          <label htmlFor="re-form-sample">Paste a synthetic form body</label>
          <textarea
            id="re-form-sample"
            rows={2}
            value={formSample}
            onChange={(e) => setFormSample(e.target.value)}
            placeholder="a=1&id=445&id=445"
          />
          {fields.length > 0 && (
            <select
              aria-label="Pick the form field"
              value={rule.selector.value}
              onChange={(e) =>
                set('selector', { kind: 'form-field', value: e.target.value, allFields: rule.selector.allFields !== false })
              }
            >
              <option value="">— pick the field —</option>
              {fields.map((f) => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
          )}
          {rule.selector.value !== '' && (
            <label className="row shrink small">
              <input
                type="checkbox"
                checked={rule.selector.allFields !== false}
                onChange={(e) =>
                  set('selector', { ...rule.selector, allFields: e.target.checked })
                }
              />
              Apply to all repeated "{rule.selector.value}" fields
            </label>
          )}
        </div>
      )}

      <details className="advanced">
        <summary>Advanced</summary>
        <div className="field">
          <span className="muted small">Methods</span>
          <div role="group" aria-label="Methods">
            <label className="row shrink small">
              <input
                type="checkbox"
                checked={rule.methods === 'all'}
                onChange={(e) => set('methods', e.target.checked ? 'all' : ['POST'])}
              />
              All supported methods
            </label>
            {rule.methods !== 'all' && (
              <div className="row" style={{ flexWrap: 'wrap' }}>
                {KNOWN_METHODS.map((m) => (
                  <label key={m} className="shrink small" style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={(rule.methods as string[]).includes(m)}
                      onChange={(e) => {
                        const cur = new Set(rule.methods as string[]);
                        if (e.target.checked) cur.add(m);
                        else cur.delete(m);
                        set('methods', [...cur]);
                      }}
                    />
                    {m}
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="row">
          <div className="field">
            <label htmlFor="re-path">Path</label>
            <input
              id="re-path"
              className="mono"
              value={rule.path?.value ?? ''}
              placeholder="/api"
              onChange={(e) =>
                set('path', e.target.value === '' ? null : { kind: rule.path?.kind ?? 'prefix', value: e.target.value })
              }
            />
          </div>
          <div className="field">
            <label htmlFor="re-pathkind">Match</label>
            <select
              id="re-pathkind"
              value={rule.path?.kind ?? 'prefix'}
              onChange={(e) =>
                set('path', rule.path ? { kind: e.target.value as 'exact' | 'prefix', value: rule.path.value } : null)
              }
              disabled={!rule.path}
            >
              <option value="prefix">prefix</option>
              <option value="exact">exact</option>
            </select>
          </div>
        </div>
        {!isHeader && (
          <div className="field">
            <label htmlFor="re-media">Content types (comma separated, or blank for all)</label>
            <input
              id="re-media"
              className="mono"
              // Uncontrolled: re-parsing on every keystroke would eat typed
              // commas. Committed on blur / Enter; key resets per rule.
              key={rule.id}
              defaultValue={rule.mediaTypes === 'all' ? '' : rule.mediaTypes.join(', ')}
              placeholder="application/json, text/*"
              onBlur={(e) => commitMedia(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitMedia((e.target as HTMLInputElement).value);
              }}
            />
          </div>
        )}
        <div className="field">
          <span className="muted small">Matching</span>
          <label className="row shrink small">
            <input
              type="checkbox"
              checked={!rule.caseSensitive}
              onChange={(e) => set('caseSensitive', !e.target.checked)}
            />
            Case-insensitive
          </label>
          <label className="row shrink small">
            <input
              type="checkbox"
              checked={rule.replaceAll}
              onChange={(e) => set('replaceAll', e.target.checked)}
            />
            Replace all occurrences
          </label>
          <label className="row shrink small">
            <input
              type="checkbox"
              checked={rule.mode === 'regex'}
              onChange={(e) => set('mode', e.target.checked ? 'regex' : 'literal')}
            />
            Regular expression (safe engine, $1–$9 supported)
          </label>
        </div>
        {doc && doc.groups.length > 0 && (
          <div className="field">
            <label htmlFor="re-group">Group</label>
            <select id="re-group" value={rule.group} onChange={(e) => set('group', e.target.value)}>
              <option value="">— none —</option>
              {doc.groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          </div>
        )}
      </details>

      {/* Local sample preview — same code path as live execution. */}
      <div className="field">
        <label htmlFor="re-sample">Local sample · Use fictional data only</label>
        {!isHeader && rule.selector.kind === 'whole' && <label>Sample content type
          <select value={media} onChange={e => setMedia(e.target.value)}>
            <option value="application/json">JSON</option>
            <option value="text/plain">Plain text</option>
            <option value="application/x-www-form-urlencoded">URL-encoded form</option>
          </select>
        </label>}
        <textarea
          id="re-sample"
          rows={3}
          value={sample}
          onChange={(e) => setSample(e.target.value)}
        />
        <div className="row" style={{ marginTop: 4 }}>
          <button className="small" onClick={runTest} disabled={testing || problems.length > 0}>
            {testing ? 'Testing…' : 'Test this rule'}
          </button>
          {testOut && (
            <span className="chip">{testOut.count} replacement{testOut.count === 1 ? '' : 's'}</span>
          )}
        </div>
        {testOut?.skipped && <p className="warn-text small">No edit · {reasonCode(testOut.skipped) === 'other' ? 'test failed' : reasonCode(testOut.skipped)}</p>}
        {check && <p className="small" role="status">{check.format.toUpperCase()} · {check.validation} · UTF-8 · {check.result}</p>}
        {testOut?.skipped && reasonCode(testOut.skipped) === 'invalid-json-result' &&
          <p className="warn-text small">The proposed edit broke JSON. After shows the unchanged input.</p>}
        {testOut && testOut.count > 1 && <p className="warn-text small">Multiple matches. Review every changed field.</p>}
        {diff && <><strong className="small">Before</strong>
          <div className="sample-box">{diff.beforeSegs.map((s,i) =>
            <span key={i} className={s.kind === 'del' ? 'del' : ''}>{s.t}</span>)}</div>
          <strong className="small">After</strong></>}
        {diff && testOut && (
          <div className="sample-box" aria-live="polite">
            {diff.afterSegs.map((s, i) =>
              s.kind === 'add' ? <mark key={i}>{s.t}</mark> : <span key={i}>{s.t}</span>,
            )}
          </div>
        )}
      </div>

      {problems.length > 0 && (
        <div className="banner err" role="alert">
          {problems.map((p) => (
            <div key={p}>{p}</div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Build the scope object for a newly chosen scope kind. */
function scopeFor(
  kind: ScopeKind,
  rule: Rule,
  topOrigin: string | null,
  tabId?: number,
): RuleScope {
  switch (kind) {
    case 'all':
      return { kind: 'all', origins: [] };
    case 'sites': {
      const origins =
        rule.scope.kind === 'sites' && rule.scope.origins.length > 0
          ? rule.scope.origins
          : [rule.destinationOrigin, topOrigin].filter(
              (o): o is string => o !== null && o !== '' && originOf(o) === o,
            );
      return { kind: 'sites', origins: [...new Set(origins)] };
    }
    case 'tab': {
      const s: RuleScope = { kind: 'tab', origins: [] };
      if (tabId !== undefined) s.tabId = tabId;
      else if (rule.scope.tabId !== undefined) s.tabId = rule.scope.tabId;
      return s;
    }
    default:
      return { kind: 'site', origins: [] };
  }
}
