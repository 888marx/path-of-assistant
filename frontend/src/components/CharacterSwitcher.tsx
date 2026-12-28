"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Link2,
  Loader2,
  LogIn,
  RefreshCw,
  Swords,
  Trash2,
  Users,
} from "lucide-react";
import {
  MobalyticsBuild,
  PoeAccountStatus,
  PoeCharacterSummary,
  getPoeAccountStatus,
  getPoeCharacters,
  importPoeCharacter,
} from "@/lib/api";

export interface SwitcherBuildSession {
  id: string;
  title: string;
  envKey: string;
  envTitle: string;
  badge: string;
}

interface CharacterSwitcherProps {
  activeLabel: string;
  activeEnvKey: string;
  dpsShort: string | null;
  ehpShort: string | null;
  buildSessions: SwitcherBuildSession[];
  onSelectSession: (sessionId: string) => void;
  onDeleteEnv?: (envKey: string) => Promise<void> | void;
  onCharacterImported: (build: MobalyticsBuild) => Promise<void> | void;
  onSyncLocalPoB: () => void;
  onOpenImport: () => void;
  onOpenSettings: () => void;
}

export default function CharacterSwitcher({
  activeLabel,
  activeEnvKey,
  dpsShort,
  ehpShort,
  buildSessions,
  onSelectSession,
  onDeleteEnv,
  onCharacterImported,
  onSyncLocalPoB,
  onOpenImport,
  onOpenSettings,
}: CharacterSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [accountStatus, setAccountStatus] = useState<PoeAccountStatus | null>(null);
  const [characters, setCharacters] = useState<PoeCharacterSummary[] | null>(null);
  const [loadingAccount, setLoadingAccount] = useState(false);
  const [importingName, setImportingName] = useState<string | null>(null);
  const [deletingEnvKey, setDeletingEnvKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  const fetchAccountData = useCallback(async (forceRefresh = false) => {
    setLoadingAccount(true);
    setError(null);
    try {
      const status = await getPoeAccountStatus();
      setAccountStatus(status);
      if (status.logged_in) {
        const list = await getPoeCharacters(forceRefresh);
        setCharacters(list);
      } else {
        setCharacters(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load PoE account.");
    } finally {
      setLoadingAccount(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void fetchAccountData(false);
  }, [open, fetchAccountData]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleImportChar = async (name: string) => {
    if (importingName) return;
    setImportingName(name);
    setError(null);
    try {
      const imported = await importPoeCharacter(name);
      await onCharacterImported(imported);
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not import ${name}.`);
    } finally {
      setImportingName(null);
    }
  };

  return (
    <div ref={wrapperRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex max-w-full items-center gap-2 overflow-hidden rounded-md border px-2.5 py-1 text-[11px] transition ${
          open
            ? "border-[#8b5cf6]/70 bg-[#1b1629] text-[#f5f3ee]"
            : "border-[#22222a] bg-[#141418] text-[#e4e2dc] hover:border-[#8b5cf6]/60"
        }`}
        title="Switch character or build"
      >
        <Users className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
        <span className="max-w-[180px] truncate font-medium">{activeLabel}</span>
        {dpsShort && (
          <>
            <span className="hidden text-[#3a3a46] 2xl:inline">·</span>
            <span className="hidden shrink-0 font-mono font-medium text-[#c4b5fd] 2xl:inline">
              {dpsShort} DPS
            </span>
          </>
        )}
        {ehpShort && (
          <>
            <span className="hidden text-[#3a3a46] 2xl:inline">·</span>
            <span className="hidden shrink-0 font-mono text-[#c5c4ce] 2xl:inline">
              {ehpShort} EHP
            </span>
          </>
        )}
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[#7c7b88] transition ${open ? "rotate-180 text-[#a78bfa]" : ""}`}
        />
      </button>

      {open && (
        <div className="absolute left-0 top-full z-40 mt-1.5 w-80 rounded-xl border border-[#2a2a36] bg-[#111116] p-1.5 shadow-[0_16px_48px_rgba(0,0,0,0.75)]">
          {/* Loaded Builds / Characters */}
          <div className="px-2 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#7c7b88]">
            Loaded Builds
          </div>
          {buildSessions.length === 0 ? (
            <div className="px-2 py-2 text-[11px] text-[#7c7b88]">
              No builds loaded yet.
            </div>
          ) : (
            <div className="max-h-40 space-y-0.5 overflow-y-auto">
              {buildSessions.map((s) => {
                const isActive = s.envKey === activeEnvKey;
                const envLower = s.envKey.toLowerCase();
                const titleLower = s.envTitle.trim().toLowerCase();
                const isFromPoeLogin =
                  envLower.startsWith("poe:") ||
                  envLower.startsWith("poe-account:") ||
                  Boolean(
                    characters?.some((c) => c.name.trim().toLowerCase() === titleLower)
                  );
                const canDelete = Boolean(onDeleteEnv && !isFromPoeLogin);
                const isDeleting = deletingEnvKey === s.envKey;
                return (
                  <div
                    key={s.id}
                    className={`group flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 transition ${
                      isActive
                        ? "bg-[#1b1629] text-[#f5f3ee] ring-1 ring-[#8b5cf6]/45"
                        : "text-[#cfced6] hover:bg-[#191922]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectSession(s.id);
                        setOpen(false);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <Swords
                        className={`h-3.5 w-3.5 shrink-0 ${
                          isActive ? "text-[#a78bfa]" : "text-[#787882]"
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium">{s.envTitle}</div>
                        {s.badge && (
                          <div className="truncate text-[10px] text-[#82818c]">{s.badge}</div>
                        )}
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      {isActive && <Check className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />}
                      {canDelete && (
                        <button
                          type="button"
                          disabled={Boolean(deletingEnvKey)}
                          onClick={async (e) => {
                            e.stopPropagation();
                            if (!onDeleteEnv) return;
                            setDeletingEnvKey(s.envKey);
                            try {
                              await onDeleteEnv(s.envKey);
                            } finally {
                              setDeletingEnvKey(null);
                            }
                          }}
                          title="Delete this imported build"
                          className="rounded p-1 text-[#787882] transition hover:bg-[#2a1f36] hover:text-rose-400 disabled:opacity-40"
                        >
                          {isDeleting ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Trash2 className="h-3 w-3" />
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Path of Exile Account Characters */}
          <div className="mt-1.5 border-t border-[#22222a] pt-1.5">
            <div className="flex items-center justify-between px-2 pb-1">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-[#7c7b88]">
                Path of Exile Account
              </span>
              {accountStatus?.logged_in && (
                <button
                  type="button"
                  onClick={() => void fetchAccountData(true)}
                  disabled={loadingAccount}
                  className="rounded p-0.5 text-[#82818c] hover:bg-[#1e1e28] hover:text-[#c4b5fd] disabled:opacity-40"
                  title="Refresh characters"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingAccount ? "animate-spin" : ""}`} />
                </button>
              )}
            </div>

            {loadingAccount && !characters ? (
              <div className="flex items-center gap-2 px-2 py-2.5 text-[11px] text-[#8e8d98]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#a78bfa]" />
                Loading characters...
              </div>
            ) : !accountStatus?.logged_in ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
                className="flex w-full items-center gap-2 rounded-lg border border-[#282834] bg-[#141418] px-2.5 py-2 text-xs font-medium text-[#c4b5fd] transition hover:border-[#8b5cf6]/60"
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign in with Path of Exile in Settings
              </button>
            ) : characters && characters.length === 0 ? (
              <div className="px-2 py-2 text-[11px] text-[#7c7b88]">
                No PoE 2 characters found on this account.
              </div>
            ) : (
              <div className="max-h-48 space-y-0.5 overflow-y-auto">
                {(characters || []).map((c) => {
                  const busy = importingName === c.name;
                  return (
                    <button
                      key={c.id || c.name}
                      type="button"
                      disabled={Boolean(importingName)}
                      onClick={() => void handleImportChar(c.name)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[#d8d7de] transition hover:bg-[#191922] disabled:opacity-50"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-[#eae8e3]">
                          {c.name}
                        </div>
                        <div className="truncate text-[10px] text-[#82818c]">
                          {[
                            c.level ? `Lv ${c.level}` : "",
                            c.class || "",
                            c.league || "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </div>
                      {busy ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#a78bfa]" />
                      ) : (
                        <span className="shrink-0 rounded border border-[#2e2348] bg-[#191426] px-1.5 py-0.5 text-[10px] font-medium text-[#c4b5fd]">
                          Load
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {error && (
              <div className="mt-1.5 rounded-md border border-rose-500/40 bg-rose-950/30 px-2 py-1 text-[10.5px] text-rose-300">
                {error}
              </div>
            )}
          </div>

          {/* Quick Actions Footer */}
          <div className="mt-1.5 flex items-center gap-1.5 border-t border-[#22222a] pt-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onSyncLocalPoB();
              }}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[#282834] bg-[#141418] px-2 py-1.5 text-[11px] font-medium text-[#c4b5fd] transition hover:border-[#8b5cf6]/60"
            >
              <RefreshCw className="h-3 w-3" />
              Sync PoB2
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenImport();
              }}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[#282834] bg-[#141418] px-2 py-1.5 text-[11px] font-medium text-[#d8d7de] transition hover:border-[#8b5cf6]/60 hover:text-[#f5f3ee]"
            >
              <Link2 className="h-3 w-3" />
              Import URL / Code
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
