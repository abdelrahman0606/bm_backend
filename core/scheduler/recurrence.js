/**
 * When something runs, and when it runs again.
 *
 * Pure date arithmetic: no database, no timers. Times are worked out on the
 * clock of a time zone rather than by adding 24 hours, because "every day at
 * nine" has to stay at nine on the day the clocks change.
 */

const UNITS = Object.freeze(["minute", "hour", "day", "week", "month"]);

/** Shortest gap between two runs. Anything faster is a job, not a schedule. */
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL = 1000;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const WEEKDAYS = Object.freeze(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);

class ScheduleError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScheduleError";
    this.statusCode = 400;
  }
}

const isTimeZone = (zone) => {
  if (typeof zone !== "string" || zone.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch (_error) {
    return false;
  }
};

/** The zone used when nobody says otherwise. */
const defaultTimeZone = () => {
  const configured = (process.env.SCHEDULER_TIMEZONE || "").trim();
  if (isTimeZone(configured)) return configured;
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
};

const _formatters = new Map();
const _partsFormatter = (zone) => {
  if (!_formatters.has(zone)) {
    _formatters.set(
      zone,
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    );
  }
  return _formatters.get(zone);
};

/** What the clock on the wall says in `zone` at `date`. */
const wallClock = (date, zone) => {
  const parts = {};
  _partsFormatter(zone).formatToParts(date).forEach(({ type, value }) => {
    parts[type] = Number(value);
  });
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
};

const _asUtc = (w) => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second || 0);

const _offsetAt = (ms, zone) =>
  _asUtc(wallClock(new Date(ms), zone)) - Math.floor(ms / 1000) * 1000;

/** The moment the clock in `zone` reads `wall`. */
const fromWallClock = (wall, zone) => {
  const naive = _asUtc(wall);
  const first = naive - _offsetAt(naive, zone);
  // Asked again at the answer: across a clock change the first guess used the
  // offset from the wrong side of it.
  return new Date(naive - _offsetAt(first, zone));
};

/**
 * A client's zone, preferring a named one.
 *
 * Phones and browsers often know only their offset, and an offset has no
 * summer time. When it is the offset the installation's own zone has right
 * now, that zone is almost certainly what was meant and it does.
 */
const resolveTimeZone = (zone, now = new Date()) => {
  const fallback = defaultTimeZone();
  const text = typeof zone === "string" ? zone.trim() : "";
  if (!isTimeZone(text)) return fallback;
  const isOffset = /^[+-]\d{2}:?\d{2}$/.test(text);
  if (isOffset && _offsetAt(now.getTime(), text) === _offsetAt(now.getTime(), fallback)) {
    return fallback;
  }
  return text;
};

const _LOCAL = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const _ABSOLUTE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Reads a date and time. With an offset or a `Z` it is that moment; without
 * one it is what the clock says in `zone`.
 */
const parseDateTime = (value, zone) => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  const text = String(value ?? "").trim();

  if (_ABSOLUTE.test(text)) {
    const date = new Date(text.replace(" ", "T"));
    if (!Number.isNaN(date.getTime())) return date;
  }

  const match = _LOCAL.exec(text);
  if (match) {
    const [year, month, day, hour, minute, second = 0] = match.slice(1).map((p) => Number(p || 0));
    const wall = { year, month, day, hour, minute, second };
    // The 31st of June would otherwise quietly become the 1st of July.
    const check = new Date(_asUtc(wall));
    if (check.getUTCMonth() + 1 === month && check.getUTCDate() === day && check.getUTCHours() === hour) {
      return fromWallClock(wall, zone);
    }
  }
  throw new ScheduleError(`"${text}" is not a date and time. Use YYYY-MM-DDTHH:mm.`);
};

/**
 * Checks a repeat rule and puts it in one shape, or returns null for none.
 *
 *   { unit, interval, weekdays, until, maxRuns }
 */
const normaliseRepeat = (repeat, zone) => {
  if (repeat === null || repeat === undefined) return null;
  if (typeof repeat !== "object" || Array.isArray(repeat)) {
    throw new ScheduleError("repeat must be an object with a unit.");
  }

  const unit = String(repeat.unit ?? "").trim().toLowerCase();
  if (!UNITS.includes(unit)) {
    throw new ScheduleError(`repeat.unit must be one of: ${UNITS.join(", ")}.`);
  }

  const interval = repeat.interval === undefined || repeat.interval === null ? 1 : Number(repeat.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > MAX_INTERVAL) {
    throw new ScheduleError(`repeat.interval must be a whole number from 1 to ${MAX_INTERVAL}.`);
  }
  if (unit === "minute" && interval < MIN_INTERVAL_MINUTES) {
    throw new ScheduleError(`A task cannot repeat more often than every ${MIN_INTERVAL_MINUTES} minutes.`);
  }

  const asked = Array.isArray(repeat.weekdays) ? repeat.weekdays : [];
  const weekdays = [...new Set(asked.map((day) => {
    const index = WEEKDAYS.indexOf(String(day).trim().toLowerCase().slice(0, 3));
    if (index === -1) throw new ScheduleError(`"${day}" is not a weekday. Use ${WEEKDAYS.join(", ")}.`);
    return index;
  }))].sort((a, b) => a - b).map((index) => WEEKDAYS[index]);
  if (weekdays.length > 0 && unit !== "week") {
    throw new ScheduleError("repeat.weekdays only goes with a weekly repeat.");
  }

  const maxRuns = repeat.maxRuns === undefined || repeat.maxRuns === null ? null : Number(repeat.maxRuns);
  if (maxRuns !== null && (!Number.isInteger(maxRuns) || maxRuns < 1)) {
    throw new ScheduleError("repeat.maxRuns must be a whole number of at least 1.");
  }

  return {
    unit,
    interval,
    weekdays,
    until: repeat.until ? parseDateTime(repeat.until, zone) : null,
    maxRuns,
  };
};

const _daysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** `wall` moved by whole days or months, on the calendar. */
const _shift = (wall, { days = 0, months = 0 }) => {
  if (months !== 0) {
    const index = wall.year * 12 + (wall.month - 1) + months;
    const year = Math.floor(index / 12);
    const month = (index % 12) + 1;
    // The 31st becomes the last day of a shorter month, and is counted from
    // the first run each time, so it goes back to the 31st afterwards.
    return { ...wall, year, month, day: Math.min(wall.day, _daysIn(year, month)) };
  }
  const moved = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days));
  return { ...wall, year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
};

/**
 * The first run strictly after `after`, or null when there are no more.
 *
 * Counted from `anchor`, the first run, so a late run never drags the ones
 * after it later, and runs missed while the server was off are not made up
 * one by one.
 */
const nextOccurrence = ({ repeat, anchor, after, timeZone }) => {
  if (!repeat) return null;
  const { unit, interval, weekdays = [], until = null } = repeat;
  const from = Math.max(after.getTime(), anchor.getTime() - 1);
  const elapsed = Math.max(0, from - anchor.getTime());

  const within = (date) => (until && date.getTime() > new Date(until).getTime() ? null : date);

  if (unit === "minute" || unit === "hour") {
    const step = interval * (unit === "minute" ? MINUTE : HOUR);
    const count = from < anchor.getTime() ? 0 : Math.floor(elapsed / step) + 1;
    return within(new Date(anchor.getTime() + count * step));
  }

  const start = wallClock(anchor, timeZone);
  const approx = interval * { day: DAY, week: 7 * DAY, month: 28 * DAY }[unit];
  // Starts a step early and walks forward: months are longer than 28 days, so
  // for those the estimate is stepped back until it is not past the answer.
  let count = Math.max(0, Math.floor(elapsed / (unit === "month" ? interval * 31 * DAY : approx)) - 1);

  const startWeekday = new Date(Date.UTC(start.year, start.month - 1, start.day)).getUTCDay();
  const offsets = unit === "week" && weekdays.length > 0
    ? weekdays.map((day) => WEEKDAYS.indexOf(day) - startWeekday)
    : [0];

  for (let guard = 0; guard < 5000; guard += 1, count += 1) {
    for (const offset of offsets) {
      const wall = unit === "month"
        ? _shift(start, { months: count * interval })
        : _shift(start, { days: count * interval * (unit === "week" ? 7 : 1) + offset });
      const candidate = fromWallClock(wall, timeZone);
      if (candidate.getTime() > from) return within(candidate);
    }
  }
  return null;
};

/** "Thu 24 Dec 2026, 17:00", on the clock of `zone`. */
const formatInZone = (date, zone) => {
  const parts = {};
  new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, weekday: "short", day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).forEach(({ type, value }) => {
    parts[type] = value;
  });
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute}`;
};

const describeRepeat = (repeat, zone) => {
  if (!repeat) return "";
  const every = repeat.interval === 1 ? `every ${repeat.unit}` : `every ${repeat.interval} ${repeat.unit}s`;
  const on = repeat.weekdays?.length ? ` on ${repeat.weekdays.join(", ")}` : "";
  const until = repeat.until ? ` until ${formatInZone(new Date(repeat.until), zone)}` : "";
  const times = repeat.maxRuns ? `, ${repeat.maxRuns} times` : "";
  return `${every}${on}${until}${times}`;
};

module.exports = {
  UNITS,
  WEEKDAYS,
  MIN_INTERVAL_MINUTES,
  ScheduleError,
  isTimeZone,
  defaultTimeZone,
  resolveTimeZone,
  wallClock,
  fromWallClock,
  parseDateTime,
  normaliseRepeat,
  nextOccurrence,
  formatInZone,
  describeRepeat,
};
