const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");

/**
 * What the public page says when the company has customized nothing.
 *
 * This is the whole premise of the careers site: every field is an override,
 * and a company that fills in nothing still gets a working page built from its
 * own record. So the thing worth testing is not the fields somebody typed —
 * it is the ones they did not.
 *
 * The company model is faked through the require cache, because resolving is a
 * read of one document and standing up Mongo to assert a fallback would test
 * Mongo.
 */

const companyPath = require.resolve("../companies/companyModel");

let company = null;

const define = (id, exports) => {
  const fake = new Module(id, null);
  fake.exports = exports;
  fake.loaded = true;
  require.cache[id] = fake;
};

define(companyPath, {
  // Only `findById(...).select(...)` is used, so only that is provided. A
  // fake with more surface than the code touches invites a test that passes
  // against the fake and fails against mongoose.
  findById: () => ({ select: async () => company }),
});

const { resolve } = require("./services/careersService");

const site = (branding = {}) => ({
  companyId: "6a81bbf2067c36176e40aa1c",
  slug: "acme",
  isEnabled: true,
  branding: {
    displayName: "",
    logoFileId: null,
    faviconFileId: null,
    coverFileId: null,
    primaryColor: "",
    accentColor: "",
    theme: "auto",
    font: "",
    ...branding,
  },
  content: {
    headline: "",
    tagline: "",
    about: "",
    perks: [],
    galleryFileIds: [],
    videoUrl: "",
    noOpeningsMessage: "",
  },
  contact: { email: "", phone: "", address: "", website: "", socials: [] },
  seo: { metaTitle: "", metaDescription: "", ogImageFileId: null, allowIndexing: true },
  form: {
    requireCv: true,
    requirePhone: true,
    requireLinkedIn: false,
    requireCoverLetter: false,
    askExpectedSalary: true,
    askAvailability: true,
    consentText: "",
    thankYouMessage: "",
  },
});

test.beforeEach(() => {
  company = {
    _id: "6a81bbf2067c36176e40aa1c",
    title: "Nour Trading & Contracting LLC",
    description: "We build things.",
    logo: { id: "file-company-logo" },
  };
});

test("with nothing filled in, the page is the company", async () => {
  const resolved = await resolve(site());

  assert.equal(resolved.company.name, "Nour Trading & Contracting LLC");
  assert.equal(resolved.branding.displayName, "Nour Trading & Contracting LLC");
  // The company's own logo, so a company that uploads nothing still has one.
  assert.equal(resolved.branding.logoFileId, "file-company-logo");
  assert.match(resolved.content.headline, /Nour Trading & Contracting LLC/);
});

test("a display name overrides the company's title", async () => {
  // The reason this field exists: the legal name belongs on the invoices, not
  // on a jobs page.
  const resolved = await resolve(site({ displayName: "Nour" }));

  assert.equal(resolved.company.name, "Nour");
  assert.equal(resolved.branding.displayName, "Nour");
  assert.match(resolved.content.headline, /Nour/);
  assert.doesNotMatch(resolved.content.headline, /LLC/);
});

test("a blank display name is not an override", async () => {
  // Whitespace is empty. Otherwise somebody clears the field, leaves a space
  // behind, and the page is headed by nothing at all.
  const resolved = await resolve(site({ displayName: "   " }));
  assert.equal(resolved.company.name, "Nour Trading & Contracting LLC");
});

test("a company with no title still has a heading", async () => {
  company = { _id: "x", title: "", description: "", logo: null };
  const resolved = await resolve(site());

  assert.equal(resolved.company.name, "Careers");
  assert.equal(resolved.branding.logoFileId, null);
});

test("the favicon falls back to the logo, and the logo to the company's", async () => {
  const resolved = await resolve(site({ logoFileId: "file-custom" }));

  assert.equal(resolved.branding.logoFileId, "file-custom");
  // Nobody uploads a separate favicon; defaulting it to the logo is what
  // makes the tab icon right without anybody doing anything.
  assert.equal(resolved.branding.faviconFileId, "file-custom");
});

test("the colours have defaults, because a page with none is unstyled", async () => {
  const resolved = await resolve(site());

  assert.match(resolved.branding.primaryColor, /^#[0-9a-f]{6}$/i);
  assert.match(resolved.branding.accentColor, /^#[0-9a-f]{6}$/i);
});

test("a custom colour is kept as typed", async () => {
  const resolved = await resolve(site({ primaryColor: "#f59e0b" }));
  assert.equal(resolved.branding.primaryColor, "#f59e0b");
});

test("indexing is allowed unless somebody turned it off", async () => {
  // A careers page nobody can find is not a careers page.
  const resolved = await resolve(site());
  assert.equal(resolved.seo.allowIndexing, true);
});
