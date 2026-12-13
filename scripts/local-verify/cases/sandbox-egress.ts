import type { SandboxConfig } from "../../../packages/broods/src/contracts.ts";
import { assertStep, type VerifyContext } from "../harness.ts";

// Deny lists, wildcard rules and per-provider refusals on the config plane. Enforcement needs a
// workdir host (Firecracker and its host firewall), which the local stack does not run.
export async function sandboxEgress(context: VerifyContext): Promise<void> {
  const key = `egress-${context.runId}`;
  const created = await context.account.createSandbox({
    name: `${key}-deny`,
    config: {
      provider: "sandbox",
      network: {
        mode: "allow-all",
        denyDomains: ["*.Blocked.example", "tracker.example"],
        denyCidrs: ["203.0.113.0/24"],
      },
    },
  });
  assertStep(
    "a sandbox keeps deny lists beside allow-all, domains lowercased",
    JSON.stringify(created.config.network) ===
      JSON.stringify({
        mode: "allow-all",
        denyDomains: ["*.blocked.example", "tracker.example"],
        denyCidrs: ["203.0.113.0/24"],
      }),
    JSON.stringify(created.config.network),
  );

  const refusal = async (
    suffix: string,
    config: SandboxConfig,
  ): Promise<string> =>
    await context.account
      .createSandbox({ name: `${key}-${suffix}`, config: config })
      .then(
        (): string => "created",
        (error: unknown): string => String(error),
      );
  const wildcard = await refusal("star", {
    provider: "sandbox",
    network: { mode: "allow-all", denyDomains: ["*"] },
  });
  const inner = await refusal("inner", {
    provider: "sandbox",
    network: { mode: "allow-all", denyDomains: ["a.*.example"] },
  });
  const cidr = await refusal("cidr", {
    provider: "sandbox",
    network: { mode: "allow-all", denyCidrs: ["10.0.0.0/40"] },
  });
  assertStep(
    "a bare or inner wildcard and a bad CIDR are refused",
    wildcard.includes("must be a hostname or *.hostname") &&
      inner.includes("must be a hostname or *.hostname") &&
      cidr.includes("must be an IP address or CIDR"),
    `${wildcard} | ${inner} | ${cidr}`,
  );
  const vercelDomains = await refusal("vercel", {
    provider: "vercel",
    network: { mode: "allow-all", denyDomains: ["tracker.example"] },
  });
  const daytona = await refusal("daytona", {
    provider: "daytona",
    network: { mode: "allow-all", denyCidrs: ["203.0.113.0/24"] },
  });
  const denyAll = await refusal("deny-all", {
    provider: "sandbox",
    network: { mode: "deny-all", denyCidrs: ["203.0.113.0/24"] },
  });
  assertStep(
    "a provider that cannot enforce a deny list refuses it, and deny-all takes none",
    vercelDomains.includes(
      "vercel cannot enforce config.network.denyDomains",
    ) &&
      daytona.includes("daytona cannot enforce config.network.denyCidrs") &&
      denyAll.includes("need config.network.mode allow-all or restricted"),
    `${vercelDomains} | ${daytona} | ${denyAll}`,
  );
  const vercel = await context.account.createSandbox({
    name: `${key}-vercel-cidrs`,
    config: {
      provider: "vercel",
      network: {
        mode: "restricted",
        allowDomains: ["api.example.com"],
        denyCidrs: ["10.1.0.0/16"],
      },
    },
  });
  assertStep(
    "vercel keeps deny CIDRs beside a restricted allow list",
    vercel.config.network?.denyCidrs?.[0] === "10.1.0.0/16",
    JSON.stringify(vercel.config.network),
  );
  console.log(
    "  skip a denied domain refused, *.x missing the apex, a live update and 169.254.169.254 / RFC 1918 unreachable: they need a workdir host with its firewall",
  );
}
