# Changelog

## Unreleased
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
