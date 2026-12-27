import { expect, test } from "bun:test";
import { isLoginCode, loginCode } from "../app/lib/loginCode";

// The same pair is pinned in packages/broods/tests/cli-args.test.ts.
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

test("the page works out the code the CLI prints for a link", (): void => {
  expect(loginCode(CHALLENGE)).toBe("SFFQ-PVXM");
});

test("only the terminal's code passes, however it is typed", (): void => {
  expect(isLoginCode("SFFQ-PVXM", CHALLENGE)).toBe(true);
  expect(isLoginCode(" sffqpvxm ", CHALLENGE)).toBe(true);
  expect(isLoginCode("SFFQ-PVXN", CHALLENGE)).toBe(false);
  expect(isLoginCode("", CHALLENGE)).toBe(false);
});
