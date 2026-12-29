"use client";

import {
  ArrowLeftRight,
  BookmarkCheck,
  Coins,
  Download,
  ExternalLink,
  Hammer,
  Layers,
  Loader2,
  MessageSquare,
  Network,
  PanelLeft,
  PanelLeftClose,
  RefreshCw,
  RotateCw,
  Settings,
  Shield,
  Swords,
} from "lucide-react";
import { MobalyticsBuild } from "@/lib/api";
import { UpdateStatus } from "@/lib/settings";
import { useI18n } from "@/lib/i18n";

export type TacticalWorkspaceTab =
  | "equipment"
  | "skills"
  | "tree"
  | "craft"
  | "compare"
  | "currency";

interface TacticalSidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  activeTab: TacticalWorkspaceTab;
  viewMode: "split" | "chat" | "build";
  onSelectTab: (tab: TacticalWorkspaceTab) => void;
  equipmentCount: number;
  skillsCount: number;
  currencyShortcut: string;
  sessionsOpen: boolean;
  onToggleSessions: () => void;
  overlayLaunching: boolean;
  overlayStatus: string | null;
  onLaunchOverlay: () => void;
  memSummary: string;
  onOpenMemory: () => void;
  onOpenSettings: () => void;
  characterTitle: string;
  loadedBuild: MobalyticsBuild | null;
  updateStatus: UpdateStatus;
  updating: boolean;
  restarting: boolean;
  updateError: string | null;
  onCheckUpdate: () => void;
  onRunUpdate: () => void;
  onRestartApp: () => void;
}

export default function TacticalSidebar({
  collapsed,
  onToggleCollapse,
  activeTab,
  viewMode,
  onSelectTab,
  equipmentCount,
  skillsCount,
  currencyShortcut,
  sessionsOpen,
  onToggleSessions,
  overlayLaunching,
  overlayStatus,
  onLaunchOverlay,
  memSummary,
  onOpenMemory,
  onOpenSettings,
  characterTitle,
  loadedBuild,
  updateStatus,
  updating,
  restarting,
  updateError,
  onCheckUpdate,
  onRunUpdate,
  onRestartApp,
}: TacticalSidebarProps) {
  const { t, ts } = useI18n();

  const navItems: {
    tab: TacticalWorkspaceTab;
    icon: typeof Shield;
    label: string;
    badge?: string;
    title?: string;
  }[] = [
    {
      tab: "equipment",
      icon: Shield,
      label: t("nav.equipment"),
      badge: equipmentCount > 0 ? String(equipmentCount) : undefined,
    },
    {
      tab: "compare",
      icon: ArrowLeftRight,
      label: "Gear Compare",
    },
    {
      tab: "skills",
      icon: Swords,
      label: t("nav.skills"),
      badge: skillsCount > 0 ? String(skillsCount) : undefined,
    },
    {
      tab: "tree",
      icon: Network,
      label: t("nav.passive_tree"),
    },
    {
      tab: "craft",
      icon: Hammer,
      label: "Craft Studio",
    },
    {
      tab: "currency",
      icon: Coins,
      label: "Currency",
      badge: currencyShortcut || undefined,
      title: currencyShortcut ? `Currency (${currencyShortcut})` : "Currency",
    },
  ];

  const stats = loadedBuild?.pob_stats;
  const def = stats?.defence;
  const raw = stats?.raw;
  const dps = stats?.offence?.dps;
  const ehp = def?.ehp;
  const life = def?.life;
  const es = def?.energy_shield;
  const evasion = def?.evasion ?? raw?.Evasion;
  const evadeChance = def?.evade_chance ?? raw?.EvadeChance;
  const deflectChance = def?.deflect_chance ?? raw?.DeflectChance;
  const deflectionRating = def?.deflection_rating ?? raw?.DeflectionRating;
  const res = stats?.resistances;

  const isUpdateAvailable = updateStatus.state === "update_available";
  const isRestartPending = updateStatus.state === "restart_pending";
  const isChecking = updateStatus.state === "checking";

  const iconBtnCls = (active: boolean) =>
    `relative flex h-9 w-9 items-center justify-center rounded-md border transition ${
      active
        ? "border-[#4c3575] bg-[#1a1526] text-[#e9d5ff]"
        : "border-transparent text-[#8e8d94] hover:bg-[#16161d] hover:text-[#eae8e3]"
    }`;

  if (collapsed) {
    return (
      <nav className="flex w-[3.5rem] shrink-0 flex-col items-center justify-between border-r border-[#22222a] bg-[#0c0c10] py-2.5">
        <div className="flex flex-col items-center gap-1.5">
          <img
            src="/logo.png"
            alt="Path of Assistant"
            className="mb-1 h-7 w-7 rounded-md border border-[#2a2a35] object-cover"
          />
          <button
            type="button"
            onClick={onToggleCollapse}
            className={iconBtnCls(false)}
            title="Expand sidebar"
            aria-label="Expand sidebar"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
          <div className="my-1 h-px w-6 bg-[#22222a]" />
          {navItems.map(({ tab, icon: Icon, label, title }) => {
            const active = viewMode !== "chat" && activeTab === tab;
            return (
              <button
                key={tab}
                type="button"
                onClick={() => onSelectTab(tab)}
                className={iconBtnCls(active)}
                title={title ?? label}
              >
                {active && (
                  <span className="absolute -left-[8px] h-4 w-[2px] rounded-r bg-[#a78bfa]" />
                )}
                <Icon className="h-4 w-4" />
              </button>
            );
          })}
          <div className="my-1 h-px w-6 bg-[#22222a]" />
          <button
            type="button"
            onClick={onToggleSessions}
            className={iconBtnCls(sessionsOpen)}
            title={t("nav.toggle_sidebar")}
          >
            <MessageSquare className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onLaunchOverlay}
            disabled={overlayLaunching}
            className={iconBtnCls(false)}
            title={overlayStatus || t("nav.overlay_tip")}
          >
            {overlayLaunching ? (
              <Loader2 className="h-4 w-4 animate-spin text-[#a78bfa]" />
            ) : (
              <Layers className="h-4 w-4" />
            )}
          </button>
          <button
            type="button"
            onClick={onOpenMemory}
            className={iconBtnCls(false)}
            title={memSummary ? t("memory.tip", { text: memSummary }) : t("nav.build_memory")}
          >
            <BookmarkCheck className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            className={iconBtnCls(false)}
            title={t("nav.settings_tip")}
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>

        {/* Bottom Update Icon Button */}
        <div className="flex flex-col items-center gap-1">
          {isUpdateAvailable ? (
            <button
              type="button"
              onClick={onRunUpdate}
              disabled={updating}
              className="relative flex h-9 w-9 items-center justify-center rounded-md border border-[#34d399]/60 bg-[#0d1f18] text-[#6ee7b7] transition hover:bg-[#132e23] disabled:opacity-60"
              title={`Update available: v${updateStatus.latest ?? ""} — click to update`}
            >
              <span className="absolute -right-0.5 -top-0.5 flex h-2.5 w-2.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#34d399] opacity-75" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#34d399]" />
              </span>
              {updating ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
            </button>
          ) : isRestartPending ? (
            <button
              type="button"
              onClick={updateStatus.can_restart ? onRestartApp : onOpenSettings}
              disabled={restarting}
              className="relative flex h-9 w-9 items-center justify-center rounded-md border border-[#a78bfa]/70 bg-[#1a1329] text-[#e9d5ff] transition hover:bg-[#251b38] disabled:opacity-60"
              title={
                updateStatus.can_restart
                  ? `Restart to apply v${updateStatus.latest ?? ""}`
                  : t("nav.update_restart_tip")
              }
            >
              {restarting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RotateCw className="h-4 w-4" />
              )}
            </button>
          ) : (
            <button
              type="button"
              onClick={onCheckUpdate}
              disabled={isChecking}
              className={iconBtnCls(false)}
              title={`v${updateStatus.current ?? "—"} · Click to check for updates`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isChecking ? "animate-spin" : ""}`} />
            </button>
          )}
        </div>
      </nav>
    );
  }

  return (
    <aside className="flex w-[14.25rem] shrink-0 flex-col border-r border-[#22222a] bg-[#0c0c10]">
      {/* Brand Row */}
      <div className="flex min-h-[2.85rem] shrink-0 items-center justify-between gap-2 border-b border-[#22222a] px-2.5 py-1">
        <div className="flex min-w-0 items-center gap-2">
          <img
            src="/logo.png"
            alt="Path of Assistant"
            className="h-7 w-7 shrink-0 rounded-md border border-[#2a2a35] object-cover"
          />
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold leading-tight text-[#f5f3ee]">
              Path of Assistant
            </div>
            <div className="truncate text-[10px] leading-tight text-[#6ee7b7]">
              {characterTitle || "No build loaded"}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="shrink-0 rounded-md p-1 text-[#84838d] transition hover:bg-[#1a1a22] hover:text-[#eae8e3]"
          title="Collapse sidebar"
          aria-label="Collapse sidebar"
        >
          <PanelLeftClose className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Scrollable Nav + Tools + Pinned Vitals */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-2.5 [scrollbar-width:thin]">
        <nav className="space-y-0.5">
          {navItems.map(({ tab, icon: Icon, label, badge, title }) => {
            const active = viewMode !== "chat" && activeTab === tab;
            return (
              <button
                key={tab}
                type="button"
                onClick={() => onSelectTab(tab)}
                title={title ?? label}
                className={`relative flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs font-medium transition ${
                  active
                    ? "border-[#4c3575] bg-[#1a1526] text-[#e9d5ff]"
                    : "border-transparent text-[#92919c] hover:bg-[#141418] hover:text-[#eae8e3]"
                }`}
              >
                {active && (
                  <span className="absolute -left-[10px] h-4 w-[2px] rounded-r bg-[#a78bfa]" />
                )}
                <span className="flex min-w-0 items-center gap-2">
                  <Icon className={`h-3.5 w-3.5 shrink-0 ${active ? "text-[#a78bfa]" : ""}`} />
                  <span className="truncate">{label}</span>
                </span>
                {badge && (
                  <span
                    className={`shrink-0 font-mono text-[10px] ${
                      active ? "text-[#c4b5fd]" : "text-[#6d6b7a]"
                    }`}
                  >
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="h-px bg-[#1e1e26]" />

        {/* Tools */}
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={onToggleSessions}
            className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs font-medium transition ${
              sessionsOpen
                ? "border-[#2f2546] bg-[#15121d] text-[#c4b5fd]"
                : "border-transparent text-[#92919c] hover:bg-[#141418] hover:text-[#eae8e3]"
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">Sessions</span>
          </button>
          <button
            type="button"
            onClick={onLaunchOverlay}
            disabled={overlayLaunching}
            title={overlayStatus || t("nav.overlay_tip")}
            className="flex w-full items-center gap-2 rounded-md border border-transparent px-2.5 py-1.5 text-left text-xs font-medium text-[#92919c] transition hover:bg-[#141418] hover:text-[#eae8e3] disabled:opacity-60"
          >
            {overlayLaunching ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#a78bfa]" />
            ) : (
              <Layers className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="truncate">In-Game Overlay</span>
          </button>
          <button
            type="button"
            onClick={onOpenMemory}
            title={memSummary ? t("memory.tip", { text: memSummary }) : t("nav.build_memory")}
            className="flex w-full items-center gap-2 rounded-md border border-transparent px-2.5 py-1.5 text-left text-xs font-medium text-[#92919c] transition hover:bg-[#141418] hover:text-[#eae8e3]"
          >
            <BookmarkCheck className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">Build Memory</span>
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            title={t("nav.settings_tip")}
            className="flex w-full items-center gap-2 rounded-md border border-transparent px-2.5 py-1.5 text-left text-xs font-medium text-[#92919c] transition hover:bg-[#141418] hover:text-[#eae8e3]"
          >
            <Settings className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{t("nav.settings")}</span>
          </button>
        </div>

        {/* Pinned Live Vitals Mini-Card */}
        {stats && (dps != null || ehp != null || life != null || res) && (
          <div className="mt-auto rounded-lg border border-[#22222a] bg-[#121218] p-2.5 space-y-1.5 font-mono text-[11px]">
            <div className="font-sans text-[10px] font-semibold uppercase tracking-wider text-[#6d6b7a]">
              Vitals
            </div>
            {dps != null && (
              <div className="flex items-center justify-between gap-2">
                <span className="font-sans text-[#84838d]">DPS</span>
                <span className="font-semibold text-[#a78bfa]">
                  {Math.round(dps).toLocaleString()}
                </span>
              </div>
            )}
            {ehp != null && ehp > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span className="font-sans text-[#84838d]">EHP</span>
                <span className="text-[#eae8e3]">
                  {Math.round(ehp).toLocaleString()}
                </span>
              </div>
            )}
            {(life != null || (es != null && es > 0)) && (
              <div className="flex items-center justify-between gap-2">
                <span className="font-sans text-[#84838d]">HP / ES</span>
                <span>
                  <span className="text-[#f08b8b]">
                    {life != null ? Math.round(life).toLocaleString() : "—"}
                  </span>
                  {es != null && es > 0 && (
                    <>
                      <span className="text-[#565560]"> / </span>
                      <span className="text-[#8fc7f8]">{Math.round(es).toLocaleString()}</span>
                    </>
                  )}
                </span>
              </div>
            )}
            {((evasion != null && evasion > 0) || deflectChance != null) && (
              <div className="flex items-center justify-between gap-2">
                <span className="font-sans text-[#84838d]">Eva / Def</span>
                <span>
                  <span
                    className="text-[#6ee7b7]"
                    title={
                      evasion != null
                        ? `${ts("Evasion")}: ${Math.round(evasion).toLocaleString()}`
                        : undefined
                    }
                  >
                    {evadeChance != null && evadeChance > 0
                      ? `${Math.round(evadeChance)}%`
                      : evasion != null && evasion > 0
                        ? Math.round(evasion).toLocaleString()
                        : "—"}
                  </span>
                  {deflectChance != null && (
                    <>
                      <span className="text-[#565560]"> / </span>
                      <span
                        className="text-[#c4b5fd]"
                        title={
                          deflectionRating != null
                            ? `Deflection Rating: ${Math.round(deflectionRating).toLocaleString()}`
                            : "Deflection Rate"
                        }
                      >
                        {Math.round(deflectChance)}%
                      </span>
                    </>
                  )}
                </span>
              </div>
            )}
            {res && (
              <div className="flex flex-wrap items-center justify-between gap-x-1.5 border-t border-[#1e1e26] pt-1.5 text-[10.5px]">
                {(
                  [
                    ["F", res.fire, "text-[#f28c6b]"],
                    ["C", res.cold, "text-[#7cc7f7]"],
                    ["L", res.lightning, "text-[#f5db73]"],
                    ["Ch", res.chaos, "text-[#d28cf5]"],
                  ] as const
                )
                  .filter(([, val]) => val != null)
                  .map(([lbl, val, cls]) => (
                    <span key={lbl} className="whitespace-nowrap">
                      <span className={cls}>{lbl}</span>{" "}
                      <span
                        className={
                          lbl !== "Ch" && (val as number) < 75
                            ? "font-semibold text-rose-400"
                            : "text-[#eae8e3]"
                        }
                      >
                        {val}
                      </span>
                    </span>
                  ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom-Pinned Update Card */}
      <div className="shrink-0 border-t border-[#1e1e26] p-2.5">
        {isUpdateAvailable ? (
          <div className="space-y-2 rounded-lg border border-[#34d399]/50 bg-[#0d1f18] p-2.5">
            <div className="flex items-center justify-between gap-1">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6ee7b7]">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#34d399] opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-[#34d399]" />
                </span>
                Update Ready
              </span>
              {updateStatus.latest && (
                <a
                  href={updateStatus.release_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 rounded bg-[#153528] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#a7f3d0] hover:underline"
                  title="View release notes on GitHub"
                >
                  v{updateStatus.latest}
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              )}
            </div>
            <button
              type="button"
              onClick={onRunUpdate}
              disabled={updating}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-[#10b981] px-2.5 py-1.5 text-xs font-semibold text-[#052e1e] transition hover:bg-[#34d399] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {updating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {updating ? t("settings.updating") : "Download & Update"}
            </button>
            {updateError && (
              <div className="rounded bg-[#240d0f] px-2 py-1 text-[10px] text-[#f2a7a7]">
                {updateError}
              </div>
            )}
          </div>
        ) : isRestartPending ? (
          <div className="space-y-2 rounded-lg border border-[#a78bfa]/60 bg-[#1a1329] p-2.5">
            <div className="flex items-center justify-between gap-1">
              <span className="text-xs font-semibold text-[#e9d5ff]">
                {updateStatus.latest ? `v${updateStatus.latest} Ready` : "Update Ready"}
              </span>
              <span className="font-mono text-[10px] text-[#c4b5fd]">Staged</span>
            </div>
            {updateStatus.can_restart ? (
              <button
                type="button"
                onClick={onRestartApp}
                disabled={restarting}
                className="flex w-full items-center justify-center gap-1.5 rounded-md bg-[#7c3aed] px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-[#8b5cf6] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {restarting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCw className="h-3.5 w-3.5" />
                )}
                {restarting ? t("settings.restarting") : "Restart & Apply"}
              </button>
            ) : (
              <div className="text-[11px] text-[#c4b5fd]">{t("settings.restart_to_finish")}</div>
            )}
            {updateError && (
              <div className="rounded bg-[#240d0f] px-2 py-1 text-[10px] text-[#f2a7a7]">
                {updateError}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-1.5 rounded-lg border border-[#22222a] bg-[#121218] p-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-[#d6d4de]">
                  {isChecking
                    ? t("settings.checking")
                    : updateStatus.state === "error"
                      ? "Check failed"
                      : t("settings.up_to_date")}
                </div>
                <div className="truncate font-mono text-[10px] text-[#84838d]">
                  {updateStatus.current ? `v${updateStatus.current}` : "—"}
                </div>
              </div>
              <button
                type="button"
                onClick={onCheckUpdate}
                disabled={isChecking}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#2f2546] bg-[#181324] px-2 py-1 text-[11px] font-medium text-[#c4b5fd] transition hover:border-[#a78bfa] disabled:opacity-50"
                title={t("settings.check_updates")}
              >
                <RefreshCw className={`h-3 w-3 ${isChecking ? "animate-spin" : ""}`} />
                {t("settings.check")}
              </button>
            </div>
            {updateError && (
              <div className="rounded bg-[#240d0f] px-2 py-1 text-[10px] text-[#f2a7a7]">
                {updateError}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
