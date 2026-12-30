import { afterEach, describe, expect, it } from "bun:test";
import { ipv6Subnet, publicIpv6Env } from "../sst.ipv6.ts";

const NAME = "TEST_PUBLIC_IPV6";

afterEach(() => {
  delete process.env[NAME];
});

describe("ipv6Subnet", () => {
  it.each([
    ["2a05:d018:abc:de00::/56", "2a05:d018:abc:de01::/64"],
    ["2a05:d018:abc:100::/56", "2a05:d018:abc:101::/64"],
    ["2a05:d018:abc::/56", "2a05:d018:abc:1::/64"],
    ["2a05:d018::/56", "2a05:d018:0:1::/64"],
  ])("cuts a /64 from %s", (range, subnet) => {
    expect(ipv6Subnet(range, 1)).toBe(subnet);
  });

  it("numbers the subnets in hex", () => {
    expect(ipv6Subnet("2a05:d018:abc::/56", 10)).toBe("2a05:d018:abc:a::/64");
  });
});

describe("publicIpv6Env", () => {
  it.each([undefined, "", " "])("reads %p as unset", (value) => {
    if (value !== undefined) process.env[NAME] = value;

    expect(publicIpv6Env(NAME)).toBeUndefined();
  });

  it("returns the spelling AWS reads back", () => {
    process.env[NAME] = " 2A01:4F8:0C12:0:0:0:0:1 ";

    expect(publicIpv6Env(NAME)).toBe("2a01:4f8:c12::1");
  });

  it.each([
    "78.46.233.8",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:78.46.233.8",
    "2a01:4f8::1/128",
    "[2a01:4f8::1]:7070",
    "2a01:4f8::1]/x",
    "2a01::1,2a01::2",
    "file-system.example.com",
  ])("refuses %s", (value) => {
    process.env[NAME] = value;

    expect(() => publicIpv6Env(NAME)).toThrow(
      `${NAME} must be one public IPv6 address`,
    );
  });
});
