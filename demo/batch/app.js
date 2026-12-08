// Atelier PDF: a list of PDFs (kept in the browser's private file system,
// OPFS, when it is available, so they stay after a reload), a JavaScript
// editor, the output of the code, which runs in a worker (runner.js) with
// pdfplumber.js, and a preview of the file clicked: its pages drawn by
// pdf.js (from a CDN; the browser's own viewer when pdf.js cannot load) or
// the text pdfplumber.js extracts. Nothing leaves the browser.

import { highlight } from "./highlight.js";

const CODE_KEY = "pdfplumber-atelier-code";
const EXAMPLE_URL = new URL("exemple-siret.js", import.meta.url);
const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/";

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat("fr-FR");
const size = (n) => (n < 1e6 ? `${nf.format(Math.max(1, Math.round(n / 1e3)))} ko` : `${(n / 1e6).toFixed(1).replace(".", ",")} Mo`);
const seconds = (ms) => `${(ms / 1000).toFixed(1).replace(".", ",")} s`;

/** @type {Map<string, File>} path -> file */
const files = new Map();
let example = "";
let worker = null;
let ready = false;
let running = false;
let runStart = 0;
let timer = 0;

// ---------------------------------------------------------------- storage

/** The PDFs in OPFS, under pdfs/, by path; null when OPFS is unusable (the
 * files are then kept in memory only). */
const store = {
  dir: null,
  async init() {
    try {
      const root = await navigator.storage.getDirectory();
      this.dir = await root.getDirectoryHandle("pdfs", { create: true });
      // a write must work too (createWritable is missing in some browsers)
      const probe = await this.dir.getFileHandle(".probe", { create: true });
      const w = await probe.createWritable();
      await w.close();
      await this.dir.removeEntry(".probe");
    } catch {
      this.dir = null;
    }
  },
  async list() {
    const out = [];
    async function walk(dir, prefix) {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "directory") await walk(handle, `${prefix}${name}/`);
        else out.push([prefix + name, await handle.getFile()]);
      }
    }
    if (this.dir) await walk(this.dir, "");
    return out;
  },
  async parent(path, create) {
    const parts = path.split("/");
    let dir = this.dir;
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create });
    return [dir, parts.at(-1)];
  },
  async put(path, file) {
    if (!this.dir) return file;
    const [dir, name] = await this.parent(path, true);
    const handle = await dir.getFileHandle(name, { create: true });
    const w = await handle.createWritable();
    await w.write(file);
    await w.close();
    return handle.getFile();
  },
  async remove(path) {
    if (!this.dir) return;
    try {
      const [dir, name] = await this.parent(path, false);
      await dir.removeEntry(name);
    } catch {}
  },
  async clear() {
    if (!this.dir) return;
    for await (const name of this.dir.keys()) await this.dir.removeEntry(name, { recursive: true });
  },
};

// ---------------------------------------------------------------- files

const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);
const safe = (path) =>
  path
    .split("/")
    .filter((p) => p && p !== "." && p !== "..")
    .join("/");

async function addFiles(list) {
  let added = 0;
  let skipped = 0;
  for (const { file, path } of list) {
    if (!isPdf(file)) {
      skipped++;
      continue;
    }
    const p = safe(path || file.webkitRelativePath || file.name) || file.name;
    try {
      files.set(p, await store.put(p, file));
    } catch {
      files.set(p, file); // storage full: in memory only
    }
    added++;
  }
  render();
  if (added) toast(`${added} PDF ajouté${added > 1 ? "s" : ""}`);
  if (skipped) toast(`${skipped} fichier${skipped > 1 ? "s" : ""} ignoré${skipped > 1 ? "s" : ""} (pas un PDF)`);
}

function render() {
  const paths = [...files.keys()].sort((a, b) => a.localeCompare(b, "fr", { numeric: true }));
  const items = [];
  let folder = null;
  for (const path of paths) {
    const cut = path.lastIndexOf("/");
    const dir = cut >= 0 ? path.slice(0, cut) : "";
    if (dir !== folder) {
      folder = dir;
      if (dir) items.push(li("folder", `📁 ${dir}/`));
    }
    const file = files.get(path);
    const item = li(dir ? "file nested" : "file", `📄 ${path.slice(cut + 1)}`);
    item.title = path;
    item.dataset.path = path;
    if (path === shown?.path) item.classList.add("selected");
    item.addEventListener("click", () => preview(path));
    if (dir) item.style.paddingLeft = "28px";
    const s = document.createElement("span");
    s.className = "size";
    s.textContent = size(file.size);
    const x = document.createElement("button");
    x.className = "x";
    x.textContent = "✕";
    x.title = "Retirer";
    x.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (path === shown?.path) closePreview();
      files.delete(path);
      await store.remove(path);
      render();
    });
    item.append(s, x);
    items.push(item);
  }
  $("tree").replaceChildren(...items);
  $("empty-files").hidden = files.size > 0;
  const total = [...files.values()].reduce((n, f) => n + f.size, 0);
  $("file-count").textContent = files.size ? `${files.size} · ${size(total)}` : "";
  $("clear-files").disabled = !files.size || running;
}

function li(cls, text) {
  const item = document.createElement("li");
  item.className = cls;
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = text;
  item.append(name);
  return item;
}

/** Files of a drop, folders included (read recursively). */
async function droppedFiles(dataTransfer) {
  const entries = [...dataTransfer.items].filter((i) => i.kind === "file").map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...dataTransfer.files].map((file) => ({ file }));
  const out = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: prefix + file.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (let batch; (batch = await new Promise((res, rej) => reader.readEntries(res, rej))).length; )
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
    }
  }
  for (const entry of entries) await walk(entry, "");
  return out;
}

for (const id of ["pick-files", "pick-folder"])
  $(id).addEventListener("change", async (event) => {
    await addFiles([...event.target.files].map((file) => ({ file })));
    event.target.value = "";
  });

$("clear-files").addEventListener("click", async () => {
  if (!confirm(`Retirer les ${files.size} fichiers ?`)) return;
  closePreview();
  files.clear();
  await store.clear();
  render();
});

let dragDepth = 0;
const zone = $("dropzone");
const hasFiles = (event) => event.dataTransfer?.types.includes("Files");
addEventListener("dragenter", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  zone.classList.add("over");
});
addEventListener("dragover", (event) => hasFiles(event) && event.preventDefault());
addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    zone.classList.remove("over");
  }
});
addEventListener("drop", async (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  zone.classList.remove("over");
  await addFiles(await droppedFiles(event.dataTransfer));
});

// ---------------------------------------------------------------- editor

const editor = $("editor");
const colored = $("highlight");

/** Draws the colored copy of the code under the textarea (highlight.js). */
function recolor() {
  // a final newline needs a character after it to take up its line
  colored.replaceChildren(highlight(editor.value + (editor.value.endsWith("\n") ? " " : "")));
  syncScroll();
}
function syncScroll() {
  colored.scrollTop = editor.scrollTop;
  colored.scrollLeft = editor.scrollLeft;
}
function setCode(code) {
  editor.value = code;
  recolor();
}

editor.addEventListener("input", () => {
  localStorage.setItem(CODE_KEY, editor.value);
  recolor();
});
editor.addEventListener("scroll", syncScroll);
editor.addEventListener("keydown", (event) => {
  if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    if (!document.execCommand("insertText", false, "  ")) editor.setRangeText("  ", editor.selectionStart, editor.selectionEnd, "end");
  } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    run();
  }
});

$("example").addEventListener("click", () => {
  if (editor.value.trim() && editor.value !== example && !confirm("Remplacer le code actuel par l'exemple SIRET ?")) return;
  setCode(example);
  localStorage.setItem(CODE_KEY, example);
});
$("copy-code").addEventListener("click", () => copy(editor.value, "Code copié"));

// ---------------------------------------------------------------- run

function startWorker() {
  ready = false;
  worker = new Worker(new URL("runner.js", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.type === "ready") {
      ready = true;
      if (!running) status("Prêt · Ctrl+Entrée pour exécuter");
      buttons();
    } else if (data.type === "log") {
      print(data.level, data.text, data.table);
    } else if (data.type === "download") {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([data.content], { type: data.mime }));
      a.download = data.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      print("info", `↓ ${data.name} téléchargé`);
    } else if (data.type === "done") {
      finish(data.ok ? "Terminé" : "Erreur");
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    print("error", `Le moteur n'a pas pu démarrer : ${event.message || "erreur inconnue"}`);
    if (running) finish("Erreur");
  };
}

function run() {
  if (running || !ready) return;
  running = true;
  runStart = performance.now();
  clearOutput();
  status("Exécution… 0 s");
  timer = setInterval(() => status(`Exécution… ${Math.floor((performance.now() - runStart) / 1000)} s`), 1000);
  buttons();
  const list = [...files.keys()]
    .sort((a, b) => a.localeCompare(b, "fr", { numeric: true }))
    .map((path) => {
      const file = files.get(path);
      return { name: path.split("/").at(-1), path, size: file.size, file };
    });
  worker.postMessage({ type: "run", code: editor.value, files: list });
}

function finish(word) {
  if (!running) return;
  running = false;
  clearInterval(timer);
  status(`${word} en ${seconds(performance.now() - runStart)}`);
  buttons();
}

function stop() {
  if (!running) return;
  worker.terminate();
  print("warn", "■ Arrêté");
  finish("Arrêté");
  startWorker();
}

$("run").addEventListener("click", run);
$("stop").addEventListener("click", stop);

function buttons() {
  $("run").disabled = running || !ready;
  $("stop").hidden = !running;
  $("clear-files").disabled = !files.size || running;
}

function status(text) {
  $("status").textContent = text;
}

/** What the output shows, for a rich copy: { level, text, table? }. */
let printed = [];

function print(level, text, table) {
  printed.push({ level, text, table });
  const out = $("output");
  const line = document.createElement("span");
  if (level !== "log") line.className = level;
  line.textContent = text + "\n";
  const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 4;
  out.append(line);
  if (atBottom) out.scrollTop = out.scrollHeight;
}

function clearOutput() {
  printed = [];
  $("output").replaceChildren();
}

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The output as HTML for Word, Excel, LibreOffice or Google Docs:
 * console.table as real tables, the other lines as paragraphs. */
function outputHtml() {
  const font = "font-family:Calibri,Arial,sans-serif;font-size:10pt";
  const td = `${font};border:1px solid #a6a6a6;padding:2pt 5pt;vertical-align:top`;
  // a number, a file name...: on one line (a SIRET cut in two is unreadable)
  const oneLine = (c) => !/\s/.test(c) && c.length <= 40;
  // long numbers (SIRET...) and numbers with leading zeros stay text in a
  // spreadsheet: Excel (mso-number-format) and LibreOffice (sdnum) would
  // otherwise show 5,52101E+13 or drop the zeros
  const asText = (c) => /^\d{8,}$/.test(c) || /^0\d+$/.test(c);
  const cell = (tag, c, extra = "") =>
    `<${tag}${oneLine(c) ? " nowrap" : ""}${asText(c) ? ' sdnum="1036;0;@"' : ""} style="${td}${oneLine(c) ? ";white-space:nowrap" : ""}${asText(c) ? ";mso-number-format:'\\@'" : ""}${extra}">${esc(c)}</${tag}>`;
  const colors = { error: "#c00000", warn: "#9c5700", info: "#595959" };
  const parts = printed.map(({ level, text, table }) => {
    if (table) {
      // a column whose cells all hold on one line gets the width they need
      // (Word and LibreOffice size columns by their content otherwise)
      const width = table.cols.map((c, i) => {
        const cells = [c, ...table.rows.map((r) => r[i])];
        return cells.every(oneLine) ? Math.ceil(Math.max(...cells.map((x) => x.length)) * 5.8 + 14) : 0;
      });
      const cols = width.map((w) => (w ? `<col width="${Math.round(w * 4 / 3)}" style="width:${w}pt">` : "<col>")).join("");
      const head = table.cols.map((c, i) => cell("th", c, `;background:#f2f2f2;text-align:left;font-weight:bold${width[i] ? `;width:${width[i]}pt` : ""}`)).join("");
      const rows = table.rows.map((r) => `<tr>${r.map((c) => cell("td", c)).join("")}</tr>`).join("");
      return `<table style="border-collapse:collapse;${font}"><colgroup>${cols}</colgroup><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table><p style="${font};margin:0">&nbsp;</p>`;
    }
    const color = colors[level] ? `;color:${colors[level]}` : "";
    return `<p style="${font};margin:0 0 4pt${color}">${esc(text).replace(/\n/g, "<br>")}</p>`;
  });
  return `<html><body><!--StartFragment-->${parts.join("")}<!--EndFragment--></body></html>`;
}

$("copy-output").addEventListener("click", () => copy($("output").textContent, "Sortie copiée", outputHtml()));
$("clear-output").addEventListener("click", clearOutput);

// ---------------------------------------------------------------- preview

let pdfjs = null; // Promise of the pdf.js module, or of null when it cannot load
let shown = null; // { path, doc?, url?, text?, observer? }
let textWorker = null;
let textId = 0;
const textWaiters = new Map();

function loadPdfjs() {
  pdfjs ??= import(/* @vite-ignore */ PDFJS + "build/pdf.min.mjs").then(
    (lib) => {
      lib.GlobalWorkerOptions.workerSrc = PDFJS + "build/pdf.worker.min.mjs";
      return lib;
    },
    () => null,
  );
  return pdfjs;
}

/** The text of each page, from pdfplumber.js in a worker of its own (a run
 * of the code may be going on in the other). */
function extractText(file) {
  if (!textWorker) {
    textWorker = new Worker(new URL("runner.js", import.meta.url), { type: "module" });
    textWorker.onmessage = ({ data }) => {
      if (data.type !== "text") return;
      textWaiters.get(data.id)?.(data);
      textWaiters.delete(data.id);
    };
  }
  const id = ++textId;
  return new Promise((resolve) => {
    textWaiters.set(id, resolve);
    textWorker.postMessage({ type: "text", id, file });
  });
}

function closePreview() {
  if (!shown) return;
  shown.observer?.disconnect();
  shown.doc?.destroy();
  if (shown.url) URL.revokeObjectURL(shown.url);
  shown = null;
  $("preview").hidden = true;
  document.querySelector(".app").classList.remove("previewing");
  for (const li of document.querySelectorAll("#tree li.selected")) li.classList.remove("selected");
}

async function preview(path) {
  const file = files.get(path);
  if (!file) return;
  if (shown?.path === path) return;
  const textMode = shown && !$("preview-text").hidden;
  closePreview();
  const current = (shown = { path });
  for (const li of document.querySelectorAll("#tree li")) li.classList.toggle("selected", li.dataset.path === path);
  document.querySelector(".app").classList.add("previewing");
  $("preview").hidden = false;
  $("preview-name").textContent = path.split("/").at(-1);
  $("preview-name").title = path;
  $("preview-info").textContent = size(file.size);
  $("preview-text").textContent = "";
  setView(textMode ? "text" : "pages");

  const pages = $("preview-pages");
  pages.replaceChildren(message("Chargement…"));
  const lib = await loadPdfjs();
  if (current !== shown) return;
  if (!lib) {
    // no pdf.js (offline, CDN blocked): the browser's own viewer
    current.url = URL.createObjectURL(file);
    const frame = document.createElement("iframe");
    frame.src = current.url;
    frame.title = path;
    const box = document.createElement("div");
    box.className = "page";
    box.style.height = "100%";
    box.append(frame);
    pages.replaceChildren(box);
    return;
  }
  try {
    const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    if (current !== shown) return doc.destroy();
    current.doc = doc;
    $("preview-info").textContent = `${doc.numPages} page${doc.numPages > 1 ? "s" : ""} · ${size(file.size)}`;
    drawPages(current, pages);
  } catch (error) {
    if (current === shown) pages.replaceChildren(message(`Aperçu impossible : ${error.message}`));
  }
}

/** One box per page, as wide as the panel; a page is drawn when it scrolls
 * into view, at the width its box has then. */
async function drawPages(current, pages) {
  const { doc } = current;
  const boxes = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    if (current !== shown) return;
    const base = page.getViewport({ scale: 1 });
    const box = document.createElement("div");
    box.className = "page";
    box.style.aspectRatio = `${base.width} / ${base.height}`;
    const label = document.createElement("span");
    label.className = "page-label";
    label.textContent = `${n} / ${doc.numPages}`;
    box.append(label);
    box.page = page;
    boxes.push(box);
    if (n === 1) pages.replaceChildren();
    pages.append(box);
  }
  current.observer = new IntersectionObserver(
    (seen) => {
      for (const { target, isIntersecting } of seen) {
        if (!isIntersecting || target.drawn) continue;
        target.drawn = true;
        const page = target.page;
        const scale = (target.clientWidth / page.getViewport({ scale: 1 }).width) * Math.min(devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        target.prepend(canvas);
        page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise.then(
          () => (target.dataset.drawn = "1"),
          () => {},
        );
      }
    },
    { root: pages, rootMargin: "400px 0px" },
  );
  for (const box of boxes) current.observer.observe(box);
}

function message(text) {
  const p = document.createElement("p");
  p.className = "message";
  p.textContent = text;
  return p;
}

async function setView(view) {
  $("view-pages").setAttribute("aria-pressed", String(view === "pages"));
  $("view-text").setAttribute("aria-pressed", String(view === "text"));
  $("preview-pages").hidden = view !== "pages";
  $("preview-text").hidden = view !== "text";
  $("copy-text").hidden = view !== "text";
  const current = shown;
  if (view !== "text" || !current || current.text !== undefined) return;
  current.text = null;
  $("preview-text").textContent = "Extraction du texte avec pdfplumber.js…";
  const result = await extractText(files.get(current.path));
  if (current !== shown) return;
  current.text = result.error
    ? result.error
    : result.pages.map((t, i) => `──────── page ${i + 1} / ${result.pages.length} ────────\n${t}`).join("\n\n");
  if (!result.error && !result.pages.some((t) => t.trim())) current.text = "(aucun texte : PDF scanné ou sans caractères)";
  $("preview-text").textContent = current.text;
}

$("view-pages").addEventListener("click", () => setView("pages"));
$("view-text").addEventListener("click", () => setView("text"));
$("preview-close").addEventListener("click", closePreview);
$("copy-text").addEventListener("click", () => copy($("preview-text").textContent, "Texte copié"));
addEventListener("keydown", (event) => {
  if (event.key === "Escape" && shown && document.activeElement !== editor) closePreview();
});

// ---------------------------------------------------------------- misc

/** Copies `text`, and `html` with it when given (what Word pastes). */
async function copy(text, done, html) {
  try {
    if (html && typeof ClipboardItem !== "undefined")
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]);
    else await navigator.clipboard.writeText(text);
  } catch {
    // no asynchronous clipboard (or not allowed): a copy event fills it
    const fill = (event) => {
      event.preventDefault();
      event.clipboardData.setData("text/plain", text);
      if (html) event.clipboardData.setData("text/html", html);
    };
    document.addEventListener("copy", fill, { once: true });
    document.execCommand("copy");
    document.removeEventListener("copy", fill);
  }
  toast(done);
}

let toastTimer = 0;
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 1800);
}

// ---------------------------------------------------------------- start

startWorker();
try {
  const res = await fetch(EXAMPLE_URL);
  if (!res.ok) throw new Error(res.statusText);
  example = await res.text();
} catch {
  example = "for (const f of files) console.log(f.path);\n";
}
setCode(localStorage.getItem(CODE_KEY) ?? example);
await store.init();
for (const [path, file] of await store.list()) files.set(path, file);
render();
$("storage-note").textContent = store.dir
  ? "Les PDF restent dans ce navigateur (rien n'est envoyé) et sont gardés après un rechargement."
  : "Les PDF restent dans ce navigateur (rien n'est envoyé) ; ils seront à rajouter après un rechargement.";
