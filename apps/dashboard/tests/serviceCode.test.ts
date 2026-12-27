import { expect, test } from "bun:test";
import { serviceCode, servicePrompt } from "@/app/lib/serviceCode";

test("a server's code names the token variable and never holds a value", () => {
  const code = serviceCode({
    kind: "mcp",
    name: "web-search",
    url: "https://mcp.example.com/mcp",
    hasToken: true,
  });
  expect(code).toContain("export const mcp_web_search = defineMcp({");
  expect(code).toContain('name: "web-search",');
  expect(code).toContain(
    'headers: { Authorization: "Bearer ${WEB_SEARCH_TOKEN}" },',
  );
  expect(code).toContain("mcp: { [mcp_web_search.name]: { enabled: true } },");
});

test("the prompt names the agent and the code it asks for", () => {
  const prompt = servicePrompt(
    { kind: "sandbox", name: "box", provider: "lambda" },
    "support",
  );
  expect(prompt).toContain('the agent "support"');
  expect(prompt).toContain('provider: "lambda",');
  expect(prompt).toContain("sandboxes: [sandbox_box],");
});

test("service names cannot shadow imports or become reserved words", () => {
  const compiler = new Bun.Transpiler({ loader: "ts" });
  for (const name of ["class", "new", "define-mcp"]) {
    const code = serviceCode({
      kind: "mcp",
      name: name,
      url: "https://mcp.example.com/mcp",
      hasToken: false,
    });
    expect(() => compiler.transformSync(code)).not.toThrow();
  }
});
