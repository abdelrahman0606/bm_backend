const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Taking attendance through the assistant.
 *
 * Two things are worth testing here and the rest follows from them.
 *
 * The first is the **order**. The three verifications refine one record, and
 * the assistant must know where somebody is in that sequence without being
 * told — otherwise it asks for a scan after a scan, or skips to the end. The
 * position is read from `verificationMethod`, so these tests pin every value
 * it can take, including the one that only the desktop path produces.
 *
 * The second is that **nothing is recorded on the model's say-so**. A QR
 * token, a face scan and a device id are things the client supplies; a model
 * can write any of them and none of it reaches a handler. That is enforced in
 * `core/ai_agent/agentDeviceStep.js` and tested there; what is tested here is
 * that these tools actually declare their steps, so the enforcement has
 * something to act on.
 */

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

/** What the fake services were asked to do, so a test can look. */
const seen = { registrations: [], checkIns: [], faces: [], locations: [], qrSessions: 0, queries: [] };
let today = null;
let faceStatus = { allowed: true, status: "approved" };
let approver = true;

define("../attendance/attendanceService", {
  getTodayAttendance: async () => today,
  checkIn: async (data, userId) => {
    seen.checkIns.push({ ...data, userId });
    if (today) {
      const error = new Error("Attendance for today is already recorded");
      error.statusCode = 400;
      throw error;
    }
    if (data.type === "offline" && !data.qrToken && !data.deviceId) {
      throw new Error("an offline check-in needs either qrToken or deviceId");
    }
    today = {
      id: "a1",
      type: "offline",
      verified: true,
      verificationMethod: data.deviceId ? "device" : "qr",
      timestamp: new Date("2026-12-24T08:00:00Z"),
      extra: data.deviceId ? { deviceName: "Reception PC", devicePlatform: "windows" } : null,
    };
    return today;
  },
  registerFaceProfile: async (data, userId) => {
    seen.faces.push({ ...data, userId });
    if (!faceStatus.allowed) {
      const error = new Error("Your face registration is still awaiting approval.");
      error.statusCode = 403;
      throw error;
    }
    today = {
      ...(today || { id: "a1", type: "online", verified: true }),
      verificationMethod: "face",
      similarity: data.similarity,
      timestamp: new Date("2026-12-24T08:05:00Z"),
    };
    return today;
  },
  registerLocation: async (data, userId) => {
    seen.locations.push({ ...data, userId });
    today = {
      ...(today || { id: "a1", type: "online", verified: true }),
      verificationMethod: "location",
      latitude: data.latitude,
      longitude: data.longitude,
      address: data.address,
      timestamp: new Date("2026-12-24T08:06:00Z"),
    };
    return today;
  },
  getAttendances: async (userId, query) => {
    seen.queries.push({ userId, query });
    return {
      attendances: [
        {
          id: "a9",
          type: "offline",
          verified: true,
          verificationMethod: "location",
          timestamp: new Date("2026-12-23T08:00:00Z"),
          latitude: 30,
          address: "Cairo",
        },
      ],
      pagination: { total: 1 },
    };
  },
  generateQrSession: async () => {
    seen.qrSessions += 1;
    return { token: "a-one-minute-token", expiresAt: new Date("2026-12-24T08:01:00Z") };
  },
});

define("../attendance/faceRegistrationService", {
  faceVerificationAllowed: async () => faceStatus,
  canApproveForCompany: async () => approver,
  getMyStatus: async () => ({ id: "r2", status: faceStatus.status, companyId: "company-1" }),
  decide: async (userId, id, data) => {
    seen.decisions = [...(seen.decisions || []), { userId, id, ...data }];
    faceStatus = { allowed: true, status: "approved" };
    return { registration: { status: "approved" } };
  },
  requestRegistration: async (userId, data) => {
    seen.registrations.push({ ...data, userId });
    faceStatus = { allowed: false, status: "pending" };
    return { registration: { id: "r2", status: "pending", companyId: "company-1" }, created: true };
  },
  listForApprover: async () => ({
    registrations: [
      { id: "r1", userId: "u-sara", status: "pending", photo: { fileId: "f1" }, user: { fullName: "Sara Nabil" } },
      { id: "r2", userId: "u1", status: "pending", photo: null, user: { fullName: "Me" } },
    ],
    pagination: { total: 2 },
  }),
});

define("../../core/access/companyResolver", {
  resolveCompanyForUser: async () => "company-1",
  companiesForUser: async () => ["company-1"],
  userBelongsToCompany: async () => true,
});

const USERS = [
  { id: "u-ahmed", fullName: "Ahmed Hassan", email: "ahmed@example.com" },
  { id: "u-ahmad", fullName: "Ahmad Hussein", email: "ahmad@example.com" },
  { id: "u-sara", fullName: "Sara Nabil", email: "sara@example.com" },
];

define("../users/userService", {
  getAllUsers: async ({ search }) => {
    const term = String(search || "").toLowerCase();
    const users = USERS.filter((u) => u.fullName.toLowerCase().includes(term));
    return { users, pagination: { total: users.length } };
  },
});

// Loaded after the stubs, so the tools close over them.
const { buildAttendanceTools, NEXT_STEPS, _nextStepFor } = require("./tools/attendanceTools");
const { ToolCall } = require("../../core/ai_agent/agentTool");
const { deviceSlots } = require("../../core/ai_agent/agentDeviceStep");
const engine = require("../../core/access/permissionEngine");

const actor = new engine.Actor({ id: "u1", role: "master", permissions: [] });
const toolsByName = () => {
  const map = new Map();
  buildAttendanceTools({ userId: "u1", actor }).forEach((tool) => map.set(tool.name, tool));
  return map;
};

const reset = () => {
  seen.checkIns = [];
  seen.faces = [];
  seen.locations = [];
  seen.queries = [];
  seen.qrSessions = 0;
  today = null;
  faceStatus = { allowed: true, status: "approved" };
  approver = true;
};

const call = (name, args = {}) => toolsByName().get(name).handler(new ToolCall(name, args));

// ---------------------------------------------------------------------------
// Knowing where you are in the flow
// ---------------------------------------------------------------------------

test("the next step is read from how far the record got", () => {
  assert.equal(_nextStepFor(null), NEXT_STEPS.CHOOSE_MODE);
  assert.equal(_nextStepFor({ verificationMethod: "qr" }), NEXT_STEPS.FACE_SCAN);
  assert.equal(
    _nextStepFor({ verificationMethod: "device" }),
    NEXT_STEPS.FACE_SCAN,
    "a desktop check-in is at the same point a scan leaves you",
  );
  assert.equal(_nextStepFor({ verificationMethod: "face" }), NEXT_STEPS.LOCATION);
  assert.equal(_nextStepFor({ verificationMethod: "location" }), NEXT_STEPS.DONE);
});

test("a record with no method at all is treated as needing the face scan", () => {
  assert.equal(
    _nextStepFor({ verificationMethod: undefined }),
    NEXT_STEPS.FACE_SCAN,
    "something created it, so the mode is settled and the scan is what is left",
  );
});

test("status on an empty day asks for the mode and says nothing is recorded", async () => {
  reset();
  const outcome = await call("attendance_status");
  assert.equal(outcome.ok, true);
  assert.equal(outcome.data.attended, false);
  assert.equal(outcome.data.next_step, NEXT_STEPS.CHOOSE_MODE);
  assert.match(outcome.data.next_step_means, /offline|online/);
});

test("status carries the face gate, so the camera is not opened for nothing", async () => {
  reset();
  faceStatus = { allowed: false, status: "pending" };
  const outcome = await call("attendance_status");
  assert.equal(outcome.data.face_attendance.allowed, false);
  assert.match(outcome.data.face_attendance.guidance, /awaiting approval/);
});

test("status on a finished day says so and asks for nothing", async () => {
  reset();
  today = {
    id: "a1",
    type: "online",
    verified: true,
    verificationMethod: "location",
    address: "Cairo",
    timestamp: new Date(),
  };
  const outcome = await call("attendance_status");
  assert.equal(outcome.data.complete, true);
  assert.equal(outcome.data.next_step, NEXT_STEPS.DONE);
});

// ---------------------------------------------------------------------------
// The steps themselves
// ---------------------------------------------------------------------------

test("every step that needs the device declares it", () => {
  const tools = toolsByName();
  assert.deepEqual(
    [
      "check_in_offline",
      "check_in_with_device",
      "submit_attendance_face",
      "submit_attendance_location",
    ].map((name) => deviceSlots(tools.get(name)).map((slot) => slot.kind)),
    [["qr_token"], ["device_identity"], ["face_scan"], ["location"]],
  );
});

test("no read declares a device step", () => {
  const tools = toolsByName();
  ["attendance_status", "list_attendance"].forEach((name) => {
    assert.deepEqual(deviceSlots(tools.get(name)), [], name);
  });
});

test("an offline check-in passes the scanned code through and says what is next", async () => {
  reset();
  const outcome = await call("check_in_offline", { qr_token: "scanned-code" });
  assert.equal(outcome.ok, true);
  assert.deepEqual(seen.checkIns, [
    { type: "offline", qrToken: "scanned-code", userId: "u1" },
  ]);
  assert.equal(outcome.data.next_step, NEXT_STEPS.FACE_SCAN);
});

test("a desktop check-in sends the machine, not a code, and is recorded as such", async () => {
  reset();
  const outcome = await call("check_in_with_device", { device_id: "d-reception" });
  assert.equal(outcome.ok, true);
  assert.deepEqual(seen.checkIns, [
    { type: "offline", deviceId: "d-reception", userId: "u1" },
  ]);
  assert.equal(outcome.data.proved_by, "enrolled_device");
  assert.equal(
    outcome.data.today.method,
    "device",
    "a device check-in must never be filed as though a code had been scanned",
  );
  assert.equal(outcome.data.device_name, "Reception PC");
});

test("the face step sends only the score and the photo", async () => {
  reset();
  await call("submit_attendance_face", {
    face_scan: { similarity: 0.94, photo: { id: "p1" } },
  });
  assert.deepEqual(seen.faces, [
    { similarity: 0.94, photo: { id: "p1" }, userId: "u1" },
  ]);
});

test("a face step refused by the registration gate fails with the service's own words", async () => {
  reset();
  faceStatus = { allowed: false, status: "pending" };
  await assert.rejects(
    () => call("submit_attendance_face", { face_scan: { similarity: 0.9, photo: null } }),
    /awaiting approval/,
  );
});

test("the location step finishes the flow", async () => {
  reset();
  const outcome = await call("submit_attendance_location", {
    location: { latitude: 30.1, longitude: 31.2, address: "Cairo" },
  });
  assert.equal(outcome.data.complete, true);
  assert.equal(outcome.data.next_step, NEXT_STEPS.DONE);
  assert.deepEqual(seen.locations, [
    { latitude: 30.1, longitude: 31.2, address: "Cairo", userId: "u1" },
  ]);
});

test("the three steps in order leave one record that reads as finished", async () => {
  reset();
  await call("check_in_offline", { qr_token: "code" });
  await call("submit_attendance_face", { face_scan: { similarity: 0.9, photo: null } });
  const last = await call("submit_attendance_location", {
    location: { latitude: 30, longitude: 31, address: "Cairo" },
  });
  assert.equal(last.data.today.id, "a1", "one record, refined three times");
  assert.equal(last.data.today.method, "location");
});

// ---------------------------------------------------------------------------
// Reading records
// ---------------------------------------------------------------------------

test("listing without an employee reads your own", async () => {
  reset();
  const outcome = await call("list_attendance");
  assert.equal(outcome.data.employee_id, "u1");
  assert.equal(seen.queries[0].query.employeeId, undefined);
});

test("an employee named unambiguously is resolved in the one call", async () => {
  reset();
  const outcome = await call("list_attendance", { employee_name: "Sara Nabil" });
  assert.equal(outcome.ok, true);
  assert.equal(seen.queries[0].query.employeeId, "u-sara");
});

test("an ambiguous name is a question, not a guess", async () => {
  reset();
  const outcome = await call("list_attendance", { employee_name: "Ahm" });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /more than one employee/);
  assert.equal(
    seen.queries.length,
    0,
    "reading the wrong person's attendance is reading where they were",
  );
});

test("an exact name wins over a longer one that contains it", async () => {
  reset();
  await call("list_attendance", { employee_name: "Ahmed Hassan" });
  assert.equal(seen.queries[0].query.employeeId, "u-ahmed");
});

test("a name matching nobody says so", async () => {
  reset();
  const outcome = await call("list_attendance", { employee_name: "Nobody At All" });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /No employee matched/);
});

test("the limit is clamped rather than passed on", async () => {
  reset();
  await call("list_attendance", { limit: 5000 });
  assert.equal(seen.queries[0].query.limit, 50);
});

// ---------------------------------------------------------------------------
// Minting the office code
// ---------------------------------------------------------------------------

test("the office code is gated on running attendance for the company", async () => {
  reset();
  approver = false;
  const tool = toolsByName().get("generate_attendance_qr");
  assert.equal(
    await tool.gate(new ToolCall("generate_attendance_qr", {})),
    false,
    "whoever mints this decides who counts as having been at the office",
  );
  assert.equal(seen.qrSessions, 0);
});

test("an approver may mint one, and is told it is single-use", async () => {
  reset();
  const tool = toolsByName().get("generate_attendance_qr");
  assert.equal(await tool.gate(new ToolCall("generate_attendance_qr", {})), true);
  const outcome = await tool.handler(new ToolCall("generate_attendance_qr", {}));
  assert.equal(outcome.data.token, "a-one-minute-token");
  assert.match(tool.confirmation(new ToolCall("generate_attendance_qr", {})), /once|expires/);
});

test("what an approver does is gated, and nothing else is", () => {
  const gated = [...toolsByName().values()]
    .filter((tool) => typeof tool.gate === "function")
    .map((tool) => tool.name);
  assert.deepEqual(gated, ["list_face_registrations", "decide_face_registration", "generate_attendance_qr"]);
});

// ---------------------------------------------------------------------------
// check_in: where it goes from each place a person can be
// ---------------------------------------------------------------------------

const admin = new engine.Actor({ id: "u1", role: "admin", permissions: [] });
const onPlatform = (platform, who = admin) => {
  const tools = new Map(buildAttendanceTools({ userId: "u1", actor: who, platform }).map((tool) => [tool.name, tool]));
  return (name, args = {}) => tools.get(name).handler(new ToolCall(name, args));
};

test("check_in names the next step from every position", async () => {
  const at = (method) => (method ? { id: "a1", type: "offline", verified: true, verificationMethod: method } : null);
  const approved = { allowed: true, status: "approved" };
  const cases = [
    // [platform, record, face, mode, what follows]
    ["android", null, approved, undefined, null],
    ["android", null, approved, "offline", "check_in_offline"],
    ["windows", null, approved, "offline", "check_in_with_device"],
    ["android", null, approved, "online", "submit_attendance_face"],
    ["android", null, { allowed: false, status: "notRegistered" }, "online", "register_my_face"],
    ["windows", null, { allowed: false, status: "rejected" }, "online", "register_my_face"],
    ["android", null, { allowed: false, status: "pending" }, "online", null],
    ["android", at("qr"), approved, undefined, "submit_attendance_face"],
    ["android", at("device"), { allowed: false, status: "notRegistered" }, undefined, "register_my_face"],
    ["windows", at("qr"), approved, undefined, null],
    ["android", at("face"), approved, undefined, "submit_attendance_location"],
    ["android", at("location"), approved, undefined, null],
  ];
  for (const [platform, record, face, mode, next] of cases) {
    reset();
    today = record;
    faceStatus = face;
    const outcome = await onPlatform(platform)("check_in", mode ? { mode } : {});
    const label = JSON.stringify([platform, record?.verificationMethod, face.status, mode]);
    assert.equal(outcome.next?.tool ?? null, next, label);
    assert.ok(outcome.say.en && outcome.say.ar, label);
    assert.equal(seen.checkIns.length + seen.faces.length + seen.locations.length + seen.registrations.length, 0, label);
  }
});

test("registering a face sends the request, and says it is not attendance yet", async () => {
  reset();
  seen.registrations = [];
  today = null;
  faceStatus = { allowed: false, status: "notRegistered" };
  approver = true;
  const outcome = await onPlatform("android")("register_my_face", { face: { enrolled: true, photo: { fileId: "p" } } });
  assert.deepEqual(seen.registrations, [{ photo: { fileId: "p" }, withNotify: true, userId: "u1" }]);
  assert.match(outcome.say.en, /sent for approval.*A master, or somebody else.*not recorded yet/s);

  // Asked again, the camera does not open.
  const own = new Map(buildAttendanceTools({ userId: "u1", actor: admin }).map((tool) => [tool.name, tool]));
  const again = await own.get("register_my_face").prepare(new ToolCall("register_my_face", {}));
  assert.match(again.say.en, /still waiting for approval/);
  const decision = new ToolCall("decide_face_registration", { registration_id: "r2", approve: true });
  assert.match((await own.get(decision.tool).prepare(decision)).error, /own registration/);
});

test("a master is offered their own approval, and carries on checking in", async () => {
  reset();
  today = null;
  faceStatus = { allowed: false, status: "notRegistered" };
  const tools = toolsByName();
  const start = await onPlatform("android", actor)("check_in", { mode: "online" });
  assert.deepEqual(start.next, { tool: "register_my_face", arguments: { checking_in: true } });

  const sent = await onPlatform("android", actor)("register_my_face", { face: { enrolled: true }, checking_in: true });
  assert.equal(sent.next.tool, "decide_face_registration");

  const tool = tools.get("decide_face_registration");
  const call = await tool.prepare(new ToolCall(tool.name, sent.next.arguments));
  assert.match(tool.confirmation(call).ar, /توافق عليه بنفسك/);
  const approved = await onPlatform("android", actor)("decide_face_registration", call.arguments);
  assert.equal(approved.next.tool, "submit_attendance_face");

  // Only registering: nothing more is opened.
  const only = await onPlatform("android", actor)("decide_face_registration", { ...call.arguments, checking_in: false });
  assert.equal(only.next, null);
  assert.match(only.say.en, /check me in/);
});

test("a used or expired code is said, and the scanner offered again", async () => {
  reset();
  today = null;
  const service = require("../attendance/attendanceService");
  const real = service.checkIn;
  service.checkIn = async () => {
    throw new Error("Invalid or expired attendance QR token");
  };
  try {
    const outcome = await onPlatform("android")("check_in_offline", { qr_token: "old" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.next.tool, "check_in_offline");
  } finally {
    service.checkIn = real;
  }
});

test("a decision names whose face it is", async () => {
  reset();
  const tool = toolsByName().get("decide_face_registration");
  const prepare = (args) => tool.prepare(new ToolCall(tool.name, args));

  const call = await prepare({ registration_id: "r1", approve: true });
  assert.match(tool.confirmation(call).en, /Sara Nabil/);
  assert.match(tool.confirmation(call).ar, /Sara Nabil/);
  assert.match((await prepare({ registration_id: "r1", approve: false })).error, /reason/);
  assert.equal((await prepare({ registration_id: "nope", approve: true })).ok, false);
});
