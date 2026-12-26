'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FaArchive, FaClock, FaDownload, FaHistory, FaPlay, FaSave, FaTrash } from 'react-icons/fa';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import BackupScheduleEditor from '@/app/_components/BackupScheduleEditor/BackupScheduleEditor';
import { summarizeSchedules, type BackupScheduleMode, type BackupScheduleRule } from '@/lib/server/backups/schedule';
import styles from '../dashboard.module.scss';

type BackupScope = 'worlds' | 'full';
type BackupSnapshotType = 'base' | 'delta' | 'full';
type BackupRunMode = 'incremental' | 'base' | 'full';
type BackupEngine = 'binary-diff' | 'chunk-dedup' | 'file-zip';
type ServerBackupEngineSetting = 'default' | BackupEngine;

function engineLabel(engine?: BackupEngine): string {
    if (engine === 'binary-diff') return '1. Binary diffs';
    if (engine === 'chunk-dedup') return '2. Chunk dedup';
    return '3. File-level zips';
}

interface BackupItem {
    id: string;
    kind: 'auto' | 'manual';
    scope?: BackupScope;
    snapshotType?: BackupSnapshotType;
    engine?: BackupEngine;
    fileName: string;
    sizeBytes: number;
    totalSizeBytes?: number | null;
    fileCount?: number | null;
    changedFiles?: number | null;
    deletedFiles?: number | null;
    newerCount?: number;
    startedAt?: string | null;
    finishedAt?: string | null;
    createdAt: string;
}

function formatDuration(startMs: number, endMs: number): string {
    const sec = Math.max(0, Math.round((endMs - startMs) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    const remSec = sec % 60;
    if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
    const hr = Math.floor(min / 60);
    const remMin = min % 60;
    return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

function formatBackupWindow(item: Pick<BackupItem, 'startedAt' | 'finishedAt' | 'createdAt'>): { label: string; duration: string | null } {
    const finishedDate = new Date(item.finishedAt ?? item.createdAt);
    if (!item.startedAt) {
        return { label: finishedDate.toLocaleString(), duration: null };
    }
    const startedDate = new Date(item.startedAt);
    if (Number.isNaN(startedDate.getTime()) || Number.isNaN(finishedDate.getTime())) {
        return { label: finishedDate.toLocaleString(), duration: null };
    }
    const sameDay =
        startedDate.getFullYear() === finishedDate.getFullYear() &&
        startedDate.getMonth() === finishedDate.getMonth() &&
        startedDate.getDate() === finishedDate.getDate();
    const label = sameDay
        ? `${startedDate.toLocaleDateString()}, ${startedDate.toLocaleTimeString()} → ${finishedDate.toLocaleTimeString()}`
        : `${startedDate.toLocaleString()} → ${finishedDate.toLocaleString()}`;
    return {
        label,
        duration: formatDuration(startedDate.getTime(), finishedDate.getTime()),
    };
}

function engineShortLabel(engine?: BackupEngine): string {
    if (engine === 'binary-diff') return 'Binary diff';
    if (engine === 'chunk-dedup') return 'Chunk dedup';
    return 'File zip';
}

function snapshotShortLabel(type?: BackupSnapshotType): string {
    if (type === 'base') return 'Base';
    if (type === 'delta') return 'Delta';
    return 'Full';
}

interface RawPolicy {
    mode: 'default' | 'custom' | 'off';
    intervalHours?: number;
    keep?: number;
    scope?: BackupScope;
    engine?: ServerBackupEngineSetting;
    scheduleMode?: BackupScheduleMode;
    schedules?: BackupScheduleRule[];
}

interface PruneProgress {
    serverId: string;
    active: boolean;
    targetKeep: number;
    total: number;
    completed: number;
    remaining: number;
    removed: number;
    failed: number;
    currentFile: string | null;
    phase: 'scanning' | 'deleting' | 'gc' | 'reversing' | 'done';
    errors: string[];
    skippedRunning?: boolean;
    aborted?: boolean;
    startedAt: string;
    finishedAt: string | null;
}

interface BackupsResponse {
    isAdmin?: boolean;
    running: boolean;
    pruneProgress?: PruneProgress | null;
    policy: {
        enabled: boolean;
        intervalHours: number;
        keep: number;
        incremental: boolean;
        engine: BackupEngine;
        scheduleMode: BackupScheduleMode;
        schedules: BackupScheduleRule[];
        source: 'default' | 'custom' | 'off';
        scope: BackupScope;
    };
    rawPolicy?: RawPolicy;
    defaults?: {
        enabled: boolean;
        intervalHours: number;
        keep: number;
        incremental: boolean;
        engine: BackupEngine;
        scheduleMode: BackupScheduleMode;
        schedules: BackupScheduleRule[];
    };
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
    if (hours < 1) {
        const minutes = Math.max(1, Math.round(hours * 60));
        return minutes === 1 ? 'every minute' : `every ${minutes} minutes`;
    }
    if (hours % 24 === 0) return hours === 24 ? 'every day' : `every ${hours / 24} days`;
    return hours === 1 ? 'every hour' : `every ${Number(hours.toFixed(2))} hours`;
}

function canAdminDeleteBackup(item: BackupItem): boolean {
    return !(item.snapshotType === 'delta' && item.kind === 'auto');
}

/**
 * The backups of a server. Regular users can only view and download backups (never delete them). Administrators can
 * also trigger backups at any time (choosing incremental, base snapshot, or standalone full backup), change the
 * schedule/retention/scope for this server, and delete base snapshots, manual increments (folded into the previous
 * snapshot), or standalone full backups.
 */
export default function BackupsTab({ uniqueId }: { uniqueId: string }) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [data, setData] = useState<BackupsResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [mode, setMode] = useState<RawPolicy['mode']>('default');
    const [hours, setHours] = useState('24');
    const [scheduleMode, setScheduleMode] = useState<BackupScheduleMode>('interval');
    const [schedules, setSchedules] = useState<BackupScheduleRule[]>([]);
    const [keep, setKeep] = useState('7');
    const [scope, setScope] = useState<BackupScope>('worlds');
    const [engine, setEngine] = useState<ServerBackupEngineSetting>('default');
    const [manualScope, setManualScope] = useState<BackupScope>('worlds');
    const [manualType, setManualType] = useState<BackupRunMode>('incremental');
    const [initializedFor, setInitializedFor] = useState<string | null>(null);
    const [dismissedPruneKey, setDismissedPruneKey] = useState<string | null>(null);
    const prevPruneActive = useRef(false);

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
                setScheduleMode(raw.scheduleMode ?? body.defaults?.scheduleMode ?? 'interval');
                setSchedules(raw.schedules ?? body.defaults?.schedules ?? []);
                setScope(initialScope);
                setEngine(raw.engine ?? 'default');
                setManualScope(initialScope);
                setInitializedFor(uniqueId);
            }
        } catch {
            setError('The backups could not be read.');
        }
    }, [uniqueId, initializedFor]);

    const isPruning = Boolean(data?.pruneProgress?.active);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- loads when the tab opens
        void load();
        const timer = setInterval(() => void load(), isPruning ? 1500 : 30000);
        return () => clearInterval(timer);
    }, [load, isPruning]);

    useEffect(() => {
        const job = data?.pruneProgress;
        if (prevPruneActive.current && job && !job.active) {
            showNotification({
                type: job.aborted || job.failed > 0 ? 'warning' : 'success',
                title: 'Backups',
                message: job.aborted
                    ? `Prune interrupted — ${job.removed} completed before stop; the in-progress backup was safely reversed.`
                    : job.total === 0
                        ? 'Already within the automatic backup limit.'
                        : `Finished pruning: deleted ${job.removed} of ${job.total} oldest automatic backup${job.total === 1 ? '' : 's'}.${job.failed > 0 ? ` ${job.failed} failed.` : ''}`,
            });
        }
        prevPruneActive.current = Boolean(job?.active);
    }, [data?.pruneProgress, showNotification]);

    const savePolicy = async () => {
        setBusy('policy');
        try {
            const response = await fetch('/api/server/backups', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    uniqueId,
                    action: 'policy',
                    mode,
                    intervalHours: Number(hours),
                    keep: Number(keep),
                    scope,
                    engine,
                    scheduleMode,
                    schedules,
                }),
            });
            const body = await response.json().catch(() => ({}));
            const progress: PruneProgress | null = body.pruneProgress ?? null;
            const pruneNote = progress?.active
                ? ` Pruning ${progress.remaining} oldest automatic backup${progress.remaining === 1 ? '' : 's'} in the background.`
                : '';
            showNotification({
                type: !response.ok ? 'error' : 'success',
                title: 'Backups',
                message: response.ok ? `Backup settings saved.${pruneNote}` : body.message ?? 'Could not save backup settings.',
            });
            if (response.ok) {
                setManualScope(scope);
                if (progress?.active) {
                    setDismissedPruneKey(null);
                    setData(prev => (prev ? { ...prev, pruneProgress: progress } : prev));
                }
                await load();
            }
        } finally {
            setBusy(null);
        }
    };

    const runBackupNow = async () => {
        setBusy('create');
        const typeText = manualType === 'base' ? 'base snapshot' : manualType === 'full' ? 'full standalone backup' : 'incremental snapshot';
        showNotification({
            type: 'info',
            title: 'Backups',
            message: `Starting ${typeText} (${manualScope === 'full' ? 'full server' : 'worlds & dimensions'}). Large servers can take a few minutes.`,
        });
        try {
            const response = await fetch('/api/server/backups', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uniqueId, action: 'create', scope: manualScope, snapshotMode: manualType }),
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
        const note = item.snapshotType === 'base'
            ? ' If a newer incremental snapshot depends on this base, it will be merged into that snapshot first so later snapshots remain intact.'
            : item.snapshotType === 'delta'
                ? ' Its changed data will be merged into the previous snapshot (and any newer snapshot will be re-linked to it) before this entry is removed.'
                : '';
        const title = item.snapshotType === 'base'
            ? 'Delete base snapshot'
            : item.snapshotType === 'delta'
                ? 'Delete manual increment'
                : 'Delete backup';
        showConfirmDialog({
            title,
            message: `Delete the backup from ${new Date(item.createdAt).toLocaleString()}?${note} This cannot be undone.`,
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

    const rollbackTo = (item: BackupItem) => {
        const newer = item.newerCount ?? 0;
        const newerWarning = newer > 0
            ? ` All ${newer} newer incremental backup${newer === 1 ? '' : 's'} created after this point will be PERMANENTLY DELETED.`
            : '';
        showConfirmDialog({
            title: 'Roll back server to backup',
            message: `This will shut down the server, roll back only the files that changed since ${new Date(item.createdAt).toLocaleString()} (${item.scope === 'worlds' ? 'worlds & dimensions' : 'entire server'}), and start the server again.${newerWarning} This cannot be undone.`,
            confirmText: 'Roll back now',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy(`restore-${item.id}`);
                showNotification({
                    type: 'info',
                    title: 'Rollback',
                    message: 'Stopping server and rolling back changed files…',
                });
                try {
                    const response = await fetch('/api/server/backups/restore', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ uniqueId, id: item.id }),
                    });
                    const body = await response.json().catch(() => ({}));
                    showNotification({
                        type: response.ok ? 'success' : 'error',
                        title: 'Rollback',
                        message: body.message ?? (response.ok ? 'Rollback complete.' : 'Could not roll back server.'),
                    });
                    await load();
                } finally {
                    setBusy(null);
                }
            },
        });
    };

    const pruneToLimit = () => {
        if (!data) return;
        const autoCount = data.backups.filter(item => item.kind === 'auto').length;
        const excess = Math.max(0, autoCount - data.policy.keep);
        if (excess === 0) {
            showNotification({ type: 'info', title: 'Backups', message: `Already within the limit (${autoCount} of ${data.policy.keep} automatic backups).` });
            return;
        }
        showConfirmDialog({
            title: 'Prune old automatic backups',
            message: `Delete the ${excess} oldest automatic backup${excess === 1 ? '' : 's'} to fit the limit of ${data.policy.keep}? Manual backups are never deleted. This cannot be undone.`,
            confirmText: `Prune ${excess} backup${excess === 1 ? '' : 's'}`,
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy('prune');
                try {
                    const response = await fetch('/api/server/backups', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ uniqueId, action: 'prune' }),
                    });
                    const body = await response.json().catch(() => ({}));
                    const progress: PruneProgress | null = body.pruneProgress ?? null;
                    if (!response.ok) {
                        showNotification({
                            type: 'error',
                            title: 'Backups',
                            message: body.message ?? 'Could not prune backups.',
                        });
                    } else if (body.skippedRunning) {
                        showNotification({
                            type: 'warning',
                            title: 'Backups',
                            message: 'A backup or rollback is currently running. Try again once it finishes.',
                        });
                    } else if (progress?.active) {
                        setDismissedPruneKey(null);
                        setData(prev => (prev ? { ...prev, pruneProgress: progress } : prev));
                        showNotification({
                            type: 'info',
                            title: 'Backups',
                            message: `Pruning ${progress.remaining} oldest automatic backup${progress.remaining === 1 ? '' : 's'} in the background. You can refresh this page without losing progress.`,
                        });
                    } else {
                        showNotification({
                            type: 'info',
                            title: 'Backups',
                            message: `Already within the limit (${data.policy.keep} automatic backups).`,
                        });
                    }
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
    const autoCount = data.backups.filter(item => item.kind === 'auto').length;
    const excessAuto = Math.max(0, autoCount - policy.keep);
    const pruneProgress = data.pruneProgress ?? null;
    const pruneActive = Boolean(pruneProgress?.active);
    const pruneKey = pruneProgress ? `${pruneProgress.startedAt}:${pruneProgress.finishedAt ?? ''}` : null;
    const showFinishedPrune = Boolean(
        pruneProgress &&
        !pruneProgress.active &&
        pruneProgress.total > 0 &&
        pruneKey !== dismissedPruneKey,
    );
    const prunePct = pruneProgress && pruneProgress.total > 0
        ? Math.max(0, Math.min(100, Math.round((pruneProgress.completed / pruneProgress.total) * 100)))
        : 0;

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
                        <span className={styles.kvValue}>
                            {!policy.enabled
                                ? 'Off'
                                : policy.scheduleMode === 'schedules'
                                    ? summarizeSchedules(policy.schedules)
                                    : formatEvery(policy.intervalHours)}
                        </span>
                    </div>
                    <div className={styles.kvRow}>
                        <span className={styles.kvKey}>What is backed up</span>
                        <span className={styles.kvValue}>{policy.scope === 'full' ? 'Entire server' : 'Worlds and dimensions only'}</span>
                    </div>
                    <div className={styles.kvRow}>
                        <span className={styles.kvKey}>Storage mode</span>
                        <span className={styles.kvValue}>
                            {policy.incremental ? `Incremental (${engineLabel(policy.engine)})` : 'Full standalone zips'}
                        </span>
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
                            <>
                                <BackupScheduleEditor
                                    scheduleMode={scheduleMode}
                                    intervalHours={hours}
                                    schedules={schedules}
                                    onScheduleModeChange={setScheduleMode}
                                    onIntervalHoursChange={setHours}
                                    onSchedulesChange={setSchedules}
                                    classNames={{
                                        field: styles.field,
                                        input: styles.input,
                                        select: styles.select,
                                        btn: styles.btn,
                                        small: styles.small,
                                        danger: styles.danger,
                                        hint: styles.muted,
                                    }}
                                />
                                <label className={styles.field}>
                                    <span>Automatic backups kept</span>
                                    <input className={styles.input} type="number" min={1} max={100} value={keep} onChange={event => setKeep(event.target.value)} />
                                </label>
                            </>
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

                        <label className={styles.field}>
                            <span>Snapshot engine (this server)</span>
                            <select className={styles.select} value={engine} onChange={event => setEngine(event.target.value as ServerBackupEngineSetting)}>
                                <option value="default">Follow global default ({engineLabel(defaults?.engine)})</option>
                                <option value="binary-diff">1. Binary diffs (default: every 3h, keep 8)</option>
                                <option value="chunk-dedup">2. Chunk deduplication (default: every 6h, keep 4)</option>
                                <option value="file-zip">3. File-level incremental zips (default: every 24h, keep 1)</option>
                            </select>
                        </label>

                        <div>
                            <button className={`${styles.btn} ${styles.primary}`} disabled={busy !== null} onClick={() => void savePolicy()}>
                                <FaSave aria-hidden="true" /> {busy === 'policy' ? 'Saving…' : 'Save settings'}
                            </button>
                        </div>

                        <div style={{ marginTop: '0.25rem', paddingTop: '1rem', borderTop: '1px solid rgba(148, 163, 184, 0.16)', display: 'grid', gap: '0.75rem' }}>
                            <strong style={{ fontSize: '0.92rem' }}>Run backup now</strong>
                            <div className={`${styles.grid} ${styles.cols2}`} style={{ gap: '0.75rem' }}>
                                <label className={styles.field}>
                                    <span>Backup type</span>
                                    <select className={styles.select} value={manualType} onChange={event => setManualType(event.target.value as BackupRunMode)}>
                                        <option value="incremental">Incremental snapshot (default; base if none exists)</option>
                                        <option value="base">Base snapshot (starts a fresh chain)</option>
                                        <option value="full">Full standalone backup</option>
                                    </select>
                                </label>
                                <label className={styles.field}>
                                    <span>Backup scope</span>
                                    <select className={styles.select} value={manualScope} onChange={event => setManualScope(event.target.value as BackupScope)}>
                                        <option value="worlds">Worlds and dimensions only</option>
                                        <option value="full">Entire server</option>
                                    </select>
                                </label>
                            </div>
                            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                                <button className={`${styles.btn} ${styles.primary}`} disabled={busy !== null || data.running || pruneActive} onClick={() => void runBackupNow()}>
                                    <FaPlay aria-hidden="true" /> {busy === 'create' || data.running ? 'Backing up…' : pruneActive ? 'Pruning in progress…' : 'Back up now'}
                                </button>
                            </div>
                            <p className={styles.muted}>Manual backups run immediately even if automatic backups are turned off for this server. Choosing incremental falls back to a base snapshot when no compatible chain exists yet.</p>
                        </div>
                    </div>
                )}
            </section>

            <section className={styles.card}>
                <div className={styles.cardHeader}>
                    <h2><span className={styles.cardIcon}><FaArchive aria-hidden="true" /></span> Backups</h2>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                        <span className={`${styles.badge} ${excessAuto > 0 ? styles.warn : styles.info}`}>
                            {data.backups.length} saved{autoCount !== data.backups.length ? ` (${autoCount} auto)` : ''}
                        </span>
                        {isAdmin && (
                            <button
                                type="button"
                                className={`${styles.btn} ${styles.small} ${excessAuto > 0 || pruneActive ? styles.danger : ''}`}
                                disabled={busy !== null || data.running || pruneActive || excessAuto === 0}
                                onClick={pruneToLimit}
                                title={`Keep newest ${policy.keep} automatic backups and delete oldest excess backups`}
                            >
                                {pruneActive ? <span className={styles.pruneSpinner} aria-hidden="true" /> : <FaTrash aria-hidden="true" />}{' '}
                                {pruneActive
                                    ? `Pruning… (${pruneProgress?.remaining ?? 0} left)`
                                    : busy === 'prune'
                                        ? 'Starting prune…'
                                        : excessAuto > 0
                                            ? `Prune ${excessAuto} to limit (${policy.keep})`
                                            : `Within limit (${policy.keep})`}
                            </button>
                        )}
                    </div>
                </div>
                {pruneActive && pruneProgress && (
                    <div className={styles.pruneBanner} role="status" aria-live="polite">
                        <div className={styles.pruneBannerHeader}>
                            <span className={styles.pruneStatus}>
                                <span className={styles.pruneSpinner} aria-hidden="true" />
                                {pruneProgress.phase === 'scanning'
                                    ? 'Scanning automatic backups…'
                                    : pruneProgress.phase === 'gc'
                                        ? 'Cleaning up unused backup chunks…'
                                        : `Pruning old automatic backups (limit ${pruneProgress.targetKeep})…`}
                            </span>
                            <span className={`${styles.badge} ${styles.warn}`}>
                                {pruneProgress.total > 0 ? `${prunePct}%` : 'Working'}
                            </span>
                        </div>
                        <div
                            className={styles.pruneBarTrack}
                            role="progressbar"
                            aria-label="Backup pruning progress"
                            aria-valuemin={0}
                            aria-valuemax={Math.max(1, pruneProgress.total)}
                            aria-valuenow={pruneProgress.completed}
                        >
                            <span
                                className={`${styles.pruneBarFill} ${pruneProgress.total > 0 && pruneProgress.phase !== 'scanning' ? styles.animated : styles.indeterminate}`}
                                style={{ width: pruneProgress.total > 0 ? `${Math.max(pruneProgress.completed > 0 ? 4 : 0, prunePct)}%` : undefined }}
                            />
                        </div>
                        <div className={styles.pruneBannerMeta}>
                            <span>
                                {pruneProgress.total > 0
                                    ? `${pruneProgress.completed} of ${pruneProgress.total} processed · ${pruneProgress.remaining} remaining to delete`
                                    : 'Preparing deletion queue…'}
                                {pruneProgress.failed > 0 ? ` · ${pruneProgress.failed} failed` : ''}
                            </span>
                            {pruneProgress.currentFile && (
                                <span className={styles.mono} style={{ fontSize: '0.72rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
                                    Current: {pruneProgress.currentFile}
                                </span>
                            )}
                        </div>
                        {pruneProgress.errors.length > 0 && (
                            <div className={styles.pruneBannerMeta} style={{ color: '#fca5a5' }}>
                                <span className={styles.mono} style={{ fontSize: '0.72rem', overflowWrap: 'anywhere' }}>
                                    Latest error: {pruneProgress.errors[pruneProgress.errors.length - 1]}
                                </span>
                            </div>
                        )}
                    </div>
                )}
                {showFinishedPrune && pruneProgress && (
                    <div
                        className={`${styles.pruneBanner} ${pruneProgress.failed > 0 ? styles.pruneWarning : styles.pruneDone}`}
                        role="status"
                    >
                        <div className={styles.pruneBannerHeader}>
                            <span className={styles.pruneStatus}>
                                {pruneProgress.aborted
                                    ? `Prune interrupted — ${pruneProgress.removed} completed before stop; the in-progress backup was safely reversed.`
                                    : `Deleted ${pruneProgress.removed} of ${pruneProgress.total} oldest automatic backup${pruneProgress.total === 1 ? '' : 's'}${pruneProgress.failed > 0 ? ` (${pruneProgress.failed} failed)` : ''}.`}
                            </span>
                            <button
                                type="button"
                                className={`${styles.btn} ${styles.small}`}
                                onClick={() => setDismissedPruneKey(pruneKey)}
                            >
                                Dismiss
                            </button>
                        </div>
                        {pruneProgress.errors.length > 0 && (
                            <div className={styles.pruneBannerMeta}>
                                <span>First error: {pruneProgress.errors[0]}</span>
                            </div>
                        )}
                    </div>
                )}
                {data.backups.length === 0 && <div className={styles.empty}>No backups yet.</div>}
                {data.backups.map(item => {
                    const window = formatBackupWindow(item);
                    return (
                    <div key={item.id} className={styles.addressRow} style={{ padding: '0.6rem 0.75rem', gap: '0.65rem', alignItems: 'center', flexWrap: 'wrap' }}>
                        <div style={{ minWidth: '14rem', flex: '1 1 16rem', display: 'grid', gap: '0.25rem' }}>
                            <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.45rem', flexWrap: 'wrap', fontSize: '0.88rem' }}>
                                <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{window.label}</span>
                                {window.duration && (
                                    <span className={styles.muted} style={{ fontSize: '0.75rem', fontVariantNumeric: 'tabular-nums' }}>
                                        ({window.duration})
                                    </span>
                                )}
                                <span className={styles.mono} style={{ fontSize: '0.82rem', color: '#cbd5e1' }}>{formatSize(item.sizeBytes)}</span>
                                {item.snapshotType === 'delta' && item.totalSizeBytes !== null && item.totalSizeBytes !== undefined && (
                                    <span className={styles.muted} style={{ fontSize: '0.76rem' }}>
                                        ({formatSize(item.totalSizeBytes)} full
                                        {item.changedFiles !== null && item.changedFiles !== undefined
                                            ? ` · +${item.changedFiles}${item.deletedFiles ? `/-${item.deletedFiles}` : ''}`
                                            : ''}
                                        )
                                    </span>
                                )}
                            </div>
                            <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.72rem', color: '#94a3b8' }}>
                                <span className={styles.badge} style={{ padding: '0.1rem 0.42rem', fontSize: '0.68rem' }}>
                                    {item.kind === 'auto' ? 'Auto' : 'Admin'}
                                </span>
                                <span className={styles.badge} style={{ padding: '0.1rem 0.42rem', fontSize: '0.68rem' }}>
                                    {snapshotShortLabel(item.snapshotType)}
                                </span>
                                <span className={styles.badge} style={{ padding: '0.1rem 0.42rem', fontSize: '0.68rem' }}>
                                    {engineShortLabel(item.engine)}
                                </span>
                                <span className={styles.badge} style={{ padding: '0.1rem 0.42rem', fontSize: '0.68rem' }}>
                                    {item.scope === 'worlds' ? 'Worlds' : 'Full server'}
                                </span>
                            </div>
                        </div>
                        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', flexShrink: 0, alignItems: 'center' }}>
                            <a className={`${styles.btn} ${styles.small}`} style={{ whiteSpace: 'nowrap' }} href={`/api/server/backups/download?uniqueId=${encodeURIComponent(uniqueId)}&id=${item.id}`} download>
                                <FaDownload aria-hidden="true" /> Download
                            </a>
                            <button
                                className={`${styles.btn} ${styles.small}`}
                                style={{ whiteSpace: 'nowrap', borderColor: 'rgba(245, 158, 11, 0.45)', color: '#fbbf24' }}
                                disabled={busy !== null || data.running || pruneActive}
                                onClick={() => rollbackTo(item)}
                                aria-label={`Roll back server to backup from ${new Date(item.startedAt ?? item.createdAt).toLocaleString()}`}
                            >
                                <FaHistory aria-hidden="true" /> {busy === `restore-${item.id}` ? 'Rolling back…' : 'Roll back'}
                            </button>
                            {isAdmin && canAdminDeleteBackup(item) && (
                                <button
                                    className={`${styles.btn} ${styles.small} ${styles.danger}`}
                                    style={{ whiteSpace: 'nowrap' }}
                                    disabled={busy !== null || pruneActive}
                                    onClick={() => deleteItem(item)}
                                    aria-label={`Delete backup from ${new Date(item.startedAt ?? item.createdAt).toLocaleString()}`}
                                >
                                    <FaTrash aria-hidden="true" /> Delete
                                </button>
                            )}
                        </div>
                    </div>
                    );
                })}
            </section>
        </div>
    );
}
