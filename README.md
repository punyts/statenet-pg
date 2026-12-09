# @punyts/statenet-pg

Postgres storage for the statenet: the database and its migrator, people's state by address, the directory of nodes,
which owner node holds each namespace under which epoch, and the requests that wait for an owner. Row-level security
holds every state table to the workspaces a transaction names. It depends on `@punyts/core`, `@punyts/state-sync` and
`pg`, and on no StateUI library.

## The database

`createDatabase({ url })` opens a pool. `db.transaction(work, { workspaceIds })` runs `work` in one transaction with
`app.workspace_ids` set, which `app_workspace_ids()` reads in every row-level security policy. Queries and
transactions report under `statenet-pg.query` and `statenet-pg.transaction` (statement, first table, rows and
duration, never a value).

## Migrations

A migration set is a folder of numbered SQL files with one owner. `migrate(db, sets)` applies the pending files of
each set in the order given, under one advisory lock of the schema (`schemaLock`; advisory locks and channels
belong to the whole database, so every lock key and channel name carries `current_schema()`); `assertMigrated` refuses a database that is behind.
`STATENET_PG_MIGRATIONS` makes the state tables (`state_node`, `state_change`, `namespace_head`, `pending_request`),
`statenet_node`, `namespace_owner` and `app_workspace_ids()`. It runs before any set that uses them, such as
`@punyts/stateui-pg`'s.

`grantAppRole(db, role, { readOnlyState })` lets a server's role use every table of the schema; with `readOnlyState`
it only reads the state tables. `grantAggregateRole(db, role, reads)` lets an aggregate's role write the state tables,
read the directory and change only the rows of relays in it. `heldRole` checks a role for a library that adds grants
of its own.

## State, the directory and epochs

- `PgStateStore` keeps a namespace as rows of `state_node`, one per top-level key and one per record of a data
  binding, in key order, with each change in `state_change`.
- `PgEpochStorage` is state-sync's `EpochStorage` over those tables: a save under an older epoch than the
  namespace's head is refused with `FencedError`, and `saveBatch` saves several namespaces in one transaction.
- `PgOwnershipStore` and `PgDirectory` hold which owner node has each namespace and the nodes that heartbeat.
- `PgByteStore(db, workspaceId)` is state-sync's `ByteStore`, the warm tier of byte values
  (docs/design/statenet-media.md), over `stream` and `stream_chunk`: each owner's byte values by SHA-256 hash, in
  1 MiB rows (`STREAM_CHUNK_BYTES`), written under a pending key and named by their hash once every byte is in, so a
  range reads only the rows it needs. A copy of a record under the same owner shares the stored bytes. Both tables
  have the workspace row-level security; they are not state tables, so the app role writes them.

### Who acted
`state_change.actor` and `state_node.actor` hold who made a change, a person or agent id set by the node that ordered
it (never a name; null for the node's own logic). `PgEpochStorage` writes them from the authority's log;
`PgStateStore.write` from its `actor` option. `onSave` gets the save's changes with their actors in
`NamespaceSave.changes`.

## The browser edge's stores
`@punyts/statenet-pg/edge` keeps what `@punyts/statenet/edge` stores, in the tables of `STATENET_EDGE_MIGRATIONS`
(`edge-migrations/`), which run after `STATENET_PG_MIGRATIONS`:

- people (`Accounts`), `Sessions`, `AgentTokens` and `DeviceLinks`;
- `Orgs` with `OrgDomains`, `OrgPolicies`, `OrgSso`, `OrgSaml` and `SamlSignIn`, `OrgScim` and `ScimDirectory`,
  `SignInRules`, and `ensureServerOrgs` for the orgs a server keeps;
- `Permissions` (one table of path patterns per owner), `Grants`, `ShareAnswers` and `OwnerKeys`;
- `Budgets` and `Credits` (the agent's spend and what people paid), `Chats`, `Connections` (outside APIs, their secrets
  sealed), `Preferences`, `Feedback`, `Beta` and `Admin`;
- `databaseExclusive` (work under a database lock) and `Stamps`.

The owner numbers (`statenet_owner_number`, `statenet_system_owner`, the `statenet_owner` view) and the append-only
audit log are in the same set. The stores never import StateUI.

## The node's stores
What `@punyts/statenet/node` declares, kept here: `PgDirectory` (the `NodeDirectory`: nodes, the view with the
owners' grant keys, and `release`, which frees a stopping node's leases), `PgAuthorityKeys` (the certificate
authority's key pair as the `owner_key` row of `STATENET_AUTHORITY`, sealed, made once under a database lock),
`PgOwnerStore` (the `statenet_owner` view), `PgNamespaceWorkspaces` (the `statenet_namespace` table, which records
the workspace of each address) and `aggregateStorage(db, onSave?)`, the aggregate's `PgEpochStorage` with each
address's workspace read at the call. `view` and the authority's keys need the edge tables.

## Claims without a mesh
`localClaims(db, node)` lets servers on one database hand namespaces to each other without a mesh. A server that needs
a namespace another holds asks for it over `pg_notify` (`CLAIM_CHANNEL`); the holder saves it, lets it go and leases it
to the asker for a moment. `patientNode` waits out a lease before it answers busy.

## Tests

The tests need Postgres with pgvector: `npm run db` in the workspace, or `PUNYTS_TEST_DATABASE_URL`.
`@punyts/statenet-pg/testing` has `createTestDatabase(sets)`, a schema of its own per test file.
