import { isIP } from 'node:net';
import { z } from 'zod';

const reservedLogins =
  /^(?:postgres|supabase_admin|service_role|authenticator|anon|authenticated|hu_notification_consumer)(?:\.|$)/i;

export function parseDatabaseUrl(value: string) {
  try {
    const url = new URL(value);
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const database = decodeURIComponent(url.pathname.slice(1));
    const parameters = [...url.searchParams];
    const host = url.hostname.replace(/^\[|\]$/g, '');
    // Read only these fields. DSN parameters can override node-postgres TLS settings.
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !host ||
      !(isIP(host) || /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) ||
      !user ||
      reservedLogins.test(user) ||
      !password ||
      !database ||
      /[\p{Cc}\s/]/u.test(database) ||
      /[\p{Cc}\s/]/u.test(user) ||
      /\p{Cc}/u.test(password) ||
      parameters.length > 1 ||
      parameters.some(
        ([key, value]) => key !== 'sslmode' || value !== 'verify-full',
      ) ||
      url.hash ||
      (url.port && Number(url.port) === 0)
    )
      return null;
    return {
      host,
      port: url.port ? Number(url.port) : 5432,
      database,
      user,
      password,
    };
  } catch {
    return null;
  }
}

function parseCampusUrl(value: string) {
  if (!/^https:\/\//i.test(value) || /[\s<>\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password || url.search || url.hash)
      return null;
    // Leave room for the French copy and Discord's 2,000 character message limit.
    return url.href.length <= 512 ? url.href : null;
  } catch {
    return null;
  }
}

export const notificationsSchema = z.object({
  DISCORD_NOTIFICATIONS_DATABASE_URL: z
    .string()
    .trim()
    .transform((value, ctx) => {
      const database = parseDatabaseUrl(value);
      if (database) return database;
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid notification database URL',
      });
      return z.NEVER;
    }),
  DISCORD_NOTIFICATIONS_CA_FILE: z
    .string()
    .trim()
    .optional()
    .transform((value, ctx) => {
      if (!value) return undefined;
      if (value.startsWith('/') && !value.includes('\0')) return value;
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid absolute CA file path',
      });
      return z.NEVER;
    }),
  DISCORD_NOTIFICATIONS_CAMPUS_URL: z
    .string()
    .trim()
    .transform((value, ctx) => {
      const url = parseCampusUrl(value);
      if (url) return url;
      ctx.addIssue({ code: 'custom', message: 'Invalid HTTPS campus URL' });
      return z.NEVER;
    }),
});

export type NotificationDatabase = z.output<
  typeof notificationsSchema
>['DISCORD_NOTIFICATIONS_DATABASE_URL'];
