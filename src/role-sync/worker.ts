import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../logger.js';
import {
  roleChangeAllowed,
  type RoleMapping,
} from '../services/role-sync-policy.js';
import { accessRoleKeys, roleKeys } from './config.js';
import { DiscordSyncError, type RoleSyncDiscord } from './discord.js';
import type { RoleSyncStore } from './store.js';

type Summary = {
  planned: Record<string, number>;
  applied: number;
  unavailable: number;
  blocked: number;
};

function action(
  desired: readonly string[],
  current: readonly string[],
  key: string,
  role: string,
) {
  const wants = desired.includes(key);
  return wants === current.includes(role)
    ? undefined
    : wants
      ? 'add'
      : 'remove';
}

function accessKey(keys: readonly string[], mapping: RoleMapping) {
  const [pass, noSheet] = accessRoleKeys;
  const hasPass = keys.includes(pass);
  if (
    hasPass === keys.includes(noSheet) ||
    keys.some((key) => !Object.hasOwn(mapping, key))
  )
    return;
  return hasPass ? pass : noSheet;
}

export async function reconcilePlayer(
  player: { player_id: string; discord_id: string },
  store: RoleSyncStore,
  discord: RoleSyncDiscord,
  mapping: RoleMapping,
  dryRun: boolean,
  summary: Summary,
  signal: AbortSignal,
) {
  const initial = await store.desired(player.player_id);
  const wantedAccess = initial && accessKey(initial.role_keys, mapping);
  if (!initial || initial.discord_id !== player.discord_id || !wantedAccess) {
    summary.blocked++;
    return;
  }
  const target = await discord.member(player.discord_id, signal);
  if (!target || target.user.bot) {
    summary.unavailable++;
    return;
  }
  const [pass, noSheet] = accessRoleKeys;
  const obsoleteAccess = wantedAccess === pass ? noSheet : pass;
  let plannedAccessRemoval: string | undefined;
  for (const key of [
    obsoleteAccess,
    wantedAccess,
    ...roleKeys.filter((key) => key !== pass && key !== noSheet),
  ]) {
    const role = mapping[key];
    if (!action(initial.role_keys, target.roles, key, role.id)) continue;
    // Neither Discord role metadata nor character eligibility is cached across writes.
    const state = await discord.snapshot(player.discord_id, signal);
    if (!state) {
      summary.unavailable++;
      return;
    }
    const latest = await store.desired(player.player_id);
    if (
      !latest ||
      latest.discord_id !== player.discord_id ||
      accessKey(latest.role_keys, mapping) !== wantedAccess
    ) {
      summary.blocked++;
      return;
    }
    const change = action(latest.role_keys, state.memberRoles, key, role.id);
    if (!change) continue;
    // Revoke the obsolete access role before granting its replacement.
    if (
      (key === wantedAccess &&
        state.memberRoles.includes(mapping[obsoleteAccess].id) &&
        plannedAccessRemoval !== obsoleteAccess) ||
      !roleChangeAllowed(role, state)
    ) {
      summary.blocked++;
      continue;
    }
    const label = `${change}:${key}`;
    summary.planned[label] = (summary.planned[label] ?? 0) + 1;
    if (dryRun) {
      if (key === obsoleteAccess) plannedAccessRemoval = obsoleteAccess;
      continue;
    }
    try {
      await discord.change(
        player.discord_id,
        role.id,
        change === 'add',
        signal,
      );
      summary.applied++;
    } catch (error) {
      if (!(error instanceof DiscordSyncError)) throw error;
      if (error.status === 404) {
        summary.unavailable++;
        return;
      }
      if (error.status !== 403) throw error;
      summary.blocked++;
      return;
    }
  }
}

export async function runRoleSync(
  store: RoleSyncStore,
  discord: RoleSyncDiscord,
  mapping: RoleMapping,
  dryRun: boolean,
  intervalMs: number,
  logger: Logger,
  signal: AbortSignal,
) {
  let after: string | null = null;
  while (!signal.aborted) {
    let delay = intervalMs;
    const summary: Summary = {
      planned: {},
      applied: 0,
      unavailable: 0,
      blocked: 0,
    };
    try {
      for (;;) {
        signal.throwIfAborted();
        const players = await store.page(after);
        if (!players.length) {
          after = null;
          break;
        }
        for (const player of players) {
          signal.throwIfAborted();
          try {
            await reconcilePlayer(
              player,
              store,
              discord,
              mapping,
              dryRun,
              summary,
              signal,
            );
          } catch (error) {
            if (
              !(error instanceof DiscordSyncError) ||
              ![403, 404].includes(error.status)
            )
              throw error;
            summary.blocked++;
          }
          after = player.player_id;
        }
      }
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof DiscordSyncError && error.status === 429) {
        delay = Math.max(intervalMs, error.delayMs);
        logger.log('warn', 'role_sync.rate_limited');
      } else {
        logger.log('warn', 'role_sync.cycle_interrupted');
      }
    } finally {
      logger.log('info', 'role_sync.summary', {
        dry_run: dryRun,
        applied: summary.applied,
        blocked: summary.blocked,
        unavailable: summary.unavailable,
        ...summary.planned,
      });
    }
    const deadline = Date.now() + delay;
    while (!signal.aborted && deadline > Date.now())
      await sleep(Math.min(60_000, deadline - Date.now()), undefined, {
        signal,
      }).catch((error) => {
        if (!signal.aborted) throw error;
      });
  }
}
