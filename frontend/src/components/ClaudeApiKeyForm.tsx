"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n";

interface ClaudeApiKeyFormProps {
  saved: { key_end: string; base_url: string };
  disabled: boolean;
  /** `key`: null keeps the saved one, "" removes it */
  onSave: (key: string | null, baseUrl: string) => void;
}

export default function ClaudeApiKeyForm({ saved, disabled, onSave }: ClaudeApiKeyFormProps) {
  const { t } = useI18n();
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(saved.base_url);

  const hasKey = saved.key_end !== "";
  const typedKey = key.trim();
  const canSave = !disabled && (typedKey !== "" || (hasKey && baseUrl.trim() !== saved.base_url));
  const inputClass =
    "mt-1 w-full rounded border border-[#4a2023] bg-[#160b0d] px-2.5 py-1.5 text-xs text-[#f3e9dc] placeholder:text-[#8a7672] focus:border-[#dfba78] focus:outline-none disabled:opacity-50";

  return (
    <form
      className="space-y-2.5 border-t border-[#2a1618] pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) onSave(typedKey || null, baseUrl.trim());
      }}
    >
      <div>
        <label htmlFor="claude-api-key" className="text-sm font-semibold text-[#f3e9dc]">
          {t("apikey.title")}
        </label>
        <p className="mt-0.5 text-xs text-[#9c8985]">{t("apikey.desc")}</p>
        <input
          id="claude-api-key"
          type="password"
          autoComplete="off"
          spellCheck={false}
          maxLength={500}
          value={key}
          disabled={disabled}
          onChange={(e) => setKey(e.target.value)}
          placeholder={hasKey ? t("apikey.saved", { end: saved.key_end }) : "sk-ant-..."}
          className={inputClass}
        />
      </div>
      <div>
        <label htmlFor="claude-api-url" className="text-xs font-semibold text-[#f3e9dc]">
          {t("apikey.url")}
        </label>
        <p className="mt-0.5 text-xs text-[#9c8985]">{t("apikey.url_desc")}</p>
        <input
          id="claude-api-url"
          type="text"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          maxLength={300}
          value={baseUrl}
          disabled={disabled}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder="https://api.anthropic.com"
          className={inputClass}
        />
      </div>
      <div className="flex justify-end gap-2">
        {hasKey && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSave("", "")}
            className="rounded border border-[#4a2023] px-3 py-1.5 text-xs text-[#c9b7b0] transition hover:border-[#8f2929] hover:text-[#f3e9dc] disabled:opacity-50"
          >
            {t("apikey.remove")}
          </button>
        )}
        <button
          type="submit"
          disabled={!canSave}
          className="rounded border border-[#dfba78] bg-[#6e4a1f] px-3 py-1.5 text-xs font-semibold text-[#f3e9dc] transition hover:bg-[#845a27] disabled:opacity-50"
        >
          {t("apikey.save")}
        </button>
      </div>
    </form>
  );
}
