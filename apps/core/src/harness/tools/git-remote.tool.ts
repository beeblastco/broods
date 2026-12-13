import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import { mintRepoToken } from "../../shared/github-channel.ts";
import {
  gitCloneCommand,
  gitPushCommand,
  gitWebBase,
  runBranch,
  type GitRemoteCommand,
} from "../git-credentials.ts";
import {
  formatRunText,
  resolveAgentSandbox,
  resolveWorkspace,
  runSandbox,
  sandboxRunMetadata,
  sandboxTimeoutSeconds,
  workspaceParamSchema,
  type SandboxToolContext,
} from "./filesystem-utils.ts";
import { toolError } from "./utils.ts";

export interface GitHubAppCredentials {
  appId: string;
  privateKey: string;
  apiUrl?: string;
}

interface GitRemoteInput {
  action: "clone" | "push";
  repo: string;
  path?: string;
  workspace?: string;
}

// Registered when the agent has a GitHub App; each call mints a token for that one command.
export default function gitRemoteTool(
  context: SandboxToolContext,
  app: GitHubAppCredentials,
  runId: string,
): ToolSet {
  const branch = runBranch(runId);
  const webBase = gitWebBase(app.apiUrl);

  return {
    git_remote: tool({
      description: `Clones a GitHub repository, or pushes a clone's HEAD to branch ${branch}, with a short-lived token only that one command sees. Commit, branch and diff with bash as usual; they need no token.`,
      inputSchema: jsonSchema<GitRemoteInput>(inputSchema(context)),
      execute: async function ({
        action,
        path,
        repo,
        workspace,
      }): Promise<string> {
        const ws = resolveWorkspace(context.workspaces, workspace);
        const sandbox = ws ? ws.sandbox : resolveAgentSandbox(context)?.sandbox;
        if (!sandbox) return toolError("Error: no sandbox to run git in");
        const dir = path?.trim() || repo.split("/").pop() || "repo";
        const token = await mintRepoToken({
          ...app,
          repo: repo,
          access: action === "push" ? "write" : "read",
        });
        const git: GitRemoteCommand =
          action === "push"
            ? gitPushCommand(webBase, repo, dir, branch, token)
            : gitCloneCommand(webBase, repo, dir, token);
        const result = await runSandbox(sandbox, ws?.namespace, git.command, {
          onSandboxCpu: context.onSandboxCpu,
          metadata: sandboxRunMetadata(context, ws),
          principal: context.principal?.(),
          env: git.env,
        });

        return formatRunText(result, sandboxTimeoutSeconds(sandbox)).replaceAll(
          token,
          "[token]",
        );
      },
    }),
  };
}

function inputSchema(context: SandboxToolContext): JSONSchema7 {
  const workspaceProp = workspaceParamSchema(context.workspaces);

  return {
    type: "object",
    properties: {
      action: { type: "string", enum: ["clone", "push"] },
      repo: { type: "string", description: "owner/name on GitHub." },
      path: {
        type: "string",
        description:
          "The clone's directory, relative to where commands start. Defaults to the repo name.",
      },
      ...(workspaceProp ? { workspace: workspaceProp } : {}),
    },
    required: ["action", "repo"],
    additionalProperties: false,
  };
}
