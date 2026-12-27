import { promisify } from "node:util";
import { dns } from "bun";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { requestUrl, stubPublicDns } from "./helpers/http.ts";
import {
  assertPublicHttpsUrl,
  publicHostFetch,
  publicHostLookup,
  resetPublicHostsForTests,
} from "../src/shared/http.ts";

describe("assertPublicHttpsUrl", () => {
  it("accepts public https URLs", () => {
    expect(
      assertPublicHttpsUrl("https://example.com/hook", "url").hostname,
    ).toBe("example.com");
    expect(assertPublicHttpsUrl("https://8.8.8.8/hook", "url").hostname).toBe(
      "8.8.8.8",
    );
  });

  it("rejects non-https and invalid URLs", () => {
    expect(() =>
      assertPublicHttpsUrl("http://example.com/hook", "url"),
    ).toThrow("must use https");
    expect(() => assertPublicHttpsUrl("ftp://example.com", "url")).toThrow(
      "must use https",
    );
    expect(() => assertPublicHttpsUrl("not a url", "url")).toThrow(
      "must be a valid URL",
    );
  });

  it("rejects loopback, private, link-local, and internal hostnames", () => {
    const blocked = [
      "https://localhost/hook",
      "https://foo.localhost/hook",
      "https://localhost./hook",
      "https://service.local./hook",
      "https://metadata.google.internal/computeMetadata",
      "https://service.local/hook",
      "https://127.0.0.1/hook",
      "https://10.1.2.3/hook",
      "https://172.16.0.1/hook",
      "https://172.31.255.255/hook",
      "https://192.168.1.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/hook",
      "https://198.18.0.1/hook",
      "https://0.0.0.0/hook",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fe80::1]/hook",
      "https://[::ffff:10.0.0.1]/hook",
    ];
    for (const url of blocked) {
      expect(() => assertPublicHttpsUrl(url, "url")).toThrow(
        "private or internal",
      );
    }
  });

  it("does not block public addresses adjacent to private ranges", () => {
    expect(
      assertPublicHttpsUrl("https://172.32.0.1/hook", "url").hostname,
    ).toBe("172.32.0.1");
    expect(assertPublicHttpsUrl("https://9.9.9.9/hook", "url").hostname).toBe(
      "9.9.9.9",
    );
    expect(
      assertPublicHttpsUrl("https://192.169.0.1/hook", "url").hostname,
    ).toBe("192.169.0.1");
  });
});

describe("publicHostFetch", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetPublicHostsForTests();
  });

  it("refuses private hostnames and literal private addresses before connecting", async () => {
    await expect(publicHostFetch("https://localhost/v1")).rejects.toThrow(
      /private address/,
    );
    await expect(publicHostFetch("https://10.0.0.8/v1")).rejects.toThrow(
      /private address/,
    );
    await expect(
      publicHostFetch(new Request("https://169.254.169.254/latest")),
    ).rejects.toThrow(/private address/);
  });

  it("refuses a public name that resolves to a private address", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 30 },
      { address: "10.0.0.8", family: 4, ttl: 30 },
    ]);
    try {
      await expect(
        publicHostFetch("https://api.example.com/v1/chat"),
      ).rejects.toThrow(/resolves to a private address/);
    } finally {
      lookup.mockRestore();
    }
  });

  it("connects to the validated address with the name pinned into SNI and Host", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 30 },
    ]);
    const calls: Array<{ url: string; init: BunFetchRequestInit }> = [];
    globalThis.fetch = (async (input, init) => {
      calls.push({ url: requestUrl(input), init: init ?? {} });

      return new Response("ok");
    }) as typeof fetch;
    try {
      await publicHostFetch("https://api.example.com/v1/chat", {
        method: "POST",
        headers: { authorization: "Bearer k" },
        redirect: "follow",
      });
    } finally {
      lookup.mockRestore();
    }

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe("https://93.184.216.34/v1/chat");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.decompress).toBe(false);
    expect(init.tls?.serverName).toBe("api.example.com");
    expect(new Headers(init.headers).get("host")).toBe("api.example.com");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer k");
  });

  it("keeps a Request's method, body, headers and explicit port", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 30 },
    ]);
    const calls: Array<{ url: string; init: BunFetchRequestInit }> = [];
    globalThis.fetch = (async (input, init) => {
      calls.push({ url: requestUrl(input), init: init ?? {} });

      return new Response("ok");
    }) as typeof fetch;
    try {
      await publicHostFetch(
        new Request("https://api.example.com:8443/v1/chat", {
          method: "POST",
          headers: { authorization: "Bearer k" },
          body: "hi",
        }),
      );
    } finally {
      lookup.mockRestore();
    }

    const { url, init } = calls[0]!;
    expect(url).toBe("https://93.184.216.34:8443/v1/chat");
    expect(init.method).toBe("POST");
    expect(await new Response(init.body).text()).toBe("hi");
    expect(new Headers(init.headers).get("host")).toBe("api.example.com:8443");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer k");
    expect(init.tls?.serverName).toBe("api.example.com");
  });

  it("hands a redirect back unfollowed when the caller asked for manual", async () => {
    const restoreDns = stubPublicDns();
    const redirects: Array<string | undefined> = [];
    globalThis.fetch = (async (_input, init) => {
      redirects.push(init?.redirect);

      return new Response(null, { status: 302 });
    }) as typeof fetch;
    try {
      const response = await publicHostFetch("https://api.example.com/v1", {
        redirect: "manual",
      });

      expect(response.status).toBe(302);
    } finally {
      restoreDns();
    }

    expect(redirects).toEqual(["manual"]);
  });

  it("gives a node lookup the checked address or an error", async () => {
    const lookup = promisify(publicHostLookup);
    const restoreDns = stubPublicDns("169.254.169.254");
    try {
      await expect(lookup("api.example.com", { all: true })).rejects.toThrow(
        /private address/,
      );
    } finally {
      restoreDns();
    }
    const restorePublic = stubPublicDns();
    try {
      expect(await lookup("api.example.com", { all: true })).toEqual([
        expect.objectContaining({ address: "93.184.216.34", family: 4 }),
      ]);
      expect(await lookup("api.example.com", {})).toBe("93.184.216.34");
    } finally {
      restorePublic();
    }
  });

  it("reuses a validated address without a second lookup", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 30 },
    ]);
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      urls.push(requestUrl(input));

      return new Response("ok");
    }) as typeof fetch;
    try {
      await publicHostFetch("https://api.example.com/v1/chat");
      await publicHostFetch("https://api.example.com/v1/models");

      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      lookup.mockRestore();
    }

    expect(urls).toEqual([
      "https://93.184.216.34/v1/chat",
      "https://93.184.216.34/v1/models",
    ]);
  });

  it("dials IPv4 when a host has both, and an IPv6 literal without its brackets", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "2606:4700::1111", family: 6, ttl: 30 },
      { address: "93.184.216.34", family: 4, ttl: 30 },
    ]);
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      urls.push(requestUrl(input));

      return new Response("ok");
    }) as typeof fetch;
    try {
      await publicHostFetch("https://api.example.com/v1");
      lookup.mockResolvedValue([
        { address: "2606:4700::1111", family: 6, ttl: 0 },
      ]);
      await publicHostFetch("https://[2606:4700::1111]/v1");

      expect(lookup).toHaveBeenLastCalledWith("2606:4700::1111");
    } finally {
      lookup.mockRestore();
    }

    expect(urls).toEqual([
      "https://93.184.216.34/v1",
      "https://[2606:4700::1111]/v1",
    ]);
  });

  it("resolves again after the pinned address fails to connect", async () => {
    const lookup = spyOn(dns, "lookup")
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4, ttl: 30 }])
      .mockResolvedValueOnce([
        { address: "93.184.216.35", family: 4, ttl: 30 },
      ]);
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      urls.push(requestUrl(input));
      if (urls.length === 1) {
        throw new Error("connection refused");
      }

      return new Response("ok");
    }) as typeof fetch;
    try {
      await expect(
        publicHostFetch("https://api.example.com/v1/chat"),
      ).rejects.toThrow("connection refused");
      await publicHostFetch("https://api.example.com/v1/chat");

      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      lookup.mockRestore();
    }

    expect(urls).toEqual([
      "https://93.184.216.34/v1/chat",
      "https://93.184.216.35/v1/chat",
    ]);
  });

  it("asks for an uncompressed reply and refuses a compressed one", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 30 },
    ]);
    using server = Bun.serve({
      port: 0,
      fetch: (request): Response => {
        const path = new URL(request.url).pathname;
        if (path === "/plain") {
          return new Response(request.headers.get("accept-encoding"));
        }

        return new Response(path === "/204" ? null : Bun.gzipSync("hello"), {
          headers: {
            "content-encoding": "gzip",
            "retry-after": "7",
            "www-authenticate": "Bearer",
          },
          status: Number(path.slice(1)),
        });
      },
    });
    globalThis.fetch = ((input, init) =>
      originalFetch(new URL(new URL(requestUrl(input)).pathname, server.url), {
        ...init,
        tls: undefined,
      })) as typeof fetch;
    try {
      const plain = await publicHostFetch("https://api.example.com/plain", {
        headers: { "accept-encoding": "gzip" },
      });

      expect(await plain.text()).toBe("identity");
      await expect(
        publicHostFetch("https://api.example.com/200"),
      ).rejects.toThrow("api.example.com sent a compressed reply");
      const empty = await publicHostFetch("https://api.example.com/204");
      expect(empty.status).toBe(204);
      for (const status of [401, 429]) {
        const reply = await publicHostFetch(
          `https://api.example.com/${status}`,
        );

        expect(reply.status).toBe(status);
        expect(reply.headers.get("content-encoding")).toBeNull();
        expect(reply.headers.get("content-length")).toBeNull();
        expect(reply.headers.get("retry-after")).toBe("7");
        expect(reply.headers.get("www-authenticate")).toBe("Bearer");
        expect(await reply.text()).toBe("");
      }
    } finally {
      lookup.mockRestore();
    }
  });

  it("ends a lookup that never returns when the request's signal aborts", async () => {
    const lookup = spyOn(dns, "lookup").mockImplementation(
      (): ReturnType<typeof dns.lookup> => new Promise((): void => {}),
    );
    const controller = new AbortController();
    try {
      const pending = publicHostFetch("https://api.example.com/v1/chat", {
        signal: controller.signal,
      });
      const reason = new Error("caller gave up");
      controller.abort(reason);

      expect(await pending.catch((error: unknown): unknown => error)).toBe(
        reason,
      );
    } finally {
      lookup.mockRestore();
    }
  });
});
