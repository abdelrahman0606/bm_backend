const mongoose = require("mongoose");

/**
 * Runs `work` in a transaction, or without one where none is available.
 *
 * Extracted from `journalService`, which wrote it first, so that every
 * service doing multi-document financial work shares one answer to "is this
 * atomic?" rather than three near-copies that drift.
 *
 * The brief's rule is that a partially successful financial operation must
 * never happen silently, and the awkward part is that it cannot be guaranteed
 * everywhere: a standalone `mongod` refuses transactions outright. So the
 * fallback runs the same work without a session and **says so on the
 * console** — the operation is not quietly relabelled atomic. Atlas, which
 * this deployment uses, is a replica set, so the real path is the one that
 * runs in practice.
 */
const withTransaction = async (work) => {
  let session = null;
  try {
    session = await mongoose.startSession();
  } catch (error) {
    console.error(
      "[accounting] no transaction support; running without one:",
      error.message
    );
    return work(null);
  }

  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } catch (error) {
    const message = String(error && error.message) || "";
    if (
      /Transaction numbers are only allowed|replica set|not supported/i.test(message)
    ) {
      console.error(
        "[accounting] deployment does not support transactions; running without one"
      );
      return work(null);
    }
    throw error;
  } finally {
    if (session) await session.endSession().catch(() => null);
  }
};

module.exports = { withTransaction };
