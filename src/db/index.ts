import Database from "better-sqlite3";
import path from "node:path";

export type AuthType = "api_key" | "oauth";

export const DB_PATH = process.env.SESSIONS_DB_PATH || path.join(process.cwd(), "sessions.db");

let db: Database.Database;

export function getDb(): Database.Database {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    db.exec(`CREATE TABLE IF NOT EXISTS agent_event_claims (
      event_key BLOB PRIMARY KEY NOT NULL,
      message_key BLOB UNIQUE,
      accepted_at INTEGER NOT NULL DEFAULT (unixepoch())
    ) WITHOUT ROWID`);
    db.exec(`CREATE TABLE IF NOT EXISTS slack_setup_messages (
      channel TEXT NOT NULL, message_ts TEXT NOT NULL,
      PRIMARY KEY (channel, message_ts)
    ) WITHOUT ROWID`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        thread_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        channel_id TEXT,
        compacted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`CREATE TABLE IF NOT EXISTS archived_sessions (
      thread_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      compacted INTEGER NOT NULL, attached_files TEXT NOT NULL, replacement_id TEXT UNIQUE NOT NULL
    )`);
    // Runtime binding and acknowledgement state only. Transcripts live in the conversation store.
    db.exec(`CREATE TABLE IF NOT EXISTS harness_sessions (
      session_id TEXT PRIMARY KEY,
      purpose TEXT NOT NULL,
      scope TEXT NOT NULL,
      thread TEXT NOT NULL,
      legacy_thread TEXT,
      committed INTEGER NOT NULL DEFAULT 0,
      revision TEXT,
      history_id TEXT,
      other_history_id TEXT
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS harness_thread_sessions ON harness_sessions(purpose, scope, thread)`);
    const historyColumns = db.pragma("table_info(harness_sessions)") as { name: string }[];
    for (const name of ["revision", "history_id", "other_history_id", "legacy_thread"]) {
      if (!historyColumns.some(c => c.name === name)) db.exec(`ALTER TABLE harness_sessions ADD COLUMN ${name} TEXT`);
    }
    // A tool may have accepted a write before returning its receipt or
    // before the bot acknowledged the conversation containing that receipt.
    db.exec(`CREATE TABLE IF NOT EXISTS harness_tool_writes (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      candidate TEXT NOT NULL,
      server TEXT NOT NULL,
      method TEXT NOT NULL,
      started_at INTEGER NOT NULL DEFAULT (unixepoch()),
      returned INTEGER NOT NULL DEFAULT 0,
      resolution TEXT CHECK(resolution IN ('applied','absent')),
      resolved_by TEXT,
      resolved_at INTEGER,
      notified INTEGER NOT NULL DEFAULT 0
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS harness_tool_holds
      ON harness_tool_writes(session_id, server, method) WHERE notified = 0`);
    // A placeholder may be visible in Slack before its timestamp reaches this process.
    db.exec(`CREATE TABLE IF NOT EXISTS slack_question_posts (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      bot_user_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_ts TEXT NOT NULL,
      placeholder_ts TEXT,
      failures INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER,
      UNIQUE (team_id, bot_user_id, channel_id, placeholder_ts)
    )`);
    // Transient Slack payloads only. Remove each record as soon as Slack confirms delivery.
    db.exec(`CREATE TABLE IF NOT EXISTS harness_slack_replies (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      bot_user_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      placeholder_ts TEXT NOT NULL,
      payload TEXT NOT NULL,
      iv TEXT NOT NULL,
      tag TEXT NOT NULL,
      next_part INTEGER NOT NULL DEFAULT 0,
      uncertain INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE (team_id, bot_user_id, channel_id, placeholder_ts)
    )`);
    // Keep the receipt after delivery. Only queued requests and undelivered
    // replies need content, which uses the same protection as Slack's outbox.
    db.exec(`CREATE TABLE IF NOT EXISTS harness_linear_events (
      activity_id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      app_user_id TEXT NOT NULL,
      agent_session TEXT NOT NULL,
      event_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','running','ready','sending','done','interrupted')),
      payload TEXT, iv TEXT, tag TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(organization_id, app_user_id, agent_session, event_key)
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS harness_linear_session ON harness_linear_events(agent_session, state)`);
    // Migrations for existing databases.
    try {
      db.exec(`ALTER TABLE sessions ADD COLUMN compacted INTEGER NOT NULL DEFAULT 0`);
    } catch {
      // Column already exists — ignore.
    }
    try {
      db.exec(`ALTER TABLE sessions ADD COLUMN channel_id TEXT`);
    } catch {
      // Column already exists — ignore.
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_state (
        tool_name TEXT PRIMARY KEY,
        client_id TEXT,
        client_secret TEXT,
        client_id_issued_at INTEGER,
        client_secret_expires_at INTEGER,
        access_token TEXT,
        access_token_iv TEXT,
        access_token_tag TEXT,
        refresh_token TEXT,
        refresh_token_iv TEXT,
        refresh_token_tag TEXT,
        expiry_date INTEGER,
        code_verifier TEXT,
        client_manual INTEGER NOT NULL DEFAULT 0,
        oauth_public INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    try {
      db.exec(`ALTER TABLE oauth_state ADD COLUMN client_manual INTEGER NOT NULL DEFAULT 0`);
    } catch {
      // Column already exists — ignore.
    }
    // oauth_public: 1 = public/PKCE-only client (no client secret). Registers via
    // DCR with token_endpoint_auth_method "none" and authenticates with PKCE only.
    try {
      db.exec(`ALTER TABLE oauth_state ADD COLUMN oauth_public INTEGER NOT NULL DEFAULT 0`);
    } catch {
      // Column already exists — ignore.
    }
    // Keep the SDK's authorization server bindings across restarts. Legacy
    // credentials acquire their issuer on the next successful exchange.
    const columns = db.pragma("table_info(oauth_state)") as { name: string }[];
    for (const column of ["client_issuer", "token_issuer"]) {
      if (!columns.some(c => c.name === column)) db.exec(`ALTER TABLE oauth_state ADD COLUMN ${column} TEXT`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_pending_states (
        state TEXT PRIMARY KEY,
        tool_name TEXT NOT NULL,
        code_verifier TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_agents (
        channel_id TEXT PRIMARY KEY,
        channel_name TEXT NOT NULL,
        agent TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_tools (
        channel_id TEXT PRIMARY KEY,
        channel_name TEXT NOT NULL,
        tools TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    // Default tools per surface (Slack, Linear, ...) for scopes without their own channel_tools row.
    db.exec(`
      CREATE TABLE IF NOT EXISTS surface_tools (
        surface_id TEXT PRIMARY KEY,
        tools TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_config (
        channel_id TEXT PRIMARY KEY,
        custom_prompt TEXT NOT NULL,
        configured_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec("CREATE TABLE IF NOT EXISTS app_bootstrap (name TEXT PRIMARY KEY) WITHOUT ROWID");
    db.exec(`
      CREATE TABLE IF NOT EXISTS tools (
        name TEXT PRIMARY KEY,
        revision TEXT NOT NULL,
        description TEXT NOT NULL,
        instruction TEXT NOT NULL,
        mcp_type TEXT NOT NULL,
        mcp_url TEXT,
        mcp_header_auth TEXT,
        mcp_command TEXT,
        mcp_env_passthrough INTEGER NOT NULL DEFAULT 0,
        env_var TEXT,
        encrypted_key TEXT,
        key_iv TEXT,
        key_tag TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        allowed_tools TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    if (!(db.pragma("table_info(tools)") as { name: string }[]).some(c => c.name === "revision")) {
      db.transaction(() => {
        db.exec("ALTER TABLE tools ADD COLUMN revision TEXT NOT NULL DEFAULT ''");
        db.exec("UPDATE tools SET revision=lower(hex(randomblob(16)))");
      })();
    }
    try {
      db.exec(`ALTER TABLE tools ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'api_key'`);
    } catch {
      // Column already exists — ignore.
    }
    // allowed_tools: comma-separated MCP tool names (or globs) to allow for this
    // server. NULL/blank means all tools, '[]' means none. See db/tools.ts.
    try {
      db.exec(`ALTER TABLE tools ADD COLUMN allowed_tools TEXT`);
    } catch {
      // Column already exists — ignore.
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS repos (
        name TEXT PRIMARY KEY,
        url TEXT NOT NULL UNIQUE,
        dir TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        allow_skills INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    try {
      db.exec(`ALTER TABLE repos ADD COLUMN allow_skills INTEGER NOT NULL DEFAULT 1`);
    } catch {
      // Column already exists — ignore.
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_repos (
        channel_id TEXT PRIMARY KEY,
        channel_name TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS coding_sessions (
        thread_key TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        branch TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        agent TEXT NOT NULL DEFAULT 'code',
        session_id TEXT,
        status TEXT NOT NULL DEFAULT 'starting',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        last_activity_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    // A previous per-thread server could leave uncommitted files on disk.
    // Archive those reservations instead of handing them to the Harness reaper.
    db.transaction(() => {
      const columns = db.pragma("table_info(coding_sessions)") as { name: string }[];
      if (columns.some(c => c.name === "opencode_session_id")) {
        db.exec("ALTER TABLE coding_sessions RENAME COLUMN opencode_session_id TO session_id");
      }
      if (columns.some(c => c.name === "port")) {
        db.exec(`CREATE TABLE archived_coding_sessions AS
          SELECT * FROM coding_sessions WHERE port <> 0;
          DELETE FROM coding_sessions WHERE port <> 0;
          ALTER TABLE coding_sessions DROP COLUMN port;`);
      }
    }).immediate();
    // Survives session teardown. Reusing the same thread must not bypass a
    // command whose container may still be running on the original daemon.
    db.exec(`CREATE TABLE IF NOT EXISTS harness_coding_commands (
      thread_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      candidate TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      daemon TEXT NOT NULL,
      container_id TEXT,
      started_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`);
    // Keep potentially large, encrypted drafts out of ordinary session lookups.
    db.exec(`CREATE TABLE IF NOT EXISTS harness_coding_drafts (
      thread_key TEXT PRIMARY KEY REFERENCES coding_sessions(thread_key) ON DELETE CASCADE,
      session_id TEXT UNIQUE NOT NULL,
      payload TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL
    )`);
    db.transaction(() => {
      for (const column of ["plan_block_id", "pr_block_id", "pr_head"]) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('coding_sessions') WHERE name=?").get(column)) {
          db.exec(`ALTER TABLE coding_sessions ADD COLUMN ${column} TEXT`);
        }
      }
      for (const table of ["sessions", "coding_sessions"]) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'attached_files'").get(table)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN attached_files TEXT NOT NULL DEFAULT '[]'`);
        }
      }
    }).immediate();
    db.exec(`
      CREATE TABLE IF NOT EXISTS permissions (
        user_id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('admin', 'developer')),
        granted_by TEXT NOT NULL,
        granted_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_github_tokens (
        user_id TEXT PRIMARY KEY,
        encrypted_token TEXT NOT NULL,
        token_iv TEXT NOT NULL,
        token_tag TEXT NOT NULL,
        github_username TEXT NOT NULL,
        github_name TEXT NOT NULL,
        github_email TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'repo',
        scope_key TEXT,
        tags TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_key)
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'global',
        scope_key TEXT,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_scope_title ON knowledge(scope, scope_key, title)
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_sources (
        google_file_id TEXT PRIMARY KEY,
        knowledge_id INTEGER NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        modified_time TEXT NOT NULL,
        last_synced_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('cron', 'oneshot', 'watcher')),
        cron TEXT,
        timezone TEXT NOT NULL DEFAULT 'America/Chicago',
        run_at INTEGER,
        channel_id TEXT NOT NULL,
        thread_ts TEXT,
        prompt TEXT NOT NULL,
        repo TEXT,
        path TEXT,
        ref TEXT,
        created_by TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        probation_remaining INTEGER NOT NULL DEFAULT 3,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        owner_pending INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_due ON scheduled_jobs(enabled, next_run_at)`);
    const jobColumns = db.pragma("table_info(scheduled_jobs)") as { name: string }[];
    for (const col of ["owner_pending", "revision"]) {
      if (!jobColumns.some(c => c.name === col)) db.exec(`ALTER TABLE scheduled_jobs ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES scheduled_jobs(id),
        channel_id TEXT,
        started_at INTEGER NOT NULL DEFAULT (unixepoch()),
        finished_at INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        error TEXT,
        posted_ts TEXT,
        snapshot_json TEXT,
        post_markdown TEXT,
        review_revision INTEGER,
        upload_file_ids TEXT
      )
    `);
    // A job can move. Never infer an old run's destination from today's settings.
    const runColumns = db.pragma("table_info(job_runs)") as { name: string }[];
    for (const col of ["post_markdown", "upload_file_ids", "channel_id"]) {
      if (!runColumns.some(c => c.name === col)) db.exec(`ALTER TABLE job_runs ADD COLUMN ${col} TEXT`);
    }
    if (!runColumns.some(c => c.name === "review_revision")) db.exec("ALTER TABLE job_runs ADD COLUMN review_revision INTEGER");
    db.exec(`CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs(job_id, started_at)`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL DEFAULT (unixepoch()),
        user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_name TEXT,
        thread_key TEXT,
        session_id TEXT,
        model_key TEXT,
        activity TEXT,
        agent TEXT,
        repo_name TEXT,
        tools_enabled TEXT,
        tools_used TEXT,
        skills_used TEXT,
        question_chars INTEGER,
        response_chars INTEGER,
        duration_ms INTEGER,
        step_count INTEGER,
        outcome TEXT NOT NULL,
        outcome_detail TEXT,
        compacted INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        cache_policy TEXT,
        cache_write_1h_tokens INTEGER,
        incomplete_usage INTEGER,
        cost_usd REAL
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_ts ON turns(ts)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_thread_session ON turns(thread_key, session_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_user_ts ON turns(user_id, ts)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_channel_ts ON turns(channel_id, ts)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_outcome_ts ON turns(outcome, ts)`);
    // Migrations for existing turn rows that pre-date token tracking.
    for (const col of ["input_tokens", "output_tokens", "reasoning_tokens", "cache_read_tokens", "cache_write_tokens"]) {
      try { db.exec(`ALTER TABLE turns ADD COLUMN ${col} INTEGER`); } catch { /* exists */ }
    }
    try { db.exec(`ALTER TABLE turns ADD COLUMN cost_usd REAL`); } catch { /* exists */ }
    // Do not backfill from the current configuration. Older turns may have used different settings.
    const columnExists = db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name=?");
    for (const [name, type] of [
      ["model_key", "TEXT"], ["activity", "TEXT"], ["cache_policy", "TEXT"], ["cache_write_1h_tokens", "INTEGER"],
      ["incomplete_usage", "INTEGER"],
    ]) {
      if (!columnExists.get(name)) db.exec(`ALTER TABLE turns ADD COLUMN ${name} ${type}`);
    }
  }
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
  }
}
