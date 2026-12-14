/** Fetch helper for page-context adapters: abort a request that hangs past the timeout. */
export const PAGE_ADAPTER_TIMEOUT_MS = 4000;

export async function fetchWithPageTimeout(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = PAGE_ADAPTER_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
