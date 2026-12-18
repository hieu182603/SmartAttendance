/**
 * Pure helpers for comparing face embeddings and validating face image URLs.
 * Kept free of DB / network imports so they can be unit tested directly.
 */

/**
 * Average N embeddings and L2-normalize the result.
 * InsightFace embeddings are unit vectors, so the mean must be re-normalized
 * before cosine similarity comparison to avoid magnitude bias.
 * @param {Array<Array<number>>} embeddings
 * @returns {Array<number>}
 */
export const computeMeanEmbedding = (embeddings) => {
  if (!Array.isArray(embeddings) || embeddings.length === 0) return [];
  const dim = embeddings[0].length;
  const mean = new Array(dim).fill(0);
  for (const emb of embeddings) {
    for (let i = 0; i < dim; i++) mean[i] += emb[i];
  }
  const n = embeddings.length;
  const raw = mean.map((v) => v / n);
  const norm = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
  return norm > 0 ? raw.map((v) => v / norm) : raw;
};

/**
 * Cosine similarity between two vectors (0 when either has zero norm).
 */
export const cosineSimilarity = (a, b) => {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
};

/**
 * Check that every candidate embedding belongs to the same person as the
 * already-registered embeddings (same scoring as attendance verification:
 * cosine against the normalized mean of the registered set).
 *
 * @param {Array<Array<number>>} existingEmbeddings
 * @param {Array<Array<number>>} candidateEmbeddings
 * @param {number} threshold
 * @returns {{ ok: boolean, minSimilarity: number|null }}
 */
export const checkEmbeddingsMatchExisting = (existingEmbeddings, candidateEmbeddings, threshold) => {
  if (!existingEmbeddings?.length || !candidateEmbeddings?.length) {
    return { ok: false, minSimilarity: null };
  }
  const reference = computeMeanEmbedding(existingEmbeddings);
  let minSimilarity = Infinity;
  for (const emb of candidateEmbeddings) {
    const sim = cosineSimilarity(emb, reference);
    if (sim < minSimilarity) minSimilarity = sim;
  }
  return { ok: minSimilarity >= threshold, minSimilarity };
};

/**
 * Only URLs that our own Cloudinary account served (via POST /api/face/upload)
 * may be fetched by the server. Anything else could be used for SSRF.
 *
 * @param {string} url
 * @param {string|undefined} cloudName - CLOUDINARY_CLOUD_NAME
 * @returns {boolean}
 */
export const isAllowedFaceImageUrl = (url, cloudName) => {
  if (typeof url !== "string" || !cloudName) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.hostname !== "res.cloudinary.com") return false;
  if (parsed.username || parsed.password || parsed.port) return false;
  const segments = parsed.pathname.split("/").filter(Boolean);
  // /<cloud_name>/image/<upload|authenticated|private>/...
  return segments[0] === cloudName && segments[1] === "image" && segments.length >= 4;
};

/**
 * Derive the Cloudinary public_id from a delivery URL, e.g.
 * https://res.cloudinary.com/demo/image/authenticated/s--abc--/v1712/faces/xyz.jpg -> faces/xyz
 * Returns null when the URL is not a Cloudinary image URL.
 */
export const cloudinaryPublicIdFromUrl = (url) => {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "res.cloudinary.com") return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  // [cloud, "image", deliveryType, ...rest]
  if (segments.length < 4 || segments[1] !== "image") return null;
  let rest = segments.slice(3);
  // Signed URLs carry a "s--signature--" segment.
  if (rest[0] && /^s--.+--$/.test(rest[0])) rest = rest.slice(1);
  // Optional version segment.
  if (rest[0] && /^v\d+$/.test(rest[0])) rest = rest.slice(1);
  if (rest.length === 0) return null;
  const joined = decodeURIComponent(rest.join("/"));
  return joined.replace(/\.[a-zA-Z0-9]+$/, "") || null;
};
