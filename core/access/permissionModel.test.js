const test = require("node:test");
const assert = require("node:assert/strict");

const {
  RESOURCE_TYPES,
  PERMISSION_ACTIONS,
  ALL_ENTITIES,
  sanitizePermissions,
} = require("./permissionModel");

/**
 * What survives its way into a stored grant.
 *
 * `sanitizePermissions` drops a resource type it does not recognise, without
 * an error, which is the right behaviour for a forged or stale request and a
 * silent disaster for a resource somebody forgot to declare: the UI hands the
 * permission out, the save succeeds, and the grant is simply not there.
 *
 * That is not hypothetical. `socialMedia`, `socialAccount` and
 * `socialPublishing` were declared in the Flutter `ResourceType` enum and
 * never here, so every social-media permission ever granted was dropped on
 * the way in. These tests exist so that the next resource added on one side
 * only fails here instead of in somebody's hands.
 */

const grant = (resourceType, actions = ["view"]) => ({
  resourceType,
  resourceId: ALL_ENTITIES,
  resourceName: "whatever",
  actions,
});

test("every declared resource type survives being saved", () => {
  const kept = sanitizePermissions(RESOURCE_TYPES.map((type) => grant(type)));

  assert.equal(
    kept.length,
    RESOURCE_TYPES.length,
    "a declared type that does not survive is a typo in the list itself"
  );
  assert.deepEqual(
    kept.map((permission) => permission.resourceType),
    RESOURCE_TYPES
  );
});

test("the social media resources are accepted, not dropped", () => {
  const social = ["socialMedia", "socialAccount", "socialPublishing"];

  for (const type of social) {
    assert.ok(
      RESOURCE_TYPES.includes(type),
      `${type} is granted in the client, so it has to be storable here`
    );
  }

  const kept = sanitizePermissions(social.map((type) => grant(type)));
  assert.equal(kept.length, 3);
});

test("every declared action survives being saved", () => {
  const kept = sanitizePermissions([grant("company", [...PERMISSION_ACTIONS])]);

  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0].actions, PERMISSION_ACTIONS);
});

test("a resource nobody declared is still dropped", () => {
  const kept = sanitizePermissions([
    grant("not_a_resource"),
    grant("company"),
  ]);

  assert.deepEqual(
    kept.map((permission) => permission.resourceType),
    ["company"],
    "a forged or stale resource type must not reach storage"
  );
});

test("an action nobody declared is dropped from a grant that is kept", () => {
  const kept = sanitizePermissions([grant("company", ["view", "obliterate"])]);

  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0].actions, ["view"]);
});

test("the list is free of duplicates", () => {
  assert.equal(
    new Set(RESOURCE_TYPES).size,
    RESOURCE_TYPES.length,
    "a duplicate hides a merge that went wrong"
  );
});
