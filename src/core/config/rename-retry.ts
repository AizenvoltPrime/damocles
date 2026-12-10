// A rename for an atomic replace that a reader or an indexer on Windows may hold open; Node built-ins only, so a bundle without
// the config stack can import it.
import { promises as fs } from 'node:fs';

const RENAME_RETRY_BUDGET_MS = 10_000;
const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface RetryOptions {
  readonly budgetMs: number;
  // runs ahead of every attempt, so a precondition that a wait can break is checked again; its throw ends the retries
  readonly before?: () => Promise<void>;
}

/** attempt, tried again with growing waits while retryable holds for its error, until budgetMs passed; the last error is thrown. */
export async function withRetry<T>(attempt: () => Promise<T>, retryable: (err: NodeJS.ErrnoException) => boolean, options: RetryOptions): Promise<T> {
  const deadline = Date.now() + options.budgetMs;
  let delay = 10;
  for (;;) {
    await options.before?.();
    try {
      return await attempt();
    } catch (err) {
      if (!retryable(err as NodeJS.ErrnoException) || Date.now() >= deadline) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay + 10, 100);
    }
  }
}

/**
 * A rename retried for a bounded time while Windows refuses it because another process (an editor, an indexer, antivirus) has the
 * target open. before runs ahead of every attempt, so a precondition that a wait can break is checked again; its throw ends the retries.
 */
export function renameWithRetry(from: string, to: string, before?: () => Promise<void>): Promise<void> {
  const retryable = (err: NodeJS.ErrnoException): boolean => process.platform === 'win32' && err.code !== undefined && RETRYABLE_RENAME_CODES.has(err.code);
  return withRetry(() => fs.rename(from, to), retryable, { budgetMs: RENAME_RETRY_BUDGET_MS, ...(before ? { before } : {}) });
}
