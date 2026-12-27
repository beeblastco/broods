import { clientErrorData } from "@broods/convex/model/clientError";

// Convex wraps a function's plain Error in its own prefix and the server's stack.
const CONVEX_THROWN =
  /Uncaught \w*Error: ([\s\S]+?)(?=\n\s*at |\n\s*Called by client|$)/;

export function toErrorMessage(error: unknown): string {
  const clientError = clientErrorData(error);
  if (clientError) return clientError.message;

  const message = error instanceof Error ? error.message : String(error);

  return CONVEX_THROWN.exec(message)?.[1]?.trim() ?? message;
}
