const slugify = require("slugify");

/**
 * Public URL segments.
 *
 * A slug is an address, so two properties matter more than prettiness: it must
 * contain nothing that changes meaning inside a URL or an HTML attribute, and
 * it must be **stable**. Deriving one from a title at request time would be
 * neither — renaming a company would silently break every link already shared
 * with a candidate. So a slug is generated once, stored, and only changed
 * deliberately.
 *
 * Built on the project's existing `slugify` dependency rather than a regex
 * written here. That is not only about reuse: `slugify` **transliterates**,
 * so an Arabic company name — which this project has plenty of — becomes
 * `shrkh-alnwr` rather than reducing to nothing. A hand-rolled
 * `[^a-z0-9]` filter gives every Arabic-named company the same empty slug and
 * therefore the same fallback address.
 */

/**
 * The URL-safe form of `value`, or "" when nothing survives.
 *
 * Still returns "" for input with no letters at all — "---", an emoji, a blank
 * string — so every caller has to handle an empty result rather than assume a
 * slug fell out.
 */
const toSlug = (value) => {
  const raw = String(value === null || value === undefined ? "" : value).trim();
  if (raw === "") return "";
  return slugify(raw, { lower: true, strict: true, trim: true }).slice(0, 60).replace(/-+$/g, "");
};

/**
 * A slug for `value` that nothing in `isTaken` already uses.
 *
 * Falls back to `fallback` when the title slugifies to nothing, because a
 * company whose name is an emoji still needs an address.
 *
 * Collisions get a numeric suffix rather than a random one: `acme-2` is
 * something a person can read out over a phone, and `acme-7f3a9b` is not.
 */
const uniqueSlug = async (value, isTaken, { fallback = "company" } = {}) => {
  const base = toSlug(value) || toSlug(fallback) || "company";

  if (!(await isTaken(base))) return base;

  for (let suffix = 2; suffix < 200; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!(await isTaken(candidate))) return candidate;
  }

  // Two hundred companies with the same name is not a collision, it is a bug
  // somewhere else — and silently returning a duplicate would make the unique
  // index throw somewhere far less legible than here.
  throw new Error(`could not find a free slug for "${value}"`);
};

module.exports = { toSlug, slugify: toSlug, uniqueSlug };
