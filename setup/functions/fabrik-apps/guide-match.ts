// How the guide tool finds the guide a question asks for. A person names a thing in their own words, such as "my living
// memory" for connected systems, so each guide may list the other names people give it, in a line of its own under its
// title: <!-- Also called: living memory; sync my apps; back up my shop -->. A question that holds every word of one of
// those names is that guide's, the longest name winning. Otherwise the guide is the one that shares the rarest words
// with the question, a word of its title, headings or other names weighing three times one of its text.
// It imports nothing, so node runs it as it is in scripts/__tests__/guide-match.test.mjs.

export type Guide = { topic: string; title: string; text: string };

// Words a question shares with every guide, which say nothing about which guide it asks for.
const COMMON = new Set(("a an and are as at be by can could do does for from get how i in is it its me my of on or our so " +
  "that the their them then there this to use using we what when where which who why will with would you your fabrik claude").split(" "));
/**
 * A word's stem, so that its singular and plural, and its -ing and -ed forms, meet: file and files are fil, note and notes
 * not, address and addresses address, company and companies company, print, printing and printed print.
 */
export const stem = (word: string) => {
  if (word.length <= 3) return word;
  let w = word.replace(/sses$/, "ss").replace(/ies$/, "y").replace(/([^s])s$/, "$1");
  if (w.length > 5) w = w.replace(/(ing|ed)$/, "");
  return w.replace(/e$/, "");
};
/** A text's words, each in lower case and stemmed, leaving out the common ones. */
export const wordsOf = (text: string) => new Set((text.toLowerCase().replace(/['’]s\b/g, "").match(/[a-z0-9]+/g) ?? [])
  .filter((w) => !COMMON.has(w)).map(stem).filter((w) => w.length > 2));

/** The line of other names a guide gives under its title. */
const ALSO = /^<!-- Also called: (.+?) -->$/m;
/** The other names a guide gives, as people say them: "living memory", "sync my apps". */
export const alsoCalled = (text: string) => (ALSO.exec(text)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);

/** A guide's text without its line of other names, as the guide tool gives it. */
export const withoutAlso = (text: string) => text.replace(/^<!-- Also called: .+? -->\n+/m, "");

type Indexed = { guide: Guide; title: Set<string>; text: Set<string>; names: Set<string>[] };
/** The words of a set of guides: each guide's title, topic, section headings and other names, which weigh more, its text,
 * and each other name's words, and how many guides use each word. A word few guides use says more about which one a
 * question asks for. Kept for each set of guides, so a new bundle's guides are indexed once. */
const INDEXES = new WeakMap<Guide[], { words: Indexed[]; spread: Map<string, number> }>();
function indexOf(guides: Guide[]) {
  let found = INDEXES.get(guides);
  if (found) return found;
  const words = guides.map((g) => {
    const names = alsoCalled(g.text);
    return {
      guide: g,
      title: wordsOf(`${g.title} ${g.topic.replaceAll("-", " ")} ${(g.text.match(/^## .+$/gm) ?? []).join(" ")} ${names.join(" ")}`),
      text: wordsOf(g.text),
      names: names.map(wordsOf).filter((n) => n.size > 0),
    };
  });
  const spread = new Map<string, number>();
  for (const g of words) for (const w of g.text) spread.set(w, (spread.get(w) ?? 0) + 1);
  found = { words, spread };
  INDEXES.set(guides, found);
  return found;
}
/** The least score a guide needs to answer a question: a word of its title that few guides use, or two rarer words of its text. */
const ENOUGH = 2.5;

/** The guide a topic or a question asks for, among guides, with the next closest, or none. */
export function findGuide(about: string, guides: Guide[]): { guide: Guide; also: Guide[] } | null {
  const asked = about.trim().toLowerCase();
  const named = guides.find((g) => g.topic === asked || g.title.toLowerCase() === asked);
  if (named) return { guide: named, also: [] };
  const words = wordsOf(about);
  // A question made only of common words, such as "What can fabrik do?" or "How do I use fabrik with Claude?", is the
  // guide whose title holds most of them, the first guide on a tie, and none when no title holds fabrik or Claude.
  if (words.size === 0) {
    const raw = new Set(asked.match(/[a-z0-9]+/g) ?? []);
    if (!raw.has("fabrik") && !raw.has("claude")) return null;
    const shared = (g: Guide) => (g.title.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => raw.has(w)).length;
    const best = guides.reduce((a, g) => shared(g) > shared(a) ? g : a);
    return shared(best) > 0 ? { guide: best, also: [] } : null;
  }
  const { words: index, spread } = indexOf(guides);
  // A guide whose text alone shares one word with the question scores nothing: a word such as weather, in one guide's
  // list of connectors, is no sign that the guide answers What is the weather in Paris?
  const scored = index.map(({ guide, title, text, names }) => {
    let score = 0, shared = 0, inTitle = false;
    for (const w of words) {
      if (!text.has(w) && !title.has(w)) continue;
      shared += 1;
      inTitle ||= title.has(w);
      score += Math.log(1 + guides.length / (spread.get(w) ?? 1)) * (title.has(w) ? 3 : 1);
    }
    // The most words of one of its other names the question holds every word of.
    const name = Math.max(0, ...names.filter((n) => [...n].every((w) => words.has(w))).map((n) => n.size));
    return { guide, name, score: inTitle || shared >= 2 ? score : 0 };
  });
  const byName = scored.filter((s) => s.name > 0).sort((a, b) => b.name - a.name || b.score - a.score);
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const best = byName[0] ?? (ranked[0].score >= ENOUGH ? ranked[0] : null);
  if (!best) return null;
  const also = ranked.filter((s) => s !== best && s.score >= ENOUGH).slice(0, 2).map((s) => s.guide);
  return { guide: best.guide, also };
}
