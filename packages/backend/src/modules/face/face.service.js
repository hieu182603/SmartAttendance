import { UserModel } from "../users/user.model.js";
import { uploadFaceImage, deleteFaceImages } from "../../utils/cloudinary.js";
import { aiServiceClient } from "../../utils/aiServiceClient.js";
import { FACE_RECOGNITION_CONFIG } from "../../config/app.config.js";
import { logActivityWithoutRequest } from "../../utils/logger.util.js";
import { redisDel } from "../../config/redis.js";
import FormData from "form-data";
import axios from "axios";
import {
  computeMeanEmbedding,
  checkEmbeddingsMatchExisting,
  cloudinaryPublicIdFromUrl,
} from "./face-identity.util.js";

/**
 * Custom error classes for face recognition
 */
export class AIServiceUnavailableError extends Error {
  constructor(message = "AI Service is currently unavailable") {
    super(message);
    this.name = "AIServiceUnavailableError";
    this.statusCode = 503;
    this.errorCode = "AI_SERVICE_UNAVAILABLE";
  }
}

export class FaceNotDetectedError extends Error {
  constructor(message = "No face detected in image", details = null) {
    super(message);
    this.name = "FaceNotDetectedError";
    this.statusCode = 400;
    this.errorCode = "NO_FACE_DETECTED";
    this.details = details;
  }
}

export class MultipleFacesError extends Error {
  constructor(message = "Multiple faces detected in image", details = null) {
    super(message);
    this.name = "MultipleFacesError";
    this.statusCode = 400;
    this.errorCode = "MULTIPLE_FACES";
    this.details = details;
  }
}

export class PoorImageQualityError extends Error {
  constructor(message = "Image quality is too poor", details = null) {
    super(message);
    this.name = "PoorImageQualityError";
    this.statusCode = 400;
    this.errorCode = "POOR_IMAGE_QUALITY";
    this.details = details;
  }
}

export class FaceVerificationFailedError extends Error {
  constructor(message = "Face verification failed", similarity = null, threshold = null) {
    super(message);
    this.name = "FaceVerificationFailedError";
    this.statusCode = 403;
    this.errorCode = "FACE_VERIFICATION_FAILED";
    this.similarity = similarity;
    this.threshold = threshold;
  }
}

export class AIServiceTimeoutError extends Error {
  constructor(message = "AI Service request timeout") {
    super(message);
    this.name = "AIServiceTimeoutError";
    this.statusCode = 504;
    this.errorCode = "AI_SERVICE_TIMEOUT";
  }
}

export class AIServiceError extends Error {
  constructor(message = "AI Service error", errorCode = "AI_SERVICE_ERROR", details = null) {
    super(message);
    this.name = "AIServiceError";
    this.statusCode = 500;
    this.errorCode = errorCode;
    this.details = details;
  }
}

export class SpoofDetectedError extends Error {
  constructor(message = "Spoofing attack detected", antiSpoofingData = null) {
    super(message);
    this.name = "SpoofDetectedError";
    this.statusCode = 403;
    this.errorCode = "SPOOF_DETECTED";
    this.antiSpoofingData = antiSpoofingData;
  }
}

/**
 * Face Service - Handles face registration and verification
 */
export class FaceService {
  /**
   * Register user face with multiple images
   * @param {string} userId - User ID
   * @param {Array<Express.Multer.File>} imageFiles - Array of image files
   * @param {Object} livenessData - Optional liveness verification data
   * @param {boolean} livenessData.liveness_success - Whether liveness check succeeded
   * @param {boolean} livenessData.liveness_passed - Whether liveness check passed
   * @param {number} livenessData.liveness_confidence - Liveness check confidence score
   * @param {string} livenessData.liveness_challenge - Liveness challenge type
   * @returns {Promise<{success: boolean, embeddings: Array, faceImages: Array, errors?: Array}>}
   */
  async registerUserFace(userId, imageFiles, livenessData = null, options = {}) {
    // Declare variables outside try block for cleanup in catch
    let uploadedPublicIds = [];

    try {
      // Validate image count (from centralized config)
      const MIN_IMAGES = FACE_RECOGNITION_CONFIG.MIN_REGISTRATION_IMAGES;
      const MAX_IMAGES = FACE_RECOGNITION_CONFIG.MAX_REGISTRATION_IMAGES;

      if (!imageFiles || imageFiles.length < MIN_IMAGES) {
        throw new Error(
          `Minimum ${MIN_IMAGES} images required for registration. Provided: ${imageFiles?.length || 0}`
        );
      }

      if (imageFiles.length > MAX_IMAGES) {
        throw new Error(
          `Maximum ${MAX_IMAGES} images allowed. Provided: ${imageFiles.length}`
        );
      }

      // Get user
      const user = await UserModel.findById(userId);
      if (!user) {
        throw new Error("User not found");
      }

      const uploadErrors = [];

      // Prepare form data for AI service
      const formData = new FormData();
      for (const file of imageFiles) {
        formData.append("images", file.buffer, {
          filename: file.originalname || "face.jpg",
          contentType: file.mimetype || "image/jpeg",
        });
      }

      // Append liveness verification data if provided
      if (livenessData) {
        if (livenessData.liveness_success !== undefined) {
          formData.append("liveness_success", livenessData.liveness_success.toString());
        }
        if (livenessData.liveness_passed !== undefined) {
          formData.append("liveness_passed", livenessData.liveness_passed.toString());
        }
        if (livenessData.liveness_confidence !== undefined) {
          formData.append("liveness_confidence", livenessData.liveness_confidence.toString());
        }
        if (livenessData.liveness_challenge !== undefined) {
          formData.append("liveness_challenge", livenessData.liveness_challenge);
        }
      }

      // Call AI service
      let aiResponse;
      try {
        aiResponse = await aiServiceClient.registerFaces(formData);
      } catch (error) {
        // Handle AxiosError with 4xx responses
        if (axios.isAxiosError(error)) {
          // Check if it's a 4xx response from AI service
          if (error.response && error.response.status >= 400 && error.response.status < 500) {
            const errorData = error.response.data || {};
            const errorCode = errorData.error_code || "AI_SERVICE_ERROR";
            const errorMessage = errorData.error || errorData.detail || "Face registration failed";
            const errorDetails = errorData.error_details || null;

            // Map error codes to specific error classes
            switch (errorCode) {
              case "NO_FACE_DETECTED":
                throw new FaceNotDetectedError(errorMessage, errorDetails);
              case "MULTIPLE_FACES":
                throw new MultipleFacesError(errorMessage, errorDetails);
              case "POOR_IMAGE_QUALITY":
                throw new PoorImageQualityError(errorMessage, errorDetails);
              case "AI_SERVICE_ERROR":
              default:
                throw new AIServiceError(errorMessage, errorCode, errorDetails);
            }
          }

          // Handle timeout errors
          if (error.code === "ECONNABORTED" || error.message.includes("timeout")) {
            throw new AIServiceTimeoutError();
          }

          // Handle connection errors
          if (error.code === "ECONNREFUSED" || error.message.includes("circuit breaker") || error.message.includes("unavailable")) {
            throw new AIServiceUnavailableError();
          }
        }

        // Re-throw if not handled
        throw error;
      }

      // Check if response indicates failure (4xx status or success: false)
      if (aiResponse.status >= 400 || !aiResponse.data.success) {
        // Clean up uploaded images before throwing error
        if (uploadedPublicIds.length > 0) {
          try {
            await deleteFaceImages(uploadedPublicIds);
          } catch (cleanupError) {
            console.error("Failed to cleanup uploaded images after AI validation failure:", cleanupError);
          }
        }

        // Categorize error from AI service
        const errorCode = aiResponse.data.error_code || "AI_SERVICE_ERROR";
        const errorMessage = aiResponse.data.error || (typeof aiResponse.data.detail === 'string' ? aiResponse.data.detail : JSON.stringify(aiResponse.data.detail)) || "Face registration failed";
        const errorDetails = aiResponse.data.error_details || null;

        // Map error codes to specific error classes
        switch (errorCode) {
          case "NO_FACE_DETECTED":
            throw new FaceNotDetectedError(errorMessage, errorDetails);
          case "MULTIPLE_FACES":
            throw new MultipleFacesError(errorMessage, errorDetails);
          case "POOR_IMAGE_QUALITY":
            throw new PoorImageQualityError(errorMessage, errorDetails);
          case "AI_SERVICE_ERROR":
          default:
            throw new AIServiceError(errorMessage, errorCode, errorDetails);
        }
      }

      // Extract embeddings from response
      const embeddings = aiResponse.data.faces.map((face) => face.embedding);

      // Validate minimum valid faces count (Comment 3)
      const validFacesCount = embeddings.length;
      if (validFacesCount < MIN_IMAGES) {
        // Clean up uploaded images before throwing error
        if (uploadedPublicIds.length > 0) {
          try {
            await deleteFaceImages(uploadedPublicIds);
          } catch (cleanupError) {
            console.error("Failed to cleanup uploaded images after validation failure:", cleanupError);
          }
        }

        throw new AIServiceError(
          `Registration failed: Only ${validFacesCount} valid face(s) detected, but minimum ${MIN_IMAGES} required.`,
          "VALIDATION_ERROR",
          {
            total_images: imageFiles.length,
            valid_faces: validFacesCount,
            required_minimum: MIN_IMAGES,
          }
        );
      }

      // Identity continuity: when a face is already registered, the new set must
      // belong to the same person (blocks swapping in someone else's face with a
      // stolen session). A real re-enrollment goes through DELETE + POST /register.
      if (
        options.requireMatchExisting &&
        user.faceData?.isRegistered &&
        user.faceData?.embeddings?.length > 0
      ) {
        const threshold = FACE_RECOGNITION_CONFIG.VERIFICATION_THRESHOLD;
        const check = checkEmbeddingsMatchExisting(user.faceData.embeddings, embeddings, threshold);
        if (!check.ok) {
          throw new FaceVerificationFailedError(
            "Khuôn mặt mới không khớp với khuôn mặt đã đăng ký. Nếu cần đăng ký lại từ đầu, hãy xóa dữ liệu khuôn mặt cũ trước.",
            check.minSimilarity,
            threshold
          );
        }
      }

      // Upload images to Cloudinary only after the AI service accepted them
      // (no biometric images are stored for rejected attempts).
      const uploadedImages = [];
      uploadedPublicIds = []; // Reset array

      for (let i = 0; i < imageFiles.length; i++) {
        try {
          const result = await uploadFaceImage(imageFiles[i].buffer);
          uploadedImages.push(result.url);
          uploadedPublicIds.push(result.publicId);
        } catch (error) {
          uploadErrors.push(`Image ${i + 1}: ${error.message}`);
        }
      }

      if (uploadedImages.length === 0) {
        throw new Error(`Failed to upload images. Errors: ${uploadErrors.join("; ")}`);
      }

      // Store old publicIds for cleanup if replacing existing registration
      const oldPublicIds = [...(user.faceData?.faceImagePublicIds || [])];

      // Update user's face data
      // Set fields one by one so the consent record (NĐ 13/2023) is kept.
      if (!user.faceData) user.faceData = {};
      user.faceData.isRegistered = true;
      user.faceData.embeddings = embeddings;
      user.faceData.registeredAt = new Date();
      user.faceData.faceImages = uploadedImages;
      user.faceData.faceImagePublicIds = uploadedPublicIds;
      user.faceData.lastVerifiedAt = null;

      // Save user data
      await user.save();
      redisDel(`face_data:${userId}`).catch(() => {});

      // Clean up old images after successful save
      if (oldPublicIds.length > 0) {
        try {
          await deleteFaceImages(oldPublicIds);
        } catch (cleanupError) {
          console.error("Failed to cleanup old face images:", cleanupError);
          // Don't throw - registration was successful
        }
      }

      // Log activity
      await logActivityWithoutRequest({
        userId,
        action: "register_face",
        entityType: "user",
        entityId: userId,
        details: {
          description: "User registered face biometric data",
          imageCount: uploadedImages.length,
          validFaces: embeddings.length,
          timestamp: new Date(),
        },
        status: "success",
      });

      // Never send embeddings or image URLs back to the client.
      return {
        success: true,
        faceCount: embeddings.length,
        registeredAt: user.faceData.registeredAt,
        errors: uploadErrors.length > 0 ? uploadErrors : undefined,
      };
    } catch (error) {
      // Clean up uploaded images if registration failed
      if (uploadedPublicIds && uploadedPublicIds.length > 0) {
        try {
          await deleteFaceImages(uploadedPublicIds);
        } catch (cleanupError) {
          console.error("Failed to cleanup uploaded images after registration failure:", cleanupError);
        }
      }

      // Log error
      await logActivityWithoutRequest({
        userId,
        action: "register_face",
        entityType: "user",
        entityId: userId,
        details: {
          description: "Face registration failed",
          error: error.message,
        },
        status: "failed",
        errorMessage: error.message,
      });

      throw error;
    }
  }

  /**
   * Verify user face against registered embeddings
   * @param {string} userId - User ID
   * @param {Buffer} candidateImageBuffer - Candidate image buffer
   * @returns {Promise<{match: boolean, similarity: number, threshold: number}>}
   */
  async verifyUserFace(userId, candidateImageBuffer) {
    try {
      // Get user
      const user = await UserModel.findById(userId);
      if (!user) {
        throw new Error("User not found");
      }

      if (!user.hasFaceRegistered()) {
        throw new Error("User has not registered face");
      }

      return await this._verifyAgainstEmbeddings(candidateImageBuffer, user.faceData.embeddings, user);
    } catch (error) {
      // Re-throw custom errors as-is
      if (
        error instanceof AIServiceUnavailableError ||
        error instanceof FaceNotDetectedError ||
        error instanceof MultipleFacesError ||
        error instanceof PoorImageQualityError ||
        error instanceof FaceVerificationFailedError ||
        error instanceof AIServiceTimeoutError ||
        error instanceof AIServiceError ||
        error instanceof SpoofDetectedError
      ) {
        throw error;
      }

      // Wrap other errors
      throw new Error(`Face verification failed: ${error.message}`);
    }
  }

  /**
   * Optimized face verification for attendance flow
   * - Accepts pre-loaded user data to avoid duplicate DB query
   * - Uses faster AI service call (shorter timeout, fewer retries)
   * - Updates lastVerifiedAt asynchronously (non-blocking)
   * 
   * @param {string} userId - User ID
   * @param {Buffer} candidateImageBuffer - Candidate image buffer
   * @param {Object} preloadedFaceData - Pre-loaded user.faceData object
   * @returns {Promise<{match: boolean, similarity: number, threshold: number}>}
   */
  async verifyUserFaceOptimized(userId, candidateImageBuffer, preloadedFaceData) {
    try {
      if (!preloadedFaceData || !preloadedFaceData.isRegistered || !preloadedFaceData.embeddings?.length) {
        throw new Error("User has not registered face");
      }

      // Prepare form data — send only the mean embedding to minimise payload
      const meanEmb = computeMeanEmbedding(preloadedFaceData.embeddings);
      const formData = new FormData();
      formData.append("image", candidateImageBuffer, {
        filename: "verify.jpg",
        contentType: "image/jpeg",
      });
      formData.append("reference_embeddings_json", JSON.stringify([meanEmb]));
      formData.append(
        "threshold",
        FACE_RECOGNITION_CONFIG.VERIFICATION_THRESHOLD.toString()
      );

      // Call AI service with fast verify (shorter timeout, fewer retries)
      let aiResponse;
      try {
        aiResponse = await aiServiceClient.verifyFaceFast(formData);
      } catch (error) {
        this._handleAIError(error);
      }

      // Check if response indicates failure
      if (aiResponse.status >= 400 || aiResponse.data.error) {
        this._throwFromAIResponse(aiResponse);
      }

      const result = {
        match: aiResponse.data.match,
        similarity: aiResponse.data.similarity,
        threshold: aiResponse.data.threshold || FACE_RECOGNITION_CONFIG.VERIFICATION_THRESHOLD,
        antiSpoofing: aiResponse.data.anti_spoofing || null,
      };

      console.log(
        `[FACE VERIFY] match=${result.match} similarity=${(result.similarity * 100).toFixed(1)}% threshold=${(result.threshold * 100).toFixed(1)}% antiSpoof=${result.antiSpoofing?.is_real || 'N/A'}`
      );

      // Update lastVerifiedAt asynchronously (non-blocking) if match
      if (result.match) {
        UserModel.findByIdAndUpdate(userId, {
          "faceData.lastVerifiedAt": new Date(),
        }).catch((err) => {
          console.warn(`[FaceService] Failed to update lastVerifiedAt for user ${userId}:`, err.message);
        });
      }

      return result;
    } catch (error) {
      // Re-throw custom errors as-is
      if (
        error instanceof AIServiceUnavailableError ||
        error instanceof FaceNotDetectedError ||
        error instanceof MultipleFacesError ||
        error instanceof PoorImageQualityError ||
        error instanceof FaceVerificationFailedError ||
        error instanceof AIServiceTimeoutError ||
        error instanceof AIServiceError ||
        error instanceof SpoofDetectedError
      ) {
        throw error;
      }

      // Wrap other errors
      throw new Error(`Face verification failed: ${error.message}`);
    }
  }

  /**
   * Internal: verify image against embeddings and update lastVerifiedAt
   * @private
   */
  async _verifyAgainstEmbeddings(candidateImageBuffer, embeddings, user) {
    // Prepare form data for AI service
    const formData = new FormData();
    formData.append("image", candidateImageBuffer, {
      filename: "verify.jpg",
      contentType: "image/jpeg",
    });
    formData.append(
      "reference_embeddings_json",
      JSON.stringify(embeddings)
    );
    formData.append(
      "threshold",
      FACE_RECOGNITION_CONFIG.VERIFICATION_THRESHOLD.toString()
    );

    // Call AI service
    let aiResponse;
    try {
      aiResponse = await aiServiceClient.verifyFace(formData);
    } catch (error) {
      // Handle AxiosError with 4xx responses
      if (axios.isAxiosError(error)) {
        // Check if it's a 4xx response from AI service
        if (error.response && error.response.status >= 400 && error.response.status < 500) {
          const errorData = error.response.data || {};
          const errorCode = errorData.error_code || "AI_SERVICE_ERROR";
          const errorMessage = errorData.error || errorData.detail || "Face verification failed";
          const errorDetails = errorData.error_details || null;

          // Map error codes to specific error classes
          switch (errorCode) {
            case "NO_FACE_DETECTED":
              throw new FaceNotDetectedError(errorMessage, errorDetails);
            case "MULTIPLE_FACES":
              throw new MultipleFacesError(errorMessage, errorDetails);
            case "POOR_IMAGE_QUALITY":
              throw new PoorImageQualityError(errorMessage, errorDetails);
            case "SPOOF_DETECTED":
              throw new SpoofDetectedError(errorMessage, errorDetails);
            case "AI_SERVICE_ERROR":
            default:
              throw new AIServiceError(errorMessage, errorCode, errorDetails);
          }
        }

        // Handle timeout errors
        if (error.code === "ECONNABORTED" || error.message.includes("timeout")) {
          throw new AIServiceTimeoutError();
        }

        // Handle connection errors
        if (error.code === "ECONNREFUSED" || error.message.includes("circuit breaker") || error.message.includes("unavailable")) {
          throw new AIServiceUnavailableError();
        }
      }

      // Re-throw if not handled
      throw error;
    }

    // Check if response indicates failure (4xx status or error field)
    if (aiResponse.status >= 400 || aiResponse.data.error) {
      // Categorize error from AI service
      const errorCode = aiResponse.data.error_code || "AI_SERVICE_ERROR";
      const errorMessage = aiResponse.data.error || aiResponse.data.detail || "Face verification failed";
      const errorDetails = aiResponse.data.error_details || null;

      // Map error codes to specific error classes
      switch (errorCode) {
        case "NO_FACE_DETECTED":
          throw new FaceNotDetectedError(errorMessage, errorDetails);
        case "MULTIPLE_FACES":
          throw new MultipleFacesError(errorMessage, errorDetails);
        case "POOR_IMAGE_QUALITY":
          throw new PoorImageQualityError(errorMessage, errorDetails);
        case "SPOOF_DETECTED":
          throw new SpoofDetectedError(errorMessage, errorDetails);
        case "AI_SERVICE_ERROR":
        default:
          throw new AIServiceError(errorMessage, errorCode, errorDetails);
      }
    }

    const result = {
      match: aiResponse.data.match,
      similarity: aiResponse.data.similarity,
      threshold: aiResponse.data.threshold || FACE_RECOGNITION_CONFIG.VERIFICATION_THRESHOLD,
    };

    console.log(
      `[FACE VERIFY] match=${result.match} similarity=${(result.similarity * 100).toFixed(1)}% threshold=${(result.threshold * 100).toFixed(1)}%`
    );

    // Update lastVerifiedAt if match
    if (result.match && user) {
      user.faceData.lastVerifiedAt = new Date();
      await user.save();
    }

    return result;
  }

  /**
   * Update user face data
   * @param {string} userId - User ID
   * @param {Array<Express.Multer.File>} newImageFiles - New image files
   * @param {string} mode - 'replace' | 'append' | 'refresh'
   * @param {Object} livenessData - Optional liveness verification data
   * @param {boolean} livenessData.liveness_success - Whether liveness check succeeded
   * @param {boolean} livenessData.liveness_passed - Whether liveness check passed
   * @param {number} livenessData.liveness_confidence - Liveness check confidence score
   * @param {string} livenessData.liveness_challenge - Liveness challenge type
   * @returns {Promise<{success: boolean, embeddings: Array, faceImages: Array}>}
   */
  async updateUserFace(userId, newImageFiles, mode = "replace", livenessData = null) {
    const user = await UserModel.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

    if (mode === "replace") {
      // Replacing an existing face requires the new images to match it.
      return await this.registerUserFace(userId, newImageFiles, livenessData, {
        requireMatchExisting: true,
      });
    } else if (mode === "append") {
      // Add new embeddings to an existing registration (same person only)
      const MAX_EMBEDDINGS = 15;
      const MIN_IMAGES = 1;

      if (!newImageFiles || newImageFiles.length < MIN_IMAGES) {
        throw new Error(`At least ${MIN_IMAGES} image required for update`);
      }

      const existingEmbeddings = user.faceData?.embeddings || [];
      if (!user.faceData?.isRegistered || existingEmbeddings.length === 0) {
        const notRegistered = new AIServiceError(
          "Bạn chưa đăng ký khuôn mặt. Vui lòng đăng ký trước khi bổ sung ảnh.",
          "FACE_NOT_REGISTERED"
        );
        notRegistered.statusCode = 400;
        throw notRegistered;
      }

      // Get new embeddings first (nothing is uploaded until the AI accepts them)
      const formData = new FormData();
      for (const file of newImageFiles) {
        formData.append("images", file.buffer, {
          filename: file.originalname || "face.jpg",
          contentType: file.mimetype || "image/jpeg",
        });
      }

      // Append liveness verification data if provided
      if (livenessData) {
        if (livenessData.liveness_success !== undefined) {
          formData.append("liveness_success", livenessData.liveness_success.toString());
        }
        if (livenessData.liveness_passed !== undefined) {
          formData.append("liveness_passed", livenessData.liveness_passed.toString());
        }
        if (livenessData.liveness_confidence !== undefined) {
          formData.append("liveness_confidence", livenessData.liveness_confidence.toString());
        }
        if (livenessData.liveness_challenge !== undefined) {
          formData.append("liveness_challenge", livenessData.liveness_challenge);
        }
      }

      let aiResponse;
      try {
        aiResponse = await aiServiceClient.registerFaces(formData);
      } catch (error) {
        this._handleAIError(error);
      }
      if (aiResponse.status >= 400 || !aiResponse.data?.success) {
        this._throwFromAIResponse(aiResponse);
      }

      const newEmbeddings = (aiResponse.data.faces || []).map((face) => face.embedding);
      if (newEmbeddings.length === 0) {
        throw new FaceNotDetectedError("No valid face found in the new images");
      }

      // The new images must be the same person as the registered face.
      const threshold = FACE_RECOGNITION_CONFIG.VERIFICATION_THRESHOLD;
      const check = checkEmbeddingsMatchExisting(existingEmbeddings, newEmbeddings, threshold);
      if (!check.ok) {
        throw new FaceVerificationFailedError(
          "Ảnh mới không khớp với khuôn mặt đã đăng ký.",
          check.minSimilarity,
          threshold
        );
      }

      // Upload only after the AI and identity checks passed
      const uploadedImages = [];
      const uploadedPublicIds = [];
      try {
        for (const file of newImageFiles) {
          const result = await uploadFaceImage(file.buffer);
          uploadedImages.push(result.url);
          uploadedPublicIds.push(result.publicId);
        }
      } catch (uploadError) {
        if (uploadedPublicIds.length > 0) {
          await deleteFaceImages(uploadedPublicIds).catch((cleanupError) =>
            console.error("Failed to cleanup uploaded images after upload failure:", cleanupError)
          );
        }
        throw uploadError;
      }

      try {
        const allPublicIds = [...(user.faceData.faceImagePublicIds || []), ...uploadedPublicIds];
        const keptPublicIds = allPublicIds.slice(-MAX_EMBEDDINGS);
        const droppedPublicIds = allPublicIds.slice(0, allPublicIds.length - keptPublicIds.length);

        user.faceData.embeddings = [...existingEmbeddings, ...newEmbeddings].slice(-MAX_EMBEDDINGS);
        user.faceData.faceImages = [...(user.faceData.faceImages || []), ...uploadedImages].slice(-MAX_EMBEDDINGS);
        user.faceData.faceImagePublicIds = keptPublicIds;
        user.faceData.registeredAt = new Date();
        user.faceData.isRegistered = true;

        await user.save();
        redisDel(`face_data:${userId}`).catch(() => {});

        // Images that rolled out of the window are no longer referenced anywhere.
        if (droppedPublicIds.length > 0) {
          deleteFaceImages(droppedPublicIds).catch((err) =>
            console.error("Failed to delete face images that rolled out of the window:", err)
          );
        }

        return {
          success: true,
          faceCount: user.faceData.embeddings.length,
          registeredAt: user.faceData.registeredAt,
        };
      } catch (saveError) {
        await deleteFaceImages(uploadedPublicIds).catch((cleanupError) =>
          console.error("Failed to cleanup uploaded images after save failure:", cleanupError)
        );
        throw saveError;
      }
    } else {
      throw new Error(`Invalid update mode: ${mode}`);
    }
  }

  /**
   * Delete user face data
   * @param {string} userId - User ID
   */
  async deleteUserFace(userId) {
    const user = await UserModel.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

      // Delete images from Cloudinary before clearing data
      const publicIds = user.faceData?.faceImagePublicIds || [];
      if (publicIds.length > 0) {
        try {
          await deleteFaceImages(publicIds);
        } catch (cleanupError) {
          console.error("Failed to delete face images from Cloudinary:", cleanupError);
          // Continue with deletion even if Cloudinary cleanup fails
        }
      }

      // Clear the face data (fields one by one so the consent record is kept;
      // withdrawConsent updates it separately).
      if (!user.faceData) user.faceData = {};
      user.faceData.isRegistered = false;
      user.faceData.embeddings = [];
      user.faceData.registeredAt = null;
      user.faceData.faceImages = [];
      user.faceData.faceImagePublicIds = [];
      user.faceData.lastVerifiedAt = null;

      await user.save();
      redisDel(`face_data:${userId}`).catch(() => {});

      // Face photos kept on attendance records (failed attempts before an OTP
      // fallback) are biometric data too: remove them with the rest.
      await this._deleteAttendanceFaceImages(userId);

    await logActivityWithoutRequest({
      userId,
      action: "delete_face",
      entityType: "user",
      entityId: userId,
      details: {
        description: "User deleted face biometric data",
      },
      status: "success",
    });
  }

  /**
   * Delete failed-attempt face photos stored on the user's attendance records.
   * Best effort on Cloudinary; the database references are always cleared.
   * @private
   */
  async _deleteAttendanceFaceImages(userId) {
    try {
      const { AttendanceModel } = await import("../attendance/attendance.model.js");
      const records = await AttendanceModel.find({
        userId,
        "failedFaceImages.0": { $exists: true },
      })
        .select("failedFaceImages")
        .lean();
      if (records.length === 0) return 0;

      const publicIds = records
        .flatMap((r) => r.failedFaceImages || [])
        .map(cloudinaryPublicIdFromUrl)
        .filter(Boolean);
      if (publicIds.length > 0) {
        await deleteFaceImages(publicIds).catch((err) =>
          console.error("Failed to delete attendance face images from Cloudinary:", err)
        );
      }
      await AttendanceModel.updateMany(
        { userId, "failedFaceImages.0": { $exists: true } },
        { $set: { failedFaceImages: [] } }
      );
      return publicIds.length;
    } catch (err) {
      console.error("Failed to clear attendance face images:", err);
      return 0;
    }
  }

  /**
   * Get user face registration status
   * @param {string} userId - User ID
   * @returns {Promise<{isRegistered: boolean, registeredAt: Date|null, lastVerifiedAt: Date|null}>}
   */
  async getFaceStatus(userId) {
    const user = await UserModel.findById(userId).select("faceData");
    if (!user) {
      throw new Error("User not found");
    }

    return {
      isRegistered: user.faceData?.isRegistered || false,
      registeredAt: user.faceData?.registeredAt || null,
      lastVerifiedAt: user.faceData?.lastVerifiedAt || null,
      embeddingCount: user.faceData?.embeddings?.length || 0,
    };
  }

  // ==========================================================================
  // HELPERS (AI error mapping)
  // ==========================================================================

  /**
   * Handle axios/AI connection errors and rethrow as typed errors
   * @private
   */
  _handleAIError(error) {
    if (axios.isAxiosError(error)) {
      if (error.response && error.response.status >= 400 && error.response.status < 500) {
        const data = error.response.data || {};
        const code = data.error_code || "AI_SERVICE_ERROR";
        const msg = data.error || data.detail || "AI service error";
        const details = data.error_details || null;
        switch (code) {
          case "NO_FACE_DETECTED": throw new FaceNotDetectedError(msg, details);
          case "MULTIPLE_FACES": throw new MultipleFacesError(msg, details);
          case "POOR_IMAGE_QUALITY": throw new PoorImageQualityError(msg, details);
          case "SPOOF_DETECTED": throw new SpoofDetectedError(msg, details);
          default: throw new AIServiceError(msg, code, details);
        }
      }
      if (error.code === "ECONNABORTED" || error.message?.includes("timeout")) {
        throw new AIServiceTimeoutError();
      }
      if (error.code === "ECONNREFUSED" || error.message?.includes("circuit breaker") || error.message?.includes("unavailable")) {
        throw new AIServiceUnavailableError();
      }
    }
    throw error;
  }

  /**
   * Throw a typed error from an AI service non-200 response
   * @private
   */
  _throwFromAIResponse(aiResponse) {
    const data = aiResponse.data || {};
    const code = data.error_code || "AI_SERVICE_ERROR";
    const msg = data.error || data.detail || "AI service error";
    const details = data.error_details || null;
    switch (code) {
      case "NO_FACE_DETECTED": throw new FaceNotDetectedError(msg, details);
      case "MULTIPLE_FACES": throw new MultipleFacesError(msg, details);
      case "POOR_IMAGE_QUALITY": throw new PoorImageQualityError(msg, details);
      case "SPOOF_DETECTED": throw new SpoofDetectedError(msg, details);
      default: throw new AIServiceError(msg, code, details);
    }
  }
}





