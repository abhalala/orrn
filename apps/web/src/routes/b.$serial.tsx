import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { EmptyState } from "@orrn/ui/components/empty-state";
import { PageHeader } from "@orrn/ui/components/page-header";
import { UiLink } from "@orrn/ui/components/link";
import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute, redirect, useLocation } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";
import { useMemo } from "react";

import { BundleAgeing } from "@/features/ageing/bundle-trace";
import { BundleComplaints } from "@/features/complaints/bundle-complaints";
import { BundleChoiceRow, choiceCode, type BundleChoice } from "@/features/scan/bundle-choice";
import { BundleActions } from "@/features/stock/bundle-actions";
import { BundleFacts } from "@/features/stock/bundle-facts";
import { BundleHero } from "@/features/stock/bundle-hero";
import { BundleTimeline } from "@/features/stock/bundle-timeline";
import { buildTimeline } from "@/features/stock/timeline";
import { useCompanyWhen } from "@/features/stock/use-company-when";
import { isCompanySlug } from "@/shared/lib/bundle-qr";
import { loadMe } from "@/shared/lib/guards";
import { needsWelcome } from "@/shared/lib/home";
import { useLengthUnit } from "@/shared/lib/length";
import { bundleDetailPath } from "@/shared/lib/paths";
import { isNotFound } from "@/shared/lib/session-errors";
import { trpc, trpcClient } from "@/shared/utils/trpc";
import { useRecordBundleVisit } from "@/shell/palette/record-bundle";
import { TenantFrame } from "@/shell/tenant-frame";
import { useFmt } from "@/shared/lib/fmt";
import { kgGrouped2, massUnit } from "@/shared/lib/fmt-text";

/**
 * `/b/$serial`: what a label QR and the "Scan or search" palette open. It sits
 * outside `_tenant` on purpose: a signed-out scan must not be forced to login
 * (plant spec P8, AGENTS.md).
 *
 * - Member of a company: the tenant summary inside the app shell. The code in
 *   the URL can be any printed format (plant number `26I4086`, old month-only
 *   `J540`, legacy FCMS id, `BG-` serial): `resolve.byCode` finds the bundle and
 *   a non-canonical code is replaced by the bundle's own number. A number two
 *   bundles share (a live one and sold FCMS history) asks which; each of the two
 *   has its own address, the old id on its label.
 * - Everyone else (signed out, or signed in without a company): the public
 *   view from `resolve.publicBundle` (company from `?c=`, else the host), only
 *   `{ number, section }`, and a button to sign in that returns here with `c`. Quantity and status stay behind a membership.
 *
 * The member view (Task 21): status hero, actions, facts and history. The
 * loader seeds React Query, so actions refresh the page by invalidating
 * `bundle.getBySerial` like every other screen.
 */
export const Route = createFileRoute("/b/$serial")({
  // `c` names the company on the label QR (`/b/26I4086?c=fourcubes`): production serves every
  // company from one host. A value that isn't a slug is ignored.
  validateSearch: (search: Record<string, unknown>): { c?: string } =>
    isCompanySlug(search.c) ? { c: search.c } : {},
  // Loads `me` without redirecting a signed-out visitor.
  beforeLoad: async ({ context }) => {
    const me = await loadMe(context.queryClient);
    if (me) {
      // The same rule as the tenant guard: a password chore, this plant's open setup or its secure step.
      if (needsWelcome(me)) throw redirect({ to: "/welcome" });
    }
    return { me };
  },
  // The router merges raw search keys back in, so check again here.
  loaderDeps: ({ search }) => ({ c: isCompanySlug(search.c) ? search.c : undefined }),
  loader: async ({ params, context, location, deps }) => {
    if (!context.me?.company) {
      try {
        // Plain client: a miss is this page's own message, not an error toast.
        const found = await trpcClient.resolve.publicBundle.query({
          code: params.serial,
          companyHost: deps.c ?? window.location.host,
        });
        return { audience: "public" as const, kind: "found" as const, number: found.number, section: found.section };
      } catch (error) {
        if (!isNotFound(error)) throw error;
        return { audience: "public" as const, kind: "notFound" as const };
      }
    }

    const hit = await trpcClient.resolve.byCode.query({ code: params.serial });
    if (hit.kind === "ambiguous") return { audience: "member" as const, kind: "ambiguous" as const, candidates: hit.candidates };
    if (hit.kind === "not_found") return { audience: "member" as const, kind: "notFound" as const };
    // A bundle's own id stays as it is: it is how a choice is opened when its number alone asks again.
    if (hit.number !== params.serial && hit.bundleId !== params.serial) {
      throw redirect({ href: `${bundleDetailPath({ serial: hit.number })}${location.searchStr}`, replace: true });
    }
    try {
      // Plain client (a miss is this page's own message, not a toast), then seed the query cache.
      const detail = await trpcClient.bundle.getBySerial.query({ serial: params.serial });
      context.queryClient.setQueryData(trpc.bundle.getBySerial.queryKey({ serial: params.serial }), detail);
      return { audience: "member" as const, kind: "bundle" as const, serial: params.serial, detail };
    } catch (error) {
      if (!isNotFound(error)) throw error;
      return { audience: "member" as const, kind: "notFound" as const };
    }
  },
  component: BundlePage,
});

function BundlePage() {
  const data = Route.useLoaderData();
  if (data.audience === "public") return <PublicBundle data={data} />;
  return (
    <TenantFrame>
      {data.kind === "bundle" ? (
        <BundleDetail serial={data.serial} initial={data.detail} />
      ) : data.kind === "ambiguous" ? (
        <PickBundle candidates={data.candidates} />
      ) : (
        <BundleNotFound />
      )}
    </TenantFrame>
  );
}

/** What a signed-out label scan sees: the number and section, nothing else. */
function PublicBundle({ data }: { data: { kind: "found"; number: string; section: string } | { kind: "notFound" } }) {
  const { t } = useT();
  const { me } = Route.useRouteContext();
  const { href } = useLocation();
  return (
    <main className="mx-auto flex min-h-[100dvh] w-full max-w-md flex-col gap-8 px-4 py-10 text-foreground">
      <p className="m-0 font-display text-[22px] font-extrabold tracking-[-0.03em]">{t("common.appName")}</p>
      {data.kind === "found" ? (
        <div className="flex flex-col gap-2">
          <h1 className="m-0 break-words font-mono text-[34px] font-semibold leading-tight" data-testid="public-number">
            {data.number}
          </h1>
          <p className="m-0 text-[17px] text-muted-foreground" data-testid="public-section">
            {data.section}
          </p>
        </div>
      ) : (
        <h1 className="m-0 font-display text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
          {t("errors.notFound")}
        </h1>
      )}
      {me ? null : (
        <div>
          <Button asChild size="lg">
            <Link to="/login" search={{ next: href }}>
              {t("bundle.publicSignIn")}
            </Link>
          </Button>
        </div>
      )}
    </main>
  );
}

type Detail = Awaited<ReturnType<typeof trpcClient.bundle.getBySerial.query>>;

/** Bundle page for a member: hero, actions, facts, history (spec §3 `/b/:serial`). */
function BundleDetail({ serial, initial }: { serial: string; initial: Detail }) {
  const fmt = useFmt();
  const { t } = useT();
  const lu = useLengthUnit();
  const when = useCompanyWhen();
  // Found in this plant: now it may count as recent in the palette (never for a "Not found" serial).
  useRecordBundleVisit(initial.bundle.serial, serial);
  const query = useQuery({
    ...trpc.bundle.getBySerial.queryOptions({ serial }),
    initialData: initial,
    // The loader just fetched it; refetch when an action invalidates it.
    staleTime: 30_000,
  });
  const { bundle, die, group, activeDispatch, events, band, range12ft, location, dieCopy, cast, order, packedFor, sale } = query.data;
  const timeline = useMemo(() => buildTimeline(events, bundle, sale), [events, bundle, sale]);
  const section = die ? [die.series, die.sectionCode].filter(Boolean).join(" ") : null;

  return (
    <>
      <UiLink
        to="/stock/bundles"
        className="-mb-2 -ml-3 inline-flex min-h-11 items-center gap-1 self-start rounded-full pr-3 pl-2 text-[15px] font-semibold text-muted-foreground no-underline transition-colors duration-[var(--dur-fast)] hover:bg-accent hover:text-foreground"
      >
        <ChevronLeft aria-hidden="true" className="size-5" strokeWidth={2} />
        {t("stock.list.title")}
      </UiLink>
      <BundleHero
        serial={bundle.serial}
        status={bundle.status}
        section={section}
        dieName={die?.name ?? null}
        dispatch={activeDispatch}
        sale={sale}
      />
      <BundleActions
        bundle={bundle}
        code={serial}
        description={`${t("bundle.title", { serial: bundle.serial })} · ${kgGrouped2(fmt, (bundle.weightG))} ${massUnit(fmt)}`}
      >
        <BundleFacts
          bundle={bundle}
          die={die}
          group={group}
          band={band}
          range12ft={range12ft}
          location={location}
          dieCopy={dieCopy}
          cast={cast}
          order={order}
          packedFor={packedFor}
          sale={sale}
          lengthUnit={lu.unit}
          packedAt={when(bundle.createdAt)}
        />
        <BundleAgeing bundleId={bundle.id} />
        <BundleComplaints bundleId={bundle.id} serial={bundle.serial} pcs={bundle.quantity} />
        <BundleTimeline entries={timeline} activeDispatch={activeDispatch} />
      </BundleActions>
    </>
  );
}

/** A number that names more than one bundle: a live one and a sold one, or an old month-only number (`J540`) of several years. */
function PickBundle({ candidates }: { candidates: BundleChoice[] }) {
  const { t } = useT();
  const { serial } = Route.useParams();
  return (
    <>
      <PageHeader title={t("bundle.ambiguousTitle")} subtitle={t("bundle.ambiguousBody", { code: serial })} />
      <ul className="m-0 flex list-none flex-col overflow-hidden rounded-card border border-border bg-card p-0">
        {candidates.map((c) => (
          <li key={c.bundleId} className="border-b border-border last:border-b-0">
            <Link
              to="/b/$serial"
              params={{ serial: choiceCode(c, serial) }}
              className="flex min-h-14 min-w-0 items-center px-4 py-3 text-foreground no-underline transition-colors duration-[var(--dur-fast)] hover:bg-accent"
            >
              <BundleChoiceRow choice={c} />
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

function BundleNotFound() {
  const { t } = useT();
  const { serial } = Route.useParams();
  return (
    <EmptyState
      title={t("errors.notFoundInCompany")}
      body={serial}
      action={
        <Button asChild variant="secondary">
          <Link to="/today">{t("errors.goToday")}</Link>
        </Button>
      }
    />
  );
}
