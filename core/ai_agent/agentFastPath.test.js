const test = require("node:test");
const assert = require("node:assert/strict");

const { INTENTS, fastPathFor, languageOf } = require("./agentFastPath");

/**
 * Answering without asking the model.
 *
 * "Show me the BM logo" was costing three round trips: find the company, list
 * all seventeen of them, then fetch the logo — three questions put to a model
 * across the network to answer one the database could answer alone.
 *
 * Two tests matter more than the rest, and they are the two at the bottom: a
 * sentence that changes something must never be answered from here, and a
 * sentence this does not recognise must fall through untouched. The first is
 * what keeps a regular expression from creating things; the second is what
 * makes the whole thing safe to add at all — a miss costs the round trips it
 * always cost, and nothing else.
 */

const hits = (message, name) => {
  const found = fastPathFor(message);
  assert.ok(found, `expected a match for ${JSON.stringify(message)}`);
  assert.equal(found.tool, "get_company_logo");
  assert.equal(found.arguments.name, name);
};

const passes = (message) => {
  assert.equal(
    fastPathFor(message),
    null,
    `expected ${JSON.stringify(message)} to go to the model`,
  );
};

// ---------------------------------------------------------------------------
// The request that started this
// ---------------------------------------------------------------------------

test("asking for a logo in English, however it is phrased", () => {
  hits("show me the logo of BM company", "BM");
  hits("get the BM logo", "BM");
  hits("BM's logo", "BM");
  hits("what is the logo of Acme", "Acme");
  hits("display the logo for Really Booking", "Really Booking");
  hits("fetch the picture of Business Achievement Kingdom", "Business Achievement Kingdom");
});

test("and in Arabic", () => {
  hits("هات لي لوجو شركة BM", "BM");
  hits("اعرض لوجو BM", "BM");
  hits("وريني الشعار بتاع شركة كذا", "كذا");
  hits("عايز لوجو شركة Acme", "Acme");
});

test("the name comes out clean", () => {
  // What is left after the sentence is stripped has to be a name the search
  // can use, not the leftovers of the sentence.
  hits('show me the logo of "BM"', "BM");
  hits("show me the logo of the BM company", "BM");
  hits("show me the logo of BM.", "BM");
});

// ---------------------------------------------------------------------------
// Never a write
// ---------------------------------------------------------------------------

test("a sentence that changes something is never answered from here", () => {
  // "create a company called Logo" ends in the word "logo" and matched the
  // logo pattern until a rule about opening verbs was added. A wrong answer
  // can be corrected; a thing created by a regular expression cannot.
  passes("create a company called Logo");
  passes("add a logo to BM");
  passes("change the logo of BM");
  passes("delete the logo of BM");
  passes("upload this logo to BM");
  passes("set the BM logo");
  passes("invite a designer to BM");
});

test("and not in Arabic either", () => {
  // These were all live for a while: a word boundary in JavaScript is defined
  // against ASCII, so every Arabic verb in the exclusion list did nothing.
  passes("اعمل شركة اسمها لوجو");
  passes("أضف لوجو لشركة BM");
  passes("غير اللوجو بتاع BM");
  passes("امسح اللوجو");
  passes("ادع مصمم لشركة BM");
});

// ---------------------------------------------------------------------------
// Anything unclear goes to the model
// ---------------------------------------------------------------------------

test("a sentence with more than one request in it", () => {
  passes("show me the logo of BM and then delete it");
  passes("show me the logo of BM. Also list the companies.");
});

test("a request this does not recognise", () => {
  passes("list the companies in Cairo");
  passes("which companies have no logo");
  passes("احذف كل الشركات");
  passes("هات الشركات اللي في القاهرة");
  passes("hello");
  passes("who is the newest employee");
  passes("");
  passes(null);
});

test("the whole list, and the count, need no model", () => {
  for (const phrase of [
    "list all companies", "show me all the companies", "companies", "what companies do we have?",
    "هات لي كل الشركات", "هات كل الشركات", "اعرض الشركات", "وريني الشركات كلها", "كل الشركات بتاعتي",
  ]) {
    assert.equal(fastPathFor(phrase)?.tool, "list_companies", phrase);
  }
  for (const phrase of ["how many companies do we have?", "كام شركة عندي؟", "عندي كام شركة", "عدد الشركات"]) {
    assert.equal(fastPathFor(phrase)?.tool, "count_companies", phrase);
  }
});

test("the list is answered in the language of the question", () => {
  const { reply } = INTENTS.find((intent) => intent.name === "list_companies");
  const outcome = { data: { total: 3, companies: [{ title: "BM" }, { title: "Acme" }] } };
  assert.equal(reply(outcome, { locale: languageOf("هات كل الشركات") }), "الشركات (3):\n1. BM\n2. Acme\nوكمان 1.");
  assert.equal(reply(outcome, { locale: languageOf("companies") }), "Companies (3):\n1. BM\n2. Acme\nAnd 1 more.");
  assert.equal(reply({ data: { total: 0, companies: [] } }), null, "nothing to list is the model's to explain");
});

test("something too long to be one plain request", () => {
  passes(
    "I was wondering whether you could possibly show me the logo of the " +
      "company we were discussing earlier in the week, if that is alright",
  );
});

test("a name that is not a name", () => {
  // One character is a typo; a paragraph is a sentence that happened to end
  // in the word "logo".
  passes("the logo of X");
  passes(`the logo of ${"a".repeat(70)}`);
});

// ---------------------------------------------------------------------------
// Attendance: starting a check-in, and asking about one
// ---------------------------------------------------------------------------

test("asking to be checked in starts the check-in, however it is said", () => {
  const starts = (phrase, args, options) => {
    const guess = fastPathFor(phrase, options);
    assert.equal(guess?.tool, "check_in", phrase);
    assert.deepEqual(guess.arguments, args, phrase);
  };
  for (const phrase of [
    "check me in", "check in", "clock me in", "Check me in today", "record my attendance please",
    "حضرني", "حضرنى النهاردة", "سجلني", "سجل حضوري", "سجل لي حضور", "اعمل لي حضور", "كمل حضوري",
    // As it was really said.
    "أنا عاوزك تحضرني، أنا عاوزك تحضرني النهاردة في الـattendance.",
  ]) starts(phrase, {});
  for (const phrase of ["check me in at the office", "حضرني أنا في المكتب", "سجل حضوري أوفلاين"]) starts(phrase, { mode: "offline" });
  for (const phrase of ["check me in online", "سجل حضوري من البيت", "حضرني أونلاين", "سجل حضوري بالوش", "حضرني أنا مش في المكتب"]) {
    starts(phrase, { mode: "online" });
  }
  for (const phrase of ["register my face", "سجل وشي", "عايز اسجل وجهي", "طلب تسجيل الوجه"]) starts(phrase, { register_face: true });

  // An answer is one only after the question.
  const previous = "إنت في المكتب ولا بره؟ محتاج أعرف عشان أسجّل حضورك.";
  starts("أنا موجود في المكتب حالياً.", { mode: "offline" }, { previous });
  starts("بص خلاص أنا دلوقتي خارج... أنا خارج المكتب.", { mode: "online" }, { previous });
  starts("offline", { mode: "offline" }, { previous: "Are you checking in at the office?" });
  passes("أنا موجود في المكتب حالياً.");
  assert.equal(fastPathFor("إيه السبب اللي إنت ما تعرفش تخليني أعمل سكان للـQR كود.", { previous }), null);
});

test("asking about attendance reads it, in both languages", () => {
  [
    "my attendance",
    "attendance status",
    "did I check in today?",
    "have I checked in",
    "حضوري",
    "هل سجلت حضوري النهاردة؟",
    "انا حضرت اليوم؟",
  ].forEach((phrase) => {
    const guess = fastPathFor(phrase);
    assert.ok(guess, `should have matched: ${phrase}`);
    assert.equal(guess.tool, "attendance_status", phrase);
    assert.deepEqual(guess.arguments, {}, phrase);
  });
});

test("the attendance fast path never reaches anybody else's record", () => {
  [
    // The subject is somebody else. Every one of these must go to the model,
    // which will resolve the name and check the authority to read it.
    "سجل حضور أحمد",
    "سجل الحضور لأحمد",
    "check Ahmed in",
    "record attendance for Sara",
    "did Ahmed check in today?",
    "show me Ahmed's attendance",
    "attendance for the sales team",
    "حضرني اجتماع بكرة",
    "سجل وش أحمد",
  ].forEach((phrase) => {
    const guess = fastPathFor(phrase);
    assert.ok(
      !["attendance_status", "check_in"].includes(guess?.tool),
      `must not answer about the caller: ${phrase}`,
    );
  });
});

test("a sentence that asks to change attendance is still kept out", () => {
  [
    "delete my attendance for today",
    "احذف حضوري",
    "change my attendance to offline",
    "عدل حضوري",
    "مش عايز احضر",
    "don't check me in",
  ].forEach((phrase) => {
    assert.equal(fastPathFor(phrase), null, phrase);
  });
});

test("the status reply answers only the two ends of the flow", () => {
  const intent = INTENTS.find((candidate) => candidate.name === "attendance_status");
  const reply = (data, locale) => intent.reply({ ok: true, data }, { locale });

  // Nothing recorded: asks the mode, so the next thing the person says moves
  // the flow on.
  assert.match(reply({ attended: false }, "en"), /offline.*online/s);
  assert.match(reply({ attended: false }, "ar"), /أوفلاين|اوفلاين/);

  // Already done: says so.
  assert.match(reply({ complete: true, today: { address: "Cairo" } }, "en"), /Cairo/);
  assert.match(reply({ complete: true }, "ar"), /مسجّل/);

  // Part-way through: there is a step to take, and taking it needs the model.
  assert.equal(
    reply({ attended: true, complete: false, today: { method: "qr" } }, "en"),
    null,
    "reporting the next step and stopping would waste the turn that has to take it",
  );
});

test("something to send on WhatsApp is never answered by a shortcut", () => {
  for (const text of [
    "send the Acme logo to Ahmed on WhatsApp",
    "ابعت لوجو شركة Acme لأحمد على الواتساب",
  ]) {
    passes(text);
  }
});
