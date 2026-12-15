/**
 * application/x-www-form-urlencoded lossless field codec.
 * Untouched fields keep their exact original bytes; only edited values are
 * re-encoded. Keys, order and repeated fields are preserved.
 */

export interface FormField {
  /** Raw pair offsets within the source (inclusive-exclusive). */
  start: number;
  end: number;
  /** Decoded name. */
  name: string;
  /** Raw value span (empty pair => value === null). */
  valueStart: number;
  valueEnd: number;
  /** Decoded value or null for a bare "name" pair. */
  value: string | null;
}

export class FormParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormParseError';
  }
}

/** Strict percent-decoder: '+' → ' ', %HH required hex or throw. */
export function pctDecode(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '+') {
      out += ' ';
    } else if (c === '%') {
      const h = s.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(h))
        throw new FormParseError(`malformed percent escape at ${i}`);
      out += String.fromCharCode(parseInt(h, 16));
      i += 2;
    } else {
      out += c;
    }
  }
  return out;
}

const SAFE = /[A-Za-z0-9\-._~*!()']/;

/** application/x-www-form-urlencoded serializer (HTML5): space → '+'. */
export function pctEncode(s: string): string {
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (SAFE.test(ch)) {
      out += ch;
    } else if (ch === ' ') {
      out += '+';
    } else {
      for (const b of new TextEncoder().encode(ch)) {
        out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
      }
    }
    void cp;
  }
  return out;
}

export function parseForm(src: string): FormField[] {
  const fields: FormField[] = [];
  if (src === '') return fields;
  let i = 0;
  while (i <= src.length) {
    const start = i;
    let amp = src.indexOf('&', i);
    if (amp < 0) amp = src.length;
    const eq = src.indexOf('=', i);
    const hasEq = eq >= 0 && eq < amp;
    const nameEnd = hasEq ? eq : amp;
    const nameRaw = src.slice(i, nameEnd);
    const name = pctDecode(nameRaw);
    let valueStart = nameEnd;
    let valueEnd = nameEnd;
    let value: string | null = null;
    if (hasEq) {
      valueStart = eq + 1;
      valueEnd = amp;
      value = pctDecode(src.slice(valueStart, valueEnd));
    }
    fields.push({ start, end: amp, name, valueStart, valueEnd, value });
    if (amp === src.length) break;
    i = amp + 1;
  }
  return fields;
}

/**
 * Replace the decoded value of fields named `fieldName`.
 * `all=false` edits only the first matching field.
 * `edit` maps decoded value → new decoded value, or null to keep as-is.
 * Returns the spliced source plus how many fields were changed.
 */
export function editFormFields(
  src: string,
  fieldName: string,
  all: boolean,
  edit: (decoded: string) => string | null,
): { text: string; changedFields: number } {
  const fields = parseForm(src);
  let cursor = 0;
  let out = '';
  let changedFields = 0;
  for (const f of fields) {
    if (f.name !== fieldName || f.value === null || (!all && changedFields > 0)) {
      continue;
    }
    const next = edit(f.value);
    if (next === null) continue;
    out += src.slice(cursor, f.valueStart);
    out += pctEncode(next);
    cursor = f.valueEnd;
    changedFields++;
  }
  if (cursor === 0) return { text: src, changedFields: 0 };
  out += src.slice(cursor);
  return { text: out, changedFields };
}
