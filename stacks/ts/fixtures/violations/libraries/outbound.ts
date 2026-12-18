// Breaks BE-003 on purpose with the common HTTP clients.
// `// expect: XXX` applies to the next line; `// expect-clean: XXX` means it must not fire there.
import axios, { type AxiosRequestConfig } from "axios";
import got from "got";

export async function calls(url: string, body: unknown, config: AxiosRequestConfig): Promise<unknown[]> {
  return [
    // expect: BE-003
    await axios.get(url),
    // expect: BE-003
    await axios.post(url, body, { headers: { accept: "application/json" } }),
    // expect-clean: BE-003
    await axios.get(url, { timeout: 5000 }),
    // expect-clean: BE-003
    await axios.post(url, body, { signal: AbortSignal.timeout(5000) }),
    // expect-clean: BE-003
    await axios.get(url, config),
    // expect: BE-003
    await axios({ url, method: "get" }),
    // expect: BE-003
    await got(url),
    // expect-clean: BE-003
    await got(url, { timeout: { request: 5000 } }),
  ];
}

// expect: BE-003
export const bare = axios.create({ baseURL: "https://payments.example" });
// expect-clean: BE-003
export const bounded = axios.create({ baseURL: "https://payments.example", timeout: 5000 });
// expect: BE-003
export const gotClient = got.extend({ prefixUrl: "https://payments.example" });
