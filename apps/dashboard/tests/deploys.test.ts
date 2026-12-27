import { expect, test } from "bun:test";
import {
  deployNews,
  deploysOf,
  deployTitle,
  lastDeployOf,
  type StageDeploy,
} from "../app/lib/deploys";

const deploy = (
  number: number,
  status: StageDeploy["status"],
  changes: StageDeploy["changes"],
  title?: string,
): StageDeploy => ({
  id: `d${number}` as StageDeploy["id"],
  number: number,
  status: status,
  origin: "cli",
  by: "Ann",
  ...(title ? { title: title } : {}),
  changes: changes,
  createdAt: number,
});

const SUPPORT = { kind: "agent", name: "support" };
const DEPLOYS = [
  deploy(3, "failed", [{ change: "changed", ...SUPPORT }]),
  deploy(2, "live", [{ change: "added", kind: "sandbox", name: "browser" }]),
  deploy(1, "replaced", [{ change: "added", ...SUPPORT }], "First"),
];

test("a card's deploy is the newest one that worked and changed it", () => {
  expect(lastDeployOf(DEPLOYS, SUPPORT)?.number).toBe(1);
  expect(deploysOf(DEPLOYS, SUPPORT).map((entry) => entry.number)).toEqual([
    3, 1,
  ]);
  expect(deploysOf(DEPLOYS, null)).toHaveLength(3);
});

test("a deploy without a commit is titled by what it changed", () => {
  expect(deployTitle(DEPLOYS[2]!)).toBe("First");
  expect(deployTitle(DEPLOYS[1]!)).toBe("1 added");
  expect(deployTitle(deploy(4, "live", []))).toBe("No changes");
});

test("the dot shows only for a deploy this browser has not seen", () => {
  expect(deployNews(DEPLOYS, 2)).toBe("failed");
  expect(deployNews(DEPLOYS.slice(1), 1)).toBe("new");
  expect(deployNews(DEPLOYS, 3)).toBeNull();
  expect(deployNews([], 0)).toBeNull();
});
