'use client';

import React, { useEffect, useState } from 'react';
import { FaCube, FaExclamationTriangle } from 'react-icons/fa';
import { compareMinecraftVersions, isBelow, isFloatingVersion } from '@/lib/data/itzg/versions';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from '@/app/manager/servers/[slug]/dashboard.module.scss';
import { postJson } from '@/app/manager/servers/[slug]/_components/types';

interface Props {
    uniqueId: string;
    serverType?: string;
    currentVersion?: string;
    resolvedVersion?: string;
    onChanged: () => void;
    compact?: boolean;
}

export default function VersionSelectorCard({ uniqueId, serverType = 'vanilla', currentVersion = 'LATEST', resolvedVersion, onChanged }: Props) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [version, setVersion] = useState(currentVersion || 'LATEST');
    const [prevPropVersion, setPrevPropVersion] = useState(currentVersion);
    const [manualMode, setManualMode] = useState(false);
    const [versions, setVersions] = useState<string[]>([]);
    const [loadedType, setLoadedType] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    if (currentVersion !== prevPropVersion) {
        setPrevPropVersion(currentVersion);
        setVersion(currentVersion || 'LATEST');
    }

    useEffect(() => {
        let cancelled = false;
        const targetType = serverType || 'vanilla';
        void fetch(`/api/server/versions?type=${encodeURIComponent(targetType)}`)
            .then(res => res.json())
            .then(data => {
                if (cancelled) return;
                if (Array.isArray(data.versions)) {
                    setVersions(data.versions as string[]);
                }
            })
            .catch(() => {
                // Users can still switch to manual mode or LATEST
            })
            .finally(() => {
                if (!cancelled) setLoadedType(targetType);
            });
        return () => { cancelled = true; };
    }, [serverType]);

    const loadingList = loadedType !== (serverType || 'vanilla');

    const trimmed = version.trim();
    const isUnchanged = !trimmed || trimmed.toLowerCase() === (currentVersion || '').trim().toLowerCase();
    const isDowngrade = Boolean(
        trimmed
        && !isFloatingVersion(trimmed)
        && !isFloatingVersion(currentVersion)
        && compareMinecraftVersions(trimmed, currentVersion) < 0
    );
    const below113 = Boolean(trimmed && !isFloatingVersion(trimmed) && isBelow(trimmed, '1.13'));

    // Ensure LATEST & currentVersion always appear cleanly in the dropdown even if outside fetched slice
    const dropdownOptions = React.useMemo(() => {
        const list = ['LATEST'];
        if (trimmed && !list.includes(trimmed) && !versions.includes(trimmed)) list.push(trimmed);
        for (const v of versions) {
            if (!list.includes(v)) list.push(v);
        }
        return list;
    }, [versions, trimmed]);

    const submit = () => {
        if (isUnchanged) return;
        const warningText = isDowngrade
            ? `WARNING: You are downgrading from ${currentVersion} to ${trimmed}. Loading a world on an older Minecraft version is HIGHLY DISCOURAGED and can corrupt chunks, entities, and player inventories!`
            : `The server will switch to Minecraft ${trimmed} and recreate/restart its container. World files are preserved.`;

        showConfirmDialog({
            title: isDowngrade ? `Downgrade to ${trimmed}?` : `Change version to ${trimmed}`,
            message: warningText,
            confirmText: isDowngrade ? 'Downgrade anyway' : 'Change version',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy(true);
                const { ok, body } = await postJson<{ details?: string[]; version?: string }>('/api/server/update', {
                    uniqueId,
                    action: 'version',
                    version: trimmed,
                });
                setBusy(false);
                showNotification({
                    type: ok ? 'success' : 'error',
                    title: ok ? 'Version updated' : 'Version change failed',
                    message: [body.message, ...(body.details ?? [])].filter(Boolean).join('\n'),
                });
                if (ok) onChanged();
            },
        });
    };

    return (
        <section className={styles.card}>
            <div className={styles.cardHeader}>
                <h2><span className={styles.cardIcon}><FaCube aria-hidden="true" /></span> Minecraft version</h2>
                <button
                    type="button"
                    className={`${styles.btn} ${styles.small}`}
                    onClick={() => setManualMode(prev => !prev)}
                >
                    {manualMode ? 'Choose from list' : 'Manual input'}
                </button>
            </div>
            <p className={styles.muted}>
                Switch to <span className={styles.mono}>LATEST</span> or any supported {serverType} version. Proxy routing is updated automatically afterwards.
            </p>

            <label className={styles.field}>
                <span>
                    Version (current: <strong>{currentVersion || 'LATEST'}</strong>
                    {resolvedVersion && currentVersion && resolvedVersion !== currentVersion ? ` · ${resolvedVersion}` : ''})
                </span>
                {manualMode ? (
                    <input
                        className={styles.input}
                        value={version}
                        onChange={event => setVersion(event.target.value)}
                        placeholder="LATEST, SNAPSHOT, or e.g. 1.21.4"
                    />
                ) : (
                    <select
                        className={styles.select}
                        value={trimmed || 'LATEST'}
                        disabled={loadingList && versions.length === 0}
                        onChange={event => setVersion(event.target.value)}
                    >
                        {dropdownOptions.map(v => (
                            <option key={v} value={v}>
                                {v === 'LATEST' ? 'LATEST (always newest release)' : v}
                            </option>
                        ))}
                    </select>
                )}
            </label>

            {isDowngrade && (
                <div className={`${styles.notice} ${styles.error}`} style={{ marginTop: '0.75rem' }}>
                    <FaExclamationTriangle aria-hidden="true" />
                    <span>
                        <strong>Highly discouraged:</strong> Loading a world on a previous version ({trimmed} &lt; {currentVersion}) can corrupt chunks, entities, and player data. Back up your server first.
                    </span>
                </div>
            )}

            {below113 && !isDowngrade && (
                <div className={`${styles.notice} ${styles.warning}`} style={{ marginTop: '0.75rem' }}>
                    <FaExclamationTriangle aria-hidden="true" />
                    <span>Servers older than 1.13 cannot stay behind a Velocity modern forwarding proxy.</span>
                </div>
            )}

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.85rem' }}>
                <button
                    type="button"
                    className={`${styles.btn} ${isDowngrade ? styles.danger : styles.primary}`}
                    disabled={busy || isUnchanged}
                    onClick={submit}
                >
                    {busy ? 'Updating…' : isDowngrade ? `Downgrade to ${trimmed}` : `Change to ${trimmed || 'LATEST'}`}
                </button>
                {trimmed.toUpperCase() !== 'LATEST' && (
                    <button
                        type="button"
                        className={styles.btn}
                        disabled={busy}
                        onClick={() => setVersion('LATEST')}
                    >
                        Select LATEST
                    </button>
                )}
            </div>
        </section>
    );
}
