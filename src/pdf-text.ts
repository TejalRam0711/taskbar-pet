// Editing text that's already in a PDF. A PDF has no lines or words, only letters put at positions, so this works out
// the lines from what pdf.js says is drawn, and turns a retyped line into new contents for the pieces of text that
// made it up (src-tauri/src/pdf_text.rs writes those into the file).

export type Glyph = { unicode: string; originalCharCode: number; width: number; isSpace: boolean };
export type Font = {
  name?: string; type?: string; composite?: boolean; fallbackName?: string; fontMatrix?: number[]; vertical?: boolean; isType3Font?: boolean;
};
export type OpList = { fnArray: number[]; argsArray: any[] };
type Point = [number, number];

// A piece of text the PDF writes in one go: letters, and moves between them in thousandths of the size, backwards.
export type Run = {
  at: number; // which one on the page
  shown: (Glyph | number)[];
  f: Font;
  size: number;
  spacing: number; // added after every letter, and after every space
  wordSpacing: number;
  start: Point; // on the page
  along: Point; // how far on the page one unit of text goes
  up: Point;
  placed: boolean; // put somewhere, rather than carrying on where the last one ended
  editable: boolean;
};

const times = (m: number[], n: number[]) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
const advance = (r: Run, g: Glyph) =>
  g.width * (r.f.fontMatrix?.[0] ?? 0.001) * r.size + r.spacing + (g.isSpace ? r.wordSpacing : 0);

// Every piece of text on the page, in the order the PDF writes them.
export function readRuns({ fnArray, argsArray }: OpList, OPS: Record<string, number>, fontOf: (id: string) => Font): Run[] {
  const runs: Run[] = [], stack: any[] = [];
  let s = { ctm: [1, 0, 0, 1, 0, 0], font: '', size: 0, spacing: 0, wordSpacing: 0, scale: 1, leading: 0, rise: 0, mode: 0 };
  let line = [1, 0, 0, 1, 0, 0], pen = 0, placed = true, form = 0;
  const place = (m: number[]) => ((line = m), (pen = 0), (placed = true));
  const move = (x: number, y: number) => place(times(line, [1, 0, 0, 1, x, y]));
  fnArray.forEach((fn, i) => {
    const a = argsArray[i] ?? [];
    switch (fn) {
      case OPS.save: stack.push({ ...s }); break;
      case OPS.restore: s = stack.pop() ?? s; break;
      case OPS.transform: s.ctm = times(s.ctm, a); break;
      case OPS.paintFormXObjectBegin: // text in a figure isn't written in the page itself
        form++;
        stack.push({ ...s });
        if (a[0]) s.ctm = times(s.ctm, a[0]);
        break;
      case OPS.paintFormXObjectEnd: form--; s = stack.pop() ?? s; break;
      case OPS.setFont: [s.font, s.size] = a; break;
      case OPS.setCharSpacing: s.spacing = a[0]; break;
      case OPS.setWordSpacing: s.wordSpacing = a[0]; break;
      case OPS.setHScale: s.scale = a[0] / 100; break;
      case OPS.setLeading: s.leading = a[0]; break;
      case OPS.setTextRise: s.rise = a[0]; break;
      case OPS.setTextRenderingMode: s.mode = a[0]; break;
      case OPS.beginText: place([1, 0, 0, 1, 0, 0]); break;
      case OPS.setTextMatrix: place([...(a.length === 6 ? a : a[0])]); break;
      case OPS.moveText: move(a[0], a[1]); break;
      case OPS.setLeadingMoveText: s.leading = -a[1]; move(a[0], a[1]); break;
      case OPS.nextLine: move(0, -s.leading); break;
      case OPS.showText: {
        const m = times(s.ctm, line), f = fontOf(s.font), shown: Run['shown'] = a[0];
        const along: Point = [m[0] * s.scale, m[1] * s.scale], up: Point = [m[2] * s.size, m[3] * s.size];
        const run: Run = {
          at: runs.length, shown, f, size: s.size, spacing: s.spacing, wordSpacing: s.wordSpacing, along, up, placed,
          start: [m[4] + m[2] * s.rise + along[0] * pen, m[5] + m[3] * s.rise + along[1] * pen],
          editable: !f.vertical && s.mode !== 3 && !!s.size && !!dot(along, along), // 3 is invisible: text behind a scan
        };
        for (const g of shown) pen += typeof g === 'number' ? (-g / 1000) * s.size : advance(run, g);
        if (!form) runs.push(run);
        placed = false;
        break;
      }
    }
  });
  return runs;
}

type Cell = { run: Run; i: number; from: number; to: number }; // a letter, and where it is along its line
type Unit = { text: string; cell?: Cell }; // no cell: a space that's only a gap, as LaTeX writes them
export type Line = { text: string; units: Unit[]; origin: Point; dir: Point; em: number; box: [number, number, number, number]; run: Run };

const plain = (s: string) => s.replace(/[\ufb00-\ufb06]/g, (c) => c.normalize('NFKC')); // ligatures as their letters

// Letters that follow one another without a jump. Columns and table cells are further apart, so they're separate.
export function readLines(runs: Run[]): Line[] {
  const lines: Line[] = [];
  let line: Line | undefined, end: Point = [0, 0];
  for (const run of runs) {
    if (!run.editable) continue;
    const length = Math.hypot(...run.along) * Math.sign(run.size), dir: Point = [run.along[0] / length, run.along[1] / length];
    const em = Math.hypot(...run.up);
    let pen = 0;
    run.shown.forEach((g, i) => {
      if (typeof g === 'number') return void (pen -= (g / 1000) * run.size);
      const p: Point = [run.start[0] + run.along[0] * pen, run.start[1] + run.along[1] * pen];
      pen += advance(run, g);
      if (line) {
        const jump: Point = [p[0] - end[0], p[1] - end[1]], m = Math.min(em, line.em);
        const gap = dot(jump, line.dir), drop = Math.abs(jump[0] * line.dir[1] - jump[1] * line.dir[0]);
        if (dot(dir, line.dir) < 0.99 || drop > 0.5 * Math.max(em, line.em) || gap < -0.5 * m || gap > m) line = undefined;
        else if (gap > 0.17 * m && g.unicode !== ' ' && line.units.at(-1)!.text !== ' ') line.units.push({ text: ' ' });
      }
      if (!line) lines.push((line = { text: '', units: [], origin: p, dir, em, box: [Infinity, Infinity, -Infinity, -Infinity], run }));
      const l = line, from = dot([p[0] - l.origin[0], p[1] - l.origin[1]], l.dir);
      const to = from + advance(run, g) * dot(run.along, l.dir);
      l.units.push({ text: plain(g.unicode), cell: { run, i, from, to } });
      if (em > l.em) [l.em, l.run] = [em, run];
      end = [run.start[0] + run.along[0] * pen, run.start[1] + run.along[1] * pen];
      for (const q of [p, end]) {
        for (const h of [-0.25, 0.85]) {
          const [x, y] = [q[0] + run.up[0] * h, q[1] + run.up[1] * h];
          l.box = [Math.min(l.box[0], x), Math.min(l.box[1], y), Math.max(l.box[2], x), Math.max(l.box[3], y)];
        }
      }
    });
  }
  for (const l of lines) l.text = l.units.map((u) => u.text).join('');
  return lines.filter((l) => l.text.trim());
}

export type Piece = number | number[] | { font: string; letters: number[] };
export type Change = { at: number; old: number[]; new: Piece[] };
export type Letters = Map<string, Glyph>; // what a font can write, as far as the document shows

export function addLetters(letters: Letters, runs: Run[], f: Font) {
  const same = (r: Run) => r.f.name === f.name && r.f.type === f.type && r.f.composite === f.composite;
  for (const r of runs) if (same(r)) for (const g of r.shown) if (typeof g !== 'number') letters.set(plain(g.unicode), g);
}

// What's different: units a to b go, and `typed` takes their place, in the style of `host`.
export function difference({ units }: Line, text: string) {
  let a = 0, b = units.length, from = 0, to = text.length;
  while (a < b && text.startsWith(units[a].text, from)) from += units[a++].text.length;
  while (b > a && to - units[b - 1].text.length >= from && text.endsWith(units[b - 1].text, to)) to -= units[--b].text.length;
  const cell = (u: Unit[]) => u.find((x) => x.cell)?.cell;
  const gone = cell(units.slice(a, b)), before = cell(units.slice(0, a).reverse()), after = cell(units.slice(b));
  return { a, b, typed: text.slice(from, to), host: (gone ?? before ?? after)!, insert: gone ? gone.i : before ? before.i + 1 : after!.i };
}

type Typed = { glyph?: Glyph; other?: { font: string; code: number }; width: number };

// The letters for some new text: the font's own where it has them (ligatures first), otherwise from `other`.
function spell(typed: string, run: Run, letters: Letters, space: number, other: (ch: string) => { font: string; code: number; width: number }) {
  const out: Typed[] = [];
  for (let i = 0; i < typed.length; ) {
    const curly = typed[i] === "'" ? '’' : typed[i] === '"' ? (/\S/.test(typed[i - 1] ?? ' ') ? '”' : '“') : '';
    const found = [typed.slice(i, i + 3), typed.slice(i, i + 2), typed[i], curly].find((t) => t && letters.has(t));
    if (found) {
      const glyph = letters.get(found)!;
      out.push({ glyph, width: advance(run, glyph) });
      i += found === curly ? 1 : found.length;
    } else if (typed[i] === ' ') {
      out.push({ width: space });
      i++;
    } else {
      const ch = String.fromCodePoint(typed.codePointAt(i)!), o = other(ch);
      out.push({ other: o, width: o.width * run.size + run.spacing });
      i += ch.length;
    }
  }
  return out;
}

// The changes that make the line read `text`. Letters after the new ones on the same line move along; everything
// else stays exactly where it was. `other` gives a stand-in (width as a part of the size) or throws.
export function retype(line: Line, text: string, runs: Run[], letters: Letters, other: (ch: string) => { font: string; code: number; width: number }): Change[] {
  const { units, dir } = line, { a, b, typed, host, insert } = difference(line, text);
  if (a === b && !typed) return [];
  const per = (r: Run) => dot(r.along, dir); // page distance for one unit of text
  const last = units.findLast((u) => u.cell)!.cell!;
  const startOf = (i: number) => units[i]?.cell?.from ?? units[i - 1]?.cell?.to ?? last.to; // a gap starts where the letter before ends
  const gaps = units.flatMap((u, i) => (u.cell ? [] : [units[i + 1].cell!.from - units[i - 1].cell!.to])).sort((x, y) => x - y);
  const space = gaps.length ? gaps[gaps.length >> 1] / per(host.run) : 0.33 * host.run.size;
  const spelled = spell(typed, host.run, letters, space, other);
  const shift = startOf(a) + spelled.reduce((n, t) => n + t.width, 0) * per(host.run) - startOf(b);
  const moved = new Map<Run, Map<number, number | null>>(); // letters that move, by how much, or go (null)
  units.forEach(({ cell }, i) => {
    if (!cell || i < a) return;
    if (!moved.has(cell.run)) moved.set(cell.run, new Map());
    moved.get(cell.run)!.set(cell.i, i < b ? null : shift);
  });
  moved.set(host.run, moved.get(host.run) ?? new Map());

  const changes: Change[] = [];
  let left = moved.size, drift = 0; // how far off, on the page, the text would now be that carries on from the last run
  for (const run of runs.slice(host.run.at)) {
    if (run.placed && run !== host.run) drift = 0;
    const cells = moved.get(run);
    if (cells) left--;
    else if (!left && !drift) break;
    if (!cells && Math.abs(drift) < 1e-3) continue;
    const pieces: Piece[] = [];
    let was = 0, pen = drift / per(run); // where the next letter was, and where it would now go
    const goTo = (want: number) => {
      const n = Math.round(((pen - want) / run.size) * 1e6) / 1e3;
      if (Math.abs(n) >= 0.05) pieces.push(n), (pen -= (n / 1000) * run.size);
    };
    const put = (glyph: Glyph) => {
      const at = pieces.at(-1);
      Array.isArray(at) ? at.push(glyph.originalCharCode) : pieces.push([glyph.originalCharCode]);
      pen += advance(run, glyph);
    };
    const type = () => {
      let want = (startOf(a) - dot([run.start[0] - line.origin[0], run.start[1] - line.origin[1]], dir)) / per(run);
      for (const t of spelled) {
        if (t.glyph || t.other) goTo(want);
        if (t.glyph) put(t.glyph);
        if (t.other) pieces.push({ font: t.other.font, letters: [t.other.code] }), (pen += t.width);
        want += t.width;
      }
    };
    run.shown.forEach((g, i) => {
      if (run === host.run && i === insert) type();
      if (typeof g === 'number') return void (was -= (g / 1000) * run.size);
      const by = cells?.get(i);
      if (by !== null) goTo(was + (by ?? 0) / per(run)), put(g);
      was += advance(run, g);
    });
    if (run === host.run && insert >= run.shown.length) type();
    drift = (pen - was) * per(run);
    // Often it's as it was, and only moves because the text before it did.
    const before = JSON.stringify(run.shown.map((g) => (typeof g === 'number' ? g : [g.originalCharCode]))).replaceAll('],[', ',');
    if (JSON.stringify(pieces) !== before) {
      changes.push({ at: run.at, old: run.shown.flatMap((g) => (typeof g === 'number' ? [] : [g.originalCharCode])), new: pieces });
    }
  }
  return changes;
}
