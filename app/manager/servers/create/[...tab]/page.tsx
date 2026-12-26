import { notFound } from 'next/navigation';
import { parseCreateSegments } from '@/lib/utils/tabRoutes';
import CreateServerClient from '../CreateServerClient';

export default async function CreateServerTabPage({
    params,
}: {
    params: Promise<{ tab: string[] }>;
}) {
    const { tab } = await params;
    const parsed = parseCreateSegments(tab);
    if (!parsed) notFound();
    return <CreateServerClient initialMode={parsed.mode} initialTab={parsed.tab} />;
}
