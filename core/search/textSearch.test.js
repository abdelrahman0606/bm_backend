const test = require("node:test");
const assert = require("node:assert/strict");

const {
  escapeRegex,
  wordPattern,
  searchWords,
  searchFilter,
  foldForCompare,
  relevanceOf,
  rankByRelevance,
  bestMatchOf,
} = require("./textSearch");

/**
 * Searching by a name somebody typed.
 *
 * Each group below is one of the three things wrong with `{$regex: search}`,
 * which is what this replaced. They are tested as behaviour rather than as
 * implementation because all three were found by using the thing, not by
 * reading it.
 */

// ---------------------------------------------------------------------------
// 1. Words, in any order
// ---------------------------------------------------------------------------

test("every word has to appear, and the order does not matter", () => {
  const filter = searchFilter("achievement kingdom", ["title"]);
  assert.equal(filter.$and.length, 2, "one clause per word");

  const patterns = filter.$and.map((clause) => clause.$or[0].title.$regex);
  assert.deepEqual(patterns, ["achievement", "kingdom"]);
});

test("a word may match in any of the fields searched", () => {
  // "acme cairo" finds a company called Acme whose description mentions
  // Cairo. The words need not be in the same field, which is what somebody
  // typing both of them meant.
  const filter = searchFilter("acme cairo", ["title", "description"]);
  filter.$and.forEach((clause) => {
    assert.deepEqual(
      clause.$or.map((o) => Object.keys(o)[0]),
      ["title", "description"],
    );
  });
});

test("nothing to search for is null, not a clause matching everything", () => {
  // So a caller can leave its filter alone. A `{}` clause would be a second
  // way of saying "all rows", which reads as a filter and is not one.
  assert.equal(searchFilter("", ["title"]), null);
  assert.equal(searchFilter("   ", ["title"]), null);
  assert.equal(searchFilter(null, ["title"]), null);
});

test("punctuation between words is a separator, not a word", () => {
  assert.deepEqual(searchWords("acme, cairo"), ["acme", "cairo"]);
  assert.deepEqual(searchWords("acme-cairo"), ["acme", "cairo"]);
  assert.deepEqual(searchWords("acme/cairo"), ["acme", "cairo"]);
  // The Arabic comma, which a keyboard set to Arabic produces. The letters
  // are left as typed here: it is wordPattern that makes أ and ا match, so
  // that the pattern covers both spellings rather than picking one.
  assert.deepEqual(searchWords("أكمي، القاهرة"), ["أكمي", "القاهرة"]);
});

test("a long sentence is cut rather than turned into twenty clauses", () => {
  const words = searchWords("one two three four five six seven eight nine ten");
  assert.equal(words.length, 8);
});

// ---------------------------------------------------------------------------
// 2. Arabic spellings that are the same word
// ---------------------------------------------------------------------------

test("the hamza forms of alef match each other", () => {
  // "احمد" typed, "أحمد" stored, or the other way round. Which one is in the
  // database is an accident of whoever typed it.
  const pattern = wordPattern("أحمد");
  assert.match("احمد", new RegExp(pattern));
  assert.match("أحمد", new RegExp(pattern));
  assert.match("إحمد", new RegExp(pattern));
});

test("ya and alef maqsura match, and so do ta marbuta and ha", () => {
  assert.match("على", new RegExp(wordPattern("علي")));
  assert.match("شركه", new RegExp(wordPattern("شركة")));
});

test("the marks and the kashida are not part of the word", () => {
  // A kashida is decoration and carries no sound; the diacritics are optional
  // and nobody types them into a search box.
  assert.deepEqual(searchWords("شــركة"), ["شركة"]);
  assert.deepEqual(searchWords("شَرِكَة"), ["شركة"]);
});

test("two spellings fold to one string for comparing", () => {
  assert.equal(foldForCompare("أحمد"), foldForCompare("احمد"));
  assert.equal(foldForCompare("شركة"), foldForCompare("شركه"));
  assert.equal(foldForCompare("ACME"), foldForCompare("acme"));
});

// ---------------------------------------------------------------------------
// 3. What somebody typed is not an expression
// ---------------------------------------------------------------------------

test("metacharacters are escaped before they go near a regex", () => {
  assert.equal(escapeRegex("a(b)+"), "a\\(b\\)\\+");
  assert.equal(escapeRegex("."), "\\.");
  assert.equal(escapeRegex("[x]"), "\\[x\\]");
});

test("a name with brackets in it is a search, not a broken query", () => {
  const filter = searchFilter("Acme (Cairo)", ["title"]);
  // Every pattern has to compile, which the raw string would not.
  filter.$and.forEach((clause) => {
    assert.doesNotThrow(() => new RegExp(clause.$or[0].title.$regex));
  });
});

test("a pattern that could be made slow is matched literally", () => {
  // `(a+)+b` against a long string is the classic one. Escaped, it is a name
  // containing those characters and nothing more.
  const pattern = wordPattern("(a+)+b");
  const re = new RegExp(pattern);
  assert.ok(!re.test("a".repeat(40)), "it is a literal, so it does not match");
  assert.ok(re.test("x(a+)+b y"));
});

test("escaping happens before the letters are swapped, not after", () => {
  // The other order would turn a bracket somebody typed into the start of a
  // character class, and the pattern would mean something else entirely.
  const pattern = wordPattern("[أ]");
  assert.doesNotThrow(() => new RegExp(pattern));
  assert.match("[ا]", new RegExp(pattern));
});

// ---------------------------------------------------------------------------
// Which row was meant
// ---------------------------------------------------------------------------

test("the thing actually called that comes first", () => {
  const rows = [
    { title: "Acme Holdings" },
    { title: "Acme" },
    { title: "Old Acme Partners" },
  ];
  assert.deepEqual(
    rankByRelevance(rows, "Acme").map((r) => r.title),
    ["Acme", "Acme Holdings", "Old Acme Partners"],
  );
});

test("a name that starts with it beats one that merely contains it", () => {
  assert.ok(relevanceOf("Acme Holdings", "Acme") > relevanceOf("Old Acme", "Acme"));
});

test("all the words beats some of them", () => {
  assert.ok(
    relevanceOf("Business Achievement Kingdom", "achievement kingdom") >
      relevanceOf("Achievement Partners", "achievement kingdom"),
  );
});

test("rows that score the same keep the order they came in", () => {
  // A tie that shuffled between two identical requests would make the same
  // question answer differently twice.
  const rows = [{ title: "One Acme" }, { title: "Two Acme" }, { title: "Three Acme" }];
  assert.deepEqual(
    rankByRelevance(rows, "acme").map((r) => r.title),
    ["One Acme", "Two Acme", "Three Acme"],
  );
});

test("one row is decisive; two equally good ones are a question", () => {
  assert.equal(bestMatchOf([{ title: "Acme" }], "Acme").decisive, true);

  // Both contain the word and neither is the name: nobody can tell which was
  // meant, and guessing means acting on the wrong company.
  const ambiguous = bestMatchOf(
    [{ title: "Acme North" }, { title: "Acme South" }],
    "Acme",
  );
  assert.equal(ambiguous.decisive, false);

  // The exact name among near ones is decisive.
  const exact = bestMatchOf([{ title: "Acme North" }, { title: "Acme" }], "Acme");
  assert.equal(exact.decisive, true);
  assert.equal(exact.match.title, "Acme");
});

test("nothing matched is not a match", () => {
  const result = bestMatchOf([], "Acme");
  assert.equal(result.match, null);
  assert.equal(result.decisive, false);
});
