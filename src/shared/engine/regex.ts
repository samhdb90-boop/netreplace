/**
 * Bounded, non-backtracking regular-expression engine (Thompson NFA / pike VM).
 *
 * Guarantees:
 *  - Worst case O(input.length * program.length) thread steps, hard-capped.
 *  - Step cap + wall-clock deadline per exec call.
 *  - Supported: literals, '.', char classes (ranges/negation/shorthands),
 *    alternation, capturing + non-capturing groups, * + ? {n,m} (lazy forms),
 *    ^ $ \b \B, escapes \d \D \w \W \s \S \n \r \t \f \v \0 \xHH \uHHHH \u{H+}
 *    and escaped metacharacters.
 *  - Rejected: look-around, backreferences, atomic/possessive groups, named
 *    groups, \p/\P/\k escapes, negated shorthands inside classes, {n,m} > 64.
 *  - Patterns that can match the empty string are rejected at compile time;
 *    replace loops additionally skip zero-length runtime matches.
 *  - Case-insensitive matching folds single code units (toLowerCase/
 *    toUpperCase). Multi-char folds (e.g. 'İ') are a documented limitation.
 *
 * No path in this file ever invokes the native RegExp engine on user patterns.
 */

import { LIMITS } from '../limits';

export class RegexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegexError';
  }
}

export interface RegexOptions {
  caseSensitive?: boolean;
  multiline?: boolean;
}

export interface ReMatch {
  index: number;
  text: string;
  /** groups[0] === text; groups[1..n] are numbered captures or undefined. */
  groups: (string | undefined)[];
}

/* -------------------------------------------------------------- parser */

type Node =
  | { t: 'empty' }
  | { t: 'char'; c: string }
  | { t: 'any' }
  | { t: 'class'; ranges: [number, number][]; neg: boolean }
  | { t: 'cat'; items: Node[] }
  | { t: 'alt'; items: Node[] }
  | { t: 'group'; idx: number; child: Node }
  | { t: 'rep'; child: Node; min: number; max: number | null; lazy: boolean }
  | { t: 'bol' }
  | { t: 'eol' }
  | { t: 'wb'; neg: boolean };

const WORD_TEST = /[0-9A-Za-z_]/;
function isWord(ch: string | undefined): boolean {
  return ch !== undefined && WORD_TEST.test(ch);
}

const SPACE_RANGES: [number, number][] = [
  [9, 13],
  [32, 32],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];
const WORD_RANGES: [number, number][] = [
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122],
];
const DIGIT_RANGES: [number, number][] = [[48, 57]];

interface ClassItem {
  ranges: [number, number][];
  neg: boolean;
}

class Parser {
  pos = 0;
  groupCount = 0;
  constructor(public src: string) {}

  error(msg: string): never {
    throw new RegexError(`${msg} (at offset ${this.pos})`);
  }
  peek(): string | undefined {
    return this.src[this.pos];
  }
  take(): string {
    const c = this.src[this.pos];
    if (c === undefined) this.error('unexpected end of pattern');
    this.pos++;
    return c;
  }

  parse(): { root: Node; groupCount: number } {
    const root = this.parseAlt();
    if (this.pos < this.src.length) this.error(`unexpected '${this.peek()}'`);
    return { root, groupCount: this.groupCount };
  }

  parseAlt(): Node {
    const items: Node[] = [this.parseCat()];
    while (this.peek() === '|') {
      this.pos++;
      items.push(this.parseCat());
    }
    return items.length === 1 ? items[0]! : { t: 'alt', items };
  }

  parseCat(): Node {
    const items: Node[] = [];
    for (;;) {
      const c = this.peek();
      if (c === undefined || c === '|' || c === ')') break;
      items.push(this.parseRep());
    }
    if (items.length === 0) return { t: 'empty' };
    return items.length === 1 ? items[0]! : { t: 'cat', items };
  }

  parseRep(): Node {
    let atom = this.parseAtom();
    for (;;) {
      const c = this.peek();
      let min: number, max: number | null;
      if (c === '*') {
        this.pos++;
        min = 0;
        max = null;
      } else if (c === '+') {
        this.pos++;
        min = 1;
        max = null;
      } else if (c === '?') {
        this.pos++;
        min = 0;
        max = 1;
      } else if (c === '{') {
        const save = this.pos;
        this.pos++;
        const a = this.parseInt();
        if (a === null) {
          this.pos = save;
          break; // literal '{'
        }
        if (this.peek() === '}') {
          this.pos++;
          min = a;
          max = a;
        } else if (this.peek() === ',') {
          this.pos++;
          const b = this.parseInt();
          if (this.peek() !== '}') {
            this.pos = save;
            break;
          }
          this.pos++;
          min = a;
          max = b === null ? null : b;
        } else {
          this.pos = save;
          break;
        }
        if (min > 64 || (max !== null && max > 64))
          this.error('bounded repeat is capped at {n,m} <= 64');
        if (max !== null && max < min) this.error('repeat range is inverted');
      } else {
        break;
      }
      let lazy = false;
      if (this.peek() === '?') {
        this.pos++;
        lazy = true;
      }
      // Quantifier binds to the last UTF-16 code unit of a multi-unit char
      // atom — matching JS non-/u semantics for astral literals.
      if (atom.t === 'char' && atom.c.length > 1) {
        const units = atom.c.split('').map((u) => ({ t: 'char', c: u }) as Node);
        const last = units.pop()!;
        atom = {
          t: 'cat',
          items: [
            ...units,
            { t: 'rep', child: last, min, max, lazy },
          ],
        };
      } else {
        atom = { t: 'rep', child: atom, min, max, lazy };
      }
    }
    return atom;
  }

  parseInt(): number | null {
    let n = '';
    while (
      this.peek() !== undefined &&
      this.peek()! >= '0' &&
      this.peek()! <= '9'
    )
      n += this.take();
    if (n === '') return null;
    const v = parseInt(n, 10);
    return Number.isSafeInteger(v) ? v : null;
  }

  parseAtom(): Node {
    const c = this.take();
    switch (c) {
      case '(':
        return this.parseGroup();
      case '[':
        return this.parseClass();
      case '.':
        return { t: 'any' };
      case '^':
        return { t: 'bol' };
      case '$':
        return { t: 'eol' };
      case '\\': {
        const item = this.parseEscape(false);
        if (item.kind === 'node') return item.node;
        return this.classToNode(item);
      }
      case ')':
      case '|':
      case '*':
      case '+':
      case '?':
        this.error(`unexpected '${c}'`);
        break;
      default:
        return { t: 'char', c };
    }
    this.error('unreachable');
  }

  classToNode(ci: ClassItem): Node {
    return { t: 'class', ranges: ci.ranges, neg: ci.neg };
  }

  parseGroup(): Node {
    if (this.peek() === '?') {
      this.pos++;
      const n = this.take();
      if (n === ':') {
        const child = this.parseAlt();
        this.expect(')');
        return child;
      }
      if (n === '=' || n === '!')
        this.error('lookahead is not supported (bounded engine)');
      if (n === '<') {
        const m = this.take();
        if (m === '=' || m === '!')
          this.error('lookbehind is not supported (bounded engine)');
        this.error('named groups are not supported');
      }
      if (n === '>')
        this.error('atomic groups are not supported (bounded engine)');
      this.error(`unsupported group construct '(?${n}'`);
    }
    this.groupCount++;
    if (this.groupCount > 32) this.error('too many capture groups (max 32)');
    const idx = this.groupCount;
    const child = this.parseAlt();
    this.expect(')');
    return { t: 'group', idx, child };
  }

  expect(c: string): void {
    if (this.peek() !== c) this.error(`expected '${c}'`);
    this.pos++;
  }

  hexVal(s: string): number | null {
    if (!/^[0-9a-fA-F]+$/.test(s)) return null;
    const v = parseInt(s, 16);
    return Number.isSafeInteger(v) && v <= 0x10ffff ? v : null;
  }

  /** Escape returns either a character-producing node or a class item. */
  parseEscape(inClass: boolean): { kind: 'node'; node: Node } | { kind: 'class'; ranges: [number, number][]; neg: boolean } & { kind: 'class' } | { kind: 'class'; ranges: [number, number][]; neg: boolean } {
    const c = this.take();
    switch (c) {
      case 'd':
        return { kind: 'class', ranges: DIGIT_RANGES.slice(), neg: false };
      case 'D':
        if (inClass) this.error('\\D is not allowed inside [...]');
        return { kind: 'class', ranges: DIGIT_RANGES.slice(), neg: true };
      case 'w':
        return { kind: 'class', ranges: WORD_RANGES.slice(), neg: false };
      case 'W':
        if (inClass) this.error('\\W is not allowed inside [...]');
        return { kind: 'class', ranges: WORD_RANGES.slice(), neg: true };
      case 's':
        return { kind: 'class', ranges: SPACE_RANGES.slice(), neg: false };
      case 'S':
        if (inClass) this.error('\\S is not allowed inside [...]');
        return { kind: 'class', ranges: SPACE_RANGES.slice(), neg: true };
      case 'b':
        if (inClass) return { kind: 'node', node: { t: 'char', c: '\b' } };
        return { kind: 'node', node: { t: 'wb', neg: false } };
      case 'B':
        if (inClass) return { kind: 'node', node: { t: 'char', c: 'B' } };
        return { kind: 'node', node: { t: 'wb', neg: true } };
      case 'n':
        return { kind: 'node', node: { t: 'char', c: '\n' } };
      case 'r':
        return { kind: 'node', node: { t: 'char', c: '\r' } };
      case 't':
        return { kind: 'node', node: { t: 'char', c: '\t' } };
      case 'f':
        return { kind: 'node', node: { t: 'char', c: '\f' } };
      case 'v':
        return { kind: 'node', node: { t: 'char', c: '\v' } };
      case '0':
        return { kind: 'node', node: { t: 'char', c: '\0' } };
      case 'x': {
        const h = this.src.slice(this.pos, this.pos + 2);
        const v = this.hexVal(h);
        if (h.length !== 2 || v === null || v > 0xff)
          this.error('invalid \\xHH escape');
        this.pos += 2;
        return { kind: 'node', node: { t: 'char', c: String.fromCharCode(v) } };
      }
      case 'u': {
        if (this.peek() === '{') {
          this.pos++;
          const end = this.src.indexOf('}', this.pos);
          if (end < 0) this.error('unterminated \\u{...}');
          const hex = this.src.slice(this.pos, end);
          const v = this.hexVal(hex);
          if (v === null) this.error('invalid \\u{...} escape');
          this.pos = end + 1;
          return {
            kind: 'node',
            node: { t: 'char', c: String.fromCodePoint(v) },
          };
        }
        const h = this.src.slice(this.pos, this.pos + 4);
        const v = this.hexVal(h);
        if (h.length !== 4 || v === null || v > 0xffff)
          this.error('invalid \\uHHHH escape');
        this.pos += 4;
        return { kind: 'node', node: { t: 'char', c: String.fromCharCode(v) } };
      }
      default:
        if (c >= '1' && c <= '9')
          this.error('backreferences are not supported (bounded engine)');
        if (c === 'k' || c === 'p' || c === 'P')
          this.error(`escape \\${c} is not supported`);
        return { kind: 'node', node: { t: 'char', c } };
    }
  }

  parseClass(): Node {
    const neg = this.peek() === '^';
    if (neg) this.pos++;
    const ranges: [number, number][] = [];
    let first = true;
    for (;;) {
      if (this.pos >= this.src.length) this.error('unterminated character class');
      if (this.peek() === ']' && !first) {
        this.pos++;
        break;
      }
      first = false;
      let loRanges: [number, number][];
      let loChar: string | null = null;
      const c = this.take();
      if (c === '\\') {
        const item = this.parseEscape(true);
        if (item.kind === 'class') {
          // Shorthand class inside [...]: merge ranges, no range-endpoint.
          ranges.push(...item.ranges);
          continue;
        }
        loChar = (item.node as { t: 'char'; c: string }).c;
        loRanges = [];
      } else {
        loChar = c;
        loRanges = [];
      }
      void loRanges;
      const loCp = loChar.codePointAt(0)!;
      if (this.peek() === '-' && this.src[this.pos + 1] !== ']') {
        this.pos++;
        const c2 = this.take();
        let hiCp: number;
        if (c2 === '\\') {
          const item = this.parseEscape(true);
          if (item.kind !== 'node' || item.node.t !== 'char')
            this.error('class range endpoint must be a character');
          hiCp = (item.node as { t: 'char'; c: string }).c.codePointAt(0)!;
        } else {
          hiCp = c2.codePointAt(0)!;
        }
        if (hiCp < loCp) this.error('class range is inverted');
        ranges.push([loCp, hiCp]);
      } else {
        ranges.push([loCp, loCp]);
      }
    }
    ranges.sort((a, b) => a[0] - b[0]);
    return { t: 'class', ranges, neg };
  }
}

/* ------------------------------------------------------------- compiler */

type Inst =
  | { op: 'char'; c: string; next?: number }
  | { op: 'class'; ranges: [number, number][]; neg: boolean; next?: number }
  | { op: 'any'; next?: number }
  | { op: 'split'; x: number; y: number }
  | { op: 'jmp'; x: number }
  | { op: 'save'; slot: number; next?: number }
  | { op: 'match' }
  | { op: 'bol'; next?: number }
  | { op: 'eol'; next?: number }
  | { op: 'wb'; neg: boolean; next?: number };

/** A patchable out-edge: consumer insts use `next`, splits use x/y, jmp x. */
interface Out {
  pc: number;
  which: 'next' | 'x' | 'y';
}

class Asm {
  prog: Inst[] = [];
  emit(i: Inst): number {
    if (this.prog.length >= LIMITS.maxRegexProgram)
      throw new RegexError('pattern compiles to too many instructions');
    this.prog.push(i);
    return this.prog.length - 1;
  }
  patch(outs: Out[], target: number): void {
    for (const o of outs) {
      const inst = this.prog[o.pc]!;
      if (inst.op === 'split') {
        if (o.which === 'x') inst.x = target;
        else inst.y = target;
      } else if (inst.op === 'jmp') {
        inst.x = target;
      } else {
        (inst as { next?: number }).next = target;
      }
    }
  }
}

/**
 * Emit `node`; appends patchable out-edges to `outs`.
 * Returns the entry pc, or -1 for a node emitting no instructions.
 * Every emitted consumer inst's implicit continuation is "the next emitted
 * inst" unless patched via `next`.
 */
function emitNode(asm: Asm, node: Node, outs: Out[]): number {
  switch (node.t) {
    case 'empty':
      return -1;
    case 'char': {
      // Multi-code-unit chars (astral literals) emit a chained sequence.
      if (node.c.length > 1) {
        return emitNode(
          asm,
          {
            t: 'cat',
            items: node.c.split('').map((u) => ({ t: 'char', c: u }) as Node),
          },
          outs,
        );
      }
      return emit1(asm, { op: 'char', c: node.c }, outs);
    }
    case 'any':
      return emit1(asm, { op: 'any' }, outs);
    case 'class':
      return emit1(
        asm,
        { op: 'class', ranges: node.ranges, neg: node.neg },
        outs,
      );
    case 'bol':
      return emit1(asm, { op: 'bol' }, outs);
    case 'eol':
      return emit1(asm, { op: 'eol' }, outs);
    case 'wb':
      return emit1(asm, { op: 'wb', neg: node.neg }, outs);
    case 'group': {
      const s1 = asm.emit({ op: 'save', slot: node.idx * 2 });
      const innerOuts: Out[] = [];
      const innerStart = emitNode(asm, node.child, innerOuts);
      const s2 = asm.emit({ op: 'save', slot: node.idx * 2 + 1 });
      if (innerStart >= 0) {
        (asm.prog[s1] as { next?: number }).next = innerStart;
        asm.patch(innerOuts, s2);
      }
      // empty body: s1.next defaults to s2 (adjacent pc+1).
      outs.push({ pc: s2, which: 'next' });
      return s1;
    }
    case 'cat': {
      let start = -1;
      let pending: Out[] = [];
      for (const item of node.items) {
        const itemOuts: Out[] = [];
        const s = emitNode(asm, item, itemOuts);
        if (s >= 0) {
          if (pending.length) {
            asm.patch(pending, s);
            pending = [];
          }
          if (start < 0) start = s;
        }
        pending = pending.concat(itemOuts);
      }
      outs.push(...pending);
      return start;
    }
    case 'alt': {
      // Emit each branch, then a right-leaning split chain (earlier branch
      // has priority). Split chain is emitted after the branches; entry pc
      // is the first split, which sits after branch code — jumps still work.
      const entryPCs: number[] = [];
      const branchOuts: Out[] = [];
      for (const item of node.items) {
        const o: Out[] = [];
        entryPCs.push(emitNode(asm, item, o));
        branchOuts.push(...o);
      }
      // Materialize jumps for branches that emitted nothing (empty alt arm).
      const emptyJumps: number[] = [];
      for (const e of entryPCs) {
        if (e < 0) {
          emptyJumps.push(asm.emit({ op: 'jmp', x: -1 }));
          branchOuts.push({ pc: emptyJumps[emptyJumps.length - 1]!, which: 'next' });
        }
      }
      const resolved = entryPCs.map((e, i) => {
        void i;
        return e;
      });
      let emptyIdx = 0;
      const entryOrJump = entryPCs.map((e) => (e < 0 ? emptyJumps[emptyIdx++]! : e));
      void resolved;
      const chain = new Array<number>(node.items.length - 1);
      for (let i = node.items.length - 2; i >= 0; i--) {
        const y = i === node.items.length - 2 ? entryOrJump[i + 1]! : chain[i + 1]!;
        chain[i] = asm.emit({ op: 'split', x: entryOrJump[i]!, y });
      }
      outs.push(...branchOuts);
      return chain[0]!;
    }
    case 'rep': {
      const { min, max, lazy } = node;
      if (min === 0 && max === null) return emitStar(asm, node.child, lazy, outs);
      if (min === 1 && max === null) return emitPlus(asm, node.child, lazy, outs);
      if (min === 0 && max === 1) return emitOpt(asm, node.child, lazy, outs);
      const seq: Node[] = [];
      for (let i = 0; i < min; i++) seq.push(node.child);
      if (max === null) {
        seq.push({ t: 'rep', child: node.child, min: 0, max: null, lazy });
      } else {
        for (let i = min; i < max; i++)
          seq.push({ t: 'rep', child: node.child, min: 0, max: 1, lazy });
      }
      return emitNode(asm, { t: 'cat', items: seq }, outs);
    }
  }
}

function emit1(asm: Asm, inst: Inst, outs: Out[]): number {
  const pc = asm.emit(inst);
  outs.push({ pc, which: 'next' });
  return pc;
}

function emitStar(asm: Asm, child: Node, lazy: boolean, outs: Out[]): number {
  const splitPc = asm.emit({ op: 'split', x: -1, y: -1 });
  const bodyOuts: Out[] = [];
  const bodyStart = emitNode(asm, child, bodyOuts);
  const inst = asm.prog[splitPc]!;
  if (inst.op !== 'split') throw new RegexError('internal emit error');
  if (bodyStart < 0) {
    // star of empty → always-empty; both arms patched to continuation.
    outs.push({ pc: splitPc, which: 'x' }, { pc: splitPc, which: 'y' });
    return splitPc;
  }
  const loop = asm.emit({ op: 'jmp', x: splitPc });
  asm.patch(bodyOuts, loop);
  if (lazy) {
    inst.y = bodyStart;
    outs.push({ pc: splitPc, which: 'x' });
  } else {
    inst.x = bodyStart;
    outs.push({ pc: splitPc, which: 'y' });
  }
  return splitPc;
}

function emitPlus(asm: Asm, child: Node, lazy: boolean, outs: Out[]): number {
  const bodyOuts: Out[] = [];
  const bodyStart = emitNode(asm, child, bodyOuts);
  if (bodyStart < 0) return -1; // '+' of empty emits nothing
  const splitPc = asm.emit({ op: 'split', x: -1, y: -1 });
  const inst = asm.prog[splitPc]!;
  if (inst.op !== 'split') throw new RegexError('internal emit error');
  asm.patch(bodyOuts, splitPc);
  if (lazy) {
    inst.y = bodyStart;
    outs.push({ pc: splitPc, which: 'x' });
  } else {
    inst.x = bodyStart;
    outs.push({ pc: splitPc, which: 'y' });
  }
  return bodyStart;
}

function emitOpt(asm: Asm, child: Node, lazy: boolean, outs: Out[]): number {
  const splitPc = asm.emit({ op: 'split', x: -1, y: -1 });
  const bodyOuts: Out[] = [];
  const bodyStart = emitNode(asm, child, bodyOuts);
  const inst = asm.prog[splitPc]!;
  if (inst.op !== 'split') throw new RegexError('internal emit error');
  if (bodyStart < 0) {
    outs.push({ pc: splitPc, which: 'x' }, { pc: splitPc, which: 'y' });
    return splitPc;
  }
  if (lazy) {
    inst.y = bodyStart;
    outs.push({ pc: splitPc, which: 'x' });
  } else {
    inst.x = bodyStart;
    outs.push({ pc: splitPc, which: 'y' });
  }
  outs.push(...bodyOuts);
  return splitPc;
}

/* ------------------------------------------------------------------ VM */

interface Thread {
  pc: number;
  regs: Int32Array;
}

export interface ExecBudget {
  steps: number;
  until: number;
}

export class BudgetExhausted extends Error {
  constructor() {
    super('match budget exhausted');
    this.name = 'BudgetExhausted';
  }
}

export function makeBudget(maxMs: number, inputLen: number): ExecBudget {
  return {
    steps: Math.min(LIMITS.regexStepCap, Math.max(50_000, inputLen * 16)),
    until: Date.now() + maxMs,
  };
}

function foldChar(c: string): string {
  const l = c.toLowerCase();
  return l.length === 1 ? l : c;
}

function classHas(
  ranges: [number, number][],
  neg: boolean,
  cp: number,
  ci: boolean,
): boolean {
  const has = (p: number): boolean => {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [a, b] = ranges[mid]!;
      if (p < a) hi = mid - 1;
      else if (p > b) lo = mid + 1;
      else return true;
    }
    return false;
  };
  let inSet = has(cp);
  if (!inSet && ci) {
    for (const alt of new Set([
      String.fromCharCode(cp).toLowerCase(),
      String.fromCharCode(cp).toUpperCase(),
    ])) {
      const p = alt.codePointAt(0)!;
      if (p !== cp && has(p)) {
        inSet = true;
        break;
      }
    }
  }
  return neg ? !inSet : inSet;
}

export class SafeRegex {
  private prog: Inst[];
  private groupCount: number;
  private ci: boolean;
  private multiline: boolean;
  readonly pattern: string;

  private constructor(
    pattern: string,
    prog: Inst[],
    groups: number,
    ci: boolean,
    ml: boolean,
  ) {
    this.pattern = pattern;
    this.prog = prog;
    this.groupCount = groups;
    this.ci = ci;
    this.multiline = ml;
  }

  static compile(pattern: string, opts: RegexOptions = {}): SafeRegex {
    if (pattern.length === 0) throw new RegexError('pattern must not be empty');
    if (pattern.length > LIMITS.maxPatternChars)
      throw new RegexError(`pattern exceeds ${LIMITS.maxPatternChars} characters`);
    const parser = new Parser(pattern);
    const { root, groupCount } = parser.parse();
    const asm = new Asm();
    const s0 = asm.emit({ op: 'save', slot: 0 });
    const outs: Out[] = [];
    const start = emitNode(asm, root, outs);
    const s1 = asm.emit({ op: 'save', slot: 1 });
    if (start >= 0) {
      (asm.prog[s0] as { next?: number }).next = start;
    } else {
      (asm.prog[s0] as { next?: number }).next = s1;
    }
    asm.patch(outs, s1);
    asm.emit({ op: 'match' }); // s1.next falls through to match (adjacent)
    const re = new SafeRegex(
      pattern,
      asm.prog,
      groupCount,
      opts.caseSensitive === false,
      opts.multiline === true,
    );
    // Reject patterns that can match the empty string entirely.
    if (re.exec('', 0, makeBudget(50, 0)) !== null)
      throw new RegexError('pattern can match empty text');
    return re;
  }

  /** Epsilon-closure: expand thread t at `pos` into consumer insts appended
   *  to `list` (priority order). Returns match regs if Match is reached. */
  private closure(
    stack0: Thread[],
    pos: number,
    input: string,
    seen: Set<number>,
    list: Thread[],
    budget: ExecBudget,
  ): Int32Array | null {
    const stack = stack0;
    while (stack.length) {
      const th = stack.pop()!;
      if (seen.has(th.pc)) continue;
      seen.add(th.pc);
      if (--budget.steps <= 0) throw new BudgetExhausted();
      if (budget.steps % 2048 === 0 && Date.now() > budget.until)
        throw new BudgetExhausted();
      const inst = this.prog[th.pc]!;
      const next = (inst as { next?: number }).next ?? th.pc + 1;
      switch (inst.op) {
        case 'split':
          // Priority order: x before y (x popped last → processed first).
          stack.push({ pc: inst.y, regs: th.regs });
          stack.push({ pc: inst.x, regs: th.regs });
          break;
        case 'jmp':
          stack.push({ pc: inst.x, regs: th.regs });
          break;
        case 'save': {
          const regs = th.regs.slice();
          regs[inst.slot] = pos;
          stack.push({ pc: next, regs });
          break;
        }
        case 'bol':
          if (pos === 0 || (this.multiline && input[pos - 1] === '\n'))
            stack.push({ pc: next, regs: th.regs });
          break;
        case 'eol':
          if (pos === input.length || (this.multiline && input[pos] === '\n'))
            stack.push({ pc: next, regs: th.regs });
          break;
        case 'wb': {
          const atBoundary = isWord(input[pos - 1]) !== isWord(input[pos]);
          if (atBoundary !== inst.neg)
            stack.push({ pc: next, regs: th.regs });
          break;
        }
        case 'match': {
          const regs = th.regs.slice();
          regs[1] = pos;
          return regs;
        }
        default:
          // char / any / class — consumer.
          list.push(th);
      }
    }
    return null;
  }

  /** Leftmost-priority match starting at or after startIndex. */
  exec(input: string, startIndex: number, budget: ExecBudget): ReMatch | null {
    const nSlots = (this.groupCount + 1) * 2;
    const seen = new Set<number>();
    // clist holds raw post-consume pcs awaiting epsilon closure at `pos`.
    let clist: Thread[] = [];
    let matched: Int32Array | null = null;

    for (let pos = startIndex; pos <= input.length; pos++) {
      seen.clear();
      const expanded: Thread[] = [];
      // Expand existing threads first (higher priority than the new seed),
      // preserving priority order. A Match cuts all lower-priority threads —
      // surviving higher-priority threads keep stepping so greedy matches
      // can still extend on later positions.
      for (const th of clist) {
        const m = this.closure([th], pos, input, seen, expanded, budget);
        if (m !== null) {
          matched = m;
          break;
        }
      }
      if (matched === null) {
        const regs = new Int32Array(nSlots).fill(-1);
        regs[0] = pos;
        const m = this.closure(
          [{ pc: 0, regs }],
          pos,
          input,
          seen,
          expanded,
          budget,
        );
        if (m !== null) {
          m[0] = pos;
          matched = m;
        }
      }
      // Advance surviving consumer threads.
      const raw: Thread[] = [];
      const nseen = new Set<number>();
      for (const th of expanded) {
        if (--budget.steps <= 0) throw new BudgetExhausted();
        if (budget.steps % 2048 === 0 && Date.now() > budget.until)
          throw new BudgetExhausted();
        const inst = this.prog[th.pc]!;
        const next = (inst as { next?: number }).next ?? th.pc + 1;
        let advance = false;
        switch (inst.op) {
          case 'char': {
            if (pos >= input.length) break;
            const c = input[pos]!;
            advance = this.ci
              ? c === inst.c || foldChar(c) === foldChar(inst.c)
              : c === inst.c;
            break;
          }
          case 'any': {
            // JS semantics: '.' excludes all line terminators.
            const c = pos < input.length ? input.charCodeAt(pos) : -1;
            advance =
              c >= 0 && c !== 0x0a && c !== 0x0d && c !== 0x2028 && c !== 0x2029;
            break;
          }
          case 'class':
            advance =
              pos < input.length &&
              classHas(inst.ranges, inst.neg, input.charCodeAt(pos), this.ci);
            break;
          default:
            break;
        }
        if (advance && !nseen.has(next)) {
          nseen.add(next);
          raw.push({ pc: next, regs: th.regs });
        }
      }
      clist = raw;
      if (matched !== null && clist.length === 0) break;
      if (clist.length === 0 && matched === null && pos === input.length) break;
    }

    if (matched === null) return null;
    const regs = matched;
    const s0 = regs[0]!;
    const e0 = regs[1]!;
    const text = input.slice(s0, e0);
    const groups: (string | undefined)[] = [text];
    for (let g = 1; g <= this.groupCount; g++) {
      const s = regs[g * 2]!;
      const e = regs[g * 2 + 1]!;
      groups.push(s >= 0 && e >= s ? input.slice(s, e) : undefined);
    }
    return { index: s0, text, groups };
  }

  /** Iterate successive matches; a zero-length match advances by one code
   *  unit so replace loops always terminate. */
  *matches(input: string, budget: ExecBudget): Generator<ReMatch, void, undefined> {
    let pos = 0;
    while (pos <= input.length) {
      const m = this.exec(input, pos, budget);
      if (!m) return;
      yield m;
      const next = m.index + m.text.length;
      pos = next === m.index ? next + 1 : next;
    }
  }
}

/** Expand replacement template: $1..$9 → capture text, $$ → literal '$'.
 *  Any other '$x' stays literal; '$nn' (two digits) is rejected — only
 *  $1..$9 exist and silently reinterpreting would corrupt output. A group
 *  that exists but did not participate expands to '' (JS semantics); a
 *  group index beyond the capture count → RegexError. */
export function expandReplacement(template: string, m: ReMatch): string {
  let out = '';
  for (let i = 0; i < template.length; i++) {
    const c = template[i]!;
    if (c !== '$') {
      out += c;
      continue;
    }
    const n = template[i + 1];
    if (n === '$') {
      out += '$';
      i++;
    } else if (n !== undefined && n >= '1' && n <= '9') {
      const n2 = template[i + 2];
      if (n2 !== undefined && n2 >= '0' && n2 <= '9')
        throw new RegexError(`unsupported replacement $${n}${n2} — only $1..$9 are supported`);
      const g = m.groups[Number(n)];
      if (g === undefined && Number(n) >= m.groups.length)
        throw new RegexError(`replacement references missing group $${n}`);
      out += g ?? '';
      i++;
    } else {
      out += c;
    }
  }
  return out;
}
