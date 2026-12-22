import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addLetters, readLines, readRuns, retype, type Change, type Glyph, type OpList, type Run } from './pdf-text.ts';

const OPS = Object.fromEntries(['save', 'restore', 'transform', 'paintFormXObjectBegin', 'paintFormXObjectEnd', 'setFont',
  'setCharSpacing', 'setWordSpacing', 'setHScale', 'setLeading', 'setTextRise', 'setTextRenderingMode', 'beginText',
  'setTextMatrix', 'moveText', 'setLeadingMoveText', 'nextLine', 'showText'].map((name, i) => [name, i + 1]));

// Every letter is half the font's size wide. "|" is the fi ligature.
const glyph = (ch: string): Glyph => ({ unicode: ch === '|' ? '\ufb01' : ch, originalCharCode: ch.charCodeAt(0), width: 500, isSpace: ch === ' ' });
const show = (...parts: (string | number)[]) => ['showText', parts.flatMap((p) => (typeof p === 'number' ? [p] : [...p].map(glyph)))];
const page = (...steps: any[][]): OpList => ({
  fnArray: steps.map(([name]) => OPS[name]),
  argsArray: steps.map(([, ...args]) => args),
});
const runsOf = (list: OpList) => readRuns(list, OPS, () => ({}));
const stand = (ch: string) => ({ font: 'Times-Roman', code: ch.charCodeAt(0), width: 0.5 });

// Types over a line and reads the page again. Gives each line as "text@x,y" from where it starts.
function edit(list: OpList, from: string, to: string, other = stand) {
  const runs = runsOf(list), line = readLines(runs).find((l) => l.text === from)!;
  const letters = new Map<string, Glyph>();
  addLetters(letters, runs, line.run.f);
  const changes = retype(line, to, runs, letters, other);
  let n = -1;
  const after = { ...list, argsArray: list.argsArray.map((a, i) => (list.fnArray[i] === OPS.showText && ++n >= 0 ? [written(changes, n) ?? a[0]] : a)) };
  return { changes, lines: where(runsOf(after)), text: readLines(runsOf(after)).map((l) => l.text) };
}
const written = (changes: Change[], at: number) =>
  changes.find((c) => c.at === at)?.new.flatMap((p) => (typeof p === 'number' ? [p] : (Array.isArray(p) ? p : p.letters).map((c) => glyph(String.fromCharCode(c)))));
const where = (runs: Run[]) => readLines(runs).map((l) => `${l.text}@${l.origin.map((n) => Math.round(n * 10) / 10)}`);

// As LaTeX writes a paragraph: gaps for spaces, and a change of font that carries on along the line.
const latex = page(['beginText'], ['setFont', 'F1', 10], ['moveText', 50, 700], show('The', -300, 'c', 28, 'at', -300, 'is'),
  ['setFont', 'F2', 10], show(-300, 'very'), ['setFont', 'F1', 10], show(-300, 'big'), ['moveText', 0, -12], show('Next', -300, 'line'));

test('lines are read with their spaces', () => {
  assert.deepEqual(where(runsOf(latex)), ['The cat is very big@50,700', 'Next line@50,688']);
});

test('the rest of a retyped line moves along, and the next line stays', () => {
  const { changes, lines } = edit(latex, 'The cat is very big', 'The hat is very big');
  assert.deepEqual(lines, ['The hat is very big@50,700', 'Next line@50,688']);
  assert.equal(changes.length, 1); // what follows carries on from it by itself
  const long = edit(latex, 'The cat is very big', 'The black cat is very big');
  assert.deepEqual(long.lines, ['The black cat is very big@50,700', 'Next line@50,688']);
  assert.deepEqual(edit(latex, 'The cat is very big', 'The cat').text, ['The cat', 'Next line']);
  assert.deepEqual(edit(latex, 'The cat is very big', '').text, ['Next line']);
  assert.deepEqual(edit(latex, 'The cat is very big', 'A cat is very big').text[0], 'A cat is very big');
  assert.deepEqual(edit(latex, 'The cat is very big', 'The cat is very big').changes, []);
});

test('a table cell can change without moving the next one', () => {
  const row = page(['beginText'], ['setFont', 'F1', 10], ['moveText', 50, 700], show('Tax', -3000, '10.5'), show(-2000, '7'));
  assert.deepEqual(edit(row, 'Tax', 'Taxes').lines, ['Taxes@50,700', '10.5@95,700', '7@135,700']);
  assert.deepEqual(edit(row, '10.5', '1').lines, ['Tax@50,700', '1@95,700', '7@135,700']);
});

test('words the PDF places one by one move along too', () => {
  const placed = page(['beginText'], ['setFont', 'F1', 10], ['setTextMatrix', 2, 0, 0, 2, 10, 20], show('one'),
    ['setTextMatrix', 2, 0, 0, 2, 46, 20], show('two'), ['setTextMatrix', 2, 0, 0, 2, 82, 20], show('three'));
  assert.deepEqual(where(runsOf(placed)), ['one two three@10,20']);
  assert.deepEqual(edit(placed, 'one two three', 'one and two three').lines, ['one and two three@10,20']);
  assert.deepEqual(edit(placed, 'one two three', 'one three').lines, ['one three@10,20']);
});

test('the font\'s own ligatures and quotes are used, and a stand-in for letters it lacks', () => {
  const line = page(['beginText'], ['setFont', 'F1', 10], ['moveText', 0, 0], show('ef|cient it’s'));
  const typed = (to: string) => edit(line, 'efficient it’s', to).changes[0].new;
  assert.ok(JSON.stringify(typed("efficient it's fit")).includes(String('|'.charCodeAt(0))));
  assert.equal(edit(line, 'efficient it’s', "efficient it's fi").text[0], 'efficient it’s fi');
  assert.deepEqual(typed('efficient it’sz').at(-1), { font: 'Times-Roman', letters: [122] });
  assert.throws(() => edit(line, 'efficient it’s', 'β', () => { throw new Error('no β'); }), /no β/);
});

test('text in a figure, behind a scan or running down the page is left alone', () => {
  const odd = page(['beginText'], ['setFont', 'F1', 10], ['paintFormXObjectBegin', [1, 0, 0, 1, 0, 0]], show('figure'), ['paintFormXObjectEnd'],
    ['setTextRenderingMode', 3], show('scan'), ['setTextRenderingMode', 0], ['moveText', 0, 50], show('text'));
  assert.deepEqual(readLines(runsOf(odd)).map((l) => l.text), ['text']);
  assert.deepEqual(runsOf(odd).map((r) => r.at), [0, 1]); // counted as the page itself writes them
});
