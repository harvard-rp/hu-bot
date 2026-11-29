import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { matchesRoleKey, parseRoleInventory } from '../src/role-sync/config.js';
import { createRoleSyncDiscord } from '../src/role-sync/discord.js';
import { reconcilePlayer, runRoleSync } from '../src/role-sync/worker.js';
import {
  bot,
  guild,
  target,
  mapping,
  protectedRole,
  fakeDiscord,
  summary,
} from './fixtures/role-sync.js';

vi.mock('node:timers/promises', () => ({
  setTimeout: (
    ms: number,
    _value: unknown,
    { signal }: { signal: AbortSignal },
  ) =>
    new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    }),
}));

const player = {
  player_id: 'a010b000-0000-4000-8000-000000000001',
  discord_id: target,
};
const signal = new AbortController().signal;
const desired = {
  discord_id: target,
  role_keys: ['access:pass_rp', 'rp:student', 'house:adams', 'house:cabot'],
};
const source = { page: async () => [player], desired: async () => desired };
function adapter(state: ReturnType<typeof fakeDiscord>) {
  return createRoleSyncDiscord('fixture-only', guild, bot, state.request, 0);
}

describe('reviewed inventory', () => {
  const ids = new Set(Object.values(mapping).map((r) => r.id));
  const input = {
    guildId: guild,
    roles: mapping,
    protectedIds: [protectedRole],
  };
  it('requires exact independent role IDs, the reviewed guild and protected inventory', () => {
    expect(
      parseRoleInventory(
        JSON.stringify(input),
        guild,
        ids,
        new Set([protectedRole]),
      ),
    ).toEqual(mapping);
    expect(() =>
      parseRoleInventory(
        JSON.stringify(input),
        guild,
        ids,
        new Set([mapping['rp:student'].id]),
      ),
    ).toThrow();
    expect(() =>
      parseRoleInventory(
        JSON.stringify({
          ...input,
          roles: {
            ...mapping,
            'rp:student': { ...mapping['rp:student'], name: 'Direction' },
          },
        }),
        guild,
        ids,
        new Set([protectedRole]),
      ),
    ).toThrow();
    expect(() =>
      parseRoleInventory(
        JSON.stringify(input),
        guild,
        new Set(),
        new Set([protectedRole]),
      ),
    ).toThrow();
  });
});

describe('role reconciliation', () => {
  it('plans in dry-run, reconciles only mapped roles and confirms convergence after restart', async () => {
    const rest = fakeDiscord([
      protectedRole,
      mapping['rp:citizen'].id,
      mapping['access:no_sheet'].id,
    ]);
    const preview = summary();
    await reconcilePlayer(
      player,
      source,
      adapter(rest),
      mapping,
      true,
      preview,
      signal,
    );
    expect(preview.planned).toEqual({
      'remove:access:no_sheet': 1,
      'add:access:pass_rp': 1,
      'add:rp:student': 1,
      'remove:rp:citizen': 1,
      'add:house:adams': 1,
      'add:house:cabot': 1,
    });
    expect(rest.mutations).toHaveLength(0);
    await reconcilePlayer(
      player,
      source,
      adapter(rest),
      mapping,
      false,
      summary(),
      signal,
    );
    expect(rest.held).toEqual(
      new Set([
        protectedRole,
        mapping['access:pass_rp'].id,
        mapping['rp:student'].id,
        mapping['house:adams'].id,
        mapping['house:cabot'].id,
      ]),
    );
    await reconcilePlayer(
      player,
      source,
      adapter(rest),
      mapping,
      false,
      summary(),
      signal,
    );
    expect(rest.mutations).toHaveLength(6);
    expect(rest.mutations.slice(0, 2)).toEqual([
      ['DELETE', mapping['access:no_sheet'].id],
      ['PUT', mapping['access:pass_rp'].id],
    ]);
  });

  it('removes only managed roles when no character remains eligible', async () => {
    const rest = fakeDiscord([
      protectedRole,
      mapping['rp:citizen'].id,
      mapping['access:pass_rp'].id,
    ]);
    await reconcilePlayer(
      player,
      {
        ...source,
        desired: async () => ({ ...desired, role_keys: ['access:no_sheet'] }),
      },
      adapter(rest),
      mapping,
      false,
      summary(),
      signal,
    );
    expect(rest.held).toEqual(
      new Set([protectedRole, mapping['access:no_sheet'].id]),
    );
  });

  it.each([{ keys: [] }, { keys: ['access:pass_rp', 'access:no_sheet'] }])(
    'skips an incomplete or conflicting access contract (%j)',
    async ({ keys }) => {
      const rest = fakeDiscord([mapping['access:pass_rp'].id]);
      const outcome = summary();
      await reconcilePlayer(
        player,
        { ...source, desired: async () => ({ ...desired, role_keys: keys }) },
        adapter(rest),
        mapping,
        false,
        outcome,
        signal,
      );
      expect(outcome.blocked).toBe(1);
      expect(rest.mutations).toHaveLength(0);
    },
  );

  it('does not grant Pass RP when Sans Fiche cannot be removed', async () => {
    const rest = fakeDiscord([mapping['access:no_sheet'].id]);
    const obsolete = rest.roles.find(
      (role) => role.id === mapping['access:no_sheet'].id,
    );
    if (!obsolete) throw Error('Missing fixture role');
    obsolete.permissions = '8';
    const outcome = summary();
    await reconcilePlayer(
      player,
      source,
      adapter(rest),
      mapping,
      false,
      outcome,
      signal,
    );
    expect(rest.held.has(mapping['access:pass_rp'].id)).toBe(false);
    expect(rest.held.has(mapping['access:no_sheet'].id)).toBe(true);
    expect(outcome.blocked).toBe(2);
  });

  it('skips absent members and stops on denied mutations', async () => {
    const missing = fakeDiscord();
    missing.setAbsent();
    const preview = summary();
    await reconcilePlayer(
      player,
      source,
      adapter(missing),
      mapping,
      false,
      preview,
      signal,
    );
    expect(preview.unavailable).toBe(1);
    expect(missing.mutations).toHaveLength(0);
    const denied = fakeDiscord();
    denied.failWith(403);
    const blocked = summary();
    await reconcilePlayer(
      player,
      source,
      adapter(denied),
      mapping,
      false,
      blocked,
      signal,
    );
    expect(blocked.blocked).toBe(1);
    expect(denied.mutations).toHaveLength(1);
  });

  it('honors 429 and re-reads state upon recovery', async () => {
    const rest = fakeDiscord();
    rest.failWith(429);
    await expect(
      reconcilePlayer(
        player,
        source,
        adapter(rest),
        mapping,
        false,
        summary(),
        signal,
      ),
    ).rejects.toMatchObject({ status: 429, delayMs: 120_000 });
    expect(rest.mutations).toHaveLength(1);
    rest.failWith(0);
    await reconcilePlayer(
      player,
      source,
      adapter(rest),
      mapping,
      false,
      summary(),
      signal,
    );
    expect(rest.held.has(mapping['house:cabot'].id)).toBe(true);
  });

  it.each([
    'higher role',
    'managed role',
    'elevated permission',
    'channel overwrite',
    'bot hierarchy',
  ])('skips a role with %s', async (condition) => {
    const rest = fakeDiscord();
    const role = rest.roles.find((r) => r.id === mapping['rp:student'].id);
    if (!role) throw Error('Missing fixture role');
    if (condition === 'higher role') role.position = 20;
    if (condition === 'managed role') role.managed = true;
    if (condition === 'elevated permission') role.permissions = '8';
    if (condition === 'channel overwrite')
      rest.setOverrides([{ type: 0, id: role.id, allow: '16' }]);
    if (condition === 'bot hierarchy') {
      const botHeld = rest.roles.find((r) => r.managed);
      if (botHeld) botHeld.permissions = '0';
    }
    await reconcilePlayer(
      player,
      source,
      adapter(rest),
      mapping,
      false,
      summary(),
      signal,
    );
    expect(rest.mutations.some(([, id]) => id === role.id)).toBe(false);
  });

  it('skips stale operations when eligibility changes before the write', async () => {
    const rest = fakeDiscord();
    let reads = 0;
    const changing = {
      ...source,
      desired: async () =>
        ++reads === 1
          ? desired
          : { ...desired, role_keys: ['access:no_sheet'] },
    };
    await reconcilePlayer(
      player,
      changing,
      adapter(rest),
      mapping,
      false,
      summary(),
      signal,
    );
    expect(rest.mutations).toHaveLength(0);
  });
});

it('resumes the interrupted cursor only after the Discord cooldown', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const rest = fakeDiscord();
    rest.failWith(429);
    const page = vi.fn(async (after: string | null) => (after ? [] : [player]));
    const task = runRoleSync(
      { ...source, page },
      adapter(rest),
      mapping,
      false,
      60_000,
      { log: vi.fn() },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(rest.mutations).toHaveLength(1);
    rest.failWith(0);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(rest.mutations).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(rest.held.has(mapping['house:cabot'].id)).toBe(true);
    expect(page.mock.calls.map(([after]) => after)).toEqual([
      null,
      null,
      player.player_id,
    ]);
    controller.abort();
    await task;
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it('defaults off, requires a dedicated login and gates real mutations separately', () => {
  const base = {
    DISCORD_TOKEN: 'fixture',
    DISCORD_CLIENT_ID: bot,
    DISCORD_GUILD_ID: guild,
  };
  expect(loadConfig(base).roleSync).toBeNull();
  const enabled = {
    ...base,
    DISCORD_ROLE_SYNC_ENABLED: 'true',
    DISCORD_ROLE_SYNC_DATABASE_URL:
      'postgresql://hu_role_sync_login:fixture@db.example.test/postgres?sslmode=verify-full',
    DISCORD_ROLE_SYNC_INVENTORY_FILE: '/fixture/roles.json',
  };
  expect(loadConfig(enabled).roleSync?.dryRun).toBe(true);
  expect(() =>
    loadConfig({ ...enabled, DISCORD_ROLE_SYNC_DRY_RUN: 'false' }),
  ).toThrow();
  expect(
    loadConfig({
      ...enabled,
      DISCORD_ROLE_SYNC_DRY_RUN: 'false',
      DISCORD_WRITES_ENABLED: 'true',
    }).roleSync?.dryRun,
  ).toBe(false);
  expect(() =>
    loadConfig({
      ...enabled,
      DISCORD_ROLE_SYNC_DATABASE_URL:
        enabled.DISCORD_ROLE_SYNC_DATABASE_URL.replace(
          'hu_role_sync_login',
          'hu_bot_notification_login',
        ),
    }),
  ).toThrow();
});

it.each([
  ['rp:student', '˖ ⁺ ⸝⸝ 𝐄lèves ๑'],
  ['rp:teacher', '𝐏rofesseurs'],
  ['rp:staff_member', '𝐏ersonnel de l’Université'],
  ['rp:citizen', '𝐂itoyens'],
  ['house:adams', '𝐀dams 𝐇ouse'],
  ['access:pass_rp', '𝐏ass RP'],
  ['access:no_sheet', '𝐒ans Fiche'],
] as const)('accepts only complete normalized labels for %s', (key, name) => {
  expect(matchesRoleKey(key, name)).toBe(true);
  expect(matchesRoleKey(key, 'Parents ' + name)).toBe(false);
  expect(matchesRoleKey(key, name + ' HRP')).toBe(false);
});
