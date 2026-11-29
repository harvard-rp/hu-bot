import { z } from 'zod';
import { roleSyncSchema } from './role-sync/config.js';
import {
  notificationsSchema,
  parseDatabaseUrl,
} from './notifications/config.js';

const snowflake = z
  .string()
  .trim()
  .regex(/^[1-9]\d{16,19}$/);
const roleIds = z
  .string()
  .default('')
  .transform((value) => (value.trim() ? value.split(',') : []))
  .pipe(z.array(snowflake))
  .transform((ids) => new Set(ids));

const configSchema = z.object({
  DISCORD_TOKEN: z.string().trim().min(1).regex(/^\S+$/),
  DISCORD_CLIENT_ID: snowflake,
  DISCORD_GUILD_ID: snowflake,
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DISCORD_NOTIFICATIONS_ENABLED: z.enum(['true', 'false']).default('false'),
  DISCORD_BOOST_OBSERVATION_ENABLED: z.enum(['true', 'false']).default('false'),
  DISCORD_ROLE_SYNC_ENABLED: z.enum(['true', 'false']).default('false'),
  DISCORD_ROLE_SYNC_DRY_RUN: z.enum(['true', 'false']).default('true'),
  DISCORD_WRITES_ENABLED: z.enum(['true', 'false']).default('false'),
  DISCORD_RP_ROLE_IDS: roleIds,
  DISCORD_STAFF_ROLE_IDS: roleIds,
});

export class ConfigurationError extends Error {
  constructor(readonly fields: readonly string[]) {
    super('Invalid configuration');
  }
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigurationError([
      ...new Set(result.error.issues.map((issue) => String(issue.path[0]))),
    ]);
  }

  const config = result.data;
  const writesEnabled = config.DISCORD_WRITES_ENABLED === 'true';
  const notificationsRequested =
    config.DISCORD_NOTIFICATIONS_ENABLED === 'true';
  let notifications = null;
  if (notificationsRequested && writesEnabled) {
    const validation = notificationsSchema.safeParse(env);
    if (!validation.success) {
      throw new ConfigurationError(
        validation.error.issues.map((issue) => String(issue.path[0])),
      );
    }
    notifications = {
      database: validation.data.DISCORD_NOTIFICATIONS_DATABASE_URL,
      caFile: validation.data.DISCORD_NOTIFICATIONS_CA_FILE,
      campusUrl: validation.data.DISCORD_NOTIFICATIONS_CAMPUS_URL,
    };
  }
  let roleSync = null;
  if (config.DISCORD_ROLE_SYNC_ENABLED === 'true') {
    const dryRun = config.DISCORD_ROLE_SYNC_DRY_RUN === 'true';
    if (!dryRun && !writesEnabled)
      throw new ConfigurationError(['DISCORD_WRITES_ENABLED']);
    const validated = roleSyncSchema.safeParse(env);
    if (!validated.success)
      throw new ConfigurationError([
        ...new Set(
          validated.error.issues.map((issue) => String(issue.path[0])),
        ),
      ]);
    roleSync = { settings: validated.data, dryRun };
  }
  let boostObservation = null;
  if (config.DISCORD_BOOST_OBSERVATION_ENABLED === 'true') {
    const database = parseDatabaseUrl(
      env.DISCORD_BOOST_OBSERVATION_DATABASE_URL ?? '',
    );
    if (
      !database ||
      !/^hu_boost_observation_login(?:\.[a-z0-9]+)?$/.test(database.user)
    )
      throw new ConfigurationError(['DISCORD_BOOST_OBSERVATION_DATABASE_URL']);
    const caFile = env.DISCORD_BOOST_OBSERVATION_CA_FILE || undefined;
    if (caFile && !caFile.startsWith('/'))
      throw new ConfigurationError(['DISCORD_BOOST_OBSERVATION_CA_FILE']);
    boostObservation = { database, caFile };
  }
  return {
    roleSync,
    boostObservation,
    token: config.DISCORD_TOKEN,
    applicationId: config.DISCORD_CLIENT_ID,
    guildId: config.DISCORD_GUILD_ID,
    logLevel: config.LOG_LEVEL,
    notificationsRequested,
    notifications,
    rolePolicy: {
      writesEnabled,
      rpRoleIds: config.DISCORD_RP_ROLE_IDS,
      staffRoleIds: config.DISCORD_STAFF_ROLE_IDS,
    },
  };
}
