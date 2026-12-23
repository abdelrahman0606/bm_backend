const mongoose = require("mongoose");

const CareersSite = require("../models/careersSiteModel");
const Posting = require("../models/jobPostingModel");
const Company = require("../../companies/companyModel");
const ApiError = require("../../../utils/apiError");
const { today } = require("./hrDates");
const { uniqueSlug, toSlug } = require("./hrSlug");
const { CAREERS_THEMES } = require("../hrConstants");

/**
 * The company's public careers site.
 *
 * Two jobs: hold the customization, and assemble what the public page renders.
 *
 * The customization is an **override layer**. Every field is optional and the
 * defaults come from the `Company` document the project already has — its
 * title and its logo. A company that never opens the customization screen
 * still gets a correct, presentable site, which is what the brief asked for.
 * `resolve()` below is where that falling-back happens, once, so the served
 * page and the exported template cannot disagree about what the default is.
 *
 * The public reads are deliberately narrow. `publicBoard` and `publicPosting`
 * return only what a stranger may see — no counts, no recruiter, no salary
 * unless the company published it — because the alternative is one forgotten
 * field on a page anybody can fetch.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _requiredId = (value, field) => {
  const id = _objectId(value);
  if (!id) throw new ApiError(`${field} is not a valid id`, 400);
  return id;
};

/**
 * A colour the template may paste into a stylesheet.
 *
 * Only `#rgb` and `#rrggbb` get through. Anything else becomes "" and the
 * template uses its own default — because this value ends up inside a CSS
 * custom property on a page strangers load, and a field that accepted
 * `red;}body{background:url(...` would be a styling hole with a colour
 * picker in front of it.
 */
const _colour = (value) => {
  const raw = _trimmed(value);
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw) ? raw.toLowerCase() : "";
};

/**
 * A link the template may put in an `href`.
 *
 * `http` and `https` only. `javascript:`, `data:` and protocol-relative URLs
 * are dropped — a company's own staff edit these fields, but a stored
 * `javascript:` link is still a script on a public page, and the person who
 * pasted it may not have written it.
 */
const _url = (value) => {
  const raw = _trimmed(value);
  if (raw === "") return "";
  try {
    const parsed = new URL(raw);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : "";
  } catch {
    return "";
  }
};

const _lines = (value, max = 24) =>
  (Array.isArray(value) ? value : [])
    .map((line) => _trimmed(line))
    .filter((line) => line !== "")
    .slice(0, max);

/**
 * The company's site record, created on first use.
 *
 * Creating it lazily rather than when a company is created means no migration
 * and no empty rows for the companies that will never hire. The slug is
 * derived from the company's title **once**, here, and stored.
 */
const ensureSite = async (companyId, userId = null) => {
  const company = _requiredId(companyId, "companyId");

  const existing = await CareersSite.findOne({ companyId: company });
  if (existing) return existing;

  const record = await Company.findById(company).select("title");
  if (!record) throw new ApiError("Company not found", 404);

  const slug = await uniqueSlug(
    record.title,
    async (candidate) => Boolean(await CareersSite.exists({ slug: candidate })),
    { fallback: "company" }
  );

  try {
    return await CareersSite.create({
      companyId: company,
      slug,
      createdBy: userId ? String(userId) : null,
      updatedBy: userId ? String(userId) : null,
    });
  } catch (error) {
    // Two clients opening the screen at once: whoever lost the race reads what
    // the winner wrote rather than failing.
    if (error?.code === 11000) {
      const found = await CareersSite.findOne({ companyId: company });
      if (found) return found;
    }
    throw error;
  }
};

/** Updates the customization. Every field is optional; none of it is required. */
const updateSite = async (companyId, payload = {}, userId) => {
  const site = await ensureSite(companyId, userId);
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);

  if (has(payload, "isEnabled")) site.isEnabled = Boolean(payload.isEnabled);

  // The address only changes when somebody names one. Never as a side effect
  // of renaming the company, which would break printed links.
  const wantedSlug = _trimmed(payload.slug);
  if (wantedSlug && toSlug(wantedSlug) !== site.slug) {
    site.slug = await uniqueSlug(
      wantedSlug,
      async (candidate) =>
        Boolean(await CareersSite.exists({ slug: candidate, _id: { $ne: site._id } })),
      { fallback: "company" }
    );
  }

  if (payload.branding) {
    const branding = payload.branding;
    if (has(branding, "displayName")) site.branding.displayName = _trimmed(branding.displayName).slice(0, 120);
    if (has(branding, "logoFileId")) site.branding.logoFileId = _trimmed(branding.logoFileId) || null;
    if (has(branding, "faviconFileId")) site.branding.faviconFileId = _trimmed(branding.faviconFileId) || null;
    if (has(branding, "coverFileId")) site.branding.coverFileId = _trimmed(branding.coverFileId) || null;
    if (has(branding, "primaryColor")) site.branding.primaryColor = _colour(branding.primaryColor);
    if (has(branding, "accentColor")) site.branding.accentColor = _colour(branding.accentColor);
    if (has(branding, "font")) site.branding.font = _trimmed(branding.font);
    if (has(branding, "theme")) {
      const theme = _trimmed(branding.theme);
      site.branding.theme = CAREERS_THEMES.includes(theme) ? theme : "auto";
    }
  }

  if (payload.content) {
    const content = payload.content;
    for (const field of ["headline", "tagline", "about", "noOpeningsMessage"]) {
      if (has(content, field)) site.content[field] = _trimmed(content[field]);
    }
    if (has(content, "perks")) site.content.perks = _lines(content.perks);
    if (has(content, "galleryFileIds")) site.content.galleryFileIds = _lines(content.galleryFileIds, 12);
    if (has(content, "videoUrl")) site.content.videoUrl = _url(content.videoUrl);
  }

  if (payload.contact) {
    const contact = payload.contact;
    for (const field of ["email", "phone", "address"]) {
      if (has(contact, field)) site.contact[field] = _trimmed(contact[field]);
    }
    if (has(contact, "website")) site.contact.website = _url(contact.website);
    if (has(contact, "socials")) {
      site.contact.socials = (Array.isArray(contact.socials) ? contact.socials : [])
        .map((social) => ({
          platform: _trimmed(social?.platform),
          url: _url(social?.url),
        }))
        .filter((social) => social.platform !== "" && social.url !== "")
        .slice(0, 8);
    }
  }

  if (payload.seo) {
    const seo = payload.seo;
    for (const field of ["metaTitle", "metaDescription"]) {
      if (has(seo, field)) site.seo[field] = _trimmed(seo[field]);
    }
    if (has(seo, "ogImageFileId")) site.seo.ogImageFileId = _trimmed(seo.ogImageFileId) || null;
    if (has(seo, "allowIndexing")) site.seo.allowIndexing = Boolean(seo.allowIndexing);
  }

  if (payload.form) {
    const form = payload.form;
    for (const flag of [
      "requireCv",
      "requirePhone",
      "requireLinkedIn",
      "requireCoverLetter",
      "askExpectedSalary",
      "askAvailability",
    ]) {
      if (has(form, flag)) site.form[flag] = Boolean(form[flag]);
    }
    for (const field of ["consentText", "thankYouMessage"]) {
      if (has(form, field)) site.form[field] = _trimmed(form[field]);
    }
  }

  site.updatedBy = userId ? String(userId) : null;
  await site.save();
  return site;
};

/**
 * The site plus the company defaults filled in: what a template renders from.
 *
 * The single place the falling-back happens, so the served page and the
 * exported static template cannot disagree about what a company that
 * customized nothing looks like.
 */
const resolve = async (site) => {
  const company = await Company.findById(site.companyId).select("title description logo");

  // The override first, then the company's own title. "Careers" only when a
  // company somehow has no title at all, so the page still has a heading.
  const companyName =
    _trimmed(site.branding.displayName) || _trimmed(company?.title) || "Careers";
  const logoFileId =
    site.branding.logoFileId ||
    // `Company.logo` is the project's file object, not a bare id.
    (company?.logo && (company.logo.id || company.logo.fileId)) ||
    null;

  return {
    slug: site.slug,
    isEnabled: Boolean(site.isEnabled),
    company: {
      id: String(site.companyId),
      name: companyName,
      description: _trimmed(company?.description),
    },
    branding: {
      displayName: companyName,
      logoFileId,
      faviconFileId: site.branding.faviconFileId || logoFileId,
      coverFileId: site.branding.coverFileId || null,
      primaryColor: site.branding.primaryColor || "#2563eb",
      accentColor: site.branding.accentColor || "#0f172a",
      theme: site.branding.theme || "auto",
      font: site.branding.font || "",
    },
    content: {
      headline: site.content.headline || `Join ${companyName}`,
      tagline:
        site.content.tagline ||
        "Open positions, and what it is like to work here.",
      about: site.content.about || _trimmed(company?.description),
      perks: site.content.perks || [],
      galleryFileIds: site.content.galleryFileIds || [],
      videoUrl: site.content.videoUrl || "",
      noOpeningsMessage:
        site.content.noOpeningsMessage ||
        "There are no open positions right now. Check back soon.",
    },
    contact: {
      email: site.contact.email || "",
      phone: site.contact.phone || "",
      address: site.contact.address || "",
      website: site.contact.website || "",
      socials: site.contact.socials || [],
    },
    seo: {
      metaTitle: site.seo.metaTitle || `Careers at ${companyName}`,
      metaDescription:
        site.seo.metaDescription ||
        _trimmed(company?.description) ||
        `Open positions at ${companyName}.`,
      ogImageFileId: site.seo.ogImageFileId || site.branding.coverFileId || null,
      allowIndexing: site.seo.allowIndexing !== false,
    },
    form: {
      requireCv: site.form.requireCv !== false,
      requirePhone: site.form.requirePhone !== false,
      requireLinkedIn: Boolean(site.form.requireLinkedIn),
      requireCoverLetter: Boolean(site.form.requireCoverLetter),
      askExpectedSalary: site.form.askExpectedSalary !== false,
      askAvailability: site.form.askAvailability !== false,
      consentText: site.form.consentText || "",
      thankYouMessage:
        site.form.thankYouMessage ||
        "Thank you — your application has been received.",
    },
  };
};

/** The company's own view of its site, for the customization screen. */
const getSite = async (companyId, userId = null) => {
  const site = await ensureSite(companyId, userId);
  return { site, resolved: await resolve(site) };
};

/**
 * Resolves a public slug to an enabled site, or 404.
 *
 * A disabled site answers exactly like one that does not exist. Anything else
 * confirms which companies are on this deployment, which is not a stranger's
 * business.
 */
const siteBySlug = async (slug) => {
  const raw = toSlug(slug);
  if (raw === "") throw new ApiError("Not found", 404);

  const site = await CareersSite.findOne({ slug: raw, isEnabled: true });
  if (!site) throw new ApiError("Not found", 404);
  return site;
};

/** The fields of a posting a stranger may read. Salary only if published. */
const _publicPosting = (posting) => ({
  slug: posting.slug,
  title: posting.title,
  summary: posting.summary,
  description: posting.description,
  responsibilities: posting.responsibilities || [],
  requirements: posting.requirements || [],
  niceToHave: posting.niceToHave || [],
  benefits: posting.benefits || [],
  departmentName: posting.departmentName || "",
  employmentKind: posting.employmentKind,
  workMode: posting.workMode,
  location: posting.location,
  country: posting.country,
  city: posting.city,
  experienceYearsMin: posting.experienceYearsMin,
  experienceYearsMax: posting.experienceYearsMax,
  educationLevel: posting.educationLevel,
  publishedAt: posting.publishedAt,
  closesAt: posting.closesAt,
  salary: posting.salaryIsPublic
    ? {
        min: posting.salaryRangeMin ? String(posting.salaryRangeMin) : null,
        max: posting.salaryRangeMax ? String(posting.salaryRangeMax) : null,
        currency: posting.salaryCurrency,
        period: posting.salaryPeriod,
      }
    : null,
  formFields: (posting.applicationFormFields || []).map((field) => ({
    key: field.key,
    label: field.label,
    kind: field.kind,
    isRequired: field.isRequired,
    options: field.options || [],
    helpText: field.helpText,
  })),
  // Never: openings, filledCount, applicationCount, viewCount, recruiterUserId,
  // hiringManagerUserId, or the unpublished salary range.
});

/** The public job board for a slug. */
const publicBoard = async (slug) => {
  const site = await siteBySlug(slug);
  const resolved = await resolve(site);

  const postings = await Posting.find({
    companyId: site.companyId,
    status: "published",
    isPublic: true,
  }).sort({ publishedAt: -1 });

  const now = today();
  const open = postings.filter((posting) => posting.isOpenOn(now));

  return { site: resolved, postings: open.map(_publicPosting) };
};

/** One public posting, or 404 if it is not open. */
const publicPosting = async (slug, postingSlug) => {
  const site = await siteBySlug(slug);
  const resolved = await resolve(site);

  const posting = await Posting.findOne({
    companyId: site.companyId,
    slug: toSlug(postingSlug),
    status: "published",
    isPublic: true,
  });

  // 404, not 403: a 403 would confirm that an unannounced position exists,
  // which is the one thing guessing a URL is good for.
  if (!posting || !posting.isOpenOn(today())) throw new ApiError("Not found", 404);

  return { site: resolved, posting: _publicPosting(posting), postingDocument: posting };
};

/** Counts a view. `$inc` so two visitors at once do not lose one. */
const countView = async (site, posting = null) => {
  await CareersSite.updateOne({ _id: site._id }, { $inc: { viewCount: 1 } }).catch(() => null);
  if (posting) {
    await Posting.updateOne({ _id: posting._id }, { $inc: { viewCount: 1 } }).catch(() => null);
  }
};

module.exports = {
  ensureSite,
  updateSite,
  getSite,
  resolve,
  siteBySlug,
  publicBoard,
  publicPosting,
  countView,
};
