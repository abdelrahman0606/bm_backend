const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Checking in from the machine you are sitting at.
 *
 * The desktop has no camera, so the enrolled device stands in for the scanned
 * code. Everything here is about what that substitution may and may not let
 * through: the right machine for the right person in the right company, alive
 * recently, and refused four distinguishable ways when it is not.
 *
 * Nothing in these tests reads an identity out of the request. The employee
 * comes from the verified token and the company from the user's own
 * relationships, so a device id is only ever usable by the person it was
 * enrolled for — which is the whole reason it is a better proof than a code
 * somebody can photograph.
 */

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const hoursAgo = (hours) => new Date(Date.now() - hours * 60 * 60 * 1000);

let devices = {};

define("../device_control/deviceModel", {
  findById: (id) => ({
    // The real model returns a thenable query; the guard awaits it and also
    // calls `.catch` on it for a malformed id, so both are here.
    then: (resolve) => resolve(devices[id] || null),
    catch: () => ({ then: (resolve) => resolve(devices[id] || null) }),
  }),
});

const { resolveCheckInDevice, _freshnessHours } = require("./deviceCheckInGuard");

const reset = () => {
  devices = {
    "d-ok": {
      _id: "d-ok",
      employeeId: "u1",
      companyId: "c1",
      name: "Reception PC",
      platform: "windows",
      status: "active",
      lastSeenAt: hoursAgo(1),
    },
  };
  delete process.env.ATTENDANCE_DEVICE_FRESHNESS_HOURS;
};

const resolve = (deviceId, overrides = {}) =>
  resolveCheckInDevice({ deviceId, userId: "u1", companyId: "c1", ...overrides });

test("an enrolled, active, recently-seen machine of this employee is accepted", async () => {
  reset();
  const device = await resolve("d-ok");
  assert.equal(device.name, "Reception PC");
});

test("a machine nobody enrolled is refused, and told how to fix it", async () => {
  reset();
  await assert.rejects(() => resolve("d-unknown"), /not enrolled/);
});

test("a check-in with no machine at all is refused", async () => {
  reset();
  await assert.rejects(() => resolve(""), /did not say which device/);
  await assert.rejects(() => resolve(null), /did not say which device/);
});

test("somebody else's machine is refused without saying whose it is", async () => {
  reset();
  devices["d-ok"].employeeId = "u2";
  await assert.rejects(
    () => resolve("d-ok"),
    (error) => {
      assert.match(error.message, /not enrolled to you/);
      assert.doesNotMatch(
        error.message,
        /u2/,
        "confirming whose machine it is answers a question the caller may not ask",
      );
      return true;
    },
  );
});

test("a machine of another company cannot vouch for this company's attendance", async () => {
  reset();
  devices["d-ok"].companyId = "c2";
  await assert.rejects(() => resolve("d-ok"), /different company/);
});

test("an enrollment nobody finished is refused as pending, not as unknown", async () => {
  reset();
  devices["d-ok"].status = "pending";
  await assert.rejects(() => resolve("d-ok"), /not been completed/);
});

test("a blocked machine is refused and named as blocked", async () => {
  reset();
  devices["d-ok"].status = "blocked";
  await assert.rejects(() => resolve("d-ok"), /is blocked/);
});

test("a machine that has not reported in cannot vouch for anybody", async () => {
  reset();
  devices["d-ok"].lastSeenAt = hoursAgo(40);
  await assert.rejects(
    () => resolve("d-ok"),
    /has not reported in for over 12 hours/,
    "a laptop in a drawer is not a laptop somebody is sitting at",
  );
});

test("a machine that has never reported in is refused too", async () => {
  reset();
  devices["d-ok"].lastSeenAt = null;
  await assert.rejects(() => resolve("d-ok"), /has not reported in/);
});

test("the freshness window is a setting, because offices differ", async () => {
  reset();
  devices["d-ok"].lastSeenAt = hoursAgo(20);
  await assert.rejects(() => resolve("d-ok"), /over 12 hours/);

  process.env.ATTENDANCE_DEVICE_FRESHNESS_HOURS = "48";
  assert.equal(_freshnessHours(), 48);
  const device = await resolve("d-ok");
  assert.equal(device.name, "Reception PC");
});

test("a nonsense freshness setting falls back rather than disabling the check", () => {
  reset();
  ["0", "-5", "nonsense", "99999"].forEach((value) => {
    process.env.ATTENDANCE_DEVICE_FRESHNESS_HOURS = value;
    assert.equal(_freshnessHours(), 12, value);
  });
});
