/**
 * Zero-API, local multilingual (CJK + Latin) feature-hashed n-gram embedding engine
 * powering offline semantic similarity recall in personal memory.
 * @module @nyx-os/memory/embeddings
 */

/** Fixed vector dimensionality stored in SQLite BLOB columns. */
export const EMBEDDING_DIM = 256

const FNV_OFFSET = 2166136261
const FNV_PRIME = 16777619
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

function fnv1aHash(input: string, seed = 0): number {
  let hash = (FNV_OFFSET ^ seed) >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  return hash
}

function accumulateFeature(vector: Float32Array, feature: string, weight: number): void {
  const index = fnv1aHash(feature, 0) % EMBEDDING_DIM
  const sign = (fnv1aHash(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1
  vector[index] = (vector[index] ?? 0) + sign * weight
}

function isCjk(ch: string): boolean {
  return CJK_CHAR_RE.test(ch)
}

/**
 * Project multilingual text into an L2-normalized 256-dimensional float vector
 * combining Latin/digit word unigrams & bigrams with CJK character 1/2/3-grams.
 * @param text - raw memory content or search query.
 * @returns normalized {@link Float32Array} of length {@link EMBEDDING_DIM}.
 */
export function embedText(text: string): Float32Array {
  const vector = new Float32Array(EMBEDDING_DIM)
  const normalized = text.toLowerCase().trim()
  if (normalized.length === 0) return vector

  const words = normalized.match(/[a-z0-9_]+/g) ?? []
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]
    if (word === undefined || word.length === 0) continue
    accumulateFeature(vector, `w:${word}`, 1.0)
    // Add a light prefix stem so inflections/variants retain partial overlap.
    if (word.length >= 4) {
      accumulateFeature(vector, `p:${word.slice(0, 4)}`, 0.45)
    }
    const next = words[i + 1]
    if (next !== undefined && next.length > 0) {
      accumulateFeature(vector, `wb:${word}_${next}`, 0.75)
    }
  }

  const chars = [...normalized].filter(ch => isCjk(ch))
  for (let i = 0; i < chars.length; i += 1) {
    const c0 = chars[i]
    if (c0 === undefined) continue
    accumulateFeature(vector, `c1:${c0}`, 0.7)
    const c1 = chars[i + 1]
    if (c1 !== undefined) {
      accumulateFeature(vector, `c2:${c0}${c1}`, 1.1)
      const c2 = chars[i + 2]
      if (c2 !== undefined) {
        accumulateFeature(vector, `c3:${c0}${c1}${c2}`, 0.85)
      }
    }
  }

  let sumSq = 0
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i] ?? 0
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  if (norm > 0) {
    for (let i = 0; i < vector.length; i += 1) {
      vector[i] = (vector[i] ?? 0) / norm
    }
  }
  return vector
}

/**
 * Compute cosine similarity between two equal-length L2-normalized vectors.
 * @param a - first embedding vector.
 * @param b - second embedding vector.
 * @returns similarity in `[-1, 1]`.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let dot = 0
  for (let i = 0; i < len; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return dot
}

/**
 * Serialize a {@link Float32Array} into a tightly copied byte buffer for SQLite BLOB storage.
 * @param vector - embedding vector to serialize.
 * @returns standalone `Uint8Array`.
 */
export function serializeEmbedding(vector: Float32Array): Uint8Array {
  const copy = new Float32Array(vector)
  return new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength)
}

/**
 * Deserialize a SQLite BLOB buffer back into a {@link Float32Array}.
 * @param blob - raw byte view read from SQLite.
 * @returns decoded embedding, or `undefined` if byte length does not match {@link EMBEDDING_DIM}.
 */
export function deserializeEmbedding(blob: Uint8Array): Float32Array | undefined {
  if (blob.byteLength !== EMBEDDING_DIM * 4) return undefined
  const copied = blob.slice()
  return new Float32Array(copied.buffer, copied.byteOffset, EMBEDDING_DIM)
}

/** Optional external/local dense embedding generator (e.g. OpenAI, Gemini, or PC GPU `/embeddings`). */
export type DenseEmbedder = (text: string) => Promise<Float32Array | undefined> | Float32Array | undefined

/** Serialize any variable-dimension float vector into a standalone byte buffer for SQLite BLOB storage. */
export function serializeAnyEmbedding(vector: Float32Array): Uint8Array {
  const copy = new Float32Array(vector)
  return new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength)
}

/** Deserialize any 4-byte-aligned SQLite BLOB buffer back into a {@link Float32Array}. */
export function deserializeAnyEmbedding(blob: Uint8Array): Float32Array | undefined {
  if (blob.byteLength < 4 || blob.byteLength % 4 !== 0) return undefined
  const copied = blob.slice()
  return new Float32Array(copied.buffer, copied.byteOffset, copied.byteLength / 4)
}
