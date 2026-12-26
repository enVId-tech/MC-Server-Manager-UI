import { notFound } from 'next/navigation';
import { parseAdminSection } from '@/lib/utils/tabRoutes';
import AdminDashboardClient from '../AdminDashboardClient';

export default async function AdminSectionPage({
    params,
}: {
    params: Promise<{ section: string }>;
}) {
    const { section } = await params;
    const parsed = parseAdminSection(section);
    if (!parsed) notFound();
    return <AdminDashboardClient initialSection={parsed} />;
}
