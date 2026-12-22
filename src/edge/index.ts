/**
 * What the browser edge keeps in Postgres beside state (docs/design/edge-state.md, "What stays a table"): chats, which
 * the agent's recall embeds; owner keys; state heads and pending requests; the one-holder lock; and the rows of a
 * workspace and an app that its records' stores reach through ports (`WorkspaceRows`, `RetentionRows`, `AppMoveRows`).
 * The edge's records themselves are state (@punyts/statenet/edge, `StateEdgeRecords`)
 */
export * from './agent/Chats.js';
export * from './carryOver.js';
export * from './grants/OwnerKeys.js';
export * from './rows.js';
export * from './state/StateHeads.js';
export * from './storage/exclusive.js';
