// Embeddings are L2-normalized, so the cosine similarity of two of them is their dot product.
function normalizeVector(values) {
  let sum = 0;
  for (const value of values) sum += value * value;
  const length = Math.sqrt(sum);
  if (!Number.isFinite(length) || length === 0)
    throw new Error('An embedding must be finite and must not be zero.');
  return Float32Array.from(values, (value) => value / length);
}

function cosineSimilarity(a, b) {
  if (a.length !== b.length) throw new Error('Embeddings have different dimensions.');
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  // Rounding can exceed 1 by a tiny amount.
  return Math.max(-1, Math.min(1, sum));
}

// Stored as consecutive little-endian Float32 values, the native order of x86 and ARM.
function serializeEmbedding(vector) {
  return new Uint8Array(Float32Array.from(vector).buffer);
}

function deserializeEmbedding(bytes, dimensions) {
  if (bytes.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT)
    throw new Error(`Expected ${dimensions} Float32 values, received ${bytes.byteLength} bytes.`);
  // Copying also aligns the data, which a view of a pooled buffer may not be.
  const vector = new Float32Array(dimensions);
  new Uint8Array(vector.buffer).set(bytes);
  return vector;
}

module.exports = { cosineSimilarity, deserializeEmbedding, normalizeVector, serializeEmbedding };
