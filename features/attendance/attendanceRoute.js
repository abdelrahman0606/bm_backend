const express = require("express");

const router = express.Router();
const attendanceService = require("./attendanceService");
const faceRegistrationService = require("./faceRegistrationService");
const {
  validateQrGeneration,
  validateCheckIn,
  validateFaceProfileRegistration,
  validateLocationRegistration,
  validateFaceRegistrationRequest,
  validateFaceRegistrationDecision,
} = require("./attendanceValidator");
const {
  validatorMiddleware,
} = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");

// All routes require authentication
router.use(verifyAuthToken);

// Generate QR Code (Should ideally be restricted to Admin/HR roles)
router.post(
  "/qr",
  validateQrGeneration,
  validatorMiddleware,
  // TODO: Add role restriction middleware if available (e.g., restrictTo('admin', 'hr'))
  async (req, res, next) => {
    try {
      const qrData = await attendanceService.generateQrSession();
      res.status(201).json({
        success: true,
        data: qrData,
        message: "Attendance QR session generated successfully",
      });
    } catch (error) {
      next(error);
    }
  }
);

// Submit check-in (Offline or Online)
router.post(
  "/check-in",
  validateCheckIn,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const attendance = await attendanceService.checkIn(req.body, req.userId);
      res.status(201).json({
        success: true,
        data: attendance,
        message: "Attendance recorded successfully",
      });
    } catch (error) {
      next(error);
    }
  }
);

// Get today's attendance for the logged in user
router.get("/today", async (req, res, next) => {
  try {
    const attendance = await attendanceService.getTodayAttendance(req.userId);
    res.status(200).json({
      success: true,
      data: attendance ? { attended: true, attendance } : { attended: false },
      message: attendance ? "Attendance found for today" : "No attendance recorded for today",
    });
  } catch (error) {
    next(error);
  }
});

// Get all attendances (with pagination and filtering).
//
// `employeeId` reads somebody else's records, and the service authorizes it
// against the caller's grants on that employee's company.
router.get("/", async (req, res, next) => {
  try {
    const result = await attendanceService.getAttendances(
      req.userId,
      req.query
    );
    res.status(200).json({
      success: true,
      data: result.attendances,
      pagination: result.pagination,
      message: "Attendances fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

// Register face profile
router.post(
  "/face-profile",
  validateFaceProfileRegistration,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const attendance = await attendanceService.registerFaceProfile(req.body, req.userId);
      res.status(200).json({
        success: true,
        data: attendance,
        message: "Attendance recorded successfully",
      });
    } catch (error) {
      next(error);
    }
  }
);

// Register location
router.post(
  "/location",
  validateLocationRegistration,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const attendance = await attendanceService.registerLocation(req.body, req.userId);
      res.status(200).json({
        success: true,
        data: attendance,
        message: "Attendance recorded successfully",
      });
    } catch (error) {
      next(error);
    }
  }
);

// --------------------------------------------------------------------------
// Face registration approval
//
// Every handler takes the acting user from req.userId, which the verified
// token produced. None of them reads an identity from the body.
// --------------------------------------------------------------------------

// Where my own registration stands.
router.get("/face-registration/me", async (req, res, next) => {
  try {
    const status = await faceRegistrationService.getMyStatus(
      req.userId,
      req.query.companyId
    );
    res.status(200).json({
      success: true,
      data: status,
      message: "Face registration status fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

// Apply to register, or re-apply after a rejection.
router.post(
  "/face-registration/request",
  validateFaceRegistrationRequest,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const result = await faceRegistrationService.requestRegistration(
        req.userId,
        req.body
      );
      res.status(result.created ? 201 : 200).json({
        success: true,
        data: result.registration,
        notified: result.notified,
        message: result.created
          ? "Face registration request submitted for approval"
          : "Face registration request is already awaiting approval",
      });
    } catch (error) {
      next(error);
    }
  }
);

// How many are waiting on me. Its own endpoint so a badge is one cheap call.
router.get("/face-registration/pending-count", async (req, res, next) => {
  try {
    const result = await faceRegistrationService.pendingCountForApprover(
      req.userId,
      req.query.companyId
    );
    res.status(200).json({
      success: true,
      data: result,
      message: "Pending face registration count fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

// The queue I may decide.
router.get("/face-registrations", async (req, res, next) => {
  try {
    const result = await faceRegistrationService.listForApprover(
      req.userId,
      req.query
    );
    res.status(200).json({
      success: true,
      data: result.registrations,
      companyId: result.companyId,
      pagination: result.pagination,
      message: "Face registrations fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

// Decide one. The id is checked against the company the record belongs to,
// not against anything the caller sent.
router.patch(
  "/face-registrations/:id/decision",
  validateFaceRegistrationDecision,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const result = await faceRegistrationService.decide(
        req.userId,
        req.params.id,
        req.body
      );
      res.status(200).json({
        success: true,
        data: result.registration,
        notified: result.notified,
        message: `Face registration ${result.registration.status}`,
      });
    } catch (error) {
      next(error);
    }
  }
);

// Put a decided one back in the queue, so it can be decided again. Its own
// route rather than a flag on the decision, because the decision's guard on
// "pending" is what keeps two approvers from racing and is not worth
// loosening for a correction.
router.patch("/face-registrations/:id/reopen", async (req, res, next) => {
  try {
    const result = await faceRegistrationService.reopen(
      req.userId,
      req.params.id,
      req.body
    );
    res.status(200).json({
      success: true,
      data: result.registration,
      notified: result.notified,
      message: "Face registration reopened for another decision",
    });
  } catch (error) {
    next(error);
  }
});

// --------------------------------------------------------------------------
// One employee's face registration, read and revoked by an approver.
//
// The member page needs both: where this person stands, and a way to take a
// stored face away again. Authority is the same as the queue's - a grant on
// the company, its creator, or master - and it is checked in the service.
// --------------------------------------------------------------------------

router.get("/face-registration/user/:userId", async (req, res, next) => {
  try {
    const status = await faceRegistrationService.getStatusForUser(
      req.userId,
      req.params.userId,
      req.query.companyId
    );
    res.status(200).json({
      success: true,
      data: status,
      message: "Face registration status fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

router.delete("/face-registration/user/:userId", async (req, res, next) => {
  try {
    const result = await faceRegistrationService.revokeForUser(
      req.userId,
      req.params.userId,
      { ...req.body, companyId: req.body?.companyId ?? req.query.companyId }
    );
    res.status(200).json({
      success: true,
      data: result.registration,
      faceProfileRemoved: result.faceProfileRemoved,
      notified: result.notified,
      message: "Registered face removed",
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
