import type { Metadata } from "next";
import "./fonts/fonts.css";
import "./globals.css";
import { I18nProvider } from "@/lib/i18n";

export const metadata: Metadata = {
  title: "Path of Assistant — PoE 2 Build & Mechanics Workspace",
  description:
    "Local-first Path of Exile 2 build workspace with PoB2 & Mobalytics import, interactive passive tree, deterministic item DPS parser, and live wiki grounding.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className="dark"
    >
      <body className="bg-[#0a0a0c] font-sans text-[#eae8e3] antialiased selection:bg-[#8b5cf6]/30 selection:text-[#f8f6f2]">
        <I18nProvider>{children}</I18nProvider>
      </body>
    </html>
  );
}
