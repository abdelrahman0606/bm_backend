const { foldForCompare } = require("../search/textSearch");

/**
 * Recognising "check me in" however it is said.
 *
 * Patterns match a phrasing, and people have more phrasings than anybody
 * writes patterns for: "أنا عاوزك تحضرني، أنا عاوزك تحضرني النهاردة في
 * الـattendance" is one request and matched none of them. So this reads the
 * words instead, against a closed vocabulary. Every word has to be one that
 * belongs in such a request. One that does not - a name, "why", "delete" -
 * means there is more in the sentence than this understands, and it goes to
 * the model.
 *
 * That is also what keeps it to the speaker's own attendance: "سجل حضور
 * أحمد" has "أحمد" in it.
 */

const _set = (words) => new Set(words.split(/\s+/).filter(Boolean).map((word) => foldForCompare(word)));

/** "Check me in" in one word. */
const SELF = _set("حضرني تحضرني يحضرني سجلني تسجلني");
const DO = _set(
  "سجل سجلي تسجل تسجلي تسجيل اسجل اعمل اعملي تعمل تعملي ثبت خد خدلي ابدأ نبدأ كمل كملي نكمل " +
    "record take log mark register do start continue finish make",
);
const ATTENDANCE = _set("حضور حضوري الحضور attendance");
const CLOCK = _set("check checkin clock punch");
const PRESENT = _set("present");

const FACE = _set("وش وشي وجه وجهي الوش الوجه face");
const FACE_DO = _set("سجل سجلي تسجل تسجلي تسجيل اسجل ضيف اضف طلب اطلب قدم اعمل اعملي register enroll add request");
const BY = _set("by with using via");

const OFFICE = _set("المكتب مكتب مكتبي offline اوفلاين office qr الكود كود code سكان اسكان امسح scan");
const AWAY = _set("online اونلاين اون لاين البيت بيت بيتي home remote remotely خارج بره برا outside away");
const NOT = _set("مش not");

const FILLER = _set(
  "ال انا انت عايز عاوز عايزك عاوزك محتاج محتاجك ممكن لو سمحت من فضلك ياريت يا ريت دلوقتي دلوقت حاليا حالا " +
    "النهارده اليوم بقي بص خلاص طيب طب تمام اوك لي ليا في ان انك هنا كده على عن " +
    "please can could you i im want would like to need me my today now for the at am in from ok okay just currently right it a hi hello",
);
/** Words that belong in the answer to "are you at the office?". */
const ANSWER = _set("موجود بشتغل شغال هشتغل ايوه اه نعم الشركه شركه برضه working work company yes yeah no لا هكون");

const VOCABULARY = [SELF, DO, ATTENDANCE, CLOCK, PRESENT, FACE, FACE_DO, BY, OFFICE, AWAY, FILLER];
const PREFIX = /^(?:وال|فال|بال|لل|ال|[وفبل])(?=\p{L}{2,})/u;

/** `{ word, by }` for each word, `by` when it says "with the ...". */
const _words = (text) =>
  String(text ?? "")
    .replace(/\u0640/g, "")
    .replace(/(\p{Script=Arabic})(?=[a-z])|([a-z])(?=\p{Script=Arabic})/giu, "$1$2 ")
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter(Boolean)
    .map((raw) => foldForCompare(raw));

const _in = (set, word) => set.has(word) || set.has(word.replace(PREFIX, ""));

/** Whether an assistant's line was asking somebody about their attendance. */
const asksAboutAttendance = (line) =>
  /[?؟]/.test(String(line ?? "")) && /attendance|check(?:ed|ing)?[\s-]?in\b|حضور/i.test(String(line));

/**
 * What a message asks for: `{ wants: "check_in", mode }`, where `mode` is
 * "online", "offline" or null when it was not said; `{ wants:
 * "register_face" }`; or null.
 *
 * @param {string} [previous]  The assistant's last line. "أنا في المكتب" is
 *   an answer to a question or it is nothing.
 */
const readAttendanceRequest = (message, { previous = "" } = {}) => {
  const text = String(message ?? "").trim();
  if (!text || text.length > 200) return null;
  const words = _words(text);
  const answering = asksAboutAttendance(previous);
  const allowed = [...VOCABULARY, NOT, ...(answering ? [ANSWER] : [])];
  if (words.length === 0 || !words.every((word) => allowed.some((set) => _in(set, word)))) return null;

  const has = (set) => words.some((word) => _in(set, word));
  const face = has(FACE);
  const byFace = face && (has(BY) || words.some((word) => /^ب(?:ال)?(?:وش|وجه)/.test(word)));

  const mode = (() => {
    const away = has(AWAY);
    const office = has(OFFICE) || (answering && has(_COMPANY));
    if (has(NOT)) return office && !away ? "online" : undefined;
    if (away) return "online";
    if (office) return "offline";
    return byFace ? "online" : null;
  })();
  // "Not" about something this did not follow.
  if (mode === undefined) return null;

  if (face && !byFace) return has(FACE_DO) ? { wants: "register_face" } : null;

  const asked =
    has(SELF) ||
    (has(DO) && has(ATTENDANCE)) ||
    (words.some((word) => word === "checkin" || (CLOCK.has(word) && words.includes("in")))) ||
    (has(DO) && has(PRESENT));
  if (asked) return { wants: "check_in", mode };
  return answering && mode ? { wants: "check_in", mode } : null;
};

const _COMPANY = _set("الشركه شركه company");

module.exports = { readAttendanceRequest, asksAboutAttendance };
