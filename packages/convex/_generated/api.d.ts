/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";
import type { GenericId as Id } from "convex/values";

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: {
  access: {
    addRule: FunctionReference<
      "mutation",
      "public",
      {
        condition?: {
          attribute: string;
          operator:
            "equals" | "notEquals" | "in" | "notIn" | "prefix" | "contains";
          value: string;
        };
        effect?: "allow" | "deny";
        permission: string;
        policyId: Id<"agentPolicies">;
        scope: { projectId?: Id<"projects">; stageId?: Id<"stages"> };
      },
      string
    >;
    createPermission: FunctionReference<
      "mutation",
      "public",
      { description?: string; name: string; resource: string },
      Id<"permissions">
    >;
    createPolicy: FunctionReference<
      "mutation",
      "public",
      { description?: string; mode: "audit" | "enforce"; name: string },
      Id<"agentPolicies">
    >;
    createRole: FunctionReference<
      "mutation",
      "public",
      {
        description?: string;
        name: string;
        policyIds: Array<Id<"agentPolicies">>;
      },
      Id<"orgRoles">
    >;
    listPermissions: FunctionReference<
      "query",
      "public",
      {},
      Array<
        | {
            description: string;
            kind: "built-in";
            name: string;
            resource: string;
          }
        | {
            _id: Id<"permissions">;
            createdAt: number;
            createdBy?: { avatarUrl?: string; name: string };
            description: string;
            kind: "custom";
            name: string;
            resource: string;
          }
      >
    >;
    listPolicies: FunctionReference<
      "query",
      "public",
      {},
      Array<{
        _id: Id<"agentPolicies">;
        createdAt: number;
        createdBy?: { avatarUrl?: string; name: string };
        description?: string;
        managedBy?: string;
        mode: "audit" | "enforce";
        name: string;
        permissions: Array<string>;
        rules: Array<{
          condition?: string;
          effect: "allow" | "deny";
          id: string;
          permissions: Array<string>;
          scope: string;
          target?: string;
        }>;
        scope: string;
      }>
    >;
    listRoles: FunctionReference<
      "query",
      "public",
      {},
      Array<
        | {
            description: string;
            kind: "built-in";
            members: Array<{ avatarUrl?: string; name: string }>;
            name: string;
            permissions: Array<
              | "keys:read"
              | "keys:write"
              | "members:write"
              | "access:write"
              | "traces:reveal"
            >;
            policyIds: Array<Id<"agentPolicies">>;
            tier: "owner" | "admin" | "member";
          }
        | {
            _id: Id<"orgRoles">;
            createdAt: number;
            createdBy?: { avatarUrl?: string; name: string };
            description: string;
            kind: "custom";
            members: Array<{ avatarUrl?: string; name: string }>;
            name: string;
            permissions: Array<
              | "keys:read"
              | "keys:write"
              | "members:write"
              | "access:write"
              | "traces:reveal"
            >;
            policyIds: Array<Id<"agentPolicies">>;
          }
      >
    >;
    removePermission: FunctionReference<
      "mutation",
      "public",
      { permissionId: Id<"permissions"> },
      null
    >;
    removePolicy: FunctionReference<
      "mutation",
      "public",
      { policyId: Id<"agentPolicies"> },
      null
    >;
    removeRole: FunctionReference<
      "mutation",
      "public",
      { roleId: Id<"orgRoles"> },
      null
    >;
    removeRule: FunctionReference<
      "mutation",
      "public",
      { policyId: Id<"agentPolicies">; ruleId: string },
      null
    >;
    updatePolicy: FunctionReference<
      "mutation",
      "public",
      {
        description?: string | null;
        mode?: "audit" | "enforce";
        name?: string;
        policyId: Id<"agentPolicies">;
      },
      null
    >;
    updateRole: FunctionReference<
      "mutation",
      "public",
      {
        description?: string | null;
        name?: string;
        policyIds?: Array<Id<"agentPolicies">>;
        roleId: Id<"orgRoles">;
      },
      null
    >;
    viewerPermissions: FunctionReference<
      "query",
      "public",
      { projectId?: Id<"projects">; stageId?: Id<"stages"> },
      Array<
        | "keys:read"
        | "keys:write"
        | "members:write"
        | "access:write"
        | "traces:reveal"
      >
    >;
  };
  account: {
    budget: {
      extraUsageForActiveOrg: FunctionReference<
        "query",
        "public",
        { month?: string },
        {
          cents: {
            egressGb: number;
            hostedMcpHours: number;
            sandboxHours: number;
            storageGb: number;
          };
          charged: boolean;
          charges: Array<{
            cents: number;
            day: string;
            status: "pending" | "invoiced" | "paid" | "failed" | "void";
          }>;
          closesOn: string;
          earlyChargeCents: number;
          firstMonth: string | null;
          quantities: {
            egressGb: number;
            hostedMcpHours: number;
            sandboxHours: number;
            storageGb: number;
          };
          ratesEur: {
            egressGb: number;
            hostedMcpHours: number;
            sandboxHours: number;
            storageGb: number;
          };
          state: "off" | "on" | "paused";
          unpaid: Array<{ cents: number; month: string }>;
        } | null
      >;
      getForActiveOrg: FunctionReference<
        "query",
        "public",
        { month?: string; withProjects?: boolean },
        {
          caps: {
            egressGb: number;
            hostedMcpHours: number;
            sandboxHours: number;
            storageGb: number;
          } | null;
          counted: {
            egressGb: number;
            hostedMcpHours: number;
            ingressGb: number;
            sandboxHours: number;
            storageGb: number | null;
          };
          days: Array<{
            day: string;
            egressGb: number;
            hostedMcpHours: number;
            ingressGb: number;
            sandboxHours: number;
            storageGb: number | null;
          }>;
          enforced: boolean;
          level: "ok" | "warning" | "exhausted";
          month: string;
          months: Array<string>;
          orgShares: {
            egressGb: number;
            hostedMcpHours: number;
            sandboxHours: number;
            storageGb: number;
          };
          plan: "free" | "pro";
          pool?: {
            orgs?: number;
            shared: boolean;
            totals: {
              egressGb: number;
              hostedMcpHours: number;
              ingressGb: number;
              sandboxHours: number;
              storageGb: number | null;
            };
          };
          projects?: Array<{
            days: Array<{
              day: string;
              egressGb: number;
              hostedMcpHours: number;
              ingressGb: number;
              sandboxHours: number;
              storageGb: number | null;
            }>;
            name: string;
            projectId: Id<"projects">;
            totals: {
              egressGb: number;
              hostedMcpHours: number;
              ingressGb: number;
              sandboxHours: number;
              storageGb: number | null;
            };
          }>;
          shares: {
            egressGb: number;
            hostedMcpHours: number;
            sandboxHours: number;
            storageGb: number;
          };
          totals: {
            egressGb: number;
            hostedMcpHours: number;
            ingressGb: number;
            sandboxHours: number;
            storageGb: number | null;
          };
          usedPercent: number | null;
        } | null
      >;
    };
    connectionsPublic: {
      disconnect: FunctionReference<
        "mutation",
        "public",
        { type: "chatgpt" },
        boolean
      >;
      list: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          clientId: string;
          email?: string;
          expiresAt: number;
          hostId: string;
          scopes: Array<string>;
          type: "chatgpt";
          updatedAt: number;
        }>
      >;
    };
    resourceUsage: {
      contributions: FunctionReference<
        "query",
        "public",
        {
          agentId?: string;
          from: number;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          projectId: Id<"projects">;
          resource: "sandbox" | "mcp" | "ingress" | "egress";
          serviceId?: string;
          to: number;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            agentId?: Id<"agents">;
            amount: number;
            at: number;
            id: Id<"resourceContributions">;
            traces: Array<{ stageId: Id<"stages">; traceId: string }>;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      forMonth: FunctionReference<
        "query",
        "public",
        { month: string; projectId: Id<"projects"> },
        {
          from: string;
          project: string;
          rows: Array<{
            agent: { deleted: boolean; id: string; name: string } | null;
            days: Array<{
              day: string;
              egressGb: number;
              hostedMcpHours: number;
              hostedMcpRequests: number;
              ingressGb: number;
              sandboxHours: number;
              storageGb: number | null;
            }>;
            service: {
              deleted: boolean;
              id: string;
              kind: "sandbox" | "mcp" | "workspace";
              name: string;
            } | null;
            shared: boolean;
            totals: {
              egressGb: number;
              hostedMcpHours: number;
              hostedMcpRequests: number;
              ingressGb: number;
              sandboxHours: number;
              storageGb: number | null;
            };
          }>;
          to: string;
          totals: {
            egressGb: number;
            hostedMcpHours: number;
            hostedMcpRequests: number;
            ingressGb: number;
            sandboxHours: number;
            storageGb: number | null;
          };
          trackedFrom: string | null;
        } | null
      >;
    };
    storageTrust: {
      getForActiveOrg: FunctionReference<
        "mutation",
        "public",
        {},
        {
          externalId: string;
          principalArn?: string;
          trustPolicy?: string;
        } | null
      >;
    };
  };
  accountApiKeys: {
    create: FunctionReference<
      "mutation",
      "public",
      {
        actions: Array<
          | "account:read"
          | "account:write"
          | "agents:read"
          | "agents:write"
          | "audit:read"
          | "audit:write"
          | "channels:read"
          | "channels:write"
          | "crons:read"
          | "crons:write"
          | "env:read"
          | "env:write"
          | "hooks:read"
          | "hooks:write"
          | "mcp:read"
          | "mcp:write"
          | "policies:read"
          | "policies:write"
          | "runs:read"
          | "runs:write"
          | "sandboxes:read"
          | "sandboxes:write"
          | "skills:read"
          | "skills:write"
          | "workspaces:read"
          | "workspaces:write"
        >;
        description?: string;
        expiresAt?: number;
        name: string;
        orgId: Id<"orgs">;
        projectId?: Id<"projects">;
        stageId?: Id<"stages">;
      },
      { _id: Id<"accountApiKeys">; keyHint: string; token: string }
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { keyId: Id<"accountApiKeys">; orgId: Id<"orgs"> },
      Id<"accountApiKeys">
    >;
    update: FunctionReference<
      "mutation",
      "public",
      {
        actions?: Array<
          | "account:read"
          | "account:write"
          | "agents:read"
          | "agents:write"
          | "audit:read"
          | "audit:write"
          | "channels:read"
          | "channels:write"
          | "crons:read"
          | "crons:write"
          | "env:read"
          | "env:write"
          | "hooks:read"
          | "hooks:write"
          | "mcp:read"
          | "mcp:write"
          | "policies:read"
          | "policies:write"
          | "runs:read"
          | "runs:write"
          | "sandboxes:read"
          | "sandboxes:write"
          | "skills:read"
          | "skills:write"
          | "workspaces:read"
          | "workspaces:write"
        >;
        description?: string;
        expiresAt?: number | null;
        keyId: Id<"accountApiKeys">;
        name?: string;
        orgId: Id<"orgs">;
        scope?: { projectId?: Id<"projects">; stageId?: Id<"stages"> };
      },
      Id<"accountApiKeys">
    >;
  };
  agent: {
    agents: {
      listForProject: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId?: Id<"stages"> },
        Array<{ _id: Id<"agents">; name: string }>
      >;
    };
    config: {
      canvasBadges: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId?: Id<"stages"> },
        Record<
          Id<"agentConfigs">,
          {
            modelId: string | null;
            modelKeyMissing: null | {
              names: Array<string>;
              scope: "account" | "stage";
            };
            publicAccess: boolean;
            skills: Array<string>;
            structuredOutput: boolean;
            voice: null | { native: boolean; provider: string };
          }
        >
      >;
      create: FunctionReference<
        "mutation",
        "public",
        {
          customBaseUrl?: string;
          description?: string;
          modelId?: string;
          name: string;
          position?: { x: number; y: number };
          projectId: Id<"projects">;
          provider?:
            | "alibaba"
            | "anthropic"
            | "azure"
            | "baseten"
            | "bedrock"
            | "cerebras"
            | "chatgpt"
            | "cloudflare"
            | "cohere"
            | "custom"
            | "deepinfra"
            | "deepseek"
            | "fireworks"
            | "google"
            | "groq"
            | "huggingface"
            | "llmgateway"
            | "minimax"
            | "mistral"
            | "moonshotai"
            | "ollama"
            | "openai"
            | "openrouter"
            | "perplexity"
            | "togetherai"
            | "v0"
            | "vercel"
            | "vertex"
            | "xai"
            | "zai";
          stageId: Id<"stages">;
          systemPrompt?: string;
        },
        Id<"agentConfigs">
      >;
      getById: FunctionReference<
        "query",
        "public",
        { configId: Id<"agentConfigs"> },
        null | {
          _creationTime: number;
          _id: Id<"agentConfigs">;
          agentId?: string;
          allowedTools?: Array<string>;
          authId: string;
          description?: string;
          extraConfig?: {
            agent?: Record<string, any> | null;
            allowRunOverrides?: boolean;
            browser?: Record<string, any> | null;
            channels?: Record<string, any> | null;
            denyTools?: Array<string>;
            dreaming?: boolean;
            harness?: {
              activeTools?: Array<string>;
              debug?: {
                enabled?: boolean;
                level?: string;
                subsystems?: Array<string>;
              };
              inactiveTools?: Array<string>;
              permissionMode?: string;
              startupTimeoutMs?: number;
              type: string;
              webSearch?: boolean;
            } | null;
            hooks?: Record<string, any> | null;
            mcp?: Record<string, Record<string, any>> | null;
            model?: Record<string, any> | null;
            policies?: Array<string> | null;
            provider?: {
              alibaba?: Record<string, any>;
              anthropic?: Record<string, any>;
              azure?: Record<string, any>;
              baseten?: Record<string, any>;
              bedrock?: Record<string, any>;
              cerebras?: Record<string, any>;
              chatgpt?: Record<string, any>;
              cloudflare?: Record<string, any>;
              cohere?: Record<string, any>;
              custom?: Record<string, any>;
              deepinfra?: Record<string, any>;
              deepseek?: Record<string, any>;
              fireworks?: Record<string, any>;
              fishaudio?: Record<string, any>;
              google?: Record<string, any>;
              groq?: Record<string, any>;
              huggingface?: Record<string, any>;
              llmgateway?: Record<string, any>;
              minimax?: Record<string, any>;
              mistral?: Record<string, any>;
              moonshotai?: Record<string, any>;
              ollama?: Record<string, any>;
              openai?: Record<string, any>;
              openrouter?: Record<string, any>;
              perplexity?: Record<string, any>;
              togetherai?: Record<string, any>;
              v0?: Record<string, any>;
              vercel?: Record<string, any>;
              vertex?: Record<string, any>;
              xai?: Record<string, any>;
              zai?: Record<string, any>;
            } | null;
            publicAccess?: boolean;
            sandboxes?: Array<string>;
            scheduler?: Record<string, any> | null;
            session?: Record<string, any> | null;
            skills?: Record<string, any> | null;
            subagent?: Record<string, any> | null;
            tools?: Record<string, Record<string, any>> | null;
            transcription?: { modelId?: string; provider?: string } | null;
            workspaces?: Array<Record<string, any>> | null;
          };
          managedBy?: "cli" | "dashboard" | "api";
          maxTokens?: number;
          maxTurns?: number;
          memoryToolEnabled?: boolean;
          modelId?: string;
          name: string;
          outputFormat?: Record<string, any>;
          permissionMode?: string;
          projectId: Id<"projects">;
          provider?: string;
          providerOptions?: any;
          runtimeVariables?: Array<{ key: string; value: string }>;
          searchToolConfig?: any;
          searchToolEnabled?: boolean;
          stageId: Id<"stages">;
          systemPrompt?: string;
          temperature?: number;
          updatedAt: number;
        }
      >;
      remove: FunctionReference<
        "mutation",
        "public",
        { configId: Id<"agentConfigs"> },
        Id<"agentConfigs">
      >;
      setRequireUserToken: FunctionReference<
        "mutation",
        "public",
        { configId: Id<"agentConfigs">; required: boolean },
        null
      >;
      update: FunctionReference<
        "mutation",
        "public",
        {
          allowedTools?: Array<string>;
          configId: Id<"agentConfigs">;
          description?: string;
          extraConfig?: {
            agent?: Record<string, any> | null;
            allowRunOverrides?: boolean;
            browser?: Record<string, any> | null;
            channels?: Record<string, any> | null;
            denyTools?: Array<string>;
            dreaming?: boolean;
            harness?: {
              activeTools?: Array<string>;
              debug?: {
                enabled?: boolean;
                level?: string;
                subsystems?: Array<string>;
              };
              inactiveTools?: Array<string>;
              permissionMode?: string;
              startupTimeoutMs?: number;
              type: string;
              webSearch?: boolean;
            } | null;
            hooks?: Record<string, any> | null;
            mcp?: Record<string, Record<string, any>> | null;
            model?: Record<string, any> | null;
            policies?: Array<string> | null;
            provider?: {
              alibaba?: Record<string, any>;
              anthropic?: Record<string, any>;
              azure?: Record<string, any>;
              baseten?: Record<string, any>;
              bedrock?: Record<string, any>;
              cerebras?: Record<string, any>;
              chatgpt?: Record<string, any>;
              cloudflare?: Record<string, any>;
              cohere?: Record<string, any>;
              custom?: Record<string, any>;
              deepinfra?: Record<string, any>;
              deepseek?: Record<string, any>;
              fireworks?: Record<string, any>;
              fishaudio?: Record<string, any>;
              google?: Record<string, any>;
              groq?: Record<string, any>;
              huggingface?: Record<string, any>;
              llmgateway?: Record<string, any>;
              minimax?: Record<string, any>;
              mistral?: Record<string, any>;
              moonshotai?: Record<string, any>;
              ollama?: Record<string, any>;
              openai?: Record<string, any>;
              openrouter?: Record<string, any>;
              perplexity?: Record<string, any>;
              togetherai?: Record<string, any>;
              v0?: Record<string, any>;
              vercel?: Record<string, any>;
              vertex?: Record<string, any>;
              xai?: Record<string, any>;
              zai?: Record<string, any>;
            } | null;
            publicAccess?: boolean;
            sandboxes?: Array<string>;
            scheduler?: Record<string, any> | null;
            session?: Record<string, any> | null;
            skills?: Record<string, any> | null;
            subagent?: Record<string, any> | null;
            tools?: Record<string, Record<string, any>> | null;
            transcription?: { modelId?: string; provider?: string } | null;
            workspaces?: Array<Record<string, any>> | null;
          };
          maxTokens?: number;
          maxTurns?: number;
          memoryToolEnabled?: boolean;
          modelId?: string;
          name?: string;
          outputFormat?: Record<string, any> | null;
          permissionMode?: string;
          provider?:
            | "alibaba"
            | "anthropic"
            | "azure"
            | "baseten"
            | "bedrock"
            | "cerebras"
            | "chatgpt"
            | "cloudflare"
            | "cohere"
            | "custom"
            | "deepinfra"
            | "deepseek"
            | "fireworks"
            | "google"
            | "groq"
            | "huggingface"
            | "llmgateway"
            | "minimax"
            | "mistral"
            | "moonshotai"
            | "ollama"
            | "openai"
            | "openrouter"
            | "perplexity"
            | "togetherai"
            | "v0"
            | "vercel"
            | "vertex"
            | "xai"
            | "zai";
          providerOptions?: any;
          runtimeVariables?: Array<{ key: string; value: string }>;
          searchToolConfig?: any;
          searchToolEnabled?: boolean;
          systemPrompt?: string;
          temperature?: number;
        },
        Id<"agentConfigs">
      >;
      updateRuntimeRefs: FunctionReference<
        "mutation",
        "public",
        {
          configId: Id<"agentConfigs">;
          sandboxes: Array<string>;
          workspaces: Array<{
            name: string;
            sandbox?: string | null;
            workspaceId: string;
          }> | null;
        },
        Id<"agentConfigs">
      >;
      updateSubagentRefs: FunctionReference<
        "mutation",
        "public",
        {
          calleeConfigIds: Array<Id<"agentConfigs">>;
          configId: Id<"agentConfigs">;
        },
        Id<"agentConfigs">
      >;
      userTokenRequirement: FunctionReference<
        "query",
        "public",
        { configId: Id<"agentConfigs"> },
        boolean | null
      >;
    };
    crons: {
      listForProject: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects"> },
        Array<{
          _creationTime: number;
          _id: Id<"crons">;
          accountId: Id<"accounts">;
          agentId: Id<"agents">;
          context?: "new" | "inherited";
          conversationKey?: string;
          createdAt: number;
          createdBy?: Id<"users">;
          creator?: { avatarUrl?: string; name: string };
          description?: string;
          events: Array<any>;
          lastError?: string;
          lastInvokedAt?: number;
          lastStatus?: "started" | "completed" | "failed";
          managedBy?: "cli";
          model?: Record<string, any>;
          name: string;
          scheduleExpression: string;
          scheduledRunId?: Id<"_scheduled_functions">;
          status: "active" | "paused";
          timezone?: string;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
          updatedAt: number;
        }>
      >;
      listRunsForProject: FunctionReference<
        "query",
        "public",
        { cronId: Id<"crons">; projectId: Id<"projects"> },
        Array<{
          _creationTime: number;
          _id: Id<"cronRuns">;
          accountId: Id<"accounts">;
          completedAt?: number;
          conversationKey: string;
          cronId: Id<"crons">;
          error?: string;
          eventId: string;
          ingressConversationKey?: string;
          ingressEventId?: string;
          oneShot?: boolean;
          startedAt: number;
          status: "started" | "completed" | "failed";
          waitingOn?: Array<string>;
        }>
      >;
    };
    cronsPublic: {
      create: FunctionReference<
        "mutation",
        "public",
        {
          agentId: Id<"agents">;
          conversationKey?: string;
          description?: string;
          input: string;
          name: string;
          scheduleExpression: string;
          status: "active" | "paused";
          timezone?: string;
        },
        { cronId: string }
      >;
      remove: FunctionReference<"mutation", "public", { cronId: string }, null>;
      update: FunctionReference<
        "mutation",
        "public",
        {
          agentId?: Id<"agents">;
          conversationKey?: string | null;
          cronId: string;
          description?: string | null;
          input?: string;
          name?: string;
          scheduleExpression?: string;
          status?: "active" | "paused";
          timezone?: string;
        },
        null
      >;
    };
    deployments: {
      createNamedKey: FunctionReference<
        "mutation",
        "public",
        { name: string; projectId: Id<"projects">; stageId: Id<"stages"> },
        { id: Id<"runtimeKeys">; rawApiKey: string }
      >;
      ensureForStage: FunctionReference<
        "mutation",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        {
          _id: Id<"agentDeployments">;
          endpointId: string;
          keyHint: string;
          projectSlug: string;
          rawApiKey: string;
          stageSlug: string;
        }
      >;
      getForStage: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        {
          _id: Id<"agentDeployments">;
          endpointId: string;
          keyHint: string;
          projectSlug: string;
          stageSlug: string;
          updatedAt: number;
        } | null
      >;
      listNamedKeys: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        Array<{
          createdAt: number;
          createdBy: string;
          id: Id<"runtimeKeys">;
          keyHint: string;
          lastUsedAt?: number;
          name: string;
        }>
      >;
      mintStageSession: FunctionReference<
        "mutation",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        { expiresAt: number; token: string } | null
      >;
      revealKeyForStage: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        {
          apiKey: string;
          createdAt?: number;
          createdBy?: string;
          lastUsedAt?: number;
        } | null
      >;
      revokeNamedKey: FunctionReference<
        "mutation",
        "public",
        {
          id: Id<"runtimeKeys">;
          projectId: Id<"projects">;
          stageId: Id<"stages">;
        },
        null
      >;
      rotate: FunctionReference<
        "mutation",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        {
          _id: Id<"agentDeployments">;
          endpointId: string;
          keyHint: string;
          projectSlug: string;
          rawApiKey: string;
          stageSlug: string;
        }
      >;
      rotateUserTokenSecret: FunctionReference<
        "mutation",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        { hint: string; secret: string }
      >;
      userTokenSecretForStage: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        { createdAt?: number; hint: string } | null
      >;
    };
    dreams: {
      recent: FunctionReference<
        "query",
        "public",
        { configId: Id<"agentConfigs"> },
        Array<{
          agentId: Id<"agents">;
          canUndo: boolean;
          changes: Array<{
            kind: "learned" | "fixed" | "merged" | "removed";
            note: string;
            title: string;
          }>;
          chatsRead: number;
          costUsd?: number;
          dreamId: Id<"dreams">;
          error?: string;
          finishedAt?: string;
          startedAt: string;
          status: "running" | "completed" | "failed";
          subject?: string;
          traceId?: string;
          undoneAt?: string;
        }>
      >;
      undo: FunctionReference<
        "action",
        "public",
        { configId: Id<"agentConfigs">; dreamId: Id<"dreams"> },
        null
      >;
    };
    policies: {
      create: FunctionReference<
        "mutation",
        "public",
        {
          description?: string;
          document: any;
          name: string;
          projectId: Id<"projects">;
          stageId: Id<"stages">;
        },
        Id<"agentPolicies">
      >;
      listForStage: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        Array<{
          _creationTime: number;
          _id: Id<"agentPolicies">;
          accountId: Id<"accounts">;
          createdAt: number;
          createdBy?: Id<"users">;
          deletedAt?: number;
          description?: string;
          document: {
            mode?: "enforce" | "audit";
            rules: Array<{
              actions: Array<string>;
              conditions?: Array<{
                attribute: string;
                operator:
                  | "equals"
                  | "notEquals"
                  | "in"
                  | "notIn"
                  | "prefix"
                  | "contains";
                value:
                  | string
                  | number
                  | boolean
                  | Array<string>
                  | Array<number>
                  | Array<boolean>;
              }>;
              effect: "allow" | "deny";
              id: string;
              resources?: {
                filePaths?: Array<string>;
                mcpIds?: Array<string>;
                resourceIds?: Array<string>;
                skillPaths?: Array<string>;
                subagentIds?: Array<string>;
                toolNames?: Array<string>;
                workspaceIds?: Array<string>;
                workspaceNames?: Array<string>;
              };
            }>;
            version: 1;
          };
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          projectId?: Id<"projects">;
          stageId?: Id<"stages">;
          status: "active" | "deleted";
          updatedAt: number;
        }>
      >;
      remove: FunctionReference<
        "mutation",
        "public",
        { policyId: Id<"agentPolicies"> },
        Id<"agentPolicies">
      >;
      update: FunctionReference<
        "mutation",
        "public",
        {
          description?: string | null;
          document?: any;
          name?: string;
          policyId: Id<"agentPolicies">;
        },
        Id<"agentPolicies">
      >;
      usageCounts: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        Record<string, number>
      >;
    };
  };
  agentDock: {
    apply: FunctionReference<
      "action",
      "public",
      {
        baseRevision: number | null;
        files: Array<{ content: string; path: string }>;
        message: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
      },
      {
        commitSha?: string;
        durationMs: number;
        manifestHash: string;
        phase: "verifying" | "deployed";
        phases: Record<string, number>;
        revision: number;
      }
    >;
    commitChange: FunctionReference<
      "action",
      "public",
      {
        baseSha: string;
        branch: string;
        files: Array<{ content: string | null; path: string }>;
        fullName: string;
        message: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
      },
      { sha: string; url: string; viaPullRequest: boolean }
    >;
    repoFiles: FunctionReference<
      "action",
      "public",
      { projectId: Id<"projects">; stageId: Id<"stages"> },
      {
        baseSha: string;
        branch: string;
        files: Array<{ content: string; path: string }>;
        fullName: string;
        omitted: number;
      } | null
    >;
    session: FunctionReference<
      "mutation",
      "public",
      { conversationKey?: string; projectId?: Id<"projects"> },
      {
        agentId: string;
        expiresAt: number;
        runtimeKey: string;
        url: string;
        userToken: string;
      } | null
    >;
    sync: FunctionReference<
      "action",
      "public",
      { projectId: Id<"projects">; stageId: Id<"stages"> },
      {
        commitSha?: string;
        durationMs: number;
        manifestHash: string;
        phase: "verifying" | "deployed";
        phases: Record<string, number>;
        revision: number;
      }
    >;
  };
  apiKeys: {
    listForOrg: FunctionReference<
      "query",
      "public",
      {},
      {
        keys: Array<{
          _id?: Id<"accountApiKeys">;
          actions?: Array<
            | "account:read"
            | "account:write"
            | "agents:read"
            | "agents:write"
            | "audit:read"
            | "audit:write"
            | "channels:read"
            | "channels:write"
            | "crons:read"
            | "crons:write"
            | "env:read"
            | "env:write"
            | "hooks:read"
            | "hooks:write"
            | "mcp:read"
            | "mcp:write"
            | "policies:read"
            | "policies:write"
            | "runs:read"
            | "runs:write"
            | "sandboxes:read"
            | "sandboxes:write"
            | "skills:read"
            | "skills:write"
            | "workspaces:read"
            | "workspaces:write"
          >;
          createdAt: number;
          createdBy?: { avatarUrl?: string; name: string };
          description?: string;
          expiresAt?: number;
          keyHint?: string;
          lastUsedAt?: number;
          name: string;
          projectId?: Id<"projects">;
          stageId?: Id<"stages">;
        }>;
        stages: Array<{
          projectId: Id<"projects">;
          projectName: string;
          stageId: Id<"stages">;
          stageName: string;
        }>;
      } | null
    >;
    listForProject: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects"> },
      {
        api: Array<{
          _id: Id<"deployKeys">;
          createdAt: number;
          createdBy?: { avatarUrl?: string; name: string };
          description?: string;
          keyHint: string;
          lastUsedAt?: number;
          name: string;
          stageId: Id<"stages">;
          stageName: string;
        }>;
        runtime: Array<{
          keyHint: string;
          lastUsedAt?: number;
          rotatedAt?: number;
          rotatedBy?: { avatarUrl?: string; name: string };
          stageId: Id<"stages">;
          stageName: string;
        }>;
        writable: Array<{ _id: Id<"stages">; name: string }>;
      } | null
    >;
  };
  canvas: {
    addSandbox: FunctionReference<
      "mutation",
      "public",
      {
        config: Record<string, any>;
        name: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
      },
      { nodeId: string; sandboxId: Id<"sandboxConfigs"> }
    >;
    cliManagedResourceNames: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; stageId: Id<"stages"> },
      { agent: Array<string>; sandbox: Array<string>; workspace: Array<string> }
    >;
    getByProject: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; stageId?: Id<"stages"> },
      null | {
        edges: Array<{
          animated?: boolean;
          id: string;
          source: string;
          target: string;
        }>;
        nodes: Array<{
          data: any;
          id: string;
          position: { x: number; y: number };
          type: "agent" | "sandbox" | "workspace" | "mcp" | "skill";
        }>;
        updatedAt: number;
      }
    >;
    resourceOwnership: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; stageId: Id<"stages"> },
      Record<string, "cli" | "dashboard" | "api">
    >;
    saveLayout: FunctionReference<
      "mutation",
      "public",
      {
        edges: Array<{
          animated?: boolean;
          id: string;
          source: string;
          target: string;
        }>;
        nodes: Array<{
          data: any;
          id: string;
          position: { x: number; y: number };
          type: "agent" | "sandbox" | "workspace" | "mcp" | "skill";
        }>;
        projectId: Id<"projects">;
        seen?: number;
        stageId: Id<"stages">;
      },
      {
        edges: Array<{
          animated?: boolean;
          id: string;
          source: string;
          target: string;
        }>;
        layoutId: Id<"canvasLayouts">;
        nodes: Array<{
          data: any;
          id: string;
          position: { x: number; y: number };
          type: "agent" | "sandbox" | "workspace" | "mcp" | "skill";
        }>;
      }
    >;
  };
  cli: {
    auth: {
      approveLogin: FunctionReference<
        "mutation",
        "public",
        { codeChallenge: string; orgId: Id<"orgs"> },
        null
      >;
      mcpSignInOrgs: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          disabled: boolean;
          name: string;
          orgId: Id<"orgs">;
          provisioned: boolean;
          role: "owner" | "admin" | "member";
          selected: boolean;
          slug: string;
        }>
      >;
    };
  };
  dashboardReads: {
    activeAccount: FunctionReference<
      "query",
      "public",
      { requiredRole?: "owner" | "admin" | "member" },
      {
        accountId: Id<"accounts">;
        role: "owner" | "admin" | "member";
        status: "active" | "disabled";
      } | null
    >;
    activeOrg: FunctionReference<
      "query",
      "public",
      {},
      {
        _creationTime: number;
        _id: Id<"orgs">;
        createdAt: number;
        name: string;
        onboardedAt?: number;
        ownerAuthId: string;
        plan: "free" | "pro";
        slug: string;
      } | null
    >;
    orgs: FunctionReference<
      "query",
      "public",
      {},
      Array<{
        _creationTime: number;
        _id: Id<"orgs">;
        createdAt: number;
        name: string;
        onboardedAt?: number;
        ownerAuthId: string;
        plan: "free" | "pro";
        slug: string;
      }>
    >;
    projectById: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects"> },
      null | {
        _creationTime: number;
        _id: Id<"projects">;
        authId: string;
        description?: string;
        linkClaim?: { expiresAt: number; repoId: number };
        name: string;
        orgId: Id<"orgs">;
        repo?: {
          deployKeyIds: Array<Id<"deployKeys">>;
          developmentBranch?: string;
          fullName: string;
          installationId: number;
          productionBranch?: string;
          protectedSecrets: boolean;
          repoId: number;
          rootDirectory: string;
          setupPullRequestUrl?: string;
        };
        slug: string;
        updatedAt: number;
      }
    >;
    projects: FunctionReference<
      "query",
      "public",
      {},
      Array<{
        _creationTime: number;
        _id: Id<"projects">;
        authId: string;
        description?: string;
        linkClaim?: { expiresAt: number; repoId: number };
        name: string;
        orgId: Id<"orgs">;
        repo?: {
          deployKeyIds: Array<Id<"deployKeys">>;
          developmentBranch?: string;
          fullName: string;
          installationId: number;
          productionBranch?: string;
          protectedSecrets: boolean;
          repoId: number;
          rootDirectory: string;
          setupPullRequestUrl?: string;
        };
        slug: string;
        updatedAt: number;
      }>
    >;
    stages: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects"> },
      Array<{
        _creationTime: number;
        _id: Id<"stages">;
        authId: string;
        deploymentRegion?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
        isDefault: boolean;
        kind: "development" | "production" | "custom";
        name: string;
        projectId: Id<"projects">;
        updatedAt: number;
      }>
    >;
  };
  deployKeys: {
    create: FunctionReference<
      "mutation",
      "public",
      {
        description?: string;
        name: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
      },
      { _id: Id<"deployKeys">; keyHint: string; token: string }
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { deployKeyId: Id<"deployKeys"> },
      Id<"deployKeys">
    >;
  };
  environmentVariables: {
    list: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; stageId: Id<"stages"> },
      Array<{
        _creationTime: number;
        _id: Id<"environmentVariables">;
        name: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
        updatedAt: number;
        value: string;
      }>
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { variableId: Id<"environmentVariables"> },
      Id<"environmentVariables">
    >;
    reveal: FunctionReference<
      "mutation",
      "public",
      {
        projectId: Id<"projects">;
        stageId: Id<"stages">;
        variableId: Id<"environmentVariables">;
      },
      { value: string }
    >;
    set: FunctionReference<
      "mutation",
      "public",
      {
        name: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
        value: string;
      },
      Id<"environmentVariables">
    >;
  };
  github: {
    begin: FunctionReference<
      "mutation",
      "public",
      {
        createRepo?: {
          baseUrl: string;
          name: string;
          owner: string;
          private: boolean;
          projectId: Id<"projects">;
        };
        returnTo?: string;
      },
      { url: string }
    >;
    finish: FunctionReference<
      "action",
      "public",
      { code: string; installationId?: number; state: string },
      { installUrl?: string; projectId?: Id<"projects">; returnTo?: string }
    >;
    inspectRepo: FunctionReference<
      "action",
      "public",
      { installationId: number; projectId?: Id<"projects">; repoId: number },
      {
        branches: Array<string>;
        repo: {
          defaultBranch: string;
          fullName: string;
          installationId: number;
          private: boolean;
          repoId: number;
        };
        roots: Array<{
          installDirectory: string;
          manager: "bun" | "npm" | "pnpm" | "yarn";
          rootDirectory: string;
        }>;
      }
    >;
    linkRepo: FunctionReference<
      "action",
      "public",
      {
        projectId: Id<"projects">;
        target: {
          baseUrl: string;
          developmentBranch?: string | null;
          installationId: number;
          productionBranch?: string | null;
          repoId: number;
          rootDirectory: string;
        };
      },
      {
        deployKeyIds: Array<Id<"deployKeys">>;
        developmentBranch?: string;
        fullName: string;
        installationId: number;
        productionBranch?: string;
        protectedSecrets: boolean;
        repoId: number;
        rootDirectory: string;
        setupPullRequestUrl?: string;
      }
    >;
    listRepos: FunctionReference<
      "action",
      "public",
      { projectId?: Id<"projects"> },
      Array<{
        defaultBranch: string;
        fullName: string;
        installationId: number;
        private: boolean;
        repoId: number;
      }>
    >;
    status: FunctionReference<
      "query",
      "public",
      { projectId?: Id<"projects"> },
      {
        canConnect: boolean;
        canLink: boolean;
        configured: boolean;
        deploys: Array<{
          branch: string;
          conclusion?: string;
          error?: string;
          runId: number;
          sha: string;
          status: string;
          updatedAt: number;
          url: string;
        }>;
        hasProduction: boolean;
        installations: Array<{
          accountType: "User" | "Organization";
          installationId: number;
          login: string;
        }>;
        repo?: {
          deployKeyIds: Array<Id<"deployKeys">>;
          developmentBranch?: string;
          fullName: string;
          installationId: number;
          productionBranch?: string;
          protectedSecrets: boolean;
          repoId: number;
          rootDirectory: string;
          setupPullRequestUrl?: string;
        };
        webUrl?: string;
      }
    >;
    unlinkRepo: FunctionReference<
      "mutation",
      "public",
      { projectId: Id<"projects"> },
      null
    >;
  };
  logs: {
    fetchAgentNames: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; stageId?: Id<"stages"> },
      Array<{ agentId: string; name: string }>
    >;
    fetchAgentRuns: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; since: number; stageId?: Id<"stages"> },
      Array<{
        agentConfigId: Id<"agentConfigs">;
        agentId: string | null;
        hours: Array<{ completed: number; failed: number; start: number }>;
        lastFinishedAt: number | null;
        name: string;
      }>
    >;
    fetchModelRates: FunctionReference<
      "query",
      "public",
      { models: Array<{ modelId: string; modelProvider: string }> },
      Array<{
        cacheRead: number;
        cacheWrite: number;
        input: number;
        modelId: string;
        modelProvider: string;
        output: number;
      }>
    >;
    fetchMonthCost: FunctionReference<
      "query",
      "public",
      { nowMs: number; projectId: Id<"projects">; stageId?: Id<"stages"> },
      {
        days: Array<{ day: string; usd: number }>;
        forecastUsd: number;
        month: string;
        soFarUsd: number;
        unpricedModels: Array<string>;
      }
    >;
    fetchProjectRuns: FunctionReference<
      "query",
      "public",
      { since: number },
      Array<{
        hours: Array<{ completed: number; failed: number; start: number }>;
        projectId: Id<"projects">;
      }>
    >;
    fetchUsageStats: FunctionReference<
      "query",
      "public",
      {
        projectId: Id<"projects">;
        range: "1h" | "3h" | "1d" | "7d" | "30d" | "1y";
        stageId?: Id<"stages">;
      },
      {
        binSeconds: number;
        buckets: Array<{
          agentSandboxCpuUsec: number;
          bucketStart: number;
          cacheWriteTokens: number;
          cachedInputTokens: number;
          inputTokens: number;
          invocations: number;
          modelCalls: number;
          modelId: string;
          modelProvider: string;
          outputTokens: number;
          reasoningTokens: number;
          runtimeWallMs: number;
          toolSandboxCpuUsec: number;
          totalTokens: number;
        }>;
        endTimeMs: number;
        range: "1h" | "3h" | "1d" | "7d" | "30d" | "1y";
        rates: Array<{
          cacheRead: number;
          cacheWrite: number;
          input: number;
          modelId: string;
          modelProvider: string;
          output: number;
        }>;
        startTimeMs: number;
        totals: {
          agentSandboxCpuUsec: number;
          cacheWriteTokens: number;
          cachedInputTokens: number;
          inputTokens: number;
          invocations: number;
          modelCalls: number;
          outputTokens: number;
          reasoningTokens: number;
          runtimeWallMs: number;
          toolSandboxCpuUsec: number;
          totalTokens: number;
        };
      }
    >;
    fetchUsageTasks: FunctionReference<
      "query",
      "public",
      {
        endMs: number;
        models?: Array<string>;
        projectId: Id<"projects">;
        stageId?: Id<"stages">;
        startMs: number;
      },
      {
        tasks: Array<{
          agentId: string;
          cacheWriteTokens: number;
          cachedInputTokens: number;
          durationMs: number;
          finishedAt: number;
          inputPreview: string | null;
          inputTokens: number;
          modelId: string;
          modelProvider: string;
          outputTokens: number;
          reasoningTokens: number;
          status: "completed" | "failed";
          stepCount: number;
          totalTokens: number;
          traceId: string | null;
        }>;
        truncated: boolean;
      }
    >;
  };
  mcp: {
    callTool: FunctionReference<
      "action",
      "public",
      {
        inputJson?: string;
        nodeId: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
        toolName: string;
      },
      { durationMs: number; isError: boolean; text: string }
    >;
    getByNode: FunctionReference<
      "query",
      "public",
      { nodeId: string; projectId: Id<"projects">; stageId: Id<"stages"> },
      null | {
        _creationTime: number;
        _id: Id<"mcp">;
        accountId: Id<"accounts">;
        allowedTools?: Array<string>;
        bundleStorageKey?: string;
        command?: Array<string>;
        connection?: {
          clientId: string;
          expiresAt: number;
          resource: string;
          tokenUrl: string;
          updatedAt: number;
        };
        connectionCiphertext?: string;
        connectionIv?: string;
        connectionTag?: string;
        createdAt: number;
        deletedAt?: number;
        description?: string;
        disabled?: boolean;
        explorerTokenId?: Id<"environmentVariables">;
        headers?: Record<string, string>;
        name: string;
        nodeId?: string;
        oauth?: {
          clientId: string;
          clientSecret: string;
          refreshToken: string;
          tokenUrl?: string;
        };
        projectId: Id<"projects">;
        runtime?: "auto" | "lambda";
        sandbox?: string;
        sensitive?: boolean | "hash-only" | Array<string>;
        sha256?: string;
        sourceCode?: string;
        stageId: Id<"stages">;
        status: "active" | "deleted";
        transport: "http" | "hosted" | "machine";
        updatedAt: number;
        url?: string;
        workersCompatible?: boolean;
      }
    >;
    listByStage: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; stageId?: Id<"stages"> },
      Array<{
        disabled: boolean;
        name: string;
        nodeId: string;
        sandbox: string | null;
        transport: "http" | "hosted" | "machine";
      }>
    >;
    listTools: FunctionReference<
      "action",
      "public",
      { nodeId: string; projectId: Id<"projects">; stageId: Id<"stages"> },
      Array<{ description?: string; inputSchemaJson: string; name: string }>
    >;
    removeForNode: FunctionReference<
      "action",
      "public",
      { nodeId: string; projectId: Id<"projects">; stageId: Id<"stages"> },
      null
    >;
    saveForNode: FunctionReference<
      "action",
      "public",
      {
        bundle?: string;
        description?: string;
        disabled?: boolean;
        enableOnAgent?: Id<"agentConfigs">;
        headers?: Record<string, string>;
        nodeId: string;
        nodeLabel: string;
        projectId: Id<"projects">;
        runtime?: "auto" | "lambda";
        sourceCode?: string;
        stageId: Id<"stages">;
        token?: string;
        url?: string;
      },
      {
        serverId: Id<"mcp">;
        tools: Array<{
          description?: string;
          inputSchemaJson: string;
          name: string;
        }>;
        verified: boolean;
      }
    >;
  };
  org: {
    invitations: {
      accept: FunctionReference<
        "mutation",
        "public",
        { invitationId: Id<"orgInvitations"> },
        null | string
      >;
      create: FunctionReference<
        "mutation",
        "public",
        {
          email: string;
          orgId: Id<"orgs">;
          role?: "owner" | "admin" | "member";
          roleId?: Id<"orgRoles">;
        },
        Id<"orgInvitations">
      >;
      decline: FunctionReference<
        "mutation",
        "public",
        { invitationId: Id<"orgInvitations"> },
        null
      >;
      list: FunctionReference<
        "query",
        "public",
        { orgId: Id<"orgs"> },
        Array<{
          createdAt: number;
          email: string;
          hasAccount: boolean;
          invitationId: Id<"orgInvitations">;
          invitedBy?: { avatarUrl?: string; name: string };
          role: "owner" | "admin" | "member";
          roleName?: string;
        }>
      >;
      listMine: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          invitationId: Id<"orgInvitations">;
          invitedBy?: { avatarUrl?: string; name: string };
          orgId: Id<"orgs">;
          orgName: string;
          role: "owner" | "admin" | "member";
          roleName?: string;
        }>
      >;
      revoke: FunctionReference<
        "mutation",
        "public",
        { invitationId: Id<"orgInvitations"> },
        null
      >;
    };
    lifecycle: {
      provision: FunctionReference<
        "action",
        "public",
        { orgId: Id<"orgs"> },
        { accountId: Id<"accounts">; secret: string }
      >;
      rotateSecret: FunctionReference<
        "action",
        "public",
        { orgId: Id<"orgs"> },
        { secret: string }
      >;
    };
    members: {
      leave: FunctionReference<
        "mutation",
        "public",
        { orgId: Id<"orgs"> },
        null
      >;
      list: FunctionReference<
        "query",
        "public",
        { orgId: Id<"orgs"> },
        Array<{
          avatarUrl?: string;
          createdAt: number;
          email: string;
          invitedBy?: { avatarUrl?: string; name: string };
          isOwner: boolean;
          membershipId: Id<"orgMembers">;
          name: string;
          role: "owner" | "admin" | "member";
          roleId?: Id<"orgRoles">;
          roleName?: string;
          userId: Id<"users">;
        }>
      >;
      remove: FunctionReference<
        "mutation",
        "public",
        { membershipId: Id<"orgMembers"> },
        null
      >;
      updateRole: FunctionReference<
        "mutation",
        "public",
        {
          membershipId: Id<"orgMembers">;
          role: "owner" | "admin" | "member";
          roleId?: Id<"orgRoles">;
        },
        null
      >;
    };
    orgs: {
      create: FunctionReference<
        "mutation",
        "public",
        { name: string },
        Id<"orgs">
      >;
      getOrCreate: FunctionReference<
        "mutation",
        "public",
        {},
        { needsProvision: boolean; orgId: Id<"orgs"> }
      >;
      remove: FunctionReference<
        "mutation",
        "public",
        { orgId: Id<"orgs"> },
        null
      >;
      setActive: FunctionReference<
        "mutation",
        "public",
        { orgId: Id<"orgs"> },
        null
      >;
      update: FunctionReference<
        "mutation",
        "public",
        { name?: string; orgId: Id<"orgs"> },
        null
      >;
    };
  };
  project: {
    create: FunctionReference<
      "mutation",
      "public",
      { description?: string; name: string },
      Id<"projects">
    >;
    openHome: FunctionReference<
      "mutation",
      "public",
      { project?: string; stage?: string },
      {
        needsProvision: boolean;
        orgId: Id<"orgs">;
        projectId: null | Id<"projects">;
        stageId: null | Id<"stages">;
      }
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { projectId: Id<"projects"> },
      Id<"projects">
    >;
    update: FunctionReference<
      "mutation",
      "public",
      { description?: string; name?: string; projectId: Id<"projects"> },
      Id<"projects">
    >;
  };
  sandbox: {
    auditEvents: {
      listForInstance: FunctionReference<
        "query",
        "public",
        { limit?: number; reservationKey: string },
        Array<{
          _creationTime: number;
          _id: Id<"sandboxAuditEvents">;
          accountId: Id<"accounts">;
          action:
            | "reserve"
            | "suspend"
            | "resume"
            | "terminate"
            | "snapshot"
            | "refresh"
            | "exec"
            | "terminal";
          actorEmail?: string;
          actorId?: string;
          actorName?: string;
          actorSource: "dashboard" | "agent" | "service" | "unknown";
          createdAt: number;
          durationMs?: number;
          errorMessage?: string;
          exitCode?: number;
          projectId?: Id<"projects">;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          result: "ok" | "error";
          sandboxConfigId?: Id<"sandboxConfigs">;
          stageId?: Id<"stages">;
          status?:
            "running" | "suspending" | "suspended" | "terminating" | "error";
          taskId?: string;
          traceId?: string;
          truncated?: boolean;
        }>
      >;
    };
    instances: {
      listForActiveOrg: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId: Id<"stages"> },
        Array<{
          _creationTime: number;
          _id: Id<"sandboxInstances">;
          accountId: Id<"accounts">;
          agentId?: string;
          burstBilled?: { gbSeconds: number; vcpuSeconds: number };
          conversationKey?: string;
          createdAt: number;
          createdByTaskId?: string;
          createdByTraceId?: string;
          egress?: "allow-all" | "deny-all" | "restricted";
          ephemeral?: boolean;
          errorMessage?: string;
          externalId: string;
          idleTimeoutSeconds?: number;
          lastUsedAt: number;
          lastUsedTaskId?: string;
          lastUsedTraceId?: string;
          logStream?: string;
          meteredUntil?: number;
          name: string;
          ownCredentials?: boolean;
          permissionMode?: "edit" | "ask" | "bypass";
          projectId?: Id<"projects">;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          sandboxConfigId?: Id<"sandboxConfigs">;
          snapshotId?: string;
          specs: { memoryMb: number; storageGb?: number; vcpu: number };
          specsVerified?: boolean;
          stageId?: Id<"stages">;
          status:
            "running" | "suspending" | "suspended" | "terminating" | "error";
          suspendedAt?: number;
          workspaceId?: string;
          workspaceName?: string;
        }>
      >;
    };
    machines: {
      listForActiveOrg: FunctionReference<
        "query",
        "public",
        { projectId: Id<"projects">; stageId?: Id<"stages"> },
        Array<{
          _creationTime: number;
          _id: Id<"machineConnections">;
          accountId: Id<"accounts">;
          allowedAgents?: Array<string>;
          computer: boolean;
          connectedAt: number;
          connectionId: string;
          disconnectedAt?: number;
          hostname?: string;
          lastSeenAt: number;
          mcp: Array<string>;
          name: string;
          platform?: string;
          projectId?: Id<"projects">;
          sandboxConfigId: Id<"sandboxConfigs">;
          specs?: { memoryMb: number; storageGb?: number; vcpu: number };
          stageId?: Id<"stages">;
        }>
      >;
    };
    public: {
      createSnapshot: FunctionReference<
        "action",
        "public",
        {
          name: string;
          reservationKey: string;
          sandboxId: Id<"sandboxConfigs">;
        },
        null
      >;
      openTerminal: FunctionReference<
        "action",
        "public",
        { reservationKey: string; sandboxId: Id<"sandboxConfigs"> },
        { expiresAt: number; token: string; websocketPath: string }
      >;
      refreshSandbox: FunctionReference<
        "action",
        "public",
        { reservationKey: string; sandboxId: Id<"sandboxConfigs"> },
        null
      >;
      resumeSandbox: FunctionReference<
        "action",
        "public",
        { reservationKey: string; sandboxId: Id<"sandboxConfigs"> },
        null
      >;
      runSandboxCommand: FunctionReference<
        "action",
        "public",
        {
          code: string;
          reservationKey: string;
          sandboxId: Id<"sandboxConfigs">;
        },
        {
          durationMs: number;
          exitCode: number | null;
          ok: boolean;
          provider: string;
          runtime: string;
          stderr: string;
          stdout: string;
          truncated: boolean;
        }
      >;
      suspendSandbox: FunctionReference<
        "action",
        "public",
        { reservationKey: string; sandboxId: Id<"sandboxConfigs"> },
        null
      >;
      terminateSandbox: FunctionReference<
        "action",
        "public",
        { reservationKey: string; sandboxId: Id<"sandboxConfigs"> },
        null
      >;
    };
    snapshots: {
      listForActiveOrg: FunctionReference<
        "query",
        "public",
        {},
        Array<{
          _creationTime: number;
          _id: Id<"sandboxSnapshots">;
          accountId: Id<"accounts">;
          baseImage: string;
          createdAt: number;
          externalImageId: string;
          lastUsedAt: number;
          name: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          pulledCount: number;
          scope?:
            "account" | { projectId: Id<"projects">; stageId: Id<"stages"> };
          stageName?: string;
          status:
            | "pending"
            | "building"
            | "pulling"
            | "active"
            | "inactive"
            | "error"
            | "build_failed";
        }>
      >;
    };
  };
  skillsPublic: {
    createFromGithub: FunctionReference<
      "action",
      "public",
      { bearerToken: string; githubUrl: string },
      { description: string; name: string; path: string }
    >;
    createFromJson: FunctionReference<
      "action",
      "public",
      {
        bearerToken: string;
        content: string;
        description: string;
        name: string;
      },
      { description: string; name: string; path: string }
    >;
    publishSkill: FunctionReference<
      "action",
      "public",
      { bearerToken: string; nodeId: string; projectId: Id<"projects"> },
      { description: string; name: string; path: string; sizeBytes: number }
    >;
  };
  stage: {
    create: FunctionReference<
      "mutation",
      "public",
      {
        duplicateFromId?: Id<"stages">;
        name: string;
        projectId: Id<"projects">;
      },
      Id<"stages">
    >;
    ensureDefault: FunctionReference<
      "mutation",
      "public",
      { projectId: Id<"projects"> },
      null | Id<"stages">
    >;
    initializeProduction: FunctionReference<
      "mutation",
      "public",
      {
        deploymentRegion: "ap-southeast-1" | "eu-west-1" | "us-east-1";
        projectId: Id<"projects">;
        sourceStageId: Id<"stages">;
      },
      Id<"stages">
    >;
    remove: FunctionReference<
      "mutation",
      "public",
      { stageId: Id<"stages"> },
      Id<"stages">
    >;
  };
  stageDeploys: {
    canvas: FunctionReference<
      "query",
      "public",
      { deployId: Id<"stageDeploys"> },
      {
        edges: Array<{
          animated?: boolean;
          id: string;
          source: string;
          target: string;
        }>;
        nodes: Array<{
          data: any;
          id: string;
          position: { x: number; y: number };
          type: "agent" | "sandbox" | "workspace" | "mcp" | "skill";
        }>;
      } | null
    >;
    handChanges: FunctionReference<
      "query",
      "public",
      { stageId: Id<"stages"> },
      {
        changes: Array<{
          at: number;
          by: string;
          change: "added" | "changed" | "removed";
          kind: "agent" | "sandbox" | "workspace";
          name: string;
        }>;
        syncedAt: number;
        unchecked: null | "busy" | "old";
      } | null
    >;
    list: FunctionReference<
      "query",
      "public",
      { stageId: Id<"stages"> },
      Array<{
        branch?: string;
        by: string;
        changes: Array<{
          change: "added" | "changed" | "removed";
          fields?: Array<string>;
          kind: string;
          name: string;
        }>;
        commitSha?: string;
        createdAt: number;
        dirty?: boolean;
        error?: string;
        id: Id<"stageDeploys">;
        number: number;
        origin: "cli" | "apply" | "github";
        status: "live" | "replaced" | "failed";
        title?: string;
      }>
    >;
  };
  stageSources: {
    drift: FunctionReference<
      "query",
      "public",
      { stageId: Id<"stages"> },
      { outOfSync: boolean; reason?: string }
    >;
    latest: FunctionReference<
      "query",
      "public",
      { stageId: Id<"stages"> },
      {
        bytes: number;
        commitSha?: string;
        createdAt: number;
        fileCount: number;
        hash: string;
        manifestHash?: string;
        origin: "cli" | "apply" | "github";
        revision: number;
        url: string | null;
        verification?: {
          error?: string;
          phase: "verifying" | "deployed" | "failed";
          runUrl?: string;
        };
      } | null
    >;
  };
  stripe: {
    addSeat: FunctionReference<"action", "public", {}, { seats: number }>;
    createCheckoutSession: FunctionReference<
      "action",
      "public",
      { cancelUrl: string; successUrl: string },
      { url: string }
    >;
    createPortalSession: FunctionReference<
      "action",
      "public",
      { returnUrl: string },
      { url: string }
    >;
    extraUsageInvoiceUrl: FunctionReference<
      "action",
      "public",
      {},
      { url: string }
    >;
    getBillingInfo: FunctionReference<
      "query",
      "public",
      {},
      | null
      | {
          developers: number;
          kind: "owner";
          seats: number;
          subscription: null | {
            cancelAtPeriodEnd: boolean;
            currentPeriodEnd: number;
            status: string;
          };
        }
      | { kind: "member"; status: null | string }
    >;
    listOwnedOrgs: FunctionReference<
      "query",
      "public",
      {},
      Array<{ name: string; orgId: Id<"orgs">; plan: "free" | "pro" }>
    >;
    listSeatHolders: FunctionReference<
      "query",
      "public",
      {},
      Array<{ id: string; name: string; orgs: Array<string> }>
    >;
  };
  user: {
    analyticsId: FunctionReference<"query", "public", {}, null | string>;
    ensureSynced: FunctionReference<"action", "public", {}, null>;
    getCurrent: FunctionReference<
      "query",
      "public",
      {},
      null | {
        _creationTime: number;
        _id: Id<"users">;
        accountHandle?: string;
        activeOrgId?: Id<"orgs">;
        authId: string;
        avatarUrl?: string;
        deletionScheduledFor?: number;
        email: string;
        invited?: boolean;
        name: string;
        nameEdited?: boolean;
        plan: "free" | "pro";
        workosDeletionAttempts?: number;
        workosDeletionRequestedAt?: number;
      }
    >;
    requestAccountDeletion: FunctionReference<
      "mutation",
      "public",
      {},
      { scheduledFor: number }
    >;
    syncProfile: FunctionReference<
      "mutation",
      "public",
      { avatarUrl: string },
      null
    >;
    updateProfile: FunctionReference<
      "mutation",
      "public",
      { accountHandle?: string; name: string },
      Id<"users">
    >;
  };
  webhooks: {
    addAgentWebhook: FunctionReference<
      "mutation",
      "public",
      {
        agentConfigId: Id<"agentConfigs">;
        enabled?: boolean;
        events?: Array<string>;
        secret: string;
        url: string;
      },
      null
    >;
    listAgentWebhooks: FunctionReference<
      "query",
      "public",
      { projectId: Id<"projects">; stageId: Id<"stages"> },
      Array<{
        agentConfigId: Id<"agentConfigs">;
        agentName: string;
        webhooks: Array<{
          enabled: boolean;
          events: Array<string>;
          hasSecret: boolean;
          index: number;
          url?: string;
        }>;
      }>
    >;
    removeAgentWebhook: FunctionReference<
      "mutation",
      "public",
      { agentConfigId: Id<"agentConfigs">; index: number },
      null
    >;
    setAgentWebhookEnabled: FunctionReference<
      "mutation",
      "public",
      { agentConfigId: Id<"agentConfigs">; enabled: boolean; index: number },
      null
    >;
  };
  workspace: {
    files: {
      create: FunctionReference<
        "mutation",
        "public",
        {
          isFolder: boolean;
          mimeType?: string;
          name: string;
          nodeId: string;
          path: string;
          projectId: Id<"projects">;
          storageId?: Id<"_storage">;
        },
        Id<"workspaceFiles">
      >;
      generateUploadUrl: FunctionReference<"mutation", "public", {}, string>;
      getFileDownloadUrl: FunctionReference<
        "query",
        "public",
        { nodeId: string; path: string; projectId: Id<"projects"> },
        string | null
      >;
      list: FunctionReference<
        "query",
        "public",
        { nodeId: string; projectId: Id<"projects"> },
        Array<{
          _creationTime: number;
          _id: Id<"workspaceFiles">;
          authId: string;
          createdAt: number;
          isFolder: boolean;
          mimeType?: string;
          name: string;
          nodeId: string;
          path: string;
          projectId: Id<"projects">;
          sizeBytes?: number;
          storageId?: Id<"_storage">;
          updatedAt: number;
        }>
      >;
      remove: FunctionReference<
        "mutation",
        "public",
        { fileId: Id<"workspaceFiles"> },
        null
      >;
      removeFolder: FunctionReference<
        "mutation",
        "public",
        { folderPath: string; nodeId: string; projectId: Id<"projects"> },
        null
      >;
      rename: FunctionReference<
        "mutation",
        "public",
        { fileId: Id<"workspaceFiles">; newName: string },
        null
      >;
    };
    filesPublic: {
      checkpointChanges: FunctionReference<
        "action",
        "public",
        {
          name: string;
          projectId: Id<"projects">;
          to?: string;
          workspaceId: string;
        },
        {
          changes: Array<{
            change: "added" | "changed" | "removed" | "renamed";
            from?: string;
            kind: "file" | "dir" | "symlink" | "fifo" | "socket" | "whiteout";
            path: string;
          }>;
          truncated: boolean;
        }
      >;
      checkpoints: FunctionReference<
        "action",
        "public",
        { projectId: Id<"projects">; workspaceId: string },
        {
          checkpoints: Array<{ createdAt: string; name: string }>;
          writers: number;
        }
      >;
      createCheckpoint: FunctionReference<
        "action",
        "public",
        { name: string; projectId: Id<"projects">; workspaceId: string },
        { createdAt: string; name: string }
      >;
      deleteCheckpoint: FunctionReference<
        "action",
        "public",
        { name: string; projectId: Id<"projects">; workspaceId: string },
        boolean
      >;
      downloadPath: FunctionReference<
        "action",
        "public",
        { path: string; projectId: Id<"projects">; workspaceId: string },
        string
      >;
      forkCheckpoint: FunctionReference<
        "action",
        "public",
        {
          forkName?: string;
          name: string;
          projectId: Id<"projects">;
          workspaceId: string;
        },
        { name: string; workspaceId: string }
      >;
      list: FunctionReference<
        "action",
        "public",
        {
          isolated: Array<string>;
          projectId: Id<"projects">;
          workspaceId: string;
        },
        Array<{
          isFolder: boolean;
          isolated?: true;
          name: string;
          path: string;
          sizeBytes?: number;
          updatedAt?: string;
        }>
      >;
      read: FunctionReference<
        "action",
        "public",
        { path: string; projectId: Id<"projects">; workspaceId: string },
        string
      >;
      remove: FunctionReference<
        "action",
        "public",
        { path: string; projectId: Id<"projects">; workspaceId: string },
        null
      >;
      rename: FunctionReference<
        "action",
        "public",
        {
          newPath: string;
          path: string;
          projectId: Id<"projects">;
          workspaceId: string;
        },
        null
      >;
      restoreCheckpoint: FunctionReference<
        "action",
        "public",
        { name: string; projectId: Id<"projects">; workspaceId: string },
        { restored: string; savedAs: string }
      >;
      shareLink: FunctionReference<
        "action",
        "public",
        { path: string; projectId: Id<"projects">; workspaceId: string },
        { downloadPath: string; expiresInSeconds: number }
      >;
      upload: FunctionReference<
        "action",
        "public",
        {
          contentBase64: string;
          contentType?: string;
          path: string;
          projectId: Id<"projects">;
          workspaceId: string;
        },
        {
          isFolder: boolean;
          isolated?: true;
          name: string;
          path: string;
          sizeBytes?: number;
          updatedAt?: string;
        }
      >;
    };
  };
};

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: {
  account: {
    accounts: {
      create: FunctionReference<
        "mutation",
        "internal",
        {
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedBy?: Id<"users">;
          status?: "active" | "disabled";
          username: string;
        },
        {
          _creationTime: number;
          _id: Id<"accounts">;
          auditRetentionDays?: number;
          createdAt: number;
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedAt?: number;
          secretRotatedBy?: Id<"users">;
          status: "active" | "disabled";
          storageExternalId?: string;
          updatedAt: number;
          username: string;
        }
      >;
      getById: FunctionReference<
        "query",
        "internal",
        { accountId: string },
        {
          _creationTime: number;
          _id: Id<"accounts">;
          auditRetentionDays?: number;
          createdAt: number;
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedAt?: number;
          secretRotatedBy?: Id<"users">;
          status: "active" | "disabled";
          storageExternalId?: string;
          updatedAt: number;
          username: string;
        } | null
      >;
      getByOrgId: FunctionReference<
        "query",
        "internal",
        { orgId: string },
        {
          _creationTime: number;
          _id: Id<"accounts">;
          auditRetentionDays?: number;
          createdAt: number;
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedAt?: number;
          secretRotatedBy?: Id<"users">;
          status: "active" | "disabled";
          storageExternalId?: string;
          updatedAt: number;
          username: string;
        } | null
      >;
      list: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          _creationTime: number;
          _id: Id<"accounts">;
          auditRetentionDays?: number;
          createdAt: number;
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedAt?: number;
          secretRotatedBy?: Id<"users">;
          status: "active" | "disabled";
          storageExternalId?: string;
          updatedAt: number;
          username: string;
        }>
      >;
      removeBatch: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts"> },
        boolean
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          auditRetentionDays?: number | null;
          description?: string | null;
          secretHash?: string;
          secretHint?: string;
          secretRotatedBy?: Id<"users">;
          status?: "active" | "disabled";
          username?: string;
        },
        {
          _creationTime: number;
          _id: Id<"accounts">;
          auditRetentionDays?: number;
          createdAt: number;
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedAt?: number;
          secretRotatedBy?: Id<"users">;
          status: "active" | "disabled";
          storageExternalId?: string;
          updatedAt: number;
          username: string;
        } | null
      >;
    };
    apiKeys: {
      resolve: FunctionReference<
        "query",
        "internal",
        { keyHash: string; now: number },
        {
          account: {
            _creationTime: number;
            _id: Id<"accounts">;
            auditRetentionDays?: number;
            createdAt: number;
            description?: string;
            orgId: string;
            secretHash: string;
            secretHint?: string;
            secretRotatedAt?: number;
            secretRotatedBy?: Id<"users">;
            status: "active" | "disabled";
            storageExternalId?: string;
            updatedAt: number;
            username: string;
          };
          keyId: Id<"accountApiKeys">;
          principal: {
            accountId: Id<"accounts">;
            policy: {
              mode?: "enforce" | "audit";
              rules: Array<{
                actions: Array<string>;
                conditions?: Array<{
                  attribute: string;
                  operator:
                    | "equals"
                    | "notEquals"
                    | "in"
                    | "notIn"
                    | "prefix"
                    | "contains";
                  value:
                    | string
                    | number
                    | boolean
                    | Array<string>
                    | Array<number>
                    | Array<boolean>;
                }>;
                effect: "allow" | "deny";
                id: string;
                resources?: {
                  filePaths?: Array<string>;
                  mcpIds?: Array<string>;
                  resourceIds?: Array<string>;
                  skillPaths?: Array<string>;
                  subagentIds?: Array<string>;
                  toolNames?: Array<string>;
                  workspaceIds?: Array<string>;
                  workspaceNames?: Array<string>;
                };
              }>;
              version: 1;
            };
            projectId?: Id<"projects">;
            roleId: string;
            stageId?: Id<"stages">;
          };
          stampDue: boolean;
        } | null
      >;
      touchLastUsed: FunctionReference<
        "mutation",
        "internal",
        { keyId: Id<"accountApiKeys">; usedAt: number },
        null
      >;
    };
    bill: {
      forStage: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; project: string; stage: string },
        {
          enforced: boolean;
          extraUsage: {
            billedEur: number;
            soFarEur: number;
            state: "off" | "on" | "paused";
          };
          limits: Array<{
            cap: number | null;
            extraEur: number;
            extraRateEur: number | null;
            forecast: number | null;
            resource:
              "sandboxHours" | "hostedMcpHours" | "storageGb" | "egressGb";
            runsOut: string | null;
            used: number | null;
          }>;
          modelCost: {
            forecastUsd: number;
            soFarUsd: number;
            unpricedModels: Array<string>;
          };
          month: string;
          plan: "free" | "pro";
          planEur: number;
        } | null
      >;
    };
    budget: {
      claimWarning: FunctionReference<
        "mutation",
        "internal",
        { accountId: string },
        boolean
      >;
      get: FunctionReference<
        "query",
        "internal",
        { accountId: string },
        {
          enforced: boolean;
          extraUsage: "off" | "on" | "paused";
          month: string;
          plan: "free" | "pro";
          runsPerMinute: number;
          shares: {
            egressGb: number;
            hostedMcpHours: number;
            sandboxHours: number;
            storageGb: number;
          };
          usedPercent: number;
          warned: boolean;
        } | null
      >;
      listAccountIds: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        { continueCursor: string; isDone: boolean; page: Array<Id<"accounts">> }
      >;
      listWorkspaces: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            projectId?: Id<"projects">;
            workspaceId: Id<"workspaceConfigs">;
          }>;
        }
      >;
      pruneContributions: FunctionReference<
        "mutation",
        "internal",
        { projectId?: Id<"projects"> },
        null
      >;
      pruneSourceDays: FunctionReference<"mutation", "internal", {}, null>;
      pruneUsageWrites: FunctionReference<"mutation", "internal", {}, null>;
      record: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: string;
          at?: number;
          others?: Array<{
            source?: {
              agentId?: string;
              contributions?: Array<{
                traces: Array<{ endpointId: string; traceId: string }>;
                usage: {
                  egressGb?: number;
                  hostedMcpGbSeconds?: number;
                  hostedMcpRequests?: number;
                  ingressGb?: number;
                  storageGbMonths?: number;
                  workerMs?: number;
                  workerRequests?: number;
                };
              }>;
              mcpServerId?: string;
              projectId?: string;
              sandboxConfigId?: string;
              workspaceId?: string;
            };
            usage: {
              egressGb?: number;
              hostedMcpGbSeconds?: number;
              hostedMcpRequests?: number;
              ingressGb?: number;
              storageGbMonths?: number;
              workerMs?: number;
              workerRequests?: number;
            };
          }>;
          projectStorage?: Array<{
            projectId: Id<"projects">;
            storageGbMonths: number;
          }>;
          source?: {
            agentId?: string;
            contributions?: Array<{
              traces: Array<{ endpointId: string; traceId: string }>;
              usage: {
                egressGb?: number;
                hostedMcpGbSeconds?: number;
                hostedMcpRequests?: number;
                ingressGb?: number;
                storageGbMonths?: number;
                workerMs?: number;
                workerRequests?: number;
              };
            }>;
            mcpServerId?: string;
            projectId?: string;
            sandboxConfigId?: string;
            workspaceId?: string;
          };
          usage: {
            egressGb?: number;
            hostedMcpGbSeconds?: number;
            hostedMcpRequests?: number;
            ingressGb?: number;
            storageGbMonths?: number;
            workerMs?: number;
            workerRequests?: number;
          };
          workspaceStorage?: Array<{
            projectId: Id<"projects">;
            storageGbMonths: number;
            workspaceId: Id<"workspaceConfigs">;
          }>;
          writeId?: string;
        },
        null
      >;
    };
    connections: {
      disconnect: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; type: "chatgpt" },
        boolean
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          clientId: string;
          email?: string;
          expiresAt: number;
          hostId: string;
          scopes: Array<string>;
          type: "chatgpt";
          updatedAt: number;
        }>
      >;
      load: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; type: "chatgpt" },
        null | {
          accessToken: string;
          clientId: string;
          email?: string;
          expiresAt: number;
          hostId: string;
          refreshToken: string;
          scopes: Array<string>;
          type: "chatgpt";
          updatedAt: number;
        }
      >;
      revoke: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          ciphertext: string;
          clientId: string;
          iv: string;
          revokeUrl: string;
          tag: string;
        },
        null
      >;
      saveRefreshed: FunctionReference<
        "mutation",
        "internal",
        {
          accessToken: string;
          accountId: Id<"accounts">;
          expiresAt: number;
          loadedUpdatedAt: number;
          refreshToken: string;
          type: "chatgpt";
        },
        boolean
      >;
      set: FunctionReference<
        "mutation",
        "internal",
        {
          accessToken: string;
          accountId: Id<"accounts">;
          clientId: string;
          email?: string;
          expiresAt: number;
          hostId: string;
          refreshToken: string;
          scopes: Array<string>;
          type: "chatgpt";
        },
        {
          clientId: string;
          email?: string;
          expiresAt: number;
          hostId: string;
          scopes: Array<string>;
          type: "chatgpt";
          updatedAt: number;
        }
      >;
      status: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; type: "chatgpt" },
        null | {
          clientId: string;
          email?: string;
          expiresAt: number;
          hostId: string;
          scopes: Array<string>;
          type: "chatgpt";
          updatedAt: number;
        }
      >;
    };
    envVars: {
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{ name: string; updatedAt: number }>
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{ name: string; updatedAt: number }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      loadValues: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Record<string, string>
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; name: string },
        boolean
      >;
      set: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; name: string; value: string },
        null
      >;
    };
    hookCopies: {
      accountWidePage: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<Id<"accountHooks">>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      copyStage: FunctionReference<
        "mutation",
        "internal",
        { stageId: Id<"stages"> },
        { copies: number; hookIds: Array<Id<"accountHooks">> }
      >;
      countStage: FunctionReference<
        "query",
        "internal",
        { stageId: Id<"stages"> },
        { copies: number; hookIds: Array<Id<"accountHooks">> }
      >;
      run: FunctionReference<
        "action",
        "internal",
        { apply?: boolean },
        {
          agentsWithoutStage: number;
          applied: boolean;
          copies: number;
          hooks: number;
          stages: number;
          unused: number;
        }
      >;
      stagePage: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<Id<"stages">>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      strayAgentPage: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<Array<Id<"accountHooks">>>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
    };
    hooks: {
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          bundleStorageKey: string;
          description?: string;
          events: Array<
            | "agent.started"
            | "agent.step.finished"
            | "agent.finished"
            | "agent.failed"
            | "agent.approval.required"
            | "tool.call.started"
            | "tool.call.finished"
            | "tool.result"
            | "subagent.task.started"
            | "subagent.task.finished"
            | "channel.message.received"
            | "channel.message.sending"
          >;
          name: string;
          projectId: Id<"projects">;
          sha256: string;
          stageId: Id<"stages">;
        },
        Id<"accountHooks">
      >;
      getById: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; hookId: string },
        {
          _creationTime: number;
          _id: Id<"accountHooks">;
          accountId: Id<"accounts">;
          bundleStorageKey: string;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          events: Array<
            | "agent.started"
            | "agent.step.finished"
            | "agent.finished"
            | "agent.failed"
            | "agent.approval.required"
            | "tool.call.started"
            | "tool.call.finished"
            | "tool.result"
            | "subagent.task.started"
            | "subagent.task.finished"
            | "channel.message.received"
            | "channel.message.sending"
          >;
          name: string;
          projectId?: Id<"projects">;
          sha256: string;
          stageId?: Id<"stages">;
          status: "active" | "deleted";
          updatedAt: number;
        } | null
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"accountHooks">;
          accountId: Id<"accounts">;
          bundleStorageKey: string;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          events: Array<
            | "agent.started"
            | "agent.step.finished"
            | "agent.finished"
            | "agent.failed"
            | "agent.approval.required"
            | "tool.call.started"
            | "tool.call.finished"
            | "tool.result"
            | "subagent.task.started"
            | "subagent.task.finished"
            | "channel.message.received"
            | "channel.message.sending"
          >;
          name: string;
          projectId?: Id<"projects">;
          sha256: string;
          stageId?: Id<"stages">;
          status: "active" | "deleted";
          updatedAt: number;
        }>
      >;
      listForStage: FunctionReference<
        "query",
        "internal",
        { stageId: Id<"stages"> },
        Array<{
          _creationTime: number;
          _id: Id<"accountHooks">;
          accountId: Id<"accounts">;
          bundleStorageKey: string;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          events: Array<
            | "agent.started"
            | "agent.step.finished"
            | "agent.finished"
            | "agent.failed"
            | "agent.approval.required"
            | "tool.call.started"
            | "tool.call.finished"
            | "tool.result"
            | "subagent.task.started"
            | "subagent.task.finished"
            | "channel.message.received"
            | "channel.message.sending"
          >;
          name: string;
          projectId?: Id<"projects">;
          sha256: string;
          stageId?: Id<"stages">;
          status: "active" | "deleted";
          updatedAt: number;
        }>
      >;
      listForStagePage: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          stageId: Id<"stages">;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"accountHooks">;
            accountId: Id<"accounts">;
            bundleStorageKey: string;
            createdAt: number;
            deletedAt?: number;
            description?: string;
            events: Array<
              | "agent.started"
              | "agent.step.finished"
              | "agent.finished"
              | "agent.failed"
              | "agent.approval.required"
              | "tool.call.started"
              | "tool.call.finished"
              | "tool.result"
              | "subagent.task.started"
              | "subagent.task.finished"
              | "channel.message.received"
              | "channel.message.sending"
            >;
            name: string;
            projectId?: Id<"projects">;
            sha256: string;
            stageId?: Id<"stages">;
            status: "active" | "deleted";
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"accountHooks">;
            accountId: Id<"accounts">;
            bundleStorageKey: string;
            createdAt: number;
            deletedAt?: number;
            description?: string;
            events: Array<
              | "agent.started"
              | "agent.step.finished"
              | "agent.finished"
              | "agent.failed"
              | "agent.approval.required"
              | "tool.call.started"
              | "tool.call.finished"
              | "tool.result"
              | "subagent.task.started"
              | "subagent.task.finished"
              | "channel.message.received"
              | "channel.message.sending"
            >;
            name: string;
            projectId?: Id<"projects">;
            sha256: string;
            stageId?: Id<"stages">;
            status: "active" | "deleted";
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; hookId: string },
        null
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          bundleStorageKey?: string;
          description?: string | null;
          events?: Array<
            | "agent.started"
            | "agent.step.finished"
            | "agent.finished"
            | "agent.failed"
            | "agent.approval.required"
            | "tool.call.started"
            | "tool.call.finished"
            | "tool.result"
            | "subagent.task.started"
            | "subagent.task.finished"
            | "channel.message.received"
            | "channel.message.sending"
          >;
          hookId: string;
          name?: string;
          sha256?: string;
        },
        null
      >;
    };
    keys: {
      ensure: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          kekId: string;
          keyId: string;
          retiredAt?: number;
          wrappedKey: string;
        }>
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          kekId: string;
          keyId: string;
          retiredAt?: number;
          wrappedKey: string;
        }>
      >;
      rewrapAllKeys: FunctionReference<
        "mutation",
        "internal",
        { cursor?: string | null },
        { isDone: boolean; rewrapped: number }
      >;
      rotateAccountKey: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          cursor?: string | null;
          table?:
            | "agents"
            | "sandboxConfigs"
            | "environmentVariables"
            | "accountEnvVars"
            | "agentRuntimeSecrets"
            | "agentDeployments"
            | "channelEndpoints"
            | "connections"
            | "mcp"
            | "auditSinks";
          target?: string;
        },
        { isDone: boolean; patched: number }
      >;
    };
    machineKeys: {
      dropCards: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          projectId?: Id<"projects">;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        null
      >;
      issue: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          keyHash: string;
          publicKey: string;
          rotate: boolean;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        {
          machine: {
            allowedAgents: Array<string>;
            createdAt: number;
            keyId: string;
            name: string;
            sandboxConfigId: Id<"sandboxConfigs">;
            updatedAt: number;
          } | null;
          outcome: "created" | "rotated" | "exists" | "taken" | "named";
        }
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          allowedAgents: Array<string>;
          createdAt: number;
          keyId: string;
          name: string;
          sandboxConfigId: Id<"sandboxConfigs">;
          updatedAt: number;
        }>
      >;
      recheck: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; sandboxConfigId: Id<"sandboxConfigs"> },
        null
      >;
      registered: FunctionReference<
        "query",
        "internal",
        { sandboxId: string },
        boolean
      >;
      resolve: FunctionReference<
        "query",
        "internal",
        { keyHash: string },
        {
          accountId: Id<"accounts">;
          allowedAgents: Array<string>;
          publicKey: string;
          sandboxConfigId: Id<"sandboxConfigs">;
        } | null
      >;
      revoke: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; sandboxConfigId: Id<"sandboxConfigs"> },
        boolean
      >;
      setAllowedAgents: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          allowedAgents: Array<string>;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        {
          allowedAgents: Array<string>;
          createdAt: number;
          keyId: string;
          name: string;
          sandboxConfigId: Id<"sandboxConfigs">;
          updatedAt: number;
        } | null
      >;
    };
    mcp: {
      agentEntries: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; serverId: Id<"mcp"> },
        Array<any>
      >;
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          allowedTools?: Array<string>;
          bundleStorageKey?: string;
          command?: Array<string>;
          description?: string;
          disabled?: boolean;
          enableOnAgent?: Id<"agentConfigs">;
          headers?: Record<string, string>;
          name: string;
          nodeId?: string;
          oauth?: {
            clientId: string;
            clientSecret: string;
            refreshToken: string;
            tokenUrl?: string;
          };
          projectId: Id<"projects">;
          runtime?: "auto" | "lambda";
          sandbox?: string;
          sensitive?: boolean | "hash-only" | Array<string>;
          sha256?: string;
          sourceCode?: string;
          stageId: Id<"stages">;
          token?: string;
          transport?: "http" | "hosted" | "machine";
          url?: string;
          workersCompatible?: boolean;
        },
        Id<"mcp">
      >;
      disconnect: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; serverId: Id<"mcp"> },
        boolean
      >;
      getById: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; serverId: string },
        {
          _creationTime: number;
          _id: Id<"mcp">;
          accountId: Id<"accounts">;
          allowedTools?: Array<string>;
          bundleStorageKey?: string;
          command?: Array<string>;
          connection?: {
            clientId: string;
            expiresAt: number;
            resource: string;
            tokenUrl: string;
            updatedAt: number;
          };
          connectionCiphertext?: string;
          connectionIv?: string;
          connectionTag?: string;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          disabled?: boolean;
          explorerTokenId?: Id<"environmentVariables">;
          headers?: Record<string, string>;
          name: string;
          nodeId?: string;
          oauth?: {
            clientId: string;
            clientSecret: string;
            refreshToken: string;
            tokenUrl?: string;
          };
          projectId: Id<"projects">;
          runtime?: "auto" | "lambda";
          sandbox?: string;
          sensitive?: boolean | "hash-only" | Array<string>;
          sha256?: string;
          sourceCode?: string;
          stageId: Id<"stages">;
          status: "active" | "deleted";
          transport: "http" | "hosted" | "machine";
          updatedAt: number;
          url?: string;
          workersCompatible?: boolean;
        } | null
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"mcp">;
          accountId: Id<"accounts">;
          allowedTools?: Array<string>;
          bundleStorageKey?: string;
          command?: Array<string>;
          connection?: {
            clientId: string;
            expiresAt: number;
            resource: string;
            tokenUrl: string;
            updatedAt: number;
          };
          connectionCiphertext?: string;
          connectionIv?: string;
          connectionTag?: string;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          disabled?: boolean;
          explorerTokenId?: Id<"environmentVariables">;
          headers?: Record<string, string>;
          name: string;
          nodeId?: string;
          oauth?: {
            clientId: string;
            clientSecret: string;
            refreshToken: string;
            tokenUrl?: string;
          };
          projectId: Id<"projects">;
          runtime?: "auto" | "lambda";
          sandbox?: string;
          sensitive?: boolean | "hash-only" | Array<string>;
          sha256?: string;
          sourceCode?: string;
          stageId: Id<"stages">;
          status: "active" | "deleted";
          transport: "http" | "hosted" | "machine";
          updatedAt: number;
          url?: string;
          workersCompatible?: boolean;
        }>
      >;
      listForStage: FunctionReference<
        "query",
        "internal",
        { stageId: Id<"stages"> },
        Array<{
          _creationTime: number;
          _id: Id<"mcp">;
          accountId: Id<"accounts">;
          allowedTools?: Array<string>;
          bundleStorageKey?: string;
          command?: Array<string>;
          connection?: {
            clientId: string;
            expiresAt: number;
            resource: string;
            tokenUrl: string;
            updatedAt: number;
          };
          connectionCiphertext?: string;
          connectionIv?: string;
          connectionTag?: string;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          disabled?: boolean;
          explorerTokenId?: Id<"environmentVariables">;
          headers?: Record<string, string>;
          name: string;
          nodeId?: string;
          oauth?: {
            clientId: string;
            clientSecret: string;
            refreshToken: string;
            tokenUrl?: string;
          };
          projectId: Id<"projects">;
          runtime?: "auto" | "lambda";
          sandbox?: string;
          sensitive?: boolean | "hash-only" | Array<string>;
          sha256?: string;
          sourceCode?: string;
          stageId: Id<"stages">;
          status: "active" | "deleted";
          transport: "http" | "hosted" | "machine";
          updatedAt: number;
          url?: string;
          workersCompatible?: boolean;
        }>
      >;
      listForStagePage: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          stageId: Id<"stages">;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"mcp">;
            accountId: Id<"accounts">;
            allowedTools?: Array<string>;
            bundleStorageKey?: string;
            command?: Array<string>;
            connection?: {
              clientId: string;
              expiresAt: number;
              resource: string;
              tokenUrl: string;
              updatedAt: number;
            };
            connectionCiphertext?: string;
            connectionIv?: string;
            connectionTag?: string;
            createdAt: number;
            deletedAt?: number;
            description?: string;
            disabled?: boolean;
            explorerTokenId?: Id<"environmentVariables">;
            headers?: Record<string, string>;
            name: string;
            nodeId?: string;
            oauth?: {
              clientId: string;
              clientSecret: string;
              refreshToken: string;
              tokenUrl?: string;
            };
            projectId: Id<"projects">;
            runtime?: "auto" | "lambda";
            sandbox?: string;
            sensitive?: boolean | "hash-only" | Array<string>;
            sha256?: string;
            sourceCode?: string;
            stageId: Id<"stages">;
            status: "active" | "deleted";
            transport: "http" | "hosted" | "machine";
            updatedAt: number;
            url?: string;
            workersCompatible?: boolean;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      loadConnection: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; serverId: Id<"mcp"> },
        null | {
          accessToken: string;
          clientId: string;
          clientSecret?: string;
          expiresAt: number;
          refreshToken: string;
          resource: string;
          tokenUrl: string;
          updatedAt: number;
        }
      >;
      loadExplorerToken: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          authorization: string;
          serverId: Id<"mcp">;
          url: string;
        },
        null | string
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; serverId: string },
        null
      >;
      resolveScope: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; project: string; stage: string },
        { projectId: Id<"projects">; stageId: Id<"stages"> } | null
      >;
      saveRefreshedConnection: FunctionReference<
        "mutation",
        "internal",
        {
          accessToken: string;
          accountId: Id<"accounts">;
          clientSecret?: string;
          expiresAt: number;
          loadedUpdatedAt: number;
          refreshToken: string;
          serverId: Id<"mcp">;
        },
        boolean
      >;
      setConnection: FunctionReference<
        "mutation",
        "internal",
        {
          accessToken: string;
          accountId: Id<"accounts">;
          clientId: string;
          clientSecret?: string;
          expiresAt: number;
          refreshToken: string;
          resource: string;
          serverId: Id<"mcp">;
          tokenUrl: string;
          url: string;
        },
        boolean
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          allowedTools?: Array<string>;
          bundleStorageKey?: string;
          clear?: Array<
            | "allowedTools"
            | "command"
            | "description"
            | "headers"
            | "oauth"
            | "sensitive"
          >;
          command?: Array<string>;
          description?: string;
          disabled?: boolean;
          headers?: Record<string, string>;
          name?: string;
          oauth?: {
            clientId: string;
            clientSecret: string;
            refreshToken: string;
            tokenUrl?: string;
          };
          runtime?: "auto" | "lambda";
          sandbox?: string;
          sensitive?: boolean | "hash-only" | Array<string>;
          serverId: string;
          sha256?: string;
          sourceCode?: string;
          transport?: "http" | "hosted" | "machine";
          url?: string;
          workersCompatible?: boolean;
        },
        null
      >;
    };
    resourceUsage: {
      forProject: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          agent?: string;
          from: string;
          project: string;
          resource?: "sandbox" | "mcp" | "storage" | "egress" | "ingress";
          service?: string;
          to: string;
        },
        {
          from: string;
          project: string;
          rows: Array<{
            agent: { deleted: boolean; id: string; name: string } | null;
            days: Array<{
              day: string;
              egressGb: number;
              hostedMcpHours: number;
              hostedMcpRequests: number;
              ingressGb: number;
              sandboxHours: number;
              storageGb: number | null;
            }>;
            service: {
              deleted: boolean;
              id: string;
              kind: "sandbox" | "mcp" | "workspace";
              name: string;
            } | null;
            shared: boolean;
            totals: {
              egressGb: number;
              hostedMcpHours: number;
              hostedMcpRequests: number;
              ingressGb: number;
              sandboxHours: number;
              storageGb: number | null;
            };
          }>;
          to: string;
          totals: {
            egressGb: number;
            hostedMcpHours: number;
            hostedMcpRequests: number;
            ingressGb: number;
            sandboxHours: number;
            storageGb: number | null;
          };
          trackedFrom: string | null;
        } | null
      >;
    };
    roles: {
      createInternal: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          name: string;
          policy: any;
          projectId?: string;
          stageId?: string;
        },
        {
          accountId: Id<"accounts">;
          createdAt: number;
          name: string;
          policy: {
            mode?: "enforce" | "audit";
            rules: Array<{
              actions: Array<string>;
              conditions?: Array<{
                attribute: string;
                operator:
                  | "equals"
                  | "notEquals"
                  | "in"
                  | "notIn"
                  | "prefix"
                  | "contains";
                value:
                  | string
                  | number
                  | boolean
                  | Array<string>
                  | Array<number>
                  | Array<boolean>;
              }>;
              effect: "allow" | "deny";
              id: string;
              resources?: {
                filePaths?: Array<string>;
                mcpIds?: Array<string>;
                resourceIds?: Array<string>;
                skillPaths?: Array<string>;
                subagentIds?: Array<string>;
                toolNames?: Array<string>;
                workspaceIds?: Array<string>;
                workspaceNames?: Array<string>;
              };
            }>;
            version: 1;
          };
          projectId?: Id<"projects">;
          roleId: string;
          stageId?: Id<"stages">;
          status: "active" | "disabled";
          updatedAt: number;
        }
      >;
      createSession: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          expiresAt: number;
          roleId: string;
          tokenHash: string;
        },
        null
      >;
      getByRoleId: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; roleId: string },
        {
          _creationTime: number;
          _id: Id<"accountRoles">;
          accountId: Id<"accounts">;
          createdAt: number;
          name: string;
          policy: {
            mode?: "enforce" | "audit";
            rules: Array<{
              actions: Array<string>;
              conditions?: Array<{
                attribute: string;
                operator:
                  | "equals"
                  | "notEquals"
                  | "in"
                  | "notIn"
                  | "prefix"
                  | "contains";
                value:
                  | string
                  | number
                  | boolean
                  | Array<string>
                  | Array<number>
                  | Array<boolean>;
              }>;
              effect: "allow" | "deny";
              id: string;
              resources?: {
                filePaths?: Array<string>;
                mcpIds?: Array<string>;
                resourceIds?: Array<string>;
                skillPaths?: Array<string>;
                subagentIds?: Array<string>;
                toolNames?: Array<string>;
                workspaceIds?: Array<string>;
                workspaceNames?: Array<string>;
              };
            }>;
            version: 1;
          };
          projectId?: Id<"projects">;
          roleId: string;
          stageId?: Id<"stages">;
          status: "active" | "disabled";
          updatedAt: number;
        } | null
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"accountRoles">;
          accountId: Id<"accounts">;
          createdAt: number;
          name: string;
          policy: {
            mode?: "enforce" | "audit";
            rules: Array<{
              actions: Array<string>;
              conditions?: Array<{
                attribute: string;
                operator:
                  | "equals"
                  | "notEquals"
                  | "in"
                  | "notIn"
                  | "prefix"
                  | "contains";
                value:
                  | string
                  | number
                  | boolean
                  | Array<string>
                  | Array<number>
                  | Array<boolean>;
              }>;
              effect: "allow" | "deny";
              id: string;
              resources?: {
                filePaths?: Array<string>;
                mcpIds?: Array<string>;
                resourceIds?: Array<string>;
                skillPaths?: Array<string>;
                subagentIds?: Array<string>;
                toolNames?: Array<string>;
                workspaceIds?: Array<string>;
                workspaceNames?: Array<string>;
              };
            }>;
            version: 1;
          };
          projectId?: Id<"projects">;
          roleId: string;
          stageId?: Id<"stages">;
          status: "active" | "disabled";
          updatedAt: number;
        }>
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"accountRoles">;
            accountId: Id<"accounts">;
            createdAt: number;
            name: string;
            policy: {
              mode?: "enforce" | "audit";
              rules: Array<{
                actions: Array<string>;
                conditions?: Array<{
                  attribute: string;
                  operator:
                    | "equals"
                    | "notEquals"
                    | "in"
                    | "notIn"
                    | "prefix"
                    | "contains";
                  value:
                    | string
                    | number
                    | boolean
                    | Array<string>
                    | Array<number>
                    | Array<boolean>;
                }>;
                effect: "allow" | "deny";
                id: string;
                resources?: {
                  filePaths?: Array<string>;
                  mcpIds?: Array<string>;
                  resourceIds?: Array<string>;
                  skillPaths?: Array<string>;
                  subagentIds?: Array<string>;
                  toolNames?: Array<string>;
                  workspaceIds?: Array<string>;
                  workspaceNames?: Array<string>;
                };
              }>;
              version: 1;
            };
            projectId?: Id<"projects">;
            roleId: string;
            stageId?: Id<"stages">;
            status: "active" | "disabled";
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      pruneExpiredSessions: FunctionReference<
        "mutation",
        "internal",
        { batchSize?: number; now?: number },
        { sessionsDeleted: number }
      >;
      refsOutsidePin: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          pin: { projectId: string; stageId: string };
          refs: Array<{
            id: string;
            type:
              | "agents"
              | "channels"
              | "crons"
              | "hooks"
              | "mcp"
              | "policies"
              | "sandboxes"
              | "workspaces";
          }>;
        },
        Array<{
          id: string;
          type:
            | "agents"
            | "channels"
            | "crons"
            | "hooks"
            | "mcp"
            | "policies"
            | "sandboxes"
            | "workspaces";
        }>
      >;
      removeInternal: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; roleId: string },
        {
          _creationTime: number;
          _id: Id<"accountRoles">;
          accountId: Id<"accounts">;
          createdAt: number;
          name: string;
          policy: {
            mode?: "enforce" | "audit";
            rules: Array<{
              actions: Array<string>;
              conditions?: Array<{
                attribute: string;
                operator:
                  | "equals"
                  | "notEquals"
                  | "in"
                  | "notIn"
                  | "prefix"
                  | "contains";
                value:
                  | string
                  | number
                  | boolean
                  | Array<string>
                  | Array<number>
                  | Array<boolean>;
              }>;
              effect: "allow" | "deny";
              id: string;
              resources?: {
                filePaths?: Array<string>;
                mcpIds?: Array<string>;
                resourceIds?: Array<string>;
                skillPaths?: Array<string>;
                subagentIds?: Array<string>;
                toolNames?: Array<string>;
                workspaceIds?: Array<string>;
                workspaceNames?: Array<string>;
              };
            }>;
            version: 1;
          };
          projectId?: Id<"projects">;
          roleId: string;
          stageId?: Id<"stages">;
          status: "active" | "disabled";
          updatedAt: number;
        } | null
      >;
      resourceScope: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          id: string;
          type:
            | "agents"
            | "channels"
            | "crons"
            | "hooks"
            | "mcp"
            | "policies"
            | "sandboxes"
            | "workspaces";
        },
        { projectId: Id<"projects">; stageId: Id<"stages"> } | null
      >;
      updateInternal: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          name?: string;
          policy?: any;
          roleId: string;
          status?: "active" | "disabled";
        },
        {
          _creationTime: number;
          _id: Id<"accountRoles">;
          accountId: Id<"accounts">;
          createdAt: number;
          name: string;
          policy: {
            mode?: "enforce" | "audit";
            rules: Array<{
              actions: Array<string>;
              conditions?: Array<{
                attribute: string;
                operator:
                  | "equals"
                  | "notEquals"
                  | "in"
                  | "notIn"
                  | "prefix"
                  | "contains";
                value:
                  | string
                  | number
                  | boolean
                  | Array<string>
                  | Array<number>
                  | Array<boolean>;
              }>;
              effect: "allow" | "deny";
              id: string;
              resources?: {
                filePaths?: Array<string>;
                mcpIds?: Array<string>;
                resourceIds?: Array<string>;
                skillPaths?: Array<string>;
                subagentIds?: Array<string>;
                toolNames?: Array<string>;
                workspaceIds?: Array<string>;
                workspaceNames?: Array<string>;
              };
            }>;
            version: 1;
          };
          projectId?: Id<"projects">;
          roleId: string;
          stageId?: Id<"stages">;
          status: "active" | "disabled";
          updatedAt: number;
        } | null
      >;
    };
    storageTrust: {
      externalId: FunctionReference<
        "mutation",
        "internal",
        { accountId: string },
        string
      >;
      get: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts"> },
        { externalId: string; principalArn?: string; trustPolicy?: string }
      >;
    };
    uploads: {
      claim: FunctionReference<
        "mutation",
        "internal",
        { maxBytes?: number; storageId: Id<"_storage"> },
        null
      >;
      grant: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; kind: "mcp" | "skill" | "workspace" },
        { uploadUrl: string } | { retryAt: number }
      >;
      pruneOrphans: FunctionReference<
        "mutation",
        "internal",
        { cursor?: string | null },
        { deleted: number; isDone: boolean }
      >;
    };
  };
  accountApiKeys: {
    createStageKey: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        actor: {
          agentId?: string;
          chain?: Array<
            | { channel?: string; id: string; kind: "user"; name?: string }
            | {
                keyKind: "account" | "deployment" | "cron" | "role";
                kind: "api";
              }
            | { agentId: string; kind: "agent" }
          >;
          email?: string;
          id?: string;
          kind:
            | "dashboardUser"
            | "apiAccountSecret"
            | "accountApiKey"
            | "admin"
            | "service"
            | "cli"
            | "deployKey"
            | "role"
            | "agent";
          name?: string;
        };
        createdByAuthId?: string;
        expiresAt: number;
        name?: string;
        project: string;
        stage: string;
      },
      {
        keyHint: string;
        keyId: Id<"accountApiKeys">;
        name: string;
        project: string;
        stage: string;
        token: string;
      } | null
    >;
  };
  agent: {
    agents: {
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
        },
        Id<"agents">
      >;
      getByName: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; name: string },
        {
          _creationTime: number;
          _id: Id<"agents">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          requireUserToken?: boolean;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          updatedAt: number;
        } | null
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"agents">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          requireUserToken?: boolean;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          updatedAt: number;
        }>
      >;
      listForeignAgentLinks: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            agentAccountId: Id<"accounts">;
            agentId: Id<"agents">;
            configId: Id<"agentConfigs">;
            configName: string;
            projectAccountId: Id<"accounts"> | null;
            projectId: Id<"projects">;
            stageId: Id<"stages">;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      listForEndpoint: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; endpointId: string },
        Array<{
          _creationTime: number;
          _id: Id<"agents">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          requireUserToken?: boolean;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          updatedAt: number;
        }>
      >;
      listForProduction: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"agents">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          requireUserToken?: boolean;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          updatedAt: number;
        }>
      >;
      listForStage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          projectId: Id<"projects">;
          stageId: Id<"stages">;
        },
        Array<{
          _creationTime: number;
          _id: Id<"agents">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          requireUserToken?: boolean;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          updatedAt: number;
        }>
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"agents">;
            accountId: Id<"accounts">;
            createdAt: number;
            description?: string;
            dreaming?: boolean;
            encryptedConfig?: string;
            encryptedSourceConfig?: string;
            encryptionIv?: string;
            encryptionTag?: string;
            name: string;
            requireUserToken?: boolean;
            sourceEncryptionIv?: string;
            sourceEncryptionTag?: string;
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; agentId: string },
        null | {
          managedBy?: string;
          projectId: Id<"projects">;
          stageId: Id<"stages">;
        }
      >;
      scopes: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; agentIds: Array<string> },
        Array<{ agentId: string; project: string; stage: string }>
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          agentId: string;
          clearSourceConfig?: boolean;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name?: string;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
        },
        null
      >;
    };
    crons: {
      completeRun: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          cronId: Id<"crons">;
          result: any;
          runId: Id<"cronRuns">;
        },
        null
      >;
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          createdBy?: Id<"users">;
          input: Record<string, any>;
          managedBy?: "cli";
        },
        {
          accountId: Id<"accounts">;
          agentId: Id<"agents">;
          context?: "new" | "inherited";
          conversationKey?: string;
          createdAt: string;
          cronId: Id<"crons">;
          description?: string;
          events: Array<any>;
          lastError?: string;
          lastInvokedAt?: string;
          lastStatus?: "started" | "completed" | "failed";
          model?: Record<string, any>;
          name: string;
          scheduleExpression: string;
          status: "active" | "paused";
          timezone?: string;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
          updatedAt: string;
        }
      >;
      createRun: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          conversationKey: string;
          cronId: Id<"crons">;
          eventId: string;
          firedAt: number;
          ingressConversationKey?: string;
          ingressEventId?: string;
        },
        Id<"cronRuns">
      >;
      dispatch: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; cronId: Id<"crons"> },
        null
      >;
      failRun: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          cronId: Id<"crons">;
          error: string;
          runId: Id<"cronRuns">;
        },
        null
      >;
      getById: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; cronId: string },
        {
          _creationTime: number;
          _id: Id<"crons">;
          accountId: Id<"accounts">;
          agentId: Id<"agents">;
          context?: "new" | "inherited";
          conversationKey?: string;
          createdAt: number;
          createdBy?: Id<"users">;
          description?: string;
          events: Array<any>;
          lastError?: string;
          lastInvokedAt?: number;
          lastRunId?: Id<"cronRuns">;
          lastStatus?: "started" | "completed" | "failed";
          managedBy?: "cli";
          model?: Record<string, any>;
          name: string;
          scheduleExpression: string;
          scheduledRunId?: Id<"_scheduled_functions">;
          status: "active" | "paused";
          timezone?: string;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
          updatedAt: number;
        } | null
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; agentId?: Id<"agents"> },
        Array<{
          _creationTime: number;
          _id: Id<"crons">;
          accountId: Id<"accounts">;
          agentId: Id<"agents">;
          context?: "new" | "inherited";
          conversationKey?: string;
          createdAt: number;
          createdBy?: Id<"users">;
          description?: string;
          events: Array<any>;
          lastError?: string;
          lastInvokedAt?: number;
          lastRunId?: Id<"cronRuns">;
          lastStatus?: "started" | "completed" | "failed";
          managedBy?: "cli";
          model?: Record<string, any>;
          name: string;
          scheduleExpression: string;
          scheduledRunId?: Id<"_scheduled_functions">;
          status: "active" | "paused";
          timezone?: string;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
          updatedAt: number;
        }>
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"crons">;
            accountId: Id<"accounts">;
            agentId: Id<"agents">;
            context?: "new" | "inherited";
            conversationKey?: string;
            createdAt: number;
            createdBy?: Id<"users">;
            description?: string;
            events: Array<any>;
            lastError?: string;
            lastInvokedAt?: number;
            lastRunId?: Id<"cronRuns">;
            lastStatus?: "started" | "completed" | "failed";
            managedBy?: "cli";
            model?: Record<string, any>;
            name: string;
            scheduleExpression: string;
            scheduledRunId?: Id<"_scheduled_functions">;
            status: "active" | "paused";
            timezone?: string;
            tools?: {
              activeTools?: Array<string>;
              denyTools?: Array<string>;
              needsApproval?: Array<string>;
              requireHook?: Array<string>;
            };
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      listRuns: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; cronId: Id<"crons"> },
        Array<{
          _creationTime: number;
          _id: Id<"cronRuns">;
          accountId: Id<"accounts">;
          completedAt?: number;
          conversationKey: string;
          cronId: Id<"crons">;
          error?: string;
          eventId: string;
          ingressConversationKey?: string;
          ingressEventId?: string;
          oneShot?: boolean;
          result?: any;
          startedAt: number;
          status: "started" | "completed" | "failed";
          waitingOn?: Array<string>;
        }>
      >;
      listRunsPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          cronId: Id<"crons">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"cronRuns">;
            accountId: Id<"accounts">;
            completedAt?: number;
            conversationKey: string;
            cronId: Id<"crons">;
            error?: string;
            eventId: string;
            ingressConversationKey?: string;
            ingressEventId?: string;
            oneShot?: boolean;
            result?: any;
            startedAt: number;
            status: "started" | "completed" | "failed";
            waitingOn?: Array<string>;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      openFire: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; cronId: Id<"crons"> },
        "gone" | "ready" | "skipped"
      >;
      pruneExpiredRuns: FunctionReference<"mutation", "internal", {}, number>;
      recordFailedFire: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          cronId: Id<"crons">;
          error: string;
          firedAt: number;
        },
        null
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; cronId: string },
        boolean
      >;
      removeRunsCascade: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; cronId: Id<"crons"> },
        null
      >;
      settleAnsweredRun: FunctionReference<
        "mutation",
        "internal",
        {
          answered: Array<string>;
          conversationKey: string;
          error?: string;
          ownerEventId: string;
          result?: any;
          status: "completed" | "failed";
          waitingOn?: Array<string>;
        },
        null
      >;
      sweepDeadRuns: FunctionReference<
        "mutation",
        "internal",
        { cursor?: string | null; now?: number },
        number
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          cronId: string;
          managedBy?: "cli";
          patch: Record<string, any>;
          pin?: { projectId: string; stageId: string };
        },
        {
          accountId: Id<"accounts">;
          agentId: Id<"agents">;
          context?: "new" | "inherited";
          conversationKey?: string;
          createdAt: string;
          cronId: Id<"crons">;
          description?: string;
          events: Array<any>;
          lastError?: string;
          lastInvokedAt?: string;
          lastStatus?: "started" | "completed" | "failed";
          model?: Record<string, any>;
          name: string;
          scheduleExpression: string;
          status: "active" | "paused";
          timezone?: string;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
          updatedAt: string;
        } | null
      >;
    };
    deployments: {
      touchLastUsed: FunctionReference<
        "mutation",
        "internal",
        { apiKeyHash: string; usedAt: number },
        null
      >;
    };
    dreams: {
      authorizeUndo: FunctionReference<
        "query",
        "internal",
        { configId: Id<"agentConfigs">; dreamId: Id<"dreams"> },
        {
          accountId: Id<"accounts">;
          actor: {
            agentId?: string;
            chain?: Array<
              | { channel?: string; id: string; kind: "user"; name?: string }
              | {
                  keyKind: "account" | "deployment" | "cron" | "role";
                  kind: "api";
                }
              | { agentId: string; kind: "agent" }
            >;
            email?: string;
            id?: string;
            kind:
              | "dashboardUser"
              | "apiAccountSecret"
              | "accountApiKey"
              | "admin"
              | "service"
              | "cli"
              | "deployKey"
              | "role"
              | "agent";
            name?: string;
          };
        }
      >;
      begin: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; agentId: Id<"agents"> },
        {
          conversationKeys: Array<string>;
          dreamId: Id<"dreams">;
          since: number;
        } | null
      >;
      dispatch: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          agentId: Id<"agents">;
          retryUntil?: number;
        },
        { refusal?: { message: string; status: number }; started: boolean }
      >;
      filesToUndo: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; dreamId: string },
        Array<{
          after?: string;
          before?: string;
          beforeLine?: string;
          diskIdentity?: string;
          file: string;
          namespace: string;
          workspaceId: Id<"workspaceConfigs">;
        }> | null
      >;
      finish: FunctionReference<
        "mutation",
        "internal",
        {
          cacheWriteTokens: number;
          cachedInputTokens: number;
          changes: Array<{
            kind: "learned" | "fixed" | "merged" | "removed";
            note: string;
            title: string;
          }>;
          chatsRead: number;
          dreamId: Id<"dreams">;
          error?: string;
          inputTokens: number;
          modelId?: string;
          modelProvider?: string;
          outputTokens: number;
          status: "running" | "completed" | "failed";
          subject?: string;
          traceId?: string;
        },
        null
      >;
      isDue: FunctionReference<
        "query",
        "internal",
        { agentId: Id<"agents"> },
        boolean
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; agentId: string },
        Array<{
          agentId: Id<"agents">;
          canUndo: boolean;
          changes: Array<{
            kind: "learned" | "fixed" | "merged" | "removed";
            note: string;
            title: string;
          }>;
          chatsRead: number;
          costUsd?: number;
          dreamId: Id<"dreams">;
          error?: string;
          finishedAt?: string;
          startedAt: string;
          status: "running" | "completed" | "failed";
          subject?: string;
          traceId?: string;
          undoneAt?: string;
        }>
      >;
      markUndone: FunctionReference<
        "mutation",
        "internal",
        {
          actor: {
            agentId?: string;
            chain?: Array<
              | { channel?: string; id: string; kind: "user"; name?: string }
              | {
                  keyKind: "account" | "deployment" | "cron" | "role";
                  kind: "api";
                }
              | { agentId: string; kind: "agent" }
            >;
            email?: string;
            id?: string;
            kind:
              | "dashboardUser"
              | "apiAccountSecret"
              | "accountApiKey"
              | "admin"
              | "service"
              | "cli"
              | "deployKey"
              | "role"
              | "agent";
            name?: string;
          };
          dreamId: Id<"dreams">;
        },
        null
      >;
      pruneExpired: FunctionReference<"mutation", "internal", {}, null>;
      saveFiles: FunctionReference<
        "mutation",
        "internal",
        {
          dreamId: Id<"dreams">;
          files: Array<{
            after?: string;
            before?: string;
            beforeLine?: string;
            diskIdentity?: string;
            file: string;
            namespace: string;
            workspaceId: Id<"workspaceConfigs">;
          }>;
        },
        null
      >;
      sweep: FunctionReference<
        "mutation",
        "internal",
        { cursor?: string },
        null
      >;
    };
    policies: {
      createInternal: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          description?: string;
          document: any;
          name: string;
        },
        Id<"agentPolicies">
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"agentPolicies">;
          accountId: Id<"accounts">;
          createdAt: number;
          createdBy?: Id<"users">;
          deletedAt?: number;
          description?: string;
          document: {
            mode?: "enforce" | "audit";
            rules: Array<{
              actions: Array<string>;
              conditions?: Array<{
                attribute: string;
                operator:
                  | "equals"
                  | "notEquals"
                  | "in"
                  | "notIn"
                  | "prefix"
                  | "contains";
                value:
                  | string
                  | number
                  | boolean
                  | Array<string>
                  | Array<number>
                  | Array<boolean>;
              }>;
              effect: "allow" | "deny";
              id: string;
              resources?: {
                filePaths?: Array<string>;
                mcpIds?: Array<string>;
                resourceIds?: Array<string>;
                skillPaths?: Array<string>;
                subagentIds?: Array<string>;
                toolNames?: Array<string>;
                workspaceIds?: Array<string>;
                workspaceNames?: Array<string>;
              };
            }>;
            version: 1;
          };
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          projectId?: Id<"projects">;
          stageId?: Id<"stages">;
          status: "active" | "deleted";
          updatedAt: number;
        }>
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"agentPolicies">;
            accountId: Id<"accounts">;
            createdAt: number;
            createdBy?: Id<"users">;
            deletedAt?: number;
            description?: string;
            document: {
              mode?: "enforce" | "audit";
              rules: Array<{
                actions: Array<string>;
                conditions?: Array<{
                  attribute: string;
                  operator:
                    | "equals"
                    | "notEquals"
                    | "in"
                    | "notIn"
                    | "prefix"
                    | "contains";
                  value:
                    | string
                    | number
                    | boolean
                    | Array<string>
                    | Array<number>
                    | Array<boolean>;
                }>;
                effect: "allow" | "deny";
                id: string;
                resources?: {
                  filePaths?: Array<string>;
                  mcpIds?: Array<string>;
                  resourceIds?: Array<string>;
                  skillPaths?: Array<string>;
                  subagentIds?: Array<string>;
                  toolNames?: Array<string>;
                  workspaceIds?: Array<string>;
                  workspaceNames?: Array<string>;
                };
              }>;
              version: 1;
            };
            managedBy?: "cli" | "dashboard" | "api";
            name: string;
            projectId?: Id<"projects">;
            stageId?: Id<"stages">;
            status: "active" | "deleted";
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      removeInternal: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; policyId: string },
        null
      >;
      updateInternal: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          description?: string | null;
          document?: any;
          name?: string;
          policyId: string;
          status?: "active" | "deleted";
        },
        null
      >;
    };
  };
  agentDock: {
    applyTarget: FunctionReference<
      "query",
      "internal",
      { authId: string; projectId: Id<"projects">; stageId: Id<"stages"> },
      {
        accountId: string;
        hash?: string;
        project: string;
        revision: number | null;
        stage: string;
      } | null
    >;
    linkedBranch: FunctionReference<
      "query",
      "internal",
      {
        authId: string;
        projectId: Id<"projects">;
        stageId: Id<"stages">;
        write: boolean;
      },
      {
        branch: string;
        fullName: string;
        installationId: number;
        rootDirectory: string;
      } | null
    >;
    snapshotRepo: FunctionReference<
      "action",
      "internal",
      { sha: string; since: number; stageId: Id<"stages"> },
      null
    >;
    sourceUrl: FunctionReference<
      "query",
      "internal",
      { commitSha?: string; stageId: Id<"stages"> },
      string | null
    >;
    stageRepo: FunctionReference<
      "query",
      "internal",
      { stageId: Id<"stages"> },
      {
        branch: string;
        fullName: string;
        installationId: number;
        rootDirectory: string;
      } | null
    >;
    storedSource: FunctionReference<
      "action",
      "internal",
      { commitSha?: string; stageId: Id<"stages"> },
      { files: Array<{ content: string; path: string }>; sha?: string } | null
    >;
  };
  audit: {
    ledger: {
      head: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        { hash: string; seq: number } | null
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; limit: number; since: number },
        Array<{
          _creationTime: number;
          _id: Id<"auditEvents">;
          accountId: Id<"accounts">;
          action: string;
          actor: {
            agentId?: string;
            chain?: Array<
              | { channel?: string; id: string; kind: "user"; name?: string }
              | {
                  keyKind: "account" | "deployment" | "cron" | "role";
                  kind: "api";
                }
              | { agentId: string; kind: "agent" }
            >;
            email?: string;
            id?: string;
            kind:
              | "dashboardUser"
              | "apiAccountSecret"
              | "accountApiKey"
              | "admin"
              | "service"
              | "cli"
              | "deployKey"
              | "role"
              | "agent";
            name?: string;
          };
          at: number;
          detailsJson?: string;
          hash: string;
          prevHash: string;
          projectId?: Id<"projects">;
          resource: {
            id?: string;
            kind:
              | "account"
              | "accountApiKey"
              | "agent"
              | "member"
              | "skill"
              | "hook"
              | "mcp"
              | "workspace"
              | "workspaceFile"
              | "cron"
              | "sandbox"
              | "policy"
              | "role"
              | "channel"
              | "environmentVariable"
              | "deployment"
              | "webhook"
              | "manifest"
              | "run"
              | "tool"
              | "auditSink"
              | "unknown";
            name?: string;
          };
          seq: number;
          stageId?: Id<"stages">;
          summary: string;
          traceId?: string;
        }>
      >;
      pruneExpired: FunctionReference<
        "mutation",
        "internal",
        { cursor?: string; now?: number },
        number
      >;
      record: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          action: string;
          actor: {
            agentId?: string;
            chain?: Array<
              | { channel?: string; id: string; kind: "user"; name?: string }
              | {
                  keyKind: "account" | "deployment" | "cron" | "role";
                  kind: "api";
                }
              | { agentId: string; kind: "agent" }
            >;
            email?: string;
            id?: string;
            kind:
              | "dashboardUser"
              | "apiAccountSecret"
              | "accountApiKey"
              | "admin"
              | "service"
              | "cli"
              | "deployKey"
              | "role"
              | "agent";
            name?: string;
          };
          detailsJson?: string;
          projectId?: Id<"projects">;
          resource: {
            id?: string;
            kind:
              | "account"
              | "accountApiKey"
              | "agent"
              | "member"
              | "skill"
              | "hook"
              | "mcp"
              | "workspace"
              | "workspaceFile"
              | "cron"
              | "sandbox"
              | "policy"
              | "role"
              | "channel"
              | "environmentVariable"
              | "deployment"
              | "webhook"
              | "manifest"
              | "run"
              | "tool"
              | "auditSink"
              | "unknown";
            name?: string;
          };
          stageId?: Id<"stages">;
          summary: string;
          traceId?: string;
        },
        Id<"auditEvents">
      >;
      recordTraceReveal: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          actor: {
            agentId?: string;
            chain?: Array<
              | { channel?: string; id: string; kind: "user"; name?: string }
              | {
                  keyKind: "account" | "deployment" | "cron" | "role";
                  kind: "api";
                }
              | { agentId: string; kind: "agent" }
            >;
            email?: string;
            id?: string;
            kind:
              | "dashboardUser"
              | "apiAccountSecret"
              | "accountApiKey"
              | "admin"
              | "service"
              | "cli"
              | "deployKey"
              | "role"
              | "agent";
            name?: string;
          };
          fields: Array<string>;
          opened: Array<string>;
          projectId?: Id<"projects">;
          spanId: string;
          stageId?: Id<"stages">;
          traceId: string;
          viewerAuthId?: string;
        },
        boolean
      >;
      verifyChain: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; fromSeq?: number; toSeq?: number },
        {
          brokenAtSeq?: number;
          checkedFrom?: number;
          checkedTo?: number;
          ok: boolean;
        }
      >;
    };
    sinkPost: {
      post: FunctionReference<
        "action",
        "internal",
        { body: string; signature: string; url: string },
        number
      >;
    };
    sinks: {
      exportDue: FunctionReference<"action", "internal", {}, null>;
      get: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        {
          _creationTime: number;
          _id: Id<"auditSinks">;
          accountId: Id<"accounts">;
          encryptedSecret: string;
          exportedSeq: number;
          kind: "webhook";
          lastError?: string;
          secretIv: string;
          secretTag: string;
          updatedAt: number;
          url: string;
        } | null
      >;
      listDue: FunctionReference<
        "query",
        "internal",
        { cursor: string | null },
        {
          cursor: string | null;
          due: Array<{
            _creationTime: number;
            _id: Id<"auditSinks">;
            accountId: Id<"accounts">;
            encryptedSecret: string;
            exportedSeq: number;
            kind: "webhook";
            lastError?: string;
            secretIv: string;
            secretTag: string;
            updatedAt: number;
            url: string;
          }>;
        }
      >;
      markError: FunctionReference<
        "mutation",
        "internal",
        { error: string; sinkId: Id<"auditSinks"> },
        null
      >;
      markExported: FunctionReference<
        "mutation",
        "internal",
        { exportedSeq: number; sinkId: Id<"auditSinks"> },
        null
      >;
      put: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          encryptedSecret: string;
          secretIv: string;
          secretTag: string;
          url: string;
        },
        {
          _creationTime: number;
          _id: Id<"auditSinks">;
          accountId: Id<"accounts">;
          encryptedSecret: string;
          exportedSeq: number;
          kind: "webhook";
          lastError?: string;
          secretIv: string;
          secretTag: string;
          updatedAt: number;
          url: string;
        }
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts"> },
        boolean
      >;
    };
  };
  auth: {
    authKitAction: FunctionReference<
      "mutation",
      "internal",
      { action: Record<string, any> },
      Record<string, any>
    >;
    authKitEvent: FunctionReference<
      "mutation",
      "internal",
      { data: Record<string, any>; event: string },
      null
    >;
  };
  aws: {
    bundles: {
      putHookBundle: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          sha256: string;
          storageId: Id<"_storage">;
        },
        string
      >;
      putMcpBundle: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          sha256: string;
          storageId: Id<"_storage">;
        },
        { key: string; workersCompatible: boolean }
      >;
    };
    skills: {
      createSkill: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          skills: Array<{
            expectedName?: string;
            filesStorageId?: Id<"_storage">;
            input: any;
          }>;
        },
        Array<{
          description: string;
          files: Array<{ path: string; size?: number }>;
          name: string;
          path: string;
        }>
      >;
      existing: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; names: Array<string> },
        Array<string>
      >;
      get: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; skillName: string },
        {
          description: string;
          files: Array<{ path: string; size?: number }>;
          name: string;
          path: string;
        } | null
      >;
      list: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{ description: string; name: string; path: string }>
      >;
      missing: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; skillNames: Array<string> },
        Array<string>
      >;
      remove: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; skillName: string },
        boolean
      >;
      storeUploadedFiles: FunctionReference<
        "action",
        "internal",
        {
          files: Array<{
            contentType?: string;
            path: string;
            sha256: string;
            size: number;
          }>;
          filesStorageId: Id<"_storage">;
        },
        Array<{
          mimeType: string;
          path: string;
          sizeBytes: number;
          storageId: Id<"_storage">;
        }>
      >;
      unheld: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          project: string;
          skills: Array<{
            files: Array<{
              contentType?: string;
              path: string;
              sha256: string;
              size: number;
            }>;
            name: string;
          }>;
          stage: string;
        },
        Array<string>
      >;
      validateSkills: FunctionReference<
        "action",
        "internal",
        {
          skills: Array<{
            files: any;
            filesStorageId?: Id<"_storage">;
            name: string;
          }>;
        },
        null
      >;
    };
    storageMeter: {
      snapshotAccount: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          snapshotAt: number;
          workspaces: Array<{
            bytes: number;
            projectId?: Id<"projects">;
            workspaceId: Id<"workspaceConfigs">;
          }>;
        },
        null
      >;
      snapshotAll: FunctionReference<"action", "internal", {}, null>;
    };
    workspaceFiles: {
      applySaves: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          attempt?: number;
          disk?: string;
          workspaceId: Id<"workspaceConfigs">;
        },
        null
      >;
      attach: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          path?: string;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        null
      >;
      deleteDisks: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          fence?: number;
          purge?: boolean;
          workspaceId: Id<"workspaceConfigs">;
        },
        boolean
      >;
      downloadPath: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          path: string;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        string
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          prefix?: string;
          shallow?: boolean;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        Array<{
          isFolder: boolean;
          isolated?: true;
          name: string;
          path: string;
          sizeBytes?: number;
          updatedAt?: string;
        }>
      >;
      purgeDeleted: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          attempt?: number;
          fence?: number;
          purge?: boolean;
          workspaceId: Id<"workspaceConfigs">;
        },
        null
      >;
      relist: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        null | {
          bytes: number;
          exclusiveWriter: boolean;
          import?: {
            bytes: number;
            bytesDone: number;
            errorCount: number;
            files: number;
            filesDone: number;
            sourceDeleted?: number;
            state: "listing" | "copying" | "complete";
            verifiedAt?: string;
          };
          inStore: boolean;
          inodes: number;
          notImported?: Array<{ key: string; reason: string }>;
          notImportedCount?: number;
          notMirrored?: Array<{ key: string; reason: string }>;
          notMirroredCount?: number;
          pendingUploads?: number;
          writers: number;
        }
      >;
      removePath: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          path: string;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        number
      >;
      removePaths: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          paths: Array<string>;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        Array<{ deleted: boolean; error?: string; path: string }>
      >;
      renamePath: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          newPath: string;
          path: string;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        number
      >;
      restore: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
        {
          _creationTime: number;
          _id: Id<"workspaceConfigs">;
          accountId: Id<"accounts">;
          config: any;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          fence?: number;
          forkedFrom?: Array<Id<"workspaceConfigs">>;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          pending?: "creating" | "purging";
          projectId?: Id<"projects">;
          r2AccessKeyEnv?: string;
          r2SecretAccessKeyEnv?: string;
          stageId?: Id<"stages">;
          trashedDisks?: number;
          updatedAt: number;
        }
      >;
      sweepOrphanDisks: FunctionReference<
        "action",
        "internal",
        { confirm?: Array<string> },
        number
      >;
      upload: FunctionReference<
        "action",
        "internal",
        {
          accountId: Id<"accounts">;
          contentBase64: string;
          contentType?: string;
          path: string;
          storage?: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        },
        {
          isFolder: boolean;
          isolated?: true;
          name: string;
          path: string;
          sizeBytes?: number;
          updatedAt?: string;
        }
      >;
    };
  };
  canvas: {
    addSandboxBySecretHash: FunctionReference<
      "mutation",
      "internal",
      {
        actorId: string;
        actorKind: "cli" | "deployKey";
        agent?: string;
        config: Record<string, any>;
        name: string;
        project: string;
        secretHash: string;
        stage: string;
      },
      { nodeId: string; sandboxId: Id<"sandboxConfigs"> }
    >;
    retidyLayouts: FunctionReference<
      "mutation",
      "internal",
      { cursor?: string; dryRun?: boolean },
      { cursor: string | null; moved: number }
    >;
  };
  channel: {
    connections: {
      listConnections: FunctionReference<
        "query",
        "internal",
        { channel: string },
        Array<{
          agentId: string;
          agentName: string;
          botToken: string;
          webhookPath: string;
        }>
      >;
    };
    endpointReconcile: {
      reconcile: FunctionReference<
        "mutation",
        "internal",
        { cursor?: string | null; source?: "deployments" | "stored" },
        number
      >;
      reconcileAccount: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts"> },
        null
      >;
    };
    gmail: {
      renewAll: FunctionReference<"action", "internal", {}, null>;
      target: FunctionReference<
        "query",
        "internal",
        { rowId: Id<"channelEndpoints"> },
        {
          clientId: string;
          clientSecret: string;
          mailbox: string;
          refreshToken: string;
          topicName: string;
        } | null
      >;
      targets: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          clientId: string;
          clientSecret: string;
          mailbox: string;
          refreshToken: string;
          topicName: string;
        }>
      >;
      watch: FunctionReference<
        "action",
        "internal",
        { attempt?: number; rowId: Id<"channelEndpoints"> },
        null
      >;
    };
    records: {
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          config: any;
          description?: string;
          externalId: string;
          name: string;
          platform: string;
          workspaceRef?: string;
        },
        Id<"channelRecords">
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"channelRecords">;
          accountId: Id<"accounts">;
          config: any;
          createdAt: number;
          createdBy?: Id<"users">;
          deletedAt?: number;
          description?: string;
          externalId: string;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          platform: string;
          projectId?: Id<"projects">;
          stageId?: Id<"stages">;
          status: "active" | "deleted";
          updatedAt: number;
          workspaceRef?: string;
        }>
      >;
      listActive: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"channelRecords">;
          accountId: Id<"accounts">;
          config: any;
          createdAt: number;
          createdBy?: Id<"users">;
          deletedAt?: number;
          description?: string;
          externalId: string;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          platform: string;
          projectId?: Id<"projects">;
          stageId?: Id<"stages">;
          status: "active" | "deleted";
          updatedAt: number;
          workspaceRef?: string;
        }>
      >;
      listActivePage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"channelRecords">;
            accountId: Id<"accounts">;
            config: any;
            createdAt: number;
            createdBy?: Id<"users">;
            deletedAt?: number;
            description?: string;
            externalId: string;
            managedBy?: "cli" | "dashboard" | "api";
            name: string;
            platform: string;
            projectId?: Id<"projects">;
            stageId?: Id<"stages">;
            status: "active" | "deleted";
            updatedAt: number;
            workspaceRef?: string;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; channelRecordId: string },
        null
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          channelRecordId: string;
          config?: any;
          description?: string | null;
          name?: string;
          status?: "active" | "deleted";
          workspaceRef?: string | null;
        },
        null
      >;
    };
  };
  cli: {
    auth: {
      createOnboardingOrg: FunctionReference<
        "mutation",
        "internal",
        { name: string; tokenHash: string },
        null | {
          account: null | {
            id: Id<"accounts">;
            status: "active" | "disabled";
            username: string;
          };
          currentOrgId: Id<"orgs">;
          orgs: Array<{
            accountStatus: "active" | "missing" | "disabled";
            id: Id<"orgs">;
            name: string;
            plan: "free" | "pro";
            role: "owner" | "admin" | "member";
            slug: string;
          }>;
          projects: Array<{ id: Id<"projects">; name: string; slug: string }>;
          user: { authId: string; email: string; name: string };
        }
      >;
      exchangeLoginCode: FunctionReference<
        "mutation",
        "internal",
        { codeVerifier: string },
        null | {
          account: { id: string; username: string };
          expiresAt: number;
          org: { id: string; name: string; slug: string };
          token: string;
          user: { authId: string; email: string; name: string };
        }
      >;
      getOnboardingContext: FunctionReference<
        "mutation",
        "internal",
        { tokenHash: string },
        null | {
          account: null | {
            id: Id<"accounts">;
            status: "active" | "disabled";
            username: string;
          };
          currentOrgId: Id<"orgs">;
          orgs: Array<{
            accountStatus: "active" | "missing" | "disabled";
            id: Id<"orgs">;
            name: string;
            plan: "free" | "pro";
            role: "owner" | "admin" | "member";
            slug: string;
          }>;
          projects: Array<{ id: Id<"projects">; name: string; slug: string }>;
          user: { authId: string; email: string; name: string };
        }
      >;
      pruneExpiredTokens: FunctionReference<
        "mutation",
        "internal",
        { now?: number },
        { tokensDeleted: number }
      >;
      resolveAccountLogin: FunctionReference<
        "mutation",
        "internal",
        { tokenHash: string },
        null | {
          account: {
            _creationTime: number;
            _id: Id<"accounts">;
            auditRetentionDays?: number;
            createdAt: number;
            description?: string;
            orgId: string;
            secretHash: string;
            secretHint?: string;
            secretRotatedAt?: number;
            secretRotatedBy?: Id<"users">;
            status: "active" | "disabled";
            storageExternalId?: string;
            updatedAt: number;
            username: string;
          };
          authId: string;
          lentToAgent: boolean;
          memberPolicies?: Array<{
            document: {
              mode?: "enforce" | "audit";
              rules: Array<{
                actions: Array<string>;
                conditions?: Array<{
                  attribute: string;
                  operator:
                    | "equals"
                    | "notEquals"
                    | "in"
                    | "notIn"
                    | "prefix"
                    | "contains";
                  value:
                    | string
                    | number
                    | boolean
                    | Array<string>
                    | Array<number>
                    | Array<boolean>;
                }>;
                effect: "allow" | "deny";
                id: string;
                resources?: {
                  filePaths?: Array<string>;
                  mcpIds?: Array<string>;
                  resourceIds?: Array<string>;
                  skillPaths?: Array<string>;
                  subagentIds?: Array<string>;
                  toolNames?: Array<string>;
                  workspaceIds?: Array<string>;
                  workspaceNames?: Array<string>;
                };
              }>;
              version: 1;
            };
            projectId?: Id<"projects">;
            stageId?: Id<"stages">;
          }>;
          observed: boolean;
        }
      >;
      resolveCliToken: FunctionReference<
        "mutation",
        "internal",
        { tokenHash: string },
        null | {
          accountId: Id<"accounts">;
          authId: string;
          cliTokenId: Id<"cliTokens">;
          orgId: Id<"orgs">;
          secretHash: string;
        }
      >;
      resolveUserLogin: FunctionReference<
        "query",
        "internal",
        { authId: string; org?: string },
        | {
            account: {
              _creationTime: number;
              _id: Id<"accounts">;
              auditRetentionDays?: number;
              createdAt: number;
              description?: string;
              orgId: string;
              secretHash: string;
              secretHint?: string;
              secretRotatedAt?: number;
              secretRotatedBy?: Id<"users">;
              status: "active" | "disabled";
              storageExternalId?: string;
              updatedAt: number;
              username: string;
            };
            role?: {
              accountId: Id<"accounts">;
              policy: {
                mode?: "enforce" | "audit";
                rules: Array<{
                  actions: Array<string>;
                  conditions?: Array<{
                    attribute: string;
                    operator:
                      | "equals"
                      | "notEquals"
                      | "in"
                      | "notIn"
                      | "prefix"
                      | "contains";
                    value:
                      | string
                      | number
                      | boolean
                      | Array<string>
                      | Array<number>
                      | Array<boolean>;
                  }>;
                  effect: "allow" | "deny";
                  id: string;
                  resources?: {
                    filePaths?: Array<string>;
                    mcpIds?: Array<string>;
                    resourceIds?: Array<string>;
                    skillPaths?: Array<string>;
                    subagentIds?: Array<string>;
                    toolNames?: Array<string>;
                    workspaceIds?: Array<string>;
                    workspaceNames?: Array<string>;
                  };
                }>;
                version: 1;
              };
              projectId?: Id<"projects">;
              roleId: string;
              stageId?: Id<"stages">;
            };
          }
        | { refused: string }
      >;
      revokeToken: FunctionReference<
        "mutation",
        "internal",
        { tokenHash: string },
        boolean
      >;
      selectOnboardingOrg: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"orgs">; tokenHash: string },
        null | {
          account: null | {
            id: Id<"accounts">;
            status: "active" | "disabled";
            username: string;
          };
          currentOrgId: Id<"orgs">;
          orgs: Array<{
            accountStatus: "active" | "missing" | "disabled";
            id: Id<"orgs">;
            name: string;
            plan: "free" | "pro";
            role: "owner" | "admin" | "member";
            slug: string;
          }>;
          projects: Array<{ id: Id<"projects">; name: string; slug: string }>;
          user: { authId: string; email: string; name: string };
        }
      >;
    };
    projects: {
      createByAccount: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; name: string },
        null | {
          created: boolean;
          project: {
            agentCount: number;
            deploymentCount: number;
            empty: boolean;
            fileCount: number;
            id: Id<"projects">;
            name: string;
            slug: string;
            stageCount: number;
            updatedAt: number;
            variableCount: number;
          };
          stageId: null | Id<"stages">;
        }
      >;
      listByAccount: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        null | Array<{
          agentCount: number;
          deploymentCount: number;
          empty: boolean;
          fileCount: number;
          id: Id<"projects">;
          name: string;
          slug: string;
          stageCount: number;
          updatedAt: number;
          variableCount: number;
        }>
      >;
      removeByAccount: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; authId: string; projectId: string },
        | null
        | "forbidden"
        | {
            agentCount: number;
            deploymentCount: number;
            empty: boolean;
            fileCount: number;
            id: Id<"projects">;
            name: string;
            slug: string;
            stageCount: number;
            updatedAt: number;
            variableCount: number;
          }
      >;
    };
    stages: {
      createByAccount: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          duplicateFrom?: string;
          name: string;
          project: string;
        },
        null | {
          clonedFrom: null | string;
          stage: {
            agentCount: number;
            deploymentRegion?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
            id: Id<"stages">;
            isDefault: boolean;
            kind: "development" | "production" | "custom";
            name: string;
            updatedAt: number;
            variableCount: number;
          };
        }
      >;
      listByAccount: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; project: string },
        null | Array<{
          agentCount: number;
          deploymentRegion?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
          id: Id<"stages">;
          isDefault: boolean;
          kind: "development" | "production" | "custom";
          name: string;
          updatedAt: number;
          variableCount: number;
        }>
      >;
      mintObservabilityByLogin: FunctionReference<
        "mutation",
        "internal",
        { project: string; stage: string; tokenHash: string },
        null | {
          expiresAt: number;
          projectSlug: string;
          stageSlug: string;
          token: string;
        }
      >;
      mintSessionByAccount: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          authId: string;
          project: string;
          stage: string;
        },
        null | {
          expiresAt: number;
          projectSlug: string;
          stageSlug: string;
          token: string;
        }
      >;
      removeByAccount: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; authId: string; stageId: string },
        | null
        | "forbidden"
        | {
            agentCount: number;
            deploymentRegion?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
            id: Id<"stages">;
            isDefault: boolean;
            kind: "development" | "production" | "custom";
            name: string;
            updatedAt: number;
            variableCount: number;
          }
      >;
    };
    sync: {
      deleteResourceBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          kind: "agent" | "workspace" | "sandbox";
          name: string;
          project: string;
          secretHash: string;
          stage: string;
        },
        { reserved: boolean }
      >;
      deleteTargetsBySecretHash: FunctionReference<
        "query",
        "internal",
        {
          project: string;
          secretHash: string;
          stage: string;
          target:
            | {
                pruneOnly?: Array<string>;
                resources: Array<{
                  config: any;
                  description?: string;
                  kind:
                    | "agent"
                    | "workspace"
                    | "sandbox"
                    | "cron"
                    | "skill"
                    | "hook"
                    | "mcp"
                    | "policy"
                    | "channelRecord";
                  name: string;
                }>;
              }
            | { kind: "workspace" | "sandbox"; name: string };
        },
        Array<{ sandboxConfigId: Id<"sandboxConfigs"> } | { namespace: string }>
      >;
      deploysBySecretHash: FunctionReference<
        "query",
        "internal",
        { project: string; secretHash: string; stage: string },
        null | Array<{
          branch?: string;
          by: string;
          changes: Array<{
            change: "added" | "changed" | "removed";
            fields?: Array<string>;
            kind: string;
            name: string;
          }>;
          commitSha?: string;
          createdAt: number;
          dirty?: boolean;
          error?: string;
          id: Id<"stageDeploys">;
          number: number;
          origin: "cli" | "apply" | "github";
          status: "live" | "replaced" | "failed";
          title?: string;
        }>
      >;
      ensureRuntimeKeyBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          auditSync?: {
            actorId?: string;
            actorKind: "cli" | "deployKey";
            prune: boolean;
            resourceCount: number;
          };
          createdByAuthId?: string;
          project: string;
          rotate?: boolean;
          secretHash: string;
          stage: string;
        },
        null | {
          accountId: Id<"accounts">;
          apiKey: string;
          endpointId: string;
          keyHint: string;
          projectSlug: string;
          stageKind: "development" | "production" | "custom";
          stageSlug: string;
          userTokenSecretHint?: string;
        }
      >;
      ensureScopeBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          project: string;
          region?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
          revision?: number;
          secretHash: string;
          stage: string;
        },
        { projectId: Id<"projects">; revision: number; stageId: Id<"stages"> }
      >;
      finishManifestSync: FunctionReference<
        "mutation",
        "internal",
        { revision: number; stageId: Id<"stages"> },
        null
      >;
      forgetSkill: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; name: string },
        null
      >;
      getEnvBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          name: string;
          project: string;
          revealedByCliAuthId?: string;
          revealedByCliTokenId?: Id<"cliTokens">;
          revealedByDeployKeyId?: Id<"deployKeys">;
          secretHash: string;
          stage: string;
        },
        null | { value: string }
      >;
      getManifestBySecretHash: FunctionReference<
        "query",
        "internal",
        { project: string; secretHash: string; stage: string },
        null | {
          heldMcpBundles: Record<string, string>;
          ids: {
            agents: Record<string, string>;
            channelRecords: Record<string, string>;
            crons: Record<string, string>;
            hooks: Record<string, string>;
            mcp: Record<string, string>;
            policies: Record<string, string>;
            sandboxes: Record<string, string>;
            skills: Record<string, string>;
            workspaces: Record<string, string>;
          };
          manifest: any;
          revision: number;
        }
      >;
      handChangesBySecretHash: FunctionReference<
        "query",
        "internal",
        { project: string; secretHash: string; stage: string },
        null | {
          handChanges: null | {
            changes: Array<{
              at: number;
              by: string;
              change: "added" | "changed" | "removed";
              kind: "agent" | "sandbox" | "workspace";
              name: string;
            }>;
            syncedAt: number;
            unchecked: null | "busy" | "old";
          };
          heldMcpBundles: Record<string, string>;
        }
      >;
      listEnvBySecretHash: FunctionReference<
        "query",
        "internal",
        { project: string; secretHash: string; stage: string },
        Array<{ name: string; updatedAt: number; valueDigest: string }>
      >;
      listExternalResourcesForAccount: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; project: string; stage: string },
        Array<{
          externalId: string;
          kind: "skill" | "hook" | "mcp";
          name: string;
          own: boolean;
        }>
      >;
      pruneSandboxesBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          manifest: {
            project: string;
            region?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
            resources: Array<{
              config: any;
              description?: string;
              kind:
                | "agent"
                | "workspace"
                | "sandbox"
                | "cron"
                | "skill"
                | "hook"
                | "mcp"
                | "policy"
                | "channelRecord";
              name: string;
            }>;
            stage: string;
            version: 1;
          };
          pruneOnly?: Array<string>;
          secretHash: string;
        },
        Array<string>
      >;
      recordExternalResourcesBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          ids: {
            hooks: Record<string, string>;
            mcp: Record<string, string>;
            skills: Record<string, string>;
          };
          project: string;
          prune?: boolean;
          pruneOnly?: Array<string>;
          resources: Array<{
            config: any;
            description?: string;
            kind:
              | "agent"
              | "workspace"
              | "sandbox"
              | "cron"
              | "skill"
              | "hook"
              | "mcp"
              | "policy"
              | "channelRecord";
            name: string;
          }>;
          secretHash: string;
          stage: string;
        },
        null
      >;
      removeEnvBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          actorId: string;
          actorKind: "cli" | "deployKey";
          name: string;
          project: string;
          secretHash: string;
          stage: string;
        },
        { removed: boolean }
      >;
      replaceSkillNodeFilesBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          files: Array<{
            mimeType?: string;
            name: string;
            path: string;
            sizeBytes?: number;
            storageId: Id<"_storage">;
          }>;
          project: string;
          secretHash: string;
          skillName: string;
          stage: string;
        },
        null
      >;
      resolveApplyTicketAuth: FunctionReference<
        "query",
        "internal",
        {
          accountId: string;
          authId: string;
          expiresAt: number;
          project: string;
          projectId: string;
          stage: string;
          stageId: string;
        },
        null | {
          accountId: Id<"accounts">;
          applyAuthId: string;
          scoped: true;
          secretHash: string;
        }
      >;
      resolveCliAuth: FunctionReference<
        "query",
        "internal",
        {
          keyKind: "account" | "project";
          project: string;
          stage: string;
          tokenHash: string;
        },
        null | {
          accountId: Id<"accounts">;
          deployKeyId?: Id<"deployKeys">;
          lastUsedAt?: number;
          scoped: boolean;
          secretHash: string;
        }
      >;
      rotateUserTokenSecretBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          actorId?: string;
          actorKind: "cli" | "deployKey";
          cliAuthId?: string;
          project: string;
          secretHash: string;
          stage: string;
        },
        null | { hint: string; secret: string }
      >;
      setEnvBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          actorId: string;
          actorKind: "cli" | "deployKey";
          name: string;
          project: string;
          secretHash: string;
          stage: string;
          value: string;
        },
        null
      >;
      staleSkillNode: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          files: Array<{ path: string; sha256: string }>;
          name: string;
          project: string;
          stage: string;
        },
        boolean
      >;
      syncManifestBySecretHash: FunctionReference<
        "mutation",
        "internal",
        {
          manifest: {
            project: string;
            region?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
            resources: Array<{
              config: any;
              description?: string;
              kind:
                | "agent"
                | "workspace"
                | "sandbox"
                | "cron"
                | "skill"
                | "hook"
                | "mcp"
                | "policy"
                | "channelRecord";
              name: string;
            }>;
            stage: string;
            version: 1;
          };
          prune?: boolean;
          pruneOnly?: Array<string>;
          secretHash: string;
        },
        {
          ids: {
            agents: Record<string, string>;
            channelRecords: Record<string, string>;
            crons: Record<string, string>;
            hooks: Record<string, string>;
            mcp: Record<string, string>;
            policies: Record<string, string>;
            sandboxes: Record<string, string>;
            skills: Record<string, string>;
            workspaces: Record<string, string>;
          };
          manifest: any;
          warnings: { missingPolicies: Array<string> };
        }
      >;
      validateManifestForStage: FunctionReference<
        "query",
        "internal",
        {
          manifest: {
            project: string;
            region?: "ap-southeast-1" | "eu-west-1" | "us-east-1";
            resources: Array<{
              config: any;
              description?: string;
              kind:
                | "agent"
                | "workspace"
                | "sandbox"
                | "cron"
                | "skill"
                | "hook"
                | "mcp"
                | "policy"
                | "channelRecord";
              name: string;
            }>;
            stage: string;
            version: 1;
          };
          projectId: Id<"projects">;
          stageId: Id<"stages">;
        },
        null
      >;
    };
  };
  config: {
    authFailures: {
      pruneExpired: FunctionReference<
        "mutation",
        "internal",
        { batchSize?: number; now?: number },
        number
      >;
      recordAuthFailure: FunctionReference<
        "mutation",
        "internal",
        {
          blockMs: number;
          key: string;
          maxFailures: number;
          now: number;
          windowMs: number;
        },
        { blocked: boolean; retryAfterMs?: number }
      >;
    };
  };
  deployKeys: {
    touchLastUsed: FunctionReference<
      "mutation",
      "internal",
      { keyId: Id<"deployKeys">; usedAt: number },
      null
    >;
  };
  extraUsageBilling: {
    applyInvoice: FunctionReference<
      "mutation",
      "internal",
      {
        chargeId: string;
        outcome: "paid" | "failed" | "void";
        stripeInvoiceId: string;
      },
      null
    >;
    claimCharge: FunctionReference<
      "mutation",
      "internal",
      { chargeId: Id<"extraUsageCharges"> },
      null | {
        cents: {
          egressGb: number;
          hostedMcpHours: number;
          sandboxHours: number;
          storageGb: number;
        };
        createdAt: number;
        month: string;
        stripeCustomerId: string | null;
        stripeSubscriptionId: string | null;
      }
    >;
    dueOwners: FunctionReference<
      "query",
      "internal",
      { cursor: string | null; minimumCents: number; month: string },
      { cursor: string; done: boolean; owners: Array<string> }
    >;
    markInvoiced: FunctionReference<
      "mutation",
      "internal",
      { chargeId: Id<"extraUsageCharges">; stripeInvoiceId: string },
      null
    >;
    markVoid: FunctionReference<
      "mutation",
      "internal",
      { chargeId: Id<"extraUsageCharges"> },
      null
    >;
    oldestUnpaid: FunctionReference<
      "query",
      "internal",
      { ownerAuthId: string },
      null | string
    >;
    open: FunctionReference<
      "mutation",
      "internal",
      { minimumCents: number; month: string; ownerAuthId: string },
      null | Id<"extraUsageCharges">
    >;
    send: FunctionReference<
      "action",
      "internal",
      { chargeId: Id<"extraUsageCharges"> },
      null
    >;
    stalePending: FunctionReference<
      "query",
      "internal",
      { before: number },
      Array<Id<"extraUsageCharges">>
    >;
    sweep: FunctionReference<"action", "internal", {}, null>;
  };
  github: {
    beginFor: FunctionReference<
      "mutation",
      "internal",
      {
        authId: string;
        install?: boolean;
        orgId: Id<"orgs">;
        returnTo?: string;
      },
      { url: string }
    >;
    cliProject: FunctionReference<
      "query",
      "internal",
      { orgId: Id<"orgs">; slug: string },
      Id<"projects"> | null
    >;
    linkAccess: FunctionReference<
      "query",
      "internal",
      { authId: string; projectId?: Id<"projects"> },
      Array<{
        accountType: "User" | "Organization";
        installationId: number;
        login: string;
      }>
    >;
    mintLinkKeys: FunctionReference<
      "mutation",
      "internal",
      {
        authId: string;
        developmentBranch?: string | null;
        productionBranch?: string | null;
        projectId: Id<"projects">;
        repoId?: number;
      },
      {
        development?: string;
        keyIds: Array<Id<"deployKeys">>;
        previousBranches: Array<string>;
        production?: string;
        projectId: Id<"projects">;
        projectSlug: string;
        stageIds: Array<Id<"stages">>;
      }
    >;
    recordDeploy: FunctionReference<
      "mutation",
      "internal",
      {
        branch: string;
        conclusion?: string;
        error?: string;
        repoId: number;
        runAttempt?: number;
        runId: number;
        sha: string;
        status: string;
        url: string;
      },
      null
    >;
    removeInstallation: FunctionReference<
      "mutation",
      "internal",
      { installationId: number },
      null
    >;
    renameRepo: FunctionReference<
      "mutation",
      "internal",
      { fullName: string; repoId: number },
      null
    >;
    revokeKeys: FunctionReference<
      "mutation",
      "internal",
      {
        keyIds: Array<Id<"deployKeys">>;
        projectId: Id<"projects">;
        stageIds: Array<Id<"stages">>;
      },
      null
    >;
    saveLink: FunctionReference<
      "mutation",
      "internal",
      {
        authId: string;
        projectId: Id<"projects">;
        repo: {
          deployKeyIds: Array<Id<"deployKeys">>;
          developmentBranch?: string;
          fullName: string;
          installationId: number;
          productionBranch?: string;
          protectedSecrets: boolean;
          repoId: number;
          rootDirectory: string;
          setupPullRequestUrl?: string;
        };
      },
      null
    >;
    statusFor: FunctionReference<
      "query",
      "internal",
      { authId: string; orgId: Id<"orgs">; projectId?: Id<"projects"> },
      {
        canConnect: boolean;
        canLink: boolean;
        configured: boolean;
        deploys: Array<{
          branch: string;
          conclusion?: string;
          error?: string;
          runId: number;
          sha: string;
          status: string;
          updatedAt: number;
          url: string;
        }>;
        hasProduction: boolean;
        installations: Array<{
          accountType: "User" | "Organization";
          installationId: number;
          login: string;
        }>;
        repo?: {
          deployKeyIds: Array<Id<"deployKeys">>;
          developmentBranch?: string;
          fullName: string;
          installationId: number;
          productionBranch?: string;
          protectedSecrets: boolean;
          repoId: number;
          rootDirectory: string;
          setupPullRequestUrl?: string;
        };
        webUrl?: string;
      }
    >;
    storeInstallations: FunctionReference<
      "mutation",
      "internal",
      {
        installations: Array<{
          accountType: "User" | "Organization";
          installationId: number;
          login: string;
        }>;
        orgId: Id<"orgs">;
      },
      number | null
    >;
    takeSignIn: FunctionReference<
      "mutation",
      "internal",
      { authId: string; state: string },
      {
        createRepo?: {
          baseUrl: string;
          name: string;
          owner: string;
          private: boolean;
          projectId: Id<"projects">;
        };
        install?: boolean;
        orgId: Id<"orgs">;
        returnTo?: string;
      }
    >;
    unlinkFor: FunctionReference<
      "mutation",
      "internal",
      { authId: string; projectId: Id<"projects"> },
      null
    >;
    unlinkRepos: FunctionReference<
      "mutation",
      "internal",
      { repoIds: Array<number> },
      null
    >;
  };
  harnessCheckpoints: {
    load: FunctionReference<
      "action",
      "internal",
      { checkpointId: Id<"_storage"> },
      ArrayBuffer | null
    >;
    save: FunctionReference<
      "action",
      "internal",
      {
        conversationKey: string;
        harnessType: "claude-code" | "codex" | "deepagents" | "opencode" | "pi";
        machine?: string;
        ownerEventId: string;
        ownerGeneration: number;
        reservationKey?: string;
        sealed: ArrayBuffer;
        sessionId: string;
      },
      null
    >;
  };
  logs: {
    usageForAccountStage: FunctionReference<
      "query",
      "internal",
      {
        accountId: Id<"accounts">;
        project: string;
        range: "1h" | "3h" | "1d" | "7d" | "30d" | "1y";
        stage: string;
      },
      {
        binSeconds: number;
        buckets: Array<{
          agentSandboxCpuUsec: number;
          bucketStart: number;
          cacheWriteTokens: number;
          cachedInputTokens: number;
          inputTokens: number;
          invocations: number;
          modelCalls: number;
          modelId: string;
          modelProvider: string;
          outputTokens: number;
          reasoningTokens: number;
          runtimeWallMs: number;
          toolSandboxCpuUsec: number;
          totalTokens: number;
        }>;
        endTimeMs: number;
        range: "1h" | "3h" | "1d" | "7d" | "30d" | "1y";
        rates: Array<{
          cacheRead: number;
          cacheWrite: number;
          input: number;
          modelId: string;
          modelProvider: string;
          output: number;
        }>;
        startTimeMs: number;
        totals: {
          agentSandboxCpuUsec: number;
          cacheWriteTokens: number;
          cachedInputTokens: number;
          inputTokens: number;
          invocations: number;
          modelCalls: number;
          outputTokens: number;
          reasoningTokens: number;
          runtimeWallMs: number;
          toolSandboxCpuUsec: number;
          totalTokens: number;
        };
      } | null
    >;
  };
  mcp: {
    nodeContext: FunctionReference<
      "query",
      "internal",
      {
        nodeId: string;
        projectId: Id<"projects">;
        requiredRole?: "owner" | "admin" | "member";
        stageId: Id<"stages">;
      },
      {
        accountId: Id<"accounts">;
        existing: null | {
          _creationTime: number;
          _id: Id<"mcp">;
          accountId: Id<"accounts">;
          allowedTools?: Array<string>;
          bundleStorageKey?: string;
          command?: Array<string>;
          connection?: {
            clientId: string;
            expiresAt: number;
            resource: string;
            tokenUrl: string;
            updatedAt: number;
          };
          connectionCiphertext?: string;
          connectionIv?: string;
          connectionTag?: string;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          disabled?: boolean;
          explorerTokenId?: Id<"environmentVariables">;
          headers?: Record<string, string>;
          name: string;
          nodeId?: string;
          oauth?: {
            clientId: string;
            clientSecret: string;
            refreshToken: string;
            tokenUrl?: string;
          };
          projectId: Id<"projects">;
          runtime?: "auto" | "lambda";
          sandbox?: string;
          sensitive?: boolean | "hash-only" | Array<string>;
          sha256?: string;
          sourceCode?: string;
          stageId: Id<"stages">;
          status: "active" | "deleted";
          transport: "http" | "hosted" | "machine";
          updatedAt: number;
          url?: string;
          workersCompatible?: boolean;
        };
      }
    >;
  };
  modelPrices: {
    crawl: {
      run: FunctionReference<"action", "internal", {}, null>;
    };
    store: {
      storeCatalogue: FunctionReference<
        "mutation",
        "internal",
        {
          mirror: boolean;
          providers: Array<{
            models: Array<{
              cacheRead: number;
              cacheWrite: number;
              input: number;
              modelId: string;
              output: number;
            }>;
            provider: string;
          }>;
        },
        null
      >;
      storeOverrides: FunctionReference<
        "mutation",
        "internal",
        {
          providers: Array<{
            models: Array<{
              cacheRead?: number;
              cacheWrite?: number;
              input: number;
              modelId: string;
              output: number;
            }>;
            provider: string;
          }>;
        },
        null
      >;
    };
  };
  org: {
    orgCleanup: {
      purgeNextProject: FunctionReference<
        "mutation",
        "internal",
        { orgId: Id<"orgs"> },
        boolean
      >;
      run: FunctionReference<
        "action",
        "internal",
        {
          accountIds: Array<Id<"accounts">>;
          failures?: number;
          orgId: Id<"orgs">;
        },
        null
      >;
    };
    orgs: {
      getByIdForKeyWriter: FunctionReference<
        "query",
        "internal",
        { orgId: Id<"orgs"> },
        {
          _creationTime: number;
          _id: Id<"orgs">;
          createdAt: number;
          name: string;
          onboardedAt?: number;
          ownerAuthId: string;
          plan: "free" | "pro";
          slug: string;
        } | null
      >;
      userIdByAuthId: FunctionReference<
        "query",
        "internal",
        { authId: string },
        Id<"users"> | null
      >;
    };
    workosUserDeletion: {
      finalize: FunctionReference<
        "mutation",
        "internal",
        { authId: string },
        null
      >;
      listSoleOwnedAccounts: FunctionReference<
        "query",
        "internal",
        { authId: string },
        Array<Id<"accounts">>
      >;
      release: FunctionReference<
        "mutation",
        "internal",
        { authId: string },
        null
      >;
      scheduleRetry: FunctionReference<
        "mutation",
        "internal",
        { authId: string },
        null | number
      >;
      sweep: FunctionReference<"mutation", "internal", {}, null>;
    };
    workosUserDeletionCleanup: {
      deleteIdentity: FunctionReference<
        "action",
        "internal",
        { authId: string },
        null
      >;
      run: FunctionReference<"action", "internal", { authId: string }, null>;
    };
  };
  runtime: {
    appendConversationEvent: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        events: Array<{
          cursor: string;
          dedupeKey?: string;
          event: any;
          toolResultIds?: Array<string>;
        }>;
      },
      null
    >;
    bindAsyncToolResultSandbox: FunctionReference<
      "mutation",
      "internal",
      {
        jobWatch?: {
          mountRoot?: string;
          owner: string;
          project: string;
          sandboxName: string;
          secretsHash: string;
          stage: string;
          traceId?: string;
        };
        resultId: string;
        sandbox: {
          externalId: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
        };
      },
      null
    >;
    checkpointJobWatches: FunctionReference<
      "mutation",
      "internal",
      {
        handOver?: boolean;
        owner: string;
        watches: Array<{
          droppingLine?: boolean;
          ended?: boolean;
          isRunClean?: boolean;
          resting?: boolean;
          resultId: string;
          shippedBytes: number;
        }>;
      },
      Array<{ reservedUntil?: number; resultId: string }>
    >;
    claimEvent: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        key: string;
        limit?: number;
        ttlSeconds: number;
      },
      boolean
    >;
    claimJobWatches: FunctionReference<
      "mutation",
      "internal",
      { limit: number; owner: string },
      Array<{
        _creationTime: number;
        _id: Id<"runtimeAsyncToolResults">;
        accountId: Id<"accounts">;
        conversationKey: string;
        createdAt: string;
        delivery?:
          | { kind: "async" }
          | {
              connectionId: string;
              kind: "nats";
              publicConversationKey: string;
              publicEventId: string;
            }
          | {
              channelName: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source: Record<string, any>;
            };
        error?: string;
        expiresAt: number;
        handback?: "pending" | "detached" | "stored";
        input: any;
        jobWatch?: {
          droppingLine?: boolean;
          isRunClean?: boolean;
          leaseExpiresAt: number;
          mountRoot?: string;
          owner: string;
          project: string;
          restingReservedUntil?: number;
          sandboxName: string;
          secretsHash: string;
          shippedBytes: number;
          stage: string;
          traceId?: string;
        };
        parentEventId: string;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        response?: any;
        resultId: string;
        sandbox?: {
          externalId: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
        };
        status: "processing" | "completed" | "failed";
        toolCallId: string;
        toolName: string;
        updatedAt: string;
      }>
    >;
    claimSandboxReservation: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        externalId: string;
        mountRoot?: string;
        mountSub?: string;
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
        ttlSeconds?: number;
        unsavedSince?: number;
      },
      boolean
    >;
    clearConversation: FunctionReference<
      "mutation",
      "internal",
      { conversationKey: string },
      { deleted: number; hasMore: boolean }
    >;
    createAsyncAgentResult: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        eventId: string;
        subagent?: {
          description?: string;
          parentConversationKey: string;
          parentDelivery?:
            | { kind: "async" }
            | {
                connectionId: string;
                kind: "nats";
                publicConversationKey: string;
                publicEventId: string;
              }
            | {
                channelName: string;
                identity?: {
                  channelId?: string;
                  threadId?: string;
                  userId?: string;
                  userName?: string;
                  userRoles?: Array<string>;
                  workspaceRef?: string;
                };
                kind: "channel";
                source: Record<string, any>;
              };
          parentPrincipalChain?: Array<
            | { channel?: string; id: string; kind: "user"; name?: string }
            | {
                keyKind: "account" | "deployment" | "cron" | "role";
                kind: "api";
              }
            | { agentId: string; kind: "agent" }
          >;
        };
      },
      boolean
    >;
    createAsyncToolResult: FunctionReference<
      "mutation",
      "internal",
      {
        completionToken?: string;
        conversationKey: string;
        delivery?:
          | { kind: "async" }
          | {
              connectionId: string;
              kind: "nats";
              publicConversationKey: string;
              publicEventId: string;
            }
          | {
              channelName: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source: Record<string, any>;
            };
        input: any;
        parentEventId: string;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        resultId: string;
        toolCallId: string;
        toolName: string;
      },
      boolean
    >;
    deferSandboxReservations: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        reservations: Array<{
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
        }>;
      },
      number
    >;
    deleteAccountRuntimeData: FunctionReference<
      "mutation",
      "internal",
      { accountId: Id<"accounts"> },
      {
        asyncAgentResultDeleted: number;
        asyncToolResultDeleted: number;
        conversationsDeleted: number;
        harnessSessionDeleted: number;
        processedEventsDeleted: number;
        sandboxReservationDeleted: number;
        totalDeleted: number;
      }
    >;
    deleteAgentRuntimeData: FunctionReference<
      "mutation",
      "internal",
      { accountId: Id<"accounts">; agentId: string },
      {
        applicationDeleted: number;
        asyncAgentResultDeleted: number;
        asyncToolResultDeleted: number;
        conversationsDeleted: number;
        coordinatorDeleted: number;
        harnessSessionDeleted: number;
        ingressDeleted: number;
        totalDeleted: number;
      }
    >;
    deleteSandboxReservation: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        expectedExternalId?: string;
        onlyExpired?: boolean;
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
      },
      boolean
    >;
    getAsyncAgentResult: FunctionReference<
      "query",
      "internal",
      { eventId: string },
      {
        _creationTime: number;
        _id: Id<"runtimeAsyncAgentResults">;
        accountId: Id<"accounts">;
        approvals?: Array<{
          approvalId: string;
          input: any;
          toolCallId: string;
          toolName: string;
        }>;
        conversationKey: string;
        createdAt: string;
        error?: string;
        eventId: string;
        expiresAt: number;
        handback?: "pending" | "detached" | "stored";
        question?: string;
        questions?: Array<{
          answerBy: string;
          questions: Array<{
            header: string;
            id: string;
            options: Array<{ description?: string; label: string }>;
            question: string;
          }>;
          statusId: string;
        }>;
        response?: any;
        sensitive?: true | "hash-only";
        status:
          | "processing"
          | "awaiting_approval"
          | "awaiting_input"
          | "completed"
          | "failed";
        subagent?: {
          description?: string;
          parentConversationKey: string;
          parentDelivery?:
            | { kind: "async" }
            | {
                connectionId: string;
                kind: "nats";
                publicConversationKey: string;
                publicEventId: string;
              }
            | {
                channelName: string;
                identity?: {
                  channelId?: string;
                  threadId?: string;
                  userId?: string;
                  userName?: string;
                  userRoles?: Array<string>;
                  workspaceRef?: string;
                };
                kind: "channel";
                source: Record<string, any>;
              };
          parentPrincipalChain?: Array<
            | { channel?: string; id: string; kind: "user"; name?: string }
            | {
                keyKind: "account" | "deployment" | "cron" | "role";
                kind: "api";
              }
            | { agentId: string; kind: "agent" }
          >;
        };
        updatedAt: string;
      } | null
    >;
    getAsyncToolResult: FunctionReference<
      "query",
      "internal",
      { resultId: string },
      {
        _creationTime: number;
        _id: Id<"runtimeAsyncToolResults">;
        accountId: Id<"accounts">;
        conversationKey: string;
        createdAt: string;
        delivery?:
          | { kind: "async" }
          | {
              connectionId: string;
              kind: "nats";
              publicConversationKey: string;
              publicEventId: string;
            }
          | {
              channelName: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source: Record<string, any>;
            };
        error?: string;
        expiresAt: number;
        handback?: "pending" | "detached" | "stored";
        input: any;
        jobWatch?: {
          droppingLine?: boolean;
          isRunClean?: boolean;
          leaseExpiresAt: number;
          mountRoot?: string;
          owner: string;
          project: string;
          restingReservedUntil?: number;
          sandboxName: string;
          secretsHash: string;
          shippedBytes: number;
          stage: string;
          traceId?: string;
        };
        parentEventId: string;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        response?: any;
        resultId: string;
        sandbox?: {
          externalId: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
        };
        status: "processing" | "completed" | "failed";
        toolCallId: string;
        toolName: string;
        updatedAt: string;
      } | null
    >;
    getAsyncToolToken: FunctionReference<
      "query",
      "internal",
      { completionToken: string; resultId: string },
      boolean
    >;
    getHarnessSession: FunctionReference<
      "query",
      "internal",
      { conversationKey: string },
      {
        checkpointId?: Id<"_storage">;
        harnessType: "claude-code" | "codex" | "deepagents" | "opencode" | "pi";
        machine?: string;
        reservationKey?: string;
        resumeState?: any;
        sessionId: string;
      } | null
    >;
    getSandboxReleaseTarget: FunctionReference<
      "query",
      "internal",
      {
        accountId: Id<"accounts">;
        externalId?: string;
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
      },
      {
        externalId: string | null;
        instance: {
          ownCredentials: boolean;
          sandboxConfigId?: Id<"sandboxConfigs">;
        } | null;
        mountRoot?: string;
        mountSub?: string;
      }
    >;
    getSandboxReservation: FunctionReference<
      "query",
      "internal",
      {
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
      },
      string | null
    >;
    getSandboxReservationRecord: FunctionReference<
      "query",
      "internal",
      {
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
      },
      {
        claimedAt: number;
        expiresAt: number;
        externalId: string;
        mountRoot?: string;
        mountSub?: string;
      } | null
    >;
    listAccountSandboxReservations: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; cursor?: string | null },
      {
        cursor: string | null;
        isDone: boolean;
        page: Array<{
          accountId: Id<"accounts">;
          externalId: string;
          mountRoot?: string;
          mountSub?: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          ttlSeconds?: number;
          unsavedSince?: number;
        }>;
      }
    >;
    listBuildingSandboxSnapshots: FunctionReference<
      "query",
      "internal",
      {},
      Array<{
        accountId: Id<"accounts">;
        baseImage: string;
        externalImageId: string;
        name: string;
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        scope: "account" | { projectId: Id<"projects">; stageId: Id<"stages"> };
      }>
    >;
    listConversationEvents: FunctionReference<
      "query",
      "internal",
      {
        afterCursor?: string;
        beforeCursor?: string;
        conversationKey: string;
        fromSystemPrefix?: string;
        role?: "system";
        stopAtRole?: "assistant" | "user";
      },
      {
        continueCursor: string | null;
        isDone: boolean;
        page: Array<{ cursor: string; event: any }>;
      }
    >;
    listExpiredSandboxReservations: FunctionReference<
      "query",
      "internal",
      { limit: number },
      Array<{
        accountId: Id<"accounts">;
        externalId: string;
        mountRoot?: string;
        mountSub?: string;
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
        ttlSeconds?: number;
        unsavedSince?: number;
      }>
    >;
    listFolderReservationKeys: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; namespace: string },
      Array<string>
    >;
    listOrphanedSandboxInstances: FunctionReference<
      "query",
      "internal",
      { cursor: string | null; limit: number },
      {
        cursor: string | null;
        isDone: boolean;
        page: Array<{
          accountId: Id<"accounts">;
          externalId: string;
          mountRoot?: string;
          mountSub?: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          ttlSeconds?: number;
          unsavedSince?: number;
        }>;
      }
    >;
    listOwedAsyncAgentResults: FunctionReference<
      "query",
      "internal",
      {
        cursor: string | null;
        handback: "detached" | "pending";
        status:
          | "processing"
          | "awaiting_approval"
          | "awaiting_input"
          | "completed"
          | "failed";
        updatedAfter: string;
        updatedBefore: string;
      },
      {
        cursor: string;
        isDone: boolean;
        page: Array<{
          _creationTime: number;
          _id: Id<"runtimeAsyncAgentResults">;
          accountId: Id<"accounts">;
          approvals?: Array<{
            approvalId: string;
            input: any;
            toolCallId: string;
            toolName: string;
          }>;
          conversationKey: string;
          createdAt: string;
          error?: string;
          eventId: string;
          expiresAt: number;
          handback?: "pending" | "detached" | "stored";
          question?: string;
          questions?: Array<{
            answerBy: string;
            questions: Array<{
              header: string;
              id: string;
              options: Array<{ description?: string; label: string }>;
              question: string;
            }>;
            statusId: string;
          }>;
          response?: any;
          sensitive?: true | "hash-only";
          status:
            | "processing"
            | "awaiting_approval"
            | "awaiting_input"
            | "completed"
            | "failed";
          subagent?: {
            description?: string;
            parentConversationKey: string;
            parentDelivery?:
              | { kind: "async" }
              | {
                  connectionId: string;
                  kind: "nats";
                  publicConversationKey: string;
                  publicEventId: string;
                }
              | {
                  channelName: string;
                  identity?: {
                    channelId?: string;
                    threadId?: string;
                    userId?: string;
                    userName?: string;
                    userRoles?: Array<string>;
                    workspaceRef?: string;
                  };
                  kind: "channel";
                  source: Record<string, any>;
                };
            parentPrincipalChain?: Array<
              | { channel?: string; id: string; kind: "user"; name?: string }
              | {
                  keyKind: "account" | "deployment" | "cron" | "role";
                  kind: "api";
                }
              | { agentId: string; kind: "agent" }
            >;
          };
          updatedAt: string;
        }>;
      }
    >;
    listOwedAsyncToolResults: FunctionReference<
      "query",
      "internal",
      {
        cursor: string | null;
        handback: "detached" | "pending";
        status: "processing" | "completed" | "failed";
        updatedAfter: string;
        updatedBefore: string;
      },
      {
        cursor: string;
        isDone: boolean;
        page: Array<{
          _creationTime: number;
          _id: Id<"runtimeAsyncToolResults">;
          accountId: Id<"accounts">;
          conversationKey: string;
          createdAt: string;
          delivery?:
            | { kind: "async" }
            | {
                connectionId: string;
                kind: "nats";
                publicConversationKey: string;
                publicEventId: string;
              }
            | {
                channelName: string;
                identity?: {
                  channelId?: string;
                  threadId?: string;
                  userId?: string;
                  userName?: string;
                  userRoles?: Array<string>;
                  workspaceRef?: string;
                };
                kind: "channel";
                source: Record<string, any>;
              };
          error?: string;
          expiresAt: number;
          handback?: "pending" | "detached" | "stored";
          input: any;
          jobWatch?: {
            droppingLine?: boolean;
            isRunClean?: boolean;
            leaseExpiresAt: number;
            mountRoot?: string;
            owner: string;
            project: string;
            restingReservedUntil?: number;
            sandboxName: string;
            secretsHash: string;
            shippedBytes: number;
            stage: string;
            traceId?: string;
          };
          parentEventId: string;
          principalChain?: Array<
            | { channel?: string; id: string; kind: "user"; name?: string }
            | {
                keyKind: "account" | "deployment" | "cron" | "role";
                kind: "api";
              }
            | { agentId: string; kind: "agent" }
          >;
          response?: any;
          resultId: string;
          sandbox?: {
            externalId: string;
            provider:
              | "sandbox"
              | "lambda"
              | "e2b"
              | "daytona"
              | "vercel"
              | "cloudflare"
              | "worker"
              | "machine"
              | "custom";
            reservationKey: string;
          };
          status: "processing" | "completed" | "failed";
          toolCallId: string;
          toolName: string;
          updatedAt: string;
        }>;
      }
    >;
    listPendingAsyncToolResults: FunctionReference<
      "query",
      "internal",
      { conversationKey: string; toolName: string },
      Array<{
        _creationTime: number;
        _id: Id<"runtimeAsyncToolResults">;
        accountId: Id<"accounts">;
        conversationKey: string;
        createdAt: string;
        delivery?:
          | { kind: "async" }
          | {
              connectionId: string;
              kind: "nats";
              publicConversationKey: string;
              publicEventId: string;
            }
          | {
              channelName: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source: Record<string, any>;
            };
        error?: string;
        expiresAt: number;
        handback?: "pending" | "detached" | "stored";
        input: any;
        jobWatch?: {
          droppingLine?: boolean;
          isRunClean?: boolean;
          leaseExpiresAt: number;
          mountRoot?: string;
          owner: string;
          project: string;
          restingReservedUntil?: number;
          sandboxName: string;
          secretsHash: string;
          shippedBytes: number;
          stage: string;
          traceId?: string;
        };
        parentEventId: string;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        response?: any;
        resultId: string;
        sandbox?: {
          externalId: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
        };
        status: "processing" | "completed" | "failed";
        toolCallId: string;
        toolName: string;
        updatedAt: string;
      }>
    >;
    markAsyncAgentHandback: FunctionReference<
      "mutation",
      "internal",
      { eventId: string; handback: "detached" | "stored" },
      null
    >;
    markAsyncToolHandback: FunctionReference<
      "mutation",
      "internal",
      { handback: "detached" | "stored"; resultId: string },
      null
    >;
    markSandboxUnsaved: FunctionReference<
      "mutation",
      "internal",
      {
        externalId: string;
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
      },
      number
    >;
    pruneExpired: FunctionReference<"mutation", "internal", {}, number>;
    pruneHarnessSessionEntries: FunctionReference<
      "mutation",
      "internal",
      { conversationKey: string },
      null
    >;
    releaseClaim: FunctionReference<
      "mutation",
      "internal",
      { accountId: Id<"accounts">; key: string },
      null
    >;
    saveSandboxReservation: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        externalId: string;
        mountRoot?: string;
        provider:
          | "sandbox"
          | "lambda"
          | "e2b"
          | "daytona"
          | "vercel"
          | "cloudflare"
          | "worker"
          | "machine"
          | "custom";
        reservationKey: string;
        ttlSeconds?: number;
      },
      null
    >;
    updateAsyncAgentResult: FunctionReference<
      "mutation",
      "internal",
      {
        approvals?: Array<{
          approvalId: string;
          input: any;
          toolCallId: string;
          toolName: string;
        }>;
        error?: string;
        eventId: string;
        handback?: "detached";
        onlyWhileProcessing?: boolean;
        question?: string;
        questions?: Array<{
          answerBy: string;
          questions: Array<{
            header: string;
            id: string;
            options: Array<{ description?: string; label: string }>;
            question: string;
          }>;
          statusId: string;
        }>;
        response?: any;
        sensitive?: true | "hash-only";
        status:
          | "processing"
          | "awaiting_approval"
          | "awaiting_input"
          | "completed"
          | "failed";
        toolResultIds?: Array<string>;
      },
      null
    >;
    updateAsyncToolResult: FunctionReference<
      "mutation",
      "internal",
      {
        error?: string;
        onlyWhenProcessing?: boolean;
        response?: any;
        resultId: string;
        status: "processing" | "completed" | "failed";
      },
      {
        _creationTime: number;
        _id: Id<"runtimeAsyncToolResults">;
        accountId: Id<"accounts">;
        conversationKey: string;
        createdAt: string;
        delivery?:
          | { kind: "async" }
          | {
              connectionId: string;
              kind: "nats";
              publicConversationKey: string;
              publicEventId: string;
            }
          | {
              channelName: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source: Record<string, any>;
            };
        error?: string;
        expiresAt: number;
        handback?: "pending" | "detached" | "stored";
        input: any;
        jobWatch?: {
          droppingLine?: boolean;
          isRunClean?: boolean;
          leaseExpiresAt: number;
          mountRoot?: string;
          owner: string;
          project: string;
          restingReservedUntil?: number;
          sandboxName: string;
          secretsHash: string;
          shippedBytes: number;
          stage: string;
          traceId?: string;
        };
        parentEventId: string;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        response?: any;
        resultId: string;
        sandbox?: {
          externalId: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
        };
        status: "processing" | "completed" | "failed";
        toolCallId: string;
        toolName: string;
        updatedAt: string;
      } | null
    >;
  };
  runtimeIngress: {
    accept: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        activeOwnerOnly?: boolean;
        agentId: string;
        channelTarget?: {
          channelName: string;
          channelRecordId?: string;
          credentialAgentId?: string;
          source: Record<string, any>;
        };
        configRef?: {
          channel?: {
            channelName: string;
            channelRecordId?: string;
            credentialAgentId?: string;
          };
          model?: Record<string, any>;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
        };
        conversationKey: string;
        delivery:
          | {
              kind: "http";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl?: string;
            }
          | {
              kind: "async";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl: string;
            }
          | {
              connectionId: string;
              kind: "websocket";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl?: string;
            }
          | {
              channel: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source?: Record<string, any>;
            };
        envelopeTtlMs: number;
        ephemeralSystem?: Array<{
          content: string;
          providerOptions?: Record<string, Record<string, any>>;
          role: "system";
        }>;
        eventId: string;
        events: Array<any>;
        expectedOwnerTaskId?: string;
        idempotencyKey: string;
        leaseTtlMs: number;
        maxQueuedBytes: number;
        maxQueuedCount: number;
        ownerTaskId?: string;
        payloadDigest: string;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        requestedMode: "reject" | "followup" | "collect" | "steer";
        resultEventId?: string;
        runId: string;
        sizeBytes: number;
        startedByUnknown?: boolean;
        statusTtlMs: number;
        toolResultId?: string;
      },
      {
        eventId?: string;
        hasHistory?: boolean;
        outcome:
          | "owner"
          | "queued"
          | "duplicate"
          | "rejected"
          | "capacity"
          | "conflict"
          | "not_running";
        ownerGeneration?: number;
        recovered?: {
          appliedMode: "reject" | "followup" | "collect" | "steer";
          appliedToEventId: string;
          configRef?: {
            channel?: {
              channelName: string;
              channelRecordId?: string;
              credentialAgentId?: string;
            };
            model?: Record<string, any>;
            tools?: {
              activeTools?: Array<string>;
              denyTools?: Array<string>;
              needsApproval?: Array<string>;
              requireHook?: Array<string>;
            };
          };
          contributingEventIds: Array<string>;
          delivery:
            | {
                kind: "http";
                publicConversationKey: string;
                publicDeploymentIngress?: {
                  accountId: string;
                  endpointId: string;
                  projectSlug: string;
                  stageSlug: string;
                };
                publicEventId: string;
                statusUrl?: string;
              }
            | {
                kind: "async";
                publicConversationKey: string;
                publicDeploymentIngress?: {
                  accountId: string;
                  endpointId: string;
                  projectSlug: string;
                  stageSlug: string;
                };
                publicEventId: string;
                statusUrl: string;
              }
            | {
                connectionId: string;
                kind: "websocket";
                publicConversationKey: string;
                publicDeploymentIngress?: {
                  accountId: string;
                  endpointId: string;
                  projectSlug: string;
                  stageSlug: string;
                };
                publicEventId: string;
                statusUrl?: string;
              }
            | {
                channel: string;
                identity?: {
                  channelId?: string;
                  threadId?: string;
                  userId?: string;
                  userName?: string;
                  userRoles?: Array<string>;
                  workspaceRef?: string;
                };
                kind: "channel";
                source?: Record<string, any>;
              };
          ephemeralSystem?: Array<{
            content: string;
            providerOptions?: Record<string, Record<string, any>>;
            role: "system";
          }>;
          eventId: string;
          events: Array<any>;
          ownerGeneration: number;
          principalChain?: Array<
            | { channel?: string; id: string; kind: "user"; name?: string }
            | {
                keyKind: "account" | "deployment" | "cron" | "role";
                kind: "api";
              }
            | { agentId: string; kind: "agent" }
          >;
          requestedMode: "reject" | "followup" | "collect" | "steer";
          startedByUnknown?: boolean;
        };
        runId?: string;
        sequence?: number;
        status?:
          | "accepted"
          | "queued"
          | "applied"
          | "processing"
          | "completed"
          | "failed"
          | "expired";
      }
    >;
    acquireClear: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        agentId: string;
        conversationKey: string;
        leaseTtlMs: number;
        ownerEventId: string;
      },
      number | null
    >;
    appendConversationEvent: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        events: Array<{
          cursor: string;
          dedupeKey?: string;
          event: any;
          toolResultIds?: Array<string>;
        }>;
        ownerEventId: string;
        ownerGeneration: number;
      },
      null
    >;
    appendIdleCompactionEvent: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        events: Array<{
          cursor: string;
          dedupeKey?: string;
          event: any;
          toolResultIds?: Array<string>;
        }>;
        expectedLastCursor: string;
        expectedOwnerGeneration?: number;
      },
      boolean
    >;
    applySteering: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        leaseTtlMs: number;
        ownerEventId: string;
        ownerGeneration: number;
        textOnly?: boolean;
      },
      {
        appliedMode: "reject" | "followup" | "collect" | "steer";
        appliedToEventId: string;
        configRef?: {
          channel?: {
            channelName: string;
            channelRecordId?: string;
            credentialAgentId?: string;
          };
          model?: Record<string, any>;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
        };
        contributingEventIds: Array<string>;
        delivery:
          | {
              kind: "http";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl?: string;
            }
          | {
              kind: "async";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl: string;
            }
          | {
              connectionId: string;
              kind: "websocket";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl?: string;
            }
          | {
              channel: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source?: Record<string, any>;
            };
        ephemeralSystem?: Array<{
          content: string;
          providerOptions?: Record<string, Record<string, any>>;
          role: "system";
        }>;
        eventId: string;
        events: Array<any>;
        ownerGeneration: number;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        requestedMode: "reject" | "followup" | "collect" | "steer";
        startedByUnknown?: boolean;
      } | null
    >;
    clearConversation: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        ownerEventId: string;
        ownerGeneration: number;
      },
      { deleted: number; hasMore: boolean }
    >;
    getConversationTarget: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; agentId: string; conversationKey: string },
      {
        channelName: string;
        channelRecordId?: string;
        credentialAgentId?: string;
        source: Record<string, any>;
      } | null
    >;
    getStatus: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; runId: string },
      {
        agentId: string;
        appliedMode?: "reject" | "followup" | "collect" | "steer";
        appliedToEventId?: string;
        conversationKey: string;
        createdAt: number;
        error?: string;
        eventId: string;
        expiresAt: number;
        publicDeploymentIngress?: {
          accountId: string;
          endpointId: string;
          projectSlug: string;
          stageSlug: string;
        };
        requestedMode: "reject" | "followup" | "collect" | "steer";
        result?: any;
        runId: string;
        status:
          | "accepted"
          | "queued"
          | "applied"
          | "processing"
          | "completed"
          | "failed"
          | "expired";
        stoppedByUser?: boolean;
        updatedAt: number;
      } | null
    >;
    getStatusByEventId: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; agentId: string; eventId: string },
      {
        agentId: string;
        appliedMode?: "reject" | "followup" | "collect" | "steer";
        appliedToEventId?: string;
        conversationKey: string;
        createdAt: number;
        error?: string;
        eventId: string;
        expiresAt: number;
        publicDeploymentIngress?: {
          accountId: string;
          endpointId: string;
          projectSlug: string;
          stageSlug: string;
        };
        requestedMode: "reject" | "followup" | "collect" | "steer";
        result?: any;
        runId: string;
        status:
          | "accepted"
          | "queued"
          | "applied"
          | "processing"
          | "completed"
          | "failed"
          | "expired";
        stoppedByUser?: boolean;
        updatedAt: number;
      } | null
    >;
    getStatusWithResult: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; runId: string },
      {
        asyncResult: {
          approvals?: Array<any>;
          conversationKey: string;
          createdAt: string;
          error?: string;
          eventId: string;
          questions?: Array<any>;
          response?: any;
          status:
            | "processing"
            | "awaiting_approval"
            | "awaiting_input"
            | "completed"
            | "failed";
          updatedAt: string;
        } | null;
        ingress: {
          agentId: string;
          appliedMode?: "reject" | "followup" | "collect" | "steer";
          appliedToEventId?: string;
          conversationKey: string;
          createdAt: number;
          error?: string;
          eventId: string;
          expiresAt: number;
          publicDeploymentIngress?: {
            accountId: string;
            endpointId: string;
            projectSlug: string;
            stageSlug: string;
          };
          requestedMode: "reject" | "followup" | "collect" | "steer";
          result?: any;
          runId: string;
          status:
            | "accepted"
            | "queued"
            | "applied"
            | "processing"
            | "completed"
            | "failed"
            | "expired";
          stoppedByUser?: boolean;
          updatedAt: number;
        };
      } | null
    >;
    isCurrentOwner: FunctionReference<
      "query",
      "internal",
      {
        conversationKey: string;
        ownerEventId: string;
        ownerGeneration: number;
      },
      boolean
    >;
    latestConversationMessage: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; conversationKey: string },
      number
    >;
    maintain: FunctionReference<
      "mutation",
      "internal",
      {},
      { deleted: number; expired: number }
    >;
    recoverQueued: FunctionReference<
      "mutation",
      "internal",
      { afterConversationKey?: string; leaseTtlMs: number },
      {
        continueAfter: string | null;
        recovered: Array<{
          accountId: Id<"accounts">;
          agentId: string;
          applied: {
            appliedMode: "reject" | "followup" | "collect" | "steer";
            appliedToEventId: string;
            configRef?: {
              channel?: {
                channelName: string;
                channelRecordId?: string;
                credentialAgentId?: string;
              };
              model?: Record<string, any>;
              tools?: {
                activeTools?: Array<string>;
                denyTools?: Array<string>;
                needsApproval?: Array<string>;
                requireHook?: Array<string>;
              };
            };
            contributingEventIds: Array<string>;
            delivery:
              | {
                  kind: "http";
                  publicConversationKey: string;
                  publicDeploymentIngress?: {
                    accountId: string;
                    endpointId: string;
                    projectSlug: string;
                    stageSlug: string;
                  };
                  publicEventId: string;
                  statusUrl?: string;
                }
              | {
                  kind: "async";
                  publicConversationKey: string;
                  publicDeploymentIngress?: {
                    accountId: string;
                    endpointId: string;
                    projectSlug: string;
                    stageSlug: string;
                  };
                  publicEventId: string;
                  statusUrl: string;
                }
              | {
                  connectionId: string;
                  kind: "websocket";
                  publicConversationKey: string;
                  publicDeploymentIngress?: {
                    accountId: string;
                    endpointId: string;
                    projectSlug: string;
                    stageSlug: string;
                  };
                  publicEventId: string;
                  statusUrl?: string;
                }
              | {
                  channel: string;
                  identity?: {
                    channelId?: string;
                    threadId?: string;
                    userId?: string;
                    userName?: string;
                    userRoles?: Array<string>;
                    workspaceRef?: string;
                  };
                  kind: "channel";
                  source?: Record<string, any>;
                };
            ephemeralSystem?: Array<{
              content: string;
              providerOptions?: Record<string, Record<string, any>>;
              role: "system";
            }>;
            eventId: string;
            events: Array<any>;
            ownerGeneration: number;
            principalChain?: Array<
              | { channel?: string; id: string; kind: "user"; name?: string }
              | {
                  keyKind: "account" | "deployment" | "cron" | "role";
                  kind: "api";
                }
              | { agentId: string; kind: "agent" }
            >;
            requestedMode: "reject" | "followup" | "collect" | "steer";
            startedByUnknown?: boolean;
          };
          conversationKey: string;
        }>;
      }
    >;
    releaseOwner: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        ownerEventId: string;
        ownerGeneration: number;
        requeue?: boolean;
      },
      boolean
    >;
    renewOwner: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        leaseTtlMs: number;
        ownerEventId: string;
        ownerGeneration: number;
      },
      "renewed" | "stopped" | "stale"
    >;
    saveHarnessSession: FunctionReference<
      "mutation",
      "internal",
      {
        afterSequence?: number;
        checkpointId?: Id<"_storage">;
        conversationKey: string;
        entries?: any;
        harnessType: "claude-code" | "codex" | "deepagents" | "opencode" | "pi";
        machine?: string;
        ownerEventId: string;
        ownerGeneration: number;
        reservationKey?: string;
        resumeState?: any;
        sessionId: string;
      },
      null
    >;
    settle: FunctionReference<
      "mutation",
      "internal",
      {
        asyncResult?: {
          eventIds: Array<string>;
          outcome: {
            approvals?: Array<{
              approvalId: string;
              input: any;
              toolCallId: string;
              toolName: string;
            }>;
            error?: string;
            question?: string;
            questions?: Array<{
              answerBy: string;
              questions: Array<{
                header: string;
                id: string;
                options: Array<{ description?: string; label: string }>;
                question: string;
              }>;
              statusId: string;
            }>;
            response?: any;
            sensitive?: true | "hash-only";
            status:
              | "processing"
              | "awaiting_approval"
              | "awaiting_input"
              | "completed"
              | "failed";
          };
        };
        conversationKey: string;
        error?: string;
        events?: Array<{
          cursor: string;
          dedupeKey?: string;
          event: any;
          toolResultIds?: Array<string>;
        }>;
        ownerEventId: string;
        ownerGeneration: number;
        result?: any;
        status: "completed" | "failed";
      },
      number
    >;
    stepBoundary: FunctionReference<
      "mutation",
      "internal",
      {
        claimSteering?: boolean;
        conversationKey: string;
        events?: Array<{
          cursor: string;
          dedupeKey?: string;
          event: any;
          toolResultIds?: Array<string>;
        }>;
        leaseTtlMs: number;
        ownerEventId: string;
        ownerGeneration: number;
      },
      {
        renewal: "renewed" | "stopped" | "stale";
        steering: {
          appliedMode: "reject" | "followup" | "collect" | "steer";
          appliedToEventId: string;
          configRef?: {
            channel?: {
              channelName: string;
              channelRecordId?: string;
              credentialAgentId?: string;
            };
            model?: Record<string, any>;
            tools?: {
              activeTools?: Array<string>;
              denyTools?: Array<string>;
              needsApproval?: Array<string>;
              requireHook?: Array<string>;
            };
          };
          contributingEventIds: Array<string>;
          delivery:
            | {
                kind: "http";
                publicConversationKey: string;
                publicDeploymentIngress?: {
                  accountId: string;
                  endpointId: string;
                  projectSlug: string;
                  stageSlug: string;
                };
                publicEventId: string;
                statusUrl?: string;
              }
            | {
                kind: "async";
                publicConversationKey: string;
                publicDeploymentIngress?: {
                  accountId: string;
                  endpointId: string;
                  projectSlug: string;
                  stageSlug: string;
                };
                publicEventId: string;
                statusUrl: string;
              }
            | {
                connectionId: string;
                kind: "websocket";
                publicConversationKey: string;
                publicDeploymentIngress?: {
                  accountId: string;
                  endpointId: string;
                  projectSlug: string;
                  stageSlug: string;
                };
                publicEventId: string;
                statusUrl?: string;
              }
            | {
                channel: string;
                identity?: {
                  channelId?: string;
                  threadId?: string;
                  userId?: string;
                  userName?: string;
                  userRoles?: Array<string>;
                  workspaceRef?: string;
                };
                kind: "channel";
                source?: Record<string, any>;
              };
          ephemeralSystem?: Array<{
            content: string;
            providerOptions?: Record<string, Record<string, any>>;
            role: "system";
          }>;
          eventId: string;
          events: Array<any>;
          ownerGeneration: number;
          principalChain?: Array<
            | { channel?: string; id: string; kind: "user"; name?: string }
            | {
                keyKind: "account" | "deployment" | "cron" | "role";
                kind: "api";
              }
            | { agentId: string; kind: "agent" }
          >;
          requestedMode: "reject" | "followup" | "collect" | "steer";
          startedByUnknown?: boolean;
        } | null;
      }
    >;
    stopOwner: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        agentId: string;
        conversationKey: string;
        expectedOwnerEventId?: string;
        expectedOwnerTaskId?: string;
      },
      { queuedCount: number; stopped: boolean }
    >;
    takeNext: FunctionReference<
      "mutation",
      "internal",
      {
        conversationKey: string;
        events?: Array<{
          cursor: string;
          dedupeKey?: string;
          event: any;
          toolResultIds?: Array<string>;
        }>;
        leaseTtlMs: number;
        ownerEventId: string;
        ownerGeneration: number;
        settle?: {
          error?: string;
          result?: any;
          status: "completed" | "failed";
        };
      },
      {
        appliedMode: "reject" | "followup" | "collect" | "steer";
        appliedToEventId: string;
        configRef?: {
          channel?: {
            channelName: string;
            channelRecordId?: string;
            credentialAgentId?: string;
          };
          model?: Record<string, any>;
          tools?: {
            activeTools?: Array<string>;
            denyTools?: Array<string>;
            needsApproval?: Array<string>;
            requireHook?: Array<string>;
          };
        };
        contributingEventIds: Array<string>;
        delivery:
          | {
              kind: "http";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl?: string;
            }
          | {
              kind: "async";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl: string;
            }
          | {
              connectionId: string;
              kind: "websocket";
              publicConversationKey: string;
              publicDeploymentIngress?: {
                accountId: string;
                endpointId: string;
                projectSlug: string;
                stageSlug: string;
              };
              publicEventId: string;
              statusUrl?: string;
            }
          | {
              channel: string;
              identity?: {
                channelId?: string;
                threadId?: string;
                userId?: string;
                userName?: string;
                userRoles?: Array<string>;
                workspaceRef?: string;
              };
              kind: "channel";
              source?: Record<string, any>;
            };
        ephemeralSystem?: Array<{
          content: string;
          providerOptions?: Record<string, Record<string, any>>;
          role: "system";
        }>;
        eventId: string;
        events: Array<any>;
        ownerGeneration: number;
        principalChain?: Array<
          | { channel?: string; id: string; kind: "user"; name?: string }
          | { keyKind: "account" | "deployment" | "cron" | "role"; kind: "api" }
          | { agentId: string; kind: "agent" }
        >;
        requestedMode: "reject" | "followup" | "collect" | "steer";
        startedByUnknown?: boolean;
      } | null
    >;
  };
  runtimeLookups: {
    accountById: FunctionReference<
      "query",
      "internal",
      { accountId: string },
      {
        _creationTime: number;
        _id: Id<"accounts">;
        auditRetentionDays?: number;
        createdAt: number;
        description?: string;
        orgId: string;
        secretHash: string;
        secretHint?: string;
        secretRotatedAt?: number;
        secretRotatedBy?: Id<"users">;
        status: "active" | "disabled";
        storageExternalId?: string;
        updatedAt: number;
        username: string;
      } | null
    >;
    accountBySecretHash: FunctionReference<
      "query",
      "internal",
      { secretHash: string },
      {
        _creationTime: number;
        _id: Id<"accounts">;
        auditRetentionDays?: number;
        createdAt: number;
        description?: string;
        orgId: string;
        secretHash: string;
        secretHint?: string;
        secretRotatedAt?: number;
        secretRotatedBy?: Id<"users">;
        status: "active" | "disabled";
        storageExternalId?: string;
        updatedAt: number;
        username: string;
      } | null
    >;
    accountHookById: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; hookId: string },
      {
        _creationTime: number;
        _id: Id<"accountHooks">;
        accountId: Id<"accounts">;
        bundleStorageKey: string;
        createdAt: number;
        deletedAt?: number;
        description?: string;
        events: Array<
          | "agent.started"
          | "agent.step.finished"
          | "agent.finished"
          | "agent.failed"
          | "agent.approval.required"
          | "tool.call.started"
          | "tool.call.finished"
          | "tool.result"
          | "subagent.task.started"
          | "subagent.task.finished"
          | "channel.message.received"
          | "channel.message.sending"
        >;
        name: string;
        projectId?: Id<"projects">;
        sha256: string;
        stageId?: Id<"stages">;
        status: "active" | "deleted";
        updatedAt: number;
      } | null
    >;
    agentById: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; agentId: string },
      {
        _creationTime: number;
        _id: Id<"agents">;
        accountId: Id<"accounts">;
        createdAt: number;
        description?: string;
        dreaming?: boolean;
        encryptedConfig?: string;
        encryptedSourceConfig?: string;
        encryptionIv?: string;
        encryptionTag?: string;
        name: string;
        requireUserToken?: boolean;
        sourceEncryptionIv?: string;
        sourceEncryptionTag?: string;
        updatedAt: number;
      } | null
    >;
    channelRecordByExternalId: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; externalId: string; platform: string },
      {
        _creationTime: number;
        _id: Id<"channelRecords">;
        accountId: Id<"accounts">;
        config: any;
        createdAt: number;
        createdBy?: Id<"users">;
        deletedAt?: number;
        description?: string;
        externalId: string;
        managedBy?: "cli" | "dashboard" | "api";
        name: string;
        platform: string;
        projectId?: Id<"projects">;
        stageId?: Id<"stages">;
        status: "active" | "deleted";
        updatedAt: number;
        workspaceRef?: string;
      } | null
    >;
    channelRecordById: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; channelRecordId: string },
      {
        _creationTime: number;
        _id: Id<"channelRecords">;
        accountId: Id<"accounts">;
        config: any;
        createdAt: number;
        createdBy?: Id<"users">;
        deletedAt?: number;
        description?: string;
        externalId: string;
        managedBy?: "cli" | "dashboard" | "api";
        name: string;
        platform: string;
        projectId?: Id<"projects">;
        stageId?: Id<"stages">;
        status: "active" | "deleted";
        updatedAt: number;
        workspaceRef?: string;
      } | null
    >;
    deploymentByAgentId: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; agentId: string },
      {
        accountId: Id<"accounts">;
        endpointId: string;
        projectId: Id<"projects">;
        projectSlug: string;
        stageId: Id<"stages">;
        stageSlug: string;
      } | null
    >;
    deploymentByApiKeyHash: FunctionReference<
      "query",
      "internal",
      { apiKeyHash: string },
      {
        account: {
          _creationTime: number;
          _id: Id<"accounts">;
          auditRetentionDays?: number;
          createdAt: number;
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedAt?: number;
          secretRotatedBy?: Id<"users">;
          status: "active" | "disabled";
          storageExternalId?: string;
          updatedAt: number;
          username: string;
        };
        accountId: Id<"accounts">;
        endpointId: string;
        projectId: Id<"projects">;
        projectSlug: string;
        stageId: Id<"stages">;
        stageSlug: string;
        userTokenSecret?: { ciphertext: string; iv: string; tag: string };
      } | null
    >;
    directAccountAndAgent: FunctionReference<
      "query",
      "internal",
      { agentId: string; secretHash: string },
      {
        account: {
          _creationTime: number;
          _id: Id<"accounts">;
          auditRetentionDays?: number;
          createdAt: number;
          description?: string;
          orgId: string;
          secretHash: string;
          secretHint?: string;
          secretRotatedAt?: number;
          secretRotatedBy?: Id<"users">;
          status: "active" | "disabled";
          storageExternalId?: string;
          updatedAt: number;
          username: string;
        };
        agent: {
          _creationTime: number;
          _id: Id<"agents">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          requireUserToken?: boolean;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          updatedAt: number;
        } | null;
        agentDeployment: {
          accountId: Id<"accounts">;
          endpointId: string;
          projectId: Id<"projects">;
          projectSlug: string;
          stageId: Id<"stages">;
          stageSlug: string;
        } | null;
      } | null
    >;
    directDeploymentAndAgent: FunctionReference<
      "query",
      "internal",
      { agentId: string; apiKeyHash: string },
      {
        agent: {
          _creationTime: number;
          _id: Id<"agents">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          dreaming?: boolean;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
          requireUserToken?: boolean;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          updatedAt: number;
        } | null;
        agentDeployment: {
          accountId: Id<"accounts">;
          endpointId: string;
          projectId: Id<"projects">;
          projectSlug: string;
          stageId: Id<"stages">;
          stageSlug: string;
        } | null;
        deployment: {
          account: {
            _creationTime: number;
            _id: Id<"accounts">;
            auditRetentionDays?: number;
            createdAt: number;
            description?: string;
            orgId: string;
            secretHash: string;
            secretHint?: string;
            secretRotatedAt?: number;
            secretRotatedBy?: Id<"users">;
            status: "active" | "disabled";
            storageExternalId?: string;
            updatedAt: number;
            username: string;
          };
          accountId: Id<"accounts">;
          endpointId: string;
          projectId: Id<"projects">;
          projectSlug: string;
          stageId: Id<"stages">;
          stageSlug: string;
          userTokenSecret?: { ciphertext: string; iv: string; tag: string };
        };
      } | null
    >;
    mcpById: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; serverId: string },
      {
        _creationTime: number;
        _id: Id<"mcp">;
        accountId: Id<"accounts">;
        allowedTools?: Array<string>;
        bundleStorageKey?: string;
        command?: Array<string>;
        connection?: {
          clientId: string;
          expiresAt: number;
          resource: string;
          tokenUrl: string;
          updatedAt: number;
        };
        connectionCiphertext?: string;
        connectionIv?: string;
        connectionTag?: string;
        createdAt: number;
        deletedAt?: number;
        description?: string;
        disabled?: boolean;
        explorerTokenId?: Id<"environmentVariables">;
        headers?: Record<string, string>;
        name: string;
        nodeId?: string;
        oauth?: {
          clientId: string;
          clientSecret: string;
          refreshToken: string;
          tokenUrl?: string;
        };
        projectId: Id<"projects">;
        runtime?: "auto" | "lambda";
        sandbox?: string;
        sensitive?: boolean | "hash-only" | Array<string>;
        sha256?: string;
        sourceCode?: string;
        stageId: Id<"stages">;
        status: "active" | "deleted";
        transport: "http" | "hosted" | "machine";
        updatedAt: number;
        url?: string;
        workersCompatible?: boolean;
      } | null
    >;
    policyById: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; policyId: string },
      {
        _creationTime: number;
        _id: Id<"agentPolicies">;
        accountId: Id<"accounts">;
        createdAt: number;
        createdBy?: Id<"users">;
        deletedAt?: number;
        description?: string;
        document: {
          mode?: "enforce" | "audit";
          rules: Array<{
            actions: Array<string>;
            conditions?: Array<{
              attribute: string;
              operator:
                "equals" | "notEquals" | "in" | "notIn" | "prefix" | "contains";
              value:
                | string
                | number
                | boolean
                | Array<string>
                | Array<number>
                | Array<boolean>;
            }>;
            effect: "allow" | "deny";
            id: string;
            resources?: {
              filePaths?: Array<string>;
              mcpIds?: Array<string>;
              resourceIds?: Array<string>;
              skillPaths?: Array<string>;
              subagentIds?: Array<string>;
              toolNames?: Array<string>;
              workspaceIds?: Array<string>;
              workspaceNames?: Array<string>;
            };
          }>;
          version: 1;
        };
        managedBy?: "cli" | "dashboard" | "api";
        name: string;
        projectId?: Id<"projects">;
        stageId?: Id<"stages">;
        status: "active" | "deleted";
        updatedAt: number;
      } | null
    >;
    readinessPing: FunctionReference<
      "query",
      "internal",
      { nonce: number },
      null
    >;
    roleSessionByTokenHash: FunctionReference<
      "query",
      "internal",
      { tokenHash: string },
      {
        accountId: Id<"accounts">;
        policy: {
          mode?: "enforce" | "audit";
          rules: Array<{
            actions: Array<string>;
            conditions?: Array<{
              attribute: string;
              operator:
                "equals" | "notEquals" | "in" | "notIn" | "prefix" | "contains";
              value:
                | string
                | number
                | boolean
                | Array<string>
                | Array<number>
                | Array<boolean>;
            }>;
            effect: "allow" | "deny";
            id: string;
            resources?: {
              filePaths?: Array<string>;
              mcpIds?: Array<string>;
              resourceIds?: Array<string>;
              skillPaths?: Array<string>;
              subagentIds?: Array<string>;
              toolNames?: Array<string>;
              workspaceIds?: Array<string>;
              workspaceNames?: Array<string>;
            };
          }>;
          version: 1;
        };
        projectId?: Id<"projects">;
        roleId: string;
        stageId?: Id<"stages">;
      } | null
    >;
    sandboxConfigById: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; sandboxId: string },
      {
        _creationTime: number;
        _id: Id<"sandboxConfigs">;
        accountId: Id<"accounts">;
        createdAt: number;
        description?: string;
        encryptedConfig?: string;
        encryptedSourceConfig?: string;
        encryptionIv?: string;
        encryptionTag?: string;
        managedBy?: "cli" | "dashboard" | "api";
        name: string;
        projectId?: Id<"projects">;
        runtimeVariables?: Array<{ key: string; value: string }>;
        snapshotId?: string;
        sourceEncryptionIv?: string;
        sourceEncryptionTag?: string;
        stageId?: Id<"stages">;
        updatedAt: number;
      } | null
    >;
    workspaceConfigById: FunctionReference<
      "query",
      "internal",
      { accountId: Id<"accounts">; workspaceId: string },
      {
        _creationTime: number;
        _id: Id<"workspaceConfigs">;
        accountId: Id<"accounts">;
        config: any;
        createdAt: number;
        deletedAt?: number;
        description?: string;
        fence?: number;
        forkedFrom?: Array<Id<"workspaceConfigs">>;
        managedBy?: "cli" | "dashboard" | "api";
        name: string;
        pending?: "creating" | "purging";
        projectId?: Id<"projects">;
        r2AccessKeyEnv?: string;
        r2SecretAccessKeyEnv?: string;
        stageId?: Id<"stages">;
        trashedDisks?: number;
        updatedAt: number;
      } | null
    >;
  };
  sandbox: {
    auditEvents: {
      insert: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          action:
            | "reserve"
            | "suspend"
            | "resume"
            | "terminate"
            | "snapshot"
            | "refresh"
            | "exec"
            | "terminal";
          actorEmail?: string;
          actorId?: string;
          actorName?: string;
          actorSource: "dashboard" | "agent" | "service" | "unknown";
          durationMs?: number;
          errorMessage?: string;
          exitCode?: number;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          result: "ok" | "error";
          sandboxConfigId?: Id<"sandboxConfigs">;
          status?:
            "running" | "suspending" | "suspended" | "terminating" | "error";
          taskId?: string;
          traceId?: string;
          truncated?: boolean;
        },
        null
      >;
    };
    configs: {
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          description?: string;
          encryptedConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name: string;
        },
        Id<"sandboxConfigs">
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"sandboxConfigs">;
          accountId: Id<"accounts">;
          createdAt: number;
          description?: string;
          encryptedConfig?: string;
          encryptedSourceConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          projectId?: Id<"projects">;
          runtimeVariables?: Array<{ key: string; value: string }>;
          snapshotId?: string;
          sourceEncryptionIv?: string;
          sourceEncryptionTag?: string;
          stageId?: Id<"stages">;
          updatedAt: number;
        }>
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"sandboxConfigs">;
            accountId: Id<"accounts">;
            createdAt: number;
            description?: string;
            encryptedConfig?: string;
            encryptedSourceConfig?: string;
            encryptionIv?: string;
            encryptionTag?: string;
            managedBy?: "cli" | "dashboard" | "api";
            name: string;
            projectId?: Id<"projects">;
            runtimeVariables?: Array<{ key: string; value: string }>;
            snapshotId?: string;
            sourceEncryptionIv?: string;
            sourceEncryptionTag?: string;
            stageId?: Id<"stages">;
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; sandboxId: string },
        null
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          description?: string;
          encryptedConfig?: string;
          encryptionIv?: string;
          encryptionTag?: string;
          name?: string;
          sandboxId: string;
        },
        null
      >;
    };
    instances: {
      accrueRecent: FunctionReference<
        "mutation",
        "internal",
        { cursor?: string; now?: number },
        null
      >;
      isControllable: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          reservationKey: string;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        boolean
      >;
      listForAccount: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<{
          _creationTime: number;
          _id: Id<"sandboxInstances">;
          accountId: Id<"accounts">;
          agentId?: string;
          burstBilled?: { gbSeconds: number; vcpuSeconds: number };
          conversationKey?: string;
          createdAt: number;
          createdByTaskId?: string;
          createdByTraceId?: string;
          egress?: "allow-all" | "deny-all" | "restricted";
          ephemeral?: boolean;
          errorMessage?: string;
          externalId: string;
          idleTimeoutSeconds?: number;
          lastUsedAt: number;
          lastUsedTaskId?: string;
          lastUsedTraceId?: string;
          logStream?: string;
          meteredUntil?: number;
          name: string;
          ownCredentials?: boolean;
          permissionMode?: "edit" | "ask" | "bypass";
          projectId?: Id<"projects">;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          sandboxConfigId?: Id<"sandboxConfigs">;
          snapshotId?: string;
          specs: { memoryMb: number; storageGb?: number; vcpu: number };
          specsVerified?: boolean;
          stageId?: Id<"stages">;
          status:
            "running" | "suspending" | "suspended" | "terminating" | "error";
          suspendedAt?: number;
          workspaceId?: string;
          workspaceName?: string;
        }>
      >;
      listForStage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          projectId: Id<"projects">;
          stageId: Id<"stages">;
        },
        Array<{
          _creationTime: number;
          _id: Id<"sandboxInstances">;
          accountId: Id<"accounts">;
          agentId?: string;
          burstBilled?: { gbSeconds: number; vcpuSeconds: number };
          conversationKey?: string;
          createdAt: number;
          createdByTaskId?: string;
          createdByTraceId?: string;
          egress?: "allow-all" | "deny-all" | "restricted";
          ephemeral?: boolean;
          errorMessage?: string;
          externalId: string;
          idleTimeoutSeconds?: number;
          lastUsedAt: number;
          lastUsedTaskId?: string;
          lastUsedTraceId?: string;
          logStream?: string;
          meteredUntil?: number;
          name: string;
          ownCredentials?: boolean;
          permissionMode?: "edit" | "ask" | "bypass";
          projectId?: Id<"projects">;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          sandboxConfigId?: Id<"sandboxConfigs">;
          snapshotId?: string;
          specs: { memoryMb: number; storageGb?: number; vcpu: number };
          specsVerified?: boolean;
          stageId?: Id<"stages">;
          status:
            "running" | "suspending" | "suspended" | "terminating" | "error";
          suspendedAt?: number;
          workspaceId?: string;
          workspaceName?: string;
        }>
      >;
      listRunningKeys: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts"> },
        Array<string>
      >;
      recordBurst: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          externalId: string;
          gbSeconds: number;
          vcpuSeconds: number;
        },
        boolean
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          externalId?: string;
          reservationKey: string;
        },
        null
      >;
      setSpecs: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          externalId: string;
          reservationKey: string;
          specs: { memoryMb: number; storageGb?: number; vcpu: number };
        },
        null
      >;
      setStatus: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          errorMessage?: string;
          observed?: boolean;
          onlyFrom?:
            "running" | "suspending" | "suspended" | "terminating" | "error";
          reservationKey: string;
          status:
            "running" | "suspending" | "suspended" | "terminating" | "error";
        },
        boolean
      >;
      sweepStaleEphemeral: FunctionReference<
        "mutation",
        "internal",
        { now: number },
        null
      >;
      upsert: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          agentId?: string;
          conversationKey?: string;
          createdByTaskId?: string;
          createdByTraceId?: string;
          egress?: "allow-all" | "deny-all" | "restricted";
          ephemeral?: boolean;
          externalId: string;
          idleTimeoutSeconds?: number;
          lastUsedTaskId?: string;
          lastUsedTraceId?: string;
          logStream?: string;
          name: string;
          ownCredentials?: boolean;
          permissionMode?: "edit" | "ask" | "bypass";
          projectId?: Id<"projects">;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          reservationKey: string;
          sandboxConfigId?: Id<"sandboxConfigs">;
          snapshotId?: string;
          specs: { memoryMb: number; storageGb?: number; vcpu: number };
          specsVerified?: boolean;
          stageId?: Id<"stages">;
          workspaceId?: string;
          workspaceName?: string;
        },
        boolean
      >;
    };
    machineMounts: {
      end: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          connectionId: string;
          instance?: string;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        null
      >;
      open: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          connectionId: string;
          instance?: string;
          namespace: string;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        string
      >;
      revoke: FunctionReference<
        "action",
        "internal",
        { attempt?: number; namespaces: Array<string>; sub: string },
        null
      >;
      revokeLater: FunctionReference<
        "mutation",
        "internal",
        { namespace: string; sub: string },
        null
      >;
    };
    machines: {
      connected: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          computer: boolean;
          connectionId: string;
          hostname?: string;
          instance?: string;
          mcp: Array<string>;
          platform?: string;
          sandboxConfigId: Id<"sandboxConfigs">;
          specs?: { memoryMb: number; storageGb?: number; vcpu: number };
        },
        null
      >;
      disconnected: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          connectionId: string;
          instance?: string;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        null
      >;
      seen: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          connectionId: string;
          instance?: string;
          sandboxConfigId: Id<"sandboxConfigs">;
        },
        null
      >;
    };
    snapshots: {
      assertInScope: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          scope:
            "account" | { projectId: Id<"projects">; stageId: Id<"stages"> };
          snapshot?: string;
        },
        null
      >;
      findByImage: FunctionReference<
        "query",
        "internal",
        { accountId?: Id<"accounts">; externalImageId: string },
        null | {
          accountId: Id<"accounts">;
          baseImage: string;
          scope?:
            "account" | { projectId: Id<"projects">; stageId: Id<"stages"> };
          status:
            | "pending"
            | "building"
            | "pulling"
            | "active"
            | "inactive"
            | "error"
            | "build_failed";
        }
      >;
      upsert: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          baseImage: string;
          externalImageId: string;
          name: string;
          provider:
            | "sandbox"
            | "lambda"
            | "e2b"
            | "daytona"
            | "vercel"
            | "cloudflare"
            | "worker"
            | "machine"
            | "custom";
          scope:
            "account" | { projectId: Id<"projects">; stageId: Id<"stages"> };
          status?:
            | "pending"
            | "building"
            | "pulling"
            | "active"
            | "inactive"
            | "error"
            | "build_failed";
        },
        null
      >;
    };
  };
  stageDeploys: {
    record: FunctionReference<
      "mutation",
      "internal",
      {
        authId?: string;
        branch?: string;
        changes: Array<{
          change: "added" | "changed" | "removed";
          fields?: Array<string>;
          kind: string;
          name: string;
        }>;
        commitSha?: string;
        deployKeyId?: Id<"deployKeys">;
        dirty?: boolean;
        error?: string;
        manifestHash?: string;
        origin: "cli" | "apply" | "github";
        stageId: Id<"stages">;
        title?: string;
      },
      number
    >;
  };
  stageSources: {
    latestHash: FunctionReference<
      "query",
      "internal",
      { stageId: Id<"stages"> },
      string | null
    >;
    recordSync: FunctionReference<
      "mutation",
      "internal",
      {
        manifestHash: string;
        source?: {
          bytes: number;
          commitSha?: string;
          fileCount: number;
          hash: string;
          origin: "cli" | "apply" | "github";
          storageId?: Id<"_storage">;
        };
        stageId: Id<"stages">;
        uploaded: boolean;
      },
      number | null
    >;
    setVerification: FunctionReference<
      "mutation",
      "internal",
      {
        commitSha?: string;
        revision: number;
        stageId: Id<"stages">;
        verification: {
          error?: string;
          phase: "verifying" | "deployed" | "failed";
          runUrl?: string;
        };
      },
      null
    >;
    syncedSince: FunctionReference<
      "query",
      "internal",
      { since: number; stageId: Id<"stages"> },
      string | null
    >;
    verifyRun: FunctionReference<
      "mutation",
      "internal",
      {
        branch: string;
        conclusion?: string;
        repoId: number;
        sha: string;
        startedAt: number;
        url: string;
      },
      null
    >;
  };
  stripe: {
    applySubscriptionInternal: FunctionReference<
      "mutation",
      "internal",
      {
        subscription: {
          cancelAt?: number;
          cancelAtPeriodEnd: boolean;
          currentPeriodEnd: number;
          metadata: Record<string, string>;
          priceId: string;
          quantity: number;
          status: string;
          stripeCustomerId: string;
          stripeSubscriptionId: string;
        };
        ticket: number;
      },
      null
    >;
    cancelUserSubscriptionsInternal: FunctionReference<
      "action",
      "internal",
      { authId: string },
      null
    >;
    claimSubscriptionSyncInternal: FunctionReference<
      "mutation",
      "internal",
      { stripeSubscriptionId: string },
      number
    >;
    ownerBillingInternal: FunctionReference<
      "query",
      "internal",
      { authId: string },
      {
        developers: number;
        subscription: null | { status: string; stripeSubscriptionId: string };
      }
    >;
    syncSeatsInternal: FunctionReference<
      "action",
      "internal",
      { authId: string },
      null
    >;
  };
  usage: {
    pruneExpiredAgentRunHours: FunctionReference<
      "mutation",
      "internal",
      {},
      number
    >;
    pruneExpiredTaskUsage: FunctionReference<
      "mutation",
      "internal",
      {},
      number
    >;
    recordTaskUsageBatch: FunctionReference<
      "mutation",
      "internal",
      {
        accountId: Id<"accounts">;
        items: Array<{
          agentId: string;
          cacheWriteTokens: number;
          cachedInputTokens: number;
          conversationKey: string;
          durationMs: number;
          endpointId: string;
          finishedAt: number;
          inputPreview?: string;
          inputTokens: number;
          modelId: string;
          modelProvider: string;
          outputTokens: number;
          principalChain?: Array<
            | { channel?: string; id: string; kind: "user"; name?: string }
            | {
                keyKind: "account" | "deployment" | "cron" | "role";
                kind: "api";
              }
            | { agentId: string; kind: "agent" }
          >;
          reasoningTokens: number;
          runtimeKind: string;
          runtimeMemoryMb: number;
          runtimeWallMs: number;
          sandboxUsage: Array<{
            cpuUsec: number;
            role: "agent" | "tool";
            toolName?: string;
            type: string;
          }>;
          status: "completed" | "failed";
          stepCount: number;
          taskId: string;
          toolCallCount: number;
          totalTokens: number;
          waiting?: boolean;
        }>;
      },
      null
    >;
  };
  user: {
    cancelAccountDeletion: FunctionReference<
      "mutation",
      "internal",
      { authId: string },
      null
    >;
  };
  workspace: {
    configs: {
      beginRestore: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
        { before: number; disks?: number; fence: number }
      >;
      bucketCredentials: FunctionReference<
        "mutation",
        "internal",
        { accountId: string; prefix: string; workspaceId: string },
        | {
            accessKeyId: string;
            expiration?: string;
            secretAccessKey: string;
            sessionToken?: string;
          }
        | { serviceAccountKey: string }
        | { accountKey: string }
        | { clientId: string; clientSecret: string; tenantId: string }
      >;
      claimDelete: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          disks: number;
          fence?: number;
          workspaceId: Id<"workspaceConfigs">;
        },
        boolean
      >;
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          config: any;
          description?: string;
          forkedFrom?: Array<Id<"workspaceConfigs">>;
          name: string;
          projectId?: Id<"projects">;
          stageId?: Id<"stages">;
        },
        Id<"workspaceConfigs">
      >;
      expireTrashed: FunctionReference<
        "mutation",
        "internal",
        { fence: number; workspaceId: Id<"workspaceConfigs"> },
        null
      >;
      finishPurge: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          fence: number;
          workspaceId: Id<"workspaceConfigs">;
        },
        null
      >;
      getById: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; deleted?: boolean; workspaceId: string },
        {
          _creationTime: number;
          _id: Id<"workspaceConfigs">;
          accountId: Id<"accounts">;
          config: any;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          fence?: number;
          forkedFrom?: Array<Id<"workspaceConfigs">>;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          pending?: "creating" | "purging";
          projectId?: Id<"projects">;
          r2AccessKeyEnv?: string;
          r2SecretAccessKeyEnv?: string;
          stageId?: Id<"stages">;
          trashedDisks?: number;
          updatedAt: number;
        } | null
      >;
      getToDelete: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; purge: boolean; workspaceId: string },
        {
          _creationTime: number;
          _id: Id<"workspaceConfigs">;
          accountId: Id<"accounts">;
          config: any;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          fence?: number;
          forkedFrom?: Array<Id<"workspaceConfigs">>;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          pending?: "creating" | "purging";
          projectId?: Id<"projects">;
          r2AccessKeyEnv?: string;
          r2SecretAccessKeyEnv?: string;
          stageId?: Id<"stages">;
          trashedDisks?: number;
          updatedAt: number;
        } | null
      >;
      giveUp: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          fence: number;
          workspaceId: Id<"workspaceConfigs">;
        },
        null
      >;
      list: FunctionReference<
        "query",
        "internal",
        { accountId: Id<"accounts">; deleted?: boolean },
        Array<{
          _creationTime: number;
          _id: Id<"workspaceConfigs">;
          accountId: Id<"accounts">;
          config: any;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          fence?: number;
          forkedFrom?: Array<Id<"workspaceConfigs">>;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          pending?: "creating" | "purging";
          projectId?: Id<"projects">;
          r2AccessKeyEnv?: string;
          r2SecretAccessKeyEnv?: string;
          stageId?: Id<"stages">;
          trashedDisks?: number;
          updatedAt: number;
        }>
      >;
      listIdsPage: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            accountId: Id<"accounts">;
            managed: boolean;
            trashed: boolean;
            workspaceId: Id<"workspaceConfigs">;
          }>;
        }
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          deleted?: boolean;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: Id<"workspaceConfigs">;
            accountId: Id<"accounts">;
            config: any;
            createdAt: number;
            deletedAt?: number;
            description?: string;
            fence?: number;
            forkedFrom?: Array<Id<"workspaceConfigs">>;
            managedBy?: "cli" | "dashboard" | "api";
            name: string;
            pending?: "creating" | "purging";
            projectId?: Id<"projects">;
            r2AccessKeyEnv?: string;
            r2SecretAccessKeyEnv?: string;
            stageId?: Id<"stages">;
            trashedDisks?: number;
            updatedAt: number;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        }
      >;
      listStorageRuleViolations: FunctionReference<
        "query",
        "internal",
        {
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
        },
        {
          continueCursor: string;
          isDone: boolean;
          violations: Array<{
            accountId: Id<"accounts">;
            bucket?: string;
            name: string;
            reason: string;
            workspaceId: Id<"workspaceConfigs">;
          }>;
        }
      >;
      publish: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          fence: number;
          workspaceId: Id<"workspaceConfigs">;
        },
        {
          _creationTime: number;
          _id: Id<"workspaceConfigs">;
          accountId: Id<"accounts">;
          config: any;
          createdAt: number;
          deletedAt?: number;
          description?: string;
          fence?: number;
          forkedFrom?: Array<Id<"workspaceConfigs">>;
          managedBy?: "cli" | "dashboard" | "api";
          name: string;
          pending?: "creating" | "purging";
          projectId?: Id<"projects">;
          r2AccessKeyEnv?: string;
          r2SecretAccessKeyEnv?: string;
          stageId?: Id<"stages">;
          trashedDisks?: number;
          updatedAt: number;
        }
      >;
      purge: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
        number
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; workspaceId: string },
        null
      >;
      trash: FunctionReference<
        "mutation",
        "internal",
        { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
        number
      >;
      update: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          config?: any;
          description?: string;
          name?: string;
          workspaceId: string;
        },
        null
      >;
    };
    files: {
      createDownloadToken: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          expiresAt: number;
          filename: string;
          kind?: "inline" | "upload";
          now: number;
          path: string;
          tokenHash: string;
          workspaceId: Id<"workspaceConfigs">;
        },
        null
      >;
      resolveByHash: FunctionReference<
        "query",
        "internal",
        { now: number; tokenHash: string },
        {
          accountId: Id<"accounts">;
          expiresAt: number;
          filename: string;
          kind?: "inline" | "upload";
          path: string;
          workspaceId: Id<"workspaceConfigs">;
        } | null
      >;
      resolveRuntimeWorkspaceInternal: FunctionReference<
        "query",
        "internal",
        {
          authId: string;
          projectId: Id<"projects">;
          requiredRole?: "owner" | "admin" | "member";
          workspaceId: string;
        },
        {
          accountId: Id<"accounts">;
          stageId?: Id<"stages">;
          storage: {
            account?: string;
            auth?:
              | { type: "managed" }
              | { type: "anonymous" }
              | {
                  accessKeyId: string;
                  secretAccessKey: string;
                  type: "r2" | "keys";
                }
              | { serviceAccountKey: string; type: "gcs" }
              | { accountKey: string; type: "azure" }
              | {
                  clientId: string;
                  clientSecret: string;
                  tenantId: string;
                  type: "azure";
                }
              | { roleArn: string; type: "assumeRole" };
            bucket?: string;
            endpoint?: string;
            prefix?: string;
            provider: "s3" | "gcs" | "azure";
            region?: string;
            saves?: "safe" | "fast";
          };
          workspaceId: Id<"workspaceConfigs">;
        } | null
      >;
    };
    legacyImport: {
      deleteSource: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
        Array<{ deleted: number; disk: string }>
      >;
      refreshKeys: FunctionReference<
        "action",
        "internal",
        {},
        { done: number; failed: Array<{ name: string; reason: string }> }
      >;
      start: FunctionReference<
        "action",
        "internal",
        {
          accountId?: Id<"accounts">;
          cursor?: string;
          workspaceId?: Id<"workspaceConfigs">;
        },
        { done: number; failed: Array<{ name: string; reason: string }> }
      >;
      status: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
        {
          disks: Array<{
            disk: string;
            folder: string | null;
            import: null | {
              bytes: number;
              bytesDone: number;
              errorCount: number;
              errors: Array<{ key: string; reason: string }>;
              files: number;
              filesDone: number;
              leftOut: Array<{ key: string; reason: string }>;
              leftOutCount: number;
              sourceDeleted?: number;
              state: "listing" | "copying" | "complete";
              verifiedAt?: string;
            };
          }>;
          unnamed: number;
          unowned: Array<string>;
          waiting: Array<string>;
        }
      >;
      verify: FunctionReference<
        "action",
        "internal",
        { accountId: Id<"accounts">; workspaceId: Id<"workspaceConfigs"> },
        Array<{
          bytes: number;
          disk: string;
          files: number;
          left_out?: Array<{ key: string; reason: string }>;
          left_out_count?: number;
          matched: number;
          mismatched: Array<{ key: string; reason: string }>;
          mismatched_count: number;
          verified: boolean;
        }>
      >;
    };
    mountTokens: {
      create: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          actor: { id?: string; kind: "apiAccountSecret" | "role" };
          expiresAt: number;
          name: string;
          now: number;
          readOnly: boolean;
          sub: string;
          workspaceId: Id<"workspaceConfigs">;
        },
        {
          createdAt: number;
          expiresAt: number;
          name: string;
          readOnly: boolean;
          revokedAt?: number;
          status: "active" | "expired" | "revoked";
          tokenId: Id<"workspaceMountTokens">;
        }
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          now: number;
          workspaceId: Id<"workspaceConfigs">;
        },
        Array<{
          createdAt: number;
          expiresAt: number;
          name: string;
          readOnly: boolean;
          revokedAt?: number;
          status: "active" | "expired" | "revoked";
          tokenId: Id<"workspaceMountTokens">;
        }>
      >;
      revoke: FunctionReference<
        "mutation",
        "internal",
        {
          accountId: Id<"accounts">;
          actor: { id?: string; kind: "apiAccountSecret" | "role" };
          now: number;
          tokenId: string;
          workspaceId: Id<"workspaceConfigs">;
        },
        null | {
          createdAt: number;
          expiresAt: number;
          name: string;
          readOnly: boolean;
          revokedAt?: number;
          status: "active" | "expired" | "revoked";
          tokenId: Id<"workspaceMountTokens">;
        }
      >;
      session: FunctionReference<
        "query",
        "internal",
        {
          accountId: Id<"accounts">;
          tokenId: string;
          workspaceId: Id<"workspaceConfigs">;
        },
        null | string
      >;
    };
  };
};

export declare const components: {
  workOSAuthKit: import("@convex-dev/workos-authkit/_generated/component.js").ComponentApi<"workOSAuthKit">;
  stripe: import("@convex-dev/stripe/_generated/component.js").ComponentApi<"stripe">;
  crons: import("@convex-dev/crons/_generated/component.js").ComponentApi<"crons">;
};
