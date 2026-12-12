import { env, pipeline } from '@huggingface/transformers';
import type { FeatureExtractionPipeline } from '@huggingface/transformers';

export const EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2';
export const EMBEDDING_DIMS = 384;

let loader: Promise<FeatureExtractionPipeline> | undefined;

async function loadExtractor(): Promise<FeatureExtractionPipeline> {
  // Prefer local cache first so offline runs never wait on network retries.
  env.allowLocalModels = true;
  try {
    return await (pipeline as unknown as (
      task: 'feature-extraction',
      model: string,
      options: { dtype: string; local_files_only?: boolean },
    ) => Promise<FeatureExtractionPipeline>)('feature-extraction', EMBEDDING_MODEL, {
      dtype: 'q8',
      local_files_only: true,
    });
  } catch {
    return await (pipeline as unknown as (
      task: 'feature-extraction',
      model: string,
      options: { dtype: string },
    ) => Promise<FeatureExtractionPipeline>)('feature-extraction', EMBEDDING_MODEL, { dtype: 'q8' });
  }
}

export function getExtractor(): Promise<FeatureExtractionPipeline> {
  loader ??= loadExtractor().catch(error => {
    loader = undefined;
    throw error;
  });
  return loader;
}

export function warmEmbeddings() {
  void getExtractor().catch(() => {});
}

export async function embedTexts(
  texts: string[],
  onProgress?: (done: number, total: number) => void,
): Promise<Float32Array[]> {
  if (!texts.length) return [];
  const extractor = await getExtractor();
  const vectors: Float32Array[] = new Array(texts.length);
  // Embed one chunk at a time to avoid batch padding drift in q8 mean pooling.
  for (let i = 0; i < texts.length; i++) {
    const output = await extractor(texts[i].trim() || ' ', { pooling: 'mean', normalize: true });
    vectors[i] = new Float32Array((output.data as Float32Array).subarray(0, EMBEDDING_DIMS));
    if ((i + 1) % 8 === 0 || i + 1 === texts.length) {
      onProgress?.(i + 1, texts.length);
    }
  }
  return vectors;
}

const queryCache = new Map<string, Float32Array>();

export async function embedQuery(text: string): Promise<Float32Array> {
  const key = text.trim();
  const cached = queryCache.get(key);
  if (cached) {
    queryCache.delete(key);
    queryCache.set(key, cached);
    return cached;
  }
  const [vector] = await embedTexts([key || ' ']);
  if (queryCache.size >= 64) {
    const oldest = queryCache.keys().next().value;
    if (oldest !== undefined) queryCache.delete(oldest);
  }
  queryCache.set(key, vector);
  return vector;
}

export function packEmbedding(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function unpackEmbedding(blob: Uint8Array): Float32Array {
  if (blob.byteOffset % 4 === 0 && blob.byteLength === EMBEDDING_DIMS * 4) {
    return new Float32Array(blob.buffer, blob.byteOffset, EMBEDDING_DIMS);
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i++) dot += a[i] * b[i];
  return dot;
}
