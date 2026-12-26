import type { SandboxExecAnswer } from "../../core/src/shared/domain/sandbox-config.ts";
import type { FileSystemDisk } from "../../../packages/convex/model/file-system.ts";

export interface WorkerExecRequest {
  script: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  outputLimitBytes: number;
  enableInternet: boolean;
  persist: boolean;
  workspace?: WorkerWorkspace;
}

/** A workspace's file system disk, mounted at `path` for this one command. */
export interface WorkerWorkspace {
  path: string;
  /** Where the file server's API answers for this disk: core's token-checked pass-through. */
  url: string;
  disk: string;
  /** Short-lived and good for this one disk only; it never reaches the isolate. */
  token: string;
}

/** What the isolate may do to the workspace disk; the host makes the calls. */
export type WorkspaceFiles = Pick<
  FileSystemDisk,
  | "append"
  | "chmod"
  | "entries"
  | "read"
  | "readVersioned"
  | "remove"
  | "rename"
  | "unlink"
  | "write"
>;

export interface RuntimeExecResult {
  result: Omit<SandboxExecAnswer, "duration_ms">;
  /** The disk after the command as R2 stores it; null when it is empty. */
  state: Uint8Array | null | "unchanged";
}
