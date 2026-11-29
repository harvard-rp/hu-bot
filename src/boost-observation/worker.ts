import { Routes } from 'discord-api-types/v10';
import { DiscordAPIError, type REST } from 'discord.js';
import { checkServerIdentity } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { z } from 'zod';
import type { Logger } from '../logger.js';
import { parseDatabaseUrl } from '../notifications/config.js';

type Database = NonNullable<ReturnType<typeof parseDatabaseUrl>>;
type Signal = 'boosting' | 'not_boosting' | 'absent';
const member = z.object({
  user: z.object({ id: z.string() }),
  premium_since: z.iso.datetime({ offset: true }).nullable().optional(),
});

export async function observeDiscordMember(
  rest: Pick<REST, 'get'>,
  guild: string,
  user: string,
  signal: AbortSignal,
): Promise<Signal | undefined> {
  if (!/^[1-9]\d{0,19}$/.test(user)) return;
  try {
    const result = member.safeParse(
      await rest.get(Routes.guildMember(guild, user), { signal }),
    );
    if (
      !result.success ||
      result.data.user.id !== user ||
      result.data.premium_since === undefined
    )
      return;
    return result.data.premium_since === null ? 'not_boosting' : 'boosting';
  } catch (error) {
    if (
      error instanceof DiscordAPIError &&
      error.status === 404 &&
      error.code === 10007
    )
      return 'absent';
    throw error;
  }
}

export async function runBoostObservation(
  config: {
    database: Database;
    ca?: string | undefined;
    guild: string;
  },
  rest: Pick<REST, 'get'>,
  logger: Logger,
  stop: AbortSignal,
) {
  const { database, ca, guild } = config;
  const pool = new pg.Pool({
    ...database,
    ssl: {
      ca,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity: (_name, certificate) =>
        checkServerIdentity(database.host, certificate),
    },
    max: 1,
    application_name: 'hu-bot-boost-observation',
    connectionTimeoutMillis: 4000,
    query_timeout: 4000,
  });
  pool.on('error', () =>
    logger.log('warn', 'boost_observation.database_unavailable'),
  );
  async function query<Row extends pg.QueryResultRow>(
    sql: string,
    parameters: unknown[],
  ) {
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL statement_timeout='3s';
        SET LOCAL idle_in_transaction_session_timeout='5s'; SET LOCAL ROLE hu_boost_consumer;`);
      const result = await client.query<Row>(sql, parameters);
      await client.query('COMMIT');
      committed = true;
      return result.rows;
    } finally {
      client.release(!committed);
    }
  }
  let after: string | null = null;
  try {
    while (!stop.aborted) {
      let observed = 0;
      try {
        for (;;) {
          stop.throwIfAborted();
          const batch: Array<{ player_id: string; discord_id: string }> =
            await query('SELECT * FROM boost_management.candidates($1::uuid)', [
              after,
            ]);
          if (!batch.length) {
            after = null;
            break;
          }
          for (const player of batch) {
            stop.throwIfAborted();
            const started = new Date();
            const value = await observeDiscordMember(
              rest,
              guild,
              player.discord_id,
              AbortSignal.any([stop, AbortSignal.timeout(8000)]),
            );
            if (value) {
              const [result] = await query<{ accepted: boolean }>(
                'SELECT boost_management.observe($1::uuid,$2::text,$3::text,$4::timestamptz) AS accepted',
                [player.player_id, player.discord_id, value, started],
              );
              if (result?.accepted) observed++;
            }
            after = player.player_id;
            await sleep(250, undefined, { signal: stop });
          }
        }
      } catch {
        if (!stop.aborted)
          logger.log('warn', 'boost_observation.cycle_interrupted');
      }
      logger.log('info', 'boost_observation.summary', { observed });
      if (!stop.aborted)
        await sleep(300000, undefined, { signal: stop }).catch((error) => {
          if (!stop.aborted) throw error;
        });
    }
  } finally {
    await pool.end();
  }
}
