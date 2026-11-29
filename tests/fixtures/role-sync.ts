import type { RoleMapping } from '../../src/services/role-sync-policy.js';
import { roleKeys } from '../../src/role-sync/config.js';

export const guild = '990100000000000101';
export const bot = '990100000000000102';
export const owner = '990100000000000103';
export const target = '990100000000000001';
export const protectedRole = '990100000000000104';
const labels = ['Élève', 'Professeur', 'Personnel', 'Citoyen'];
export const mapping = Object.fromEntries(
  roleKeys.map((key, i) => [
    key,
    {
      id: String(990100000000001000n + BigInt(i)),
      name:
        labels[i] ??
        (key === 'access:pass_rp'
          ? 'Pass RP'
          : key === 'access:no_sheet'
            ? 'Sans Fiche'
            : `House ${key.slice(6)}`),
    },
  ]),
) as RoleMapping;

export function fakeDiscord(initial: string[] = []) {
  const held = new Set(initial);
  const botRole = '990100000000000105';
  const roles = [
    {
      id: guild,
      position: 0,
      name: '@everyone',
      permissions: '0',
      managed: false,
    },
    {
      id: protectedRole,
      position: 8,
      name: 'HRP',
      permissions: '0',
      managed: false,
    },
    {
      id: botRole,
      position: 10,
      name: 'Bot',
      permissions: '268435456',
      managed: true,
    },
    ...Object.values(mapping).map((r) => ({
      ...r,
      position: 2,
      managed: false,
      permissions: '0',
    })),
  ];
  let absent = false;
  let errorStatus = 0;
  let overrides: Array<{ type: number; id: string; allow: string }> = [];
  const mutations: Array<[string, string]> = [];
  const request: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.hostname !== 'discord.com')
      throw Error('Only simulated Discord is supported');
    if (options?.method === 'PUT' || options?.method === 'DELETE') {
      const id = url.pathname.split('/').at(-1);
      if (!id || !url.pathname.includes(`/members/${target}/roles/`))
        throw Error('Unexpected mutation');
      mutations.push([options.method, id]);
      if (errorStatus)
        return Response.json(errorStatus === 429 ? { retry_after: 120 } : {}, {
          status: errorStatus,
        });
      if (options.method === 'PUT') held.add(id);
      else held.delete(id);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith(`/members/${bot}`))
      return Response.json({ user: { id: bot, bot: true }, roles: [botRole] });
    if (url.pathname.endsWith(`/members/${target}`))
      return absent
        ? Response.json({ code: 10007 }, { status: 404 })
        : Response.json({ user: { id: target }, roles: [...held] });
    if (url.pathname.endsWith('/roles')) return Response.json(roles);
    if (url.pathname.endsWith('/channels'))
      return Response.json([{ permission_overwrites: overrides }]);
    if (url.pathname.endsWith(`/guilds/${guild}`))
      return Response.json({ id: guild, owner_id: owner });
    throw Error('Unexpected request');
  };
  return {
    request,
    held,
    mutations,
    roles,
    setAbsent: () => {
      absent = true;
    },
    failWith: (status: number) => {
      errorStatus = status;
    },
    setOverrides: (values: typeof overrides) => {
      overrides = values;
    },
  };
}
export const summary = () => ({
  planned: {},
  applied: 0,
  unavailable: 0,
  blocked: 0,
});
