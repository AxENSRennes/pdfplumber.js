// Exemple : le SIRET de chaque PDF.
//
// Disponible ici : files (les PDF de gauche : name, path, size), open(f),
// pdfplumber, download(nom, texte), console.log / console.table.
// `await` et `return` marchent directement. API : pdf.pages,
// page.extractText(), page.extractWords(), page.search(/.../),
// page.extractTables()... (les mêmes noms et options que pdfplumber en Python).

// 14 chiffres, d'un bloc ou séparés par des espaces, points ou tirets
const SEP = "[ \\u00a0\\u202f.\\-]?";
const CANDIDAT = new RegExp(`(?<!\\d${SEP})\\d(?:${SEP}\\d){13}(?!${SEP}\\d)`, "g");
// le mot « SIRET » suivi d'un numéro (même si un code postal suit)
const LIBELLE = /SIRET\s*(?:n\s*[°o.]?\s*)?[:.\-]?\s*((?:\d[ \u00a0\u202f.\-]?){14})/gi;

// clé de Luhn ; La Poste (SIREN 356000000) a sa propre règle
function siretValide(s) {
  if (!/^\d{14}$/.test(s)) return false;
  if (s.startsWith("356000000")) return [...s].reduce((n, c) => n + Number(c), 0) % 5 === 0;
  let somme = 0;
  for (let i = 0; i < 14; i++) {
    let c = Number(s[13 - i]);
    if (i % 2 === 1) c = c * 2 > 9 ? c * 2 - 9 : c * 2;
    somme += c;
  }
  return somme % 10 === 0;
}

const lignes = [];
for (const f of files) {
  const trouves = new Map(); // SIRET -> { page, libelle }
  try {
    const pdf = await open(f);
    try {
      for (const page of await pdf.pages) {
        const texte = await page.extractText();
        for (const m of texte.matchAll(LIBELLE)) {
          const s = m[1].replace(/\D/g, "").slice(0, 14);
          if (siretValide(s)) trouves.set(s, { page: page.page_number, libelle: true });
        }
        for (const m of texte.matchAll(CANDIDAT)) {
          const s = m[0].replace(/\D/g, "");
          if (siretValide(s) && !trouves.has(s)) trouves.set(s, { page: page.page_number, libelle: false });
        }
      }
    } finally {
      await pdf.close();
      await pdf.release();
    }
  } catch (e) {
    console.error(`${f.path} : ${e.message}`);
  }
  // d'abord ceux qui suivent le mot « SIRET »
  const liste = [...trouves].sort((a, b) => b[1].libelle - a[1].libelle);
  lignes.push({
    fichier: f.path,
    siret: liste[0]?.[0] ?? "",
    page: liste[0]?.[1].page ?? "",
    autres: liste.slice(1).map(([s]) => s).join(" "),
  });
}

console.table(lignes);
console.log(`${lignes.filter((l) => l.siret).length} / ${files.length} PDF avec un SIRET`);

// pour un fichier Excel :
// download("siret.csv", "fichier;siret\n" + lignes.map((l) => `${l.fichier};="${l.siret}"`).join("\n"));
