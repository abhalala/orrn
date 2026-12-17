import { isPinRole, mayHandOutRole } from "@orrn/domain";
import { COMPANY_ROLES, useT, type CompanyRole } from "@orrn/i18n";
import { Badge } from "@orrn/ui/components/badge";
import { Button } from "@orrn/ui/components/button";
import { EmptyState } from "@orrn/ui/components/empty-state";
import { Field, TextInput } from "@orrn/ui/components/field";
import { FormActions } from "@orrn/ui/components/form-actions";
import { HowToButton } from "@orrn/ui/components/how-to-button";
import { NativeSelect } from "@orrn/ui/components/native-select";
import { ResponsiveList, type ResponsiveListColumn } from "@orrn/ui/components/responsive-list";
import { Dialog } from "@orrn/ui/components/dialog";
import { Sheet } from "@orrn/ui/components/sheet";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppRouter } from "@orrn/server/routers/index";
import type { inferRouterOutputs } from "@trpc/server";
import { Copy, UserPlus } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { accessErrorKey } from "@/features/auth/auth-errors";
import { PortalLoginsSection } from "@/features/portal/staff-logins";
import { useCompanyWhen } from "@/features/stock/use-company-when";
import { Can } from "@/shared/components/can";
import { useMe } from "@/shared/lib/me";
import { requestIdFor } from "@/features/dispatch/request-key";
import { useOnceMutation } from "@/shared/lib/once-mutation";
import { trpc } from "@/shared/utils/trpc";

import { OperatorPinSheet } from "./operator-pin";
import { MemberAssign } from "./member-assign";
import { MemberPhone } from "./member-phone";
import { invitableRoles, isExpired, validEmail } from "./model";

type Outputs = inferRouterOutputs<AppRouter>;
type Member = Outputs["company"]["membersList"][number];
type Invite = Outputs["invite"]["list"][number];

/**
 * Team: members with their role, pending invites (Resend makes a new link and sends it again,
 * `invite.resend`), the invite sheet (`invite.create`, `member.invite`), and per member a role change
 * (`member.updateRole`) and removal (`member.remove`). Only an owner may touch an owner row, and
 * nobody changes or removes their own row. Party logins (portal.manage) are listed below the invites.
 */
export function TeamTab() {
  const { t } = useT();
  const when = useCompanyWhen();
  const { data: me } = useMe();
  const members = useQuery(trpc.company.membersList.queryOptions());
  const invites = useQuery(trpc.invite.list.queryOptions());
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteLink, setInviteLink] = useState<InviteLinkView | null>(null);
  const [roleFor, setRoleFor] = useState<Member | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [pinFor, setPinFor] = useState<Member | "new" | null>(null);
  // The server refuses a PIN where the plant does not take one, so no button there.
  const pinsOn = me?.company?.settings.pinLogin === true && me.company.requireStrongSignIn !== true;

  const memberColumns: ResponsiveListColumn<Member>[] = [
    {
      key: "name",
      header: t("settings.team.name"),
      cell: (m) => (
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-semibold break-words">{m.user.name || m.user.email}</span>
          {m.pin?.locked ? <Badge tone="warning">{t("settings.team.pin.locked")}</Badge> : null}
          {m.userId === me?.user.id ? <Badge tone="neutral">{t("settings.team.you")}</Badge> : null}
        </span>
      ),
    },
    { key: "email", header: t("settings.team.email"), cell: (m) => <span className="break-all">{m.user.email}</span> },
    {
      key: "role",
      header: t("settings.team.role"),
      cell: (m) => <Badge tone={m.role === "owner" || m.role === "admin" ? "brand" : "neutral"}>{t(`roles.${m.role}`)}</Badge>,
    },
    {
      key: "assign",
      header: `${t("adm.kindOne.department")} / ${t("adm.kindOne.designation")}`,
      cell: (m) => <MemberAssign member={m} name={m.user.name || m.user.email} />,
    },
    {
      key: "phone",
      header: t("settings.team.phone"),
      cell: (m) => <MemberPhone member={m} name={m.user.name || m.user.email} locked={m.role === "owner" && me?.company?.role !== "owner"} />,
    },
    { key: "joined", header: t("settings.team.joined"), hideOnPhone: true, cell: (m) => <span className="whitespace-nowrap">{when(m.createdAt)}</span> },
    {
      key: "actions",
      header: t("settings.team.actions"),
      headerHidden: true,
      cell: (m) => <MemberActions member={m} onChangeRole={() => setRoleFor(m)} onRemove={() => setRemoving(m)} onSetPin={pinsOn && isPinRole(m.role) ? () => setPinFor(m) : null} />,
    },
  ];

  const inviteColumns: ResponsiveListColumn<Invite>[] = [
    {
      key: "email",
      header: t("settings.team.email"),
      cell: (i) => (
        <span className="flex min-w-0 flex-col gap-1">
          <span className="font-semibold break-all">{i.email}</span>
          {claimWaits(i) ? (
            <span className="text-[13px] leading-5 font-semibold break-words text-tone-amber-ink" data-testid="invite-claim">
              {t("settings.team.claim.waiting", { email: i.claimEmail ?? "" })}
            </span>
          ) : null}
        </span>
      ),
    },
    { key: "role", header: t("settings.team.role"), cell: (i) => <Badge tone="neutral">{t(`roles.${i.role}`)}</Badge> },
    {
      key: "expires",
      header: t("settings.team.linkColumn"),
      cell: (i) =>
        isExpired(i.expiresAt) ? (
          <span className="text-muted-foreground">{t("settings.team.expired")}</span>
        ) : (
          <span className="whitespace-nowrap">{t("settings.team.expires", { date: when(i.expiresAt) })}</span>
        ),
    },
    {
      key: "revoke",
      header: t("settings.team.actions"),
      headerHidden: true,
      cell: (i) => (
        <div className="flex flex-wrap gap-2">
          {/* The server's own rule: only an owner confirms or resends an owner's invite. */}
          {claimWaits(i) && mayHandOutRole(me?.company?.role, i.role) ? <ConfirmClaim invite={i} /> : null}
          {mayHandOutRole(me?.company?.role, i.role) ? <ResendInvite invite={i} onResent={setInviteLink} /> : null}
          <RevokeInvite invite={i} />
        </div>
      ),
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="settings-team">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 text-[17px] font-semibold">{t("settings.team.members")}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <HowToButton slug="invite-member" />
          <Can
            do="member.invite"
            fallback={<p className="m-0 text-[13px] text-muted-foreground" data-testid="team-read-only">{t("settings.team.readOnly")}</p>}
          >
            {pinsOn ? (
              <Button variant="secondary" onClick={() => setPinFor("new")} aria-haspopup="dialog" data-testid="operator-add">
                {t("settings.team.pin.add")}
              </Button>
            ) : null}
            <Button onClick={() => setInviteOpen(true)} aria-haspopup="dialog" data-testid="invite-open">
              <UserPlus aria-hidden="true" strokeWidth={2} />
              {t("settings.team.invite")}
            </Button>
          </Can>
        </div>
      </div>

      <ResponsiveList
        rows={members.data ?? []}
        loading={members.isPending}
        label={t("settings.team.members")}
        rowKey={(m) => m.id}
        columns={memberColumns}
        empty={
          members.isError ? (
            <EmptyState
              title={t("settings.team.loadFailed")}
              action={
                <Button variant="secondary" onClick={() => void members.refetch()}>
                  {t("common.retry")}
                </Button>
              }
            />
          ) : (
            <EmptyState title={t("settings.team.empty")} />
          )
        }
      />

      <section aria-labelledby="pending-invites" className="flex min-w-0 flex-col gap-3">
        <h2 id="pending-invites" className="m-0 text-[17px] font-semibold">
          {t("settings.team.pending")}
        </h2>
        <ResponsiveList
          rows={invites.data ?? []}
          loading={invites.isPending}
          label={t("settings.team.pending")}
          rowKey={(i) => i.id}
          columns={inviteColumns}
          empty={<EmptyState title={invites.isError ? t("settings.team.loadFailed") : t("settings.team.pendingEmpty")} />}
        />
      </section>

      <PortalLoginsSection />

      <Can do="member.invite">
        <InviteSheet open={inviteOpen} onOpenChange={setInviteOpen} onInvited={setInviteLink} />
        <InviteLinkDialog link={inviteLink} onClose={() => setInviteLink(null)} />
      </Can>
      <Can do="member.pin">
        <OperatorPinSheet open={pinFor !== null} member={pinFor === "new" ? null : pinFor} onClose={() => setPinFor(null)} />
      </Can>
      <Can do="member.updateRole">
        <RoleSheet member={roleFor} onClose={() => setRoleFor(null)} />
      </Can>
      <Can do="member.remove">
        <RemoveDialog member={removing} onClose={() => setRemoving(null)} />
      </Can>
    </div>
  );
}

function RevokeInvite({ invite }: { invite: Invite }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const revoke = useOnceMutation(
    trpc.invite.revoke.mutationOptions({
      onSuccess: () => {
        toast.success(t("settings.team.revoked"));
        void queryClient.invalidateQueries({ queryKey: trpc.invite.list.queryKey() });
      },
    }),
  );
  return (
    <Can do="member.invite">
      <Button
        variant="secondary"
        loading={revoke.isPending}
        aria-label={`${t("settings.team.revoke")}: ${invite.email}`}
        onClick={() => revoke.mutate({ inviteId: invite.id })}
      >
        {t("settings.team.revoke")}
      </Button>
    </Can>
  );
}

/** A different Google account opened this invite and the link still works: an admin can confirm it. */
const claimWaits = (invite: Invite) => Boolean(invite.claimEmail) && !isExpired(invite.expiresAt);

/**
 * "Confirm email" on an invite opened with a different Google account (`invite.confirmEmail`). The dialog
 * keeps the email it opened with, so what is confirmed is what was read, even if the list changes behind it.
 */
function ConfirmClaim({ invite }: { invite: Invite }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState<string | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: trpc.invite.list.queryKey() });
  const confirm = useOnceMutation(
    trpc.invite.confirmEmail.mutationOptions({
      onSuccess: () => {
        toast.success(t("settings.team.claim.done"));
        setEmail(null);
        refresh();
      },
      onError: (e) => {
        toast.error(t(accessErrorKey(e, "settings.team.claim.failed")));
        setEmail(null);
        refresh();
      },
    }),
  );
  return (
    <Can do="member.invite">
      <Button
        aria-haspopup="dialog"
        aria-label={`${t("settings.team.claim.button")}: ${invite.claimEmail ?? ""}`}
        data-testid="invite-claim-open"
        onClick={() => setEmail(invite.claimEmail)}
      >
        {t("settings.team.claim.button")}
      </Button>
      <Dialog
        open={email !== null}
        onOpenChange={(o) => !o && setEmail(null)}
        title={t("settings.team.claim.title", { email: email ?? "" })}
        actions={
          <>
            <Button variant="secondary" onClick={() => setEmail(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              loading={confirm.isPending}
              data-testid="invite-claim-confirm"
              onClick={() => email && confirm.mutate({ inviteId: invite.id, email })}
            >
              {t("settings.team.claim.confirm")}
            </Button>
          </>
        }
      >
        <div className="flex min-w-0 flex-col gap-3 text-[15px] leading-6 [overflow-wrap:anywhere]">
          <p className="m-0">{t("settings.team.claim.body", { invited: invite.email })}</p>
          <p className="m-0">{t("settings.team.claim.effect", { role: t(`roles.${invite.role}`), invited: invite.email })}</p>
        </div>
      </Dialog>
    </Can>
  );
}

/**
 * "Resend" on a pending invite, expired or not (plan 2026-11-18, Task 8): a new link replaces the old
 * one (only its hash is stored, so the old one cannot be shown), the email goes again, and the dialog
 * shows the new link to copy and says whether the email went.
 */
function ResendInvite({ invite, onResent }: { invite: Invite; onResent(link: InviteLinkView): void }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const resend = useOnceMutation(
    trpc.invite.resend.mutationOptions({
      onSuccess: (res) => {
        onResent({ email: invite.email, link: res.link, emailSent: res.emailSent, expiresAt: res.expiresAt, resent: true });
        void queryClient.invalidateQueries({ queryKey: trpc.invite.list.queryKey() });
      },
      onError: (e) => toast.error(t(accessErrorKey(e, "settings.team.resendFailed"))),
    }),
  );
  return (
    <Can do="member.invite">
      <Button
        variant="secondary"
        loading={resend.isPending}
        aria-label={`${t("settings.team.resend")}: ${invite.email}`}
        data-testid="invite-resend"
        onClick={() => resend.mutate({ inviteId: invite.id })}
      >
        {t("settings.team.resend")}
      </Button>
    </Can>
  );
}

/** What `invite.create` (and `invite.resend`) hands back for the inviter to pass on (M3, final explore). */
type InviteLinkView = { email: string; link: string; emailSent: boolean; expiresAt: Date | string; resent?: boolean };

/**
 * The invite link, to copy and send by hand. Shown at once when the email did not go (the invite
 * is saved either way, and email is unreliable), and from the "Show link" toast when it did.
 */
function InviteLinkDialog({ link, onClose }: { link: InviteLinkView | null; onClose(): void }) {
  const { t } = useT();
  const when = useCompanyWhen();
  return (
    <Dialog
      open={link !== null}
      onOpenChange={(o) => !o && onClose()}
      title={t(link?.resent ? "settings.team.inviteLink.resentTitle" : "settings.team.inviteLink.title", { email: link?.email ?? "" })}
      actions={<Button onClick={onClose}>{t("common.done")}</Button>}
    >
      {link ? (
        <div className="flex min-w-0 flex-col gap-3" data-testid="member-invite-link">
          <p
            role="status"
            className={
              link.emailSent
                ? "m-0 rounded-input bg-tone-green-tint px-3 py-2 text-[14px] font-semibold text-tone-green-ink"
                : "m-0 rounded-input bg-tone-amber-tint px-3 py-2 text-[14px] font-semibold text-tone-amber-ink"
            }
          >
            {link.emailSent ? t("settings.team.inviteLink.sent", { email: link.email }) : t("settings.team.inviteLink.notSent")}
          </p>
          <p className="m-0 text-[13px] font-medium text-muted-foreground">{t("settings.team.inviteLink.link")}</p>
          <p className="m-0 rounded-input border border-border bg-surface-sunken px-3 py-2 font-mono text-[13px] [overflow-wrap:anywhere]" data-testid="member-invite-url">
            {link.link}
          </p>
          <Button
            variant="secondary"
            className="self-start"
            onClick={() => {
              void navigator.clipboard
                ?.writeText(link.link)
                .then(() => toast.success(t("settings.team.inviteLink.copied")))
                .catch(() => {});
            }}
          >
            <Copy aria-hidden="true" strokeWidth={2} />
            {t("settings.team.inviteLink.copy")}
          </Button>
          <p className="m-0 text-[13px] leading-5 text-muted-foreground">
            {t("settings.team.inviteLink.expires", { date: when(link.expiresAt) })}
            {link.resent ? ` ${t("settings.team.inviteLink.oldLinkDead")}` : ""}
          </p>
          {/* The invite page never joins on load, so a chat app fetching the link for its preview is harmless. */}
          <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("settings.team.inviteLink.previews")}</p>
        </div>
      ) : null}
    </Dialog>
  );
}

function InviteSheet({ open, onOpenChange, onInvited }: { open: boolean; onOpenChange(open: boolean): void; onInvited(link: InviteLinkView): void }) {
  const { t } = useT();
  const { data: me } = useMe();
  const queryClient = useQueryClient();
  const roles = invitableRoles(me?.company?.role, COMPANY_ROLES);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<CompanyRole>("viewer");
  const [error, setError] = useState<string | undefined>();

  const request = useRef<{ id: string; body: string } | null>(null);
  const invite = useOnceMutation(
    trpc.invite.create.mutationOptions({
      onSuccess: (res) => {
        const view: InviteLinkView = { email: res.email, link: res.link, emailSent: res.emailSent, expiresAt: res.expiresAt };
        // M3: "Invite sent" only when the email went; otherwise the link opens at once to copy.
        if (res.emailSent) {
          toast.success(t("settings.team.inviteSent", { email: res.email }), {
            action: { label: t("settings.team.inviteLink.show"), onClick: () => onInvited(view) },
          });
        } else {
          onInvited(view);
        }
        void queryClient.invalidateQueries({ queryKey: trpc.invite.list.queryKey() });
        request.current = null;
        setEmail("");
        setError(undefined);
        onOpenChange(false);
      },
      onError: (e) => setError(t(accessErrorKey(e, "settings.team.inviteFailed"))),
    }),
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!validEmail(email)) {
      setError(t("errors.invalidEmail"));
      return;
    }
    setError(undefined);
    // One replay key per request (final fixes 5, M4): the same invite sent again makes no second one.
    request.current = requestIdFor(request.current, { email: email.trim().toLowerCase(), role });
    invite.mutate({ email: email.trim(), role, clientMutationId: request.current.id });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={t("settings.team.inviteTitle")}
      footer={
        <FormActions sticky={false}>
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="invite-form" loading={invite.isPending}>
            {t("settings.team.sendInvite")}
          </Button>
        </FormActions>
      }
    >
      <form id="invite-form" onSubmit={submit} className="flex min-w-0 flex-col gap-4" noValidate>
        <Field label={t("settings.team.email")} error={error}>
          <TextInput
            type="email"
            value={email}
            onChangeText={(next) => {
              setEmail(next);
              if (error) setError(undefined);
            }}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            inputMode="email"
            data-testid="invite-email"
          />
        </Field>
        <Field id="invite-role-select" label={t("settings.team.role")} hint={t(`settings.team.roleHints.${role}`)}>
          <NativeSelect id="invite-role-select" value={role} onChange={(e) => setRole(e.target.value as CompanyRole)} data-testid="invite-role">
            {roles.map((r) => (
              <option key={r} value={r}>
                {t(`roles.${r}`)}
              </option>
            ))}
          </NativeSelect>
        </Field>
      </form>
    </Sheet>
  );
}

/** Role and Remove buttons for one member. Hidden on your own row, and on an owner's row unless you are an owner. */
function MemberActions({ member, onChangeRole, onRemove, onSetPin }: { member: Member; onChangeRole(): void; onRemove(): void; onSetPin: (() => void) | null }) {
  const { t } = useT();
  const { data: me } = useMe();
  if (member.userId === me?.user.id) return null;
  const name = member.user.name || member.user.email;
  if (member.role === "owner" && me?.company?.role !== "owner") {
    return <span className="text-[13px] text-muted-foreground">{t("settings.team.ownerLocked")}</span>;
  }
  return (
    <div className="flex flex-wrap gap-2">
      {onSetPin ? (
        <Can do="member.pin">
          <Button variant="secondary" size="sm" aria-label={`${t("settings.team.pin.set")}: ${name}`} onClick={onSetPin} data-testid="member-set-pin">
            {t("settings.team.pin.set")}
          </Button>
        </Can>
      ) : null}
      <Can do="member.updateRole">
        <Button variant="secondary" size="sm" aria-label={`${t("settings.team.changeRole")}: ${name}`} onClick={onChangeRole} data-testid="member-change-role">
          {t("settings.team.changeRole")}
        </Button>
      </Can>
      <Can do="member.remove">
        <Button variant="secondary" size="sm" aria-label={`${t("settings.team.remove")}: ${name}`} onClick={onRemove} data-testid="member-remove">
          {t("settings.team.remove")}
        </Button>
      </Can>
    </div>
  );
}

function RoleSheet({ member, onClose }: { member: Member | null; onClose(): void }) {
  const { t } = useT();
  const { data: me } = useMe();
  const queryClient = useQueryClient();
  const roles = invitableRoles(me?.company?.role, COMPANY_ROLES);
  const [role, setRole] = useState<CompanyRole>("viewer");
  const [forId, setForId] = useState<string | null>(null);
  // Start from the member's current role each time a different member opens.
  if (member && member.id !== forId) {
    setForId(member.id);
    setRole(member.role as CompanyRole);
  }
  const update = useOnceMutation(
    trpc.company.membersUpdateRole.mutationOptions({
      onSuccess: () => {
        toast.success(t("settings.team.roleChanged"));
        void queryClient.invalidateQueries({ queryKey: trpc.company.membersList.queryKey() });
        onClose();
      },
      onError: (error) => toast.error(t((error as { data?: { meta?: { reason?: string } | null } | null }).data?.meta?.reason === "PIN_ONLY" ? "settings.team.pin.only" : accessErrorKey(error, "settings.team.roleFailed"))),
    }),
  );
  const name = member ? member.user.name || member.user.email : "";
  return (
    <Sheet
      open={member !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t("settings.team.changeRoleTitle", { name })}
      footer={
        <FormActions sticky={false}>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            loading={update.isPending}
            disabled={!member || role === member.role}
            onClick={() => member && update.mutate({ membershipId: member.id, role })}
            data-testid="member-save-role"
          >
            {t("settings.team.saveRole")}
          </Button>
        </FormActions>
      }
    >
      <Field id="member-role-select" label={t("settings.team.role")} hint={t(`settings.team.roleHints.${role}`)}>
        <NativeSelect id="member-role-select" value={role} onChange={(e) => setRole(e.target.value as CompanyRole)} data-testid="member-role">
          {roles.map((r) => (
            <option key={r} value={r}>
              {t(`roles.${r}`)}
            </option>
          ))}
        </NativeSelect>
      </Field>
    </Sheet>
  );
}

function RemoveDialog({ member, onClose }: { member: Member | null; onClose(): void }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [last, setLast] = useState<Member | null>(member);
  if (member && member !== last) setLast(member);
  const shown = member ?? last;
  const name = shown ? shown.user.name || shown.user.email : "";
  const remove = useOnceMutation(
    trpc.company.membersRemove.mutationOptions({
      onSuccess: () => {
        toast.success(t("settings.team.removed", { name }));
        void queryClient.invalidateQueries({ queryKey: trpc.company.membersList.queryKey() });
        onClose();
      },
      onError: () => toast.error(t("settings.team.removeFailed")),
    }),
  );
  return (
    <Dialog
      open={member !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t("settings.team.removeTitle", { name })}
      description={t("settings.team.removeBody")}
      actions={
        <>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="danger"
            loading={remove.isPending}
            onClick={() => member && remove.mutate({ membershipId: member.id })}
            data-testid="member-remove-confirm"
          >
            {t("settings.team.removeConfirm")}
          </Button>
        </>
      }
    />
  );
}
