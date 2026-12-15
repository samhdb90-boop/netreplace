/**
 * Pure-JS XML well-formedness checker for validating bodies before/after
 * replacement. No DOM required (service-worker safe). DOCTYPE is rejected
 * outright — no entity declarations, external DTDs or parameter entities
 * are ever resolved, so the check is XXE-safe by construction.
 */

export interface XmlCheck {
  ok: boolean;
  error?: string;
}

const NAME_START = /[A-Za-z_:-￿]/;
const NAME_CHAR = /[A-Za-z0-9_.:–-￿]/;

function isNameStart(c: string | undefined): boolean {
  return c !== undefined && NAME_START.test(c);
}
function isNameChar(c: string | undefined): boolean {
  return c !== undefined && NAME_CHAR.test(c);
}

export function checkXml(src: string): XmlCheck {
  let pos = 0;
  const fail = (msg: string): XmlCheck => ({ ok: false, error: `${msg} at ${pos}` });
  const n = src.length;

  // Skip a leading UTF-8 BOM already decoded to U+FEFF.
  if (src.charCodeAt(0) === 0xfeff) pos = 1;

  const stack: string[] = [];
  let sawRoot = false;
  let closedRoot = false;

  const readName = (): string | null => {
    if (!isNameStart(src[pos])) return null;
    const s = pos;
    while (pos < n && isNameChar(src[pos])) pos++;
    return src.slice(s, pos);
  };

  while (pos < n) {
    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos + 4);
      if (end < 0) return fail('unterminated comment');
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', pos)) {
      const end = src.indexOf(']]>', pos + 9);
      if (end < 0) return fail('unterminated CDATA');
      if (closedRoot) return fail('content after root element');
      if (!sawRoot) return fail('content before root element');
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<?', pos)) {
      const end = src.indexOf('?>', pos + 2);
      if (end < 0) return fail('unterminated processing instruction');
      pos = end + 2;
      continue;
    }
    if (src.startsWith('<!', pos)) {
      // DOCTYPE or other markup declarations — rejected (XXE-safe).
      return fail('DOCTYPE/markup declarations are not supported');
    }
    if (src.startsWith('</', pos)) {
      pos += 2;
      const name = readName();
      if (name === null) return fail('malformed end tag');
      while (pos < n && /[ \t\r\n]/.test(src[pos]!)) pos++;
      if (src[pos] !== '>') return fail('malformed end tag');
      pos++;
      const open = stack.pop();
      if (open === undefined || open !== name)
        return fail(`mismatched end tag </${name}>`);
      if (stack.length === 0) closedRoot = true;
      continue;
    }
    if (src[pos] === '<') {
      pos++;
      const name = readName();
      if (name === null) return fail('malformed start tag');
      if (closedRoot) return fail('multiple root elements');
      // attributes
      const seen = new Set<string>();
      let selfClose = false;
      for (;;) {
        while (pos < n && /[ \t\r\n]/.test(src[pos]!)) pos++;
        if (src[pos] === '>') {
          pos++;
          break;
        }
        if (src.startsWith('/>', pos)) {
          pos += 2;
          selfClose = true;
          break;
        }
        const an = readName();
        if (an === null) return fail('malformed attribute');
        if (seen.has(an)) return fail(`duplicate attribute ${an}`);
        seen.add(an);
        while (pos < n && /[ \t\r\n]/.test(src[pos]!)) pos++;
        if (src[pos] !== '=') return fail('expected attribute =');
        pos++;
        while (pos < n && /[ \t\r\n]/.test(src[pos]!)) pos++;
        const q = src[pos];
        if (q !== '"' && q !== "'") return fail('unquoted attribute value');
        pos++;
        const end = src.indexOf(q, pos);
        if (end < 0) return fail('unterminated attribute value');
        const val = src.slice(pos, end);
        if (val.includes('<')) return fail("'<' in attribute value");
        const er = checkEntities(val);
        if (er) return fail(er);
        pos = end + 1;
      }
      if (!selfClose) stack.push(name);
      sawRoot = true;
      if (stack.length === 0) closedRoot = true;
      continue;
    }
    // text run
    const lt = src.indexOf('<', pos);
    const text = src.slice(pos, lt < 0 ? n : lt);
    if (text.includes(']]>')) return fail(`']]>' in character data`);
    const er = checkEntities(text);
    if (er) return fail(er);
    if (!sawRoot || closedRoot) {
      if (text.trim() !== '') return fail('text outside root element');
    }
    pos = lt < 0 ? n : lt;
  }

  if (stack.length) return fail(`unclosed element <${stack[stack.length - 1]}>`);
  if (!sawRoot) return fail('no root element');
  return { ok: true };
}

function checkEntities(s: string): string | null {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '&') continue;
    const semi = s.indexOf(';', i);
    if (semi < 0 || semi - i > 12) return 'malformed entity reference';
    const ent = s.slice(i + 1, semi);
    if (
      !['amp', 'lt', 'gt', 'quot', 'apos'].includes(ent) &&
      !/^#\d+$/.test(ent) &&
      !/^#x[0-9a-fA-F]+$/.test(ent)
    ) {
      return `unknown entity &${ent};`;
    }
    i = semi;
  }
  return null;
}
