import { Building2, Eye, EyeOff, LogOut, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { RoleBadge, WorkspaceTypeBadge } from './Badge';

export function TopBar() {
  const { user, workspaces, activeWorkspace, selectWorkspace, logout } = useAuth();
  const { isPrivacyMasked, togglePrivacyMask } = usePrivacy();

  const initials = (user?.display_name ?? 'QG')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#0b1120]/90 backdrop-blur-md">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        {/* Brand & Workspace Switcher */}
        <div className="flex flex-wrap items-center gap-3 sm:gap-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400 shadow-inner shadow-emerald-500/10">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div className="leading-tight">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-semibold tracking-tight text-slate-100">
                  QG Financeiro
                </span>
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                  HQ
                </span>
              </div>
              <p className="text-[11px] text-slate-400">Double-Entry Banking Command</p>
            </div>
          </div>

          <div className="hidden h-6 w-px bg-slate-800 sm:block" />

          {activeWorkspace ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex items-center">
                <Building2 className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
                <label htmlFor="workspace-switcher" className="sr-only">
                  Select workspace
                </label>
                <select
                  id="workspace-switcher"
                  value={activeWorkspace.id}
                  onChange={(e) => selectWorkspace(e.target.value)}
                  className="rounded-lg border border-slate-700/80 bg-[#111827] py-1.5 pr-8 pl-8 text-xs font-medium text-slate-100 transition-colors hover:border-slate-600 focus:border-emerald-500/70 focus:outline-none"
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id} className="bg-[#111827] text-slate-100">
                      {ws.name} ({ws.type} · {ws.default_currency})
                    </option>
                  ))}
                </select>
              </div>
              <WorkspaceTypeBadge type={activeWorkspace.type} />
              <RoleBadge role={activeWorkspace.role} />
            </div>
          ) : null}
        </div>

        {/* Privacy Mask, User, Logout */}
        <div className="flex items-center gap-2 sm:gap-3">
          <button
            type="button"
            onClick={togglePrivacyMask}
            aria-pressed={isPrivacyMasked}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-all ${
              isPrivacyMasked
                ? 'border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/20'
                : 'border-slate-700/80 bg-[#111827] text-slate-200 hover:border-slate-600 hover:bg-slate-800/80'
            }`}
            title="Mask or reveal all monetary figures on screen"
          >
            {isPrivacyMasked ? (
              <>
                <Eye className="h-3.5 w-3.5" />
                <span>Show Values</span>
              </>
            ) : (
              <>
                <EyeOff className="h-3.5 w-3.5" />
                <span>Hide Values</span>
              </>
            )}
          </button>

          {user ? (
            <div className="hidden items-center gap-2 rounded-lg border border-slate-800/90 bg-[#111827] px-2.5 py-1 md:flex">
              <div className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500/15 text-[11px] font-semibold text-emerald-300">
                {initials || 'QG'}
              </div>
              <span className="max-w-[140px] truncate text-xs font-medium text-slate-200">
                {user.display_name}
              </span>
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => logout()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-200"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Logout</span>
          </button>
        </div>
      </div>
    </header>
  );
}
