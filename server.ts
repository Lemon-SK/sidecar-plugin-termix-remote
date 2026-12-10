/**
 * "Termix Remote" — SERVER HALF (`server.ts`) of a standalone SDK 1.1 runtime plugin.
 *
 * Bundled to `dist/server.mjs` at install time and imported ONLY by the host's runtime server loader, and only while the
 * plugin's persisted lifecycle row is `enabled`. It runs with the application's own privileges — it is trusted code, not a
 * sandbox. The import rules of the runtime server bundler are strict on purpose: this file may import ONLY `zod` (no
 * `node:*`, no app modules, no npm packages, no dynamic `import()`, no `require`).
 *
 * What the host provides (SDK 1.1 runtime server contract):
 *  - `ctx.db.query(text, params)` — parameterized SQL against THIS plugin's private schema. The host sets `search_path`
 *    to `plg_<slug>_<hash>` for every statement inside a transaction that holds the plugin's lifecycle row, so migrations
 *    and every query below use UNQUALIFIED table names (`termix_hosts`, never `public.termix_hosts`), one statement per
 *    call.
 *  - `ctx.store` — the host's zero-DDL record store (`app_plugin_records`), scoped to this plugin. `get/set(collection,
 *    key)` without `personal: true` addresses a SHARED record, which is exactly what the Termix server URL is: one
 *    installation-wide setting, same as the directory. `get` answers `{ key, data, ... } | null`.
 *  - `ctx.secrets` — the host's server-only secret store, one file per plugin. `has(key)` is safe for an administrator UI
 *    and returns a boolean, never the value; `set`/`delete` require `manage_settings`, which is already the permission on
 *    this plugin's `config` routes. This file never sends a secret to a browser.
 *  - `ctx.actor` (`{ userId, securityLevel, displayName }`, established by the host — never by request input),
 *    `ctx.params` (`hosts/:id`), `ctx.query`, `ctx.body`, `ctx.method`, `ctx.path`.
 *
 * The host owns authentication, the permission check (`apiRoutes[].requiresPermission`), the timeout, the CSRF/origin
 * rules, and the migration run that happens BEFORE the first handler call — so `termix_hosts` already exists here.
 *
 * CONFIGURATION: this plugin owns 100% of its Termix settings — `baseUrl` in `ctx.store` (`config` / `termix`, shared),
 * the API key in `ctx.secrets` (`termix_api_key`). Nothing is read from or written to the host's global settings, so the
 * plugin is self-contained. A host row holds no credential at all and the `config` routes expose only
 * `{ baseUrl, hasApiKey }`. Failures always answer a fixed `{ error: '<code>' }`: no SQL text, no driver message, no row
 * dump, no secret.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlDatabase = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

/** `ctx.store` — narrowed to the two calls used here. A record is `{ key, data, personal, createdAt, updatedAt }`. */
type Store = {
    get?: (collection: string, key: string, options?: { personal?: boolean }) => Promise<unknown>;
    set?: (collection: string, key: string, data: unknown, options?: { personal?: boolean }) => Promise<unknown>;
};

/** `ctx.secrets` — server-only, never returns a stored value except through `has`. */
type Secrets = {
    has?: (key: string) => Promise<boolean>;
    set?: (key: string, value: string) => Promise<void>;
    delete?: (key: string) => Promise<boolean>;
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly store?: Store;
    readonly secrets?: Secrets;
};

/** A handler answers plain JSON (200) or `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

const hasActor = (actor: Actor): boolean => {
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.length > 0 && id.length <= 128;
};

/**
 * A `ctx.store`/`ctx.secrets` refusal carries a `code` on the host's error object. `forbidden` is a real permission answer
 * for the caller (403); anything else (`invalid_name`, `invalid_value`, `conflict`, …) is treated as "storage is
 * unavailable" so no internal message ever reaches the client.
 */
const scopedFailure = (error: unknown) => {
    const code = isRecord(error) ? error.code : undefined;
    return code === 'forbidden' ? fail(403, 'forbidden') : fail(503, 'unavailable');
};

/* -------------------------------------------------------------------------- */
/* Shapes and limits                                                          */
/* -------------------------------------------------------------------------- */

const PROTOCOLS = ['ssh', 'sftp', 'rdp', 'vnc'] as const;
type Protocol = (typeof PROTOCOLS)[number];

/** Default ports per protocol, mirroring the client form. The stored port always wins. */
const DEFAULT_PORTS: Readonly<Record<Protocol, number>> = Object.freeze({ ssh: 22, sftp: 22, rdp: 3389, vnc: 5900 });

const MAX_NAME = 120;
const MAX_HOSTNAME = 255;
const MAX_PROTOCOL = 16;
const MAX_FOLDER = 80;
const MAX_NOTES = 4000;
const DEFAULT_FOLDER = 'General';
const MAX_PAGE = 200;
const DEFAULT_PAGE = 200;

const asProtocol = (value: unknown): Protocol | null =>
    typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value) ? (value as Protocol) : null;

/** Opaque row ids are TEXT. The server generates UUIDs, but an imported id stays readable. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const safeId = (value: unknown): string | null => (typeof value === 'string' && SAFE_ID.test(value) ? value : null);

/** `crypto.randomUUID()` from the global Web Crypto API (no `node:crypto` import is allowed here). */
const newHostId = (): string => {
    const source = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof source?.randomUUID === 'function') return source.randomUUID();
    // Fallback keeps the id shape valid even on an exotic runtime without Web Crypto.
    const hex = '0123456789abcdef';
    let out = '';
    for (let index = 0; index < 32; index += 1) {
        out += hex[Math.floor(Math.random() * 16)];
        if (index === 7 || index === 11 || index === 15 || index === 19) out += '-';
    }
    return out;
};

const COLUMNS = `id, name, hostname, port, protocol, folder, notes,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * A host address: a DNS name or an IP literal. No whitespace, no URL scheme, no path, no credentials, so it can never be
 * turned into a link that leaves the configured Termix origin or smuggle a second URL into the directory.
 */
const hostnameSchema = z.string().trim().min(1).max(MAX_HOSTNAME)
    .regex(/^[^\s/\\?#@]+$/, 'Expected a hostname or IP address without a scheme or path.');

const folderSchema = z.string().max(MAX_FOLDER);

const portSchema = z.coerce.number().int().min(1).max(65535);

const createHostSchema = z.object({
    name: z.string().trim().min(1).max(MAX_NAME),
    hostname: hostnameSchema,
    port: portSchema.optional(),
    protocol: z.enum(PROTOCOLS).optional(),
    folder: folderSchema.optional(),
    notes: z.string().max(MAX_NOTES).optional(),
}).strict();

const updateHostSchema = z.object({
    name: z.string().trim().min(1).max(MAX_NAME).optional(),
    hostname: hostnameSchema.optional(),
    port: portSchema.optional(),
    protocol: z.enum(PROTOCOLS).optional(),
    folder: folderSchema.optional(),
    notes: z.string().max(MAX_NOTES).optional(),
}).strict();

/** Normalise a folder label: trimmed, collapsed, bounded, and `General` when empty. */
const folderLabel = (value: unknown): string => {
    if (typeof value !== 'string') return DEFAULT_FOLDER;
    const collapsed = value.replace(/\s+/g, ' ').trim().slice(0, MAX_FOLDER);
    return collapsed.length > 0 ? collapsed : DEFAULT_FOLDER;
};

const notesText = (value: unknown): string => (typeof value === 'string' ? value.slice(0, MAX_NOTES) : '');

const configSchema = z.object({
    baseUrl: z.string().max(512).optional(),
    apiKey: z.string().max(512).optional(),
    clearApiKey: z.boolean().optional(),
}).strict();

/** An `http(s)` URL with no credentials, query or fragment, normalised without a trailing slash. */
const normalizeBaseUrl = (value: string): string | null => {
    const trimmed = value.trim();
    if (trimmed.length === 0) return '';
    if (trimmed.length > 512) return null;
    try {
        const url = new URL(trimmed);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        if (url.username || url.password) return null;
        if (url.search || url.hash) return null;
        const pathname = url.pathname.replace(/\/+$/, '');
        return `${url.origin}${pathname}`;
    } catch {
        return null;
    }
};

const queryText = (value: unknown, max: number): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim().slice(0, max);
    return trimmed.length > 0 ? trimmed : null;
};

const pageSize = (value: unknown): number => {
    const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
    if (!Number.isFinite(parsed)) return DEFAULT_PAGE;
    return Math.min(MAX_PAGE, Math.max(1, Math.trunc(parsed)));
};

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)         */
/* -------------------------------------------------------------------------- */

/**
 * GET hosts — the whole directory, newest first within `(folder, name)`. Optional `?protocol=`, `?folder=` and `?q=`
 * narrow it server-side; the page filters locally from one bounded read (200 rows) so search never round-trips.
 */
const listHosts = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    if (!hasActor(ctx.actor)) return fail(401, 'unauthenticated');

    const requestedProtocol = queryText(ctx.query?.protocol, MAX_PROTOCOL);
    if (requestedProtocol !== null && requestedProtocol !== 'all' && asProtocol(requestedProtocol) === null) {
        return fail(400, 'invalid_request');
    }
    const protocol = asProtocol(requestedProtocol);
    const requestedFolder = queryText(ctx.query?.folder, MAX_FOLDER);
    const folder = requestedFolder !== null && requestedFolder !== 'all' ? folderLabel(requestedFolder) : null;
    const search = queryText(ctx.query?.q, MAX_NAME);
    const limit = pageSize(ctx.query?.limit);

    const params: unknown[] = [];
    const where: string[] = [];
    if (protocol) {
        params.push(protocol);
        where.push(`protocol = $${params.length}`);
    }
    if (folder) {
        params.push(folder);
        where.push(`folder = $${params.length}`);
    }
    if (search) {
        // `strpos` keeps `%` and `_` literal: the value is data, never a pattern.
        params.push(search.toLowerCase());
        const at = params.length;
        where.push(`(strpos(lower(name), $${at}) > 0 OR strpos(lower(hostname), $${at}) > 0
            OR strpos(lower(folder), $${at}) > 0 OR strpos(lower(notes), $${at}) > 0)`);
    }

    const clause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
    try {
        const rows = await database.query(
            `SELECT ${COLUMNS} FROM termix_hosts${clause} ORDER BY folder ASC, name ASC LIMIT ${limit}`,
            params,
        );
        return ok({ items: rows, count: rows.length, protocol: protocol ?? 'all', folder: folder ?? 'all' });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** POST hosts — one directory entry. The id is generated here; the client never picks it. */
const createHost = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    if (!hasActor(ctx.actor)) return fail(401, 'unauthenticated');

    const parsed = createHostSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    const protocol = parsed.data.protocol ?? 'ssh';
    const port = parsed.data.port ?? DEFAULT_PORTS[protocol];

    try {
        const rows = await database.query(
            `INSERT INTO termix_hosts (id, name, hostname, port, protocol, folder, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING ${COLUMNS}`,
            [
                newHostId(),
                parsed.data.name,
                parsed.data.hostname,
                port,
                protocol,
                folderLabel(parsed.data.folder),
                notesText(parsed.data.notes),
            ],
        );
        return ok({ item: rows[0] ?? null }, 201);
    } catch {
        return fail(503, 'unavailable');
    }
};

/** PATCH hosts/:id — merge the supplied fields onto one row. An empty patch is rejected, not a no-op. */
const updateHost = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    if (!hasActor(ctx.actor)) return fail(401, 'unauthenticated');

    const id = safeId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    const parsed = updateHostSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const patch = parsed.data;
    if (patch.name === undefined && patch.hostname === undefined && patch.port === undefined
        && patch.protocol === undefined && patch.folder === undefined && patch.notes === undefined) {
        return fail(400, 'invalid_request');
    }

    try {
        const rows = await database.query(
            `UPDATE termix_hosts
                SET name = COALESCE($2, name),
                    hostname = COALESCE($3, hostname),
                    port = COALESCE($4, port),
                    protocol = COALESCE($5, protocol),
                    folder = COALESCE($6, folder),
                    notes = COALESCE($7, notes),
                    updated_at = now()
              WHERE id = $1
              RETURNING ${COLUMNS}`,
            [
                id,
                patch.name ?? null,
                patch.hostname ?? null,
                patch.port ?? null,
                patch.protocol ?? null,
                patch.folder === undefined ? null : folderLabel(patch.folder),
                patch.notes === undefined ? null : notesText(patch.notes),
            ],
        );
        return rows[0] ? ok({ item: rows[0] }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** DELETE hosts/:id — drop one directory entry (it holds no credential, so nothing else is affected). */
const deleteHost = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    if (!hasActor(ctx.actor)) return fail(401, 'unauthenticated');

    const id = safeId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = await database.query('DELETE FROM termix_hosts WHERE id = $1 RETURNING id', [id]);
        return rows[0] ? ok({ deleted: String(rows[0].id ?? id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* Configuration storage (this plugin's own `ctx.store` + `ctx.secrets`)       */
/* -------------------------------------------------------------------------- */

/** Shared (no `personal`) record: the Termix server is one installation-wide setting, like the directory. */
const CONFIG_COLLECTION = 'config';
const CONFIG_KEY = 'termix';
const API_KEY_SECRET = 'termix_api_key';

/** The stored URL, defensively narrowed: a missing record, a missing field or a non-string all read as `""`. */
const storedBaseUrl = (record: unknown): string => {
    if (!isRecord(record) || !isRecord(record.data)) return '';
    const value = record.data.baseUrl;
    return typeof value === 'string' ? value.slice(0, 512) : '';
};

/** GET config — this plugin's own Termix settings: never the key, only whether one is stored. */
const getConfig = async (raw: unknown) => {
    const ctx = asContext(raw);
    const store = ctx.store;
    const secrets = ctx.secrets;
    if (typeof store?.get !== 'function' || typeof secrets?.has !== 'function') return fail(503, 'unavailable');

    try {
        const record = await store.get(CONFIG_COLLECTION, CONFIG_KEY);
        const hasApiKey = await secrets.has(API_KEY_SECRET);
        return ok({ baseUrl: storedBaseUrl(record), hasApiKey: Boolean(hasApiKey) });
    } catch (error) {
        return scopedFailure(error);
    }
};

/**
 * PUT config — write the Termix server URL into this plugin's shared record and the API key into its secret store.
 * `baseUrl: ""` clears the URL deliberately; `apiKey: ""` or `clearApiKey: true` deletes the stored key; omitting `apiKey`
 * keeps it ("leave blank to keep the saved key"). Everything is validated BEFORE the first write, so a rejected patch
 * changes nothing.
 */
const putConfig = async (raw: unknown) => {
    const ctx = asContext(raw);
    const store = ctx.store;
    const secrets = ctx.secrets;
    if (typeof store?.get !== 'function' || typeof store.set !== 'function'
        || typeof secrets?.has !== 'function' || typeof secrets.set !== 'function'
        || typeof secrets.delete !== 'function') {
        return fail(503, 'unavailable');
    }

    const parsed = configSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    let baseUrl: string | undefined;
    if (parsed.data.baseUrl !== undefined) {
        const normalized = normalizeBaseUrl(parsed.data.baseUrl);
        if (normalized === null) return fail(400, 'invalid_request');
        baseUrl = normalized;
    }

    /** `undefined` keeps the stored key, `null` deletes it, a string replaces it. */
    let apiKey: string | null | undefined;
    if (parsed.data.apiKey !== undefined) {
        if (parsed.data.apiKey === '') {
            apiKey = null;
        } else {
            const trimmed = parsed.data.apiKey.trim();
            // A whitespace-only value is "no key typed", not a clear: only `""` and `clearApiKey` delete.
            if (trimmed.length > 0) {
                // An interior space is a paste error, not part of a key; a key over 512 chars cannot be stored either.
                if (trimmed.length > 512 || /\s/.test(trimmed)) return fail(400, 'invalid_request');
                apiKey = trimmed;
            }
        }
    }
    // An explicit clear wins over a key sent in the same patch: it is the unambiguous instruction.
    if (parsed.data.clearApiKey === true) apiKey = null;

    if (baseUrl === undefined && apiKey === undefined) return fail(400, 'invalid_request');

    try {
        if (baseUrl !== undefined) await store.set(CONFIG_COLLECTION, CONFIG_KEY, { baseUrl });
        if (apiKey === null) await secrets.delete(API_KEY_SECRET);
        else if (typeof apiKey === 'string') await secrets.set(API_KEY_SECRET, apiKey);

        // Answer with the persisted state, not with what was asked for.
        const record = await store.get(CONFIG_COLLECTION, CONFIG_KEY);
        const hasApiKey = await secrets.has(API_KEY_SECRET);
        return ok({ baseUrl: storedBaseUrl(record), hasApiKey: Boolean(hasApiKey) });
    } catch (error) {
        return scopedFailure(error);
    }
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const termixRemoteContextProvider = {
    id: 'termix-remote-context',
    label: 'Termix Remote',
    scope: 'custom' as const,
    description: 'Host count and up to 20 remote hosts (name, hostname, protocol, folder) stored by the Termix Remote plugin. Never includes credentials.',
    /** Validated by the host BEFORE `read` runs; this provider takes no input. */
    inputSchema: z.object({}).strict(),
    /**
     * Bounded, non-secret projection. No notes are included on purpose: notes are free text and may hold anything an
     * administrator typed. Failures degrade to a fixed reason code, never driver text.
     */
    async read(actor: Actor, _input: unknown, ctx?: RouteContext) {
        if (!hasActor(actor)) return { data: { available: false, reason: 'unauthenticated' } };
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };

        try {
            const rows = await database.query(
                'SELECT name, hostname, protocol, folder FROM termix_hosts ORDER BY updated_at DESC LIMIT 20',
            );
            const counted = await database.query('SELECT count(*)::int AS hosts FROM termix_hosts');
            const hosts = rows.map(row => ({
                name: String(row.name ?? '').slice(0, MAX_NAME),
                hostname: String(row.hostname ?? '').slice(0, MAX_HOSTNAME),
                protocol: asProtocol(row.protocol) ?? 'ssh',
                folder: folderLabel(row.folder),
            })).filter(host => host.name.length > 0);

            return {
                data: {
                    available: true,
                    hostCount: Number(counted[0]?.hosts ?? 0),
                    hosts,
                },
                sources: [{ type: 'plugin', label: 'Termix Remote', ref: 'plugin.termix-remote' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/** SDK 1.1 server entry: route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest. */
export const routes = [
    { id: 'list-hosts', handler: listHosts },
    { id: 'create-host', handler: createHost },
    { id: 'update-host', handler: updateHost },
    { id: 'delete-host', handler: deleteHost },
    { id: 'get-config', handler: getConfig },
    { id: 'put-config', handler: putConfig },
];

export const aiContextProviders = [termixRemoteContextProvider];

export default { routes, aiContextProviders };
