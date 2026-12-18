/**
 * Face verification policy for check-in / check-out.
 *
 * Rules (safe by default):
 * - A user WITHOUT a registered face is not blocked here (GPS-only), so
 *   companies can roll face enrollment out gradually.
 * - A user WITH a registered face:
 *   - Wrong face (match=false)            → always blocked, whatever the config.
 *   - Spoof detected                      → always blocked.
 *   - Image has no face / many faces /
 *     poor quality                        → always blocked (counts as a failed
 *                                           attempt so the OTP fallback still
 *                                           kicks in after N failures).
 *   - No photo sent                       → blocked unless REQUIRE_FACE_VERIFICATION=false.
 *   - AI service down / timeout / error   → blocked unless REQUIRE_FACE_VERIFICATION=false.
 *
 * REQUIRE_FACE_VERIFICATION=false is now an explicit opt-out that only allows
 * GPS-only attendance when the photo is missing or the AI service is unreachable.
 * It can no longer let a mismatched face through.
 */

import {
  SpoofDetectedError,
  FaceNotDetectedError,
  MultipleFacesError,
  PoorImageQualityError,
} from "../face/face.service.js";

const IMAGE_PROBLEM_ERRORS = [FaceNotDetectedError, MultipleFacesError, PoorImageQualityError];

const actionLabel = (action) => (action === "check_out" ? "check-out" : "check-in");

const spoofResult = (attackType) => ({
  success: false,
  data: null,
  error: `Phát hiện giả mạo khuôn mặt (${attackType || "unknown"}). Vui lòng sử dụng khuôn mặt thật.`,
  code: "SPOOF_DETECTED",
});

/**
 * @param {Object} params
 * @param {string} params.userId
 * @param {Buffer|null} params.photoFile
 * @param {"check_in"|"check_out"} params.action
 * @param {Object} params.config
 * @param {boolean} params.config.autoVerify - FACE_RECOGNITION.ENABLED && AUTO_VERIFY_WHEN_REGISTERED
 * @param {boolean} params.config.requireFaceVerification - ATTENDANCE.REQUIRE_FACE_VERIFICATION
 * @param {Object} params.deps
 * @param {(userId: string) => Promise<Object|null>} params.deps.loadFaceData
 * @param {(userId: string, photo: Buffer, faceData: Object) => Promise<{match: boolean, similarity: number, antiSpoofing?: Object}>} params.deps.verifyFace
 * @param {Object} [params.logger]
 * @returns {Promise<{ok: true, faceVerified: boolean, faceSimilarity: number|null} | {ok: false, result: Object}>}
 */
export async function verifyAttendanceFace({
  userId,
  photoFile,
  action = "check_in",
  config,
  deps,
  logger = console,
}) {
  const { autoVerify, requireFaceVerification } = config;
  const label = actionLabel(action);

  if (!autoVerify && !requireFaceVerification) {
    return { ok: true, faceVerified: false, faceSimilarity: null };
  }

  let faceData;
  try {
    faceData = await deps.loadFaceData(userId);
  } catch (error) {
    if (requireFaceVerification) {
      return {
        ok: false,
        result: {
          success: false,
          data: null,
          error: `Không thể xác thực khuôn mặt khi ${label}: ${error.message}. Vui lòng thử lại.`,
          code: "FACE_VERIFICATION_ERROR",
        },
      };
    }
    logger.warn(`[attendance] Could not load face data for ${userId}, proceeding GPS-only: ${error.message}`);
    return { ok: true, faceVerified: false, faceSimilarity: null };
  }

  const hasRegisteredFace = Boolean(faceData?.isRegistered && faceData?.embeddings?.length > 0);
  if (!hasRegisteredFace) {
    return { ok: true, faceVerified: false, faceSimilarity: null };
  }

  if (!photoFile) {
    if (requireFaceVerification) {
      return {
        ok: false,
        result: {
          success: false,
          data: null,
          error: "Yêu cầu cung cấp ảnh để xác thực khuôn mặt. Vui lòng chụp ảnh và thử lại.",
          code: "FACE_VERIFICATION_REQUIRED",
        },
      };
    }
    logger.warn(`[attendance] ${label} without photo for user ${userId} (REQUIRE_FACE_VERIFICATION=false)`);
    return { ok: true, faceVerified: false, faceSimilarity: null };
  }

  let result;
  try {
    result = await deps.verifyFace(userId, photoFile, faceData);
  } catch (error) {
    if (error instanceof SpoofDetectedError) {
      return { ok: false, result: spoofResult(error.antiSpoofingData?.attack_type) };
    }
    if (IMAGE_PROBLEM_ERRORS.some((Cls) => error instanceof Cls)) {
      return {
        ok: false,
        result: {
          success: false,
          data: null,
          error: `Không xác thực được khuôn mặt khi ${label}: ${error.message}. Vui lòng chụp lại ảnh rõ mặt.`,
          code: "FACE_VERIFICATION_FAILED",
          similarity: null,
        },
      };
    }
    if (requireFaceVerification) {
      return {
        ok: false,
        result: {
          success: false,
          data: null,
          error: `Không thể xác thực khuôn mặt khi ${label}: ${error.message}. Vui lòng thử lại.`,
          code: "FACE_VERIFICATION_ERROR",
        },
      };
    }
    logger.warn(`[attendance] Face service error on ${label}, proceeding GPS-only (REQUIRE_FACE_VERIFICATION=false): ${error.message}`);
    return { ok: true, faceVerified: false, faceSimilarity: null };
  }

  // Passive anti-spoofing — always blocking.
  if (result?.antiSpoofing && result.antiSpoofing.is_real === false) {
    return { ok: false, result: spoofResult(result.antiSpoofing.attack_type) };
  }

  const similarity = typeof result?.similarity === "number" ? result.similarity : null;
  if (result?.match !== true) {
    const pct = similarity !== null ? ` (Độ tương đồng: ${(similarity * 100).toFixed(1)}%)` : "";
    return {
      ok: false,
      result: {
        success: false,
        data: null,
        error: `Khuôn mặt không khớp khi ${label}${pct}. Vui lòng thử lại hoặc liên hệ quản trị viên.`,
        code: "FACE_VERIFICATION_FAILED",
        similarity,
      },
    };
  }

  return { ok: true, faceVerified: true, faceSimilarity: similarity };
}
