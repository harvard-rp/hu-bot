import { checkServerIdentity } from 'node:tls';
import pg from 'pg';
import type { Logger } from '../logger.js';
import type { RoleSyncDatabase } from './config.js';

export interface RoleSyncStore {
  page(
    after: string | null,
  ): Promise<Array<{ player_id: string; discord_id: string }>>;
  desired(
    player: string,
  ): Promise<{ discord_id: string; role_keys: string[] } | undefined>;
}

export function createRoleSyncStore(
  database: RoleSyncDatabase,
  logger: Logger,
  ca?: string,
) {
  const pool = new pg.Pool({
    ...database,
    ssl: {
      ca,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity: (_name, peer) =>
        checkServerIdentity(database.host, peer),
    },
    max: 1,
    application_name: 'hu-bot-role-sync',
    connectionTimeoutMillis: 4000,
    query_timeout: 4000,
  });
  pool.on('error', () => logger.log('warn', 'role_sync.database_idle_error'));

  async function read<T extends pg.QueryResultRow>(
    sql: string,
    key: string | null,
  ) {
    const client = await pool.connect();
    let complete = false;
    try {
      await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = '3s';
        SET LOCAL idle_in_transaction_session_timeout = '5s'; SET LOCAL ROLE hu_role_sync_consumer;`);
      const { rows } = await client.query<T>(sql, [key]);
      await client.query('COMMIT');
      complete = true;
      return rows;
    } finally {
      client.release(!complete);
    }
  }
  const store: RoleSyncStore = {
    page: (after) =>
      read('SELECT * FROM role_sync.player_page($1::uuid, 25)', after),
    desired: async (player) =>
      (
        await read<{ discord_id: string; role_keys: string[] }>(
          'SELECT * FROM role_sync.desired_roles($1::uuid)',
          player,
        )
      )[0],
  };
  return { store, close: () => pool.end() };
}
