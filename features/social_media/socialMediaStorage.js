const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const ApiError = require("../../utils/apiError");

/**
 * Where the bytes a network receives come from.
 *
 * The post stores *references* — a Files Box `itemId` per piece of media —
 * never a copy, so attaching one picture to ten posts is ten references and
 * one file. At publish time something has to produce actual bytes, and this
 * is the one place that resolves them. The order is deliberate:
 *
 *   1. **the platform's prepared variant**, if the client uploaded one. This
 *      is the crop the user approved, and it wins over everything else — the
 *      whole point of the media editor is that what was previewed is what
 *      goes out.
 *   2. **the post's uploaded source**, for a platform with no variant.
 *   3. **the Files Box / files service copy** for `itemId`, when the file was
 *      uploaded through `/api/v1/files` and is on this server's disk.
 *
 * If none of those holds the file, publishing refuses with something a user
 * can act on ("the media has not been uploaded yet") rather than posting a
 * caption with a missing picture, which no network lets you fix afterwards.
 *
 * **Server-side rendering.** A variant marked `renderedOnPublish` is one the
 * app has no encoder for — a trimmed or re-encoded video. Its spec is applied
 * here: crops, rotation, flips and resizes on images with `sharp`, which this
 * backend already depends on. Video trimming needs ffmpeg, which it does not,
 * so a video spec is carried to the network untouched and the attempt records
 * why. That is stated rather than silently ignored: a user who trimmed thirty
 * seconds off a clip should be told the trim did not happen, not discover it
 * on their feed.
 */

/** Where uploaded social media lives, under the usual `uploads` root. */
const rootDir = () => path.join(process.cwd(), "uploads", "social_media");

const ensureDir = async (dir) => {
  await fsp.mkdir(dir, { recursive: true });
  return dir;
};

/** Keeps a client-supplied name from escaping its directory. */
const safeName = (name) =>
  String(name || "file")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(-120);

/** A path we wrote is stored relative to cwd, so a moved deployment still reads. */
const toRelative = (absolute) =>
  path.relative(process.cwd(), absolute).split(path.sep).join("/");

const toAbsolute = (stored) =>
  path.isAbsolute(stored) ? stored : path.join(process.cwd(), stored);

const exists = async (stored) => {
  if (!stored) return false;
  try {
    await fsp.access(toAbsolute(stored), fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Writes an uploaded file and returns where it went.
 *
 * One directory per post, named by the media and the platform, so a second
 * upload of the same variant replaces the first rather than accumulating —
 * a user who re-crops an image four times should not leave four files behind.
 */
const storeUpload = async ({
  userId,
  postId,
  mediaId,
  platform,
  file,
}) => {
  if (!file || !file.buffer) {
    throw new ApiError("No file was uploaded.", 400);
  }

  const dir = await ensureDir(
    path.join(rootDir(), String(userId), safeName(postId)),
  );

  const suffix = platform ? `__${safeName(platform)}` : "__source";
  const extension = path.extname(file.originalname || "") || "";
  const name = `${safeName(mediaId)}${suffix}${extension}`;
  const absolute = path.join(dir, name);

  await fsp.writeFile(absolute, file.buffer);

  return {
    storedPath: toRelative(absolute),
    storedMimeType: file.mimetype || "application/octet-stream",
    sizeBytes: file.size ?? file.buffer.length,
    fileName: file.originalname || name,
  };
};

/** Removes everything stored for a post. Called when the post is deleted. */
const discardPost = async ({ userId, postId }) => {
  const dir = path.join(rootDir(), String(userId), safeName(postId));
  try {
    await fsp.rm(dir, { recursive: true, force: true });
  } catch (error) {
    // A post must still delete when its files cannot be removed: the row is
    // the record, these are derived bytes.
    console.error(
      `[social-media] could not remove media for post ${postId}: ${error.message}`,
    );
  }
};

/**
 * The files service's copy of `itemId`, if it has one.
 *
 * Looked up lazily so this module does not depend on the files feature being
 * loaded, and tolerant of a missing row: a post whose media was never pushed
 * to the server is a normal state, not an error, and the caller turns it into
 * a message about uploading.
 */
const filesServiceCopy = async (itemId) => {
  if (!itemId) return null;
  try {
    // eslint-disable-next-line global-require
    const { FileModel } = require("../files/fileModel");
    const row = await FileModel.findById(itemId).lean();
    if (!row) return null;

    // Every replica is considered, not just the first with a path: an item
    // can be registered from more than one place — a copy on this server, a
    // Telegram copy, a path on the device that uploaded it — and only a path
    // that is readable *here* can be published. Taking the first and giving
    // up made a file the server does hold look like one it does not.
    let replica = null;
    for (const candidate of row.replicas || []) {
      if (!candidate || !candidate.path) continue;
      // eslint-disable-next-line no-await-in-loop
      if (await exists(candidate.path)) {
        replica = candidate;
        break;
      }
    }
    if (!replica) return null;

    return {
      storedPath: replica.path,
      mimeType: row.mimeType || "application/octet-stream",
      fileName: row.fileName || itemId,
      sizeBytes: row.size || null,
    };
  } catch {
    return null;
  }
};

/** A crop in a `MediaEditSpec` is fractional (0..1) against the source. */
const fractionalCrop = (crop, width, height) => {
  if (!crop || !width || !height) return null;
  const left = Math.max(0, Math.round((crop.left || 0) * width));
  const top = Math.max(0, Math.round((crop.top || 0) * height));
  const cropWidth = Math.max(1, Math.round((crop.width || 1) * width));
  const cropHeight = Math.max(1, Math.round((crop.height || 1) * height));
  return {
    left: Math.min(left, width - 1),
    top: Math.min(top, height - 1),
    width: Math.min(cropWidth, width - left),
    height: Math.min(cropHeight, height - top),
  };
};

/** Whether a spec asks for anything at all. */
const specTouchesPixels = (spec) => {
  if (!spec || typeof spec !== "object") return false;
  return Boolean(
    spec.crop ||
      spec.quarterTurns ||
      spec.flipHorizontal ||
      spec.flipVertical ||
      spec.targetWidth ||
      spec.targetHeight ||
      spec.trimStartMs ||
      spec.trimEndMs ||
      spec.brightness ||
      spec.contrast ||
      spec.saturation,
  );
};

/**
 * Applies an image spec.
 *
 * Returns the buffer unchanged, with a note, when the spec cannot be honoured
 * here — a corrupt image, or a `sharp` that failed to load its native
 * bindings. Refusing the publish instead would be worse: the caption and the
 * schedule are correct, and an uncropped picture is a smaller failure than no
 * post at all. The note goes on the attempt so the history says what happened.
 */
const applyImageSpec = async (buffer, spec) => {
  if (!specTouchesPixels(spec)) return { buffer, notes: [] };

  let sharp;
  try {
    // eslint-disable-next-line global-require
    sharp = require("sharp");
  } catch {
    return {
      buffer,
      notes: ["Image editing is unavailable on this server; the original was published."],
    };
  }

  try {
    let pipeline = sharp(buffer, { failOn: "none" });
    const meta = await pipeline.metadata();

    const crop = fractionalCrop(spec.crop, meta.width, meta.height);
    if (crop) pipeline = pipeline.extract(crop);

    const turns = Number(spec.quarterTurns || 0) % 4;
    if (turns) pipeline = pipeline.rotate(turns * 90);

    if (spec.flipHorizontal) pipeline = pipeline.flop();
    if (spec.flipVertical) pipeline = pipeline.flip();

    if (spec.targetWidth || spec.targetHeight) {
      pipeline = pipeline.resize({
        width: spec.targetWidth || null,
        height: spec.targetHeight || null,
        fit: "cover",
        position: "centre",
      });
    }

    const brightness = Number(spec.brightness || 0);
    const saturation = Number(spec.saturation || 0);
    if (brightness || saturation) {
      pipeline = pipeline.modulate({
        brightness: 1 + Math.max(-0.9, Math.min(1, brightness)),
        saturation: 1 + Math.max(-1, Math.min(1, saturation)),
      });
    }

    const contrast = Number(spec.contrast || 0);
    if (contrast) {
      // A linear ramp about mid-grey: a*x + b with a = 1 + contrast and the
      // offset chosen so 128 stays 128.
      const a = 1 + Math.max(-0.9, Math.min(1, contrast));
      pipeline = pipeline.linear(a, 128 * (1 - a));
    }

    return { buffer: await pipeline.toBuffer(), notes: [] };
  } catch (error) {
    return {
      buffer,
      notes: [`The prepared edit could not be applied (${error.message}); the original was published.`],
    };
  }
};

/**
 * The bytes one platform should publish for one piece of media.
 *
 * `notes` carries anything the user should be told that is not a failure — a
 * video trim that could not be applied here, an edit that fell back to the
 * original. The publisher puts them on the attempt, so the history says so.
 */
const resolveMedia = async ({ media, platform }) => {
  const variant = (media.variants || []).find(
    (candidate) => candidate.platform === platform,
  );

  const notes = [];
  let source = null;
  let applySpecTo = null;

  if (variant && (await exists(variant.storedPath))) {
    source = {
      storedPath: variant.storedPath,
      mimeType: variant.storedMimeType || media.storedMimeType,
      fileName: media.fileName,
      sizeBytes: variant.sizeBytes,
    };
    // Bytes the app rendered are already the approved crop. Only a variant
    // the app could not render asks us to apply its spec.
    if (variant.status === "renderedOnPublish") applySpecTo = variant.spec;
  } else if (await exists(media.storedPath)) {
    source = {
      storedPath: media.storedPath,
      mimeType: media.storedMimeType,
      fileName: media.fileName,
      sizeBytes: media.sizeBytes,
    };
    if (variant && specTouchesPixels(variant.spec)) applySpecTo = variant.spec;
  } else {
    source = await filesServiceCopy(media.itemId);
    if (source && variant && specTouchesPixels(variant.spec)) {
      applySpecTo = variant.spec;
    }
  }

  if (!source) {
    throw new ApiError(
      `The file for "${media.fileName || media.id}" is not on this server, ` +
        "so it cannot be published: it is either still uploading or only on " +
        "the device it was added from. Open the post, let its media finish " +
        "uploading, then publish again.",
      409,
    );
  }

  let buffer = await fsp.readFile(toAbsolute(source.storedPath));
  const mimeType =
    source.mimeType ||
    (media.type === "video" ? "video/mp4" : "application/octet-stream");

  if (applySpecTo) {
    if (mimeType.startsWith("image/") || media.type === "image") {
      const result = await applyImageSpec(buffer, applySpecTo);
      buffer = result.buffer;
      notes.push(...result.notes);
    } else if (specTouchesPixels(applySpecTo)) {
      notes.push(
        "The video edit could not be applied on the server (no encoder is " +
          "installed), so the original clip was published.",
      );
    }
  }

  return {
    buffer,
    mimeType,
    fileName: media.fileName || path.basename(source.storedPath),
    sizeBytes: buffer.length,
    notes,
  };
};

/**
 * Writes resolved bytes somewhere a network can fetch them from.
 *
 * Instagram and Facebook's photo endpoints collect media by URL rather than
 * accepting an upload, so the bytes that are about to be published — after any
 * server-side edit has been applied — have to exist as a file behind a signed,
 * short-lived link. Written under the post's own directory so that deleting
 * the post removes it, and overwritten per (media, platform) so re-publishing
 * does not accumulate copies.
 */
const stagePublic = async ({ userId, postId, mediaId, platform, buffer, fileName }) => {
  const dir = await ensureDir(
    path.join(rootDir(), String(userId), safeName(postId), "__public"),
  );
  const extension = path.extname(fileName || "") || "";
  const name = `${safeName(mediaId)}__${safeName(platform)}${extension}`;
  const absolute = path.join(dir, name);
  await fsp.writeFile(absolute, buffer);
  return toRelative(absolute);
};

/** A plausible extension for bytes whose own name carried none. */
const extensionForMimeType = (mimeType) => {
  const known = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
  };
  return known[String(mimeType || "").toLowerCase()] || ".bin";
};

/**
 * Writes resolved bytes to a file so a browser can upload them.
 *
 * The API publishers never need this: they are handed a buffer and put it in
 * a request body. A browser cannot be handed a buffer at all — a file input
 * takes a path on this machine and nothing else — so a target published by
 * driving the signed-in page needs the bytes on disk first.
 *
 * Kept out of `__public`, which is served to the internet behind signed
 * links for the networks that fetch their own media. Nothing here is served:
 * these files exist for the few seconds between resolving the media and
 * Chrome reading it, and [discardUploads] removes them afterwards.
 */
const stageForUpload = async ({
  userId,
  postId,
  mediaId,
  platform,
  buffer,
  fileName,
  mimeType,
}) => {
  const dir = await ensureDir(
    path.join(rootDir(), String(userId), safeName(postId), "__browser"),
  );

  // The extension matters here in a way it does not for an API upload: the
  // composer's file input filters on it, and bytes with no extension are
  // refused by the page before any request is made.
  const extension =
    path.extname(fileName || "") || extensionForMimeType(mimeType);
  const name = `${safeName(mediaId)}__${safeName(platform)}${extension}`;
  const absolute = path.join(dir, name);

  await fsp.writeFile(absolute, buffer);
  return absolute;
};

/**
 * Removes files staged for a browser upload.
 *
 * Best effort by design: the post is already published by the time this runs,
 * and a file left behind is a few megabytes that the post's own deletion will
 * clear, while an exception here would turn a successful publish into a
 * failed one.
 */
const discardUploads = async (paths) => {
  const dirs = new Set();

  await Promise.all(
    (paths || []).map(async (absolute) => {
      try {
        await fsp.rm(absolute, { force: true });
        dirs.add(path.dirname(absolute));
      } catch (error) {
        console.error(
          `[social-media] could not remove staged upload ${absolute}: ${error.message}`,
        );
      }
    }),
  );

  // And the directory the staging created, once it is empty. `rmdir` fails on
  // a directory with anything left in it, which is exactly the check wanted:
  // a file this call could not remove keeps its folder.
  await Promise.all(
    [...dirs].map(async (dir) => {
      if (path.basename(dir) !== "__browser") return;
      await fsp.rmdir(dir).catch(() => {});
    }),
  );
};

module.exports = {
  rootDir,
  toRelative,
  toAbsolute,
  exists,
  storeUpload,
  stagePublic,
  stageForUpload,
  discardUploads,
  extensionForMimeType,
  discardPost,
  resolveMedia,
  applyImageSpec,
  specTouchesPixels,
  fractionalCrop,
  filesServiceCopy,
};
