/**
 * Lossless JSON scanner producing an RFC 6901 pointer → span map.
 * Records exact source offsets so a selected value can be edited in place
 * while every other byte (escapes, whitespace, big integers, formatting)
 * is preserved verbatim.
 */

export type JsonKind = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array';

export interface JsonNode {
  pointer: string;
  kind: JsonKind;
  /** Absolute offsets of the whole value token (including quotes for strings). */
  start: number;
  end: number;
  /** For strings only: decoded value (JSON semantics). */
  decoded?: string;
  /** For scalars: raw token text. */
  raw?: string;
}

export interface JsonScan {
  ok: boolean;
  error?: string;
  nodes: Map<string, JsonNode>;
  /** Object pointers containing a duplicate key — ambiguous for editing. */
  ambiguous: Set<string>;
}

const esc = (seg: string) => seg.replace(/~/g, '~0').replace(/\//g, '~1');

export function unescapePointerSegment(seg: string): string {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

class Scanner {
  pos = 0;
  nodes = new Map<string, JsonNode>();
  ambiguous = new Set<string>();

  constructor(public src: string) {}

  err(msg: string): never {
    throw new JsonScanError(`${msg} at offset ${this.pos}`);
  }

  ws(): void {
    while (this.pos < this.src.length) {
      const c = this.src[this.pos]!;
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') this.pos++;
      else break;
    }
  }

  peek(): string | undefined {
    return this.src[this.pos];
  }

  value(pointer: string): void {
    this.ws();
    const start = this.pos;
    const c = this.peek();
    if (c === undefined) this.err('unexpected end of JSON');
    if (c === '{') this.object(pointer, start);
    else if (c === '[') this.array(pointer, start);
    else if (c === '"') this.string(pointer, start);
    else if (c === 't' || c === 'f' || c === 'n') this.literal(pointer, start);
    else this.number(pointer, start);
  }

  object(pointer: string, start: number): void {
    this.pos++; // {
    const seen = new Set<string>();
    let dup = false;
    this.ws();
    if (this.peek() === '}') {
      this.pos++;
      this.nodes.set(pointer, { pointer, kind: 'object', start, end: this.pos });
      return;
    }
    for (;;) {
      this.ws();
      if (this.peek() !== '"') this.err('expected object key');
      const keyTok = this.stringToken();
      const key = keyTok.decoded;
      if (seen.has(key)) dup = true;
      seen.add(key);
      this.ws();
      if (this.peek() !== ':') this.err("expected ':'");
      this.pos++;
      this.value(pointer + '/' + esc(key));
      this.ws();
      const n = this.peek();
      if (n === ',') {
        this.pos++;
        continue;
      }
      if (n === '}') {
        this.pos++;
        break;
      }
      this.err("expected ',' or '}'");
    }
    if (dup) this.ambiguous.add(pointer);
    this.nodes.set(pointer, { pointer, kind: 'object', start, end: this.pos });
  }

  array(pointer: string, start: number): void {
    this.pos++; // [
    this.ws();
    if (this.peek() === ']') {
      this.pos++;
      this.nodes.set(pointer, { pointer, kind: 'array', start, end: this.pos });
      return;
    }
    let i = 0;
    for (;;) {
      this.value(pointer + '/' + i);
      i++;
      this.ws();
      const n = this.peek();
      if (n === ',') {
        this.pos++;
        continue;
      }
      if (n === ']') {
        this.pos++;
        break;
      }
      this.err("expected ',' or ']'");
    }
    this.nodes.set(pointer, { pointer, kind: 'array', start, end: this.pos });
  }

  stringToken(): { decoded: string; start: number; end: number } {
    const start = this.pos;
    if (this.peek() !== '"') this.err('expected string');
    this.pos++;
    let decoded = '';
    for (;;) {
      if (this.pos >= this.src.length) this.err('unterminated string');
      const c = this.src[this.pos]!;
      if (c === '"') {
        this.pos++;
        break;
      }
      if (c === '\\') {
        const e = this.src[this.pos + 1];
        switch (e) {
          case '"': decoded += '"'; break;
          case '\\': decoded += '\\'; break;
          case '/': decoded += '/'; break;
          case 'b': decoded += '\b'; break;
          case 'f': decoded += '\f'; break;
          case 'n': decoded += '\n'; break;
          case 'r': decoded += '\r'; break;
          case 't': decoded += '\t'; break;
          case 'u': {
            const hex = this.src.slice(this.pos + 2, this.pos + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.err('invalid \\u escape');
            decoded += String.fromCharCode(parseInt(hex, 16));
            this.pos += 4;
            break;
          }
          default:
            this.err('invalid escape');
        }
        this.pos += 2;
        continue;
      }
      if (c < ' ') this.err('unescaped control character in string');
      decoded += c;
      this.pos++;
    }
    return { decoded, start, end: this.pos };
  }

  string(pointer: string, _start: number): void {
    const tok = this.stringToken();
    this.nodes.set(pointer, {
      pointer,
      kind: 'string',
      start: tok.start,
      end: tok.end,
      decoded: tok.decoded,
    });
  }

  literal(pointer: string, start: number): void {
    for (const [word, kind] of [
      ['true', 'boolean'],
      ['false', 'boolean'],
      ['null', 'null'],
    ] as const) {
      if (this.src.startsWith(word, this.pos)) {
        this.pos += word.length;
        this.nodes.set(pointer, {
          pointer,
          kind,
          start,
          end: this.pos,
          raw: word,
        });
        return;
      }
    }
    this.err('invalid literal');
  }

  number(pointer: string, start: number): void {
    const re = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/;
    const m = re.exec(this.src.slice(this.pos));
    if (!m) this.err('invalid number');
    this.pos += m[0].length;
    this.nodes.set(pointer, {
      pointer,
      kind: 'number',
      start,
      end: this.pos,
      raw: m[0],
    });
  }
}

export class JsonScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonScanError';
  }
}

/** Scan a full JSON document. Returns ok:false on malformed input. */
export function scanJson(src: string): JsonScan {
  const s = new Scanner(src);
  try {
    s.value('');
    s.ws();
    if (s.pos !== s.src.length) s.err('trailing content');
    return { ok: true, nodes: s.nodes, ambiguous: s.ambiguous };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      nodes: new Map(),
      ambiguous: new Set(),
    };
  }
}

/** RFC 6901 pointer validation: "" or "/seg/seg…". */
export function isValidPointer(p: string): boolean {
  if (p === '') return true;
  if (!p.startsWith('/')) return false;
  for (const seg of p.slice(1).split('/')) {
    if (/~[^01]/.test(seg) || /~$/.test(seg)) return false;
  }
  return true;
}
