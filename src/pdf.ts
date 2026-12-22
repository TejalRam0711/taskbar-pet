import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { hasPdf, openPdfs } from './pdfs';

// The PDF editor window: Mozilla's pdf.js viewer in a frame (scripts/get-pdfjs.ps1 puts it in public/pdfjs), left
// as it is apart from Save, which writes to the file you dropped instead of downloading a copy.

// The parts of the viewer's PDFViewerApplication used here.
type Viewer = {
  initializedPromise: Promise<void>;
  open(args: { data: Uint8Array; filename: string }): Promise<void>;
  downloadOrSave(): Promise<void>; // the Save button and Ctrl+S
  downloadManager: { download(data: Uint8Array | undefined, url: string, name: string, edited?: boolean): void };
  eventBus: { on(event: string, listener: () => void): void };
  pdfDocument?: { annotationStorage: { size: number } };
  pdfThumbnailViewer?: { hasStructuralChanges(): boolean }; // pages moved or deleted
  pdfViewer?: { _layerProperties?: { annotationEditorUIManager?: { endCurrentEditing(): void } } };
  _annotationStorageModified?: boolean;
  _mergedDocumentNeedsSaving?: boolean;
};
type ViewerWindow = Window & { PDFViewerApplication: Viewer; PDFViewerApplicationOptions: { set(name: string, value: unknown): void } };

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
      enableScripting: false, // scripts inside a PDF don't run
      externalLinkTarget: 2, // links go to a new window, which Rust hands to your browser
    };
    for (const [name, value] of Object.entries(options)) w.PDFViewerApplicationOptions.set(name, value);
    ok(w);
  }, { once: true }),
);

function start(w: ViewerWindow, name: string) {
  const viewer = w.PDFViewerApplication;
  const pagesChanged = () => !!viewer.pdfThumbnailViewer?.hasStructuralChanges() || !!viewer._mergedDocumentNeedsSaving;

  // True once the file is written. If it can't be, the edits stay in the window and still count as unsaved.
  async function save(): Promise<boolean> {
    const pages = pagesChanged(), edits = pages || !!viewer.pdfDocument?.annotationStorage.size;
    const manager = viewer.downloadManager, download = manager.download;
    let bytes: Uint8Array | undefined, edited: boolean | undefined;
    manager.download = (data, _url, _name, isEdited) => void ([bytes, edited] = [data, isEdited]);
    try {
      await produce();
    } finally {
      manager.download = download;
    }
    try {
      // When it can't put the edits in, the viewer hands over the original: that must not pass for saved.
      if (!bytes?.length || (edits && !edited)) throw new Error('the viewer made no edited PDF');
      await invoke('save_pdf', bytes);
    } catch (e) {
      console.error(e);
      viewer._mergedDocumentNeedsSaving = true;
      say(`Couldn't save. Is ${name} open in another program?`, 8000);
      return false;
    }
    if (pages) {
      await viewer.open({ data: bytes, filename: name }); // carry on from the new pages
      w.document.getElementById('viewsManagerStatusUndoCloseButton')?.click(); // its "Undo" was for the old ones
    }
    say('Saved');
    return true;
  }
  let saving: Promise<boolean> | null = null; // one at a time, however often it's asked for
  const saveOnce = () => (saving ??= save().finally(() => (saving = null)));
  onSave = async () => void (await saveOnce());

  // Exporting some pages to a new PDF makes the viewer count this one's edits as saved too. They aren't.
  viewer.eventBus.on('saveextractedpages', () => {
    if (viewer._annotationStorageModified) viewer._mergedDocumentNeedsSaving = true;
  });

  // Closing the window asks about unsaved changes, counting text you're still typing.
  const dirty = () => {
    viewer.pdfViewer?._layerProperties?.annotationEditorUIManager?.endCurrentEditing();
    return pagesChanged() || !!viewer._annotationStorageModified;
  };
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
  w.document.getElementById('secondaryOpenFile')!.hidden = true;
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
