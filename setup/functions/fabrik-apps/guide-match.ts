export type Guide = { topic: string; title: string; text: string };

const COMMON = new Set(("a an and are as at be by can could do does for from get how i in is it its me my of on or our so " +
  "that the their them then there this to use using we what when where which who why will with would you your fabrik claude").split(" "));
export const stem = (word: string) => {
  if (word.length <= 3) return word;
  let w = word.replace(/sses$/, "ss").replace(/ies$/, "y").replace(/([^s])s$/, "$1");
  if (w.length > 5) w = w.replace(/(ing|ed)$/, "");
  return w.replace(/e$/, "");
};
export const wordsOf = (text: string) => new Set((text.toLowerCase().replace(/['’]s\b/g, "").match(/[a-z0-9]+/g) ?? [])
  .filter((w) => !COMMON.has(w)).map(stem).filter((w) => w.length > 2));

const ALSO = /^<!-- Also called: (.+?) -->$/m;
export const alsoCalled = (text: string) => (ALSO.exec(text)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);

export const withoutAlso = (text: string) => text.replace(/^<!-- Also called: .+? -->\n+/m, "");

type Indexed = { guide: Guide; title: Set<string>; text: Set<string>; names: Set<string>[] };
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
const ENOUGH = 2.5;

export function findGuide(about: string, guides: Guide[]): { guide: Guide; also: Guide[] } | null {
  const asked = about.trim().toLowerCase();
  const named = guides.find((g) => g.topic === asked || g.title.toLowerCase() === asked);
  if (named) return { guide: named, also: [] };
  const words = wordsOf(about);
  if (words.size === 0) {
    const raw = new Set(asked.match(/[a-z0-9]+/g) ?? []);
    if (!raw.has("fabrik") && !raw.has("claude")) return null;
    const shared = (g: Guide) => (g.title.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => raw.has(w)).length;
    const best = guides.reduce((a, g) => shared(g) > shared(a) ? g : a);
    return shared(best) > 0 ? { guide: best, also: [] } : null;
  }
  const { words: index, spread } = indexOf(guides);
  const scored = index.map(({ guide, title, text, names }) => {
    let score = 0, shared = 0, inTitle = false;
    for (const w of words) {
      if (!text.has(w) && !title.has(w)) continue;
      shared += 1;
      inTitle ||= title.has(w);
      score += Math.log(1 + guides.length / (spread.get(w) ?? 1)) * (title.has(w) ? 3 : 1);
    }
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
