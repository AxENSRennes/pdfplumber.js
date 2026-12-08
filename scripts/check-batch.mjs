#!/usr/bin/env node
// Drives the Atelier page of the built demo (demo/batch/, built by
// scripts/build-demo.mjs) in real browsers: serves the folder under
// /pdfplumber.js/ as GitHub Pages does, adds generated PDFs through the file
// picker (after checking the syntax colors of the editor), runs the SIRET
// example and checks the company and number it
// prints for each (Air France left out, scanned PDFs reported),
// checks the preview of a file (its pages, its text), checks that the files
// are still there after a reload (OPFS), then checks
// code that does not compile, code that throws (the line is reported), a
// returned value, download(), and stopping an endless script. Any console
// error fails the run. Needs no network (without it, the preview shows the
// browser's own PDF viewer instead of pdf.js).
//
//   node scripts/check-batch.mjs [--dir demo/dist] [--browsers chromium,firefox,webkit]
//                                [--screenshots DIR]
//
// The generated PDFs are written to a temporary folder, removed at the end
// unless KEEP_PDFS is set.
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
 * Helvetica; strings are PDF literal-string bodies in WinAnsi (\\351 is
 * "é"). A page "image" is a scan: one picture and no text. */
function pdf(pages) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x00\xff\xff\x00\nendstream",
  ];
  const kids = [];
  for (const lines of pages) {
    const content =
      lines === "image" ? "q 495 0 0 742 50 50 cm /Im1 Do Q" : `BT /F1 11 Tf 14 TL 50 780 Td ${lines.map((l) => `(${l}) '`).join(" ")} ET`;
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents ${objects.length} 0 R >>`,
    );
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

const cleTva = (siren) => String((12 + 3 * (Number(siren) % 97)) % 97).padStart(2, "0");

// fictitious companies, set out as the training agreements the page is for
const S1 = siret("552100554", 10);
const S2 = siret("443061841", 20);
const S3 = siret("380129866", 40);
const S4 = siret("732829320", 70);
const TVA_SIREN = "303265045";
const TVA = `FR${cleTva(TVA_SIREN)}${TVA_SIREN}`;
const ORGANISME = [
  "Entre les soussign\\351s :",
  "Soci\\351t\\351 AIR France SIRET 420 495 178 00014, soci\\351t\\351 anonyme au capital social",
  "126.748.775 euros, immatricul\\351e au RCS de Bobigny sous le num\\351ro 420 495 178, code APE 5110 Z,",
  "enregistr\\351 sous le n\\260 11-95-0369395 aupr\\350s du pr\\351fet de r\\351gion",
  "",
];
const DENOMMEE = (name) => `Ci-apr\\350s d\\351nomm\\351e ${name},`;

const CASES = [
  { name: "01-acme.pdf", pages: [[...ORGANISME, DENOMMEE("ACME Transports"), `SIRET ${S1}`, "72 Rue des Lilas, 76620 Le Havre, France"]], want: ["ACME Transports", S1, "SIRET"] },
  { name: "02-bernard.pdf", pages: [[...ORGANISME, DENOMMEE("BERNARD & Co"), `SIRET ${S2}`, "14 Rue de la Paix"]], want: ["BERNARD & Co", S2, "SIRET"] },
  { name: "03-incomplet.pdf", pages: [[...ORGANISME, DENOMMEE("HELIX"), "SIRET ou N\\260 TVA Intracommunautaire :790 151 716 00", "A\\351roport, 44346 Bouguenais,"]], want: ["HELIX", "79015171600", "SIRET incomplet"] },
  { name: "04-tva.pdf", pages: [[...ORGANISME, DENOMMEE("Delta SARL"), `N\\260 TVA : ${TVA.slice(0, 4)} ${TVA_SIREN}`]], want: ["Delta SARL", TVA, "TVA intracom."] },
  { name: "05-code-postal.pdf", pages: [[DENOMMEE("Omega"), `Siret : ${spaced(S3)} 75008 Paris`]], want: ["Omega", S3, "SIRET"] },
  { name: "06-deux-pages.pdf", pages: [ORGANISME, [DENOMMEE("Kappa"), `Identifiant ${S4}`]], want: ["Kappa", S4, "SIRET"] },
  { name: "07-air-france-seul.pdf", pages: [ORGANISME], want: ["?", "", "aucun numéro"] },
  { name: "08-photo.pdf", pages: ["image"], want: ["", "", "PHOTO (pas de texte)"] },
  { name: "09-casse.pdf", bytes: Buffer.from("ceci n'est pas un PDF"), want: ["", "", /^illisible : .*Root/] },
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
    if (!line.trim() || !/^\S/.test(line)) break;
    rows.push(Object.fromEntries(cols.map((c, i) => [c.name, line.slice(c.start, cols[i + 1]?.start).trim()])));
  }
  return rows;
}

const engines = { chromium, firefox, webkit };
for (const name of BROWSERS) {
  console.log(name);
  const browser = await engines[name].launch();
  const context = await browser.newContext({ acceptDownloads: true, permissions: name === "chromium" ? ["clipboard-read", "clipboard-write"] : [], viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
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

    // syntax colors: the colored copy holds the same text as the editor,
    // at the same place, and scrolls with it
    const colors = await page.evaluate(() => {
      const editor = document.getElementById("editor");
      const hl = document.getElementById("highlight");
      const kinds = [...new Set([...hl.querySelectorAll("span")].map((s) => s.className))].sort();
      const a = editor.getBoundingClientRect();
      const b = hl.getBoundingClientRect();
      const style = (el) => ["font", "paddingTop", "paddingLeft", "tabSize", "lineHeight"].map((k) => getComputedStyle(el)[k]).join("|");
      editor.scrollTop = 300;
      editor.dispatchEvent(new Event("scroll"));
      return {
        same: hl.textContent.replace(/ $/, "") === editor.value,
        kinds,
        box: a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && style(editor) === style(hl),
        scrolled: hl.scrollTop === editor.scrollTop && editor.scrollTop > 0,
      };
    });
    check(colors.same, "colored copy: same text as the editor");
    check(["t-comment", "t-function", "t-keyword", "t-number", "t-regex", "t-string"].every((k) => colors.kinds.includes(k)), "colored copy: kinds of tokens", colors.kinds.join(" "));
    check(colors.box, "colored copy: same box and font as the editor");
    check(colors.scrolled, "colored copy: scrolls with the editor");

    await page.setInputFiles("#pick-files", files);
    await page.waitForFunction((n) => document.querySelectorAll("#tree li.file").length === n, CASES.length, { timeout: 30_000 });
    check(true, `${CASES.length} files listed`);

    // the SIRET example
    const out = await runCode(page);
    const byFile = Object.fromEntries(parseTable(out).map((r) => [r.fichier, r]));
    for (const c of CASES) {
      const r = byFile[c.name];
      const got = r ? [r.entreprise, r.numero, r.nature] : null;
      const ok = got && got.every((v, i) => (c.want[i] instanceof RegExp ? c.want[i].test(v) : v === c.want[i]));
      check(ok, `${c.name}: ${c.want.filter((w) => typeof w === "string" && w).join(" | ") || c.want[2]}`, `${JSON.stringify(got)}\n${out}`);
    }
    check(!out.includes("42049517800014"), "the Air France SIRET is left out");
    check(out.trimEnd().endsWith("9 PDF : 6 avec numéro, 1 photo(s), 2 sans numéro"), "summary line", out);
    check(out.trim().split("\n").length === CASES.length + 3, "output: the table and one line", out);
    check((await page.locator("#status").textContent()).startsWith("Terminé"), "status");

    // "Copier la sortie": the text as shown, and HTML with real tables (Word)
    if (name === "chromium") {
      await page.click("#copy-output");
      await page.waitForFunction(() => document.getElementById("toast").textContent === "Sortie copiée" && !document.getElementById("toast").hidden);
      const clip = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        const read = async (type) => (item.types.includes(type) ? (await item.getType(type)).text() : null);
        return { text: await read("text/plain"), html: await read("text/html") };
      });
      check(clip.text === out, "copied text: the output as shown");
      const cells = (clip.html ?? "").match(/<td[\s>][^>]*>?[^<]*<\/td>/g)?.length ?? 0;
      check(/<table[\s>]/.test(clip.html ?? "") && cells === CASES.length * 4 && clip.html.includes(`>${S1}</td>`) && clip.html.includes("<th"), "copied HTML: a table for Word", (clip.html ?? "").slice(0, 300));
      // a SIRET stays text in a spreadsheet, a file name is left alone
      const siretCell = (clip.html ?? "").match(new RegExp(`<td[^>]*>${S1}</td>`))?.[0] ?? "";
      check(/mso-number-format:'\\@'/.test(siretCell) && /sdnum="[^"]*@"/.test(siretCell), "copied HTML: SIRET as text for Excel", siretCell);
      check(!/<td[^>]*mso-number-format[^>]*>01-acme\.pdf</.test(clip.html ?? ""), "copied HTML: file names not forced to text");
    }

    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.waitForFunction(() => document.getElementById("toast").hidden, null, { timeout: 5_000 });
      check(await page.locator("#stop").isHidden(), "no stop button when idle");
      await page.screenshot({ path: join(SHOTS, `batch-${name}.png`) });
    }

    // the preview: pages drawn by pdf.js (from a CDN), or the browser's own
    // viewer without network; the text pdfplumber.js extracts
    await page.locator("#tree li.file", { hasText: "06-deux-pages" }).click();
    await page
      .waitForFunction(() => document.querySelector("#preview-pages .page[data-drawn], #preview-pages iframe"), null, { timeout: 30_000 })
      .then(
        () => check(true, "preview shows the pages"),
        () => check(false, "preview shows the pages"),
      );
    check((await page.locator("#tree li.selected").textContent()).includes("06-deux-pages"), "previewed file selected");
    await page.click("#view-text");
    await page.waitForFunction((a) => document.getElementById("preview-text").textContent.replace(/\s/g, "").includes(`Identifiant${a}`), S4, { timeout: 30_000 }).then(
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
    check(download.suggestedFilename() === "liste.csv" && readFileSync(await download.path(), "utf8").startsWith("01-acme.pdf\n"), "download()");
    check(parseTable(tabled)[1]?.nom === "02-bernard.pdf", "returned rows as a table", tabled);

    // an endless script is stopped
    await page.locator("#editor").fill("for (;;) {}");
    await page.click("#run");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("Exécution"), null, { timeout: 10_000 });
    await page.click("#stop");
    await isReady();
    check((await page.locator("#status").textContent()).startsWith("Prêt") && (await output(page)).includes("Arrêté"), "endless script stopped, engine restarted");

    // the example comes back
    await page.click("#example");
    check((await page.locator("#editor").inputValue()).includes("const EXCLURE"), "example button");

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
if (!process.env.KEEP_PDFS) rmSync(pdfDir, { recursive: true, force: true });
console.log(failures ? `${failures} failure(s)` : "all checks passed");
process.exit(failures ? 1 : 0);
