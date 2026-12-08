// Worker of the batch page (batch.js): opens each PDF with pdfplumber.js and
// runs the user's script on it, away from the page, so that a slow or
// endless script never freezes it (the page stops a run by terminating this
// worker). The engine runs in this worker's own thread (worker: false).
//
// Messages in:
//   { type: "run", code, files: File[] }   run `traiter(doc)` on each file
//   { type: "text", file: File }           the text of each page of a file
// Messages out:
//   { type: "log", level, file?, text }    console output of the script
//   { type: "start", index }               file `index` is being processed
//   { type: "result", index, rows, ms }    rows returned for file `index`
//   { type: "error", index, message, ms }  file `index` failed
//   { type: "done" } / { type: "fatal", message }
//   { type: "text", pages: string[] } / { type: "text-error", message }
import * as pdfplumber from "../pdfplumber/index.js";

const lib = new URL("../pdfplumber/", import.meta.url);
pdfplumber.configure({
  wasm: new URL("pdfplumber.wasm", lib).href,
  cmaps: { baseUrl: new URL("cmaps/", lib).href },
  worker: false,
});

const post = (message) => postMessage(message);

function show(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v)) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The line of the user's script in an error's stack, or null. The code is
 * compiled with `new Function`, whose own header shifts the lines by an
 * amount that depends on the browser: measured once by `probe`. */
const FRAME = /(?:<anonymous>|> Function|> eval):(\d+):\d+/;
let shift = null;
function lineOf(error) {
  if (shift === null) {
    try {
      new Function('"use strict";\nthrow new Error("probe");')();
    } catch (e) {
      const m = FRAME.exec(String(e?.stack));
      shift = m ? Number(m[1]) - 1 : NaN; // the probe throws where line 1 of a script would be
    }
  }
  const m = FRAME.exec(String(error?.stack));
  const line = m ? Number(m[1]) - shift : NaN;
  return Number.isFinite(line) && line > 0 ? line : null;
}

function describe(error) {
  const base = error instanceof Error ? `${error.name}: ${error.message}` : `Erreur : ${show(error)}`;
  const line = lineOf(error);
  return line ? `${base} (ligne ${line} du script)` : base;
}

/** Rows as the page shows them: plain objects of cloneable values. */
function rows(value) {
  if (value === undefined || value === null) return [{}];
  const list = Array.isArray(value) ? value : [value];
  return list.map((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return { resultat: plain(row) };
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)]));
  });
}
function plain(v) {
  if (v === null || v === undefined) return "";
  if (["string", "number", "boolean"].includes(typeof v)) return v;
  return show(v);
}

async function withDocument(file, fn) {
  const pdf = await pdfplumber.open(file);
  try {
    return await fn(pdf);
  } finally {
    await pdf.close();
    await pdf.release();
  }
}

async function run(code, files) {
  let current = null; // name of the file being processed, for the logs
  const log =
    (level) =>
    (...args) =>
      post({ type: "log", level, file: current, text: args.map(show).join(" ") });
  const scriptConsole = {
    log: log("log"),
    info: log("log"),
    debug: log("log"),
    warn: log("warn"),
    error: log("error"),
    table: log("log"),
  };

  let traiter;
  try {
    const factory = new Function(
      "console",
      "pdfplumber",
      `"use strict";\n${code}\n;return typeof traiter === "function" ? traiter : null;`,
    );
    traiter = factory(scriptConsole, pdfplumber);
  } catch (error) {
    post({ type: "fatal", message: `Le script ne se compile pas. ${describe(error)}` });
    return;
  }
  if (!traiter) {
    post({ type: "fatal", message: "Le script doit définir une fonction `async function traiter(doc) { ... }`." });
    return;
  }

  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    current = file.name;
    post({ type: "start", index });
    const t0 = performance.now();
    try {
      const value = await withDocument(file, async (pdf) => {
        const pages = await pdf.pages;
        const doc = {
          nom: file.name,
          taille: file.size,
          pdf,
          pages,
          async texte(options) {
            const out = [];
            for (const page of pages) out.push(await page.extractText(options));
            return out.join("\n\n");
          },
        };
        return traiter(doc);
      });
      let out = rows(value);
      try {
        structuredClone(out);
      } catch {
        out = JSON.parse(JSON.stringify(out));
      }
      post({ type: "result", index, rows: out, ms: performance.now() - t0 });
    } catch (error) {
      post({ type: "error", index, message: describe(error), ms: performance.now() - t0 });
    }
  }
  post({ type: "done" });
}

async function text(file) {
  try {
    const pages = await withDocument(file, async (pdf) => {
      const out = [];
      for (const page of await pdf.pages) out.push(await page.extractText());
      return out;
    });
    post({ type: "text", pages });
  } catch (error) {
    post({ type: "text-error", message: describe(error) });
  }
}

onmessage = ({ data }) => {
  if (data.type === "run") run(data.code, data.files);
  else if (data.type === "text") text(data.file);
};
post({ type: "ready" });
