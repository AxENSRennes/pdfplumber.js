// Worker of the Atelier page (app.js): runs the user's code with
// pdfplumber.js, away from the page, so that a slow or endless script never
// freezes it (the page stops a run by terminating this worker). The engine
// runs in this worker's own thread (worker: false).
//
// The code is the body of an async function, so it can use `await` and
// `return`, with these in scope:
//   files          [{ name, path, size, file }]: the PDFs of the page
//   open(f, opts)  pdfplumber.open() of a file of `files` (or of a Blob...)
//   pdfplumber     the whole pdfplumber.js module
//   download(name, content, type?)  saves a file (text, CSV...) from the page
//   console        log, info, warn, error, table: written to the output
//
// Messages in:  { type: "run", code, files: [{ name, path, size, file }] }
//               { type: "text", id, file }   the text of each page (preview)
// Messages out: { type: "ready" }, { type: "log", level, text, table? },
//               (table: { cols, rows } of a console.table, for a rich copy)
//               { type: "download", name, content, mime },
//               { type: "done", ok }, { type: "text", id, pages?, error? }
import * as pdfplumber from "../pdfplumber/index.js";

const lib = new URL("../pdfplumber/", import.meta.url);
pdfplumber.configure({
  wasm: new URL("pdfplumber.wasm", lib).href,
  cmaps: { baseUrl: new URL("cmaps/", lib).href },
  worker: false,
});

const AsyncFunction = (async () => {}).constructor;
const post = (message) => postMessage(message);

// ---------------------------------------------------------------- formatting

function show(value, pretty = false) {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  if (typeof value === "function") return `[fonction ${value.name || "anonyme"}]`;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    const replacer = (_, v) => (typeof v === "bigint" ? String(v) : v);
    const short = JSON.stringify(value, replacer);
    if (short === undefined) return String(value);
    return pretty && short.length > 100 ? JSON.stringify(value, replacer, 2) : short;
  } catch {
    return String(value);
  }
}

const cell = (v) => (v === undefined || v === null ? "" : typeof v === "string" ? v : show(v)).replace(/\s+/g, " ").trim();
const cut = (s) => (s.length > 80 ? s.slice(0, 79) + "…" : s);

/** console.table: the log message, whose text has aligned columns (readable
 * when copied as text), and the table itself (cells in full) for a copy
 * that Word or Excel shows as a table. */
function table(data) {
  const rows = Array.isArray(data) ? data : Object.values(data ?? {});
  if (!rows.length) return { type: "log", level: "log", text: "(tableau vide)" };
  const objects = rows.map((r) => (r !== null && typeof r === "object" && !Array.isArray(r) ? r : { valeur: r }));
  const cols = [...new Set(objects.flatMap((r) => Object.keys(r)))];
  const cells = objects.map((r) => cols.map((c) => cell(r[c])));
  const lines = [cols, ...cells.map((l) => l.map(cut))];
  const width = cols.map((_, i) => Math.max(...lines.map((l) => [...l[i]].length)));
  const fmt = (l) => l.map((s, i) => s + " ".repeat(width[i] - [...s].length)).join("  ").trimEnd();
  const text = [fmt(lines[0]), width.map((w) => "─".repeat(w)).join("  "), ...lines.slice(1).map(fmt)].join("\n");
  return { type: "log", level: "log", text, table: { cols, rows: cells } };
}

// ---------------------------------------------------------------- errors

/** The line of the user's code in an error's stack, or null. `new
 * AsyncFunction` adds a header whose length depends on the browser: measured
 * once by throwing from line 1 of a probe. */
const FRAME = /(?:<anonymous>|> (?:Async)?Function|> eval):(\d+):\d+/;
let shift = null;
async function measureShift() {
  try {
    await new AsyncFunction('"use strict";\nthrow new Error("probe");')();
  } catch (e) {
    const m = FRAME.exec(String(e?.stack));
    shift = m ? Number(m[1]) - 1 : NaN;
  }
}

function describe(error) {
  if (!(error instanceof Error)) return `Erreur : ${show(error)}`;
  const m = FRAME.exec(String(error.stack));
  const line = m ? Number(m[1]) - shift : NaN;
  const where = Number.isFinite(line) && line > 0 ? ` (ligne ${line})` : "";
  return `${error.name}: ${error.message}${where}`;
}

// ---------------------------------------------------------------- run

async function run(code, files) {
  if (shift === null) await measureShift();
  const log =
    (level, pretty = true) =>
    (...args) =>
      post({ type: "log", level, text: args.map((a) => show(a, pretty)).join(" ") });
  const scriptConsole = {
    log: log("log"),
    info: log("log"),
    debug: log("log"),
    dir: log("log"),
    warn: log("warn"),
    error: log("error"),
    table: (data) => post(table(data)),
  };
  const open = (f, options) => pdfplumber.open(f?.file instanceof Blob ? f.file : f, options);
  const download = (name, content, mime = "text/plain;charset=utf-8") => {
    const body = content instanceof Blob || typeof content === "string" ? content : show(content, true);
    post({ type: "download", name: String(name), content: body, mime });
  };

  let fn;
  try {
    fn = new AsyncFunction("files", "open", "pdfplumber", "download", "console", `"use strict";\n${code}`);
  } catch (error) {
    post({ type: "log", level: "error", text: `Le code ne se compile pas. ${error.name}: ${error.message}` });
    post({ type: "done", ok: false });
    return;
  }
  try {
    const value = await fn(files, open, pdfplumber, download, scriptConsole);
    if (value !== undefined) {
      const isRows = Array.isArray(value) && value.length && value.every((v) => v && typeof v === "object" && !Array.isArray(v));
      post({ type: "log", level: "info", text: "→ valeur renvoyée :" });
      post(isRows ? table(value) : { type: "log", level: "log", text: show(value, true) });
    }
    post({ type: "done", ok: true });
  } catch (error) {
    post({ type: "log", level: "error", text: describe(error) });
    post({ type: "done", ok: false });
  }
}

async function text(id, file) {
  try {
    const pdf = await pdfplumber.open(file);
    try {
      const pages = [];
      for (const page of await pdf.pages) pages.push(await page.extractText());
      post({ type: "text", id, pages });
    } finally {
      await pdf.close();
      await pdf.release();
    }
  } catch (error) {
    post({ type: "text", id, error: `${error.name}: ${error.message}` });
  }
}

onmessage = ({ data }) => {
  if (data.type === "run") run(data.code, data.files);
  else if (data.type === "text") text(data.id, data.file);
};
post({ type: "ready" });
