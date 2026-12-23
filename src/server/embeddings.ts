/**
 * Deterministic local text embeddings (256 dimensions) for pgvector semantic
 * search. Uses feature hashing over word tokens + character trigrams so the
 * platform works offline without an external embedding provider. Swap
 * `embedText` with a hosted embedding model later; the storage/search contract
 * (vector(256), cosine distance) stays identical.
 */

export const EMBEDDING_DIM = 256;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'was', 'were',
  'will', 'shall', 'have', 'has', 'had', 'not', 'but', 'all', 'any', 'can', 'our', 'their', 'they',
  'them', 'its', 'it', 'is', 'to', 'of', 'in', 'on', 'at', 'by', 'an', 'a', 'or', 'as', 'be', 'we',
  'us', 'i', 'by', 'per', 'via', 'more', 'than', 'then', 'so', 'such', 'also', 'must', 'should',
]);

function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function tokenize(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9+#.\-\s]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  const tokens: string[] = [];
  for (const word of words) {
    tokens.push(`w:${word}`);
    // Character trigrams improve fuzzy matching for specialized terminology.
    if (word.length >= 4) {
      for (let i = 0; i <= word.length - 3; i += 1) {
        tokens.push(`g:${word.slice(i, i + 3)}`);
      }
    }
  }
  return tokens;
}

/** Generate a normalized 256-dim sparse-hashed embedding as a dense number[]. */
export function embedText(text: string, dims: number = EMBEDDING_DIM): number[] {
  const vector = new Float64Array(dims);
  const tokens = tokenize(text || '');
  const tf = new Map<string, number>();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  for (const [token, count] of tf) {
    const hash = fnv1a(token);
    const index = hash % dims;
    const sign = (hash >>> 16) & 1 ? -1 : 1;
    const weight = (1 + Math.log(count)) * (token.startsWith('g:') ? 0.35 : 1);
    vector[index] += sign * weight;
  }
  let norm = 0;
  for (let i = 0; i < dims; i += 1) norm += vector[i] * vector[i];
  norm = Math.sqrt(norm);
  if (norm === 0) {
    // Ensure a valid non-zero vector for empty documents (pgvector accepts it).
    vector[0] = 1;
    norm = 1;
  }
  const out: number[] = new Array(dims);
  for (let i = 0; i < dims; i += 1) out[i] = Math.round((vector[i] / norm) * 1_000_000) / 1_000_000;
  return out;
}

export function toPgVectorLiteral(vec: number[]): string {
  return `[${vec.join(',')}]`;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
