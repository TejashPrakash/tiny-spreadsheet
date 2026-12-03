// Tiny spreadsheet formula evaluator for make.fun bounty.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const COLS = 26;
const ROWS = 999;

interface Cell {
  ref: string;
  c: number;
  r: number;
  content: string;
}

interface AST {
  k: string;
  [key: string]: any;
}

const ERROR_CODES = ['#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#N/A', '#NUM!', '#CIRC!'];
const E: Record<string, { e: string }> = {};
for (const c of ERROR_CODES) E[c] = { e: c };

function isError(v: any): boolean {
  return v !== null && typeof v === 'object' && typeof v.e === 'string';
}

function constantOf(content: string): any {
  if (content.startsWith("'")) return content.slice(1);
  if (content === 'TRUE') return true;
  if (content === 'FALSE') return false;
  if (/^-?\d+(\.\d+)?$/.test(content)) return Number(content);
  return content;
}

function parseWorkbook(text: string): Cell[] {
  const cells: Cell[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    const m = /^([A-Z])([1-9]\d{0,2})$/.exec(line.slice(0, tab));
    if (tab < 0 || m === null) throw new Error('workbook.txt: bad line: ' + JSON.stringify(line.slice(0, 40)));
    cells.push({ ref: m[0], c: m[1].charCodeAt(0) - 64, r: Number(m[2]), content: line.slice(tab + 1) });
  }
  return cells;
}

// --- tokenizer ---
const TOKEN_RE = /\s*(?:(\d+(?:\.\d+)?)|("(?:[^"]|"")*")|(\$?[A-Z]\$?[1-9]\d{0,2}(?::\$?[A-Z]\$?[1-9]\d{0,2})?)(?![A-Za-z0-9_.(])|([A-Za-z_][A-Za-z0-9_.]*)|(<>|<=|>=|[-+*/^&=<>%(),]))/y;

function tokenize(src: string): any[] {
  const out: any[] = [];
  let at = 0;
  while (at < src.length) {
    if (/^\s*$/.test(src.slice(at))) break;
    TOKEN_RE.lastIndex = at;
    const m = TOKEN_RE.exec(src);
    if (m === null) throw new SyntaxError('no token at ' + at + ' of ' + JSON.stringify(src));
    at = TOKEN_RE.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'str', v: m[2].slice(1, -1).replaceAll('""', '"') });
    else if (m[3] !== undefined) out.push({ t: 'ref', v: m[3].replaceAll('$', '') });
    else if (m[4] !== undefined) out.push({ t: 'word', v: m[4].toUpperCase() });
    else out.push({ t: 'op', v: m[5] });
  }
  return out;
}

function cellOf(s: string): { c: number; r: number } {
  return { c: s.charCodeAt(0) - 64, r: Number(s.slice(1)) };
}

function parseFormula(src: string): AST {
  const ts = tokenize(src);
  let i = 0;
  const peek = () => ts[i];
  const isOp = (v: string) => ts[i] !== undefined && ts[i].t === 'op' && ts[i].v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new SyntaxError('expected ' + v + ' in ' + JSON.stringify(src));
    i++;
  };
  const primary = (): AST => {
    const t = ts[i++];
    if (t === undefined) throw new SyntaxError('unexpected end of ' + JSON.stringify(src));
    if (t.t === 'num') return { k: 'lit', v: t.v };
    if (t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'ref') {
      const [p, q] = t.v.split(':');
      if (q === undefined) {
        const cr = cellOf(p);
        return { k: 'ref', c: cr.c, r: cr.r };
      }
      const a = cellOf(p);
      const b = cellOf(q);
      return { k: 'range', c1: Math.min(a.c, b.c), r1: Math.min(a.r, b.r), c2: Math.max(a.c, b.c), r2: Math.max(a.r, b.r) };
    }
    if (t.t === 'word') {
      if (isOp('(')) {
        i++;
        const args: AST[] = [];
        if (!isOp(')')) {
          args.push(comparison());
          while (isOp(',')) {
            i++;
            args.push(comparison());
          }
        }
        expect(')');
        return { k: 'fn', name: t.v, args };
      }
      if (t.v === 'TRUE' || t.v === 'FALSE') return { k: 'lit', v: t.v === 'TRUE' };
      return { k: 'name', v: t.v };
    }
    if (t.v === '(') {
      const e = comparison();
      expect(')');
      return e;
    }
    throw new SyntaxError('unexpected ' + t.v + ' in ' + JSON.stringify(src));
  };
  const unary = (): AST => {
    if (isOp('-') || isOp('+')) {
      const op = ts[i++].v;
      return { k: 'neg', op, a: unary() };
    }
    return primary();
  };
  const percent = (): AST => {
    let a = unary();
    while (isOp('%')) {
      i++;
      a = { k: 'pct', a };
    }
    return a;
  };
  const makeBinary = (next: () => AST, ops: string[]) => (): AST => {
    let a = next();
    while (ts[i] !== undefined && ts[i].t === 'op' && ops.includes(ts[i].v)) {
      const op = ts[i++].v;
      a = { k: 'bin', op, a, b: next() };
    }
    return a;
  };
  const power = makeBinary(percent, ['^']);
  const product = makeBinary(power, ['*', '/']);
  const sum = makeBinary(product, ['+', '-']);
  const concat = makeBinary(sum, ['&']);
  const comparison = makeBinary(concat, ['=', '<>', '<', '>', '<=', '>=']);
  const tree = comparison();
  if (peek() !== undefined) throw new SyntaxError('trailing ' + peek().v + ' in ' + JSON.stringify(src));
  return tree;
}

function namesOf(tree: AST, singles: AST[], rects: AST[]): void {
  if (tree.k === 'ref') singles.push(tree);
  else if (tree.k === 'range') rects.push(tree);
  else if (tree.k === 'bin') {
    namesOf(tree.a, singles, rects);
    namesOf(tree.b, singles, rects);
  } else if (tree.k === 'neg' || tree.k === 'pct') namesOf(tree.a, singles, rects);
  else if (tree.k === 'fn') for (const a of tree.args) namesOf(a, singles, rects);
}

// --- main evaluation ---
function evaluateWorkbook(text: string): [string, string][] {
  const cells = parseWorkbook(text);
  const COLS2 = 26, ROWS2 = 999;
  const keyOf = (c: number, r: number) => r * 32 + c;
  const at = new Map<number, any>();
  const asts = new Map<string, AST>();

  for (const cell of cells) {
    if (cell.c < 1 || cell.c > COLS2 || cell.r < 1 || cell.r > ROWS2) throw new Error('off grid: ' + cell.ref);
    const formula = cell.content.startsWith('=');
    let ast: AST | null = null;
    if (formula) {
      const src = cell.content.slice(1);
      ast = asts.get(src) || null;
      if (!ast) {
        ast = parseFormula(src);
        asts.set(src, ast);
      }
    }
    at.set(keyOf(cell.c, cell.r), { ...cell, formula, ast, value: formula ? undefined : constantOf(cell.content) });
  }

  const formulas = [...at.values()].filter((x: any) => x.formula);
  const deps = new Map<any, any[]>();
  for (const f of formulas) {
    const singles: AST[] = [];
    const rects: AST[] = [];
    namesOf(f.ast, singles, rects);
    const out = new Set<any>();
    for (const s of singles) {
      const g = at.get(keyOf(s.c, s.r));
      if (g !== undefined && g.formula) out.add(g);
    }
    for (const q of rects) for (const g of formulas) if (g.c >= q.c1 && g.c <= q.c2 && g.r >= q.r1 && g.r <= q.r2) out.add(g);
    deps.set(f, [...out]);
  }

  // Tarjan SCC for circular references
  const circular = new Set<any>();
  {
    let n = 0;
    const index = new Map<any, number>();
    const low = new Map<any, number>();
    const stack: any[] = [];
    const on = new Set<any>();
    const visit = (v: any) => {
      index.set(v, n); low.set(v, n); n++;
      stack.push(v); on.add(v);
      for (const w of deps.get(v)) {
        if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
        else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
      if (low.get(v) === index.get(v)) {
        const comp: any[] = [];
        let w: any;
        do { w = stack.pop(); on.delete(w); comp.push(w); } while (w !== v);
        if (comp.length > 1 || deps.get(v).includes(v)) for (const x of comp) circular.add(x);
      }
    };
    for (const f of formulas) if (!index.has(f)) visit(f);
  }

  let edges = 0;
  const edge = () => { edges++; };
  const fail = (code: string) => { edge(); return { e: code }; };
  const fin = (x: number) => (Number.isFinite(x) ? x : fail('#NUM!'));

  const cellValue = (c: number, r: number): any => {
    const x = at.get(keyOf(c, r));
    if (x === undefined) return null;
    if (!x.formula) return x.value;
    if (circular.has(x)) return fail('#CIRC!');
    if (x.value === undefined) x.value = result(ev(x.ast));
    return x.value;
  };
  const result = (v: any) => (v === null ? 0 : v === undefined ? fail('#VALUE!') : v);

  const NUM_TEXT_RE = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(%?)\s*$/;
  const toNum = (v: any): any => {
    if (typeof v === 'number') return v;
    if (v === null) return 0;
    if (isError(v)) return v;
    edge();
    if (typeof v === 'boolean') return v ? 1 : 0;
    const m = NUM_TEXT_RE.exec(v);
    if (m === null) return fail('#VALUE!');
    return m[2] === '%' ? Number(m[1]) / 100 : Number(m[1]);
  };
  const numText = (n: number): string => {
    if (n === 0) return '0';
    const s = String(Number(n.toPrecision(15)));
    if (s !== String(n)) edge();
    return s;
  };
  const toText = (v: any): any => {
    if (typeof v === 'string') return v;
    if (v === null) return '';
    if (isError(v)) return v;
    if (typeof v === 'boolean') { edge(); return v ? 'TRUE' : 'FALSE'; }
    return numText(v);
  };
  const toBool = (v: any): any => {
    if (typeof v === 'boolean') return v;
    if (isError(v)) return v;
    edge();
    if (v === null) return false;
    if (typeof v === 'number') return v !== 0;
    const u = v.toUpperCase();
    if (u === 'TRUE') return true;
    if (u === 'FALSE') return false;
    return fail('#VALUE!');
  };
  const rank = (v: any): number => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2);
  const order = (a: any, b: any): number => {
    if (a === null || b === null) {
      edge();
      if (a === null && b === null) return 0;
      if (a === null) a = typeof b === 'number' ? 0 : typeof b === 'string' ? '' : false;
      else b = typeof a === 'number' ? 0 : typeof a === 'string' ? '' : false;
    }
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) { edge(); return ra < rb ? -1 : 1; }
    if (ra === 1) {
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      if (la !== a || lb !== b) edge();
      return la < lb ? -1 : la > lb ? 1 : 0;
    }
    const x = Number(a);
    const y = Number(b);
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const sameType = (a: any, b: any): boolean => a !== null && b !== null && !isError(a) && !isError(b) && rank(a) === rank(b);

  const rectOf = (node: AST): any => (node.k === 'range' ? node : node.k === 'ref' ? { c1: node.c, r1: node.r, c2: node.c, r2: node.r } : null);
  const cellsOf = (q: any): any[] => {
    const out: any[] = [];
    for (let r = q.r1; r <= q.r2; r++) for (let c = q.c1; c <= q.c2; c++) out.push(cellValue(c, r));
    return out;
  };
  const numbers = (args: AST[]): any => {
    const out: number[] = [];
    for (const a of args) {
      const q = rectOf(a);
      if (q !== null) {
        for (const v of cellsOf(q)) {
          if (isError(v)) return v;
          if (typeof v === 'number') out.push(v);
        }
      } else {
        const v = toNum(ev(a));
        if (isError(v)) return v;
        out.push(v);
      }
    }
    return out;
  };
  const lookup = (v: any, list: any[], t: number): number => {
    let found = -1;
    for (let k = 0; k < list.length; k++) {
      const x = list[k];
      if (!sameType(x, v)) continue;
      const o = order(x, v);
      if (t === 0) { if (o === 0) return k; }
      else if (t === 1 ? o <= 0 : o >= 0) found = k;
      else break;
    }
    return found;
  };
  const whole = (v: any): any => (isError(v) ? v : Math.trunc(v));
  const countArgs = (args: AST[], lo: number, hi: number) => args.length >= lo && args.length <= hi;

  function side(args: AST[], left: boolean): any {
    if (!countArgs(args, 1, 2)) return fail('#VALUE!');
    const t = toText(ev(args[0]));
    if (isError(t)) return t;
    const n = args.length === 2 ? whole(toNum(ev(args[1]))) : 1;
    if (isError(n)) return n;
    if (n < 0) return fail('#VALUE!');
    return left ? t.slice(0, n) : n === 0 ? '' : t.slice(-n);
  }

  const daysFromCivil = (y: number, m: number, d: number): number => {
    y -= m <= 2 ? 1 : 0;
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
  };
  const civilFromDays = (z: number): number[] => {
    z += 719468;
    const era = Math.floor(z / 146097);
    const doe = z - era * 146097;
    const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const m = mp + (mp < 10 ? 3 : -9);
    return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
  };
  const EPOCH = daysFromCivil(1899, 12, 30);
  const SERIAL_MIN = 61;
  const SERIAL_MAX = 2958465;

  function part(args: AST[], k: number): any {
    if (!countArgs(args, 1, 1)) return fail('#VALUE!');
    let n = toNum(ev(args[0]));
    if (isError(n)) return n;
    n = Math.floor(n);
    if (n < SERIAL_MIN || n > SERIAL_MAX) return fail('#NUM!');
    return civilFromDays(n + EPOCH)[k];
  }

  const FUNCTIONS: Record<string, (args: AST[]) => any> = {
    SUM: (args) => {
      const xs = numbers(args);
      if (isError(xs)) return xs;
      let s = 0;
      for (const x of xs) s += x;
      return fin(s);
    },
    AVERAGE: (args) => {
      const xs = numbers(args);
      if (isError(xs)) return xs;
      if (xs.length === 0) return fail('#DIV/0!');
      let s = 0;
      for (const x of xs) s += x;
      return fin(s / xs.length);
    },
    MIN: (args) => {
      const xs = numbers(args);
      if (isError(xs)) return xs;
      let m = xs.length === 0 ? 0 : xs[0];
      for (const x of xs) if (x < m) m = x;
      return m;
    },
    MAX: (args) => {
      const xs = numbers(args);
      if (isError(xs)) return xs;
      let m = xs.length === 0 ? 0 : xs[0];
      for (const x of xs) if (x > m) m = x;
      return m;
    },
    COUNT: (args) => {
      let n = 0;
      for (const a of args) {
        const q = rectOf(a);
        if (q !== null) {
          for (const v of cellsOf(q)) if (typeof v === 'number') n++;
          continue;
        }
        const v = ev(a);
        if (typeof v === 'number') n++;
        else {
          edge();
          if (typeof v === 'boolean' || (typeof v === 'string' && !isError(toNum(v)))) n++;
        }
      }
      return n;
    },
    IF: (args) => {
      if (!countArgs(args, 2, 3)) return fail('#VALUE!');
      const c = toBool(ev(args[0]));
      if (isError(c)) return c;
      if (c) return ev(args[1]);
      return args.length === 3 ? ev(args[2]) : false;
    },
    VLOOKUP: (args) => {
      if (!countArgs(args, 3, 4)) return fail('#VALUE!');
      const v = ev(args[0]);
      if (isError(v)) return v;
      if (v === null) return fail('#N/A');
      const q = rectOf(args[1]);
      if (q === null) return fail('#VALUE!');
      const col = whole(toNum(ev(args[2])));
      if (isError(col)) return col;
      const approx = args.length === 4 ? toBool(ev(args[3])) : true;
      if (isError(approx)) return approx;
      if (col < 1) return fail('#VALUE!');
      if (col > q.c2 - q.c1 + 1) return fail('#REF!');
      const keys = cellsOf({ c1: q.c1, r1: q.r1, c2: q.c1, r2: q.r2 });
      const k = lookup(v, keys, approx ? 1 : 0);
      if (k < 0) return fail('#N/A');
      return cellValue(q.c1 + col - 1, q.r1 + k);
    },
    INDEX: (args) => {
      if (!countArgs(args, 2, 3)) return fail('#VALUE!');
      const q = rectOf(args[0]);
      if (q === null) return fail('#VALUE!');
      let row = whole(toNum(ev(args[1])));
      if (isError(row)) return row;
      let col = 1;
      if (args.length === 3) {
        col = whole(toNum(ev(args[2])));
        if (isError(col)) return col;
      } else if (q.r1 === q.r2 && q.c2 > q.c1) {
        col = row;
        row = 1;
      }
      if (row < 1 || col < 1) return fail('#VALUE!');
      if (row > q.r2 - q.r1 + 1 || col > q.c2 - q.c1 + 1) return fail('#REF!');
      return cellValue(q.c1 + col - 1, q.r1 + row - 1);
    },
    MATCH: (args) => {
      if (!countArgs(args, 2, 3)) return fail('#VALUE!');
      const v = ev(args[0]);
      if (isError(v)) return v;
      if (v === null) return fail('#N/A');
      const q = rectOf(args[1]);
      if (q === null) return fail('#VALUE!');
      let t = 1;
      if (args.length === 3) {
        t = whole(toNum(ev(args[2])));
        if (isError(t)) return t;
        t = Math.sign(t);
      }
      if (q.r1 !== q.r2 && q.c1 !== q.c2) return fail('#N/A');
      const k = lookup(v, cellsOf(q), t);
      return k < 0 ? fail('#N/A') : k + 1;
    },
    CONCAT: (args) => {
      let s = '';
      for (const a of args) {
        const q = rectOf(a);
        for (const v of q !== null ? cellsOf(q) : [ev(a)]) {
          const t = toText(v);
          if (isError(t)) return t;
          s += t;
        }
      }
      return s;
    },
    LEFT: (args) => side(args, true),
    RIGHT: (args) => side(args, false),
    LEN: (args) => {
      if (!countArgs(args, 1, 1)) return fail('#VALUE!');
      const t = toText(ev(args[0]));
      return isError(t) ? t : t.length;
    },
    DATE: (args) => {
      if (!countArgs(args, 3, 3)) return fail('#VALUE!');
      const p: number[] = [];
      for (const a of args) {
        const x = whole(toNum(ev(a)));
        if (isError(x)) return x;
        p.push(x);
      }
      const [y, m, d] = p;
      if (y < 1900 || y > 9999) return fail('#NUM!');
      const months = y * 12 + (m - 1);
      const yy = Math.floor(months / 12);
      const serial = daysFromCivil(yy, months - yy * 12 + 1, 1) + (d - 1) - EPOCH;
      if (serial < SERIAL_MIN || serial > SERIAL_MAX) return fail('#NUM!');
      return serial;
    },
    YEAR: (args) => part(args, 0),
    MONTH: (args) => part(args, 1),
    DAY: (args) => part(args, 2),
  };

  function ev(n: AST): any {
    switch (n.k) {
      case 'lit': return n.v;
      case 'ref': return cellValue(n.c, n.r);
      case 'range': return fail('#VALUE!');
      case 'name': return fail('#NAME?');
      case 'neg': {
        const v = ev(n.a);
        if (n.op === '+') return v;
        const x = toNum(v);
        return isError(x) ? x : x === 0 ? 0 : -x;
      }
      case 'pct': {
        const x = toNum(ev(n.a));
        return isError(x) ? x : x / 100;
      }
      case 'fn': {
        const f = FUNCTIONS[n.name];
        return f === undefined ? fail('#NAME?') : f(n.args);
      }
      case 'bin': return binary(n.op, ev(n.a), ev(n.b));
    }
    throw new Error('no node ' + n.k);
  }

  function binary(op: string, a: any, b: any): any {
    if (op === '&') {
      const s = toText(a);
      if (isError(s)) return s;
      const t = toText(b);
      return isError(t) ? t : s + t;
    }
    if (op === '=' || op === '<>' || op === '<' || op === '>' || op === '<=' || op === '>=') {
      if (isError(a)) return a;
      if (isError(b)) return b;
      const o = order(a, b);
      return op === '=' ? o === 0 : op === '<>' ? o !== 0 : op === '<' ? o < 0 : op === '>' ? o > 0 : op === '<=' ? o <= 0 : o >= 0;
    }
    const x = toNum(a);
    if (isError(x)) return x;
    const y = toNum(b);
    if (isError(y)) return y;
    if (op === '+') return fin(x + y);
    if (op === '-') return fin(x - y);
    if (op === '*') return fin(x * y);
    if (op === '/') return y === 0 ? fail('#DIV/0!') : fin(x / y);
    if (x === 0 && y === 0) return fail('#NUM!');
    if (x === 0 && y < 0) return fail('#DIV/0!');
    const p = Math.pow(x, y);
    return Number.isNaN(p) ? fail('#NUM!') : fin(p);
  }

  const formatValue = (v: any): string => {
    if (isError(v)) return v.e;
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'string') return JSON.stringify(v);
    if (v === null) return '0';
    return String(v === 0 ? 0 : v);
  };

  const resultArr: [string, string][] = cells
    .filter((x: any) => x.content.startsWith('='))
    .map((x: any) => [x.ref, formatValue(cellValue(x.c, x.r))]);

  return resultArr;
}

// --- entry point ---
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const text = readFileSync(join(I, id, 'workbook.txt'), 'utf8');
  const results = evaluateWorkbook(text);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'values.txt'), results.map(([ref, val]) => `${ref}\t${val}\n`).join(''));
}
