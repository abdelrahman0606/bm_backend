const fs = require("node:fs");
const path = require("node:path");

const { FileModel } = require("../../files/fileModel");
const ApiError = require("../../../utils/apiError");

/**
 * Serving the handful of images a public careers page needs.
 *
 * The project's file store has no public read endpoint, and it should not get
 * a general one — the careers site must not become a way to fetch any file on
 * the deployment by id. So this is deliberately **narrow in two directions**:
 *
 *  1. **Allow-list by reference.** A file id is served only if the site record
 *     that was asked for actually names it: its logo, favicon, cover, OG image
 *     or one of its gallery ids. An id that merely exists is refused, so the
 *     endpoint cannot be walked.
 *  2. **Images only.** The stored mime type has to start with `image/`, and it
 *     is the one sent back. A CV uploaded with a crafted name is not an image
 *     and never leaves through here.
 *
 * Only on-disk replicas are served. A file that lives solely in a remote
 * replica answers 404 and the page falls back to the company's initials, which
 * is a worse logo and a better failure than a public endpoint that reaches out
 * to a third party on every page load.
 */

/** Every file id a site record refers to. The allow-list. */
const assetIdsOf = (site) => {
  const branding = site.branding || {};
  const content = site.content || {};
  const seo = site.seo || {};

  return new Set(
    [
      branding.logoFileId,
      branding.faviconFileId,
      branding.coverFileId,
      seo.ogImageFileId,
      ...(content.galleryFileIds || []),
    ]
      .map((id) => String(id || "").trim())
      .filter((id) => id !== "")
  );
};

/**
 * Where `replicaPath` lands on disk, or null if it escapes the uploads folder.
 *
 * The path comes from the database rather than a request, so this is defence
 * in depth — but a stored `../../config.env` would otherwise be served to
 * anybody who knew a slug, and the check is three lines.
 */
const _localPath = (replicaPath) => {
  const root = path.resolve(process.cwd(), "uploads");
  const raw = String(replicaPath || "").replace(/^uploads[\\/]/, "");
  if (raw === "") return null;

  const resolved = path.resolve(root, raw);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return fs.existsSync(resolved) ? resolved : null;
};

/**
 * The image for `fileId`, if this site is allowed to show it.
 *
 * Returns `{ path, mimeType, fileName, size }` for the caller to stream, or
 * throws 404 — the same 404 for "no such file", "not this site's file" and
 * "not an image", so none of the three can be told apart from outside.
 */
const resolveAsset = async (site, fileId) => {
  const wanted = String(fileId || "").trim();
  if (wanted === "" || !assetIdsOf(site).has(wanted)) {
    throw new ApiError("Not found", 404);
  }

  const file = await FileModel.findById(wanted);
  if (!file) throw new ApiError("Not found", 404);

  const mimeType = String(file.mimeType || "");
  if (!mimeType.startsWith("image/")) throw new ApiError("Not found", 404);

  for (const replica of file.replicas || []) {
    if (replica.isAvailable === false) continue;
    const resolved = _localPath(replica.path);
    if (resolved) {
      return {
        path: resolved,
        mimeType,
        fileName: file.fileName,
        size: Number(file.size) || 0,
      };
    }
  }

  // Stored only in a remote replica. See the header: the page falls back to
  // initials rather than this endpoint fetching from a third party per view.
  throw new ApiError("Not found", 404);
};

module.exports = { assetIdsOf, resolveAsset };
