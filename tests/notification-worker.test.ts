import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationTransport } from '../src/notifications/discord.js';
import type { NotificationStore } from '../src/notifications/store.js';
import { runNotificationWorker } from '../src/notifications/worker.js';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

const lease = () => ({
  event: {
    kind: 'character_submitted',
    audience: 'player',
    characterId: '00112233-4455-4677-8899-aabbccddeeff',
    createdAt: new Date(0),
  } as const,
  deliveryId: '00112233-4455-4677-8899-aabbccddeeff',
  discordId: '100000000000000001',
  token: 'fixture-lease-token',
  attempt: 1,
  expiresAt: new Date(Date.now() + 120_000),
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(sleep).mockReset();
});

describe('notification worker', () => {
  it('does not touch the store with stopped delivery', async () => {
    const claim = vi.fn<NotificationStore['claim']>();
    const finish = vi.fn<NotificationStore['finish']>();
    const send = vi.fn<NotificationTransport>();
    await runNotificationWorker(
      { claim, finish },
      send,
      { log: vi.fn() },
      AbortSignal.abort(),
    );
    expect(claim).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('observes the full global pause while storing a delay capped to the SQL maximum', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.mocked(sleep).mockImplementation(async (ms) => {
      now += ms ?? 0;
    });
    const stop = new AbortController();
    const work = lease();
    const claim = vi
      .fn<NotificationStore['claim']>()
      .mockResolvedValueOnce(work)
      .mockImplementationOnce(async () => {
        stop.abort();
        return undefined;
      });
    const finish = vi.fn<NotificationStore['finish']>().mockResolvedValue(true);
    const send = vi.fn<NotificationTransport>().mockResolvedValue({
      outcome: 'rate_limited',
      retryAfterSeconds: 86_401,
      global: true,
    });
    const log = vi.fn();
    await runNotificationWorker({ claim, finish }, send, { log }, stop.signal);
    expect(now).toBe(86_401_000);
    expect(finish).toHaveBeenCalledExactlyOnceWith(work, {
      outcome: 'rate_limited',
      retryAfterSeconds: 86_400,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'info',
      'notifications.summary',
      expect.objectContaining({ rate_limited: 1 }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      new RegExp([work.deliveryId, work.discordId, work.token].join('|')),
    );
  });

  it('abandons a lease too close to expiry and checks no more tasks after shutdown', async () => {
    const stop = new AbortController();
    vi.mocked(sleep).mockImplementation(async () => {
      stop.abort();
    });
    const claim = vi.fn<NotificationStore['claim']>().mockResolvedValue({
      ...lease(),
      expiresAt: new Date(Date.now() + 10_000),
    });
    const finish = vi.fn<NotificationStore['finish']>();
    const send = vi.fn<NotificationTransport>();
    await runNotificationWorker(
      { claim, finish },
      send,
      { log: vi.fn() },
      stop.signal,
    );
    expect(claim).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });

  it('drains an in-flight request and ignores a stale result without repeating the send', async () => {
    const stop = new AbortController();
    const work = lease();
    const claim = vi.fn<NotificationStore['claim']>().mockResolvedValue(work);
    const finish = vi
      .fn<NotificationStore['finish']>()
      .mockResolvedValue(false);
    const send = vi
      .fn<NotificationTransport>()
      .mockImplementation(async (_recipient, _event, signal) => {
        stop.abort();
        expect(signal.aborted).toBe(false);
        return { outcome: 'sent' };
      });
    const log = vi.fn();
    await runNotificationWorker({ claim, finish }, send, { log }, stop.signal);
    expect(finish).toHaveBeenCalledExactlyOnceWith(work, { outcome: 'sent' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'info',
      'notifications.summary',
      expect.objectContaining({ sent: 0, stale: 1 }),
    );
  });

  it('stops leasing until restart on a transport-wide error', async () => {
    const stop = new AbortController();
    vi.mocked(sleep).mockImplementation(async () => {
      stop.abort();
    });
    const work = lease();
    const claim = vi.fn<NotificationStore['claim']>().mockResolvedValue(work);
    const finish = vi.fn<NotificationStore['finish']>().mockResolvedValue(true);
    const send = vi
      .fn<NotificationTransport>()
      .mockResolvedValue({ outcome: 'blocked' });
    const log = vi.fn();
    await runNotificationWorker({ claim, finish }, send, { log }, stop.signal);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledExactlyOnceWith(work, { outcome: 'retry' });
    expect(log).toHaveBeenCalledWith(
      'error',
      'notifications.transport_blocked',
    );
  });
});
