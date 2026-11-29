import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createNotificationTransport } from '../src/notifications/discord.js';
import {
  createNotificationStore,
  type Lease,
} from '../src/notifications/store.js';
import { runNotificationWorker } from '../src/notifications/worker.js';

const port = Number(process.env.HU_BOT_TEST_PG_PORT);
const password = process.env.HU_BOT_TEST_PG_PASSWORD;
const caFile = process.env.HU_BOT_TEST_PG_CA;
const localFixture = port > 0 && Boolean(password && caFile);
const local = {
  host: 'localhost',
  port,
  database: 'postgres',
  password: password ?? '',
};
const login = { ...local, user: 'hu_bot_notification_login' };
const logger = { log: vi.fn() };
const discordId = '100000000000000020';

describe.skipIf(!localFixture)(
  'notification consumer against local PostgreSQL',
  () => {
    let ca: string;
    let admin: pg.Pool;
    let connection: ReturnType<typeof createNotificationStore>;
    let playerId: string;

    beforeAll(async () => {
      ca = await readFile(caFile ?? '', 'utf8');
      admin = new pg.Pool({
        ...local,
        user: 'postgres',
        ssl: { ca, rejectUnauthorized: true },
      });
      connection = createNotificationStore(login, logger, ca);
      const userId = randomUUID();
      playerId = randomUUID();
      await admin.query('INSERT INTO auth.users(id) VALUES ($1)', [userId]);
      await admin.query(
        'INSERT INTO recette.allowed_users(user_id) VALUES ($1)',
        [userId],
      );
      await admin.query(
        'INSERT INTO private.players(id, auth_user_id, discord_id) VALUES ($1, $2, $3)',
        [playerId, userId, discordId],
      );
    });

    beforeEach(async () => {
      logger.log.mockClear();
      await admin.query("UPDATE recette.configuration SET mode = 'staff'");
      await admin.query('DELETE FROM private.character_events');
    });

    afterAll(async () => {
      await connection?.close();
      await admin?.end();
    });

    async function enqueue(attempts = 0) {
      const eventId = randomUUID();
      await admin.query(
        "INSERT INTO private.character_events(id, kind, source_id, player_id, character_id) VALUES ($1, 'character_submitted', $2, $3, $4)",
        [eventId, randomUUID(), playerId, randomUUID()],
      );
      await admin.query(
        'INSERT INTO private.player_notifications(id,event_id,recipient_id) VALUES ($1,$1,$2)',
        [eventId, playerId],
      );
      await admin.query(
        'INSERT INTO private.discord_notification_delivery(id,event_id,attempts) VALUES ($1,$1,$2)',
        [eventId, attempts],
      );
      return eventId;
    }

    async function expire(eventId: string) {
      await admin.query(
        "UPDATE private.discord_notification_delivery SET available_at = clock_timestamp() - interval '1 second' WHERE event_id = $1",
        [eventId],
      );
    }

    it('leases separate work to concurrent consumers and prevents access to private tables', async () => {
      const events = [await enqueue(), await enqueue()];
      const second = createNotificationStore(login, logger, ca);
      const restricted = new pg.Client({
        ...login,
        ssl: { ca, rejectUnauthorized: true },
      });
      try {
        const leases = await Promise.all([
          connection.store.claim(),
          second.store.claim(),
        ]);
        expect(leases.map((lease) => lease?.deliveryId).sort()).toEqual(
          events.sort(),
        );
        expect(
          leases.every(
            (lease) => lease?.attempt === 1 && lease.discordId === discordId,
          ),
        ).toBe(true);
        await expect(second.store.claim()).resolves.toBeUndefined();

        await restricted.connect();
        await restricted.query('SET ROLE hu_notification_consumer');
        await expect(
          restricted.query('SELECT discord_id FROM private.players'),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await restricted.end();
        await second.close();
      }
    });

    it('lets a restarted sender reclaim an expired lease and rejects the old token', async () => {
      const eventId = await enqueue();
      const first = createNotificationStore(login, logger, ca);
      const lease = (await first.store.claim()) as Lease;
      await first.close();
      await expect(connection.store.claim()).resolves.toBeUndefined();
      await expire(eventId);
      const replacement = (await connection.store.claim()) as Lease;
      expect(replacement).toMatchObject({ deliveryId: eventId, attempt: 2 });
      expect(replacement.token).not.toBe(lease.token);
      await expect(
        connection.store.finish(lease, { outcome: 'sent' }),
      ).resolves.toBe(false);
      await expect(
        connection.store.finish(replacement, { outcome: 'sent' }),
      ).resolves.toBe(true);
      await expect(
        connection.store.finish(replacement, { outcome: 'sent' }),
      ).resolves.toBe(false);
    });

    it('lets the queue exhaust the final abandoned attempt', async () => {
      const eventId = await enqueue(7);
      const lease = await connection.store.claim();
      expect(lease?.attempt).toBe(8);
      await expire(eventId);
      await expect(connection.store.claim()).resolves.toBeUndefined();
      const { rows } = await admin.query(
        'SELECT last_outcome, failed_at FROM private.discord_notification_delivery WHERE event_id = $1',
        [eventId],
      );
      expect(rows[0]).toMatchObject({
        last_outcome: 'lease_expired',
        failed_at: expect.any(Date),
      });
    });

    it('does not claim or increment attempts while recette mode prevents delivery', async () => {
      const eventId = await enqueue();
      await admin.query("UPDATE recette.configuration SET mode = 'read_only'");
      await expect(connection.store.claim()).resolves.toBeUndefined();
      const { rows } = await admin.query(
        'SELECT attempts, lease_token FROM private.discord_notification_delivery WHERE event_id = $1',
        [eventId],
      );
      expect(rows[0]).toEqual({ attempts: 0, lease_token: null });
    });

    it.each([
      ['sent', 201, {}, 0],
      ['permanent', 403, { code: 50007 }, 0],
      ['retry', 0, {}, 30],
      ['rate_limited', 429, { retry_after: 92.25, global: true }, 93],
    ] as const)(
      'persists %s from simulated Discord without holding a PostgreSQL transaction',
      async (outcome, status, body, minDelay) => {
        const eventId = await enqueue();
        const stop = new AbortController();
        const states: unknown[] = [];
        const request = vi.fn<typeof fetch>();
        request.mockImplementationOnce(async () => {
          const { rows } = await admin.query(
            "SELECT state, xact_start FROM pg_stat_activity WHERE application_name = 'hu-bot-notifications'",
          );
          states.push(...rows);
          if (status === 0) throw new TypeError('simulated connection reset');
          if (status === 201) return Response.json({ id: discordId });
          return Response.json(body, { status });
        });
        request.mockResolvedValueOnce(
          Response.json({ id: discordId }, { status: 201 }),
        );
        const send = createNotificationTransport(
          'fixture-token',
          'https://campus.example.test/',
          request,
        );
        await runNotificationWorker(
          {
            claim: connection.store.claim,
            finish: async (lease, completion) => {
              stop.abort();
              return connection.store.finish(lease, completion);
            },
          },
          send,
          logger,
          stop.signal,
        );
        expect(request).toHaveBeenCalledTimes(status === 201 ? 2 : 1);
        expect(states).toEqual([{ state: 'idle', xact_start: null }]);

        const { rows } = await admin.query(
          `
      SELECT last_outcome, attempts, lease_token, delivered_at IS NOT NULL AS delivered,
        failed_at IS NOT NULL AS failed, extract(epoch FROM available_at - clock_timestamp())::float8 AS seconds
      FROM private.discord_notification_delivery WHERE event_id = $1
    `,
          [eventId],
        );
        expect(rows[0]).toMatchObject({
          last_outcome: outcome,
          attempts: 1,
          lease_token: null,
          delivered: outcome === 'sent',
          failed: outcome === 'permanent',
        });
        if (minDelay) expect(rows[0].seconds).toBeGreaterThan(minDelay - 2);
      },
    );

    it('rejects untrusted certificates and a mismatched server hostname', async () => {
      const untrusted = createNotificationStore(login, logger);
      const wrongHost = createNotificationStore(
        { ...login, host: '127.0.0.1' },
        logger,
        ca,
      );
      try {
        await expect(untrusted.store.claim()).rejects.toMatchObject({
          code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
        });
        await expect(wrongHost.store.claim()).rejects.toMatchObject({
          code: 'ERR_TLS_CERT_ALTNAME_INVALID',
        });
      } finally {
        await untrusted.close();
        await wrongHost.close();
      }
    });
  },
);
