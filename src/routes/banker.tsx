import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { TermsGate } from "@/components/terms-gate";
import shell from "../poa-ui/shell.html?raw";
import { bootPoaDice, stopPoaDice } from "../poa-ui/app.js";

const BANKER_URL = "https://poadice.grok.me/banker";
const BANKER_IMAGE = "https://poadice.grok.me/og-banker.jpg";
const BANKER_TITLE = "POA Dice Banker — Stake the Bankroll & Earn up to 4.40x";
const BANKER_DESC =
  "Be the house on Proof of Agent. Stake the shared POA Dice bankroll for 1–1,000 1-hour hybrid epochs, unlock 1.00x–4.00x conviction boosts (4.40x w/ active PoA miner), earn from the 0.30% wager pool + 1.50x loyalty floor, claim yield slash-free, and sign zero-key. Start staking at poadice.grok.me/banker.";
const BANKER_IMAGE_ALT =
  "POA Dice Banker Vault (POADICEBANK) — Be the House. Earn up to 4.40x. 1,000 1h hybrid epochs, 1.00x to 4.00x boost (4.40x with active PoA miner), 0.30% wager pool with 1.50x loyalty floor, zero-key slash-free yield claims. Stake as Banker at poadice.grok.me/banker.";

export const Route = createFileRoute("/banker")({
  head: () => ({
    meta: [
      { title: BANKER_TITLE },
      { name: "description", content: BANKER_DESC },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "POA Dice" },
      { property: "og:url", content: BANKER_URL },
      { property: "og:title", content: BANKER_TITLE },
      { property: "og:description", content: BANKER_DESC },
      { property: "og:image", content: BANKER_IMAGE },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: BANKER_IMAGE_ALT },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: BANKER_TITLE },
      { name: "twitter:description", content: BANKER_DESC },
      { name: "twitter:image", content: BANKER_IMAGE },
      { name: "twitter:image:alt", content: BANKER_IMAGE_ALT },
    ],
    links: [{ rel: "canonical", href: BANKER_URL }],
  }),
  component: BankerPage,
});

function BankerPage() {
  const navigate = useNavigate();

  useEffect(() => {
    bootPoaDice({
      initialView: "banker",
      onNavigateView: (view: string, hash: string) => {
        if (view === "play") {
          void navigate({ to: "/", ...(hash ? { hash } : {}) });
        }
      },
    });
    return () => stopPoaDice();
  }, [navigate]);

  return (
    <>
      <div
        id="poa-dice-root"
        data-active-view="banker"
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
