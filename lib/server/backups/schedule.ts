export type BackupScheduleMode = 'interval' | 'schedules';
export type BackupScheduleRepeat = 'daily' | 'weekly' | 'monthly' | 'date';

export interface BackupScheduleRule {
    /** 24-hour HH:mm time (server local time), e.g. "03:00" or "18:30" */
    time: string;
    repeat: BackupScheduleRepeat;
    /** 0 = Sunday .. 6 = Saturday (used when repeat === 'weekly') */
    daysOfWeek?: number[];
    /** 1..31 (used when repeat === 'monthly') */
    daysOfMonth?: number[];
    /** YYYY-MM-DD (used when repeat === 'date') */
    date?: string;
}

export const MAX_SCHEDULE_RULES = 50;
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function parseTime(time: string): { hour: number; minute: number } | null {
    const match = /^(\d{2}):(\d{2})$/.exec(time.trim());
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { hour, minute };
}

function parseDate(date: string): { year: number; month: number; day: number } | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const probe = new Date(year, month - 1, day);
    if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) {
        return null;
    }
    return { year, month, day };
}

/** Validates and normalises a list of backup schedule rules. Returns null if the input is invalid. */
export function cleanSchedules(input: unknown): BackupScheduleRule[] | null {
    if (!Array.isArray(input)) return null;
    if (input.length > MAX_SCHEDULE_RULES) return null;

    const cleaned: BackupScheduleRule[] = [];
    for (const raw of input) {
        if (!raw || typeof raw !== 'object') return null;
        const item = raw as Record<string, unknown>;
        if (typeof item.time !== 'string' || !parseTime(item.time)) return null;
        const time = item.time.trim();
        const repeat = item.repeat;

        if (repeat === 'daily') {
            cleaned.push({ time, repeat: 'daily' });
        } else if (repeat === 'weekly') {
            if (!Array.isArray(item.daysOfWeek) || item.daysOfWeek.length === 0) return null;
            const days = [...new Set(
                item.daysOfWeek
                    .map(value => Math.round(Number(value)))
                    .filter(day => Number.isFinite(day) && day >= 0 && day <= 6),
            )].sort((a, b) => a - b);
            if (days.length === 0) return null;
            cleaned.push({ time, repeat: 'weekly', daysOfWeek: days });
        } else if (repeat === 'monthly') {
            if (!Array.isArray(item.daysOfMonth) || item.daysOfMonth.length === 0) return null;
            const days = [...new Set(
                item.daysOfMonth
                    .map(value => Math.round(Number(value)))
                    .filter(day => Number.isFinite(day) && day >= 1 && day <= 31),
            )].sort((a, b) => a - b);
            if (days.length === 0) return null;
            cleaned.push({ time, repeat: 'monthly', daysOfMonth: days });
        } else if (repeat === 'date') {
            if (typeof item.date !== 'string' || !parseDate(item.date)) return null;
            cleaned.push({ time, repeat: 'date', date: item.date.trim() });
        } else {
            return null;
        }
    }

    return cleaned;
}

function matchesDay(rule: BackupScheduleRule, candidate: Date): boolean {
    if (rule.repeat === 'daily') return true;
    if (rule.repeat === 'weekly') {
        return Array.isArray(rule.daysOfWeek) && rule.daysOfWeek.includes(candidate.getDay());
    }
    if (rule.repeat === 'monthly') {
        return Array.isArray(rule.daysOfMonth) && rule.daysOfMonth.includes(candidate.getDate());
    }
    return false;
}

/**
 * Returns the most recent scheduled timestamp `<= upTo` across all rules, or null if none occurred yet.
 * Recurring rules look back up to 62 days; one-time `date` rules are checked directly.
 */
export function getLatestScheduledOccurrence(rules: BackupScheduleRule[], upTo: Date): Date | null {
    let best: number | null = null;
    const upToMs = upTo.getTime();

    for (const rule of rules) {
        const parsedTime = parseTime(rule.time);
        if (!parsedTime) continue;

        if (rule.repeat === 'date') {
            const parsedDate = rule.date ? parseDate(rule.date) : null;
            if (!parsedDate) continue;
            const ts = new Date(parsedDate.year, parsedDate.month - 1, parsedDate.day, parsedTime.hour, parsedTime.minute, 0, 0).getTime();
            if (ts <= upToMs && (best === null || ts > best)) best = ts;
            continue;
        }

        for (let offset = 0; offset <= 62; offset += 1) {
            const candidate = new Date(upTo.getFullYear(), upTo.getMonth(), upTo.getDate() - offset, parsedTime.hour, parsedTime.minute, 0, 0);
            const ts = candidate.getTime();
            if (ts > upToMs) continue;
            if (!matchesDay(rule, candidate)) continue;
            if (best === null || ts > best) best = ts;
            break;
        }
    }

    return best !== null ? new Date(best) : null;
}

/**
 * Returns the earliest scheduled timestamp `> after` across all rules, or null if no future occurrence exists.
 * Recurring rules look forward up to 370 days; one-time `date` rules are checked directly.
 */
export function getNextScheduledOccurrence(rules: BackupScheduleRule[], after: Date): Date | null {
    let best: number | null = null;
    const afterMs = after.getTime();

    for (const rule of rules) {
        const parsedTime = parseTime(rule.time);
        if (!parsedTime) continue;

        if (rule.repeat === 'date') {
            const parsedDate = rule.date ? parseDate(rule.date) : null;
            if (!parsedDate) continue;
            const ts = new Date(parsedDate.year, parsedDate.month - 1, parsedDate.day, parsedTime.hour, parsedTime.minute, 0, 0).getTime();
            if (ts > afterMs && (best === null || ts < best)) best = ts;
            continue;
        }

        for (let offset = 0; offset <= 370; offset += 1) {
            const candidate = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, parsedTime.hour, parsedTime.minute, 0, 0);
            const ts = candidate.getTime();
            if (ts <= afterMs) continue;
            if (!matchesDay(rule, candidate)) continue;
            if (best === null || ts < best) best = ts;
            break;
        }
    }

    return best !== null ? new Date(best) : null;
}

/** Human-readable label for a single backup schedule rule. */
export function formatScheduleRule(rule: BackupScheduleRule): string {
    if (rule.repeat === 'daily') return `Daily at ${rule.time}`;
    if (rule.repeat === 'weekly') {
        const days = (rule.daysOfWeek ?? []).map(day => DAY_LABELS[day] ?? String(day)).join(', ');
        return `${days || 'Weekly'} at ${rule.time}`;
    }
    if (rule.repeat === 'monthly') {
        const days = (rule.daysOfMonth ?? []).join(', ');
        return `Monthly (day ${days || '?'}) at ${rule.time}`;
    }
    return `${rule.date ?? '?'} at ${rule.time}`;
}

/** Short summary of a schedule rule list for compact tables and badges. */
export function summarizeSchedules(rules: BackupScheduleRule[]): string {
    if (rules.length === 0) return 'No scheduled times';
    if (rules.length === 1) return formatScheduleRule(rules[0]);
    return `${rules.length} scheduled times (${formatScheduleRule(rules[0])}, …)`;
}

/** Converts an interval in hours to whole milliseconds (minimum 1 minute). */
export function getIntervalMs(intervalHours: number): number {
    const safeHours = Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours : 1;
    return Math.max(60_000, Math.round(safeHours * 3_600_000));
}

/**
 * Returns the latest wall-clock interval boundary `<= upTo` (aligned to local midnight for intervals
 * up to 24 hours so e.g. 30-minute backups always hit `:00:00` and `:30:00` without drifting).
 */
export function getLatestIntervalSlot(intervalHours: number, upTo: Date): Date {
    const stepMs = getIntervalMs(intervalHours);
    if (stepMs <= 86_400_000) {
        const midnight = new Date(upTo.getFullYear(), upTo.getMonth(), upTo.getDate(), 0, 0, 0, 0).getTime();
        const elapsed = Math.max(0, upTo.getTime() - midnight);
        const slotIndex = Math.floor(elapsed / stepMs);
        return new Date(midnight + slotIndex * stepMs);
    }
    const slotIndex = Math.floor(upTo.getTime() / stepMs);
    return new Date(slotIndex * stepMs);
}

/**
 * Returns the next wall-clock interval boundary strictly `> after` (aligned to local midnight for
 * intervals up to 24 hours so e.g. 30-minute backups show `12:30:00 AM`, `1:00:00 AM`, etc.).
 */
export function getNextIntervalSlot(intervalHours: number, after: Date): Date {
    const stepMs = getIntervalMs(intervalHours);
    if (stepMs <= 86_400_000) {
        const midnight = new Date(after.getFullYear(), after.getMonth(), after.getDate(), 0, 0, 0, 0).getTime();
        const elapsed = Math.max(0, after.getTime() - midnight);
        const nextIndex = Math.floor(elapsed / stepMs) + 1;
        const candidate = midnight + nextIndex * stepMs;
        const nextMidnight = new Date(after.getFullYear(), after.getMonth(), after.getDate() + 1, 0, 0, 0, 0).getTime();
        if (candidate >= nextMidnight) {
            return new Date(nextMidnight);
        }
        return new Date(candidate);
    }
    const nextIndex = Math.floor(after.getTime() / stepMs) + 1;
    return new Date(nextIndex * stepMs);
}
