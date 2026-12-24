import {
  AlertTriangle,
  CheckCircle2,
  Fingerprint,
  Laptop,
  Link2,
  LogOut,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type {
  MfaStatusResponse,
  OAuthIdentityItem,
  OAuthProvider,
  PasskeyItem,
  UserSessionItem,
} from '../api/types';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import {
  isSafeOAuthAuthorizationUrl,
  savePendingOAuthFlow,
} from '../lib/oauth-flow';
import {
  createPasskeyCredential,
  isPasskeySupported,
  PasskeyBrowserError,
} from '../lib/webauthn-browser';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import { AppleGlyph, GoogleGlyph } from './OAuthProviderIcons';
import { TotpSetupModal, type TotpModalMode } from './TotpSetupModal';

export interface SecuritySettingsSectionProps {
  isDrawerOpen: boolean;
  onModalOpenChange?: (isChildModalOpen: boolean) => void;
  onCloseDrawer: () => void;
}

type ConfirmActionState =
  | { kind: 'disable_totp' }
  | { kind: 'disable_email_mfa' }
  | { kind: 'remove_passkey'; passkey: PasskeyItem }
  | { kind: 'unlink_oauth'; provider: OAuthProvider; email: string }
  | { kind: 'logout_all' };

function formatShortDate(iso: string, locale: 'pt-BR' | 'en-US'): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(parsed);
}

function formatDateTime(iso: string, locale: 'pt-BR' | 'en-US'): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

export function SecuritySettingsSection({
  isDrawerOpen,
  onModalOpenChange,
  onCloseDrawer,
}: SecuritySettingsSectionProps) {
  const { logout } = useAuth();
  const { locale, t, formatApiError } = useI18n();

  const [loading, setLoading] = useState(false);
  const [mfaStatus, setMfaStatus] = useState<MfaStatusResponse | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [identities, setIdentities] = useState<OAuthIdentityItem[]>([]);
  const [sessions, setSessions] = useState<UserSessionItem[]>([]);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // TOTP Setup / Backup Codes Modal
  const [totpModalOpen, setTotpModalOpen] = useState(false);
  const [totpModalMode, setTotpModalMode] = useState<TotpModalMode>('setup');

  // Passkey Registration
  const [deviceLabel, setDeviceLabel] = useState('');
  const [addingPasskey, setAddingPasskey] = useState(false);

  // OAuth Linking
  const [connectingProvider, setConnectingProvider] = useState<OAuthProvider | null>(null);

  // Session revocation
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);

  // ConfirmDeleteModal state
  const [confirmAction, setConfirmAction] = useState<ConfirmActionState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const passkeySupported = isPasskeySupported();

  // Notify ProfileDrawer whenever any modal inside Security section is open
  useEffect(() => {
    onModalOpenChange?.(totpModalOpen || confirmAction !== null);
  }, [totpModalOpen, confirmAction, onModalOpenChange]);

  const loadSecurityData = useCallback(async () => {
    setLoading(true);
    try {
      const [mfaRes, passkeysRes, oauthRes, sessionsRes] = await Promise.allSettled([
        api.getMfaStatus(),
        api.listPasskeys(),
        api.listOAuthIdentities(),
        api.listSessions(),
      ]);

      if (mfaRes.status === 'fulfilled') {
        setMfaStatus(mfaRes.value);
      }
      if (passkeysRes.status === 'fulfilled') {
        setPasskeys(passkeysRes.value.passkeys);
      }
      if (oauthRes.status === 'fulfilled') {
        setIdentities(oauthRes.value.identities);
      }
      if (sessionsRes.status === 'fulfilled') {
        setSessions(sessionsRes.value.sessions);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isDrawerOpen) {
      setFeedback(null);
      setDeviceLabel('');
      setTotpModalOpen(false);
      setConfirmAction(null);
      setConfirmError(null);
      return;
    }
    void loadSecurityData();
  }, [isDrawerOpen, loadSecurityData]);

  const translatePasskeyErr = (err: unknown): string => {
    if (err instanceof PasskeyBrowserError) {
      if (err.code === 'CANCELLED') return t.iam.passkeyCancelled;
      if (err.code === 'NOT_SUPPORTED') return t.iam.passkeyNotSupported;
      if (err.code === 'INVALID_STATE') return t.iam.passkeyAlreadyRegistered;
      return t.iam.passkeyGenericFailed;
    }
    return formatApiError(err);
  };

  const getProviderLabel = (provider: OAuthProvider): string =>
    provider === 'google' ? t.iam.providerGoogle : t.iam.providerApple;

  const handleAddPasskey = async (e: FormEvent) => {
    e.preventDefault();
    if (addingPasskey || !passkeySupported) {
      return;
    }
    setFeedback(null);
    setAddingPasskey(true);
    try {
      const optsRes = await api.getPasskeyRegisterOptions();
      const credential = await createPasskeyCredential(optsRes.options);
      const trimmedLabel = deviceLabel.trim();
      await api.verifyPasskeyRegister({
        challenge_id: optsRes.challenge_id,
        ...(trimmedLabel.length > 0 ? { device_name: trimmedLabel } : {}),
        credential,
      });
      setDeviceLabel('');
      setFeedback({ tone: 'ok', text: t.iam.passkeyAddedToast });
      await loadSecurityData();
    } catch (err) {
      setFeedback({ tone: 'err', text: translatePasskeyErr(err) });
    } finally {
      setAddingPasskey(false);
    }
  };

  const handleConnectProvider = async (provider: OAuthProvider) => {
    if (connectingProvider) {
      return;
    }
    setFeedback(null);
    setConnectingProvider(provider);
    try {
      const res = await api.startOAuth(provider, { mode: 'link' });
      if (!isSafeOAuthAuthorizationUrl(res.authorization_url)) {
        setFeedback({ tone: 'err', text: t.iam.oauthUnsafeRedirectError });
        setConnectingProvider(null);
        return;
      }
      savePendingOAuthFlow({
        provider,
        mode: 'link',
        state: res.state,
      });
      window.location.assign(res.authorization_url);
    } catch (err) {
      setFeedback({ tone: 'err', text: formatApiError(err) });
      setConnectingProvider(null);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    if (revokingSessionId) {
      return;
    }
    setFeedback(null);
    setRevokingSessionId(sessionId);
    try {
      await api.revokeSession(sessionId);
      setFeedback({ tone: 'ok', text: t.iam.sessionRevokedToast });
      await loadSecurityData();
    } catch (err) {
      setFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setRevokingSessionId(null);
    }
  };

  const handleExecuteConfirm = async () => {
    if (!confirmAction || confirmBusy) {
      return;
    }
    setConfirmError(null);
    setConfirmBusy(true);
    try {
      if (confirmAction.kind === 'disable_totp') {
        await api.disableTotp();
        setConfirmAction(null);
        setFeedback({ tone: 'ok', text: t.iam.twoFactorDisabledToast });
        await loadSecurityData();
      } else if (confirmAction.kind === 'disable_email_mfa') {
        await api.disableEmailMfa();
        setConfirmAction(null);
        setFeedback({ tone: 'ok', text: t.iam.twoFactorEmailDisabledToast });
        await loadSecurityData();
      } else if (confirmAction.kind === 'remove_passkey') {
        await api.deletePasskey(confirmAction.passkey.id);
        setConfirmAction(null);
        setFeedback({ tone: 'ok', text: t.iam.passkeyRemovedToast });
        await loadSecurityData();
      } else if (confirmAction.kind === 'unlink_oauth') {
        const label = getProviderLabel(confirmAction.provider);
        await api.unlinkOAuthProvider(confirmAction.provider);
        setConfirmAction(null);
        setFeedback({ tone: 'ok', text: t.iam.disconnectSuccessToast(label) });
        await loadSecurityData();
      } else if (confirmAction.kind === 'logout_all') {
        await api.logoutAllSessions({ except_current: false });
        setConfirmAction(null);
        onCloseDrawer();
        await logout(true);
      }
    } catch (err) {
      setConfirmError(formatApiError(err));
    } finally {
      setConfirmBusy(false);
    }
  };

  const getConfirmModalCopy = () => {
    if (!confirmAction) {
      return null;
    }
    switch (confirmAction.kind) {
      case 'disable_totp':
        return {
          title: t.iam.confirmDisableTotpTitle,
          summary: t.iam.twoFactorTitle,
          impact: t.iam.confirmDisableTotpImpact,
          confirmLabel: t.iam.confirmDisableTotpCta,
          busyLabel: t.iam.confirmDisableTotpBusyCta,
        };
      case 'disable_email_mfa':
        return {
          title: t.iam.confirmDisableEmailTitle,
          summary: t.iam.twoFactorEmailActiveBadge,
          impact: t.iam.confirmDisableEmailImpact,
          confirmLabel: t.iam.twoFactorDisableEmailCta,
          busyLabel: t.iam.confirmDisableTotpBusyCta,
        };
      case 'remove_passkey':
        return {
          title: t.iam.confirmRemovePasskeyTitle,
          summary: confirmAction.passkey.device_name,
          impact: t.iam.confirmRemovePasskeyImpact,
          confirmLabel: t.iam.confirmRemovePasskeyCta,
          busyLabel: t.iam.confirmRemovePasskeyBusyCta,
        };
      case 'unlink_oauth': {
        const providerLabel = getProviderLabel(confirmAction.provider);
        return {
          title: t.iam.confirmUnlinkProviderTitle(providerLabel),
          summary: `${providerLabel} · ${confirmAction.email}`,
          impact: t.iam.confirmUnlinkProviderImpact,
          confirmLabel: t.iam.confirmUnlinkCta,
          busyLabel: t.iam.confirmUnlinkingCta,
        };
      }
      case 'logout_all':
        return {
          title: t.iam.confirmLogoutAllTitle,
          summary: t.iam.sessionsCountBadge(sessions.length),
          impact: t.iam.confirmLogoutAllImpact,
          confirmLabel: t.iam.confirmLogoutAllCta,
          busyLabel: t.iam.confirmLogoutAllBusyCta,
        };
    }
  };

  const confirmCopy = getConfirmModalCopy();
  const googleIdentity = identities.find((id) => id.provider === 'google') ?? null;
  const appleIdentity = identities.find((id) => id.provider === 'apple') ?? null;

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
          <ShieldCheck className="h-3.5 w-3.5 text-[#FF5500]" />
          <span>{t.iam.securitySectionTitle}</span>
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={() => void loadSecurityData()}
          aria-label={t.iam.securityRefreshAria}
          className="rounded-lg p-1 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-40"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-[#FF5500]' : ''}`} />
        </button>
      </div>

      {feedback ? (
        <div
          role={feedback.tone === 'err' ? 'alert' : 'status'}
          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-[11px] font-medium ${
            feedback.tone === 'ok'
              ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#9A3412]'
              : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
          }`}
        >
          {feedback.tone === 'ok' ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#D9480F]" />
          ) : (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      ) : null}

      {/* 1. TWO-FACTOR AUTHENTICATION (2FA) */}
      <div className="space-y-2.5 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[#111317]">{t.iam.twoFactorTitle}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[#64748B]">
              {mfaStatus?.totp_enabled
                ? t.iam.twoFactorEnabledDesc(mfaStatus.backup_codes_remaining)
                : t.iam.twoFactorDisabledDesc}
            </p>
          </div>
          <span
            className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
              mfaStatus?.totp_enabled
                ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                : 'border-[#E2E8F0] bg-[#F1F5F9] text-[#64748B]'
            }`}
          >
            {mfaStatus?.totp_enabled
              ? t.iam.twoFactorStatusEnabled
              : t.iam.twoFactorStatusDisabled}
          </span>
        </div>

        {mfaStatus?.totp_enabled ? (
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => {
                setFeedback(null);
                setTotpModalMode('regenerate');
                setTotpModalOpen(true);
              }}
              className="rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] px-2.5 py-1.5 text-[11px] font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1]"
            >
              {t.iam.twoFactorRegenerateCodesCta}
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmError(null);
                setConfirmAction({ kind: 'disable_totp' });
              }}
              className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#64748B] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626]"
            >
              {t.iam.twoFactorDisableCta}
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setFeedback(null);
              setTotpModalMode('setup');
              setTotpModalOpen(true);
            }}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#FF5500] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#E64D00]"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>{t.iam.twoFactorEnableCta}</span>
          </button>
        )}

        {mfaStatus?.email_enabled ? (
          <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-2">
            <span className="rounded-full border border-[#FFD8BF] bg-[#FFF0E6] px-2 py-0.5 text-[10px] font-semibold text-[#D9480F]">
              {t.iam.twoFactorEmailActiveBadge}
            </span>
            <button
              type="button"
              onClick={() => {
                setConfirmError(null);
                setConfirmAction({ kind: 'disable_email_mfa' });
              }}
              className="text-[11px] font-semibold text-[#64748B] hover:text-[#DC2626]"
            >
              {t.iam.twoFactorDisableEmailCta}
            </button>
          </div>
        ) : null}
      </div>

      {/* 2. PASSKEYS & BIOMETRICS */}
      <div className="space-y-2.5 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Fingerprint className="h-4 w-4 shrink-0 text-[#FF5500]" />
            <p className="text-xs font-semibold text-[#111317]">{t.iam.passkeysTitle}</p>
          </div>
          <span className="font-num shrink-0 rounded-full border border-[#E2E8F0] bg-white px-2 py-0.5 text-[10px] font-semibold text-[#64748B]">
            {t.iam.passkeysCountBadge(passkeys.length)}
          </span>
        </div>

        <p className="text-[11px] leading-relaxed text-[#64748B]">{t.iam.passkeysDesc}</p>

        {passkeySupported ? (
          <form onSubmit={(e) => void handleAddPasskey(e)} className="space-y-2">
            <input
              type="text"
              maxLength={100}
              value={deviceLabel}
              onChange={(e) => setDeviceLabel(e.target.value)}
              aria-label={t.iam.passkeyDeviceNameLabel}
              placeholder={t.iam.passkeyDeviceNamePlaceholder}
              className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
            />
            <button
              type="submit"
              disabled={addingPasskey}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>
                {addingPasskey ? t.iam.passkeyAddingDeviceCta : t.iam.passkeyAddDeviceCta}
              </span>
            </button>
          </form>
        ) : (
          <p className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-2 text-[11px] text-[#64748B]">
            {t.iam.passkeyUnsupportedHint}
          </p>
        )}

        {passkeys.length === 0 ? (
          <p className="text-[11px] text-[#94A3B8]">{t.iam.passkeyEmptyList}</p>
        ) : (
          <ul className="space-y-1.5">
            {passkeys.map((pk) => (
              <li
                key={pk.id}
                className="flex items-start justify-between gap-2 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-2"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="truncate text-xs font-semibold text-[#111317]">
                      {pk.device_name}
                    </p>
                    {pk.backed_up ? (
                      <span className="rounded-full border border-[#FFD8BF] bg-[#FFF0E6] px-1.5 py-0.2 text-[9px] font-semibold text-[#D9480F]">
                        {t.iam.passkeyBackedUpBadge}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-[10px] text-[#64748B]">
                    {t.iam.passkeyCreatedOn(formatShortDate(pk.created_at, locale))} ·{' '}
                    {pk.last_used_at
                      ? t.iam.passkeyLastUsedOn(formatShortDate(pk.last_used_at, locale))
                      : t.iam.passkeyNeverUsed}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmError(null);
                    setConfirmAction({ kind: 'remove_passkey', passkey: pk });
                  }}
                  aria-label={t.iam.passkeyRemoveAria(pk.device_name)}
                  className="shrink-0 rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* 3. CONNECTED ACCOUNTS (GOOGLE & APPLE) */}
      <div className="space-y-2.5 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3">
        <div className="flex items-center gap-1.5">
          <Link2 className="h-4 w-4 shrink-0 text-[#FF5500]" />
          <p className="text-xs font-semibold text-[#111317]">
            {t.iam.connectedAccountsTitle}
          </p>
        </div>
        <p className="text-[11px] leading-relaxed text-[#64748B]">
          {t.iam.connectedAccountsDesc}
        </p>

        <div className="space-y-1.5">
          {(
            [
              { provider: 'google' as const, label: t.iam.providerGoogle, identity: googleIdentity },
              { provider: 'apple' as const, label: t.iam.providerApple, identity: appleIdentity },
            ] as const
          ).map(({ provider, label, identity }) => {
            const isConnecting = connectingProvider === provider;
            return (
              <div
                key={provider}
                className="flex items-center justify-between gap-2 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[#E2E8F0] bg-[#F9FAFC] text-[#111317]">
                    {provider === 'google' ? (
                      <GoogleGlyph className="h-3.5 w-3.5" />
                    ) : (
                      <AppleGlyph className="h-3.5 w-3.5" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-[#111317]">{label}</span>
                      <span
                        className={`rounded-full border px-1.5 py-0.2 text-[9px] font-semibold ${
                          identity
                            ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                            : 'border-[#E2E8F0] bg-[#F1F5F9] text-[#64748B]'
                        }`}
                      >
                        {identity
                          ? t.iam.connectedStatusBadge
                          : t.iam.notConnectedStatusBadge}
                      </span>
                    </div>
                    {identity ? (
                      <p className="truncate text-[10px] text-[#64748B]">{identity.email}</p>
                    ) : null}
                  </div>
                </div>

                {identity ? (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmError(null);
                      setConfirmAction({
                        kind: 'unlink_oauth',
                        provider,
                        email: identity.email,
                      });
                    }}
                    className="shrink-0 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#64748B] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                  >
                    {t.iam.disconnectCta}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={connectingProvider !== null}
                    onClick={() => void handleConnectProvider(provider)}
                    className="shrink-0 rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] px-2.5 py-1 text-[11px] font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:opacity-50"
                  >
                    {isConnecting ? t.iam.connectingCta : t.iam.connectCta}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 4. ACTIVE DEVICES & SESSIONS */}
      <div className="space-y-2.5 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Laptop className="h-4 w-4 shrink-0 text-[#FF5500]" />
            <p className="text-xs font-semibold text-[#111317]">{t.iam.sessionsTitle}</p>
          </div>
          <span className="font-num shrink-0 rounded-full border border-[#E2E8F0] bg-white px-2 py-0.5 text-[10px] font-semibold text-[#64748B]">
            {t.iam.sessionsCountBadge(sessions.length)}
          </span>
        </div>

        <p className="text-[11px] leading-relaxed text-[#64748B]">{t.iam.sessionsDesc}</p>

        {sessions.length === 0 ? (
          <p className="text-[11px] text-[#94A3B8]">{t.iam.sessionsEmpty}</p>
        ) : (
          <ul className="space-y-1.5">
            {sessions.map((session) => {
              const revoking = revokingSessionId === session.id;
              return (
                <li
                  key={session.id}
                  className={`rounded-lg border px-2.5 py-2 transition-colors ${
                    session.is_current
                      ? 'border-[#FF5500] bg-[#FFF0E6]'
                      : 'border-[#E2E8F0] bg-white'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="truncate text-xs font-semibold text-[#111317]">
                          {session.device_info}
                        </p>
                        {session.is_current ? (
                          <span className="rounded-full bg-[#FF5500] px-1.5 py-0.5 text-[9px] font-semibold text-white">
                            {t.iam.sessionCurrentBadge}
                          </span>
                        ) : null}
                      </div>
                      <p className="font-num mt-0.5 text-[10px] text-[#64748B]">
                        {session.ip_address ? `${t.iam.sessionApproxIp(session.ip_address)} · ` : ''}
                        {t.iam.sessionLastActive(formatDateTime(session.last_used_at, locale))}
                      </p>
                    </div>

                    {!session.is_current ? (
                      <button
                        type="button"
                        disabled={revokingSessionId !== null}
                        onClick={() => void handleRevokeSession(session.id)}
                        className="shrink-0 rounded-lg border border-[#E2E8F0] bg-white px-2 py-1 text-[10px] font-semibold text-[#64748B] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626] disabled:opacity-50"
                      >
                        {revoking ? t.iam.sessionRevokingCta : t.iam.sessionRevokeCta}
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <button
          type="button"
          onClick={() => {
            setConfirmError(null);
            setConfirmAction({ kind: 'logout_all' });
          }}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#E2E8F0] bg-white px-3 py-1.5 text-[11px] font-semibold text-[#64748B] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626]"
        >
          <LogOut className="h-3 w-3" />
          <span>{t.iam.sessionsLogoutAllCta}</span>
        </button>
      </div>

      {/* Guided TOTP Setup / Regenerate Backup Codes Modal */}
      <TotpSetupModal
        isOpen={totpModalOpen}
        mode={totpModalMode}
        onClose={() => setTotpModalOpen(false)}
        onCompleted={async () => {
          setFeedback({
            tone: 'ok',
            text:
              totpModalMode === 'setup'
                ? t.iam.twoFactorEnabledToast
                : t.iam.twoFactorCodesRegeneratedToast,
          });
          await loadSecurityData();
        }}
      />

      {/* Destructive / Sensitive Action Confirm Modal (wired with automatic Step-Up!) */}
      <ConfirmDeleteModal
        isOpen={confirmAction !== null}
        onClose={() => {
          if (!confirmBusy) {
            setConfirmAction(null);
            setConfirmError(null);
          }
        }}
        onConfirm={handleExecuteConfirm}
        title={confirmCopy?.title ?? ''}
        itemSummary={confirmCopy?.summary}
        impactWarning={confirmCopy?.impact}
        errorMessage={confirmError}
        confirmLabel={confirmCopy?.confirmLabel}
        confirmBusyLabel={confirmCopy?.busyLabel}
        isBusy={confirmBusy}
      />
    </div>
  );
}
