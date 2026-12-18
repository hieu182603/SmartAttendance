import { describe, test, expect } from "@jest/globals";
import {
  computeMeanEmbedding,
  cosineSimilarity,
  checkEmbeddingsMatchExisting,
  isAllowedFaceImageUrl,
  cloudinaryPublicIdFromUrl,
} from "../../src/modules/face/face-identity.util.js";
import { stripBiometricFields } from "../../src/modules/users/user.model.js";

const unit = (v) => {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / n);
};

// Two clearly different "people" in a 4-dim toy space
const PERSON_A = [unit([1, 0.1, 0, 0]), unit([0.95, 0.15, 0.05, 0]), unit([1, 0, 0.1, 0])];
const PERSON_B = [unit([0, 0, 1, 0.1]), unit([0, 0.1, 0.95, 0])];

describe("computeMeanEmbedding", () => {
  test("returns a unit vector", () => {
    const mean = computeMeanEmbedding(PERSON_A);
    const norm = Math.sqrt(mean.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 6);
  });

  test("handles empty input", () => {
    expect(computeMeanEmbedding([])).toEqual([]);
  });
});

describe("cosineSimilarity", () => {
  test("is 1 for the same direction and 0 for orthogonal vectors", () => {
    expect(cosineSimilarity([1, 0], [2, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 3])).toBeCloseTo(0, 6);
  });

  test("is 0 for mismatched or empty vectors", () => {
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
  });
});

describe("checkEmbeddingsMatchExisting", () => {
  test("accepts new images of the same person", () => {
    const res = checkEmbeddingsMatchExisting(PERSON_A, [unit([0.98, 0.1, 0.02, 0])], 0.6);
    expect(res.ok).toBe(true);
    expect(res.minSimilarity).toBeGreaterThan(0.9);
  });

  test("rejects another person's face", () => {
    const res = checkEmbeddingsMatchExisting(PERSON_A, PERSON_B, 0.6);
    expect(res.ok).toBe(false);
    expect(res.minSimilarity).toBeLessThan(0.6);
  });

  test("rejects a batch that mixes the owner with someone else", () => {
    const res = checkEmbeddingsMatchExisting(PERSON_A, [PERSON_A[0], PERSON_B[0]], 0.6);
    expect(res.ok).toBe(false);
  });

  test("fails closed when there is nothing to compare", () => {
    expect(checkEmbeddingsMatchExisting([], PERSON_A, 0.6).ok).toBe(false);
    expect(checkEmbeddingsMatchExisting(PERSON_A, [], 0.6).ok).toBe(false);
  });
});

describe("isAllowedFaceImageUrl (SSRF guard)", () => {
  const CLOUD = "smartcloud";

  test("accepts our own Cloudinary image URLs", () => {
    expect(
      isAllowedFaceImageUrl(
        "https://res.cloudinary.com/smartcloud/image/authenticated/s--abc--/v1712/faces/xyz.jpg",
        CLOUD
      )
    ).toBe(true);
    expect(isAllowedFaceImageUrl("https://res.cloudinary.com/smartcloud/image/upload/v1/faces/a.png", CLOUD)).toBe(true);
  });

  test.each([
    "http://res.cloudinary.com/smartcloud/image/upload/v1/faces/a.jpg",
    "https://res.cloudinary.com/othercloud/image/upload/v1/faces/a.jpg",
    "https://res.cloudinary.com.evil.com/smartcloud/image/upload/a.jpg",
    "https://user:pass@res.cloudinary.com/smartcloud/image/upload/a.jpg",
    "https://res.cloudinary.com:8443/smartcloud/image/upload/a.jpg",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost:8001/",
    "https://[::1]/a.jpg",
    "file:///etc/passwd",
    "not a url",
  ])("rejects %s", (url) => {
    expect(isAllowedFaceImageUrl(url, CLOUD)).toBe(false);
  });

  test("rejects everything when the cloud name is not configured", () => {
    expect(isAllowedFaceImageUrl("https://res.cloudinary.com/smartcloud/image/upload/a.jpg", undefined)).toBe(false);
  });
});

describe("cloudinaryPublicIdFromUrl", () => {
  test("extracts the public id from signed, versioned URLs", () => {
    expect(
      cloudinaryPublicIdFromUrl("https://res.cloudinary.com/demo/image/authenticated/s--abc--/v1712/faces/xyz.jpg")
    ).toBe("faces/xyz");
    expect(cloudinaryPublicIdFromUrl("https://res.cloudinary.com/demo/image/upload/v1/faces/a.png")).toBe("faces/a");
    expect(cloudinaryPublicIdFromUrl("https://res.cloudinary.com/demo/image/upload/faces/b.jpg")).toBe("faces/b");
  });

  test("returns null for non-Cloudinary URLs", () => {
    expect(cloudinaryPublicIdFromUrl("https://example.com/faces/a.jpg")).toBeNull();
    expect(cloudinaryPublicIdFromUrl("garbage")).toBeNull();
  });
});

describe("stripBiometricFields (User toJSON)", () => {
  test("removes embeddings and image references but keeps status and consent", () => {
    const ret = {
      name: "A",
      faceData: {
        isRegistered: true,
        embeddings: [[0.1]],
        faceImages: ["u"],
        faceImagePublicIds: ["p"],
        consent: { given: true },
      },
    };
    const out = stripBiometricFields(null, ret);
    expect(out.faceData).toEqual({ isRegistered: true, consent: { given: true } });
  });
});
