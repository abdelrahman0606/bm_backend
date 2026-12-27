const {
  defineTool,
  ToolCall,
  ToolOutcome,
  PARAM_TYPES,
} = require("../../../core/ai_agent/agentTool");
const { RISK } = require("../../../core/ai_agent/agentPolicy");
const { DEVICE_STEPS } = require("../../../core/ai_agent/agentDeviceStep");
const { foldForCompare, rankByRelevance } = require("../../../core/search/textSearch");
const { resolveCompanyForUser } = require("../../../core/access/companyResolver");
const attendanceService = require("../../attendance/attendanceService");
const faceRegistrationService = require("../../attendance/faceRegistrationService");
const userService = require("../../users/userService");

/**
 * Taking attendance by asking for it.
 *
 * ## What the assistant can and cannot do here
 *
 * Checking in is three things, and this process can do none of them. The
 * office code is on a wall, the face is in front of a phone, the location is
 * a radio reading. So these tools do not record attendance on the model's
 * say-so — they *drive* the flow, and each step that needs the device stops
 * and asks for exactly the one thing it needs. See
 * core/ai_agent/agentDeviceStep.js for the mechanism; the short version is
 * that the device parameters are invisible to the model, so a made-up QR
 * token cannot exist.
 *
 * That is also why these writes carry no confirmation sentence of their own.
 * Scanning the office code *is* the consent; a yes/no afterwards would be a
 * second answer to one act.
 *
 * ## The flow, and why one read is enough to know it
 *
 * The client's wizard reads today's record and resumes from
 * `verificationMethod`, because the three verifications refine one row:
 *
 *     offline:  check-in (qr) ──▶ face scan ──▶ location
 *     online:                     face scan ──▶ location
 *
 * `attendance_status` returns that position as `next_step`, already worked
 * out. Without it the model would have to infer the order from three
 * descriptions and would get it wrong in both directions — asking for a scan
 * after a scan, or skipping to the end. One call, one answer, no guessing:
 * that is the whole reason this tool exists rather than leaving the model to
 * read a record and reason about it.
 *
 * ## What is enforced where
 *
 * Nothing here is the security boundary. `attendanceService` resolves the
 * company from the user's own relationships rather than from anything sent to
 * it, refuses a face-verified entry unless an approver accepted the person's
 * registration, and authorises reading somebody else's records against the
 * caller's grants. Those checks run whichever door the write came in by.
 *
 * ## Who goes through the steps
 *
 * `check_in` does. It finds where the person stands and names the next step,
 * each step names the one after it (`next`), and the runner follows. The order
 * is fixed, so there is nothing in it for a model to decide, and a model given
 * the chance once stopped at the first question and said the tool was not
 * available. The steps are still tools of their own because each is one write
 * with one device step.
 *
 * A person with no approved face is taken through registering it at the point
 * where the flow needs one.
 *
 * One thing *is* added. `generate_attendance_qr` mints the token that
 * certifies somebody was at the office, so it is gated on the same authority
 * the face-approval queue uses — an `attendance:update` grant on the
 * company, being its creator, or master. The HTTP route has no such check
 * (see the README), which is why the gate is written here rather than
 * assumed.
 */

const CATEGORY = "attendance";

/** How far along a record is, as the flow reads it. */
const NEXT_STEPS = Object.freeze({
  CHOOSE_MODE: "choose_mode",
  SCAN_QR: "scan_qr",
  FACE_SCAN: "face_scan",
  LOCATION: "location",
  DONE: "done",
});

/**
 * What each position in the flow means for the model's next move.
 *
 * Written out rather than inferred, because the order is the one thing a
 * model cannot read off a record and will get wrong in both directions: it
 * asks for a scan after a scan, or skips to the end.
 */
const _STEP_MEANS = Object.freeze({
  [NEXT_STEPS.CHOOSE_MODE]:
    "Ask whether they are checking in offline (at the office) or online " +
    "(from where they are, by face).",
  [NEXT_STEPS.SCAN_QR]:
    "Call check_in_offline on a phone, which scans the office code, or " +
    "check_in_with_device on a computer, which has no camera and is vouched " +
    "for by its enrollment instead. If you do not know which they are on, ask.",
  [NEXT_STEPS.FACE_SCAN]:
    "Call submit_attendance_face; the device will take the scan.",
  [NEXT_STEPS.LOCATION]:
    "Call submit_attendance_location; the device will read the fix.",
  [NEXT_STEPS.DONE]: "Nothing is left to do today.",
});

/**
 * Where a record sits in the flow.
 *
 * Read from `verificationMethod`, which the three writes advance in order,
 * and which is exactly what the client's wizard resumes from. A record with
 * no method at all is treated as the start of the online path: something
 * created it, so the mode is settled, and the face scan is what comes next.
 */
const _nextStepFor = (record) => {
  if (!record) return NEXT_STEPS.CHOOSE_MODE;
  switch (record.verificationMethod) {
    case "qr":
    case "device":
      return NEXT_STEPS.FACE_SCAN;
    case "face":
      return NEXT_STEPS.LOCATION;
    case "location":
      return NEXT_STEPS.DONE;
    default:
      return NEXT_STEPS.FACE_SCAN;
  }
};

/**
 * The face-match score as a whole number, from whichever field holds it.
 *
 * `similarityPercentage` is already a percentage; `similarity` is a fraction.
 * Both are on the schema and the two writes use different ones.
 */
const _percentOf = (record) => {
  if (typeof record.similarityPercentage === "number") {
    return Math.round(record.similarityPercentage);
  }
  if (typeof record.similarity === "number") {
    return Math.round(record.similarity * 100);
  }
  return null;
};

/** One attendance record, as the model is shown it. */
const _brief = (record) => {
  if (!record) return null;
  return {
    id: String(record.id || record._id),
    type: record.type,
    verified: Boolean(record.verified),
    method: record.verificationMethod,
    device_name: record.extra?.deviceName || null,
    at: record.timestamp,
    has_location: record.latitude !== null && record.latitude !== undefined,
    address: record.address || null,
    // A percentage, not the raw score: the model relays this to a person, and
    // "97%" reads where "0.97" invites it to be explained.
    //
    // Two fields hold it because the two writes disagree: `checkIn` stores a
    // percentage and `registerFaceProfile` stores a fraction. Reconciled here
    // rather than in either of them, so no stored row changes meaning.
    similarity_percent: _percentOf(record),
  };
};

/**
 * What a person whose face attendance is shut has to do about it.
 *
 * Three states, three different next steps — register, wait, apply again —
 * which is why one generic refusal would not do. The wording lives here so
 * every refusal in a conversation says it the same way.
 */
const _FACE_GUIDANCE = Object.freeze({
  pending: "Their face registration is still awaiting approval.",
  rejected: "Their face registration was rejected; they can apply again.",
  notRegistered: "Their face is not registered yet, so they must apply first.",
});

/**
 * Whether face-verified attendance is open to this person, and why not.
 *
 * Carried in the status rather than left for a failed write to reveal: "your
 * registration is still awaiting approval" is something to say *before* the
 * camera opens, not after somebody has photographed their own face.
 */
const _faceGateFor = async (userId) => {
  const companyId = await resolveCompanyForUser(userId, null);
  const { allowed, status } = await faceRegistrationService.faceVerificationAllowed(
    userId,
    companyId,
  );
  return {
    allowed,
    status,
    // Said once, here, so every refusal in the conversation words it the same
    // way — and so the model has something to relay rather than compose.
    guidance: allowed ? null : _FACE_GUIDANCE[status] || _FACE_GUIDANCE.notRegistered,
  };
};

/**
 * The one employee a name means, or a refusal that lists the near misses.
 *
 * Stricter than the company search a read uses: an exact name, or a single
 * candidate, and nothing else counts. Reading the wrong person's attendance
 * is reading where somebody was and when, which is not a mistake to make on a
 * best guess.
 */
const _resolveEmployee = async (actor, name) => {
  const result = await userService.getAllUsers(
    { page: 0, limit: 10, search: name },
    actor,
  );
  const rows = result?.users || [];
  if (rows.length === 0) return { problem: `No employee matched "${name}".` };

  const ranked = rankByRelevance(rows, name, "fullName");
  const asked = foldForCompare(name);
  const exact = ranked.filter((row) => foldForCompare(row.fullName || "") === asked);

  if (exact.length === 1) return { user: exact[0] };
  if (ranked.length === 1) return { user: ranked[0] };

  return {
    problem:
      `"${name}" matches more than one employee: ` +
      `${ranked.slice(0, 5).map((row) => row.fullName).join(", ")}. ` +
      "Ask which one, and use their id.",
  };
};

// ───────────────────────────────────────────────────────────────────────────
// Going from one step to the next
// ───────────────────────────────────────────────────────────────────────────

const _follow = (tool) => ({ tool, arguments: {} });

/** A computer: no scanner, and no camera the liveness check runs on. */
const _isDesktop = (platform) => ["windows", "macos", "linux"].includes(String(platform || ""));

const SAY = Object.freeze({
  which: {
    en: "Are you at the office (offline), or checking in from somewhere else (online, by face)? I will take your attendance either way.",
    ar: "تمام، هسجّل حضورك. إنت في المكتب (أوفلاين) ولا بره المكتب (أونلاين، بالوش)؟",
  },
  done: {
    en: "Your attendance for today is recorded and complete.",
    ar: "حضورك النهاردة متسجّل وكامل.",
  },
  finished: {
    en: "Done. Your attendance for today is recorded.",
    ar: "تمام، حضورك النهاردة اتسجّل.",
  },
  scan: { en: "Scan the attendance code at the office.", ar: "امسح كود الحضور الموجود في المكتب." },
  scanAgain: {
    en: "That code has expired or was already used. Show a new one and scan it.",
    ar: "الكود ده انتهى أو اتستخدم قبل كده. اعرض كود جديد وامسحه.",
  },
  machine: {
    en: "You are on a computer, so I will use this enrolled machine instead of the code.",
    ar: "إنت على كمبيوتر، فهستخدم الجهاز المسجّل ده بدل الكود.",
  },
  face: { en: "Now your face: look into the camera.", ar: "دلوقتي الوش: بص في الكاميرا." },
  location: { en: "Last step: share your location.", ar: "آخر خطوة: شارك موقعك." },
  phone: {
    en: "The face check needs a phone's camera. Open BM on your phone and say \"check me in\"; it will carry on from this step.",
    ar: "خطوة الوش محتاجة كاميرا الموبايل. افتح BM على موبايلك وقول «حضّرني»، وهكمّل من نفس الخطوة.",
  },
  enrol: {
    en: "Your face is not registered yet, and this step needs it. Let's register it now: take a clear photo of your face.",
    ar: "وشك لسه مش مسجّل، والخطوة دي محتاجاه. نسجّله دلوقتي: خد صورة واضحة لوشك.",
  },
  enrolAgain: {
    en: "Your last face registration was rejected. Let's apply again: take a clear photo of your face.",
    ar: "طلب تسجيل وشك اللي فات اترفض. نقدّم من جديد: خد صورة واضحة لوشك.",
  },
  approvedNow: { en: "Your face is approved.", ar: "وشك اتوافق عليه." },
  nowCheckIn: {
    en: "Say \"check me in\" whenever you want to record your attendance.",
    ar: "قول «حضّرني» لما تحب تسجّل حضورك.",
  },
  approved: { en: "Your face is already registered and approved.", ar: "وشك متسجّل ومتوافق عليه بالفعل." },
});

/** Two texts, one after the other, in both languages. */
const _then = (...texts) => {
  const said = texts.filter(Boolean);
  return { en: said.map((text) => text.en).join(" "), ar: said.map((text) => text.ar).join(" ") };
};

/** Waiting for an approver, and what that leaves of today. */
const _waiting = ({ record, isApprover, justSent = false }) =>
  _then(
    justSent
      ? { en: "Your face is registered and the request was sent for approval.", ar: "وشك اتسجّل والطلب اتبعت للموافقة." }
      : { en: "Your face registration is still waiting for approval.", ar: "طلب تسجيل وشك لسه مستني الموافقة." },
    isApprover && {
      en: "A master, or somebody else with attendance permission, has to approve it.",
      ar: "لازم master أو حد تاني معاه صلاحية الحضور يوافق عليه.",
    },
    record
      ? {
          en: "Your office check-in for today is recorded; only the face and location steps are left.",
          ar: "حضورك من المكتب النهاردة اتسجّل، وفاضل خطوتين الوش والموقع.",
        }
      : { en: "Today's attendance is not recorded yet.", ar: "حضور النهاردة لسه ما اتسجّلش." },
    {
      en: "Once it is approved, say \"check me in\" and I will carry on.",
      ar: "أول ما يتوافق عليه قول «حضّرني» وهكمّل.",
    },
  );

/**
 * What follows a registration that is waiting. A master decides their own, so
 * they are asked there and then; anybody else is told who they wait for.
 *
 * @param {boolean} checkingIn  Whether to go on with today's attendance after.
 */
const _afterRequest = ({ actor, registrationId, record, isApprover, checkingIn = false, justSent = false }) =>
  actor?.isMaster && registrationId
    ? {
        next: {
          tool: "decide_face_registration",
          arguments: { registration_id: registrationId, approve: true, checking_in: checkingIn },
        },
      }
    : { say: _waiting({ record, isApprover, justSent }) };

/** Set by the application itself, so approving does not lose the check-in. */
const _CHECKING_IN = {
  name: "checking_in",
  type: PARAM_TYPES.BOOLEAN,
  description: "Leave out. check_in sets it.",
};

/**
 * What follows from here: `{ next, say }`, for a ToolOutcome.
 *
 * @param {object|null} record  Today's, as it stands now.
 * @param {string|null} mode    Only read while there is no record.
 */
const _onward = async ({ userId, actor, platform, record, mode = null, before = null }) => {
  const step = _nextStepFor(record);
  if (step === NEXT_STEPS.DONE) return { say: before || SAY.done };
  if (step === NEXT_STEPS.LOCATION) {
    return { next: _follow("submit_attendance_location"), say: _then(before, SAY.location) };
  }
  if (step === NEXT_STEPS.CHOOSE_MODE && mode === "offline") {
    return _isDesktop(platform)
      ? { next: _follow("check_in_with_device"), say: SAY.machine }
      : { next: _follow("check_in_offline"), say: SAY.scan };
  }
  if (step === NEXT_STEPS.CHOOSE_MODE && mode !== "online") return { say: SAY.which };

  // What is left is the face, which has to be registered and approved first.
  const companyId = await resolveCompanyForUser(userId, null);
  const { allowed, status } = await faceRegistrationService.faceVerificationAllowed(userId, companyId);
  if (allowed) {
    return _isDesktop(platform)
      ? { say: _then(before, SAY.phone) }
      : { next: _follow("submit_attendance_face"), say: _then(before, SAY.face) };
  }
  if (status === "pending") {
    const [isApprover, { id }] = await Promise.all([
      faceRegistrationService.canApproveForCompany(userId, companyId),
      faceRegistrationService.getMyStatus(userId),
    ]);
    return _afterRequest({ actor, registrationId: id, record, isApprover, checkingIn: true });
  }
  return {
    next: { tool: "register_my_face", arguments: { checking_in: true } },
    say: _then(before, status === "rejected" ? SAY.enrolAgain : SAY.enrol),
  };
};

const checkIn = ({ userId, actor, platform }) =>
  defineTool({
    name: "check_in",
    category: CATEGORY,
    description:
      "Takes the signed-in user's attendance for today, from wherever they " +
      "are in it to the end. Call this whenever they ask to check in or to " +
      "register their face. It opens the scanner, the camera and the location " +
      "on their device itself, one after the other, and registers their face " +
      "first if it is not registered. If they have not said where they are, " +
      "leave mode out and it asks.",
    parameters: [
      {
        name: "mode",
        description: "offline when they are at the office, online when they are anywhere else.",
        allowed: ["online", "offline"],
      },
      {
        name: "register_face",
        type: PARAM_TYPES.BOOLEAN,
        description: "True when they asked only to register their face.",
      },
    ],
    // Writes nothing itself. Every write it leads to is one the person makes at
    // the device.
    handler: async (call) => {
      if (call.getBool("register_face")) {
        return ToolOutcome.success({
          summary: "Registering their face",
          data: { next: "register_my_face" },
          next: _follow("register_my_face"),
          say: { en: "Take a clear photo of your face.", ar: "خد صورة واضحة لوشك." },
        });
      }
      const record = await attendanceService.getTodayAttendance(userId);
      const onward = await _onward({ userId, actor, platform, record, mode: call.getString("mode") });
      return ToolOutcome.success({
        summary: record ? `Checked in today (${record.type}, ${record.verificationMethod})` : "Checking in",
        data: {
          attended: Boolean(record),
          complete: _nextStepFor(record) === NEXT_STEPS.DONE,
          next: onward.next?.tool ?? null,
          today: _brief(record),
        },
        ...onward,
      });
    },
  });

const registerMyFace = ({ userId, actor }) =>
  defineTool({
    name: "register_my_face",
    category: CATEGORY,
    writes: true,
    // Asks for approval and grants nothing: an approver decides.
    risk: RISK.LOW,
    description:
      "Registers the signed-in user's own face for attendance and sends it for " +
      "approval. The device takes the photo. check_in leads here by itself.",
    parameters: [
      {
        name: "face",
        description: "The face the device registered.",
        type: PARAM_TYPES.DEVICE,
        device: DEVICE_STEPS.FACE_ENROLL,
        required: true,
        prompt: { en: "Take a clear photo of your face to register it.", ar: "خد صورة واضحة لوشك عشان نسجّله." },
      },
      _CHECKING_IN,
    ],
    // Settled before the camera opens: a face already waiting or approved has
    // nothing to be photographed for.
    prepare: async (call) => {
      const { id, status, companyId } = await faceRegistrationService.getMyStatus(userId);
      if (status === "approved") {
        return ToolOutcome.success({ summary: "Face already approved", data: { status }, say: SAY.approved });
      }
      if (status === "pending") {
        const [record, isApprover] = await Promise.all([
          attendanceService.getTodayAttendance(userId),
          faceRegistrationService.canApproveForCompany(userId, companyId),
        ]);
        return ToolOutcome.success({
          summary: "Face registration awaiting approval",
          data: { status },
          ..._afterRequest({
            actor,
            registrationId: id,
            record,
            isApprover,
            checkingIn: call.getBool("checking_in") === true,
          }),
        });
      }
      return call;
    },
    handler: async (call) => {
      const { registration } = await faceRegistrationService.requestRegistration(userId, {
        photo: call.arguments.face?.photo ?? null,
        withNotify: true,
      });
      const [record, isApprover] = await Promise.all([
        attendanceService.getTodayAttendance(userId),
        faceRegistrationService.canApproveForCompany(userId, registration.companyId),
      ]);
      return ToolOutcome.success({
        summary: "Face registration sent for approval",
        data: { status: registration.status },
        ..._afterRequest({
          actor,
          registrationId: registration.id,
          record,
          isApprover,
          checkingIn: call.getBool("checking_in") === true,
          justSent: true,
        }),
      });
    },
  });

// ───────────────────────────────────────────────────────────────────────────
// Reading
// ───────────────────────────────────────────────────────────────────────────

const attendanceStatus = ({ userId }) =>
  defineTool({
    name: "attendance_status",
    category: CATEGORY,
    description:
      "Where the signed-in user stands on today's attendance: whether it is " +
      "recorded, how far through the check-in they are, what the next step " +
      "is, and whether face attendance is open to them. For a question about " +
      "it. To take their attendance call check_in, which looks for itself.",
    handler: async () => {
      const [record, face] = await Promise.all([
        attendanceService.getTodayAttendance(userId),
        _faceGateFor(userId),
      ]);

      const next = _nextStepFor(record);
      const brief = _brief(record);

      return ToolOutcome.success({
        summary: record
          ? `Checked in today (${record.type}, ${record.verificationMethod})`
          : "Not checked in today",
        data: {
          attended: Boolean(record),
          complete: next === NEXT_STEPS.DONE,
          next_step: next,
          // Spelled out so the model does not have to know the order. The
          // wording is what the person should be asked for next.
          next_step_means: _STEP_MEANS[next],
          today: brief,
          face_attendance: face,
        },
      });
    },
  });

const listAttendance = ({ userId, actor }) =>
  defineTool({
    name: "list_attendance",
    category: CATEGORY,
    description:
      "Recorded attendance, newest first. Without an employee this is the " +
      "signed-in user's own; with one it is theirs, which needs authority " +
      "over their company. Name the employee and this searches for them — " +
      "do not list users first.",
    parameters: [
      {
        name: "employee_name",
        description: "Whose records to read. Leave out for your own.",
        type: PARAM_TYPES.STRING,
      },
      {
        name: "employee_id",
        description: "Whose records to read, by id, when the name was ambiguous.",
        type: PARAM_TYPES.STRING,
      },
      {
        name: "type",
        description: "Only online, or only offline.",
        type: PARAM_TYPES.STRING,
        allowed: ["online", "offline"],
      },
      {
        name: "from",
        description: "Earliest date, as YYYY-MM-DD.",
        type: PARAM_TYPES.STRING,
      },
      {
        name: "to",
        description: "Latest date, as YYYY-MM-DD.",
        type: PARAM_TYPES.STRING,
      },
      {
        name: "limit",
        description: "How many records, 1 to 50. Default 10.",
        type: PARAM_TYPES.INTEGER,
      },
    ],
    handler: async (call) => {
      let employeeId = call.getString("employee_id");
      const name = call.getString("employee_name");

      if (!employeeId && name) {
        const found = await _resolveEmployee(actor, name);
        if (found.problem) return ToolOutcome.failure(found.problem);
        employeeId = String(found.user.id || found.user._id);
      }

      const result = await attendanceService.getAttendances(userId, {
        page: 0,
        limit: call.getIntInRange("limit", { min: 1, max: 50, fallback: 10 }),
        type: call.getString("type") || undefined,
        startDate: call.getString("from") || undefined,
        endDate: call.getString("to") || undefined,
        employeeId: employeeId || undefined,
      });

      const rows = (result.attendances || []).map(_brief);
      return ToolOutcome.success({
        summary: `${rows.length} of ${result.pagination?.total ?? rows.length} records`,
        data: {
          records: rows,
          total: result.pagination?.total ?? rows.length,
          // Named so a reply can say whose these are without the model having
          // to remember what it asked for two steps ago.
          employee_id: employeeId || String(userId),
        },
      });
    },
  });

// ───────────────────────────────────────────────────────────────────────────
// The three steps
// ───────────────────────────────────────────────────────────────────────────

const checkInOffline = ({ userId, actor, platform }) =>
  defineTool({
    name: "check_in_offline",
    category: CATEGORY,
    writes: true,
    // Low because it writes the caller's own attendance for today, once: the
    // service refuses a second record, so the worst a mistaken call costs is
    // a record the person asked for anyway.
    risk: RISK.LOW,
    description:
      "Starts an offline check-in: the one taken at the office by scanning " +
      "the code on the wall. The device does the scanning — you do not " +
      "supply a code and cannot. Call this when they have said they are at " +
      "the office. A face scan and a location fix follow.",
    parameters: [
      {
        name: "qr_token",
        description: "The scanned office code.",
        type: PARAM_TYPES.DEVICE,
        device: DEVICE_STEPS.QR_TOKEN,
        required: true,
        prompt: SAY.scan,
      },
    ],
    handler: async (call) => {
      let record;
      try {
        record = await attendanceService.checkIn({ type: "offline", qrToken: call.arguments.qr_token }, userId);
      } catch (error) {
        // The code lives a minute and is used once, so this is ordinary.
        if (!/attendance QR token/i.test(error.message)) throw error;
        return ToolOutcome.failure(error.message, { next: _follow("check_in_offline"), say: SAY.scanAgain });
      }
      return ToolOutcome.success({
        summary: "Offline check-in recorded",
        data: { recorded: true, today: _brief(record), next_step: _nextStepFor(record) },
        ...(await _onward({ userId, actor, platform, record, before: { en: "The code was accepted.", ar: "الكود اتقبل." } })),
      });
    },
  });

const submitAttendanceFace = ({ userId, actor, platform }) =>
  defineTool({
    name: "submit_attendance_face",
    category: CATEGORY,
    writes: true,
    risk: RISK.LOW,
    description:
      "Records the face-verification step of a check-in. The device takes " +
      "the scan and checks it; you supply nothing. This is the first step of " +
      "an online check-in and the second step of an offline one. Check " +
      "attendance_status first: a person whose face registration is not " +
      "approved cannot use this, and the status says so.",
    parameters: [
      {
        name: "face_scan",
        description: "The result of the device's face check.",
        type: PARAM_TYPES.DEVICE,
        device: DEVICE_STEPS.FACE_SCAN,
        required: true,
        prompt: SAY.face,
      },
    ],
    handler: async (call) => {
      const scan = call.arguments.face_scan || {};
      const record = await attendanceService.registerFaceProfile(
        { similarity: scan.similarity, photo: scan.photo },
        userId,
      );
      return ToolOutcome.success({
        summary: `Face verified (${Math.round((scan.similarity ?? 0) * 100)}%)`,
        data: {
          recorded: true,
          today: _brief(record),
          next_step: _nextStepFor(record),
        },
        ...(await _onward({ userId, actor, platform, record, before: { en: "Your face matched.", ar: "وشك اتطابق." } })),
      });
    },
  });

const submitAttendanceLocation = ({ userId }) =>
  defineTool({
    name: "submit_attendance_location",
    category: CATEGORY,
    writes: true,
    risk: RISK.LOW,
    description:
      "Records the location step, which finishes a check-in. The device " +
      "reads the fix; you supply nothing. Call this last, after the face " +
      "scan.",
    parameters: [
      {
        name: "location",
        description: "Where the device is.",
        type: PARAM_TYPES.DEVICE,
        device: DEVICE_STEPS.LOCATION,
        required: true,
        prompt: SAY.location,
      },
    ],
    handler: async (call) => {
      const fix = call.arguments.location || {};
      const record = await attendanceService.registerLocation(
        { latitude: fix.latitude, longitude: fix.longitude, address: fix.address },
        userId,
      );
      return ToolOutcome.success({
        summary: fix.address ? `Checked in at ${fix.address}` : "Location recorded",
        data: {
          recorded: true,
          complete: true,
          today: _brief(record),
          next_step: NEXT_STEPS.DONE,
        },
        say: fix.address
          ? _then(SAY.finished, { en: `Location: ${fix.address}.`, ar: `الموقع: ${fix.address}.` })
          : SAY.finished,
      });
    },
  });

// ───────────────────────────────────────────────────────────────────────────
// The office side
// ───────────────────────────────────────────────────────────────────────────

const checkInWithDevice = ({ userId, actor, platform }) =>
  defineTool({
    name: "check_in_with_device",
    category: CATEGORY,
    writes: true,
    risk: RISK.LOW,
    description:
      "Starts an offline check-in proved by the enrolled machine the person " +
      "is working on, instead of by scanning the office code. This is the " +
      "desktop way in: a PC has no camera, so there is no code for it to " +
      "scan. Use it when they are at a computer rather than a phone, or when " +
      "scanning did not work. The client supplies the machine; you do not. " +
      "A face scan and a location fix follow, exactly as after a scan.",
    parameters: [
      {
        name: "device_id",
        description: "The enrolled machine this check-in comes from.",
        type: PARAM_TYPES.DEVICE,
        device: DEVICE_STEPS.DEVICE_IDENTITY,
        required: true,
        prompt: { en: "Confirm this is the machine you are working on.", ar: "أكّد إن ده الجهاز اللي بتشتغل عليه." },
      },
    ],
    handler: async (call) => {
      const record = await attendanceService.checkIn(
        { type: "offline", deviceId: call.arguments.device_id },
        userId,
      );
      return ToolOutcome.success({
        summary: `Checked in from ${record.extra?.deviceName || "this machine"}`,
        data: {
          recorded: true,
          // Named in the result so the model's sentence can say what vouched
          // for them. "Checked in" alone invites the next question.
          proved_by: "enrolled_device",
          device_name: record.extra?.deviceName || null,
          today: _brief(record),
          next_step: _nextStepFor(record),
        },
        ...(await _onward({
          userId,
          actor,
          platform,
          record,
          before: { en: "Your office check-in is recorded.", ar: "حضورك من المكتب اتسجّل." },
        })),
      });
    },
  });

/**
 * Whether the caller decides face registrations, for a gate: yes or no, never
 * a throw. Somebody with no company decides for none.
 */
const _decidesFaces = (userId) => async () => {
  try {
    return await faceRegistrationService.canApproveForCompany(userId, await resolveCompanyForUser(userId, null));
  } catch (_error) {
    return false;
  }
};

/** Whether they review face registrations. A master does for every company. */
const _reviewsFaces = ({ userId, actor }) => async () => Boolean(actor?.isMaster) || _decidesFaces(userId)();

const _NOT_AN_APPROVER =
  "The signed-in user does not review face registrations for a company. Tell them to ask whoever does.";

const listFaceRegistrations = ({ userId, actor }) =>
  defineTool({
    name: "list_face_registrations",
    category: CATEGORY,
    description:
      "Employees' face registrations waiting for the signed-in user's " +
      "approval, with each one's id. Their photos are put on the screen; you " +
      "cannot see them, so do not describe them.",
    parameters: [
      {
        name: "status",
        description: "Default pending.",
        allowed: ["pending", "approved", "rejected", "all"],
      },
    ],
    gate: _reviewsFaces({ userId, actor }),
    deniedReason: _NOT_AN_APPROVER,
    handler: async (call) => {
      const { registrations, pagination } = await faceRegistrationService.listForApprover(userId, {
        page: 0,
        limit: 20,
        status: call.getString("status") || "pending",
      });
      return ToolOutcome.success({
        summary: `${pagination.total} face registrations`,
        data: {
          total: pagination.total,
          registrations: registrations.map((row) => ({
            id: row.id,
            employee: row.user?.fullName || row.userId,
            status: row.status,
            requested_at: row.requestedAt,
            is_the_user: row.userId === String(userId),
            has_photo: Boolean(row.photo),
          })),
        },
        show: {
          files: registrations
            .filter((row) => row.photo)
            .map((row) => ({
              ...row.photo,
              shownFor: { type: "user", id: row.userId, title: row.user?.fullName || "" },
            })),
        },
      });
    },
  });

const decideFaceRegistration = ({ userId, actor, platform }) => {
  /** Their own face was just approved: on with the check-in, if that is why. */
  const afterOwn = async (call) => {
    if (!call.getBool("checking_in")) return { say: _then(SAY.approvedNow, SAY.nowCheckIn) };
    const record = await attendanceService.getTodayAttendance(userId);
    return _onward({ userId, actor, platform, record, mode: "online", before: SAY.approvedNow });
  };

  return defineTool({
    name: "decide_face_registration",
    category: CATEGORY,
    writes: true,
    // Decides whose face stands for whom.
    risk: RISK.HIGH,
    description:
      "Approves or rejects an employee's face registration, by the id " +
      "list_face_registrations gives. A rejection needs the user's reason. " +
      "Only a master can decide their own.",
    parameters: [
      { name: "registration_id", required: true, description: "From list_face_registrations." },
      { name: "approve", type: PARAM_TYPES.BOOLEAN, required: true, description: "True to approve, false to reject." },
      { name: "reason", description: "Why it is rejected, in the user's words." },
      _CHECKING_IN,
    ],
    gate: _reviewsFaces({ userId, actor }),
    deniedReason: _NOT_AN_APPROVER,
    // Pins the name, so the question says who it is about.
    prepare: async (call) => {
      const { registrations } = await faceRegistrationService.listForApprover(userId, { page: 0, limit: 100 });
      const row = registrations.find((candidate) => candidate.id === call.getString("registration_id"));
      if (!row) return ToolOutcome.failure("No face registration with that id is waiting. List them again.");
      const own = row.userId === String(userId);
      if (own && !actor?.isMaster) {
        return ToolOutcome.failure(
          "That is the user's own registration. A master, or somebody else with attendance permission, has to decide it.",
        );
      }
      if (!call.getBool("approve") && !call.getString("reason")) {
        return ToolOutcome.failure("A rejection needs a reason. Ask the user for it.");
      }
      return new ToolCall(call.tool, { ...call.arguments, employee: row.user?.fullName || row.userId, own });
    },
    confirmation: (call) => {
      const who = call.getString("employee");
      const reason = call.getString("reason");
      if (!call.getBool("approve")) {
        return {
          en: `Reject the face registration of ${who}? Reason: ${reason}`,
          ar: `أرفض تسجيل وش ${who}؟ السبب: ${reason}`,
        };
      }
      return call.arguments.own
        ? {
            en: "Your face registration is waiting for approval. You are a master, so you can approve it yourself. Approve it now?",
            ar: "طلب تسجيل وشك مستني الموافقة. وإنت master فتقدر توافق عليه بنفسك. أوافق عليه دلوقتي؟",
          }
        : {
            en: `Approve the face registration of ${who}? Check that the photo is theirs.`,
            ar: `أوافق على تسجيل وش ${who}؟ اتأكد إن الصورة بتاعته.`,
          };
    },
    handler: async (call) => {
      const { registration } = await faceRegistrationService.decide(userId, call.getString("registration_id"), {
        approve: call.getBool("approve"),
        reason: call.getString("reason"),
      });
      return ToolOutcome.success({
        summary: `Face registration ${registration.status}`,
        data: { status: registration.status, employee: call.getString("employee"), employee_was_told: !call.arguments.own },
        ...(call.arguments.own && registration.status === "approved" ? await afterOwn(call) : {}),
      });
    },
  });
};

const generateAttendanceQr = ({ userId }) =>
  defineTool({
    name: "generate_attendance_qr",
    category: CATEGORY,
    writes: true,
    // Low, and deliberately so: the token lasts a minute and can be used
    // once. The thing that keeps it from being a way to forge attendance is
    // the gate below, not a question asked afterwards.
    risk: RISK.LOW,
    description:
      "Mints the attendance code for the office: the one employees scan to " +
      "check in offline. It is single-use and expires in a minute. Only for " +
      "someone who runs attendance for the company.",
    gate: _decidesFaces(userId),
    deniedReason:
      "The signed-in user does not run attendance for a company, so they " +
      "cannot mint an attendance code. Tell them to ask whoever does.",
    confirmation: () =>
      "Generate an attendance code for the office? It can be scanned once " +
      "and expires in a minute.",
    handler: async () => {
      const session = await attendanceService.generateQrSession();
      return ToolOutcome.success({
        summary: "Attendance code generated",
        data: {
          // The token is what the client renders as a QR code. It is a
          // one-minute single-use string, which is why it travels in the
          // answer at all — there is nothing to leak that is still true by
          // the time anybody reads it.
          token: session.token,
          expires_at: session.expiresAt,
        },
      });
    },
  });

const buildAttendanceTools = (context) => [
  checkIn(context),
  registerMyFace(context),
  listFaceRegistrations(context),
  decideFaceRegistration(context),
  attendanceStatus(context),
  listAttendance(context),
  checkInOffline(context),
  checkInWithDevice(context),
  submitAttendanceFace(context),
  submitAttendanceLocation(context),
  generateAttendanceQr(context),
];

module.exports = {
  buildAttendanceTools,
  NEXT_STEPS,
  _nextStepFor,
  _brief,
};
