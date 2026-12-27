const { readAttendanceRequest } = require("./attendancePhrases");

/**
 * Answering the plainest requests without asking the model.
 *
 * A turn costs one round trip to the model per step, and a round trip is
 * seconds. "Show me the BM logo" was costing three of them: the model asked
 * for `find_company_by_name`, then listed all seventeen companies, then asked
 * for the logo — three questions put to a service across the network to
 * answer one that the database could answer on its own.
 *
 * Two things were wrong, and only one of them was the model's doing. The
 * tool descriptions said that listing is how you find a company by name, so
 * the model did exactly as it was told; that is fixed where it was written.
 * But the deeper point is that *a plain request should not need a model at
 * all*. The user sends the backend a sentence; when the sentence is
 * unmistakable, the backend can simply do the thing.
 *
 * ## What may be fast-pathed
 *
 * Only a request that **reads**. Never a write, never a confirmation, never
 * anything with a file in it. A regular expression that mistakes a sentence
 * costs a wrong answer, which the user can see and correct; a regular
 * expression that mistakes a sentence into *creating an invitation* costs
 * something nobody can take back. That line is not a tuning parameter.
 *
 * And only a request that is unmistakable. Every pattern here has to name the
 * thing being asked for and leave no second reading. When one does not match,
 * nothing happens and the turn goes to the model exactly as before — the fast
 * path can only ever skip work, never change an answer.
 *
 * Gates are not bypassed: a fast path runs the same tool, through the same
 * registry, with the same actor, so what it may reach is what the model could
 * have reached.
 */

/**
 * Verbs that change something.
 *
 * A sentence that opens with one of these is never a plain read, whatever
 * else is in it — "create a company called Logo" ends in the word "logo" and
 * matched the logo pattern until this was here. Checked at the start of the
 * message rather than inside the captured name, because that is where the
 * intent of a sentence lives, and because a list of words to exclude from a
 * name can always be one word short.
 */
const WRITES = new RegExp(
  String.raw`^\s*(?:please\s+|can you\s+|could you\s+|من فضلك\s+)?` +
    String.raw`(?:create|add|make|new|register|invite|delete|remove|revoke|` +
    String.raw`renew|update|change|edit|rename|set|upload|attach|assign|` +
    String.raw`promote|demote|block|unblock|اعمل|أعمل|انشئ|أنشئ|اضف|أضف|` +
    String.raw`ضيف|احذف|أحذف|امسح|امسحلي|عدل|عدّل|غير|غيّر|ارفع|سجل|سجّل|` +
    String.raw`ادع|ادعو|اعزم|رقي|رقّي|نزل|نزّل|اقفل|افتح)` +
    // Not `\b`: in JavaScript a word boundary is defined against `\w`,
    // which is ASCII, so an Arabic verb followed by `\b` never matched at
    // all — every Arabic word in this list was dead. A letter boundary
    // works in any script, which is the thing actually meant here.
    String.raw`(?!\p{L})`,
  "iu",
);

/** Names a place outside this chat, in either language. */
const SENDS_ELSEWHERE = /whats\s?app|وات\s?س/iu;

/**
 * Fragments the attendance patterns share.
 *
 * Factored out because five patterns repeated them word for word, and a list
 * of day-words that drifts between patterns is a bug nobody sees: a phrasing
 * stops matching in one place and keeps matching in another.
 */
const END = String.raw`\s*[.!?؟]?\s*$`;
const TODAY_AR = String.raw`(?:النهاردة|النهارده|دلوقتي|دلوقتى|اليوم)`;
/** "my attendance", in the forms it is actually typed. */
const ATTENDANCE_AR = String.raw`(?:حضوري|حضورى|حضور|الحضور)`;

/** Words that mean "give me", in both languages the app is used in. */
const ASK = String.raw`(?:show|get|give|fetch|bring|display|send|open|what(?:'s| is))`;
const ASK_AR = String.raw`(?:هات|اعرض|وريني|ورينى|اظهر|أظهر|جيب|ابعت|ابعتلي|عايز|عاوز|محتاج)`;

/** The word for a logo. */
const LOGO = String.raw`(?:logo|picture|image|photo|لوجو|شعار|صوره|صورة)`;

/** The word for a company, which may or may not be said. */
const COMPANY = String.raw`(?:company|companies|شركة|شركه|الشركة|الشركه|شركات|الشركات)`;

/** Noise around a name: articles, possessives, quotes, punctuation. */
const _tidyName = (raw) => {
  let value = String(raw ?? "").trim();
  if (!value) return "";

  // Quotes and brackets somebody typed around the name.
  value = value.replace(/^["'“”‘’«»([]+|["'“”‘’«»)\]،,.؟?!]+$/g, "").trim();

  // An English possessive: "Acme's logo" leaves "Acme's".
  value = value.replace(/['’]s$/i, "").trim();

  // Leading articles and fillers in either language.
  value = value.replace(/^(?:the|a|an|my|our)\s+/i, "").trim();
  value = value.replace(/^(?:ال)(?=\S{3,})/, "").trim();

  // A trailing word for "company", when the name was said with one.
  value = value.replace(
    new RegExp(String.raw`\s+${COMPANY}$`, "iu"),
    "",
  ).trim();

  return value;
};

/** The language a message is written in, as far as a fixed reply needs it. */
const languageOf = (message) => {
  if (/\p{Script=Arabic}/u.test(message)) return "ar";
  return /[a-z]/i.test(message) ? "en" : null;
};

/** "the companies", with the words that mean all of them. */
const COMPANIES_AR = String.raw`(?:ال)?شركات(?:نا)?(?:\s+(?:كلها|عندي|عندنا|بتاعتي|بتاعتنا|الموجودة|الموجوده))?`;

/**
 * One recognisable request.
 *
 * `match` returns the tool call to make, or null. Returning the call rather
 * than running it keeps the matching testable without a database.
 */
const INTENTS = Object.freeze([
  {
    name: "attendance_status",
    /**
     * "did I check in today?", "سجلت حضوري؟". Asking to *be* checked in is
     * read by attendancePhrases.js and starts the check-in itself.
     *
     * Only the first person: reading somebody else's attendance is reading
     * where they were.
     */
    patterns: [
      // my attendance / attendance status
      new RegExp(
        String.raw`^\s*(?:${ASK}\s+)?(?:me\s+)?(?:my\s+)?attendance(?:\s+status)?${END}`,
        "iu",
      ),
      // have I / did I check in today
      new RegExp(
        String.raw`^\s*(?:have|did)\s+i\s+(?:already\s+)?(?:check(?:ed)?\s+in|attend(?:ed)?)\s*(?:today)?${END}`,
        "iu",
      ),
      // حضوري
      new RegExp(String.raw`^\s*(?:${ASK_AR}\s+)?(?:حضورى|حضوري)\s*${TODAY_AR}?${END}`, "iu"),
      // هل سجلت حضوري / انا حضرت النهاردة؟
      new RegExp(
        String.raw`^\s*(?:هل\s+)?(?:انا\s+|أنا\s+)?(?:سجلت|حضرت|عملت)\s+${ATTENDANCE_AR}?\s*${TODAY_AR}?\s*[؟?.!]?\s*$`,
        "iu",
      ),
    ],

    /**
     * What to say, given where they stand.
     *
     * Only the two **ends** of the flow are answered here. Somebody who is
     * part-way through has a next step to take, and the right move is to take
     * it — which means calling another tool, which means the model. Reporting
     * "you scanned the code, the face scan is next" and stopping would be a
     * turn spent saying what the next turn has to do anyway.
     */
    reply(outcome, { locale } = {}) {
      const data = outcome?.data || {};
      const arabic = String(locale || "").toLowerCase().startsWith("ar");

      if (data.complete === true) {
        const at = data.today?.address;
        if (arabic) {
          return at
            ? `حضورك النهاردة مسجّل من "${at}".`
            : "حضورك النهاردة مسجّل وكامل.";
        }
        return at
          ? `Your attendance for today is recorded, from "${at}".`
          : "Your attendance for today is already recorded.";
      }

      if (data.attended === false) {
        // Worded as a question about attendance, because the answer to it is
        // read as one: see asksAboutAttendance.
        return arabic
          ? "لسه ما سجّلتش حضور النهاردة. إنت في المكتب (أوفلاين) ولا بتسجّل من بره (أونلاين، بالوش)؟"
          : "You have not checked in today. Are you at the office (offline), " +
            "or checking in from somewhere else (online, by face)?";
      }

      return null;
    },

    match(message) {
      const hit = this.patterns.some((pattern) => pattern.test(message));
      return hit ? { tool: "attendance_status", arguments: {} } : null;
    },
  },
  {
    name: "list_companies",
    /** "show all companies", "هات لي كل الشركات". Every company, no filter. */
    patterns: [
      new RegExp(
        String.raw`^\s*(?:(?:${ASK}|list)\s+)?(?:me\s+)?(?:a\s+list\s+of\s+)?(?:all\s+)?(?:of\s+)?(?:the\s+|my\s+|our\s+)?companies${END}`,
        "iu",
      ),
      new RegExp(String.raw`^\s*what\s+companies\s+(?:do\s+(?:we|i)\s+have|are\s+there)${END}`, "iu"),
      new RegExp(
        String.raw`^\s*(?:${ASK_AR}\s+)?(?:لي\s+|لى\s+)?(?:كل\s+|جميع\s+|قائمة\s+|قايمة\s+|لستة\s+)?${COMPANIES_AR}${END}`,
        "iu",
      ),
    ],

    /** Fifty is what the tool gives at most, and more than anybody reads. */
    match(message) {
      const hit = this.patterns.some((pattern) => pattern.test(message));
      return hit ? { tool: "list_companies", arguments: { limit: 50 } } : null;
    },

    reply(outcome, { locale } = {}) {
      const { companies = [], total = 0 } = outcome?.data || {};
      if (companies.length === 0) return null;
      const arabic = String(locale || "").toLowerCase().startsWith("ar");
      const rows = companies.map((company, i) => `${i + 1}. ${company.title}`);
      const more = total - companies.length;
      if (more > 0) rows.push(arabic ? `وكمان ${more}.` : `And ${more} more.`);
      const head = arabic ? `الشركات (${total}):` : `Companies (${total}):`;
      return [head, ...rows].join("\n");
    },
  },
  {
    name: "count_companies",
    /** "how many companies do we have", "عندي كام شركة". */
    patterns: [
      new RegExp(
        String.raw`^\s*how\s+many\s+companies(?:\s+(?:do\s+(?:we|i)\s+have|are\s+there))?${END}`,
        "iu",
      ),
      new RegExp(
        String.raw`^\s*(?:عندي|عندنا)?\s*كام\s+شرك[ةه](?:\s+(?:عندي|عندنا|موجود[ةه]))?${END}`,
        "iu",
      ),
      new RegExp(String.raw`^\s*(?:${ASK_AR}\s+)?(?:لي\s+)?عدد\s+${COMPANIES_AR}${END}`, "iu"),
    ],
    match(message) {
      const hit = this.patterns.some((pattern) => pattern.test(message));
      return hit ? { tool: "count_companies", arguments: {} } : null;
    },
    reply(outcome, { locale } = {}) {
      const count = outcome?.data?.count;
      if (!Number.isInteger(count)) return null;
      return String(locale || "").toLowerCase().startsWith("ar")
        ? `عدد الشركات عندك: ${count}.`
        : `You have ${count} ${count === 1 ? "company" : "companies"}.`;
    },
  },
  {
    name: "company_logo",
    /**
     * "show me the logo of X", "هات لوجو شركة X", "X's logo".
     *
     * The name is whatever is left, so the patterns have to end at it. A
     * sentence that goes on after the name ("...and change it") does not
     * match, which is the point: that is not a plain request any more.
     */
    patterns: [
      // show me the logo of/for <name>
      new RegExp(
        String.raw`^\s*(?:${ASK}\s+)?(?:me\s+)?(?:the\s+)?${LOGO}\s+(?:of|for|belonging to)\s+(?:the\s+)?(?:${COMPANY}\s+)?(.+?)\s*[.!?؟]?\s*$`,
        "iu",
      ),
      // <name>'s logo  /  <name> logo
      new RegExp(
        String.raw`^\s*(?:${ASK}\s+)?(?:me\s+)?(.+?)['’]?s?\s+${LOGO}\s*[.!?؟]?\s*$`,
        "iu",
      ),
      // هات لوجو شركة <name>
      new RegExp(
        String.raw`^\s*(?:${ASK_AR}\s+)?(?:لي\s+|لى\s+)?(?:ال)?${LOGO}\s+(?:بتاع|بتاعة|بتاعه|حق|مال|ل)?\s*(?:${COMPANY}\s+)?(.+?)\s*[.!?؟]?\s*$`,
        "iu",
      ),
    ],
    /**
     * What to say, given what the tool came back with.
     *
     * Null hands the turn to the model. The tool's own `summary` is not used
     * for this: a summary is a line in a transcript ("kingdom Touch —
     * 11-kingdom-touch.png") and a reply is a sentence someone reads.
     *
     * Everything other than "here it is" returns null on purpose. A company
     * that matched nothing, or matched several, or has no logo, is the start
     * of a conversation — the model should be the one having it.
     */
    reply(outcome, { locale } = {}) {
      const data = outcome?.data || {};
      if (data.found === false || data.has_logo !== true) return null;
      const title = data.company?.title;
      if (!title) return null;
      return String(locale || "").toLowerCase().startsWith("ar")
        ? `ده اللوجو بتاع "${title}".`
        : `Here is the logo of "${title}".`;
    },

    match(message) {
      const name = this.patterns
        .map((pattern) => pattern.exec(message))
        .filter(Boolean)
        .map((found) => _tidyName(found[1]))
        // A name has to be a name. One character is a typo and sixty is a
        // sentence that happened to end in the word "logo".
        .filter((candidate) => candidate.length >= 2 && candidate.length <= 60)
        // "Which companies have no logo" is a question, not a company.
        .filter((candidate) => !/^(?:which|what|who|whose|how|companies|شركات|انهي|أنهي|مين|كام)(?!\p{L})/iu.test(candidate))
        // A name with a verb still inside it means the sentence was not the
        // plain request it looked like.
        .find(
          (candidate) =>
            !/\b(?:and|then|also|change|set|update|delete|remove)\b/i.test(candidate),
        );

      return name ? { tool: "get_company_logo", arguments: { name } } : null;
    },
  },
]);

/**
 * The call a message plainly asks for, or null.
 *
 * Null is the normal answer. Anything this does not recognise with certainty
 * goes to the model, which is where it went before this existed.
 */
const fastPathFor = (message, { previous = "" } = {}) => {
  const text = String(message ?? "").trim();
  // "Check me in" is the one request to change something that starts here, and
  // what it starts writes nothing: every step after it is something the person
  // does at the device, or does not.
  const attendance = readAttendanceRequest(text, { previous });
  if (attendance) {
    return {
      intent: attendance.wants,
      tool: "check_in",
      arguments: {
        ...(attendance.mode ? { mode: attendance.mode } : {}),
        ...(attendance.wants === "register_face" ? { register_face: true } : {}),
      },
    };
  }
  // Long enough to be a sentence with more in it than one request.
  if (!text || text.length > 120) return null;
  // A sentence that opens by asking to change something is not a read, and
  // nothing that changes anything is ever answered from here.
  if (WRITES.test(text)) return null;
  // "send the Acme logo to Ahmed on WhatsApp" reads like asking to see a logo
  // and is asking for something to go out to somebody else.
  if (SENDS_ELSEWHERE.test(text)) return null;
  // More than one sentence is more than one request.
  if (/[.!?؟]\s+\S/.test(text)) return null;

  const matched = INTENTS.map((intent) => {
    const call = intent.match(text);
    return call ? { intent: intent.name, ...call } : null;
  }).find(Boolean);

  return matched ?? null;
};

module.exports = { fastPathFor, languageOf, INTENTS, _tidyName };
