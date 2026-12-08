// Exemple : l'entreprise de chaque PDF et son SIRET (ou numéro de TVA).
//
// Disponible ici : files (les PDF de gauche : name, path, size), open(f),
// pdfplumber, download(nom, texte), console.log / console.table.
// `await` et `return` marchent directement. API : pdf.pages,
// page.extractText(), page.chars, page.images, page.search(/.../)...
// (les mêmes noms et options que pdfplumber en Python).

// SIREN à ignorer (les 9 premiers chiffres du SIRET)
const EXCLURE = {
  "420495178": "Air France",
};

// le nom après « Ci-après dénommée », jusqu'à la virgule ou la fin de ligne
const NOM = /Ci[\s\-\u2010\u2011]*apr[eè]s\s+d[ée]nomm[ée]e?s?\s*:?\s*([^,\n]+)/i;
// un libellé, puis le premier numéro qui suit sur la ligne
const LIBELLE = /\b(SIRET|SIREN|TVA)\b[^\n\d]{0,60}?((?:FR\s?[0-9A-Z]{2}[\s.]?)?\d(?:[ \u00a0.]?\d){8,})/gi;
// sans libellé : 14 chiffres, ou un numéro de TVA FR
const SANS_LIBELLE = /(?<![\dA-Z])(?:FR\s?[0-9A-Z]{2}[\s.]?\d(?:[ \u00a0.]?\d){8}|\d(?:[ \u00a0.]?\d){13})(?![ \u00a0.]?\d)/g;

function luhn(chiffres) {
  let somme = 0;
  for (let i = 0; i < chiffres.length; i++) {
    let c = Number(chiffres[chiffres.length - 1 - i]);
    if (i % 2 === 1) c = c * 2 > 9 ? c * 2 - 9 : c * 2;
    somme += c;
  }
  return somme % 10 === 0;
}
const sirenValide = (s) => /^\d{9}$/.test(s) && luhn(s);
// La Poste (SIREN 356000000) : somme des chiffres multiple de 5
const siretValide = (s) => /^\d{14}$/.test(s) && (s.startsWith("356000000") ? [...s].reduce((n, c) => n + +c, 0) % 5 === 0 : luhn(s));
const cleTva = (siren) => String((12 + 3 * (Number(siren) % 97)) % 97).padStart(2, "0");

/** Ce qu'est un numéro : { numero, nature, siren }. */
function nature(brut) {
  const n = brut.replace(/[\s.\u00a0]/g, "").toUpperCase();
  if (n.startsWith("FR")) {
    const siren = n.slice(4);
    return { numero: n, siren, nature: cleTva(siren) === n.slice(2, 4) ? "TVA intracom." : "TVA (clé fausse)" };
  }
  if (n.length > 14 && siretValide(n.slice(0, 14))) return { numero: n.slice(0, 14), siren: n.slice(0, 9), nature: "SIRET" };
  if (n.length === 14) return { numero: n, siren: n.slice(0, 9), nature: siretValide(n) ? "SIRET" : "SIRET (clé fausse)" };
  if (n.length === 9) return { numero: n, siren: n, nature: sirenValide(n) ? "SIREN" : "SIREN (clé fausse)" };
  if (n.length === 11 && cleTva(n.slice(2)) === n.slice(0, 2)) return { numero: n, siren: n.slice(2), nature: "TVA sans FR" };
  if (n.length > 9 && sirenValide(n.slice(0, 9))) return { numero: n, siren: n.slice(0, 9), nature: "SIRET incomplet" };
  return { numero: n, siren: "", nature: "numéro non reconnu" };
}

const lignes = [];
for (const f of files) {
  const ligne = { fichier: f.name, entreprise: "", numero: "", nature: "" };
  lignes.push(ligne);
  try {
    const pdf = await open(f);
    try {
      let texte = "";
      let caracteres = 0;
      let images = 0;
      for (const page of await pdf.pages) {
        texte += (await page.extractText()) + "\n";
        caracteres += (await page.chars).length;
        images += (await page.images).length;
      }
      if (caracteres < 20) {
        ligne.nature = images ? "PHOTO (pas de texte)" : "PDF vide";
        continue;
      }
      const nom = NOM.exec(texte);
      ligne.entreprise = nom ? nom[1].trim() : "?";
      // les numéros, dans l'ordre du texte, sauf les SIREN exclus
      const trouves = [];
      for (const m of texte.matchAll(LIBELLE)) trouves.push({ at: m.index, ...nature(m[2]) });
      for (const m of texte.matchAll(SANS_LIBELLE)) {
        const n = nature(m[0]);
        if (n.nature === "SIRET" || n.nature === "TVA intracom.") trouves.push({ at: m.index, ...n });
      }
      const gardes = trouves.filter((t) => !(t.siren in EXCLURE)).sort((a, b) => a.at - b.at);
      // de préférence le premier après « Ci-après dénommée »
      const choisi = gardes.find((t) => nom && t.at > nom.index) ?? gardes[0];
      if (choisi) Object.assign(ligne, { numero: choisi.numero, nature: choisi.nature });
      else ligne.nature = "aucun numéro";
    } finally {
      await pdf.close();
      await pdf.release();
    }
  } catch (e) {
    ligne.nature = `illisible : ${e.message.split(/[.!]/)[0]}`;
  }
}

console.table(lignes);
const photos = lignes.filter((l) => l.nature.startsWith("PHOTO")).length;
const avec = lignes.filter((l) => l.numero).length;
console.log(`${files.length} PDF : ${avec} avec numéro, ${photos} photo(s), ${files.length - avec - photos} sans numéro`);

// pour un fichier Excel (les numéros gardent tous leurs chiffres) :
// download("siret.csv", "﻿fichier;entreprise;numero;nature\n" + lignes.map((l) => `${l.fichier};${l.entreprise};="${l.numero}";${l.nature}`).join("\n"));
