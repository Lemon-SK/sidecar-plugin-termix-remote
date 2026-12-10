-- Termix remote host inventory owned by this plugin.
-- Unqualified names only: the host sets search_path to plg_<slug>_<hash> for every statement, so this file never uses a
-- schema prefix, `public.`, or `CREATE EXTENSION`. One statement per line is not required here (migrations may contain
-- several), but every statement below is a plain `CREATE ... IF NOT EXISTS`, so re-running it is harmless.
CREATE TABLE IF NOT EXISTS termix_hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    protocol TEXT NOT NULL DEFAULT 'ssh',
    folder TEXT NOT NULL DEFAULT 'General',
    notes TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS termix_hosts_folder_name_idx ON termix_hosts (folder, name);
