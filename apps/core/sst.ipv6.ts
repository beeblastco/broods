// The IPv6 helpers of sst.config.ts, which a test cannot import.

// The `index`th /64 of the /56 that AWS gives a VPC.
export function ipv6Subnet(vpcRange: string, index: number): string {
  const [a, b, c = "0", d = "0"] = vpcRange.replace("::/56", "").split(":");

  return `${a}:${b}:${c}:${(parseInt(d, 16) + index).toString(16)}::/64`;
}

// In the one spelling AWS reads back, or every refresh would show the rules as changed.
export function publicIpv6Env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  if (!value) {
    return undefined;
  }

  const url = `http://[${value}]`;
  const valid = /^[0-9a-f:]+$/i.test(value) && URL.canParse(url);
  const address = valid ? new URL(url).hostname.slice(1, -1) : "";
  if (!/^[23][0-9a-f]{3}:/.test(address)) {
    throw new Error(`${name} must be one public IPv6 address`);
  }

  return address;
}
