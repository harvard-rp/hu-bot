import { Routes } from 'discord-api-types/v10';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

const snowflake = z.string().regex(/^[1-9][0-9]{16,19}$/);
const bits = z.string().regex(/^[0-9]{1,40}$/);
const member = z.object({
  roles: z.array(snowflake),
  user: z.object({ id: snowflake, bot: z.boolean().optional() }),
});
const role = z.object({
  id: snowflake,
  name: z.string(),
  position: z.int(),
  managed: z.boolean(),
  permissions: bits,
  tags: z.unknown().optional(),
});
const channel = z.object({
  permission_overwrites: z
    .array(z.object({ type: z.int(), id: snowflake, allow: bits }))
    .default([]),
});

export class DiscordSyncError extends Error {
  constructor(
    readonly status: number,
    readonly delayMs = 0,
    readonly discordCode?: number,
  ) {
    super('Discord role sync request failed');
  }
}

function seconds(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return 0;
  const duration = Number(value);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

export function createRoleSyncDiscord(
  token: string,
  guild: string,
  bot: string,
  request: typeof fetch = fetch,
  spacingMs = 250,
) {
  let next = 0;
  async function call(route: string, signal: AbortSignal, method = 'GET') {
    while (next > Date.now())
      await sleep(Math.min(60_000, next - Date.now()), undefined, { signal });
    signal.throwIfAborted();
    next = Date.now() + spacingMs;
    const response = await request('https://discord.com/api/v10' + route, {
      method,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      redirect: 'error',
      headers: {
        authorization: `Bot ${token}`,
        'user-agent':
          'DiscordBot (https://github.com/harvard-rp/hu-bot, 0.1.0)',
        'x-audit-log-reason': 'Harvard University RP role reconciliation',
      },
    });
    if (response.status === 429) {
      const body: unknown = await response.json().catch(() => null);
      const delay = Math.max(
        seconds(response.headers.get('retry-after')),
        seconds(response.headers.get('x-ratelimit-reset-after')),
        seconds(
          body && typeof body === 'object' && 'retry_after' in body
            ? body.retry_after
            : null,
        ),
      );
      next = Date.now() + Math.ceil(Math.max(1, delay || 60) * 1000);
      throw new DiscordSyncError(429, next - Date.now());
    }
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      next = Math.max(
        next,
        Date.now() +
          Math.ceil(
            seconds(response.headers.get('x-ratelimit-reset-after')) * 1000,
          ),
      );
    }
    if (response.status === 404) {
      const payload: unknown = await response.json().catch(() => null);
      const code = z.object({ code: z.number() }).safeParse(payload).data?.code;
      throw new DiscordSyncError(404, 0, code);
    }
    if (!response.ok) throw new DiscordSyncError(response.status);
    return response;
  }

  async function getMember(id: string, signal: AbortSignal) {
    try {
      const result = member.parse(
        await (await call(Routes.guildMember(guild, id), signal)).json(),
      );
      if (result.user.id !== id) throw new DiscordSyncError(400);
      return result;
    } catch (error) {
      if (
        error instanceof DiscordSyncError &&
        error.status === 404 &&
        error.discordCode === 10007
      )
        return;
      throw error;
    }
  }

  return {
    member: getMember,
    async snapshot(id: string, signal: AbortSignal) {
      const guildInfo = z
        .object({ id: snowflake, owner_id: snowflake })
        .parse(await (await call(Routes.guild(guild), signal)).json());
      if (guildInfo.id !== guild) throw new DiscordSyncError(400);
      const roles = z
        .array(role)
        .parse(await (await call(Routes.guildRoles(guild), signal)).json());
      const channels = z
        .array(channel)
        .parse(await (await call(Routes.guildChannels(guild), signal)).json());
      const botMember = await getMember(bot, signal);
      const target = await getMember(id, signal);
      if (!botMember) throw new DiscordSyncError(403);
      if (!target || target.user.bot) return;
      const roleOverrides = new Map<string, bigint>();
      for (const { permission_overwrites: overwrites } of channels)
        for (const entry of overwrites)
          if (entry.type === 0)
            roleOverrides.set(
              entry.id,
              (roleOverrides.get(entry.id) ?? 0n) | BigInt(entry.allow),
            );
      return {
        guild,
        owner: guildInfo.owner_id,
        member: id,
        botRoles: botMember.roles,
        memberRoles: target.roles,
        roles: roles.map((r) => ({ ...r, tagged: r.tags != null })),
        roleOverrides,
      };
    },
    async change(
      memberId: string,
      roleId: string,
      add: boolean,
      signal: AbortSignal,
    ) {
      const response = await call(
        Routes.guildMemberRole(guild, memberId, roleId),
        signal,
        add ? 'PUT' : 'DELETE',
      );
      if (response.status !== 204) throw new DiscordSyncError(response.status);
    },
  };
}
export type RoleSyncDiscord = ReturnType<typeof createRoleSyncDiscord>;
