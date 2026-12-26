'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  FaChartPie,
  FaDatabase,
  FaCog,
  FaDocker,
  FaNetworkWired,
  FaPlug,
  FaServer,
  FaUsers,
} from 'react-icons/fa';
import UserManager from '../_components/UserManager/UserManager';
import OverviewSection from './_sections/OverviewSection';
import ServersSection from './_sections/ServersSection';
import ProxiesSection from './_sections/ProxiesSection';
import PortsSection from './_sections/PortsSection';
import DockerSection from './_sections/DockerSection';
import SettingsSection from './_sections/SettingsSection';
import BackupsSection from './_sections/BackupsSection';
import { useAdminData } from './_sections/shared';
import { buildAdminSectionPath, parseAdminSection, type AdminSectionRoute } from '@/lib/utils/tabRoutes';
import styles from './admin.module.scss';

type Section = AdminSectionRoute;

const SECTIONS: Array<{ id: Section; label: string; icon: React.ReactNode }> = [
  { id: 'overview', label: 'Overview', icon: <FaChartPie /> },
  { id: 'servers', label: 'Servers', icon: <FaServer /> },
  { id: 'proxies', label: 'Proxies', icon: <FaPlug /> },
  { id: 'ports', label: 'Ports', icon: <FaNetworkWired /> },
  { id: 'users', label: 'Users', icon: <FaUsers /> },
  { id: 'backups', label: 'Backups', icon: <FaDatabase /> },
  { id: 'docker', label: 'Docker updates', icon: <FaDocker /> },
  { id: 'settings', label: 'Settings', icon: <FaCog /> },
];

export default function AdminDashboardClient({ initialSection = 'overview' }: { initialSection?: Section }) {
  const [section, setSection] = useState<Section>(initialSection);
  const system = useAdminData<{ counts: { pendingUsers: number } }>('/api/admin/system');

  // Keep the active section in the URL path (and migrate legacy #hash links cleanly)
  useEffect(() => {
    const hash = window.location.hash.replace('#', '');
    if (hash) {
      const fromHash = parseAdminSection(hash);
      if (fromHash) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- migrates legacy #hash links to clean paths
        setSection(fromHash);
        window.history.replaceState(null, '', buildAdminSectionPath(fromHash));
      }
    }
    const onPopState = () => {
      const parts = window.location.pathname.split('/').filter(Boolean);
      const parsed = parts[0] === 'admin' ? parseAdminSection(parts[1]) : null;
      if (parsed) setSection(parsed);
    };
    const onHashChange = () => {
      const fromHash = parseAdminSection(window.location.hash.replace('#', ''));
      if (fromHash) {
        setSection(fromHash);
        window.history.replaceState(null, '', buildAdminSectionPath(fromHash));
      }
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  const navigate = useCallback((next: string) => {
    const parsed = parseAdminSection(next) ?? 'overview';
    setSection(parsed);
    const nextPath = buildAdminSectionPath(parsed);
    if (typeof window !== 'undefined' && window.location.pathname !== nextPath) {
      window.history.pushState(null, '', nextPath);
    }
  }, []);

  const pending = system.data?.counts.pendingUsers ?? 0;

  return (
    <div className={styles.page}>
    <div className={styles.shell}>
      <nav className={styles.sidebar} aria-label="Admin sections">
        <h2 className={styles.sidebarTitle}>Admin</h2>
        {SECTIONS.map(item => (
          <button
            key={item.id}
            className={`${styles.navItem} ${section === item.id ? styles.active : ''}`}
            onClick={() => navigate(item.id)}
            aria-current={section === item.id ? 'page' : undefined}
          >
            <span className={styles.navIcon}>{item.icon}</span>
            {item.label}
            {item.id === 'users' && pending > 0 && <span className={styles.navBadge}>{pending}</span>}
          </button>
        ))}
      </nav>

      <main className={styles.main}>
        {section === 'overview' && <OverviewSection onNavigate={navigate} />}
        {section === 'servers' && <ServersSection />}
        {section === 'proxies' && <ProxiesSection />}
        {section === 'ports' && <PortsSection />}
        {section === 'users' && (
          <>
            <div className={styles.pageHeader}>
              <div>
                <h1>Users</h1>
                <p>Approve new accounts, set server limits and manage administrators.</p>
              </div>
            </div>
            <UserManager />
          </>
        )}
        {section === 'backups' && <BackupsSection />}
        {section === 'docker' && <DockerSection />}
        {section === 'settings' && <SettingsSection />}
      </main>
    </div>
    </div>
  );
}
