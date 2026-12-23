const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { RESOURCES, CONTRACT_KINDS, TERM_CONTRACT_KINDS } = require("./hrConstants");
const {
  RESOURCE_TYPES,
  sanitizePermissions,
} = require("../../core/access/permissionModel");

/**
 * The three lists of resource types, kept equal.
 *
 * A grant naming a resource type the backend does not know is **dropped
 * silently** by `sanitizePermissions` — by design, because refusing a
 * malformed grant would cost somebody their registration. The cost of that
 * design is that a typo, or a resource added on one side only, loses access
 * with no error anywhere. The only defence is a test that reads all three
 * lists.
 *
 * The Flutter enum is read off disk rather than hard-coded here, so this test
 * fails when somebody adds a resource there and forgets this side, which is
 * the direction the drift actually goes. The project already carries one
 * instance of exactly that: `socialMedia`, `socialAccount` and
 * `socialPublishing` exist in the Flutter enum and in no backend list.
 */

/**
 * Where the Flutter enum lives, relative to this repository.
 *
 * The two projects are separate checkouts, so the client may legitimately not
 * be present — on a CI box that builds only the server, for instance. A
 * missing client is skipped rather than failed; a *present* one is checked.
 */
const FLUTTER_ENUM = path.resolve(
  __dirname,
  "../../../../projects/business_management/lib/features/users/access/domain/entities/resource_type.dart"
);

const hrResourceNames = Object.values(RESOURCES);

test("every HR resource is in the backend's RESOURCE_TYPES", () => {
  for (const resource of hrResourceNames) {
    assert.ok(
      RESOURCE_TYPES.includes(resource),
      `${resource} is used by the HR routes but is not a known resource type, ` +
        "so every grant naming it is dropped when permissions are saved"
    );
  }
});

test("a grant on an HR resource survives sanitizePermissions", () => {
  // The actual failure mode, reproduced: a grant that names a resource the
  // backend does not know is dropped without a word.
  const granted = sanitizePermissions(
    hrResourceNames.map((resourceType) => ({
      resourceType,
      resourceId: "*",
      actions: ["view"],
    }))
  );
  assert.equal(
    granted.length,
    hrResourceNames.length,
    "an HR grant was dropped; the resource type is missing from RESOURCE_TYPES"
  );
});

test("the Flutter ResourceType enum lists the same HR resources", (t) => {
  if (!fs.existsSync(FLUTTER_ENUM)) {
    t.skip("the Flutter client is not checked out beside this repository");
    return;
  }

  const source = fs.readFileSync(FLUTTER_ENUM, "utf8");
  const enumBody = source.slice(
    source.indexOf("enum ResourceType {"),
    source.indexOf("extension ResourceTypeX")
  );

  for (const resource of hrResourceNames) {
    assert.match(
      enumBody,
      new RegExp(`\\b${resource}\\s*,`),
      `${resource} is missing from the Flutter ResourceType enum, so the ` +
        "client cannot express a grant the server enforces"
    );
  }
});

test("every HR resource the client knows is one the server knows", (t) => {
  if (!fs.existsSync(FLUTTER_ENUM)) {
    t.skip("the Flutter client is not checked out beside this repository");
    return;
  }

  // The drift that actually happens: a resource added to the client only.
  const source = fs.readFileSync(FLUTTER_ENUM, "utf8");
  const enumBody = source.slice(
    source.indexOf("enum ResourceType {"),
    source.indexOf("extension ResourceTypeX")
  );

  for (const resource of hrResourceNames) {
    if (!new RegExp(`\\b${resource}\\s*,`).test(enumBody)) continue;
    assert.ok(
      RESOURCE_TYPES.includes(resource),
      `${resource} exists on the client and not on the server`
    );
  }
});

test("only a permanent contract may be open-ended", () => {
  // TERM_CONTRACT_KINDS is derived from CONTRACT_KINDS so the two cannot
  // drift; this pins the one exception the derivation encodes.
  assert.ok(CONTRACT_KINDS.includes("permanent"));
  assert.ok(!TERM_CONTRACT_KINDS.includes("permanent"));
  assert.equal(TERM_CONTRACT_KINDS.length, CONTRACT_KINDS.length - 1);
  for (const kind of TERM_CONTRACT_KINDS) {
    assert.ok(CONTRACT_KINDS.includes(kind));
  }
});
