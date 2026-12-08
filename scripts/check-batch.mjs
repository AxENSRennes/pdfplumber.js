#!/usr/bin/env node
// Drives the Atelier page of the built demo (demo/batch/, built by
// scripts/build-demo.mjs) in real browsers: serves the folder under
// /pdfplumber.js/ as GitHub Pages does, adds generated PDFs through the file
// picker, runs the SIRET example and checks the SIRET it prints for each,
// checks the preview of a file (its pages, its text), checks that the files
// are still there after a reload (OPFS), then checks
// code that does not compile, code that throws (the line is reported), a
// returned value, download(), and stopping an endless script. Any console
// error fails the run. Needs no network (without it, the preview shows the
// browser's own PDF viewer instead of pdf.js).
//
//   node scripts/check-batch.mjs [--dir demo/dist] [--browsers chromium,firefox,webkit]
//                                [--screenshots DIR]
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { chromium, firefox, webkit } from "playwright";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const ROOT = resolve(new URL("..", import.meta.url).pathname);
const DIR = resolve(opt("--dir", join(ROOT, "demo/dist")));
const BROWSERS = opt("--browsers", "chromium,firefox,webkit").split(",");
const SHOTS = opt("--screenshots");
const BASE = "/pdfplumber.js/";

if (!existsSync(join(DIR, "batch/index.html"))) {
  console.error(`check-batch: ${DIR}/batch/index.html is missing: run \`node scripts/build-demo.mjs\` first`);
  process.exit(1);
}

// ---------------------------------------------------------------- PDFs

/** A PDF whose pages show `lines` (one array of strings per page) in
 * Helvetica; strings are PDF literal-string bodies (\240 is a no-break
 * space in WinAnsi). */
function pdf(pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", null, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"];
  const kids = [];
  for (const lines of pages) {
    const content = `BT /F1 11 Tf 14 TL 50 780 Td ${lines.map((l) => `(${l}) '`).join(" ")} ET`;
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** The 14-digit SIRET with SIREN `siren` and the first NIC from `nic` up
 * whose Luhn key is right. */
function siret(siren, nic = 1) {
  const luhn = (s) =>
    [...s].reverse().reduce((n, c, i) => {
      let d = Number(c) * (i % 2 ? 2 : 1);
      return n + (d > 9 ? d - 9 : d);
    }, 0) %
      10 ===
    0;
  for (let n = nic; ; n++) {
    const s = siren + String(n).padStart(5, "0");
    if (luhn(s)) return s;
  }
}
const spaced = (s, sep = " ") => `${s.slice(0, 3)}${sep}${s.slice(3, 6)}${sep}${s.slice(6, 9)}${sep}${s.slice(9)}`;

const A = siret("732829320", 70);
const B = siret("552100554", 10);
const C = siret("443061841", 20);
const D = siret("380129866", 40);
const BAD = A.slice(0, 13) + String((Number(A[13]) + 1) % 10); // wrong key
const POSTE = "35600000000001"; // La Poste: digit sum a multiple of 5

const CASES = [
  { name: "01-libelle.pdf", pages: [["FACTURE 2026-001", "Societe Exemple SAS", `SIRET : ${spaced(A)}`, "Total TTC : 1 200,00 EUR"]], siret: A, label: "oui" },
  { name: "02-points.pdf", pages: [["Devis", `N SIRET ${spaced(B, ".")}`]], siret: B, label: "oui" },
  { name: "03-sans-libelle.pdf", pages: [["Fournisseur", `Identifiant ${B}`, "Tel +33 1 23 45 67 89"]], siret: B, label: "non" },
  { name: "04-code-postal.pdf", pages: [[`Siret: ${C} 75008 Paris`]], siret: C, label: "oui" },
  { name: "05-deux-pages.pdf", pages: [[`Client : ${spaced(D)}`], ["Mentions legales", `SIRET\\240${spaced(A, "\\240")}`]], siret: A, label: "oui", all: `${A} ${D}`, page: 2 },
  { name: "06-iban-seul.pdf", pages: [["IBAN FR76 3000 6000 0112 3456 7890 189", `Numero ${BAD}`]], siret: "", all: "" },
  { name: "07-la-poste.pdf", pages: [[`SIRET ${spaced(POSTE)}`]], siret: POSTE, label: "oui" },
  { name: "08-vide.pdf", pages: [[]], siret: "", all: "" },
  { name: "09-casse.pdf", bytes: Buffer.from("ceci n'est pas un PDF"), error: true },
];

const pdfDir = join(tmpdir(), `check-batch-${process.pid}`);
mkdirSync(pdfDir, { recursive: true });
const files = CASES.map((c) => {
  const path = join(pdfDir, c.name);
  writeFileSync(path, c.bytes ?? pdf(c.pages));
  return path;
});

// ---------------------------------------------------------------- server

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (!path.startsWith(BASE)) return res.writeHead(404).end();
  let file = normalize(join(DIR, path.slice(BASE.length)));
  if (!file.startsWith(DIR)) return res.writeHead(403).end();
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${server.address().port}${BASE}batch/`;

let failures = 0;
function check(ok, what, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${!ok && detail ? `: ${detail}` : ""}`);
  if (!ok) failures++;
}

const output = (page) => page.locator("#output").textContent();
const runCode = async (page, code) => {
  if (code !== undefined) await page.locator("#editor").fill(code);
  await page.click("#run");
  await page.waitForFunction(() => document.getElementById("stop").hidden && !document.getElementById("run").disabled, null, { timeout: 120_000 });
  return output(page);
};

/** The rows of the first text table (console.table) in `text`, cut at the
 * columns of its header. */
function parseTable(text) {
  const lines = text.split("\n");
  const at = lines.findIndex((l, i) => /^─/.test(lines[i + 1] ?? ""));
  if (at < 0) return [];
  const header = lines[at];
  const cols = [...header.matchAll(/\S+/g)].map((m) => ({ name: m[0], start: m.index }));
  const rows = [];
  for (const line of lines.slice(at + 2)) {
    if (!line.trim() || !/^\S/.test(line) || line.includes(" / ")) break;
    rows.push(Object.fromEntries(cols.map((c, i) => [c.name, line.slice(c.start, cols[i + 1]?.start).trim()])));
  }
  return rows;
}

const engines = { chromium, firefox, webkit };
for (const name of BROWSERS) {
  console.log(name);
  const browser = await engines[name].launch();
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", (d) => d.accept());
  const isReady = () => page.waitForFunction(() => document.getElementById("status").textContent.startsWith("Prêt"), null, { timeout: 60_000 });
  try {
    await page.goto(URL_);
    await isReady();
    check(true, "engine ready");

    await page.setInputFiles("#pick-files", files);
    await page.waitForFunction((n) => document.querySelectorAll("#tree li.file").length === n, CASES.length, { timeout: 30_000 });
    check(true, `${CASES.length} files listed`);

    // the SIRET example
    const out = await runCode(page);
    const byFile = Object.fromEntries(parseTable(out).map((r) => [r.fichier, r]));
    for (const c of CASES) {
      const r = byFile[c.name];
      if (!r) {
        check(false, `${c.name}: a row`, out.slice(0, 400));
        continue;
      }
      const all = (c.all ?? c.siret ?? "").split(" ").filter(Boolean);
      const want = { siret: c.siret ?? "", page: c.siret ? String(c.page ?? 1) : "", autres: all.slice(1).join(" ") };
      const got = { siret: r.siret, page: r.page, autres: r.autres };
      check(JSON.stringify(got) === JSON.stringify(want), `${c.name}: ${c.siret || "no SIRET"}`, `${JSON.stringify(got)} != ${JSON.stringify(want)}`);
    }
    check(/09-casse\.pdf : .*Root/.test(out), "broken file reported", out);
    check(out.includes("6 / 9 PDF avec un SIRET"), "summary line");
    check((await page.locator("#status").textContent()).startsWith("Terminé"), "status");

    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.waitForFunction(() => document.getElementById("toast").hidden, null, { timeout: 5_000 });
      check(await page.locator("#stop").isHidden(), "no stop button when idle");
      await page.screenshot({ path: join(SHOTS, `batch-${name}.png`) });
    }

    // the preview: pages drawn by pdf.js (from a CDN), or the browser's own
    // viewer without network; the text pdfplumber.js extracts
    await page.locator("#tree li.file", { hasText: "05-deux-pages" }).click();
    await page
      .waitForFunction(() => document.querySelector("#preview-pages .page[data-drawn], #preview-pages iframe"), null, { timeout: 30_000 })
      .then(
        () => check(true, "preview shows the pages"),
        () => check(false, "preview shows the pages"),
      );
    check((await page.locator("#tree li.selected").textContent()).includes("05-deux-pages"), "previewed file selected");
    await page.click("#view-text");
    await page.waitForFunction((a) => document.getElementById("preview-text").textContent.replace(/\s/g, "").includes(`SIRET${a}`), A, { timeout: 30_000 }).then(
      () => check(true, "preview text"),
      async () => check(false, "preview text", await page.locator("#preview-text").textContent()),
    );
    check(await page.locator("#copy-text").isVisible(), "copy button in text view");
    await page.click("#preview-close");
    check(await page.locator("#preview").isHidden(), "preview closed");

    // the files and the code stay after a reload
    await page.locator("#editor").fill("// gardé\nreturn files.length;");
    await page.reload();
    await isReady();
    await page.waitForFunction((n) => document.querySelectorAll("#tree li.file").length === n, CASES.length, { timeout: 30_000 }).then(
      () => check(true, "files kept after a reload"),
      () => check(false, "files kept after a reload"),
    );
    check((await page.locator("#editor").inputValue()).startsWith("// gardé"), "code kept after a reload");
    check((await runCode(page)).includes("→ valeur renvoyée :\n9"), "returned value");

    // code that does not compile
    check((await runCode(page, "for (const f of files) {\n")).startsWith("Le code ne se compile pas."), "syntax error reported");

    // code that throws: its line is reported, after its output
    const thrown = await runCode(page, "// ligne 1\nconsole.log('avant');\nconst x = null;\nx.y;\n");
    check(/^avant\nTypeError: .*\(ligne 4\)/.test(thrown), "runtime error with its line", thrown);

    // console.table of a returned array, download()
    const [download, tabled] = await Promise.all([
      page.waitForEvent("download"),
      runCode(page, "download('liste.csv', files.map((f) => f.name).join('\\n'));\nreturn files.slice(0, 2).map((f) => ({ nom: f.name, taille: f.size }));"),
    ]);
    check(download.suggestedFilename() === "liste.csv" && readFileSync(await download.path(), "utf8").startsWith("01-libelle.pdf\n"), "download()");
    check(parseTable(tabled)[1]?.nom === "02-points.pdf", "returned rows as a table", tabled);

    // an endless script is stopped
    await page.locator("#editor").fill("for (;;) {}");
    await page.click("#run");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("Exécution"), null, { timeout: 10_000 });
    await page.click("#stop");
    await isReady();
    check((await page.locator("#status").textContent()).startsWith("Prêt") && (await output(page)).includes("Arrêté"), "endless script stopped, engine restarted");

    // the example comes back
    await page.click("#example");
    check((await page.locator("#editor").inputValue()).includes("function siretValide"), "example button");

    // emptying the list empties the storage
    await page.click("#clear-files");
    // the list is drawn again once the storage is emptied
    await page.waitForFunction(() => !document.querySelector("#tree li"), null, { timeout: 30_000 });
    await page.reload();
    await isReady();
    check((await page.locator("#tree li").count()) === 0, "file list emptied");

    check(errors.length === 0, "no console error", errors.join(" | "));
  } catch (error) {
    check(false, "run", error.stack);
  } finally {
    await browser.close();
  }
}

server.close();
console.log(failures ? `${failures} failure(s)` : "all checks passed");
process.exit(failures ? 1 : 0);
