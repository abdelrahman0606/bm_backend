const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseDateTime, normaliseRepeat, nextOccurrence, resolveTimeZone, formatInZone, describeRepeat,
} = require("./recurrence");

const CAIRO = "Africa/Cairo";
const at = (text, zone = CAIRO) => parseDateTime(text, zone);
const next = (repeat, anchor, after, zone = CAIRO) =>
  nextOccurrence({ repeat: normaliseRepeat(repeat, zone), anchor: at(anchor, zone), after: at(after, zone), timeZone: zone });
const shown = (date, zone = CAIRO) => (date ? formatInZone(date, zone) : null);

test("a time without an offset is read on the clock of the zone", () => {
  assert.equal(at("2026-12-24T17:00").toISOString(), "2026-12-24T15:00:00.000Z");
  assert.equal(at("2026-07-24T17:00").toISOString(), "2026-07-24T14:00:00.000Z", "summer time");
  assert.equal(at("2026-12-24T17:00Z").toISOString(), "2026-12-24T17:00:00.000Z");
  assert.equal(at("2026-12-24 17:00+04:00").toISOString(), "2026-12-24T13:00:00.000Z");
});

test("a date that does not exist is refused, not moved", () => {
  for (const text of ["2026-06-31T10:00", "2026-13-01T10:00", "2026-12-24T25:00", "tomorrow", "2026-12-24", ""]) {
    assert.throws(() => at(text), /is not a date and time/, text);
  }
});

test("every day at nine stays at nine when the clocks change", () => {
  // Egypt goes forward on the last Friday of April.
  assert.equal(shown(next({ unit: "day" }, "2026-04-20T09:00", "2026-04-23T09:00")), "Fri 24 Apr 2026, 09:00");
  assert.equal(shown(next({ unit: "day" }, "2026-04-20T09:00", "2026-04-24T09:00")), "Sat 25 Apr 2026, 09:00");
  assert.equal(shown(next({ unit: "day" }, "2026-01-01T09:00", "2026-08-01T10:00")), "Sun 2 Aug 2026, 09:00");
});

test("the 31st becomes the end of a short month, and the 31st again after it", () => {
  assert.equal(shown(next({ unit: "month" }, "2026-01-31T09:00", "2026-01-31T09:00")), "Sat 28 Feb 2026, 09:00");
  assert.equal(shown(next({ unit: "month" }, "2026-01-31T09:00", "2026-02-28T09:00")), "Tue 31 Mar 2026, 09:00");
  assert.equal(shown(next({ unit: "month" }, "2026-01-31T09:00", "2036-02-29T09:00")), "Mon 31 Mar 2036, 09:00");
});

test("chosen weekdays, including ones before the day it started", () => {
  const rule = { unit: "week", weekdays: ["Sunday", "wed"] };
  // Starts on a Wednesday.
  assert.equal(shown(next(rule, "2026-12-23T08:30", "2026-12-23T08:30")), "Sun 27 Dec 2026, 08:30");
  assert.equal(shown(next(rule, "2026-12-23T08:30", "2026-12-27T08:30")), "Wed 30 Dec 2026, 08:30");
  assert.equal(shown(next({ ...rule, interval: 2 }, "2026-12-23T08:30", "2026-12-23T08:30")), "Sun 3 Jan 2027, 08:30");
});

test("runs missed while the server was off are not made up one by one", () => {
  assert.equal(shown(next({ unit: "minute", interval: 15 }, "2026-12-24T10:00", "2026-12-24T13:07")), "Thu 24 Dec 2026, 13:15");
  assert.equal(shown(next({ unit: "hour", interval: 6 }, "2020-01-01T00:00", "2026-12-24T13:07")), "Thu 24 Dec 2026, 18:00");
});

test("it stops at until", () => {
  const rule = { unit: "day", until: "2026-12-26T09:00" };
  assert.equal(shown(next(rule, "2026-12-24T09:00", "2026-12-25T09:00")), "Sat 26 Dec 2026, 09:00");
  assert.equal(next(rule, "2026-12-24T09:00", "2026-12-26T09:00"), null);
});

test("the next run is always later than the last, whatever the rule", () => {
  for (const unit of ["hour", "day", "week", "month"]) {
    for (const interval of [1, 3, 7]) {
      let cursor = at("2026-01-31T01:30");
      for (let i = 0; i < 60; i += 1) {
        const following = nextOccurrence({
          repeat: normaliseRepeat({ unit, interval }, CAIRO), anchor: at("2026-01-31T01:30"), after: cursor, timeZone: CAIRO,
        });
        assert.ok(following > cursor, `${unit} ${interval}`);
        cursor = following;
      }
    }
  }
});

test("a rule that makes no sense is refused in words", () => {
  const bad = [
    [{ unit: "second" }, /must be one of/], [{ unit: "minute", interval: 1 }, /every 5 minutes/],
    [{ unit: "day", interval: 0 }, /whole number/], [{ unit: "week", weekdays: ["someday"] }, /not a weekday/],
    [{ unit: "day", weekdays: ["sun"] }, /only goes with/], [{ unit: "day", maxRuns: 0 }, /maxRuns/], ["daily", /object/],
  ];
  bad.forEach(([rule, message]) => assert.throws(() => normaliseRepeat(rule, CAIRO), message));
  assert.equal(normaliseRepeat(null, CAIRO), null);
});

test("an offset that matches the installation's zone becomes that zone", (t) => {
  const before = process.env.SCHEDULER_TIMEZONE;
  t.after(() => { if (before === undefined) delete process.env.SCHEDULER_TIMEZONE; else process.env.SCHEDULER_TIMEZONE = before; });
  process.env.SCHEDULER_TIMEZONE = CAIRO;
  const winter = new Date("2026-12-24T12:00Z");
  assert.equal(resolveTimeZone("+02:00", winter), CAIRO);
  assert.equal(resolveTimeZone("+04:00", winter), "+04:00");
  assert.equal(resolveTimeZone("Asia/Muscat", winter), "Asia/Muscat");
  assert.equal(resolveTimeZone("Egypt Standard Time", winter), CAIRO);
  assert.equal(resolveTimeZone(null, winter), CAIRO);
});

test("a rule reads as a sentence", () => {
  assert.equal(describeRepeat(normaliseRepeat({ unit: "week", weekdays: ["wed", "sun"], maxRuns: 4 }, CAIRO), CAIRO), "every week on sun, wed, 4 times");
});
