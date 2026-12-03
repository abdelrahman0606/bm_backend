const test = require("node:test");
const assert = require("node:assert/strict");

const { LEVELS, GRANTABLE_LEVELS, atLeast } = require("./boxModel");
const service = require("./boxService");

/**
 * The security-critical half of the boxes feature, tested without a database.
 *
 * `resolveAccess` and the level ranking are what every refusal in
 * `boxService` is built on, and they are pure — so they can be exercised
 * directly rather than through HTTP and a Mongo connection. The parts that
 * genuinely need the database (`syncBoxes`, the share mutations) are not
 * covered here; what is covered is the decision they all defer to.
 *
 * The matrix below is duplicated from the client's `BoxAccessLevel` on
 * purpose. If the two ever disagree, a user is shown one set of permissions
 * and granted another — so the duplication is the point of the test.
 */

const OWNER = "6a81bbf2067c36176e40aa1c";
const MEMBER = "6a834bff067c36176e40aa2d";
const STRANGER = "6a834bff067c36176e40aa3e";

const box = (shares = []) => ({
  boxId: "box_1",
  title: "Contracts",
  slug: "contracts",
  ownerId: OWNER,
  ownerName: "Sara",
  shares,
  contentUpdatedAt: new Date("2026-01-01T00:00:00Z"),
  clientCreatedAt: new Date("2025-12-01T00:00:00Z"),
});

const share = (userId, permission) => ({ userId, permission });

// ---------------------------------------------------------------------------
// The ranking
// ---------------------------------------------------------------------------

test("the level order is the ranking, lowest to highest", () => {
  assert.deepEqual(LEVELS, [
    "view",
    "download",
    "contribute",
    "edit",
    "manage",
    "owner",
  ]);
});

test("owner cannot be granted to anybody", () => {
  assert.equal(GRANTABLE_LEVELS.includes("owner"), false);
  assert.deepEqual(GRANTABLE_LEVELS, LEVELS.slice(0, -1));
});

test("atLeast is cumulative in one direction only", () => {
  assert.equal(atLeast("manage", "view"), true);
  assert.equal(atLeast("manage", "manage"), true);
  assert.equal(atLeast("view", "manage"), false);
  assert.equal(atLeast("edit", "manage"), false);
  assert.equal(atLeast("owner", "manage"), true);
});

test("the capability matrix matches the client's", () => {
  // columns: download, upload/add, edit+delete files, manage box
  const expected = {
    view: [false, false, false, false],
    download: [true, false, false, false],
    contribute: [true, true, false, false],
    edit: [true, true, true, false],
    manage: [true, true, true, true],
    owner: [true, true, true, true],
  };

  for (const [level, [download, upload, edit, manage]] of Object.entries(
    expected,
  )) {
    assert.equal(atLeast(level, "download"), download, `${level} download`);
    assert.equal(atLeast(level, "contribute"), upload, `${level} upload`);
    assert.equal(atLeast(level, "edit"), edit, `${level} edit`);
    assert.equal(atLeast(level, "manage"), manage, `${level} manage`);
  }
});

// ---------------------------------------------------------------------------
// Who holds what
// ---------------------------------------------------------------------------

test("the owner holds owner, however the shares read", () => {
  assert.equal(service.resolveAccess(box(), OWNER), "owner");
  // Even a share row claiming otherwise cannot demote them: ownership is
  // checked first and is not a grant.
  assert.equal(
    service.resolveAccess(box([share(OWNER, "view")]), OWNER),
    "owner",
  );
});

test("a member holds exactly what their grant says", () => {
  assert.equal(
    service.resolveAccess(box([share(MEMBER, "contribute")]), MEMBER),
    "contribute",
  );
});

test("somebody with no grant holds nothing, which is not the same as view", () => {
  assert.equal(service.resolveAccess(box(), STRANGER), null);
  assert.equal(service.resolveAccess(box([share(MEMBER, "edit")]), STRANGER), null);
});

test("a missing box resolves to nothing rather than throwing", () => {
  assert.equal(service.resolveAccess(null, OWNER), null);
  assert.equal(service.resolveAccess(undefined, OWNER), null);
});

test("ids are compared as strings, so an ObjectId matches its own hex", () => {
  // Mongoose hands back ObjectIds; the caller's id arrives from a token as a
  // string. Comparing them with === would silently deny the owner access to
  // their own box.
  const objectIdish = { toString: () => OWNER };
  assert.equal(service.resolveAccess(box(), objectIdish), "owner");
  assert.equal(
    service.resolveAccess(box([share({ toString: () => MEMBER }, "edit")]), MEMBER),
    "edit",
  );
});

// ---------------------------------------------------------------------------
// What the client is told
// ---------------------------------------------------------------------------

test("a box is serialized with the caller's own level, not the owner's", () => {
  const row = box([share(MEMBER, "download")]);

  assert.equal(service.serializeBox(row, OWNER).accessLevel, "owner");
  assert.equal(service.serializeBox(row, MEMBER).accessLevel, "download");
  assert.equal(service.serializeBox(row, STRANGER).accessLevel, null);
});

test("the serialized id is the client's box id, not Mongo's", () => {
  const row = { ...box(), _id: "ffffffffffffffffffffffff" };
  assert.equal(service.serializeBox(row, OWNER).id, "box_1");
});

test("shareCount counts grants and excludes the owner", () => {
  assert.equal(service.serializeBox(box(), OWNER).shareCount, 0);
  assert.equal(
    service.serializeBox(
      box([share(MEMBER, "view"), share(STRANGER, "edit")]),
      OWNER,
    ).shareCount,
    2,
  );
});

test("updatedAt reports the content change, not the row's own timestamp", () => {
  // A share being added bumps Mongo's `updatedAt` but is not a content
  // change; sending it as the box's `updatedAt` would make every other
  // device think its copy was stale and pull it back down.
  const row = {
    ...box(),
    updatedAt: new Date("2026-06-01T00:00:00Z"),
    contentUpdatedAt: new Date("2026-01-01T00:00:00Z"),
  };
  assert.deepEqual(
    service.serializeBox(row, OWNER).updatedAt,
    new Date("2026-01-01T00:00:00Z"),
  );
});
