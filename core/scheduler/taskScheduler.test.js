const test = require("node:test");
const assert = require("node:assert/strict");

const { TaskScheduler } = require("./taskScheduler");

/**
 * The timer, on a clock the test turns by hand. What is counted matters as
 * much as what runs: one timer, and no query for a task that changes nothing.
 */

const settle = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };

const makeClock = () => {
  const clock = {
    time: 0, timers: new Map(), id: 0, armed: 0,
    now: () => clock.time,
    setTimeout: (fn, ms) => { clock.id += 1; clock.armed += 1; clock.timers.set(clock.id, { fn, at: clock.time + ms }); return clock.id; },
    clearTimeout: (id) => clock.timers.delete(id),
    async advance(ms) {
      const end = clock.time + ms;
      for (;;) {
        await settle();
        const due = [...clock.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        clock.timers.delete(due[0]);
        clock.time = Math.max(clock.time, due[1].at);
        due[1].fn();
      }
      clock.time = end;
      await settle();
    },
  };
  return clock;
};

const makeStore = (dueTimes = []) => {
  const store = {
    waiting: dueTimes.map((at) => ({ at })), queries: 0, down: false,
    async claimNext(now) {
      store.queries += 1;
      if (store.down) throw new Error("no database");
      const task = store.waiting.filter((t) => t.at <= now.getTime()).sort((a, b) => a.at - b.at)[0];
      if (!task) return null;
      store.waiting.splice(store.waiting.indexOf(task), 1);
      return task;
    },
    async nextWakeAt() {
      store.queries += 1;
      return store.waiting.length ? new Date(Math.min(...store.waiting.map((t) => t.at))) : null;
    },
  };
  return store;
};

const build = (dueTimes, options = {}) => {
  const clock = makeClock();
  const store = makeStore(dueTimes);
  const ran = [];
  const scheduler = new TaskScheduler({
    store, clock, maxSleepMs: 1e9, onError: () => {},
    run: async (task) => { ran.push([task.at, clock.now()]); },
    ...options,
  });
  return { clock, store, ran, scheduler };
};

test("a thousand tasks wait on one timer, set to the first of them", async () => {
  const { clock, scheduler } = build(Array.from({ length: 1000 }, (_, i) => 5000 + i * 1000));
  await scheduler.start();
  assert.equal(clock.timers.size, 1);
  assert.equal(scheduler.wakeAt.getTime(), 5000);
});

test("each runs at its time, in order", async () => {
  const { clock, ran, scheduler } = build([9000, 3000, 6000]);
  await scheduler.start();
  await clock.advance(2999);
  assert.deepEqual(ran, []);
  await clock.advance(10000);
  assert.deepEqual(ran, [[3000, 3000], [6000, 6000], [9000, 9000]]);
});

test("a later task costs nothing; an earlier one moves the timer", async () => {
  const { clock, store, ran, scheduler } = build([10000]);
  await scheduler.start();
  const [queries, armed] = [store.queries, clock.armed];

  store.waiting.push({ at: 20000 });
  scheduler.notify(new Date(20000));
  assert.deepEqual([store.queries, clock.armed], [queries, armed]);

  store.waiting.push({ at: 4000 });
  scheduler.notify(new Date(4000));
  assert.equal(scheduler.wakeAt.getTime(), 4000);
  assert.equal(clock.timers.size, 1);
  assert.equal(store.queries, queries, "and moving it needs no query either");

  await clock.advance(30000);
  assert.deepEqual(ran.map(([at]) => at), [4000, 10000, 20000]);
});

test("a task saved while the timer is being set is not slept through", async () => {
  const { clock, store, ran, scheduler } = build([]);
  const read = store.nextWakeAt;
  store.nextWakeAt = async () => {
    const answer = await read();
    if (store.waiting.length === 0 && ran.length === 0) {
      store.waiting.push({ at: 1000 });
      scheduler.notify(new Date(1000));
    }
    return answer;
  };
  await scheduler.start();
  await clock.advance(1000);
  assert.deepEqual(ran, [[1000, 1000]]);
});

test("what came due while the server was off runs when it starts", async () => {
  const { clock, ran, scheduler } = build([-5000, -1000]);
  await scheduler.start();
  await clock.advance(0);
  assert.equal(ran.length, 2);
});

test("a slow task does not hold up the others, and no more run at once than allowed", async () => {
  const release = [];
  let active = 0;
  let most = 0;
  const { clock, scheduler } = build([1000, 1000, 1000, 1000], {
    concurrency: 2,
    run: async () => {
      active += 1; most = Math.max(most, active);
      await new Promise((resolve) => release.push(resolve));
      active -= 1;
    },
  });
  await scheduler.start();
  await clock.advance(1000);
  assert.equal(release.length, 2);
  release[0]();
  await clock.advance(0);
  assert.equal(release.length, 3, "one finished, so one more started");
  release[1](); release[2]();
  await clock.advance(0);
  release[3]();
  await clock.advance(0);
  assert.equal(most, 2);
  assert.equal(scheduler.running.size, 0);
});

test("a database that is down is asked again, and nothing is lost", async () => {
  const { clock, store, ran, scheduler } = build([1000], { retryMs: 500 });
  store.down = true;
  await scheduler.start();
  await clock.advance(3000);
  assert.deepEqual(ran, []);
  store.down = false;
  await clock.advance(500);
  assert.equal(ran.length, 1);
});

test("a task that throws does not stop the timer", async () => {
  const seen = [];
  const { clock, scheduler } = build([1000, 2000], { run: async (task) => { seen.push(task.at); throw new Error("x"); } });
  await scheduler.start();
  await clock.advance(5000);
  assert.deepEqual(seen, [1000, 2000]);
});

test("a date months away does not overflow the timer", async () => {
  const far = 200 * 24 * 3600 * 1000;
  const { clock, scheduler } = build([far], { maxSleepMs: 300000 });
  await scheduler.start();
  assert.ok([...clock.timers.values()].every((t) => t.at - clock.now() <= 300000));
});

test("stopped, it runs nothing and waits for what is running", async () => {
  const { clock, ran, scheduler } = build([1000]);
  await scheduler.start();
  await scheduler.stop();
  assert.equal(clock.timers.size, 0);
  scheduler.notify(new Date(500));
  await clock.advance(5000);
  assert.deepEqual(ran, []);
});
