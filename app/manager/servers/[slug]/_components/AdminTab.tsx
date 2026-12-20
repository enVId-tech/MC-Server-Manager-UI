'use client';

import React, { useEffect, useState } from 'react';
import { FaDocker, FaMemory } from 'react-icons/fa';
import VersionSelectorCard from '@/app/_components/VersionSelector/VersionSelectorCard';
import ServerTypeSelectorCard from '@/app/_components/ServerTypeSelector/ServerTypeSelectorCard';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from '../dashboard.module.scss';
import { postJson, type ServerInfo } from './types';

/** Image and version updates, for administrators only */
export default function AdminTab({ info, onChanged }: { info: ServerInfo; onChanged: () => void }) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [busy, setBusy] = useState<string | null>(null);
    const [memory, setMemory] = useState('');
    const [memoryInfo, setMemoryInfo] = useState<{ mb: number | null; mode: string } | null>(null);

    useEffect(() => {
        void (async () => {
            const response = await fetch(`/api/server/settings?server=${encodeURIComponent(info.uniqueId)}`);
            const data = await response.json().catch(() => null);
            if (data?.memory) { setMemoryInfo(data.memory); setMemory(data.memory.mb ? String(data.memory.mb) : ''); }
        })();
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
                </div>
                <p>Pulls the newest itzg image and recreates the container with the same settings.</p>
                <button className={`${styles.btn} ${styles.primary}`} disabled={info.imported || busy !== null} onClick={runImageUpdate}>{busy === 'image' ? 'Updating…' : 'Update image'}</button>
                {info.imported && <p className={styles.muted} style={{ marginTop: '0.75rem' }}>Imported servers keep the container they came with.</p>}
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
