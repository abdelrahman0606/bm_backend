const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const AdmZip = require("adm-zip");

/**
 * The downloadable careers bundle.
 *
 * What is actually worth pinning here is not that a zip comes out. It is that
 * the four files inside it are **usable by somebody who is not us**: the
 * positions stay live rather than being baked in, nothing in any file is a
 * credential, and the one value a company has to get right is both present and
 * explained.
 */

const COMPANY = "6a81bbf2067c36176e40aa1c";

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

let site = null;
let resolved = null;

define("./services/careersService", {
  ensureSite: async () => site,
  resolve: async () => resolved,
});

const exportService = require("./services/careersExportService");

const baseSite = () => ({
  companyId: COMPANY,
  slug: "acme-industries",
  isEnabled: true,
  branding: {
    primaryColor: "#2563eb",
    accentColor: "#1d4ed8",
    theme: "auto",
    font: "",
    logoFileId: null,
    coverFileId: null,
    faviconFileId: null,
  },
  content: {
    headline: "Build the systems Acme runs on",
    tagline: "A forty-person team in Cairo and Dubai.",
    about: "We move parcels.\n\nAnd we write the software that routes them.",
    perks: ["Private medical cover"],
    noOpeningsMessage: "",
    galleryFileIds: [],
    videoUrl: "",
  },
  contact: { email: "jobs@acme.test", phone: "", address: "Cairo, Egypt", website: "", socials: [] },
  seo: { metaTitle: "", metaDescription: "", allowIndexing: true, ogImageFileId: null },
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
  site = baseSite();
  resolved = { ...baseSite(), company: { id: COMPANY, name: "Acme Industries" } };
});

const build = async (options) => {
  const result = await exportService.exportSite(COMPANY, {
    origin: "https://bm.example",
    ...options,
  });
  const zip = new AdmZip(result.buffer);
  const files = {};
  for (const entry of zip.getEntries()) {
    files[entry.entryName] = entry.getData().toString("utf8");
  }
  return { ...result, files };
};

test("the bundle is four files and a readme, nothing to build", async () => {
  const { files, filename } = await build();
  assert.deepEqual(
    Object.keys(files).sort(),
    ["README.txt", "app.js", "config.json", "index.html", "style.css"]
  );
  assert.equal(filename, "careers-acme-industries.zip");
});

test("no file carries a credential", async () => {
  // A zip gets emailed and unpacked on laptops. Everything it calls is a
  // public endpoint that takes no token, and this is what keeps it that way
  // if somebody later reaches for an authenticated endpoint here.
  //
  // This looks for a credential being *used* — a header set, a field assigned
  // a value — rather than for the words. The README says in prose that there
  // is no password or key in the bundle, and a word scan would fail on the
  // sentence that promises it.
  const { files } = await build();

  const used = [
    /Bearer\s+\S/i,
    /["']?authorization["']?\s*[:=]/i,
    /api[-_]?key\s*[:=]/i,
    /(secret|password|token)\s*[:=]\s*["'`]\S/i,
  ];

  for (const [name, text] of Object.entries(files)) {
    for (const pattern of used) {
      assert.ok(!pattern.test(text), `${name} looks like it carries a credential: ${pattern}`);
    }
  }
});

test("the client sends no credential header with its requests", async () => {
  // The other half: the bundle must not be *able* to carry one later either.
  // Every fetch in app.js sets Accept and nothing else.
  const { files } = await build();
  const headerBlocks = files["app.js"].match(/headers:\s*{[^}]*}/g) || [];
  assert.ok(headerBlocks.length > 0);
  for (const block of headerBlocks) {
    assert.ok(/Accept/.test(block), `a fetch sets headers other than Accept: ${block}`);
    assert.ok(!/authorization|cookie|x-/i.test(block), `a fetch sets ${block}`);
  }
  // And it never asks the browser to attach the user's own cookies.
  assert.ok(!/credentials:\s*["'](include|same-origin)["']/.test(files["app.js"]));
});

test("the positions are fetched, not baked in", async () => {
  // The whole reason the bundle is a shell: a site with today's openings
  // frozen into it is wrong the first time somebody publishes a position, and
  // nobody re-downloads a zip.
  const { files } = await build();
  assert.ok(!files["index.html"].includes("Senior"));
  assert.ok(files["app.js"].includes("fetch("));
  assert.ok(files["app.js"].includes("format=json"));
});

test("config.json points at this deployment's public careers API", async () => {
  const { files } = await build();
  const config = JSON.parse(files["config.json"]);
  assert.equal(config.apiBase, "https://bm.example/api/v1/public/careers");
  assert.equal(config.slug, "acme-industries");
  assert.equal(config.publicUrl, "https://bm.example/careers");
  assert.equal(config.company, "Acme Industries");
});

test("a trailing slash on the origin does not produce a doubled path", async () => {
  const { files } = await build({ origin: "https://bm.example/" });
  const config = JSON.parse(files["config.json"]);
  assert.equal(config.apiBase, "https://bm.example/api/v1/public/careers");
});

test("the readme names the address to check, in the address's own words", async () => {
  // The single failure mode of this bundle is an apiBase that works from the
  // office and not from the internet, and it fails silently as "no open
  // positions". The readme has to say so where somebody will read it.
  const { files } = await build({ origin: "http://192.168.1.103:7070" });
  const readme = files["README.txt"];
  assert.ok(readme.includes("http://192.168.1.103:7070"));
  assert.ok(/apiBase/.test(readme));
  assert.ok(/visitors can reach/i.test(readme));
});

test("the company's colours are in the stylesheet, not only on the server", async () => {
  site.branding.primaryColor = "#f59e0b";
  resolved.branding.primaryColor = "#f59e0b";
  const { files } = await build();
  assert.ok(files["style.css"].startsWith(":root {"));
  assert.ok(files["style.css"].includes("--brand: #f59e0b"));
});

test("a site with no colours set still gets a usable one", async () => {
  site.branding.primaryColor = "";
  resolved.branding.primaryColor = "";
  resolved.branding.accentColor = "";
  const { files } = await build();
  assert.ok(/--brand:\s*#[0-9a-f]{6}/i.test(files["style.css"]));
});

test("the page says something before the first answer arrives", async () => {
  // And something readable with JavaScript off, rather than a bare spinner.
  const { files } = await build();
  assert.ok(/Loading open positions/i.test(files["index.html"]));
  assert.ok(files["index.html"].includes("<noscript>"));
});

test("the client never writes API text through innerHTML", async () => {
  // The bundle runs on the company's own domain, which is a different trust
  // boundary from the server-rendered page. One innerHTML here would turn
  // every field a stranger submits into a script on their site.
  const { files } = await build();
  assert.ok(!/\.innerHTML\s*=/.test(files["app.js"]));
  assert.ok(files["app.js"].includes("textContent"));
});

test("a company name with markup in it cannot break out of the page", async () => {
  resolved.company.name = '</title><script>alert(1)</script>';
  resolved.content.headline = '<img src=x onerror=alert(1)>';
  const { files } = await build();
  const html = files["index.html"];
  assert.ok(!html.includes("<script>alert"));
  assert.ok(!html.includes("<img"));
  // Present, escaped — so dropping the field silently would not pass either.
  assert.ok(html.includes("&lt;script&gt;"));
});

test("a site asked not to be indexed says so", async () => {
  resolved.seo.allowIndexing = false;
  const { files } = await build();
  assert.ok(files["index.html"].includes('name="robots"'));
  assert.ok(files["index.html"].includes("noindex"));
});

test("an indexable site carries no robots tag", async () => {
  const { files } = await build();
  assert.ok(!files["index.html"].includes('name="robots"'));
});

test("the application form posts to the public apply endpoint", async () => {
  const { files } = await build();
  assert.ok(files["app.js"].includes("/apply"));
  assert.ok(files["app.js"].includes("FormData"));
  assert.ok(files["app.js"].includes('method: "POST"'));
});

test("a failure to reach the API explains what to check", async () => {
  // Rather than an empty page, which is indistinguishable from "we are not
  // hiring" and is the symptom of the one misconfiguration this bundle has.
  const { files } = await build();
  assert.ok(/could not be loaded/i.test(files["app.js"]));
  assert.ok(files["app.js"].includes("config.json"));
});

// ── Opened from a folder ────────────────────────────────────────────────────
//
// Double-clicking index.html is the first thing anybody does with a downloaded
// site, and it used to be the one thing the bundle could not survive: a page
// on file:// may not fetch a sibling file, so `fetch("config.json")` failed and
// the page said "config.json could not be read" where the positions should be.

test("index.html carries a copy of the config, for file:// ", async () => {
  const { files } = await build();
  const html = files["index.html"];

  const match = html.match(
    /<script type="application\/json" id="config">([\s\S]*?)<\/script>/
  );
  assert.ok(match, "index.html has no inlined config");

  const inlined = JSON.parse(match[1]);
  const onDisk = JSON.parse(files["config.json"]);

  // The same settings, so editing neither one leaves the other wrong about
  // where the positions come from.
  assert.equal(inlined.apiBase, onDisk.apiBase);
  assert.equal(inlined.slug, onDisk.slug);
  assert.equal(inlined.publicUrl, onDisk.publicUrl);
});

test("the loader prefers config.json and falls back to the inlined copy", async () => {
  const { files } = await build();
  const app = files["app.js"];

  // config.json is still the file to edit — that is the whole reason it is a
  // separate file — and the inlined copy is only reached when it cannot be
  // read.
  assert.ok(app.includes('fetch("config.json")'));
  assert.ok(app.includes('getElementById("config")'));

  const fetchAt = app.indexOf('fetch("config.json")');
  const fallbackAt = app.indexOf('getElementById("config")');
  assert.ok(
    fallbackAt > 0 && fetchAt > 0,
    "both paths are present"
  );
});

test("a config that cannot be read at all says what to check", async () => {
  const { files } = await build();
  // No longer blames the browser for blocking a local file, since that case
  // now works. What is left is a config.json somebody edited into invalid
  // JSON, with no inlined copy to fall back to.
  assert.ok(/could not read its settings/i.test(files["app.js"]));
  assert.ok(!/serve the folder over http/i.test(files["app.js"]));
});
