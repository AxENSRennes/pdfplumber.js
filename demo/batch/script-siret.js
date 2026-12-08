// Script par défaut de la page « Traitement par lot » : extrait les numéros
// SIRET de chaque PDF. Ce fichier est chargé tel quel dans l'éditeur de la
// page ; il n'est pas importé comme un module.
//
// Contrat : définir `async function traiter(doc)`, appelée une fois par PDF.
//   doc.nom        nom du fichier
//   doc.taille     taille en octets
//   doc.pdf        le document pdfplumber.js (API : voir l'aide de la page)
//   doc.pages      les pages (tableau)
//   doc.texte()    le texte de toutes les pages, séparées par une ligne vide
// Renvoyer un objet (une ligne du tableau), un tableau d'objets (plusieurs
// lignes) ou rien. console.log(...) écrit dans le journal.

// Un SIRET : 14 chiffres (SIREN sur 9 + NIC sur 5), écrits d'un bloc ou
// séparés par des espaces, des points ou des tirets (« 123 456 789 00012 »).
const SEP = "[ \\u00a0\\u202f.\\-]?";
const CANDIDAT = new RegExp(`(?<!\\d${SEP})\\d(?:${SEP}\\d){13}(?!${SEP}\\d)`, "g");
// Un libellé « SIRET » suivi d'un numéro, même collé à autre chose ensuite
// (« SIRET : 123 456 789 00012 75008 Paris »).
const LIBELLE = /SIRET\s*(?:n\s*[°o.]?\s*)?[:.\-]?\s*((?:\d[ \u00a0\u202f.\-]?){14})/gi;

// Clé de Luhn ; La Poste (SIREN 356000000) a sa propre règle.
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

const chiffres = (t) => t.replace(/\D/g, "");
const contexte = (texte, debut, fin) =>
  texte.slice(Math.max(0, debut - 40), fin + 20).replace(/\s+/g, " ").trim();

async function traiter(doc) {
  const trouves = new Map(); // SIRET -> { page, libelle, contexte }
  for (const page of doc.pages) {
    const texte = await page.extractText();
    for (const m of texte.matchAll(LIBELLE)) {
      const s = chiffres(m[1]).slice(0, 14);
      if (siretValide(s) && !trouves.get(s)?.libelle)
        trouves.set(s, { page: page.page_number, libelle: true, contexte: contexte(texte, m.index, m.index + m[0].length) });
    }
    for (const m of texte.matchAll(CANDIDAT)) {
      const s = chiffres(m[0]);
      if (siretValide(s) && !trouves.has(s))
        trouves.set(s, { page: page.page_number, libelle: false, contexte: contexte(texte, m.index, m.index + m[0].length) });
    }
  }
  // d'abord ceux qui suivent le mot « SIRET », puis dans l'ordre du document
  const liste = [...trouves].sort((a, b) => b[1].libelle - a[1].libelle);
  const [premier] = liste;
  if (!premier) console.log("aucun SIRET trouvé (PDF scanné ?)");
  return {
    siret: premier?.[0] ?? "",
    page: premier?.[1].page ?? "",
    apres_mot_siret: premier ? (premier[1].libelle ? "oui" : "non") : "",
    tous_les_siret: liste.map(([s]) => s).join(" "),
    nombre: liste.length,
    contexte: premier?.[1].contexte ?? "",
  };
}
