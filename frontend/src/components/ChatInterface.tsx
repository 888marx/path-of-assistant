"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  ArrowLeftRight,
  BookOpen,
  BookmarkCheck,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Coins,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderKanban,
  Hammer,
  ImagePlus,
  Layers,
  Link2,
  Loader2,
  Maximize2,
  MapPin,
  MessageSquare,
  Minimize2,
  Network,
  PanelLeft,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Settings,
  Shield,
  Sparkles,
  Square,
  Swords,
  Trash2,
  X,
} from "lucide-react";
import {
  AttachedBuildElement,
  CharacterMemory,
  ChatComparison,
  ClientLogState,
  ComparePlan,
  MobalyticsBuild,
  ModelMode,
  ParsedPoEItem,
  RankedLiveListing,
  SessionSummary,
  SourceCitation,
  OverlayComparisonResult,
  OverlayLocalChangeResponse,
  SourcesMode,
  PassivePlan,
  StoredMessage,
  TreeLayoutData,
  askAboutComparison,
  createSession,
  deleteSession,
  extractChatDocument,
  exportPoB2Code,
  getOverlayEventsUrl,
  getOverlayState,
  getSession,
  importPoB2Build,
  launchInGameOverlay,
  listSessions,
  parseMobalyticsBuild,
  parsePoE2Items,
  stopChatTurn,
  streamChat,
  syncLocalPoB2Build,
  undoOverlayLocalChanges,
  updateSession,
  openTradeLink,
} from "@/lib/api";
import BuildMemoryModal from "./BuildMemoryModal";
import EquipmentPaperdoll from "./EquipmentPaperdoll";
import ChatItemComparison from "./ChatItemComparison";
import CliQuotaAlert from "./CliQuotaAlert";
import GoogleSignIn from "./GoogleSignIn";
import ChatToolbar from "./ChatToolbar";
import ItemPasteModal from "./ItemPasteModal";
import SettingsModal from "./SettingsModal";
import TacticalSidebar from "./TacticalSidebar";
import {
  GITHUB_REPO_URL,
  UpdateStatus,
  checkForUpdates,
  registerAutoUpdateOnClose,
  restartApp,
  runAppUpdate,
  waitForServerRestart,
} from "@/lib/settings";
import MarkdownRenderer from "./MarkdownRenderer";
import { DRAG_MIME } from "./MobalyticsPanel";
import PassiveRespecPanel, { PassivePlanDetails, PassivePlanSummary } from "./PassiveRespecPanel";
import PassiveTreeCanvas from "./PassiveTreeCanvas";
import CraftingPanel from "./CraftingPanel";
import CurrencyPanel from "./CurrencyPanel";
import GearComparePanel from "./GearComparePanel";
import {
  DEFAULT_CURRENCY_SHORTCUT,
  SHORTCUT_UPDATED_EVENT,
  loadCurrencyShortcut,
  matchesShortcut,
} from "@/lib/shortcuts";
import CharacterSwitcher from "./CharacterSwitcher";
import TradeSearchModal from "./TradeSearchModal";
import SkillsGrid from "./SkillsGrid";
import { resourceWarnings } from "@/lib/resourceWarnings";
import {
  type PassiveNodeHighlight,
  buildPassiveNodeLookup,
  computeDistancesFromAllocated,
  getCachedPassiveTreeLayout,
  loadPassiveTreeLayout,
} from "@/lib/passiveTreeLookup";
import { usePassiveRespec } from "@/lib/usePassiveRespec";
import { useI18n, useLocalizedGameTexts } from "@/lib/i18n";
import { errorText, serverText, statLabel } from "@/lib/translate";

interface UIMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  attachedElements?: AttachedBuildElement[];
  images?: string[];
  statuses?: string[];
  sources?: SourceCitation[];
  comparisons?: ChatComparison[];
  passivePlan?: PassivePlan | null;
  comparePlan?: ComparePlan | null;
  isStreaming?: boolean;
  error?: string;
  /** No answer because the CLI has no Google account: offers the sign-in instead of the error */
  signIn?: boolean;
}

function toUIMessage(m: StoredMessage): UIMessage {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    sources: m.sources || [],
    comparisons: m.comparisons || [],
    passivePlan: m.passive_plan,
    comparePlan: m.compare_plan,
    statuses: m.statuses || [],
  };
}

/** A message that is nothing but a build link or a PoB2 share code: it is imported, not asked about. */
function isBuildSource(text: string): boolean {
  return (
    /^(https?:\/\/)?(www\.)?(mobalytics\.gg|pobb\.in|pastebin\.com)\/\S+$/i.test(text) ||
    /^eN[\w+/=-]{300,}$/.test(text)
  );
}

type WorkspaceTab = "equipment" | "skills" | "tree" | "craft" | "compare" | "currency";
type ViewMode = "split" | "chat" | "build";

const EMPTY_MEMORY: CharacterMemory = {
  class_name: "",
  ascendancy: "",
  level_or_stage: "",
  main_skills: [],
  equipped_items: [],
  passive_nodes: [],
  notes: "",
};

function MessageActivity({
  statuses,
  isStreaming,
  hasContent,
  analyzingLabel,
  translateStatus,
}: {
  statuses: string[];
  isStreaming?: boolean;
  hasContent: boolean;
  analyzingLabel: string;
  translateStatus: (s: string) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  const showActiveBar = Boolean(isStreaming && (!hasContent || statuses.length > 0));
  const latest = statuses.length > 0 ? translateStatus(statuses[statuses.length - 1]) : analyzingLabel;

  if (!showActiveBar && statuses.length === 0) return null;

  if (showActiveBar) {
    return (
      <div className="mb-2.5 overflow-hidden rounded-lg border border-[#2d2444] bg-[#13111c]">
        <button
          type="button"
          onClick={() => statuses.length > 1 && setExpanded((v) => !v)}
          className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs text-[#d6d2e4] ${
            statuses.length > 1 ? "cursor-pointer hover:bg-[#1a1628]" : "cursor-default"
          }`}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <svg
              className="poa-spinner-svg h-4 w-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <circle
                cx="12"
                cy="12"
                r="9.5"
                stroke="rgba(167,139,250,0.18)"
                strokeWidth="2.2"
              />
              <circle
                cx="12"
                cy="12"
                r="9.5"
                stroke="#a78bfa"
                strokeWidth="2.2"
                strokeLinecap="round"
                className="poa-spinner-arc"
              />
            </svg>
            <span className="truncate">{latest}</span>
          </span>
          {statuses.length > 1 && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[#1f1930] px-1.5 py-0.5 text-[10px] font-medium text-[#b8abdb]">
              {statuses.length} steps
              {expanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </span>
          )}
        </button>
        {expanded && statuses.length > 1 && (
          <div className="max-h-40 space-y-1 overflow-y-auto border-t border-[#221b35] bg-[#0f0d16] px-3 py-2 text-[11px] text-[#9b93b5]">
            {statuses.map((st, idx) => (
              <div key={`${st}-${idx}`} className="flex items-center gap-1.5 truncate">
                <span className="h-1 w-1 shrink-0 rounded-full bg-[#7c3aed]" />
                <span className="truncate">{translateStatus(st)}</span>
              </div>
            ))}
          </div>
        )}
        <div className="poa-loading-bar" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="mb-2.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-md border border-[#22222a] bg-[#121218] px-2 py-1 text-[11px] text-[#9b95b0] transition hover:border-[#3d2d5c] hover:text-[#d6d2e4]"
      >
        <Sparkles className="h-3 w-3 text-[#8b5cf6]" />
        <span>
          Analyzed {statuses.length} {statuses.length === 1 ? "step" : "steps"}
        </span>
        {expanded ? (
          <ChevronDown className="h-3 w-3 text-[#7c7b88]" />
        ) : (
          <ChevronRight className="h-3 w-3 text-[#7c7b88]" />
        )}
      </button>
      {expanded && (
        <div className="mt-1.5 max-h-44 space-y-1 overflow-y-auto rounded-lg border border-[#22222a] bg-[#0f0f15] px-3 py-2 text-[11px] text-[#9690ac]">
          {statuses.map((st, idx) => (
            <div key={`${st}-${idx}`} className="flex items-center gap-1.5 truncate">
              <BookOpen className="h-3 w-3 shrink-0 text-[#7c3aed]" />
              <span className="truncate">{translateStatus(st)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MessageSources({ sources }: { sources: SourceCitation[] }) {
  const [expanded, setExpanded] = useState(false);
  if (!sources.length) return null;
  return (
    <div className="mt-3 border-t border-[#1e1e26] pt-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] text-[#8e8d98] transition hover:bg-[#16161f] hover:text-[#c4b5fd]"
      >
        <Link2 className="h-3 w-3 text-[#8b5cf6]" />
        <span>
          Sources ({sources.length})
        </span>
        {expanded ? (
          <ChevronDown className="h-3 w-3" />
        ) : (
          <ChevronRight className="h-3 w-3" />
        )}
      </button>
      {expanded && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {sources.map((src) => (
            <a
              key={src.url}
              href={src.url}
              onClick={(e) => void openTradeLink(e, src.url)}
              target="_blank"
              rel="noopener noreferrer"
              className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] ${domainBadgeClass(
                src.domain
              )}`}
            >
              <span className="max-w-[180px] truncate">{src.title}</span>
              <ExternalLink className="h-2.5 w-2.5 shrink-0" />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function domainBadgeClass(domain: string): string {
  if (domain.includes("mobalytics")) {
    return "border-[#6b2f5c]/50 bg-[#23101f] text-[#e0a8d4]";
  }
  if (domain.includes("poe2db")) {
    return "border-[#385470]/50 bg-[#101821] text-[#9cc4e4]";
  }
  return "border-[#5c4324]/60 bg-[#19120b] text-[#a78bfa]";
}

function summarizeMemory(
  mem: CharacterMemory | undefined,
  t: ReturnType<typeof useI18n>["t"],
  locName: (name: string) => string
): string {
  if (!mem) return "";
  const parts: string[] = [];
  if (mem.ascendancy) parts.push(locName(mem.ascendancy));
  else if (mem.class_name) parts.push(locName(mem.class_name));
  const itemCount = mem.equipped_items?.length || 0;
  const nodeCount = mem.passive_nodes?.length || 0;
  if (itemCount > 0) parts.push(t("nav.items_n", { n: itemCount }));
  if (nodeCount > 0) parts.push(t("nav.nodes_n", { n: nodeCount }));
  return parts.join(" • ");
}

/** The titles the app gives itself, in the UI language. Stored titles stay English. */
function shownTitle(title: string, t: ReturnType<typeof useI18n>["t"]): string {
  if (title === "General") return t("nav.general");
  if (title === "New Build Session") return t("nav.new_session");
  return title.replace(/ — New Chat$/, () => ` — ${t("nav.new_chat")}`);
}

const ITEM_CLASS_PREFIXES = ["Item Class:", "Eşya Sınıfı:"];
const RARITY_PREFIXES = [
  "Rarity:",
  "Nadirlik:",
  "Seltenheit:",
  "Rareté:",
  "Rareza:",
  "Raridade:",
  "Редкость:",
];

const RARITY_NORMALIZE: Record<string, string> = {
  nadir: "Rare",
  eşsiz: "Unique",
  benzersiz: "Unique",
  büyülü: "Magic",
  sihirli: "Magic",
  normal: "Normal",
  "para birimi": "Currency",
  mücevher: "Gem",
  taş: "Gem",
};

function isPoeItemText(text: string): boolean {
  if (!text.includes("--------")) return false;
  return (
    RARITY_PREFIXES.some((p) => text.includes(p)) ||
    ITEM_CLASS_PREFIXES.some((p) => text.includes(p))
  );
}

function splitPoeItemChunks(rawText: string): string[] {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  const parts = normalized
    .split(/(?=(?:^|\n)(?:Item Class|Eşya Sınıfı):)/)
    .map((p) => p.trim())
    .filter((p) => p && isPoeItemText(p));
  return parts.length > 0 ? parts : isPoeItemText(normalized) ? [normalized] : [];
}

function quickParseItemPreview(rawText: string): ParsedPoEItem {
  const firstSection = rawText.replace(/\r\n/g, "\n").split("--------")[0] || "";
  const lines = firstSection
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let item_class = "";
  let rarity = "";
  const rest: string[] = [];
  for (const line of lines) {
    const clsPrefix = ITEM_CLASS_PREFIXES.find((p) => line.startsWith(p));
    const rarPrefix = RARITY_PREFIXES.find((p) => line.startsWith(p));
    if (clsPrefix) {
      item_class = line.slice(clsPrefix.length).trim();
    } else if (rarPrefix) {
      const rawRar = line.slice(rarPrefix.length).trim();
      rarity = RARITY_NORMALIZE[rawRar.toLowerCase()] || rawRar;
    } else {
      rest.push(line);
    }
  }
  const name = rest[0] || item_class || "PoE 2 Item";
  const base_type = rest[1] || rest[0] || item_class || "";
  return {
    item_class: item_class || undefined,
    rarity: rarity || undefined,
    name,
    base_type: base_type || undefined,
  };
}

function rarityTheme(rarity?: string): {
  border: string;
  bg: string;
  title: string;
  badge: string;
} {
  const r = (rarity || "").toLowerCase();
  if (r === "unique") {
    return {
      border: "border-[#9c5221]/80",
      bg: "bg-[#1a0f09]",
      title: "text-[#e99552]",
      badge: "border-[#9c5221]/50 bg-[#2a150b] text-[#e99552]",
    };
  }
  if (r === "rare") {
    return {
      border: "border-[#8a6a2e]/80",
      bg: "bg-[#171209]",
      title: "text-[#c4b5fd]",
      badge: "border-[#5b408c]/50 bg-[#241b0c] text-[#a78bfa]",
    };
  }
  if (r === "magic") {
    return {
      border: "border-[#3c568f]/80",
      bg: "bg-[#0d1220]",
      title: "text-[#9bb8ff]",
      badge: "border-[#3c568f]/50 bg-[#131d36] text-[#9bb8ff]",
    };
  }
  return {
    border: "border-[#543a33]/80",
    bg: "bg-[#140d0c]",
    title: "text-[#ebe2d8]",
    badge: "border-[#4a312c]/60 bg-[#1e1312] text-[#c7b8b2]",
  };
}

function formatPastedItemStatBadge(parsed?: ParsedPoEItem): string | null {
  if (!parsed) return null;
  if (parsed.dps?.total_dps) {
    return `${Math.round(parsed.dps.total_dps)} DPS`;
  }
  if (parsed.resistances?.total_elemental_res) {
    return `${serverText("Resistances")} ${parsed.resistances.total_elemental_res}%`;
  }
  if (parsed.defences) {
    const entries = Object.entries(parsed.defences);
    if (entries.length > 0) {
      const [k, v] = entries[0];
      return `${v} ${k === "energy_shield" ? "ES" : statLabel(k)}`;
    }
  }
  if (parsed.item_level) {
    return `${serverText("Item Level")} ${parsed.item_level}`;
  }
  return null;
}

const MIN_CHAT_WIDTH = 340;
const DEFAULT_CHAT_WIDTH = 430;
const MIN_BUILD_STAGE_WIDTH = 520;
const SIDEBAR_WIDTH = 240;
const RESIZE_HANDLE_WIDTH = 6;

const EXPANDED_NAV_WIDTH = 218;
const COLLAPSED_NAV_WIDTH = 54;

function computeMaxChatWidth(sidebarOpen: boolean, navCollapsed: boolean): number {
  if (typeof window === "undefined") return 560;
  const navWidth = navCollapsed ? COLLAPSED_NAV_WIDTH : EXPANDED_NAV_WIDTH;
  const available =
    window.innerWidth - navWidth - (sidebarOpen ? SIDEBAR_WIDTH : 0) - RESIZE_HANDLE_WIDTH;
  const maxAllowed = Math.max(620, Math.round(window.innerWidth * 0.42));
  const byRemainingStage = available - MIN_BUILD_STAGE_WIDTH;
  return Math.max(
    MIN_CHAT_WIDTH,
    Math.min(maxAllowed, byRemainingStage)
  );
}

interface EnvGroup {
  envKey: string;
  envTitle: string;
  isBuildEnv: boolean;
  sessions: SessionSummary[];
}

// Rendering every message in a long session at once (hundreds of turns)
// makes the whole app jank. Only render the most recent window, and grow
// it as the user scrolls up toward older history.
const MESSAGE_WINDOW_SIZE = 60;
const NO_PASSIVES: string[] = [];
const MAX_ATTACHED_IMAGES = 4;
const MAX_IMAGE_DATA_URL_CHARS = 12_000_000;

export default function ChatInterface() {
  const { lang, t, ts } = useI18n();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeEnvKey, setActiveEnvKey] = useState("general");
  const [activeEnvTitle, setActiveEnvTitle] = useState("General");
  const [activeTitle, setActiveTitle] = useState("New Build Session");
  const [activeMemory, setActiveMemory] = useState<CharacterMemory>(EMPTY_MEMORY);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [collapsedEnvs, setCollapsedEnvs] = useState<Record<string, boolean>>({});

  // View Mode: "chat" | "split" | "build" (kept in sync with buildStageOpen)
  const [viewMode, setViewMode] = useState<ViewMode>("chat");
  const buildStageOpen = viewMode !== "chat";
  const setBuildStageOpen = useCallback((open: boolean) => {
    setViewMode((prev) => (open ? (prev === "build" ? "build" : "split") : "chat"));
  }, []);
  const [importPopoverOpen, setImportPopoverOpen] = useState(false);
  const [mobaUrl, setMobaUrl] = useState("");
  const [mobaLoading, setMobaLoading] = useState(false);
  const [mobaError, setMobaError] = useState<string | null>(null);
  const [pobCopied, setPobCopied] = useState(false);
  const [overlayLaunching, setOverlayLaunching] = useState(false);
  const [overlayStatus, setOverlayStatus] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsAtUsage, setSettingsAtUsage] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("poa_nav_collapsed") === "true";
    } catch {
      return false;
    }
  });
  const toggleNavCollapsed = useCallback(() => {
    setNavCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("poa_nav_collapsed", String(next));
      } catch {
        // localStorage blocked
      }
      return next;
    });
  }, []);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({
    state: "idle",
    current: null,
    latest: null,
    release_url: `${GITHUB_REPO_URL}/releases`,
    message: null,
  });
  const [updatingUpdate, setUpdatingUpdate] = useState(false);
  const [restartingUpdate, setRestartingUpdate] = useState(false);
  const [updateActionError, setUpdateActionError] = useState<string | null>(null);

  useEffect(() => {
    return registerAutoUpdateOnClose();
  }, []);

  useEffect(() => {
    let cancelled = false;
    checkForUpdates().then((status) => {
      if (cancelled) return;
      setUpdateStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [settingsOpen]);

  const handleCheckUpdates = useCallback(async () => {
    if (updateStatus.state === "checking" || updatingUpdate || restartingUpdate) return;
    setUpdateActionError(null);
    setUpdateStatus((prev) => ({ ...prev, state: "checking", message: null }));
    setUpdateStatus(await checkForUpdates(true));
  }, [updateStatus.state, updatingUpdate, restartingUpdate]);

  const handleRunUpdate = useCallback(async () => {
    if (updatingUpdate || restartingUpdate) return;
    setUpdatingUpdate(true);
    setUpdateActionError(null);
    try {
      const result = await runAppUpdate();
      if (result.status === "updated" || result.status === "up_to_date") {
        setUpdateStatus((prev) => ({
          ...prev,
          state: result.restart_required ? "restart_pending" : "up_to_date",
          latest: result.version,
          release_url: result.release_url,
          can_restart: result.can_restart,
          message: null,
        }));
      } else {
        setUpdateActionError(result.message || "Update did not complete.");
      }
    } catch (err) {
      setUpdateActionError(errorText("err.update", err));
    } finally {
      setUpdatingUpdate(false);
    }
  }, [updatingUpdate, restartingUpdate]);

  const handleRestartForUpdate = useCallback(async () => {
    if (restartingUpdate || updatingUpdate) return;
    setRestartingUpdate(true);
    setUpdateActionError(null);
    try {
      const { target_version } = await restartApp();
      const ready = await waitForServerRestart(updateStatus.current, target_version);
      if (ready) {
        window.location.reload();
        return;
      }
      throw new Error(t("settings.restart_timeout"));
    } catch (err) {
      setRestartingUpdate(false);
      setUpdateActionError(errorText("err.restart", err));
    }
  }, [restartingUpdate, updatingUpdate, updateStatus.current, t]);
  const [clientLog, setClientLog] = useState<ClientLogState | null>(null);
  const [showLocalChanges, setShowLocalChanges] = useState(false);
  const [loadedBuild, setLoadedBuild] = useState<MobalyticsBuild | null>(null);
  const [activeVariantIdx, setActiveVariantIdx] = useState(0);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("equipment");
  const [currencyShortcut, setCurrencyShortcut] = useState<string>(DEFAULT_CURRENCY_SHORTCUT);
  const [currencyFocusTick, setCurrencyFocusTick] = useState(0);
  const [compareSeed, setCompareSeed] = useState<{
    slot: string;
    listings: RankedLiveListing[];
    selectedId?: string;
  } | null>(null);
  const [activeComparePlan, setActiveComparePlan] = useState<ComparePlan | null>(null);
  const [loadedLayout, setLoadedLayout] = useState<{ key: string; data: TreeLayoutData } | null>(null);
  const [hoveredPassive, setHoveredPassive] = useState<PassiveNodeHighlight | null>(null);
  const passiveRespec = usePassiveRespec(activeSessionId);
  const [pinnedPassive, setPinnedPassive] = useState<PassiveNodeHighlight | null>(null);

  // Resizable Right Chat Panel State (clamped so Build Stage never collapses)
  const [chatWidth, setChatWidth] = useState(DEFAULT_CHAT_WIDTH);
  const [isResizing, setIsResizing] = useState(false);

  // Chat State
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [visibleCount, setVisibleCount] = useState(MESSAGE_WINDOW_SIZE);
  const [input, setInput] = useState("");
  const mode: ModelMode = "auto";
  const sourcesMode: SourcesMode = "full";
  const [isStreaming, setIsStreaming] = useState(false);
  const [itemModalOpen, setItemModalOpen] = useState(false);
  const [memoryModalOpen, setMemoryModalOpen] = useState(false);
  const [tradeModalOpen, setTradeModalOpen] = useState(false);
  const [chatFullscreen, setChatFullscreen] = useState(false);
  const [confirmDeleteChat, setConfirmDeleteChat] = useState(false);
  const [docUploading, setDocUploading] = useState(false);
  const [attachedElements, setAttachedElements] = useState<AttachedBuildElement[]>([]);
  const [attachedImages, setAttachedImages] = useState<string[]>([]);
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const turnIdRef = useRef<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const followChatRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const pendingScrollRestoreRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Group sessions by Build Environment (Claude Code style)
  const envGroups = useMemo<EnvGroup[]>(() => {
    const map = new Map<string, EnvGroup>();
    for (const s of sessions) {
      const key = s.env_key || "general";
      const title =
        s.env_title && s.env_title !== "Genel / Serbest" ? s.env_title : "General";
      if (!map.has(key)) {
        map.set(key, {
          envKey: key,
          envTitle: title,
          isBuildEnv: key !== "general",
          sessions: [],
        });
      }
      map.get(key)!.sessions.push(s);
    }
    return Array.from(map.values());
  }, [sessions]);

  // Auto-clamp chat width when window resizes, sidebar toggles, or nav collapses
  useEffect(() => {
    const clampWidth = () => {
      const maxW = computeMaxChatWidth(sidebarOpen, navCollapsed);
      setChatWidth((prev) => Math.min(maxW, Math.max(MIN_CHAT_WIDTH, prev)));
    };
    clampWidth();
    window.addEventListener("resize", clampWidth);
    return () => window.removeEventListener("resize", clampWidth);
  }, [sidebarOpen, navCollapsed]);

  // Drag-resize handler for right chat panel
  useEffect(() => {
    if (!isResizing) return;
    const onMouseMove = (e: MouseEvent) => {
      const maxW = computeMaxChatWidth(sidebarOpen, navCollapsed);
      const nextW = Math.min(maxW, Math.max(MIN_CHAT_WIDTH, window.innerWidth - e.clientX));
      setChatWidth(nextW);
    };
    const onMouseUp = () => setIsResizing(false);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [isResizing, sidebarOpen, navCollapsed]);

  useEffect(() => {
    (async () => {
      try {
        const list = await listSessions();
        setSessions(list);
        if (list.length > 0) {
          await loadSession(list[0].id);
        }
      } catch {
        // Backend açılış aşamasında olabilir
      }
    })();
  }, []);

  // Follow new messages until the user scrolls up. Measuring the distance here would be too late:
  // one long message or a comparison card already moves the bottom far away
  useEffect(() => {
    if (followChatRef.current) bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // A chat opens at its latest message
  useLayoutEffect(() => {
    const container = messagesContainerRef.current;
    followChatRef.current = true;
    if (container) container.scrollTop = container.scrollHeight;
  }, [activeSessionId]);

  const visibleMessages = useMemo(
    () => messages.slice(-visibleCount),
    [messages, visibleCount]
  );

  // Before the scroll event: the next piece of a streaming answer must not pull the user back down
  const handleMessagesWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0 && e.currentTarget.scrollTop > 0) followChatRef.current = false;
  };

  const handleMessagesScroll = () => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const { scrollTop, scrollHeight, clientHeight } = container;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    if (scrollTop < lastScrollTopRef.current && distanceFromBottom > 4) followChatRef.current = false;
    else if (distanceFromBottom < 120) followChatRef.current = true;
    lastScrollTopRef.current = scrollTop;
    if (container.scrollTop < 80 && visibleCount < messages.length) {
      pendingScrollRestoreRef.current = {
        scrollHeight: container.scrollHeight,
        scrollTop: container.scrollTop,
      };
      setVisibleCount((v) => Math.min(v + MESSAGE_WINDOW_SIZE, messages.length));
    }
  };

  useLayoutEffect(() => {
    const container = messagesContainerRef.current;
    const prev = pendingScrollRestoreRef.current;
    if (container && prev != null) {
      container.scrollTop = prev.scrollTop + (container.scrollHeight - prev.scrollHeight);
      pendingScrollRestoreRef.current = null;
    }
  }, [visibleCount]);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxImage]);

  const composerPlaceholder =
    attachedImages.length > 0
      ? t("chat.ph_images")
      : attachedElements.length > 0
      ? t("chat.ph_items")
      : buildStageOpen
      ? t("chat.ph_build")
      : t("chat.ph_default");

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      const needed = el.scrollHeight;
      el.style.height = `${Math.min(200, Math.max(40, needed))}px`;
      el.style.overflowY = needed > 200 ? "auto" : "hidden";
    };
    fit();
    // The text (or the placeholder) wraps differently when the chat panel is resized
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [input, composerPlaceholder]);

  // The overlay or local PoB2 watcher can change or auto-load the active session's build.
  // Follow it, otherwise the chat would keep sending the build as it was before.
  const activeSessionIdRef = useRef<string | null>(null);
  const loadedBuildRef = useRef<MobalyticsBuild | null>(null);
  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);
  useEffect(() => {
    loadedBuildRef.current = loadedBuild;
  }, [loadedBuild]);

  useEffect(() => {
    const es = new EventSource(getOverlayEventsUrl());
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "client_log" && msg.payload) {
          setClientLog(msg.payload as ClientLogState);
          return;
        }
        if (msg.type === "pob_build_synced" || msg.type === "poe_character_synced") {
          // A local PoB2 save changed or an account character was imported: reload what it touched
          const syncedSid = msg.payload?.session_id;
          listSessions().then(setSessions).catch(() => {});
          if (
            syncedSid &&
            (!activeSessionIdRef.current ||
              !loadedBuildRef.current ||
              syncedSid === activeSessionIdRef.current)
          ) {
            void loadSession(syncedSid);
          }
          return;
        }
        if (msg.type !== "build_updated") return;
        const sid = activeSessionIdRef.current;
        const changed = msg.payload?.session_id ?? msg.session_id;
        if (!sid || changed !== sid) return;
        getSession(sid)
          .then((detail) => {
            if (activeSessionIdRef.current !== sid) return;
            setLoadedBuild(detail.loaded_build || null);
            setActiveMemory(detail.character_memory || EMPTY_MEMORY);
          })
          .catch(() => {});
      } catch {
        // not JSON (keep-alive comment): ignore
      }
    };
    return () => es.close();
  }, []);

  // Current zone at start; later changes arrive as "client_log" events
  useEffect(() => {
    getOverlayState()
      .then((s) => setClientLog(s.client_log))
      .catch(() => {});
  }, []);

  const loadSession = async (sid: string) => {
    if (isStreaming) detachStream();
    try {
      const detail = await getSession(sid);
      setActiveSessionId(detail.id);
      setActiveEnvKey(detail.env_key || "general");
      setActiveEnvTitle(
        detail.env_title && detail.env_title !== "Genel / Serbest"
          ? detail.env_title
          : "General"
      );
      setActiveTitle(detail.title);
      setActiveMemory(detail.character_memory || EMPTY_MEMORY);
      setLoadedBuild(detail.loaded_build || null);
      setBuildStageOpen(Boolean(detail.loaded_build));
      setMobaUrl(detail.loaded_build?.url || "");
      setActiveVariantIdx(0);
      setAttachedElements([]);
      setAttachedImages([]);
      setImageNotice(null);
      const loadedMsgs = (detail.messages || []).map(toUIMessage);
      setMessages(loadedMsgs);
      const latestCompare = [...loadedMsgs].reverse().find((m) => m.comparePlan)?.comparePlan ?? null;
      setActiveComparePlan(latestCompare);
      setVisibleCount(MESSAGE_WINDOW_SIZE);
    } catch {
      // Yoksay
    }
  };

  const handleNewSessionInEnv = async (
    envKey = "general",
    envTitle = "General"
  ) => {
    if (isStreaming) detachStream();
    try {
      const created = await createSession(
        envKey === "general" ? "New Build Session" : `${envTitle} — New Chat`,
        undefined,
        envKey,
        envTitle
      );
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      setActiveEnvKey(created.env_key || envKey);
      setActiveEnvTitle(created.env_title || envTitle);
      setActiveTitle(created.title);
      setActiveMemory(created.character_memory || EMPTY_MEMORY);
      setLoadedBuild(created.loaded_build || null);
      setBuildStageOpen(Boolean(created.loaded_build));
      setMobaUrl(created.loaded_build?.url || "");
      setActiveVariantIdx(0);
      setAttachedElements([]);
      setAttachedImages([]);
      setImageNotice(null);
      setMessages([]);
      setVisibleCount(MESSAGE_WINDOW_SIZE);
      setInput("");
    } catch {
      setActiveSessionId(null);
      setMessages([]);
    }
  };

  const handleDeleteSession = async (e: React.MouseEvent, sid: string) => {
    e.stopPropagation();
    setConfirmDeleteChat(false);
    try {
      await deleteSession(sid);
      const remaining = sessions.filter((s) => s.id !== sid);
      setSessions(remaining);
      if (activeSessionId === sid) {
        if (remaining.length > 0) {
          await loadSession(remaining[0].id);
        } else {
          setActiveSessionId(null);
          setActiveEnvKey("general");
          setActiveEnvTitle("General");
          setActiveTitle("New Build Session");
          setActiveMemory(EMPTY_MEMORY);
          setLoadedBuild(null);
          setMessages([]);
        }
      }
    } catch {
      // Yoksay
    }
  };

  const handleDeleteBuildEnv = async (envKey: string) => {
    const toDelete = sessions.filter((s) => (s.env_key || "general") === envKey);
    if (toDelete.length === 0) return;
    const deletedIds = new Set<string>();
    for (const s of toDelete) {
      try {
        await deleteSession(s.id);
        deletedIds.add(s.id);
      } catch {
        // Ignore individual failures
      }
    }
    if (deletedIds.size === 0) return;
    const remaining = sessions.filter((s) => !deletedIds.has(s.id));
    setSessions(remaining);
    if (activeSessionId && deletedIds.has(activeSessionId)) {
      if (remaining.length > 0) {
        await loadSession(remaining[0].id);
      } else {
        setActiveSessionId(null);
        setActiveEnvKey("general");
        setActiveEnvTitle("General");
        setActiveTitle("New Build Session");
        setActiveMemory(EMPTY_MEMORY);
        setLoadedBuild(null);
        setMessages([]);
      }
    }
  };

  const handleSaveMemory = async (newTitle: string, newMemory: CharacterMemory) => {
    const sid = activeSessionId;
    if (!sid) {
      const created = await createSession(newTitle, newMemory, activeEnvKey, activeEnvTitle);
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      setActiveTitle(created.title);
      setActiveMemory(created.character_memory);
      return;
    }
    const updated = await updateSession(sid, {
      title: newTitle,
      character_memory: newMemory,
    });
    setActiveTitle(updated.title);
    setActiveMemory(updated.character_memory);
    setSessions((prev) =>
      prev.map((s) =>
        s.id === updated.id
          ? {
              ...s,
              title: updated.title,
              character_memory: updated.character_memory,
              updated_at: updated.updated_at,
            }
          : s
      )
    );
  };

  const handleLaunchOverlay = async () => {
    setOverlayLaunching(true);
    setMobaError(null);
    try {
      const res = await launchInGameOverlay();
      setOverlayStatus(t(res.already_running ? "nav.overlay_active" : "nav.overlay_launched"));
      window.setTimeout(() => {
        setOverlayStatus(null);
      }, 4000);
    } catch (err) {
      setMobaError(errorText("err.overlay_launch", err));
    } finally {
      setOverlayLaunching(false);
    }
  };

  // Discard items equipped from the overlay, the chat or the paste dialog
  const [undoingLocal, setUndoingLocal] = useState(false);
  const handleUndoLocalChanges = async () => {
    const sid = activeSessionId;
    if (!sid || undoingLocal) return;
    setUndoingLocal(true);
    setMobaError(null);
    try {
      const res = await undoOverlayLocalChanges(sid);
      if (activeSessionIdRef.current === sid) setLoadedBuild(res.loaded_build);
    } catch (err) {
      setMobaError(errorText("err.undo", err));
    } finally {
      setUndoingLocal(false);
    }
  };

  const handleSyncLocalPoB = async () => {
    if (mobaLoading) return;
    const localChanges = loadedBuild?.local_changes?.length ?? 0;
    if (
      localChanges > 0 &&
      !window.confirm(t("local.refresh_confirm", { n: localChanges }))
    ) {
      return;
    }
    setMobaLoading(true);
    setMobaError(null);
    try {
      const parsed = await syncLocalPoB2Build(activeSessionId);
      setLoadedBuild(parsed);
      setBuildStageOpen(true);
      setActiveVariantIdx(0);
      setWorkspaceTab("equipment");
      setAttachedElements([]);

      if (parsed.session) {
        const s = parsed.session;
        setActiveSessionId(s.id);
        setActiveEnvKey(s.env_key || parsed.url);
        setActiveEnvTitle(s.env_title || parsed.title);
        setActiveTitle(s.title);
        setActiveMemory(s.character_memory || EMPTY_MEMORY);
        setMessages(
          (s.messages || []).map(toUIMessage)
        );
        setSessions((prev) => [s, ...prev.filter((item) => item.id !== s.id)]);
      }
    } catch (err) {
      setMobaError(errorText("err.refresh", err));
    } finally {
      setMobaLoading(false);
    }
  };

  const handleLoadMobalytics = async (e?: React.FormEvent) => {
    e?.preventDefault();
    await importBuild(mobaUrl);
  };

  const importBuild = async (source: string): Promise<boolean> => {
    const clean = source.trim();
    if (!clean || mobaLoading) return false;
    setMobaLoading(true);
    setMobaError(null);
    try {
      const isMobalytics = clean.toLowerCase().includes("mobalytics.gg");
      const parsed = isMobalytics
        ? await parseMobalyticsBuild(clean, activeSessionId)
        : await importPoB2Build(clean, activeSessionId);
      setLoadedBuild(parsed);
      setBuildStageOpen(true);
      setActiveVariantIdx(0);
      setWorkspaceTab("equipment");
      setAttachedElements([]);

      // Switch immediately to the new/isolated Environment session returned by backend
      if (parsed.session) {
        const s = parsed.session;
        setActiveSessionId(s.id);
        setActiveEnvKey(s.env_key || parsed.url);
        setActiveEnvTitle(s.env_title || parsed.title);
        setActiveTitle(s.title);
        setActiveMemory(s.character_memory || EMPTY_MEMORY);
        setMessages(
          (s.messages || []).map(toUIMessage)
        );
        setSessions((prev) => [s, ...prev.filter((item) => item.id !== s.id)]);
      }
      return true;
    } catch (err) {
      setMobaError(errorText("err.import", err));
      return false;
    } finally {
      setMobaLoading(false);
    }
  };

  const attachElement = (el: AttachedBuildElement) => {
    setAttachedElements((prev) => {
      if (prev.some((x) => x.kind === el.kind && x.name === el.name)) return prev;
      return [...prev, el];
    });
    textareaRef.current?.focus();
  };

  const attachImageFiles = (files: File[]) => {
    const validFiles = files.filter((f) => f.type.startsWith("image/"));
    if (validFiles.length === 0) return;

    setImageNotice(null);
    const availableSlots = Math.max(0, MAX_ATTACHED_IMAGES - attachedImages.length);
    if (availableSlots === 0) {
      setImageNotice(t("chat.img_max", { max: MAX_ATTACHED_IMAGES }));
      return;
    }
    if (validFiles.length > availableSlots) {
      setImageNotice(t("chat.img_some", { n: availableSlots, max: MAX_ATTACHED_IMAGES }));
    }

    validFiles.slice(0, availableSlots).forEach((file) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        if (!dataUrl || !dataUrl.startsWith("data:image/")) return;
        if (dataUrl.length > MAX_IMAGE_DATA_URL_CHARS) {
          setImageNotice(t("chat.img_large"));
          return;
        }
        setAttachedImages((prev) =>
          prev.length < MAX_ATTACHED_IMAGES ? [...prev, dataUrl] : prev
        );
      };
      reader.readAsDataURL(file);
    });
    textareaRef.current?.focus();
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (
      e.dataTransfer.types.includes(DRAG_MIME) ||
      e.dataTransfer.types.includes("Files")
    ) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!isDragOver) setIsDragOver(true);
    }
  };

  const handleDragLeave = () => {
    if (isDragOver) setIsDragOver(false);
  };

  const handleDeleteActiveChat = async (e: React.MouseEvent) => {
    if (!activeSessionId) return;
    if (!confirmDeleteChat) {
      e.stopPropagation();
      setConfirmDeleteChat(true);
      return;
    }
    await handleDeleteSession(e, activeSessionId);
  };

  useEffect(() => {
    setConfirmDeleteChat(false);
  }, [activeSessionId]);

  useEffect(() => {
    if (!confirmDeleteChat) return;
    const timer = window.setTimeout(() => setConfirmDeleteChat(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmDeleteChat]);

  useEffect(() => {
    if (!chatFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !lightboxImage && !itemModalOpen && !memoryModalOpen && !settingsOpen) {
        setChatFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chatFullscreen, lightboxImage, itemModalOpen, memoryModalOpen, settingsOpen]);

  const attachDocumentFiles = async (files: File[]) => {
    const allowedExts = [".pdf", ".md", ".markdown", ".txt", ".docx"];
    const valid = files.filter((f) => {
      const lower = f.name.toLowerCase();
      return allowedExts.some((ext) => lower.endsWith(ext));
    });
    if (valid.length === 0) {
      setImageNotice("Supported documents: .pdf, .md, .markdown, .txt, .docx");
      return;
    }
    const existingDocs = attachedElements.filter((el) => el.kind === "document").length;
    const remainingSlots = Math.max(0, 4 - existingDocs);
    if (remainingSlots === 0) {
      setImageNotice("You can attach up to 4 documents per message.");
      return;
    }
    setDocUploading(true);
    setImageNotice(null);
    try {
      for (const file of valid.slice(0, remainingSlots)) {
        if (file.size > 10 * 1024 * 1024) {
          setImageNotice(`${file.name} is too large (max 10 MB).`);
          continue;
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
          reader.readAsDataURL(file);
        });
        const doc = await extractChatDocument(file.name, dataUrl);
        const cardId = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const subtitle = doc.pages
          ? `${doc.pages}p • ${doc.char_count.toLocaleString()} chars${doc.truncated ? " (truncated)" : ""}`
          : `${doc.char_count.toLocaleString()} chars${doc.truncated ? " (truncated)" : ""}`;
        setAttachedElements((prev) => [
          ...prev,
          {
            kind: "document",
            name: doc.name,
            subtitle,
            data: { source: "document", card_id: cardId, ...doc },
          },
        ]);
      }
    } catch (err) {
      setImageNotice(err instanceof Error ? err.message : "Could not attach document.");
    } finally {
      setDocUploading(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const raw = e.dataTransfer.getData(DRAG_MIME);
    if (raw) {
      try {
        const el = JSON.parse(raw) as AttachedBuildElement;
        attachElement(el);
      } catch {
        // Ignore malformed drag payload
      }
      return;
    }
    const allFiles = Array.from(e.dataTransfer.files || []);
    const droppedImages = allFiles.filter((f) => f.type.startsWith("image/"));
    if (droppedImages.length > 0) {
      attachImageFiles(droppedImages);
    }
    const docExts = [".pdf", ".md", ".markdown", ".txt", ".docx"];
    const droppedDocs = allFiles.filter((f) =>
      docExts.some((ext) => f.name.toLowerCase().endsWith(ext))
    );
    if (droppedDocs.length > 0) {
      void attachDocumentFiles(droppedDocs);
    }
  };

  // Leaving a chat only drops its stream: the server finishes the answer and saves it
  const detachStream = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
    setMessages((prev) =>
      prev.map((m) => (m.isStreaming ? { ...m, isStreaming: false } : m))
    );
  };

  const handleStop = () => {
    if (turnIdRef.current) void stopChatTurn(turnIdRef.current);
    detachStream();
  };

  // ``onlyElement``: a one-click question about one thing; the draft and its attachments are kept
  const sendMessage = async (textOverride?: string, onlyElement?: AttachedBuildElement) => {
    const rawContent = (textOverride ?? input).trim();
    if (
      (!rawContent && attachedElements.length === 0 && attachedImages.length === 0) ||
      isStreaming
    ) {
      return;
    }

    if (!onlyElement && !attachedElements.length && !attachedImages.length && isBuildSource(rawContent)) {
      if (await importBuild(rawContent)) setInput("");
      return;
    }

    const currentImages = onlyElement ? [] : [...attachedImages];
    const currentAttached = onlyElement ? [onlyElement] : [...attachedElements];
    const pastedAttached = currentAttached.filter((e) => e.data?.source === "pasted_item");
    const docAttached = currentAttached.filter(
      (e) => e.kind === "document" || e.data?.source === "document"
    );
    const buildAttached = currentAttached.filter(
      (e) =>
        e.data?.source !== "pasted_item" &&
        e.data?.source !== "overlay_compare" &&
        e.kind !== "document" &&
        e.data?.source !== "document"
    );
    const attachedNames = buildAttached.map((e) => `${e.name} (${shownSubtitle(e.subtitle)})`).join(", ");
    const docNames = docAttached.map((e) => e.name).join(", ");

    let content = rawContent;
    if (!content) {
      if (docAttached.length > 0 && pastedAttached.length === 0 && buildAttached.length === 0) {
        content = `Please read and analyze the attached document(s): ${docNames}`;
      } else if (pastedAttached.length > 0 && buildAttached.length === 0) {
        content =
          pastedAttached.length >= 2
            ? t("chat.q_compare_items")
            : t("chat.q_analyze_item");
      } else if (buildAttached.length > 0) {
        content = t("chat.q_why_used", { names: attachedNames });
      } else if (currentImages.length > 0) {
        content = t("chat.q_screenshot");
      }
    }

    const displayContent =
      buildAttached.length > 0 && rawContent && pastedAttached.length === 0
        ? `[${t("chat.selected", { names: attachedNames })}]\n${rawContent}`
        : docAttached.length > 0 && rawContent && pastedAttached.length === 0
        ? `[Attached: ${docNames}]\n${rawContent}`
        : content;

    let sid = activeSessionId;
    if (!sid) {
      try {
        const created = await createSession(
          "New Build Session",
          undefined,
          activeEnvKey,
          activeEnvTitle
        );
        sid = created.id;
        setActiveSessionId(created.id);
        setActiveTitle(created.title);
        setActiveMemory(created.character_memory || EMPTY_MEMORY);
        setSessions((prev) => [created, ...prev]);
      } catch {
        sid = null;
      }
    }

    const userMsg: UIMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: displayContent,
      attachedElements: currentAttached.length > 0 ? currentAttached : undefined,
      images: currentImages.length > 0 ? currentImages : undefined,
    };
    const assistantId = crypto.randomUUID();
    const assistantPlaceholder: UIMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      statuses: [],
      sources: [],
      isStreaming: true,
    };

    const nextHistory = [...messages, userMsg];
    followChatRef.current = true; // show the answer even when the chat was scrolled up
    setMessages([...nextHistory, assistantPlaceholder]);
    if (!onlyElement) {
      setInput("");
      setAttachedElements([]);
      setAttachedImages([]);
      setImageNotice(null);
    }
    setIsStreaming(true);

    const activeVariant =
      loadedBuild?.variants?.[activeVariantIdx] || loadedBuild?.variants?.[0] || null;
    const loadedBuildContext =
      loadedBuild && activeVariant
        ? {
            title: loadedBuild.title,
            url: loadedBuild.url,
            tags: loadedBuild.tags,
            guide_notes: loadedBuild.guide_notes,
            pob_stats: loadedBuild.pob_stats,
            pob_config: loadedBuild.pob_config,
            active_variant_title: activeVariant.title,
            items: activeVariant.items,
            swap_items: activeVariant.swap_items,
            skills: activeVariant.skills,
            passives: activeVariant.passives,
          }
        : null;

    const controller = new AbortController();
    abortRef.current = controller;
    turnIdRef.current = assistantId;

    try {
      await streamChat(
        nextHistory.map((m) => ({ role: m.role, content: m.content })),
        mode,
        sourcesMode,
        (event) => {
          if (event.type === "build_updated") {
            // The assistant equipped the compared item this turn: show the new build right away
            if (event.session_id === activeSessionIdRef.current) {
              setLoadedBuild(event.loaded_build || null);
              setActiveMemory(event.character_memory || EMPTY_MEMORY);
            }
            return;
          }

          if (event.type === "passive_plan" && sid === activeSessionIdRef.current) {
            markPlanOnTree(event.plan);
          }

          if (event.type === "session_updated") {
            const s = event.session;
            setActiveTitle(s.title);
            setActiveMemory(s.character_memory || EMPTY_MEMORY);
            setSessions((prev) => {
              const others = prev.filter((item) => item.id !== s.id);
              return [s, ...others];
            });
            return;
          }

          setMessages((prev) =>
            prev.map((msg) => {
              if (msg.id !== assistantId) return msg;

              if (event.type === "status") {
                const existing = msg.statuses || [];
                if (existing[existing.length - 1] === event.label) return msg;
                return { ...msg, statuses: [...existing, event.label] };
              }
              if (event.type === "token") {
                return { ...msg, content: msg.content + event.text };
              }
              if (event.type === "comparisons") {
                return { ...msg, comparisons: event.comparisons };
              }
              if (event.type === "passive_plan") {
                return { ...msg, passivePlan: event.plan };
              }
              if (event.type === "compare_plan") {
                setActiveComparePlan(event.plan);
                return { ...msg, comparePlan: event.plan };
              }
              if (event.type === "citations") {
                return { ...msg, sources: event.sources };
              }
              if (event.type === "done") {
                return { ...msg, isStreaming: false };
              }
              if (event.type === "error") {
                return { ...msg, isStreaming: false, error: event.message, signIn: event.sign_in };
              }
              return msg;
            })
          );
        },
        controller.signal,
        sid,
        currentAttached,
        loadedBuildContext,
        currentImages,
        assistantId
      );
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantId
              ? {
                  ...msg,
                  isStreaming: false,
                  error:
                    err instanceof Error ? err.message : t("err.server"),
                }
              : msg
          )
        );
      }
    } finally {
      setIsStreaming(false);
      abortRef.current = null;
    }
  };

  const handleItemEquipped = (res: OverlayLocalChangeResponse) => {
    if (activeSessionIdRef.current === res.session_id) setLoadedBuild(res.loaded_build);
  };

  const handleAskAboutItem = (comparison: OverlayComparisonResult) => {
    const { prompt, element } = askAboutComparison(comparison);
    sendMessage(prompt, element);
  };

  /** Put the question before this unanswered message back into the box, unless something is typed there. */
  const restoreQuestion = (answerId: string) => {
    const question = messages[messages.findIndex((m) => m.id === answerId) - 1];
    if (question?.role === "user" && !input.trim()) prefillInput(question.content);
  };

  // Put the start of a question before whatever is already typed
  const prefillInput = (text: string) => {
    setInput((prev) => (prev.startsWith(text) ? prev : text + prev));
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const attachPastedItemText = (rawItemText: string) => {
    const chunks = splitPoeItemChunks(rawItemText);
    if (chunks.length === 0) return;

    const newCards = chunks.map((chunk) => {
      const preview = quickParseItemPreview(chunk);
      const cardId = crypto.randomUUID();
      const subtitleParts = [preview.rarity, preview.base_type !== preview.name ? preview.base_type : preview.item_class].filter(Boolean);
      const card: AttachedBuildElement = {
        kind: "item",
        name: preview.name || preview.base_type || "PoE 2 Item",
        subtitle: subtitleParts.join(" • ") || "PoE 2 Item",
        data: {
          source: "pasted_item",
          card_id: cardId,
          raw_text: chunk,
          parsed: preview,
          parsing: true,
        },
      };
      return { cardId, chunk, card };
    });

    setAttachedElements((prev) => [...prev, ...newCards.map((c) => c.card)]);
    textareaRef.current?.focus();

    for (const { cardId, chunk } of newCards) {
      parsePoE2Items(chunk)
        .then((items) => {
          const parsed = items[0];
          if (!parsed) return;
          const subtitleParts = [
            parsed.rarity,
            parsed.base_type && parsed.base_type !== parsed.name
              ? parsed.base_type
              : parsed.item_class,
          ].filter(Boolean);
          setAttachedElements((prev) =>
            prev.map((el) =>
              el.data?.card_id === cardId
                ? {
                    ...el,
                    name: parsed.name || parsed.base_type || el.name,
                    subtitle: subtitleParts.join(" • ") || el.subtitle,
                    data: {
                      ...el.data,
                      parsed,
                      parsing: false,
                    },
                  }
                : el
            )
          );
        })
        .catch(() => {
          setAttachedElements((prev) =>
            prev.map((el) =>
              el.data?.card_id === cardId
                ? { ...el, data: { ...el.data, parsing: false } }
                : el
            )
          );
        });
    }
  };

  const handleTextareaPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    const imageFiles = items
      ? Array.from(items)
          .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
          .map((it) => it.getAsFile())
          .filter((f): f is File => Boolean(f))
      : [];

    if (imageFiles.length > 0) {
      e.preventDefault();
      attachImageFiles(imageFiles);
      return;
    }

    const pasted = e.clipboardData?.getData("text/plain") || "";
    if (isPoeItemText(pasted)) {
      e.preventDefault();
      attachPastedItemText(pasted);
    }
  };

  const handleInsertItem = (rawItemText: string) => {
    if (isPoeItemText(rawItemText)) {
      attachPastedItemText(rawItemText);
      return;
    }
    setInput((prev) => (prev.trim() ? `${prev.trim()}\n\n${rawItemText}` : rawItemText));
  };

  const zoneChip = clientLog?.zone ? (
    <span
      className="inline-flex min-w-0 items-center gap-1 rounded border border-[#321e20] bg-[#1a1a23] px-2 py-1 text-[11px] text-[#d6c9bf]"
      title={
        t("zone.tip") +
        (clientLog.character_name ? `\n${t("common.character")}: ${clientLog.character_name}` : "")
      }
    >
      <MapPin className="h-3 w-3 shrink-0 text-[#a78bfa]" />
      <span className="max-w-[160px] truncate">{clientLog.zone}</span>
      {clientLog.area_level ? <span className="text-[#a78bfa]">L{clientLog.area_level}</span> : null}
      {clientLog.character_level ? (
        <span className="shrink-0 text-[#92919c]">· Lv {clientLog.character_level}</span>
      ) : null}
    </span>
  ) : null;

  const treeClass = loadedBuild?.class_name || activeMemory.class_name || "";
  const treeAscendancy = loadedBuild?.ascendancy || activeMemory.ascendancy || "";
  const shownKeystones =
    (loadedBuild?.variants?.[activeVariantIdx] || loadedBuild?.variants?.[0])?.passives?.keystones ?? [];
  const pastedElements = [...attachedElements, ...visibleMessages.flatMap((m) => m.attachedElements ?? [])];
  const { locName, locStat } = useLocalizedGameTexts(
    [
      "Ranger",
      "Arcane Archery",
      ...[activeMemory, ...sessions.map((s) => s.character_memory)].map(
        (m) => m?.ascendancy || m?.class_name || ""
      ),
      ...shownKeystones.map((k) => k.name),
      loadedBuild?.main_skill ?? "",
      loadedBuild?.auto_main_skill?.selected ?? "",
      ...(loadedBuild?.local_changes ?? []).flatMap((c) => [c.item, c.replaced ?? ""]),
      ...pastedElements.flatMap((el) => [el.name, ...el.subtitle.split(" • ")]),
    ],
    [
      ...shownKeystones.flatMap((k) => k.stats ?? []),
      ...pastedElements.flatMap((el) => (el.data?.parsed as ParsedPoEItem | undefined)?.mods ?? []),
    ]
  );
  // "Rare • Warmonger Bow": the rarity is a UI word, the base type a game name
  const shownSubtitle = (subtitle: string) =>
    subtitle.split(" • ").map((part) => locName(ts(part))).join(" • ");
  const memSummary = summarizeMemory(activeMemory, t, locName);
  const activeVariant =
    loadedBuild?.variants?.[activeVariantIdx] || loadedBuild?.variants?.[0] || null;

  const treeKey = `${treeClass}:${treeAscendancy}:${lang}`;
  useEffect(() => {
    const cached = getCachedPassiveTreeLayout(treeClass, treeAscendancy, lang);
    if (cached) {
      setLoadedLayout({ key: treeKey, data: cached });
      return;
    }
    let cancelled = false;
    loadPassiveTreeLayout(treeClass, treeAscendancy, lang)
      .then((data) => {
        if (!cancelled) setLoadedLayout({ key: treeKey, data });
      })
      .catch(() => {
        // Non-fatal: PassiveTreeCanvas retries if the user opens the tree tab.
      });
    return () => {
      cancelled = true;
    };
  }, [treeClass, treeAscendancy, lang, treeKey]);
  // Never the tree of the class or language shown before
  const treeLayout = loadedLayout?.key === treeKey ? loadedLayout.data : null;

  const passiveLookup = useMemo(
    () => (treeLayout ? buildPassiveNodeLookup(treeLayout) : null),
    [treeLayout]
  );

  const selectedPassiveIds = activeVariant?.passives?.selected_ids ?? NO_PASSIVES;
  const allocatedNodeIdSet = useMemo(
    () => new Set(selectedPassiveIds),
    [selectedPassiveIds]
  );

  const allocatedDistances = useMemo(
    () =>
      passiveLookup && allocatedNodeIdSet.size > 0
        ? computeDistancesFromAllocated(passiveLookup.adj, allocatedNodeIdSet)
        : undefined,
    [passiveLookup, allocatedNodeIdSet]
  );

  const handleHoverPassiveNode = useCallback((hl: PassiveNodeHighlight | null) => {
    setHoveredPassive(hl);
  }, []);

  const handleClickPassiveNode = useCallback((hl: PassiveNodeHighlight) => {
    setPinnedPassive((prev) =>
      prev?.node.id === hl.node.id ? null : { ...hl, pinned: true }
    );
    setHoveredPassive(null);
    setBuildStageOpen(true);
    setWorkspaceTab("tree");
  }, []);

  const handleClearPassiveHighlight = useCallback(() => {
    setPinnedPassive(null);
    setHoveredPassive(null);
  }, []);

  // A highlight belongs to the chat and the build it was made for
  useEffect(() => {
    handleClearPassiveHighlight();
  }, [activeSessionId, treeKey, activeVariantIdx, handleClearPassiveHighlight]);

  // Esc closes one thing at a time, what lies on top first: the picture, the pinned link, the respec result
  const { plan: passivePlan, dismiss: dismissPassivePlan, show: showPassivePlan } = passiveRespec;
  const planCanBeClosed = Boolean(passivePlan) && buildStageOpen && workspaceTab === "tree";
  useEffect(() => {
    if (lightboxImage || (!pinnedPassive && !planCanBeClosed)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (pinnedPassive) handleClearPassiveHighlight();
      else if (!(e.target as Element | null)?.closest?.("input, textarea, select")) dismissPassivePlan();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxImage, pinnedPassive, planCanBeClosed, handleClearPassiveHighlight, dismissPassivePlan]);

  // A hidden build panel stays hidden: the plan is on the tree when it is opened
  const markPlanOnTree = useCallback(
    (plan: PassivePlan) => {
      handleClearPassiveHighlight();
      showPassivePlan(plan);
      setWorkspaceTab("tree");
    },
    [handleClearPassiveHighlight, showPassivePlan]
  );
  const showPlanOnTree = useCallback(
    (plan: PassivePlan) => {
      markPlanOnTree(plan);
      setBuildStageOpen(true);
    },
    [markPlanOnTree]
  );

  const loadedBuildId = /([0-9a-f]{40})\.xml$/.exec(loadedBuild?.pob_xml_path ?? "")?.[1];
  // Opening a chat puts its latest plan back on the tree, as long as it is for the loaded build
  useEffect(() => {
    const last = messages.findLast((m) => m.passivePlan)?.passivePlan;
    if (last?.build_id && last.build_id === loadedBuildId) showPassivePlan(last);
    // Only when the chat changes: a plan the user closed stays closed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);
  const planIsStale = Boolean(passivePlan?.build_id) && passivePlan?.build_id !== loadedBuildId;

  const activePassiveHighlight = hoveredPassive ?? pinnedPassive;

  const openWorkspaceTab = useCallback((tab: WorkspaceTab) => {
    setWorkspaceTab(tab);
    setChatFullscreen(false);
    setViewMode((prev) => (prev === "chat" ? "split" : prev));
  }, []);

  useEffect(() => {
    setCurrencyShortcut(loadCurrencyShortcut());
    const syncShortcut = () => setCurrencyShortcut(loadCurrencyShortcut());
    window.addEventListener(SHORTCUT_UPDATED_EVENT, syncShortcut);
    window.addEventListener("storage", syncShortcut);
    return () => {
      window.removeEventListener(SHORTCUT_UPDATED_EVENT, syncShortcut);
      window.removeEventListener("storage", syncShortcut);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.body.dataset.recordingShortcut === "true") return;
      if (!matchesShortcut(e, currencyShortcut)) return;
      e.preventDefault();
      openWorkspaceTab("currency");
      setCurrencyFocusTick((n) => n + 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currencyShortcut, openWorkspaceTab]);

  const dpsShort =
    loadedBuild?.pob_stats?.offence?.dps != null
      ? Math.round(loadedBuild.pob_stats.offence.dps).toLocaleString()
      : null;
  const ehpShort =
    loadedBuild?.pob_stats?.defence?.ehp != null && loadedBuild.pob_stats.defence.ehp > 0
      ? Math.round(loadedBuild.pob_stats.defence.ehp).toLocaleString()
      : null;

  const handleCharacterImported = useCallback(
    async (imported: MobalyticsBuild) => {
      const updated = await listSessions().catch(() => null);
      if (updated) {
        setSessions(updated);
      }
      const returnedSid = (imported as unknown as { session?: { id?: string } }).session?.id;
      const targetSid =
        returnedSid ||
        (updated && updated.length > 0 ? updated[0].id : null);
      if (targetSid) {
        await loadSession(targetSid);
      } else {
        setLoadedBuild(imported);
        setActiveVariantIdx(0);
      }
      setViewMode((prev) => (prev === "chat" ? "split" : prev));
      setChatFullscreen(false);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const switcherBuildSessions = useMemo(
    () =>
      envGroups
        .filter((g) => g.isBuildEnv && g.sessions.length > 0)
        .map((g) => {
          const latest = g.sessions[0];
          return {
            id: latest.id,
            title: shownTitle(latest.title, t),
            envKey: g.envKey,
            envTitle: shownTitle(g.envTitle, t),
            badge: summarizeMemory(latest.character_memory, t, locName),
          };
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [envGroups, t, locName]
  );

  return (
    <div className="vaal-bg flex h-screen overflow-hidden bg-[#0a0a0c] text-[#eae8e3]">
      {/* Tactical Sidebar Workstation (Concept C) */}
      {!chatFullscreen && (
        <TacticalSidebar
          collapsed={navCollapsed}
          onToggleCollapse={toggleNavCollapsed}
          activeTab={workspaceTab}
          viewMode={viewMode}
          onSelectTab={openWorkspaceTab}
          equipmentCount={activeVariant ? activeVariant.items.length + (activeVariant.swap_items?.length ?? 0) : 0}
          skillsCount={activeVariant ? activeVariant.skills.length : 0}
          currencyShortcut={currencyShortcut}
          sessionsOpen={sidebarOpen}
          onToggleSessions={() => setSidebarOpen((v) => !v)}
          overlayLaunching={overlayLaunching}
          overlayStatus={overlayStatus}
          onLaunchOverlay={handleLaunchOverlay}
          memSummary={memSummary}
          onOpenMemory={() => setMemoryModalOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          characterTitle={shownTitle(loadedBuild?.title || activeEnvTitle, t)}
          loadedBuild={loadedBuild}
          updateStatus={updateStatus}
          updating={updatingUpdate}
          restarting={restartingUpdate}
          updateError={updateActionError}
          onCheckUpdate={() => void handleCheckUpdates()}
          onRunUpdate={() => void handleRunUpdate()}
          onRestartApp={() => void handleRestartForUpdate()}
        />
      )}

      {/* Collapsible Sessions Drawer */}
      {sidebarOpen && !chatFullscreen && (
        <aside className="flex w-60 shrink-0 flex-col border-r border-[#22222a] bg-[#0d0d11]">
          <div className="flex items-center justify-between border-b border-[#22222a] px-3 py-2.5">
            <div className="flex items-center gap-1.5">
              <FolderKanban className="h-3.5 w-3.5 text-[#a78bfa]" />
              <span className="text-xs font-semibold tracking-wide text-[#eae8e3]">
                {t("nav.environments")}
              </span>
            </div>
            <button
              onClick={() => handleNewSessionInEnv("general", "General")}
              className="inline-flex items-center gap-1 rounded-md border border-[#2a2a35] bg-[#141418] px-2 py-1 text-[11px] font-medium text-[#eae8e3] transition hover:border-[#a78bfa]/60 hover:text-[#a78bfa]"
              title={t("nav.new_chat_in", { name: t("nav.general") })}
            >
              <Plus className="h-3 w-3" />
              {t("nav.new_chat")}
            </button>
          </div>

          <div className="flex-1 space-y-2 overflow-y-auto p-2">
            {envGroups.length === 0 ? (
              <div className="px-2 py-6 text-center text-xs text-[#787882]">
                {t("nav.no_sessions")}
              </div>
            ) : (
              envGroups.map((group) => {
                const isCollapsed = Boolean(collapsedEnvs[group.envKey]);
                const isActiveEnv = group.envKey === activeEnvKey;
                return (
                  <div
                    key={group.envKey}
                    className={`rounded-lg border ${
                      isActiveEnv
                        ? "border-[#2e2e3a] bg-[#141418]"
                        : "border-[#1f1f27] bg-[#101014]"
                    }`}
                  >
                    {/* Environment Header */}
                    <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                      <button
                        onClick={() =>
                          setCollapsedEnvs((prev) => ({
                            ...prev,
                            [group.envKey]: !prev[group.envKey],
                          }))
                        }
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#72727d]" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#72727d]" />
                        )}
                        {group.isBuildEnv ? (
                          <Swords className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#9c9ca6]" />
                        )}
                        <span
                          className="line-clamp-2 min-w-0 break-words text-[11px] font-medium text-[#eae8e3]"
                          title={shownTitle(group.envTitle, t)}
                        >
                          {shownTitle(group.envTitle, t)}
                        </span>
                      </button>
                      <button
                        onClick={() => handleNewSessionInEnv(group.envKey, group.envTitle)}
                        className="rounded p-1 text-[#82828d] hover:bg-[#1e1e26] hover:text-[#a78bfa]"
                        title={t("nav.new_chat_in", { name: shownTitle(group.envTitle, t) })}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {/* Sessions inside this Environment */}
                    {!isCollapsed && (
                      <div className="space-y-0.5 border-t border-[#1e1e26] p-1">
                        {group.sessions.map((s) => {
                          const isActive = s.id === activeSessionId;
                          const badge = summarizeMemory(s.character_memory, t, locName);
                          return (
                            <div
                              key={s.id}
                              onClick={() => loadSession(s.id)}
                              className={`group flex cursor-pointer items-start justify-between gap-1.5 rounded-md px-2 py-1.5 transition ${
                                isActive
                                  ? "bg-[#1c1c24] text-[#f5f3ee] ring-1 ring-[#a78bfa]/40"
                                  : "text-[#a4a3ad] hover:bg-[#17171f]"
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-start gap-1.5">
                                  <MessageSquare className="mt-0.5 h-3 w-3 shrink-0 text-[#a78bfa]" />
                                  <span
                                    className="line-clamp-2 min-w-0 break-words text-[11px] font-medium"
                                    title={shownTitle(s.title, t)}
                                  >
                                    {shownTitle(s.title, t)}
                                  </span>
                                </div>
                                {badge && (
                                  <div className="mt-0.5 truncate pl-4 text-[10px] text-[#7c7b85]">
                                    {badge}
                                  </div>
                                )}
                              </div>
                              <button
                                onClick={(e) => handleDeleteSession(e, s.id)}
                                className="rounded p-0.5 text-[#787882] opacity-55 transition hover:bg-[#22222a] hover:text-rose-400 hover:opacity-100 group-hover:opacity-100"
                                title={t("nav.delete_session")}
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>
      )}

      {/* Right Main Column: Single 44px Header + Workspace Split Area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {!chatFullscreen && (
          <header className="flex min-h-[2.85rem] shrink-0 items-center justify-between gap-3 border-b border-[#22222a] bg-[#0c0c10] px-3.5 py-1">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              {navCollapsed && (
                <span className="shrink-0 text-sm font-semibold tracking-tight text-[#f5f3ee]">
                  Path of Assistant
                </span>
              )}
              <div className="hidden min-w-0 md:block">
                <CharacterSwitcher
                  activeLabel={shownTitle(loadedBuild?.title || activeEnvTitle, t)}
                  activeEnvKey={activeEnvKey}
                  dpsShort={dpsShort}
                  ehpShort={ehpShort}
                  buildSessions={switcherBuildSessions}
                  onSelectSession={(sid) => void loadSession(sid)}
                  onDeleteEnv={handleDeleteBuildEnv}
                  onCharacterImported={handleCharacterImported}
                  onSyncLocalPoB={handleSyncLocalPoB}
                  onOpenImport={() => setImportPopoverOpen(true)}
                  onOpenSettings={() => setSettingsOpen(true)}
                />
              </div>
              <div className="hidden xl:flex">{zoneChip}</div>
            </div>

            {/* Compact Right Actions */}
            <div className="flex shrink-0 items-center gap-1.5">
              {navCollapsed && updateStatus.state === "update_available" && (
                <button
                  type="button"
                  onClick={() => void handleRunUpdate()}
                  disabled={updatingUpdate}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#34d399]/60 bg-[#0d1f18] px-2.5 py-1 text-[11px] font-semibold text-[#6ee7b7] transition hover:bg-[#132e23] disabled:opacity-60"
                  title="Download and install update"
                >
                  {updatingUpdate ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  <span>{updatingUpdate ? "Updating…" : `Update v${updateStatus.latest ?? ""}`}</span>
                </button>
              )}
              {navCollapsed && updateStatus.state === "restart_pending" && (
                <button
                  type="button"
                  onClick={() => (updateStatus.can_restart ? void handleRestartForUpdate() : setSettingsOpen(true))}
                  disabled={restartingUpdate}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#a78bfa]/70 bg-[#1a1329] px-2.5 py-1 text-[11px] font-semibold text-[#e9d5ff] transition hover:bg-[#251b38] disabled:opacity-60"
                >
                  {restartingUpdate ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCw className="h-3.5 w-3.5" />
                  )}
                  <span>{restartingUpdate ? "Restarting…" : `Restart v${updateStatus.latest ?? ""}`}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setImportPopoverOpen((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                  importPopoverOpen
                    ? "border-[#a78bfa]/60 bg-[#1a1a22] text-[#a78bfa]"
                    : "border-[#22222a] bg-[#141418] text-[#d0cfd6] hover:border-[#3a3a48] hover:text-[#f5f3ee]"
                }`}
                title="Import build URL or PoB2 share code"
              >
                <Link2 className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t("nav.import_build")}</span>
              </button>

              <button
                type="button"
                onClick={handleSyncLocalPoB}
                disabled={mobaLoading}
                className="inline-flex items-center gap-1 rounded-md border border-[#22222a] bg-[#141418] px-2 py-1 text-[11px] font-medium text-[#a78bfa] transition hover:border-[#a78bfa]/60 disabled:opacity-45"
                title={t("nav.sync_tip")}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${mobaLoading ? "animate-spin" : ""}`} />
                <span className="hidden xl:inline">{t("nav.sync_pob")}</span>
              </button>

              {loadedBuild?.pob_xml_path && activeSessionId && (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const { code } = await exportPoB2Code(activeSessionId);
                      await navigator.clipboard.writeText(code);
                      setPobCopied(true);
                      window.setTimeout(() => setPobCopied(false), 3000);
                    } catch (err) {
                      setMobaError(err instanceof Error ? err.message : "Could not copy the build share code.");
                      setImportPopoverOpen(true);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-[#22222a] bg-[#141418] px-2 py-1 text-[11px] font-medium text-[#d0cfd6] transition hover:border-[#a78bfa]/60 hover:text-[#a78bfa]"
                  title={t("nav.send_solvedexile_tip")}
                >
                  {pobCopied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => setViewMode((prev) => (prev === "build" ? "split" : "build"))}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                  viewMode === "build"
                    ? "border-[#22222a] bg-[#141418] text-[#d0cfd6] hover:border-[#a78bfa]/60 hover:text-[#c4b5fd]"
                    : "border-[#4c3575] bg-[#1a1526] text-[#c4b5fd] hover:border-[#a78bfa]"
                }`}
                title={viewMode === "build" ? "Show AI Assistant" : "Hide AI Assistant"}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>{viewMode === "build" ? "Show AI" : "Hide AI"}</span>
              </button>
            </div>
          </header>
        )}

        {/* Collapsible Import Bar */}
        {importPopoverOpen && !chatFullscreen && (
          <div className="shrink-0 border-b border-[#22222a] bg-[#111116] px-4 py-2">
            <form
              onSubmit={async (e) => {
                await handleLoadMobalytics(e);
                setImportPopoverOpen(false);
              }}
              className="flex items-center gap-2"
            >
              <div className="relative flex-1">
                <Link2 className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#787882]" />
                <input
                  value={mobaUrl}
                  onChange={(e) => setMobaUrl(e.target.value)}
                  placeholder={t("nav.import_placeholder")}
                  autoFocus
                  className="w-full rounded-md border border-[#282834] bg-[#0a0a0c] py-1.5 pl-8 pr-3 text-xs text-[#eae8e3] placeholder:text-[#666672] focus:border-[#a78bfa] focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={mobaLoading || !mobaUrl.trim()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[#8b5cf6] px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-105 disabled:opacity-40"
              >
                {mobaLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t("nav.import_build")}
              </button>
              <button
                type="button"
                onClick={() => setImportPopoverOpen(false)}
                className="rounded-md p-1.5 text-[#8a8994] hover:bg-[#1e1e26] hover:text-[#eae8e3]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
            {mobaError && (
              <div className="mt-2 rounded-md border border-rose-500/40 bg-rose-950/30 px-3 py-1.5 text-xs text-rose-300">
                {mobaError}
              </div>
            )}
          </div>
        )}

        {/* Workspace Split Area */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Build Pane (Split or Full Build mode) */}
          {!chatFullscreen && (viewMode === "split" || viewMode === "build") && (
            <div className="flex min-w-0 flex-1 flex-col bg-[#0a0a0c]">
              {/* Conditional Variants / Guide URL Bar (Tabs live in TacticalSidebar) */}
              {loadedBuild && (loadedBuild.variants.length > 1 || loadedBuild.url.startsWith("http")) && (
                <div className="flex shrink-0 flex-nowrap items-center justify-end gap-2 overflow-x-auto border-b border-[#22222a] bg-[#0c0c10] px-4 py-1.5 [scrollbar-width:none]">
                  {loadedBuild.variants.length > 1 && (
                    <div className="flex shrink-0 items-center gap-1">
                      {loadedBuild.variants.map((v, idx) => (
                        <button
                          key={v.id}
                          onClick={() => setActiveVariantIdx(idx)}
                          className={`shrink-0 whitespace-nowrap rounded-md border px-2 py-1 text-[11px] transition ${
                            idx === activeVariantIdx
                              ? "border-[#a78bfa]/50 bg-[#1b1629] font-medium text-[#a78bfa]"
                              : "border-[#22222a] bg-[#141418] text-[#8e8d94] hover:text-[#eae8e3]"
                          }`}
                        >
                          {v.title}
                        </button>
                      ))}
                    </div>
                  )}
                  {loadedBuild.url.startsWith("http") && (
                    <a
                      href={loadedBuild.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[#22222a] bg-[#141418] px-2 py-1 text-[11px] text-[#a78bfa] hover:border-[#a78bfa]/60"
                    >
                      <span className="max-w-[200px] truncate">{loadedBuild.title}</span>
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  )}
                </div>
              )}

              {/* Build Workspace Content */}
              <div
                className={`[container-type:inline-size] flex-1 p-3 ${
                  workspaceTab === "tree" ? "overflow-hidden" : "overflow-y-auto"
                }`}
              >
            {workspaceTab === "currency" ? (
              <CurrencyPanel
                focusSearchTick={currencyFocusTick}
                onAskAssistant={(prompt) => {
                  setViewMode((prev) => (prev === "build" ? "split" : prev));
                  prefillInput(prompt);
                }}
              />
            ) : workspaceTab === "compare" ? (
              <GearComparePanel
                sessionId={activeSessionId}
                equippedItems={activeVariant?.items ?? []}
                initialSlot={compareSeed?.slot}
                initialListings={compareSeed?.listings}
                initialSelectedId={compareSeed?.selectedId}
                aiPlan={activeComparePlan}
                onClearAiPlan={() => setActiveComparePlan(null)}
              />
            ) : workspaceTab === "craft" ? (
              <CraftingPanel
                sessionId={activeSessionId}
                build={loadedBuild}
                activeVariant={activeVariant}
                onAskAssistant={(prompt) => {
                  setViewMode((prev) => (prev === "build" ? "split" : prev));
                  prefillInput(prompt);
                }}
                onEquipped={handleItemEquipped}
              />
            ) : workspaceTab === "tree" ? (
              <div className="flex h-full flex-col gap-3">
                <PassiveRespecPanel
                  respec={passiveRespec}
                  activeWeaponSet={activeVariant?.passives?.active_weapon_set || 1}
                  stale={planIsStale}
                />
                <PassiveTreeCanvas
                  key={treeKey}
                  characterClass={treeClass}
                  ascendancy={treeAscendancy}
                  selectedIds={selectedPassiveIds}
                  onSelectElement={attachElement}
                  layoutData={treeLayout}
                  highlightedNode={activePassiveHighlight}
                  onClearHighlight={handleClearPassiveHighlight}
                  weaponSetNodes={activeVariant?.passives?.weapon_set_nodes}
                  activeWeaponSet={activeVariant?.passives?.active_weapon_set || 1}
                  plan={passivePlan}
                />
                {passivePlan && <PassivePlanDetails plan={passivePlan} />}
              </div>
            ) : !loadedBuild || !activeVariant ? (
              <div className="flex h-full flex-col items-center justify-center text-center">
                <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-full border border-[#343442] bg-[#141418] text-[#a78bfa]">
                  <Sparkles className="h-6 w-6" />
                </div>
                <h2 className="font-display text-xl font-semibold text-[#eae8e3]">
                  {t("empty.title")}
                </h2>
                <p className="mt-2 max-w-md text-xs leading-relaxed text-[#92919c]">
                  {t("empty.body")}
                </p>
                <button
                  onClick={() => setWorkspaceTab("tree")}
                  className="mt-4 inline-flex items-center gap-1.5 rounded border border-[#4c3575] bg-[#181324] px-3.5 py-2 text-xs font-medium text-[#a78bfa] transition hover:border-[#a78bfa]"
                >
                  <Network className="h-4 w-4" />
                  {t("empty.open_tree")}
                </button>
              </div>
            ) : (
              <div className="flex w-full flex-col">
                {/* 3-Card PoE Character Summary Grid */}
                {loadedBuild.pob_stats &&
                  (loadedBuild.pob_stats.offence ||
                    loadedBuild.pob_stats.defence ||
                    loadedBuild.pob_stats.resistances) && (() => {
                    const warnings = resourceWarnings(loadedBuild.pob_stats, t);
                    const hasLocal = (loadedBuild.local_changes?.length ?? 0) > 0;
                    const resPen = loadedBuild.pob_config?.resistance_penalty;
                    const boss = loadedBuild.pob_config?.enemy_is_boss;
                    const keystones = activeVariant.passives?.keystones ?? [];
                    return (
                      <div className="mb-3 space-y-2">
                        <div className="grid grid-cols-1 gap-2.5 [@container(min-width:460px)]:grid-cols-3">
                          {/* Card 1: Offence */}
                          <div className="rounded-lg border border-[#22222a] bg-[#141418] px-3 py-2">
                            <div className="flex items-center justify-between gap-1 text-[10px] font-medium uppercase tracking-wider text-[#84838d]">
                              <span>{t("stats.offence")}</span>
                              {boss ? (
                                <span className="truncate rounded bg-[#1d1d26] px-1.5 py-px text-[9px] normal-case tracking-normal text-[#b3b2bc]">
                                  {boss}
                                </span>
                              ) : loadedBuild.pob_stats.defence?.spirit != null &&
                                loadedBuild.pob_stats.defence.spirit > 0 ? (
                                <span className="shrink-0 font-mono text-[10px] normal-case tracking-normal text-[#8e8d98]">
                                  {ts("Spirit")} <strong className="font-semibold text-[#d8b8ff]">{Math.round(loadedBuild.pob_stats.defence.spirit)}</strong>
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-1 flex items-baseline justify-between gap-1.5">
                              <div className="flex items-baseline gap-1">
                                {loadedBuild.pob_stats.offence?.dps != null ? (
                                  <span
                                    className="font-mono text-sm font-semibold leading-tight text-[#a78bfa]"
                                    title={t("stats.source", { name: loadedBuild.pob_stats.offence.dps_source || "PoB2" })}
                                  >
                                    {Math.round(loadedBuild.pob_stats.offence.dps).toLocaleString()}
                                  </span>
                                ) : (
                                  <span className="font-mono text-xs text-[#646470]">—</span>
                                )}
                                <span className="text-[9.5px] text-[#84838d]">DPS</span>
                              </div>
                              {loadedBuild.main_skill && (
                                <span
                                  className={`min-w-0 flex-1 truncate text-right text-[10px] ${
                                    loadedBuild.auto_main_skill ? "text-amber-300" : "text-[#8e8d98]"
                                  }`}
                                  title={
                                    loadedBuild.auto_main_skill
                                      ? t("stats.main_skill_auto", {
                                          skill: locName(loadedBuild.auto_main_skill.skill),
                                          selected: locName(loadedBuild.auto_main_skill.selected),
                                        })
                                      : t("stats.main_skill", { skill: locName(loadedBuild.main_skill) })
                                  }
                                >
                                  {locName(loadedBuild.main_skill)}
                                </span>
                              )}
                              {boss &&
                                loadedBuild.pob_stats.defence?.spirit != null &&
                                loadedBuild.pob_stats.defence.spirit > 0 && (
                                  <span className="shrink-0 font-mono text-[10.5px] text-[#8e8d98]" title={ts("Spirit")}>
                                    {ts("Spirit")} <strong className="font-semibold text-[#d8b8ff]">{Math.round(loadedBuild.pob_stats.defence.spirit)}</strong>
                                  </span>
                                )}
                            </div>
                            {loadedBuild.pob_stats.offence?.dps_without_barrage ? (
                              <div className="mt-0.5 text-[9.5px] text-[#84838d]" title={t("stats.no_barrage_hint")}>
                                {t("stats.no_barrage")}{" "}
                                <strong className="font-mono text-[10.5px] font-semibold text-[#a78bfa]">
                                  {Math.round(loadedBuild.pob_stats.offence.dps_without_barrage).toLocaleString()}
                                </strong>
                              </div>
                            ) : null}
                          </div>

                          {/* Card 2: Defence */}
                          {(() => {
                            const def = loadedBuild.pob_stats.defence;
                            const raw = loadedBuild.pob_stats.raw;
                            const evasionVal = def?.evasion ?? raw?.Evasion;
                            const evadeChance = def?.evade_chance ?? raw?.EvadeChance;
                            const deflectChance = def?.deflect_chance ?? raw?.DeflectChance;
                            const deflectionRating = def?.deflection_rating ?? raw?.DeflectionRating;
                            return (
                              <div className="rounded-lg border border-[#22222a] bg-[#141418] px-3 py-2">
                                <div className="flex items-center justify-between gap-1 text-[10px] font-medium uppercase tracking-wider text-[#84838d]">
                                  <span>{ts("Defences")}</span>
                                  {def?.ehp != null && def.ehp > 0 && (
                                    <span className="shrink-0 font-mono text-[10px] normal-case tracking-normal text-[#8e8d98]" title={ts("Effective HP")}>
                                      EHP <strong className="font-semibold text-[#eae8e3]">{Math.round(def.ehp).toLocaleString()}</strong>
                                    </span>
                                  )}
                                </div>
                                <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 font-mono text-xs leading-tight">
                                  {def?.life != null && (
                                    <span title={ts("Life")}>
                                      <span className="font-sans text-[9.5px] text-[#84838d]">{ts("Life")} </span>
                                      <span className="font-semibold text-[#f08b8b]">
                                        {Math.round(def.life).toLocaleString()}
                                      </span>
                                    </span>
                                  )}
                                  {def?.energy_shield != null && def.energy_shield > 0 && (
                                    <span title={ts("Energy Shield")}>
                                      <span className="font-sans text-[9.5px] text-[#84838d]">ES </span>
                                      <span className="font-semibold text-[#8fc7f8]">
                                        {Math.round(def.energy_shield).toLocaleString()}
                                      </span>
                                    </span>
                                  )}
                                  {(def?.runic_ward ?? 0) > 0 && (
                                    <span title={ts("Runic Ward")}>
                                      <span className="font-sans text-[9.5px] text-[#84838d]">{ts("Runic Ward")} </span>
                                      <span className="font-semibold text-[#7fd6c2]">
                                        {Math.round(def?.runic_ward ?? 0).toLocaleString()}
                                      </span>
                                    </span>
                                  )}
                                  {evasionVal != null && evasionVal > 0 && (
                                    <span
                                      title={
                                        evadeChance != null && evadeChance > 0
                                          ? `${ts("Evasion")}: ${Math.round(evasionVal).toLocaleString()} (${Math.round(evadeChance)}% evade chance)`
                                          : ts("Evasion")
                                      }
                                    >
                                      <span className="font-sans text-[9.5px] text-[#84838d]">Eva </span>
                                      <span className="font-semibold text-[#6ee7b7]">
                                        {Math.round(evasionVal).toLocaleString()}
                                      </span>
                                      {evadeChance != null && evadeChance > 0 && (
                                        <span className="text-[10px] text-[#8e8d98]"> ({Math.round(evadeChance)}%)</span>
                                      )}
                                    </span>
                                  )}
                                  {deflectChance != null && (
                                    <span
                                      title={
                                        deflectionRating != null
                                          ? `Deflection Rate (Deflection Rating: ${Math.round(deflectionRating).toLocaleString()})`
                                          : "Deflection Rate"
                                      }
                                    >
                                      <span className="font-sans text-[9.5px] text-[#84838d]">Deflect </span>
                                      <span className="font-semibold text-[#c4b5fd]">
                                        {Math.round(deflectChance)}%
                                      </span>
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          })()}

                          {/* Card 3: Resistances */}
                          <div className="rounded-lg border border-[#22222a] bg-[#141418] px-3 py-2">
                            <div className="flex items-center justify-between gap-1 text-[10px] font-medium uppercase tracking-wider text-[#84838d]">
                              <span>{ts("Resistances")}</span>
                              {resPen != null && (
                                <span
                                  className="shrink-0 rounded bg-[#1d1d26] px-1.5 py-px font-mono text-[9px] normal-case tracking-normal text-[#9c9ba6]"
                                  title={
                                    t("stats.res_penalty_tip", { sync: t("nav.sync_pob") })
                                  }
                                >
                                  {resPen}%
                                </span>
                              )}
                            </div>
                            {loadedBuild.pob_stats.resistances ? (
                              <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 font-mono text-[11px] leading-tight">
                                {(
                                  [
                                    ["F", "Fire res", loadedBuild.pob_stats.resistances.fire, loadedBuild.pob_stats.resistances.fire_overcap, "text-[#f28c6b]"],
                                    ["C", "Cold res", loadedBuild.pob_stats.resistances.cold, loadedBuild.pob_stats.resistances.cold_overcap, "text-[#7cc7f7]"],
                                    ["L", "Lightning res", loadedBuild.pob_stats.resistances.lightning, loadedBuild.pob_stats.resistances.lightning_overcap, "text-[#f5db73]"],
                                    ["Ch", "Chaos res", loadedBuild.pob_stats.resistances.chaos, loadedBuild.pob_stats.resistances.chaos_overcap, "text-[#d28cf5]"],
                                  ] as const
                                )
                                  .filter(([, , val]) => val != null)
                                  .map(([lbl, full, val, oc, cls]) => (
                                    <span
                                      key={lbl}
                                      className="whitespace-nowrap"
                                      title={ts(full) + (oc != null && oc > 0 ? `\n${t("stats.overcap", { n: oc })}` : "")}
                                    >
                                      <span className={`text-[9.5px] ${cls}`}>{lbl}</span>{" "}
                                      <span
                                        className={
                                          lbl !== "Ch" && (val as number) < 75
                                            ? "font-semibold text-rose-400"
                                            : "font-medium text-[#eae8e3]"
                                        }
                                      >
                                        {val}
                                      </span>
                                    </span>
                                  ))}
                              </div>
                            ) : (
                              <div className="mt-1 font-mono text-xs text-[#646470]">—</div>
                            )}
                          </div>
                        </div>

                        {(hasLocal || warnings.length > 0 || keystones.length > 0) && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                            {hasLocal && (
                              <span
                                className="rounded border border-[#5b408c] bg-[#1a1526] px-2 py-0.5 font-semibold text-[#c4b5fd]"
                                title={
                                  `${t("local.unsaved")}:\n` +
                                  (loadedBuild.local_changes ?? [])
                                    .map((c) => `${ts(c.slot_label)}: ${locName(c.item)}${c.replaced ? ` (${t("local.was", { name: locName(c.replaced) })})` : ""}`)
                                    .join("\n") +
                                  `\n${t("local.undo_note", { sync: t("nav.sync_pob") })}`
                                }
                              >
                                <button
                                  type="button"
                                  onClick={() => setShowLocalChanges((v) => !v)}
                                  aria-expanded={showLocalChanges}
                                  className="hover:text-[#f6ead9]"
                                >
                                  {t("local.title", { n: loadedBuild.local_changes?.length ?? 0 })}
                                </button>
                                <button
                                  type="button"
                                  disabled={undoingLocal}
                                  onClick={handleUndoLocalChanges}
                                  className="ml-1.5 border-l border-[#5b408c] pl-1.5 text-[#a78bfa] hover:text-[#f6ead9] disabled:opacity-50"
                                >
                                  {t(undoingLocal ? "local.undoing" : "local.undo_all")}
                                </button>
                              </span>
                            )}
                            {warnings.map((warning) => (
                              <span
                                key={warning.text}
                                title={warning.detail}
                                className="cursor-help rounded border border-[#7a4a1e]/80 bg-[#1a1526] px-2 py-0.5 font-medium text-[#f0a35c]"
                              >
                                {warning.text}
                              </span>
                            ))}
                            {keystones.map((k) => (
                              <span
                                key={k.name}
                                title={(k.stats || []).map(locStat).join("\n")}
                                className="rounded border border-[#3d2d5c] bg-[#161220] px-2 py-0.5 text-[#a78bfa]"
                              >
                                {locName(k.name)}
                              </span>
                            ))}
                          </div>
                        )}

                        {showLocalChanges && hasLocal && (
                          <ul className="space-y-0.5 rounded border border-[#3d2d5c] bg-[#171222] px-3 py-2 text-[11px] text-[#d6c9bf]">
                            {loadedBuild.local_changes?.map((c, i) => (
                              <li key={`${c.slot}-${c.at}-${i}`}>
                                <span className="text-[#c9a86a]">{ts(c.slot_label)}:</span> {locName(c.item)}
                                {c.replaced ? <span className="text-[#8f7c77]"> ({t("local.was", { name: locName(c.replaced) })})</span> : null}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    );
                  })()}

                {workspaceTab === "equipment" ? (
                  <EquipmentPaperdoll
                    items={activeVariant.items}
                    swapItems={activeVariant.swap_items}
                    activeWeaponSet={activeVariant.weapon_set}
                    sessionId={activeSessionId}
                    variantIdx={activeVariantIdx}
                    onSelectElement={attachElement}
                    onCompareListing={(slot, listing, all) => {
                      setCompareSeed({ slot, listings: all, selectedId: listing.id });
                      setWorkspaceTab("compare");
                    }}
                  />
                ) : (
                  <SkillsGrid
                    sessionId={activeSessionId}
                    variantIdx={activeVariantIdx}
                    skills={activeVariant.skills}
                    gemRequirements={activeVariant.gem_requirements}
                    onSelectElement={attachElement}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}

          {/* Resize handle (Split mode only) */}
          {!chatFullscreen && viewMode === "split" && (
            <div
              onMouseDown={() => setIsResizing(true)}
              className={`group relative z-20 w-1 shrink-0 cursor-col-resize transition ${
                isResizing ? "bg-[#a78bfa]" : "bg-[#1a1a22] hover:bg-[#a78bfa]/50"
              }`}
              title={t("nav.resize_tip")}
            />
          )}

          {/* Assistant Chat Pane */}
          {(chatFullscreen || viewMode === "split" || viewMode === "chat") && (
            <aside
              style={!chatFullscreen && viewMode === "split" ? { width: `${chatWidth}px` } : undefined}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`flex flex-col bg-[#0a0a0c] transition-colors ${
                !chatFullscreen && viewMode === "split" ? "shrink-0" : "min-w-0 flex-1 w-full"
              } ${isDragOver ? "ring-2 ring-inset ring-[#a78bfa]/60 bg-[#0e0e13]" : ""}`}
            >
              {/* Minimal Chat Header (Full Screen or Side Pane) */}
              {chatFullscreen ? (
                <div className="flex min-h-[2.75rem] shrink-0 items-center justify-between border-b border-[#22222a] bg-[#0c0c10] px-4 py-1">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <img
                      src="/logo.png"
                      alt="Path of Assistant"
                      className="h-6 w-6 rounded-md border border-[#2a2a35] object-cover"
                    />
                    <span className="text-sm font-semibold text-[#f5f3ee]">Path of Assistant</span>
                    <span className="truncate rounded-md border border-[#22222a] bg-[#141418] px-2 py-0.5 text-[11px] text-[#9c9ba4]">
                      {shownTitle(activeEnvTitle, t)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {activeSessionId && (
                      <button
                        type="button"
                        onClick={handleDeleteActiveChat}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs transition ${
                          confirmDeleteChat
                            ? "border-rose-500/70 bg-rose-950/60 font-medium text-rose-200"
                            : "border-[#22222a] bg-[#141418] text-[#9c9ba4] hover:border-rose-500/50 hover:text-rose-300"
                        }`}
                        title={confirmDeleteChat ? "Click again to delete this chat" : t("nav.delete_session")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {confirmDeleteChat && <span>Delete?</span>}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setChatFullscreen(false)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#22222a] bg-[#141418] px-2.5 py-1 text-xs text-[#eae8e3] transition hover:border-[#a78bfa]/60 hover:text-[#a78bfa]"
                      title="Exit full screen (Esc)"
                    >
                      <Minimize2 className="h-3.5 w-3.5" />
                      <span>Exit Full Screen</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex min-h-[2.4rem] shrink-0 items-center justify-between border-b border-[#22222a] bg-[#0c0c10] px-3 py-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
                    <span className="truncate text-xs font-semibold text-[#c4b5fd]">AI Assistant</span>
                  </div>
                  <div className="flex items-center gap-1">
                    {activeSessionId && (
                      <button
                        type="button"
                        onClick={handleDeleteActiveChat}
                        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-1 text-[11px] transition ${
                          confirmDeleteChat
                            ? "border-rose-500/70 bg-rose-950/60 font-medium text-rose-200"
                            : "border-transparent text-[#9c9ba4] hover:border-rose-500/50 hover:bg-[#1a1526] hover:text-rose-300"
                        }`}
                        title={confirmDeleteChat ? "Click again to delete this chat" : t("nav.delete_session")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {confirmDeleteChat && <span>Delete?</span>}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setChatFullscreen(true)}
                      className="inline-flex items-center justify-center rounded-md p-1 text-[#9c9ba4] transition hover:bg-[#1a1526] hover:text-[#a78bfa]"
                      title="Full screen assistant"
                    >
                      <Maximize2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode("build")}
                      className="inline-flex items-center justify-center rounded-md p-1 text-[#9c9ba4] transition hover:bg-[#1a1526] hover:text-[#eae8e3]"
                      title="Hide AI Assistant"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* Message List */}
              <div
                ref={messagesContainerRef}
                onScroll={handleMessagesScroll}
                onWheel={handleMessagesWheel}
                className="flex-1 overflow-y-auto px-4 py-5"
              >
                <div className={`${chatFullscreen ? "mx-auto max-w-6xl" : viewMode === "chat" ? "mx-auto max-w-3xl" : ""} space-y-5`}>
            {visibleCount < messages.length && (
              <div className="pb-2 text-center text-xs text-[#766b63]">
                {t("chat.loading_older")}
              </div>
            )}
            {messages.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-4 py-14 text-center">
                <img
                  src="/logo.png"
                  alt="Path of Assistant"
                  className="mb-4 h-14 w-14 rounded-md border border-[#5b408c]/80 object-cover shadow-[0_0_30px_rgba(223,186,120,0.2)]"
                />
                <h2 className="font-display text-2xl font-semibold tracking-wide text-[#f6ead9]">
                  Path of Assistant
                </h2>
                <p className="mt-2.5 max-w-md text-sm leading-relaxed text-[#a89892]">
                  {t("chat.welcome")}
                </p>

                <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
                  {!loadedBuild && (
                    <button
                      type="button"
                      onClick={handleSyncLocalPoB}
                      disabled={mobaLoading}
                      className="inline-flex items-center gap-2 rounded-md border border-[#5b408c] bg-[#1d172e] px-4 py-2 text-xs font-semibold text-[#c4b5fd] transition hover:border-[#a78bfa] hover:bg-[#241c38] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 text-[#a78bfa] ${mobaLoading ? "animate-spin" : ""}`} />
                      {t("nav.sync_pob")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setItemModalOpen(true)}
                    className="inline-flex items-center gap-2 rounded-md border border-[#2a2a36] bg-[#141418] px-3.5 py-2 text-xs font-medium text-[#e0ded8] transition hover:border-[#a78bfa] hover:text-[#f6ead9]"
                  >
                    <ClipboardPaste className="h-3.5 w-3.5 text-[#a78bfa]" />
                    {t("chat.paste_item")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceTab("tree");
                      setBuildStageOpen(true);
                    }}
                    className="inline-flex items-center gap-2 rounded-md border border-[#2a2a36] bg-[#141418] px-3.5 py-2 text-xs font-medium text-[#e0ded8] transition hover:border-[#a78bfa] hover:text-[#f6ead9]"
                  >
                    <Network className="h-3.5 w-3.5 text-[#a78bfa]" />
                    {t("chat.open_tree")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      sendMessage(
                        t("chat.sample_path_q", { cls: locName("Ranger"), node: locName("Arcane Archery") })
                      )
                    }
                    className="inline-flex items-center gap-2 rounded-md border border-[#2a2a36] bg-[#141418] px-3.5 py-2 text-xs font-medium text-[#e0ded8] transition hover:border-[#a78bfa] hover:text-[#f6ead9]"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-[#a78bfa]" />
                    {t("chat.sample_path", { cls: locName("Ranger"), node: locName("Arcane Archery") })}
                  </button>
                  {loadedBuild &&
                    [
                      t("chat.q_upgrade"),
                      t("chat.q_resist"),
                      t("chat.q_support"),
                    ].map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => sendMessage(q)}
                        className="inline-flex items-center gap-2 rounded-md border border-[#2a2a36] bg-[#141418] px-3.5 py-2 text-left text-xs font-medium text-[#e0ded8] transition hover:border-[#a78bfa] hover:text-[#f6ead9]"
                      >
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
                        {q}
                      </button>
                    ))}
                </div>
              </div>
            ) : (
              visibleMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
                >
                  {msg.role === "user" ? (
                    <div className="max-w-[88%] space-y-2 rounded-xl border border-[#262632] bg-[#141418] px-4 py-2.5 text-sm leading-relaxed text-[#eae8e3]">
                      {msg.images && msg.images.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {msg.images.map((dataUrl, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setLightboxImage(dataUrl)}
                              className="group relative overflow-hidden rounded-md border border-[#30303e] transition hover:border-[#a78bfa]"
                              title={t("chat.img_enlarge")}
                            >
                              <img
                                src={dataUrl}
                                alt={t("chat.img_alt", { n: idx + 1 })}
                                className="h-20 w-20 object-cover transition group-hover:scale-105"
                              />
                            </button>
                          ))}
                        </div>
                      )}
                      {msg.attachedElements && msg.attachedElements.some((el) => el.data?.source === "pasted_item") && (
                        <div className="flex flex-wrap gap-1.5">
                          {msg.attachedElements
                            .filter((el) => el.data?.source === "pasted_item")
                            .map((el, idx) => {
                              const parsed = el.data?.parsed as ParsedPoEItem | undefined;
                              const theme = rarityTheme(parsed?.rarity);
                              const statBadge = formatPastedItemStatBadge(parsed);
                              return (
                                <div
                                  key={String(el.data?.card_id || `${el.name}-${idx}`)}
                                  title={(parsed?.mods || []).map(locStat).join("\n") || shownSubtitle(el.subtitle)}
                                  className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${theme.border} ${theme.bg}`}
                                >
                                  {parsed?.dps ? (
                                    <Swords className={`h-3.5 w-3.5 shrink-0 ${theme.title}`} />
                                  ) : (
                                    <Shield className={`h-3.5 w-3.5 shrink-0 ${theme.title}`} />
                                  )}
                                  <div className="min-w-0">
                                    <div className={`max-w-[180px] truncate font-semibold leading-tight ${theme.title}`}>
                                      {locName(el.name)}
                                    </div>
                                    <div className="flex items-center gap-1.5 text-[10px] text-[#9e8c88]">
                                      <span className="max-w-[130px] truncate">{shownSubtitle(el.subtitle)}</span>
                                      {statBadge && (
                                        <span className={`rounded border px-1 py-0.2 font-mono text-[10px] ${theme.badge}`}>
                                          {statBadge}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                      )}
                      <div className="whitespace-pre-wrap">{msg.content}</div>
                    </div>
                  ) : (
                    <div className="w-full border-l-2 border-[#a78bfa]/50 pl-4">
                      <MessageActivity
                        statuses={msg.statuses || []}
                        isStreaming={msg.isStreaming}
                        hasContent={Boolean(msg.content)}
                        analyzingLabel={t("chat.analyzing")}
                        translateStatus={ts}
                      />

                      {msg.comparisons?.map((card, idx) => (
                        <ChatItemComparison
                          key={idx}
                          card={card}
                          onEquipped={handleItemEquipped}
                          onAskAI={handleAskAboutItem}
                          askAIDisabled={isStreaming}
                        />
                      ))}

                      {msg.content ? (
                        <MarkdownRenderer
                          content={msg.content}
                          passiveLookup={passiveLookup}
                          allocatedNodeIds={allocatedNodeIdSet}
                          allocatedDistances={allocatedDistances}
                          passivePlan={msg.passivePlan}
                          pinnedPassiveNodeId={pinnedPassive?.node.id ?? null}
                          isTreeTabOpen={buildStageOpen && workspaceTab === "tree"}
                          onHoverPassiveNode={handleHoverPassiveNode}
                          onClickPassiveNode={handleClickPassiveNode}
                        />
                      ) : null}

                      {msg.passivePlan && (
                        <PassivePlanSummary plan={msg.passivePlan} onShow={showPlanOnTree} />
                      )}

                      {msg.comparePlan && msg.comparePlan.slots.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[#5b408c] bg-[#161124] px-3 py-2 text-xs">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="inline-flex items-center gap-1 font-semibold text-[#e9d5ff]">
                                <Sparkles className="h-3.5 w-3.5 text-[#a78bfa]" />
                                {msg.comparePlan.title}
                              </span>
                              <span className="rounded bg-[#251b38] px-1.5 py-0.5 font-mono text-[10px] text-[#c4b5fd]">
                                {msg.comparePlan.total_budget} {msg.comparePlan.currency === "divine" ? "div" : msg.comparePlan.currency === "exalted" ? "ex" : "chaos"}
                              </span>
                            </div>
                            <div className="flex flex-wrap gap-1">
                              {msg.comparePlan.slots.map((ps) => (
                                <span
                                  key={ps.slot}
                                  className="rounded border border-[#382b52] bg-[#100c1a] px-1.5 py-0.5 font-mono text-[10px] text-[#c4b5fd]"
                                >
                                  {ps.slot} ({ps.budget}{ps.currency === "divine" ? "d" : ps.currency === "exalted" ? "ex" : "c"})
                                </span>
                              ))}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setActiveComparePlan(msg.comparePlan ?? null);
                              setBuildStageOpen(true);
                              setWorkspaceTab("compare");
                            }}
                            className="shrink-0 rounded-md bg-[#7c3aed] px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-[#8b5cf6]"
                          >
                            Open in Gear Compare
                          </button>
                        </div>
                      )}

                      {msg.signIn && (
                        <GoogleSignIn onSignedIn={() => restoreQuestion(msg.id)} />
                      )}

                      {msg.error && !msg.signIn && (
                        <div className="mt-2.5 space-y-2 rounded-md border border-[#a78bfa]/70 bg-[#220c0e] px-3.5 py-3 text-xs text-[#f3d4d4]">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="space-y-1">
                              <div className="font-semibold text-[#f8c8c8]">
                                {t("chat.error_title")}
                              </div>
                              <p className="text-[11.5px] leading-relaxed text-[#d9b2b2]">
                                {t("chat.error_body")}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                handleNewSessionInEnv(activeEnvKey, activeEnvTitle)
                              }
                              className="inline-flex shrink-0 items-center gap-1.5 rounded bg-gradient-to-r from-[#8f2626] to-[#b53535] px-3 py-1.5 text-[11.5px] font-semibold text-white transition hover:brightness-110"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              {t("chat.start_new")}
                            </button>
                          </div>
                          <div className="border-t border-[#4f1d21] pt-1.5 font-mono text-[10.5px] text-[#c78f8f]">
                            {ts(msg.error)}
                          </div>
                        </div>
                      )}

                      {msg.sources && msg.sources.length > 0 && (
                        <MessageSources sources={msg.sources} />
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
            <div ref={bottomRef} />
          </div>
        </div>

        {/* Composer */}
        <div className="p-3.5 pt-1">
          <div className={chatFullscreen ? "mx-auto max-w-6xl" : viewMode === "chat" ? "mx-auto max-w-3xl" : ""}>
            <ChatToolbar
              hasBuild={Boolean(loadedBuild)}
              localChanges={loadedBuild?.local_changes?.length ?? 0}
              undoing={undoingLocal}
              onCompareItem={() => setItemModalOpen(true)}
              onUndo={handleUndoLocalChanges}
              onPrefill={prefillInput}
              onTradeSearch={() => setTradeModalOpen(true)}
            >
              <CliQuotaAlert
                busy={isStreaming || settingsOpen}
                onOpen={() => {
                  setSettingsAtUsage(true);
                  setSettingsOpen(true);
                }}
              />
            </ChatToolbar>
            <div
              className={`rounded-xl border p-2.5 transition ${
                isDragOver
                  ? "border-2 border-dashed border-[#a78bfa] bg-[#16161d]"
                  : "border-[#262632] bg-[#141418] focus-within:border-[#a78bfa]/60"
              }`}
            >
              {isDragOver && (
                <div className="mb-2 rounded border border-[#a78bfa]/40 bg-[#1d172e] px-2.5 py-1.5 text-center text-xs font-medium text-[#c4b5fd]">
                  {t("chat.drop_here")}
                </div>
              )}

              {attachedElements.length > 0 && (
                <div className="mb-2.5 flex flex-wrap gap-2">
                  {attachedElements.map((el, idx) => {
                    const isPastedItem = el.data?.source === "pasted_item";
                    const cardKey = String(el.data?.card_id || `${el.kind}-${el.name}-${idx}`);

                    if (isPastedItem) {
                      const parsed = el.data?.parsed as ParsedPoEItem | undefined;
                      const isParsing = Boolean(el.data?.parsing);
                      const theme = rarityTheme(parsed?.rarity);
                      const statBadge = formatPastedItemStatBadge(parsed);
                      const modPreview = (parsed?.mods || []).slice(0, 6).map(locStat).join("\n");

                      return (
                        <div
                          key={cardKey}
                          title={modPreview || shownSubtitle(el.subtitle)}
                          className={`group relative flex min-w-[190px] max-w-[260px] items-center gap-2.5 rounded-lg border p-2 pr-7 shadow-[0_4px_14px_rgba(0,0,0,0.45)] transition ${theme.border} ${theme.bg}`}
                        >
                          <div
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md border ${theme.badge}`}
                          >
                            {isParsing ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : parsed?.dps ? (
                              <Swords className="h-4 w-4" />
                            ) : (
                              <Shield className="h-4 w-4" />
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className={`truncate text-xs font-semibold leading-snug ${theme.title}`}>
                              {locName(el.name)}
                            </div>
                            <div className="truncate text-[11px] text-[#9e8c88]">
                              {shownSubtitle(el.subtitle)}
                            </div>
                            {statBadge && (
                              <div className="mt-0.5 flex items-center gap-1.5">
                                <span
                                  className={`inline-block rounded border px-1.5 py-0.5 font-mono text-[10px] leading-none ${theme.badge}`}
                                >
                                  {statBadge}
                                </span>
                                {parsed?.mods && parsed.mods.length > 0 && (
                                  <span className="text-[10px] text-[#7f6d6a]">
                                    {t("chat.mods", { n: parsed.mods.length })}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() =>
                              setAttachedElements((prev) =>
                                prev.filter((x) => x.data?.card_id !== el.data?.card_id)
                              )
                            }
                            aria-label={t("common.remove", { name: locName(el.name) })}
                            className="absolute right-1.5 top-1.5 rounded-full p-0.5 text-[#92919c] transition hover:bg-black/40 hover:text-white"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    }

                    if (el.kind === "document" || el.data?.source === "document") {
                      return (
                        <div
                          key={cardKey}
                          title={String(el.data?.text || "").slice(0, 400)}
                          className="inline-flex max-w-[260px] items-center gap-2 rounded-lg border border-[#4c3575]/80 bg-[#181324] py-1.5 pl-2 pr-2 text-xs text-[#c4b5fd]"
                        >
                          <FileText className="h-4 w-4 shrink-0 text-[#a78bfa]" />
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium">{el.name}</div>
                            <div className="truncate text-[10px] text-[#a89275]">{el.subtitle}</div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setAttachedElements((prev) =>
                                prev.filter((x) => x.data?.card_id !== el.data?.card_id)
                              )
                            }
                            aria-label={t("common.remove", { name: el.name })}
                            className="shrink-0 text-[#a88e68] hover:text-white"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={cardKey}
                        className="inline-flex items-center gap-1.5 rounded border border-[#5b408c]/70 bg-[#191426] py-1 pl-1.5 pr-2 text-xs text-[#c4b5fd]"
                      >
                        {el.icon_url && (
                          <img
                            src={el.icon_url}
                            alt={el.name}
                            className="h-5 w-5 rounded border border-[#282834] bg-[#0b0b0f] object-contain"
                          />
                        )}
                        <span className="max-w-[150px] truncate font-medium">{locName(el.name)}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setAttachedElements((prev) =>
                              prev.filter((x) => !(x.kind === el.kind && x.name === el.name))
                            )
                          }
                          className="text-[#a88e68] hover:text-white"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {attachedImages.length > 0 && (
                <div className="mb-2.5 flex flex-wrap gap-2">
                  {attachedImages.map((dataUrl, idx) => (
                    <div key={idx} className="group relative">
                      <button
                        type="button"
                        onClick={() => setLightboxImage(dataUrl)}
                        className="block overflow-hidden rounded-md border border-[#30303e] transition hover:border-[#a78bfa]"
                        title={t("chat.img_enlarge")}
                      >
                        <img
                          src={dataUrl}
                          alt={t("chat.img_alt", { n: idx + 1 })}
                          className="h-14 w-14 object-cover"
                        />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAttachedImages((prev) => prev.filter((_, i) => i !== idx));
                          setImageNotice(null);
                        }}
                        aria-label={t("chat.img_remove")}
                        className="absolute -right-1.5 -top-1.5 rounded-full border border-[#30303e] bg-[#1b1b24] p-0.5 text-[#92919c] transition hover:bg-black/80 hover:text-white"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {imageNotice && (
                <div className="mb-2 flex items-center justify-between rounded border border-[#5b408c]/50 bg-[#1c162b] px-2.5 py-1 text-[11px] text-[#c4b5fd]">
                  <span>{imageNotice}</span>
                  <button
                    type="button"
                    onClick={() => setImageNotice(null)}
                    className="ml-2 text-[#b89760] hover:text-white"
                    aria-label={t("chat.dismiss")}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              <div className="flex items-end gap-2">
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const selected = Array.from(e.target.files || []);
                    if (selected.length > 0) attachImageFiles(selected);
                    e.target.value = "";
                  }}
                />
                <input
                  ref={docInputRef}
                  type="file"
                  accept=".pdf,.md,.markdown,.txt,.docx,application/pdf,text/markdown,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const selected = Array.from(e.target.files || []);
                    if (selected.length > 0) void attachDocumentFiles(selected);
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  onClick={() => setItemModalOpen(true)}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#282834] bg-[#1a1a22] text-[#a78bfa] transition hover:border-[#8b5cf6]/60"
                  title={t("chat.paste_tip")}
                >
                  <ClipboardPaste className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={attachedImages.length >= MAX_ATTACHED_IMAGES}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#282834] bg-[#1a1a22] text-[#a78bfa] transition hover:border-[#8b5cf6]/60 disabled:opacity-40"
                  title={t("chat.img_attach")}
                >
                  <ImagePlus className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => docInputRef.current?.click()}
                  disabled={docUploading || attachedElements.filter((el) => el.kind === "document").length >= 4}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#282834] bg-[#1a1a22] text-[#a78bfa] transition hover:border-[#8b5cf6]/60 disabled:opacity-40"
                  title="Attach document (.pdf, .md, .txt, .docx)"
                >
                  {docUploading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FileText className="h-4 w-4" />
                  )}
                </button>

                <textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={handleTextareaPaste}
                  rows={1}
                  placeholder={viewMode === "split" && !chatFullscreen ? "Ask about your build, paste items, or drop files..." : composerPlaceholder}
                  className="min-h-[34px] min-w-0 flex-1 resize-none break-words bg-transparent [scrollbar-color:#2a2a36_transparent] [scrollbar-width:thin] px-1.5 py-1.5 text-sm leading-5 text-[#eae8e3] placeholder:text-[#6f6f7b] focus:outline-none"
                />

                {isStreaming ? (
                  <button
                    type="button"
                    onClick={handleStop}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-rose-500/60 bg-rose-950/60 text-rose-200"
                    title={t("chat.stop")}
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => sendMessage()}
                    disabled={
                      !input.trim() &&
                      attachedElements.length === 0 &&
                      attachedImages.length === 0
                    }
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#8b5cf6] text-white transition hover:bg-[#7c3aed] disabled:opacity-35"
                    title={t("chat.send")}
                  >
                    <Send className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
            </aside>
          )}
        </div>
      </div>

      <ItemPasteModal
        isOpen={itemModalOpen}
        onClose={() => setItemModalOpen(false)}
        onInsert={handleInsertItem}
        buildSessionId={loadedBuild ? activeSessionId : null}
        onEquipped={handleItemEquipped}
        onAskAI={handleAskAboutItem}
        askAIDisabled={isStreaming}
      />

      <TradeSearchModal
        isOpen={tradeModalOpen}
        onClose={() => setTradeModalOpen(false)}
        sessionId={activeSessionId}
        hasBuild={Boolean(loadedBuild?.pob_xml_path)}
        onAskAssistant={(text) => {
          setTradeModalOpen(false);
          prefillInput(text);
        }}
      />

      <SettingsModal
        isOpen={settingsOpen}
        showUsage={settingsAtUsage}
        onClose={() => {
          setSettingsOpen(false);
          setSettingsAtUsage(false);
        }}
      />

      <BuildMemoryModal
        isOpen={memoryModalOpen}
        sessionId={activeSessionId}
        sessionTitle={activeTitle}
        memory={activeMemory}
        onClose={() => setMemoryModalOpen(false)}
        onSave={handleSaveMemory}
      />

      {lightboxImage && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6 backdrop-blur-sm"
        >
          <button
            type="button"
            onClick={() => setLightboxImage(null)}
            aria-label={t("chat.img_close")}
            className="absolute right-5 top-5 rounded-full border border-[#30303e] bg-[#1b1b24] p-2 text-[#e8dcd5] hover:border-[#a78bfa] hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxImage}
            alt=""
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-[92vw] rounded-lg border border-[#30303e] object-contain shadow-2xl"
          />
        </div>
      )}
    </div>
  );
}
