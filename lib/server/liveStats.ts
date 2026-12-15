/**
 * Live numbers of a running server: how many players are on it and what it uses.
 *
 * Players are asked from the server itself (a status ping with `mc-monitor`, which every itzg image has, and does
 * not write anything to the log), then through RCON, and only when both fail are they counted from the log of the
 * current run. Resources come from Docker's stats; the CPU needs two samples, and the memory that Docker counts as
 * "cache" is not memory that the server uses, so it is subtracted the way `docker stats` does.
 */
import portainer from '@/lib/server/portainer';

export interface PlayerCount {
    online: number;
    max: number | null;
    names: string[] | null;
    version?: string;
    /** How it was found */
    source: 'ping' | 'rcon' | 'log' | 'none';
}

export interface CpuCoreUsage {
    core: number;
    percent: number;
    activeThreads: number;
}

export interface CpuThreadUsage {
    tid: number;
    name: string;
    core: number;
    percent: number;
}

export interface CpuBreakdown {
    cores: CpuCoreUsage[];
    threads: CpuThreadUsage[];
    totalThreads: number;
    activeCoreCount: number;
    pinnedCpus?: string;
    cpuLimitCores?: number;
    source: 'cgroup' | 'proc' | 'none';
}

export interface UsageNumbers {
    cpuPercent: number;
    cpuCores: number;
    cpuBreakdown?: CpuBreakdown;
    memoryMB: number;
    memoryLimitMB: number;
    memoryLimited: boolean;
    systemMemoryMB: number;
    memoryPercent: number;
    networkRxMB: number;
    networkTxMB: number;
}

interface DockerStats {
    memory_stats?: { usage?: number; limit?: number; stats?: Record<string, number> };
    cpu_stats?: { cpu_usage?: { total_usage?: number; percpu_usage?: number[] }; system_cpu_usage?: number; online_cpus?: number };
    precpu_stats?: { cpu_usage?: { total_usage?: number; percpu_usage?: number[] }; system_cpu_usage?: number };
    networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
}

export interface CpuHostLimits {
    pinnedCpus?: string;
    nanoCpus?: number;
    cpuQuota?: number;
    cpuPeriod?: number;
}

/** The text of an exec without the 8 byte frames of Docker's stream, colour codes and control characters */
export function cleanExecOutput(text: string): string {
    return text
        .replace(/[\u0001\u0002]\u0000{3}[\s\S]{4}/g, '')
        .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
        .replace(/§[0-9a-fk-or]/gi, '')
        .replace(/[\u0000-\u0008\u000b-\u001f]/g, '')
        .trim();
}

/** `mc-monitor status` prints `host:port : version=... online=2 max=20 motd='...'` */
export function parsePing(output: string): { online: number; max: number; version?: string } | null {
    const match = /online=(\d+)\s+max=(\d+)/i.exec(output);
    if (!match) return null;
    const versionMatch = /\bversion=([^\s]+)/i.exec(output);
    return {
        online: Number(match[1]),
        max: Number(match[2]),
        ...(versionMatch ? { version: versionMatch[1] } : {}),
    };
}

/** The answer to `list`: "There are 2 of a max of 20 players online: A, B" (older: "There are 2/20 players online:") */
export function parseList(output: string): { online: number; max: number; names: string[] } | null {
    const match = /There are (\d+)(?: of a max of |\/)(\d+) players online:?\s*(.*)/i.exec(output);
    if (!match) return null;
    const names = match[3].split(/[,\s]+/).map(name => name.trim()).filter(name => /^[.*A-Za-z0-9_]{1,17}$/.test(name));
    return { online: Number(match[1]), max: Number(match[2]), names };
}

/**
 * Players of the current run from a log: joins and leaves since the server last started. A proxy writes
 * "Name (/ip:port) has connected" and "has disconnected" instead.
 */
export function playersFromLog(log: string): string[] {
    const online = new Set<string>();
    for (const raw of log.split('\n')) {
        const line = raw.replace(/\u001b\[[0-9;]*m/g, '');
        if (/Starting minecraft server version|Starting Velocity|Listening on \/|\[Server thread\/INFO\]: Starting Minecraft server on/i.test(line)) online.clear();
        const joined = /(?:\]: |^|\s)([.*A-Za-z0-9_]{1,17}) joined the game/.exec(line) ?? /([.*A-Za-z0-9_]{1,17}) \(\/[^)]*\) has connected/.exec(line);
        if (joined) { online.add(joined[1]); continue; }
        const left = /(?:\]: |^|\s)([.*A-Za-z0-9_]{1,17}) (?:left the game|lost connection:)/.exec(line) ?? /([.*A-Za-z0-9_]{1,17}) \(\/[^)]*\) has disconnected/.exec(line);
        if (left) online.delete(left[1]);
    }
    return [...online];
}

/** The CPU in percent of one core, as `docker stats` shows it (a server on 2 cores can show up to 200) */
export function cpuPercent(current: DockerStats, previous: DockerStats | undefined): number {
    const now = current.cpu_stats;
    const before = previous?.cpu_stats ?? current.precpu_stats;
    // An empty earlier sample (all zero) would make the whole run since boot look like the last second
    if (!before?.system_cpu_usage || !before?.cpu_usage?.total_usage) return 0;
    const used = (now?.cpu_usage?.total_usage ?? 0) - (before?.cpu_usage?.total_usage ?? 0);
    const system = (now?.system_cpu_usage ?? 0) - (before?.system_cpu_usage ?? 0);
    if (!(used > 0) || !(system > 0)) return 0;
    const cores = now?.online_cpus || 1;
    return Math.round((used / system) * cores * 1000) / 10;
}

/** Memory that the processes use: Docker's usage without the file cache (cgroup v1: cache, v2: inactive_file) */
export function memoryUsed(stats: DockerStats): number {
    const usage = stats.memory_stats?.usage ?? 0;
    const detail = stats.memory_stats?.stats ?? {};
    const cache = detail.inactive_file ?? detail.total_inactive_file ?? detail.cache ?? 0;
    return Math.max(0, usage - (cache < usage ? cache : 0));
}

export function usageFromStats(current: DockerStats, previous: DockerStats | undefined, limitBytes: number): UsageNumbers {
    const used = memoryUsed(current);
    const reported = current.memory_stats?.limit ?? 0;
    const memoryLimited = limitBytes > 0;
    // A container without a Docker limit reports host system memory in stats.limit
    const effectiveLimit = memoryLimited ? limitBytes : reported;
    const cores = current.cpu_stats?.online_cpus || 1;
    let rx = 0;
    let tx = 0;
    for (const network of Object.values(current.networks ?? {})) {
        rx += network.rx_bytes ?? 0;
        tx += network.tx_bytes ?? 0;
    }
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
    const systemMemoryMB = mb(reported);
    return {
        cpuPercent: cpuPercent(current, previous),
        cpuCores: cores,
        memoryMB: mb(used),
        memoryLimitMB: memoryLimited ? mb(limitBytes) : systemMemoryMB,
        memoryLimited,
        systemMemoryMB,
        memoryPercent: effectiveLimit > 0 ? Math.min(100, Math.round((used / effectiveLimit) * 1000) / 10) : 0,
        networkRxMB: Math.round((rx / 1024 / 1024) * 100) / 100,
        networkTxMB: Math.round((tx / 1024 / 1024) * 100) / 100,
    };
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Remembers answers for a few seconds so that a dashboard that is open in several tabs does not ask Docker for each */
const cache = new Map<string, { at: number; value: unknown }>();
const pending = new Map<string, Promise<unknown>>();

async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    const running = pending.get(key);
    if (running) return running as Promise<T>;
    const promise = load()
        .then(value => { cache.set(key, { at: Date.now(), value }); return value; })
        .finally(() => { pending.delete(key); });
    pending.set(key, promise);
    return promise;
}

export function forgetLiveStats(containerId: string): void {
    for (const key of [...cache.keys()]) if (key.includes(containerId)) cache.delete(key);
}

async function exec(containerId: string, environmentId: number, command: string): Promise<{ output: string; exitCode: number }> {
    const result = await portainer.executeCommand(containerId, command, environmentId);
    return { output: cleanExecOutput(String(result.output ?? '')), exitCode: result.exitCode };
}

/** Players of a container. `names` is only filled when the way of asking gives them (RCON and the log do). */
export function getPlayers(containerId: string, environmentId: number, options: { wantNames?: boolean } = {}): Promise<PlayerCount> {
    return cached(`players:${containerId}:${options.wantNames ? 'names' : 'count'}`, options.wantNames ? 8000 : 5000, async () => {
        // 1. A status ping. Nothing is written to the log, so asking often does not fill it.
        if (!options.wantNames) {
            try {
                const pingCmd = 'p="${SERVER_PORT:-}"; [ -z "$p" ] && [ -f /data/server.properties ] && p=$(sed -n \'s/^[[:space:]]*server-port[[:space:]]*=[[:space:]]*//p\' /data/server.properties | tr -d \'\\r\' | head -n1); mc-monitor status --host 127.0.0.1 --port "${p:-25565}" 2>&1';
                const ping = await exec(containerId, environmentId, pingCmd);
                const parsed = parsePing(ping.output);
                if (parsed) return { online: parsed.online, max: parsed.max, names: null, ...(parsed.version ? { version: parsed.version } : {}), source: 'ping' } satisfies PlayerCount;
            } catch { /* try the next way */ }
        }
        // 2. RCON. It lists the names, but every call leaves two lines in the log.
        try {
            const list = await exec(containerId, environmentId, 'rcon-cli list 2>&1');
            const parsed = parseList(list.output);
            if (parsed) return { online: parsed.online, max: parsed.max, names: parsed.names, source: 'rcon' } satisfies PlayerCount;
        } catch { /* try the next way */ }
        // 3. The log of the current run
        try {
            const log = await portainer.getContainerLogs(containerId, environmentId, 3000);
            const names = playersFromLog(String(log));
            return { online: names.length, max: null, names, source: 'log' } satisfies PlayerCount;
        } catch {
            return { online: 0, max: null, names: null, source: 'none' } satisfies PlayerCount;
        }
    });
}

/** Computes per-logical-core CPU% from Docker cgroup v1 `percpu_usage` arrays when available. */
export function perCorePercentFromDocker(current: DockerStats, previous: DockerStats | undefined): number[] | null {
    const now = current.cpu_stats;
    const before = previous?.cpu_stats ?? current.precpu_stats;
    const nowPerCpu = now?.cpu_usage?.percpu_usage;
    const prevPerCpu = before?.cpu_usage?.percpu_usage;
    if (!Array.isArray(nowPerCpu) || !Array.isArray(prevPerCpu) || nowPerCpu.length === 0 || nowPerCpu.length !== prevPerCpu.length) {
        return null;
    }
    const systemDelta = (now?.system_cpu_usage ?? 0) - (before?.system_cpu_usage ?? 0);
    if (!(systemDelta > 0)) return null;
    const perCoreSystem = systemDelta / nowPerCpu.length;
    return nowPerCpu.map((val, idx) => {
        const delta = Math.max(0, val - prevPerCpu[idx]);
        return Math.min(100, Math.round((delta / perCoreSystem) * 1000) / 10);
    });
}

const TRANSIENT_SAMPLER_THREADS = new Set(['sh', 'awk', 'grep', 'sed', 'cat', 'sleep']);

export interface ParsedProcThreads {
    coresCount: number;
    totalThreads: number;
    threads: CpuThreadUsage[];
    perCoreMap: Map<number, { percent: number; activeThreads: number }>;
}

/**
 * Parses two `/proc/stat` + `/proc/[pid]/task/[tid]/stat` snapshots (`S1`/`T1` and `S2`/`T2`)
 * into per-thread CPU% and per-core utilization sums.
 */
export function parseProcThreadSamples(rawOutput: string): ParsedProcThreads | null {
    if (!rawOutput || !rawOutput.trim()) return null;

    let s1Total = 0;
    let s2Total = 0;
    let s1Cores = 0;
    let s2Cores = 0;

    const t1 = new Map<number, { ticks: number }>();
    const t2 = new Map<number, { name: string; ticks: number; core: number }>();

    for (const rawLine of rawOutput.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;

        if (line.startsWith('S1 cpu ') || line.startsWith('S2 cpu ')) {
            const parts = line.slice(3).trim().split(/\s+/);
            let sum = 0;
            for (let i = 1; i < parts.length; i++) {
                const n = Number(parts[i]);
                if (Number.isFinite(n)) sum += n;
            }
            if (line.startsWith('S1 ')) s1Total = sum;
            else s2Total = sum;
            continue;
        }

        if (/^S2 cpu\d+\s/.test(line)) {
            s2Cores++;
            continue;
        }
        if (/^S1 cpu\d+\s/.test(line)) {
            s1Cores++;
            continue;
        }

        if (line.startsWith('T1\t') || line.startsWith('T2\t')) {
            const parts = line.split('\t');
            if (parts.length < 6) continue;
            const tid = Number(parts[1]);
            const name = parts[2];
            const utime = Number(parts[3]);
            const stime = Number(parts[4]);
            const core = Number(parts[5]);
            if (!Number.isFinite(tid) || !Number.isFinite(utime) || !Number.isFinite(stime) || !Number.isFinite(core)) continue;
            const ticks = utime + stime;
            if (parts[0] === 'T1') {
                t1.set(tid, { ticks });
            } else {
                t2.set(tid, { name, ticks, core });
            }
        }
    }

    const systemDelta = s2Total - s1Total;
    if (!(systemDelta > 0) || t2.size === 0) return null;

    const effectiveCores = Math.max(1, s2Cores || s1Cores);
    const oneCoreJiffies = systemDelta / effectiveCores;
    const threads: CpuThreadUsage[] = [];
    const perCoreMap = new Map<number, { percent: number; activeThreads: number }>();
    let persistentCount = 0;

    for (const [tid, after] of t2.entries()) {
        if (TRANSIENT_SAMPLER_THREADS.has(after.name)) continue;
        persistentCount++;
        const before = t1.get(tid);
        if (!before) continue;
        const dTicks = Math.max(0, after.ticks - before.ticks);
        const pct = Math.round((dTicks / oneCoreJiffies) * 1000) / 10;
        if (pct >= 0.1) {
            threads.push({ tid, name: after.name, core: after.core, percent: Math.min(100, pct) });
            const bucket = perCoreMap.get(after.core) ?? { percent: 0, activeThreads: 0 };
            bucket.percent = Math.min(100, Math.round((bucket.percent + pct) * 10) / 10);
            bucket.activeThreads += 1;
            perCoreMap.set(after.core, bucket);
        }
    }

    threads.sort((a, b) => b.percent - a.percent);
    return {
        coresCount: effectiveCores,
        totalThreads: persistentCount || t2.size,
        threads: threads.slice(0, 16),
        perCoreMap,
    };
}

/**
 * Combines Docker cgroup `percpu_usage` (if present) and `/proc` thread samples into a complete
 * per-core and per-thread breakdown for the UI.
 */
export function buildCpuBreakdown(params: {
    totalCores: number;
    dockerPerCpu: number[] | null;
    proc: ParsedProcThreads | null;
    limits?: CpuHostLimits;
}): CpuBreakdown {
    const coreCount = Math.max(
        params.totalCores,
        params.dockerPerCpu?.length ?? 0,
        params.proc?.coresCount ?? 0,
        1
    );

    const cores: CpuCoreUsage[] = [];
    for (let i = 0; i < coreCount; i++) {
        const procCore = params.proc?.perCoreMap.get(i);
        const pct = params.dockerPerCpu
            ? (params.dockerPerCpu[i] ?? 0)
            : (procCore?.percent ?? 0);
        cores.push({
            core: i,
            percent: Math.min(100, Math.round(pct * 10) / 10),
            activeThreads: procCore?.activeThreads ?? 0,
        });
    }

    const activeCoreCount = cores.filter(c => c.percent >= 0.5 || c.activeThreads > 0).length;
    const cpuLimitCores = params.limits?.nanoCpus && params.limits.nanoCpus > 0
        ? Math.round((params.limits.nanoCpus / 1e9) * 100) / 100
        : (params.limits?.cpuQuota && params.limits.cpuQuota > 0 && params.limits?.cpuPeriod && params.limits.cpuPeriod > 0
            ? Math.round((params.limits.cpuQuota / params.limits.cpuPeriod) * 100) / 100
            : undefined);

    return {
        cores,
        threads: params.proc?.threads ?? [],
        totalThreads: params.proc?.totalThreads ?? 0,
        activeCoreCount,
        ...(params.limits?.pinnedCpus ? { pinnedCpus: params.limits.pinnedCpus } : {}),
        ...(cpuLimitCores !== undefined ? { cpuLimitCores } : {}),
        source: params.dockerPerCpu ? 'cgroup' : params.proc ? 'proc' : 'none',
    };
}

const PROC_SAMPLE_CMD = [
    "AWK_PROG='BEGIN{p=ARGV[1];ARGV[1]=\"\"} /^cpu/{print \"S\"p\" \"$0;next} {i1=index($0,\"(\");if(i1>0){i2=length($0);while(i2>i1&&substr($0,i2,1)!=\")\")i2--;n=split(substr($0,i2+2),f,\" \");if(n>=37)print \"T\"p\"\\t\"substr($0,1,i1-2)\"\\t\"substr($0,i1+1,i2-i1-1)\"\\t\"f[12]\"\\t\"f[13]\"\\t\"f[37]}}'",
    "awk \"$AWK_PROG\" 1 /proc/stat /proc/[0-9]*/task/[0-9]*/stat 2>/dev/null",
    "(sleep 0.25 2>/dev/null || sleep 1)",
    "awk \"$AWK_PROG\" 2 /proc/stat /proc/[0-9]*/task/[0-9]*/stat 2>/dev/null",
].join('; ');

async function getProcThreadBreakdown(containerId: string, environmentId: number): Promise<ParsedProcThreads | null> {
    return cached(`cputhreads:${containerId}`, 4500, async () => {
        try {
            const res = await exec(containerId, environmentId, PROC_SAMPLE_CMD);
            return parseProcThreadSamples(res.output);
        } catch {
            return null;
        }
    });
}

/** CPU, memory and traffic of a container. `limitBytes` is the memory limit that was set for it, 0 for none. */
export function getUsage(
    containerId: string,
    environmentId: number,
    limitBytes: number,
    cpuLimits?: CpuHostLimits
): Promise<UsageNumbers | null> {
    return cached(`usage:${containerId}:${limitBytes}`, 2500, async () => {
        const [first, proc] = await Promise.all([
            portainer.getContainerStats(containerId, environmentId) as Promise<DockerStats | null>,
            getProcThreadBreakdown(containerId, environmentId),
        ]);
        if (!first) return null;
        // Some hosts leave the earlier sample empty; a second look a moment later gives the CPU something to compare
        let current = first;
        let previous: DockerStats | undefined;
        if (!(first.precpu_stats?.system_cpu_usage) || !(first.precpu_stats?.cpu_usage?.total_usage)) {
            await wait(700);
            const second = await portainer.getContainerStats(containerId, environmentId) as DockerStats | null;
            if (second) {
                previous = first;
                current = second;
            }
        }
        const usage = usageFromStats(current, previous, limitBytes);
        const dockerPerCpu = perCorePercentFromDocker(current, previous);
        usage.cpuBreakdown = buildCpuBreakdown({
            totalCores: usage.cpuCores,
            dockerPerCpu,
            proc,
            limits: cpuLimits,
        });
        return usage;
    });
}
