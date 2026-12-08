// Atelier PDF: a list of PDFs (kept in the browser's private file system,
// OPFS, when it is available, so they stay after a reload), a JavaScript
// editor, and the output of the code, which runs in a worker (runner.js)
// with pdfplumber.js. Nothing leaves the browser.

const CODE_KEY = "pdfplumber-atelier-code";
const EXAMPLE_URL = new URL("exemple-siret.js", import.meta.url);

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
    if (dir) item.style.paddingLeft = "28px";
    const s = document.createElement("span");
    s.className = "size";
    s.textContent = size(file.size);
    const x = document.createElement("button");
    x.className = "x";
    x.textContent = "✕";
    x.title = "Retirer";
    x.addEventListener("click", async () => {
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

editor.addEventListener("input", () => localStorage.setItem(CODE_KEY, editor.value));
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
  editor.value = example;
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
      print(data.level, data.text);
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
  $("output").replaceChildren();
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

function print(level, text) {
  const out = $("output");
  const line = document.createElement("span");
  if (level !== "log") line.className = level;
  line.textContent = text + "\n";
  const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 4;
  out.append(line);
  if (atBottom) out.scrollTop = out.scrollHeight;
}

$("copy-output").addEventListener("click", () => copy($("output").textContent, "Sortie copiée"));
$("clear-output").addEventListener("click", () => $("output").replaceChildren());

// ---------------------------------------------------------------- misc

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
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
editor.value = localStorage.getItem(CODE_KEY) ?? example;
await store.init();
for (const [path, file] of await store.list()) files.set(path, file);
render();
$("storage-note").textContent = store.dir
  ? "Les PDF restent dans ce navigateur (rien n'est envoyé) et sont gardés après un rechargement."
  : "Les PDF restent dans ce navigateur (rien n'est envoyé) ; ils seront à rajouter après un rechargement.";
