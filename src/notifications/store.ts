import { checkServerIdentity } from 'node:tls';
import pg from 'pg';
import type { NotificationMessage } from './message.js';
import type { Logger } from '../logger.js';
import type { NotificationDatabase } from './config.js';

export interface Lease {
  deliveryId: string;
  event: NotificationMessage;
  discordId: string;
  token: string;
  attempt: number;
  expiresAt: Date;
}

export type Completion =
  | { outcome: 'sent' | 'retry' | 'permanent' }
  | { outcome: 'rate_limited'; retryAfterSeconds: number };

export interface NotificationStore {
  claim(): Promise<Lease | undefined>;
  finish(lease: Lease, completion: Completion): Promise<boolean>;
}

interface ClaimRow {
  delivery_id: string;
  kind: NotificationMessage['kind'];
  audience: NotificationMessage['audience'];
  character_id: string;
  event_created_at: Date;
  discord_id: string;
  lease_token: string;
  attempt: number;
  lease_expires_at: Date;
}

export function createNotificationStore(
  database: NotificationDatabase,
  logger: Logger,
  ca?: string,
) {
  const pool = new pg.Pool({
    ...database,
    ssl: {
      ca,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity: (_hostname, certificate) =>
        checkServerIdentity(database.host, certificate),
    },
    application_name: 'hu-bot-notifications',
    max: 1,
    connectionTimeoutMillis: 4_000,
    query_timeout: 4_000,
  });

  pool.on('error', () =>
    logger.log('warn', 'notifications.database_idle_error'),
  );

  async function transaction<T>(
    work: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query(`
        BEGIN ISOLATION LEVEL READ COMMITTED;
        SET LOCAL idle_in_transaction_session_timeout = '5s';
        SET LOCAL statement_timeout = '3s';
        SET LOCAL lock_timeout = '2s';
        SET LOCAL ROLE hu_notification_consumer;
      `);
      const result = await work(client);
      await client.query('COMMIT');
      committed = true;
      return result;
    } finally {
      // Dropping a failed session rolls back any open transaction, including after a client-side timeout.
      client.release(!committed);
    }
  }

  const store: NotificationStore = {
    claim: () =>
      transaction(async (client) => {
        const { rows } = await client.query<ClaimRow>(
          'SELECT * FROM notification_dispatch.claim_discord_v2(batch_size => 1)',
        );
        const row = rows[0];
        if (!row) return;
        return {
          deliveryId: row.delivery_id,
          event: {
            kind: row.kind,
            audience: row.audience,
            characterId: row.character_id,
            createdAt: row.event_created_at,
          },
          discordId: row.discord_id,
          token: row.lease_token,
          attempt: row.attempt,
          expiresAt: row.lease_expires_at,
        };
      }),
    finish: (lease, completion) =>
      transaction(async (client) => {
        const { rows } = await client.query<{ finished: boolean }>(
          'SELECT notification_dispatch.finish_discord($1::uuid, $2::uuid, $3::text, $4::integer) AS finished',
          [
            lease.deliveryId,
            lease.token,
            completion.outcome,
            completion.outcome === 'rate_limited'
              ? completion.retryAfterSeconds
              : null,
          ],
        );
        return rows[0]?.finished === true;
      }),
  };

  return { store, close: () => pool.end() };
}
