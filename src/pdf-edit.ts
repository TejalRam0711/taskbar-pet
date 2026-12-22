import { invoke } from '@tauri-apps/api/core';
import { addLetters, difference, readLines, readRuns, retype, type Font, type Glyph, type Line, type OpList, type Run } from './pdf-text';

// "Edit text" in the PDF window: click a line, retype it, Enter. pdf-text.ts works out what to change, Rust changes
// the file's contents, and the viewer opens the result (nothing is saved until you save).

type Page = { getOperatorList(options: { annotationMode: number }): Promise<OpList>; commonObjs: { get(id: string): Font } };
type PageView = { div: HTMLElement; viewport: { scale: number; convertToPdfPoint(x: number, y: number): [number, number]; convertToViewportPoint(x: number, y: number): [number, number] } };
export type EditViewer = {
  pdfDocument?: { numPages: number; getPage(n: number): Promise<Page>; annotationStorage: { size: number } };
  pdfViewer: {
    container: HTMLElement; getPageView(index: number): PageView;
    _layerProperties?: { annotationEditorUIManager?: { endCurrentEditing(): void } };
  };
  eventBus: { on(event: string, listener: (e: any) => void, options?: { once: boolean }): void; dispatch(event: string, data: object): void };
};
type Editor = {
  current(): Promise<Uint8Array>; // the PDF with every change so far
  reopen(pdf: Uint8Array): Promise<void>; // carry on with this one, not saved yet
  pagesChanged(): boolean;
  say(message: string, ms?: number): void;
  button(id: string, label: string, icon: string, before: Element): HTMLButtonElement;
};

const WINDOWS_1252 = new Map([...new TextDecoder('windows-1252').decode(new Uint8Array(256).map((_, i) => i))].map((ch, i) => [ch, i]));

// The nearest of the fonts every PDF reader has. LaTeX's fonts don't say they're serif, so it goes by name.
function standIn(f: Font) {
  const name = f.name ?? '', is = (r: RegExp) => r.test(name);
  const bold = is(/bold|black|heavy|cmbx|cmssbx|sfbx/i), italic = is(/ital|obliq|slant|cmti|cmsl|cmmi|sfti/i);
  const [font, css, plain, slanted] =
    is(/mono|courier|consol|typewriter|cmtt|sftt/i) || f.fallbackName === 'monospace' ? ['Courier', 'Courier New', '', 'Oblique']
    : f.fallbackName === 'serif' || (is(/^(\w{6}\+)?(cm|sf|lm|latinmodern)|times|roman|serif|georgia|garamond|cambria|palatino|book/i) && !is(/sans|cmss|sfss/i))
      ? ['Times', 'Times New Roman', 'Roman', 'Italic'] : ['Helvetica', 'Arial', '', 'Oblique'];
  const style = (bold ? 'Bold' : '') + (italic ? slanted : '') || plain;
  return { font: style ? `${font}-${style}` : font, css: `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}`, family: `"${css}"` };
}

const alike = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, '');

export function textEditing(w: Window & { pdfjsLib: { OPS: Record<string, number> } }, viewer: EditViewer, editor: Editor) {
  const d = w.document, box = viewer.pdfViewer.container;
  type Text = { runs: Run[]; lines: Line[] };
  let pages = new Map<number, Promise<Text>>(); // read once each, until the PDF changes
  const read = (n: number) => {
    const text = pages.get(n) ?? viewer.pdfDocument!.getPage(n).then(async (page) => {
      const runs = readRuns(await page.getOperatorList({ annotationMode: 0 }), w.pdfjsLib.OPS, (id) => page.commonObjs.get(id));
      return { runs, lines: readLines(runs) };
    });
    pages.set(n, text);
    return text;
  };
  const reopen = (pdf: Uint8Array) => ((pages = new Map()), editor.reopen(pdf));

  const spot = (e: MouseEvent) => {
    const div = (e.target as Element).closest<HTMLElement>('.page'), n = Number(div?.dataset.pageNumber);
    if (!div || !n) return null;
    const r = div.getBoundingClientRect(), { viewport } = viewer.pdfViewer.getPageView(n - 1);
    return { n, at: viewport.convertToPdfPoint(e.clientX - r.left - div.clientLeft, e.clientY - r.top - div.clientTop) };
  };
  const lineAt = async ({ n, at: [x, y] }: { n: number; at: [number, number] }) => {
    const area = ({ box: [l, b, r, t] }: Line) => (r - l) * (t - b);
    return (await read(n)).lines.filter(({ box: [l, b, r, t] }) => x >= l && x <= r && y >= b && y <= t).sort((p, q) => area(p) - area(q))[0];
  };
  // Puts something over a line. It goes beside the pages rather than in one, as the viewer clears those.
  const cover = (el: HTMLElement, n: number, line: Line) => {
    const { div, viewport } = viewer.pdfViewer.getPageView(n - 1), page = div.getBoundingClientRect(), outer = box.getBoundingClientRect();
    const [x0, y0] = viewport.convertToViewportPoint(line.box[0], line.box[1]), [x1, y1] = viewport.convertToViewportPoint(line.box[2], line.box[3]);
    el.style.left = `${page.left + div.clientLeft - outer.left + box.scrollLeft + Math.min(x0, x1) - 3}px`;
    el.style.top = `${page.top + div.clientTop - outer.top + box.scrollTop + Math.min(y0, y1) - 2}px`;
    el.style.minWidth = `${Math.abs(x1 - x0) + 6}px`;
    el.style.height = `${Math.abs(y1 - y0) + 4}px`;
    box.append(el);
  };

  let on = false, hover = 0;
  let typing: { input: HTMLInputElement; n: number; line: Line } | null = null;
  let work = Promise.resolve(true);
  const undo: Uint8Array[] = [];
  const mark = d.createElement('div');
  mark.className = 'petMark';

  // Enter, a click elsewhere or Save: makes the change that's being typed. False if it couldn't.
  const finish = (): Promise<boolean> => {
    if (typing) {
      const { input, n, line } = typing;
      typing = null;
      input.readOnly = true; // it stays until the page below reads the same
      work = work.then(() => (input.value === line.text ? true : change(n, line, input.value))).finally(() => input.remove());
    }
    const result = work;
    work = work.then(() => true);
    return result;
  };

  async function change(n: number, line: Line, text: string): Promise<boolean> {
    let before: Uint8Array | undefined;
    try {
      const { runs } = await read(n), { typed, host } = difference(line, text), { f } = host.run;
      const letters = new Map<string, Glyph>(), stop = performance.now() + 3000;
      addLetters(letters, runs, f);
      // An embedded font often has only the letters the document uses, so look for the others on its other pages.
      const missing = () => [...typed].some((ch) => ch !== ' ' && !letters.has(ch) && !letters.has(ch === "'" ? '’' : ch));
      for (let p = 1; p <= viewer.pdfDocument!.numPages && missing() && performance.now() < stop; p++) {
        if (p !== n) addLetters(letters, (await read(p)).runs, f);
      }
      const other = standIn(f), pen = d.createElement('canvas').getContext('2d')!, borrowed = new Set<string>();
      pen.font = `${other.css}1000px ${other.family}`;
      const changes = retype(line, text, runs, letters, (ch) => {
        const code = WINDOWS_1252.get(ch);
        if (f.isType3Font || code === undefined || code < 32) throw `this PDF's font has no “${ch}”`;
        borrowed.add(ch);
        return { font: other.font, code, width: pen.measureText(ch).width / 1000 };
      });
      if (!changes.length) return true;

      const others = viewer.pdfDocument!.annotationStorage.size > 0;
      before = await editor.current();
      const edit = JSON.stringify({ page: n, shows: runs.length, runs: changes });
      const after = new Uint8Array(await invoke<ArrayBuffer>('edit_pdf_text', before, { headers: { edit } }));
      await reopen(after);
      // Read it back: a font can be odd enough that the letters come out as others.
      if (!(await read(n)).lines.some((l) => alike(l.text).includes(alike(text)))) throw "this PDF's font can't be typed in";
      if (others) undo.length = 0; // going back further would lose those
      undo.push(before);
      if (undo.length > 10) undo.shift();
      if (borrowed.size) editor.say(`${[...borrowed].join(' ')} isn't in this PDF's font, so it's in a similar one`, 5000);
      return true;
    } catch (e) {
      console.error(e);
      if (before) await reopen(before).catch(() => {});
      editor.say(`Couldn't change that line: ${e instanceof Error ? e.message : e}`, 8000);
      return false;
    }
  }

  async function open(where: { n: number; at: [number, number] }) {
    await finish();
    if (editor.pagesChanged()) await reopen(await editor.current()); // so the page numbers are the file's
    const line = await lineAt(where);
    if (!line) return editor.say("There's no text to change there. It may be a picture or a scan.");
    const { viewport } = viewer.pdfViewer.getPageView(where.n - 1), { css, family } = standIn(line.run.f);
    const input = d.createElement('input');
    input.className = 'petLine';
    input.ariaLabel = 'Edit this line';
    input.value = line.text;
    input.style.font = `${css}${line.em * viewport.scale}px ${family}`;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void finish();
      if (e.key === 'Escape') (typing = null), input.remove();
      if (!(e.ctrlKey && e.key.toLowerCase() === 's')) e.stopPropagation(); // the viewer has keys of its own
    });
    input.addEventListener('blur', () => void finish());
    typing = { input, n: where.n, line };
    mark.remove();
    cover(input, where.n, line);
    input.focus();
  }

  const icon = '<path d="M2 12 5.5 3h1L10 12M3.2 9h5.6" fill="none" stroke="#000" stroke-width="1.4"/><path d="M11 2.5h3M11 13.5h3M12.5 2.5v11" fill="none" stroke="#000" stroke-width="1.2"/>';
  const tool = editor.button('petEditText', "Edit the PDF's text", icon, d.getElementById('editorModeButtons')!.firstElementChild!);
  const turn = (to: boolean) => {
    on = to;
    tool.classList.toggle('toggled', on);
    tool.ariaPressed = String(on);
    box.classList.toggle('petEditing', on);
    mark.remove();
    if (!on) return void finish();
    // Put the other tools down. A note still being typed is finished first, or finishing it picks its tool up again.
    viewer.pdfViewer._layerProperties?.annotationEditorUIManager?.endCurrentEditing();
    viewer.eventBus.dispatch('switchannotationeditormode', { source: w, mode: 0 });
    editor.say('Click a line to change it. Enter keeps it, Esc cancels, Ctrl+Z undoes.', 5000);
  };
  tool.addEventListener('click', () => turn(!on));
  viewer.eventBus.on('annotationeditormodechanged', ({ mode }) => mode > 0 && on && turn(false));

  const mine = (e: Event) => on && !(e.target as Element).closest('.petLine') && !!(e.target as Element).closest('.page');
  for (const type of ['pointerdown', 'mousedown', 'click'] as const) {
    box.addEventListener(type, (e) => {
      if (!mine(e)) return;
      e.preventDefault(); // no selecting text or following links meanwhile
      e.stopPropagation();
      const where = type === 'click' && spot(e);
      if (where) void open(where);
    }, true);
  }
  box.addEventListener('mousemove', async (e) => {
    const turnOf = ++hover, where = mine(e) && !typing && !editor.pagesChanged() && spot(e);
    const line = where ? await lineAt(where).catch(() => undefined) : undefined;
    if (turnOf !== hover) return;
    if (where && line && on && !typing) cover(mark, where.n, line);
    else mark.remove();
  });
  w.addEventListener('keydown', (e) => {
    if (!on || typing || !undo.length || !(e.ctrlKey && e.key.toLowerCase() === 'z') || viewer.pdfDocument?.annotationStorage.size || editor.pagesChanged()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    work = work.then(() => reopen(undo.pop()!)).then(() => true);
  }, true);

  return { finish, typing: () => !!typing && typing.input.value !== typing.line.text };
}
