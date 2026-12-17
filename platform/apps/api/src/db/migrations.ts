// Schema migrations, applied in order by runMigrations(). Never edit an applied migration;
// add a new one instead.
export const migrations: { id: string; sql: string }[] = [
  {
    id: '001_ingest',
    sql: `
      CREATE TABLE data_sources (
        id uuid PRIMARY KEY,
        name text NOT NULL UNIQUE,
        type text NOT NULL,
        expected_interval_seconds integer NOT NULL DEFAULT 60,
        -- Ingest quota as a token bucket (platform spec 8.1, TEST-023).
        quota_events_per_second integer NOT NULL DEFAULT 100 CHECK (quota_events_per_second > 0),
        quota_burst integer NOT NULL DEFAULT 500 CHECK (quota_burst > 0),
        quota_tokens double precision NOT NULL DEFAULT 500,
        quota_refilled_at timestamptz NOT NULL DEFAULT now(),
        last_event_at timestamptz,
        last_heartbeat_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE service_accounts (
        id uuid PRIMARY KEY,
        name text NOT NULL UNIQUE,
        permissions text[] NOT NULL DEFAULT '{}',
        disabled_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE service_account_sources (
        service_account_id uuid NOT NULL REFERENCES service_accounts (id) ON DELETE CASCADE,
        data_source_id uuid NOT NULL REFERENCES data_sources (id) ON DELETE CASCADE,
        PRIMARY KEY (service_account_id, data_source_id)
      );

      -- Key format iomp_<prefix>_<secret>; only the SHA-256 of the secret is stored.
      CREATE TABLE api_keys (
        id uuid PRIMARY KEY,
        service_account_id uuid NOT NULL REFERENCES service_accounts (id) ON DELETE CASCADE,
        prefix text NOT NULL UNIQUE,
        secret_sha256 bytea NOT NULL,
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      -- Idempotency ledger: scope is principal + method + path, TTL 7 days (platform spec 8.1).
      CREATE TABLE idempotency_records (
        principal_id uuid NOT NULL,
        method text NOT NULL,
        path text NOT NULL,
        key text NOT NULL,
        request_sha256 bytea NOT NULL,
        status_code integer NOT NULL,
        response_body jsonb NOT NULL,
        created_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        PRIMARY KEY (principal_id, method, path, key)
      );

      -- Accepted input events. The unique key is the delivery dedup key.
      CREATE TABLE events (
        event_id uuid PRIMARY KEY,
        source_id uuid NOT NULL REFERENCES data_sources (id),
        source_event_id text NOT NULL,
        source_revision text NOT NULL DEFAULT '',
        receipt_id uuid NOT NULL,
        event_type text NOT NULL,
        severity text NOT NULL,
        status text NOT NULL,
        source_object_id text,
        condition_id text,
        fingerprint text NOT NULL,
        occurred_at timestamptz NOT NULL,
        ingested_at timestamptz NOT NULL,
        late boolean NOT NULL,
        payload jsonb NOT NULL,
        UNIQUE (source_id, source_event_id, source_revision)
      );
      CREATE INDEX events_fingerprint_idx ON events (fingerprint, occurred_at);
    `,
  },
  {
    id: '002_cis',
    sql: `
      -- Configuration items (contract iomp-v1 CI, platform spec 4.1). Identity of a discovered CI is
      -- (data_source_id, source_object_id), unique among CIs that are not deleted (GAP-AG-003).
      CREATE TABLE cis (
        id uuid PRIMARY KEY,
        type text NOT NULL,
        name text NOT NULL,
        lifecycle_status text NOT NULL,
        version integer NOT NULL CHECK (version >= 1),
        owner_id uuid,
        support_group_id uuid,
        criticality integer CHECK (criticality BETWEEN 1 AND 5),
        environment text,
        location_id uuid,
        ip_addresses text[] NOT NULL DEFAULT '{}',
        dns_names text[] NOT NULL DEFAULT '{}',
        tags jsonb NOT NULL DEFAULT '{}',
        data_source_id uuid REFERENCES data_sources (id),
        source_object_id text,
        last_synced_at timestamptz,
        technical_attributes jsonb NOT NULL DEFAULT '{}',
        schema_version text NOT NULL DEFAULT '1.0',
        -- Fields a person locked against source updates (FIELD_LOCKED).
        locked_fields text[] NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        deleted_at timestamptz,
        CHECK ((data_source_id IS NULL) = (source_object_id IS NULL))
      );
      CREATE UNIQUE INDEX cis_identity_idx ON cis (data_source_id, source_object_id) WHERE deleted_at IS NULL;
      CREATE INDEX cis_name_idx ON cis (name, id) WHERE deleted_at IS NULL;
      CREATE INDEX cis_updated_idx ON cis (updated_at, id) WHERE deleted_at IS NULL;
      CREATE INDEX cis_ip_idx ON cis USING gin (ip_addresses);
    `,
  },
  {
    id: '003_relationships',
    sql: `
      -- Topology edges (contract iomp-v1 Relationship, platform spec 4.3, FR-TOPOLOGY-001/002).
      -- An undirected connects_to edge is stored with its CI pair in canonical order.
      CREATE TABLE relationships (
        id uuid PRIMARY KEY,
        from_ci_id uuid NOT NULL REFERENCES cis (id),
        to_ci_id uuid NOT NULL REFERENCES cis (id),
        type text NOT NULL,
        direction text NOT NULL,
        status text NOT NULL,
        weight double precision NOT NULL DEFAULT 1 CHECK (weight BETWEEN 0 AND 1),
        criticality integer CHECK (criticality BETWEEN 1 AND 5),
        confidence double precision NOT NULL CHECK (confidence BETWEEN 0 AND 1),
        propagates_failure boolean NOT NULL,
        source_id uuid REFERENCES data_sources (id),
        evidence jsonb NOT NULL,
        evidence_ref text,
        valid_from timestamptz NOT NULL,
        valid_to timestamptz,
        observed_at timestamptz,
        version integer NOT NULL CHECK (version >= 1),
        author text NOT NULL,
        status_reason text,
        recorded_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CHECK (from_ci_id <> to_ci_id)
      );
      -- At most one active edge per canonical key (RELATIONSHIP_EXISTS).
      CREATE UNIQUE INDEX relationships_active_key_idx ON relationships (from_ci_id, to_ci_id, type)
        WHERE status IN ('Proposed', 'Confirmed');
      CREATE INDEX relationships_to_idx ON relationships (to_ci_id, type);
    `,
  },
  {
    id: '004_alerts',
    sql: `
      -- Alerts (contract iomp-v1 Alert, platform spec FR-ALERTING-001, FR-CORRELATION-001/007).
      -- One row per cycle of one condition; at most one Active row per scope + fingerprint.
      CREATE TABLE alerts (
        id uuid PRIMARY KEY,
        scope text NOT NULL,
        fingerprint text NOT NULL,
        cycle integer NOT NULL CHECK (cycle >= 1),
        status text NOT NULL CHECK (status IN ('Active', 'Cleared')),
        severity text NOT NULL,
        -- Sort rank for severity: Critical 5 ... Info 1, Unknown 0.
        severity_rank smallint GENERATED ALWAYS AS (
          CASE severity WHEN 'Critical' THEN 5 WHEN 'High' THEN 4 WHEN 'Medium' THEN 3
            WHEN 'Low' THEN 2 WHEN 'Info' THEN 1 ELSE 0 END
        ) STORED,
        event_type text NOT NULL,
        title text NOT NULL,
        source_id uuid NOT NULL REFERENCES data_sources (id),
        source_object_id text,
        condition_id text,
        ci_id uuid REFERENCES cis (id),
        first_seen_at timestamptz NOT NULL,
        last_seen_at timestamptz NOT NULL,
        -- source_sequence of the newest counted event, when it had one.
        last_sequence bigint,
        event_count integer NOT NULL CHECK (event_count >= 1),
        opening_event_id uuid NOT NULL REFERENCES events (event_id),
        last_event_id uuid NOT NULL REFERENCES events (event_id),
        recovery_event_id uuid REFERENCES events (event_id),
        cleared_at timestamptz,
        recovery_sequence bigint,
        acknowledged_at timestamptz,
        acknowledged_by text,
        acknowledgment_reason text,
        suppressed_until timestamptz,
        version integer NOT NULL CHECK (version >= 1),
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        UNIQUE (scope, fingerprint, cycle)
      );
      CREATE UNIQUE INDEX alerts_active_idx ON alerts (scope, fingerprint) WHERE status = 'Active';
      CREATE INDEX alerts_list_idx ON alerts (severity_rank DESC, last_seen_at DESC, id);
      CREATE INDEX alerts_source_idx ON alerts (source_id);
    `,
  },
];
