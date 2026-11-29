import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { runBoostObservation } from '../src/boost-observation/worker.js';

const port = Number(process.env.HU_BOT_TEST_PG_PORT);
const password = process.env.HU_BOT_TEST_PG_PASSWORD;
const caFile = process.env.HU_BOT_TEST_PG_CA;

it.skipIf(!port || !password || !caFile)(
  'observes an admitted player over TLS without changing capacity',
  async () => {
    const ca = await readFile(caFile ?? '', 'utf8');
    const settings = {
      host: 'localhost',
      port,
      password: password ?? '',
      database: 'postgres',
    };
    const admin = new pg.Pool({
      ...settings,
      user: 'postgres',
      ssl: { ca, rejectUnauthorized: true },
    });
    const actor = '19700000-0000-4000-8000-000000000001';
    const player = '19700000-0000-4000-8000-000000000002';
    const discord = '990000000000000101';
    const controller = new AbortController();
    const get = vi.fn().mockResolvedValue({
      user: { id: discord },
      premium_since: '2026-11-29T12:00:00Z',
    });
    let worker: Promise<void> | undefined;
    try {
      await admin.query(
        'insert into auth.users(id,is_anonymous) values($1,false)',
        [actor],
      );
      await admin.query(
        'insert into recette.allowed_users(user_id) values($1)',
        [actor],
      );
      await admin.query(
        'insert into private.players(id,discord_id,auth_user_id) values($1,$2,$3)',
        [player, discord, actor],
      );
      await admin.query("update recette.configuration set mode='staff'");
      worker = runBoostObservation(
        {
          database: { ...settings, user: 'hu_boost_observation_login' },
          ca,
          guild: '990000000000000102',
        },
        { get },
        { log: vi.fn() },
        controller.signal,
      );
      await vi.waitFor(async () => {
        const result = await admin.query(
          `select o.status, c.allowed_slots
        from private.boost_observations o join private.player_slot_capacity c using(player_id) where o.player_id=$1`,
          [player],
        );
        expect(result.rows).toEqual([
          { status: 'boosting', allowed_slots: '5' },
        ]);
      });
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await worker;
      await admin.end();
    }
  },
);
