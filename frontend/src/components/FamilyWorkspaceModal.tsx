import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  LogOut,
  MailPlus,
  ShieldCheck,
  Trash2,
  UserMinus,
  Users,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type {
  InviteRole,
  Workspace,
  WorkspaceInviteItem,
  WorkspaceMemberItem,
  WorkspaceRole,
} from '../api/types';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { Badge, InviteStatusBadge, RoleBadge } from './Badge';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import { Modal } from './Modal';

export interface FamilyWorkspaceModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspace: Workspace;
  onWorkspaceLeft: () => Promise<void>;
  onRoleSelfChanged: () => Promise<void>;
}

type ModalTab = 'members' | 'invites';

const EXPIRATION_HOURS_OPTIONS = [24, 72, 168] as const;

function getInitials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || 'QG'
  );
}

function isoTimestampToDate(ts: string): string {
  return ts.length >= 10 ? ts.slice(0, 10) : ts;
}

export function FamilyWorkspaceModal({
  isOpen,
  onClose,
  workspace,
  onWorkspaceLeft,
  onRoleSelfChanged,
}: FamilyWorkspaceModalProps) {
  const { user } = useAuth();
  const { t, formatDate, formatApiError } = useI18n();

  const isOwner = workspace.role === 'OWNER';

  const [activeTab, setActiveTab] = useState<ModalTab>('members');
  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [invites, setInvites] = useState<WorkspaceInviteItem[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [loadingInvites, setLoadingInvites] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Member & Invite ConfirmDeleteModal targets
  const [updatingUserId, setUpdatingUserId] = useState<string | null>(null);
  const [removeMemberTarget, setRemoveMemberTarget] = useState<WorkspaceMemberItem | null>(null);
  const [removingMember, setRemovingMember] = useState(false);
  const [revokeInviteTarget, setRevokeInviteTarget] = useState<WorkspaceInviteItem | null>(null);
  const [revokingInvite, setRevokingInvite] = useState(false);
  const [confirmModalError, setConfirmModalError] = useState<string | null>(null);

  // Invite creation
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<InviteRole>('PARTNER');
  const [expiresInHours, setExpiresInHours] = useState<number>(72);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [createdToken, setCreatedToken] = useState<{
    token: string;
    email: string;
  } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  const loadMembers = useCallback(async () => {
    setLoadingMembers(true);
    try {
      const res = await api.listWorkspaceMembers(workspace.id);
      setMembers(res.members);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingMembers(false);
    }
  }, [workspace.id, formatApiError]);

  const loadInvites = useCallback(async () => {
    if (!isOwner) {
      setInvites([]);
      return;
    }
    setLoadingInvites(true);
    try {
      const res = await api.listWorkspaceInvites(workspace.id);
      setInvites(res.invites);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingInvites(false);
    }
  }, [workspace.id, isOwner, formatApiError]);

  useEffect(() => {
    if (!isOpen) {
      // Clear sensitive one-time invite token from memory immediately on close
      setCreatedToken(null);
      setCopiedToken(false);
      setRemoveMemberTarget(null);
      setRevokeInviteTarget(null);
      setConfirmModalError(null);
      setErrorMsg(null);
      setSuccessMsg(null);
      return;
    }

    setActiveTab('members');
    setErrorMsg(null);
    setSuccessMsg(null);
    setRemoveMemberTarget(null);
    setRevokeInviteTarget(null);
    setConfirmModalError(null);
    void loadMembers();
    if (isOwner) {
      void loadInvites();
    }
  }, [isOpen, isOwner, loadMembers, loadInvites]);

  const ownerCount = useMemo(
    () => members.filter((m) => m.role === 'OWNER').length,
    [members],
  );

  const pendingInvitesCount = useMemo(
    () => invites.filter((inv) => inv.status === 'PENDING').length,
    [invites],
  );

  const handleRoleChange = async (member: WorkspaceMemberItem, nextRole: WorkspaceRole) => {
    if (member.role === nextRole) {
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    setUpdatingUserId(member.user_id);
    try {
      const res = await api.updateWorkspaceMemberRole(workspace.id, member.user_id, {
        role: nextRole,
      });
      setMembers((prev) =>
        prev.map((m) => (m.user_id === member.user_id ? res.member : m)),
      );
      setSuccessMsg(t.family.memberRoleUpdatedToast);
      if (user && member.user_id === user.id) {
        await onRoleSelfChanged();
      }
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setUpdatingUserId(null);
    }
  };

  const handleConfirmRemoveMember = async () => {
    if (!removeMemberTarget) {
      return;
    }
    setConfirmModalError(null);
    setSuccessMsg(null);
    setRemovingMember(true);
    try {
      const isSelf = user?.id === removeMemberTarget.user_id;
      if (isSelf) {
        await api.leaveFamily(workspace.id);
      } else {
        await api.revokeWorkspaceMember(workspace.id, removeMemberTarget.user_id);
      }
      const removedId = removeMemberTarget.user_id;
      setRemoveMemberTarget(null);
      if (isSelf) {
        await onWorkspaceLeft();
        return;
      }
      setMembers((prev) => prev.filter((m) => m.user_id !== removedId));
      setSuccessMsg(t.family.memberRemovedToast);
    } catch (err) {
      setConfirmModalError(formatApiError(err));
    } finally {
      setRemovingMember(false);
    }
  };

  const handleCreateInvite = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const trimmedEmail = inviteEmail.trim().toLowerCase();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setErrorMsg(t.family.errInviteEmailRequired);
      return;
    }

    setCreatingInvite(true);
    try {
      const res = await api.createWorkspaceInvite(workspace.id, {
        email: trimmedEmail,
        role: inviteRole,
        expires_in_hours: expiresInHours,
      });
      setCreatedToken({
        token: res.invite_token,
        email: res.invite.invitee_email,
      });
      setCopiedToken(false);
      setInviteEmail('');
      setInvites((prev) => [res.invite, ...prev.filter((i) => i.id !== res.invite.id)]);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleCopyToken = async () => {
    if (!createdToken) {
      return;
    }
    try {
      await navigator.clipboard.writeText(createdToken.token);
      setCopiedToken(true);
    } catch {
      // Clipboard API may be unavailable in restricted contexts; token remains selectable
    }
  };

  const handleConfirmRevokeInvite = async () => {
    if (!revokeInviteTarget) {
      return;
    }
    setConfirmModalError(null);
    setSuccessMsg(null);
    setRevokingInvite(true);
    try {
      const inviteId = revokeInviteTarget.id;
      await api.revokeWorkspaceInvite(workspace.id, inviteId);
      setRevokeInviteTarget(null);
      setInvites((prev) =>
        prev.map((inv) => (inv.id === inviteId ? { ...inv, status: 'REVOKED' } : inv)),
      );
      setSuccessMsg(t.family.inviteRevokedToast);
    } catch (err) {
      setConfirmModalError(formatApiError(err));
    } finally {
      setRevokingInvite(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.family.modalTitle}
      subtitle={t.family.modalSubtitle(workspace.name, workspace.default_currency)}
      maxWidthClass="max-w-2xl"
    >
      <div className="space-y-5">
        {/* Tabs */}
        <div className="flex items-center gap-2 border-b border-[#E2E8F0]">
          <button
            type="button"
            onClick={() => {
              setActiveTab('members');
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`relative inline-flex items-center gap-1.5 px-3 pb-2.5 text-xs font-semibold transition-colors ${
              activeTab === 'members'
                ? 'text-[#111317]'
                : 'text-[#64748B] hover:text-[#111317]'
            }`}
          >
            <Users className="h-3.5 w-3.5 text-[#FF5500]" />
            <span>{t.family.membersTab(members.length)}</span>
            {activeTab === 'members' ? (
              <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-[#FF5500]" />
            ) : null}
          </button>

          {isOwner ? (
            <button
              type="button"
              onClick={() => {
                setActiveTab('invites');
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
              className={`relative inline-flex items-center gap-1.5 px-3 pb-2.5 text-xs font-semibold transition-colors ${
                activeTab === 'invites'
                  ? 'text-[#111317]'
                  : 'text-[#64748B] hover:text-[#111317]'
              }`}
            >
              <MailPlus className="h-3.5 w-3.5 text-[#FF5500]" />
              <span>{t.family.invitesTab(pendingInvitesCount)}</span>
              {activeTab === 'invites' ? (
                <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-[#FF5500]" />
              ) : null}
            </button>
          ) : null}
        </div>

        {/* Feedback banners */}
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {successMsg ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-2.5 text-xs text-[#D9480F]"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{successMsg}</span>
          </div>
        ) : null}

        {/* TAB 1: MEMBERS */}
        {activeTab === 'members' ? (
          <div className="space-y-3">
            {loadingMembers && members.length === 0 ? (
              <div className="qg-well flex h-32 items-center justify-center rounded-xl text-xs text-[#64748B]">
                {t.family.loadingMembers}
              </div>
            ) : (
              <div className="space-y-2">
                {members.map((member) => {
                  const isSelf = user?.id === member.user_id;
                  const isSoleOwnerWithOthers =
                    member.role === 'OWNER' && ownerCount <= 1 && members.length > 1;
                  const canRemove =
                    !isSoleOwnerWithOthers && ((isOwner && !isSelf) || isSelf);
                  const isUpdating = updatingUserId === member.user_id;

                  return (
                    <div
                      key={member.user_id}
                      className="qg-well flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-3"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#FFD8BF] bg-[#FFF0E6] font-display text-xs font-bold text-[#D9480F]">
                          {getInitials(member.display_name)}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate text-xs font-semibold text-[#111317]">
                              {member.display_name}
                            </p>
                            {isSelf ? (
                              <Badge tone="orange">{t.family.youBadge}</Badge>
                            ) : null}
                            {!isOwner ? <RoleBadge role={member.role} /> : null}
                          </div>
                          <p className="truncate text-[11px] text-[#64748B]">
                            {member.email} · {t.family.joinedOn(formatDate(isoTimestampToDate(member.joined_at)))}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {isOwner ? (
                          <select
                            aria-label={t.family.roleSelectAria(member.display_name)}
                            value={member.role}
                            disabled={isUpdating || removingMember}
                            onChange={(e) =>
                              void handleRoleChange(member, e.target.value as WorkspaceRole)
                            }
                            className="qg-input rounded-lg px-2.5 py-1.5 text-xs font-medium"
                          >
                            <option value="OWNER">{t.enums.role.OWNER}</option>
                            <option value="PARTNER">{t.enums.role.PARTNER}</option>
                            <option value="VIEWER">{t.enums.role.VIEWER}</option>
                          </select>
                        ) : null}

                        {canRemove ? (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmModalError(null);
                              setRemoveMemberTarget(member);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#475569] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                          >
                            {isSelf ? (
                              <LogOut className="h-3 w-3" />
                            ) : (
                              <UserMinus className="h-3 w-3" />
                            )}
                            <span>
                              {isSelf
                                ? t.family.leaveWorkspaceCta
                                : t.family.removeMemberCta}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex items-center gap-2 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3 py-2 text-[11px] text-[#64748B]">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#FF5500]" />
              <span>{t.family.lastOwnerInfo}</span>
            </div>
          </div>
        ) : null}

        {/* TAB 2: INVITES (OWNER ONLY) */}
        {activeTab === 'invites' && isOwner ? (
          <div className="space-y-5">
            {/* One-Time Token Highlight Banner */}
            {createdToken ? (
              <div
                role="status"
                className="space-y-3 rounded-2xl border-2 border-[#FF5500] bg-[#FFF0E6] p-4"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5500]" />
                    <div>
                      <p className="text-xs font-bold text-[#111317]">
                        {t.family.oneTimeTokenTitle} · {createdToken.email}
                      </p>
                      <p className="mt-0.5 text-[11px] text-[#D9480F]">
                        {t.family.oneTimeTokenNotice}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <code className="font-num min-w-0 flex-1 break-all rounded-xl border border-[#FFD8BF] bg-white px-3 py-2 text-xs font-semibold text-[#111317] select-all">
                    {createdToken.token}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyToken()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
                  >
                    {copiedToken ? (
                      <>
                        <Check className="h-3.5 w-3.5" />
                        <span>{t.family.copiedTokenCta}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        <span>{t.family.copyTokenCta}</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCreatedToken(null);
                      setCopiedToken(false);
                    }}
                    className="rounded-xl border border-[#FFD8BF] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:text-[#111317]"
                  >
                    {t.family.dismissTokenCta}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Create Invite Form */}
            <form
              onSubmit={(e) => void handleCreateInvite(e)}
              className="qg-well space-y-3 rounded-2xl p-4"
            >
              <h3 className="text-xs font-semibold text-[#111317]">
                {t.family.inviteFormTitle}
              </h3>

              <div className="grid gap-3 sm:grid-cols-12">
                <div className="sm:col-span-6">
                  <label
                    htmlFor="family-invite-email"
                    className="mb-1 block text-[11px] font-medium text-[#64748B]"
                  >
                    {t.family.inviteEmailLabel}
                  </label>
                  <input
                    id="family-invite-email"
                    type="email"
                    required
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder={t.family.inviteEmailPlaceholder}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  />
                </div>

                <div className="sm:col-span-3">
                  <label
                    htmlFor="family-invite-role"
                    className="mb-1 block text-[11px] font-medium text-[#64748B]"
                  >
                    {t.family.inviteRoleLabel}
                  </label>
                  <select
                    id="family-invite-role"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as InviteRole)}
                    className="qg-input w-full rounded-xl px-2.5 py-2 text-xs"
                  >
                    <option value="PARTNER">{t.enums.role.PARTNER}</option>
                    <option value="VIEWER">{t.enums.role.VIEWER}</option>
                  </select>
                </div>

                <div className="sm:col-span-3">
                  <label
                    htmlFor="family-invite-expires"
                    className="mb-1 block text-[11px] font-medium text-[#64748B]"
                  >
                    {t.family.expiresInLabel}
                  </label>
                  <select
                    id="family-invite-expires"
                    value={expiresInHours}
                    onChange={(e) => setExpiresInHours(Number.parseInt(e.target.value, 10))}
                    className="qg-input w-full rounded-xl px-2.5 py-2 text-xs"
                  >
                    {EXPIRATION_HOURS_OPTIONS.map((hrs) => (
                      <option key={hrs} value={hrs}>
                        {t.family.expiresHoursOption(hrs)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={creatingInvite}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                >
                  <MailPlus className="h-3.5 w-3.5" />
                  <span>
                    {creatingInvite ? t.family.creatingInviteCta : t.family.createInviteCta}
                  </span>
                </button>
              </div>
            </form>

            {/* Invites List */}
            <div className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
                {t.family.invitesListTitle}
              </h3>

              {loadingInvites && invites.length === 0 ? (
                <div className="qg-well flex h-24 items-center justify-center rounded-xl text-xs text-[#64748B]">
                  {t.family.loadingInvites}
                </div>
              ) : invites.length === 0 ? (
                <div className="qg-well flex h-24 items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                  {t.family.noInvitesYet}
                </div>
              ) : (
                <div className="space-y-2">
                  {invites.map((inv) => (
                    <div
                      key={inv.id}
                      className="qg-well flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="truncate text-xs font-semibold text-[#111317]">
                            {inv.invitee_email}
                          </p>
                          <RoleBadge role={inv.role} />
                          <InviteStatusBadge status={inv.status} />
                        </div>
                        <p className="mt-0.5 text-[11px] text-[#64748B]">
                          {t.family.expiresOn(formatDate(isoTimestampToDate(inv.expires_at)))}
                        </p>
                      </div>

                      {inv.status === 'PENDING' ? (
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmModalError(null);
                            setRevokeInviteTarget(inv);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#475569] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>{t.family.revokeInviteCta}</span>
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>

      <ConfirmDeleteModal
        isOpen={Boolean(removeMemberTarget)}
        onClose={() => {
          setRemoveMemberTarget(null);
          setConfirmModalError(null);
        }}
        onConfirm={handleConfirmRemoveMember}
        title={
          removeMemberTarget && user?.id === removeMemberTarget.user_id
            ? t.confirmDelete.leaveFamilyTitle
            : t.confirmDelete.removeMemberTitle
        }
        itemSummary={
          removeMemberTarget
            ? `${removeMemberTarget.display_name} (${removeMemberTarget.email})`
            : null
        }
        impactWarning={
          removeMemberTarget && user?.id === removeMemberTarget.user_id
            ? t.confirmDelete.leaveFamilyImpact
            : t.confirmDelete.removeMemberImpact
        }
        errorMessage={confirmModalError}
        confirmLabel={
          removeMemberTarget && user?.id === removeMemberTarget.user_id
            ? t.family.confirmLeaveCta
            : t.family.confirmRemoveCta
        }
        confirmBusyLabel={
          removeMemberTarget && user?.id === removeMemberTarget.user_id
            ? t.family.leavingCta
            : t.family.removingCta
        }
        isBusy={removingMember}
      />

      <ConfirmDeleteModal
        isOpen={Boolean(revokeInviteTarget)}
        onClose={() => {
          setRevokeInviteTarget(null);
          setConfirmModalError(null);
        }}
        onConfirm={handleConfirmRevokeInvite}
        title={t.confirmDelete.revokeInviteTitle}
        itemSummary={revokeInviteTarget ? revokeInviteTarget.invitee_email : null}
        impactWarning={t.confirmDelete.revokeInviteImpact}
        errorMessage={confirmModalError}
        confirmLabel={t.family.revokeInviteCta}
        confirmBusyLabel={t.family.revokingInviteCta}
        isBusy={revokingInvite}
      />
    </Modal>
  );
}
