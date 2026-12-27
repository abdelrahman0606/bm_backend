/**
 * Finding a row by a name somebody typed or said.
 *
 * The search this replaces was `{$regex: search}` — the typed string dropped
 * into a regular expression. Three things were wrong with that, in order of
 * how soon you notice:
 *
 *   1. **It missed.** "achievement kingdom" found nothing, because the stored
 *      title is "Business Achievement Kingdom" and a single `$regex` matches
 *      one run of characters. Anybody searching says the words they remember,
 *      in the order they remember them.
 *   2. **Arabic missed more.** "احمد" and "أحمد" are the same name to a
 *      person and different strings to a database, and which one is stored
 *      depends on whoever typed it.
 *   3. **Metacharacters.** A name with `(` in it is not a valid expression,
 *      so the query throws; one with `.*` in it matches everything; and
 *      something like `(a+)+b` is a regular expression that can be made to
 *      take a very long time against a long title. The string came from
 *      outside, so none of that is hypothetical.
 *
 * So: every word has to appear somewhere in the row, in any order, in any of
 * the fields searched; Arabic letters that people write interchangeably match
 * each other; and everything typed is escaped before it goes near a regex.
 *
 * Nothing here is Mongo-specific apart from `searchFilter`, which builds a
 * plain query object. The ranking is in memory, over one page of rows, which
 * is where "smart" actually has to happen: the database can say *which* rows
 * contain the words, and only the caller knows that an exact name beats a
 * company that merely mentions it.
 */

/** Characters that mean something to a regular expression. */
const escapeRegex = (text) => String(text ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Letters Arabic writers use interchangeably, as groups that match each other.
 *
 * Not a transliteration table and not a stemmer: these are the cases where
 * two spellings are the same word and which one is stored is an accident of
 * the keyboard — the hamza forms of alef, the two forms of ya, ta marbuta
 * against ha, and the kashida, which is decoration and carries no sound.
 */
const ARABIC_EQUIVALENTS = [
  ["ا", "أ", "إ", "آ", "ٱ"],
  ["ي", "ى", "ئ"],
  ["و", "ؤ"],
  ["ه", "ة"],
  ["ك", "ﻙ"],
];

/** Marks that change nothing about which word this is. */
const ARABIC_MARKS = new RegExp(
  ["[\\u0617-\\u061A\\u064B-\\u0652]", "\\u0640", "\\u0670"].join("|"),
  "gu",
);

const _groupFor = new Map();
ARABIC_EQUIVALENTS.forEach((group) => {
  const cls = `[${group.join("")}]`;
  group.forEach((letter) => _groupFor.set(letter, cls));
});

/**
 * One word as a pattern that also matches its other spellings.
 *
 * Escaped first, then letters are swapped for their groups — in that order,
 * so a `[` somebody typed is a literal `[` and not the start of a class.
 */
const wordPattern = (word) => {
  const bare = String(word ?? "").replace(ARABIC_MARKS, "");
  return escapeRegex(bare)
    .split("")
    .map((ch) => _groupFor.get(ch) || ch)
    .join("");
};

/** The words of a search term, with the noise dropped. */
const searchWords = (term, { max = 8 } = {}) =>
  String(term ?? "")
    .replace(ARABIC_MARKS, "")
    .split(/[\s\u060C،,._/\\-]+/)
    .map((word) => word.trim())
    .filter((word) => word !== "")
    .slice(0, max);

/**
 * A query matching rows that contain every word, in any order.
 *
 * `$and` of `$or`: each word must appear in at least one of `fields`, and the
 * words need not be in the same field — "acme cairo" finds a company called
 * Acme whose description mentions Cairo, which is what somebody typing it
 * meant.
 *
 * Returns null when there is nothing to search for, so a caller can leave its
 * filter alone rather than add a clause matching everything.
 */
const searchFilter = (term, fields = ["title"], options = {}) => {
  const words = searchWords(term, options);
  if (words.length === 0) return null;

  return {
    $and: words.map((word) => {
      const pattern = wordPattern(word);
      return {
        $or: fields.map((field) => ({ [field]: { $regex: pattern, $options: "i" } })),
      };
    }),
  };
};

/** Lower-cased and stripped of the marks, for comparing two strings as words. */
const foldForCompare = (text) => {
  const bare = String(text ?? "")
    .replace(ARABIC_MARKS, "")
    .toLowerCase()
    .trim();
  // The group's first letter stands for the whole group, so the two
  // spellings of a name fold to the same string.
  return Array.from(bare)
    .map((ch) => {
      const group = _groupFor.get(ch);
      return group ? group.slice(1, 2) : ch;
    })
    .join("");
};

/**
 * How well one row answers the search, high is better.
 *
 * The order is the one a person would give if you showed them the rows and
 * asked which they meant: the thing actually called that, then the thing
 * whose name starts with it, then a name that contains it, then a row that
 * merely has all the words somewhere.
 */
const relevanceOf = (value, term, { words = null } = {}) => {
  const haystack = foldForCompare(value);
  const needle = foldForCompare(term);
  if (haystack === "" || needle === "") return 0;

  if (haystack === needle) return 100;
  if (haystack.startsWith(needle)) return 80;
  if (haystack.includes(needle)) return 60;

  const parts = words || searchWords(term);
  const folded = parts.map(foldForCompare).filter((w) => w !== "");
  if (folded.length > 1 && folded.every((word) => haystack.includes(word))) return 40;
  if (folded.some((word) => haystack.includes(word))) return 20;
  return 0;
};

/**
 * Rows best-first, by how well `field` answers `term`.
 *
 * A stable sort: rows that score the same keep the order the database gave
 * them, so a tie does not shuffle between two identical requests.
 */
const rankByRelevance = (rows, term, field = "title") => {
  if (!Array.isArray(rows) || rows.length < 2) return rows || [];
  const words = searchWords(term);
  if (words.length === 0) return rows;

  return rows
    .map((row, index) => ({
      row,
      index,
      score: relevanceOf(row?.[field], term, { words }),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.row);
};

/**
 * Whether one row is the obvious answer and the rest are not.
 *
 * Used to decide whether to say "this one" or to ask which was meant. The
 * threshold is deliberately strict: guessing wrong here means acting on the
 * wrong company.
 */
const bestMatchOf = (rows, term, field = "title") => {
  const ranked = rankByRelevance(rows, term, field);
  if (ranked.length === 0) return { match: null, ranked, decisive: false };

  const words = searchWords(term);
  const best = relevanceOf(ranked[0]?.[field], term, { words });
  const next = ranked.length > 1 ? relevanceOf(ranked[1]?.[field], term, { words }) : 0;

  return {
    match: ranked[0],
    ranked,
    // Either it is the only row, or it is a name and the next one is not.
    decisive: ranked.length === 1 || (best >= 80 && best > next),
  };
};

module.exports = {
  escapeRegex,
  wordPattern,
  searchWords,
  searchFilter,
  foldForCompare,
  relevanceOf,
  rankByRelevance,
  bestMatchOf,
  ARABIC_EQUIVALENTS,
};
