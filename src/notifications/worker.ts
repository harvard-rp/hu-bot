import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../logger.js';
import type { DeliveryResult, NotificationTransport } from './discord.js';
import type { Completion, NotificationStore } from './store.js';

const leaseMs = 120_000;
const requestMs = 10_000;
const finishReserveMs = 15_000;
const sendIntervalMs = 1_000;
const emptyIntervalMs = 5_000;
const transientIntervalMs = 10_000;
const maxSqlRetrySeconds = 86_400;

async function waitUntil(deadline: number, signal: AbortSignal) {
  for (
    let left = deadline - performance.now();
    left > 0;
    left = deadline - performance.now()
  ) {
    signal.throwIfAborted();
    await sleep(Math.min(left, 60_000), undefined, { signal });
  }
}

function completionFor(result: DeliveryResult): Completion {
  if (result.outcome === 'rate_limited') {
    return {
      outcome: 'rate_limited',
      retryAfterSeconds: Math.min(maxSqlRetrySeconds, result.retryAfterSeconds),
    };
  }
  return { outcome: result.outcome === 'blocked' ? 'retry' : result.outcome };
}

export async function runNotificationWorker(
  store: NotificationStore,
  send: NotificationTransport,
  logger: Logger,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;

  const counters = {
    claimed: 0,
    sent: 0,
    retry: 0,
    rate_limited: 0,
    permanent: 0,
    stale: 0,
    deferred: 0,
    database_errors: 0,
    blocked: 0,
  };
  const summary = () => logger.log('info', 'notifications.summary', counters);
  const timer = setInterval(summary, 60_000);
  timer.unref();
  logger.log('info', 'notifications.started');
  let nextPollAt = performance.now();

  try {
    while (!signal.aborted) {
      await waitUntil(nextPollAt, signal);
      if (signal.aborted) break;

      const claimStarted = performance.now();
      let lease;
      try {
        lease = await store.claim();
      } catch {
        counters.database_errors++;
        logger.log('warn', 'notifications.claim_failed');
        nextPollAt = performance.now() + transientIntervalMs;
        continue;
      }
      if (!lease) {
        nextPollAt = performance.now() + emptyIntervalMs;
        continue;
      }

      counters.claimed++;
      const remainingMs = Math.min(
        lease.expiresAt.getTime() - Date.now(),
        leaseMs - (performance.now() - claimStarted),
      );
      if (
        signal.aborted ||
        !Number.isFinite(remainingMs) ||
        remainingMs <= requestMs + finishReserveMs
      ) {
        counters.deferred++;
        nextPollAt = performance.now() + sendIntervalMs;
        continue;
      }

      // Once sending starts, let the bounded request and its acknowledgment drain on shutdown.
      const result = await send(
        lease.discordId,
        lease.deliveryId,
        AbortSignal.timeout(requestMs),
        lease.event,
      );
      const completion = completionFor(result);
      const ratePause =
        result.outcome === 'rate_limited' ? result.retryAfterSeconds : 0;
      const interval =
        completion.outcome === 'retry' ? transientIntervalMs : sendIntervalMs;
      nextPollAt =
        performance.now() +
        Math.max(interval, ratePause * 1000, (result.pauseSeconds ?? 0) * 1000);
      if (result.outcome === 'rate_limited') {
        logger.log('warn', 'notifications.rate_limited', {
          global: result.global === true,
          pause_seconds: ratePause,
        });
      }

      try {
        if (await store.finish(lease, completion)) {
          counters[completion.outcome]++;
        } else {
          counters.stale++;
          logger.log('warn', 'notifications.lease_stale');
        }
      } catch {
        counters.database_errors++;
        logger.log('warn', 'notifications.finish_failed');
        nextPollAt = Math.max(
          nextPollAt,
          performance.now() + transientIntervalMs,
        );
      }
      if (result.outcome === 'blocked') {
        counters.blocked++;
        logger.log('error', 'notifications.transport_blocked');
        // Require an operator to fix credentials or the request before taking more leases.
        nextPollAt = Infinity;
      }
    }
  } catch (error) {
    if (
      !signal.aborted ||
      !(error instanceof Error) ||
      error.name !== 'AbortError'
    )
      throw error;
  } finally {
    clearInterval(timer);
    summary();
  }
}
