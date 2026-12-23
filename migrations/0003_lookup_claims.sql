-- The claims of unique lookup keys (docs/design/edge-state.md, Lookups). A change that gives an owner a new unique key
-- claims it here before it is written and gives the claim up once the save is durable, so two changes at once, on any
-- server, never both take one key. A server writes it: `state_lookup` is the aggregate's. A claim left by a server that
-- stopped lapses at `until`
CREATE TABLE lookup_claim (
    name text NOT NULL,
    key text NOT NULL,
    address text NOT NULL,
    until timestamp with time zone NOT NULL,
    CONSTRAINT lookup_claim_pkey PRIMARY KEY (name, key)
);
