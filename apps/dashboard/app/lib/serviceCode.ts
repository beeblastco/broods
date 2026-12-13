const DEFINE: Record<CodeService["kind"], string> = {
  mcp: "defineMcp",
  sandbox: "defineSandbox",
  workspace: "defineWorkspace",
};

const LABEL: Record<CodeService["kind"], string> = {
  mcp: "MCP server",
  sandbox: "sandbox",
  workspace: "workspace",
};

const AGENT_FIELD: Record<CodeService["kind"], (id: string) => string> = {
  mcp: (id) => `mcp: { [${id}.name]: { enabled: true } },`,
  sandbox: (id) => `sandboxes: [${id}],`,
  workspace: (id) => `workspaces: [${id}],`,
};

/** `hosted` and `http` are the transports; `upload` is hosted, starting from a file. */
export type McpSource = "hosted" | "upload" | "http";

export type SkillSource = "files" | "github" | "json";

export type ServiceKind = "mcp" | "skill" | "sandbox" | "workspace";

/** A service the dashboard can spell as `broods/` code; the rest are set up in their panel. */
export type CodeService =
  | { kind: "mcp"; name: string; url: string; hasToken: boolean }
  | { kind: "sandbox"; name: string; provider: string }
  | { kind: "workspace"; name: string };

/** The declaration a deploy reads, with the token as a stage variable, never its value. */
export function serviceCode(service: CodeService): string {
  const id = identifier(service.name);
  const lines = [
    `import { ${DEFINE[service.kind]} } from "broods";`,
    "",
    `export const ${id} = ${DEFINE[service.kind]}({`,
    `  name: "${service.name}",`,
    ...fields(service),
    "});",
    "",
    "// In the agent that uses it:",
    `//   ${AGENT_FIELD[service.kind](id)}`,
  ];

  return lines.join("\n");
}

/** What a coding agent needs to move the service into the project's code. */
export function servicePrompt(
  service: CodeService,
  agentName: string | null,
): string {
  const target = agentName
    ? `the agent "${agentName}"`
    : "the agent that uses it";
  const steps = [
    `The Broods ${LABEL[service.kind]} "${service.name}" was added on the dashboard and is not in this project's code yet.`,
    "Add it to the `broods/` folder exactly as below, keeping the name so the deploy takes over the dashboard one instead of adding a second.",
    `Wire it into ${target}, then run \`broods deploy\`.`,
  ];
  if (service.kind === "mcp" && service.hasToken) {
    steps.push(
      `The token is not in this prompt: set it with \`broods env set ${tokenEnvName(service.name)}\`.`,
    );
  }

  return [...steps, "", "```ts", serviceCode(service), "```"].join("\n");
}

/** The name a service saves under: a letter, then lowercase letters, digits and hyphens. */
export function serviceName(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "")
    .slice(0, 32);
}

export function tokenEnvName(name: string): string {
  return `${name.replaceAll("-", "_").toUpperCase()}_TOKEN`;
}

function fields(service: CodeService): string[] {
  if (service.kind === "mcp") {
    return [
      `  url: ${JSON.stringify(service.url)},`,
      ...(service.hasToken
        ? [
            `  headers: { Authorization: "Bearer \${${tokenEnvName(service.name)}}" },`,
          ]
        : []),
    ];
  }
  if (service.kind === "sandbox") {
    return [`  provider: "${service.provider}",`, `  permissionMode: "ask",`];
  }

  return [`  storage: { provider: "s3" },`];
}

function identifier(name: string): string {
  return name.replace(/-+([a-z0-9])/g, (_match, char: string) =>
    char.toUpperCase(),
  );
}
