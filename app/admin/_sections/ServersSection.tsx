'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import DuplicateServerModal from '@/app/_components/DuplicateServerModal/DuplicateServerModal';
import { SERVER_TYPES } from '@/lib/data/itzg';
import { compareMinecraftVersions, isBelow, isFloatingVersion } from '@/lib/data/itzg/versions';
import styles from '../admin.module.scss';
import ImportPanel from './ImportPanel';
import { adminSend } from './shared';

interface AdminServer {
    uniqueId: string;
    serverName: string;
    email: string;
    subdomainName?: string;
    isOnline?: boolean;
    port?: number;
    imported?: boolean;
    containerName?: string;
    serverConfig?: { serverType?: string; version?: string };
    createdAt: string;
    containerStatus?: { state?: string } | null;
    user?: { isActive: boolean } | null;
}

interface OwnerChoice {
    email: string;
    isAdmin: boolean;
}

interface ShareSyncSettings {
    shareSweepEnabled: boolean;
    shareSourceOfTruth: 'share' | 'manager';
}

const EDITABLE_SERVER_TYPES = SERVER_TYPES;

interface Pagination {
    page: number;
    totalPages: number;
    totalServers: number;
}

type BulkAction = 'start' | 'stop' | 'restart' | 'delete';

function statusOf(server: AdminServer): string {
    return server.containerStatus?.state || (server.isOnline ? 'running' : 'stopped');
}

function statusClass(status: string): string {
    switch (status.toLowerCase()) {
        case 'running': return styles.ok;
        case 'restarting':
        case 'starting':
        case 'paused': return styles.warn;
        case 'dead':
        case 'error': return styles.bad;
        default: return '';
    }
}

export default function ServersSection() {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [servers, setServers] = useState<AdminServer[]>([]);
    const [pagination, setPagination] = useState<Pagination>({ page: 1, totalPages: 1, totalServers: 0 });
    const [page, setPage] = useState(1);
    const [search, setSearch] = useState('');
    const [searchTerm, setSearchTerm] = useState('');
    const [owner, setOwner] = useState('');
    const [ownerTerm, setOwnerTerm] = useState('');
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [duplicateTarget, setDuplicateTarget] = useState<AdminServer | null>(null);
    const [owners, setOwners] = useState<OwnerChoice[]>([]);
    const [shareSettings, setShareSettings] = useState<ShareSyncSettings>({
        shareSweepEnabled: true,
        shareSourceOfTruth: 'share',
    });
    const [sweeping, setSweeping] = useState(false);

    const [editTarget, setEditTarget] = useState<AdminServer | null>(null);
    const [editOwner, setEditOwner] = useState('');
    const [editType, setEditType] = useState('paper');
    const [editVersion, setEditVersion] = useState('LATEST');
    const [editPort, setEditPort] = useState('');
    const [editManualVersion, setEditManualVersion] = useState(false);
    const [editVersions, setEditVersions] = useState<string[]>([]);
    const [loadedVersionsType, setLoadedVersionsType] = useState<string | null>(null);
    const [savingEdit, setSavingEdit] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const params = new URLSearchParams({ page: String(page), limit: '20' });
            if (searchTerm) params.set('search', searchTerm);
            if (ownerTerm) params.set('userEmail', ownerTerm);
            const response = await fetch(`/api/admin/servers?${params}`);
            const body = await response.json();
            if (!response.ok) throw new Error(body.message || body.error || 'Failed to load servers');
            setServers(body.servers);
            setPagination({ page: body.pagination.page, totalPages: Math.max(1, body.pagination.totalPages), totalServers: body.pagination.totalServers });
            if (Array.isArray(body.owners)) setOwners(body.owners as OwnerChoice[]);
            if (body.shareSettings) setShareSettings(body.shareSettings as ShareSyncSettings);
            setError(null);
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : 'Failed to load servers');
        } finally {
            setLoading(false);
        }
    }, [page, searchTerm, ownerTerm]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- reload when the page or a filter changes
        void load();
    }, [load]);

    // Typing in the filters waits a moment so every keystroke is not a request
    useEffect(() => {
        const timer = setTimeout(() => {
            setSearchTerm(search.trim());
            setOwnerTerm(owner.trim());
            setPage(1);
        }, 350);
        return () => clearTimeout(timer);
    }, [search, owner]);

    const run = async (action: BulkAction, ids: string[]) => {
        if (ids.length === 0) return;
        setBusy(true);
        const { ok, body } = await adminSend<{ summary?: { successful: number; failed: number }; results?: Array<{ serverName?: string; success: boolean; error?: string }> }>(
            '/api/admin/servers', 'POST', { action: `bulk-${action}`, serverIds: ids }
        );
        setBusy(false);

        const failed = body.results?.filter(result => !result.success) ?? [];
        showNotification({
            type: ok && failed.length === 0 ? 'success' : 'error',
            title: ok && failed.length === 0 ? 'Done' : 'Some actions failed',
            message: failed.length > 0
                ? failed.map(result => `${result.serverName ?? 'server'}: ${result.error ?? 'failed'}`).join('\n')
                : `${action} finished for ${ids.length} server${ids.length === 1 ? '' : 's'}.`,
        });
        setSelected(new Set());
        await load();
    };

    const confirmDelete = (ids: string[]) => {
        const importedCount = servers.filter(server => ids.includes(server.uniqueId) && server.imported).length;
        showConfirmDialog({
            title: 'Delete servers',
            message: `Delete ${ids.length} server${ids.length === 1 ? '' : 's'}? Containers and dashboard entries are removed.${importedCount > 0 ? ` The files of ${importedCount} imported server${importedCount === 1 ? '' : 's'} stay where they are.` : ''} This cannot be undone.`,
            confirmText: 'Delete',
            cancelText: 'Cancel',
            variant: 'danger',
            requireText: 'delete',
            requireTextPrompt: 'To confirm, type the word:',
            onConfirm: () => void run('delete', ids),
        });
    };

    const updateShareSettings = async (patch: Partial<ShareSyncSettings>) => {
        const next = { ...shareSettings, ...patch };
        setShareSettings(next);
        const { ok, body } = await adminSend<{ shareSettings?: ShareSyncSettings }>('/api/admin/servers', 'POST', {
            action: 'share-settings',
            ...next,
        });
        if (ok && body.shareSettings) setShareSettings(body.shareSettings);
        showNotification({
            type: ok ? 'success' : 'error',
            title: ok ? 'Share sweep settings saved' : 'Could not update share settings',
            message: body.message ?? body.error ?? '',
        });
    };

    const sweepShareNow = async () => {
        setSweeping(true);
        try {
            const { ok, body } = await adminSend<{ sweep?: { removedServers?: unknown[]; restoredFolders?: unknown[] } }>('/api/admin/servers', 'POST', {
                action: 'sweep-share',
            });
            showNotification({
                type: ok ? 'success' : 'error',
                title: ok ? 'Share sweep complete' : 'Share sweep failed',
                message: body.message ?? body.error ?? 'Done.',
            });
            if (ok) await load();
        } finally {
            setSweeping(false);
        }
    };

    useEffect(() => {
        if (!editTarget) return;
        let cancelled = false;
        const targetType = editType || 'vanilla';
        void fetch(`/api/server/versions?type=${encodeURIComponent(targetType)}`)
            .then(r => r.json())
            .then(data => {
                if (!cancelled && Array.isArray(data.versions)) {
                    setEditVersions(data.versions as string[]);
                }
            })
            .catch(() => {
                if (!cancelled) setEditVersions([]);
            })
            .finally(() => {
                if (!cancelled) setLoadedVersionsType(targetType);
            });
        return () => { cancelled = true; };
    }, [editTarget, editType]);

    const loadingVersions = Boolean(editTarget) && loadedVersionsType !== (editType || 'vanilla');

    const openEditModal = (server: AdminServer) => {
        setEditTarget(server);
        setEditOwner(server.email);
        setEditType((server.serverConfig?.serverType ?? 'paper').toLowerCase());
        setEditVersion(server.serverConfig?.version ?? 'LATEST');
        setEditPort(server.port ? String(server.port) : '');
        setEditManualVersion(false);
    };

    const submitEdit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!editTarget) return;
        setSavingEdit(true);
        try {
            const { ok, body } = await adminSend<{ details?: string[]; error?: string }>('/api/admin/servers', 'POST', {
                action: 'update-settings',
                serverIds: [editTarget.uniqueId],
                newSettings: {
                    ownerEmail: editOwner.trim(),
                    serverType: editType.trim(),
                    version: editVersion.trim() || 'LATEST',
                    port: editPort.trim() ? Number(editPort.trim()) : undefined,
                },
            });
            showNotification({
                type: ok ? 'success' : 'error',
                title: ok ? `Updated ${editTarget.serverName}` : 'Update failed',
                message: [body.message ?? body.error, ...(body.details ?? [])].filter(Boolean).join('\n'),
            });
            if (ok) {
                setEditTarget(null);
                await load();
            }
        } finally {
            setSavingEdit(false);
        }
    };

    const allSelected = servers.length > 0 && selected.size === servers.length;
    const toggleAll = () => setSelected(allSelected ? new Set() : new Set(servers.map(server => server.uniqueId)));
    const toggle = (id: string) => setSelected(previous => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
    });

    return (
        <>
            <div className={styles.pageHeader}>
                <div>
                    <h1>Servers</h1>
                    <p>Every server on this installation, whoever owns it.</p>
                </div>
                <div className={styles.headerActions}>
                    <button className={styles.btn} onClick={() => void load()} disabled={loading}>Refresh</button>
                </div>
            </div>

            <ImportPanel onImported={() => void load()} />

            <section className={`${styles.card} ${styles.flush}`}>
                <div className={styles.cardHeader}>
                    <h2>All servers ({pagination.totalServers})</h2>
                </div>

                <div className={styles.shareSyncBar}>
                    <div className={styles.shareSyncControls}>
                        <label className={styles.checkLabel}>
                            <input
                                type="checkbox"
                                checked={shareSettings.shareSweepEnabled}
                                onChange={event => void updateShareSettings({ shareSweepEnabled: event.target.checked })}
                            />
                            Periodic folder sweep (detect servers deleted from network share)
                        </label>
                        <label className={styles.inlineField}>
                            Source of truth
                            <select
                                className={styles.select}
                                value={shareSettings.shareSourceOfTruth}
                                onChange={event => void updateShareSettings({ shareSourceOfTruth: event.target.value as 'share' | 'manager' })}
                            >
                                <option value="share">Network share (default — delete missing servers)</option>
                                <option value="manager">Manager (keep servers &amp; restore missing folders)</option>
                            </select>
                        </label>
                    </div>
                    <button
                        type="button"
                        className={`${styles.btn} ${styles.small}`}
                        disabled={sweeping || busy}
                        onClick={() => void sweepShareNow()}
                    >
                        {sweeping ? 'Sweeping…' : 'Sweep share now'}
                    </button>
                </div>

                <div className={styles.toolbar}>
                    <label className={`${styles.field} ${styles.grow}`}>
                        Search
                        <input className={styles.input} value={search} onChange={event => setSearch(event.target.value)} placeholder="Name, address or id" />
                    </label>
                    <label className={`${styles.field} ${styles.grow}`}>
                        Owner
                        <input className={styles.input} value={owner} onChange={event => setOwner(event.target.value)} placeholder="Email" />
                    </label>
                </div>

                {selected.size > 0 && (
                    <div className={styles.bulkBar}>
                        <strong>{selected.size} selected</strong>
                        <button className={`${styles.btn} ${styles.small}`} disabled={busy} onClick={() => void run('start', [...selected])}>Start</button>
                        <button className={`${styles.btn} ${styles.small}`} disabled={busy} onClick={() => void run('stop', [...selected])}>Stop</button>
                        <button className={`${styles.btn} ${styles.small}`} disabled={busy} onClick={() => void run('restart', [...selected])}>Restart</button>
                        <button className={`${styles.btn} ${styles.small} ${styles.danger}`} disabled={busy} onClick={() => confirmDelete([...selected])}>Delete</button>
                    </div>
                )}

                {error && <div className={`${styles.notice} ${styles.error}`} style={{ margin: '1rem 1.25rem' }}>{error}</div>}

                {loading && servers.length === 0 ? (
                    <div className={styles.loading}><span className={styles.spinner} /> Loading servers…</div>
                ) : servers.length === 0 ? (
                    <div className={styles.empty}>No servers match.</div>
                ) : (
                    <div className={styles.tableWrap}>
                        <table className={styles.table}>
                            <thead>
                                <tr>
                                    <th className={styles.checkCell}><input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all servers" /></th>
                                    <th>Server</th>
                                    <th>Owner</th>
                                    <th>Type</th>
                                    <th>Port</th>
                                    <th>Status</th>
                                    <th />
                                </tr>
                            </thead>
                            <tbody>
                                {servers.map(server => {
                                    const status = statusOf(server);
                                    const running = status.toLowerCase() === 'running';
                                    return (
                                        <tr key={server.uniqueId}>
                                            <td className={styles.checkCell}>
                                                <input type="checkbox" checked={selected.has(server.uniqueId)} onChange={() => toggle(server.uniqueId)} aria-label={`Select ${server.serverName}`} />
                                            </td>
                                            <td>
                                                <div className={styles.primaryText}>
                                                    <Link className={styles.nameLink} href={`/manager/servers/${encodeURIComponent(server.uniqueId)}`}>{server.serverName}</Link>{' '}
                                                    {server.imported && <span className={`${styles.badge} ${styles.info}`}>imported</span>}
                                                </div>
                                                <div className={styles.mutedText}>{server.subdomainName || 'no address yet'}</div>
                                            </td>
                                            <td>
                                                <div>{server.email}</div>
                                                {server.user && !server.user.isActive && <span className={`${styles.badge} ${styles.warn}`}>deactivated</span>}
                                            </td>
                                            <td>
                                                <div>{server.serverConfig?.serverType ?? 'unknown'}</div>
                                                <div className={styles.mutedText}>{server.serverConfig?.version ?? ''}</div>
                                            </td>
                                            <td className={`${styles.mono} ${styles.nowrap}`}>{server.port ?? '—'}</td>
                                            <td><span className={`${styles.badge} ${statusClass(status)}`}><span className={`${styles.dot} ${running ? styles.ok : ''}`} />{status}</span></td>
                                            <td>
                                                <div className={styles.rowActions}>
                                                    <button className={`${styles.btn} ${styles.small}`} disabled={busy || running} onClick={() => void run('start', [server.uniqueId])}>Start</button>
                                                    <button className={`${styles.btn} ${styles.small}`} disabled={busy || !running} onClick={() => void run('stop', [server.uniqueId])}>Stop</button>
                                                    <button className={`${styles.btn} ${styles.small}`} disabled={busy} onClick={() => void run('restart', [server.uniqueId])}>Restart</button>
                                                    <Link className={`${styles.btn} ${styles.small}`} href={`/manager/servers/${encodeURIComponent(server.uniqueId)}`}>Open</Link>
                                                    <button className={`${styles.btn} ${styles.small}`} disabled={busy} onClick={() => openEditModal(server)}>Edit</button>
                                                    <button className={`${styles.btn} ${styles.small}`} disabled={busy} onClick={() => setDuplicateTarget(server)}>Duplicate</button>
                                                    <button className={`${styles.btn} ${styles.small} ${styles.danger}`} disabled={busy} onClick={() => confirmDelete([server.uniqueId])}>Delete</button>
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}

                {pagination.totalPages > 1 && (
                    <div className={styles.pagination}>
                        <button className={`${styles.btn} ${styles.small}`} onClick={() => setPage(current => Math.max(1, current - 1))} disabled={page === 1 || loading}>Previous</button>
                        <span>Page {pagination.page} of {pagination.totalPages}</span>
                        <button className={`${styles.btn} ${styles.small}`} onClick={() => setPage(current => Math.min(pagination.totalPages, current + 1))} disabled={page === pagination.totalPages || loading}>Next</button>
                    </div>
                )}
            </section>

            <DuplicateServerModal
                open={duplicateTarget !== null}
                sourceId={duplicateTarget?.uniqueId ?? null}
                sourceName={duplicateTarget?.serverName ?? ''}
                sourceAddress={duplicateTarget?.subdomainName}
                onClose={() => setDuplicateTarget(null)}
                onDuplicated={() => void load()}
            />

            {editTarget && (() => {
                const currentVer = editTarget.serverConfig?.version ?? 'LATEST';
                const currentType = (editTarget.serverConfig?.serverType ?? 'vanilla').toLowerCase();
                const typeChanged = editType.toLowerCase() !== currentType;
                const trimmedVer = editVersion.trim();
                const isDowngrade = Boolean(
                    trimmedVer
                    && !isFloatingVersion(trimmedVer)
                    && !isFloatingVersion(currentVer)
                    && compareMinecraftVersions(trimmedVer, currentVer) < 0
                );
                const below113 = Boolean(trimmedVer && !isFloatingVersion(trimmedVer) && isBelow(trimmedVer, '1.13'));
                const dropdownVersions = ['LATEST'];
                if (trimmedVer && !dropdownVersions.includes(trimmedVer) && !editVersions.includes(trimmedVer)) dropdownVersions.push(trimmedVer);
                for (const v of editVersions) {
                    if (!dropdownVersions.includes(v)) dropdownVersions.push(v);
                }

                return (
                    <div className={styles.modalBackdrop} role="dialog" aria-modal="true" aria-labelledby="admin-edit-server-title">
                        <form className={styles.modalDialog} onSubmit={submitEdit}>
                            <div className={styles.modalHeader}>
                                <h3 id="admin-edit-server-title">Edit {editTarget.serverName}</h3>
                                <button type="button" className={`${styles.btn} ${styles.small}`} disabled={savingEdit} onClick={() => setEditTarget(null)}>Close</button>
                            </div>
                            <div className={styles.modalBody}>
                                <label className={styles.field}>
                                    Owner
                                    <select className={styles.select} value={editOwner} onChange={event => setEditOwner(event.target.value)}>
                                        {!owners.some(o => o.email.toLowerCase() === editOwner.toLowerCase()) && editOwner && (
                                            <option value={editOwner}>{editOwner}</option>
                                        )}
                                        {owners.map(choice => (
                                            <option key={choice.email} value={choice.email}>
                                                {choice.email}{choice.isAdmin ? ' (admin)' : ''}
                                            </option>
                                        ))}
                                    </select>
                                </label>

                                <label className={styles.field}>
                                    Server type
                                    <select className={styles.select} value={editType} onChange={event => setEditType(event.target.value)}>
                                        {!EDITABLE_SERVER_TYPES.some(t => t.id.toLowerCase() === editType.toLowerCase()) && (
                                            <option value={editType}>{editType}</option>
                                        )}
                                        {EDITABLE_SERVER_TYPES.map(t => (
                                            <option key={t.id} value={t.id}>{t.name}</option>
                                        ))}
                                    </select>
                                </label>

                                {typeChanged && (
                                    <div className={styles.alertBox}>
                                        <strong>Highly dangerous:</strong> Switching server types ({currentType} → {editType}) will likely result in world, chunk, or config corruption if done improperly. Plugins and mods are <strong>not interchangeable</strong> between server types. Back up the server first.
                                    </div>
                                )}

                                <div className={styles.field}>
                                    <div className={styles.versionRowHeader}>
                                        <span>Minecraft version (current: {currentVer})</span>
                                        <button type="button" className={`${styles.btn} ${styles.small}`} onClick={() => setEditManualVersion(prev => !prev)}>
                                            {editManualVersion ? 'Use dropdown' : 'Manual input'}
                                        </button>
                                    </div>
                                    {editManualVersion ? (
                                        <input
                                            className={styles.input}
                                            value={editVersion}
                                            onChange={event => setEditVersion(event.target.value)}
                                            placeholder="LATEST, SNAPSHOT, or e.g. 1.21.4"
                                        />
                                    ) : (
                                        <select
                                            className={styles.select}
                                            value={trimmedVer || 'LATEST'}
                                            disabled={loadingVersions && editVersions.length === 0}
                                            onChange={event => setEditVersion(event.target.value)}
                                        >
                                            {dropdownVersions.map(v => (
                                                <option key={v} value={v}>
                                                    {v === 'LATEST' ? 'LATEST (always newest release)' : v}
                                                </option>
                                            ))}
                                        </select>
                                    )}
                                </div>

                                {isDowngrade && (
                                    <div className={styles.alertBox}>
                                        <strong>Highly discouraged:</strong> Loading a world on a previous version ({trimmedVer} &lt; {currentVer}) can corrupt chunks, entities, and player data.
                                    </div>
                                )}

                                {below113 && !isDowngrade && (
                                    <div className={`${styles.alertBox} ${styles.warn}`}>
                                        Versions older than 1.13 cannot remain behind a Velocity modern forwarding proxy.
                                    </div>
                                )}

                                <label className={styles.field}>
                                    Port
                                    <input
                                        className={styles.input}
                                        type="number"
                                        min={1024}
                                        max={65535}
                                        value={editPort}
                                        onChange={event => setEditPort(event.target.value)}
                                        placeholder="25565"
                                    />
                                    <span className={styles.hint}>
                                        Changing type, version, or port automatically updates linked Velocity proxy routing and restarts the server if running.
                                    </span>
                                </label>
                            </div>
                            <div className={styles.modalActions}>
                                <button type="button" className={styles.btn} disabled={savingEdit} onClick={() => setEditTarget(null)}>Cancel</button>
                                <button type="submit" className={`${styles.btn} ${isDowngrade || typeChanged ? styles.danger : styles.primary}`} disabled={savingEdit}>
                                    {savingEdit ? 'Saving & applying…' : 'Save changes'}
                                </button>
                            </div>
                        </form>
                    </div>
                );
            })()}
        </>
    );
}
