'use client';

import React, { useState } from 'react';
import { formatScheduleRule, type BackupScheduleMode, type BackupScheduleRepeat, type BackupScheduleRule } from '@/lib/server/backups/schedule';

const WEEKDAYS = [
    { value: 0, label: 'Sun' },
    { value: 1, label: 'Mon' },
    { value: 2, label: 'Tue' },
    { value: 3, label: 'Wed' },
    { value: 4, label: 'Thu' },
    { value: 5, label: 'Fri' },
    { value: 6, label: 'Sat' },
] as const;

interface BackupScheduleEditorProps {
    scheduleMode: BackupScheduleMode;
    intervalHours: string;
    schedules: BackupScheduleRule[];
    onScheduleModeChange: (mode: BackupScheduleMode) => void;
    onIntervalHoursChange: (hours: string) => void;
    onSchedulesChange: (rules: BackupScheduleRule[]) => void;
    classNames: {
        field: string;
        input: string;
        select?: string;
        btn: string;
        small?: string;
        danger?: string;
        hint: string;
    };
}

function defaultDateString(): string {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export default function BackupScheduleEditor({
    scheduleMode,
    intervalHours,
    schedules,
    onScheduleModeChange,
    onIntervalHoursChange,
    onSchedulesChange,
    classNames,
}: BackupScheduleEditorProps) {
    const selectClass = classNames.select ?? classNames.input;
    const smallBtn = [classNames.btn, classNames.small].filter(Boolean).join(' ');
    const dangerSmallBtn = [classNames.btn, classNames.small, classNames.danger].filter(Boolean).join(' ');

    const [repeat, setRepeat] = useState<BackupScheduleRepeat>('daily');
    const [time, setTime] = useState('03:00');
    const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1, 3, 5]);
    const [daysOfMonthText, setDaysOfMonthText] = useState('1, 15');
    const [date, setDate] = useState(defaultDateString);
    const [ruleError, setRuleError] = useState<string | null>(null);

    const toggleWeekday = (day: number) => {
        setDaysOfWeek(prev => prev.includes(day) ? prev.filter(item => item !== day) : [...prev, day].sort((a, b) => a - b));
    };

    const addRule = () => {
        setRuleError(null);
        if (!/^\d{2}:\d{2}$/.test(time)) {
            setRuleError('Pick a valid time (HH:mm).');
            return;
        }
        let next: BackupScheduleRule;
        if (repeat === 'daily') {
            next = { repeat: 'daily', time };
        } else if (repeat === 'weekly') {
            if (daysOfWeek.length === 0) {
                setRuleError('Select at least one weekday.');
                return;
            }
            next = { repeat: 'weekly', time, daysOfWeek: [...daysOfWeek] };
        } else if (repeat === 'monthly') {
            const parsed = [...new Set(
                daysOfMonthText
                    .split(/[,\s]+/)
                    .map(part => Math.round(Number(part)))
                    .filter(day => Number.isFinite(day) && day >= 1 && day <= 31),
            )].sort((a, b) => a - b);
            if (parsed.length === 0) {
                setRuleError('Enter one or more days of the month between 1 and 31.');
                return;
            }
            next = { repeat: 'monthly', time, daysOfMonth: parsed };
        } else {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                setRuleError('Pick a valid date.');
                return;
            }
            next = { repeat: 'date', time, date };
        }

        const key = JSON.stringify(next);
        if (schedules.some(existing => JSON.stringify(existing) === key)) {
            setRuleError('That schedule entry is already listed.');
            return;
        }
        onSchedulesChange([...schedules, next]);
    };

    const removeRule = (index: number) => {
        onSchedulesChange(schedules.filter((_, i) => i !== index));
    };

    return (
        <div style={{ display: 'grid', gap: '0.75rem' }}>
            <label className={classNames.field}>
                <span>Schedule timing</span>
                <select
                    className={selectClass}
                    value={scheduleMode}
                    onChange={event => onScheduleModeChange(event.target.value as BackupScheduleMode)}
                >
                    <option value="interval">Every N hours</option>
                    <option value="schedules">Specific times and dates</option>
                </select>
            </label>

            {scheduleMode === 'interval' ? (
                <div style={{ display: 'grid', gap: '0.45rem' }}>
                    <label className={classNames.field}>
                        <span>Interval between backups (hours)</span>
                        <input
                            className={classNames.input}
                            type="number"
                            min={0.0833}
                            max={1440}
                            step="any"
                            value={intervalHours}
                            onChange={event => onIntervalHoursChange(event.target.value)}
                        />
                        <span className={classNames.hint}>From 5 minutes (0.0833 h) up to 2 months (60 days / 1440 h).</span>
                    </label>
                    <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                        {[
                            { label: '5m', value: String(Math.round((5 / 60) * 10000) / 10000) },
                            { label: '15m', value: '0.25' },
                            { label: '30m', value: '0.5' },
                            { label: '1h', value: '1' },
                            { label: '6h', value: '6' },
                            { label: '12h', value: '12' },
                            { label: '1d', value: '24' },
                            { label: '7d', value: '168' },
                            { label: '30d', value: '720' },
                            { label: '2mo', value: '1440' },
                        ].map(preset => (
                            <button
                                key={preset.label}
                                type="button"
                                className={smallBtn}
                                style={Number(intervalHours) === Number(preset.value) ? { background: 'rgba(59, 130, 246, 0.25)', borderColor: '#60a5fa', color: '#e2e8f0' } : undefined}
                                onClick={() => onIntervalHoursChange(preset.value)}
                            >
                                {preset.label}
                            </button>
                        ))}
                    </div>
                </div>
            ) : (
                <div style={{
                    display: 'grid',
                    gap: '0.65rem',
                    padding: '0.75rem',
                    borderRadius: '0.6rem',
                    border: '1px solid rgba(148, 163, 184, 0.16)',
                    background: 'rgba(11, 15, 23, 0.55)',
                }}>
                    <div style={{ display: 'grid', gap: '0.5rem', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))' }}>
                        <label className={classNames.field}>
                            <span>Repeat</span>
                            <select className={selectClass} value={repeat} onChange={event => setRepeat(event.target.value as BackupScheduleRepeat)}>
                                <option value="daily">Daily</option>
                                <option value="weekly">Weekly (weekdays)</option>
                                <option value="monthly">Monthly (days)</option>
                                <option value="date">Specific date (once)</option>
                            </select>
                        </label>
                        <label className={classNames.field}>
                            <span>Time (server local)</span>
                            <input className={classNames.input} type="time" value={time} onChange={event => setTime(event.target.value)} />
                        </label>
                        {repeat === 'date' && (
                            <label className={classNames.field}>
                                <span>Date</span>
                                <input className={classNames.input} type="date" value={date} onChange={event => setDate(event.target.value)} />
                            </label>
                        )}
                        {repeat === 'monthly' && (
                            <label className={classNames.field}>
                                <span>Days of month (1–31)</span>
                                <input
                                    className={classNames.input}
                                    type="text"
                                    placeholder="1, 15"
                                    value={daysOfMonthText}
                                    onChange={event => setDaysOfMonthText(event.target.value)}
                                />
                            </label>
                        )}
                    </div>

                    {repeat === 'weekly' && (
                        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                            {WEEKDAYS.map(day => {
                                const active = daysOfWeek.includes(day.value);
                                return (
                                    <button
                                        key={day.value}
                                        type="button"
                                        className={smallBtn}
                                        style={active ? { background: 'rgba(59, 130, 246, 0.25)', borderColor: '#60a5fa', color: '#e2e8f0' } : undefined}
                                        onClick={() => toggleWeekday(day.value)}
                                    >
                                        {day.label}
                                    </button>
                                );
                            })}
                        </div>
                    )}

                    <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                        <button type="button" className={smallBtn} onClick={addRule}>+ Add time/date</button>
                        {ruleError && <span className={classNames.hint} style={{ color: '#f87171' }}>{ruleError}</span>}
                    </div>

                    {schedules.length === 0 ? (
                        <span className={classNames.hint}>No times or dates added yet. Add at least one entry above.</span>
                    ) : (
                        <div style={{ display: 'grid', gap: '0.35rem' }}>
                            {schedules.map((rule, index) => (
                                <div
                                    key={`${index}-${JSON.stringify(rule)}`}
                                    style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: '0.5rem',
                                        padding: '0.4rem 0.6rem',
                                        borderRadius: '0.45rem',
                                        border: '1px solid rgba(148, 163, 184, 0.14)',
                                        background: 'rgba(18, 25, 38, 0.7)',
                                        fontSize: '0.85rem',
                                    }}
                                >
                                    <span>{formatScheduleRule(rule)}</span>
                                    <button type="button" className={dangerSmallBtn} onClick={() => removeRule(index)}>Remove</button>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
