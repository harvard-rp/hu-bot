import { z } from 'zod';
import { parseDatabaseUrl } from '../notifications/config.js';

export const accessRoleKeys = ['access:pass_rp', 'access:no_sheet'] as const;

export const roleKeys = [
  'rp:student',
  'rp:teacher',
  'rp:staff_member',
  'rp:citizen',
  'house:adams',
  'house:cabot',
  'house:currier',
  'house:dunster',
  'house:eliot',
  'house:kirkland',
  'house:leverett',
  'house:lowell',
  'house:mather',
  'house:pforzheimer',
  'house:quincy',
  'house:winthrop',
  ...accessRoleKeys,
] as const;

const snowflake = z.string().regex(/^[1-9][0-9]{16,19}$/);
const mapping = z.record(
  z.enum(roleKeys),
  z.strictObject({
    id: snowflake,
    name: z.string().trim().min(1).max(100),
  }),
);
const inventory = z.strictObject({
  guildId: snowflake,
  roles: mapping,
  protectedIds: z.array(snowflake).min(1),
});
export type RoleInventory = z.output<typeof inventory>;

const roleNames = {
  'rp:student': ['eleve', 'eleves'],
  'rp:teacher': ['professeur', 'professeurs'],
  'rp:staff_member': ['personnel', 'personnel de l universite'],
  'rp:citizen': ['citoyen', 'citoyens'],
  'access:pass_rp': ['pass rp'],
  'access:no_sheet': ['sans fiche'],
} as const;

export function matchesRoleKey(key: (typeof roleKeys)[number], name: string) {
  const label = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (key in roleNames)
    return (
      roleNames[key as keyof typeof roleNames] as readonly string[]
    ).includes(label);
  const house = key.slice('house:'.length);
  return (
    label === house || label === `house ${house}` || label === `${house} house`
  );
}

export function parseRoleInventory(
  raw: string,
  guild: string,
  allowed: ReadonlySet<string>,
  staff: ReadonlySet<string>,
) {
  const parsed = inventory.parse(JSON.parse(raw));
  const ids = roleKeys.map((key) => {
    const role = parsed.roles[key];
    if (!matchesRoleKey(key, role.name))
      throw new Error('Inventory name does not match RP role key');
    return role.id;
  });
  const protectedIds = new Set([...parsed.protectedIds, ...staff, guild]);
  if (
    parsed.guildId !== guild ||
    staff.size === 0 ||
    new Set(ids).size !== ids.length ||
    allowed.size !== ids.length ||
    ids.some((id) => !allowed.has(id) || protectedIds.has(id))
  )
    throw new Error('Role inventory does not match the reviewed allowlist');
  return parsed.roles;
}

export const roleSyncSchema = z.object({
  DISCORD_ROLE_SYNC_DATABASE_URL: z.string().transform((raw, ctx) => {
    const database = parseDatabaseUrl(raw);
    if (database && /^hu_role_sync_login(?:\.[a-z0-9]+)?$/.test(database.user))
      return database;
    ctx.addIssue({
      code: 'custom',
      message: 'A dedicated role-sync login is required',
    });
    return z.NEVER;
  }),
  DISCORD_ROLE_SYNC_CA_FILE: z
    .string()
    .startsWith('/')
    .optional()
    .or(z.literal('')),
  DISCORD_ROLE_SYNC_INVENTORY_FILE: z.string().startsWith('/'),
  DISCORD_ROLE_SYNC_INTERVAL_SECONDS: z
    .string()
    .regex(/^[0-9]+$/)
    .default('300')
    .transform(Number)
    .pipe(z.number().int().min(60).max(86400)),
});
export type RoleSyncDatabase = z.output<
  typeof roleSyncSchema
>['DISCORD_ROLE_SYNC_DATABASE_URL'];
