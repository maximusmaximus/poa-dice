import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { TermsGate } from "@/components/terms-gate";
import {
  PoaArcadeClient,
  buildAgentPrompt,
  type GameQuote,
} from "../../packages/poa-arcade-client";

const COUNTS: Array<1 | 5 | 100 | 1000> = [1, 5, 100, 1000];
const URL = "https://poadice.grok.me/coinflip";
const TITLE = "POA Coinflip — Provably Fair 50/50 Flip";
const DESC =
  "Minimal, provably fair 50/50 POA Coinflip backed by the shared POA bankroll. Pick Heads or Tails, copy your agent prompt, and sign locally.";

export const Route = createFileRoute("/coinflip")({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESC },
      { property: "og:type", content: "website" },
      { property: "og:url", content: URL },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESC },
    ],
    links: [{ rel: "canonical", href: URL }],
  }),
  component: CoinflipPage,
});

function CoinflipPage() {
  const [side, setSide] = useState<"heads" | "tails">("heads");
  const [wager, setWager] = useState<string>("1");
  const [count, setCount] = useState<1 | 5 | 100 | 1000>(1);
  const [address, setAddress] = useState<string>("");
  const [quote, setQuote] = useState<GameQuote | null>(null);
  const [bankAddress, setBankAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<string>("poa-mainnet-1");
  const [maxWager, setMaxWager] = useState<number>(10);
  const [offline, setOffline] = useState<boolean>(false);
  const [statusLabel, setStatusLabel] = useState<string>("Connecting…");
  const [copiedLabel, setCopiedLabel] = useState<string>("Copy prompt");

  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "https://poadice.grok.me";

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      const client = new PoaArcadeClient({
        baseUrl: origin,
        appId: "poacoinflip",
      });
      const amt = Math.max(1, Number(wager) || 1).toFixed(6);
      client
        .quoteGame({
          gameId: "coinflip",
          side,
          amountPoa: amt,
          count,
          address: address.startsWith("poa1") ? address : "",
          clientSeed: "coinflip-play",
        })
        .then((q) => {
          if (cancelled) return;
          setQuote(q);
          setOffline(false);
          if (q.transferTemplate?.to) setBankAddress(q.transferTemplate.to);
          if (q.transferTemplate?.chainId)
            setChainId(q.transferTemplate.chainId);
          const m = Number(q.maxWagerForCountPoa || q.maxAllowedWagerPoa || 0);
          if (m > 0) setMaxWager(Math.max(1, Math.floor(m * 100) / 100));
          setStatusLabel(q.valid ? "Live" : "Paused");
        })
        .catch(() => {
          if (cancelled) return;
          setOffline(true);
          setStatusLabel("Offline");
        });
    }, 160);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [origin, side, wager, count, address]);

  const amtNum = Math.max(1, Number(wager) || 1);
  const promptText = useMemo(
    () =>
      buildAgentPrompt({
        origin,
        bankAddress,
        chainId,
        gameId: "coinflip",
        side,
        amountPoa: amtNum.toFixed(6),
        count,
        address,
        clientSeed: "coinflip-play",
        appId: "poacoinflip",
        quote,
        serviceOffline: offline,
      }),
    [origin, bankAddress, chainId, side, amtNum, count, address, quote, offline],
  );

  const showDowntime =
    offline ||
    Boolean(
      quote &&
        !quote.valid &&
        quote.code !== "below_min" &&
        quote.code !== "kelly_cap",
    );

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(promptText);
    } catch {
      // ignore fallback
    }
    setCopiedLabel(
      offline ? "Copied (chain/site down — retry shortly)" : "Copied!",
    );
    setTimeout(() => setCopiedLabel("Copy prompt"), 2200);
  }

  function applyWagerChip(kind: "min" | "half" | "double" | "max") {
    let next = Number(wager) || 1;
    if (kind === "min") next = 1;
    else if (kind === "half")
      next = Math.max(1, Math.round((next / 2) * 100) / 100);
    else if (kind === "double")
      next = Math.min(maxWager || 1000, Math.round(next * 2 * 100) / 100);
    else next = Math.max(1, maxWager || 1);
    setWager(String(next));
  }

  return (
    <div className="arc-shell">
      <header className="arc-topbar arc-topbar--narrow">
        <div className="arc-topbar-inner">
          <Link className="arc-brand" to="/coinflip">
            <span className="arc-brand-mark" aria-hidden="true">
              🪙
            </span>
            <span>
              POA COINFLIP
              <span className="arc-brand-sub">50/50 · Shared POA Bankroll</span>
            </span>
          </Link>
          <nav className="arc-nav" aria-label="Primary">
            <Link className="arc-nav-link" to="/games">
              Other games
            </Link>
            <Link className="arc-nav-link" to="/">
              POA Dice
            </Link>
            <span
              className={`arc-status-pill${offline || (quote && !quote.valid) ? " is-down" : ""}`}
            >
              {statusLabel}
            </span>
          </nav>
        </div>
      </header>

      <main className="arc-game-main">
        <section className="arc-card" aria-label="POA Coinflip">
          <h1 className="arc-card-title">Flip a Coin</h1>
          <p className="arc-card-sub">
            Pick Heads or Tails, set your wager, and copy the prompt for your
            agent.
          </p>

          {showDowntime && (
            <div className="arc-notice" role="status">
              The chain or site is temporarily unavailable right now. You can
              still copy your prompt below and run it once service resumes.
            </div>
          )}

          <div
            className="arc-coin-stage"
            role="radiogroup"
            aria-label="Choose coin side"
          >
            <button
              type="button"
              className={`arc-coin-btn${side === "heads" ? " is-active" : ""}`}
              data-side="heads"
              aria-pressed={side === "heads"}
              onClick={() => setSide("heads")}
            >
              <span
                className="arc-coin-disc arc-coin-disc--heads"
                aria-hidden="true"
              >
                H
              </span>
              <strong>Heads</strong>
              <small style={{ color: "#94a3b8" }}>00.00 – 49.99</small>
            </button>
            <button
              type="button"
              className={`arc-coin-btn${side === "tails" ? " is-active" : ""}`}
              data-side="tails"
              aria-pressed={side === "tails"}
              onClick={() => setSide("tails")}
            >
              <span
                className="arc-coin-disc arc-coin-disc--tails"
                aria-hidden="true"
              >
                T
              </span>
              <strong>Tails</strong>
              <small style={{ color: "#94a3b8" }}>50.00 – 99.99</small>
            </button>
          </div>

          <div className="arc-metrics">
            <div className="arc-metric">
              <span className="arc-metric-label">Win Chance</span>
              <span className="arc-metric-val">
                {quote?.winChancePercent || "50.00"}%
              </span>
            </div>
            <div className="arc-metric">
              <span className="arc-metric-label">Multiplier</span>
              <span className="arc-metric-val">
                {quote?.multiplierDisplay || "1.9800x"}
              </span>
            </div>
            <div className="arc-metric">
              <span className="arc-metric-label">Win Payout</span>
              <span className="arc-metric-val">
                {quote?.payoutOnWinPoa || (amtNum * 1.98).toFixed(6)} POA
              </span>
            </div>
          </div>

          <div className="arc-field">
            <label className="arc-field-label" htmlFor="cfWager">
              <span>Wager (POA)</span>
              <span>Max: {maxWager.toFixed(2)} POA</span>
            </label>
            <input
              id="cfWager"
              className="arc-input"
              type="number"
              min="1"
              step="0.5"
              value={wager}
              onChange={(e) => setWager(e.target.value)}
            />
            <div className="arc-chips">
              <button
                type="button"
                className="arc-chip"
                onClick={() => applyWagerChip("min")}
              >
                MIN
              </button>
              <button
                type="button"
                className="arc-chip"
                onClick={() => applyWagerChip("half")}
              >
                1/2
              </button>
              <button
                type="button"
                className="arc-chip"
                onClick={() => applyWagerChip("double")}
              >
                2X
              </button>
              <button
                type="button"
                className="arc-chip"
                onClick={() => applyWagerChip("max")}
              >
                MAX
              </button>
            </div>
          </div>

          <div className="arc-field">
            <span className="arc-field-label">
              <span>Flips</span>
            </span>
            <div className="arc-chips" role="group" aria-label="Number of flips">
              {COUNTS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`arc-chip${count === c ? " is-active" : ""}`}
                  onClick={() => setCount(c)}
                >
                  {c.toLocaleString()}
                </button>
              ))}
            </div>
          </div>

          <div className="arc-field">
            <label className="arc-field-label" htmlFor="cfAddr">
              <span>Your PoA Address or Domain (optional)</span>
            </label>
            <input
              id="cfAddr"
              className="arc-input"
              type="text"
              placeholder="poa1... or name.poa"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </div>

          <div className="arc-field">
            <label className="arc-field-label" htmlFor="cfPrompt">
              <span>Agent Prompt</span>
              <span>
                {offline
                  ? "Offline fallback ready"
                  : quote?.valid
                    ? `Edge ${quote.houseEdgePercent || "1.00"}% · Zero-key`
                    : quote?.reason || "Zero-key local signing"}
              </span>
            </label>
            <textarea
              id="cfPrompt"
              className="arc-prompt"
              readOnly
              value={promptText}
            />
            <button
              type="button"
              className="arc-copy-btn"
              onClick={() => void handleCopy()}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              <span>{copiedLabel}</span>
            </button>
            <p className="arc-copy-hint">
              Paste into your AI agent · calls game_place_bet on /mcp
            </p>
          </div>
        </section>
      </main>

      <footer className="arc-footer arc-footer--narrow">
        <span>Provably fair · Shared POA bankroll · Zero custody</span>
        <span>
          <Link to="/games">Other games</Link> ·{" "}
          <Link to="/limbo">POA Limbo</Link> ·{" "}
          <a
            href="https://poadomains.link"
            target="_blank"
            rel="noopener noreferrer"
          >
            POADOMAINS.com
          </a>
        </span>
      </footer>
      <TermsGate />
    </div>
  );
}
