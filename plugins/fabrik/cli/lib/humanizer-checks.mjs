// The humanizer plugin's checks, version 0.3.4 (Agent Bench, MIT licence).

export const MAX_SENTENCE_WORDS = 25;
export const MAX_PARAGRAPH_SENTENCES = 6;

export const TERM_SETS = [
  ["agent", "assistant", "bot", "worker"],
  ["folder", "directory"],
  ["machine", "computer", "box"],
  ["repo", "repository"],
  ["config", "configuration"],
  ["start", "launch", "boot"],
];

const TERM_MIN_USES = 2;

const EM_DASH = /[—–]/;

const INFLATION = new RegExp([
  "\\b(?:leverage|leveraging|unlock|unlocks|unleash|empower|empowers|harness",
  "|seamless|seamlessly|robust|scalable|cutting.edge|state.of.the.art|world.class",
  "|myriad|plethora|pivotal|paradigm|synergy|holistic|transformative|revolutionary",
  "|game.chang\\w+|next.level|impactful|testament to|tapestry|beacon|symphony",
  "|journey|landscape of|realm of|delve|delves into|elevate|elevates)\\b",
  "|\\b(?:it|this|that)(?:'s| is) not (?:just |merely |simply )?\\w+[^.]{0,40}, (?:it|this|that)(?:'s| is)\\b",
  "|\\bwhich is (?:what|why|where) [^.]{0,60}$",
].join(""), "im");

const WAFFLE =
  /\b(?:a few (?:seconds|moments)|just a (?:second|moment)|in a moment|please wait|hang tight|this (?:may|might|will) take|shortly|almost (?:there|done)|working on it|one moment)\b/i;

const INTERNAL = new RegExp([
  "\\btasks?[^\\S\\n]*#?\\d+",
  "|\\b(?:plan|prd|spec|ticket|issue|epic|story)[^\\S\\n]*#?\\d+(?:\\.\\d+)*",
  "|\\bPRD\\b",
  "|\\b\\d{4}-\\d{2}-\\d{2}\\b",
  "|\\b(?:episode|postmortem|post-mortem|incident report)\\b",
  "|\\bwe\\s+(?:found|saw|hit|learned|tried|discovered|decided|used to)\\b",
  "|\\b(?:used to be|previously|formerly|originally|until recently)\\b",
].join(""), "i");

const SELF_NARRATION =
  /\b(?:this (?:page|document|report|view|map)|on this page|shown (?:here|below|above)|the (?:code|file|tree|list) (?:below|above)|read from the (?:repository|disk)|as it is on disk|what you are looking at)\b/i;

const COUNT_FRAGMENT =
  /^(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+)\s+[\w' ]{2,30}[.,][\w' ]{0,20}\.$/i;
const THERE_ARE =
  /^There (?:are|is)\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\.$/i;
const ABSOLUTE_OPENER = /^(?:None|All|Both|Every one|Not one|Each) of them\b/i;

const PARAPHRASE =
  /^\s*(?:What|How) (?:a |the )?(?:person|user|reader|someone)\b[^.]{0,40}\b(?:sees|touches|feels|hears|watches|looks at|does)\b/i;

const ANTHROPOMORPHIC =
  /\b(?:talks?|speaks?|chats?) (?:to|with)\b|\b(?:sees|saw|watches?|watching|looks? at|feels?|hears?|smells?)\b|\b(?:thinks?|believes?|knows?|understands?|wants?|hopes?|remembers?|forgets?)\b|\b(?:sits?|lives?|wanders?|wakes? up|breathes?|reaches? for)\b|\bputs? (?:it|them) (?:on|in|into)\b|\bhands? (?:it|them|the)\b/i;

const TITLE_TAG = new RegExp(
  "^(?!.{0,60}\\b(?:that|which|who|whom|is|are|was|were|will|would|can|cannot|has|have|had|does|do|did)\\b)" +
  "[^,.!?]{1,60}, " +
  "(?:read|explained|explored|unpacked|decoded|demystified|deconstructed|dissected" +
  "|revisited|reconsidered|rethought|reimagined|examined|mapped|charted|distilled" +
  "|annotated|uncovered|revealed|laid bare|made simple|broken down|walked through" +
  "|from the inside|in full|at a glance|end to end|line by line|top to bottom)" +
  "\\b[^.!?]{0,40}\\.?$",
  "i",
);

const ELEVATION =
  /(?:^|[.!?]\s+)(?:that|this|which)\s+(?:makes|made|is what makes)\s+(?:it|this|that|them)\b/im;

const LEGEND =
  /\b(?:lettered|numbered)\s+(?:[A-Z]|\d+)\s+to\s+(?:[A-Z]|\d+)\b|\bso (?:they|it|these|the \w+) (?:are|is) not confused with\b/i;

const YES_AS_A_NOUN = new RegExp(
  "\\b(?:" +
    "(?:[Yy]our|[Tt]heir|[Hh]is|[Hh]er|[Oo]ur|[Mm]y|[Ii]ts|[Ww]hose|[Oo]ne" +
    "|(?!(?:[Tt]hat|[Ii]t|[Ww]hat|[Tt]here|[Hh]ere|[Ww]ho|[Ww]here|[Hh]ow|[Ll]et|[Aa]nswer|[Rr]eply|[Rr]esponse|[Vv]ote|[Rr]esult|[Vv]erdict)['\u2019]s)\\w+['\u2019]s|\\w+s['\u2019]" +
    "|(?:[Oo]n|[Ww]ith|[Aa]fter|[Ww]ithout|[Ff]or|[Gg]ets?|[Gg]ot|[Gg]etting|[Uu]ntil|[Bb]efore|[Nn]eeds?|[Nn]eeded|[Nn]eeding|[Ww]ants?|[Ww]anted|[Ww]anting|[Gg]ives?|[Gg]ave|[Gg]iving|[Hh]ave|[Hh]as|[Hh]ad|[Hh]aving) (?:a|the|one)" +
    ") [Yy]es" +
    "|(?:[Oo]n|[Ww]ith|[Aa]fter|[Ww]ithout) yes" +
  ")\\b" +
  "(?![- ](?:or|and)[- ](?:(?:a|the|one) )?(?:[Nn]o|[Oo]ther)\\b|[- ][Bb]uttons?\\b)"
);

export const yesAsANoun = (text) => YES_AS_A_NOUN.test(quotationsRemoved(String(text ?? "")));

const HERE_PIVOT =
  /(?:^|[.!?]\s+)Here,? (?!it is\b|is\b|are\b)(?:the|it|that|this|they|only|each|every|both|all|[A-Z][a-z]+(?:'s)?)\b/gm;
const HERE_PIVOT_LIMIT = 3;

const STRUCTURAL = /^\s*(?:#{1,6}\s|\||[-*+]\s|\d+[.)]\s|>|\s{4}\S)/;
const TABLE_ROW = /^\s*\|/;
const BLOCK_QUOTATION = /^\s*>/;

const maskQuoted = (u) =>
  u.replace(QUOTED, (m) => {
    const inner = m.slice(1, -1);
    const tail = /[.!?]$/.test(inner) ? inner.slice(-1) : "";
    return m[0] + "q".repeat(Math.max(0, inner.length - tail.length)) + tail + m.slice(-1);
  });

const SENTENCE_END =
  /(?<=[.!?])\s+|(?<=[.!?]\*{1,2})\s+|(?<=[.!?]["\u201D])\s+/g;

const ABBREVIATION = /\b(?:e\.g|i\.e|etc|cf|vs|approx|Mr|Mrs|Ms|Dr|St|No|Fig|Ch|pp?)\./gi;

const maskAbbreviations = (u) => u.replace(ABBREVIATION, (m) => m.replace(/\./g, "q"));

const cut = (unit) => {
  const masked = maskAbbreviations(maskQuoted(unit));
  const out = [];
  let start = 0;
  SENTENCE_END.lastIndex = 0;
  for (let m; (m = SENTENCE_END.exec(masked)); ) {
    out.push(unit.slice(start, m.index));
    start = m.index + m[0].length;
  }
  out.push(unit.slice(start));
  return out;
};

const units = (text) => {
  const out = [];
  let run = [];
  const flush = () => { if (run.length) out.push(run.join(" ")); run = []; };
  for (const line of withoutCode(text).split("\n")) {
    if (!line.trim()) { flush(); continue; }
    if (STRUCTURAL.test(line)) { flush(); out.push(line.trim()); continue; }
    run.push(line.trim());
  }
  flush();
  return out;
};

const sentences = (text) =>
  units(text)
    .filter((u) => !TABLE_ROW.test(u) && !BLOCK_QUOTATION.test(u))
    .flatMap(cut)
    .map((x) => x.trim())
    .filter(Boolean);

const words = (s) => s.replace(QUOTED, " q ").split(/\s+/).filter(Boolean).length;

const withoutCode = (text) =>
  String(text).replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");

const QUOTED = /"[^"]*"|[\u201C][^\u201D]*[\u201D]/g;

const NOT_A_PARAGRAPH = /^\s*(?:#|\||>|[-*+]\s|\d+[.)]\s|\s{4}\S)/;

const paragraphs = (text) =>
  withoutCode(text)
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b && !NOT_A_PARAGRAPH.test(b));

const quotationsRemoved = (text) =>
  withoutCode(text)
    .replace(/"[^"]{0,300}"/g, " ")
    .replace(/[\u201C][^\u201D]{0,300}[\u201D]/g, " ")
    .replace(/[\u2018][^\u2019]{0,300}[\u2019]/g, " ")
    .replace(/^\s*>.*$/gm, " ");

const withoutQuotations = (text) =>
  quotationsRemoved(text)
    .replace(/^\s*\|.*$/gm, " ")
    .replace(/^\s*[-*+]\s*(?:[a-z]+,\s*)+[a-z]+\s*$/gim, " ")
    .toLowerCase();

const countWord = (text, word) =>
  (text.match(new RegExp("\\b" + word + "s?\\b", "g")) || []).length;

export function check(text) {
  const out = [];
  const push = (rule, at) => out.push({ rule, at: String(at).slice(0, 80) });
  const parts = sentences(text);

  if (EM_DASH.test(text)) push("em-dash", "use a comma, a colon, or two sentences");
  if (INFLATION.test(text)) push("flourish", INFLATION.exec(text)[0]);
  if (SELF_NARRATION.test(text)) push("self-narration", SELF_NARRATION.exec(text)[0]);
  if (WAFFLE.test(text)) push("waffle", WAFFLE.exec(text)[0]);
  if (INTERNAL.test(text)) push("internal-reference", INTERNAL.exec(text)[0]);
  if (TITLE_TAG.test(text)) push("title-tag", TITLE_TAG.exec(text)[0]);
  if (LEGEND.test(withoutQuotations(text))) push("legend", LEGEND.exec(withoutQuotations(text))[0]);
  if (ELEVATION.test(text)) push("elevation", ELEVATION.exec(text)[0].trim());
  const yes = YES_AS_A_NOUN.exec(quotationsRemoved(text));
  if (yes) push("yes-as-a-noun", `${yes[0]}: say approval or approve`);

  const pivots = withoutCode(text).replace(/^\s*>.*$/gm, " ").match(HERE_PIVOT) || [];
  if (pivots.length >= HERE_PIVOT_LIMIT) {
    push("here-pivot", `${pivots.length} times: ${pivots.map((x) => x.replace(/^[.!?]?\s*/, "")).join(" / ")}`);
  }

  for (const s of parts) {
    if (COUNT_FRAGMENT.test(s) || THERE_ARE.test(s) || ABSOLUTE_OPENER.test(s)) {
      push("count-fragment", s);
    }
    if (words(s) > MAX_SENTENCE_WORDS) push("sentence-too-long", s);
  }

  for (const block of paragraphs(text)) {
    const n = sentences(block.replace(/\n/g, " ")).length;
    if (n > MAX_PARAGRAPH_SENTENCES) {
      push("paragraph-too-long", `${n} sentences: ${block}`);
    }
  }

  const plain = withoutQuotations(text);
  for (const set of TERM_SETS) {
    const used = set
      .map((w) => [w, countWord(plain, w)])
      .filter(([, n]) => n >= TERM_MIN_USES);
    if (used.length > 1) {
      push("two-names-one-thing", used.map(([w, n]) => `${w}(${n})`).join(", "));
    }
  }

  return out;
}

export const passes = (text) => check(text).length === 0;

export const MAX_TABLES = 1;
export const MAX_CELL_WORDS = 10;
export const MAX_SECTIONS = 4;
export const MAX_LIST_ITEMS = 5;
const FORMS_WITHOUT_SECTION_LIMIT = ["guide", "slides"];

const BLOCK_TAG =
  /<\/?(?:address|article|aside|blockquote|br|caption|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|title|tr|ul|text|button|option|label)\b[^>]*>/gi;

const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITY[e.toLowerCase()] ?? m;
  });

const withoutHiddenMarkup = (html) =>
  String(html)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1>/gi, " ");

export function pageText(html) {
  return withoutHiddenMarkup(html)
    .replace(/<(pre|code)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(BLOCK_TAG, "\n\n")
    .replace(/<\/[a-z][^>]*>\s*<[a-z][^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, " ")
    .split(/\n\s*\n/)
    .map((b) => decode(b).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
}

const textWords = (html) =>
  decode(String(html).replace(/<[^>]*>/g, " ")).split(/\s+/).filter(Boolean).length;

export function checkPage(html, { form } = {}) {
  const out = check(pageText(html));
  const push = (rule, at) => out.push({ rule, at: String(at).slice(0, 80) });
  const markup = withoutHiddenMarkup(html);

  const tables = (markup.match(/<table\b/gi) || []).length;
  if (tables > MAX_TABLES) push("too-many-tables", `${tables} tables`);

  const sections = (markup.match(/<h2\b/gi) || []).length;
  if (sections > MAX_SECTIONS && !FORMS_WITHOUT_SECTION_LIMIT.includes(form)) {
    push("too-many-sections", `${sections} sections`);
  }

  const lists = [];
  const cells = [];
  for (const m of markup.matchAll(/<(\/?)(ul|ol|li|td|th)\b[^>]*>/gi)) {
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (tag === "ul" || tag === "ol") {
      if (!closing) lists.push(0);
      else if (lists.length) {
        const n = lists.pop();
        if (n > MAX_LIST_ITEMS) push("list-too-long", `${n} items in one list`);
      }
    } else if (tag === "li") {
      if (!closing && lists.length) lists[lists.length - 1] += 1;
    } else if (!closing) {
      cells.push(m.index + m[0].length);
    } else if (cells.length) {
      const inner = markup.slice(cells.pop(), m.index);
      const n = textWords(inner);
      if (n > MAX_CELL_WORDS) push("cell-too-long", `${n} words: ${pageText(inner)}`);
    }
  }

  return out;
}
