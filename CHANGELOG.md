# Changelog

## Unreleased
- **`PgEpochStorage.snapshot` reads in one `REPEATABLE READ` transaction** (docs/design/statenet-seed.md, stage 2),
  so a seed export sees one moment; `TransactionOptions.isolation` sets it. Covered by `src/state/seed.test.ts`.
- **`PgEpochStorage.addresses(prefix)`** (docs/design/statenet-seed.md, stage 2). Lists the stored namespaces
  under a prefix in byte order, with `%`, `_` and `\` taken literally, so statenet's seeds install and export over
  Postgres. Covered by `src/state/seed.test.ts`.
- **`PgDirectory` lets a node take a namespace already in its own name** (docs/design/statenet-seed.md, stage 1).
  The take's upsert also succeeds when `namespace_owner.node` is the taking node, under a new epoch, as Magnetic's
  local claims hand a namespace to the server that asked. Covered by Magnetic's `src/statenet/LocalClaims.test.ts`.
