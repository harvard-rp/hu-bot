import { expect, it, vi } from 'vitest';
import { observeDiscordMember } from '../src/boost-observation/worker.js';
import { loadConfig } from '../src/config.js';

const guild = '990000000000000002';
const user = '990000000000000003';
const signal = new AbortController().signal;

it.each([
  ['2026-11-29T00:00:00Z', 'boosting'],
  [null, 'not_boosting'],
  [undefined, undefined],
] as const)(
  'keeps Discord boost status independent of role or count (%s)',
  async (premium_since, expected) => {
    const get = vi.fn().mockResolvedValue({
      user: { id: user },
      premium_since,
      roles: ['990000000000000004'],
      premium_subscription_count: 42,
    });
    await expect(
      observeDiscordMember({ get }, guild, user, signal),
    ).resolves.toBe(expected);
    expect(get).toHaveBeenCalledExactlyOnceWith(
      `/guilds/${guild}/members/${user}`,
      { signal },
    );
  },
);

it('does not produce negative evidence from an outage', async () => {
  const get = vi.fn().mockRejectedValue(new Error('fixture unavailable'));
  await expect(
    observeDiscordMember({ get }, guild, user, signal),
  ).rejects.toThrow();
});

it('requires an independent login even with other workers disabled', () => {
  const config = {
    DISCORD_TOKEN: 'test',
    DISCORD_CLIENT_ID: user,
    DISCORD_GUILD_ID: guild,
  };
  expect(loadConfig(config).boostObservation).toBeNull();
  expect(
    loadConfig({
      ...config,
      DISCORD_BOOST_OBSERVATION_ENABLED: 'true',
      DISCORD_BOOST_OBSERVATION_DATABASE_URL:
        'postgresql://hu_boost_observation_login:secret@db.example/postgres?sslmode=verify-full',
    }).boostObservation?.database.user,
  ).toBe('hu_boost_observation_login');
  expect(() =>
    loadConfig({
      ...config,
      DISCORD_BOOST_OBSERVATION_ENABLED: 'true',
      DISCORD_BOOST_OBSERVATION_DATABASE_URL:
        'postgresql://hu_bot_notification_login:secret@db.example/postgres?sslmode=verify-full',
    }),
  ).toThrow();
});
