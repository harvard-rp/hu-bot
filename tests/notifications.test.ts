import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  renderNotification,
  type NotificationMessage,
} from '../src/notifications/message.js';
import { createNotificationTransport } from '../src/notifications/discord.js';

const eventId = '00112233-4455-4677-8899-aabbccddeeff';
const event: NotificationMessage = {
  kind: 'character_approved',
  audience: 'player',
  characterId: eventId,
  createdAt: new Date('2026-11-29T14:30:00Z'),
};
const recipient = '100000000000000001';
const channel = '100000000000000002';
const campusUrl = 'https://campus.example.test/';
const token = 'fixture-only';
const environment = {
  DISCORD_TOKEN: token,
  DISCORD_CLIENT_ID: recipient,
  DISCORD_GUILD_ID: channel,
  DISCORD_NOTIFICATIONS_ENABLED: 'true',
  DISCORD_WRITES_ENABLED: 'true',
  DISCORD_NOTIFICATIONS_CAMPUS_URL: campusUrl,
  DISCORD_NOTIFICATIONS_DATABASE_URL:
    'postgresql://fixture_login:fixture%40password@db.example.test:5433/postgres?sslmode=verify-full',
};

describe('notification configuration', () => {
  it.each([
    [undefined, undefined],
    ['true', 'false'],
    ['false', 'true'],
  ])(
    'keeps delivery disabled with flags %s and %s',
    (notifications, writes) => {
      expect(
        loadConfig({
          ...environment,
          DISCORD_NOTIFICATIONS_ENABLED: notifications,
          DISCORD_WRITES_ENABLED: writes,
          DISCORD_NOTIFICATIONS_DATABASE_URL: 'ignored when disabled',
          DISCORD_NOTIFICATIONS_CAMPUS_URL: undefined,
        }).notifications,
      ).toBeNull();
    },
  );

  it('accepts the dedicated TLS database and a clean HTTPS campus URL when enabled', () => {
    expect(
      loadConfig({
        ...environment,
        DISCORD_NOTIFICATIONS_CA_FILE: '/etc/ca/pg.pem',
      }).notifications,
    ).toEqual({
      database: {
        host: 'db.example.test',
        port: 5433,
        database: 'postgres',
        user: 'fixture_login',
        password: 'fixture@password',
      },
      campusUrl,
      caFile: '/etc/ca/pg.pem',
    });
  });

  it.each([
    ['DISCORD_NOTIFICATIONS_ENABLED', 'yes'],
    ['DISCORD_NOTIFICATIONS_CAMPUS_URL', 'http://campus.example.test'],
    [
      'DISCORD_NOTIFICATIONS_CAMPUS_URL',
      'https://fixture:password@campus.example.test/',
    ],
    [
      'DISCORD_NOTIFICATIONS_CAMPUS_URL',
      'https://campus.example.test/?secret=fixture',
    ],
    ['DISCORD_NOTIFICATIONS_CAMPUS_URL', 'https://campus.example.test/<>'],
    ['DISCORD_NOTIFICATIONS_CA_FILE', './relative.pem'],
    [
      'DISCORD_NOTIFICATIONS_DATABASE_URL',
      'postgresql://postgres.fixture:password@db.example.test/postgres',
    ],
    [
      'DISCORD_NOTIFICATIONS_DATABASE_URL',
      'postgresql://fixture:password@db.example.test/postgres?sslmode=disable',
    ],
    [
      'DISCORD_NOTIFICATIONS_DATABASE_URL',
      'postgresql://fixture:password@db.example.test/postgres?options=secret',
    ],
    ['DISCORD_NOTIFICATIONS_DATABASE_URL', undefined],
  ])('reports only the field name for invalid %s', (field, value) => {
    expect(() => loadConfig({ ...environment, [field]: value })).toThrow(
      expect.objectContaining({
        fields: [field],
        message: 'Invalid configuration',
      }),
    );
  });
});

describe('Discord notification transport', () => {
  const signal = new AbortController().signal;

  it('sends a Crimson approval embed with a stable 22-character enforced nonce and all mentions disabled', async () => {
    const request = vi.fn<typeof fetch>();
    request.mockImplementation(async (url) =>
      Response.json({
        id: String(url).endsWith('@me/channels') ? channel : recipient,
      }),
    );
    const send = createNotificationTransport(token, campusUrl, request);
    await expect(
      send(recipient, eventId, signal, event),
    ).resolves.toMatchObject({
      outcome: 'sent',
    });
    await send(recipient, eventId, signal, event);

    expect(request.mock.calls[0]).toEqual([
      'https://discord.com/api/v10/users/@me/channels',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ recipient_id: recipient }),
        signal,
        redirect: 'manual',
      }),
    ]);
    const [url, options] = request.mock.calls[1] ?? [];
    expect(url).toBe(
      `https://discord.com/api/v10/channels/${channel}/messages`,
    );
    expect(options?.signal).toBe(signal);
    expect(JSON.parse(String(options?.body))).toEqual({
      embeds: [
        expect.objectContaining({
          title: 'Fiche validée',
          color: 0xa51c30,
          timestamp: '2026-11-29T14:30:00.000Z',
        }),
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 5,
              label: 'Consulter la fiche',
              url: campusUrl + 'account/characters/' + eventId,
            },
          ],
        },
      ],
      nonce: 'ABEiM0RVRneImaq7zN3u_w',
      enforce_nonce: true,
      allowed_mentions: {
        parse: [],
        users: [],
        roles: [],
        replied_user: false,
      },
    });
    expect(request.mock.calls[3]?.[1]?.body).toBe(options?.body);
  });

  it.each([
    [403, 50007, 'permanent'],
    [403, 50278, 'permanent'],
    [404, 10013, 'permanent'],
    [400, 50033, 'permanent'],
    [500, 0, 'retry'],
    [408, 0, 'retry'],
    [401, 0, 'blocked'],
    [400, 50035, 'blocked'],
    [307, 0, 'blocked'],
    [200, 0, 'retry'],
  ])(
    'classifies HTTP %s with error code %s as %s',
    async (status, code, outcome) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json({ code, sensitive: 'fixture-private' }, { status }),
        );
      const send = createNotificationTransport(token, campusUrl, request);
      await expect(send(recipient, eventId, signal, event)).resolves.toEqual({
        outcome,
        pauseSeconds: 0,
      });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('rounds up a global retry delay and uses the longest hint', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        { retry_after: 12.5, global: true },
        {
          status: 429,
          headers: { 'retry-after': '9', 'x-ratelimit-reset-after': '11' },
        },
      ),
    );
    const send = createNotificationTransport(token, campusUrl, request);
    await expect(send(recipient, eventId, signal, event)).resolves.toEqual({
      outcome: 'rate_limited',
      retryAfterSeconds: 13,
      global: true,
    });
  });

  it('handles zero seconds and a 429 with only a retry header', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ retry_after: 0 }, { status: 429 }))
      .mockResolvedValueOnce(
        new Response('<html/>', {
          status: 429,
          headers: { 'retry-after': '30.2', 'x-ratelimit-scope': 'global' },
        }),
      );
    const send = createNotificationTransport(token, campusUrl, request);
    await expect(
      send(recipient, eventId, signal, event),
    ).resolves.toMatchObject({
      retryAfterSeconds: 1,
      global: false,
    });
    await expect(
      send(recipient, eventId, signal, event),
    ).resolves.toMatchObject({
      retryAfterSeconds: 31,
      global: true,
    });
  });

  it('preserves an exhausted route delay even if the second request has a network error', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { id: channel },
          {
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset-after': '20.2',
            },
          },
        ),
      )
      .mockRejectedValueOnce(
        new TypeError('fixture body or header must stay private'),
      );
    const send = createNotificationTransport(token, campusUrl, request);
    await expect(send(recipient, eventId, signal, event)).resolves.toEqual({
      outcome: 'retry',
      pauseSeconds: 21,
    });
  });
});

it('renders all personal events and uses unique recipient nonces for staff routes', () => {
  const kinds = [
    'character_submitted',
    'character_changes_requested',
    'character_approved',
    'character_rejected',
    'character_archived',
    'character_reopening_requested',
    'character_reopening_accepted',
    'character_reopening_declined',
  ] as const;
  const messages = kinds.map((kind) =>
    renderNotification(campusUrl, eventId, { ...event, kind }),
  );
  expect(
    new Set(messages.map((message) => message.embeds?.[0]?.title)).size,
  ).toBe(8);
  const review = renderNotification(campusUrl, eventId, {
    ...event,
    audience: 'staff_review',
    kind: 'character_submitted',
  });
  const reopen = renderNotification(
    campusUrl,
    '00112233-4455-4677-8899-aabbccddee11',
    {
      ...event,
      audience: 'staff_reopen',
      kind: 'character_reopening_requested',
    },
  );
  expect(JSON.stringify(review)).toContain(
    '/account/staff/characters/' + eventId,
  );
  expect(JSON.stringify(reopen)).toContain('/account/reopening/' + eventId);
  expect(review.nonce).not.toBe(reopen.nonce);
});
