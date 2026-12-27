import { dns } from "bun";
import { spyOn } from "bun:test";
import {
  resetPublicHostsForTests,
  type CoreRequest,
} from "../../src/shared/http.ts";

type FetchInput = string | URL | Request;

interface FetchCall {
  input: FetchInput;
  init?: RequestInit;
}

export function coreRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): CoreRequest {
  const url = new URL(`https://example.test${path}`);
  const lowerHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    lowerHeaders[key.toLowerCase()] = value;
  }

  return {
    method: method,
    path: url.pathname,
    search: url.search.startsWith("?") ? url.search.slice(1) : url.search,
    query: url.searchParams,
    headers: lowerHeaders,
    body:
      body === undefined
        ? ""
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
    clientIp:
      lowerHeaders["x-forwarded-for"]
        ?.split(",")
        .map((ip) => ip.trim())
        .findLast(Boolean) ?? "127.0.0.1",
  };
}

export function formDataText(formData: FormData, key: string): string {
  const value = formData.get(key);
  if (typeof value !== "string") {
    throw new TypeError(`Expected multipart field ${key} to contain text`);
  }

  return value;
}

export function installFetchMock(): {
  calls: FetchCall[];
  responses: Response[];
} {
  const calls: FetchCall[] = [];
  const responses: Response[] = [];

  globalThis.fetch = (async (input: FetchInput, init?: RequestInit) => {
    calls.push({ input: input, init: init });
    const response = responses.shift();
    if (!response) {
      throw new Error(`Unexpected fetch: ${requestUrl(input)}`);
    }

    return response;
  }) as unknown as typeof fetch;

  return { calls: calls, responses: responses };
}

export function normalizeHeaders(
  headers: RequestInit["headers"] | undefined,
): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }

  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key.toLowerCase(),
      String(value),
    ]),
  );
}

export function requestBodyText(body: RequestInit["body"] | undefined): string {
  if (typeof body !== "string") {
    throw new TypeError("Expected request body to contain text");
  }

  return body;
}

export function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;

  return input instanceof URL ? input.href : input.url;
}

export async function responseJson(response: Response): Promise<unknown> {
  return await response.json();
}

export function stubPublicDns(address = "93.184.216.34"): () => void {
  const lookup = spyOn(dns, "lookup").mockResolvedValue([
    { address: address, family: 4, ttl: 30 },
  ]);

  return (): void => {
    lookup.mockRestore();
    resetPublicHostsForTests();
  };
}
