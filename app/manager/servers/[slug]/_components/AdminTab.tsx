'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { FaDocker, FaMemory, FaSyncAlt } from 'react-icons/fa';
import VersionSelectorCard from '@/app/_components/VersionSelector/VersionSelectorCard';
import ServerTypeSelectorCard from '@/app/_components/ServerTypeSelector/ServerTypeSelectorCard';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from '../dashboard.module.scss';
import { postJson, type ServerInfo } from './types';

interface ImageCheckStatus {
    found: boolean;
    updateAvailable: boolean;
    currentImage?: string;
    targetImage?: string;
    currentDigest?: string | null;
    remoteDigest?: string | null;
    stackName?: string;
    imported: boolean;
    canUpdate: boolean;
    reason?: string;
    checkedAt: string;
}

function shortDigest(digest?: string | null): string | null {
    if (!digest) return null;
    const clean = digest.replace(/^sha256:/i, '');
    return clean.length > 12 ? clean.slice(0, 12) : clean;
}

/** Image and version updates, for administrators only */
export default function AdminTab({ info, onChanged }: { info: ServerInfo; onChanged: () => void }) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [busy, setBusy] = useState<string | null>(null);
    const [memory, setMemory] = useState('');
    const [memoryInfo, setMemoryInfo] = useState<{ mb: number | null; mode: string } | null>(null);
    const [imageStatus, setImageStatus] = useState<ImageCheckStatus | null>(null);
    const [imageError, setImageError] = useState<string | null>(null);

    const fetchImageStatus = useCallback(async (refresh = false) => {
        if (refresh) setBusy('check-image');
        try {
            const response = await fetch(
                `/api/server/update?uniqueId=${encodeURIComponent(info.uniqueId)}${refresh ? '&refresh=1' : ''}`,
            );
            const data = await response.json().catch(() => null);
            if (!response.ok || !data?.image) {
                const message = data?.message ?? 'Could not check container image.';
                setImageError(message);
                if (refresh) showNotification({ type: 'error', title: 'Container image', message });
                return;
            }
            const next = data.image as ImageCheckStatus;
            setImageStatus(next);
            setImageError(null);
            if (refresh) {
                showNotification({
                    type: !next.found ? 'warning' : next.updateAvailable ? 'info' : 'success',
                    title: 'Container image',
                    message: !next.found
                        ? next.reason ?? 'Container was not found.'
                        : next.updateAvailable
                            ? `Update available for ${next.targetImage ?? 'this container'}.`
                            : `${next.currentImage ?? 'Container image'} is up to date.`,
                });
            }
        } catch {
            setImageError('Could not check container image.');
            if (refresh) showNotification({ type: 'error', title: 'Container image', message: 'Could not check container image.' });
        } finally {
            if (refresh) setBusy(null);
        }
    }, [info.uniqueId, showNotification]);

    useEffect(() => {
        let cancelled = false;
        void (async () => {
            const response = await fetch(`/api/server/settings?server=${encodeURIComponent(info.uniqueId)}`);
            const data = await response.json().catch(() => null);
            if (!cancelled && data?.memory) {
                setMemoryInfo(data.memory);
                setMemory(data.memory.mb ? String(data.memory.mb) : '');
            }
        })();
        void (async () => {
            try {
                const response = await fetch(`/api/server/update?uniqueId=${encodeURIComponent(info.uniqueId)}`);
                const data = await response.json().catch(() => null);
                if (cancelled) return;
                if (!response.ok || !data?.image) {
                    setImageError(data?.message ?? 'Could not check container image.');
                    return;
                }
                setImageStatus(data.image as ImageCheckStatus);
                setImageError(null);
            } catch {
                if (!cancelled) setImageError('Could not check container image.');
            }
        })();
        return () => { cancelled = true; };
    }, [info.uniqueId]);

    const saveMemory = async (auto: boolean) => {
        setBusy('memory');
        const { ok, body } = await postJson<{ memory?: { mb: number; mode: string } }>('/api/server/update', { uniqueId: info.uniqueId, action: 'memory', memoryMb: auto ? 'auto' : Number(memory) });
        setBusy(null);
        if (ok && body.memory) { setMemoryInfo(body.memory); setMemory(String(body.memory.mb)); }
        showNotification({ type: ok ? 'success' : 'error', title: 'Memory', message: body.message ?? (ok ? 'Saved.' : 'Failed.') });
    };

    const runImageUpdate = () => {
        showConfirmDialog({
            title: 'Update the image',
            message: 'The newest image is pulled and the container is recreated. The world and files are kept; players are disconnected for a moment.',
            confirmText: 'Update',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy('image');
                const { ok, body } = await postJson<{ details?: string[] }>('/api/server/update', { uniqueId: info.uniqueId, action: 'image' });
                setBusy(null);
                showNotification({ type: ok ? 'success' : 'error', title: 'Update', message: [body.message, ...(body.details ?? [])].filter(Boolean).join('\n') });
                if (ok) void fetchImageStatus(false);
                onChanged();
            },
        });
    };

    return (
        <div className={`${styles.grid} ${styles.cols2}`}>
            <section className={styles.card}>
                <div className={styles.cardHeader}>
                    <h2><span className={styles.cardIcon}><FaMemory aria-hidden="true" /></span> Memory</h2>
                    <span className={`${styles.badge} ${memoryInfo?.mode === 'manual' ? styles.warn : styles.info}`}>
                        {memoryInfo?.mode === 'manual' ? 'Manual' : 'Auto'}
                    </span>
                </div>
                <p>{memoryInfo?.mode === 'manual' ? 'Set by hand. It does not change when plugins or mods are added.' : 'Sized automatically from the plugins, mods and player slots of this server.'}</p>
                <label className={styles.field}>Heap (MB)
                    <input className={styles.input} type="number" min={512} value={memory} onChange={event => setMemory(event.target.value)} />
                </label>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.85rem' }}>
                    <button className={`${styles.btn} ${styles.primary}`} disabled={busy !== null || !memory || Number(memory) < 512} onClick={() => void saveMemory(false)}>Set memory</button>
                    <button className={styles.btn} disabled={busy !== null || memoryInfo?.mode !== 'manual'} onClick={() => void saveMemory(true)}>Back to automatic</button>
                </div>
                <p className={styles.muted} style={{ marginTop: '0.65rem' }}>Applies the next time the container is recreated.</p>
            </section>

            <section className={styles.card}>
                <div className={styles.cardHeader}>
                    <h2><span className={styles.cardIcon}><FaDocker aria-hidden="true" /></span> Container image</h2>
                    {imageStatus?.found && (
                        <span className={`${styles.badge} ${imageStatus.updateAvailable ? styles.warn : styles.ok}`}>
                            {imageStatus.updateAvailable ? 'Update available' : 'Up to date'}
                        </span>
                    )}
                </div>
                <p>Checks the registry for a newer container image, then pulls it and recreates the container with the same settings.</p>
                {imageStatus?.currentImage && (
                    <div className={styles.kvList} style={{ marginBottom: '0.85rem' }}>
                        <div className={styles.kvRow}>
                            <span className={styles.kvKey}>Image</span>
                            <span className={`${styles.kvValue} ${styles.mono}`}>{imageStatus.currentImage}</span>
                        </div>
                        {imageStatus.remoteDigest && (
                            <div className={styles.kvRow}>
                                <span className={styles.kvKey}>Digest</span>
                                <span className={`${styles.kvValue} ${styles.mono}`}>
                                    {shortDigest(imageStatus.currentDigest) ?? 'local'}
                                    {imageStatus.updateAvailable ? ` → ${shortDigest(imageStatus.remoteDigest)}` : ' (matches latest)'}
                                </span>
                            </div>
                        )}
                        {imageStatus.stackName && (
                            <div className={styles.kvRow}>
                                <span className={styles.kvKey}>Portainer stack</span>
                                <span className={`${styles.kvValue} ${styles.mono}`}>{imageStatus.stackName}</span>
                            </div>
                        )}
                    </div>
                )}
                {imageError && (
                    <div className={`${styles.notice} ${styles.error}`} style={{ marginBottom: '0.85rem' }}>
                        {imageError}
                    </div>
                )}
                {imageStatus?.reason && (
                    <div className={`${styles.notice} ${styles.warning}`} style={{ marginBottom: '0.85rem' }}>
                        {imageStatus.reason}
                    </div>
                )}
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                        type="button"
                        className={styles.btn}
                        disabled={busy !== null}
                        onClick={() => void fetchImageStatus(true)}
                    >
                        <FaSyncAlt aria-hidden="true" /> {busy === 'check-image' ? 'Checking…' : 'Check for updates'}
                    </button>
                    <button
                        type="button"
                        className={`${styles.btn} ${styles.primary}`}
                        disabled={busy !== null || (imageStatus !== null && !imageStatus.canUpdate)}
                        onClick={runImageUpdate}
                    >
                        {busy === 'image' ? 'Updating…' : imageStatus?.updateAvailable ? 'Update image now' : 'Update image'}
                    </button>
                </div>
                {imageStatus?.checkedAt && (
                    <p className={styles.muted} style={{ marginTop: '0.65rem' }}>
                        Last checked: {new Date(imageStatus.checkedAt).toLocaleString()}
                    </p>
                )}
            </section>

            <VersionSelectorCard
                uniqueId={info.uniqueId}
                serverType={info.serverType}
                currentVersion={info.configuredVersion ?? info.version}
                resolvedVersion={info.version}
                onChanged={onChanged}
            />

            <ServerTypeSelectorCard
                uniqueId={info.uniqueId}
                currentType={info.serverType}
                onChanged={onChanged}
            />
        </div>
    );
}
