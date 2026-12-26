'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    FaBan,
    FaCheck,
    FaCommentDots,
    FaCopy,
    FaCrown,
    FaEye,
    FaEyeSlash,
    FaGamepad,
    FaLocationArrow,
    FaSearch,
    FaServer,
    FaShieldAlt,
    FaSignOutAlt,
    FaSyncAlt,
    FaTrashAlt,
    FaUserCheck,
    FaUsers,
    FaUserShield,
} from 'react-icons/fa';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from '../dashboard.module.scss';
import { postJson, type ServerInfo } from './types';

interface ManagedPlayer {
    name: string;
    uuid?: string;
    online: boolean;
    op: boolean;
    opLevel?: number;
    whitelisted: boolean;
    banned: boolean;
    banReason?: string;
    bannedBy?: string;
    bannedExpires?: string;
    lastSeen?: string;
    lastServerLogin?: string;
    lastMinecraftLogin?: string;
    currentServer?: string;
    bedrock?: boolean;
}

interface PlayerServerProperties {
    whiteList: boolean;
    enforceWhitelist: boolean;
    opPermissionLevel: number;
    functionPermissionLevel: number;
    maxPlayers: number;
    allowFlight: boolean;
    spawnProtection: number;
    enforceSecureProfile: boolean;
    hideOnlinePlayers: boolean;
    broadcastConsoleToOps: boolean;
    broadcastRconToOps: boolean;
}

type PlayerActionType =
    | 'kick'
    | 'ban'
    | 'unban'
    | 'message'
    | 'op'
    | 'deop'
    | 'whitelist-add'
    | 'whitelist-remove'
    | 'gamemode'
    | 'teleport'
    | 'send';

type FilterMode = 'all' | 'online' | 'offline' | 'banned';

type PromptKind = 'message' | 'kick' | 'ban' | 'gamemode' | 'teleport' | 'send';

interface ActivePrompt {
    player: string;
    kind: PromptKind;
    serverName?: string;
}

function colorForName(name: string): string {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
        hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
    }
    const palette = ['#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4', '#10b981'];
    return palette[Math.abs(hash) % palette.length];
}

function PlayerAvatar({ name, uuid }: { name: string; uuid?: string }) {
    const id = encodeURIComponent(uuid || name);
    const sources = useMemo(() => [
        `https://mc-heads.net/avatar/${id}/48`,
        `https://minotar.net/helm/${id}/48`,
    ], [id]);
    const [sourceIndex, setSourceIndex] = useState(0);

    if (sourceIndex >= sources.length || !/^[.*A-Za-z0-9_-]{1,36}$/.test(name)) {
        return (
            <span
                className={styles.playerAvatarFallback}
                style={{ backgroundColor: colorForName(name) }}
                aria-hidden="true"
            >
                {name.replace(/^\./, '').slice(0, 1).toUpperCase() || '?'}
            </span>
        );
    }

    return (
        <img
            className={styles.playerAvatar}
            src={sources[sourceIndex]}
            alt=""
            width={34}
            height={34}
            referrerPolicy="no-referrer"
            onError={() => setSourceIndex(prev => prev + 1)}
        />
    );
}

function formatLastSeen(value?: string): string {
    if (!value) return 'Unknown';
    if (/^\d{2}:\d{2}:\d{2}$/.test(value)) return `Today at ${value}`;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

/** Player directory & administrative controls for both regular servers and proxies. */
export default function PlayersTab({ info, running, onChanged, initialFilter = 'all', activeFilter: controlledFilter, onFilterChange }: {
    info: ServerInfo;
    running: boolean;
    onChanged: () => void;
    initialFilter?: FilterMode;
    activeFilter?: FilterMode;
    onFilterChange?: (filter: FilterMode) => void;
}) {
    const { showNotification, showConfirmDialog } = useNotifications();
    const [players, setPlayers] = useState<ManagedPlayer[]>([]);
    const [onlineCount, setOnlineCount] = useState(0);
    const [maxPlayers, setMaxPlayers] = useState<number | null>(null);
    const [proxyServers, setProxyServers] = useState<string[]>([]);
    const [actionTargetsRunning, setActionTargetsRunning] = useState(0);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const [uncontrolledFilter, setUncontrolledFilter] = useState<FilterMode>(initialFilter);
    const filter = controlledFilter ?? uncontrolledFilter;

    const selectFilter = (next: FilterMode) => {
        if (controlledFilter === undefined) setUncontrolledFilter(next);
        onFilterChange?.(next);
    };
    const [query, setQuery] = useState('');
    const [showAllUuids, setShowAllUuids] = useState(false);
    const [revealedUuids, setRevealedUuids] = useState<Record<string, boolean>>({});
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    const [activePrompt, setActivePrompt] = useState<ActivePrompt | null>(null);
    const [promptText, setPromptText] = useState('');
    const [promptGamemode, setPromptGamemode] = useState<'survival' | 'creative' | 'adventure' | 'spectator'>('survival');
    const [promptServer, setPromptServer] = useState('');

    const [manualUsername, setManualUsername] = useState('');
    const [manualAction, setManualAction] = useState<'ban' | 'unban' | 'op' | 'deop' | 'whitelist-add' | 'whitelist-remove'>('ban');
    const [playerProps, setPlayerProps] = useState<PlayerServerProperties | null>(null);
    const [savingProps, setSavingProps] = useState(false);

    const loadPlayers = useCallback(async () => {
        try {
            const res = await fetch(`/api/server/players?uniqueId=${encodeURIComponent(info.uniqueId)}&details=1`);
            const body = await res.json().catch(() => ({}));
            if (!res.ok) {
                setError(body.message ?? 'Could not load players.');
            } else {
                setPlayers((body.players ?? []) as ManagedPlayer[]);
                setOnlineCount(Number(body.online ?? 0));
                setMaxPlayers(typeof body.max === 'number' ? body.max : null);
                setProxyServers(Array.isArray(body.proxyServers) ? (body.proxyServers as string[]) : []);
                setActionTargetsRunning(Number(body.actionTargetsRunning ?? (running ? 1 : 0)));
                if (body.playerProperties) {
                    setPlayerProps(prev => prev ?? (body.playerProperties as PlayerServerProperties));
                }
                setError(null);
            }
        } catch {
            setError('Could not load players.');
        } finally {
            setLoading(false);
        }
    }, [info.uniqueId, running]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- loads player directory on mount and polls periodically
        void loadPlayers();
        const timer = setInterval(() => void loadPlayers(), 12_000);
        return () => clearInterval(timer);
    }, [loadPlayers]);

    const runAction = async (payload: {
        action: PlayerActionType;
        player: string;
        reason?: string;
        message?: string;
        gamemode?: 'survival' | 'creative' | 'adventure' | 'spectator';
        target?: string;
        serverName?: string;
    }) => {
        setBusy(true);
        const { ok, body } = await postJson<{ success?: boolean; command?: string }>('/api/server/players', {
            uniqueId: info.uniqueId,
            ...payload,
        });
        setBusy(false);

        if (!ok) {
            showNotification({
                type: 'error',
                title: 'Action failed',
                message: body.message ?? 'Could not execute player action.',
            });
            return false;
        }

        showNotification({
            type: 'success',
            title: 'Done',
            message: body.message ?? `Executed ${payload.action} on ${payload.player}.`,
        });
        setActivePrompt(null);
        setPromptText('');
        onChanged();
        setTimeout(() => void loadPlayers(), 700);
        return true;
    };

    const confirmQuickAction = (action: PlayerActionType, player: ManagedPlayer) => {
        if (action === 'unban' || action === 'op' || action === 'deop' || action === 'whitelist-add' || action === 'whitelist-remove') {
            const labels: Record<string, string> = {
                unban: `Unban ${player.name}?`,
                op: `Make ${player.name} an operator?`,
                deop: `Remove operator permissions from ${player.name}?`,
                'whitelist-add': `Add ${player.name} to the whitelist?`,
                'whitelist-remove': `Remove ${player.name} from the whitelist?`,
            };
            showConfirmDialog({
                title: labels[action],
                message: info.kind === 'proxy'
                    ? 'This command will be run on the running backend server(s) linked to this proxy.'
                    : `Runs on ${info.name}.`,
                confirmText: 'Confirm',
                cancelText: 'Cancel',
                variant: 'default',
                onConfirm: async () => {
                    await runAction({ action, player: player.name, serverName: player.currentServer });
                },
            });
            return;
        }

        setActivePrompt({ player: player.name, kind: action as PromptKind, serverName: player.currentServer });
        setPromptText('');
        setPromptGamemode('survival');
        setPromptServer(proxyServers.find(s => s !== player.currentServer) ?? proxyServers[0] ?? '');
    };

    const submitPrompt = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!activePrompt) return;
        const { player, kind, serverName } = activePrompt;
        if (kind === 'message') {
            await runAction({ action: 'message', player, message: promptText, serverName });
        } else if (kind === 'kick') {
            await runAction({ action: 'kick', player, reason: promptText || undefined, serverName });
        } else if (kind === 'ban') {
            await runAction({ action: 'ban', player, reason: promptText || undefined });
        } else if (kind === 'gamemode') {
            await runAction({ action: 'gamemode', player, gamemode: promptGamemode, serverName });
        } else if (kind === 'teleport') {
            await runAction({ action: 'teleport', player, target: promptText, serverName });
        } else if (kind === 'send') {
            await runAction({ action: 'send', player, serverName: promptServer });
        }
    };

    const copyUuid = async (key: string, uuid: string) => {
        try {
            await navigator.clipboard.writeText(uuid);
            setCopiedKey(key);
            setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1500);
        } catch {
            // Clipboard unavailable
        }
    };

    const confirmPurgePlayer = (player: ManagedPlayer) => {
        showConfirmDialog({
            title: `Delete server data for ${player.name}?`,
            message: `This removes ${player.name}'s stored server records (${info.kind === 'proxy' ? 'across linked backend servers' : `on ${info.name}`}): inventory, ender chest, spawn/location, stats, advancements, plugin playerdata, plus usercache, ops, whitelist, and ban entries. It does NOT delete their Minecraft account.`,
            confirmText: 'Delete server data',
            cancelText: 'Cancel',
            variant: 'danger',
            onConfirm: async () => {
                setBusy(true);
                try {
                    const res = await fetch('/api/server/players', {
                        method: 'DELETE',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            uniqueId: info.uniqueId,
                            player: player.name,
                            uuid: player.uuid,
                        }),
                    });
                    const body = await res.json().catch(() => ({}));
                    showNotification({
                        type: res.ok ? 'success' : 'error',
                        title: res.ok ? 'Player data deleted' : 'Delete failed',
                        message: [body.message, ...(Array.isArray(body.details) ? body.details : [])].filter(Boolean).join('\n'),
                    });
                    if (res.ok) {
                        onChanged();
                        void loadPlayers();
                    }
                } finally {
                    setBusy(false);
                }
            },
        });
    };

    const savePlayerProperties = async () => {
        if (!playerProps) return;
        setSavingProps(true);
        try {
            const res = await fetch('/api/server/players', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uniqueId: info.uniqueId, properties: playerProps }),
            });
            const body = await res.json().catch(() => ({}));
            if (res.ok && body.properties) {
                setPlayerProps(body.properties as PlayerServerProperties);
            }
            showNotification({
                type: res.ok ? 'success' : 'error',
                title: res.ok ? 'Player settings saved' : 'Save failed',
                message: body.message ?? (res.ok ? 'Updated server.properties.' : 'Could not update server.properties.'),
            });
            if (res.ok) onChanged();
        } finally {
            setSavingProps(false);
        }
    };

    const bannedCount = players.filter(p => p.banned).length;
    const opCount = players.filter(p => p.op).length;

    const filteredPlayers = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return players.filter(player => {
            if (filter === 'online' && !player.online) return false;
            if (filter === 'offline' && player.online) return false;
            if (filter === 'banned' && !player.banned) return false;
            if (!needle) return true;
            return player.name.toLowerCase().includes(needle) || (player.uuid?.toLowerCase().includes(needle) ?? false);
        });
    }, [players, filter, query]);

    const actionsDisabled = info.kind === 'proxy' ? actionTargetsRunning === 0 && !running : !running;
    const moderationDisabled = info.kind === 'proxy' ? actionTargetsRunning === 0 : !running;

    return (
        <div className={styles.playersWrap}>
            <div className={styles.card}>
                <div className={styles.cardHeader}>
                    <div>
                        <h2><span className={styles.cardIcon}><FaUsers aria-hidden="true" /></span> Player management</h2>
                        <p className={styles.playersLead}>
                            {info.kind === 'proxy'
                                ? 'Displays everyone currently connected to this proxy and historical players across the proxy network. Moderation actions apply to linked running backend servers; Send transfers directly via the proxy.'
                                : 'Displays everyone currently online and every player recorded in server logs, usercache, whitelist, ops, bans, and playerdata.'}
                        </p>
                    </div>
                    <div className={styles.playersHeaderActions}>
                        <button
                            type="button"
                            className={`${styles.btn} ${styles.small}`}
                            onClick={() => setShowAllUuids(prev => !prev)}
                        >
                            {showAllUuids ? <FaEyeSlash aria-hidden="true" /> : <FaEye aria-hidden="true" />}
                            {showAllUuids ? 'Hide UUIDs' : 'Show all UUIDs'}
                        </button>
                        <button
                            type="button"
                            className={`${styles.btn} ${styles.small}`}
                            onClick={() => void loadPlayers()}
                            disabled={loading || busy}
                        >
                            <FaSyncAlt aria-hidden="true" /> Refresh
                        </button>
                    </div>
                </div>

                <div className={styles.playersSummary}>
                    <span className={styles.metaPill}>
                        Online: <strong>{onlineCount}{maxPlayers !== null ? `/${maxPlayers}` : ''}</strong>
                    </span>
                    <span className={styles.metaPill}>
                        Total ever joined: <strong>{players.length}</strong>
                    </span>
                    <span className={styles.metaPill}>
                        Operators: <strong>{opCount}</strong>
                    </span>
                    <span className={styles.metaPill}>
                        Banned: <strong>{bannedCount}</strong>
                    </span>
                </div>

                {actionsDisabled && (
                    <div className={`${styles.notice} ${styles.info}`} style={{ marginBottom: '0.85rem' }}>
                        {info.kind === 'proxy'
                            ? 'Neither the proxy nor any linked backend server is running. Historical players can still be browsed, but commands require a running server.'
                            : 'This server is currently offline. Historical players are shown below; start the server to run player actions.'}
                    </div>
                )}

                <div className={styles.playersToolbar}>
                    <div className={styles.playerSearchBox}>
                        <FaSearch aria-hidden="true" />
                        <input
                            className={styles.input}
                            value={query}
                            onChange={event => setQuery(event.target.value)}
                            placeholder="Filter by username or UUID..."
                            aria-label="Filter players"
                        />
                    </div>
                    <div className={styles.playerFilterGroup}>
                        {([
                            ['all', `All (${players.length})`],
                            ['online', `Online (${onlineCount})`],
                            ['offline', `Offline (${Math.max(0, players.length - onlineCount)})`],
                            ['banned', `Banned (${bannedCount})`],
                        ] as Array<[FilterMode, string]>).map(([mode, label]) => (
                            <button
                                key={mode}
                                type="button"
                                className={`${styles.tab} ${filter === mode ? styles.active : ''}`}
                                onClick={() => selectFilter(mode)}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                </div>

                <form
                    className={styles.playerManualForm}
                    onSubmit={event => {
                        event.preventDefault();
                        if (!manualUsername.trim()) return;
                        void runAction({ action: manualAction, player: manualUsername.trim() });
                    }}
                >
                    <input
                        className={styles.input}
                        value={manualUsername}
                        onChange={event => setManualUsername(event.target.value)}
                        placeholder="Quick admin action by username..."
                        aria-label="Username for quick action"
                        disabled={moderationDisabled || busy}
                    />
                    <select
                        className={styles.select}
                        value={manualAction}
                        onChange={event => setManualAction(event.target.value as typeof manualAction)}
                        disabled={moderationDisabled || busy}
                        aria-label="Quick admin action type"
                    >
                        <option value="ban">Ban</option>
                        <option value="unban">Unban</option>
                        <option value="op">Make OP</option>
                        <option value="deop">Remove OP</option>
                        <option value="whitelist-add">Whitelist add</option>
                        <option value="whitelist-remove">Whitelist remove</option>
                    </select>
                    <button
                        type="submit"
                        className={`${styles.btn} ${styles.small} ${styles.primary}`}
                        disabled={moderationDisabled || busy || !manualUsername.trim()}
                    >
                        Run
                    </button>
                </form>

                {error && <div className={`${styles.notice} ${styles.error}`}>{error}</div>}
                {loading && players.length === 0 ? (
                    <div className={styles.loading}>Loading players…</div>
                ) : filteredPlayers.length === 0 ? (
                    <div className={styles.empty}>
                        {players.length === 0
                            ? 'No players have been recorded on this server yet.'
                            : 'No players match your filter.'}
                    </div>
                ) : (
                    <div className={styles.playerList}>
                        {filteredPlayers.map(player => {
                            const key = (player.uuid || player.name).toLowerCase();
                            const uuidVisible = showAllUuids || Boolean(revealedUuids[key]);
                            const promptingThis = activePrompt?.player.toLowerCase() === player.name.toLowerCase();
                            const otherOnline = players.filter(p => p.online && p.name !== player.name).map(p => p.name);

                            return (
                                <div className={styles.playerCard} key={key}>
                                    <div className={styles.playerRow}>
                                        <div className={styles.playerIdentity}>
                                            <PlayerAvatar name={player.name} uuid={player.uuid} />
                                            <div className={styles.playerInfo}>
                                                <div className={styles.playerNameLine}>
                                                    <strong>{player.name}</strong>
                                                    <span className={`${styles.badge} ${player.online ? styles.ok : ''}`}>
                                                        <span className={styles.statusDot} aria-hidden="true" />
                                                        {player.online ? 'Online' : 'Offline'}
                                                    </span>
                                                    {player.currentServer && (
                                                        <span className={`${styles.badge} ${styles.info}`}>
                                                            <FaServer aria-hidden="true" /> {player.currentServer}
                                                        </span>
                                                    )}
                                                    {player.op && (
                                                        <span className={`${styles.badge} ${styles.warn}`}>
                                                            <FaCrown aria-hidden="true" /> OP
                                                        </span>
                                                    )}
                                                    {player.whitelisted && (
                                                        <span className={`${styles.badge} ${styles.info}`}>Whitelisted</span>
                                                    )}
                                                    {player.banned && (
                                                        <span className={`${styles.badge} ${styles.bad}`}>
                                                            <FaBan aria-hidden="true" /> Banned
                                                        </span>
                                                    )}
                                                    {player.bedrock && (
                                                        <span className={styles.badge}>Bedrock</span>
                                                    )}
                                                </div>
                                                <div className={styles.playerMetaLine}>
                                                    <span>
                                                        Last on server: <strong>{player.online ? 'Online now' : formatLastSeen(player.lastServerLogin)}</strong>
                                                    </span>
                                                    <span>
                                                        · Last on Minecraft: <strong>{formatLastSeen(player.lastMinecraftLogin)}</strong>
                                                    </span>
                                                    {player.banReason && (
                                                        <span> · Ban reason: {player.banReason}</span>
                                                    )}
                                                    <button
                                                        type="button"
                                                        className={styles.uuidToggleBtn}
                                                        onClick={() => setRevealedUuids(prev => ({ ...prev, [key]: !prev[key] }))}
                                                    >
                                                        {uuidVisible ? <FaEyeSlash aria-hidden="true" /> : <FaEye aria-hidden="true" />}
                                                        {uuidVisible ? 'Hide UUID' : 'Show UUID'}
                                                    </button>
                                                    {uuidVisible && (
                                                        <span className={styles.uuidReveal}>
                                                            <code className={styles.mono}>{player.uuid ?? 'Unavailable'}</code>
                                                            {player.uuid && (
                                                                <button
                                                                    type="button"
                                                                    className={styles.uuidCopyBtn}
                                                                    onClick={() => void copyUuid(key, player.uuid as string)}
                                                                    title="Copy UUID"
                                                                    aria-label={`Copy UUID for ${player.name}`}
                                                                >
                                                                    {copiedKey === key ? <FaCheck aria-hidden="true" /> : <FaCopy aria-hidden="true" />}
                                                                </button>
                                                            )}
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>

                                        <div className={styles.playerActions}>
                                            {player.online && (
                                                <button
                                                    type="button"
                                                    className={`${styles.btn} ${styles.small}`}
                                                    disabled={moderationDisabled || busy}
                                                    onClick={() => confirmQuickAction('message', player)}
                                                >
                                                    <FaCommentDots aria-hidden="true" /> Message
                                                </button>
                                            )}
                                            {player.online && (
                                                <button
                                                    type="button"
                                                    className={`${styles.btn} ${styles.small}`}
                                                    disabled={moderationDisabled || busy}
                                                    onClick={() => confirmQuickAction('kick', player)}
                                                >
                                                    <FaSignOutAlt aria-hidden="true" /> Kick
                                                </button>
                                            )}
                                            {info.kind === 'proxy' && player.online && proxyServers.length > 0 && (
                                                <button
                                                    type="button"
                                                    className={`${styles.btn} ${styles.small}`}
                                                    disabled={!running || busy}
                                                    onClick={() => confirmQuickAction('send', player)}
                                                >
                                                    <FaServer aria-hidden="true" /> Send
                                                </button>
                                            )}
                                            {player.banned ? (
                                                <button
                                                    type="button"
                                                    className={`${styles.btn} ${styles.small} ${styles.success}`}
                                                    disabled={moderationDisabled || busy}
                                                    onClick={() => confirmQuickAction('unban', player)}
                                                >
                                                    <FaUserCheck aria-hidden="true" /> Unban
                                                </button>
                                            ) : (
                                                <button
                                                    type="button"
                                                    className={`${styles.btn} ${styles.small} ${styles.danger}`}
                                                    disabled={moderationDisabled || busy}
                                                    onClick={() => confirmQuickAction('ban', player)}
                                                >
                                                    <FaBan aria-hidden="true" /> Ban
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                className={`${styles.btn} ${styles.small}`}
                                                disabled={moderationDisabled || busy}
                                                onClick={() => confirmQuickAction(player.op ? 'deop' : 'op', player)}
                                                title={player.op ? 'Revoke OP' : 'Grant OP'}
                                            >
                                                <FaUserShield aria-hidden="true" /> {player.op ? 'Deop' : 'OP'}
                                            </button>
                                            <button
                                                type="button"
                                                className={`${styles.btn} ${styles.small}`}
                                                disabled={moderationDisabled || busy}
                                                onClick={() => confirmQuickAction(player.whitelisted ? 'whitelist-remove' : 'whitelist-add', player)}
                                            >
                                                {player.whitelisted ? 'Unwhitelist' : 'Whitelist'}
                                            </button>
                                            {player.online && (
                                                <>
                                                    <button
                                                        type="button"
                                                        className={`${styles.btn} ${styles.small}`}
                                                        disabled={moderationDisabled || busy}
                                                        onClick={() => confirmQuickAction('gamemode', player)}
                                                    >
                                                        <FaGamepad aria-hidden="true" /> Gamemode
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className={`${styles.btn} ${styles.small}`}
                                                        disabled={moderationDisabled || busy}
                                                        onClick={() => confirmQuickAction('teleport', player)}
                                                    >
                                                        <FaLocationArrow aria-hidden="true" /> Teleport
                                                    </button>
                                                </>
                                            )}
                                            <button
                                                type="button"
                                                className={`${styles.btn} ${styles.small} ${styles.danger}`}
                                                disabled={busy}
                                                onClick={() => confirmPurgePlayer(player)}
                                                title="Delete this player's inventory, stats, spawn, plugin data, and list entries from this server"
                                            >
                                                <FaTrashAlt aria-hidden="true" /> Delete data
                                            </button>
                                        </div>
                                    </div>

                                    {promptingThis && activePrompt && (
                                        <form className={styles.playerActionForm} onSubmit={submitPrompt}>
                                            {(activePrompt.kind === 'message' || activePrompt.kind === 'kick' || activePrompt.kind === 'ban') && (
                                                <input
                                                    className={styles.input}
                                                    value={promptText}
                                                    autoFocus
                                                    onChange={event => setPromptText(event.target.value)}
                                                    placeholder={
                                                        activePrompt.kind === 'message'
                                                            ? `Message to ${player.name}...`
                                                            : activePrompt.kind === 'kick'
                                                                ? 'Kick reason (optional)...'
                                                                : 'Ban reason (optional)...'
                                                    }
                                                />
                                            )}
                                            {activePrompt.kind === 'gamemode' && (
                                                <select
                                                    className={styles.select}
                                                    value={promptGamemode}
                                                    onChange={event => setPromptGamemode(event.target.value as typeof promptGamemode)}
                                                >
                                                    <option value="survival">Survival</option>
                                                    <option value="creative">Creative</option>
                                                    <option value="adventure">Adventure</option>
                                                    <option value="spectator">Spectator</option>
                                                </select>
                                            )}
                                            {activePrompt.kind === 'teleport' && (
                                                <div className={styles.playerTeleportInputs}>
                                                    <input
                                                        className={styles.input}
                                                        value={promptText}
                                                        autoFocus
                                                        onChange={event => setPromptText(event.target.value)}
                                                        placeholder="Target player or coordinates (e.g. 0 80 0)..."
                                                    />
                                                    {otherOnline.length > 0 && (
                                                        <select
                                                            className={styles.select}
                                                            value=""
                                                            onChange={event => event.target.value && setPromptText(event.target.value)}
                                                            aria-label="Pick online player destination"
                                                        >
                                                            <option value="">Pick online player…</option>
                                                            {otherOnline.map(name => <option key={name} value={name}>{name}</option>)}
                                                        </select>
                                                    )}
                                                </div>
                                            )}
                                            {activePrompt.kind === 'send' && (
                                                <select
                                                    className={styles.select}
                                                    value={promptServer}
                                                    onChange={event => setPromptServer(event.target.value)}
                                                >
                                                    {proxyServers.map(srv => (
                                                        <option key={srv} value={srv}>{srv}</option>
                                                    ))}
                                                </select>
                                            )}
                                            <button
                                                type="submit"
                                                className={`${styles.btn} ${styles.small} ${activePrompt.kind === 'ban' ? styles.danger : styles.primary}`}
                                                disabled={busy || (activePrompt.kind === 'message' && !promptText.trim()) || (activePrompt.kind === 'teleport' && !promptText.trim()) || (activePrompt.kind === 'send' && !promptServer)}
                                            >
                                                {busy ? 'Running…' : activePrompt.kind === 'ban' ? 'Confirm ban' : activePrompt.kind === 'kick' ? 'Confirm kick' : 'Apply'}
                                            </button>
                                            <button
                                                type="button"
                                                className={`${styles.btn} ${styles.small}`}
                                                onClick={() => setActivePrompt(null)}
                                            >
                                                Cancel
                                            </button>
                                        </form>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {info.kind !== 'proxy' && playerProps && (
                <div className={styles.card}>
                    <div className={styles.cardHeader}>
                        <div>
                            <h2><span className={styles.cardIcon}><FaShieldAlt aria-hidden="true" /></span> Player, OP &amp; Whitelist Settings</h2>
                            <p className={styles.playersLead}>
                                Edit player access rules stored in <span className={styles.mono}>server.properties</span>. Whitelist changes toggle live when the server is running; other properties apply on restart.
                            </p>
                        </div>
                        <button
                            type="button"
                            className={`${styles.btn} ${styles.primary}`}
                            disabled={savingProps || busy}
                            onClick={() => void savePlayerProperties()}
                        >
                            {savingProps ? 'Saving…' : 'Save settings'}
                        </button>
                    </div>

                    <div className={styles.playerSettingsGrid}>
                        <label className={styles.playerToggleCard}>
                            <span>
                                <strong>Enable whitelist</strong>
                                <small>Only allow players listed in whitelist.json (<span className={styles.mono}>white-list</span>)</small>
                            </span>
                            <input
                                type="checkbox"
                                checked={playerProps.whiteList}
                                onChange={e => setPlayerProps(p => p ? { ...p, whiteList: e.target.checked } : p)}
                            />
                        </label>
                        <label className={styles.playerToggleCard}>
                            <span>
                                <strong>Enforce whitelist</strong>
                                <small>Kick non-whitelisted players immediately when reloaded (<span className={styles.mono}>enforce-whitelist</span>)</small>
                            </span>
                            <input
                                type="checkbox"
                                checked={playerProps.enforceWhitelist}
                                onChange={e => setPlayerProps(p => p ? { ...p, enforceWhitelist: e.target.checked } : p)}
                            />
                        </label>
                        <label className={styles.playerToggleCard}>
                            <span>
                                <strong>Allow flight</strong>
                                <small>Prevent Survival flight kick triggers (<span className={styles.mono}>allow-flight</span>)</small>
                            </span>
                            <input
                                type="checkbox"
                                checked={playerProps.allowFlight}
                                onChange={e => setPlayerProps(p => p ? { ...p, allowFlight: e.target.checked } : p)}
                            />
                        </label>
                        <label className={styles.playerToggleCard}>
                            <span>
                                <strong>Enforce secure profile</strong>
                                <small>Require Mojang-signed chat keys (<span className={styles.mono}>enforce-secure-profile</span>)</small>
                            </span>
                            <input
                                type="checkbox"
                                checked={playerProps.enforceSecureProfile}
                                onChange={e => setPlayerProps(p => p ? { ...p, enforceSecureProfile: e.target.checked } : p)}
                            />
                        </label>
                        <label className={styles.playerToggleCard}>
                            <span>
                                <strong>Hide online players</strong>
                                <small>Hide the player hover list in server pings (<span className={styles.mono}>hide-online-players</span>)</small>
                            </span>
                            <input
                                type="checkbox"
                                checked={playerProps.hideOnlinePlayers}
                                onChange={e => setPlayerProps(p => p ? { ...p, hideOnlinePlayers: e.target.checked } : p)}
                            />
                        </label>
                        <label className={styles.playerToggleCard}>
                            <span>
                                <strong>Broadcast console to OPs</strong>
                                <small>Show console commands to online operators (<span className={styles.mono}>broadcast-console-to-ops</span>)</small>
                            </span>
                            <input
                                type="checkbox"
                                checked={playerProps.broadcastConsoleToOps}
                                onChange={e => setPlayerProps(p => p ? { ...p, broadcastConsoleToOps: e.target.checked } : p)}
                            />
                        </label>
                        <label className={styles.playerToggleCard}>
                            <span>
                                <strong>Broadcast RCON to OPs</strong>
                                <small>Notify online operators of RCON commands (<span className={styles.mono}>broadcast-rcon-to-ops</span>)</small>
                            </span>
                            <input
                                type="checkbox"
                                checked={playerProps.broadcastRconToOps}
                                onChange={e => setPlayerProps(p => p ? { ...p, broadcastRconToOps: e.target.checked } : p)}
                            />
                        </label>
                    </div>

                    <div className={styles.playerSettingsGrid}>
                        <label className={styles.field}>
                            OP permission level (op-permission-level)
                            <select
                                className={styles.select}
                                value={playerProps.opPermissionLevel}
                                onChange={e => setPlayerProps(p => p ? { ...p, opPermissionLevel: Number(e.target.value) } : p)}
                            >
                                <option value={1}>1 — Bypass spawn protection</option>
                                <option value={2}>2 — Cheat &amp; command blocks</option>
                                <option value={3}>3 — Moderation (kick, ban, op)</option>
                                <option value={4}>4 — Full admin (stop, save, etc.)</option>
                            </select>
                        </label>
                        <label className={styles.field}>
                            Function permission level (function-permission-level)
                            <select
                                className={styles.select}
                                value={playerProps.functionPermissionLevel}
                                onChange={e => setPlayerProps(p => p ? { ...p, functionPermissionLevel: Number(e.target.value) } : p)}
                            >
                                <option value={1}>1 — Moderator bypass only</option>
                                <option value={2}>2 — Standard datapacks (default)</option>
                                <option value={3}>3 — Multiplayer commands</option>
                                <option value={4}>4 — Server control</option>
                            </select>
                        </label>
                        <label className={styles.field}>
                            Max players (max-players)
                            <input
                                className={styles.input}
                                type="number"
                                min={1}
                                max={10000}
                                value={playerProps.maxPlayers}
                                onChange={e => setPlayerProps(p => p ? { ...p, maxPlayers: Math.max(1, Number(e.target.value) || 1) } : p)}
                            />
                        </label>
                        <label className={styles.field}>
                            Spawn protection radius (spawn-protection)
                            <input
                                className={styles.input}
                                type="number"
                                min={0}
                                max={1000}
                                value={playerProps.spawnProtection}
                                onChange={e => setPlayerProps(p => p ? { ...p, spawnProtection: Math.max(0, Number(e.target.value) || 0) } : p)}
                            />
                        </label>
                    </div>
                </div>
            )}
        </div>
    );
}
