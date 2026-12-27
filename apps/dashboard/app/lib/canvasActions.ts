import type { OrgRoleState } from "@/app/hooks/useOrgRole";

const CANVAS_ACTION_EVENT = "broods:canvas-action";

/** `checkWrite` changes nothing: it answers whether the canvas takes a change now. */
export type CanvasAction =
  | { kind: "checkWrite" }
  | { kind: "connect"; source: string; target: string }
  | { agent?: string; kind: "addMcp"; name: string; url: string }
  | {
      agent: string;
      kind: "addNode";
      nodeType: "sandbox" | "workspace";
    };

interface CanvasActionDetail {
  action: CanvasAction;
  done: (error?: string) => void;
  received: boolean;
}

/** Why the canvas takes no change now, or null when it does. `role` is null while it loads. */
export function canvasRefusal(
  role: OrgRoleState["role"],
  pastShown: boolean,
): string | null {
  if (role === null) return "Your role is still loading. Try again.";
  if (role === "member") return "Members read the canvas but cannot change it.";
  if (pastShown) return "A past deploy is read only. Press Back to live first.";

  return null;
}

// The dock asks the mounted canvas to edit its graph; it rejects with the canvas's reason.
export function requestCanvasAction(action: CanvasAction): Promise<void> {
  return new Promise((resolve, reject) => {
    const detail: CanvasActionDetail = {
      action: action,
      done: (error?: string): void => {
        if (error) reject(new Error(error));
        else resolve();
      },
      received: false,
    };
    // Dispatch runs listeners synchronously, so no answer here means no canvas is mounted.
    window.dispatchEvent(
      new CustomEvent(CANVAS_ACTION_EVENT, { detail: detail }),
    );
    if (!detail.received)
      reject(new Error("Open the Architecture canvas first."));
  });
}

export function onCanvasAction(
  handle: (action: CanvasAction) => Promise<string | undefined>,
): () => void {
  const answer = async (detail: CanvasActionDetail): Promise<void> => {
    let refusal: string | undefined;
    try {
      refusal = await handle(detail.action);
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    detail.done(refusal);
  };
  const listener = (event: Event): void => {
    const detail = (event as CustomEvent<CanvasActionDetail>).detail;
    detail.received = true;
    void answer(detail);
  };
  window.addEventListener(CANVAS_ACTION_EVENT, listener);

  return () => window.removeEventListener(CANVAS_ACTION_EVENT, listener);
}
