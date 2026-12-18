import { describe, test, expect, jest } from "@jest/globals";
import { verifyAttendanceFace } from "../../src/modules/attendance/attendance-face.js";
import {
  SpoofDetectedError,
  FaceNotDetectedError,
  AIServiceUnavailableError,
} from "../../src/modules/face/face.service.js";

const REGISTERED = { isRegistered: true, embeddings: [[0.1, 0.2, 0.3]] };
const PHOTO = Buffer.from("fake-jpeg");
const silentLogger = { warn: () => {} };

const run = ({ config = {}, faceData = REGISTERED, photo = PHOTO, verify, loadError } = {}) => {
  const deps = {
    loadFaceData: jest.fn(async () => {
      if (loadError) throw loadError;
      return faceData;
    }),
    verifyFace: jest.fn(verify || (async () => ({ match: true, similarity: 0.9 }))),
  };
  const promise = verifyAttendanceFace({
    userId: "u1",
    photoFile: photo,
    action: "check_in",
    config: { autoVerify: true, requireFaceVerification: true, ...config },
    deps,
    logger: silentLogger,
  });
  return { promise, deps };
};

describe("verifyAttendanceFace", () => {
  test("lets a matching face through and reports similarity", async () => {
    const { promise } = run();
    await expect(promise).resolves.toEqual({ ok: true, faceVerified: true, faceSimilarity: 0.9 });
  });

  test("blocks a wrong face even when REQUIRE_FACE_VERIFICATION is off", async () => {
    const { promise } = run({
      config: { requireFaceVerification: false },
      verify: async () => ({ match: false, similarity: 0.31 }),
    });
    const out = await promise;
    expect(out.ok).toBe(false);
    expect(out.result.code).toBe("FACE_VERIFICATION_FAILED");
    expect(out.result.similarity).toBe(0.31);
  });

  test("blocks a wrong face on check-out too", async () => {
    const deps = {
      loadFaceData: async () => REGISTERED,
      verifyFace: async () => ({ match: false, similarity: 0.2 }),
    };
    const out = await verifyAttendanceFace({
      userId: "u1",
      photoFile: PHOTO,
      action: "check_out",
      config: { autoVerify: true, requireFaceVerification: false },
      deps,
      logger: silentLogger,
    });
    expect(out.ok).toBe(false);
    expect(out.result.code).toBe("FACE_VERIFICATION_FAILED");
    expect(out.result.error).toContain("check-out");
  });

  test("requires a photo when the user has a registered face", async () => {
    const { promise, deps } = run({ photo: null });
    const out = await promise;
    expect(out.ok).toBe(false);
    expect(out.result.code).toBe("FACE_VERIFICATION_REQUIRED");
    expect(deps.verifyFace).not.toHaveBeenCalled();
  });

  test("allows a missing photo only when REQUIRE_FACE_VERIFICATION=false", async () => {
    const { promise } = run({ photo: null, config: { requireFaceVerification: false } });
    await expect(promise).resolves.toEqual({ ok: true, faceVerified: false, faceSimilarity: null });
  });

  test("does not block users who have no registered face", async () => {
    const { promise, deps } = run({ faceData: { isRegistered: false, embeddings: [] } });
    await expect(promise).resolves.toMatchObject({ ok: true, faceVerified: false });
    expect(deps.verifyFace).not.toHaveBeenCalled();
  });

  test("blocks a spoof reported by the AI service", async () => {
    const { promise } = run({
      verify: async () => ({ match: true, similarity: 0.95, antiSpoofing: { is_real: false, attack_type: "print" } }),
    });
    const out = await promise;
    expect(out.ok).toBe(false);
    expect(out.result.code).toBe("SPOOF_DETECTED");
  });

  test("blocks when the AI service throws SpoofDetectedError", async () => {
    const { promise } = run({
      config: { requireFaceVerification: false },
      verify: async () => {
        throw new SpoofDetectedError("spoof", { attack_type: "screen" });
      },
    });
    const out = await promise;
    expect(out.result.code).toBe("SPOOF_DETECTED");
  });

  test("treats 'no face in image' as a failed attempt, even with REQUIRE off", async () => {
    const { promise } = run({
      config: { requireFaceVerification: false },
      verify: async () => {
        throw new FaceNotDetectedError("no face");
      },
    });
    const out = await promise;
    expect(out.ok).toBe(false);
    expect(out.result.code).toBe("FACE_VERIFICATION_FAILED");
  });

  test("blocks when the AI service is down and verification is required", async () => {
    const { promise } = run({
      verify: async () => {
        throw new AIServiceUnavailableError("down");
      },
    });
    const out = await promise;
    expect(out.result.code).toBe("FACE_VERIFICATION_ERROR");
  });

  test("falls back to GPS-only when the AI service is down and REQUIRE=false", async () => {
    const { promise } = run({
      config: { requireFaceVerification: false },
      verify: async () => {
        throw new AIServiceUnavailableError("down");
      },
    });
    await expect(promise).resolves.toMatchObject({ ok: true, faceVerified: false });
  });

  test("skips everything when face features are off", async () => {
    const { promise, deps } = run({ config: { autoVerify: false, requireFaceVerification: false } });
    await expect(promise).resolves.toMatchObject({ ok: true, faceVerified: false });
    expect(deps.loadFaceData).not.toHaveBeenCalled();
  });
});
