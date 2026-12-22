/**
 * Parse provider JSON with a strict response-byte ceiling. The stream is
 * cancelled as soon as the limit is exceeded so oversized payloads do not
 * continue consuming bandwidth or memory.
 */
export class BoundedJsonResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoundedJsonResponseError";
  }
}

export const readBoundedJsonResponse = async <T>(
  response: Response,
  maxBytes: number
): Promise<T> => {
  const limit = Math.max(1, Math.floor(maxBytes));
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new BoundedJsonResponseError("Provider JSON response exceeded the configured byte limit.");
  }

  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > limit) {
      throw new BoundedJsonResponseError("Provider JSON response exceeded the configured byte limit.");
    }
    return JSON.parse(text) as T;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel("response byte limit exceeded").catch(() => undefined);
        throw new BoundedJsonResponseError("Provider JSON response exceeded the configured byte limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
};
