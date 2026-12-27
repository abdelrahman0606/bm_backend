const jwt = require("jsonwebtoken");
const User = require("../users/userModel");
const { actorFromUser } = require("../../core/access/accessMiddleware");

/**
 * Who a task runs as: the person who made it, as they are now.
 *
 * Read when it runs, not when it was made, so a role taken away in between
 * is gone, and somebody who has left does not keep sending messages.
 */

/** Long enough for one run. */
const TOKEN_LIFETIME = "5m";

const LOCKED_OUT = new Set(["blocked", "inactive", "suspended"]);

/** @returns the identity, or null when the account may no longer act. */
const loadIdentity = async (userId) => {
  const user = await User.findById(userId).select("role permissions status");
  if (!user || LOCKED_OUT.has(user.status)) return null;

  const id = String(user._id);
  // Made here and kept nowhere. The token somebody was signed in with when
  // they made the task is never stored: it would be a password in the
  // database, and it would expire.
  const secret = process.env.JWT_SECRET || "your-secret-key-change-in-production";
  const token = jwt.sign({ id }, secret, { expiresIn: TOKEN_LIFETIME });
  return { userId: id, actor: actorFromUser(user), authorization: `Bearer ${token}` };
};

module.exports = { loadIdentity };
