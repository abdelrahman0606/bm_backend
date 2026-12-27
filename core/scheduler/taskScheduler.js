/**
 * One timer for every scheduled task.
 *
 * The tasks are in the database, ordered by when they are next due. This holds
 * a single timer, set to the earliest of them, and sleeps until then:
 *
 *   - it fires, claims what is due, runs it, and is set to the next one;
 *   - a new task is compared with the one the timer is set to. Earlier, and
 *     the timer moves; later, and nothing happens at all - no query, no timer;
 *   - a thousand waiting tasks cost what one does.
 *
 * What it knows is in the database, not in memory, so a restart loses nothing:
 * `start()` reads the earliest task and sets the timer again.
 *
 * It knows nothing about what a task is. `store` finds and claims, `run` does
 * the work, and both are handed in.
 *
 * @typedef {object} Store
 * @property {(now: Date) => Promise<object|null>} claimNext  Takes one due task
 *   so that nobody else can. Must be atomic.
 * @property {() => Promise<Date|null>} nextWakeAt  When there is next something to do.
 * @property {(now: Date) => Promise<void>} [recover]  Settles tasks whose
 *   worker died while running them.
 */

/**
 * The longest sleep, even with nothing to do.
 *
 * A backstop, not a poll: one indexed query every few minutes, for a task
 * another process saved and a clock that was changed. It also keeps the delay
 * inside what `setTimeout` can hold, which is under 25 days.
 */
const MAX_SLEEP_MS = 5 * 60 * 1000;

/** How long to wait before trying again when the database did not answer. */
const RETRY_MS = 10 * 1000;

const CONCURRENCY = 5;

const systemClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
});

class TaskScheduler {
  constructor({
    store,
    run,
    clock = systemClock,
    maxSleepMs = MAX_SLEEP_MS,
    retryMs = RETRY_MS,
    concurrency = CONCURRENCY,
    onError = (error) => console.error(`[scheduler] ${error.message}`),
  }) {
    if (!store || typeof run !== "function") throw new Error("TaskScheduler needs { store, run }.");
    this.store = store;
    this.run = run;
    this.clock = clock;
    this.maxSleepMs = maxSleepMs;
    this.retryMs = retryMs;
    this.concurrency = concurrency;
    this.onError = onError;

    this.started = false;
    this.running = new Set();
    this._timer = null;
    this._wakeAt = Infinity;
    this._cycling = null;
    this._again = false;
  }

  /** When the timer is set to go off, or null when it is not set. */
  get wakeAt() {
    return Number.isFinite(this._wakeAt) ? new Date(this._wakeAt) : null;
  }

  start() {
    if (this.started) return Promise.resolve();
    this.started = true;
    return this._cycle();
  }

  /** Stops the timer and gives what is already running a moment to finish. */
  async stop({ graceMs = 10 * 1000 } = {}) {
    this.started = false;
    this._disarm();
    if (this.running.size === 0) return;
    let timer;
    await Promise.race([
      Promise.allSettled([...this.running]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Told of a task that was saved or moved, due at `at`.
   *
   * Call it after the save. Only an earlier one matters: anything later than
   * what the timer is set to will be found when it goes off.
   */
  notify(at) {
    if (!this.started) return;
    const due = new Date(at).getTime();
    if (Number.isNaN(due)) return;
    // Mid-cycle the timer is about to be set from a read that may have been
    // made before this save, so the read is made again.
    if (this._cycling) this._again = true;
    else if (due < this._wakeAt) this._arm(due);
  }

  _disarm() {
    if (this._timer !== null) this.clock.clearTimeout(this._timer);
    this._timer = null;
    this._wakeAt = Infinity;
  }

  _arm(at) {
    this._disarm();
    if (!this.started) return;
    const now = this.clock.now();
    this._wakeAt = Math.min(at, now + this.maxSleepMs);
    this._timer = this.clock.setTimeout(() => {
      this._timer = null;
      this._wakeAt = Infinity;
      this._cycle();
    }, Math.max(0, this._wakeAt - now));
    // Never what keeps the process open.
    if (typeof this._timer?.unref === "function") this._timer.unref();
  }

  /** One pass at a time; asked for during a pass, another follows it. */
  _cycle() {
    if (this._cycling) {
      this._again = true;
      return this._cycling;
    }
    this._cycling = (async () => {
      do {
        this._again = false;
        await this._pass();
      } while (this._again && this.started);
    })().finally(() => {
      this._cycling = null;
    });
    return this._cycling;
  }

  async _pass() {
    try {
      if (this.store.recover) await this.store.recover(new Date(this.clock.now()));

      while (this.started && this.running.size < this.concurrency) {
        const task = await this.store.claimNext(new Date(this.clock.now()));
        if (!task) break;
        this._launch(task);
      }

      // Full: the first to finish makes the next pass. Setting the timer to a
      // task that is already due would only spin until then.
      if (this.running.size >= this.concurrency) {
        this._arm(Infinity);
        return;
      }

      const next = await this.store.nextWakeAt();
      this._arm(next ? new Date(next).getTime() : Infinity);
    } catch (error) {
      this.onError(error);
      this._arm(this.clock.now() + this.retryMs);
    }
  }

  /** Not awaited by the pass, so a slow task never holds up the others. */
  _launch(task) {
    const work = Promise.resolve()
      .then(() => this.run(task))
      .catch((error) => this.onError(error))
      .finally(() => {
        this.running.delete(work);
        if (this.started) this._cycle();
      });
    this.running.add(work);
  }
}

module.exports = { TaskScheduler, MAX_SLEEP_MS, RETRY_MS, CONCURRENCY };
