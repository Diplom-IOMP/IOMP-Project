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
    // 004 is taken by the alerts branch (#38); ids are names, order is the array order.
    id: '005_telemetry',
    sql: `
      -- OTLP metrics, logs and traces (contracts/otlp-profile.yaml, ADR-PL-003). PostgreSQL is the
      -- interim store; duplicates from OTLP retries are kept, as the profile allows.
      CREATE TABLE metric_series (
        id uuid PRIMARY KEY,
        source_id uuid NOT NULL REFERENCES data_sources (id),
        -- SHA-256 of source, name, type, unit, resource and point attributes.
        series_key text NOT NULL UNIQUE,
        name text NOT NULL,
        type text NOT NULL,
        unit text NOT NULL,
        temporality text,
        is_monotonic boolean,
        description text NOT NULL,
        resource jsonb NOT NULL,
        attributes jsonb NOT NULL,
        scope_name text NOT NULL,
        created_at timestamptz NOT NULL,
        last_seen_at timestamptz NOT NULL
      );
      CREATE INDEX metric_series_name_idx ON metric_series (source_id, name);

      CREATE TABLE metric_points (
        series_id uuid NOT NULL REFERENCES metric_series (id),
        time timestamptz NOT NULL,
        time_unix_nano numeric(20) NOT NULL,
        start_time timestamptz,
        -- Gauge and sum value; null for histograms and summaries.
        value double precision,
        -- Histogram, exponential histogram and summary details.
        details jsonb,
        flags integer NOT NULL,
        received_at timestamptz NOT NULL
      );
      CREATE INDEX metric_points_series_time_idx ON metric_points (series_id, time);

      CREATE TABLE log_records (
        id uuid PRIMARY KEY,
        source_id uuid NOT NULL REFERENCES data_sources (id),
        time timestamptz,
        observed_time timestamptz,
        severity_number integer NOT NULL,
        severity_text text NOT NULL,
        severity text NOT NULL,
        body jsonb,
        attributes jsonb NOT NULL,
        resource jsonb NOT NULL,
        scope_name text NOT NULL,
        trace_id text,
        span_id text,
        flags integer NOT NULL,
        received_at timestamptz NOT NULL
      );
      CREATE INDEX log_records_source_time_idx ON log_records (source_id, time);
      CREATE INDEX log_records_trace_idx ON log_records (trace_id) WHERE trace_id IS NOT NULL;

      CREATE TABLE spans (
        id uuid PRIMARY KEY,
        source_id uuid NOT NULL REFERENCES data_sources (id),
        trace_id text NOT NULL,
        span_id text NOT NULL,
        parent_span_id text,
        trace_state text NOT NULL,
        name text NOT NULL,
        kind integer NOT NULL,
        start_time timestamptz NOT NULL,
        end_time timestamptz NOT NULL,
        status_code integer NOT NULL,
        status_message text NOT NULL,
        attributes jsonb NOT NULL,
        resource jsonb NOT NULL,
        scope_name text NOT NULL,
        flags integer NOT NULL,
        received_at timestamptz NOT NULL
      );
      CREATE INDEX spans_trace_idx ON spans (trace_id, start_time);
      CREATE INDEX spans_source_time_idx ON spans (source_id, start_time);
    `,
  },
];
