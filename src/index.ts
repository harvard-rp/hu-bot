import { runBoostObservation } from './boost-observation/worker.js';
import { once } from 'node:events';
import { Events } from 'discord.js';
import { writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { ConfigurationError, loadConfig } from './config.js';
import {
  createDiscordClient,
  createDiscordRest,
  verifyApplication,
} from './discord/client.js';
import { wireDiscordEvents } from './discord/events.js';
import { runBot } from './discord/lifecycle.js';
import { OperationError, reportFailure } from './errors.js';
import { collectInventory } from './inventory/discord-inventory.js';
import { saveInventory } from './inventory/output.js';
import { createLogger } from './logger.js';
import { createNotificationTransport } from './notifications/discord.js';
import { createNotificationStore } from './notifications/store.js';
import { runNotificationWorker } from './notifications/worker.js';
import { parseRoleInventory } from './role-sync/config.js';
import { createRoleSyncDiscord } from './role-sync/discord.js';
import { createRoleSyncStore } from './role-sync/store.js';
import { runRoleSync } from './role-sync/worker.js';

async function main(): Promise<void> {
  let logger = createLogger('info', process.env.DISCORD_TOKEN?.trim() ?? '');
  const controller = new AbortController();
  const shutdown = (signal: NodeJS.Signals) => {
    logger.log('info', 'process.shutdown_requested', { signal });
    controller.abort();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  try {
    const [mode, ...extra] = process.argv.slice(2);
    if (
      extra.length ||
      (mode !== undefined && mode !== 'inventory' && mode !== '--check-config')
    ) {
      throw new OperationError('invalid_mode');
    }
    const config = loadConfig(process.env);
    logger = createLogger(config.logLevel, config.token);

    let roleMapping;
    if (config.roleSync) {
      try {
        roleMapping = parseRoleInventory(
          await readFile(
            config.roleSync.settings.DISCORD_ROLE_SYNC_INVENTORY_FILE,
            'utf8',
          ),
          config.guildId,
          config.rolePolicy.rpRoleIds,
          config.rolePolicy.staffRoleIds,
        );
      } catch {
        if (mode === '--check-config')
          throw new ConfigurationError(['DISCORD_ROLE_SYNC_INVENTORY_FILE']);
        logger.log('error', 'role_sync.inventory_rejected');
      }
    }
    if (mode === '--check-config') {
      logger.log('info', 'configuration.valid');
      return;
    }

    const { signal } = controller;
    const rest = createDiscordRest(config.token);
    if (mode === 'inventory') {
      const inventory = await collectInventory(
        rest,
        config.applicationId,
        config.guildId,
        signal,
      );
      signal.throwIfAborted();
      const path = await saveInventory(inventory);
      logger.log('info', 'inventory.saved', { path });
      return;
    }

    await verifyApplication(rest, config.applicationId, signal);
    signal.throwIfAborted();
    const client = createDiscordClient(signal);
    wireDiscordEvents(client, config.guildId, logger);
    const notifications = config.notifications;
    if (!notifications && config.notificationsRequested) {
      logger.log('warn', 'notifications.writes_disabled');
    }
    const roleSync = config.roleSync;
    const mapping = roleMapping;
    await runBot(client, config.token, signal, async (workerSignal) => {
      const tasks: Promise<void>[] = [];
      const observer = config.boostObservation;
      if (observer)
        tasks.push(
          (async () => {
            try {
              const ca = observer.caFile
                ? await readFile(observer.caFile, 'utf8')
                : undefined;
              await runBoostObservation(
                { database: observer.database, ca, guild: config.guildId },
                rest,
                logger,
                workerSignal,
              );
            } catch {
              if (!workerSignal.aborted)
                logger.log('error', 'boost_observation.worker_unavailable');
            }
          })(),
        );
      if (notifications)
        tasks.push(
          (async () => {
            const ca = notifications.caFile
              ? await readFile(notifications.caFile, 'utf8')
              : undefined;
            const { store, close } = createNotificationStore(
              notifications.database,
              logger,
              ca,
            );
            try {
              const send = createNotificationTransport(
                config.token,
                notifications.campusUrl,
              );
              await runNotificationWorker(store, send, logger, workerSignal);
            } finally {
              await close();
            }
          })(),
        );
      if (roleSync && mapping)
        tasks.push(
          (async () => {
            const options = roleSync.settings;
            try {
              if (!client.isReady())
                await once(client, Events.ClientReady, {
                  signal: workerSignal,
                });
              if (!client.user || workerSignal.aborted) return;
              const ca = options.DISCORD_ROLE_SYNC_CA_FILE
                ? await readFile(options.DISCORD_ROLE_SYNC_CA_FILE, 'utf8')
                : undefined;
              const { store, close } = createRoleSyncStore(
                options.DISCORD_ROLE_SYNC_DATABASE_URL,
                logger,
                ca,
              );
              try {
                const discord = createRoleSyncDiscord(
                  config.token,
                  config.guildId,
                  client.user.id,
                );
                await runRoleSync(
                  store,
                  discord,
                  mapping,
                  roleSync.dryRun,
                  options.DISCORD_ROLE_SYNC_INTERVAL_SECONDS * 1000,
                  logger,
                  workerSignal,
                );
              } finally {
                await close();
              }
            } catch {
              if (!workerSignal.aborted)
                logger.log('error', 'role_sync.worker_unavailable');
            }
          })(),
        );
      try {
        await Promise.all(tasks);
      } catch (error) {
        controller.abort();
        await Promise.allSettled(tasks);
        throw error;
      }
    });
  } catch (error) {
    if (
      controller.signal.aborted &&
      error instanceof Error &&
      error.name === 'AbortError'
    )
      return;
    reportFailure(logger, 'process.failed', error);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
  }
}

// Keep Node's fallback fatal path from printing arbitrary third-party error payloads.
process.on('uncaughtException', () => {
  writeSync(2, '{"level":"error","event":"process.uncaught_exception"}\n');
  process.exit(1);
});

await main();
