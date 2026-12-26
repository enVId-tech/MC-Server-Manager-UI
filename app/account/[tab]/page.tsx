import { notFound } from 'next/navigation';
import { parseAccountTab } from '@/lib/utils/tabRoutes';
import AccountClient from '../AccountClient';

export default async function AccountTabPage({
    params,
}: {
    params: Promise<{ tab: string }>;
}) {
    const { tab } = await params;
    const parsed = parseAccountTab(tab);
    if (!parsed) notFound();
    return <AccountClient initialTab={parsed} />;
}
