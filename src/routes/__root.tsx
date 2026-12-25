import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { AuthProvider } from "@/lib/auth/provider";
import { PreviewHostBridge } from "@/components/preview-host-bridge";
import appCss from "../styles.css?url";

const APP_NAME = "POA Dice";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: APP_NAME },
      { name: "theme-color", content: "#070b14" },
      {
        name: "description",
        content:
          "Governance-token utility only. Provably fair POA dice and vault accounting. No monetary value is exchanged.",
      },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/__grok/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/__grok/icon-180.png" },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&family=JetBrains+Mono:wght@500;700&display=swap",
      },
    ],
  }),
  component: () => (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try { if (localStorage.getItem('poaDice.legalNoticeDismissed') === '1') document.documentElement.setAttribute('data-legal-dismissed', ''); var isB = /\\/banker(?:\\.html|\\/)?$/i.test(window.location.pathname || '') || window.location.hash === '#bankPanel'; document.documentElement.setAttribute('data-active-view', isB ? 'banker' : 'play'); var s = new URLSearchParams(window.location.search || ''), q = s.get('mode'), fh = { '#mcpPanel': 1, '#feedPanel': 1, '#rollsPanel': 1, '#bankPanel': 1 }, m = q === 'full' || fh[window.location.hash || ''] ? 'full' : q === 'simple' ? 'simple' : localStorage.getItem('poaDice.playMode') === 'full' ? 'full' : 'simple'; document.documentElement.setAttribute('data-play-mode', m); } catch (e) {}",
          }}
        />
        <HeadContent />
      </head>
      <body>
        <PreviewHostBridge />
        <AuthProvider>
          <Outlet />
        </AuthProvider>
        <Scripts />
      </body>
    </html>
  ),
});
