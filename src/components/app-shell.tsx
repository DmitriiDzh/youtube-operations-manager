"use client";

// YouTube Studio-style app shell: a persistent left sidebar (icon + label nav, red active
// indicator) and a top bar (active channel + channel switch + sign out), replacing the
// previous single horizontal pill-tab-bar-as-navigation. Purely a chrome/layout change --
// every existing tab's own content component is rendered completely unchanged inside it.
import Link, { useLinkStatus } from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ComponentType, type MouseEvent, type ReactNode, type SVGProps } from "react";
import type { ChannelInfo } from "@/components/app-channel";
import type { PlanChannelWork } from "@/lib/generation-plans/contracts";
import { ChannelSwitcher } from "./channel-switcher";
import { ActivityIndicator } from "./activity-indicator";
import { DeviceSyncBell } from "./device-sync-bell";
import type { ChannelWorkEntry } from "./channel-work";
import { FeatureErrorBoundary } from "./feature-error-boundary";
import { useT } from "./ui-text-provider";

export type NavItem<T extends string> = {
  value: T;
  /** BL-149: each section has its own address; the item is a real link (middle-click opens it in a new browser tab). */
  href: string;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** A small count badge next to the label (e.g. unresolved CRDT conflicts awaiting a decision,
   * AUTOMERGE_MIGRATION_PLAN.md §6 CD6, AC-CRDT-08) -- omitted or 0 renders no badge at all. */
  badge?: number;
  /** Shown when hovering the badge (e.g. what the count is made of). */
  badgeTitle?: string;
};

export function AppShell<T extends string>(props: {
  navItems: readonly NavItem<T>[];
  activeTab: T | null;
  channel: Pick<ChannelInfo, "title" | "thumbnail" | "videoCount" | "draft"> | null;
  /** BL-287 stage 3 (ADR 0079 §3.3): with a draft channel open, the header's «Закрыть черновик»; resolves whether it closed. */
  onCloseDraft?: () => Promise<boolean>;
  /** The channel request failed (typically a stale Google sign-in): say so instead of "Loading..." forever. */
  channelUnavailable?: boolean;
  onSignOut: () => void;
  /** Where the bell's "see what differs" leads (the Merge tab). */
  onReviewDeviceSyncDivergence?: () => void;
  /** BL-157 (SERVERS_MEDIA_PLAN.md §D): every connected channel's open Media work -- the switcher's counts, the bell's entries. */
  activeChannelId?: string | null;
  channelWork?: readonly PlanChannelWork[];
  /** BL-178 part C: the other channels' translation alerts, shown in the bell. */
  languageEntries?: readonly ChannelWorkEntry[];
  /** BL-182: the other channels' publishing-coverage reminders. */
  publishingEntries?: readonly ChannelWorkEntry[];
  /** BL-184: the other channels' storyboards waiting for review. */
  storyboardEntries?: readonly ChannelWorkEntry[];
  /** BL-257 fix: the other channels' final videos waiting for the owner's review. */
  packageEntries?: readonly ChannelWorkEntry[];
  /** A bell entry's button: switch to that channel, then open `href`. */
  onOpenChannelWork?: (channelId: string, href: string) => void;
  /** BL-254: the sections on a phone's bottom bar (the rest are under «Ещё»). */
  phonePrimary?: readonly T[];
  children: ReactNode;
}) {
  const t = useT();
  // BL-203 (FAST_NAVIGATION_PLAN.md §2 stage 2): the clicked item shows as selected at once, not only once the new page is committed,
  // so a click is visibly taken even while the server is still answering. Cleared when the address changes (or never arrives).
  const pathname = usePathname();
  const [pending, setPending] = useState<{ value: T; from: string } | null>(null);
  // Once the address moves on (the page arrived, or Back / an in-page link went elsewhere), the click is settled: forget it, so a
  // later return to the address it was made from never shows it again (React's adjust-state-during-render pattern).
  if (pending && pending.from !== pathname) setPending(null);
  const pendingValue = pending && pending.from === pathname ? pending.value : null;
  useEffect(() => {
    if (!pendingValue) return;
    const id = setTimeout(() => setPending(null), 15_000);
    return () => clearTimeout(id);
  }, [pendingValue]);
  const selected = pendingValue ?? props.activeTab;
  function onNavClick(event: MouseEvent<HTMLAnchorElement>, value: T) {
    // A middle/modified click opens another browser tab; this one does not navigate.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (value !== props.activeTab) setPending({ value, from: pathname });
  }
  return (
    <div className="flex min-h-screen">
      {/* BL-254 (MOBILE_UI_PLAN.md): below 768 px the sidebar gives way to the bottom bar; every phone rule is max-md / md:hidden. */}
      <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-sidebar max-md:hidden">
        <div className="flex h-16 items-center gap-2 px-4">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-accent text-sm font-bold text-white">
            {/* ui-text-ignore: the logo mark */}
            YT
          </div>
          <span className="text-sm font-semibold tracking-tight">{t("shell.productName")}</span>
        </div>
        <nav className="flex flex-1 flex-col gap-0.5 px-2 py-2">
          {props.navItems.map((item) => {
            const active = item.value === selected;
            const Icon = item.icon;
            return (
              <Link
                key={item.value}
                href={item.href}
                aria-current={item.value === props.activeTab ? "page" : undefined}
                onClick={(event) => onNavClick(event, item.value)}
                className={`flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors ${
                  active
                    ? "bg-surface font-medium text-white"
                    : "text-muted hover:bg-surface-hover hover:text-white"
                }`}
              >
                <Icon className={active ? "h-5 w-5 text-accent" : "h-5 w-5"} />
                {item.label}
                <NavPendingMark forced={item.value === pendingValue} />
                {!!item.badge && (
                  <span title={item.badgeTitle} className="ml-auto flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1.5 text-[11px] font-semibold text-white">
                    {item.badge}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center justify-between border-b border-border px-6 max-md:sticky max-md:top-0 max-md:z-30 max-md:h-14 max-md:gap-2 max-md:bg-zinc-950 max-md:px-3 max-md:pt-[env(safe-area-inset-top)]">
          <div className="flex items-center gap-3 max-md:min-w-0 max-md:gap-2">
            {props.channel?.thumbnail && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={props.channel.thumbnail}
                alt={props.channel.title}
                className="h-9 w-9 rounded-full max-md:h-8 max-md:w-8"
              />
            )}
            <div className="max-md:min-w-0">
              <p className="text-xs text-muted max-md:hidden">{t("shell.activeChannel")}</p>
              <p className="text-sm font-medium max-md:truncate">
                {props.channel?.title ?? (props.channelUnavailable ? t("shell.reconnectNeeded") : t("common.loading"))}
                {/* BL-287 stage 3 (owner TG 5373): a draft channel is marked as a draft wherever it is the active channel. */}
                {props.channel?.draft && (
                  <span className="ml-2 rounded-full border border-amber-500/50 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300" title={t("shell.draft.badgeHint")}>
                    {t("shell.draft.badge")}
                  </span>
                )}
                {props.channel?.videoCount && (
                  <span className="ml-2 text-xs text-muted max-md:hidden" title={t("shell.videoCountHint")}>{t("shell.videoCount", { count: Number(props.channel.videoCount) })}</span>
                )}
              </p>
            </div>
            <ChannelSwitcher channelWork={props.channelWork} draftOpen={props.channel?.draft === true} />
            {props.onCloseDraft && <CloseDraftButton onClose={props.onCloseDraft} />}
          </div>
          <div className="flex items-center gap-3 max-md:shrink-0 max-md:gap-2">
            {/* BL-195 stage D: what runs in the background now (UI_FEEDBACK_CLARITY_PLAN.md §3). */}
            <FeatureErrorBoundary label={t("shell.activity")}>
              <ActivityIndicator />
            </FeatureErrorBoundary>
            <FeatureErrorBoundary label={t("shell.deviceSync")}>
              <DeviceSyncBell
                onReviewDivergence={props.onReviewDeviceSyncDivergence}
                activeChannelId={props.activeChannelId ?? null}
                channelWork={props.channelWork}
                languageEntries={props.languageEntries}
                publishingEntries={props.publishingEntries}
                storyboardEntries={props.storyboardEntries}
                packageEntries={props.packageEntries}
                onOpenChannelWork={props.onOpenChannelWork}
              />
            </FeatureErrorBoundary>
            <button
              onClick={props.onSignOut}
              className="rounded-full border border-border px-4 py-1.5 text-xs font-medium text-muted transition-colors hover:border-accent hover:text-white max-md:hidden"
            >
              {t("shell.signOut")}
            </button>
          </div>
        </header>

        {/* No max-width cap here (removed 2026-09-20, matching real Studio's own content
            region, which fills available width rather than centering a fixed narrow column) --
            a table-heavy tab (Content/Languages/Batches) needs the full width to be usable on a
            wide viewport. A tab whose content is narrow by nature (forms/cards: Home, Settings,
            Device) applies its own max-width locally instead, so this shell stays width-agnostic
            for every tab rather than picking one width that's wrong for half of them. */}
        {/* BL-203: a thin bar under the header while a menu click waits for its page. Always 2 px tall, so nothing shifts. */}
        <div className="relative h-0.5 shrink-0 overflow-hidden">
          {pendingValue && <div role="progressbar" aria-label={t("shell.navigating")} className="ytom-nav-progress absolute inset-y-0 w-1/3 bg-accent" />}
        </div>
        {/* Owner TG 4896 (MOBILE_UI_PLAN.md stage 2a, AC-PR-15): on a phone <main> is not a scroll container -- the page itself
            scrolls (the shell has no fixed height), and a scroll container that never scrolls kept every sticky bar inside a panel
            (the «Видео на проверку» decision bar) from sticking. Sideways overflow is clipped there (overflow-x: clip, which is NOT a
            scroll container -- hidden or auto would be one again and break the sticky bars), so it never pans the whole page. The
            desktop keeps its overflow-y-auto exactly as before. */}
        <main className="flex-1 md:overflow-y-auto max-md:overflow-x-clip px-6 py-6 max-md:px-4 max-md:py-4 max-md:pb-[calc(5rem+env(safe-area-inset-bottom))]">{props.children}</main>
      </div>
      <PhoneNav
        items={props.navItems}
        primary={props.phonePrimary ?? props.navItems.slice(0, 4).map((item) => item.value)}
        selected={selected}
        activeTab={props.activeTab}
        onNavClick={onNavClick}
        onSignOut={props.onSignOut}
      />
    </div>
  );
}

/**
 * BL-254: a phone's bottom bar -- the primary sections and «Ещё», a sheet with every other section and sign-out. Hidden from
 * 768 px up (md:hidden), so a desktop window never shows it.
 */
function PhoneNav<T extends string>(props: {
  items: readonly NavItem<T>[];
  primary: readonly T[];
  selected: T | null;
  activeTab: T | null;
  onNavClick: (event: MouseEvent<HTMLAnchorElement>, value: T) => void;
  onSignOut: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const [openedAt, setOpenedAt] = useState(pathname);
  if (open && openedAt !== pathname) setOpen(false); // a section chosen in the sheet closes it (adjust state during render)
  const sheetRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    sheetRef.current?.querySelector<HTMLElement>("a, button")?.focus(); // focus moves into the sheet
    const trigger = triggerRef.current;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      trigger?.focus(); // and back to «Ещё» when it closes
    };
  }, [open]);
  const primary = props.items.filter((item) => props.primary.includes(item.value));
  const rest = props.items.filter((item) => !props.primary.includes(item.value));
  const restActive = rest.some((item) => item.value === props.selected);
  const restBadge = rest.reduce((sum, item) => sum + (item.badge ?? 0), 0);
  const cell = (active: boolean) =>
    `relative flex min-h-[56px] flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${active ? "font-medium text-white" : "text-muted"}`;
  const badge = (n: number | undefined, title?: string) =>
    n ? (
      <span title={title} className="absolute right-[calc(50%-1.4rem)] top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-semibold text-white">
        {n}
      </span>
    ) : null;
  return (
    <>
      <nav aria-label={t("shell.phoneNav")} className="fixed inset-x-0 bottom-0 z-40 flex border-t border-border bg-sidebar pb-[env(safe-area-inset-bottom)] md:hidden">
        {primary.map((item) => {
          const Icon = item.icon;
          const active = item.value === props.selected;
          return (
            <Link key={item.value} href={item.href} aria-current={item.value === props.activeTab ? "page" : undefined} onClick={(event) => props.onNavClick(event, item.value)} className={cell(active)}>
              <Icon className={active ? "h-6 w-6 text-accent" : "h-6 w-6"} />
              <span className="max-w-full truncate px-1">{item.label}</span>
              {badge(item.badge, item.badgeTitle)}
            </Link>
          );
        })}
        <button ref={triggerRef} type="button" aria-expanded={open} onClick={() => { setOpenedAt(pathname); setOpen(!open); }} className={cell(restActive || open)}>
          <svg aria-hidden viewBox="0 0 24 24" className={restActive ? "h-6 w-6 text-accent" : "h-6 w-6"} fill="currentColor">
            <circle cx="5" cy="12" r="1.8" />
            <circle cx="12" cy="12" r="1.8" />
            <circle cx="19" cy="12" r="1.8" />
          </svg>
          <span>{t("shell.more")}</span>
          {badge(restBadge)}
        </button>
      </nav>
      {open && (
        <div className="fixed inset-0 z-50 md:hidden" role="dialog" aria-modal="true" aria-label={t("shell.more")}>
          <button type="button" aria-label={t("shell.closeMenu")} className="absolute inset-0 bg-black/60" onClick={() => setOpen(false)} />
          <div ref={sheetRef} className="absolute inset-x-0 bottom-0 max-h-[80vh] overflow-y-auto rounded-t-2xl border-t border-border bg-sidebar px-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-2">
            <div aria-hidden className="mx-auto mb-2 h-1 w-10 rounded-full bg-zinc-700" />
            {rest.map((item) => {
              const Icon = item.icon;
              const active = item.value === props.selected;
              return (
                <Link key={item.value} href={item.href} onClick={(event) => { props.onNavClick(event, item.value); if (item.href === pathname) setOpen(false); }} className={`flex min-h-[48px] items-center gap-3 rounded-lg px-3 text-[15px] ${active ? "bg-surface font-medium text-white" : "text-zinc-300"}`}>
                  <Icon className={active ? "h-5 w-5 text-accent" : "h-5 w-5"} />
                  {item.label}
                  {!!item.badge && <span title={item.badgeTitle} className="ml-auto flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1.5 text-[11px] font-semibold text-white">{item.badge}</span>}
                </Link>
              );
            })}
            <div className="my-2 border-t border-border" />
            <button type="button" onClick={props.onSignOut} className="flex min-h-[48px] w-full items-center rounded-lg px-3 text-left text-[15px] text-zinc-300">
              {t("shell.signOut")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** BL-203: a fixed-size spinner inside a menu link, visible while that link's navigation is pending. `useLinkStatus` covers a click
 * Next has not committed yet; `forced` covers the item the shell itself marked as clicked. */
function NavPendingMark({ forced }: { forced: boolean }) {
  const { pending } = useLinkStatus();
  return (
    <span
      aria-hidden
      className={`inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-zinc-600 border-t-accent transition-opacity motion-reduce:animate-none ${
        pending || forced ? "opacity-100" : "opacity-0"
      }`}
    />
  );
}

/** BL-287 stage 3: «Закрыть черновик» -- back to the stored real channel; an error is said next to the button (no native dialog). */
function CloseDraftButton({ onClose }: { onClose: () => Promise<boolean> }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <span className="flex items-center gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setFailed(false);
          const ok = await onClose().catch(() => false);
          setBusy(false);
          setFailed(!ok);
        }}
        className="rounded-full border border-amber-500/50 px-3 py-1 text-xs font-medium text-amber-300 transition-colors hover:border-amber-400 hover:text-amber-200 disabled:opacity-60 max-md:px-2.5 max-md:whitespace-nowrap"
      >
        {t("shell.draft.close")}
      </button>
      {failed && <span className="text-xs text-red-400" role="alert">{t("shell.draft.closeFailed")}</span>}
    </span>
  );
}
