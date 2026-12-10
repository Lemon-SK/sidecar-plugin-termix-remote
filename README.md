# Sidecar plugin — "Termix Remote" (`plugin.termix-remote`)

A standalone **SDK 1.1 runtime plugin**: no app rebuild, no restart, no registry entry. Install the folder and Sidecar
bundles both halves itself.

It is a remote-host directory for the machines you reach through Termix — one entry per host with a name, an address, a
port, a protocol (`ssh` / `sftp` / `rdp` / `vnc`), a folder and free-text notes. A searchable, folder-grouped page on top of
it, plus an administrator-only card for the Termix server URL and API key, launch links, a dashboard summary and an AI
context provider.

**No credential is ever stored by this plugin.** Passwords, private keys, tokens and the Termix API key stay where they
already live: the host's server settings, behind the `manage_settings` permission.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | The declarative manifest: id, version, `sidecarCompat`, `permissions`, `storage`, `pages`, `apiRoutes` and the declarative `extensions` (`nav`, `dashboardWidgets`). |
| `index.tsx` | The CLIENT half, bundled to `dist/client.mjs` at install time: the full-screen page (`termix-remote-home`) and the dashboard widget (`termix-remote-summary`). Imports **only `react`** — every icon is inline SVG. |
| `server.ts` | The SERVER half, bundled to `dist/server.mjs`: the six `apiRoutes` handlers plus the `termix-remote-context` AI context provider. Imports **only `zod`**. |
| `migrations/0001_init.sql` | The plugin's schema, applied by the host inside the plugin's own private schema (`plg_<slug>_<hash>`) — unqualified names only. |

## Install

1. Sign in as an administrator and open **Settings → Modules**.
2. **Install Plugin → Local folder**, pointing at this directory. The manifest `id` identifies the plugin; the folder name
   does not have to match it.
3. Both halves are compiled (`index.tsx` → `dist/client.mjs`, `server.ts` → `dist/server.mjs`) and `migrations/*.sql` is
   validated. The plugin is seeded **disabled**; nothing executes at install time.
4. Enable it in the plugin's lifecycle card. `termix_hosts` is created by `0001_init.sql` the first time the plugin's
   database is opened.
5. Open **Termix Remote** in the navigation, or go straight to `/p/plugin.termix-remote`.

## Permissions and privacy

`permissions: ["read", "write", "manage_settings"]`. The manifest is review metadata (it is not a sandbox); the real gates
are:

- `GET hosts` requires `read`; `POST hosts`, `PATCH hosts/:id` and `DELETE hosts/:id` require `write`;
- `GET config` and `PUT config` require `manage_settings`, so only administrators can read or change the Termix server
  settings. Non-administrators see an explanatory lock card and no launch links;
- the API key is **write-only** from this plugin: `GET config` answers `{ baseUrl, hasApiKey }` and never the key itself;
- an empty `apiKey` in a `PUT config` patch is never sent, so saving the URL cannot wipe a stored key. Replace the key by
  typing a new one; clear the URL by saving an empty `baseUrl`;
- every failure answers a fixed `{ error: '<code>' }` (`invalid_request`, `not_found`, `forbidden`, `unavailable`,
  `unauthenticated`) — never SQL, driver text, a row dump or a secret.

The directory is shared, not per-user: it is infrastructure inventory for the whole team, like the host's own Termix host
list. Notes are free text — the UI says so, and nothing in this plugin encrypts them.

## HTTP API — `/api/p/plugin.termix-remote/...`

| Route | Method | Permission | Purpose |
| --- | --- | --- | --- |
| `hosts?protocol=&folder=&q=&limit=` | GET | `read` | `{ items, count, protocol, folder }`, ordered by `(folder, name)`. `protocol`, `folder` and `q` are optional; `q` matches name, address, folder and notes with literal (non-wildcard) substring search. `limit` is 1–200 (default 200). |
| `hosts` | POST | `write` | `{ name, hostname, port?, protocol?, folder?, notes? }` → `201 { item }`. Unknown fields are rejected. |
| `hosts/:id` | PATCH | `write` | Any of `name`, `hostname`, `port`, `protocol`, `folder`, `notes`; an empty patch is rejected. → `{ item }` |
| `hosts/:id` | DELETE | `write` | → `{ deleted }` (`404 not_found` when it is already gone) |
| `config` | GET | `manage_settings` | `{ config: { baseUrl, hasApiKey } }`, read through `ctx.host.settings.getIntegration('termix')` |
| `config` | PUT | `manage_settings` | `{ baseUrl?, apiKey? }` through `ctx.host.settings.saveIntegration('termix', …)` → `{ config }` |

Validation: `protocol` is one of `ssh | sftp | rdp | vnc`, `port` is 1–65535 (coerced from a numeric string, defaulting to
the protocol's usual port), `name` ≤ 120, `hostname` ≤ 255 with no scheme, path, query, credentials or whitespace,
`folder` ≤ 80 (blank → `General`), `notes` ≤ 4000. `baseUrl` must be a complete `http(s)` URL with no credentials, query
or fragment; it is stored without a trailing slash.

## Data model

```sql
termix_hosts (
    id         TEXT PRIMARY KEY,          -- server-generated UUID
    name       TEXT NOT NULL,
    hostname   TEXT NOT NULL,
    port       INTEGER NOT NULL DEFAULT 22,
    protocol   TEXT NOT NULL DEFAULT 'ssh',
    folder     TEXT NOT NULL DEFAULT 'General',
    notes      TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
-- index: (folder, name)
```

Unqualified names only: the host sets `search_path` to the plugin's private schema for every statement, and a migration
may not create extensions or prefix `public.`.

## Launch links

When an administrator has saved a base URL, each row gets a **Launch** link to the Termix workspace. Termix's deep link is
`?view=<view>&hostId=<id>`: the `hostId` is only appended when this plugin's row id is numeric (an imported Termix id),
because this plugin otherwise generates its own UUIDs and Termix would answer "Host not found". With a UUID the link opens
the configured Termix workspace instead. The view follows the protocol: `ssh → terminal`, `sftp → file-manager`,
`rdp → rdp`, `vnc → vnc`.

## AI context provider

`termix-remote-context` (scope `custom`) is registered by the server half and called as `read(actor, input, { db, store,
host })` after the plugin's migrations. It returns:

```json
{
  "available": true,
  "hostCount": 12,
  "hosts": [{ "name": "prod-web-01", "hostname": "10.0.0.12", "protocol": "ssh", "folder": "Clients / Acme" }]
}
```

At most 20 hosts, newest first. Notes are deliberately excluded, no credential exists in the schema, and failures degrade
to `{ available: false, reason: 'unauthenticated' | 'unavailable' }` rather than raw error text.

## Uninstall

Disable the plugin first. Removing it with data purge drops its private schema (including `termix_hosts`). The Termix
server settings live in the host's own settings and are **not** touched by disabling or removing this plugin — an
administrator clears them in Settings, or from this page's config card.
