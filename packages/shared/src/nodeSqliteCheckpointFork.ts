// Fork-only SQLite WAL checkpoint policy (SHOP-1605): collect ~64 MiB in the WAL before
// background PASSIVE checkpoints instead of upstream's 16 MiB, reducing repeated main-DB
// page rewrites and fsync frequency while keeping WAL bounded to WAL_SIZE_LIMIT_BYTES (128 MiB).
export const FORK_CHECKPOINT_FRAMES = 16_000;
export const FORK_CHECKPOINT_MAX_AGE_MS = 120_000;
export const FORK_WRITER_BACKSTOP_FRAMES = 32_000;
