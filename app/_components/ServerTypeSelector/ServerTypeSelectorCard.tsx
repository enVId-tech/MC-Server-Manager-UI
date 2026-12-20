'use client';

import React, { useState } from 'react';
import { FaExclamationTriangle, FaServer } from 'react-icons/fa';
import { getServerType, SERVER_TYPES } from '@/lib/data/itzg';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from '@/app/manager/servers/[slug]/dashboard.module.scss';
import { postJson } from '@/app/manager/servers/[slug]/_components/types';

interface Props {
    uniqueId: string;
    currentType?: string;
    onChanged: () => void;
}

function capabilityLabel(supportsPlugins: boolean, supportsMods: boolean): string {
    if (supportsPlugins && supportsMods) return 'Hybrid';
    if (supportsPlugins) return 'Plugins';
    if (supportsMods) return 'Mods';
    return 'Vanilla / Other';
}

export default function ServerTypeSelectorCard({ uniqueId, currentType = 'vanilla', onChanged }: Props) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const normalizedCurrent = getServerType(currentType)?.id ?? currentType.toLowerCase();
    const [selectedType, setSelectedType] = useState(normalizedCurrent);
    const [prevPropType, setPrevPropType] = useState(normalizedCurrent);
    const [busy, setBusy] = useState(false);

    if (normalizedCurrent !== prevPropType) {
        setPrevPropType(normalizedCurrent);
        setSelectedType(normalizedCurrent);
    }

    const currentDef = getServerType(normalizedCurrent);
    const targetDef = getServerType(selectedType);
    const isUnchanged = selectedType.toLowerCase() === normalizedCurrent.toLowerCase();
    const crossFamily = Boolean(currentDef && targetDef && currentDef.family !== targetDef.family);
    const sameTypeExists = SERVER_TYPES.some(t => t.id === normalizedCurrent);

    const submit = () => {
        if (isUnchanged || !targetDef) return;

        const currentName = currentDef?.name ?? currentType;
        const message = [
            `WARNING: Switching from ${currentName} to ${targetDef.name} is HIGHLY DANGEROUS and will likely result in world, chunk, entity, or config corruption if done improperly.`,
            '',
            'Plugins and mods are NOT interchangeable between server types (e.g. Paper/Purpur plugins will not work on Forge/Fabric/NeoForge, and mods will not work on plugin servers).',
            crossFamily
                ? `\nYou are crossing between different server families (${currentDef?.family} → ${targetDef.family}). Remove incompatible plugins/mods and take a full backup before proceeding.`
                : '\nEven forks within the same family can drop type-specific configs or features. Take a full backup first.',
        ].join('\n');

        showConfirmDialog({
            title: `Switch server type to ${targetDef.name}?`,
            message,
            confirmText: `Switch to ${targetDef.name} anyway`,
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy(true);
                const { ok, body } = await postJson<{ details?: string[]; serverType?: string }>('/api/server/update', {
                    uniqueId,
                    action: 'type',
                    serverType: targetDef.id,
                });
                setBusy(false);
                showNotification({
                    type: ok ? 'success' : 'error',
                    title: ok ? 'Server type updated' : 'Server type change failed',
                    message: [body.message, ...(body.details ?? [])].filter(Boolean).join('\n'),
                });
                if (ok) onChanged();
            },
        });
    };

    return (
        <section className={styles.card}>
            <div className={styles.cardHeader}>
                <h2><span className={styles.cardIcon}><FaServer aria-hidden="true" /></span> Server type</h2>
                {currentDef && (
                    <span className={styles.badge}>
                        {capabilityLabel(currentDef.supportsPlugins, currentDef.supportsMods)}
                    </span>
                )}
            </div>
            <p className={styles.muted}>
                Switch server software (for example Purpur to Paper, or Paper to Forge). Changing types is dangerous and plugins/mods are not interchangeable across types.
            </p>

            <label className={styles.field}>
                <span>Server type (current: <strong>{currentDef?.name ?? currentType}</strong>)</span>
                <select
                    className={styles.select}
                    value={selectedType}
                    onChange={event => setSelectedType(event.target.value)}
                    disabled={busy}
                >
                    {!sameTypeExists && currentType && (
                        <option value={normalizedCurrent}>{currentType}</option>
                    )}
                    {SERVER_TYPES.map(type => (
                        <option key={type.id} value={type.id}>
                            {type.name} ({capabilityLabel(type.supportsPlugins, type.supportsMods)})
                        </option>
                    ))}
                </select>
            </label>

            {!isUnchanged && targetDef && (
                <div className={`${styles.notice} ${styles.error}`} style={{ marginTop: '0.75rem' }}>
                    <FaExclamationTriangle aria-hidden="true" style={{ flexShrink: 0, marginTop: '0.15rem' }} />
                    <span>
                        <strong>Highly dangerous:</strong> Switching from <strong>{currentDef?.name ?? currentType}</strong> to <strong>{targetDef.name}</strong> will likely cause world or config corruption if done improperly.
                        {' '}Plugins and mods are <strong>not interchangeable</strong> between server types
                        {crossFamily ? ' (especially between plugin, modded, and vanilla servers)' : ''}. Back up your server and check your plugins/mods first.
                    </span>
                </div>
            )}

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.85rem' }}>
                <button
                    type="button"
                    className={`${styles.btn} ${isUnchanged ? styles.primary : styles.danger}`}
                    disabled={busy || isUnchanged}
                    onClick={submit}
                >
                    {busy ? 'Switching…' : isUnchanged ? 'Current type selected' : `Switch to ${targetDef?.name ?? selectedType}`}
                </button>
            </div>
        </section>
    );
}
