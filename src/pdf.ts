import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { textEditing, type EditViewer } from './pdf-edit';
import { hasPdf, openPdfs } from './pdfs';

// The PDF editor window: Mozilla's pdf.js viewer in a frame (scripts/get-pdfjs.ps1 puts it in public/pdfjs), left
// as it is apart from Save, which writes to the file you dropped instead of downloading a copy, and two buttons of the
// pet's own: Edit text (pdf-edit.ts) and Save a copy.

// The parts of the viewer's PDFViewerApplication used here.
type Viewer = EditViewer & {
  initializedPromise: Promise<void>;
  open(args: { data: Uint8Array; filename: string }): Promise<void>;
  downloadOrSave(): Promise<void>; // the Save button and Ctrl+S
  downloadManager: { download(data: Uint8Array | undefined, url: string, name: string, edited?: boolean): void };
  pdfThumbnailViewer?: { hasStructuralChanges(): boolean }; // pages moved or deleted
  pdfViewer: { currentScaleValue: string };
  _annotationStorageModified?: boolean;
  _mergedDocumentNeedsSaving?: boolean;
};
type ViewerWindow = Window & { CSSStyleSheet: typeof CSSStyleSheet; pdfjsLib: { OPS: Record<string, number> }; PDFViewerApplication: Viewer; PDFViewerApplicationOptions: { set(name: string, value: unknown): void } };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const frame = $<HTMLIFrameElement>('viewer'), toast = $('toast'), unsaved = $<HTMLDialogElement>('unsaved');
const win = getCurrentWindow();

let toastTimer = 0;
function say(msg: string, ms = 2500) {
  toast.textContent = msg;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.hidden = true), ms);
}

// The viewer fires this on the page around it just before it starts and wires up its buttons, so Save has to be
// taken over here: `produce` is what it did before (make the edited PDF and "download" it).
let onSave = async () => {}, produce = async () => {};
const loaded = new Promise<ViewerWindow>((ok) =>
  document.addEventListener('webviewerloaded', () => {
    const w = frame.contentWindow as ViewerWindow;
    produce = w.PDFViewerApplication.downloadOrSave.bind(w.PDFViewerApplication);
    w.PDFViewerApplication.downloadOrSave = () => onSave();
    const options = {
      disablePreferences: true, defaultUrl: '', // no sample document
      enableSplitMerge: true, enableSignatureEditor: true, enableComment: true,
      fontExtraProperties: true, // the fonts' names, for editing text
      enableScripting: false, // scripts inside a PDF don't run
      externalLinkTarget: 2, // links go to a new window, which Rust hands to your browser
    };
    for (const [name, value] of Object.entries(options)) w.PDFViewerApplicationOptions.set(name, value);
    ok(w);
  }, { once: true }),
);

// Asks where to put a new file; null if you cancel. The browser only allows it right after a click, so it comes
// before the file is made.
type Place = Promise<FileSystemFileHandle | null>;
const askWhere = (suggestedName: string): Place =>
  (window as unknown as { showSaveFilePicker(o: object): Promise<FileSystemFileHandle> })
    .showSaveFilePicker({ suggestedName, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] })
    .catch((e) => {
      if (e.name === 'AbortError') return null;
      throw e;
    });

async function saveNew(where: Place, make: () => Promise<Uint8Array>) {
  try {
    const file = await where;
    if (!file) return;
    const pdf = await make(), out = await file.createWritable();
    await out.write(pdf as Uint8Array<ArrayBuffer>);
    await out.close();
    say(`Saved as ${file.name}`, 4000);
  } catch (e) {
    console.error(e);
    say("Couldn't save the new file.", 8000);
  }
}

function start(w: ViewerWindow, name: string) {
  const viewer = w.PDFViewerApplication, d = w.document, stem = name.replace(/\.pdf$/i, '');
  const reordered = () => !!viewer.pdfThumbnailViewer?.hasStructuralChanges();
  const dirty = () => {
    viewer.pdfViewer._layerProperties?.annotationEditorUIManager?.endCurrentEditing(); // counting what you're still typing
    return text.typing() || reordered() || !!viewer._mergedDocumentNeedsSaving || !!viewer._annotationStorageModified;
  };

  // What the viewer "downloads": the PDF it was asked for just now, or else pages you exported.
  let take: ((pdf: Uint8Array | undefined, edited?: boolean) => void) | null = null, exported: Place | null = null;
  viewer.downloadManager.download = (pdf, _url, _name, edited) => {
    if (take) take(pdf, edited);
    else if (pdf) void saveNew(exported ?? askWhere(name), async () => pdf);
    exported = null;
  };

  // The PDF as it is in this window, with every change. It still counts as unsaved.
  async function current(): Promise<Uint8Array> {
    const edits = reordered() || !!viewer.pdfDocument?.annotationStorage.size, unsaved = dirty();
    let pdf: Uint8Array | undefined, edited: boolean | undefined;
    take = (...made) => void ([pdf, edited] = made);
    try {
      await produce();
    } finally {
      take = null;
      if (unsaved) viewer._mergedDocumentNeedsSaving = true;
    }
    // When it can't put the edits in, the viewer hands over the original: that must not pass for the edited one.
    if (!pdf?.length || (edits && !edited)) throw new Error('the viewer made no edited PDF');
    return pdf;
  }

  // Carries on with another version of the PDF, at the same place on the page.
  async function reopen(pdf: Uint8Array) {
    const box = viewer.pdfViewer.container, { scrollLeft, scrollTop } = box, scale = viewer.pdfViewer.currentScaleValue;
    const ready = new Promise<void>((ok) => viewer.eventBus.on('documentinit', () => ok(), { once: true }));
    await viewer.open({ data: pdf.slice(), filename: name }); // a copy, as the viewer takes what it's given
    await ready;
    viewer.pdfViewer.currentScaleValue = scale;
    box.scrollTo(scrollLeft, scrollTop);
    viewer._mergedDocumentNeedsSaving = true;
  }

  function button(id: string, label: string, icon: string, before: Element | null, parent = before!.parentElement!) {
    const b = d.createElement('button'), svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${icon}</svg>`;
    Object.assign(b, { id, type: 'button', className: 'toolbarButton', title: label, ariaLabel: label });
    b.style.setProperty('--icon', `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
    parent.insertBefore(b, before);
    return b;
  }
  const style = new w.CSSStyleSheet(); // the viewer's page allows no <style> but its own
  style.replaceSync(`
    #petEditText::before, #petSaveCopy::before { mask-image: var(--icon); }
    .petEditing .page, .petEditing .page * { cursor: text !important; }
    .petMark, .petLine { position: absolute; z-index: 20; box-sizing: border-box; border-radius: 3px; outline: 2px solid #b8862e; }
    .petMark { pointer-events: none; background: rgb(184 134 46 / 0.12); }
    .petLine { padding: 0 3px; border: 0; background: #fff; color: #000; color-scheme: light; field-sizing: content; }`);
  d.adoptedStyleSheets.push(style);
  const text = textEditing(w, viewer, { current, reopen, pagesChanged: reordered, say, button });

  // True once the file is written. If it can't be, the edits stay in the window and still count as unsaved.
  async function save(): Promise<boolean> {
    if (!(await text.finish())) return false; // it has said why
    const pages = reordered();
    let pdf: Uint8Array;
    try {
      pdf = await current();
      await invoke('save_pdf', pdf);
    } catch (e) {
      console.error(e);
      viewer._mergedDocumentNeedsSaving = true;
      say(`Couldn't save. Is ${name} open in another program?`, 8000);
      return false;
    }
    if (pages) {
      await reopen(pdf); // carry on from the new pages
      d.getElementById('viewsManagerStatusUndoCloseButton')?.click(); // its "Undo" was for the old ones
    }
    viewer._mergedDocumentNeedsSaving = false;
    say('Saved');
    return true;
  }
  let saving: Promise<boolean> | null = null; // one at a time, however often it's asked for
  const saveOnce = () => (saving ??= save().finally(() => (saving = null)));
  onSave = async () => void (await saveOnce());

  const copyIcon = '<path d="M5.5 4.5v-3h8v10h-3M2.5 4.5h8v10h-8z" fill="none" stroke="#000" stroke-width="1.3"/><path d="M6.5 7v5M4 9.5h5" stroke="#000" stroke-width="1.3"/>';
  const saveButton = d.getElementById('downloadButton')!;
  button('petSaveCopy', 'Save a copy…', copyIcon, saveButton.nextElementSibling, saveButton.parentElement!).addEventListener('click', () =>
    saveNew(askWhere(`${stem} (copy).pdf`), async () => {
      if (!(await text.finish())) throw new Error('the line being typed could not be changed');
      return current();
    }));

  // Pages › Manage › Export selected. It makes the viewer count this PDF's edits as saved too. They aren't.
  viewer.eventBus.on('saveextractedpages', () => {
    exported = askWhere(`${stem} (pages).pdf`);
    if (viewer._annotationStorageModified) viewer._mergedDocumentNeedsSaving = true;
  });

  // Closing the window asks about unsaved changes.
  win.onCloseRequested((e) => {
    if (!dirty()) return;
    e.preventDefault();
    $('unsaved-text').textContent = `Save your changes to ${name}?`;
    if (!unsaved.open) unsaved.showModal();
  });
  $('cancel').onclick = () => unsaved.close();
  $('discard').onclick = () => win.destroy();
  $('save').onclick = async () => {
    unsaved.close();
    if (await saveOnce()) win.destroy();
  };

  // Another PDF dropped here gets a window of its own. The viewer would swap it in, and Save would then write it
  // over this one; its "Open" would do the same, so that's off.
  for (const type of ['dragover', 'drop'] as const) {
    w.addEventListener(type, (e) => {
      if (!e.dataTransfer || !hasPdf(e.dataTransfer)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (type === 'drop') openPdfs(e.dataTransfer);
    }, true);
  }
  d.getElementById('secondaryOpenFile')!.hidden = true;
  w.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey && e.key.toLowerCase() === 'o')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

frame.src = '/pdfjs/web/viewer.html';
try {
  const [name, data, w] = await Promise.all([win.title(), invoke<ArrayBuffer>('read_pdf'), loaded]);
  await w.PDFViewerApplication.initializedPromise;
  start(w, name);
  await w.PDFViewerApplication.open({ data: new Uint8Array(data), filename: name });
} catch (e) {
  console.error(e);
  say("Couldn't open that PDF. Try dropping it on the pet again.", 60_000);
}
