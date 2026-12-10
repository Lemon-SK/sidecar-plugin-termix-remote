/**
 * "Termix Remote" — CLIENT HALF (`index.tsx`) of a standalone SDK 1.1 runtime plugin.
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from
 * `/api/plugins/plugin.termix-remote/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims,
 * so these components share the host's single React instance — but the bundle may import ONLY `react` and its own
 * relative files: no app modules, no `node:*`, no npm packages (so no icon library — every icon below is inline SVG).
 *
 * Two contributions:
 *  - `pages`: the full-screen Termix Remote directory mounted at `/p/plugin.termix-remote` (`{ subpath, apiBase }`);
 *  - `dashboardWidgets`: a compact summary card on the dashboard.
 *
 * Every data call is a same-origin `fetch` against `/api/p/plugin.termix-remote/...` — this plugin's own `server.ts`,
 * behind the host's permission gate (`requiresPermission` in the manifest). No host table is read or written here.
 *
 * The Termix server settings (`baseUrl`, API key) are administrator-only: the `config` routes are gated by
 * `manage_settings`, so a non-administrator sees an explanatory lock card and no launch links. The API key is write-only
 * in this UI — the page only ever learns whether one is stored.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

const PROTOCOLS = ['ssh', 'sftp', 'rdp', 'vnc'] as const;
type Protocol = (typeof PROTOCOLS)[number];
type ProtocolFilter = Protocol | 'all';

type TermixHost = {
    id: string;
    name: string;
    hostname: string;
    port: number;
    protocol: Protocol;
    folder: string;
    notes: string;
    created_at: string;
    updated_at: string;
};

type TermixConfig = { baseUrl: string; hasApiKey: boolean };

type HostDraft = {
    name: string;
    hostname: string;
    port: number;
    protocol: Protocol;
    folder: string;
    notes: string;
};

type EditorState = { mode: 'create' } | { mode: 'edit'; host: TermixHost };

/** Both host-supplied props are optional so a hand-mounted component still works in a standalone bundle. */
type PageProps = { subpath?: string; apiBase?: string };
type WidgetProps = { accountDisplayName?: string };

const DEFAULT_API_BASE = '/api/p/plugin.termix-remote';
const PAGE_HREF = '/p/plugin.termix-remote';

const MAX_NAME = 120;
const MAX_HOSTNAME = 255;
const MAX_FOLDER = 80;
const MAX_NOTES = 4000;
const DEFAULT_FOLDER = 'General';
const HOST_LIMIT = 200;

const PROTOCOL_META: Readonly<Record<Protocol, {
    label: string;
    port: number;
    view: string;
    badge: string;
    glyph: string;
}>> = Object.freeze({
    ssh: {
        label: 'SSH',
        port: 22,
        view: 'terminal',
        badge: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
        glyph: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    },
    sftp: {
        label: 'SFTP',
        port: 22,
        view: 'file-manager',
        badge: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
        glyph: 'bg-sky-500/10 text-sky-600 dark:text-sky-400',
    },
    rdp: {
        label: 'RDP',
        port: 3389,
        view: 'rdp',
        badge: 'border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300',
        glyph: 'bg-violet-500/10 text-violet-600 dark:text-violet-400',
    },
    vnc: {
        label: 'VNC',
        port: 5900,
        view: 'vnc',
        badge: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
        glyph: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
    },
});

const ERROR_COPY: Readonly<Record<string, string>> = Object.freeze({
    unavailable: 'The plugin database is unavailable right now. Try again in a moment.',
    invalid_request: 'That request was rejected. Check the name, address and port.',
    not_found: 'That host no longer exists. Refresh the directory.',
    forbidden: 'Administrator access is required for the Termix server settings.',
    unauthenticated: 'Your session expired. Sign in again.',
});

const errorCopy = (code: string | null): string | null =>
    code ? ERROR_COPY[code] ?? 'The request failed. Try again.' : null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const asProtocol = (value: unknown): Protocol | null =>
    typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value) ? (value as Protocol) : null;

/** Defensive read of the plugin's own API: an unexpected shape yields `null`, never a crash. */
const parseHost = (value: unknown): TermixHost | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null;
    const rawPort = typeof value.port === 'number' ? value.port : Number.parseInt(String(value.port ?? ''), 10);
    const port = Number.isFinite(rawPort) ? Math.min(65535, Math.max(1, Math.trunc(rawPort))) : 22;
    return {
        id: value.id,
        name: value.name.slice(0, MAX_NAME),
        hostname: typeof value.hostname === 'string' ? value.hostname.slice(0, MAX_HOSTNAME) : '',
        port,
        protocol: asProtocol(value.protocol) ?? 'ssh',
        folder: typeof value.folder === 'string' && value.folder.trim().length > 0
            ? value.folder.slice(0, MAX_FOLDER)
            : DEFAULT_FOLDER,
        notes: typeof value.notes === 'string' ? value.notes.slice(0, MAX_NOTES) : '',
        created_at: typeof value.created_at === 'string' ? value.created_at : '',
        updated_at: typeof value.updated_at === 'string' ? value.updated_at : '',
    };
};

const parseHostList = (body: unknown): { items: TermixHost[]; error: string | null } => {
    if (!isRecord(body)) return { items: [], error: 'unavailable' };
    const error = typeof body.error === 'string' ? body.error : null;
    const items = Array.isArray(body.items)
        ? body.items.map(parseHost).filter((item): item is TermixHost => item !== null)
        : [];
    return { items, error };
};

const parseConfig = (body: unknown): { config: TermixConfig | null; error: string | null } => {
    if (!isRecord(body)) return { config: null, error: 'unavailable' };
    if (typeof body.error === 'string') return { config: null, error: body.error };
    const raw = isRecord(body.config) ? body.config : body;
    if (typeof raw.baseUrl !== 'string' && typeof raw.hasApiKey !== 'boolean') {
        return { config: null, error: 'unavailable' };
    }
    return {
        config: {
            baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl.slice(0, 512) : '',
            hasApiKey: raw.hasApiKey === true,
        },
        error: null,
    };
};

/** Same-origin JSON call with `credentials: 'same-origin'`; the session cookie is what authorises the request. */
const call = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
            accept: 'application/json',
            ...(init?.body ? { 'content-type': 'application/json' } : {}),
            ...init?.headers,
        },
    });
    return response.json().catch(() => null) as Promise<unknown>;
};

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const folderOf = (host: TermixHost): string => (host.folder.trim().length > 0 ? host.folder : DEFAULT_FOLDER);

const formatWhen = (iso: string): string => {
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return 'unknown';
    const elapsed = Date.now() - parsed;
    if (elapsed >= 0 && elapsed < 60_000) return 'just now';
    if (elapsed >= 0 && elapsed < 3_600_000) return `${Math.max(1, Math.floor(elapsed / 60_000))}m ago`;
    if (elapsed >= 0 && elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h ago`;
    if (elapsed >= 0 && elapsed < 7 * 86_400_000) return `${Math.floor(elapsed / 86_400_000)}d ago`;
    return new Date(parsed).toISOString().slice(0, 10);
};

/** `http(s)` origin + path without a trailing slash, or `null` when the value cannot be used as a link base. */
const normalizeBase = (value: string): string | null => {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    try {
        const url = new URL(trimmed);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        if (url.username || url.password) return null;
        return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
        return null;
    }
};

/**
 * A Termix launch URL for one host. Termix's own deep link is `?view=<view>&hostId=<id>`; the id is only forwarded when
 * it is numeric, because this plugin's ids are its own UUIDs and Termix would answer "Host not found" for them. Without a
 * numeric id the link opens the Termix workspace the directory belongs to.
 */
const launchHref = (base: string | null, host: TermixHost): string | null => {
    if (!base) return null;
    const view = PROTOCOL_META[host.protocol].view;
    if (/^\d+$/.test(host.id)) {
        return `${base}/?view=${encodeURIComponent(view)}&hostId=${encodeURIComponent(host.id)}`;
    }
    return `${base}/`;
};

/** The address a person would copy into their own client: no credentials, no scheme. */
const hostAddress = (host: TermixHost): string => `${host.hostname}:${host.port}`;

/* -------------------------------------------------------------------------- */
/* Look & feel                                                                */
/* -------------------------------------------------------------------------- */

const Svg = ({ className, children }: { className?: string; children: ReactNode }) => (
    <svg
        className={className}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        {children}
    </svg>
);

const ServerIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <rect x="3" y="4" width="18" height="7" rx="2" />
        <rect x="3" y="13" width="18" height="7" rx="2" />
        <path d="M7 7.5h.01M7 16.5h.01" />
    </Svg>
);

const SearchIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <circle cx="11" cy="11" r="6.5" />
        <path d="m16 16 4.5 4.5" />
    </Svg>
);

const PlusIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M12 5v14M5 12h14" />
    </Svg>
);

const PencilIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M4 20h4l10-10a2.5 2.5 0 0 0-3.5-3.5L4.5 16.5 4 20Z" />
        <path d="m13.5 7 3.5 3.5" />
    </Svg>
);

const TrashIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
        <path d="M10 11v6M14 11v6" />
    </Svg>
);

const ExternalIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M14 4h6v6" />
        <path d="M20 4 11 13" />
        <path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
    </Svg>
);

const CloseIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="m6 6 12 12M18 6 6 18" />
    </Svg>
);

const FolderIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
    </Svg>
);

const TerminalIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="m7 9 3 3-3 3M13 15h4" />
    </Svg>
);

const MonitorIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <rect x="2.5" y="4" width="19" height="12" rx="2" />
        <path d="M9 20h6M12 16v4" />
    </Svg>
);

const ScreenIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <rect x="3" y="5" width="18" height="12" rx="2" />
        <path d="M8 21h8M4 9h16" />
    </Svg>
);

const ShieldIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M12 3 5 6v5c0 4.5 3 8.2 7 10 4-1.8 7-5.5 7-10V6l-7-3Z" />
        <path d="m9 12 2 2 4-4" />
    </Svg>
);

const AlertIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M12 4 3 20h18L12 4Z" />
        <path d="M12 10v4M12 17h.01" />
    </Svg>
);

const CheckIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="m5 13 4 4L19 7" />
    </Svg>
);

const RefreshIcon = ({ className }: { className?: string }) => (
    <Svg className={className}>
        <path d="M20 12a8 8 0 1 1-2.4-5.7" />
        <path d="M20 4v5h-5" />
    </Svg>
);

const ProtocolGlyph = ({ protocol, className }: { protocol: Protocol; className?: string }) => {
    if (protocol === 'rdp') return <MonitorIcon className={className} />;
    if (protocol === 'vnc') return <ScreenIcon className={className} />;
    if (protocol === 'sftp') return <FolderIcon className={className} />;
    return <TerminalIcon className={className} />;
};

const ProtocolBadge = ({ protocol }: { protocol: Protocol }) => (
    <span
        data-termix-protocol={protocol}
        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${PROTOCOL_META[protocol].badge}`}
    >
        {PROTOCOL_META[protocol].label}
    </span>
);

const FieldLabel = ({ htmlFor, children }: { htmlFor: string; children: ReactNode }) => (
    <label htmlFor={htmlFor} className="app-section-label">
        {children}
    </label>
);

const ErrorNote = ({ message, onDismiss }: { message: string; onDismiss?: () => void }) => (
    <p
        role="alert"
        data-termix-error
        className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300"
    >
        <AlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1">{message}</span>
        {onDismiss && (
            <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 opacity-70 hover:opacity-100">
                <CloseIcon className="h-3.5 w-3.5" />
            </button>
        )}
    </p>
);

const NoticeNote = ({ message }: { message: string }) => (
    <p
        role="status"
        data-termix-notice
        className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300"
    >
        <CheckIcon className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0">{message}</span>
    </p>
);

const IconButton = ({
    label,
    onClick,
    disabled,
    children,
    className = '',
    dataAttribute,
}: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
    children: ReactNode;
    className?: string;
    dataAttribute?: string;
}) => (
    <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        title={label}
        data-termix-action={dataAttribute}
        className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-200 text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 ${className}`}
    >
        {children}
    </button>
);

/* -------------------------------------------------------------------------- */
/* Host form dialog                                                           */
/* -------------------------------------------------------------------------- */

const HostDialog = ({
    editor,
    folders,
    onClose,
    onSubmit,
}: {
    editor: EditorState;
    folders: readonly string[];
    onClose: () => void;
    onSubmit: (draft: HostDraft) => Promise<string | null>;
}) => {
    const existing = editor.mode === 'edit' ? editor.host : null;
    const formId = useId();
    const nameId = `${formId}-name`;
    const hostnameId = `${formId}-hostname`;
    const portId = `${formId}-port`;
    const folderId = `${formId}-folder`;
    const notesId = `${formId}-notes`;
    const folderListId = `${formId}-folders`;

    const [name, setName] = useState(existing?.name ?? '');
    const [hostname, setHostname] = useState(existing?.hostname ?? '');
    const [protocol, setProtocol] = useState<Protocol>(existing?.protocol ?? 'ssh');
    const [port, setPort] = useState<string>(String(existing?.port ?? PROTOCOL_META.ssh.port));
    const [folder, setFolder] = useState(existing?.folder ?? DEFAULT_FOLDER);
    const [notes, setNotes] = useState(existing?.notes ?? '');
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState(false);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !pending) onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [onClose, pending]);

    const chooseProtocol = (next: Protocol) => {
        setPort(current => (current.trim() === String(PROTOCOL_META[protocol].port) || current.trim() === ''
            ? String(PROTOCOL_META[next].port)
            : current));
        setProtocol(next);
    };

    const submit = async () => {
        const cleanName = name.trim();
        const cleanHostname = hostname.trim();
        if (cleanName.length === 0) { setError('Give the host a name.'); return; }
        if (cleanName.length > MAX_NAME) { setError(`The name must be at most ${MAX_NAME} characters.`); return; }
        if (cleanHostname.length === 0) { setError('Enter a hostname or IP address.'); return; }
        if (cleanHostname.length > MAX_HOSTNAME) { setError(`The address must be at most ${MAX_HOSTNAME} characters.`); return; }
        if (/[\s/\\?#@]/.test(cleanHostname)) {
            setError('Enter a hostname or IP address only — no scheme, path, query or whitespace.');
            return;
        }
        const parsedPort = Number.parseInt(port, 10);
        if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535 || String(parsedPort) !== port.trim()) {
            setError('The port must be a whole number between 1 and 65535.');
            return;
        }
        if (folder.trim().length > MAX_FOLDER) { setError(`The folder must be at most ${MAX_FOLDER} characters.`); return; }
        if (notes.length > MAX_NOTES) { setError(`Notes must be at most ${MAX_NOTES} characters.`); return; }

        setPending(true);
        setError(null);
        try {
            const failure = await onSubmit({
                name: cleanName,
                hostname: cleanHostname,
                port: parsedPort,
                protocol,
                folder: folder.trim().length > 0 ? folder.trim() : DEFAULT_FOLDER,
                notes: notes.trim(),
            });
            if (failure) setError(failure);
            else onClose();
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-zinc-950/50 p-4 backdrop-blur-sm sm:items-center"
            onMouseDown={event => { if (event.target === event.currentTarget && !pending) onClose(); }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={`${formId}-title`}
                data-termix-dialog={editor.mode}
                className="app-panel my-auto w-full max-w-lg p-5 shadow-xl"
            >
                <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                        <p className="app-eyebrow">{editor.mode === 'create' ? 'New host' : 'Edit host'}</p>
                        <h3 id={`${formId}-title`} className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                            {editor.mode === 'create' ? 'Add a remote host' : existing?.name ?? 'Remote host'}
                        </h3>
                    </div>
                    <IconButton label="Close" onClick={onClose} disabled={pending}>
                        <CloseIcon className="h-4 w-4" />
                    </IconButton>
                </div>

                <form
                    className="mt-4 flex flex-col gap-4"
                    onSubmit={event => { event.preventDefault(); void submit(); }}
                >
                    <div className="flex flex-col gap-1.5">
                        <FieldLabel htmlFor={nameId}>Name</FieldLabel>
                        <input
                            id={nameId}
                            value={name}
                            onChange={event => setName(event.target.value)}
                            maxLength={MAX_NAME}
                            placeholder="prod-web-01"
                            autoFocus
                            disabled={pending}
                            className="app-control h-10 w-full px-3 text-sm"
                            data-termix-field="name"
                        />
                    </div>

                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
                        <div className="flex flex-col gap-1.5">
                            <FieldLabel htmlFor={hostnameId}>Hostname or IP</FieldLabel>
                            <input
                                id={hostnameId}
                                value={hostname}
                                onChange={event => setHostname(event.target.value)}
                                maxLength={MAX_HOSTNAME}
                                placeholder="10.0.0.12 or host.example.com"
                                spellCheck={false}
                                autoCapitalize="none"
                                autoComplete="off"
                                disabled={pending}
                                className="app-control h-10 w-full px-3 font-mono text-sm"
                                data-termix-field="hostname"
                            />
                        </div>
                        <div className="flex flex-col gap-1.5">
                            <FieldLabel htmlFor={portId}>Port</FieldLabel>
                            <input
                                id={portId}
                                value={port}
                                onChange={event => setPort(event.target.value.replace(/[^0-9]/g, '').slice(0, 5))}
                                inputMode="numeric"
                                placeholder={String(PROTOCOL_META[protocol].port)}
                                disabled={pending}
                                className="app-control h-10 w-full px-3 font-mono text-sm"
                                data-termix-field="port"
                            />
                        </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                        <span className="app-section-label">Protocol</span>
                        <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="Protocol">
                            {PROTOCOLS.map(entry => {
                                const active = entry === protocol;
                                return (
                                    <button
                                        key={entry}
                                        type="button"
                                        onClick={() => chooseProtocol(entry)}
                                        aria-pressed={active}
                                        disabled={pending}
                                        data-termix-protocol-option={entry}
                                        className={`flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-medium transition ${
                                            active
                                                ? 'border-blue-500/50 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                                                : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800'
                                        }`}
                                    >
                                        <ProtocolGlyph protocol={entry} className="h-3.5 w-3.5" />
                                        {PROTOCOL_META[entry].label}
                                    </button>
                                );
                            })}
                        </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                        <FieldLabel htmlFor={folderId}>Folder</FieldLabel>
                        <input
                            id={folderId}
                            value={folder}
                            onChange={event => setFolder(event.target.value)}
                            maxLength={MAX_FOLDER}
                            placeholder={DEFAULT_FOLDER}
                            list={folderListId}
                            disabled={pending}
                            className="app-control h-10 w-full px-3 text-sm"
                            data-termix-field="folder"
                        />
                        <datalist id={folderListId}>
                            {folders.map(entry => <option key={entry} value={entry} />)}
                        </datalist>
                        <p className="text-[11px] leading-4 text-zinc-500">
                            Groups the directory. Leave blank to file the host under {DEFAULT_FOLDER}.
                        </p>
                    </div>

                    <div className="flex flex-col gap-1.5">
                        <FieldLabel htmlFor={notesId}>Notes</FieldLabel>
                        <textarea
                            id={notesId}
                            value={notes}
                            onChange={event => setNotes(event.target.value.slice(0, MAX_NOTES))}
                            rows={3}
                            maxLength={MAX_NOTES}
                            placeholder="What is this machine for? Never store passwords or keys here."
                            disabled={pending}
                            className="app-control w-full px-3 py-2 text-sm leading-6"
                            data-termix-field="notes"
                        />
                    </div>

                    {error && <ErrorNote message={error} />}

                    <div className="flex items-center justify-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                        <button type="button" onClick={onClose} disabled={pending} className="app-secondary-button text-xs">
                            Cancel
                        </button>
                        <button type="submit" disabled={pending} className="app-primary-button text-xs" data-termix-submit>
                            {pending ? 'Saving…' : editor.mode === 'create' ? 'Add host' : 'Save changes'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* Delete confirmation                                                        */
/* -------------------------------------------------------------------------- */

const DeleteDialog = ({
    host,
    pending,
    error,
    onCancel,
    onConfirm,
}: {
    host: TermixHost;
    pending: boolean;
    error: string | null;
    onCancel: () => void;
    onConfirm: () => void;
}) => {
    const titleId = useId();
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !pending) onCancel(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [onCancel, pending]);

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/50 p-4 backdrop-blur-sm"
            onMouseDown={event => { if (event.target === event.currentTarget && !pending) onCancel(); }}
        >
            <div
                role="alertdialog"
                aria-modal="true"
                aria-labelledby={titleId}
                data-termix-dialog="delete"
                className="app-panel w-full max-w-sm p-5 shadow-xl"
            >
                <div className="flex items-start gap-3">
                    <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-500/10 text-red-600 dark:text-red-400">
                        <TrashIcon className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                        <h3 id={titleId} className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Delete this host?</h3>
                        <p className="mt-1 text-xs leading-5 text-zinc-500">
                            <span className="font-medium text-zinc-700 dark:text-zinc-300">{host.name}</span>
                            {' '}— <span className="font-mono">{hostAddress(host)}</span>. Only this directory entry is removed;
                            nothing is changed in Termix itself.
                        </p>
                    </div>
                </div>

                {error && <div className="mt-3"><ErrorNote message={error} /></div>}

                <div className="mt-4 flex items-center justify-end gap-2">
                    <button type="button" onClick={onCancel} disabled={pending} className="app-secondary-button text-xs">
                        Cancel
                    </button>
                    <button type="button" onClick={onConfirm} disabled={pending} className="app-danger-button text-xs" data-termix-confirm-delete>
                        {pending ? 'Deleting…' : 'Delete host'}
                    </button>
                </div>
            </div>
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* Termix server settings card                                                */
/* -------------------------------------------------------------------------- */

const ConfigCard = ({ base, onConfigChange }: { base: string; onConfigChange: (config: TermixConfig | null) => void }) => {
    const [config, setConfig] = useState<TermixConfig | null>(null);
    const [state, setState] = useState<'loading' | 'ready' | 'forbidden' | 'error'>('loading');
    const [loadError, setLoadError] = useState<string | null>(null);
    const [baseUrl, setBaseUrl] = useState('');
    const [apiKey, setApiKey] = useState('');
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [saved, setSaved] = useState<string | null>(null);
    const urlId = useId();
    const keyId = useId();

    const load = useCallback(async () => {
        setState('loading');
        setLoadError(null);
        try {
            const body = await call(`${base}/config`);
            const parsed = parseConfig(body);
            if (parsed.error === 'forbidden') {
                setConfig(null);
                setState('forbidden');
                onConfigChange(null);
                return;
            }
            if (!parsed.config) {
                setLoadError(errorCopy(parsed.error) ?? ERROR_COPY.unavailable);
                setState('error');
                onConfigChange(null);
                return;
            }
            setConfig(parsed.config);
            setBaseUrl(parsed.config.baseUrl);
            setState('ready');
            onConfigChange(parsed.config);
        } catch {
            setLoadError(ERROR_COPY.unavailable);
            setState('error');
            onConfigChange(null);
        }
    }, [base, onConfigChange]);

    useEffect(() => {
        void load();
    }, [load]);

    const typedUrl = baseUrl.trim();
    const urlDraft = typedUrl !== (config?.baseUrl ?? '');
    const keyDraft = apiKey.trim().length > 0;
    const urlInvalid = urlDraft && typedUrl.length > 0 && normalizeBase(typedUrl) === null;
    const dirty = (urlDraft || keyDraft) && !urlInvalid;

    const save = async () => {
        if (!dirty) return;
        setSaving(true);
        setSaveError(null);
        setSaved(null);
        try {
            const patch: Record<string, string> = {};
            if (urlDraft) patch.baseUrl = typedUrl;
            if (keyDraft) patch.apiKey = apiKey.trim();
            const body = await call(`${base}/config`, { method: 'PUT', body: JSON.stringify(patch) });
            const parsed = parseConfig(body);
            if (!parsed.config) {
                if (parsed.error === 'forbidden') {
                    setConfig(null);
                    setState('forbidden');
                    onConfigChange(null);
                    return;
                }
                setSaveError(errorCopy(parsed.error) ?? ERROR_COPY.unavailable);
                return;
            }
            setConfig(parsed.config);
            setBaseUrl(parsed.config.baseUrl);
            setApiKey('');
            setSaved('Termix server settings saved.');
            onConfigChange(parsed.config);
        } catch {
            setSaveError(ERROR_COPY.unavailable);
        } finally {
            setSaving(false);
        }
    };

    const launchBase = normalizeBase(config?.baseUrl ?? '');

    return (
        <section className="app-panel flex flex-col gap-3 p-4" aria-labelledby="termix-config-title" data-plugin-extension="termix-remote-config">
            <header className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-start gap-2.5">
                    <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-600 dark:text-blue-400">
                        <ServerIcon className="h-4 w-4" />
                    </span>
                    <div>
                        <h3 id="termix-config-title" className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Termix server</h3>
                        <p className="mt-0.5 text-[11px] leading-4 text-zinc-500">
                            Administrator-managed connection used for launch links. The API key is stored server-side and is
                            never returned to this page.
                        </p>
                    </div>
                </div>
                {state === 'ready' && config && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                            launchBase
                                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                : 'border-zinc-300 bg-zinc-100 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400'
                        }`}>
                            {launchBase ? 'URL set' : 'No URL'}
                        </span>
                        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                            config.hasApiKey
                                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                        }`}>
                            {config.hasApiKey ? 'Key stored' : 'No key'}
                        </span>
                    </div>
                )}
            </header>

            {state === 'loading' && <p className="text-xs text-zinc-500" data-termix-config-loading>Loading configuration…</p>}

            {state === 'forbidden' && (
                <p className="flex items-start gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-xs leading-5 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900/60 dark:text-zinc-400">
                    <ShieldIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                        Only administrators can view or change the Termix server settings. Launch links appear here once an
                        administrator has configured a server URL. The host directory below is unaffected.
                    </span>
                </p>
            )}

            {state === 'error' && (
                <div className="flex flex-col gap-2">
                    {loadError && <ErrorNote message={loadError} />}
                    <div>
                        <button type="button" onClick={() => { void load(); }} className="app-secondary-button text-xs">
                            <RefreshIcon className="h-3.5 w-3.5" /> Retry
                        </button>
                    </div>
                </div>
            )}

            {state === 'ready' && config && (
                <>
                    <div className="grid items-end gap-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)_auto]">
                        <div className="flex min-w-0 flex-col gap-1.5">
                            <FieldLabel htmlFor={urlId}>Base URL</FieldLabel>
                            <input
                                id={urlId}
                                value={baseUrl}
                                onChange={event => { setBaseUrl(event.target.value.slice(0, 512)); setSaved(null); }}
                                placeholder="https://termix.example.com"
                                spellCheck={false}
                                autoCapitalize="none"
                                autoComplete="off"
                                inputMode="url"
                                aria-invalid={urlInvalid}
                                className={`app-control h-9 w-full px-3 font-mono text-xs ${urlInvalid ? 'border-red-500/60' : ''}`}
                                data-termix-field="base-url"
                            />
                        </div>
                        <div className="flex min-w-0 flex-col gap-1.5">
                            <FieldLabel htmlFor={keyId}>API key</FieldLabel>
                            <input
                                id={keyId}
                                value={apiKey}
                                onChange={event => { setApiKey(event.target.value.slice(0, 512)); setSaved(null); }}
                                type="password"
                                placeholder={config.hasApiKey ? 'Leave blank to keep the saved key' : 'Paste the Termix API key'}
                                spellCheck={false}
                                autoComplete="new-password"
                                className="app-control h-9 w-full px-3 font-mono text-xs"
                                data-termix-field="api-key"
                            />
                        </div>
                        <button
                            type="button"
                            onClick={() => { void save(); }}
                            disabled={saving || !dirty}
                            className="app-primary-button h-9 text-xs"
                            data-termix-config-save
                        >
                            {saving ? 'Saving…' : 'Save'}
                        </button>
                    </div>

                    {urlInvalid && (
                        <p className="text-[11px] leading-4 text-red-600 dark:text-red-400">
                            Enter a complete http:// or https:// URL, without a query string or credentials.
                        </p>
                    )}
                    {saveError && <ErrorNote message={saveError} onDismiss={() => setSaveError(null)} />}
                    {saved && <NoticeNote message={saved} />}

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-zinc-200 pt-2.5 text-[11px] leading-4 text-zinc-500 dark:border-zinc-800">
                        {launchBase ? (
                            <span className="inline-flex items-center gap-1">
                                <ExternalIcon className="h-3 w-3" />
                                Launch links are active.
                                <a href={`${launchBase}/`} target="_blank" rel="noopener noreferrer" className="font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                                    Open Termix
                                </a>
                            </span>
                        ) : (
                            <span>Launch links stay hidden until a base URL is saved.</span>
                        )}
                        <span>Clear the URL field and save to remove it; the stored API key is kept unless replaced.</span>
                    </div>
                </>
            )}
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* pages — full-screen Termix Remote directory                                */
/* -------------------------------------------------------------------------- */

export const TermixRemotePage = ({ subpath, apiBase = DEFAULT_API_BASE }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/')
        ? apiBase.replace(/\/+$/, '')
        : DEFAULT_API_BASE;

    const [hosts, setHosts] = useState<TermixHost[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const [query, setQuery] = useState('');
    const [protocol, setProtocol] = useState<ProtocolFilter>('all');
    const [folder, setFolder] = useState<string>('all');
    const [ordering, setOrdering] = useState<'folder' | 'recent'>('folder');

    const [editor, setEditor] = useState<EditorState | null>(null);
    const [deleting, setDeleting] = useState<TermixHost | null>(null);
    const [deletePending, setDeletePending] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const [subpathLabel, setSubpathLabel] = useState('');

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const body = await call(`${base}/hosts?limit=${HOST_LIMIT}`);
            const parsed = parseHostList(body);
            setHosts(parsed.items);
            setError(errorCopy(parsed.error));
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setLoading(false);
        }
    }, [base]);

    useEffect(() => {
        void load();
    }, [load]);

    // `subpath` is the host's normalized path below `/p/plugin.termix-remote`; it is echoed so the page can declare routes.
    useEffect(() => {
        setSubpathLabel(typeof subpath === 'string' ? subpath : '');
    }, [subpath]);

    // Notices are transient: they confirm an action but must not become permanent chrome.
    useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(null), 4000);
        return () => clearTimeout(timer);
    }, [notice]);

    const folderOptions = useMemo(() => {
        const unique = new Set<string>();
        for (const host of hosts) unique.add(folderOf(host));
        return [...unique].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    }, [hosts]);

    const counts = useMemo(() => {
        const byProtocol: Record<Protocol, number> = { ssh: 0, sftp: 0, rdp: 0, vnc: 0 };
        for (const host of hosts) byProtocol[host.protocol] += 1;
        return byProtocol;
    }, [hosts]);

    const visible = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return hosts.filter(host => {
            if (protocol !== 'all' && host.protocol !== protocol) return false;
            if (folder !== 'all' && folderOf(host) !== folder) return false;
            if (needle.length === 0) return true;
            const haystack = [host.name, host.hostname, host.folder, host.notes, String(host.port), PROTOCOL_META[host.protocol].label];
            return haystack.some(value => value.toLowerCase().includes(needle));
        });
    }, [hosts, protocol, folder, query]);

    const groups = useMemo(() => {
        const sortByName = (left: TermixHost, right: TermixHost) =>
            left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) || left.hostname.localeCompare(right.hostname);
        if (ordering === 'recent') {
            return [{
                folder: '',
                hosts: [...visible].sort((left, right) => (right.updated_at || '').localeCompare(left.updated_at || '')),
            }];
        }
        const buckets = new Map<string, TermixHost[]>();
        for (const host of visible) {
            const key = folderOf(host);
            const list = buckets.get(key);
            if (list) list.push(host);
            else buckets.set(key, [host]);
        }
        return [...buckets.entries()]
            .sort(([left], [right]) => left.localeCompare(right, undefined, { sensitivity: 'base' }))
            .map(([name, list]) => ({ folder: name, hosts: list.sort(sortByName) }));
    }, [visible, ordering]);

    // The config card owns its own request; the page only needs the URL to render launch links.
    const [launchBase, setLaunchBase] = useState<string | null>(null);
    /** The settings card is the single reader of `config`; it reports changes so launch links update without a reload. */
    const handleConfigChange = useCallback((config: TermixConfig | null) => {
        setLaunchBase(config ? normalizeBase(config.baseUrl) : null);
    }, []);

    const filtersActive = query.trim().length > 0 || protocol !== 'all' || folder !== 'all';

    const resetFilters = () => {
        setQuery('');
        setProtocol('all');
        setFolder('all');
    };

    const submitHost = async (draft: HostDraft): Promise<string | null> => {
        const existing = editor && editor.mode === 'edit' ? editor.host : null;
        try {
            const body = await call(
                existing ? `${base}/hosts/${encodeURIComponent(existing.id)}` : `${base}/hosts`,
                { method: existing ? 'PATCH' : 'POST', body: JSON.stringify(draft) },
            );
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') return errorCopy(record.error);
            if (!parseHost(record.item) && !existing) return 'The host was saved but could not be read back. Refresh the list.';
            setNotice(existing ? 'Host updated.' : 'Host added.');
            await load();
            return null;
        } catch {
            return ERROR_COPY.unavailable;
        }
    };

    const confirmDelete = async () => {
        if (!deleting) return;
        setDeletePending(true);
        setDeleteError(null);
        try {
            const body = await call(`${base}/hosts/${encodeURIComponent(deleting.id)}`, { method: 'DELETE' });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setDeleteError(errorCopy(record.error));
                return;
            }
            setNotice('Host deleted.');
            setDeleting(null);
            await load();
        } catch {
            setDeleteError(ERROR_COPY.unavailable);
        } finally {
            setDeletePending(false);
        }
    };

    const activeProtocols = PROTOCOLS.filter(entry => counts[entry] > 0).length;

    return (
        <section
            className="app-panel flex flex-col gap-4 p-4 sm:p-5"
            data-plugin-extension="termix-remote-home"
            data-termix-subpath={subpathLabel}
        >
            <header className="flex flex-col gap-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                        <p className="app-eyebrow">Remote access</p>
                        <h2 className="app-title">Termix Remote</h2>
                        <p className="app-subtitle">
                            The remote host directory this plugin owns — names, addresses, protocols and folders stored in its
                            own schema. Nothing here is read from, or written to, the host’s own Termix tables, and no
                            credential is stored in this plugin.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={() => setEditor({ mode: 'create' })}
                        className="app-primary-button shrink-0 text-xs"
                        data-termix-add
                    >
                        <PlusIcon className="h-3.5 w-3.5" /> Add host
                    </button>
                </div>

                <dl className="flex flex-wrap gap-2" aria-label="Directory totals">
                    {[
                        { key: 'hosts', label: 'Hosts', value: hosts.length },
                        { key: 'folders', label: 'Folders', value: folderOptions.length },
                        { key: 'protocols', label: 'Protocols', value: activeProtocols },
                        { key: 'shown', label: 'Shown', value: visible.length },
                    ].map(entry => (
                        <div key={entry.key} className="app-panel-muted flex min-w-[5.5rem] flex-col gap-0.5 px-2.5 py-1.5">
                            <dt className="app-section-label">{entry.label}</dt>
                            <dd className="text-sm font-semibold text-zinc-900 dark:text-zinc-100" data-termix-stat={entry.key}>
                                {entry.value}
                            </dd>
                        </div>
                    ))}
                </dl>
            </header>

            <ConfigCard base={base} onConfigChange={handleConfigChange} />

            <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
                <div className="relative min-w-0 flex-1">
                    <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
                    <input
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                        maxLength={MAX_HOSTNAME}
                        placeholder="Search name, address, folder or notes"
                        aria-label="Search hosts"
                        className="app-control h-9 w-full pl-8 pr-8 text-sm"
                        data-termix-search
                    />
                    {query.length > 0 && (
                        <button
                            type="button"
                            onClick={() => setQuery('')}
                            aria-label="Clear search"
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                        >
                            <CloseIcon className="h-3.5 w-3.5" />
                        </button>
                    )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Protocol filter">
                    <button
                        type="button"
                        onClick={() => setProtocol('all')}
                        aria-pressed={protocol === 'all'}
                        data-termix-filter-protocol="all"
                        className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                            protocol === 'all'
                                ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                                : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800'
                        }`}
                    >
                        All protocols
                    </button>
                    {PROTOCOLS.map(entry => (
                        <button
                            key={entry}
                            type="button"
                            onClick={() => setProtocol(entry)}
                            aria-pressed={protocol === entry}
                            data-termix-filter-protocol={entry}
                            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                                protocol === entry
                                    ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                                    : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800'
                            }`}
                        >
                            <ProtocolGlyph protocol={entry} className="h-3 w-3" />
                            {PROTOCOL_META[entry].label}
                            <span className="tabular-nums opacity-60">{counts[entry]}</span>
                        </button>
                    ))}
                </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <label htmlFor="termix-folder-filter" className="sr-only">Folder</label>
                    <select
                        id="termix-folder-filter"
                        value={folder}
                        onChange={event => setFolder(event.target.value)}
                        className="app-control h-8 max-w-[14rem] px-2 text-xs"
                        data-termix-filter-folder
                    >
                        <option value="all">All folders</option>
                        {folderOptions.map(entry => (
                            <option key={entry} value={entry}>{entry}</option>
                        ))}
                    </select>
                    <div className="flex items-center gap-1 rounded-lg border border-zinc-200 p-0.5 dark:border-zinc-700" role="group" aria-label="Ordering">
                        <button
                            type="button"
                            onClick={() => setOrdering('folder')}
                            aria-pressed={ordering === 'folder'}
                            data-termix-order="folder"
                            className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                                ordering === 'folder'
                                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                            }`}
                        >
                            By folder
                        </button>
                        <button
                            type="button"
                            onClick={() => setOrdering('recent')}
                            aria-pressed={ordering === 'recent'}
                            data-termix-order="recent"
                            className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                                ordering === 'recent'
                                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                            }`}
                        >
                            Recently updated
                        </button>
                    </div>
                    {filtersActive && (
                        <button type="button" onClick={resetFilters} className="text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400">
                            Reset filters
                        </button>
                    )}
                </div>
                <button
                    type="button"
                    onClick={() => { void load(); }}
                    disabled={loading}
                    className="app-secondary-button h-8 px-2.5 text-[11px]"
                    data-termix-refresh
                >
                    <RefreshIcon className="h-3.5 w-3.5" /> Refresh
                </button>
            </div>

            {error && <ErrorNote message={error} onDismiss={() => setError(null)} />}
            {notice && <NoticeNote message={notice} />}

            {loading ? (
                <p className="text-xs text-zinc-500" data-termix-loading>Loading hosts…</p>
            ) : hosts.length === 0 ? (
                <div className="app-panel-muted flex flex-col items-start gap-2 px-4 py-6" data-termix-empty>
                    <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200">No hosts yet</p>
                    <p className="max-w-md text-xs leading-5 text-zinc-500">
                        Add the machines you connect to. A host is just a name, an address, a protocol and a folder — the
                        Termix server configuration is managed separately above.
                    </p>
                    <button type="button" onClick={() => setEditor({ mode: 'create' })} className="app-primary-button text-xs">
                        <PlusIcon className="h-3.5 w-3.5" /> Add the first host
                    </button>
                </div>
            ) : visible.length === 0 ? (
                <div className="app-panel-muted flex flex-col items-start gap-2 px-4 py-6" data-termix-no-match>
                    <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200">No hosts match these filters</p>
                    <p className="text-xs leading-5 text-zinc-500">Try a shorter search, another protocol, or all folders.</p>
                    <button type="button" onClick={resetFilters} className="app-secondary-button text-xs">Reset filters</button>
                </div>
            ) : (
                <div className="flex flex-col gap-4" data-termix-list>
                    {hosts.length >= HOST_LIMIT && (
                        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-4 text-amber-800 dark:text-amber-300">
                            Showing the first {HOST_LIMIT} hosts. Entries beyond that are not loaded — remove retired hosts to
                            keep the directory complete.
                        </p>
                    )}
                    {groups.map(group => (
                        <section key={group.folder || 'recent'} className="flex flex-col gap-2">
                            <div className="flex items-center gap-2">
                                {group.folder ? (
                                    <>
                                        <FolderIcon className="h-3.5 w-3.5 text-zinc-400" />
                                        <h3 className="app-section-label">{group.folder}</h3>
                                    </>
                                ) : (
                                    <>
                                        <RefreshIcon className="h-3.5 w-3.5 text-zinc-400" />
                                        <h3 className="app-section-label">Recently updated</h3>
                                    </>
                                )}
                                <span className="text-[11px] tabular-nums text-zinc-400">{group.hosts.length}</span>
                                <span className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
                            </div>

                            <ul className="flex flex-col gap-1.5">
                                {group.hosts.map(host => {
                                    const launch = launchHref(launchBase, host);
                                    return (
                                        <li
                                            key={host.id}
                                            data-termix-host-id={host.id}
                                            className="app-panel-muted flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between"
                                        >
                                            <div className="flex min-w-0 items-start gap-2.5">
                                                <span className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${PROTOCOL_META[host.protocol].glyph}`}>
                                                    <ProtocolGlyph protocol={host.protocol} className="h-4 w-4" />
                                                </span>
                                                <div className="min-w-0">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">{host.name}</p>
                                                        <ProtocolBadge protocol={host.protocol} />
                                                    </div>
                                                    <p className="mt-0.5 truncate font-mono text-[11px] leading-5 text-zinc-500">
                                                        {hostAddress(host)}
                                                        {ordering === 'recent' ? ` · ${folderOf(host)}` : ''}
                                                    </p>
                                                    {host.notes.trim().length > 0 && (
                                                        <p className="mt-1 whitespace-pre-line break-words text-xs leading-5 text-zinc-500">
                                                            {host.notes}
                                                        </p>
                                                    )}
                                                    <p className="mt-1 text-[11px] leading-4 text-zinc-400">
                                                        Updated {formatWhen(host.updated_at)}
                                                    </p>
                                                </div>
                                            </div>

                                            <div className="flex shrink-0 items-center gap-1.5 sm:pt-0.5">
                                                {launch && (
                                                    <a
                                                        href={launch}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        className="app-secondary-button h-8 px-2.5 text-[11px]"
                                                        data-termix-launch={host.id}
                                                        title={`Open ${host.name} in Termix`}
                                                    >
                                                        <ExternalIcon className="h-3.5 w-3.5" /> Launch
                                                    </a>
                                                )}
                                                <IconButton
                                                    label={`Edit ${host.name}`}
                                                    onClick={() => setEditor({ mode: 'edit', host })}
                                                    dataAttribute="edit"
                                                >
                                                    <PencilIcon className="h-3.5 w-3.5" />
                                                </IconButton>
                                                <IconButton
                                                    label={`Delete ${host.name}`}
                                                    onClick={() => { setDeleteError(null); setDeleting(host); }}
                                                    dataAttribute="delete"
                                                >
                                                    <TrashIcon className="h-3.5 w-3.5" />
                                                </IconButton>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        </section>
                    ))}
                </div>
            )}

            <footer className="border-t border-zinc-200 pt-3 text-[11px] leading-4 text-zinc-500 dark:border-zinc-800">
                Hosts live in this plugin’s own schema. Credentials are never stored here: Termix keeps them, and this
                directory only records where a machine is and how to reach it.
            </footer>

            {editor && (
                <HostDialog
                    editor={editor}
                    folders={folderOptions}
                    onClose={() => setEditor(null)}
                    onSubmit={submitHost}
                />
            )}

            {deleting && (
                <DeleteDialog
                    host={deleting}
                    pending={deletePending}
                    error={deleteError}
                    onCancel={() => { if (!deletePending) setDeleting(null); }}
                    onConfirm={() => { void confirmDelete(); }}
                />
            )}
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* dashboardWidgets — compact summary card                                    */
/* -------------------------------------------------------------------------- */

export const TermixRemoteSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [hosts, setHosts] = useState<TermixHost[]>([]);
    const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

    useEffect(() => {
        let cancelled = false;
        void call(`${DEFAULT_API_BASE}/hosts?limit=${HOST_LIMIT}`)
            .then(body => {
                if (cancelled) return;
                const parsed = parseHostList(body);
                if (parsed.error) {
                    setState('error');
                    return;
                }
                setHosts(parsed.items);
                setState('ready');
            })
            .catch(() => { if (!cancelled) setState('error'); });
        return () => { cancelled = true; };
    }, []);

    const recent = useMemo(
        () => [...hosts].sort((left, right) => (right.updated_at || '').localeCompare(left.updated_at || '')).slice(0, 4),
        [hosts],
    );
    const folders = useMemo(() => new Set(hosts.map(folderOf)).size, [hosts]);

    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'this workspace';

    return (
        <section className="app-panel flex h-full flex-col gap-2 p-4" data-plugin-extension="termix-remote-summary">
            <header className="flex items-start justify-between gap-2">
                <div>
                    <p className="app-eyebrow">Termix Remote</p>
                    <h3 className="app-title">Remote hosts</h3>
                </div>
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-600 dark:text-blue-400">
                    <ServerIcon className="h-3.5 w-3.5" />
                </span>
            </header>

            {state === 'error' ? (
                <p className="app-subtitle">The host directory is unavailable right now.</p>
            ) : state === 'loading' ? (
                <p className="app-subtitle" data-termix-summary-loading>Loading…</p>
            ) : (
                <>
                    <p className="app-subtitle" data-termix-summary-count={hosts.length}>
                        {hosts.length === 1 ? '1 host' : `${hosts.length} hosts`}
                        {folders > 0 ? ` in ${folders === 1 ? '1 folder' : `${folders} folders`}` : ''} for {who}.
                    </p>
                    {recent.length > 0 ? (
                        <ul className="flex flex-col gap-1" data-termix-summary-recent>
                            {recent.map(host => (
                                <li key={host.id} className="flex min-w-0 items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300">
                                    <span className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded ${PROTOCOL_META[host.protocol].glyph}`}>
                                        <ProtocolGlyph protocol={host.protocol} className="h-3 w-3" />
                                    </span>
                                    <span className="truncate">{host.name}</span>
                                    <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wide text-zinc-400">
                                        {PROTOCOL_META[host.protocol].label}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-xs leading-5 text-zinc-500">No hosts yet. Add the first one from the directory.</p>
                    )}
                </>
            )}

            <a href={PAGE_HREF} className="mt-auto text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                Open Termix Remote
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (pages[].id, extensions.dashboardWidgets[].id); the host resolves the component for the matched
 * id and mounts it inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'termix-remote-home', component: TermixRemotePage }],
    dashboardWidgets: [{ id: 'termix-remote-summary', component: TermixRemoteSummaryWidget }],
};

export default { extensions };
