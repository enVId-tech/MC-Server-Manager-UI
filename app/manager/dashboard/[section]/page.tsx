import { notFound } from 'next/navigation';
import { parseDashboardSection } from '@/lib/utils/tabRoutes';
import DashboardClient from '../DashboardClient';

export default async function DashboardSectionPage({
    params,
}: {
    params: Promise<{ section: string }>;
}) {
    const { section } = await params;
    const parsed = parseDashboardSection(section);
    if (!parsed) notFound();
    return <DashboardClient initialSection={parsed} />;
}
