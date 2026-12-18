// The only way the service calls other HTTP services (BE-003).
export async function getJson(
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`GET ${url}: ${String(res.status)}`);
  }
  return res.json();
}
