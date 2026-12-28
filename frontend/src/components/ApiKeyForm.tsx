"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { ApiKeySetting } from "@/lib/settings";

interface ApiKeyFormProps {
  cli: string;
  cliLabel: string;
  saved: ApiKeySetting;
  disabled: boolean;
  /** `key`: null keeps the saved one, "" removes it */
  onSave: (key: string | null, baseUrl: string) => void;
}

export default function ApiKeyForm({ cli, cliLabel, saved, disabled, onSave }: ApiKeyFormProps) {
  const { t } = useI18n();
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(saved.base_url);

  const hasKey = saved.key_end !== "";
  const typedKey = key.trim();
  const canSave = !disabled && (typedKey !== "" || (hasKey && baseUrl.trim() !== saved.base_url));
  const inputClass =
    "mt-1 w-full rounded border border-[#30303e] bg-[#181820] px-2.5 py-1.5 text-xs text-[#eae8e3] placeholder:text-[#8a7672] focus:border-[#a78bfa] focus:outline-none disabled:opacity-50";

  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs text-[#c9b7b0] transition hover:text-[#eae8e3] [&::-webkit-details-marker]:hidden">
        <span className="font-semibold">{t("apikey.title", { name: saved.label })}</span>
        <span className="flex items-center gap-1.5 text-[#92919c]">
          {hasKey ? t("apikey.saved", { end: saved.key_end }) : t("apikey.none")}
          <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
        </span>
      </summary>
      <form
        className="mt-2 space-y-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) onSave(typedKey || null, baseUrl.trim());
        }}
      >
        <div>
          <p className="text-xs text-[#92919c]">{t("apikey.desc", { cli: cliLabel })}</p>
          <input
            aria-label={t("apikey.title", { name: saved.label })}
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={500}
            value={key}
            disabled={disabled}
            onChange={(e) => setKey(e.target.value)}
            placeholder={hasKey ? t("apikey.saved", { end: saved.key_end }) : ""}
            className={inputClass}
          />
        </div>
        {saved.takes_address && (
          <div>
            <label htmlFor={`api-url-${cli}`} className="text-xs font-semibold text-[#eae8e3]">
              {t("apikey.url")}
            </label>
            <p className="mt-0.5 text-xs text-[#92919c]">{t("apikey.url_desc", { name: saved.label })}</p>
            <input
              id={`api-url-${cli}`}
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              maxLength={300}
              value={baseUrl}
              disabled={disabled}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://"
              className={inputClass}
            />
          </div>
        )}
        <div className="flex justify-end gap-2">
          {hasKey && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSave("", "")}
              className="rounded border border-[#30303e] px-3 py-1.5 text-xs text-[#c9b7b0] transition hover:border-[#8b5cf6] hover:text-[#eae8e3] disabled:opacity-50"
            >
              {t("apikey.remove")}
            </button>
          )}
          <button
            type="submit"
            disabled={!canSave}
            className="rounded border border-[#a78bfa] bg-[#6e4a1f] px-3 py-1.5 text-xs font-semibold text-[#eae8e3] transition hover:bg-[#845a27] disabled:opacity-50"
          >
            {t("apikey.save")}
          </button>
        </div>
      </form>
    </details>
  );
}
