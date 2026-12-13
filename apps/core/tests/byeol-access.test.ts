import { afterAll, describe, expect, it } from "bun:test";
import { byeolDisk } from "@broods/convex/model/byeol";
import { startFakeByeol } from "./helpers/byeol.ts";

const byeol = startFakeByeol();

afterAll(() => {
  byeol.stop();
});

describe("Byeol disk access rules", () => {
  it("sets a disk immutable and back, and answers false for a disk not made", async () => {
    byeol.disks.set("fs-access", new Map());
    const disk = await byeolDisk("fs-access");

    expect(await disk.setImmutable(true)).toBe(true);
    expect(byeol.access.get("fs-access")?.immutable).toBe(true);
    expect(await disk.setImmutable(false)).toBe(true);
    expect(byeol.access.get("fs-access")?.immutable).toBe(false);
    expect(await (await byeolDisk("fs-missing")).setImmutable(true)).toBe(
      false,
    );
  });

  it("sets the disk's outside-mount address list", async () => {
    byeol.disks.set("fs-fenced", new Map());

    await (await byeolDisk("fs-fenced")).setAllowedIps(["203.0.113.0/24"]);

    expect(byeol.access.get("fs-fenced")?.allowedIps).toEqual([
      "203.0.113.0/24",
    ]);
  });
});
