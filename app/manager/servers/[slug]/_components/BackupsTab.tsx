'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { FaArchive, FaClock, FaDownload, FaPlay, FaSave, FaTrash } from 'react-icons/fa';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from '../dashboard.module.scss';

type BackupScope = 'worlds' | 'full';
type BackupSnapshotType = 'base' | 'delta' | 'full';

interface BackupItem {
    id: string;
    kind: 'auto' | 'manual';
    scope?: BackupScope;
    snapshotType?: BackupSnapshotType;
    fileName: string;
    sizeBytes: number;
    totalSizeBytes?: number | null;
    fileCount?: number | null;
    changedFiles?: number | null;
    deletedFiles?: number | null;
    createdAt: string;
}

function snapshotLabel(type?: BackupSnapshotType): string {
    if (type === 'base') return 'Base snapshot';
    if (type === 'delta') return 'Incremental snapshot';
    return 'Full backup';
}

interface RawPolicy {
    mode: 'default' | 'custom' | 'off';
    intervalHours?: number;
    keep?: number;
    scope?: BackupScope;
}

interface BackupsResponse {
    isAdmin?: boolean;
    running: boolean;
    policy: { enabled: boolean; intervalHours: number; keep: number; incremental: boolean; source: 'default' | 'custom' | 'off'; scope: BackupScope };
    rawPolicy?: RawPolicy;
    defaults?: { enabled: boolean; intervalHours: number; keep: number; incremental: boolean };
    nextBackupAt: string | null;
    lastBackupAt: string | null;
    lastBackupError?: string | null;
    backups: BackupItem[];
}

function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function formatEvery(hours: number): string {
    if (hours % 24 === 0) return hours === 24 ? 'every day' : `every ${hours / 24} days`;
    return hours === 1 ? 'every hour' : `every ${hours} hours`;
}

/**
 * The backups of a server. Regular users can view and download backups; administrators can also trigger backups at
 * any time (regardless of schedule), change the schedule and retention, switch between world-only and full-server
 * backups for this server, and delete backups.
 */
export default function BackupsTab({ uniqueId }: { uniqueId: string }) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [data, setData] = useState<BackupsResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [mode, setMode] = useState<RawPolicy['mode']>('default');
    const [hours, setHours] = useState('24');
    const [keep, setKeep] = useState('7');
    const [scope, setScope] = useState<BackupScope>('worlds');
    const [manualScope, setManualScope] = useState<BackupScope>('worlds');
    const [initializedFor, setInitializedFor] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            const response = await fetch(`/api/server/backups?uniqueId=${encodeURIComponent(uniqueId)}`);
            const body = await response.json();
            if (!response.ok) { setError(body.message ?? 'The backups could not be read.'); return; }
            setData(body);
            setError(null);
            if (body.isAdmin && initializedFor !== uniqueId) {
                const raw: RawPolicy = body.rawPolicy ?? { mode: 'default', scope: 'worlds' };
                const initialScope: BackupScope = raw.scope === 'full' ? 'full' : 'worlds';
                setMode(raw.mode ?? 'default');
                setHours(String(raw.intervalHours ?? body.defaults?.intervalHours ?? 24));
                setKeep(String(raw.keep ?? body.defaults?.keep ?? 7));
                setScope(initialScope);
                setManualScope(initialScope);
                setInitializedFor(uniqueId);
            }
        } catch {
            setError('The backups could not be read.');
        }
    }, [uniqueId, initializedFor]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- loads when the tab opens
        void load();
        const timer = setInterval(() => void load(), 30000);
        return () => clearInterval(timer);
    }, [load]);

    const savePolicy = async () => {
        setBusy('policy');
        try {
            const response = await fetch('/api/server/backups', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uniqueId, action: 'policy', mode, intervalHours: Number(hours), keep: Number(keep), scope }),
            });
            const body = await response.json().catch(() => ({}));
            showNotification({
                type: response.ok ? 'success' : 'error',
                title: 'Backups',
                message: response.ok ? 'Backup settings saved.' : body.message ?? 'Could not save backup settings.',
            });
            if (response.ok) {
                setManualScope(scope);
                await load();
            }
        } finally {
            setBusy(null);
        }
    };

    const runBackupNow = async () => {
        setBusy('create');
        showNotification({
            type: 'info',
            title: 'Backups',
            message: `Starting backup (${manualScope === 'full' ? 'full server' : 'worlds & dimensions'}). Large servers can take a few minutes.`,
        });
        try {
            const response = await fetch('/api/server/backups', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uniqueId, action: 'create', scope: manualScope }),
            });
            const body = await response.json().catch(() => ({}));
            showNotification({
                type: response.ok ? 'success' : 'error',
                title: 'Backups',
                message: response.ok ? 'Backup finished.' : body.message ?? 'Backup failed.',
            });
            await load();
        } finally {
            setBusy(null);
        }
    };

    const deleteItem = (item: BackupItem) => {
        showConfirmDialog({
            title: 'Delete backup',
            message: `Delete the backup from ${new Date(item.createdAt).toLocaleString()}? This cannot be undone.`,
            confirmText: 'Delete',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy(`delete-${item.id}`);
                try {
                    const response = await fetch(`/api/server/backups?uniqueId=${encodeURIComponent(uniqueId)}&id=${item.id}`, { method: 'DELETE' });
                    const body = await response.json().catch(() => ({}));
                    showNotification({
                        type: response.ok ? 'success' : 'error',
                        title: 'Backups',
                        message: response.ok ? 'Backup deleted.' : body.message ?? 'Could not delete backup.',
                    });
                    await load();
                } finally {
                    setBusy(null);
                }
            },
        });
    };

    if (error) return <div className={`${styles.notice} ${styles.error}`}>{error}</div>;
    if (!data) return <div className={styles.card}><div className={styles.loading}>Reading the backups…</div></div>;

    const { policy } = data;
    const isAdmin = Boolean(data.isAdmin);
    const defaults = data.defaults;

    return (
        <div className={`${styles.grid} ${styles.cols2}`}>
            <section className={styles.card}>
                <div className={styles.cardHeader}>
                    <h2><span className={styles.cardIcon}><FaClock aria-hidden="true" /></span> Automatic backups</h2>
                    <span className={`${styles.badge} ${policy.enabled ? styles.ok : styles.warn}`}>
                        {policy.enabled ? 'Enabled' : 'Disabled'}
                    </span>
                </div>
                <div className={styles.kvList} style={{ marginBottom: '0.9rem' }}>
                    <div className={styles.kvRow}>
                        <span className={styles.kvKey}>Schedule</span>
                        <span className={styles.kvValue}>{policy.enabled ? formatEvery(policy.intervalHours) : 'Off'}</span>
                    </div>
                    <div className={styles.kvRow}>
                        <span className={styles.kvKey}>What is backed up</span>
                        <span className={styles.kvValue}>{policy.scope === 'full' ? 'Entire server' : 'Worlds and dimensions only'}</span>
                    </div>
                    <div className={styles.kvRow}>
                        <span className={styles.kvKey}>Storage mode</span>
                        <span className={styles.kvValue}>{policy.incremental ? 'Incremental snapshots' : 'Full standalone zips'}</span>
                    </div>
                    {policy.enabled && (
                        <div className={styles.kvRow}>
                            <span className={styles.kvKey}>Retention</span>
                            <span className={styles.kvValue}>Newest {policy.keep} automatic backups</span>
                        </div>
                    )}
                    {policy.enabled && data.nextBackupAt && (
                        <div className={styles.kvRow}>
                            <span className={styles.kvKey}>Next backup</span>
                            <span className={styles.kvValue}>{new Date(data.nextBackupAt).toLocaleString()}{data.running ? ' (running now)' : ''}</span>
                        </div>
                    )}
                    <div className={styles.kvRow}>
                        <span className={styles.kvKey}>Last backup</span>
                        <span className={styles.kvValue}>{data.lastBackupAt ? new Date(data.lastBackupAt).toLocaleString() : 'None yet'}</span>
                    </div>
                </div>
                {isAdmin && data.lastBackupError && (
                    <div className={`${styles.notice} ${styles.error}`} style={{ marginBottom: '0.9rem' }}>
                        Last backup error: {data.lastBackupError}
                    </div>
                )}
                <p>
                    {policy.incremental
                        ? 'Backups are stored as incremental snapshots: only files changed since the previous snapshot are saved, and downloading stitches the full folder back together automatically.'
                        : 'Each backup is saved wholly as a standalone zip.'}{' '}
                    Proxy secrets and keys are always excluded.{isAdmin ? '' : ' Administrators manage the schedule, mode, and scope.'}
                </p>

                {isAdmin && (
                    <div style={{ marginTop: '1.1rem', paddingTop: '1rem', borderTop: '1px solid rgba(148, 163, 184, 0.16)', display: 'grid', gap: '0.75rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: '0.92rem' }}>Admin backup controls</strong>
                            <span className={`${styles.badge} ${styles.info}`}>Admin only</span>
                        </div>

                        <label className={styles.field}>
                            <span>Schedule rule</span>
                            <select className={styles.select} value={mode} onChange={event => setMode(event.target.value as RawPolicy['mode'])}>
                                <option value="default">
                                    Follow default ({defaults?.enabled ? `${formatEvery(defaults.intervalHours)}, keep ${defaults.keep}` : 'off'})
                                </option>
                                <option value="custom">Custom interval and retention</option>
                                <option value="off">No automatic backups</option>
                            </select>
                        </label>

                        {mode === 'custom' && (
                            <div className={`${styles.grid} ${styles.cols2}`} style={{ gap: '0.75rem' }}>
                                <label className={styles.field}>
                                    <span>Hours between backups</span>
                                    <input className={styles.input} type="number" min={1} max={720} value={hours} onChange={event => setHours(event.target.value)} />
                                </label>
                                <label className={styles.field}>
                                    <span>Automatic backups kept</span>
                                    <input className={styles.input} type="number" min={1} max={100} value={keep} onChange={event => setKeep(event.target.value)} />
                                </label>
                            </div>
                        )}

                        <label className={styles.field}>
                            <span>Backup scope (this server)</span>
                            <select className={styles.select} value={scope} onChange={event => setScope(event.target.value as BackupScope)}>
                                <option value="worlds">Worlds and dimensions only (default)</option>
                                <option value="full">Entire server (plugins, mods, configs, worlds)</option>
                            </select>
                        </label>

                        {scope === 'full' && (
                            <div className={`${styles.notice} ${styles.warn}`}>
                                Full-server backups are enabled only for this server and will take more disk space and time than world-only backups.
                            </div>
                        )}

                        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                            <button className={`${styles.btn} ${styles.primary}`} disabled={busy !== null} onClick={() => void savePolicy()}>
                                <FaSave aria-hidden="true" /> {busy === 'policy' ? 'Saving…' : 'Save settings'}
                            </button>
                            <select
                                className={styles.select}
                                style={{ width: 'auto', minWidth: '12rem' }}
                                value={manualScope}
                                onChange={event => setManualScope(event.target.value as BackupScope)}
                                aria-label="Scope for immediate backup"
                            >
                                <option value="worlds">Run now: worlds only</option>
                                <option value="full">Run now: full server</option>
                            </select>
                            <button className={styles.btn} disabled={busy !== null || data.running} onClick={() => void runBackupNow()}>
                                <FaPlay aria-hidden="true" /> {busy === 'create' || data.running ? 'Backing up…' : 'Back up now'}
                            </button>
                        </div>
                        <p className={styles.muted}>Manual backups run immediately even if automatic backups are turned off for this server.</p>
                    </div>
                )}
            </section>

            <section className={styles.card}>
                <div className={styles.cardHeader}>
                    <h2><span className={styles.cardIcon}><FaArchive aria-hidden="true" /></span> Backups</h2>
                    <span className={`${styles.badge} ${styles.info}`}>{data.backups.length} saved</span>
                </div>
                {data.backups.length === 0 && <div className={styles.empty}>No backups yet.</div>}
                {data.backups.map(item => (
                    <div key={item.id} className={styles.addressRow}>
                        <div>
                            <span className={styles.addressLabel}>
                                {item.kind === 'auto' ? 'Automatic' : 'Made by an administrator'} · {snapshotLabel(item.snapshotType)} · {item.scope === 'worlds' ? 'Worlds only' : 'Full server'}
                            </span>
                            <span>
                                {new Date(item.createdAt).toLocaleString()} · <span className={styles.mono}>{formatSize(item.sizeBytes)}</span>
                                {item.snapshotType === 'delta' && item.totalSizeBytes !== null && item.totalSizeBytes !== undefined && (
                                    <> ({formatSize(item.totalSizeBytes)} full)</>
                                )}
                                {item.snapshotType === 'delta' && item.changedFiles !== null && item.changedFiles !== undefined && (
                                    <> · +{item.changedFiles} changed{item.deletedFiles ? `, -${item.deletedFiles} deleted` : ''}</>
                                )}
                            </span>
                        </div>
                        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                            <a className={`${styles.btn} ${styles.small}`} href={`/api/server/backups/download?uniqueId=${encodeURIComponent(uniqueId)}&id=${item.id}`} download>
                                <FaDownload aria-hidden="true" /> Download
                            </a>
                            {isAdmin && (
                                <button
                                    className={`${styles.btn} ${styles.small} ${styles.danger}`}
                                    disabled={busy !== null}
                                    onClick={() => deleteItem(item)}
                                    aria-label={`Delete backup from ${new Date(item.createdAt).toLocaleString()}`}
                                >
                                    <FaTrash aria-hidden="true" /> Delete
                                </button>
                            )}
                        </div>
                    </div>
                ))}
            </section>
        </div>
    );
}
