import { expect, test } from "bun:test";

import {
  normalizeCreateAgentInput,
  normalizeUpdateAgentInput,
} from "../../../../packages/convex/model/agentRules";
import {
  normalizeCreateSandboxConfigInput,
  normalizeSandboxConfig,
  normalizeUpdateSandboxConfigInput,
} from "../../../../packages/convex/model/sandboxRules";

const RESOURCES = {
  "agent create": normalizeCreateAgentInput,
  "agent update": (input: unknown): { name?: string } =>
    normalizeUpdateAgentInput({}, input),
  "sandbox create": normalizeCreateSandboxConfigInput,
  "sandbox update": (input: unknown): { name?: string } =>
    normalizeUpdateSandboxConfigInput(normalizeSandboxConfig({}), input),
};

test.each(Object.entries(RESOURCES))(
  "%s trims a name and refuses a control character in it",
  (_resource, normalize): void => {
    const named = (name: string): unknown =>
      normalize({ name: name, config: {} });

    expect(named(" plain\n")).toMatchObject({ name: "plain" });
    for (const name of ["two\nlines", "a\u0000b", "a\u007fb", "a\u0085b"])
      expect((): unknown => named(name)).toThrow(
        "name must not contain control characters",
      );
  },
);
