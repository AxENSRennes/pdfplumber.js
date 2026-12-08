// The batch page: a list of PDFs, a script, and a table of what the script
// returned for each PDF. The script runs in a worker (runner.js) with
// pdfplumber.js; this file only handles the page. Nothing leaves the
// browser: files are read by the worker, the script is kept in localStorage.

const STORAGE_KEY = "pdfplumber-batch-script";
const DEFAULT_SCRIPT_URL = new URL("script-siret.js", import.meta.url);

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat("fr-FR");
const kb = (n) => (n < 1e6 ? `${nf.format(Math.max(1, Math.round(n / 1e3)))} ko` : `${(n / 1e6).toFixed(1).replace(".", ",")} Mo`);
const seconds = (ms) => `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
const plural = (n, one, many = one + "s") => `${nf.format(n)} ${n === 1 ? one : many}`;

/** @type {{ file: File, path: string, state: string, rows?: object[], error?: string, ms?: number }[]} */
let entries = [];
let defaultScript = "";
let running = false;
let runStart = 0;
let runEntries = [];
let worker = null;
let workerReady = false;

// ---------------------------------------------------------------- worker

function startWorker() {
  workerReady = false;
  worker = new Worker(new URL("runner.js", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }) => onWorkerMessage(data);
  worker.onerror = (event) => {
    event.preventDefault();
    setStatus(`Le moteur n'a pas pu démarrer : ${event.message || "erreur inconnue"}`, true);
    if (running) finishRun(true);
  };
}

function onWorkerMessage(msg) {
  switch (msg.type) {
    case "ready":
      workerReady = true;
      if (!running) setStatus(entries.length ? "Prêt." : "Prêt. Ajoutez des PDF pour commencer.");
      updateButtons();
      break;
    case "log":
      appendLog(msg.level, msg.file ? `[${msg.file}] ${msg.text}` : msg.text);
      break;
    case "start": {
      const e = runEntries[msg.index];
      e.state = "run";
      renderFileRow(e);
      setStatus(`Traitement ${msg.index + 1} / ${runEntries.length} : ${e.path}`);
      break;
    }
    case "result":
    case "error": {
      const e = runEntries[msg.index];
      e.ms = msg.ms;
      if (msg.type === "result") {
        e.state = "ok";
        e.rows = msg.rows;
      } else {
        e.state = "err";
        e.error = msg.message;
        appendLog("error", `[${e.path}] ${msg.message}`);
      }
      renderFileRow(e);
      setProgress(msg.index + 1, runEntries.length);
      renderResults();
      break;
    }
    case "fatal":
      appendLog("error", msg.message);
      setStatus(msg.message, true);
      finishRun(false, true);
      break;
    case "done":
      finishRun(false);
      break;
  }
}

// ---------------------------------------------------------------- files

const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);
const keyOf = (file, path) => `${path}\u0000${file.size}\u0000${file.lastModified}`;

function addFiles(list) {
  const known = new Set(entries.map((e) => keyOf(e.file, e.path)));
  let added = 0;
  let skipped = 0;
  for (const { file, path } of list) {
    if (!isPdf(file)) {
      skipped++;
      continue;
    }
    const p = path || file.webkitRelativePath || file.name;
    if (known.has(keyOf(file, p))) continue;
    known.add(keyOf(file, p));
    entries.push({ file, path: p, state: "wait" });
    added++;
  }
  entries.sort((a, b) => a.path.localeCompare(b.path, "fr", { numeric: true }));
  renderFiles();
  if (skipped) toast(`${plural(skipped, "fichier ignoré", "fichiers ignorés")} (pas un PDF)`);
  else if (added) toast(`${plural(added, "PDF ajouté", "PDF ajoutés")}`);
}

function renderFiles() {
  const body = $("files").tBodies[0];
  body.replaceChildren(...entries.map((e, i) => fileRow(e, i)));
  $("files-wrap").hidden = !entries.length;
  $("empty-files").hidden = !!entries.length;
  const total = entries.reduce((n, e) => n + e.file.size, 0);
  $("file-count").textContent = entries.length ? `${plural(entries.length, "PDF")} · ${kb(total)}` : "";
  updateButtons();
  if (workerReady && !running) setStatus(entries.length ? "Prêt." : "Prêt. Ajoutez des PDF pour commencer.");
}

function fileRow(e, i) {
  const tr = document.createElement("tr");
  e.row = tr;
  const cells = [
    td(String(i + 1), "num"),
    td(e.path, "name"),
    td(kb(e.file.size), "num"),
    td("", "state"),
  ];
  const actions = td("", "row-actions");
  const show = button("Texte", () => showText(e));
  const remove = button("Retirer", () => {
    entries = entries.filter((x) => x !== e);
    renderFiles();
    renderResults();
  });
  remove.dataset.role = "remove";
  actions.append(show, remove);
  tr.append(...cells, actions);
  renderFileRow(e);
  return tr;
}

function renderFileRow(e) {
  if (!e.row) return;
  const state = e.row.cells[3];
  const labels = { wait: "", queued: "en attente", run: "en cours…", ok: "traité", err: "erreur" };
  state.textContent = labels[e.state] + (e.ms !== undefined && e.state !== "run" ? ` (${seconds(e.ms)})` : "");
  state.className = `state ${{ ok: "ok", err: "err", run: "run" }[e.state] ?? ""}`;
  state.title = e.error ?? "";
  e.row.querySelector("[data-role=remove]").disabled = running;
}

function td(text, cls) {
  const cell = document.createElement("td");
  cell.textContent = text;
  if (cls) cell.className = cls;
  return cell;
}

function button(label, onclick) {
  const b = document.createElement("button");
  b.className = "link";
  b.textContent = label;
  b.addEventListener("click", onclick);
  return b;
}

/** Files of a drop, folders included (read recursively). */
async function droppedFiles(dataTransfer) {
  const items = [...dataTransfer.items].filter((i) => i.kind === "file");
  const entriesOf = items.map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entriesOf.length) return [...dataTransfer.files].map((file) => ({ file }));
  const out = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: prefix + file.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  }
  for (const entry of entriesOf) await walk(entry, "");
  return out;
}

// ---------------------------------------------------------------- text view

let textWorker = null;
let textToken = 0;

function showText(e) {
  const token = ++textToken;
  $("textview-title").textContent = e.path;
  $("textview-body").textContent = "Extraction du texte…";
  $("textview").showModal();
  if (!textWorker) textWorker = new Worker(new URL("runner.js", import.meta.url), { type: "module" });
  textWorker.onmessage = ({ data }) => {
    if (token !== textToken || data.type === "ready") return;
    if (data.type === "text") {
      const text = data.pages.map((t, i) => `──────── page ${i + 1} / ${data.pages.length} ────────\n${t}`).join("\n\n");
      $("textview-body").textContent = text.trim() ? text : "(aucun texte : PDF scanné ou sans caractères)";
    } else {
      $("textview-body").textContent = data.message;
    }
  };
  textWorker.postMessage({ type: "text", file: e.file });
}

// ---------------------------------------------------------------- script

const editor = $("editor");

async function loadScript() {
  try {
    const res = await fetch(DEFAULT_SCRIPT_URL);
    if (!res.ok) throw new Error(res.statusText);
    defaultScript = await res.text();
  } catch (error) {
    defaultScript = "async function traiter(doc) {\n  return { pages: doc.pages.length };\n}\n";
    appendLog("warn", `Le script SIRET n'a pas pu être chargé (${error.message}).`);
  }
  const saved = localStorage.getItem(STORAGE_KEY);
  editor.value = saved ?? defaultScript;
  scriptNote();
}

function scriptNote() {
  const modified = editor.value !== defaultScript;
  $("script-note").textContent = modified ? "Script modifié, enregistré dans ce navigateur" : "Script SIRET d'origine";
  $("reset-script").disabled = !modified;
}

editor.addEventListener("input", () => {
  if (editor.value === defaultScript) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, editor.value);
  scriptNote();
});

editor.addEventListener("keydown", (event) => {
  if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    document.execCommand("insertText", false, "  ") ||
      editor.setRangeText("  ", editor.selectionStart, editor.selectionEnd, "end");
  } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    if (!$("run").disabled) runAll();
  }
});

$("reset-script").addEventListener("click", () => {
  if (!confirm("Remplacer le script actuel par le script SIRET d'origine ?")) return;
  editor.value = defaultScript;
  localStorage.removeItem(STORAGE_KEY);
  scriptNote();
});

$("copy-script").addEventListener("click", () => copy(editor.value, "Script copié"));

// ---------------------------------------------------------------- run

function runAll() {
  if (running || !entries.length) return;
  if (!worker) startWorker();
  running = true;
  runStart = performance.now();
  runEntries = [...entries];
  for (const e of runEntries) {
    e.state = "queued";
    delete e.rows;
    delete e.error;
    delete e.ms;
    renderFileRow(e);
  }
  $("log").replaceChildren();
  setProgress(0, runEntries.length);
  $("progress").hidden = false;
  renderResults();
  updateButtons();
  setStatus(`Traitement de ${plural(runEntries.length, "fichier")}…`);
  worker.postMessage({ type: "run", code: editor.value, files: runEntries.map((e) => e.file) });
}

function finishRun(stopped, fatal = false) {
  if (!running) return;
  running = false;
  for (const e of runEntries) {
    if (e.state === "queued" || e.state === "run") e.state = "wait";
    renderFileRow(e);
  }
  if (stopped) {
    worker?.terminate();
    startWorker();
  }
  const ms = performance.now() - runStart;
  const done = runEntries.filter((e) => e.state === "ok" || e.state === "err");
  const errors = done.filter((e) => e.state === "err").length;
  const empty = done.filter((e) => e.state === "ok" && e.rows.every(isEmptyRow)).length;
  if (!fatal) {
    const parts = [`${plural(done.length, "fichier traité", "fichiers traités")} en ${seconds(ms)}`];
    if (empty) parts.push(`${nf.format(empty)} sans résultat`);
    if (errors) parts.push(plural(errors, "erreur"));
    setStatus((stopped ? "Arrêté. " : "Terminé. ") + parts.join(", ") + ".");
    appendLog("log", `— ${parts.join(", ")}.`);
  }
  if (done.length === 0) $("progress").hidden = true;
  renderResults();
  updateButtons();
}

$("run").addEventListener("click", runAll);
$("stop").addEventListener("click", () => finishRun(true));

function updateButtons() {
  $("run").disabled = running || !entries.length || !workerReady;
  $("stop").hidden = !running;
  $("clear-files").disabled = running || !entries.length;
  for (const id of ["pick-files", "pick-folder"]) $(id).disabled = running;
  for (const e of entries) if (e.row) e.row.querySelector("[data-role=remove]").disabled = running;
}

function setStatus(text, error = false) {
  $("run-status").textContent = text;
  $("run-status").classList.toggle("err", error);
}

function setProgress(done, total) {
  $("bar").style.width = total ? `${(100 * done) / total}%` : "0";
}

function appendLog(level, text) {
  const log = $("log");
  const line = document.createElement("span");
  if (level !== "log") line.className = level;
  line.textContent = text + "\n";
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
  log.append(line);
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// ---------------------------------------------------------------- results

const isEmptyRow = (row) => Object.values(row).every((v) => v === "" || v === 0);

/** One object per result row, "fichier" first, "erreur" for failed files. */
function resultRows() {
  const out = [];
  for (const e of runEntries) {
    if (e.state === "ok") for (const row of e.rows) out.push({ fichier: e.path, ...row });
    else if (e.state === "err") out.push({ fichier: e.path, erreur: e.error });
  }
  return out;
}

function columnsOf(rows) {
  const cols = new Set(["fichier"]);
  for (const row of rows) for (const k of Object.keys(row)) if (k !== "erreur") cols.add(k);
  if (rows.some((r) => "erreur" in r)) cols.add("erreur");
  return [...cols];
}

function renderResults() {
  const rows = resultRows();
  const table = $("results");
  const cols = columnsOf(rows);
  const head = document.createElement("thead");
  const htr = document.createElement("tr");
  for (const c of cols) {
    const th = document.createElement("th");
    th.textContent = c;
    htr.append(th);
  }
  head.append(htr);
  const body = document.createElement("tbody");
  for (const row of rows) {
    const tr = document.createElement("tr");
    if ("erreur" in row) tr.className = "failed";
    else if (isEmptyRow({ ...row, fichier: "" })) tr.className = "empty-row";
    for (const c of cols) {
      const v = row[c] ?? "";
      tr.append(td(String(v), c === "fichier" ? "name" : typeof v === "number" || /^\d[\d ]*$/.test(v) ? "mono" : ""));
    }
    body.append(tr);
  }
  table.replaceChildren(...(rows.length ? [head, body] : []));
  $("result-count").textContent = rows.length ? plural(rows.length, "ligne") : "";
  for (const id of ["copy-tsv", "copy-json", "download-csv"]) $(id).disabled = !rows.length;
}

const cellText = (v) => String(v ?? "").replace(/[\t\r\n]+/g, " ");

function toTsv(rows) {
  const cols = columnsOf(rows);
  return [cols, ...rows.map((r) => cols.map((c) => r[c]))].map((line) => line.map(cellText).join("\t")).join("\n");
}

/** CSV for Excel in French: ";" separators, UTF-8 BOM, and long numbers
 * (SIRET...) written as ="..." so that Excel keeps every digit. */
function toCsv(rows) {
  const cols = columnsOf(rows);
  const cell = (v) => {
    const s = String(v ?? "");
    if (/^\d{11,}$/.test(s) || /^0\d+$/.test(s)) return `="${s}"`;
    return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "﻿" + [cols, ...rows.map((r) => cols.map((c) => r[c]))].map((line) => line.map(cell).join(";")).join("\r\n") + "\r\n";
}

$("copy-tsv").addEventListener("click", () => copy(toTsv(resultRows()), "Tableau copié"));
$("copy-json").addEventListener("click", () => copy(JSON.stringify(resultRows(), null, 2), "JSON copié"));
$("copy-log").addEventListener("click", () => copy($("log").textContent, "Journal copié"));
$("download-csv").addEventListener("click", () => {
  const blob = new Blob([toCsv(resultRows())], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `resultats-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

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

$("textview-close").addEventListener("click", () => $("textview").close());
$("textview-copy").addEventListener("click", () => copy($("textview-body").textContent, "Texte copié"));

for (const id of ["pick-files", "pick-folder"])
  $(id).addEventListener("change", (event) => {
    addFiles([...event.target.files].map((file) => ({ file })));
    event.target.value = "";
  });

$("clear-files").addEventListener("click", () => {
  entries = [];
  runEntries = [];
  renderFiles();
  renderResults();
  $("progress").hidden = true;
});

// drag and drop anywhere on the page
let dragDepth = 0;
const zone = $("dropzone");
addEventListener("dragenter", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  dragDepth++;
  zone.classList.add("over");
});
addEventListener("dragover", (event) => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    zone.classList.remove("over");
  }
});
addEventListener("drop", async (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  dragDepth = 0;
  zone.classList.remove("over");
  if (running) {
    toast("Attendez la fin du traitement pour ajouter des fichiers");
    return;
  }
  addFiles(await droppedFiles(event.dataTransfer));
});

await loadScript();
renderFiles();
startWorker();
