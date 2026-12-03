-- The statenet's storage in Postgres (docs/design/statenet-relays.md, "Storage in Postgres"): people's state by
-- address, the directory of nodes, which owner node holds each namespace, and the requests that wait for an owner.
--
-- A namespace lives at an address such as `<owner>/apps/<appId>`, and each of its stored subtrees is a row of
-- state_node: one per top-level key, and one per record of a data binding. A change rewrites only the rows under its
-- path; state_change keeps what changed, for catch-up and audit; namespace_head says how far each namespace has got.
-- Paths are the state path without `$.`, dotted (a record key holds no dot). `actor` is who made a change: a person
-- or agent id (never a name), set by the node that ordered it; null for the node's own logic.
--
-- Row-level security is by workspace: a transaction sees only the rows of the workspaces it set in app.workspace_ids
-- (Database.transaction({ workspaceIds })). State is stored as json, never jsonb: key order is part of a value.

-- The workspaces the current transaction may see, from app.workspace_ids (a comma-separated list of UUIDs)
CREATE FUNCTION app_workspace_ids() RETURNS uuid[]
    LANGUAGE sql STABLE
    AS $$ SELECT coalesce(string_to_array(nullif(current_setting('app.workspace_ids', true), ''), ',')::uuid[], '{}'::uuid[]) $$;

CREATE TABLE state_node (
    workspace_id uuid NOT NULL,
    address text NOT NULL,
    path text NOT NULL,
    -- The path of the object row this row is a child of; '' for a top-level key
    parent text NOT NULL,
    -- The order among the rows of one parent, which is the key order StateUI shows
    position integer NOT NULL,
    -- 'value': the whole subtree is the value; 'object': an object whose keys are the child rows, and value is what
    -- the store keeps about it (a persona binding's model)
    kind text NOT NULL CHECK (kind IN ('value', 'object')),
    value json,
    revision bigint NOT NULL,
    epoch bigint NOT NULL DEFAULT 0,
    -- Who made the last change that wrote this row
    actor text,
    PRIMARY KEY (address, path)
);
CREATE INDEX state_node_workspace ON state_node (workspace_id, address);
CREATE INDEX state_node_parent ON state_node (address, parent, position);

CREATE TABLE state_change (
    workspace_id uuid NOT NULL,
    address text NOT NULL,
    revision bigint NOT NULL,
    seq integer NOT NULL,
    epoch bigint NOT NULL DEFAULT 0,
    id text,
    path text NOT NULL,
    op text NOT NULL CHECK (op IN ('set', 'delete', 'replace', 'merge')),
    value json,
    actor text,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (address, revision, seq)
);
CREATE INDEX state_change_workspace ON state_change (workspace_id, at);
CREATE INDEX state_change_actor ON state_change (actor, at) WHERE actor IS NOT NULL;

-- A namespace's head. `applied` holds the change ids its authority applied, so a resend is applied once; `serial`
-- counts every save, those that take no revision too, so a request is not taken for a save sent again; `requests`
-- holds the requests that wait for the owner (docs/design/statenet-requests.md); `history` the changes an instance can
-- undo, at most the window (docs/design/instance-layers-and-history.md)
CREATE TABLE namespace_head (
    address text PRIMARY KEY,
    workspace_id uuid NOT NULL,
    revision bigint NOT NULL DEFAULT 0,
    durable_revision bigint NOT NULL DEFAULT 0,
    epoch bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    applied json NOT NULL DEFAULT '[]',
    serial bigint,
    requests json NOT NULL DEFAULT '[]',
    history json NOT NULL DEFAULT '[]'
);
CREATE INDEX namespace_head_workspace ON namespace_head (workspace_id);

-- The pending requests without their values, so a server lists what waits for a person across namespaces without
-- loading them. A state table: the namespace's writer keeps it
CREATE TABLE pending_request (
    address text NOT NULL,
    id text NOT NULL,
    workspace_id uuid NOT NULL,
    owner text NOT NULL,
    subject text NOT NULL,
    at timestamptz NOT NULL,
    until timestamptz NOT NULL,
    PRIMARY KEY (address, id)
);
CREATE INDEX pending_request_owner ON pending_request (owner, at);
CREATE INDEX pending_request_subject ON pending_request (subject, at);

-- The owner's stream store (docs/design/statenet-media.md, "Stored media are streams"): the bytes of stored media by
-- owner and hash, never shared across owners. A stream's bytes are 1 MiB rows of stream_chunk, so a range reads only
-- the rows it needs. An upload writes its rows under a pending key and takes the hash once every byte is in
CREATE TABLE stream (
    workspace_id uuid NOT NULL,
    owner text NOT NULL,
    hash text NOT NULL,
    size bigint NOT NULL,
    stored_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, owner, hash)
);

CREATE TABLE stream_chunk (
    workspace_id uuid NOT NULL,
    owner text NOT NULL,
    hash text NOT NULL,
    n integer NOT NULL,
    bytes bytea NOT NULL,
    PRIMARY KEY (workspace_id, owner, hash, n)
);

DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['state_node', 'state_change', 'namespace_head', 'pending_request', 'stream', 'stream_chunk'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('CREATE POLICY workspace_rows ON %I USING (workspace_id = ANY (app_workspace_ids())) WITH CHECK (workspace_id = ANY (app_workspace_ids()))', table_name);
    END LOOP;
END
$$;

-- The directory (docs/design/statenet-relays.md, "The directory"): the nodes that run the statenet, each heartbeating
-- while it is up. A node's group is the nodes that run together (docs/design/statenet-network.md, "Groups"); '' for
-- none. One policy lets every role see and write every row; grantAggregateRole adds restrictive policies for the
-- aggregate's role, so it may insert, change and delete only the rows of relays
-- (docs/design/statenet-relay-directory.md). The table's owner is not held (no FORCE), as the migrations run as it.
CREATE TABLE statenet_node (
    id text PRIMARY KEY,
    role text NOT NULL CHECK (role IN ('owner', 'relay', 'aggregate')),
    region text NOT NULL DEFAULT '',
    endpoint text NOT NULL DEFAULT '',
    public_key text NOT NULL DEFAULT '',
    parent text,
    capacity integer NOT NULL DEFAULT 0,
    protocol integer NOT NULL DEFAULT 1,
    started_at timestamptz NOT NULL DEFAULT now(),
    heartbeat_at timestamptz NOT NULL DEFAULT now(),
    group_name text NOT NULL DEFAULT ''
);
ALTER TABLE statenet_node ENABLE ROW LEVEL SECURITY;
CREATE POLICY every_node ON statenet_node USING (true) WITH CHECK (true);

-- Which owner node holds each namespace ("One writer at a time"). Changed only by compare-and-swap: each change of
-- owner raises the epoch, and a write from an older epoch is refused. Only owner nodes and aggregates reach it, so it
-- has no row-level security
CREATE TABLE namespace_owner (
    address text PRIMARY KEY,
    node text NOT NULL,
    epoch bigint NOT NULL,
    lease_until timestamptz NOT NULL
);
CREATE INDEX namespace_owner_node ON namespace_owner (node);
