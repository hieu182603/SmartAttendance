import { Router } from "express";
import { FaceController } from "./face.controller.js";
import { authMiddleware } from "../../middleware/auth.middleware.js";
import { requireMinimumRole, ROLES } from "../../middleware/role.middleware.js";
import multer from "multer";
import rateLimit from "express-rate-limit";

const faceRouter = Router();

// Apply auth middleware to all routes
faceRouter.use(authMiddleware);

// Chỉ cho phép nhân viên trở lên sử dụng tính năng AI (chặn TRIAL)
faceRouter.use(requireMinimumRole(ROLES.EMPLOYEE));

// Rate limiting for face operations (prevent abuse)
const faceRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: "Too many face recognition requests, please try again later.",
  standardHeaders: true,
  legacyHeaders: false,
});

// Stricter limit for the OTP fallback (6-digit code), per user when known.
const otpFallbackRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  validate: { keyGeneratorIpFallback: false },
  keyGenerator: (req) => req.user?.userId?.toString() || req.ip,
  message: { success: false, message: "Thử OTP quá nhiều lần, vui lòng đợi 15 phút." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Configure multer for multiple file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB per file
    files: 10, // Maximum 10 files
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed"), false);
    }
  },
});

// Multer instance for liveness routes where we only need fields (image as data URL)
const livenessUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB image
    fieldSize: 8 * 1024 * 1024, // data URL fields (base64 of a 5MB image)
    files: 1,
  },
});

faceRouter.post(
  "/upload",
  faceRateLimit,
  upload.single("image"),
  FaceController.uploadSingleImage
);

/**
 * @route   POST /api/face/register
 * @desc    Register user face with 5-7 images
 * @access  Private
 */
faceRouter.post(
  "/register",
  faceRateLimit,
  upload.array("images", 10),
  FaceController.registerFace
);

/**
 * @route   POST /api/face/liveness/session
 * @desc    Create liveness verification session
 * @access  Private
 */
faceRouter.post(
  "/liveness/session",
  faceRateLimit,
  FaceController.createLivenessSession
);

/**
 * @route   POST /api/face/liveness/baseline/:sessionId
 * @desc    Capture baseline pose for liveness challenge
 * @access  Private
 */
faceRouter.post(
  "/liveness/baseline/:sessionId",
  faceRateLimit,
  livenessUpload.single("image"),
  FaceController.captureLivenessBaseline
);

/**
 * @route   POST /api/face/liveness/verify/:sessionId
 * @desc    Verify liveness challenge response
 * @access  Private
 */
faceRouter.post(
  "/liveness/verify/:sessionId",
  faceRateLimit,
  livenessUpload.single("image"),
  FaceController.verifyLivenessResponse
);

/**
 * @route   GET /api/face/status
 * @desc    Get user face registration status
 * @access  Private
 */
faceRouter.get("/status", faceRateLimit, FaceController.getFaceStatus);

/**
 * @route   PUT /api/face/register
 * @desc    Update user face data
 * @access  Private
 */
faceRouter.put(
  "/register",
  faceRateLimit,
  upload.array("images", 10),
  FaceController.updateFace
);

/**
 * @route   DELETE /api/face/register
 * @desc    Delete user face data
 * @access  Private
 */
faceRouter.delete("/register", faceRateLimit, FaceController.deleteFace);

/**
 * @route   DELETE /api/face/consent
 * @desc    Withdraw biometric consent and delete face data (NĐ 13/2023/NĐ-CP right to withdraw)
 * @access  Private
 */
faceRouter.delete("/consent", faceRateLimit, FaceController.withdrawConsent);

/**
 * @route   POST /api/face/scan
 * @desc    REMOVED — returns 410. Use /api/attendance/checkin|checkout and /api/face/register.
 * @access  Private
 */
faceRouter.post("/scan", FaceController.scanFace);

/**
 * @route   POST /api/face/verify-fallback-otp
 * @desc    Xác minh OTP fallback khi face scan thất bại 3 lần và ghi chấm công
 * @access  Private
 */
faceRouter.post("/verify-fallback-otp", otpFallbackRateLimit, FaceController.verifyFaceFallbackOtp);

export { faceRouter };
























