/**
 * The registration link an invitation code goes out as.
 *
 * Built here as well as in the app, and deliberately: the agent's answer is
 * written on the server, so "here is the code and the link" has to be able to
 * say the link. A client that assembled it from the code would work for the
 * app and for nothing else — not the reply text, not an email, not a message
 * somebody forwards.
 *
 * The shape matches the app's `lib/core/routes/invitation_link.dart`, which
 * is what reads these links back:
 *
 *   https://bm.com/register?code=FA40C92D
 *
 * The host is configuration rather than a constant, because the same code has
 * to produce a link that works on whichever host the app is actually served
 * from. `INVITATION_LINK_BASE_URL` sets it; the default is the host the app
 * ships with, so an install that never sets it keeps working.
 */

const DEFAULT_BASE_URL = "https://bm.com/register";

/** The query parameter the app reads the code from. */
const CODE_PARAMETER = "code";

/** The base the links are built on, trailing slash and all trimmed off. */
const linkBaseUrl = () => {
  const raw = process.env.INVITATION_LINK_BASE_URL;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return DEFAULT_BASE_URL;
  return value.replace(/\/+$/, "");
};

/**
 * The shareable link for `code`, or null when there is no code.
 *
 * Null rather than a link to the bare registration screen: a link with no
 * code in it is not an invitation, and sending one as though it were is worse
 * than sending nothing.
 */
const invitationLinkFor = (code) => {
  const value = String(code ?? "").trim();
  if (!value) return null;
  return `${linkBaseUrl()}?${CODE_PARAMETER}=${encodeURIComponent(value)}`;
};

module.exports = {
  DEFAULT_BASE_URL,
  CODE_PARAMETER,
  linkBaseUrl,
  invitationLinkFor,
};
