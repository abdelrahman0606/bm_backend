/**
 * The things only the person's device can produce.
 *
 * Attendance is the clear case. Checking in means scanning the office code,
 * looking into a camera, or reading a GPS fix — and not one of those can
 * happen in this process. The code is on a wall, the face is in front of a
 * phone, the fix comes from a radio. No amount of cleverness in the agent
 * puts any of them in reach.
 *
 * So a tool that needs one does not ask the model for it. It declares a
 * **device step**, and the run suspends the way it suspends for a
 * confirmation: the answer says what the device must do, the client does it,
 * and the collected value comes back as a new request. The parallel with
 * uploads is exact and deliberate — a file is also something only the device
 * has, and `agentAttachment.js` solves the same problem the same way.
 *
 * ## Why the model is never shown these parameters
 *
 * A model asked for a QR token will write one. Not maliciously — it fills
 * parameters, that is its job — and a plausible-looking hex string is exactly
 * what it would produce. That string would then be handed to the lookup that
 * decides whether somebody was in the building.
 *
 * The fix is not to instruct the model not to; it is to leave the parameter
 * out of the catalogue altogether. `describeTool` omits it, so there is no
 * field to fill, and if a model writes one anyway `validateCall` answers
 * "unknown parameter" and the loop carries on. The value a handler receives
 * came from the client or it does not exist.
 *
 * ## Why the kinds are a fixed list
 *
 * `kind` is a name both sides agreed on — "qr_token", "face_scan",
 * "location" — not a route, not a widget, not a permission. The client maps
 * each to whatever it uses today (a scanner page, a camera, a location
 * service) and can change any of that without a backend release. Adding a
 * kind here is a deliberate act in both repositories, which is the point: a
 * device step is a contract, and a contract nobody wrote down is a guess.
 */

/** The device capabilities a tool may ask for. */
const DEVICE_STEPS = Object.freeze({
  /** Scan the code posted at the office. */
  QR_TOKEN: "qr_token",
  /** Take a photo and have it checked against the registered face. */
  FACE_SCAN: "face_scan",
  /**
   * Take a photo and enroll it as this person's face, before there is one to
   * check against.
   */
  FACE_ENROLL: "face_enroll",
  /** Read where the device is now. */
  LOCATION: "location",
  /**
   * Say which enrolled machine this is.
   *
   * The one kind that asks the client for something it already knows rather
   * than something it must go and do: a desktop has no camera to scan the
   * office code with, and its enrollment record is what stands in for the
   * scan. See features/attendance/deviceCheckInGuard.js for why that is the
   * better proof and what it does not prove.
   */
  DEVICE_IDENTITY: "device_identity",
});

const _number = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number.parseFloat(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const _text = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return null;
  const text = String(value).trim();
  return text === "" ? null : text;
};

/**
 * What each kind collects, and what counts as a usable answer.
 *
 * `read` is the whole of the trust boundary for client-supplied values: it
 * returns either a value built field by field from what it recognised, or a
 * problem. It never passes an object through. That is what stops an answer
 * carrying `userId`, `companyId` or `verified` into a handler alongside the
 * fields it was asked for — the extra keys are not copied, so they are not
 * there to be read.
 */
const STEP_KINDS = Object.freeze({
  [DEVICE_STEPS.QR_TOKEN]: Object.freeze({
    kind: DEVICE_STEPS.QR_TOKEN,
    /** What the client is asked to do, in words a person could be shown. */
    prompt: "Scan the attendance code posted at the office.",
    read: (raw) => {
      // A bare string is accepted as well as `{token}`: a scanner hands back
      // a string, and making the client wrap it would be ceremony.
      const token = _text(raw && typeof raw === "object" ? raw.token : raw);
      if (token === null) return { problem: "no code was scanned" };
      if (token.length > 256) return { problem: "that code is not a valid attendance code" };
      return { value: token };
    },
  }),

  [DEVICE_STEPS.FACE_SCAN]: Object.freeze({
    kind: DEVICE_STEPS.FACE_SCAN,
    prompt: "Look into the camera so your face can be checked.",
    read: (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { problem: "no face scan was returned" };
      }
      const similarity = _number(raw.similarity);
      if (similarity === null) {
        return { problem: "the face scan returned no similarity score" };
      }
      if (similarity < 0 || similarity > 1) {
        return { problem: "the similarity score must be between 0 and 1" };
      }
      const photo =
        raw.photo && typeof raw.photo === "object" && !Array.isArray(raw.photo)
          ? raw.photo
          : null;
      return { value: { similarity, photo } };
    },
  }),

  [DEVICE_STEPS.FACE_ENROLL]: Object.freeze({
    kind: DEVICE_STEPS.FACE_ENROLL,
    prompt: "Take a clear photo of your face to register it.",
    read: (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.enrolled !== true) {
        return { problem: "the face was not registered with the recognition service" };
      }
      const photo =
        raw.photo && typeof raw.photo === "object" && !Array.isArray(raw.photo) ? raw.photo : null;
      return { value: { enrolled: true, photo } };
    },
  }),

  [DEVICE_STEPS.DEVICE_IDENTITY]: Object.freeze({
    kind: DEVICE_STEPS.DEVICE_IDENTITY,
    prompt: "Confirm this is the machine you are working on.",
    read: (raw) => {
      const id = _text(raw && typeof raw === "object" ? raw.deviceId : raw);
      if (id === null) return { problem: "this machine is not enrolled" };
      // Length only. Whether the id names a real device, enrolled to this
      // person, in this company, active and recently alive is the guard's
      // question, and asking half of it here would mean two places to keep
      // in step.
      if (id.length > 64) return { problem: "that is not an enrolled device id" };
      return { value: id };
    },
  }),

  [DEVICE_STEPS.LOCATION]: Object.freeze({
    kind: DEVICE_STEPS.LOCATION,
    prompt: "Share where you are now.",
    read: (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { problem: "no location was returned" };
      }
      const latitude = _number(raw.latitude);
      const longitude = _number(raw.longitude);
      if (latitude === null || longitude === null) {
        return { problem: "the location is missing its coordinates" };
      }
      if (latitude < -90 || latitude > 90) {
        return { problem: "the latitude is out of range" };
      }
      if (longitude < -180 || longitude > 180) {
        return { problem: "the longitude is out of range" };
      }
      const address = _text(raw.address);
      return {
        value: {
          latitude,
          longitude,
          address: address === null ? null : address.slice(0, 300),
        },
      };
    },
  }),
});

const isDeviceStep = (kind) => Object.prototype.hasOwnProperty.call(STEP_KINDS, String(kind ?? ""));

/** The agreed description of a kind, or null. */
const stepKind = (kind) => (isDeviceStep(kind) ? STEP_KINDS[String(kind)] : null);

/** A text written as `{ en, ar }`, or as one string, in the language asked for. */
const inLanguage = (text, language) => {
  if (!text || typeof text !== "object") return text || null;
  return (String(language || "").toLowerCase().startsWith("ar") ? text.ar : null) || text.en || null;
};

/**
 * Every device parameter of a tool, as the client will be asked about them.
 *
 * Read off the tool's declaration, never off the arguments: a parameter is a
 * device step because the tool says so.
 */
const deviceSlots = (tool, { language = null } = {}) => {
  if (!tool || !Array.isArray(tool.parameters)) return [];
  return tool.parameters
    .filter((param) => param.type === "device" && isDeviceStep(param.device))
    .map((param) => ({
      parameter: param.name,
      kind: param.device,
      prompt: inLanguage(param.prompt, language) || STEP_KINDS[param.device].prompt,
      required: Boolean(param.required),
    }));
};

/**
 * The device steps this call still needs, given what the client has sent.
 *
 * An optional device parameter the client did not answer is not a need: a
 * tool may offer to take a location and still work without one.
 */
const pendingDeviceSteps = ({ tool, collected = {}, language = null }) => {
  const source = collected && typeof collected === "object" ? collected : {};
  return deviceSlots(tool, { language }).filter(
    (slot) =>
      slot.required && !Object.prototype.hasOwnProperty.call(source, slot.parameter),
  );
};

/**
 * Merges what the device returned into the call's arguments.
 *
 * Only declared device parameters are filled, and each only from its own
 * kind's `read`. Anything else in `collected` is ignored rather than
 * rejected: the client is not the attacker this guards against so much as
 * the next version of itself, and a stray field should not fail a check-in.
 * A value that fails its kind's read *is* reported, because silently
 * dropping it would leave the handler short of the one thing it stopped for.
 */
const resolveDeviceValues = ({ tool, args = {}, collected = {} }) => {
  const slots = deviceSlots(tool);
  if (slots.length === 0) return { args, missing: [], problems: [] };

  const source = collected && typeof collected === "object" ? collected : {};
  const resolved = { ...args };
  const missing = [];
  const problems = [];

  slots.forEach((slot) => {
    // A device parameter never keeps a value that came with the call: the
    // only thing that could have put one there is the model.
    delete resolved[slot.parameter];

    if (!Object.prototype.hasOwnProperty.call(source, slot.parameter)) {
      if (slot.required) missing.push(slot);
      return;
    }

    const { value, problem } = STEP_KINDS[slot.kind].read(source[slot.parameter]);
    if (problem) {
      problems.push({ parameter: slot.parameter, kind: slot.kind, problem });
      if (slot.required) missing.push(slot);
      return;
    }
    resolved[slot.parameter] = value;
  });

  return { args: resolved, missing, problems };
};

/**
 * Reads a client's `values` block down to the parameters that were asked
 * for, by name.
 *
 * The same discipline the uploads whitelist follows: a value for a parameter
 * nobody asked about is not accepted, so an answer to one question cannot
 * carry an argument into a different one.
 */
const acceptedValues = ({ expected = [], values = {} }) => {
  const names = new Set(
    (Array.isArray(expected) ? expected : [])
      .map((slot) => (slot && typeof slot === "object" ? slot.parameter : slot))
      .map((name) => _text(name))
      .filter((name) => name !== null),
  );
  const accepted = {};
  Object.entries(values && typeof values === "object" ? values : {}).forEach(
    ([key, value]) => {
      if (names.has(key)) accepted[key] = value;
    },
  );
  return accepted;
};

module.exports = {
  DEVICE_STEPS,
  STEP_KINDS,
  isDeviceStep,
  inLanguage,
  stepKind,
  deviceSlots,
  pendingDeviceSteps,
  resolveDeviceValues,
  acceptedValues,
};
