"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, LogIn, LogOut, Users } from "lucide-react";
import {
  PoeAccountStatus,
  PoeCharacterSummary,
  getPoeAccountStatus,
  getPoeCharacters,
  importPoeCharacter,
  logoutPoeAccount,
  startPoeLogin,
} from "@/lib/api";
import { useI18n } from "@/lib/i18n";

/**
 * Path of Exile account section of the Settings dialog: sign in the way Path of Building
 * does (GGG OAuth, same client), list the account's PoE 2 characters and import one into
 * its build environment. The backend also re-syncs changed characters on its own.
 */
export default function PoeAccountPanel() {
  const { t } = useI18n();
  const [status, setStatus] = useState<PoeAccountStatus | null>(null);
  const [characters, setCharacters] = useState<PoeCharacterSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [importedName, setImportedName] = useState<string | null>(null);

  const loadCharacters = async () => {
    const chars = await getPoeCharacters().catch(() => null);
    setCharacters(chars);
  };

  useEffect(() => {
    let cancelled = false;
    getPoeAccountStatus()
      .then((s) => {
        if (cancelled) return;
        setStatus(s);
        if (s.logged_in) void loadCharacters();
      })
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While the browser sign-in is pending, watch for it to finish (PoB2 does the same)
  const waitingForLogin = Boolean(status?.login_started) && !status?.logged_in;
  useEffect(() => {
    if (!waitingForLogin) return;
    const id = window.setInterval(async () => {
      try {
        const s = await getPoeAccountStatus();
        setStatus(s);
        if (s.logged_in) {
          setLoginUrl(null);
          setError(null);
          await loadCharacters();
        }
      } catch {
        // the sign-in may still be in progress; keep polling
      }
    }, 3000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingForLogin]);

  const handleSignIn = async () => {
    setError(null);
    try {
      const { authorize_url } = await startPoeLogin();
      setLoginUrl(authorize_url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLogout = async () => {
    setError(null);
    try {
      await logoutPoeAccount();
      setStatus(await getPoeAccountStatus());
      setCharacters(null);
      setLoginUrl(null);
      setImportedName(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImport = async (name: string) => {
    setImporting(name);
    setError(null);
    setImportedName(null);
    try {
      await importPoeCharacter(name);
      setImportedName(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(null);
    }
  };

  return (
    <div className="space-y-3 rounded border border-[#3a1e20] bg-[#090607] p-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <label className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#f3e9dc]">
            <Users className="h-4 w-4 text-[#dfba78]" />
            {t("poe.title")}
          </label>
          <p className="mt-0.5 text-xs text-[#9c8985]">{t("poe.desc")}</p>
        </div>
        {status?.logged_in && (
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="inline-flex items-center gap-1 rounded border border-[#4a2023] bg-[#160b0d] px-2 py-1 text-[11px] font-medium text-[#9c8985] transition hover:border-[#8f2929] hover:text-[#f2a7a7]"
          >
            <LogOut className="h-3 w-3" />
            {t("poe.logout")}
          </button>
        )}
      </div>

      {!status && (
        <div className="flex items-center gap-2 text-xs text-[#9c8985]">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("settings.loading")}
        </div>
      )}

      {status?.logged_in && (
        <div className="flex items-center gap-2 text-xs text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5" />
          <span>
            {status.adopted_from_pob2 ? t("poe.signed_in_adopted") : t("poe.signed_in")}
          </span>
        </div>
      )}

      {status && !status.logged_in && (
        <>
          <button
            type="button"
            onClick={() => void handleSignIn()}
            disabled={waitingForLogin}
            className="inline-flex items-center gap-1.5 rounded border border-[#dfba78]/80 bg-[#6e4a1f] px-2.5 py-1.5 text-xs font-semibold text-[#f3e9dc] transition hover:bg-[#845a25] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {waitingForLogin ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <LogIn className="h-3.5 w-3.5" />
            )}
            {waitingForLogin ? t("poe.opening_browser") : t("poe.sign_in")}
          </button>
          {loginUrl && (
            <div className="rounded border border-[#7a5a1e]/60 bg-[#1c1508] px-3 py-2 text-[11px] leading-relaxed text-[#e9cf94]">
              <div className="flex items-center justify-between gap-2">
                <span>{t("poe.finish_in_browser")}</span>
              </div>
              <p className="mt-1.5 text-[#9c8985]">{t("poe.login_url")}</p>
              <a
                href={loginUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-0.5 inline-flex break-all items-start gap-1 font-medium text-[#dfba78] underline underline-offset-2 hover:text-[#f3dca4]"
              >
                {loginUrl}
                <ExternalLink className="mt-0.5 h-2.5 w-2.5 shrink-0" />
              </a>
            </div>
          )}
        </>
      )}

      {status?.logged_in && characters === null && (
        <div className="flex items-center gap-2 text-xs text-[#9c8985]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("poe.loading_characters")}
        </div>
      )}

      {status?.logged_in && characters !== null && characters.length === 0 && (
        <p className="text-[11px] text-[#8a7672]">{t("poe.no_characters")}</p>
      )}

      {status?.logged_in && characters !== null && characters.length > 0 && (
        <ul className="space-y-1.5">
          {characters.map((c) => (
            <li
              key={c.name}
              className="flex items-center justify-between gap-3 rounded border border-[#2a1618] bg-[#0d0809] px-2.5 py-1.5"
            >
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold text-[#f3e9dc]">{c.name}</div>
                <div className="text-[11px] text-[#9c8985]">
                  {[c.class, c.level !== undefined ? `Lv ${c.level}` : "", c.league]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleImport(c.name)}
                disabled={importing !== null}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#dfba78]/80 bg-[#6e4a1f] px-2 py-1 text-[11px] font-semibold text-[#f3e9dc] transition hover:bg-[#845a25] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {importing === c.name ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : importedName === c.name ? (
                  <CheckCircle2 className="h-3 w-3 text-emerald-300" />
                ) : null}
                {importing === c.name ? t("poe.importing") : t("poe.import")}
              </button>
            </li>
          ))}
          {importedName && (
            <p className="text-[11px] text-emerald-300">{t("poe.imported")}</p>
          )}
        </ul>
      )}

      <p className="text-[11px] text-[#8a7672]">{t("poe.auto_sync_note")}</p>

      {error && (
        <div className="rounded border border-[#8f2929]/60 bg-[#240d0f] px-3 py-2 text-xs text-[#f2a7a7]">
          {error}
        </div>
      )}
    </div>
  );
}