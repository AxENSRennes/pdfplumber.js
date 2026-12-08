// Syntax colors for the Atelier editor (app.js): a small JavaScript
// tokenizer whose output is drawn under the transparent textarea, so the
// textarea keeps its own editing (undo, selection, Tab). No dependency.
//
//   highlight(code) -> a DocumentFragment of text nodes and <span class="t-…">

const KEYWORDS = new Set(
  ("async await break case catch class const continue debugger default delete do else export extends finally for " +
    "function if import in instanceof let new of return static super switch this throw try typeof var void while with yield")
    .split(" "),
);
const CONSTANTS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);
// what the page puts in scope, and common globals
const BUILTINS = new Set(["files", "open", "pdfplumber", "download", "console", "Math", "JSON", "Object", "Array", "String", "Number", "Map", "Set", "RegExp", "Promise", "Date", "Error"]);

// one token per match: comment, string, regex, number, identifier, space, other
const TOKEN =
  /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|`(?:\\[\s\S]|[^`\\])*`?)|(\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[dgimsuyv]*)|(\b(?:0[xob][\da-f_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)n?\b)|([A-Za-z_$\u00c0-\u024f][\w$\u00c0-\u024f]*)|(\s+)|([\s\S])/giy;

export function highlight(code) {
  const out = document.createDocumentFragment();
  let plain = "";
  const flush = () => {
    if (plain) out.append(plain);
    plain = "";
  };
  const span = (cls, text) => {
    flush();
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    out.append(s);
  };
  // a "/" starts a regex unless it follows a value (name, number, ")" or "]")
  let afterValue = false;
  TOKEN.lastIndex = 0;
  for (let m; TOKEN.lastIndex < code.length && (m = TOKEN.exec(code)); ) {
    const [text, comment, string, regex, number, word, space] = m;
    if (comment) span("t-comment", text);
    else if (string) {
      span("t-string", text);
      afterValue = true;
    } else if (regex && !afterValue) {
      span("t-regex", text);
      afterValue = true;
    } else if (regex) {
      // a division: only the "/"
      plain += "/";
      TOKEN.lastIndex = m.index + 1;
      afterValue = false;
    } else if (number) {
      span("t-number", text);
      afterValue = true;
    } else if (word) {
      const call = /^\s*\(/.test(code.slice(TOKEN.lastIndex, TOKEN.lastIndex + 40));
      const property = code[m.index - 1] === ".";
      if (KEYWORDS.has(word) && !property) {
        span("t-keyword", word);
        afterValue = word === "this" || word === "super";
      } else {
        if (CONSTANTS.has(word) && !property) span("t-constant", word);
        else if (BUILTINS.has(word) && !property) span("t-builtin", word);
        else if (call) span("t-function", word);
        else if (property) span("t-property", word);
        else plain += word;
        afterValue = true;
      }
    } else if (space) plain += text;
    else {
      plain += text;
      afterValue = text === ")" || text === "]";
    }
  }
  flush();
  return out;
}
