/// <reference types="vite/client" />

import { expect, test } from "vitest";
import guide from "../../../apps/docs/docs/internals/storage.md?raw";
import schema from "../schema";

// What the version before the file system knows of each table that "Going back" rewrites: its
// schema refuses a row with any other field. Goes when nobody can go back to it any more.
const FIELDS_BEFORE = {
  workspaceConfigs:
    "accountId projectId stageId name description config r2AccessKeyEnv r2SecretAccessKeyEnv managedBy createdAt updatedAt",
  sandboxReservations:
    "accountId provider reservationKey externalId expiresAt ttlSeconds",
  workspaceDownloadTokens:
    "accountId workspaceId path filename tokenHash expiresAt createdAt",
  runtimeAsyncToolResults:
    "accountId resultId parentEventId conversationKey toolName toolCallId input status response error delivery principalChain completionTokenHash handback sandbox createdAt updatedAt expiresAt",
  dreamFiles:
    "accountId dreamId workspaceId namespace file before after beforeLine",
} as const;

test.each(Object.entries(FIELDS_BEFORE))(
  "going back rewrites %s without the fields the old version refuses",
  (table, before) => {
    const filter =
      new RegExp(`rewrite ${table} '([^']*)'`).exec(guide)?.[1] ?? "";
    // A field is taken out of the row, or a row that has it is left out.
    const handled = [
      ...(/del\(([^)]*)\)/.exec(filter)?.[1]?.split(",") ?? []),
      ...[...filter.matchAll(/select\((\.\w+) == null\)/g)].map(
        ([, field]) => field ?? "",
      ),
    ].map((field) => field.trim().slice(1));
    const known = new Set([...before.split(" "), ...handled]);
    const { validator } = schema.tables[table as keyof typeof FIELDS_BEFORE];
    // `empty` leaves no row.
    const refused = Object.keys(validator.fields).filter(
      (field) => filter !== "empty" && !known.has(field),
    );

    expect(
      refused,
      `add these to the filter for ${table} under "Going back" in storage.md`,
    ).toEqual([]);
  },
);
