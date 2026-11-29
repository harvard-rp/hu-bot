# Discord boost observation

Set `DISCORD_BOOST_OBSERVATION_ENABLED=true` with a verified-TLS `DISCORD_BOOST_OBSERVATION_DATABASE_URL` for the separately provisioned `hu_boost_observation_login`. If required, mount the PostgreSQL CA and set `DISCORD_BOOST_OBSERVATION_CA_FILE` to its absolute container path. The flag defaults off and is independent of Discord writes, notification delivery and role sync.

The observer uses targeted Get Guild Member requests and writes only status observations. It checks the identity in the response. A valid timestamp indicates boosting, explicit null indicates no observed boost, and Discord Unknown Member indicates absence. Omitted, invalid or unavailable responses do not change the last known signal. The Discord REST client's rate-limit handling is retained. Database errors or Discord outages defer remaining work until the next cycle. Summaries contain only aggregate observation counts.

PostgreSQL only exposes linked, admitted players in staff recette. The dedicated consumer can page candidates and record timestamped signals. It cannot alter confirmed counts, access notification leases, administer the Boosters role or expand the RP role-sync pilot.
