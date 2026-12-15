'use client';

import React, { useState } from 'react';
import {
    FaCheck,
    FaCopy,
    FaExchangeAlt,
    FaExclamationTriangle,
    FaGlobe,
    FaInfoCircle,
    FaLightbulb,
    FaMemory,
    FaMicrochip,
    FaUsers,
} from 'react-icons/fa';
import { useNotifications } from '@/lib/contexts/NotificationContext';
import styles from '../dashboard.module.scss';
import EducationJoin from './EducationJoin';
import { formatMemoryAbbreviated, type NetworkStatus, type ServerInfo, type ServerStats } from './types';

function percent(value: number, max: number): number {
    return max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
}

function meterTone(pct: number): string {
    if (pct >= 90) return styles.meterHigh;
    if (pct >= 70) return styles.meterWarn;
    return styles.meterOk;
}

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
    const { showNotification } = useNotifications();
    const [copied, setCopied] = useState(false);

    return (
        <button
            type="button"
            className={`${styles.btn} ${styles.small}`}
            onClick={() => {
                void navigator.clipboard?.writeText(value).then(
                    () => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1600);
                        showNotification({ type: 'success', title: 'Copied', message: value });
                    },
                    () => showNotification({ type: 'error', title: 'Copy failed', message: 'Copy it by hand.' })
                );
            }}
        >
            {copied ? <FaCheck aria-hidden="true" /> : <FaCopy aria-hidden="true" />} {copied ? 'Copied' : label}
        </button>
    );
}

interface Props {
    info: ServerInfo;
    stats: ServerStats;
    network: NetworkStatus | null;
    onOpenNetwork: () => void;
}

export default function OverviewTab({ info, stats, network, onOpenNetwork }: Props) {
    const [showAllCores, setShowAllCores] = useState(false);
    const memoryLimited = stats.memoryLimited !== false && stats.maxRam > 0;
    const hostTotalRam = stats.systemMemory && stats.systemMemory > 0 ? stats.systemMemory : stats.maxRam;
    const ramDenominator = memoryLimited ? stats.maxRam : hostTotalRam;
    const ramPercent = percent(stats.ramUsage, ramDenominator);
    const playersPercent = percent(stats.playersOnline, stats.maxPlayers);
    const cpuCores = Math.max(1, stats.cpuCores ?? 1);
    const cpuNormalizedPercent = Math.min(100, Math.max(0, Math.round(stats.cpuUsage / cpuCores)));
    const breakdown = stats.cpuBreakdown;
    const activeCores = breakdown ? breakdown.cores.filter(c => c.percent >= 0.5 || c.activeThreads > 0) : [];
    const displayedCores = breakdown
        ? (showAllCores || breakdown.cores.length <= 8
            ? breakdown.cores
            : (activeCores.length > 0 ? activeCores : breakdown.cores.slice(0, 8)))
        : [];
    const first = network?.joinAddresses[0];

    return (
        <>
            <div className={`${styles.grid} ${styles.stats}`}>
                <div className={styles.stat}>
                    <div className={styles.statTop}>
                        <span className={styles.label}>Players</span>
                        <span className={styles.cardIcon}><FaUsers aria-hidden="true" /></span>
                    </div>
                    <span className={styles.value}>{stats.playersOnline} / {stats.maxPlayers}</span>
                    <div className={styles.meter}><span className={styles.meterOk} style={{ width: `${playersPercent}%` }} /></div>
                    <span className={styles.note}>{playersPercent}% capacity</span>
                </div>

                <div className={styles.stat}>
                    <div className={styles.statTop}>
                        <span className={styles.label}>Memory</span>
                        <span className={styles.cardIcon}><FaMemory aria-hidden="true" /></span>
                    </div>
                    <span className={styles.value}>
                        {memoryLimited ? `${ramPercent}%` : formatMemoryAbbreviated(stats.ramUsage)}
                    </span>
                    <div className={styles.meter}><span className={meterTone(ramPercent)} style={{ width: `${ramPercent}%` }} /></div>
                    <span className={styles.note}>
                        {memoryLimited
                            ? `${formatMemoryAbbreviated(stats.ramUsage)} of ${formatMemoryAbbreviated(stats.maxRam)}`
                            : hostTotalRam > 0
                                ? `No limit set · ${ramPercent}% of ${formatMemoryAbbreviated(hostTotalRam)} system RAM`
                                : `${formatMemoryAbbreviated(stats.ramUsage)} used · no limit set`}
                    </span>
                </div>

                <div className={styles.stat}>
                    <div className={styles.statTop}>
                        <span className={styles.label}>CPU</span>
                        <span className={styles.cardIcon}><FaMicrochip aria-hidden="true" /></span>
                    </div>
                    <span className={styles.value}>{stats.cpuUsage}%</span>
                    <div className={styles.meter}><span className={meterTone(cpuNormalizedPercent)} style={{ width: `${cpuNormalizedPercent}%` }} /></div>
                    <span className={styles.note}>
                        {cpuCores > 1
                            ? `${breakdown && breakdown.activeCoreCount > 0 ? `${breakdown.activeCoreCount}/${cpuCores} cores active · ` : ''}${cpuNormalizedPercent}% avg (max ${cpuCores * 100}%)${breakdown?.pinnedCpus ? ` · pinned ${breakdown.pinnedCpus}` : ''}`
                            : 'Container load'}
                    </span>
                </div>

                <div className={styles.stat}>
                    <div className={styles.statTop}>
                        <span className={styles.label}>Traffic</span>
                        <span className={styles.cardIcon}><FaExchangeAlt aria-hidden="true" /></span>
                    </div>
                    <span className={styles.value}>{stats.networkRx} / {stats.networkTx} MB</span>
                    <span className={styles.note}>received / sent</span>
                </div>
            </div>

            {stats.status === 'online' && breakdown && (breakdown.cores.length > 0 || breakdown.threads.length > 0) && (
                <section className={styles.card} style={{ marginTop: '1rem' }}>
                    <div className={styles.cardHeader}>
                        <h2>
                            <span className={styles.cardIcon}><FaMicrochip aria-hidden="true" /></span>
                            CPU cores &amp; threads
                        </h2>
                        <div className={styles.cpuHeaderMeta}>
                            <span className={styles.badge}>
                                {breakdown.activeCoreCount} / {cpuCores} cores active
                                {breakdown.totalThreads > 0 ? ` · ${breakdown.totalThreads} threads` : ''}
                            </span>
                            {breakdown.cpuLimitCores !== undefined && (
                                <span className={styles.badge}>limit {breakdown.cpuLimitCores} vCPU</span>
                            )}
                            {breakdown.pinnedCpus && (
                                <span className={styles.badge}>pinned {breakdown.pinnedCpus}</span>
                            )}
                            {breakdown.cores.length > 8 && (
                                <button
                                    type="button"
                                    className={`${styles.btn} ${styles.small}`}
                                    onClick={() => setShowAllCores(prev => !prev)}
                                >
                                    {showAllCores ? 'Active cores only' : `Show all ${breakdown.cores.length} cores`}
                                </button>
                            )}
                        </div>
                    </div>

                    <div className={styles.cpuBreakdownGrid}>
                        <div>
                            <div className={styles.cpuSubheading}>Logical cores / hardware threads</div>
                            {displayedCores.length > 0 ? (
                                <div className={styles.coreGrid}>
                                    {displayedCores.map(item => (
                                        <div key={item.core} className={styles.coreCell}>
                                            <div className={styles.coreTop}>
                                                <span className={styles.mono}>Core {item.core}</span>
                                                <span className={styles.coreVal}>
                                                    {item.percent.toFixed(item.percent >= 10 ? 0 : 1)}%
                                                    {item.activeThreads > 0 ? ` · ${item.activeThreads}t` : ''}
                                                </span>
                                            </div>
                                            <div className={styles.meter}>
                                                <span className={meterTone(item.percent)} style={{ width: `${Math.min(100, item.percent)}%` }} />
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <p className={styles.muted}>No per-core activity recorded in the last sample.</p>
                            )}
                        </div>

                        <div>
                            <div className={styles.cpuSubheading}>Active server threads</div>
                            {breakdown.threads.length > 0 ? (
                                <div className={styles.threadList}>
                                    {breakdown.threads.slice(0, 10).map(thread => (
                                        <div key={thread.tid} className={styles.threadRow}>
                                            <div className={styles.threadInfo}>
                                                <span className={styles.threadName} title={`${thread.name} (TID ${thread.tid})`}>{thread.name}</span>
                                                <span className={styles.threadMeta}>Core {thread.core}</span>
                                            </div>
                                            <div className={styles.threadMeterWrap}>
                                                <div className={styles.meter}>
                                                    <span className={meterTone(thread.percent)} style={{ width: `${Math.min(100, thread.percent)}%` }} />
                                                </div>
                                                <span className={styles.threadPct}>{thread.percent.toFixed(1)}%</span>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <p className={styles.muted}>Server thread sampler unavailable or idle.</p>
                            )}
                        </div>
                    </div>
                </section>
            )}

            <div className={`${styles.grid} ${styles.cols2}`} style={{ marginTop: '1rem' }}>
                <section className={styles.card}>
                    <div className={styles.cardHeader}>
                        <h2><span className={styles.cardIcon}><FaGlobe aria-hidden="true" /></span> How to join</h2>
                    </div>
                    {first ? (
                        <>
                            {network?.joinAddresses.map(address => (
                                <div key={address.proxyId} style={{ marginBottom: '0.65rem' }}>
                                    <div className={styles.addressRow}>
                                        <div>
                                            <span className={styles.addressLabel}>Java Edition{network.joinAddresses.length > 1 ? ` via ${address.proxyName}` : ''}</span>
                                            <span className={styles.mono}>{address.java}</span>
                                        </div>
                                        <CopyButton value={address.java} />
                                    </div>
                                    {address.bedrock && (
                                        <div className={styles.addressRow}>
                                            <div>
                                                <span className={styles.addressLabel}>Bedrock Edition (address and port)</span>
                                                <span className={styles.mono}>{address.bedrock.host} : {address.bedrock.port}</span>
                                            </div>
                                            <CopyButton value={`${address.bedrock.host}:${address.bedrock.port}`} />
                                        </div>
                                    )}
                                    {address.edugeyser && address === network?.joinAddresses.find(item => item.edugeyser) && (
                                        <EducationJoin uniqueId={info.uniqueId} />
                                    )}
                                </div>
                            ))}
                        </>
                    ) : (
                        <>
                            <p>This server is not behind a proxy, so players have to use its own port.</p>
                            <div className={styles.addressRow}>
                                <div>
                                    <span className={styles.addressLabel}>Direct port</span>
                                    <span className={styles.mono}>{network?.port ?? info.port}</span>
                                </div>
                                <CopyButton value={String(network?.port ?? info.port)} />
                            </div>
                        </>
                    )}
                </section>

                <section className={styles.card}>
                    <div className={styles.cardHeader}>
                        <h2><span className={styles.cardIcon}><FaInfoCircle aria-hidden="true" /></span> Details</h2>
                    </div>
                    <div className={styles.kvList}>
                        <div className={styles.kvRow}>
                            <span className={styles.kvKey}>Type</span>
                            <span className={styles.kvValue}>{info.serverType ?? 'unknown'}</span>
                        </div>
                        {info.version && (
                            <div className={styles.kvRow}>
                                <span className={styles.kvKey}>Version</span>
                                <span className={`${styles.kvValue} ${styles.mono}`}>
                                    {info.version}
                                    {info.configuredVersion && info.configuredVersion !== info.version ? (
                                        <span className={styles.muted}> ({info.configuredVersion})</span>
                                    ) : null}
                                </span>
                            </div>
                        )}
                        {info.isAdmin && (
                            <div className={styles.kvRow}>
                                <span className={styles.kvKey}>Port</span>
                                <span className={`${styles.kvValue} ${styles.mono}`}>{info.port}</span>
                            </div>
                        )}
                        {info.isAdmin && (
                            <div className={styles.kvRow}>
                                <span className={styles.kvKey}>Owner</span>
                                <span className={styles.kvValue}>{info.owner}</span>
                            </div>
                        )}
                        {network && (
                            <div className={styles.kvRow}>
                                <span className={styles.kvKey}>Network</span>
                                <span className={styles.kvValue}>
                                    <span className={`${styles.badge} ${network.connected ? styles.ok : styles.warn}`}>
                                        {network.connected ? (info.isAdmin ? (network.links ?? []).map(link => link.proxyName).join(', ') : 'connected') : 'not connected'}
                                    </span>
                                </span>
                            </div>
                        )}
                    </div>
                </section>
            </div>

            {network && network.warnings.length > 0 && (
                <div className={`${styles.notice} ${styles.warning}`} style={{ marginTop: '1rem' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                        <FaExclamationTriangle aria-hidden="true" /> {network.warnings[0].message}
                    </span>
                    <button className={`${styles.btn} ${styles.small}`} onClick={onOpenNetwork}>Details</button>
                </div>
            )}

            {stats.recommendations.length > 0 && (
                <section className={styles.card} style={{ marginTop: '1rem' }}>
                    <div className={styles.cardHeader}>
                        <h2><span className={styles.cardIcon}><FaLightbulb aria-hidden="true" /></span> Suggestions</h2>
                    </div>
                    <ul className={styles.suggestionsList}>
                        {stats.recommendations.map(text => <li key={text}>{text}</li>)}
                    </ul>
                </section>
            )}
            {stats.error && <div className={`${styles.notice} ${styles.error}`} style={{ marginTop: '1rem' }}>{stats.error}</div>}
        </>
    );
}
