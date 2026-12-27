const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * These tests drive the service's decision-making without a database.
 *
 * The models, the notifier and the company resolver are replaced in the
 * require cache before the service is loaded, so what is exercised is the
 * lifecycle, the authority checks and the concurrency guards — the parts that
 * decide things — rather than mongoose.
 */

const COMPANY_A = "6a81bbf2067c36176e40aa1c";
const COMPANY_B = "6a834bff067c36176e40aa2d";
const APPLICANT = "6a4efa79067c36176e40aa1c";
const APPROVER = "6a4efa79067c36176e40aa2b";
const OUTSIDER = "6a4efa79067c36176e40aa3c";
const REQUEST_ID = "6a900000067c36176e40aa99";

/** The fake store the fake model reads and writes. */
const store = {
  registrations: [],
  faceProfiles: [],
  users: {},
  companies: {},
  notifications: [],
  resolveCompany: null,
  belongs: null,
};

const reset = () => {
  store.registrations = [];
  store.faceProfiles = [];
  store.users = {};
  store.companies = {};
  store.notifications = [];
  store.resolveCompany = async (userId, claimed) => claimed || COMPANY_A;
  store.belongs = async () => true;
};

const grant = (resourceType, resourceId, actions) => ({
  resourceType,
  resourceId,
  resourceName: "whatever",
  actions,
});

// ---------------------------------------------------------------------------
// Fakes, installed in the require cache before the service loads
// ---------------------------------------------------------------------------

const resolve = (id) => Module._resolveFilename(id, module);

const define = (id, exports) => {
  const path = resolve(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const clone = (doc) => JSON.parse(JSON.stringify(doc));

/** Just enough of a mongoose model for the service's queries. */
const fakeRegistrationModel = {
  // Awaitable, and `.populate()`-able: the per-user read asks for the
  // applicant's name, the way the queue does.
  findOne(filter) {
    const doc =
      store.registrations.find(
        (candidate) =>
          (!filter.userId ||
            String(candidate.userId) === String(filter.userId)) &&
          (!filter.companyId ||
            String(candidate.companyId) === String(filter.companyId))
      ) || null;

    const chain = {
      populate: () => chain,
      select: () => chain,
      then: (resolve_, reject_) => Promise.resolve(doc).then(resolve_, reject_),
      catch: (reject_) => Promise.resolve(doc).catch(reject_),
    };
    return chain;
  },

  async findById(id) {
    return (
      store.registrations.find((doc) => String(doc._id) === String(id)) || null
    );
  },

  async create(data) {
    const duplicate = store.registrations.find(
      (doc) =>
        String(doc.userId) === String(data.userId) &&
        String(doc.companyId) === String(data.companyId)
    );
    if (duplicate) {
      const error = new Error("duplicate key");
      error.code = 11000;
      throw error;
    }
    const doc = {
      _id: REQUEST_ID,
      history: [],
      attempts: 1,
      photo: null,
      modelVersion: null,
      decidedBy: null,
      decidedAt: null,
      rejectionReason: null,
      ...data,
    };
    store.registrations.push(doc);
    return doc;
  },

  async findOneAndUpdate(filter, update) {
    const doc = store.registrations.find(
      (candidate) =>
        (filter._id === undefined ||
          String(candidate._id) === String(filter._id)) &&
        (filter.userId === undefined ||
          String(candidate.userId) === String(filter.userId)) &&
        (filter.companyId === undefined ||
          String(candidate.companyId) === String(filter.companyId)) &&
        (!filter.status || candidate.status === filter.status)
    );
    if (!doc) return null;
    Object.assign(doc, update.$set || {});
    if (update.$inc) {
      Object.entries(update.$inc).forEach(([key, by]) => {
        doc[key] = (doc[key] || 0) + by;
      });
    }
    if (update.$push) {
      Object.entries(update.$push).forEach(([key, value]) => {
        doc[key] = [...(doc[key] || []), value];
      });
    }
    return doc;
  },

  // The filter is honoured, because what the queue puts in it is the thing
  // under test: a status of "all" is meant to drop the status filter, and a
  // fake that answers every query with every row cannot tell that apart from
  // a filter that never worked.
  find(filter = {}) {
    const chain = {
      _docs: store.registrations.filter(
        (doc) =>
          (!filter.companyId ||
            String(doc.companyId) === String(filter.companyId)) &&
          (!filter.status || doc.status === filter.status)
      ),
      populate() {
        return chain;
      },
      skip() {
        return chain;
      },
      limit() {
        return chain;
      },
      sort() {
        return Promise.resolve(chain._docs);
      },
    };
    return chain;
  },

  async countDocuments(filter = {}) {
    return store.registrations.filter(
      (doc) =>
        (!filter.companyId ||
          String(doc.companyId) === String(filter.companyId)) &&
        (!filter.status || doc.status === filter.status)
    ).length;
  },
};
fakeRegistrationModel.FACE_REGISTRATION_STATUSES = [
  "pending",
  "approved",
  "rejected",
];

const selectable = (value) => ({
  select: async () => value,
  then: (resolve_) => resolve_(value),
});

const fakeUserModel = {
  findById(id) {
    return selectable(store.users[String(id)] || null);
  },
  find() {
    return selectable(Object.values(store.users));
  },
};

const fakeCompanyModel = {
  findById(id) {
    return selectable(store.companies[String(id)] || null);
  },
  find() {
    return selectable(Object.values(store.companies));
  },
};

/** The stored embedding, which revoking has to actually delete. */
const fakeFaceProfileModel = {
  findOne(filter) {
    return selectable(
      store.faceProfiles.find(
        (profile) => String(profile.userId) === String(filter.userId)
      ) || null
    );
  },
  // The queue reads every row's profile in one query, so the fake answers
  // `$in` as well as a single id.
  find(filter = {}) {
    const wanted = filter.userId && filter.userId.$in ? filter.userId.$in : null;
    const docs = wanted
      ? store.faceProfiles.filter((profile) =>
          wanted.some((id) => String(id) === String(profile.userId))
        )
      : store.faceProfiles.slice();
    return selectable(docs);
  },
  async findOneAndDelete(filter) {
    const index = store.faceProfiles.findIndex(
      (profile) => String(profile.userId) === String(filter.userId)
    );
    if (index < 0) return null;
    return store.faceProfiles.splice(index, 1)[0];
  },
};

define("./faceRegistrationModel", fakeRegistrationModel);
define("./employeeFaceProfileModel", fakeFaceProfileModel);
define("../users/userModel", fakeUserModel);
define("../companies/companyModel", fakeCompanyModel);
define("../../core/access/companyResolver", {
  resolveCompanyForUser: (...args) => store.resolveCompany(...args),
  userBelongsToCompany: (...args) => store.belongs(...args),
  companiesForUser: async () => [COMPANY_A],
});
define("../../core/notifications/permissionNotifier", {
  notifyEntitled: async (payload) => {
    store.notifications.push({ kind: "entitled", payload });
    return { recipients: [APPROVER], delivered: 1 };
  },
  notifyUser: async (payload) => {
    store.notifications.push({ kind: "user", payload });
    return { delivered: 1 };
  },
  approversFor: async () => [],
});

const service = require("./faceRegistrationService");

// ---------------------------------------------------------------------------

const withUser = (id, role, permissions = []) => {
  store.users[id] = { _id: id, fullName: `User ${id}`, role, permissions };
};

const withPendingRequest = (overrides = {}) => {
  const doc = {
    _id: REQUEST_ID,
    userId: APPLICANT,
    companyId: COMPANY_A,
    status: "pending",
    requestedAt: new Date(),
    decidedBy: null,
    decidedAt: null,
    rejectionReason: null,
    photo: null,
    attempts: 1,
    history: [],
    ...overrides,
  };
  store.registrations.push(doc);
  return doc;
};

test.beforeEach(reset);

// ---------------------------------------------------------------------------
// The lifecycle
// ---------------------------------------------------------------------------

test("no record reads as notRegistered, not as registered", async () => {
  const status = await service.getMyStatus(APPLICANT);
  assert.equal(status.status, "notRegistered");
  assert.equal(status.companyId, COMPANY_A);
});

test("a request is created as pending and nothing else", async () => {
  withUser(APPLICANT, "junior");
  const result = await service.requestRegistration(APPLICANT, {});
  assert.equal(result.created, true);
  assert.equal(result.registration.status, "pending");
  assert.equal(result.registration.companyId, COMPANY_A);
});

test("a client cannot request itself into approved", async () => {
  withUser(APPLICANT, "junior");
  // Even when the body says so: the service writes the status, not the body.
  const result = await service.requestRegistration(APPLICANT, {
    status: "approved",
    approve: true,
  });
  assert.equal(result.registration.status, "pending");
});

test("a second request while pending is idempotent, not a duplicate", async () => {
  withUser(APPLICANT, "junior");
  await service.requestRegistration(APPLICANT, {});
  const again = await service.requestRegistration(APPLICANT, {});
  assert.equal(again.created, false);
  assert.equal(store.registrations.length, 1);
});

test("requesting again once approved is refused", async () => {
  withUser(APPLICANT, "junior");
  withPendingRequest({ status: "approved" });
  await assert.rejects(
    () => service.requestRegistration(APPLICANT, {}),
    /already approved/
  );
});

test("a rejection can be appealed, and the attempt count rises", async () => {
  withUser(APPLICANT, "junior");
  withPendingRequest({
    status: "rejected",
    rejectionReason: "Photo too dark",
    attempts: 1,
  });

  const result = await service.requestRegistration(APPLICANT, {});
  assert.equal(result.registration.status, "pending");
  assert.equal(result.registration.attempts, 2);
  assert.equal(result.registration.rejectionReason, null);
});

test("a duplicate insert race returns the winner's record", async () => {
  withUser(APPLICANT, "junior");
  // The unique index fires; the user's intent was satisfied either way.
  store.registrations.push({
    _id: REQUEST_ID,
    userId: APPLICANT,
    companyId: COMPANY_A,
    status: "pending",
    history: [],
    attempts: 1,
  });
  const original = fakeRegistrationModel.findOne;
  let firstCall = true;
  fakeRegistrationModel.findOne = async (filter) => {
    if (firstCall) {
      firstCall = false;
      return null; // the read that made us think we should create
    }
    return original.call(fakeRegistrationModel, filter);
  };

  try {
    const result = await service.requestRegistration(APPLICANT, {});
    assert.equal(result.created, false);
    assert.equal(result.registration.status, "pending");
  } finally {
    fakeRegistrationModel.findOne = original;
  }
});

// ---------------------------------------------------------------------------
// Who may decide
// ---------------------------------------------------------------------------

test("a grant on the company makes an approver", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  assert.equal(await service.canApproveForCompany(APPROVER, COMPANY_A), true);
});

test("a role on its own does not", async () => {
  // The constraint this exists for: seniority is not an entitlement.
  withUser(APPROVER, "admin");
  assert.equal(await service.canApproveForCompany(APPROVER, COMPANY_A), false);
});

test("a grant on another company does not", async () => {
  withUser(APPROVER, "admin", [grant("attendance", COMPANY_B, ["update"])]);
  assert.equal(await service.canApproveForCompany(APPROVER, COMPANY_A), false);
});

test("view access is not approval access", async () => {
  withUser(APPROVER, "manager", [grant("attendance", COMPANY_A, ["view"])]);
  assert.equal(await service.canApproveForCompany(APPROVER, COMPANY_A), false);
});

test("the company's creator may decide for it", async () => {
  withUser(APPROVER, "junior");
  store.companies[COMPANY_A] = { _id: COMPANY_A, createdBy: APPROVER };
  assert.equal(await service.canApproveForCompany(APPROVER, COMPANY_A), true);
});

test("master may decide", async () => {
  withUser(APPROVER, "master");
  assert.equal(await service.canApproveForCompany(APPROVER, COMPANY_A), true);
});

test("an unknown user may not decide", async () => {
  assert.equal(await service.canApproveForCompany(OUTSIDER, COMPANY_A), false);
  assert.equal(await service.canApproveForCompany(null, COMPANY_A), false);
});

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

test("an approver approves, and the record records who and when", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();

  const result = await service.decide(APPROVER, REQUEST_ID, { approve: true });
  assert.equal(result.registration.status, "approved");
  assert.equal(result.registration.decidedBy, APPROVER);
  assert.ok(result.registration.decidedAt);
});

test("a rejection needs a reason", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();

  await assert.rejects(
    () => service.decide(APPROVER, REQUEST_ID, { approve: false }),
    /needs a reason/
  );
});

test("a rejection keeps its reason", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();

  const result = await service.decide(APPROVER, REQUEST_ID, {
    approve: false,
    reason: "  Face not clearly visible  ",
  });
  assert.equal(result.registration.status, "rejected");
  assert.equal(result.registration.rejectionReason, "Face not clearly visible");
});

test("a decision must actually say which way", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();
  await assert.rejects(
    () => service.decide(APPROVER, REQUEST_ID, {}),
    /approve: true or false/
  );
});

test("somebody with no authority over the company is refused", async () => {
  withUser(OUTSIDER, "admin", [grant("attendance", COMPANY_B, ["update"])]);
  withPendingRequest();

  await assert.rejects(
    () => service.decide(OUTSIDER, REQUEST_ID, { approve: true }),
    /do not have permission/
  );
  assert.equal(store.registrations[0].status, "pending");
});

test("a request id from elsewhere does not become authority", async () => {
  // The record's own company decides who may act, not the caller's claim.
  withUser(OUTSIDER, "junior", [grant("attendance", COMPANY_B, ["update"])]);
  withPendingRequest({ companyId: COMPANY_B });
  store.registrations[0].companyId = COMPANY_A;

  await assert.rejects(
    () => service.decide(OUTSIDER, REQUEST_ID, { approve: true, companyId: COMPANY_B }),
    /do not have permission/
  );
});

test("a master approves their own registration, and is not notified of it", async () => {
  withUser(APPLICANT, "master");
  withPendingRequest({ userId: APPLICANT });

  const { registration } = await service.decide(APPLICANT, REQUEST_ID, { approve: true });
  assert.equal(registration.status, "approved");
  assert.equal(registration.decidedBy, APPLICANT);
  assert.equal(store.notifications.length, 0);
});

test("nobody else approves their own, whatever they hold", async () => {
  const everything = [grant("attendance", "*", ["fullAccess"])];
  for (const role of ["admin", "manager", "supervisor", "junior"]) {
    reset();
    withUser(APPLICANT, role, everything);
    store.companies[COMPANY_A] = { _id: COMPANY_A, createdBy: APPLICANT };
    withPendingRequest({ userId: APPLICANT });
    await assert.rejects(() => service.decide(APPLICANT, REQUEST_ID, { approve: true }), /cannot approve your own/, role);
    assert.equal(store.registrations[0].status, "pending", role);
  }
});

test("a manager with attendance permission approves somebody else's; without it, not", async () => {
  withUser(APPROVER, "manager", [grant("attendance", "*", ["view", "update"])]);
  withPendingRequest();
  assert.equal((await service.decide(APPROVER, REQUEST_ID, { approve: true })).registration.status, "approved");

  reset();
  withUser(APPROVER, "manager", [grant("attendance", "*", ["view"])]);
  withPendingRequest();
  await assert.rejects(() => service.decide(APPROVER, REQUEST_ID, { approve: true }), /do not have permission/);
});

test("a master who names no company still reads and revokes one person's face", async () => {
  withUser(APPROVER, "master");
  withPendingRequest({ status: "approved" });
  assert.equal((await service.getStatusForUser(APPROVER, APPLICANT)).status, "approved");
  await service.revokeForUser(APPROVER, APPLICANT, {});
  assert.equal(store.registrations[0].status, "rejected");
});

test("a second decision on the same request is refused", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();

  await service.decide(APPROVER, REQUEST_ID, { approve: true });
  await assert.rejects(
    () => service.decide(APPROVER, REQUEST_ID, { approve: false, reason: "no" }),
    /already been approved/
  );
});

test("two approvers racing resolve to one decision", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withUser(OUTSIDER, "master");
  withPendingRequest();

  const [first, second] = await Promise.allSettled([
    service.decide(APPROVER, REQUEST_ID, { approve: true }),
    service.decide(OUTSIDER, REQUEST_ID, { approve: false, reason: "nope" }),
  ]);

  const outcomes = [first, second];
  assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((r) => r.status === "rejected").length, 1);
  // And the record holds exactly one decision.
  assert.equal(store.registrations[0].history.length, 1);
});

test("a missing request is a 404, not a crash", async () => {
  withUser(APPROVER, "master");
  await assert.rejects(
    () => service.decide(APPROVER, REQUEST_ID, { approve: true }),
    /not found/
  );
  await assert.rejects(
    () => service.decide(APPROVER, "not-an-id", { approve: true }),
    /not found/
  );
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

test("a request notifies the entitled, and excludes the applicant", async () => {
  withUser(APPLICANT, "junior");
  const result = await service.requestRegistration(APPLICANT, {});
  assert.equal(result.notified.delivered, 1);

  const sent = store.notifications.at(-1);
  assert.equal(sent.kind, "entitled");
  assert.equal(sent.payload.resource, "attendance");
  assert.equal(sent.payload.action, "update");
  assert.deepEqual(sent.payload.excludeUserIds, [APPLICANT]);
});

test("withNotify false records the request and sends nothing", async () => {
  withUser(APPLICANT, "junior");
  const result = await service.requestRegistration(APPLICANT, {
    withNotify: false,
  });
  assert.equal(result.registration.status, "pending");
  assert.equal(result.notified, null);
  assert.equal(store.notifications.length, 0);
});

test("no biometric data reaches a notification payload", async () => {
  withUser(APPLICANT, "junior");
  await service.requestRegistration(APPLICANT, {
    photo: { id: "file-1", path: "/uploads/face.jpg" },
    modelVersion: "2.0",
  });

  const sent = store.notifications.at(-1);
  const serialized = JSON.stringify(sent.payload);
  for (const forbidden of ["embedding", "face.jpg", "/uploads", "photo"]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `payload must not carry ${forbidden}`
    );
  }
  // What it does carry is ids and a name.
  assert.equal(sent.payload.metadata.applicantId, APPLICANT);
  assert.equal(sent.payload.metadata.companyId, COMPANY_A);
});

test("a decision notifies the applicant", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();

  await service.decide(APPROVER, REQUEST_ID, { approve: true });
  const sent = store.notifications.at(-1);
  assert.equal(sent.kind, "user");
  assert.equal(sent.payload.userId, APPLICANT);
  assert.equal(sent.payload.type, "face_registration_approved");
});

test("a rejection tells the applicant why", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();

  await service.decide(APPROVER, REQUEST_ID, {
    approve: false,
    reason: "Photo too dark",
  });
  const sent = store.notifications.at(-1);
  assert.equal(sent.payload.type, "face_registration_rejected");
  assert.match(sent.payload.body, /Photo too dark/);
});

// ---------------------------------------------------------------------------
// The queue and the count
// ---------------------------------------------------------------------------

test("the pending count is zero for somebody who is not an approver", async () => {
  withUser(OUTSIDER, "admin");
  withPendingRequest();
  const result = await service.pendingCountForApprover(OUTSIDER);
  assert.deepEqual(result, { pending: 0, companyId: null });
});

test("the pending count is the approver's own company's", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest();
  withPendingRequest({ _id: "other", userId: OUTSIDER, status: "approved" });

  const result = await service.pendingCountForApprover(APPROVER);
  assert.equal(result.pending, 1);
  assert.equal(result.companyId, COMPANY_A);
});

test("the count never raises for a user with no company", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  store.resolveCompany = async () => {
    const error = new Error("Your account is not linked to a company");
    error.statusCode = 400;
    throw error;
  };
  const result = await service.pendingCountForApprover(APPROVER);
  assert.deepEqual(result, { pending: 0, companyId: null });
});

test("a master who names no company reviews every company's requests", async () => {
  withUser(APPROVER, "master");
  withPendingRequest();
  withPendingRequest({ _id: "other", userId: OUTSIDER, companyId: COMPANY_B });

  assert.deepEqual(await service.pendingCountForApprover(APPROVER), { pending: 2, companyId: COMPANY_A });
  assert.equal((await service.pendingCountForApprover(APPROVER, COMPANY_B)).pending, 1);
});

test("the queue is refused to somebody with no authority", async () => {
  withUser(OUTSIDER, "admin");
  await assert.rejects(
    () => service.listForApprover(OUTSIDER, {}),
    /do not have permission/
  );
});

test("the queue refuses a company the approver does not belong to", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_B, ["update"])]);
  store.belongs = async () => false;
  await assert.rejects(
    () => service.listForApprover(APPROVER, { companyId: COMPANY_B }),
    /do not belong to that company/
  );
});

test("the queue carries a name for the reviewer but no embedding", async () => {
  withUser(APPROVER, "junior", [grant("attendance", COMPANY_A, ["update"])]);
  store.registrations.push({
    _id: REQUEST_ID,
    userId: { _id: APPLICANT, fullName: "Sam Patel", email: "sam@example.com" },
    companyId: COMPANY_A,
    status: "pending",
    history: [],
    attempts: 1,
    photo: { id: "file-1" },
  });

  const result = await service.listForApprover(APPROVER, {});
  const row = result.registrations[0];
  assert.equal(row.user.fullName, "Sam Patel");
  assert.equal("embedding" in row, false);
});

// ---------------------------------------------------------------------------
// The attendance gate
// ---------------------------------------------------------------------------

test("face attendance is allowed only once approved", async () => {
  const states = {
    notRegistered: false,
    pending: false,
    rejected: false,
    approved: true,
  };

  for (const [status, expected] of Object.entries(states)) {
    reset();
    if (status !== "notRegistered") withPendingRequest({ status });
    const result = await service.faceVerificationAllowed(APPLICANT, COMPANY_A);
    assert.equal(
      result.allowed,
      expected,
      `${status} should ${expected ? "" : "not "}allow face attendance`
    );
    assert.equal(result.status, status);
  }
});

test("an approval in one company does not carry to another", async () => {
  withPendingRequest({ status: "approved", companyId: COMPANY_A });
  const other = await service.faceVerificationAllowed(APPLICANT, COMPANY_B);
  assert.equal(other.allowed, false);
  assert.equal(other.status, "notRegistered");
});

// ---------------------------------------------------------------------------
// One employee's record, read and revoked from their member page
// ---------------------------------------------------------------------------

const withFaceProfile = (userId) => {
  const profile = {
    _id: `profile-${userId}`,
    userId,
    embedding: [0.1, 0.2],
    modelVersion: "1.0",
    updatedAt: new Date(),
  };
  store.faceProfiles.push(profile);
  return profile;
};

const withApprover = () => {
  withUser(APPROVER, "admin", [grant("attendance", COMPANY_A, ["update"])]);
};

test("an approver reads one employee's status", async () => {
  withApprover();
  withPendingRequest();
  withFaceProfile(APPLICANT);

  const status = await service.getStatusForUser(APPROVER, APPLICANT);

  assert.equal(status.status, "pending");
  assert.equal(status.userId, APPLICANT);
  assert.equal(status.companyId, COMPANY_A);
  assert.equal(status.hasFaceProfile, true);
});

test("an employee who never applied reads as notRegistered, not an error", async () => {
  withApprover();

  const status = await service.getStatusForUser(APPROVER, APPLICANT);

  assert.equal(status.status, "notRegistered");
  assert.equal(status.hasFaceProfile, false);
});

test("somebody with no authority over the company cannot read a status", async () => {
  withUser(OUTSIDER, "junior");
  withPendingRequest();

  await assert.rejects(
    () => service.getStatusForUser(OUTSIDER, APPLICANT),
    (error) => error.statusCode === 403 || error.status === 403
  );
});

test("revoking deletes the embedding and closes face attendance", async () => {
  withApprover();
  withPendingRequest({ status: "approved" });
  withFaceProfile(APPLICANT);

  const result = await service.revokeForUser(APPROVER, APPLICANT, {
    reason: "Left the company",
  });

  assert.equal(result.faceProfileRemoved, true);
  assert.equal(store.faceProfiles.length, 0);
  assert.equal(result.registration.status, "rejected");
  assert.equal(result.registration.rejectionReason, "Left the company");

  // Face-verified attendance must stop being accepted.
  const allowed = await service.faceVerificationAllowed(APPLICANT, COMPANY_A);
  assert.equal(allowed.allowed, false);
});

test("revoking keeps the audit trail rather than deleting the record", async () => {
  withApprover();
  const doc = withPendingRequest({ status: "approved" });
  withFaceProfile(APPLICANT);

  await service.revokeForUser(APPROVER, APPLICANT, { reason: "Lost device" });

  assert.equal(store.registrations.length, 1);
  assert.equal(doc.history.length, 1);
  assert.equal(String(doc.history[0].decidedBy), APPROVER);
  assert.equal(doc.history[0].reason, "Lost device");
});

test("revoking a user who has no face at all is refused", async () => {
  withApprover();

  await assert.rejects(
    () => service.revokeForUser(APPROVER, APPLICANT, {}),
    (error) => error.statusCode === 404 || error.status === 404
  );
});

test("an outsider cannot revoke somebody's face", async () => {
  withUser(OUTSIDER, "junior");
  withPendingRequest({ status: "approved" });
  withFaceProfile(APPLICANT);

  await assert.rejects(
    () => service.revokeForUser(OUTSIDER, APPLICANT, {}),
    (error) => error.statusCode === 403 || error.status === 403
  );
  assert.equal(store.faceProfiles.length, 1, "nothing may be deleted");
});

// ---------------------------------------------------------------------------
// What the queue tells a reviewer
// ---------------------------------------------------------------------------

test("the queue says, per row, whether a face is actually stored", async () => {
  withApprover();
  withPendingRequest({ status: "approved" });
  withFaceProfile(APPLICANT);

  const listed = await service.listForApprover(APPROVER, { status: "all" });

  assert.equal(listed.registrations.length, 1);
  assert.equal(
    listed.registrations[0].hasFaceProfile,
    true,
    "a reviewer cannot tell an approved face from a revoked one otherwise"
  );
  assert.ok(listed.registrations[0].faceProfileUpdatedAt);
});

test("an approved row whose face was revoked says so", async () => {
  withApprover();
  withPendingRequest({ status: "approved" });

  const listed = await service.listForApprover(APPROVER, { status: "all" });

  assert.equal(listed.registrations[0].status, "approved");
  assert.equal(
    listed.registrations[0].hasFaceProfile,
    false,
    "approved with nothing stored is a real state, and it has to be visible"
  );
});

test('status "all" lists decided records too, not only the waiting ones', async () => {
  withApprover();
  withPendingRequest({ status: "rejected" });

  const all = await service.listForApprover(APPROVER, { status: "all" });
  const waiting = await service.listForApprover(APPROVER, {
    status: "pending",
  });

  assert.equal(all.registrations.length, 1);
  assert.equal(waiting.registrations.length, 0);
});

// ---------------------------------------------------------------------------
// Changing a decision
// ---------------------------------------------------------------------------

test("a rejected request can be put back in the queue", async () => {
  withApprover();
  withPendingRequest({
    status: "rejected",
    decidedBy: APPROVER,
    decidedAt: new Date(),
    rejectionReason: "the photo was blurred",
  });

  const result = await service.reopen(APPROVER, REQUEST_ID, {
    reason: "rejected by mistake",
  });

  assert.equal(result.registration.status, "pending");
  assert.equal(
    result.registration.rejectionReason,
    null,
    "the old reason no longer describes where this request stands"
  );
  assert.equal(result.registration.decidedBy, null);
  assert.equal(result.registration.decidedAt, null);
});

test("reopening is what makes a second decision possible at all", async () => {
  withApprover();
  withPendingRequest({ status: "rejected", rejectionReason: "blurred" });

  // The guard the reopen exists to work with, not around.
  await assert.rejects(
    () => service.decide(APPROVER, REQUEST_ID, { approve: true }),
    (error) => error.statusCode === 409 || error.status === 409
  );

  await service.reopen(APPROVER, REQUEST_ID, {});
  const decided = await service.decide(APPROVER, REQUEST_ID, { approve: true });

  assert.equal(decided.registration.status, "approved");
});

test("reopening leaves the stored face exactly where it was", async () => {
  withApprover();
  withPendingRequest({ status: "approved" });
  withFaceProfile(APPLICANT);

  await service.reopen(APPROVER, REQUEST_ID, {});

  assert.equal(
    store.faceProfiles.length,
    1,
    "reopening a decision is not the same act as deleting a biometric"
  );
});

test("the reopen is written into the record's history", async () => {
  withApprover();
  withPendingRequest({ status: "approved" });

  await service.reopen(APPROVER, REQUEST_ID, { reason: "wrong person" });

  const doc = store.registrations[0];
  const last = doc.history[doc.history.length - 1];
  assert.equal(last.status, "pending");
  assert.equal(last.decidedBy, APPROVER);
  assert.equal(last.reason, "wrong person");
});

test("a request already waiting cannot be reopened", async () => {
  withApprover();
  withPendingRequest();

  await assert.rejects(
    () => service.reopen(APPROVER, REQUEST_ID, {}),
    (error) => error.statusCode === 409 || error.status === 409
  );
});

test("an outsider cannot reopen a decision", async () => {
  withUser(OUTSIDER, "junior");
  withPendingRequest({ status: "rejected", rejectionReason: "blurred" });

  await assert.rejects(
    () => service.reopen(OUTSIDER, REQUEST_ID, {}),
    (error) => error.statusCode === 403 || error.status === 403
  );
  assert.equal(
    store.registrations[0].status,
    "rejected",
    "a refused reopen may not change the record"
  );
});

test("reopening a request that does not exist is a 404", async () => {
  withApprover();

  await assert.rejects(
    () => service.reopen(APPROVER, REQUEST_ID, {}),
    (error) => error.statusCode === 404 || error.status === 404
  );
});

test("the applicant is told their request is being looked at again", async () => {
  withApprover();
  withPendingRequest({ status: "rejected", rejectionReason: "blurred" });

  await service.reopen(APPROVER, REQUEST_ID, { reason: "my mistake" });

  const told = store.notifications.filter((entry) => entry.kind === "user");
  assert.equal(told.length, 1);
  assert.equal(String(told[0].payload.userId), APPLICANT);
});

test("reopening one's own approval is allowed, deciding it is still not", async () => {
  withUser(APPROVER, "admin", [grant("attendance", COMPANY_A, ["update"])]);
  withPendingRequest({ userId: APPROVER, status: "approved" });

  const result = await service.reopen(APPROVER, REQUEST_ID, {});
  assert.equal(result.registration.status, "pending");

  await assert.rejects(
    () => service.decide(APPROVER, REQUEST_ID, { approve: true }),
    (error) => error.statusCode === 403 || error.status === 403
  );
});
