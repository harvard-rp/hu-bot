# Discord notification delivery

The worker uses the [HU-010A contract](https://github.com/harvard-rp/hu-api/blob/69c8564ab610d96aba405362c1d1443efd108bbb/docs/NOTIFICATIONS.md). PostgreSQL controls admission, queue eligibility, leases, retries, and terminal outcomes. The worker claims one delivery at a time, commits, sends a generic French DM, then acknowledges the original lease in a separate read-committed transaction. The only application SQL calls are `notification_dispatch.claim_discord` and `notification_dispatch.finish_discord`.

The message links to the configured Digital Campus. It includes no character details or staff feedback and disables all mentions. The event UUID bytes encode to a 22-character base64url nonce without padding. Create Message uses `enforce_nonce`. Discord only remembers a nonce for a short period, so a retry can still duplicate a message after ambiguous confirmation or a crash.

| Condition                                               | Handling                                                                                                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discord returns a message ID                            | Finish as `sent`.                                                                                                                                                                                |
| Closed DMs, unavailable recipient or no mutual server   | Finish as `permanent`.                                                                                                                                                                           |
| Network failure, timeout, 5xx or missing confirmation   | Finish as `retry`. PostgreSQL schedules backoff.                                                                                                                                                 |
| Discord 429                                             | Round up the reported delay with a one-second minimum. Pause all local polling, including for global limits. SQL gets at most 86,400 seconds. Without valid delay hints the pause is 60 seconds. |
| Invalid credentials or another unexpected HTTP response | Finish as `retry` and stop taking new leases until restart. Fix the cause before restarting.                                                                                                     |
| Stale finish or lost acknowledgment                     | Leave retries to the queue. Do not send again from the same lease.                                                                                                                               |
| SIGTERM or SIGINT                                       | Stop taking new work, finish a bounded in-flight send and its acknowledgment, then close the dedicated pool. An unused lease can expire and become eligible again.                               |

One worker issues at most two Discord requests per delivery and waits at least a second between deliveries. A single 10-second deadline covers both requests. The worker skips a lease without enough remaining time. It also honors an exhausted route's reset hint before polling again. Operate one sender per bot token. Concurrent workers coordinate leases in PostgreSQL, while Discord cooldowns are process-local and are reset by a restart. The backend may still deliver work leased before a recette mode or admission change.

Logs record fixed event names and cumulative per-process counters in `notifications.summary` about once a minute and at shutdown. Look for `notifications.claim_failed`, `notifications.finish_failed`, `notifications.rate_limited`, and `notifications.transport_blocked`. Counts cover confirmed queue outcomes, stale and deferred leases, database errors and blocked transport. The logs omit recipients, event IDs, credentials, message bodies and lease tokens.

## Configuration

| Variable                             | Value                                                                                                                                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_NOTIFICATIONS_ENABLED`      | Defaults to `false`. Set to `true` only for an authorized rollout.                                                                                               |
| `DISCORD_WRITES_ENABLED`             | Existing global Discord write gate. Must also be `true` for DMs.                                                                                                 |
| `DISCORD_NOTIFICATIONS_DATABASE_URL` | Dedicated PostgreSQL login URL with percent-encoded credentials. TLS verification is always enabled. The only optional query parameter is `sslmode=verify-full`. |
| `DISCORD_NOTIFICATIONS_CA_FILE`      | Optional absolute path to a verified PostgreSQL server CA PEM inside the container. Otherwise Node.js uses its normal CA trust.                                  |
| `DISCORD_NOTIFICATIONS_CAMPUS_URL`   | HTTPS campus URL without credentials, query or fragment.                                                                                                         |

With either gate off, the bot opens no notification database connection and performs no notification writes. Normal gateway and inventory behavior remains available. The `--check-config` mode validates syntax and exits offline. Place secrets in the existing private `.env` or the host's secret store. Never print full Compose configuration where credentials could be retained.

## Provision the PostgreSQL login

After the backend migration has been applied to the intended environment and rollout is authorized, a database operator with role-management privileges can run the following in a protected administrative session. Substitute the actual database name when granting CONNECT.

```sql
CREATE ROLE hu_bot_notification_login
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT CONNECT ON DATABASE postgres TO hu_bot_notification_login;
GRANT hu_notification_consumer TO hu_bot_notification_login WITH INHERIT FALSE, SET TRUE;
SET password_encryption = 'scram-sha-256';
```

Set a generated password with interactive `\password hu_bot_notification_login` in psql. Use the technical login in the bot DSN. Grant no other role, schema, function or table privileges to that login. Never give the bot administrative credentials or a Supabase service key. The application assumes `hu_notification_consumer` with `SET LOCAL ROLE` in both transactions.

Use the direct database endpoint when reachable from Netflux. On an IPv4-only host, the [Supabase session pooler](https://supabase.com/docs/guides/database/connecting-to-postgres#shared-pooler-session-mode) is an alternative. Copy its hostname and port from the target project and use `hu_bot_notification_login.<project-ref>` as the user when the pooler requires the project suffix. Keep hostname verification enabled in either setup. For a custom CA, obtain the authoritative certificate through the database operator and mount the file read-only and readable by container UID 1000.

## Netflux rollout

This procedure assumes the existing Docker Compose checkout on the Netflux host. It is for an authorized operator after code review and backend provisioning.

1. Record the current bot revision and keep a private copy of its configuration. Use the existing Compose project and bot service so the same application token only has one active sender.
2. Prepare the reviewed revision with both flags off. Build and check the image locally on the host with the commands below. The check does not open a database or Discord connection.
3. Supply the dedicated database URL and the authorized Digital Campus URL in the protected service environment. If a custom CA is needed, add a read-only bind mount in the host's Compose override and set the CA path to its container location. Confirm outbound DNS, PostgreSQL TLS to the chosen hostname and port, and Discord HTTPS/Gateway reachability. No inbound port is needed.
4. When authorized, set both flags to `true`, run the offline config check again, and recreate the existing bot service. Confirm readiness, worker start and aggregate queue outcomes using the private operator logs. Keep the container non-root, root filesystem read-only and existing capability restrictions in place. Allow the configured 45-second shutdown grace.
5. To stop delivery, set `DISCORD_NOTIFICATIONS_ENABLED=false` and recreate the service. For full rollback, restore the previous reviewed revision and its private configuration and recreate the service. An in-flight DM may complete during shutdown and the backend keeps any outstanding deliveries. Leave Discord delivery off until the queue and rollout have been reviewed.

```sh
docker compose config --quiet
docker compose build bot
docker compose run --rm --no-deps -T bot node dist/index.js --check-config
# After separate approval and configuration
docker compose up -d --no-deps --force-recreate bot
docker compose logs --tail=50 bot
```

## Local verification

Use the normal offline tests with `pnpm test`. For the PostgreSQL integration suite, install PostgreSQL 17+ binaries, OpenSSL and the project dependencies. Point `HU_API_DIR` to a local hu-api clone containing the pinned contract revision.

```sh
HU_API_DIR=/path/to/hu-api pnpm test:integration
```

Set `PG_BIN_DIR` if `pg_config --bindir` does not resolve the installed server binaries. The runner creates and removes a loopback-only cluster, generates its own TLS certificate, and applies the pinned backend migrations over minimal local Auth fixtures. The bot connects with the restricted login. Discord responses are simulated throughout.

## HU-010A.4 contract and presentation

Deploy `20261129140000_notification_audiences.sql` before starting this worker. Claims use `claim_discord_v2`. Finish arguments and grant setup are unchanged. The first finish argument and nonce source are the delivery UUID, which stays unchanged for legacy owner deliveries. Staff fan-out has a different UUID per recipient. Queries or canary policies must use the delivery UUID rather than the originating event ID.

Each personal event uses a French Crimson embed, timestamp and link to the character sheet. Staff alerts link to the review or reopening interface. Only the kind, recipient, timestamp, character UUID and delivery controls are supplied to the worker. The embed does not contain character content, staff feedback or decision rationale. Discord may complete an already leased send after access is revoked.

Run the PostgreSQL integration tests against a local backend checkout that includes the audience migration. The runner uses its HEAD by default. Set `HU_API_REF` to select a different local commit.
