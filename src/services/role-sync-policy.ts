import { PermissionFlagsBits as P } from 'discord-api-types/v10';
import type { RoleInventory } from '../role-sync/config.js';
import {
  compareRolePositions,
  isTechnicallyManageable,
  type Role,
} from './role-policy.js';

export interface GuildRole extends Role {
  name: string;
  permissions: string;
  tagged: boolean;
}

const participation =
  P.ViewChannel |
  P.SendMessages |
  P.ReadMessageHistory |
  P.AddReactions |
  P.EmbedLinks |
  P.AttachFiles |
  P.UseExternalEmojis |
  P.UseExternalStickers |
  P.Connect |
  P.Speak |
  P.UseVAD |
  P.SendMessagesInThreads |
  P.UseApplicationCommands |
  P.ChangeNickname;

export function hasOnlyParticipationPermissions(bits: bigint) {
  return (bits & ~participation) === 0n;
}

type Snapshot = {
  guild: string;
  owner: string;
  member: string;
  roles: readonly GuildRole[];
  botRoles: readonly string[];
  memberRoles: readonly string[];
  roleOverrides: ReadonlyMap<string, bigint>;
};
export type RoleMapping = RoleInventory['roles'];

export function roleChangeAllowed(
  target: RoleMapping[keyof RoleMapping],
  state: Snapshot,
) {
  if (state.owner === state.member) return false;
  const roles = new Map(state.roles.map((r) => [r.id, r]));
  const role = roles.get(target.id);
  const everyone = roles.get(state.guild);
  const botRoles = state.botRoles.map((id) => roles.get(id));
  const memberRoles = state.memberRoles.map((id) => roles.get(id));
  if (
    !role ||
    !everyone ||
    botRoles.some((r) => !r) ||
    memberRoles.some((r) => !r) ||
    role.name !== target.name ||
    role.tagged ||
    state.botRoles.includes(role.id) ||
    /(?:\b(?:hrp|admin\w*|moderat\w*|bots?|boost(?:ers?)?|@everyone)\b)/i.test(
      role.name,
    )
  )
    return false;
  if (
    !hasOnlyParticipationPermissions(
      BigInt(role.permissions) | (state.roleOverrides.get(role.id) ?? 0n),
    )
  )
    return false;

  const top = (items: readonly (GuildRole | undefined)[]) =>
    items.reduce<GuildRole>(
      (a, b) => (b && compareRolePositions(a, b) < 0 ? b : a),
      everyone,
    );
  const highestRole = top(botRoles);
  const permissions = botRoles.reduce(
    (bits, entry) => bits | BigInt(entry?.permissions ?? '0'),
    BigInt(everyone.permissions),
  );
  return (
    compareRolePositions(highestRole, top(memberRoles)) > 0 &&
    isTechnicallyManageable(role, {
      guildId: state.guild,
      highestRole,
      canManageRoles: (permissions & (P.ManageRoles | P.Administrator)) !== 0n,
    })
  );
}
