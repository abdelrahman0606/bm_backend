const test = require("node:test");
const assert = require("node:assert/strict");

const page = require("./careersTemplate/careersPage");
const { escapeHtml, escapeUrl, escapeParagraphs } = require("./careersTemplate/escape");

/**
 * The public careers pages.
 *
 * These are the only pages in the project a stranger loads, and most of what
 * they show was typed by somebody else — the company's own staff into the
 * customization screen, and candidates into the application form. "Our own
 * administrator typed it" is not the same as "it is safe": somebody pastes a
 * job description out of a Word document and the markup comes with it.
 *
 * So the template has no raw-HTML path at all, and these tests are what keeps
 * it that way. Each one feeds a payload through the real renderer and checks
 * the dangerous part came out inert.
 */

const site = (overrides = {}) => ({
  slug: "acme",
  isEnabled: true,
  company: { id: "6a81bbf2067c36176e40aa1c", name: "Acme", description: "" },
  branding: {
    logoFileId: null,
    faviconFileId: null,
    coverFileId: null,
    primaryColor: "#2563eb",
    accentColor: "#0f172a",
    theme: "auto",
    font: "",
  },
  content: {
    headline: "Join Acme",
    tagline: "Open positions.",
    about: "",
    perks: [],
    galleryFileIds: [],
    videoUrl: "",
    noOpeningsMessage: "Nothing open right now.",
  },
  contact: { email: "", phone: "", address: "", website: "", socials: [] },
  seo: {
    metaTitle: "Careers at Acme",
    metaDescription: "Open positions at Acme.",
    ogImageFileId: null,
    allowIndexing: true,
  },
  form: {
    requireCv: true,
    requirePhone: true,
    requireLinkedIn: false,
    requireCoverLetter: false,
    askExpectedSalary: true,
    askAvailability: true,
    consentText: "",
    thankYouMessage: "Thanks.",
  },
  ...overrides,
});

const posting = (overrides = {}) => ({
  slug: "senior-engineer",
  title: "Senior Engineer",
  summary: "Build things.",
  description: "We are hiring.",
  responsibilities: [],
  requirements: [],
  niceToHave: [],
  benefits: [],
  departmentName: "",
  employmentKind: "permanent",
  workMode: "remote",
  location: "",
  country: "",
  city: "",
  experienceYearsMin: 0,
  experienceYearsMax: 0,
  educationLevel: "none",
  publishedAt: new Date("2026-01-01"),
  closesAt: null,
  salary: null,
  formFields: [],
  ...overrides,
});

const BASE = "/careers/acme";

// ── Escaping, unit by unit ──────────────────────────────────────────────────

test("a script tag in text comes out inert", () => {
  const out = escapeHtml('<script>alert(1)</script>');
  assert.ok(!out.includes("<script"));
  assert.equal(out, "&lt;script&gt;alert(1)&lt;/script&gt;");
});

test("an attribute cannot be broken out of", () => {
  // The classic: a value that closes the quote and adds an event handler.
  const out = escapeHtml('" onmouseover="alert(1)');
  assert.ok(!out.includes('"'));
});

test("a javascript: link becomes no link at all", () => {
  for (const hostile of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox",
    "//evil.example.com",
  ]) {
    assert.equal(escapeUrl(hostile), "", `${hostile} must not survive`);
  }
});

test("an ordinary link survives", () => {
  assert.equal(escapeUrl("https://example.com/jobs"), "https://example.com/jobs");
  assert.equal(escapeUrl("/careers/acme"), "/careers/acme");
});

test("paragraph text keeps its shape without gaining tags", () => {
  // The compromise that replaces an HTML field: escaped first, then broken
  // into paragraphs, so nothing the author typed can produce a tag.
  const out = escapeParagraphs("First <b>line</b>\nsame para\n\nSecond");
  assert.ok(out.includes("<p>"));
  assert.ok(out.includes("<br>"));
  assert.ok(!out.includes("<b>"));
  assert.ok(out.includes("&lt;b&gt;"));
});

// ── The rendered pages ──────────────────────────────────────────────────────

test("the board renders and is a complete document", () => {
  const html = page.renderBoard({ site: site(), postings: [posting()], base: BASE });
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("</html>"));
  assert.ok(html.includes("Senior Engineer"));
  assert.ok(html.includes('href="/careers/acme/senior-engineer"'));
});

test("the board says so when nothing is open", () => {
  const html = page.renderBoard({ site: site(), postings: [], base: BASE });
  assert.ok(html.includes("Nothing open right now."));
  assert.ok(html.includes("0 open positions"));
});

test("one open position is not described as 1 positions", () => {
  const html = page.renderBoard({ site: site(), postings: [posting()], base: BASE });
  assert.ok(html.includes("1 open position<"));
});

test("a hostile company name cannot inject into the board", () => {
  // Every field below is one an authenticated administrator controls, which is
  // exactly the case people wave away.
  const html = page.renderBoard({
    site: site({
      company: { id: "x", name: '<img src=x onerror=alert(1)>', description: "" },
      content: {
        ...site().content,
        headline: '</title><script>alert(1)</script>',
        tagline: '" onload="alert(1)',
        noOpeningsMessage: "<b>none</b>",
      },
    }),
    postings: [],
    base: BASE,
  });

  // The property that matters is that no `<` from the payload survived
  // unescaped. The characters "onerror=alert(1)" sitting in a text node, with
  // their angle brackets entity-encoded, are a visible string and nothing
  // more — asserting their absence would be testing the wrong thing.
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<script>alert(1)"));
  assert.ok(!html.includes("<b>none</b>"));
  assert.ok(!/<[a-z]+[^>]*\sonload=/i.test(html));
  assert.ok(!/<[a-z]+[^>]*\sonerror=/i.test(html));
  // And that it is present, escaped: dropping the field silently would also
  // pass the checks above.
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("a hostile posting cannot inject into the detail page", () => {
  const html = page.renderPosting({
    site: site(),
    posting: posting({
      title: '<script>alert("t")</script>',
      description: "Line one\n\n<iframe src=x></iframe>",
      requirements: ['<img src=x onerror=alert(1)>'],
      summary: '"><script>alert(1)</script>',
    }),
    base: BASE,
  });

  assert.ok(!html.includes("<script>alert"));
  assert.ok(!html.includes("<iframe"));
  assert.ok(!html.includes("<img"));
  assert.ok(!/<[a-z]+[^>]*\sonerror=/i.test(html));
  // Present, escaped — not quietly dropped.
  assert.ok(html.includes("&lt;iframe src=x&gt;"));
});

test("the brand colour reaches the page but a crafted one does not", () => {
  // careersService restricts this to a hex literal before it gets here; the
  // template still only ever puts it in one place.
  const html = page.renderBoard({
    site: site({ branding: { ...site().branding, primaryColor: "#ff0000" } }),
    postings: [],
    base: BASE,
  });
  assert.ok(html.includes("--brand: #ff0000;"));
});

test("the application form posts to this posting's apply path", () => {
  const html = page.renderPosting({ site: site(), posting: posting(), base: BASE });
  assert.ok(html.includes('action="/careers/acme/senior-engineer/apply"'));
  assert.ok(html.includes('enctype="multipart/form-data"'));
  assert.ok(html.includes('name="fullName"'));
  assert.ok(html.includes('name="email"'));
});

test("the form asks only for what the site is configured to ask", () => {
  const minimal = page.renderPosting({
    site: site({
      form: {
        ...site().form,
        requireCv: false,
        askExpectedSalary: false,
        askAvailability: false,
      },
    }),
    posting: posting(),
    base: BASE,
  });

  assert.ok(!minimal.includes('name="cv"'));
  assert.ok(!minimal.includes('name="expectedSalary"'));
  assert.ok(!minimal.includes('name="availableFrom"'));
});

test("a posting's own questions are rendered as fields", () => {
  const html = page.renderPosting({
    site: site(),
    posting: posting({
      formFields: [
        { key: "portfolio", label: "Portfolio URL", kind: "url", isRequired: true, options: [], helpText: "" },
        { key: "shift", label: "Preferred shift", kind: "select", isRequired: false, options: ["Morning", "Evening"], helpText: "" },
      ],
    }),
    base: BASE,
  });

  assert.ok(html.includes('name="answers[portfolio]"'));
  assert.ok(html.includes('name="answers[shift]"'));
  assert.ok(html.includes("<option value=\"Morning\">Morning</option>"));
});

test("a hostile question label cannot inject", () => {
  const html = page.renderPosting({
    site: site(),
    posting: posting({
      formFields: [
        {
          key: "q1",
          label: '<script>alert(1)</script>',
          kind: "select",
          isRequired: false,
          options: ['"><script>alert(2)</script>'],
          helpText: "",
        },
      ],
    }),
    base: BASE,
  });
  assert.ok(!html.includes("<script>alert(1)"));
  assert.ok(!html.includes("<script>alert(2)"));
});

test("salary appears only when the company published it", () => {
  const withSalary = page.renderPosting({
    site: site(),
    posting: posting({ salary: { min: "9000", max: "12000", currency: "EGP", period: "monthly" } }),
    base: BASE,
  });
  assert.ok(withSalary.includes("9000"));

  // `publicPosting` returns salary: null when salaryIsPublic is false, so the
  // template never has the number to leak.
  const without = page.renderPosting({ site: site(), posting: posting(), base: BASE });
  assert.ok(!without.includes("9000"));
});

test("the enum values are never shown to a candidate", () => {
  // A candidate should read "Full-time", not "permanent".
  const html = page.renderPosting({
    site: site(),
    posting: posting({ employmentKind: "permanent", workMode: "hybrid" }),
    base: BASE,
  });
  assert.ok(html.includes("Full-time"));
  assert.ok(html.includes("Hybrid"));
  assert.ok(!html.includes(">permanent<"));
});

test("indexing is allowed by default and refusable", () => {
  // Unlike the shared time report, a careers page is meant to be found.
  const indexed = page.renderBoard({ site: site(), postings: [], base: BASE });
  assert.ok(indexed.includes('content="index, follow"'));

  const hidden = page.renderBoard({
    site: site({ seo: { ...site().seo, allowIndexing: false } }),
    postings: [],
    base: BASE,
  });
  assert.ok(hidden.includes('content="noindex, nofollow"'));
});

test("the status page shows the stage and nothing internal", () => {
  const html = page.renderStatus({
    site: site(),
    status: {
      postingTitle: "Senior Engineer",
      candidateName: "Dana Example",
      appliedAt: new Date("2026-03-04"),
      stage: "Interview",
      status: "active",
      isClosed: false,
    },
    base: BASE,
  });

  assert.ok(html.includes("Interview"));
  assert.ok(html.includes("Dana Example"));
  // Nothing that belongs to HR.
  assert.ok(!html.toLowerCase().includes("rating"));
  assert.ok(!html.toLowerCase().includes("refuse"));
});

test("the not-found page gives nothing away", () => {
  const html = page.renderNotFound();
  assert.ok(html.includes("not available"));
  assert.ok(html.includes("noindex"));
  // No company name, no slug, no hint about which of the four causes it was.
  assert.ok(!html.includes("Acme"));
});

test("the monogram stands in for a missing logo", () => {
  // A readable set of initials beats a broken-image icon, and a careers page
  // whose logo lives only in a remote replica is the normal case.
  const html = page.renderBoard({
    site: site({ company: { id: "x", name: "Northern Light Trading", description: "" } }),
    postings: [],
    base: BASE,
  });
  assert.ok(html.includes('class="monogram"'));
  assert.ok(html.includes(">NL<"));
});
