const { escapeHtml, escapeUrl, escapeParagraphs } = require("./escape");
const { stylesheet } = require("./styles");
const { CONTRACT_KINDS } = require("../hrConstants");

/**
 * The company's careers site, rendered on the server.
 *
 * Self-contained HTML with the stylesheet inlined, no client bundle and no
 * credentials — the same arrangement `timeManagementReportPage.js` already
 * uses, and for the same reasons: a candidate opening a job link on a phone
 * should get the page rather than a spinner over a download, and a page with
 * no API credentials in it has none to leak.
 *
 * The only JavaScript is the application form's submit handler, and the page
 * works without it: the form posts normally if scripts are off.
 *
 * Every value here is escaped, including the ones a company's own
 * administrator typed. See `escape.js` for why there is no raw-HTML path.
 */

/** Human wording for the enum values. The page never shows a camelCase token. */
const KIND_LABELS = Object.freeze({
  permanent: "Full-time",
  fixedTerm: "Fixed term",
  probation: "Probation",
  internship: "Internship",
  partTime: "Part-time",
  temporary: "Temporary",
  freelance: "Freelance",
  consultancy: "Consultancy",
});

const MODE_LABELS = Object.freeze({
  onsite: "On-site",
  hybrid: "Hybrid",
  remote: "Remote",
});

const EDUCATION_LABELS = Object.freeze({
  none: "",
  highSchool: "High school",
  diploma: "Diploma",
  bachelor: "Bachelor's degree",
  master: "Master's degree",
  doctorate: "Doctorate",
});

const _kindLabel = (kind) =>
  KIND_LABELS[kind] || (CONTRACT_KINDS.includes(kind) ? kind : "");

/** The initials shown when there is no logo to show. */
const _monogram = (name) =>
  String(name || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join("")
    .toUpperCase() || "•";

/** Where this site's images are served from. Relative, so no host is assumed. */
const _assetUrl = (base, fileId) =>
  fileId ? `${base}/asset/${encodeURIComponent(fileId)}` : "";

const _chip = (text, { brand = false } = {}) =>
  text ? `<span class="chip${brand ? " brand-chip" : ""}">${escapeHtml(text)}</span>` : "";

/** The chips under a posting's title: only the facts that are set. */
const _postingChips = (posting, { brandFirst = false } = {}) =>
  [
    _chip(_kindLabel(posting.employmentKind), { brand: brandFirst }),
    _chip(MODE_LABELS[posting.workMode] || ""),
    _chip(posting.departmentName),
    _chip([posting.city, posting.country].filter(Boolean).join(", ") || posting.location),
    posting.experienceYearsMin > 0
      ? _chip(
          posting.experienceYearsMax > 0
            ? `${posting.experienceYearsMin}–${posting.experienceYearsMax} years`
            : `${posting.experienceYearsMin}+ years`
        )
      : "",
    _chip(EDUCATION_LABELS[posting.educationLevel] || ""),
    posting.salary
      ? _chip(
          [
            posting.salary.min,
            posting.salary.max && posting.salary.max !== posting.salary.min
              ? `– ${posting.salary.max}`
              : "",
            posting.salary.currency,
            posting.salary.period ? `/ ${posting.salary.period}` : "",
          ]
            .filter(Boolean)
            .join(" ")
        )
      : "",
  ]
    .filter(Boolean)
    .join("\n");

/**
 * The document shell.
 *
 * The brand colours arrive as custom properties rather than being interpolated
 * into rules, so there is exactly one place a colour can reach the stylesheet
 * and `careersService` has already restricted it to a hex literal.
 */
const _document = ({ site, base, title, description, body, bodyClass = "" }) => {
  const favicon = _assetUrl(base, site.branding.faviconFileId);
  const ogImage = _assetUrl(base, site.seo.ogImageFileId);

  return `<!doctype html>
<html lang="en" data-theme="${escapeHtml(site.branding.theme)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
${
  site.seo.allowIndexing
    ? // A careers page is meant to be found, unlike the shared time report,
      // which sets noindex. An unpublished posting is never rendered at all,
      // so there is nothing here to hide from a crawler.
      '<meta name="robots" content="index, follow">'
    : '<meta name="robots" content="noindex, nofollow">'
}
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
${ogImage ? `<meta property="og:image" content="${escapeUrl(ogImage)}">` : ""}
${favicon ? `<link rel="icon" href="${escapeUrl(favicon)}">` : ""}
<style>
:root {
  --brand: ${escapeHtml(site.branding.primaryColor)};
  --brand-dark: ${escapeHtml(site.branding.accentColor)};
  ${site.branding.font ? `--brand-font: ${escapeHtml(site.branding.font)}, system-ui, sans-serif;` : ""}
}
${stylesheet()}
</style>
</head>
<body class="${escapeHtml(bodyClass)}">
${_header(site, base)}
${body}
${_footer(site)}
</body>
</html>`;
};

const _header = (site, base) => {
  const logo = _assetUrl(base, site.branding.logoFileId);
  return `<header class="site-header">
  <div class="wrap">
    <a class="brand" href="${escapeUrl(base)}">
      ${
        logo
          ? `<img src="${escapeUrl(logo)}" alt="${escapeHtml(site.company.name)}">`
          : `<span class="monogram" aria-hidden="true">${escapeHtml(_monogram(site.company.name))}</span>`
      }
      <span>${escapeHtml(site.company.name)}</span>
    </a>
    <span class="header-link">Careers</span>
  </div>
</header>`;
};

const _footer = (site) => {
  const socials = (site.contact.socials || [])
    .map(
      (social) =>
        `<a href="${escapeUrl(social.url)}" rel="noopener noreferrer nofollow" target="_blank">${escapeHtml(social.platform)}</a>`
    )
    .join("");

  const contact = [
    site.contact.email
      ? `<a href="mailto:${escapeHtml(site.contact.email)}">${escapeHtml(site.contact.email)}</a>`
      : "",
    site.contact.phone ? escapeHtml(site.contact.phone) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return `<footer class="site-footer">
  <div class="wrap">
    <span>© ${new Date().getUTCFullYear()} ${escapeHtml(site.company.name)}${contact ? ` · ${contact}` : ""}</span>
    ${socials ? `<span class="socials">${socials}</span>` : ""}
  </div>
</footer>`;
};

/** The job board: the company's pitch, then everything that is open. */
const renderBoard = ({ site, postings, base }) => {
  const cover = _assetUrl(base, site.branding.coverFileId);

  const jobs = postings.length
    ? `<div class="jobs">${postings
        .map(
          (posting) => `<a class="job" href="${escapeUrl(`${base}/${posting.slug}`)}">
      <h3>${escapeHtml(posting.title)}</h3>
      ${posting.summary ? `<p>${escapeHtml(posting.summary)}</p>` : ""}
      <div class="chips">${_postingChips(posting, { brandFirst: true })}</div>
    </a>`
        )
        .join("\n")}</div>`
    : `<div class="empty">${escapeHtml(site.content.noOpeningsMessage)}</div>`;

  const body = `<div class="hero${cover ? " hero-cover" : ""}"${
    cover ? ` style="background-image:url('${escapeUrl(cover)}')"` : ""
  }>
  <div class="wrap">
    <h1>${escapeHtml(site.content.headline)}</h1>
    <p class="tagline">${escapeHtml(site.content.tagline)}</p>
    <div class="hero-meta">
      ${_chip(`${postings.length} open ${postings.length === 1 ? "position" : "positions"}`)}
      ${_chip(site.contact.address)}
    </div>
  </div>
</div>
<main>
  <div class="wrap">
    <section>
      <h2>Open positions</h2>
      ${jobs}
    </section>
    ${
      site.content.about
        ? `<section>
      <h2>About ${escapeHtml(site.company.name)}</h2>
      <div class="lede">${escapeParagraphs(site.content.about)}</div>
    </section>`
        : ""
    }
    ${
      (site.content.perks || []).length
        ? `<section>
      <h2>What we offer</h2>
      <ul class="perks">${site.content.perks
        .map((perk) => `<li>${escapeHtml(perk)}</li>`)
        .join("")}</ul>
    </section>`
        : ""
    }
  </div>
</main>`;

  return _document({
    site,
    base,
    title: site.seo.metaTitle,
    description: site.seo.metaDescription,
    body,
  });
};

/** One of the posting's extra questions, as a form field. */
const _formField = (field) => {
  const id = `q_${escapeHtml(field.key)}`;
  const name = `answers[${escapeHtml(field.key)}]`;
  const required = field.isRequired ? " required" : "";

  const control = (() => {
    switch (field.kind) {
      case "longText":
        return `<textarea id="${id}" name="${name}"${required}></textarea>`;
      case "number":
        return `<input type="number" id="${id}" name="${name}"${required}>`;
      case "date":
        return `<input type="date" id="${id}" name="${name}"${required}>`;
      case "url":
        return `<input type="url" id="${id}" name="${name}"${required}>`;
      case "boolean":
        return `<select id="${id}" name="${name}"${required}>
          <option value="">—</option><option value="Yes">Yes</option><option value="No">No</option>
        </select>`;
      case "select":
        return `<select id="${id}" name="${name}"${required}>
          <option value="">—</option>
          ${(field.options || [])
            .map((option) => `<option value="${escapeHtml(option)}">${escapeHtml(option)}</option>`)
            .join("")}
        </select>`;
      default:
        return `<input type="text" id="${id}" name="${name}"${required}>`;
    }
  })();

  return `<div class="field">
    <label for="${id}">${escapeHtml(field.label)}${field.isRequired ? '<span class="req">*</span>' : ""}</label>
    ${control}
    ${field.helpText ? `<span class="help">${escapeHtml(field.helpText)}</span>` : ""}
  </div>`;
};

/** One position, with the application form beside it. */
const renderPosting = ({ site, posting, base }) => {
  const form = site.form;
  const action = `${base}/${posting.slug}/apply`;

  const section = (heading, lines) =>
    (lines || []).length
      ? `<h3>${escapeHtml(heading)}</h3><ul>${lines
          .map((line) => `<li>${escapeHtml(line)}</li>`)
          .join("")}</ul>`
      : "";

  const body = `<div class="hero">
  <div class="wrap">
    <a class="back" href="${escapeUrl(base)}">&larr; All positions</a>
    <h1>${escapeHtml(posting.title)}</h1>
    ${posting.summary ? `<p class="tagline">${escapeHtml(posting.summary)}</p>` : ""}
    <div class="hero-meta">${_postingChips(posting, { brandFirst: true })}</div>
  </div>
</div>
<main>
  <div class="wrap detail">
    <article class="prose">
      ${escapeParagraphs(posting.description)}
      ${section("Responsibilities", posting.responsibilities)}
      ${section("Requirements", posting.requirements)}
      ${section("Nice to have", posting.niceToHave)}
      ${section("Benefits", posting.benefits)}
    </article>

    <aside class="apply-card">
      <h2>Apply</h2>
      <p class="hint">Takes a couple of minutes.</p>
      <div id="result" role="status" aria-live="polite"></div>
      <form id="apply" method="post" action="${escapeUrl(action)}" enctype="multipart/form-data">
        <div class="field">
          <label for="fullName">Full name<span class="req">*</span></label>
          <input type="text" id="fullName" name="fullName" autocomplete="name" required>
        </div>
        <div class="field">
          <label for="email">Email<span class="req">*</span></label>
          <input type="email" id="email" name="email" autocomplete="email" required>
        </div>
        <div class="field">
          <label for="phone">Phone${form.requirePhone ? '<span class="req">*</span>' : ""}</label>
          <input type="tel" id="phone" name="phone" autocomplete="tel"${form.requirePhone ? " required" : ""}>
        </div>
        ${
          form.requireLinkedIn
            ? `<div class="field">
          <label for="linkedIn">LinkedIn<span class="req">*</span></label>
          <input type="url" id="linkedIn" name="linkedIn" required>
        </div>`
            : `<div class="field">
          <label for="linkedIn">LinkedIn or portfolio</label>
          <input type="url" id="linkedIn" name="linkedIn">
        </div>`
        }
        ${
          form.requireCv
            ? `<div class="field">
          <label for="cv">CV<span class="req">*</span></label>
          <input type="file" id="cv" name="cv" accept=".pdf,.doc,.docx,application/pdf" required>
          <span class="help">PDF or Word, up to 10 MB.</span>
        </div>`
            : ""
        }
        ${
          form.requireCoverLetter
            ? `<div class="field">
          <label for="coverLetter">Cover letter<span class="req">*</span></label>
          <textarea id="coverLetter" name="coverLetter" required></textarea>
        </div>`
            : `<div class="field">
          <label for="coverLetter">Anything else we should know?</label>
          <textarea id="coverLetter" name="coverLetter"></textarea>
        </div>`
        }
        ${
          form.askExpectedSalary
            ? `<div class="field">
          <label for="expectedSalary">Expected salary</label>
          <input type="number" id="expectedSalary" name="expectedSalary" min="0" step="any">
        </div>`
            : ""
        }
        ${
          form.askAvailability
            ? `<div class="field">
          <label for="availableFrom">Available from</label>
          <input type="date" id="availableFrom" name="availableFrom">
        </div>`
            : ""
        }
        ${(posting.formFields || []).map(_formField).join("\n")}
        <button class="btn" type="submit">Send application</button>
        ${form.consentText ? `<p class="consent">${escapeHtml(form.consentText)}</p>` : ""}
      </form>
    </aside>
  </div>
</main>
<script>
// Progressive enhancement only: with scripts off the form posts normally and
// the server answers with a rendered confirmation page. This turns it into an
// in-place submission so a candidate does not lose the page they were reading.
(function () {
  var form = document.getElementById('apply');
  var result = document.getElementById('result');
  if (!form || !result) return;

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var button = form.querySelector('button[type=submit]');
    button.disabled = true;
    button.textContent = 'Sending…';
    result.innerHTML = '';

    fetch(form.action, {
      method: 'POST',
      body: new FormData(form),
      headers: { 'Accept': 'application/json' }
    })
      .then(function (response) {
        return response.json().then(function (data) {
          return { ok: response.ok, data: data };
        });
      })
      .then(function (outcome) {
        if (outcome.ok) {
          form.innerHTML = '';
          result.innerHTML = '<div class="notice ok"></div>';
          // textContent, not innerHTML: the message is the company's own
          // configured text, and it is never inserted as markup.
          result.firstChild.textContent =
            (outcome.data && outcome.data.message) || 'Application received.';
        } else {
          button.disabled = false;
          button.textContent = 'Send application';
          result.innerHTML = '<div class="notice bad"></div>';
          result.firstChild.textContent =
            (outcome.data && (outcome.data.message || (outcome.data.errors && outcome.data.errors[0] && outcome.data.errors[0].msg))) ||
            'Something went wrong. Please try again.';
        }
      })
      .catch(function () {
        button.disabled = false;
        button.textContent = 'Send application';
        result.innerHTML = '<div class="notice bad"></div>';
        result.firstChild.textContent = 'Could not reach the server. Please try again.';
      });
  });
})();
</script>`;

  return _document({
    site,
    base,
    title: `${posting.title} · ${site.company.name}`,
    description: posting.summary || site.seo.metaDescription,
    body,
  });
};

/** The page a candidate lands on when scripts are off and the form posted. */
const renderSubmitted = ({ site, posting, base, message }) =>
  _document({
    site,
    base,
    title: `Application received · ${site.company.name}`,
    description: "Your application has been received.",
    body: `<main><div class="wrap"><div class="status-card">
      <h2>Application received</h2>
      <p class="hint">${escapeHtml(message)}</p>
      <p><a href="${escapeUrl(base)}">Back to all positions</a></p>
    </div></div></main>`,
  });

/**
 * The candidate's own status page.
 *
 * Shows the stage and nothing else — not the rating, not the notes, not who
 * else applied. The token in the URL is the only credential it has.
 */
const renderStatus = ({ site, status, base }) =>
  _document({
    site,
    base,
    title: `Your application · ${site.company.name}`,
    description: "The status of your application.",
    body: `<main><div class="wrap"><div class="status-card">
      <h2>Your application</h2>
      <dl>
        <div><dt>Position</dt><dd>${escapeHtml(status.postingTitle)}</dd></div>
        <div><dt>Name</dt><dd>${escapeHtml(status.candidateName)}</dd></div>
        <div><dt>Applied</dt><dd>${escapeHtml(
          new Date(status.appliedAt).toISOString().slice(0, 10)
        )}</dd></div>
        <div><dt>Stage</dt><dd>${escapeHtml(status.stage)}</dd></div>
      </dl>
    </div></div></main>`,
  });

/**
 * The one page rendered without a site.
 *
 * Identical for an unknown company, a disabled site, an unpublished posting
 * and a bad token — telling them apart is exactly what guessing a URL is for.
 */
const renderNotFound = () => `<!doctype html>
<html lang="en" data-theme="auto">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Not found</title>
<style>:root{--brand:#2563eb;}${stylesheet()}</style>
</head>
<body>
<div class="centered">
  <div>
    <h1>This page is not available</h1>
    <p>The link may be out of date, or the position may have closed.</p>
  </div>
</div>
</body>
</html>`;

module.exports = {
  renderBoard,
  renderPosting,
  renderSubmitted,
  renderStatus,
  renderNotFound,
  KIND_LABELS,
  MODE_LABELS,
  EDUCATION_LABELS,
};
