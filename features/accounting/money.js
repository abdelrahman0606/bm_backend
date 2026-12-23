const mongoose = require("mongoose");

/**
 * Exact decimal arithmetic for money.
 *
 * JavaScript's `Number` cannot represent most monetary amounts: `0.1 + 0.2`
 * is `0.30000000000000004`, and a payroll run that adds a few thousand of
 * those does not balance. A ledger that does not balance is not a ledger, so
 * no money in this feature is ever a `Number` — not in a calculation, not in
 * a model, not on the wire.
 *
 * The representation is a `BigInt` of minor-unit *units* plus a decimal
 * `scale`: `{units: 123450n, scale: 4}` is `12.3450`. Addition, subtraction
 * and comparison are exact at any scale. Multiplication is exact (scales
 * add). Division is the only operation that must round, and it says so by
 * taking the scale to round to.
 *
 * On the way out it becomes a `Decimal128` for MongoDB and a plain decimal
 * **string** for JSON. It is never serialized as a number, because a client
 * parsing it as a double would undo the whole exercise.
 *
 * No dependency: this is ~200 lines of BigInt and the alternative is adding a
 * decimal library to a project that has none.
 */

/** The most fractional digits any intermediate value keeps. */
const MAX_SCALE = 12;

/** Rounding modes. Accounting rounds half away from zero unless told not to. */
const ROUND_HALF_UP = "HALF_UP";
const ROUND_HALF_EVEN = "HALF_EVEN";
const ROUND_DOWN = "ROUND_DOWN";

const TEN = 10n;

const _pow10 = (n) => TEN ** BigInt(n);

class Decimal {
  /**
   * @param {bigint} units minor units at `scale`
   * @param {number} scale number of fractional digits, 0..MAX_SCALE
   */
  constructor(units, scale) {
    this.units = units;
    this.scale = scale;
  }

  /** Re-expresses this value at `scale`, which must not lose digits. */
  _at(scale) {
    if (scale === this.scale) return this;
    if (scale < this.scale) {
      throw new Error(
        `refusing to rescale ${this.toString()} from ${this.scale} to ${scale}: that would drop digits silently`
      );
    }
    return new Decimal(this.units * _pow10(scale - this.scale), scale);
  }

  isZero() {
    return this.units === 0n;
  }

  isNegative() {
    return this.units < 0n;
  }

  isPositive() {
    return this.units > 0n;
  }

  negate() {
    return new Decimal(-this.units, this.scale);
  }

  abs() {
    return this.units < 0n ? this.negate() : this;
  }

  plus(other) {
    const b = decimal(other);
    const scale = Math.max(this.scale, b.scale);
    return new Decimal(this._at(scale).units + b._at(scale).units, scale);
  }

  minus(other) {
    return this.plus(decimal(other).negate());
  }

  times(other) {
    const b = decimal(other);
    const scale = this.scale + b.scale;
    const product = new Decimal(this.units * b.units, scale);
    // Exact, but the scale grows without bound across a chain of
    // multiplications; trimming trailing zeros keeps it bounded without
    // changing the value.
    return scale > MAX_SCALE ? product.round(MAX_SCALE) : product._trim();
  }

  /**
   * Divides, rounding to `scale` digits. Division cannot be exact in general,
   * so the caller has to say how precise an answer it wants.
   */
  dividedBy(other, scale = MAX_SCALE, mode = ROUND_HALF_UP) {
    const b = decimal(other);
    if (b.isZero()) throw new Error("division by zero");

    // (a / b) at `scale` digits = a.units * 10^(scale + b.scale - a.scale) / b.units
    const shift = scale + b.scale - this.scale;
    const numerator =
      shift >= 0 ? this.units * _pow10(shift) : this.units;
    const denominator =
      shift >= 0 ? b.units : b.units * _pow10(-shift);

    return new Decimal(_divideRounded(numerator, denominator, mode), scale);
  }

  /** This value as a percentage of itself — `x.percent(15)` is 15% of x. */
  percent(rate, scale = MAX_SCALE) {
    return this.times(rate).dividedBy(100, scale);
  }

  /** Rounds to `scale` fractional digits. */
  round(scale, mode = ROUND_HALF_UP) {
    if (scale >= this.scale) return this._at(scale);
    const divisor = _pow10(this.scale - scale);
    return new Decimal(_divideRounded(this.units, divisor, mode), scale);
  }

  /** -1, 0 or 1. */
  compare(other) {
    const b = decimal(other);
    const scale = Math.max(this.scale, b.scale);
    const left = this._at(scale).units;
    const right = b._at(scale).units;
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }

  equals(other) {
    return this.compare(other) === 0;
  }

  greaterThan(other) {
    return this.compare(other) > 0;
  }

  lessThan(other) {
    return this.compare(other) < 0;
  }

  /** Drops trailing fractional zeros. Same value, smaller scale. */
  _trim() {
    let { units, scale } = this;
    while (scale > 0 && units % TEN === 0n) {
      units /= TEN;
      scale -= 1;
    }
    return new Decimal(units, scale);
  }

  /** The canonical decimal string. This is what goes on the wire. */
  toString() {
    const negative = this.units < 0n;
    let digits = (negative ? -this.units : this.units).toString();

    if (this.scale === 0) return negative ? `-${digits}` : digits;

    digits = digits.padStart(this.scale + 1, "0");
    const whole = digits.slice(0, digits.length - this.scale);
    const fraction = digits.slice(digits.length - this.scale);
    return `${negative ? "-" : ""}${whole}.${fraction}`;
  }

  toJSON() {
    return this.toString();
  }

  /** For MongoDB. `Decimal128` stores the value, not an approximation of it. */
  toDecimal128() {
    return mongoose.Types.Decimal128.fromString(this.toString());
  }

  /**
   * A `Number`, for the rare non-financial use — a chart axis, a percentage
   * in a tooltip. Never for storage, never for a calculation whose result is
   * persisted.
   */
  toNumber() {
    return Number(this.toString());
  }
}

/** Integer division of BigInts with an explicit rounding mode. */
const _divideRounded = (numerator, denominator, mode) => {
  if (denominator < 0n) {
    return _divideRounded(-numerator, -denominator, mode);
  }

  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;

  const quotient = absolute / denominator;
  const remainder = absolute % denominator;

  let rounded = quotient;
  if (remainder !== 0n && mode !== ROUND_DOWN) {
    const twice = remainder * 2n;
    if (twice > denominator) {
      rounded = quotient + 1n;
    } else if (twice === denominator) {
      if (mode === ROUND_HALF_UP) {
        rounded = quotient + 1n;
      } else if (mode === ROUND_HALF_EVEN && quotient % 2n !== 0n) {
        rounded = quotient + 1n;
      }
    }
  }

  return negative ? -rounded : rounded;
};

const ZERO = new Decimal(0n, 0);

/**
 * Parses anything the API might be handed into an exact [Decimal].
 *
 * Accepts a `Decimal`, a decimal string, a `Decimal128` (what Mongo gives
 * back), Mongo's extended-JSON `{$numberDecimal}`, and a `Number` — the last
 * one through its own string form, which is the shortest representation that
 * round-trips, so nothing is invented. `null`, `undefined` and `""` are zero,
 * because an absent amount on an optional line is zero and not an error.
 */
const decimal = (value) => {
  if (value instanceof Decimal) return value;
  if (value === null || value === undefined || value === "") return ZERO;

  if (typeof value === "bigint") return new Decimal(value, 0);

  if (typeof value === "object") {
    // Decimal128 and extended JSON both answer here.
    if (typeof value.toString === "function" && value._bsontype === "Decimal128") {
      return _parseString(value.toString());
    }
    if (value.$numberDecimal !== undefined) {
      return _parseString(String(value.$numberDecimal));
    }
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`not a monetary amount: ${value}`);
    }
    return _parseString(String(value));
  }

  if (typeof value === "string") return _parseString(value);

  throw new Error(`not a monetary amount: ${String(value)}`);
};

const _parseString = (raw) => {
  const text = raw.trim();
  if (text === "" || text === "-" || text === "+") return ZERO;

  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new Error(`not a monetary amount: ${raw}`);

  const [, sign, whole = "", fraction = "", exponent] = match;
  if (whole === "" && fraction === "") {
    throw new Error(`not a monetary amount: ${raw}`);
  }

  let units = BigInt(`${whole || "0"}${fraction}`);
  let scale = fraction.length;

  if (exponent) {
    const shift = Number(exponent);
    if (shift > 0) {
      if (scale >= shift) {
        scale -= shift;
      } else {
        units *= _pow10(shift - scale);
        scale = 0;
      }
    } else if (shift < 0) {
      scale += -shift;
    }
  }

  if (sign === "-") units = -units;

  if (scale > MAX_SCALE) {
    return new Decimal(units, scale).round(MAX_SCALE);
  }
  return new Decimal(units, scale);
};

/** Whether `value` is something [decimal] can read at all. */
const isAmount = (value) => {
  try {
    decimal(value);
    return true;
  } catch (error) {
    return false;
  }
};

/** Sums a list exactly. Empty list is zero, never `undefined`. */
const sum = (values) =>
  values.reduce((total, value) => total.plus(decimal(value)), ZERO);

/** Shorthand used across the services. */
const d = decimal;

/** A `Decimal128` for storage, rounded to `scale` first. */
const toStored = (value, scale) => decimal(value).round(scale).toDecimal128();

/**
 * A decimal string for the wire, at `scale` digits.
 *
 * Fixed scale on purpose: a column of amounts where some show two decimals
 * and some show none is a column nobody can read down.
 */
const toWire = (value, scale) => decimal(value).round(scale).toString();

module.exports = {
  Decimal,
  ZERO,
  MAX_SCALE,
  ROUND_HALF_UP,
  ROUND_HALF_EVEN,
  ROUND_DOWN,
  decimal,
  d,
  isAmount,
  sum,
  toStored,
  toWire,
};
