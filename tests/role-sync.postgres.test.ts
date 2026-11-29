import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { createRoleSyncStore } from '../src/role-sync/store.js';
import { createRoleSyncDiscord } from '../src/role-sync/discord.js';
import { reconcilePlayer } from '../src/role-sync/worker.js';
import {
  bot,
  guild,
  mapping,
  protectedRole,
  fakeDiscord,
  summary,
} from './fixtures/role-sync.js';

const port = Number(process.env.HU_BOT_TEST_PG_PORT);
const password = process.env.HU_BOT_TEST_PG_PASSWORD;
const caFile = process.env.HU_BOT_TEST_PG_CA;
const signal = new AbortController().signal;

it.skipIf(!port || !password || !caFile)(
  'converges from PostgreSQL over TLS using a separate login and preserves unrelated roles',
  async () => {
    const ca = await readFile(caFile ?? '', 'utf8');
    const settings = {
      host: 'localhost',
      port,
      password: password ?? '',
      database: 'postgres',
    };
    const login = { ...settings, user: 'hu_role_sync_login' };
    const logger = { log: vi.fn() };
    const first = createRoleSyncStore(login, logger, ca);
    const second = createRoleSyncStore(login, logger, ca);
    const admin = new pg.Pool({
      ...settings,
      user: 'postgres',
      ssl: { ca, rejectUnauthorized: true },
    });
    const guarded = new pg.Client({
      ...login,
      ssl: { ca, rejectUnauthorized: true },
    });
    try {
      const [player] = await first.store.page(null);
      if (!player) throw Error('Missing fixture player');
      const fake = fakeDiscord([protectedRole, mapping['access:no_sheet'].id]);
      const rest = createRoleSyncDiscord(
        'fixture-only',
        guild,
        bot,
        fake.request,
        0,
      );
      await reconcilePlayer(
        player,
        first.store,
        rest,
        mapping,
        false,
        summary(),
        signal,
      );
      expect(fake.held).toEqual(
        new Set([
          protectedRole,
          mapping['access:pass_rp'].id,
          mapping['rp:student'].id,
          mapping['rp:teacher'].id,
          mapping['rp:staff_member'].id,
          mapping['rp:citizen'].id,
          mapping['house:adams'].id,
          mapping['house:cabot'].id,
        ]),
      );
      await first.close();
      await admin.query(
        "UPDATE private.characters SET use_status='suspended' WHERE player_id=$1",
        [player.player_id],
      );
      await reconcilePlayer(
        player,
        second.store,
        rest,
        mapping,
        false,
        summary(),
        signal,
      );
      expect(fake.held).toEqual(
        new Set([protectedRole, mapping['access:no_sheet'].id]),
      );
      const before = fake.mutations.length;
      fake.held.add(mapping['rp:student'].id);
      await admin.query(
        'DELETE FROM recette.role_sync_participants WHERE user_id=(SELECT auth_user_id FROM private.players WHERE id=$1)',
        [player.player_id],
      );
      await reconcilePlayer(
        player,
        second.store,
        rest,
        mapping,
        false,
        summary(),
        signal,
      );
      expect(fake.mutations).toHaveLength(before);
      expect(fake.held.has(mapping['rp:student'].id)).toBe(true);

      await guarded.connect();
      await guarded.query('SET ROLE hu_role_sync_consumer');
      await expect(
        guarded.query('SELECT * FROM private.character_sheets'),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        guarded.query(
          'SELECT * FROM notification_dispatch.claim_discord_v2(1)',
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await Promise.allSettled([
        first.close(),
        second.close(),
        admin.end(),
        guarded.end(),
      ]);
    }
  },
);
