import ServerDashboardClient from './ServerDashboardClient';

export default async function ServerDashboardPage({
    params,
}: {
    params: Promise<{ slug: string }>;
}) {
    const { slug } = await params;
    return <ServerDashboardClient slug={slug} />;
}
