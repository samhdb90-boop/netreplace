import { describe, expect, it } from 'vitest';
import {
  bodyBytesStage,
  runBodyStage,
  runHeaderStage,
  validateRule,
  type EngineLimits,
} from '../../src/shared/engine/transform';
import {
  mediaEssence,
  pathMatches,
  headerNameEditable,
  methodMatches,
  mediaListMatches,
} from '../../src/shared/engine/filters';
import { editFormFields, parseForm } from '../../src/shared/engine/form';
import { checkXml } from '../../src/shared/engine/xml';
import { isValidPointer, scanJson } from '../../src/shared/engine/jsonp';
import type { ConfigSnapshot, Rule, StageMeta } from '../../src/shared/types';
import { defaultDoc, makeSnapshot, newId } from '../../src/shared/schema';

const LIMITS: EngineLimits = { maxEditsPerStage: 100, matchBudgetMs: 500 };

function rule(partial: Partial<Rule> = {}): Rule {
  return {
    id: partial.id ?? newId('r_'),
    name: partial.name ?? 't',
    enabled: true,
    group: '',
    target: 'request-body',
    scope: { kind: 'site', origins: [] },
    destinationOrigin: 'http://a.test',
    path: null,
    methods: 'all',
    mediaTypes: 'all',
    headerName: null,
    selector: { kind: 'whole', value: '' },
    find: '445',
    replace: '543',
    mode: 'literal',
    caseSensitive: true,
    replaceAll: true,
    ...partial,
  };
}

function snap(rules: Rule[]): ConfigSnapshot {
  const doc = defaultDoc();
  for (const r of rules) {
    doc.rules[r.id] = r;
    doc.profiles[0]!.ruleIds.push(r.id);
  }
  return makeSnapshot(doc);
}

const META: StageMeta = {
  tabId: 1,
  topOrigin: 'http://a.test',
  destinationOrigin: 'http://a.test',
  method: 'POST',
  path: '/echo',
  mediaType: 'application/json',
  direction: 'request',
  declaredLength: null,
  contentEncoding: null,
  status: null,
};

const enc = (s: string) => new TextEncoder().encode(s);

describe('filters', () => {
  it('mediaEssence strips params/case', () => {
    expect(mediaEssence('Application/JSON; charset=utf-8')).toBe('application/json');
    expect(mediaEssence('text/plain')).toBe('text/plain');
    expect(mediaEssence(null)).toBeNull();
    expect(mediaEssence('')).toBeNull();
  });
  it('path prefix respects segment boundary', () => {
    const r = rule({ path: { kind: 'prefix', value: '/api' } });
    expect(pathMatches(r, '/api')).toBe(true);
    expect(pathMatches(r, '/api/items')).toBe(true);
    expect(pathMatches(r, '/apix')).toBe(false);
    expect(pathMatches(rule({ path: { kind: 'exact', value: '/api' } }), '/api/x')).toBe(false);
  });
  it('methods all vs list; missing filtered field fails', () => {
    expect(methodMatches('all', 'get')).toBe(true);
    expect(methodMatches(['POST'], 'POST')).toBe(true);
    expect(methodMatches(['POST'], 'GET')).toBe(false);
    expect(mediaListMatches(['application/json'], null)).toBe(false);
    expect(mediaListMatches('all', null)).toBe(true);
    expect(mediaListMatches(['text/*'], 'text/plain')).toBe(true);
    expect(mediaListMatches(['*+json'], 'application/hal+json')).toBe(true);
  });
  it('header allowlist', () => {
    expect(headerNameEditable('X-Demo').ok).toBe(true);
    expect(headerNameEditable('X-QA-Mode').ok).toBe(true);
    expect(headerNameEditable('Cookie').ok).toBe(false);
    expect(headerNameEditable('X-Forwarded-For').ok).toBe(false);
    expect(headerNameEditable('bad name').ok).toBe(false);
  });
});

describe('rule scopes', () => {
  const apiMeta = { ...META, destinationOrigin: 'http://api.test' };

  it('This site matches only the recorded destination origin', () => {
    const s = snap([rule()]);
    expect(runBodyStage(s, META, 'x445x', LIMITS).text).toBe('x543x');
    const r2 = runBodyStage(s, apiMeta, 'x445x', LIMITS);
    expect(r2.text).toBe('x445x'); // other origin untouched
  });

  it('All sites matches any destination', () => {
    const s = snap([rule({ scope: { kind: 'all', origins: [] } })]);
    expect(runBodyStage(s, apiMeta, 'x445x', LIMITS).text).toBe('x543x');
  });

  it('Selected sites matches only origins in the set', () => {
    const s = snap([
      rule({ scope: { kind: 'sites', origins: ['http://api.test'] } }),
    ]);
    expect(runBodyStage(s, apiMeta, 'x445x', LIMITS).text).toBe('x543x');
    expect(runBodyStage(s, META, 'x445x', LIMITS).text).toBe('x445x');
  });

  it('This tab matches only the bound tab', () => {
    const s = snap([
      rule({ scope: { kind: 'tab', origins: [], tabId: 7 } }),
    ]);
    expect(runBodyStage(s, { ...META, tabId: 7 }, 'x445x', LIMITS).text).toBe('x543x');
    expect(runBodyStage(s, { ...META, tabId: 8 }, 'x445x', LIMITS).text).toBe('x445x');
    // Unbound tab scope never matches (stale bindings are stripped on load).
    const s2 = snap([rule({ scope: { kind: 'tab', origins: [] } })]);
    expect(runBodyStage(s2, META, 'x445x', LIMITS).text).toBe('x445x');
  });
});

describe('runBodyStage — ordering & commits', () => {
  it('the acceptance case: 445→543 twice in one JSON body', () => {
    const s = snap([rule()]);
    const r = runBodyStage(s, META, '{"id":"445","reference":"445"}', LIMITS);
    expect(r.text).toBe('{"id":"543","reference":"543"}');
    expect(r.replacements).toBe(2);
    expect(r.outcomes[0]!.outcome).toBe('applied');
  });

  it('request-body rules never touch responses (and vice versa)', () => {
    const s = snap([rule({ target: 'request-body' }), rule({ target: 'response-body', replace: '999' })]);
    const resp = runBodyStage(s, { ...META, direction: 'response' }, 'server says 445 for you', LIMITS);
    expect(resp.text).toBe('server says 999 for you'); // request-body rule must not run
    const req = runBodyStage(s, META, 'x445x', LIMITS);
    expect(req.text).toBe('x543x'); // response-body rule must not run
  });

  it('literal CI matching keeps correct offsets after variable-length folds', () => {
    // İ (U+0130) lowercases to 2 code units — indexOf on a fully lowercased
    // haystack would shift every later offset by one.
    const s = snap([rule({ find: 'abc', replace: 'X', caseSensitive: false })]);
    const r = runBodyStage(s, META, 'İzabc', LIMITS);
    expect(r.text).toBe('İzX');
    const r2 = runBodyStage(snap([rule({ find: 'ŉABC', replace: 'X', caseSensitive: false })]), META, 'xŉabc', LIMITS);
    expect(r2.text).toBe('xX');
  });

  it('form-field selector is atomic: mid-rule budget failure commits nothing', () => {
    const form = 'f=x&f=x&f=x';
    const s = snap([
      rule({ selector: { kind: 'form-field', value: 'f' }, find: 'x', replace: 'Y' }),
    ]);
    const meta = { ...META, mediaType: 'application/x-www-form-urlencoded' };
    const r = runBodyStage(s, meta, form, { ...LIMITS, maxEditsPerStage: 2 });
    expect(r.text).toBe(form); // rollback — not 'f=Y&f=Y&f=x'
    expect(r.outcomes[0]!.outcome).toBe('failed');
    expect(r.outcomes[0]!.reason).toBe('edit-limit');
  });

  it('rules run in order, each sees previous output', () => {
    const s = snap([rule({ find: 'a', replace: 'b' }), rule({ find: 'b', replace: 'c' })]);
    const r = runBodyStage(s, META, 'aaa', LIMITS);
    expect(r.text).toBe('ccc'); // r2 sees r1's output — single pass, no loop
    expect(r.replacements).toBe(6);
  });

  it('replaceAll=false edits the first occurrence only', () => {
    const s = snap([rule({ replaceAll: false })]);
    const r = runBodyStage(s, META, '445-445', LIMITS);
    expect(r.text).toBe('543-445');
  });

  it('case sensitivity honored', () => {
    const s = snap([rule({ caseSensitive: false })]);
    const r = runBodyStage(s, META, 'ABC445 abc445', LIMITS);
    expect(r.text).toBe('ABC543 abc543');
  });

  it('literal mode: $ and \\ are literal', () => {
    const s = snap([rule({ find: 'a', replace: '$1\\n' })]);
    const r = runBodyStage(s, META, 'xax', LIMITS);
    expect(r.text).toBe('x$1\\nx');
  });

  it('regex mode: captures expand $1..$9, $$', () => {
    const s = snap([rule({ mode: 'regex', find: '(a)(b)', replace: '$2$1-$$' })]);
    const r = runBodyStage(s, META, 'zabz', LIMITS);
    expect(r.text).toBe('zba-$z');
  });

  it('regex: missing group fails the rule without committing', () => {
    const s = snap([rule({ mode: 'regex', find: 'a(b)', replace: '$3x' })]);
    const r = runBodyStage(s, META, 'xabx', LIMITS);
    expect(r.text).toBe('xabx');
    expect(r.replacements).toBe(0);
    expect(r.outcomes[0]!.outcome).toBe('failed');
  });

  it('edit budget caps committed edits', () => {
    const s = snap([rule({ find: 'a', replace: 'bb' })]);
    const r = runBodyStage(s, META, 'a'.repeat(50), { ...LIMITS, maxEditsPerStage: 10 });
    // 50 planned edits > 10 remaining → whole rule fails, nothing committed
    expect(r.replacements).toBe(0);
    expect(r.outcomes[0]!.reason).toBe('edit-limit');
  });

  it('skips non-applicable rules but reports why', () => {
    const s = snap([rule({ destinationOrigin: 'http://other.test' })]);
    const r = runBodyStage(s, META, '445', LIMITS);
    expect(r.outcomes[0]!.outcome).toBe('skipped');
    expect(r.outcomes[0]!.reason).toBe('wrong-origin');
  });
});

describe('selectors', () => {
  it('json-pointer: /id edit leaves /reference untouched when values equal', () => {
    const s = snap([
      rule({
        selector: { kind: 'json-pointer', value: '/id' },
        find: '445',
        replace: '543',
      }),
    ]);
    const r = runBodyStage(s, META, '{"id":"445","reference":"445"}', LIMITS);
    expect(r.text).toBe('{"id":"543","reference":"445"}');
    expect(r.replacements).toBe(1);
  });

  it('json-pointer: escapes outside the edit are preserved byte-for-byte', () => {
    const body = '{"esc":"a\\nb","id":"445"}';
    const s = snap([
      rule({ selector: { kind: 'json-pointer', value: '/id' } }),
    ]);
    const r = runBodyStage(s, META, body, LIMITS);
    expect(r.text).toBe('{"esc":"a\\nb","id":"543"}');
  });

  it('json-pointer: number requires whole-value + same-type replacement', () => {
    const s = snap([
      rule({ selector: { kind: 'json-pointer', value: '/id' }, find: '44', replace: '55' }),
    ]);
    const r = runBodyStage(s, META, '{"id":445}', LIMITS);
    expect(r.replacements).toBe(0); // 44 doesn't cover the whole scalar
    const s2 = snap([
      rule({ selector: { kind: 'json-pointer', value: '/id' }, find: '445', replace: '"x"' }),
    ]);
    const r2 = runBodyStage(s2, META, '{"id":445}', LIMITS);
    expect(r2.replacements).toBe(0); // wrong-type replacement rejected
    const s3 = snap([
      rule({ selector: { kind: 'json-pointer', value: '/id' }, find: '445', replace: '543' }),
    ]);
    expect(runBodyStage(s3, META, '{"id":445}', LIMITS).text).toBe('{"id":543}');
  });

  it('json-pointer: missing field + ambiguous dup keys + wrong media', () => {
    const missing = snap([rule({ selector: { kind: 'json-pointer', value: '/nope' } })]);
    expect(runBodyStage(missing, META, '{"id":445}', LIMITS).outcomes[0]!.reason).toBe('field-missing');
    const dup = snap([rule({ selector: { kind: 'json-pointer', value: '/id' } })]);
    const dr = runBodyStage(dup, META, '{"id":"1","id":"445"}', LIMITS);
    expect(dr.outcomes[0]!.reason).toBe('ambiguous-duplicate-key');
    const wrongMedia = snap([rule({ selector: { kind: 'json-pointer', value: '/id' } })]);
    const wr = runBodyStage(wrongMedia, { ...META, mediaType: 'text/plain' }, 'id=445', LIMITS);
    expect(wr.outcomes[0]!.reason).toBe('wrong-media-type');
  });

  it('form-field: decoded name match, first/all control, preserves order', () => {
    const form = 'a=1&id=445&id=445&z=%3D%26';
    const all = snap([
      rule({ selector: { kind: 'form-field', value: 'id', allFields: true }, find: '445', replace: '543' }),
    ]);
    const r = runBodyStage(all, { ...META, mediaType: 'application/x-www-form-urlencoded' }, form, LIMITS);
    expect(r.text).toBe('a=1&id=543&id=543&z=%3D%26');
    const first = snap([
      rule({ selector: { kind: 'form-field', value: 'id', allFields: false }, find: '445', replace: '543' }),
    ]);
    const r2 = runBodyStage(first, { ...META, mediaType: 'application/x-www-form-urlencoded' }, form, LIMITS);
    expect(r2.text).toBe('a=1&id=543&id=445&z=%3D%26');
  });
});

describe('bodyBytesStage — eligibility & byte safety', () => {
  const settings = { maxBodyBytes: 1024 * 1024 };
  it('compressed body skipped', () => {
    const s = snap([rule()]);
    const r = bodyBytesStage(s, { ...META, contentEncoding: 'gzip' }, enc('445'), settings);
    expect(r.changed).toBe(false);
    expect(r.reason).toBe('compressed-body');
  });
  it('unsupported media skipped', () => {
    const s = snap([rule()]);
    const r = bodyBytesStage(s, { ...META, mediaType: 'image/png' }, enc('445'), settings);
    expect(r.reason).toBe('unsupported-media');
  });
  it('oversize skipped; invalid utf8 skipped', () => {
    const s = snap([rule()]);
    const big = bodyBytesStage(s, META, new Uint8Array(2 * 1024 * 1024), settings);
    expect(big.reason).toBe('over-size-limit');
    const badUtf = bodyBytesStage(s, META, new Uint8Array([0xff, 0xfe, 0xfd]), settings);
    expect(badUtf.reason).toBe('decode-failed');
  });
  it('bodyless statuses & HEAD skipped', () => {
    const s = snap([rule()]);
    expect(bodyBytesStage(s, { ...META, status: 204, direction: 'response' }, enc('x'), settings).reason).toBe('bodyless-status');
    expect(bodyBytesStage(s, { ...META, method: 'HEAD' }, enc('x'), settings).reason).toBe('head-method');
  });
  it('non-ASCII round-trips', () => {
    const s = snap([rule({ find: '445', replace: '543' })]);
    const r = bodyBytesStage(s, META, enc('Grüße 445 — 😀'), settings);
    expect(r.changed).toBe(true);
    expect(new TextDecoder().decode(r.body!)).toBe('Grüße 543 — 😀');
  });
  it('invalid JSON output rolls the rule back', () => {
    // replaces the closing brace → invalid JSON → rule fails
    const s = snap([rule({ find: '}', replace: '' })]);
    const r = runBodyStage(s, META, '{"a":1}', LIMITS);
    expect(r.replacements).toBe(0);
    expect(r.text).toBe('{"a":1}');
    expect(r.outcomes[0]!.reason).toContain('invalid-json-result');
  });
});

describe('runHeaderStage', () => {
  const headerMeta: StageMeta = { ...META, mediaType: null };
  it('edits the named header value only', () => {
    const s = snap([
      rule({ target: 'request-header', headerName: 'X-Demo', find: 'off', replace: 'on' }),
    ]);
    const r = runHeaderStage(s, headerMeta, 'x-demo', 'mode off', LIMITS);
    expect(r.value).toBe('mode on');
    expect(r.replacements).toBe(1);
    const other = runHeaderStage(s, headerMeta, 'X-Other', 'mode off', LIMITS);
    expect(other.value).toBe('mode off');
  });
  it('header names match case-insensitively', () => {
    const s = snap([
      rule({ target: 'request-header', headerName: 'x-demo', find: 'a', replace: 'b' }),
    ]);
    expect(runHeaderStage(s, headerMeta, 'X-DEMO', 'a', LIMITS).value).toBe('b');
  });
});

describe('form codec & xml checker', () => {
  it('parseForm decodes + and %HH; rejects malformed escapes', () => {
    const f = parseForm('a=b+c&d=%4a');
    expect(f[0]).toMatchObject({ name: 'a', value: 'b c' });
    expect(f[1]!.value).toBe('J');
    expect(() => parseForm('a=%ZZ')).toThrow();
  });
  it('editFormFields keeps untouched fields byte-identical', () => {
    const r = editFormFields('x=%2b&y=1', 'x', true, (v) => v + '!');
    expect(r.text).toBe('x=%2B!&y=1');
  });
  it('checkXml accepts valid, rejects broken & DOCTYPE', () => {
    expect(checkXml('<root><a x="1">t</a></root>').ok).toBe(true);
    expect(checkXml('<root><a>t</root>').ok).toBe(false);
    expect(checkXml('<!DOCTYPE x><root/>').ok).toBe(false);
    expect(checkXml('<root>&custom;</root>').ok).toBe(false);
    expect(checkXml('not xml').ok).toBe(false);
  });
  it('isValidPointer & scanJson basics', () => {
    expect(isValidPointer('/id')).toBe(true);
    expect(isValidPointer('id')).toBe(false);
    expect(isValidPointer('/~2')).toBe(false);
    const s = scanJson('{"a":{"b/c":1}}');
    expect(s.ok).toBe(true);
    expect(s.nodes.get('/a/b~1c')!.raw).toBe('1');
  });
});

describe('validateRule', () => {
  it('rejects blank find, bad origin, bad pointer', () => {
    expect(validateRule(rule({ find: '' }))).toContain('Find must not be empty');
    expect(validateRule(rule({ destinationOrigin: 'notaurl' })).length).toBeGreaterThan(0);
    expect(validateRule(rule({ destinationOrigin: 'http://a.test/path' })).length).toBeGreaterThan(0);
    expect(validateRule(rule({ selector: { kind: 'json-pointer', value: 'nope' } })).length).toBeGreaterThan(0);
    expect(validateRule(rule())).toEqual([]);
  });
});
