import { NavLink, Outlet, useNavigate, useLocation } from 'react-router';
import { LogOut, Inbox, Shield, Users } from 'lucide-react';
import { cn } from '../lib/utils';
import { clearAdminAuth } from '../lib/admin-auth';
import { ICON_SIZE } from '../lib/icon-size';
import { useMobileSidebar } from '../hooks/useMobileSidebar';
import { MobileHeader, SidebarOverlay, SidebarPanel } from './MobileSidebar';
import RenderErrorBoundary from './RenderErrorBoundary';

const navItems = [
  { to: '/admin/contacts', label: 'システム問い合わせ', icon: Inbox },
  { to: '/admin/users', label: 'ユーザー', icon: Users },
];

/**
 * 運営者エリア共通レイアウト。
 * URL プレフィックス /admin 配下で使われ、契約者向け管理画面とは視覚的に区別する。
 */
export default function AdminLayout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { isSidebarOpen, openSidebar, closeSidebar } = useMobileSidebar();

  function handleSignOut() {
    clearAdminAuth();
    void navigate('/admin/login', { replace: true });
  }

  return (
    <div className="flex flex-col md:flex-row h-full bg-slate-50">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:px-4 focus:py-2 focus:bg-white focus:text-slate-900 focus:font-bold focus:shadow-md focus:rounded-br-md left-0 top-0"
      >
        メインコンテンツへスキップ
      </a>
      <MobileHeader
        onOpen={openSidebar}
        isOpen={isSidebarOpen}
        ariaControls="admin-mobile-sidebar-panel"
        headerClassName="bg-slate-900 text-slate-100 border-b border-slate-800"
        menuButtonClassName="text-slate-300 hover:bg-slate-800"
        header={
          <div className="flex items-center gap-2">
            <Shield
              size={ICON_SIZE.lg}
              className="text-amber-400"
              aria-hidden="true"
            />
            <div className="text-lg font-bold">Toique</div>
            <div className="text-xs text-amber-400 mt-1 ml-1">運営者エリア</div>
          </div>
        }
      />

      <SidebarOverlay isOpen={isSidebarOpen} onClose={closeSidebar} />

      <SidebarPanel
        id="admin-mobile-sidebar-panel"
        isOpen={isSidebarOpen}
        onClose={closeSidebar}
        sidebarClassName="border-r border-slate-800 bg-slate-900 text-slate-100"
        sidebarHeaderClassName="border-slate-800"
        closeButtonClassName="text-slate-400 hover:bg-slate-800"
        sidebarHeader={
          <div>
            <div className="text-xl font-bold flex items-center gap-2">
              <Shield
                size={ICON_SIZE.lg}
                className="text-amber-400"
                aria-hidden="true"
              />
              Toique
            </div>
            <div className="text-xs text-amber-400 mt-0.5">運営者エリア</div>
          </div>
        }
      >
        <nav className="flex-1 px-2 py-4 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  cn(
                    'flex items-center gap-2 px-3 py-2 rounded-md text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-1 focus-visible:ring-offset-slate-900 transition-colors',
                    isActive
                      ? 'bg-amber-500 text-slate-900 font-medium'
                      : 'text-slate-300 hover:bg-slate-800',
                  )
                }
              >
                <Icon size={ICON_SIZE.md} aria-hidden="true" />
                {item.label}
              </NavLink>
            );
          })}
        </nav>
        <div className="px-5 py-3 border-t border-slate-800">
          <div className="text-xs text-slate-400 truncate">
            運営者アカウント
          </div>
          <button
            onClick={handleSignOut}
            className="mt-2 w-full inline-flex items-center gap-2 px-2 py-1.5 text-xs text-slate-300 hover:bg-slate-800 rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-1 focus-visible:ring-offset-slate-900 transition-colors"
          >
            <LogOut size={ICON_SIZE.xs} aria-hidden="true" />
            ログアウト
          </button>
        </div>
      </SidebarPanel>
      <main
        id="main-content"
        tabIndex={-1}
        className="flex-1 overflow-auto p-4 md:p-8 outline-hidden"
      >
        <RenderErrorBoundary resetKey={pathname}>
          <Outlet />
        </RenderErrorBoundary>
      </main>
    </div>
  );
}
