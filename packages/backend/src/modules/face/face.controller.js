import {
  FaceService,
  AIServiceUnavailableError,
  FaceNotDetectedError,
  MultipleFacesError,
  PoorImageQualityError,
  FaceVerificationFailedError,
  AIServiceTimeoutError,
  AIServiceError,
} from "./face.service.js";
import {
  FACE_RECOGNITION_CONFIG,
} from "../../config/app.config.js";
import { aiServiceClient } from "../../utils/aiServiceClient.js";
import FormData from "form-data";
import axios from "axios";
import { redisGet, redisDel } from "../../config/redis.js";
import { OtpModel } from "../otp/otp.model.js";
import { UserModel } from "../users/user.model.js";
import crypto from "node:crypto";
import { LogService } from "../logs/log.service.js";
import { uploadFaceImage } from "../../utils/cloudinary.js";
import { getClientIpAddress } from "../../utils/client-ip.util.js";
import { AttendanceModel } from "../attendance/attendance.model.js";
import { deleteFaceImages } from "../../utils/cloudinary.js";
import {
  isAllowedFaceImageUrl,
  cloudinaryPublicIdFromUrl,
} from "./face-identity.util.js";
import {
  processCheckIn,
  processCheckOut,
  getDateOnly,
} from "../attendance/attendance.service.js";

const faceFailKey = (userId) => `face_fail:${userId}`;
const faceFailImagesKey = (userId) => `face_fail_images:${userId}`;
const faceMismatchResponse = (res, error) =>
  res.status(403).json({
    success: false,
    errorCode: "FACE_MISMATCH",
    message: error.message,
  });

const EARLY_CHECKOUT_REASONS = ["machine_issue", "personal_emergency", "manager_request"];

export class FaceController {
  /**
   * Upload a single face image to Cloudinary (for mini-programs that upload one-by-one)
   * POST /api/face/upload
   */
  static async uploadSingleImage(req, res) {
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, message: "No image file provided" });
      }
      const result = await uploadFaceImage(req.file.buffer);
      return res.status(200).json({
        success: true,
        fileUrl: result.url,
        publicId: result.publicId
      });
    } catch (error) {
      console.error("Upload face image error:", error);
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  /**
   * Register user face with multiple images
   * POST /api/face/register
   */
  static async registerFace(req, res) {
    // Temporary uploads from /api/face/upload; deleted once registration ends
    // (the service stores its own copy when registration succeeds).
    let sourceImagePublicIds = [];
    try {
      const userId = req.user.userId;
      let files = req.files;
      const { faceImages, liveness_success, liveness_passed, liveness_confidence, liveness_challenge, consent_given, consent_channel } = req.body;

      // NĐ 13/2023: require explicit consent for biometric data
      if (!consent_given || consent_given === 'false') {
        return res.status(400).json({
          success: false,
          errorCode: "CONSENT_REQUIRED",
          message: "Bạn cần đồng ý với chính sách thu thập dữ liệu sinh trắc học trước khi đăng ký khuôn mặt.",
        });
      }

      if (faceImages && Array.isArray(faceImages) && faceImages.length > 0) {
        try {
          // SSRF guard: only images our own Cloudinary account served (POST /api/face/upload).
          const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
          for (const url of faceImages) {
            if (!isAllowedFaceImageUrl(url, cloudName)) {
              throw new Error("URL ảnh không hợp lệ (chỉ chấp nhận ảnh tải lên qua /api/face/upload)");
            }
          }
          sourceImagePublicIds = faceImages.map(cloudinaryPublicIdFromUrl).filter(Boolean);

          files = await Promise.all(faceImages.map(async (url, idx) => {
            const response = await axios.get(url, {
              responseType: 'arraybuffer',
              timeout: 10000,
              maxContentLength: 10 * 1024 * 1024,
              maxRedirects: 0,
            });
            return {
              buffer: Buffer.from(response.data),
              originalname: `face_${idx}.jpg`,
              mimetype: 'image/jpeg'
            };
          }));
        } catch (downloadErr) {
          console.error("Failed to download face images from URLs:", downloadErr);
          if (sourceImagePublicIds.length > 0) {
            deleteFaceImages(sourceImagePublicIds).catch(() => {});
          }
          return res.status(400).json({
            success: false,
            message: "Không tải được một số ảnh từ link đã gửi.",
          });
        }
      }

      if (!files || files.length === 0) {
        return res.status(400).json({
          success: false,
          message: `No images provided. Please upload ${FACE_RECOGNITION_CONFIG.MIN_REGISTRATION_IMAGES}-${FACE_RECOGNITION_CONFIG.MAX_REGISTRATION_IMAGES} face images.`,
        });
      }

      // Prepare liveness data if provided
      const livenessData = liveness_success !== undefined || liveness_passed !== undefined ? {
        liveness_success: liveness_success === 'true' || liveness_success === true,
        liveness_passed: liveness_passed === 'true' || liveness_passed === true,
        liveness_confidence: parseFloat(liveness_confidence) || 0,
        liveness_challenge: liveness_challenge || '',
      } : null;

      const faceService = new FaceService();
      let result;
      try {
        result = await faceService.registerUserFace(userId, files, livenessData, {
          requireMatchExisting: true,
        });
      } finally {
        if (sourceImagePublicIds.length > 0) {
          deleteFaceImages(sourceImagePublicIds).catch((err) =>
            console.error("Failed to delete temporary face uploads:", err)
          );
        }
      }

      // Save consent record (NĐ 13/2023)
      await UserModel.findByIdAndUpdate(userId, {
        "faceData.consent.given": true,
        "faceData.consent.givenAt": new Date(),
        "faceData.consent.version": "1.0",
        "faceData.consent.channel": ["web", "mobile", "lark"].includes(consent_channel)
          ? consent_channel
          : "web",
      });

      return res.status(200).json({
        success: true,
        message: "Face registered successfully",
        data: result,
      });
    } catch (error) {
      console.error("Face registration error:", error);

      // Handle validation errors
      if (error.message.includes("Minimum") || error.message.includes("Maximum")) {
        return res.status(400).json({
          success: false,
          errorCode: "VALIDATION_ERROR",
          message: error.message,
        });
      }

      // Handle specific error types with error codes
      if (error instanceof FaceVerificationFailedError) {
        return faceMismatchResponse(res, error);
      }

      if (error instanceof FaceNotDetectedError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "NO_FACE_DETECTED",
          message: error.message,
          details: error.details || null,
        });
      }

      if (error instanceof MultipleFacesError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "MULTIPLE_FACES",
          message: error.message,
          details: error.details || null,
        });
      }

      if (error instanceof PoorImageQualityError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "POOR_IMAGE_QUALITY",
          message: error.message,
          details: error.details || null,
        });
      }

      if (error instanceof AIServiceUnavailableError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "AI_SERVICE_UNAVAILABLE",
          message: "Face recognition service is currently unavailable. Please try again later.",
          details: error.details || null,
        });
      }

      if (error instanceof AIServiceTimeoutError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "AI_SERVICE_TIMEOUT",
          message: "Face recognition service request timeout. Please try again.",
          details: error.details || null,
        });
      }

      if (error instanceof AIServiceError) {
        return res.status(error.statusCode || 500).json({
          success: false,
          errorCode: error.errorCode || "AI_SERVICE_ERROR",
          message: error.message,
          details: error.details || null,
        });
      }

      // Generic error fallback
      return res.status(500).json({
        success: false,
        errorCode: "AI_SERVICE_ERROR",
        message: error.message || "Failed to register face",
      });
    }
  }

  /**
   * Get user face registration status
   * GET /api/face/status
   */
  static async getFaceStatus(req, res) {
    try {
      const userId = req.user.userId;
      const faceService = new FaceService();
      const status = await faceService.getFaceStatus(userId);

      return res.status(200).json({
        success: true,
        data: status,
      });
    } catch (error) {
      console.error("Get face status error:", error);
      return res.status(500).json({
        success: false,
        errorCode: "AI_SERVICE_ERROR",
        message: error.message || "Failed to get face status",
      });
    }
  }

  /**
   * Update user face data
   * PUT /api/face/register
   */
  static async updateFace(req, res) {
    try {
      const userId = req.user.userId;
      const files = req.files;
      const mode = req.body.mode || "replace"; // replace, append, refresh

      // NĐ 13/2023: updating biometric data needs a consent on record.
      const consentUser = await UserModel.findById(userId).select("faceData.consent").lean();
      if (!consentUser?.faceData?.consent?.given) {
        return res.status(400).json({
          success: false,
          errorCode: "CONSENT_REQUIRED",
          message: "Bạn cần đồng ý với chính sách thu thập dữ liệu sinh trắc học trước khi cập nhật khuôn mặt.",
        });
      }
      const { liveness_success, liveness_passed, liveness_confidence, liveness_challenge } = req.body;

      if (!files || files.length === 0) {
        return res.status(400).json({
          success: false,
          message: "No images provided",
        });
      }

      // Prepare liveness data if provided
      const livenessData = liveness_success !== undefined || liveness_passed !== undefined ? {
        liveness_success: liveness_success === 'true' || liveness_success === true,
        liveness_passed: liveness_passed === 'true' || liveness_passed === true,
        liveness_confidence: parseFloat(liveness_confidence) || 0,
        liveness_challenge: liveness_challenge || '',
      } : null;

      const faceService = new FaceService();
      const result = await faceService.updateUserFace(userId, files, mode, livenessData);

      return res.status(200).json({
        success: true,
        message: "Face data updated successfully",
        data: result,
      });
    } catch (error) {
      console.error("Face update error:", error);

      // Handle specific error types with error codes
      if (error instanceof FaceVerificationFailedError) {
        return faceMismatchResponse(res, error);
      }

      if (error instanceof FaceNotDetectedError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "NO_FACE_DETECTED",
          message: error.message,
          details: error.details || null,
        });
      }

      if (error instanceof MultipleFacesError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "MULTIPLE_FACES",
          message: error.message,
          details: error.details || null,
        });
      }

      if (error instanceof PoorImageQualityError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "POOR_IMAGE_QUALITY",
          message: error.message,
          details: error.details || null,
        });
      }

      if (error instanceof AIServiceUnavailableError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "AI_SERVICE_UNAVAILABLE",
          message: "Face recognition service is currently unavailable. Please try again later.",
          details: error.details || null,
        });
      }

      if (error instanceof AIServiceTimeoutError) {
        return res.status(error.statusCode).json({
          success: false,
          errorCode: error.errorCode || "AI_SERVICE_TIMEOUT",
          message: "Face recognition service request timeout. Please try again.",
          details: error.details || null,
        });
      }

      if (error instanceof AIServiceError) {
        return res.status(error.statusCode || 500).json({
          success: false,
          errorCode: error.errorCode || "AI_SERVICE_ERROR",
          message: error.message,
          details: error.details || null,
        });
      }

      // Generic error fallback
      return res.status(500).json({
        success: false,
        errorCode: "AI_SERVICE_ERROR",
        message: error.message || "Failed to update face data",
      });
    }
  }

  /**
   * Delete user face data
   * DELETE /api/face/register
   */
  static async deleteFace(req, res) {
    try {
      const userId = req.user.userId;
      const faceService = new FaceService();
      await faceService.deleteUserFace(userId);

      return res.status(200).json({
        success: true,
        message: "Face data deleted successfully",
      });
    } catch (error) {
      console.error("Face deletion error:", error);
      return res.status(500).json({
        success: false,
        errorCode: "AI_SERVICE_ERROR",
        message: error.message || "Failed to delete face data",
      });
    }
  }

  /**
   * Withdraw biometric consent and delete face data (NĐ 13/2023/NĐ-CP)
   * DELETE /api/face/consent
   */
  static async withdrawConsent(req, res) {
    try {
      const userId = req.user.userId;
      const faceService = new FaceService();
      await faceService.deleteUserFace(userId);

      await UserModel.findByIdAndUpdate(userId, {
        "faceData.consent.given": false,
        "faceData.consent.withdrawnAt": new Date(),
      });

      return res.status(200).json({
        success: true,
        message: "Đã rút lại đồng ý và xóa dữ liệu sinh trắc học thành công.",
      });
    } catch (error) {
      console.error("Consent withdrawal error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to withdraw consent",
      });
    }
  }

  /**
   * Create liveness verification session
   * POST /api/face/liveness/session
   */
  static async createLivenessSession(req, res) {
    try {
      const aiResponse = await aiServiceClient.createLivenessSession();
      return res.status(200).json(aiResponse.data || aiResponse);
    } catch (error) {
      console.error("Create liveness session error:", error);
      return res.status(500).json({
        success: false,
        errorCode: "LIVENESS_ERROR",
        message: "Không thể khởi tạo phiên xác thực khuôn mặt",
      });
    }
  }

  /**
   * Helper to convert data URL string to Buffer
   */
  static dataUrlToBuffer(dataUrl) {
    if (!dataUrl || typeof dataUrl !== "string") {
      return null;
    }

    const matches = dataUrl.match(/^data:(.*?);base64,(.*)$/);
    if (!matches || matches.length < 3) {
      return null;
    }

    const mimeType = matches[1] || "image/jpeg";
    const base64Data = matches[2];
    const buffer = Buffer.from(base64Data, "base64");

    return { buffer, mimeType };
  }

  /**
   * Capture baseline pose for liveness challenge
   * POST /api/face/liveness/baseline/:sessionId
   */
  static async captureLivenessBaseline(req, res) {
    const { sessionId } = req.params;

    try {
      let imageBuffer = null;
      let mimeType = "image/jpeg";

      // Prefer uploaded file buffer if available
      if (req.file && req.file.buffer) {
        imageBuffer = req.file.buffer;
        mimeType = req.file.mimetype || mimeType;
      } else if (req.body && req.body.image) {
        const parsed = FaceController.dataUrlToBuffer(req.body.image);
        if (!parsed) {
          return res.status(400).json({
            success: false,
            errorCode: "INVALID_IMAGE",
            message: "Định dạng ảnh không hợp lệ",
          });
        }
        imageBuffer = parsed.buffer;
        mimeType = parsed.mimeType;
      }

      if (!imageBuffer) {
        return res.status(400).json({
          success: false,
          errorCode: "INVALID_IMAGE",
          message: "Không tìm thấy dữ liệu ảnh để xác thực",
        });
      }

      const formData = new FormData();
      formData.append("image", imageBuffer, {
        filename: "liveness-baseline.jpg",
        contentType: mimeType,
      });

      const aiResponse = await aiServiceClient.captureLivenessBaseline(
        sessionId,
        formData
      );

      return res.status(200).json(aiResponse.data || aiResponse);
    } catch (error) {
      console.error("Capture liveness baseline error:", error);
      return res.status(500).json({
        success: false,
        errorCode: "LIVENESS_ERROR",
        message: "Không thể chụp baseline cho xác thực khuôn mặt",
      });
    }
  }

  /**
   * Verify liveness challenge response
   * POST /api/face/liveness/verify/:sessionId
   */
  static async verifyLivenessResponse(req, res) {
    const { sessionId } = req.params;

    try {
      let imageBuffer = null;
      let mimeType = "image/jpeg";

      if (req.file && req.file.buffer) {
        imageBuffer = req.file.buffer;
        mimeType = req.file.mimetype || mimeType;
      } else if (req.body && req.body.image) {
        const parsed = FaceController.dataUrlToBuffer(req.body.image);
        if (!parsed) {
          return res.status(400).json({
            success: false,
            errorCode: "INVALID_IMAGE",
            message: "Định dạng ảnh không hợp lệ",
          });
        }
        imageBuffer = parsed.buffer;
        mimeType = parsed.mimeType;
      }

      if (!imageBuffer) {
        return res.status(400).json({
          success: false,
          errorCode: "INVALID_IMAGE",
          message: "Không tìm thấy dữ liệu ảnh để xác thực",
        });
      }

      const formData = new FormData();
      formData.append("image", imageBuffer, {
        filename: "liveness-verify.jpg",
        contentType: mimeType,
      });

      const aiResponse = await aiServiceClient.verifyLivenessResponse(
        sessionId,
        formData
      );

      return res.status(200).json(aiResponse.data || aiResponse);
    } catch (error) {
      console.error("Verify liveness response error:", error);
      return res.status(500).json({
        success: false,
        errorCode: "LIVENESS_ERROR",
        message: "Không thể xác thực liveness",
      });
    }
  }

  // ==========================================================================
  // UNIFIED FACE SCAN (POST /api/face/scan) — REMOVED
  // ==========================================================================

  /**
   * POST /api/face/scan (removed)
   *
   * This endpoint used to auto-register a face without biometric consent and
   * record attendance without GPS/geofence checks. No client uses it; all
   * attendance goes through /api/attendance/checkin|checkout and registration
   * through /api/face/register. Kept as 410 so old callers get a clear answer.
   */
  static async scanFace(req, res) {
    return res.status(410).json({
      success: false,
      errorCode: "ENDPOINT_REMOVED",
      message:
        "Endpoint /api/face/scan đã ngừng hoạt động. Dùng /api/attendance/checkin hoặc /api/attendance/checkout để chấm công, và /api/face/register để đăng ký khuôn mặt.",
    });
  }

  /**
   * Verify face fallback OTP and record attendance
   * POST /api/face/verify-fallback-otp
   * Body: { otp: string, latitude: number, longitude: number, accuracy?: number,
   *         earlyCheckoutReason?: string }
   *
   * The OTP only replaces the face check. GPS / geofence, leave, shift and
   * work-hour rules still apply through processCheckIn / processCheckOut.
   * The OTP is consumed only when attendance is actually recorded, so the user
   * can retry (e.g. after moving inside the office geofence).
   */
  static async verifyFaceFallbackOtp(req, res) {
    try {
      const userId = req.user.userId;
      const {
        otp,
        latitude: latRaw,
        longitude: lonRaw,
        accuracy: accRaw,
        earlyCheckoutReason,
      } = req.body || {};

      if (!otp || typeof otp !== "string" || otp.trim().length !== 6) {
        return res.status(400).json({ success: false, message: "OTP không hợp lệ (cần 6 chữ số)" });
      }

      const latitude = latRaw === undefined || latRaw === null || latRaw === "" ? NaN : Number(latRaw);
      const longitude = lonRaw === undefined || lonRaw === null || lonRaw === "" ? NaN : Number(lonRaw);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return res.status(400).json({
          success: false,
          code: "LOCATION_REQUIRED",
          message: "Cần bật định vị (GPS) để chấm công bằng OTP.",
        });
      }
      const accuracy = accRaw === undefined || accRaw === null || accRaw === "" ? null : Number(accRaw);

      if (earlyCheckoutReason && !EARLY_CHECKOUT_REASONS.includes(earlyCheckoutReason)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_REASON",
          message: "Lý do check-out sớm không hợp lệ",
        });
      }

      const otpRecord = await OtpModel.findOne({ userId, purpose: "face_fallback" }).sort({ createdAt: -1 });
      if (!otpRecord) {
        return res.status(400).json({ success: false, message: "OTP không tìm thấy. Vui lòng thử lại." });
      }
      if (new Date() > otpRecord.expiresAt) {
        await OtpModel.deleteMany({ userId, purpose: "face_fallback" });
        return res.status(400).json({ success: false, message: "OTP đã hết hạn. Vui lòng quét mặt lại." });
      }
      if (otpRecord.attempts >= 5) {
        await OtpModel.deleteMany({ userId, purpose: "face_fallback" });
        return res.status(429).json({ success: false, message: "Nhập sai quá nhiều lần. Vui lòng thử lại." });
      }

      const otpBuf = Buffer.from(otpRecord.code);
      const inputBuf = Buffer.from(otp.trim());
      if (otpBuf.length !== inputBuf.length || !crypto.timingSafeEqual(otpBuf, inputBuf)) {
        otpRecord.attempts = (otpRecord.attempts || 0) + 1;
        await otpRecord.save();
        return res.status(400).json({ success: false, message: "OTP không đúng" });
      }

      // OTP đúng — chấm công qua luồng chuẩn (GPS, geofence, ca làm...), chỉ bỏ bước so khuôn mặt.
      const failedFaceImages = (await redisGet(faceFailImagesKey(userId))) || [];
      const today = await AttendanceModel.findOne({ userId, date: getDateOnly() })
        .select("checkIn checkOut approvalStatus")
        .lean();
      const action =
        today?.checkIn && !today.checkOut && today.approvalStatus !== "REJECTED"
          ? "check_out"
          : "check_in";

      const options = { faceBypass: "otp", failedFaceImages };
      const result =
        action === "check_out"
          ? await processCheckOut(userId, latitude, longitude, accuracy, null, earlyCheckoutReason || null, options)
          : await processCheckIn(userId, latitude, longitude, accuracy, null, options);

      if (!result.success) {
        // Không xóa OTP: người dùng có thể thử lại (vd. di chuyển vào vùng công ty).
        return res.status(result.code === "ALREADY_CHECKED_IN" ? 409 : 400).json({
          success: false,
          action,
          code: result.code,
          message: result.error,
          data: result.data,
        });
      }

      await OtpModel.deleteMany({ userId, purpose: "face_fallback" });
      await redisDel(faceFailKey(userId));
      await redisDel(faceFailImagesKey(userId));

      await LogService.createLog({
        userId,
        action: "face_fallback_otp_success",
        entityType: "face_recognition",
        details: {
          description: "Attendance verified by OTP fallback after face verification failures",
          attendanceRecorded: true,
          attendanceAction: action,
          failedImageCount: failedFaceImages.length,
        },
        ipAddress: getClientIpAddress(req),
        userAgent: req.headers["user-agent"],
        status: "success",
      });

      return res.status(200).json({
        success: true,
        status: "verified",
        attendanceRecorded: true,
        action,
        message: result.message,
        data: result.data,
      });
    } catch (error) {
      console.error("verifyFaceFallbackOtp error:", error);
      return res.status(500).json({ success: false, message: "Lỗi server. Vui lòng thử lại." });
    }
  }

}

