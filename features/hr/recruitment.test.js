const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * The hiring pipeline, and the rules that protect it from its own public form.
 *
 * Applications are the only thing in this project a **stranger** can create, so
 * most of what is checked here is what the public path may not do: set its own
 * stage, its own rating, its own source, or reach a posting that is not open.
 *
 * The other half is the pipeline itself — stage flags, de-duplication, and the
 * decision that hiring creates no account.
 */

const COMPANY = "6a81bbf2067c36176e40aa1c";
const HR_USER = "6a4efa79067c36176e40aa2b";

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

let stages = [];
let applications = [];
let postings = [];
let nextId = 1;
const newId = () => `6a9000000000000000000${String(nextId++).padStart(3, "0")}`;

const matches = (doc, filter) =>
  Object.entries(filter || {}).every(([key, expected]) => {
    if (key === "$or") return expected.some((part) => matches(doc, part));

    // Dotted paths, for `candidate.email`.
    const actual = key.includes(".")
      ? key.split(".").reduce((value, part) => (value == null ? value : value[part]), doc)
      : key === "_id"
        ? String(doc._id)
        : doc[key];

    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      return Object.entries(expected).every(([operator, operand]) => {
        switch (operator) {
          case "$ne":
            return String(actual) !== String(operand);
          case "$in":
            return (operand || []).map(String).includes(String(actual));
          case "$regex":
            return new RegExp(operand, "i").test(String(actual ?? ""));
          case "$options":
            return true;
          default:
            throw new Error(`unsupported operator ${operator}`);
        }
      });
    }
    if (expected === null) return actual === null || actual === undefined;
    return String(actual) === String(expected);
  });

const docify = (store, fields) => {
  const doc = {
    ...fields,
    async save() {
      const index = store.findIndex((row) => String(row._id) === String(this._id));
      if (index >= 0) store[index] = this;
      return this;
    },
    toObject() {
      return { ...this };
    },
  };
  return doc;
};

const chain = (value) => {
  const self = {
    sort: () => self,
    skip: () => self,
    limit: () => self,
    select: () => self,
    session: () => self,
    populate: () => self,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return self;
};

define("./models/applicationStageModel", {
  find: (filter) => chain(stages.filter((row) => matches(row, filter))),
  findOne: (filter) => chain(stages.find((row) => matches(row, filter)) || null),
  async insertMany(docs) {
    for (const fields of docs) stages.push(docify(stages, { _id: newId(), ...fields }));
    return stages;
  },
  async create(fields) {
    const doc = docify(stages, { _id: newId(), order: 0, ...fields });
    stages.push(doc);
    return doc;
  },
  async updateMany(filter, update) {
    for (const row of stages.filter((r) => matches(r, filter))) Object.assign(row, update.$set);
  },
  async updateOne(filter, update) {
    const row = stages.find((r) => matches(r, filter));
    if (row) Object.assign(row, update.$set);
  },
  async deleteOne(filter) {
    stages = stages.filter((row) => !matches(row, filter));
  },
});

define("./models/jobApplicationModel", {
  find: (filter) => chain(applications.filter((row) => matches(row, filter))),
  findOne: (filter) => chain(applications.find((row) => matches(row, filter)) || null),
  async countDocuments(filter) {
    return applications.filter((row) => matches(row, filter)).length;
  },
  async create(fields) {
    // The schema's own defaults, applied here because mongoose applies them in
    // production and the services rely on that — `status` in particular is
    // never written by `createApplication`, it defaults to "active". A fake
    // that skipped them would make every status check in this file vacuous.
    const doc = docify(applications, {
      _id: newId(),
      status: "active",
      rating: 0,
      notes: "",
      refuseReason: null,
      refusedAt: null,
      hiredUserId: null,
      hiredAt: null,
      attachments: [],
      answers: [],
      timeline: [],
      createdAt: new Date(),
      ...fields,
    });
    applications.push(doc);
    return doc;
  },
});

define("./models/jobPostingModel", {
  findOne: (filter) => chain(postings.find((row) => matches(row, filter)) || null),
  async updateOne(filter, update) {
    const row = postings.find((r) => matches(r, filter));
    if (row && update.$inc) {
      for (const [key, by] of Object.entries(update.$inc)) row[key] = (row[key] || 0) + by;
    }
  },
});

// `stageService` requires the application model late, by a path relative to
// itself (`../models/...`), to avoid a load-time cycle. No second `define` is
// needed: both specifiers resolve to the same absolute file, and the cache is
// keyed by that.

const stageService = require("./services/stageService");
const applicationService = require("./services/applicationService");

const openPosting = (overrides = {}) =>
  docify(postings, {
    _id: newId(),
    companyId: COMPANY,
    title: "Senior Engineer",
    slug: "senior-engineer",
    status: "published",
    isPublic: true,
    closesAt: null,
    openings: 2,
    filledCount: 0,
    employmentKind: "permanent",
    departmentId: null,
    branchId: null,
    applicationFormFields: [],
    applicationCount: 0,
    isOpenOn(date) {
      if (this.status !== "published" || !this.isPublic) return false;
      if (this.closesAt && this.closesAt < date) return false;
      if (this.openings > 0 && this.filledCount >= this.openings) return false;
      return true;
    },
    ...overrides,
  });

const seed = () => {
  stages = [];
  applications = [];
  postings = [];
  nextId = 1;
};

test.beforeEach(seed);

const apply = (posting, overrides = {}, options = {}) =>
  applicationService.createApplication(
    COMPANY,
    {
      postingId: String(posting._id),
      fullName: "Dana Example",
      email: "dana@example.com",
      phone: "+201234567890",
      ...overrides,
    },
    options.userId ?? null,
    { trusted: false, posting, ...options }
  );

// ── Stages ──────────────────────────────────────────────────────────────────

test("a company with no stages gets the defaults, as editable rows", async () => {
  const list = await stageService.listStages(COMPANY);
  assert.ok(list.length >= 5);
  assert.ok(list.some((stage) => stage.isHiredStage));
  assert.ok(list.some((stage) => stage.isDefaultStage));
  assert.ok(list.some((stage) => stage.isRefusedStage));
});

test("the defaults are seeded once, not on every read", async () => {
  const first = await stageService.listStages(COMPANY);
  const second = await stageService.listStages(COMPANY);
  assert.equal(first.length, second.length);
});

test("only one stage can be the hired stage", async () => {
  // Enforced here rather than by an index: a partial unique index on a boolean
  // would also forbid the second `false`, which is every other stage.
  await stageService.listStages(COMPANY);
  const created = await stageService.createStage(
    COMPANY,
    { name: "Signed", isHiredStage: true },
    HR_USER
  );
  const all = await stageService.listStages(COMPANY);
  const hired = all.filter((stage) => stage.isHiredStage);
  assert.equal(hired.length, 1);
  assert.equal(String(hired[0]._id), String(created._id));
});

test("a stage with candidates in it cannot be deleted", async () => {
  const posting = openPosting();
  postings.push(posting);
  await apply(posting);

  const list = await stageService.listStages(COMPANY);
  const occupied = list.find((stage) => stage.isDefaultStage);

  // Deleting it would leave those applications pointing at a stage that no
  // longer exists: invisible on the board and impossible to move.
  await assert.rejects(
    stageService.deleteStage(COMPANY, String(occupied._id)),
    /still in "New"/
  );
});

test("an empty stage can be deleted", async () => {
  const list = await stageService.listStages(COMPANY);
  const empty = list.find((stage) => !stage.isDefaultStage);
  const result = await stageService.deleteStage(COMPANY, String(empty._id));
  assert.equal(result.id, String(empty._id));
});

// ── The public form ─────────────────────────────────────────────────────────

test("an application lands in the company's default stage", async () => {
  const posting = openPosting();
  postings.push(posting);

  const { application } = await apply(posting);
  assert.equal(application.stageName, "New");
  assert.equal(application.status, "active");
});

test("the public form cannot choose its own stage, rating or status", async () => {
  // The whole point: only the fields the service knows are read, so a crafted
  // body cannot put a candidate in Offer with five stars.
  const posting = openPosting();
  postings.push(posting);

  const list = await stageService.listStages(COMPANY);
  const offer = list.find((stage) => stage.name === "Offer");

  const { application } = await apply(posting, {
    stageId: String(offer._id),
    stageName: "Offer",
    rating: 5,
    status: "hired",
    hiredUserId: HR_USER,
    notes: "I am an excellent candidate",
  });

  assert.equal(application.stageName, "New");
  assert.equal(application.rating ?? 0, 0);
  assert.equal(application.status, "active");
  assert.equal(application.hiredUserId ?? null, null);
  assert.equal(application.notes ?? "", "");
});

test("the public form cannot claim to be a referral", async () => {
  // `source` is how a company learns whether its careers site does anything.
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting, { source: "referral" });
  assert.equal(application.source, "website");
});

test("an HR user adding a candidate may name the source", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await applicationService.createApplication(
    COMPANY,
    {
      postingId: String(posting._id),
      fullName: "Sam Example",
      email: "sam@example.com",
      source: "referral",
    },
    HR_USER,
    { trusted: true }
  );
  assert.equal(application.source, "referral");
});

test("applying to a closed posting is refused", async () => {
  // The form may have been scraped from a page that has since closed, so the
  // posting is re-read rather than trusted from when the page was served.
  const posting = openPosting({ status: "closed", isPublic: false });
  postings.push(posting);
  await assert.rejects(apply(posting), /no longer accepting applications/);
});

test("an HR user may still file against a closed posting", async () => {
  const posting = openPosting({ status: "closed", isPublic: false });
  postings.push(posting);
  const { application } = await applicationService.createApplication(
    COMPANY,
    { postingId: String(posting._id), fullName: "Sam", email: "sam@example.com" },
    HR_USER,
    { trusted: true }
  );
  assert.ok(application);
});

test("a malformed email is refused", async () => {
  const posting = openPosting();
  postings.push(posting);
  await assert.rejects(apply(posting, { email: "not-an-email" }), /valid email/);
});

test("a missing name is refused", async () => {
  const posting = openPosting();
  postings.push(posting);
  await assert.rejects(apply(posting, { fullName: "   " }), /fullName is required/);
});

test("fields a stranger controls are capped", async () => {
  // Not a validation nicety: an unbounded cover letter is a way to fill a
  // database with one request.
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting, {
    coverLetter: "x".repeat(20000),
    fullName: "y".repeat(500),
  });
  assert.ok(application.coverLetter.length <= 8000);
  assert.ok(application.candidate.fullName.length <= 120);
});

test("applying twice updates the card instead of making a second", async () => {
  // Somebody who does not get a confirmation email presses submit again, and
  // two cards for one person is how an interview gets scheduled twice.
  const posting = openPosting();
  postings.push(posting);

  const first = await apply(posting);
  assert.equal(first.wasExisting, false);

  const second = await apply(posting, { phone: "+209999999999" });
  assert.equal(second.wasExisting, true);
  assert.equal(String(second.application._id), String(first.application._id));
  assert.equal(second.application.candidate.phone, "+209999999999");
  assert.equal(applications.length, 1);
});

test("each application gets its own unguessable token", async () => {
  const posting = openPosting();
  const other = openPosting({ _id: newId(), slug: "designer", title: "Designer" });
  postings.push(posting, other);

  const a = await apply(posting);
  const b = await apply(other, { email: "sam@example.com" });

  assert.notEqual(a.application.publicToken, b.application.publicToken);
  // 32 bytes, base64url — not derived from the id, the email or the time.
  assert.ok(a.application.publicToken.length >= 40);
});

// ── The posting's own questions ─────────────────────────────────────────────

test("an answer to a question the posting does not ask is dropped", async () => {
  // The form is the posting's, not whatever the submitter decided to send.
  const posting = openPosting({
    applicationFormFields: [
      { key: "shift", label: "Shift", kind: "text", isRequired: false, options: [] },
    ],
  });
  postings.push(posting);

  const { application } = await apply(posting, {
    answers: { shift: "Morning", salary_demand: "a million", admin: "true" },
  });

  assert.equal(application.answers.length, 1);
  assert.equal(application.answers[0].key, "shift");
});

test("a required question with no answer is refused", async () => {
  const posting = openPosting({
    applicationFormFields: [
      { key: "onsite", label: "Can you work on-site?", kind: "boolean", isRequired: true, options: [] },
    ],
  });
  postings.push(posting);
  await assert.rejects(apply(posting, { answers: {} }), /Can you work on-site\? is required/);
});

test("a select answer outside its options is refused", async () => {
  const posting = openPosting({
    applicationFormFields: [
      { key: "shift", label: "Shift", kind: "select", isRequired: false, options: ["Morning", "Evening"] },
    ],
  });
  postings.push(posting);
  await assert.rejects(
    apply(posting, { answers: { shift: "Whenever" } }),
    /must be one of the listed options/
  );
});

// ── Moving through the pipeline ─────────────────────────────────────────────

test("moving records where the candidate came from", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  const list = await stageService.listStages(COMPANY);
  const interview = list.find((stage) => stage.name === "Interview");

  const moved = await applicationService.moveApplication(
    COMPANY,
    String(application._id),
    { stageId: String(interview._id) },
    HR_USER
  );

  assert.equal(moved.stageName, "Interview");
  const entry = moved.timeline[moved.timeline.length - 1];
  assert.equal(entry.kind, "stageChanged");
  assert.equal(entry.fromStageName, "New");
  assert.equal(entry.toStageName, "Interview");
});

test("moving into the refused column refuses the application", async () => {
  // Otherwise a candidate sits in "Refused" with status `active` and every
  // count the company looks at is wrong.
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  const list = await stageService.listStages(COMPANY);
  const refused = list.find((stage) => stage.isRefusedStage);

  const moved = await applicationService.moveApplication(
    COMPANY,
    String(application._id),
    { stageId: String(refused._id) },
    HR_USER
  );

  assert.equal(moved.status, "refused");
  assert.ok(moved.refusedAt);
});

test("refusing needs a reason that is one of the reasons", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  await assert.rejects(
    applicationService.refuseApplication(COMPANY, String(application._id), { reason: "nope" }, HR_USER),
    /reason must be one of/
  );

  const refused = await applicationService.refuseApplication(
    COMPANY,
    String(application._id),
    { reason: "experienceMismatch", note: "needs more backend time" },
    HR_USER
  );
  assert.equal(refused.status, "refused");
  assert.equal(refused.refuseReason, "experienceMismatch");
});

test("a refused application cannot be moved without being reopened", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);
  await applicationService.refuseApplication(
    COMPANY,
    String(application._id),
    { reason: "notQualified" },
    HR_USER
  );

  const list = await stageService.listStages(COMPANY);
  const interview = list.find((stage) => stage.name === "Interview");

  await assert.rejects(
    applicationService.moveApplication(
      COMPANY,
      String(application._id),
      { stageId: String(interview._id) },
      HR_USER
    ),
    /is refused/
  );
});

// ── Hiring ──────────────────────────────────────────────────────────────────

test("hiring creates no account and no contract", async () => {
  // It prepares them. A careless drag in a kanban board must not be able to
  // mint a login from a stranger's submitted name and email.
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  const result = await applicationService.hireApplication(
    COMPANY,
    String(application._id),
    {},
    HR_USER
  );

  assert.equal(result.application.status, "hired");
  assert.equal(result.application.hiredUserId ?? null, null);
  assert.equal(result.nextSteps.user.email, "dana@example.com");
  assert.equal(result.nextSteps.contract.jobTitle, "Senior Engineer");
  assert.equal(result.nextSteps.contract.kind, "permanent");
});

test("hiring moves the candidate to the hired column and counts the opening", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  const result = await applicationService.hireApplication(
    COMPANY,
    String(application._id),
    {},
    HR_USER
  );

  assert.equal(result.application.stageName, "Hired");
  assert.equal(posting.filledCount, 1);
  // Two openings, one filled: the posting stays open, and closing it remains
  // somebody's decision rather than something a counter did.
  assert.equal(result.nextSteps.postingFilled, false);
  assert.equal(posting.status, "published");
});

test("a refused candidate cannot be hired without being reopened", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);
  await applicationService.refuseApplication(
    COMPANY,
    String(application._id),
    { reason: "notQualified" },
    HR_USER
  );

  await assert.rejects(
    applicationService.hireApplication(COMPANY, String(application._id), {}, HR_USER),
    /move them back to an active stage/
  );
});

test("hiring twice is refused", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);
  await applicationService.hireApplication(COMPANY, String(application._id), {}, HR_USER);
  await assert.rejects(
    applicationService.hireApplication(COMPANY, String(application._id), {}, HR_USER),
    /already marked hired/
  );
});

// ── The board, and the candidate's view ─────────────────────────────────────

test("the board returns every column, including the empty ones", async () => {
  // A kanban missing its empty columns has nowhere to drop a card.
  const posting = openPosting();
  postings.push(posting);
  await apply(posting);

  const board = await applicationService.board(COMPANY);
  assert.ok(board.columns.length >= 5);
  assert.equal(board.total, 1);
  assert.equal(board.columns.find((column) => column.stage.name === "New").count, 1);
  assert.equal(board.columns.find((column) => column.stage.name === "Offer").count, 0);
});

test("an application whose stage was deleted is surfaced, not lost", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  application.stageId = newId(); // a stage that is not in the list

  const board = await applicationService.board(COMPANY);
  assert.equal(board.unassigned.length, 1);
});

test("the candidate's status page shows the stage and nothing internal", async () => {
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);
  await applicationService.annotateApplication(
    COMPANY,
    String(application._id),
    { rating: 4, note: "strong on systems, weak on SQL" },
    HR_USER
  );

  const status = await applicationService.statusByToken(application.publicToken, {
    companyId: COMPANY,
  });

  assert.equal(status.stage, "New");
  assert.equal(status.postingTitle, "Senior Engineer");
  assert.equal(status.rating, undefined);
  assert.equal(status.notes, undefined);
  assert.equal(status.refuseNote, undefined);
});

test("a token is not readable through another company's careers page", async () => {
  // A token is unguessable, but it is issued by one company and the status
  // page is reached through a company's own slug.
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  await assert.rejects(
    applicationService.statusByToken(application.publicToken, {
      companyId: "6a81bbf2067c36176e40aa9f",
    }),
    /Application not found/
  );
});

test("a stage's public name is what the candidate sees", async () => {
  // "Technical" is an internal word. A company can say "Second interview".
  const posting = openPosting();
  postings.push(posting);
  const { application } = await apply(posting);

  const list = await stageService.listStages(COMPANY);
  const current = list.find((stage) => stage.isDefaultStage);
  await stageService.updateStage(COMPANY, String(current._id), { publicName: "Received" }, HR_USER);

  const status = await applicationService.statusByToken(application.publicToken, {
    companyId: COMPANY,
  });
  assert.equal(status.stage, "Received");
});
