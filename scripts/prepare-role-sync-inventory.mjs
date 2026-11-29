import process from 'node:process';
import { hasOnlyParticipationPermissions } from '../dist/services/role-sync-policy.js';
import { readFile, writeFile } from 'node:fs/promises';
import {
  matchesRoleKey,
  parseRoleInventory,
  roleKeys,
} from '../dist/role-sync/config.js';

const [source, destination, ...extra] = process.argv.slice(2);
if (!source || !destination || extra.length) {
  process.stderr.write(
    'Usage: node scripts/prepare-role-sync-inventory.mjs private-HU-008A-guild.json new-private-role-map.json\n',
  );
  process.exit(2);
}

try {
  const inventory = JSON.parse(await readFile(source, 'utf8'));
  if (
    inventory.schemaVersion !== 1 ||
    !Array.isArray(inventory.roles) ||
    !Array.isArray(inventory.bot?.assignedRoleIds)
  )
    throw new Error('Unsupported inventory');
  const selected = roleKeys.map((key) => {
    const candidates = inventory.roles.filter(
      (role) => typeof role.name === 'string' && matchesRoleKey(key, role.name),
    );
    const [role] = candidates;
    if (
      candidates.length !== 1 ||
      !role ||
      role.managed !== false ||
      role.technicallyManageable !== true ||
      !/^[0-9]+$/.test(role.permissions?.bitfield ?? '') ||
      !hasOnlyParticipationPermissions(BigInt(role.permissions.bitfield)) ||
      inventory.bot.assignedRoleIds.includes(role.id)
    ) {
      process.stderr.write(
        `Cannot attest role ${key}: missing, ambiguous or unmanaged by policy.\n`,
      );
      throw new Error('Role selection failed');
    }
    return [key, { id: role.id, name: role.name }];
  });
  const roleIds = new Set(selected.map(([, role]) => role.id));
  const protectedIds = inventory.roles
    .filter((role) => !roleIds.has(role.id))
    .map((role) => role.id);
  const map = JSON.stringify(
    {
      guildId: inventory.guild.id,
      roles: Object.fromEntries(selected),
      protectedIds,
    },
    null,
    2,
  );
  parseRoleInventory(map, inventory.guild.id, roleIds, new Set(protectedIds));
  await writeFile(destination, map + '\n', { flag: 'wx', mode: 0o600 });
  process.stdout.write(
    'Draft private mapping created. Operator review is required before deployment.\n',
  );
} catch {
  process.stderr.write(
    'Unable to produce a private role mapping from the inventory.\n',
  );
  process.exitCode = 1;
}
