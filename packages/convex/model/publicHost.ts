// Node runtime only: call it from "use node" actions.

import type { LookupFunction } from "node:net";
import { isPrivateHostname } from "./agentRules";

/** A node `lookup` for account-set hosts, so a connection only opens to a checked address. */
export const publicHostLookup: LookupFunction = (
  hostname,
  options,
  callback,
): void => {
  // Not an import: Convex's bundler rejects node builtins outside "use node" entry files.
  process
    .getBuiltinModule("node:dns")
    .lookup(hostname, { all: true }, (error, addresses): void => {
      const [first] = addresses ?? [];
      if (error || !first) {
        callback(error ?? new Error(`${hostname} did not resolve`), []);
      } else if (addresses.some((entry) => isPrivateHostname(entry.address))) {
        callback(new Error(`${hostname} resolves to a private address`), []);
      } else if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    });
};
