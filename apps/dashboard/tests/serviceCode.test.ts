import { expect, test } from "bun:test";
import { serviceCode, serviceName, servicePrompt } from "@/app/lib/serviceCode";

test("a server's code names the token variable and never holds a value", () => {
  const code = serviceCode({
    kind: "mcp",
    name: "web-search",
    url: "https://mcp.example.com/mcp",
    hasToken: true,
  });
  expect(code).toContain("export const webSearch = defineMcp({");
  expect(code).toContain('name: "web-search",');
  expect(code).toContain(
    'headers: { Authorization: "Bearer ${WEB_SEARCH_TOKEN}" },',
  );
  expect(code).toContain("mcp: { [webSearch.name]: { enabled: true } },");
});

test("the prompt names the agent and the code it asks for", () => {
  const prompt = servicePrompt(
    { kind: "sandbox", name: "box", provider: "lambda" },
    "support",
  );
  expect(prompt).toContain('the agent "support"');
  expect(prompt).toContain('provider: "lambda",');
  expect(prompt).toContain("sandboxes: [box],");
});

test("a typed label becomes a name a deploy accepts", () => {
  expect(serviceName("  My Sandbox 2 ")).toBe("my-sandbox-2");
  expect(serviceName("9 lives")).toBe("lives");
});
