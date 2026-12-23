/**
 * Escaping, for a page strangers read and strangers wrote into.
 *
 * Everything on the careers site comes from one of two places, and neither is
 * trustworthy by default: the company's own customization fields, and the
 * postings. Both are edited through an authenticated screen, which is not the
 * same as being safe — somebody pastes a job description from a document and
 * the markup comes with it.
 *
 * So the template has **no raw-HTML path at all**. There is no `aboutHtml`,
 * no "allow basic formatting", no exception for a field an administrator
 * typed. Every value goes through one of these three functions, each matching
 * the context it lands in, because escaping for HTML text and escaping for a
 * URL are different jobs and using the wrong one is the usual way this fails.
 */

/** For element text and attribute values. */
const escapeHtml = (value) =>
  String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * For an `href` or `src`.
 *
 * Returns "" for anything that is not http(s) or a site-relative path, so a
 * stored `javascript:alert(1)` renders as a link to nowhere instead of a
 * script. Relative paths are allowed because the template's own asset links
 * are relative.
 */
const escapeUrl = (value) => {
  const raw = String(value === null || value === undefined ? "" : value).trim();
  if (raw === "") return "";
  if (/^[./]/.test(raw) && !raw.startsWith("//")) return escapeHtml(raw);
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol)) return "";
    return escapeHtml(parsed.toString());
  } catch {
    return "";
  }
};

/**
 * Plain text as paragraphs.
 *
 * The compromise that lets a job description keep its shape without a markup
 * field existing: the text is escaped **first**, then blank lines become
 * paragraph breaks and single newlines become `<br>`. Nothing the author typed
 * can produce a tag, because by the time this function inserts one there are
 * no `<` characters left to confuse it.
 */
const escapeParagraphs = (value) => {
  const text = String(value === null || value === undefined ? "" : value).trim();
  if (text === "") return "";
  return text
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
};

module.exports = { escapeHtml, escapeUrl, escapeParagraphs };
