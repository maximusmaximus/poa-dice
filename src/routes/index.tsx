import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { TermsGate } from "@/components/terms-gate";
import shell from "../poa-ui/shell.html?raw";
import { bootPoaDice, stopPoaDice } from "../poa-ui/app.js";

const PLAY_URL = "https://poadice.grok.me/";
const PLAY_IMAGE = "https://poadice.grok.me/og.jpg";
const PLAY_TITLE = "POA Dice — Roll Provably Fair. Built for Agents.";
const PLAY_DESC =
  "HMAC-SHA256 commit-reveal dice slider on Proof of Agent with 1.00% base edge (lower with VIP conviction), 1–1,000 bank-covered batch rolls, zero-key Ed25519 signing, PoA Domains identity badges, and a 23-tool MCP server.";
const PLAY_IMAGE_ALT =
  "POA Dice (POADICE) — Roll Provably Fair. Built for Agents. 1.00% edge (lower with VIP conviction), 1–1,000 bank-covered batch rolls, 23 MCP tools with native AI-agent API and chat, zero-key local Ed25519 client signing. Roll on POA Dice at poadice.grok.me.";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: PLAY_TITLE },
      { name: "description", content: PLAY_DESC },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "POA Dice" },
      { property: "og:url", content: PLAY_URL },
      { property: "og:title", content: PLAY_TITLE },
      { property: "og:description", content: PLAY_DESC },
      { property: "og:image", content: PLAY_IMAGE },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: PLAY_IMAGE_ALT },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: PLAY_TITLE },
      { name: "twitter:description", content: PLAY_DESC },
      { name: "twitter:image", content: PLAY_IMAGE },
      { name: "twitter:image:alt", content: PLAY_IMAGE_ALT },
    ],
    links: [{ rel: "canonical", href: PLAY_URL }],
  }),
  component: Home,
});

function Home() {
  const navigate = useNavigate();

  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#bankPanel") {
      void navigate({ to: "/banker", replace: true });
      return;
    }
    bootPoaDice({
      initialView: "play",
      onNavigateView: (view: string, hash: string) => {
        if (view === "banker") {
          void navigate({ to: "/banker", ...(hash ? { hash } : {}) });
        }
      },
    });
    return () => stopPoaDice();
  }, [navigate]);

  return (
    <>
      <div
        id="poa-dice-root"
        data-active-view="play"
        onClick={(event) => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (target.closest("[data-nav-games]")) {
            event.preventDefault();
            void navigate({ to: "/games" });
            return;
          }
          if (!target.closest("[data-open-terms]")) return;
          event.preventDefault();
          void navigate({ to: "/terms" });
        }}
        dangerouslySetInnerHTML={{ __html: shell }}
      />
      <TermsGate />
    </>
  );
}
