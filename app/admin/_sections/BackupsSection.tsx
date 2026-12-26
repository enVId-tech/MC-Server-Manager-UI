'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import BackupScheduleEditor from '@/app/_components/BackupScheduleEditor/BackupScheduleEditor';
import { summarizeSchedules, type BackupScheduleMode, type BackupScheduleRule } from '@/lib/server/backups/schedule';
import styles from '../admin.module.scss';
import { adminSend, useAdminData } from './shared';

type BackupScope = 'worlds' | 'full';
type BackupRunMode = 'incremental' | 'base' | 'full';
type BackupEngine = 'binary-diff' | 'chunk-dedup' | 'file-zip';
type ServerBackupEngineSetting = 'default' | BackupEngine;

function engineLabel(engine?: BackupEngine): string {
    if (engine === 'binary-diff') return '1. Binary diffs';
    if (engine === 'chunk-dedup') return '2. Chunk dedup';
    return '3. File-level zips';
}

interface Policy {
    enabled: boolean;
    intervalHours: number;
    keep: number;
    incremental: boolean;
    engine: BackupEngine;
    scheduleMode: BackupScheduleMode;
    schedules: BackupScheduleRule[];
    source: 'default' | 'custom' | 'off';
    scope: BackupScope;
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

interface BackupsData {
    defaults: {
        enabled: boolean;
        intervalHours: number;
        keep: number;
        incremental: boolean;
        engine: BackupEngine;
        scheduleMode: BackupScheduleMode;
        schedules: BackupScheduleRule[];
    };
    storage?: { customPath: boolean; preserveStructure: boolean; path: string };
    pruneProgressByServer?: Record<string, PruneProgress>;
    servers: Array<{
        uniqueId: string; serverName: string; owner: string; policy: Policy; rawPolicy: RawPolicy;
        lastBackupAt: string | null; lastBackupError: string | null; running: boolean; count: number; bytes: number;
        pruneProgress?: PruneProgress | null;
    }>;
}

type BackupSnapshotType = 'base' | 'delta' | 'full';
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

function snapshotLabel(type?: BackupSnapshotType): string {
    if (type === 'base') return 'Base';
    if (type === 'delta') return 'Snapshot';
    return 'Full';
}

function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function every(hours: number): string {
    if (hours < 1) {
        const minutes = Math.max(1, Math.round(hours * 60));
        return minutes === 1 ? 'every minute' : `every ${minutes} minutes`;
    }
    if (hours % 24 === 0) return hours === 24 ? 'every day' : `every ${hours / 24} days`;
    return hours === 1 ? 'every hour' : `every ${Number(hours.toFixed(2))} hours`;
}

function ruleText(policy: Policy): string {
    if (!policy.enabled) return 'Off';
    const timing = policy.scheduleMode === 'schedules' ? summarizeSchedules(policy.schedules) : every(policy.intervalHours);
    return `${timing}, keep ${policy.keep}`;
}

function canAdminDeleteBackup(item: BackupItem): boolean {
    return !(item.snapshotType === 'delta' && item.kind === 'auto');
}

/** The default rule for every server */
function DefaultsCard({ data, onSaved }: { data: BackupsData['defaults']; onSaved: () => void }) {
    const { showNotification } = useNotifications();
    const [enabled, setEnabled] = useState(data.enabled);
    const [incremental, setIncremental] = useState(data.incremental);
    const [engine, setEngine] = useState<BackupEngine>(data.engine ?? 'binary-diff');
    const [hours, setHours] = useState(String(data.intervalHours));
    const [scheduleMode, setScheduleMode] = useState<BackupScheduleMode>(data.scheduleMode ?? 'interval');
    const [schedules, setSchedules] = useState<BackupScheduleRule[]>(data.schedules ?? []);
    const [keep, setKeep] = useState(String(data.keep));
    const [saving, setSaving] = useState(false);

    const handleEngineChange = (next: BackupEngine) => {
        setEngine(next);
        if (next === 'binary-diff') {
            setHours('3');
            setKeep('8');
        } else if (next === 'chunk-dedup') {
            setHours('6');
            setKeep('4');
        } else {
            setHours('24');
            setKeep('1');
        }
    };

    const save = async () => {
        setSaving(true);
        const response = await fetch('/api/admin/backups', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled, incremental, engine, intervalHours: Number(hours), keep: Number(keep), scheduleMode, schedules }),
        });
        const body = await response.json().catch(() => ({}));
        setSaving(false);
        const started = Number(body.started ?? 0);
        const totalRemaining = Number(body.totalRemaining ?? 0);
        const pruneNote = started > 0
            ? ` Pruning ${totalRemaining} old automatic backup${totalRemaining === 1 ? '' : 's'} across ${started} server${started === 1 ? '' : 's'} in the background.`
            : '';
        showNotification({
            type: !response.ok ? 'error' : 'success',
            title: 'Backups',
            message: response.ok ? `The default rule is saved.${pruneNote}` : body.message ?? 'The default rule could not be saved.',
        });
        if (response.ok) onSaved();
    };

    return (
        <section className={styles.card}>
            <div className={styles.cardHeader}>
                <div>
                    <h2>Default rule</h2>
                    <p className={styles.hint}>Followed by every server that has no rule of its own. Backups only include worlds and their dimensions by default; full-server backups must be enabled per server by an administrator. Proxy secrets and keys are always stripped. Users can download their backups but cannot change any rule.</p>
                </div>
                <button className={`${styles.btn} ${styles.primary}`} disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</button>
            </div>
            <div className={styles.formGrid}>
                <label className={styles.field}>
                    <span><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> Back up servers automatically</span>
                    <span className={styles.hint}>Turns the schedule on or off for every server that follows the default.</span>
                </label>
                <label className={styles.field}>
                    <span><input type="checkbox" checked={incremental} onChange={event => setIncremental(event.target.checked)} /> Use incremental snapshots</span>
                    <span className={styles.hint}>Enabled by default: stores a base snapshot once, then only changed files after that (stitched together automatically on download). Turn off to save every backup wholly as a standalone zip.</span>
                </label>
                <label className={styles.field}>Default snapshot engine
                    <select className={styles.input} value={engine} onChange={event => handleEngineChange(event.target.value as BackupEngine)}>
                        <option value="binary-diff">1. Binary diffs (default: every 3h, keep 8)</option>
                        <option value="chunk-dedup">2. Chunk deduplication (default: every 6h, keep 4)</option>
                        <option value="file-zip">3. File-level incremental zips (default: every 24h, keep 1)</option>
                    </select>
                    <span className={styles.hint}>Switching updates the recommended interval and retention above. Downloads always produce a standard zip regardless of engine.</span>
                </label>
                <label className={styles.field}>Automatic backups kept
                    <input className={styles.input} type="number" min={1} max={100} value={keep} onChange={event => setKeep(event.target.value)} />
                    <span className={styles.hint}>The newest this many per server stay, older ones are deleted. Backups made by hand are never deleted automatically.</span>
                </label>
            </div>
            <div style={{ marginTop: '0.9rem' }}>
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
                        btn: styles.btn,
                        small: styles.small,
                        danger: styles.danger,
                        hint: styles.hint,
                    }}
                />
            </div>
        </section>
    );
}

/** The rule, backups and actions of one server */
function ServerPanel({ server, defaults, onChanged }: { server: BackupsData['servers'][number]; defaults: BackupsData['defaults']; onChanged: () => void }) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [mode, setMode] = useState<RawPolicy['mode']>(server.rawPolicy.mode);
    const [hours, setHours] = useState(String(server.rawPolicy.intervalHours ?? defaults.intervalHours));
    const [scheduleMode, setScheduleMode] = useState<BackupScheduleMode>(server.rawPolicy.scheduleMode ?? defaults.scheduleMode ?? 'interval');
    const [schedules, setSchedules] = useState<BackupScheduleRule[]>(server.rawPolicy.schedules ?? defaults.schedules ?? []);
    const [keep, setKeep] = useState(String(server.rawPolicy.keep ?? defaults.keep));
    const [scope, setScope] = useState<BackupScope>(server.rawPolicy.scope === 'full' ? 'full' : 'worlds');
    const [engine, setEngine] = useState<ServerBackupEngineSetting>(server.rawPolicy.engine ?? 'default');
    const [manualScope, setManualScope] = useState<BackupScope>(server.rawPolicy.scope === 'full' ? 'full' : 'worlds');
    const [manualType, setManualType] = useState<BackupRunMode>('incremental');
    const [busy, setBusy] = useState<string | null>(null);
    const [backups, setBackups] = useState<BackupItem[] | null>(null);
    const [pruneProgress, setPruneProgress] = useState<PruneProgress | null>(server.pruneProgress ?? null);

    const loadBackups = useCallback(async () => {
        const response = await fetch(`/api/server/backups?uniqueId=${encodeURIComponent(server.uniqueId)}`);
        const body = await response.json().catch(() => ({}));
        setBackups(response.ok ? body.backups : []);
        if (response.ok) setPruneProgress((body.pruneProgress ?? null) as PruneProgress | null);
    }, [server.uniqueId]);

    const pruneActive = Boolean(pruneProgress?.active);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- loads when the panel opens
        void loadBackups();
        if (!pruneActive) return;
        const timer = setInterval(() => void loadBackups(), 1500);
        return () => clearInterval(timer);
    }, [loadBackups, pruneActive]);

    const url = '/api/server/backups';
    const saveRule = async () => {
        setBusy('rule');
        const { ok, body } = await adminSend(url, 'POST', {
            uniqueId: server.uniqueId,
            action: 'policy',
            mode,
            intervalHours: Number(hours),
            keep: Number(keep),
            scope,
            engine,
            scheduleMode,
            schedules,
        });
        setBusy(null);
        const progress = (body.pruneProgress ?? null) as PruneProgress | null;
        const pruneNote = progress?.active
            ? ` Pruning ${progress.remaining} oldest automatic backup${progress.remaining === 1 ? '' : 's'} in the background.`
            : '';
        showNotification({
            type: !ok ? 'error' : 'success',
            title: 'Backups',
            message: ok ? `The rule of ${server.serverName} is saved.${pruneNote}` : body.message ?? 'The rule could not be saved.',
        });
        if (ok) {
            setManualScope(scope);
            if (progress?.active) setPruneProgress(progress);
        }
        onChanged();
        await loadBackups();
    };

    const backupNow = async () => {
        setBusy('create');
        const typeText = manualType === 'base' ? 'base snapshot' : manualType === 'full' ? 'full standalone backup' : 'incremental snapshot';
        showNotification({ type: 'info', title: 'Backups', message: `Backing up ${server.serverName} (${typeText}, ${manualScope === 'full' ? 'full server' : 'worlds & dimensions'}). Large servers can take a few minutes.` });
        const { ok, body } = await adminSend(url, 'POST', { uniqueId: server.uniqueId, action: 'create', scope: manualScope, snapshotMode: manualType });
        setBusy(null);
        showNotification({ type: ok ? 'success' : 'error', title: 'Backups', message: ok ? 'The backup is ready.' : body.message ?? 'The backup failed.' });
        onChanged();
        await loadBackups();
    };

    const rollbackTo = (item: BackupItem) => {
        const newer = item.newerCount ?? 0;
        const newerWarning = newer > 0
            ? ` All ${newer} newer incremental backup${newer === 1 ? '' : 's'} created after this point will be PERMANENTLY DELETED.`
            : '';
        showConfirmDialog({
            title: 'Roll back server to backup',
            message: `This will shut down ${server.serverName}, roll back only the files that changed since ${new Date(item.createdAt).toLocaleString()} (${item.scope === 'worlds' ? 'worlds & dimensions' : 'entire server'}), and start the server again.${newerWarning} This cannot be undone.`,
            confirmText: 'Roll back now',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy(`restore-${item.id}`);
                showNotification({ type: 'info', title: 'Rollback', message: `Stopping ${server.serverName} and rolling back changed files…` });
                const { ok, body } = await adminSend('/api/server/backups/restore', 'POST', { uniqueId: server.uniqueId, id: item.id });
                setBusy(null);
                showNotification({ type: ok ? 'success' : 'error', title: 'Rollback', message: body.message ?? (ok ? 'Rollback complete.' : 'Could not roll back server.') });
                onChanged();
                await loadBackups();
            },
        });
    };

    const remove = (item: BackupItem) => {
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
            message: `Delete the backup of ${server.serverName} from ${new Date(item.createdAt).toLocaleString()}?${note} This cannot be undone.`,
            confirmText: 'Delete',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                const { ok, body } = await adminSend(`${url}?uniqueId=${encodeURIComponent(server.uniqueId)}&id=${item.id}`, 'DELETE');
                showNotification({ type: ok ? 'success' : 'error', title: 'Backups', message: ok ? 'Deleted.' : body.message ?? 'The backup could not be deleted.' });
                onChanged();
                await loadBackups();
            },
        });
    };

    const autoCount = (backups ?? []).filter(item => item.kind === 'auto').length;
    const excessAuto = Math.max(0, autoCount - server.policy.keep);

    const pruneServer = () => {
        if (backups && excessAuto === 0) {
            showNotification({ type: 'info', title: 'Backups', message: `${server.serverName} is already within the limit (${autoCount} of ${server.policy.keep} automatic backups).` });
            return;
        }
        showConfirmDialog({
            title: 'Prune old automatic backups',
            message: `Delete oldest automatic backups of ${server.serverName} beyond the limit of ${server.policy.keep}${excessAuto > 0 ? ` (${excessAuto} to remove)` : ''}? Manual backups are never deleted. This cannot be undone.`,
            confirmText: 'Prune to limit',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy('prune');
                const { ok, body } = await adminSend(url, 'POST', { uniqueId: server.uniqueId, action: 'prune' });
                setBusy(null);
                const progress = (body.pruneProgress ?? null) as PruneProgress | null;
                if (!ok) {
                    showNotification({ type: 'error', title: 'Backups', message: body.message ?? 'Could not prune backups.' });
                } else if (body.skippedRunning) {
                    showNotification({ type: 'warning', title: 'Backups', message: 'A backup or rollback is currently running for this server.' });
                } else if (progress?.active) {
                    setPruneProgress(progress);
                    showNotification({
                        type: 'info',
                        title: 'Backups',
                        message: `Pruning ${progress.remaining} oldest automatic backup${progress.remaining === 1 ? '' : 's'} for ${server.serverName} in the background.`,
                    });
                } else {
                    showNotification({
                        type: 'info',
                        title: 'Backups',
                        message: `${server.serverName} is already within the limit (${server.policy.keep}).`,
                    });
                }
                onChanged();
                await loadBackups();
            },
        });
    };

    return (
        <section className={styles.card}>
            <div className={styles.cardHeader}>
                <h2>{server.serverName}</h2>
                <Link className={`${styles.btn} ${styles.small}`} href={`/manager/servers/${encodeURIComponent(server.uniqueId)}`}>Open server</Link>
            </div>
            {server.lastBackupError && <div className={`${styles.notice} ${styles.error}`}>The last automatic backup failed: {server.lastBackupError}</div>}
            <div className={styles.formGrid}>
                <label className={styles.field}>Rule for this server
                    <select className={styles.input} value={mode} onChange={event => setMode(event.target.value as RawPolicy['mode'])}>
                        <option value="default">Follow the default ({defaults.enabled ? `${every(defaults.intervalHours)}, keep ${defaults.keep}` : 'off'})</option>
                        <option value="custom">Its own interval and number of copies</option>
                        <option value="off">No automatic backups</option>
                    </select>
                </label>
                <label className={styles.field}>What is backed up
                    <select className={styles.input} value={scope} onChange={event => setScope(event.target.value as BackupScope)}>
                        <option value="worlds">Worlds and dimensions only (default)</option>
                        <option value="full">Entire server (plugins, mods, configs, worlds)</option>
                    </select>
                    <span className={styles.hint}>
                        {scope === 'full'
                            ? 'Full-server backups are enabled only for this server and use more disk space.'
                            : 'Backs up discovered worlds and all associated dimensions (Nether, End, custom/modded).'}
                    </span>
                </label>
                <label className={styles.field}>Snapshot engine (this server)
                    <select className={styles.input} value={engine} onChange={event => setEngine(event.target.value as ServerBackupEngineSetting)}>
                        <option value="default">Follow global default ({engineLabel(defaults.engine)})</option>
                        <option value="binary-diff">1. Binary diffs (byte-level patches)</option>
                        <option value="chunk-dedup">2. Chunk deduplication (content-defined blocks)</option>
                        <option value="file-zip">3. File-level incremental zips</option>
                    </select>
                </label>
                {mode === 'custom' && (
                    <label className={styles.field}>Automatic backups kept
                        <input className={styles.input} type="number" min={1} max={100} value={keep} onChange={event => setKeep(event.target.value)} />
                    </label>
                )}
            </div>
            {mode === 'custom' && (
                <div style={{ marginTop: '0.85rem' }}>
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
                            btn: styles.btn,
                            small: styles.small,
                            danger: styles.danger,
                            hint: styles.hint,
                        }}
                    />
                </div>
            )}
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', margin: '0.75rem 0' }}>
                <button className={`${styles.btn} ${styles.primary}`} disabled={busy !== null} onClick={() => void saveRule()}>{busy === 'rule' ? 'Saving…' : 'Save rule'}</button>
            </div>

            <div style={{ borderTop: '1px solid rgba(148, 163, 184, 0.16)', paddingTop: '0.9rem', margin: '0.9rem 0' }}>
                <h3 style={{ marginBottom: '0.6rem' }}>Run backup now</h3>
                <div className={styles.formGrid}>
                    <label className={styles.field}>Backup type
                        <select className={styles.input} value={manualType} onChange={event => setManualType(event.target.value as BackupRunMode)}>
                            <option value="incremental">Incremental snapshot (default; base if none exists)</option>
                            <option value="base">Base snapshot (starts a fresh chain)</option>
                            <option value="full">Full standalone backup</option>
                        </select>
                    </label>
                    <label className={styles.field}>Backup scope
                        <select className={styles.input} value={manualScope} onChange={event => setManualScope(event.target.value as BackupScope)}>
                            <option value="worlds">Worlds and dimensions only</option>
                            <option value="full">Entire server</option>
                        </select>
                    </label>
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', marginTop: '0.75rem' }}>
                    <button className={`${styles.btn} ${styles.primary}`} disabled={busy !== null || server.running} onClick={() => void backupNow()}>{busy === 'create' || server.running ? 'Backing up…' : 'Back up now'}</button>
                </div>
                <p className={styles.hint} style={{ marginTop: '0.5rem' }}>Administrators can trigger a manual backup at any time regardless of this server&apos;s schedule. Incremental falls back to a base snapshot if no compatible chain exists yet.</p>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
                <h3 style={{ margin: 0 }}>Backups ({backups?.length ?? '…'})</h3>
                <button
                    type="button"
                    className={`${styles.btn} ${styles.small} ${excessAuto > 0 || pruneActive ? styles.danger : ''}`}
                    disabled={busy !== null || server.running || pruneActive || backups === null || excessAuto === 0}
                    onClick={pruneServer}
                >
                    {pruneActive
                        ? `Pruning… (${pruneProgress?.remaining ?? 0} left)`
                        : busy === 'prune'
                            ? 'Starting…'
                            : excessAuto > 0
                                ? `Prune ${excessAuto} to limit (${server.policy.keep})`
                                : `Within limit (${server.policy.keep})`}
                </button>
            </div>
            {pruneActive && pruneProgress && (
                <div className={styles.pruneBanner} role="status" aria-live="polite">
                    <div className={styles.pruneHeader}>
                        <span className={styles.pruneStatus}>
                            <span className={styles.spinner} aria-hidden="true" />
                            {pruneProgress.phase === 'scanning'
                                ? 'Scanning automatic backups…'
                                : pruneProgress.phase === 'gc'
                                    ? 'Cleaning up unused chunks…'
                                    : `Pruning ${server.serverName} to limit ${pruneProgress.targetKeep}…`}
                        </span>
                        <span className={`${styles.badge} ${styles.warn}`}>
                            {pruneProgress.total > 0 ? `${Math.round((pruneProgress.completed / pruneProgress.total) * 100)}%` : 'Working'}
                        </span>
                    </div>
                    <div
                        className={styles.pruneBarTrack}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={Math.max(1, pruneProgress.total)}
                        aria-valuenow={pruneProgress.completed}
                    >
                        <span
                            className={`${styles.pruneBarFill} ${pruneProgress.total > 0 && pruneProgress.phase !== 'scanning' ? styles.animated : styles.indeterminate}`}
                            style={{ width: pruneProgress.total > 0 ? `${Math.max(pruneProgress.completed > 0 ? 4 : 0, Math.round((pruneProgress.completed / pruneProgress.total) * 100))}%` : undefined }}
                        />
                    </div>
                    <div className={styles.pruneMeta}>
                        <span>
                            {pruneProgress.total > 0
                                ? `${pruneProgress.completed} of ${pruneProgress.total} processed · ${pruneProgress.remaining} remaining`
                                : 'Preparing deletion queue…'}
                            {pruneProgress.failed > 0 ? ` · ${pruneProgress.failed} failed` : ''}
                        </span>
                        {pruneProgress.currentFile && <code>{pruneProgress.currentFile}</code>}
                    </div>
                    {pruneProgress.errors.length > 0 && (
                        <div className={styles.pruneMeta} style={{ color: '#fca5a5' }}>
                            <code style={{ overflowWrap: 'anywhere' }}>
                                Latest error: {pruneProgress.errors[pruneProgress.errors.length - 1]}
                            </code>
                        </div>
                    )}
                </div>
            )}
            {backups?.length === 0 && <p className={styles.mutedText}>No backups yet.</p>}
            {backups && backups.length > 0 && (
                <div className={styles.tableWrap}>
                    <table className={styles.table}>
                        <thead><tr><th>Made</th><th>Kind</th><th>Type</th><th>Scope</th><th>Size</th><th /></tr></thead>
                        <tbody>
                            {backups.map(item => (
                                <tr key={item.id}>
                                    <td>
                                        {item.startedAt ? (
                                            <>
                                                <span style={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
                                                    {new Date(item.startedAt).toLocaleString()}
                                                </span>
                                                <span className={styles.hint} style={{ display: 'block', fontVariantNumeric: 'tabular-nums' }}>
                                                    Finished {new Date(item.finishedAt ?? item.createdAt).toLocaleTimeString()} ({formatDuration(new Date(item.startedAt).getTime(), new Date(item.finishedAt ?? item.createdAt).getTime())})
                                                </span>
                                            </>
                                        ) : (
                                            new Date(item.createdAt).toLocaleString()
                                        )}
                                    </td>
                                    <td>{item.kind === 'auto' ? 'Automatic' : 'By an administrator'}</td>
                                    <td>
                                        <span className={styles.badge}>{snapshotLabel(item.snapshotType)}</span>{' '}
                                        <span className={styles.badge}>{engineLabel(item.engine)}</span>
                                        {item.snapshotType === 'delta' && item.changedFiles !== null && item.changedFiles !== undefined && (
                                            <span className={styles.hint} style={{ display: 'block' }}>
                                                +{item.changedFiles} changed{item.deletedFiles ? `, -${item.deletedFiles} deleted` : ''}
                                            </span>
                                        )}
                                    </td>
                                    <td><span className={styles.badge}>{item.scope === 'worlds' ? 'Worlds only' : 'Full server'}</span></td>
                                    <td>
                                        {formatSize(item.sizeBytes)}
                                        {item.snapshotType === 'delta' && item.totalSizeBytes !== null && item.totalSizeBytes !== undefined && (
                                            <span className={styles.hint} style={{ display: 'block' }}>
                                                {formatSize(item.totalSizeBytes)} full
                                            </span>
                                        )}
                                    </td>
                                    <td style={{ display: 'flex', gap: '0.4rem', justifyContent: 'flex-end' }}>
                                        <a className={`${styles.btn} ${styles.small}`} href={`/api/server/backups/download?uniqueId=${encodeURIComponent(server.uniqueId)}&id=${item.id}`} download>Download</a>
                                        <button
                                            className={`${styles.btn} ${styles.small}`}
                                            style={{ borderColor: 'rgba(245, 158, 11, 0.45)', color: '#fbbf24', whiteSpace: 'nowrap' }}
                                            disabled={busy !== null || server.running}
                                            onClick={() => rollbackTo(item)}
                                        >
                                            {busy === `restore-${item.id}` ? 'Rolling back…' : 'Roll back'}
                                        </button>
                                        {canAdminDeleteBackup(item) && (
                                            <button className={`${styles.btn} ${styles.small} ${styles.danger}`} onClick={() => remove(item)}>Delete</button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
}

export default function BackupsSection() {
    const { showNotification } = useNotifications();
    const backups = useAdminData<BackupsData>('/api/admin/backups');
    const [search, setSearch] = useState('');
    const [selected, setSelected] = useState<string | null>(null);
    const [runningServerId, setRunningServerId] = useState<string | null>(null);
    const [pruningAll, setPruningAll] = useState(false);

    const activePruneJobs = useMemo(
        () => Object.values(backups.data?.pruneProgressByServer ?? {}).filter(job => job.active),
        [backups.data?.pruneProgressByServer],
    );
    const aggTotal = activePruneJobs.reduce((sum, job) => sum + job.total, 0);
    const aggCompleted = activePruneJobs.reduce((sum, job) => sum + job.completed, 0);
    const aggRemaining = activePruneJobs.reduce((sum, job) => sum + job.remaining, 0);
    const aggFailed = activePruneJobs.reduce((sum, job) => sum + job.failed, 0);
    const aggPct = aggTotal > 0 ? Math.max(0, Math.min(100, Math.round((aggCompleted / aggTotal) * 100))) : 0;

    const reloadBackups = backups.reload;
    useEffect(() => {
        if (activePruneJobs.length === 0) return;
        const timer = setInterval(() => void reloadBackups(), 1500);
        return () => clearInterval(timer);
    }, [activePruneJobs.length, reloadBackups]);

    const pruneAll = async () => {
        setPruningAll(true);
        const { ok, body } = await adminSend('/api/admin/backups', 'POST', { action: 'prune-all' });
        setPruningAll(false);
        const started = Number(body.started ?? 0);
        const totalRemaining = Number(body.totalRemaining ?? 0);
        showNotification({
            type: !ok ? 'error' : started > 0 ? 'info' : 'success',
            title: 'Backups',
            message: !ok
                ? body.message ?? 'Could not prune backups.'
                : started > 0
                    ? `Pruning ${totalRemaining} oldest automatic backup${totalRemaining === 1 ? '' : 's'} across ${started} server${started === 1 ? '' : 's'} in the background.`
                    : 'All servers are already within their automatic backup limits.',
        });
        void backups.reload();
    };

    const servers = useMemo(() => {
        const term = search.trim().toLowerCase();
        return (backups.data?.servers ?? []).filter(server => !term || server.serverName.toLowerCase().includes(term) || server.owner.toLowerCase().includes(term));
    }, [backups.data, search]);
    const current = backups.data?.servers.find(server => server.uniqueId === selected);

    const triggerNow = async (server: BackupsData['servers'][number]) => {
        setRunningServerId(server.uniqueId);
        showNotification({ type: 'info', title: 'Backups', message: `Backing up ${server.serverName} (${server.policy.scope === 'full' ? 'full server' : 'worlds & dimensions'}).` });
        const { ok, body } = await adminSend('/api/server/backups', 'POST', { uniqueId: server.uniqueId, action: 'create' });
        setRunningServerId(null);
        showNotification({ type: ok ? 'success' : 'error', title: 'Backups', message: ok ? `${server.serverName} backed up.` : body.message ?? 'The backup failed.' });
        void backups.reload();
    };

    return (
        <>
            <div className={styles.pageHeader}>
                <div>
                    <h1>Backups</h1>
                    <p>Every server backs up worlds and dimensions by default. Administrators can trigger backups or change rules and full-server scope for any server here or on the server&apos;s own Backups tab.</p>
                </div>
                <div className={styles.headerActions}>
                    <button className={styles.btn} onClick={() => void pruneAll()} disabled={pruningAll || activePruneJobs.length > 0 || backups.loading}>
                        {activePruneJobs.length > 0 ? `Pruning… (${aggRemaining} left)` : pruningAll ? 'Starting…' : 'Prune all to limit'}
                    </button>
                    <button className={styles.btn} onClick={() => void backups.reload()} disabled={backups.loading}>Refresh</button>
                </div>
            </div>

            {backups.error && <div className={`${styles.notice} ${styles.error}`}>{backups.error}</div>}
            {activePruneJobs.length > 0 && (
                <div className={styles.pruneBanner} role="status" aria-live="polite">
                    <div className={styles.pruneHeader}>
                        <span className={styles.pruneStatus}>
                            <span className={styles.spinner} aria-hidden="true" />
                            Pruning old automatic backups on {activePruneJobs.length} server{activePruneJobs.length === 1 ? '' : 's'}…
                        </span>
                        <span className={`${styles.badge} ${styles.warn}`}>
                            {aggTotal > 0 ? `${aggPct}%` : 'Working'}
                        </span>
                    </div>
                    <div
                        className={styles.pruneBarTrack}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={Math.max(1, aggTotal)}
                        aria-valuenow={aggCompleted}
                    >
                        <span
                            className={`${styles.pruneBarFill} ${aggTotal > 0 ? styles.animated : styles.indeterminate}`}
                            style={{ width: aggTotal > 0 ? `${Math.max(aggCompleted > 0 ? 4 : 0, aggPct)}%` : undefined }}
                        />
                    </div>
                    <div className={styles.pruneMeta}>
                        <span>
                            {aggCompleted} of {aggTotal} processed · {aggRemaining} remaining to delete
                            {aggFailed > 0 ? ` · ${aggFailed} failed` : ''}
                        </span>
                        <span>Refreshing live…</span>
                    </div>
                </div>
            )}
            {backups.data && (
                <>
                    {backups.data.storage && (
                        <div className={styles.notice}>
                            Backup location: <code>{backups.data.storage.path}</code> (
                            {backups.data.storage.customPath ? 'custom BACKUP_PATH' : 'default server storage'} ·{' '}
                            {backups.data.storage.preserveStructure ? 'original directory structure preserved' : 'flat single folder'}
                            ). Configure with <code>BACKUP_PATH</code> and <code>BACKUP_PRESERVE_STRUCTURE</code> in Docker Compose.
                        </div>
                    )}
                    <DefaultsCard key={JSON.stringify(backups.data.defaults)} data={backups.data.defaults} onSaved={() => void backups.reload()} />

                    <section className={styles.card}>
                        <div className={styles.cardHeader}>
                            <h2>Servers ({backups.data.servers.length})</h2>
                            <input className={styles.input} style={{ maxWidth: '16rem' }} placeholder="Search by name or owner" value={search} onChange={event => setSearch(event.target.value)} aria-label="Search servers" />
                        </div>
                        <div className={styles.tableWrap}>
                            <table className={styles.table}>
                                <thead>
                                    <tr><th>Server</th><th>Owner</th><th>Rule</th><th>Scope</th><th>Last backup</th><th>Backups</th><th /></tr>
                                </thead>
                                <tbody>
                                    {servers.map(server => (
                                        <tr key={server.uniqueId}>
                                            <td>
                                                {server.serverName}
                                                {server.pruneProgress?.active && (
                                                    <span className={`${styles.badge} ${styles.warn}`} style={{ marginLeft: '0.4rem' }}>
                                                        pruning ({server.pruneProgress.remaining} left)
                                                    </span>
                                                )}
                                                {server.lastBackupError && <span className={`${styles.badge} ${styles.bad}`} style={{ marginLeft: '0.4rem' }}>failed</span>}
                                            </td>
                                            <td>{server.owner}</td>
                                            <td>{ruleText(server.policy)}{server.policy.source === 'custom' && <span className={styles.badge} style={{ marginLeft: '0.4rem' }}>own rule</span>}{server.policy.source === 'off' && <span className={styles.badge} style={{ marginLeft: '0.4rem' }}>server off</span>}</td>
                                            <td><span className={styles.badge}>{server.policy.scope === 'full' ? 'Full server' : 'Worlds only'}</span></td>
                                            <td>{server.lastBackupAt ? new Date(server.lastBackupAt).toLocaleString() : 'never'}</td>
                                            <td>{server.count} · {formatSize(server.bytes)}</td>
                                            <td style={{ display: 'flex', gap: '0.4rem', justifyContent: 'flex-end' }}>
                                                <button className={`${styles.btn} ${styles.small}`} disabled={runningServerId !== null || server.running} onClick={() => void triggerNow(server)}>{runningServerId === server.uniqueId || server.running ? 'Backing up…' : 'Back up now'}</button>
                                                <button className={`${styles.btn} ${styles.small}`} onClick={() => setSelected(selected === server.uniqueId ? null : server.uniqueId)}>{selected === server.uniqueId ? 'Close' : 'Manage'}</button>
                                            </td>
                                        </tr>
                                    ))}
                                    {servers.length === 0 && <tr><td colSpan={7} className={styles.mutedText}>No servers match.</td></tr>}
                                </tbody>
                            </table>
                        </div>
                    </section>

                    {current && <ServerPanel key={current.uniqueId + JSON.stringify(current.rawPolicy)} server={current} defaults={backups.data.defaults} onChanged={() => void backups.reload()} />}
                </>
            )}
        </>
    );
}
