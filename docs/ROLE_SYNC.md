# RP and House role reconciliation

The disabled-by-default worker periodically scans registered PostgreSQL players through two functions in the private `role_sync` schema. The worker applies a single-role PUT or DELETE after a new SQL read and a fresh Discord snapshot. An empty desired set removes only mapped RP roles. Roles outside the map remain outside this worker's control. An absent member is retried during a later cycle. On restart the worker starts a fresh scan and recomputes differences from Discord, including after an ambiguous mutation response.

Each mutation checks the current guild, the recipient and bot role hierarchy, the bot's effective role-management permission, role ID and exact inventory name, managed status and role tags. An independent semantic name check prevents an arbitrary role such as Direction from being mapped to a player role. An explicit protected inventory restricts all HRP and integration roles. Guild permissions and visible channel overrides of a mapped role must stay within the ordinary participation allowlist. Elevated or unknown permission bits cause a skip. The operator must resolve unexpected inventory differences through the staff review process. This application does not change the role hierarchy, permissions, channel overwrites or guild settings.

Discord requests are paced and a rate-limit response suspends the scan for at least the supplied cooldown. Failures or shutdowns stop the current work and the next scan reconciles drift. The two services cannot make an atomic cross-system transaction, so a change immediately after a snapshot can require the next pass. Run one role-sync process per guild. Run the regular notification consumer in the existing process as before. The role-sync worker uses a distinct SQL connection pool, has no notification lease access and records only aggregate fields.

## Configuration

| Variable                             | Use                                                                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `DISCORD_ROLE_SYNC_ENABLED`          | Defaults to `false`.                                                                           |
| `DISCORD_ROLE_SYNC_DRY_RUN`          | Defaults to `true`. Real mode additionally requires `DISCORD_WRITES_ENABLED=true`.             |
| `DISCORD_ROLE_SYNC_DATABASE_URL`     | TLS-verified DSN for `hu_role_sync_login`. Use a separate login and secret from notifications. |
| `DISCORD_ROLE_SYNC_CA_FILE`          | Absolute container path to the database CA PEM if required.                                    |
| `DISCORD_ROLE_SYNC_INVENTORY_FILE`   | Absolute container path to the reviewed private guild role map.                                |
| `DISCORD_ROLE_SYNC_INTERVAL_SECONDS` | Default 300. Valid range 60–86400.                                                             |
| `DISCORD_RP_ROLE_IDS`                | Independent allowlist containing exactly the sixteen IDs in the map.                           |
| `DISCORD_STAFF_ROLE_IDS`             | Nonempty list of protected HRP IDs, disjoint from the role map.                                |

Build the bot and derive a draft map offline from the original private HU-008A snapshot.

```sh
pnpm build
node scripts/prepare-role-sync-inventory.mjs /private/HU-008A/guild.json /private/role-sync-map.json
```

The generator requires exactly one manageable candidate per key, a known semantic label and a distinct ID. It marks other inventory roles protected. The runtime repeats the reviewed-name check against current Discord data. If a label is ambiguous or has changed, stop activation for review. Do not guess based on similarity. Never commit inventory identifiers or publish dry-run transcripts containing private configuration.

Use `--check-config` to validate the private map offline once mounted. In dry-run, `role_sync.summary` reports counts for keys such as `add:rp:student` and `remove:house:cabot` and the blocked or absent totals. It sends no role mutations. Review the plan before enabling real synchronization. To stop sync, disable its flag and recreate the existing bot service. In-flight Discord requests may finish. The notification flags are independent.

## Verification

Run `pnpm test`, then `HU_API_DIR=/path/to/hu-api pnpm test:role-sync:integration` with PostgreSQL 17 binaries and OpenSSL. Point `HU_API_REF` to a commit including the role-sync migration. Simulated Discord accepts or rejects requests while the dedicated login reads an actual TLS PostgreSQL fixture. The original notification integration test runs with `pnpm test:integration`.

## Recette rollout

Apply the backend recette scope migration before enabling this worker. The database pages only linked, admitted and explicitly enrolled accounts in `staff` mode. An account leaving this scope is skipped even if pagination already returned it. Enrol one test account and observe the dry-run, then expand the scope account by account. Removing enrolment leaves existing Discord roles in place.

The inventory generator accepts exact normalized labels, including the plural French RP names, `Personnel de l’Université` and the catalogue House name before or after `House`. Decorations and styled characters are normalized. Similar names, such as parent roles, do not match. IDs, privileged-role checks and hierarchy restrictions remain mandatory.
