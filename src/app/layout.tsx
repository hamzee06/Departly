import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "LeaveBy", template: "%s · LeaveBy" },
  description: "Get ready, leave on time and arrive with confidence.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1 };

// Every page must be rendered per request so it can carry that request's CSP nonce (see src/proxy.ts).
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-GB">
      <body>{children}</body>
    </html>
  );
}
