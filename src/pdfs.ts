// PDFs dropped on the pet, or on an open editor, each open in an editor window of their own (pdf.html). A page gets
// a dropped file's contents but not where it is. WebView2 does tell the app, when the page posts it the file, so
// Rust opens the window (lib.rs, open_posted_pdfs) and Save can write back to the file.
type Host = { chrome: { webview: { postMessageWithAdditionalObjects(message: string, files: File[]): void } } };

export const isPdf = (f: File) => /\.pdf$/i.test(f.name);
export const hasPdf = (dt: DataTransfer) => [...dt.items].some((i) => i.type === 'application/pdf'); // no names until it's dropped
// The message has to be text: Tauri's own listener comes first and fails on anything else, which ends the matter.
// (It logs a "JSON error" for this one, as it isn't one of its calls. That's harmless.)
export const openPdfs = (dt: DataTransfer) =>
  (window as unknown as Host).chrome.webview.postMessageWithAdditionalObjects('open PDFs', [...dt.files].filter(isPdf));
