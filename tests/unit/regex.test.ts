import { describe, expect, it } from 'vitest';
import {
  BudgetExhausted,
  RegexError,
  SafeRegex,
  expandReplacement,
  makeBudget,
} from '../../src/shared/engine/regex';

const B = () => makeBudget(500, 10_000);
const m = (re: SafeRegex, s: string) => re.exec(s, 0, B());
const all = (re: SafeRegex, s: string) => [...re.matches(s, B())];

describe('SafeRegex literals & classes', () => {
  it('matches a literal', () => {
    const re = SafeRegex.compile('abc');
    const r = m(re, 'xxabcxx')!;
    expect(r.index).toBe(2);
    expect(r.text).toBe('abc');
  });

  it('finds leftmost match', () => {
    const r = m(SafeRegex.compile('a+'), 'baaac')!;
    expect(r.index).toBe(1);
    expect(r.text).toBe('aaa');
  });

  it('supports char classes, ranges and negation', () => {
    expect(m(SafeRegex.compile('[a-c]+'), 'xxbcdye')!.text).toBe('bc');
    expect(m(SafeRegex.compile('[^a-c]+'), 'bcdye')!.index).toBe(2);
    expect(m(SafeRegex.compile('[]a]+'), ']a]b')!.text).toBe(']a]');
  });

  it('shorthands \\d \\w \\s and in-class forms', () => {
    expect(m(SafeRegex.compile('\\d+'), 'ab123')!.text).toBe('123');
    expect(m(SafeRegex.compile('[\\dA-F]+'), 'x1Fz')!.text).toBe('1F');
    expect(m(SafeRegex.compile('\\w+'), ' -_ab9 ')!.text).toBe('_ab9');
    expect(m(SafeRegex.compile('\\s'), 'a\tb')!.text).toBe('\t');
  });

  it('dot does not match newline; anchors work', () => {
    expect(m(SafeRegex.compile('a.b'), 'a\nb')).toBeNull();
    expect(m(SafeRegex.compile('a.b'), 'axb')!.text).toBe('axb');
    expect(m(SafeRegex.compile('^ab'), 'xab')).toBeNull();
    expect(m(SafeRegex.compile('ab$'), 'abx')).toBeNull();
    expect(m(SafeRegex.compile('\\bfoo\\b'), 'a foobar')).toBeNull();
    expect(m(SafeRegex.compile('\\bfoo\\b'), 'a foo!')!.text).toBe('foo');
  });

  it('multiline anchors', () => {
    const re = SafeRegex.compile('^b', { multiline: true });
    expect(m(re, 'a\nb')!.index).toBe(2);
  });
});

describe('SafeRegex groups, alternation, quantifiers', () => {
  it('captures numbered groups', () => {
    const r = m(SafeRegex.compile('(a)(b*)'), 'xabbx')!;
    expect(r.groups[1]).toBe('a');
    expect(r.groups[2]).toBe('bb');
  });

  it('non-capturing groups do not consume slots', () => {
    const r = m(SafeRegex.compile('(?:a)(b)'), 'ab')!;
    expect(r.groups[1]).toBe('b');
    expect(r.groups.length).toBe(2);
  });

  it('alternation prefers earlier branch', () => {
    expect(m(SafeRegex.compile('a|ab'), 'ab')!.text).toBe('a');
    expect(m(SafeRegex.compile('ab|a'), 'ab')!.text).toBe('ab');
  });

  it('greedy vs lazy quantifiers', () => {
    expect(m(SafeRegex.compile('a+'), 'aaa')!.text).toBe('aaa');
    expect(m(SafeRegex.compile('a+?'), 'aaa')!.text).toBe('a');
    expect(m(SafeRegex.compile('a*?b'), 'aaab')!.text).toBe('aaab');
    expect(m(SafeRegex.compile('<.+>'), '<a><b>')!.text).toBe('<a><b>');
    expect(m(SafeRegex.compile('<.+?>'), '<a><b>')!.text).toBe('<a>');
  });

  it('bounded repeats', () => {
    expect(m(SafeRegex.compile('a{3}'), 'aaaa')!.text).toBe('aaa');
    expect(m(SafeRegex.compile('a{2,4}'), 'aaaaa')!.text).toBe('aaaa');
    expect(m(SafeRegex.compile('a{2,}'), 'aaaaa')!.text).toBe('aaaaa');
    expect(() => SafeRegex.compile('a{65}')).toThrow(RegexError);
  });

  it('optional group', () => {
    const r = m(SafeRegex.compile('(colou?r)'), 'color')!;
    expect(r.groups[1]).toBe('color');
  });

  it('group capture inside repetition reports last iteration', () => {
    const r = m(SafeRegex.compile('(ab)+'), 'ababab')!;
    expect(r.text).toBe('ababab');
    expect(r.groups[1]).toBe('ab');
  });
});

describe('SafeRegex escapes and rejection', () => {
  it('escape sequences', () => {
    expect(m(SafeRegex.compile('a\\nB'), 'a\nB')!.text).toBe('a\nB');
    expect(m(SafeRegex.compile('\\x41'), 'A')!.text).toBe('A');
    expect(m(SafeRegex.compile('\\u00e9'), 'é')!.text).toBe('é');
    expect(m(SafeRegex.compile('\\u{1f600}'), '😀')!.text).toBe('😀');
    expect(m(SafeRegex.compile('\\$5'), '$5')!.text).toBe('$5');
  });

  it('rejects unsupported constructs', () => {
    for (const p of [
      'a(?=b)',
      'a(?!b)',
      '(?<=a)b',
      '(?<!a)b',
      '(?<n>a)',
      '(?>a)',
      'a\\1',
      '\\p{L}',
      '\\k<n>',
      'a{3,2}',
      '(a)\\1',
    ]) {
      expect(() => SafeRegex.compile(p), p).toThrow(RegexError);
    }
  });

  it('rejects empty-matching patterns', () => {
    for (const p of ['a*', 'a?', '(a|)', '(?:x)?b?']) {
      expect(() => SafeRegex.compile(p), p).toThrow(RegexError);
    }
  });

  it('rejects overlength patterns', () => {
    expect(() => SafeRegex.compile('a'.repeat(1030))).toThrow(RegexError);
  });
});

describe('case sensitivity', () => {
  it('case-sensitive by default', () => {
    expect(m(SafeRegex.compile('abc'), 'ABC')).toBeNull();
  });
  it('case-insensitive when asked', () => {
    expect(m(SafeRegex.compile('abc', { caseSensitive: false }), 'xABC')!.text).toBe('ABC');
    expect(m(SafeRegex.compile('[a-f]+', { caseSensitive: false }), 'gABFZ')!.text).toBe('ABF');
  });
});

describe('matches iteration and budget', () => {
  it('iterates all non-overlapping matches', () => {
    const rs = all(SafeRegex.compile('\\d+'), 'a1b22c333');
    expect(rs.map((r) => r.text)).toEqual(['1', '22', '333']);
  });

  it('budget exhaustion throws', () => {
    const re = SafeRegex.compile('(a|b|ab)+x');
    const evil = 'ab'.repeat(4000);
    expect(() => re.exec(evil, 0, { steps: 5000, until: Date.now() + 60_000 })).toThrow(
      BudgetExhausted,
    );
  });
});

describe('expandReplacement', () => {
  it('expands $1-$9 and $$', () => {
    const re = SafeRegex.compile('(a)(b)');
    const mt = m(re, 'ab')!;
    expect(expandReplacement('$2$1', mt)).toBe('ba');
    expect(expandReplacement('$$$1', mt)).toBe('$a');
    expect(expandReplacement('$x-$1', mt)).toBe('$x-a');
  });
  it('missing group is an error', () => {
    const mt = m(SafeRegex.compile('a'), 'a')!;
    expect(() => expandReplacement('$2', mt)).toThrow(RegexError);
  });
});
