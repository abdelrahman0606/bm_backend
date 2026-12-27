const Device = require("../device_control/deviceModel");
const ApiError = require("../../utils/apiError");

/**
 * Checking in from the machine you are sitting at.
 *
 * ## The problem this solves
 *
 * An offline check-in means "I am at the office", and the way it is proved
 * today is a QR code on a wall. That works on a phone and not at all on a
 * desktop: there is no camera to scan with, and typing the token in by hand
 * turns a proof into a string somebody can be told over the phone.
 *
 * ## Why the enrolled device is better than either alternative
 *
 * A QR code proves that **a code was seen**. It does not prove who saw it,
 * and it travels: a photograph of the screen sent over a chat app checks in
 * somebody who is at home. A geofence on a desktop proves even less — a PC
 * has no GPS, so its "location" is derived from its address, which is wrong
 * by hundreds of metres in the good case and wrong by a country through a
 * VPN.
 *
 * An enrolled device proves something neither of them does: **which machine,
 * and whose**. `features/device_control` already makes a device an
 * authentication principal of its own — a record tied to one company and one
 * employee, holding a secret handed out once at enrollment, with
 * `credentialVersion` rotated whenever it is enrolled again. That record
 * cannot be forwarded in a chat message, because what it rests on is a secret
 * the machine holds and not a picture of a code.
 *
 * ## What this does *not* prove, said plainly
 *
 * That the laptop is in the building. An enrolled laptop carried home is
 * still an enrolled laptop. This proves the company's own machine, assigned
 * to this employee, is the one checking in — which is what a
 * company-issued-and-policy-enforced device is normally taken to mean, and
 * strictly more than a forwarded QR code proves.
 *
 * Two things narrow it further, and both are here:
 *
 *  - **Liveness.** A device that has not synced for a long time is a machine
 *    that is switched off, and whatever is checking in is not it. The window
 *    is a setting rather than a constant because an office that shuts its
 *    machines overnight and one that never does want different answers.
 *  - **Its own method.** The record says `device`, not `qr`, so nobody
 *    reading an attendance list later has to wonder which proof was behind a
 *    row. A method that quietly borrowed another's name would make the
 *    looser check invisible exactly where it matters.
 *
 * Tying it to the office *network* as well — the request arriving from an
 * address the company registered — is the piece that would prove the
 * building. It is deliberately not here: it needs an office address somebody
 * has to configure and `trust proxy` set on the app, which is a deployment
 * decision, not a default. See the README.
 */

/**
 * How long after its last sync an enrolled device is still taken as live.
 *
 * Twelve hours by default: long enough to cover a machine that slept through
 * a weekend morning, short enough that a laptop left in a drawer for a week
 * cannot check its owner in.
 */
const _freshnessHours = () => {
  const raw = Number.parseInt(process.env.ATTENDANCE_DEVICE_FRESHNESS_HOURS, 10);
  if (Number.isFinite(raw) && raw > 0 && raw <= 24 * 30) return raw;
  return 12;
};

/**
 * The enrolled device behind a check-in, or a refusal saying why not.
 *
 * Every refusal names the one thing that was wrong, because the four of them
 * need four different actions from the person: enroll, wait for an
 * administrator, use your own machine, or turn the thing on.
 *
 * `employeeId` and `companyId` on the record are the whole check. Neither is
 * read from the request: the employee comes from the verified token and the
 * company from the user's own relationships, so a device id is only ever
 * usable by the person it was enrolled for, in the company it was enrolled
 * in.
 */
const resolveCheckInDevice = async ({ deviceId, userId, companyId }) => {
  const id = String(deviceId ?? "").trim();
  if (id === "") {
    throw new ApiError(
      "This check-in did not say which device it came from.",
      400,
    );
  }

  // A malformed id is a 404 rather than a cast error: "no such device" is the
  // true answer and the only one worth telling anybody.
  const device = await Device.findById(id).catch(() => null);
  if (!device) {
    throw new ApiError(
      "This machine is not enrolled. Ask an administrator to enroll it before " +
        "checking in from it.",
      404,
    );
  }

  if (String(device.employeeId) !== String(userId)) {
    // Deliberately not "that device belongs to someone else": confirming
    // whose it is would answer a question the caller has no business asking.
    throw new ApiError(
      "This machine is not enrolled to you, so it cannot record your attendance.",
      403,
    );
  }

  if (String(device.companyId) !== String(companyId)) {
    throw new ApiError(
      "This machine is enrolled to a different company than the attendance " +
        "being recorded.",
      403,
    );
  }

  if (device.status !== "active") {
    throw new ApiError(
      device.status === "pending"
        ? "This machine's enrollment has not been completed yet."
        : `This machine is ${device.status}, so it cannot record attendance.`,
      403,
    );
  }

  const hours = _freshnessHours();
  const lastSeen = device.lastSeenAt ? new Date(device.lastSeenAt).getTime() : 0;
  if (!lastSeen || Date.now() - lastSeen > hours * 60 * 60 * 1000) {
    throw new ApiError(
      `This machine has not reported in for over ${hours} hours, so it cannot ` +
        "vouch for you being at it. Make sure its agent is running, then try " +
        "again.",
      403,
    );
  }

  return device;
};

module.exports = { resolveCheckInDevice, _freshnessHours };
