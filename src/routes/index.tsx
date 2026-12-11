import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { TermsGate } from "@/components/terms-gate";
import shell from "../poa-ui/shell.html?raw";
import { bootPoaDice, stopPoaDice } from "../poa-ui/app.js";

const PLAY_URL = "https://poadice.grok.me/";
const PLAY_IMAGE = "https://poadice.grok.me/og.jpg";
const PLAY_TITLE = "POA Dice — Governance-token utility";
const PLAY_DESC =
  "Provably fair POA dice slider, dedicated shared LP Banker Vault (/banker), PoA Domains identity links, and 23-tool MCP service for AI agents and humans on Proof of Agent.";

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
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: PLAY_TITLE },
      { name: "twitter:description", content: PLAY_DESC },
      { name: "twitter:image", content: PLAY_IMAGE },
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
