import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  LayoutGrid,
  LogOut,
  Pencil,
  Plus,
  RotateCcw,
  Shield,
  Ticket,
  Users,
  X,
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import { ApiClientError, api } from '../api/client';
import type { HomeModuleConfig } from '../api/types';
import { DEFAULT_HOME_MODULES, useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';
import type { Locale } from '../i18n/types';
import { FamilyWorkspaceModal } from './FamilyWorkspaceModal';

export interface ProfileDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ProfileDrawer({ isOpen, onClose, triggerRef }: ProfileDrawerProps) {
  const {
    user,
    workspaces,
    activeWorkspace,
    homeModules,
    selectWorkspace,
    refreshProfile,
    updateDisplayName,
    updatePreferences,
    changePassword,
    logout,
  } = useAuth();
  const { isPrivacyMasked } = usePrivacy();
  const { locale, t, formatApiError } = useI18n();

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  // Toast / feedback for preferences
  const [prefToast, setPrefToast] = useState<string | null>(null);
  const [savingPrefs, setSavingPrefs] = useState(false);

  // Customize Home expandable
  const [homeExpanded, setHomeExpanded] = useState(false);

  // Display name inline edit
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [nameFeedback, setNameFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Change password collapsible form
  const [passwordExpanded, setPasswordExpanded] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordFeedback, setPasswordFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Logout busy state
  const [loggingOut, setLoggingOut] = useState(false);

  // Phase 2: Family workspace creation, invite acceptance & management modal
  const [familyPanel, setFamilyPanel] = useState<'none' | 'create' | 'accept'>('none');
  const [familyName, setFamilyName] = useState('');
  const [familyCurrency, setFamilyCurrency] = useState('BRL');
  const [creatingFamily, setCreatingFamily] = useState(false);
  const [inviteTokenInput, setInviteTokenInput] = useState('');
  const [acceptingInvite, setAcceptingInvite] = useState(false);
  const [familyFeedback, setFamilyFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [showFamilyModal, setShowFamilyModal] = useState(false);

  // Sync draft state when opening drawer, and purge sensitive tokens/inputs immediately on close
  useEffect(() => {
    if (!isOpen) {
      setInviteTokenInput('');
      setFamilyFeedback(null);
      setFamilyPanel('none');
      setShowFamilyModal(false);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setShowPasswords(false);
      return undefined;
    }

    setPrefToast(null);
    setNameFeedback(null);
    setPasswordFeedback(null);
    setFamilyFeedback(null);
    setFamilyPanel('none');
    setFamilyName('');
    setFamilyCurrency(activeWorkspace?.default_currency ?? 'BRL');
    setInviteTokenInput('');
    setShowFamilyModal(false);
    setEditingName(false);
    setDraftName(user?.display_name ?? '');
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowPasswords(false);
    // Move focus inside drawer cleanly
    const frame = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, user?.display_name, activeWorkspace?.default_currency]);

  // Escape key & focus trap while open + return focus to avatar button on close
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (showFamilyModal) {
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }

      if (e.key === 'Tab' && drawerRef.current) {
        const focusables = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);

        if (focusables.length === 0) {
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;

        if (e.shiftKey) {
          if (document.activeElement === first || !drawerRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    const triggerEl = triggerRef.current;

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      triggerEl?.focus();
    };
  }, [isOpen, onClose, triggerRef, showFamilyModal]);

  if (!isOpen || !user) {
    return null;
  }

  const initials = user.display_name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');

  const handleLocaleChange = async (nextLocale: Locale) => {
    if (nextLocale === locale || savingPrefs) {
      return;
    }
    setPrefToast(null);
    setSavingPrefs(true);
    try {
      await updatePreferences({ locale: nextLocale });
    } catch {
      setPrefToast(t.profile.preferenceSyncError);
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleHideValuesToggle = async () => {
    if (savingPrefs) {
      return;
    }
    setPrefToast(null);
    setSavingPrefs(true);
    try {
      await updatePreferences({ hide_values: !isPrivacyMasked });
    } catch {
      setPrefToast(t.profile.preferenceSyncError);
    } finally {
      setSavingPrefs(false);
    }
  };

  const persistHomeModules = async (nextModules: HomeModuleConfig[]) => {
    if (savingPrefs) {
      return;
    }
    setPrefToast(null);
    setSavingPrefs(true);
    const normalized = nextModules.map((mod, idx) => ({
      module_id: mod.module_id,
      visible: mod.visible,
      order: idx,
    }));
    try {
      await updatePreferences({ home_modules: normalized });
    } catch {
      setPrefToast(t.profile.preferenceSyncError);
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleToggleModule = (index: number) => {
    const next = homeModules.map((mod, idx) =>
      idx === index ? { ...mod, visible: !mod.visible } : mod,
    );
    void persistHomeModules(next);
  };

  const handleMoveModule = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= homeModules.length) {
      return;
    }
    const copy = homeModules.map((m) => ({ ...m }));
    const curr = copy[index];
    const swap = copy[target];
    if (!curr || !swap) return;
    copy[index] = swap;
    copy[target] = curr;
    void persistHomeModules(copy);
  };

  const handleResetHomeModules = () => {
    void persistHomeModules(DEFAULT_HOME_MODULES.map((m) => ({ ...m })));
  };

  const handleSaveName = async (e: FormEvent) => {
    e.preventDefault();
    setNameFeedback(null);
    const trimmed = draftName.trim();
    if (trimmed.length < 2 || trimmed.length > 80) {
      setNameFeedback({ tone: 'err', text: t.profile.errDisplayNameBounds });
      return;
    }
    setSavingName(true);
    try {
      await updateDisplayName(trimmed);
      setEditingName(false);
      setNameFeedback({ tone: 'ok', text: t.profile.nameSavedSuccess });
    } catch (err) {
      setNameFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setSavingName(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setPasswordFeedback(null);

    if (!currentPassword) {
      setPasswordFeedback({ tone: 'err', text: t.profile.errCurrentPasswordRequired });
      return;
    }
    if (newPassword.length < 12 || newPassword.length > 128) {
      setPasswordFeedback({ tone: 'err', text: t.profile.errNewPasswordLength });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordFeedback({ tone: 'err', text: t.profile.errPasswordMismatch });
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordFeedback({ tone: 'err', text: t.profile.errSamePassword });
      return;
    }

    setSavingPassword(true);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordFeedback({ tone: 'ok', text: t.profile.passwordUpdatedSuccess });
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'INVALID_CREDENTIALS') {
        setPasswordFeedback({ tone: 'err', text: t.profile.errCurrentPasswordIncorrect });
      } else {
        setPasswordFeedback({ tone: 'err', text: formatApiError(err) });
      }
    } finally {
      setSavingPassword(false);
    }
  };

  const handleCreateFamilySubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFamilyFeedback(null);
    const trimmed = familyName.trim();
    if (trimmed.length < 2 || trimmed.length > 80) {
      setFamilyFeedback({ tone: 'err', text: t.family.errFamilyNameBounds });
      return;
    }
    setCreatingFamily(true);
    try {
      const res = await api.createFamilyWorkspace({
        name: trimmed,
        default_currency: familyCurrency,
      });
      await refreshProfile(res.workspace.id);
      setFamilyName('');
      setFamilyPanel('none');
      setFamilyFeedback({
        tone: 'ok',
        text: t.family.familyCreatedToast(res.workspace.name),
      });
    } catch (err) {
      setFamilyFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setCreatingFamily(false);
    }
  };

  const handleAcceptInviteSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFamilyFeedback(null);
    const trimmedToken = inviteTokenInput.trim();
    if (!trimmedToken) {
      setFamilyFeedback({ tone: 'err', text: t.family.errTokenRequired });
      return;
    }
    setAcceptingInvite(true);
    try {
      const res = await api.acceptWorkspaceInvite({ token: trimmedToken });
      setInviteTokenInput('');
      await refreshProfile(res.workspace.id);
      setFamilyPanel('none');
      setFamilyFeedback({
        tone: 'ok',
        text: t.family.inviteAcceptedToast(res.workspace.name),
      });
    } catch (err) {
      setFamilyFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setAcceptingInvite(false);
    }
  };

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await logout(false);
      onClose();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[#111317]/30 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        id="profile-overlay-drawer"
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-drawer-heading"
        className="qg-drawer-enter flex h-full w-full flex-col border-l border-[#E2E8F0] bg-white shadow-2xl sm:max-w-[380px]"
      >
        {/* Drawer Header Bar */}
        <div className="flex items-center justify-between border-b border-[#E2E8F0] px-5 py-4">
          <h2
            id="profile-drawer-heading"
            className="font-display text-sm font-semibold text-[#111317]"
          >
            {t.profile.drawerTitle}
          </h2>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label={t.profile.closeDrawerAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {/* Optimistic Rollback Error Toast */}
          {prefToast ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{prefToast}</span>
            </div>
          ) : null}

          {/* BLOCK 1 — HEADER & WORKSPACE */}
          <section className="space-y-4">
            <div className="flex items-center gap-3.5">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-[#FFD8BF] bg-[#FFF0E6] font-display text-base font-bold text-[#D9480F]">
                {initials || 'QG'}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate font-display text-sm font-bold text-[#111317]">
                  {user.display_name}
                </p>
                <p className="truncate text-xs text-[#64748B]">{user.email}</p>
              </div>
            </div>

            {workspaces.length > 0 ? (
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
                  <Building2 className="h-3.5 w-3.5 text-[#94A3B8]" />
                  <span>{t.profile.workspaceSectionTitle}</span>
                </div>
                <div className="space-y-1.5">
                  {workspaces.map((ws) => {
                    const active = ws.id === activeWorkspace?.id;
                    return (
                      <button
                        key={ws.id}
                        type="button"
                        onClick={() => selectWorkspace(ws.id)}
                        className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-all ${
                          active
                            ? 'border-[#FF5500] bg-[#FFF0E6]/70'
                            : 'border-[#E2E8F0] bg-[#F9FAFC] hover:border-[#CBD5E1] hover:bg-white'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-[#111317]">
                            {ws.name}
                          </p>
                          <p className="text-[11px] text-[#64748B]">
                            {t.enums.workspaceType[ws.type]} · {t.enums.role[ws.role]} ·{' '}
                            {ws.default_currency}
                          </p>
                        </div>
                        {active ? (
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#FF5500] text-white">
                            <Check className="h-3 w-3" />
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>

                {/* Phase 2: Family Space & Invite Actions */}
                <div className="space-y-2 pt-1">
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setFamilyFeedback(null);
                        setFamilyPanel((prev) => (prev === 'create' ? 'none' : 'create'));
                      }}
                      className={`inline-flex items-center justify-center gap-1 rounded-xl border px-2.5 py-2 text-[11px] font-semibold transition-colors ${
                        familyPanel === 'create'
                          ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                          : 'border-[#E2E8F0] bg-white text-[#111317] hover:border-[#FFD8BF] hover:bg-[#FFF0E6]/50'
                      }`}
                    >
                      <Plus className="h-3 w-3 shrink-0 text-[#FF5500]" />
                      <span className="truncate">
                        {t.family.createFamilyCta.replace(/^\+\s*/, '')}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setFamilyFeedback(null);
                        setFamilyPanel((prev) => (prev === 'accept' ? 'none' : 'accept'));
                      }}
                      className={`inline-flex items-center justify-center gap-1 rounded-xl border px-2.5 py-2 text-[11px] font-semibold transition-colors ${
                        familyPanel === 'accept'
                          ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                          : 'border-[#E2E8F0] bg-white text-[#111317] hover:border-[#FFD8BF] hover:bg-[#FFF0E6]/50'
                      }`}
                    >
                      <Ticket className="h-3 w-3 shrink-0 text-[#FF5500]" />
                      <span className="truncate">{t.family.acceptInviteCta}</span>
                    </button>
                  </div>

                  {activeWorkspace?.type === 'FAMILY' ? (
                    <button
                      type="button"
                      onClick={() => setShowFamilyModal(true)}
                      className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/60 px-3 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6]"
                    >
                      <Users className="h-3.5 w-3.5" />
                      <span>{t.family.manageFamilyCta}</span>
                    </button>
                  ) : null}

                  {familyFeedback ? (
                    <div
                      role={familyFeedback.tone === 'err' ? 'alert' : 'status'}
                      className={`flex items-start gap-1.5 rounded-xl border px-3 py-2 text-[11px] ${
                        familyFeedback.tone === 'ok'
                          ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                          : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
                      }`}
                    >
                      {familyFeedback.tone === 'ok' ? (
                        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>{familyFeedback.text}</span>
                    </div>
                  ) : null}

                  {familyPanel === 'create' ? (
                    <form
                      onSubmit={(e) => void handleCreateFamilySubmit(e)}
                      className="space-y-2.5 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3"
                    >
                      <p className="text-xs font-semibold text-[#111317]">
                        {t.family.createFamilyTitle}
                      </p>
                      <div>
                        <label
                          htmlFor="drawer-family-name"
                          className="mb-1 block text-[11px] font-medium text-[#64748B]"
                        >
                          {t.family.familyNameLabel}
                        </label>
                        <input
                          id="drawer-family-name"
                          type="text"
                          required
                          minLength={2}
                          maxLength={80}
                          value={familyName}
                          onChange={(e) => setFamilyName(e.target.value)}
                          placeholder={t.family.familyNamePlaceholder}
                          className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="drawer-family-currency"
                          className="mb-1 block text-[11px] font-medium text-[#64748B]"
                        >
                          {t.family.currencyLabel}
                        </label>
                        <select
                          id="drawer-family-currency"
                          value={familyCurrency}
                          onChange={(e) => setFamilyCurrency(e.target.value)}
                          className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                        >
                          <option value="BRL">BRL (R$)</option>
                          <option value="USD">USD ($)</option>
                          <option value="EUR">EUR (€)</option>
                        </select>
                      </div>
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setFamilyPanel('none')}
                          className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#475569] hover:bg-[#F9FAFC]"
                        >
                          {t.common.cancel}
                        </button>
                        <button
                          type="submit"
                          disabled={creatingFamily}
                          className="rounded-lg bg-[#FF5500] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                        >
                          {creatingFamily
                            ? t.family.creatingSubmitCta
                            : t.family.createSubmitCta}
                        </button>
                      </div>
                    </form>
                  ) : null}

                  {familyPanel === 'accept' ? (
                    <form
                      onSubmit={(e) => void handleAcceptInviteSubmit(e)}
                      className="space-y-2.5 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3"
                    >
                      <p className="text-xs font-semibold text-[#111317]">
                        {t.family.acceptInviteTitle}
                      </p>
                      <div>
                        <label
                          htmlFor="drawer-invite-token"
                          className="mb-1 block text-[11px] font-medium text-[#64748B]"
                        >
                          {t.family.inviteTokenLabel}
                        </label>
                        <input
                          id="drawer-invite-token"
                          type="text"
                          required
                          autoComplete="off"
                          spellCheck={false}
                          value={inviteTokenInput}
                          onChange={(e) => setInviteTokenInput(e.target.value)}
                          placeholder={t.family.inviteTokenPlaceholder}
                          className="qg-input font-num w-full rounded-lg px-2.5 py-1.5 text-xs"
                        />
                      </div>
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setInviteTokenInput('');
                            setFamilyPanel('none');
                          }}
                          className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#475569] hover:bg-[#F9FAFC]"
                        >
                          {t.common.cancel}
                        </button>
                        <button
                          type="submit"
                          disabled={acceptingInvite}
                          className="rounded-lg bg-[#FF5500] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                        >
                          {acceptingInvite
                            ? t.family.acceptingSubmitCta
                            : t.family.acceptSubmitCta}
                        </button>
                      </div>
                    </form>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>

          <hr className="border-[#E2E8F0]" />

          {/* BLOCK 2 — QUICK PREFERENCES (OPTIMISTIC SYNC) */}
          <section className="space-y-4">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
              {t.profile.quickPreferencesTitle}
            </h3>

            {/* Language Segmented Control */}
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs font-medium text-[#111317]">
                <Globe className="h-4 w-4 text-[#64748B]" />
                <span>{t.profile.languageLabel}</span>
              </div>
              <div
                role="group"
                aria-label={t.common.switchLanguageAria}
                className="inline-flex rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] p-0.5 text-xs font-semibold"
              >
                <button
                  type="button"
                  disabled={savingPrefs}
                  onClick={() => void handleLocaleChange('pt-BR')}
                  aria-pressed={locale === 'pt-BR'}
                  className={`rounded-lg px-2.5 py-1 transition-all ${
                    locale === 'pt-BR'
                      ? 'bg-[#FF5500] text-white shadow-xs'
                      : 'text-[#D9480F] hover:text-[#111317]'
                  }`}
                >
                  PT-BR
                </button>
                <button
                  type="button"
                  disabled={savingPrefs}
                  onClick={() => void handleLocaleChange('en-US')}
                  aria-pressed={locale === 'en-US'}
                  className={`rounded-lg px-2.5 py-1 transition-all ${
                    locale === 'en-US'
                      ? 'bg-[#FF5500] text-white shadow-xs'
                      : 'text-[#D9480F] hover:text-[#111317]'
                  }`}
                >
                  EN-US
                </button>
              </div>
            </div>

            {/* Hide Values Toggle Switch */}
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-medium text-[#111317]">
                  {isPrivacyMasked ? (
                    <EyeOff className="h-4 w-4 text-[#FF5500]" />
                  ) : (
                    <Eye className="h-4 w-4 text-[#64748B]" />
                  )}
                  <span>{t.profile.hideValuesLabel}</span>
                </div>
                <p className="mt-0.5 pl-6 text-[11px] text-[#64748B]">
                  {t.profile.hideValuesHint}
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={isPrivacyMasked}
                aria-label={t.profile.hideValuesLabel}
                disabled={savingPrefs}
                onClick={() => void handleHideValuesToggle()}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-[#FF5500]/30 ${
                  isPrivacyMasked ? 'bg-[#FF5500]' : 'bg-[#CBD5E1]'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                    isPrivacyMasked ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {/* Customize Home (home_modules) Collapsible */}
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC]">
              <button
                type="button"
                onClick={() => setHomeExpanded((prev) => !prev)}
                aria-expanded={homeExpanded}
                className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left"
              >
                <div className="flex items-center gap-2">
                  <LayoutGrid className="h-4 w-4 text-[#FF5500]" />
                  <div>
                    <p className="text-xs font-semibold text-[#111317]">
                      {t.profile.customizeHomeLabel}
                    </p>
                    <p className="text-[11px] text-[#64748B]">{t.profile.customizeHomeHint}</p>
                  </div>
                </div>
                {homeExpanded ? (
                  <ChevronDown className="h-4 w-4 shrink-0 text-[#64748B]" />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0 text-[#64748B]" />
                )}
              </button>

              {homeExpanded ? (
                <div className="space-y-1.5 border-t border-[#E2E8F0] p-3">
                  {homeModules.map((mod, idx) => {
                    const label = t.profile.homeModules[mod.module_id];
                    return (
                      <div
                        key={mod.module_id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-2"
                      >
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={mod.visible}
                            disabled={savingPrefs}
                            onChange={() => handleToggleModule(idx)}
                            aria-label={t.profile.toggleModuleAria(label)}
                            className="h-3.5 w-3.5 rounded accent-[#FF5500]"
                          />
                          <span
                            className={`truncate font-medium ${
                              mod.visible ? 'text-[#111317]' : 'text-[#94A3B8] line-through'
                            }`}
                          >
                            {label}
                          </span>
                        </label>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            disabled={idx === 0 || savingPrefs}
                            onClick={() => handleMoveModule(idx, -1)}
                            aria-label={t.profile.moveModuleUpAria(label)}
                            className="rounded p-1 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-25"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === homeModules.length - 1 || savingPrefs}
                            onClick={() => handleMoveModule(idx, 1)}
                            aria-label={t.profile.moveModuleDownAria(label)}
                            className="rounded p-1 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-25"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      disabled={savingPrefs}
                      onClick={handleResetHomeModules}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#FF5500] hover:text-[#D9480F]"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{t.profile.resetHomeLayout}</span>
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </section>

          <hr className="border-[#E2E8F0]" />

          {/* BLOCK 3 — ACCOUNT & SECURITY */}
          <section className="space-y-3.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
              <Shield className="h-3.5 w-3.5 text-[#94A3B8]" />
              <span>{t.profile.accountSecurityTitle}</span>
            </div>

            {/* Inline Display Name Edit */}
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[#64748B]">
                  {t.profile.displayNameLabel}
                </span>
                {!editingName ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftName(user.display_name);
                      setNameFeedback(null);
                      setEditingName(true);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#FF5500] hover:text-[#D9480F]"
                  >
                    <Pencil className="h-3 w-3" />
                    <span>{t.profile.editNameCta}</span>
                  </button>
                ) : null}
              </div>

              {editingName ? (
                <form onSubmit={(e) => void handleSaveName(e)} className="mt-2 space-y-2">
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={80}
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    aria-label={t.profile.displayNameLabel}
                    className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingName(false);
                        setNameFeedback(null);
                      }}
                      className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-medium text-[#475569] hover:bg-[#F9FAFC]"
                    >
                      {t.common.cancel}
                    </button>
                    <button
                      type="submit"
                      disabled={savingName}
                      className="rounded-lg bg-[#FF5500] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                    >
                      {savingName ? t.common.saving : t.profile.saveNameCta}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="mt-1 truncate text-xs font-semibold text-[#111317]">
                  {user.display_name}
                </p>
              )}

              {nameFeedback ? (
                <p
                  className={`mt-2 flex items-center gap-1 text-[11px] font-medium ${
                    nameFeedback.tone === 'ok' ? 'text-[#D9480F]' : 'text-[#DC2626]'
                  }`}
                >
                  {nameFeedback.tone === 'ok' ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{nameFeedback.text}</span>
                </p>
              ) : null}
            </div>

            {/* Collapsible Change Password Form */}
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC]">
              <button
                type="button"
                onClick={() => {
                  setPasswordExpanded((prev) => !prev);
                  setPasswordFeedback(null);
                }}
                aria-expanded={passwordExpanded}
                className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left"
              >
                <div className="flex items-center gap-2 text-xs font-semibold text-[#111317]">
                  <KeyRound className="h-4 w-4 text-[#FF5500]" />
                  <span>{t.profile.changePasswordTitle}</span>
                </div>
                {passwordExpanded ? (
                  <ChevronDown className="h-4 w-4 shrink-0 text-[#64748B]" />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0 text-[#64748B]" />
                )}
              </button>

              {passwordExpanded ? (
                <form
                  onSubmit={(e) => void handlePasswordSubmit(e)}
                  className="space-y-2.5 border-t border-[#E2E8F0] p-3"
                >
                  {passwordFeedback ? (
                    <div
                      role={passwordFeedback.tone === 'err' ? 'alert' : 'status'}
                      className={`flex items-start gap-1.5 rounded-lg border px-2.5 py-2 text-[11px] font-medium ${
                        passwordFeedback.tone === 'ok'
                          ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#9A3412]'
                          : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
                      }`}
                    >
                      {passwordFeedback.tone === 'ok' ? (
                        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#D9480F]" />
                      ) : (
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>{passwordFeedback.text}</span>
                    </div>
                  ) : null}

                  <div>
                    <label
                      htmlFor="drawer-current-password"
                      className="mb-1 block text-[11px] font-medium text-[#475569]"
                    >
                      {t.profile.currentPasswordLabel}
                    </label>
                    <input
                      id="drawer-current-password"
                      type={showPasswords ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="drawer-new-password"
                      className="mb-1 block text-[11px] font-medium text-[#475569]"
                    >
                      {t.profile.newPasswordLabel}
                    </label>
                    <input
                      id="drawer-new-password"
                      type={showPasswords ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={128}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="drawer-confirm-password"
                      className="mb-1 block text-[11px] font-medium text-[#475569]"
                    >
                      {t.profile.confirmPasswordLabel}
                    </label>
                    <input
                      id="drawer-confirm-password"
                      type={showPasswords ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={128}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                    />
                  </div>

                  <div className="flex items-center justify-between pt-1">
                    <button
                      type="button"
                      onClick={() => setShowPasswords((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[#64748B] hover:text-[#111317]"
                    >
                      {showPasswords ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {showPasswords ? t.auth.hidePasswordAria : t.auth.showPasswordAria}
                      </span>
                    </button>

                    <button
                      type="submit"
                      disabled={savingPassword}
                      className="rounded-lg bg-[#FF5500] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                    >
                      {savingPassword
                        ? t.profile.updatingPasswordCta
                        : t.profile.updatePasswordCta}
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          </section>
        </div>

        {/* BLOCK 4 — FOOTER (DISCREET SERVER-SIDE LOGOUT) */}
        <div className="border-t border-[#E2E8F0] bg-[#F9FAFC] px-5 py-3.5">
          <button
            type="button"
            disabled={loggingOut}
            onClick={() => void handleLogoutClick()}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#64748B] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626] disabled:opacity-60"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>{loggingOut ? t.profile.loggingOutCta : t.profile.logoutCta}</span>
          </button>
        </div>
      </div>

      {activeWorkspace?.type === 'FAMILY' ? (
        <FamilyWorkspaceModal
          isOpen={showFamilyModal}
          onClose={() => setShowFamilyModal(false)}
          workspace={activeWorkspace}
          onWorkspaceLeft={async () => {
            setShowFamilyModal(false);
            await refreshProfile();
          }}
          onRoleSelfChanged={async () => {
            await refreshProfile(activeWorkspace.id);
          }}
        />
      ) : null}
    </div>
  );
}
