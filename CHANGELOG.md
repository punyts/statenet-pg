# Changelog

## Unreleased
- **`PgDirectory` lets a node take a namespace already in its own name** (docs/design/statenet-seed.md, stage 1).
  The take's upsert also succeeds when `namespace_owner.node` is the taking node, under a new epoch, as Magnetic's
  local claims hand a namespace to the server that asked. Covered by Magnetic's `src/statenet/LocalClaims.test.ts`.
