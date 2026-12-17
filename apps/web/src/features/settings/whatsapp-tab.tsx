import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@orrn/ui/components/card";
import { Field, TextInput } from "@orrn/ui/components/field";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { useCompanyWhen } from "@/features/stock/use-company-when";
import { Can } from "@/shared/components/can";
import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { freshSignInNeeded } from "@/shared/lib/strong-sign-in";
import { useSignOutAndReset } from "@/shared/lib/use-sign-out";
import { trpc } from "@/shared/utils/trpc";

import { Note, TabState } from "./ui";

const plus = (digits: string) => `+${digits}`;

/** Settings > WhatsApp: link my number to the bot, see it, end it; `users.manage` also sees and ends every link. */
export function WhatsappTab() {
  const { t } = useT();
  const status = useQuery({ ...trpc.whatsapp.status.queryOptions(), meta: INLINE_ERROR_META });
  return (
    <TabState query={status}>
      {status.data ? (
        status.data.on ? (
          <div className="flex min-w-0 flex-col gap-4" data-testid="settings-whatsapp">
            <MyLink status={status.data} refetch={async () => (await status.refetch()).data?.link != null} />
            <Can do="users.manage">
              <Members />
            </Can>
          </div>
        ) : (
          <Note testId="whatsapp-off">{t("settings.whatsapp.off")}</Note>
        )
      ) : null}
    </TabState>
  );
}

type Status = { botNumber: string | null; link: { phone: string; until: string } | null };

function MyLink({ status, refetch }: { status: Status; refetch(): Promise<boolean> }) {
  const { t } = useT();
  const when = useCompanyWhen();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const signOut = useSignOutAndReset();
  const [phone, setPhone] = useState("");
  const [freshSignIn, setFreshSignIn] = useState(false);
  const [notYet, setNotYet] = useState(false);
  const code = useMutation(
    trpc.whatsapp.code.mutationOptions({
      onSuccess: () => {
        setFreshSignIn(false);
        setNotYet(false);
      },
      onError: (error) => setFreshSignIn(freshSignInNeeded(error)),
    }),
  );
  const refresh = () => void queryClient.invalidateQueries({ queryKey: trpc.whatsapp.pathKey() });
  const unlink = useMutation(
    trpc.whatsapp.unlink.mutationOptions({
      onSuccess: () => {
        toast.success(t("settings.whatsapp.unlinked"));
        refresh();
      },
      onError: () => toast.error(t("settings.whatsapp.failed")),
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    code.mutate({ phone });
  };
  const check = async () => {
    if (await refetch()) {
      code.reset();
      refresh();
    } else setNotYet(true);
  };
  const made = code.data;
  const message = made ? `link ${made.code}` : "";

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("settings.whatsapp.title")}</CardTitle>
        <CardDescription>{t("settings.whatsapp.intro")}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        {made ? (
          <div className="flex min-w-0 flex-col gap-3 rounded-card bg-surface-sunken p-3.5" data-testid="whatsapp-code">
            <p className="m-0 text-[15px] leading-6">
              {status.botNumber ? t("settings.whatsapp.codeSteps", { phone: plus(made.phone), bot: plus(status.botNumber) }) : t("settings.whatsapp.codeStepsNoBot", { phone: plus(made.phone) })}
            </p>
            <p className="m-0 font-mono text-[22px] leading-8 font-semibold break-all select-all" aria-label={t("settings.whatsapp.codeLabel")}>
              {message}
            </p>
            <Note>{t("settings.whatsapp.codeLife", { time: when(made.expiresAt) })}</Note>
            <div className="flex flex-wrap gap-2">
              {status.botNumber ? (
                <Button onClick={() => window.open(`https://wa.me/${status.botNumber}?text=${encodeURIComponent(message)}`, "_blank", "noopener")}>{t("settings.whatsapp.open")}</Button>
              ) : null}
              <Button variant="secondary" onClick={() => void check()} data-testid="whatsapp-check">
                {t("settings.whatsapp.check")}
              </Button>
            </div>
            {notYet ? <Note role="status">{t("settings.whatsapp.notYet")}</Note> : null}
          </div>
        ) : status.link ? (
          <>
            <p className="m-0 text-[15px] leading-6" data-testid="whatsapp-linked">
              {t("settings.whatsapp.linked", { phone: plus(status.link.phone), time: when(status.link.until) })}
            </p>
            <div>
              <Button variant="secondary" onClick={() => unlink.mutate()} loading={unlink.isPending}>
                {t("settings.whatsapp.unlink")}
              </Button>
            </div>
          </>
        ) : null}
        {made ? null : (
          <form onSubmit={submit} className="flex min-w-0 flex-col gap-3">
            <Field label={t("settings.whatsapp.phone")} hint={t("settings.whatsapp.phoneHint")}>
              <TextInput type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={24} required />
            </Field>
            {code.isError && !freshSignIn ? (
              <p role="alert" className="m-0 text-[14px] text-destructive">
                {t("settings.whatsapp.failed")}
              </p>
            ) : null}
            {freshSignIn ? (
              <div role="alert" className="flex min-w-0 flex-col gap-2 rounded-card bg-tone-amber-tint p-3.5 text-tone-amber-ink">
                <p className="m-0 text-[14px] leading-5">{t("settings.whatsapp.freshSignIn")}</p>
                <div>
                  <Button type="button" onClick={() => signOut(() => void navigate({ to: "/login", search: { next: "/settings?tab=whatsapp" }, replace: true }))}>
                    {t("buddy.settings.signInAgain")}
                  </Button>
                </div>
              </div>
            ) : null}
            <div>
              <Button type="submit" loading={code.isPending} disabled={phone.trim().length < 8} data-testid="whatsapp-get-code">
                {t("settings.whatsapp.getCode")}
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

function Members() {
  const { t } = useT();
  const when = useCompanyWhen();
  const queryClient = useQueryClient();
  const links = useQuery({ ...trpc.whatsapp.links.list.queryOptions(), meta: INLINE_ERROR_META });
  const end = useMutation(
    trpc.whatsapp.links.end.mutationOptions({
      onSuccess: () => toast.success(t("settings.whatsapp.unlinked")),
      onError: () => toast.error(t("settings.whatsapp.failed")),
      onSettled: () => void queryClient.invalidateQueries({ queryKey: trpc.whatsapp.pathKey() }),
    }),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("settings.whatsapp.members")}</CardTitle>
        <CardDescription>{t("settings.whatsapp.membersIntro")}</CardDescription>
      </CardHeader>
      <CardContent>
        <TabState query={links}>
          {links.data?.length ? (
            <ul className="m-0 flex list-none flex-col gap-3 p-0" data-testid="whatsapp-members">
              {links.data.map((l) => (
                <li key={l.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 text-[15px] leading-6">
                    <p className="m-0 font-semibold break-words">
                      {l.name} <span className="font-normal text-muted-foreground">{t(`roles.${l.role}`)}</span>
                    </p>
                    <p className="m-0 text-[13px] leading-5 text-muted-foreground">
                      {plus(l.phone)} · {l.lastUsedAt ? t("settings.whatsapp.lastUsed", { time: when(l.lastUsedAt) }) : t("settings.whatsapp.neverUsed")}
                    </p>
                  </div>
                  <Button variant="secondary" aria-label={t("settings.whatsapp.unlinkOther", { name: l.name })} loading={end.isPending && end.variables?.id === l.id} onClick={() => end.mutate({ id: l.id })}>
                    {t("settings.whatsapp.unlink")}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <Note>{t("settings.whatsapp.none")}</Note>
          )}
        </TabState>
      </CardContent>
    </Card>
  );
}
