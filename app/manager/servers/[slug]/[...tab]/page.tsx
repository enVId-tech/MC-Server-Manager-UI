import { notFound } from 'next/navigation';
import { parseServerTabSegments } from '@/lib/utils/tabRoutes';
import ServerDashboardClient from '../ServerDashboardClient';

export default async function ServerDashboardTabPage({
    params,
}: {
    params: Promise<{ slug: string; tab: string[] }>;
}) {
    const { slug, tab } = await params;
    const parsed = parseServerTabSegments(tab);
    if (!parsed) notFound();
    return (
        <ServerDashboardClient
            slug={slug}
            initialTab={parsed.tab}
            initialSettingsTab={parsed.settingsTab}
            initialPlayerFilter={parsed.playerFilter}
        />
    );
}
