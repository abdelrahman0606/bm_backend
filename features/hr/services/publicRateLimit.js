/**
 * A rate limit for the one unauthenticated write in this feature.
 *
 * **In-memory, and therefore per process.** This deployment adds no dependency
 * for it, and an in-memory counter is the honest shape of what is available:
 * run two instances behind a load balancer and each gets its own allowance, so
 * the effective limit is the stated one times the number of instances. That is
 * a real limitation and it is stated here rather than discovered later — but
 * the alternative was either a new dependency or nothing at all, and nothing at
 * all means a single script can fill a company's pipeline with ten thousand
 * applications overnight.
 *
 * Two limits, because they stop different things:
 *
 *  - **per IP**, which stops the script;
 *  - **per email per posting**, which stops the same candidate from submitting
 *     forty times because they did not see a confirmation. That one is the
 *     common case, and it is not an attack.
 */

/** key → { count, resetAt } */
const _buckets = new Map();

/**
 * Keeps the map from growing without bound.
 *
 * Called on write rather than on a timer: a timer would keep the process alive
 * and would run on an idle server with nothing to clean. Amortized, because it
 * only sweeps once the map is big enough to be worth sweeping.
 */
const _sweep = (now) => {
  if (_buckets.size < 512) return;
  for (const [key, bucket] of _buckets) {
    if (bucket.resetAt <= now) _buckets.delete(key);
  }
};

/**
 * Records a hit against `key` and says whether it is over the limit.
 *
 * A fixed window, not a sliding one. A sliding window is better and needs a
 * store; a fixed window's worst case is twice the limit across a boundary,
 * which for a job application form is not worth a dependency.
 */
const hit = (key, { limit, windowMs }) => {
  const now = Date.now();
  _sweep(now);

  const bucket = _buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    _buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
  }

  bucket.count += 1;
  if (bucket.count > limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }

  return { allowed: true, remaining: limit - bucket.count, retryAfterSeconds: 0 };
};

/**
 * The caller's address.
 *
 * `req.ip` honours `trust proxy` when the app sets it and is the right answer
 * either way; the fallback is only for a request with no socket, which is a
 * test.
 */
const addressOf = (req) =>
  String(req.ip || req.socket?.remoteAddress || "unknown");

/** Clears every bucket. For tests, which must not inherit each other's counts. */
const reset = () => _buckets.clear();

module.exports = { hit, addressOf, reset };
