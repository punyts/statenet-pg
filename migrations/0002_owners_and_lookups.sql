-- The edge's tables become state (docs/design/edge-state.md). What the statenet itself runs on moves here from the
-- edge's migrations, which no longer run: the owners' numbers, which workspace each address is in, and the owners'
-- keys. A database the edge's migrations made keeps its rows: their tables are made only where they are missing, and
-- the owners the `statenet_owner` view listed become rows of the `statenet_owner` table, with the numbers they had.

-- People and orgs take numbers from 1,000,000,000 (statenet's RESERVED_OWNERS); system owners have fixed numbers below
CREATE SEQUENCE IF NOT EXISTS statenet_owner_number AS bigint START 1000000000;

-- Which workspace each statenet address is in: the node records it, the aggregate saves the address there. No
-- row-level security: only the nodes reach it, and it holds no state
CREATE TABLE IF NOT EXISTS statenet_namespace (
    address text NOT NULL,
    workspace_id uuid NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT statenet_namespace_pkey PRIMARY KEY (address)
);

-- The owners' signing keys and the statenet's certificate authority (owner 'statenet'); private keys sealed with the
-- server's key
CREATE TABLE IF NOT EXISTS owner_key (
    kid text NOT NULL,
    owner_id text NOT NULL,
    public_key text NOT NULL,
    private_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    retired_at timestamp with time zone,
    CONSTRAINT owner_key_pkey PRIMARY KEY (kid)
);
CREATE INDEX IF NOT EXISTS owner_key_owner ON owner_key USING btree (owner_id, created_at);

-- Every owner the statenet knows: a person, an org or a system owner, with its number and the workspace its state is
-- saved in (a person's own workspace is their id). Only owners are registered; everything below an owner is its own
CREATE TABLE statenet_owner_registry (
    number bigint NOT NULL,
    kind text NOT NULL,
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    -- a system owner's name
    name text,
    CONSTRAINT statenet_owner_kind_check CHECK (kind IN ('user', 'org', 'system')),
    CONSTRAINT statenet_owner_pkey PRIMARY KEY (number),
    CONSTRAINT statenet_owner_id_key UNIQUE (id),
    CONSTRAINT statenet_owner_workspace_key UNIQUE (workspace_id)
);

DO $$
BEGIN
    IF to_regclass('statenet_owner') IS NOT NULL THEN
        INSERT INTO statenet_owner_registry (number, kind, id, workspace_id)
            SELECT number, kind, id, coalesce(workspace_id, id) FROM statenet_owner WHERE number IS NOT NULL;
        DROP VIEW statenet_owner;
    END IF;
    IF to_regclass('statenet_system_owner') IS NOT NULL THEN
        UPDATE statenet_owner_registry r SET name = s.name FROM statenet_system_owner s WHERE s.id = r.id;
        DROP TABLE statenet_system_owner;
    END IF;
END
$$;

ALTER TABLE statenet_owner_registry RENAME TO statenet_owner;

-- The edge's records by value (statenet's EDGE_LOOKUPS): the rows of each lookup of an owner's edge namespace
-- (`<owner>/edge`), replaced by the aggregate in every save of it. `is_unique` rows hold a key for one record only;
-- an expired one gives it up
CREATE TABLE state_lookup (
    address text NOT NULL,
    name text NOT NULL,
    key text NOT NULL,
    path text NOT NULL,
    value json,
    expires_at timestamp with time zone,
    is_unique boolean NOT NULL,
    CONSTRAINT state_lookup_pkey PRIMARY KEY (address, name, path)
);
CREATE INDEX state_lookup_key ON state_lookup USING btree (name, key);
CREATE UNIQUE INDEX state_lookup_unique ON state_lookup USING btree (name, key) WHERE is_unique;

-- The chat of each person with the agent about one app of a workspace. It stays a table: the agent's recall embeds its
-- entries (stateui-pg's `embedding_job` names them by id)
CREATE TABLE IF NOT EXISTS chat_entry (
    id bigserial,
    workspace_id uuid NOT NULL,
    app_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    text text NOT NULL,
    tools jsonb,
    outcome text,
    message text,
    at timestamp with time zone NOT NULL,
    CONSTRAINT chat_entry_role_check CHECK ((role = ANY (ARRAY['person'::text, 'agent'::text]))),
    CONSTRAINT chat_entry_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS chat_entry_thread ON chat_entry USING btree (workspace_id, app_id, user_id, id);
