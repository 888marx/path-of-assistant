"use client";

import { useEffect, useRef, useState } from "react";
import { Clock, Loader2 } from "lucide-react";
import {
  CliQuota,
  CliUsage,
  LOW_QUOTA,
  QuotaGroup,
  clearCliUsage,
  formatResetTime,
  getCliQuota,
  getCliUsage,
} from "@/lib/settings";
import { useI18n } from "@/lib/i18n";

interface CliUsagePanelProps {
  /** The main CLI, then the fallback when there is one */
  clis: { id: string; label: string }[];
  labelOf: (cli: string) => string;
  /** Opened from the quota alert: bring this panel into view */
  scrollIntoView: boolean;
}

export default function CliUsagePanel({ clis, labelOf, scrollIntoView }: CliUsagePanelProps) {
  const { lang, t } = useI18n();
  const [usage, setUsage] = useState<CliUsage | null>(null);
  const [failed, setFailed] = useState(false);
  // A CLI without an entry is still being asked
  const [quotas, setQuotas] = useState<Record<string, CliQuota>>({});
  const [clearing, setClearing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scrollIntoView) rootRef.current?.scrollIntoView({ block: "start" });
  }, [scrollIntoView]);

  const cliIds = clis.map((c) => c.id).join(",");

  useEffect(() => {
    let cancelled = false;
    getCliUsage()
      .then((u) => !cancelled && setUsage(u))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setQuotas({});
    for (const id of cliIds.split(",").filter(Boolean)) {
      getCliQuota(id)
        .catch(() => ({ groups: [], unavailable: true }))
        .then((quota) => {
          if (!cancelled) setQuotas((prev) => ({ ...prev, [id]: quota }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [cliIds]);

  const windowName = (limit: QuotaGroup["limits"][number]) =>
    limit.window === "weekly"
      ? t("usage.weekly")
      : limit.window === "5h"
        ? t("usage.five_hour")
        : limit.name;

  const handleClear = async () => {
    setClearing(true);
    try {
      await clearCliUsage();
      setUsage((prev) => prev && { ...prev, requests: [] });
    } catch {
      setFailed(true);
    } finally {
      setClearing(false);
    }
  };

  return (
    <div ref={rootRef} className="space-y-3 rounded border border-[#282834] bg-[#0c0c10] p-4">
      <div>
        <div className="text-sm font-semibold text-[#eae8e3]">{t("usage.title")}</div>
        <p className="mt-0.5 text-xs text-[#92919c]">{t("usage.desc")}</p>
      </div>

      {usage?.cooldowns.map((c) => (
        <div
          key={`${c.provider}/${c.model}`}
          className="flex items-start gap-2 rounded border border-[#8b5cf6] bg-[#1d1012] px-3 py-2 text-xs text-[#eae8e3]"
        >
          <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
          <span className="min-w-0 break-words">
            {t(c.estimated ? "usage.cooldown_estimated" : "usage.cooldown", {
              model: [labelOf(c.provider), c.model].filter(Boolean).join(" · "),
              time: formatResetTime(lang, usage.loaded_at + c.seconds_left * 1000),
            })}
          </span>
        </div>
      ))}

      {clis.map(({ id, label }) => {
        const quota = quotas[id];
        if (!quota)
          return (
            <div key={id} className="flex items-center gap-2 text-xs text-[#92919c]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("usage.checking", { cli: label })}
            </div>
          );
        if (quota.groups.length === 0)
          return (
            <p key={id} className="text-xs text-[#92919c]">
              {t(quota.unavailable ? "usage.quota_failed" : "usage.no_quota", { cli: label })}
            </p>
          );
        return quota.groups.map((group) => (
          <div key={`${id}/${group.name}`} className="space-y-1.5">
            <div className="text-xs font-semibold text-[#e0ded8]">
              {label} · {group.name}
            </div>
            {group.limits.map((limit) => {
              const percent = Math.floor(limit.remaining * 100);
              const low = limit.remaining < LOW_QUOTA;
              return (
                <div key={limit.window || limit.name}>
                  <div className="flex justify-between gap-3 text-xs text-[#92919c]">
                    <span>{windowName(limit)}</span>
                    <span className="text-right tabular-nums">
                      <span className={low ? "font-semibold text-[#f08a7e]" : "text-[#eae8e3]"}>
                        {t("usage.left", { percent })}
                      </span>
                      {limit.resets_at &&
                        ` · ${t("usage.resets", { time: formatResetTime(lang, limit.resets_at) })}`}
                    </span>
                  </div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#22222a]" aria-hidden>
                    <div
                      className={`h-full rounded-full ${low ? "bg-[#c8453a]" : "bg-[#a78bfa]"}`}
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ));
      })}

      {usage && (
        <div className="border-t border-[#22222a] pt-3">
          {usage.requests.length === 0 ? (
            <p className="text-xs text-[#92919c]">{t("usage.no_requests")}</p>
          ) : (
            <>
              <table className="w-full text-xs tabular-nums text-[#eae8e3]">
                <thead className="text-[#92919c]">
                  <tr>
                    <th className="pb-1 text-left font-normal">{t("usage.requests")}</th>
                    <th className="pb-1 pl-3 text-right font-normal">{t("usage.today")}</th>
                    <th className="pb-1 pl-3 text-right font-normal">{t("usage.week")}</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.requests.map((r) => (
                    <tr key={`${r.provider}/${r.model}`}>
                      <td className="break-all py-0.5">
                        {[labelOf(r.provider), r.model].filter(Boolean).join(" · ")}
                      </td>
                      <td className="py-0.5 pl-3 text-right">{r.today}</td>
                      <td className="py-0.5 pl-3 text-right">{r.week}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button
                type="button"
                disabled={clearing}
                onClick={() => void handleClear()}
                className="mt-2 text-xs text-[#92919c] underline transition hover:text-[#eae8e3] disabled:opacity-50"
              >
                {t("usage.clear")}
              </button>
            </>
          )}
        </div>
      )}
      {failed && <p className="text-xs text-[#f08a7e]">{t("usage.failed")}</p>}
    </div>
  );
}
