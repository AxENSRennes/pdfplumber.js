#!/usr/bin/env node
// Drives the batch page of the built demo (demo/batch/, built by
// scripts/build-demo.mjs) in real browsers: serves the folder under
// /pdfplumber.js/ as GitHub Pages does, adds generated PDFs through the file
// picker, runs the default SIRET script and checks the SIRET found in each,
// then checks a script that does not compile, a script that throws (the
// line is reported), stopping an endless script, the text view and the CSV
// download. Any console error fails the run. Needs no network.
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

const results = (page) =>
  page.evaluate(() => {
    const t = document.getElementById("results");
    const cols = [...t.querySelectorAll("thead th")].map((th) => th.textContent);
    return [...t.querySelectorAll("tbody tr")].map((tr) => Object.fromEntries([...tr.cells].map((c, i) => [cols[i], c.textContent])));
  });
const status = (page) => page.locator("#run-status").textContent();
const waitIdle = (page, timeout = 120_000) =>
  page.waitForFunction(() => document.getElementById("stop").hidden && !document.getElementById("run").disabled, null, { timeout });
const setScript = (page, code) => page.locator("#editor").fill(code);

const engines = { chromium, firefox, webkit };
for (const name of BROWSERS) {
  console.log(name);
  const browser = await engines[name].launch();
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", (d) => d.accept());
  try {
    await page.goto(URL_);
    await page.waitForFunction(() => document.getElementById("run-status").textContent.startsWith("Prêt"), null, { timeout: 60_000 });
    check(true, "engine ready");

    await page.setInputFiles("#pick-files", files);
    check((await page.locator("#files tbody tr").count()) === CASES.length, `${CASES.length} files listed`);

    // default script
    await page.click("#run");
    await waitIdle(page);
    const rows = await results(page);
    const byFile = Object.fromEntries(rows.map((r) => [r.fichier, r]));
    for (const c of CASES) {
      const r = byFile[c.name];
      if (!r) {
        check(false, `${c.name}: a row`);
        continue;
      }
      if (c.error) {
        check(!!r.erreur, `${c.name}: error reported`, JSON.stringify(r));
        continue;
      }
      const want = { siret: c.siret, tous_les_siret: c.all ?? c.siret };
      if (c.label) want.apres_mot_siret = c.label;
      if (c.page) want.page = String(c.page);
      const got = Object.fromEntries(Object.keys(want).map((k) => [k, r[k]]));
      check(JSON.stringify(got) === JSON.stringify(want), `${c.name}: ${c.siret || "no SIRET"}`, `${JSON.stringify(got)} != ${JSON.stringify(want)}`);
    }
    const s = await status(page);
    check(/Terminé\. 9 fichiers traités .*2 sans résultat, 1 erreur\./.test(s), "summary", s);

    // CSV download keeps every digit for Excel
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#download-csv")]);
    const csv = readFileSync(await download.path(), "utf8");
    check(csv.startsWith("﻿fichier;siret;") && csv.includes(`;="${A}";`), "CSV for Excel", csv.slice(0, 120));

    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `batch-${name}.png`), fullPage: true });
    }

    // text view
    await page.locator("#files tbody tr").first().getByText("Texte").click();
    await page.waitForFunction((a) => document.getElementById("textview-body").textContent.includes(a), spaced(A), { timeout: 30_000 });
    check(true, "text view");
    await page.click("#textview-close");

    // a script that does not compile
    await setScript(page, "async function traiter(doc) {\n  return {\n}\n");
    await page.click("#run");
    await waitIdle(page);
    check((await status(page)).startsWith("Le script ne se compile pas."), "syntax error reported", await status(page));

    // a script that throws: the line is reported, other files go on
    await setScript(page, "// line 1\nasync function traiter(doc) {\n  if (doc.nom.startsWith('02')) null.x;\n  console.log('ok', doc.pages.length);\n  return { pages: doc.pages.length };\n}\n");
    await page.click("#run");
    await waitIdle(page);
    const thrown = await results(page);
    const failed = thrown.find((r) => r.fichier === "02-points.pdf");
    check(/TypeError.*\(ligne 3 du script\)/.test(failed?.erreur ?? ""), "runtime error with its line", failed?.erreur);
    check(thrown.find((r) => r.fichier === "05-deux-pages.pdf")?.pages === "2", "other files still run");
    check((await page.locator("#log").textContent()).includes("[01-libelle.pdf] ok 1"), "console.log in the journal");

    // an endless script is stopped
    await setScript(page, "async function traiter(doc) {\n  for (;;) {}\n}\n");
    await page.click("#run");
    await page.waitForFunction(() => document.getElementById("run-status").textContent.startsWith("Traitement 1 /"), null, { timeout: 30_000 });
    await page.click("#stop");
    await page.waitForFunction(() => document.getElementById("run-status").textContent.startsWith("Arrêté."), null, { timeout: 10_000 });
    check(true, "endless script stopped");
    await page.waitForFunction(() => !document.getElementById("run").disabled, null, { timeout: 60_000 });
    check(true, "engine restarted");

    // the reset brings the SIRET script back
    await page.click("#reset-script");
    check((await page.locator("#editor").inputValue()).includes("function siretValide"), "reset script");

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
