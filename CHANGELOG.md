# Changelog

## Unreleased
- **Held connections no longer come from the pool.** Fix: `databaseExclusive`, `PgByteStore.exclusive` and the
  claims listener held a pool connection while their work queried through the same pool, so enough of them at once
  (five in the tests) took every connection and the server froze, every request and `stop` waiting for ever; the CI's
  server tests timed out on it in a different file each run. `ownConnection` opens a connection outside the pool for
  them. Test: `src/db/schemaScope.test.ts` (three locks over a pool of one).
- **Migrations can be Node modules.** `migrate` runs `NNNN_name.mjs` files beside `.sql` ones, in order: it imports
  the module and awaits `up(client)` inside the migration's transaction, so a data move that needs code (rewriting JSON
  that SQL cannot reach) is a numbered migration. Test: `src/db/migrate.test.ts`.
- **`PgEdgeRecordStorage` claims unique lookup keys atomically.** Fix: migration 0003 adds `lookup_claim` (lookup
  name, key, address, until), which a server writes, since it may only read `state_lookup`. `claim` inserts a
  change's keys in one statement, all or none, taking over another address's claim only once it has lapsed (a minute),
  so of two claims at once from any server one succeeds and the other answers the lookup's name (`LookupTaken` in the
  records). `release` gives an address's claims up. Test: `src/state/edgeRecords.test.ts` (two owners claiming one
  key at once; a failed write freeing its claim).
- **The edge's tables become state.** `edge-migrations/`, `STATENET_EDGE_MIGRATIONS` and the edge's Postgres stores
  are deleted; the edge's records are state (docs/design/edge-state.md). Migration 0002 makes `statenet_owner` a table
  (number, kind, id, workspace id, name) with the numbers the view had, adds `state_lookup`, and moves
  `statenet_namespace`, `owner_key` and `chat_entry` into the statenet's migrations. `PgEdgeRecordStorage` reads an
  owner's records and lookups; `PgDirectory` writes an edge namespace's lookups in its save (`writeLookups`).
  `./edge` keeps `Chats`, `OwnerKeys`, `StateHeads`, `PgPendingRequests`, `databaseExclusive`, the stores' ports
  (`pgWorkspaceRows`, `pgRetentionRows`, `pgAppMoveRows`). Breaking. Tests: `src/state/nodeStores.test.ts` and statenet-server's route tests.
- **Budgets by workspace; the beta is gone.** `Budgets.check(userId, workspaceId)` holds an own app's turn to the
  person's credit and an org app's to the daily and monthly limits; `spent` answers `{ today, own, month, credit }`;
  `charge` without a workspace is the person's own. `Admin.people` has no beta place and counts only own spend.
  `src/edge/beta/` (`Beta`, `betaTaken`) is removed. Breaking. Test: `src/edge/agent/Budgets.test.ts`.
- **The workspace kind `own`.** The edge baseline's `workspace_kind_check` and `workspace_check` take `own`
  instead of `personal` (reset the database). Breaking. Covered by statenet-server's route tests.
- **The permission kinds `data` and `created`.** The edge baseline's `permission_kind_check` takes them (reset the
  database), for record and field rights. Covered by statenet-server's `src/server/recordRights.test.ts`.
- **Licensed under Apache-2.0 instead of MIT.** Apache-2.0 is as permissive as MIT and adds a patent grant. Releases
  before this one remain under MIT.
- **The pack licences.** `PackLicences` keeps the packs each owner bought or leases in `pack_licence` (a new table in
  the edge baseline), one row per checkout session; a lease ends with its subscription, also when the end comes first, and a sale when its
  payment is refunded (`payment_intent`). The lookups compare `owner_id` as a uuid, so they use the index. Covered by statenet-server's
  `src/billing/billing.test.ts` ("Buying and leasing a pack").
- **Fix: an app move copies the bytes its logged changes refer to.** `AppMoves` reads byte references from
  `state_change` beside `state_node`, so undo and catch-up after a move find their bytes. Covered by statenet-server's
  `src/orgs/orgs.test.ts`.
- **Breaking. The edge baseline no longer inserts the system and seed owners.** `statenet_system_owner` is filled at
  each server start from statenet's `SYSTEM_OWNERS`, so a new seed owner reaches a database migrated before it (the
  2026-12-09 deploy crash-looped on owner 6). Covered by statenet-server's `src/storage/ownerNumbers.test.ts`.
- **A state write is a few statements, not two per row.** `PgStateStore.write` deletes, upserts and logs each
  revision's rows in one statement apiece (`json_to_recordset`). A fresh database's first start, which installs
  every seed owner, fell from about 470 s to 180 s. Tests: `src/state/state.test.ts`, `src/state/seed.test.ts`.
- **`PgByteStore` replaces `PgStreamStore`.** The warm byte store over the `stream` and `stream_chunk` tables
  (names kept, no migration) implements state-sync's `ByteStore`. Breaking: `PgStreamStore` is removed.
  Tests: `src/state/bytes.test.ts`.
- **Owner 9, the scene org, is a system owner.** `edge-migrations/0001_edge.sql` names it beside the shapes org.
  Covered by statenet-server's `src/storage/ownerNumbers.test.ts`.
- **The images org's owner number.** The edge migration numbers workspace `00000000-0000-4000-8000-000000000008`
  "Images" as owner 8. Tests: statenet-server `src/storage/ownerNumbers.test.ts`.
- **Owner 7, the icons org, is a system owner.** `edge-migrations/0001_edge.sql` names it beside the shapes org. Covered by statenet-server's `ownerNumbers.test.ts`.
- **Owner 6, the shapes org, is a system owner.** `edge-migrations/0001_edge.sql` names it beside the theme org.
  Covered by statenet-server's `src/storage/ownerNumbers.test.ts`.
- **The claims report names the namespace still held.** "Namespace still held by another server" carries its
  address beside the node and the wait.
- **`PgOwnershipStore.renew` renews every lease of a node in one statement**: `UPDATE … FROM unnest(addresses,
  epochs) … RETURNING address`, giving the addresses the node still owns. Magnetic's start never finished installing
  the library seed while each of its 2,523 namespaces renewed with its own UPDATE every few seconds. Breaking: the
  per-address `renew` is gone. Test: `directory.test.ts`.
- **The theme org is a system owner.** The baseline holds `Themes` at owner 5 (`…0005`) beside the library
  (docs/design/shared-themes.md). Covered by stateui-pg's `startEdge.test.ts`.
- **Advisory locks and notification channels are scoped to the schema.** Both belong to the whole database, so two
  schemas on one database (parallel test files in CI) waited on each other's `seed-owners`, `server-orgs` and
  authority locks and heard each other's claim notices. `schemaLock` mixes `current_schema()` into every lock key (the
  migrator, `databaseExclusive`, the stream store, accounts) and `schemaChannel`/`listenInSchema` name a channel per
  schema; `LocalClaims` uses them. Fix. Test: `src/db/schemaScope.test.ts`.
- **An instance's history is stored with its namespace** (statenet's docs/design/instance-layers-and-history.md).
  `namespace_head.history` (`json`) holds the newest changes for undo, trimmed to `HISTORY_WINDOW` (100) on every save.
  Breaking: the baseline changed; reset the database. Test: `src/state/directory.test.ts`.
- **An org is made with the `defaults` permission entry**: `read` on `$.defaults` for its members, a new
  `permission_kind`. Breaking: the edge baseline changed.
- **The preferences table is gone.** A person's look and language are their settings namespace
  (statenet's docs/design/person-settings.md). Breaking: `PgPreferences` and the `user_preference` table of the edge's
  baseline are removed; reset the database.
- **The edge's orgs and beta follow the settings.** `Orgs` answers `invitedBy` only when a person sent the invite
  (the server's name is a setting, filled by the edge), and `Beta` takes a function for its places and reads it each
  time. Breaking: the `MAGNETIC_NAME` import is gone and `new Beta(db, slug, places, key)` takes `() => places`.
  Tests: stateui-pg `server/beta.test.ts`, `orgs/orgs.test.ts`.
- **The edge's store interfaces, and Magnetic's queries** (docs/design/statenet-seed.md, stage 5c). `@punyts/statenet-pg/edge`
  implements `@punyts/statenet/edge`'s stores and takes the SQL Magnetic's routes and pages ran (`AppMoves`,
  `EdgeDirectory`, `Lifecycle`, `PublishedPages`, `StateHeads`, orgs, permissions, connections, feedback, beta).
  The report categories are `statenet-pg.budget` and `statenet-pg.storage` (were `magnetic.budget`,
  `magnetic.storage`); messages name the `EDGE_*` options. Covered by `src/edge/**/*.test.ts` and stateui-pg's
  route tests.
- **The node's stores** (docs/design/statenet-seed.md, stage 5b). `PgAuthorityKeys`, `PgOwnerStore`,
  `PgNamespaceWorkspaces` and `aggregateStorage` (moved from Magnetic) implement `@punyts/statenet/node`'s
  interfaces; `PgDirectory` implements `NodeDirectory` with `view` and `release`. `STATENET_AUTHORITY` is
  exported. The `statenet_namespace` table moved from Magnetic's baseline into `edge-migrations/0001_edge.sql`.
  Breaking: `DirectoryNode` is `@punyts/statenet/node`'s; reset the databases. Test: `src/state/nodeStores.test.ts`.
- **`@punyts/statenet-pg/edge`, the browser edge's stores** (docs/design/statenet-seed.md, stage 5a). Magnetic's
  Postgres stores moved here whole: accounts, sessions, agent tokens, device links, orgs with domains, policies, SSO,
  SAML (`OrgSaml`, `SamlSignIn`), SCIM and sign-in rules, permissions, grants, share answers, owner keys, budgets,
  credits, chats, connections, preferences, feedback, beta, admin queries, `exclusive` and `Stamps`. Their tables are
  `STATENET_EDGE_MIGRATIONS` (`edge-migrations/0001_edge.sql`, owner `statenet-edge`), run after
  `STATENET_PG_MIGRATIONS`; they were Magnetic's baseline, without Magnetic's own page, editor, preview, move and
  dataset tables and the system owners' rows. Breaking: reset the database. Tests: `src/edge/accounts/*.test.ts`,
  `src/edge/agent/Budgets.test.ts`, `src/edge/permissions/Permissions.test.ts`, `src/edge/prefs/Preferences.test.ts`,
  `src/edge/sharing/Grants.test.ts` (moved from Magnetic, over `edgeTestDatabase`).
- **`localClaims` and `patientNode` from Magnetic.** Servers on one database hand namespaces to each other without a
  mesh. Breaking: the channel is `statenet_claim` and the report category `statenet.claims` (were `magnetic_claim`,
  `magnetic.claims`). Test: `src/state/LocalClaims.test.ts`.
- **`state_change` and `state_node` keep who acted** (docs/design/statenet-write-token.md, Decisions 2026-12-01).
  Breaking: the baseline gains `actor text` on both tables and an index of `state_change` by actor; reset the
  database. `PgEpochStorage` saves each logged change's `actor` and loads it back, and puts on each row it writes the
  actor of the newest change of the save that wrote it (a change at, below or above the row; a merge only when it has
  the row's key). `NamespaceSave.changes` hands a save's new changes, with their actors, to `onSave`, for a read
  model. `PgStateStore.write` takes `actor` (an id, or a function of the row's path). Fix: `state_change` accepts
  `merge`, which the authority logs and the check refused. Tests: `src/state/directory.test.ts` ("PgEpochStorage
  actors"), `src/state/state.test.ts`.
- **`PgStreamStore` holds no transaction while bytes arrive.** Fix: each 1 MiB row is inserted in a short transaction
  of its own under a pending key, and the hash is taken in one transaction once every byte is in; a failed put deletes
  its rows. Two puts of the same bytes make one created. `remove` takes `storedAtMost`, `cleanUp` removes pending
  rows older than a time, and `exclusive` runs work under a session advisory lock of the owner's streams. Tests:
  `src/state/streams.test.ts`.
- **`PgStreamStore(db, workspaceId)`, statenet's `StreamStore` over Postgres** (docs/design/statenet-media.md,
  stage 2). Tables `stream` (workspace, owner, hash, size, stored_at) and `stream_chunk` (the bytes in 1 MiB rows,
  `STREAM_CHUNK_BYTES`), both with the workspace row-level security. An upload writes its rows under a pending key and
  takes the hash once every byte is in, so a range reads only the rows it needs and a stream over the limit leaves
  nothing. The app role may write them; they are not state tables, so the aggregate role is not involved. Test:
  `src/state/streams.test.ts`.
- **`PgEpochStorage.snapshot` reads in one `REPEATABLE READ` transaction** (docs/design/statenet-seed.md, stage 2),
  so a seed export sees one moment; `TransactionOptions.isolation` sets it. Covered by `src/state/seed.test.ts`.
- **`PgEpochStorage.addresses(prefix)`** (docs/design/statenet-seed.md, stage 2). Lists the stored namespaces
  under a prefix in byte order, with `%`, `_` and `\` taken literally, so statenet's seeds install and export over
  Postgres. Covered by `src/state/seed.test.ts`.
- **`PgDirectory` lets a node take a namespace already in its own name** (docs/design/statenet-seed.md, stage 1).
  The take's upsert also succeeds when `namespace_owner.node` is the taking node, under a new epoch, as Magnetic's
  local claims hand a namespace to the server that asked. Covered by Magnetic's `src/statenet/LocalClaims.test.ts`.
