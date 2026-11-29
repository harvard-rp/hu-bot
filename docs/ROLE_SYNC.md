# RP and House role reconciliation

The disabled-by-default worker periodically scans registered PostgreSQL players through two functions in the private `role_sync` schema. The worker applies a single-role PUT or DELETE after a new SQL read and a fresh Discord snapshot. A valid plan includes exactly one access key. Hold Pass RP if at least one approved, active, non-archived character exists, or Sans Fiche otherwise. The worker removes the obsolete access role before adding its replacement, and skips the grant if the removal is blocked. An incomplete or mixed-version projection blocks reconciliation for that player. Roles outside the map remain outside this worker's control. An absent member is retried during a later cycle. On restart the worker starts a fresh scan and recomputes differences from Discord, including after an ambiguous mutation response.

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
| `DISCORD_RP_ROLE_IDS`                | Independent allowlist containing exactly the eighteen IDs in the map.                          |
| `DISCORD_STAFF_ROLE_IDS`             | Nonempty list of protected HRP IDs, disjoint from the role map.                                |

Build the bot and derive a draft map offline from a current private guild inventory.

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

## Netflux access-role cutover

1. Keep the existing Compose project and notification service configuration. Record the running revision and retain the private 16-role map and environment for rollback. Pause only role sync using `DISCORD_ROLE_SYNC_ENABLED=false` and recreate the bot service. An in-flight change may finish on shutdown.
2. Verify a current read-only inventory against the approved guild. Match Pass RP and Sans Fiche independently by the exact approved Discord IDs, names, position below the bot, unmanaged status, guild permissions and channel overrides. Confirm that neither is a bot or protected role and review the pilot member's hierarchy. Derive a new private map with the generator above. Add only the two verified IDs to the existing allowlist and keep the protected HRP list. Mount the new map read-only.
3. After separate authorization, apply the API access migration while sync is paused and build the matching bot revision. Configure `DISCORD_ROLE_SYNC_ENABLED=true` and `DISCORD_ROLE_SYNC_DRY_RUN=true`. Keep the other service flags and credentials. Validate the mounted config and recreate only the existing bot service.

   ```sh
   docker compose config --quiet
   docker compose build bot
   docker compose run --rm --no-deps -T bot node dist/index.js --check-config
   docker compose up -d --no-deps --force-recreate bot
   docker compose logs --tail=100 bot
   ```

4. With only approved recette participants enrolled, compare dry-run counts to the independently recorded pilot baseline. Test both transitions in the Digital Campus: first eligible approval plans `remove:access:no_sheet` and `add:access:pass_rp`; loss of the last eligible character plans the reverse. A refusal or archived sheet by itself should leave Sans Fiche in place. Check cumulative Houses and RP roles and absence of changes for accounts outside recette. Use a single pilot during an attribution check so aggregate counters are attributable to that review. Investigate any blocked or unexpected result.
5. After staff approval, set `DISCORD_ROLE_SYNC_DRY_RUN=false` and recreate the bot with the global write gate enabled. Confirm the pilot first and recheck convergence on the next scan. If an incident occurs, switch role sync off and recreate the bot. Leave notifications configured as before. To restore the prior sync behavior, coordinate restoration of the previous API projection, bot revision and private map before resuming. Disabling sync does not undo changes already applied.

## Future general opening

Keep the explicit recette policy for this release. General opening needs a separately reviewed admission and enrolment change. Establish the registered, linked target population, validate inventory and permissions, then simulate and review the projected adds and removals in batches. Expand the rollout gradually with a stop condition and an operator review of unexpected deltas. Keep existing HRP and other out-of-scope Discord roles, retain queue and notification state, and leave unregistered Discord members untouched. No guild-wide reset or default mass assignment is part of this cutover.
