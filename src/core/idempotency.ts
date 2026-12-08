import type { Ctx } from "../context";
import { nowIso } from "../lib/util";

/**
 * Retry-safe writes. The first successful response for (actor, key) is stored; a repeat returns it
 * with `replayed: true` instead of running again. Failures are not stored, so a retry after an
 * error really retries. Keys are pruned after 7 days by the scheduled job.
 */
export async function withIdempotency<T>(ctx: Ctx, key: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!key) return run();
  const prior = await ctx.db
    .prepare(`SELECT response FROM idempotency_keys WHERE actor_id = ? AND key = ?`)
    .bind(ctx.actor.id, key)
    .first<{ response: string }>();
  if (prior) {
    const r = JSON.parse(prior.response);
    return (r && typeof r === "object" && !Array.isArray(r) ? { ...r, replayed: true } : r) as T;
  }
  const result = await run();
  await ctx.db
    .prepare(`INSERT OR IGNORE INTO idempotency_keys (actor_id, key, response, created_at) VALUES (?, ?, ?, ?)`)
    .bind(ctx.actor.id, key, JSON.stringify(result ?? null), nowIso())
    .run();
  return result;
}
