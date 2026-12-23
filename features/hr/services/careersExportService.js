const AdmZip = require("adm-zip");

const careersService = require("./careersService");
const { stylesheet } = require("../careersTemplate/styles");
const { escapeHtml } = require("../careersTemplate/escape");
const {
  KIND_LABELS,
  MODE_LABELS,
  EDUCATION_LABELS,
} = require("../careersTemplate/careersPage");

/**
 * The wording the exported site uses, taken from the renderer rather than
 * copied. A candidate must never see `fixedTerm`, and a label changed in one
 * place has to change in both.
 */
const LABELS = {
  kind: KIND_LABELS,
  mode: MODE_LABELS,
  education: EDUCATION_LABELS,
};

/**
 * The careers site as a bundle the company can host themselves.
 *
 * Why this exists and why it is built the way it is:
 *
 * A company that owns `acme.com` wants its careers page at `acme.com/jobs`,
 * not at `bm.example/careers/acme`. Giving them a zip of plain files they can
 * drop on any static host — or open from their desktop to look at — is the
 * whole request.
 *
 * Three decisions shape the result:
 *
 *  1. **The pages are rendered at request time, in the browser, from the
 *     public JSON API.** The alternative — baking today's postings into the
 *     HTML — produces a site that is wrong the first time somebody publishes a
 *     position, and nobody re-downloads a zip. The bundle holds the shell and
 *     the styling; the content is always live.
 *  2. **No build step, no framework, no dependency.** `index.html`,
 *     `style.css`, `app.js`, `config.json`. A company's web person must be
 *     able to open any of these and see what they do.
 *  3. **No credentials in any file.** Everything the bundle calls is a public
 *     endpoint that takes no token. A zip is forwarded by email and unpacked
 *     on laptops; a key in it would be a key on all of them.
 *
 * The one thing the company must do is reachability: the bundle calls back to
 * this deployment, so `apiBase` in `config.json` has to be an address their
 * visitors can reach. `README.txt` says so in those words, because a bundle
 * that silently shows "no positions" when the host is wrong is worse than one
 * that explains itself.
 */

/** Keeps a value safe to embed inside a `<script>` block as JSON. */
const jsonFor = (value) =>
  JSON.stringify(value, null, 2).replace(/</g, "\\u003c");

const indexHtml = (site, company, config) => {
  const title = site.seo.metaTitle || `Careers at ${company}`;
  const description =
    site.seo.metaDescription ||
    site.content.tagline ||
    `Open positions at ${company}.`;

  return `<!doctype html>
<html lang="en" data-theme="${escapeHtml(site.branding.theme || "auto")}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
${site.seo.allowIndexing === false ? '<meta name="robots" content="noindex, nofollow">' : ""}
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:type" content="website">
<link rel="stylesheet" href="style.css">
</head>
<body>
<!--
  Everything below is filled in by app.js from the live API.

  The markup here is only what a visitor sees before the first answer arrives,
  and what somebody with JavaScript turned off is left with — which is why it
  is a readable sentence and a link, not a spinner.
-->
<div id="root">
  <main class="wrap" style="padding-block:4rem">
    <p class="muted" id="boot">Loading open positions&hellip;</p>
    <noscript>
      <p>This page needs JavaScript to list the open positions.</p>
      <p><a id="fallback" href="#">See the positions on our careers page</a></p>
    </noscript>
  </main>
</div>
<!--
  A copy of config.json, inlined.

  config.json is still the file to edit: the script prefers it and only falls
  back to this when it cannot be read. That happens whenever somebody opens
  index.html straight from a folder — a page on file:// may not fetch a
  sibling file, so the bundle greeted them with "config.json could not be
  read" instead of the positions. Double-clicking index.html is the first
  thing anybody does with a downloaded site, so it has to work.

  If you edit config.json and host the folder, this copy is ignored. If you
  are opening the file directly, edit this block too.
-->
<script type="application/json" id="config">
${jsonFor(config)}
</script>
<script src="app.js"></script>
</body>
</html>
`;
};

const readme = (site, company, publicUrl) => `Careers site for ${company}
${"=".repeat(`Careers site for ${company}`.length)}

WHAT THIS IS
  A standalone copy of your careers page. Four files, no build step and no
  framework. Put them on any web host — or just open index.html to look at it.

    index.html    the page
    style.css     the styling, including your colours
    app.js        fetches your live positions and renders them
    config.json   where it fetches them from, and your site's address

HOW IT STAYS UP TO DATE
  The positions are NOT baked into these files. Every visit asks your BM
  deployment for the current ones, so publishing a position shows up here
  straight away and you never need to download this again.

  That also means the bundle only works while it can reach your deployment.

THE ONE THING TO CHECK
  Open config.json and look at "apiBase". It is currently:

      ${publicUrl}

  If that address is only reachable inside your office or on your own machine,
  visitors on the internet will see "no open positions" and nothing else. Put
  the address your visitors can reach there instead, and nothing else changes.

PUTTING IT SOMEWHERE
  Any static host will do: a folder on your own web server, S3, Netlify,
  GitHub Pages, your CMS's file area. There is nothing to install and nothing
  to run.

CHANGING HOW IT LOOKS
  Colours, logo, headline and the rest come from your BM careers settings and
  are already in these files — change them in BM and export again.

  style.css is plain CSS with no build step, so you can also edit it directly.
  The colours are the custom properties at the top; everything else reads from
  them.

ABOUT APPLICATIONS
  The form posts straight into your BM pipeline, so an application from this
  page lands on your hiring board exactly like one from the BM-hosted page.
  A candidate gets a reference link they can use to check their own status.

  No file here contains a password, a key or a token. They are all public
  endpoints, which is why this bundle is safe to email or to put in a
  repository.

Your BM-hosted page stays where it is, at:
  ${publicUrl}/${site.slug}
`;

/**
 * The client.
 *
 * Written against the shapes `hrPublicRoute` answers with under
 * `?format=json`, and against the same class names `careersTemplate` uses —
 * `site-header`, `hero`, `jobs`, `job`, `apply-card`, `detail`, `prose`.
 * That is not tidiness: `style.css` in the bundle IS the server's stylesheet,
 * so markup that invents its own class names comes out unstyled.
 *
 * Three rules it keeps throughout:
 *
 *  - **`textContent`, never `innerHTML`, for anything from the API.** The
 *    server escapes what it renders itself; a bundle running on the company's
 *    own domain is a different trust boundary, and one `innerHTML` here would
 *    make every field a candidate submits into a script on their site.
 *  - **One state at a time**: loading, a failure that says what to check, or
 *    the content. A page stuck on a spinner tells nobody anything.
 *  - **No dependency, and not minified.** This is a file a company's web
 *    person opens.
 *
 * The label maps are passed in from `careersPage` rather than copied, so a
 * wording change there cannot leave the exported site saying `fixedTerm`.
 */
const appJs = (labels) => `(function () {
  "use strict";

  var config = null;
  var LABELS = ${JSON.stringify(labels)};

  // ── Small DOM helpers ─────────────────────────────────────────────────────
  //
  // \`text\` always goes through textContent. The server-rendered page escapes
  // what it writes; this bundle runs on the company's own domain, which is a
  // different trust boundary, and one innerHTML here would turn every field a
  // stranger submits into a script on their site.

  var el = function (tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null && text !== "") {
      node.textContent = String(text);
    }
    return node;
  };

  var add = function (parent, child) { parent.appendChild(child); return child; };

  var clear = function (node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  };

  var root = function () { return document.getElementById("root"); };

  // ── The API ───────────────────────────────────────────────────────────────

  var api = function (path) {
    return config.apiBase.replace(/\\/+$/, "") + "/" + encodeURIComponent(config.slug) + path;
  };

  var get = function (path) {
    var url = api(path) + (path.indexOf("?") === -1 ? "?" : "&") + "format=json";
    return fetch(url, { headers: { Accept: "application/json" } })
      .then(function (response) {
        if (!response.ok) throw new Error("The server answered " + response.status + ".");
        return response.json();
      })
      .then(function (body) {
        if (!body || body.success === false) {
          throw new Error((body && body.message) || "The server refused the request.");
        }
        return body.data;
      });
  };

  var assetUrl = function (fileId) {
    return api("/asset/" + encodeURIComponent(fileId));
  };

  // ── Pieces shared by every page ───────────────────────────────────────────

  var monogram = function (name) {
    var parts = String(name || "").trim().split(/\\s+/).filter(Boolean);
    if (!parts.length) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
  };

  var chip = function (text, isBrand) {
    if (!text) return null;
    return el("span", isBrand ? "chip brand-chip" : "chip", text);
  };

  var chips = function (parent, list) {
    list.forEach(function (node) { if (node) parent.appendChild(node); });
    return parent;
  };

  /** The chips under a posting's title: only the facts that are set. */
  var postingChips = function (posting, brandFirst) {
    var place = [posting.city, posting.country].filter(Boolean).join(", ") || posting.location;

    var years = "";
    if (posting.experienceYearsMin > 0) {
      years = posting.experienceYearsMax > 0
        ? posting.experienceYearsMin + "\\u2013" + posting.experienceYearsMax + " years"
        : posting.experienceYearsMin + "+ years";
    }

    var pay = "";
    if (posting.salary && posting.salary.min) {
      pay = posting.salary.min +
        (posting.salary.max && posting.salary.max !== posting.salary.min
          ? " \\u2013 " + posting.salary.max : "") +
        (posting.salary.currency ? " " + posting.salary.currency : "") +
        (posting.salary.period ? " / " + posting.salary.period : "");
    }

    return [
      chip(LABELS.kind[posting.employmentKind] || "", brandFirst),
      chip(LABELS.mode[posting.workMode] || ""),
      chip(posting.departmentName),
      chip(place),
      chip(years),
      chip(LABELS.education[posting.educationLevel] || ""),
      chip(pay)
    ];
  };

  var header = function (site) {
    var bar = el("header", "site-header");
    var wrap = add(bar, el("div", "wrap"));
    var brand = add(wrap, el("a", "brand"));
    brand.href = "#/";

    if (site.branding && site.branding.logoFileId) {
      var img = el("img");
      img.src = assetUrl(site.branding.logoFileId);
      img.alt = site.company.name;
      add(brand, img);
    } else {
      var mark = el("span", "monogram", monogram(site.company.name));
      mark.setAttribute("aria-hidden", "true");
      add(brand, mark);
    }

    add(brand, el("span", null, site.company.name));
    add(wrap, el("span", "header-link", "Careers"));
    return bar;
  };

  var footer = function (site) {
    var bar = el("footer", "site-footer");
    var wrap = add(bar, el("div", "wrap"));
    var contact = site.contact || {};

    var line = add(wrap, el("span", null, "\\u00a9 " + new Date().getFullYear() + " " + site.company.name));
    if (contact.email) {
      add(line, document.createTextNode(" \\u00b7 "));
      var mail = add(line, el("a", null, contact.email));
      mail.href = "mailto:" + contact.email;
    }
    if (contact.phone) add(line, document.createTextNode(" \\u00b7 " + contact.phone));

    if ((contact.socials || []).length) {
      var socials = add(wrap, el("span", "socials"));
      contact.socials.forEach(function (social) {
        var link = add(socials, el("a", null, social.platform));
        link.href = social.url;
        link.rel = "noopener noreferrer nofollow";
        link.target = "_blank";
      });
    }
    return bar;
  };

  /** Plain text with blank lines in it, as paragraphs. */
  var paragraphs = function (parent, text) {
    String(text || "").split(/\\n{2,}/).forEach(function (para) {
      if (para.trim()) add(parent, el("p", null, para.trim()));
    });
    return parent;
  };

  var page = function (site) {
    var node = clear(root());
    add(node, header(site));
    return node;
  };

  var hero = function (parent, site, coverFileId) {
    var box = add(parent, el("div", coverFileId ? "hero hero-cover" : "hero"));
    if (coverFileId) {
      box.style.backgroundImage = "url('" + assetUrl(coverFileId) + "')";
    }
    return add(box, el("div", "wrap"));
  };

  // ── The job board ─────────────────────────────────────────────────────────

  var renderBoard = function (data) {
    var site = data.site;
    var postings = data.postings || [];
    document.title = (site.seo && site.seo.metaTitle) || ("Careers at " + site.company.name);

    var node = page(site);
    var top = hero(node, site, site.branding && site.branding.coverFileId);
    add(top, el("h1", null, (site.content && site.content.headline) || ""));
    if (site.content && site.content.tagline) {
      add(top, el("p", "tagline", site.content.tagline));
    }
    chips(add(top, el("div", "hero-meta")), [
      chip(postings.length + " open " + (postings.length === 1 ? "position" : "positions")),
      chip(site.contact && site.contact.address)
    ]);

    var main = add(node, el("main"));
    var wrap = add(main, el("div", "wrap"));

    var openings = add(wrap, el("section"));
    add(openings, el("h2", null, "Open positions"));

    if (!postings.length) {
      add(openings, el("div", "empty",
        (site.content && site.content.noOpeningsMessage) ||
        "There are no open positions right now."));
    } else {
      var list = add(openings, el("div", "jobs"));
      postings.forEach(function (posting) {
        var card = add(list, el("a", "job"));
        card.href = "#/" + encodeURIComponent(posting.slug);
        add(card, el("h3", null, posting.title));
        if (posting.summary) add(card, el("p", null, posting.summary));
        chips(add(card, el("div", "chips")), postingChips(posting, true));
      });
    }

    if (site.content && site.content.about) {
      var about = add(wrap, el("section"));
      add(about, el("h2", null, "About " + site.company.name));
      paragraphs(add(about, el("div", "lede")), site.content.about);
    }

    if (site.content && (site.content.perks || []).length) {
      var offer = add(wrap, el("section"));
      add(offer, el("h2", null, "What we offer"));
      var perks = add(offer, el("ul", "perks"));
      site.content.perks.forEach(function (perk) { add(perks, el("li", null, perk)); });
    }

    add(node, footer(site));
  };

  // ── One position ──────────────────────────────────────────────────────────

  var bullets = function (parent, heading, items) {
    if (!items || !items.length) return;
    add(parent, el("h3", null, heading));
    var list = add(parent, el("ul"));
    items.forEach(function (item) { add(list, el("li", null, item)); });
  };

  var field = function (form, name, label, required, kind, options, help) {
    var box = add(form, el("div", "field"));
    var id = "f_" + name.replace(/[^a-zA-Z0-9_-]/g, "_");

    var labelNode = add(box, el("label", null, label));
    labelNode.htmlFor = id;
    if (required) add(labelNode, el("span", "req", "*"));

    var input;
    if (kind === "longText") {
      input = el("textarea");
    } else if (kind === "select" || kind === "boolean") {
      input = el("select");
      add(input, el("option"));
      var list = kind === "boolean" ? ["Yes", "No"] : (options || []);
      list.forEach(function (option) {
        var node = add(input, el("option", null, option));
        node.value = kind === "boolean" ? (option === "Yes" ? "true" : "false") : option;
      });
    } else {
      input = el("input");
      input.type = kind === "number" ? "number"
        : kind === "date" ? "date"
        : kind === "url" ? "url"
        : kind === "email" ? "email"
        : kind === "file" ? "file"
        : kind === "tel" ? "tel" : "text";
      if (kind === "number") { input.min = "0"; input.step = "any"; }
      if (kind === "file") input.accept = ".pdf,.doc,.docx,application/pdf";
      if (name === "fullName") input.autocomplete = "name";
      if (name === "email") input.autocomplete = "email";
      if (name === "phone") input.autocomplete = "tel";
    }

    input.id = id;
    input.name = name;
    if (required) input.required = true;
    add(box, input);
    if (help) add(box, el("span", "help", help));
    return box;
  };

  var applyCard = function (site, posting) {
    var card = el("aside", "apply-card");
    var form_ = site.form || {};

    add(card, el("h2", null, "Apply"));
    add(card, el("p", "hint", "Takes a couple of minutes."));

    var result = add(card, el("div"));
    result.id = "result";
    result.setAttribute("role", "status");
    result.setAttribute("aria-live", "polite");

    var form = add(card, el("form"));

    field(form, "fullName", "Full name", true, "text");
    field(form, "email", "Email", true, "email");
    field(form, "phone", "Phone", !!form_.requirePhone, "tel");
    field(form, "linkedIn", form_.requireLinkedIn ? "LinkedIn" : "LinkedIn or portfolio",
      !!form_.requireLinkedIn, "url");
    if (form_.requireCv) {
      field(form, "cv", "CV", true, "file", null, "PDF or Word, up to 10 MB.");
    }
    field(form, "coverLetter",
      form_.requireCoverLetter ? "Cover letter" : "Anything else we should know?",
      !!form_.requireCoverLetter, "longText");
    if (form_.askExpectedSalary) field(form, "expectedSalary", "Expected salary", false, "number");
    if (form_.askAvailability) field(form, "availableFrom", "Available from", false, "date");

    (posting.formFields || []).forEach(function (extra) {
      field(form, "answers[" + extra.key + "]", extra.label, extra.isRequired,
        extra.kind, extra.options, extra.helpText);
    });

    var submit = add(form, el("button", "btn", "Send application"));
    submit.type = "submit";

    if (form_.consentText) add(form, el("p", "consent", form_.consentText));

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      submit.disabled = true;
      clear(result).appendChild(el("div", "notice", "Sending\\u2026"));

      fetch(api("/" + encodeURIComponent(posting.slug) + "/apply"), {
        method: "POST",
        headers: { Accept: "application/json" },
        body: new FormData(form)
      }).then(function (response) {
        return response.json().then(function (body) { return { ok: response.ok, body: body }; });
      }).then(function (answer) {
        if (!answer.ok || answer.body.success === false) {
          throw new Error((answer.body && answer.body.message) ||
            "Something went wrong. Please try again.");
        }
        renderSubmitted(site, posting, answer.body);
      }).catch(function (error) {
        submit.disabled = false;
        // The server's own wording: it is the only text that says WHICH field
        // was wrong. textContent is what keeps it inert.
        clear(result).appendChild(el("div", "notice bad", error.message));
      });
    });

    return card;
  };

  var renderPosting = function (data) {
    var site = data.site;
    var posting = data.posting;
    document.title = posting.title + " \\u00b7 " + site.company.name;

    var node = page(site);
    var top = hero(node, site, null);
    var back = add(top, el("a", "back", "\\u2190 All positions"));
    back.href = "#/";
    add(top, el("h1", null, posting.title));
    if (posting.summary) add(top, el("p", "tagline", posting.summary));
    chips(add(top, el("div", "hero-meta")), postingChips(posting, true));

    var main = add(node, el("main"));
    var wrap = add(main, el("div", "wrap detail"));

    var article = add(wrap, el("article", "prose"));
    paragraphs(article, posting.description);
    bullets(article, "Responsibilities", posting.responsibilities);
    bullets(article, "Requirements", posting.requirements);
    bullets(article, "Nice to have", posting.niceToHave);
    bullets(article, "Benefits", posting.benefits);

    add(wrap, applyCard(site, posting));
    add(node, footer(site));
  };

  // ── After applying ────────────────────────────────────────────────────────

  var renderSubmitted = function (site, posting, body) {
    document.title = "Application received \\u00b7 " + site.company.name;

    var node = page(site);
    var main = add(node, el("main"));
    var card = add(add(main, el("div", "wrap")), el("div", "status-card"));

    add(card, el("h2", null, "Application received"));
    add(card, el("p", "hint", body.message ||
      "Thank you. We have your application and will be in touch."));

    if (body.data && body.data.reference) {
      var para = add(card, el("p"));
      var link = add(para, el("a", null, "Check on your application"));
      link.href = "#/application/" + encodeURIComponent(body.data.reference);
      add(card, el("p", "hint", "Keep that link \\u2014 it is the only way back to this."));
    }

    var back = add(add(card, el("p")), el("a", null, "Back to all positions"));
    back.href = "#/";

    add(node, footer(site));
  };

  var renderStatus = function (site, status) {
    document.title = "Your application \\u00b7 " + site.company.name;

    var node = page(site);
    var main = add(node, el("main"));
    var card = add(add(main, el("div", "wrap")), el("div", "status-card"));
    add(card, el("h2", null, "Your application"));

    var list = add(card, el("dl"));
    var row = function (term, value) {
      if (!value) return;
      var pair = add(list, el("div"));
      add(pair, el("dt", null, term));
      add(pair, el("dd", null, value));
    };
    row("Position", status.postingTitle);
    row("Name", status.candidateName);
    row("Applied", status.appliedAt ? String(status.appliedAt).slice(0, 10) : "");
    row("Stage", status.stage);

    var back = add(add(card, el("p")), el("a", null, "Back to all positions"));
    back.href = "#/";

    add(node, footer(site));
  };

  // ── When the API cannot be reached ────────────────────────────────────────

  var fail = function (error) {
    // Rather than an empty page, which is indistinguishable from "we are not
    // hiring" and is exactly what the one misconfiguration of this bundle
    // looks like.
    var node = clear(root());
    var main = add(node, el("main"));
    var card = add(add(main, el("div", "wrap")), el("div", "status-card"));

    add(card, el("h2", null, "The positions could not be loaded"));
    add(card, el("p", null, "This page asks " + config.apiBase +
      " for the current openings and did not get an answer."));
    add(card, el("p", "hint",
      "If you host this page: open config.json and check \\"apiBase\\". It has to be an " +
      "address your visitors can reach, not one that only works inside your own network."));
    add(card, el("p", "hint", String(error && error.message ? error.message : error)));
  };

  // ── Routing ───────────────────────────────────────────────────────────────

  var route = function () {
    var hash = (window.location.hash || "#/").replace(/^#\\/?/, "");

    if (hash.indexOf("application/") === 0) {
      var token = decodeURIComponent(hash.slice("application/".length));
      Promise.all([get(""), get("/application/" + encodeURIComponent(token))])
        .then(function (both) { renderStatus(both[0].site, both[1]); })
        .catch(fail);
      return;
    }

    if (hash === "") {
      get("").then(renderBoard).catch(fail);
      return;
    }

    get("/" + encodeURIComponent(decodeURIComponent(hash)))
      .then(renderPosting)
      .catch(fail);
  };

  window.addEventListener("hashchange", function () {
    window.scrollTo(0, 0);
    route();
  });

  // config.json first, so that changing where this points stays a matter of
  // editing a config file rather than editing a script. The copy inlined in
  // index.html is the fallback, and it is what makes the bundle work when
  // somebody opens index.html from a folder: a page on file:// may not fetch
  // a sibling file, and before this that failure was the whole page.
  function start(loaded) {
    if (loaded) config = loaded;
    var fallback = document.getElementById("fallback");
    if (fallback && config.publicUrl) {
      fallback.href = config.publicUrl + "/" + config.slug;
    }
    route();
  }

  function inlineConfig() {
    var tag = document.getElementById("config");
    if (!tag) return null;
    try {
      return JSON.parse(tag.textContent);
    } catch (error) {
      return null;
    }
  }

  fetch("config.json")
    .then(function (response) {
      if (!response.ok) throw new Error("config.json: " + response.status);
      return response.json();
    })
    .then(start)
    .catch(function () {
      var inlined = inlineConfig();
      if (inlined) {
        start(inlined);
        return;
      }

      var boot = document.getElementById("boot");
      if (boot) {
        boot.textContent =
          "This page could not read its settings. Open config.json and check that " +
          "it is valid JSON.";
      }
    });
})();
`;


/**
 * The stylesheet, with the company's colours in front of it.
 *
 * `stylesheet()` is the same text the served page uses and takes no arguments
 * — the brand values are custom properties the page sets in a `:root` block
 * above it. A standalone file has no such block, so it is written here. A
 * company that edits these four values gets a differently-branded site without
 * touching anything else, which is what the README promises.
 */
const styleCss = (site) => `:root {
  --brand: ${site.branding.primaryColor || "#2563eb"};
  --brand-dark: ${site.branding.accentColor || "#1d4ed8"};${
  site.branding.font ? `\n  --brand-font: ${site.branding.font}, system-ui, sans-serif;` : ""
}
}
${stylesheet()}`;

/**
 * Builds the bundle for a company's careers site.
 *
 * `origin` is where this deployment is reachable, as the caller sees it. It
 * goes into `config.json` as a starting point and is the one value a company
 * may have to correct, which `README.txt` says plainly.
 */
const exportSite = async (companyId, { origin = "" } = {}) => {
  const site = await careersService.ensureSite(companyId);
  const resolved = await careersService.resolve(site);

  const base = String(origin || "").replace(/\/+$/, "");
  const apiBase = `${base}/api/v1/public/careers`;
  const publicUrl = `${base}/careers`;
  const company = (resolved.company && resolved.company.name) || "Careers";

  const config = {
    // Where the live positions come from. The one value a company may need to
    // change, and the only reason this file exists separately.
    apiBase,
    slug: site.slug,
    publicUrl,
    company,
    exportedAt: new Date().toISOString(),
  };

  const zip = new AdmZip();
  zip.addFile(
    "index.html",
    Buffer.from(indexHtml(resolved, company, config), "utf8")
  );
  zip.addFile("style.css", Buffer.from(styleCss(resolved), "utf8"));
  zip.addFile("app.js", Buffer.from(appJs(LABELS), "utf8"));
  zip.addFile("config.json", Buffer.from(jsonFor(config), "utf8"));
  zip.addFile("README.txt", Buffer.from(readme(resolved, company, publicUrl), "utf8"));

  return {
    filename: `careers-${site.slug}.zip`,
    buffer: zip.toBuffer(),
  };
};

module.exports = { exportSite };
