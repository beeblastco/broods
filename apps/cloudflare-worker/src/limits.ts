export const MAX_OUTPUT_BYTES = 1024 * 1024;
// Also the most CPU one command may burn; Convex's WORKER_MAX_TIMEOUT_SECONDS must match.
export const MAX_TIMEOUT_MS = 60 * 1000;
// The in-memory disk and the largest workspace file read: fits 128 MB and a 32 MiB RPC message.
export const MAX_FS_BYTES = 24 * 1024 * 1024;
// One compressed R2 object, under the 32 MiB an RPC message may carry.
export const MAX_STATE_BYTES = 16 * 1024 * 1024;
