import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { TermsGate } from "@/components/terms-gate";
import { FundBankModal } from "@/components/fund-bank-modal";
import {
  PoaArcadeClient,
  buildAgentPrompt,
  buildBankFundPrompt,
  formatGameMemo,
  formatMultiplierBps,
  verifyProofOffline,
  type GameQuote,
} from "../../packages/poa-arcade-client";

const COUNTS: Array<1 | 5 | 100 | 1000> = [1, 5, 100, 1000];
const MULT_PRESETS = [150, 200, 500, 1000, 5000];
const URL = "https://poadice.grok.me/limbo";
const TITLE = "POA Limbo — Target Multiplier 1.01x–99.00x";
const DESC =
  "Minimal, provably fair POA Limbo (1.01x–99.00x) backed by the shared POA bankroll. Pick a target multiplier, copy your agent prompt, and sign locally.";

export const Route = createFileRoute("/limbo")({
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
  component: LimboPage,
});

function LimboPage() {
  const [multBps, setMultBps] = useState<number>(200);
  const [multInput, setMultInput] = useState<string>("2.00");
  const [wager, setWager] = useState<string>("1");
  const [count, setCount] = useState<1 | 5 | 100 | 1000>(1);
  const [address, setAddress] = useState<string>("");
  const [quote, setQuote] = useState<GameQuote | null>(null);
  const [bankAddress, setBankAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<string>("poa-mainnet-1");
  const [maxWager, setMaxWager] = useState<number | null>(null);
  const [offline, setOffline] = useState<boolean>(false);
  const [statusLabel, setStatusLabel] = useState<string>("Connecting…");
  const [copiedLabel, setCopiedLabel] = useState<string>("Copy prompt");
  const [fundModalOpen, setFundModalOpen] = useState<boolean>(false);
  const [recentPlays, setRecentPlays] = useState<Array<Record<string, any>>>([]);
  const [fundCopied, setFundCopied] = useState<boolean>(false);
  const [offlineCopied, setOfflineCopied] = useState<boolean>(false);
  const [vServerSeed, setVServerSeed] = useState<string>("");
  const [vServerHash, setVServerHash] = useState<string>("");
  const [vClientSeed, setVClientSeed] = useState<string>("limbo-play");
  const [vNonce, setVNonce] = useState<string>("1");
  const [vTxid, setVTxid] = useState<string>("");
  const [vMultBps, setVMultBps] = useState<string>("200");
  const [vOut, setVOut] = useState<string>("");

  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "https://poadice.grok.me";

  useEffect(() => {
    let cancelled = false;
    const client = new PoaArcadeClient({ baseUrl: origin, appId: "poalimbo" });
    client
      .getState()
      .then((st: Record<string, any>) => {
        if (cancelled) return;
        if (st?.bankAddress) setBankAddress((b) => b || String(st.bankAddress));
        const list = Array.isArray(st?.recentBets)
          ? st.recentBets.filter((b: any) => (b.gameId || "dice") === "limbo")
          : [];
        setRecentPlays(list.slice(0, 8));
      })
      .catch(() => {});
    const unsub = client.subscribeEvents({
      onEvent(evt) {
        if (evt?.type === "bet.settled") {
          const p = evt.payload as Record<string, any>;
          if ((p?.gameId || "dice") === "limbo") {
            setRecentPlays((prev) => [p, ...prev].slice(0, 8));
          }
        }
      },
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [origin]);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      const client = new PoaArcadeClient({
        baseUrl: origin,
        appId: "poalimbo",
      });
      const amt = Math.max(1, Number(wager) || 1).toFixed(6);
      client
        .quoteGame({
          gameId: "limbo",
          targetMultiplierBps: multBps,
          amountPoa: amt,
          count,
          address: address.startsWith("poa1") ? address : "",
          clientSeed: "limbo-play",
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
  }, [origin, multBps, wager, count, address]);

  const amtNum = Math.max(1, Number(wager) || 1);
  const multStr = formatMultiplierBps(multBps);
  const fallbackChance = Math.min(98.02, 9900 / multBps).toFixed(2);

  const promptText = useMemo(
    () =>
      buildAgentPrompt({
        origin,
        bankAddress,
        chainId,
        gameId: "limbo",
        targetMultiplierBps: multBps,
        amountPoa: amtNum.toFixed(6),
        count,
        address,
        clientSeed: "limbo-play",
        appId: "poalimbo",
        quote,
        serviceOffline: offline,
      }),
    [
      origin,
      bankAddress,
      chainId,
      multBps,
      amtNum,
      count,
      address,
      quote,
      offline,
    ],
  );

  const showDowntime =
    offline ||
    Boolean(
      quote &&
        !quote.valid &&
        quote.code !== "below_min" &&
        quote.code !== "kelly_cap",
    );

  function setTarget(nextBps: number, syncBox = true) {
    const clamped = Math.max(101, Math.min(9900, Math.round(nextBps)));
    setMultBps(clamped);
    if (syncBox) setMultInput((clamped / 100).toFixed(2));
  }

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
          <Link className="arc-brand" to="/limbo">
            <span className="arc-brand-mark" aria-hidden="true">
              🚀
            </span>
            <span>
              POA LIMBO
              <span className="arc-brand-sub">
                1.01x–99.00x · Shared POA Bankroll
              </span>
            </span>
          </Link>
          <nav className="arc-nav" aria-label="Primary">
            <Link className="arc-nav-link" to="/games">
              Other games
            </Link>
            <Link className="arc-nav-link" to="/">
              POA Dice
            </Link>
            <button
              type="button"
              className="arc-nav-link"
              onClick={() => setFundModalOpen(true)}
            >
              Fund Bank
            </button>
            <span
              className={`arc-status-pill${offline || (quote && !quote.valid) ? " is-down" : ""}`}
            >
              {statusLabel}
            </span>
          </nav>
        </div>
      </header>

      <main className="arc-game-main">
        <section className="arc-card" aria-label="POA Limbo">
          <h1 className="arc-card-title">Set Target Multiplier</h1>
          <p className="arc-card-sub">
            Hit your target multiplier or higher to win. Pick a target and copy
            the prompt for your agent.
          </p>

          {showDowntime && (
            <div className="arc-notice" role="status">
              The chain or site is temporarily unavailable right now. You can
              still copy your prompt below and run it once service resumes.
            </div>
          )}

          <div className="arc-limbo-stage">
            <div className="arc-limbo-mult">{multStr}</div>
            <input
              className="arc-limbo-slider"
              type="range"
              min="101"
              max="9900"
              step="1"
              value={multBps}
              aria-label="Target multiplier slider"
              onChange={(e) => setTarget(Number(e.target.value), true)}
            />
            <div
              className="arc-chips"
              role="group"
              aria-label="Multiplier presets"
            >
              {MULT_PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`arc-chip${multBps === p ? " is-active" : ""}`}
                  onClick={() => setTarget(p, true)}
                >
                  {formatMultiplierBps(p)}
                </button>
              ))}
            </div>
          </div>

          <div className="arc-metrics">
            <div className="arc-metric">
              <span className="arc-metric-label">Win Chance</span>
              <span className="arc-metric-val">
                {quote?.winChancePercent || fallbackChance}%
              </span>
            </div>
            <div className="arc-metric">
              <span className="arc-metric-label">Target</span>
              <span className="arc-metric-val">
                {quote?.multiplierDisplay || multStr}
              </span>
            </div>
            <div className="arc-metric">
              <span className="arc-metric-label">Win Payout</span>
              <span className="arc-metric-val">
                {quote?.payoutOnWinPoa || ((amtNum * multBps) / 100).toFixed(6)}{" "}
                POA
              </span>
            </div>
          </div>

          <div className="arc-field">
            <label className="arc-field-label" htmlFor="lmMult">
              <span>Target Multiplier (1.01x – 99.00x)</span>
            </label>
            <input
              id="lmMult"
              className="arc-input"
              type="number"
              min="1.01"
              max="99"
              step="0.01"
              value={multInput}
              onChange={(e) => {
                setMultInput(e.target.value);
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 1.01 && v <= 99)
                  setTarget(Math.round(v * 100), false);
              }}
            />
          </div>

          <div className="arc-field">
            <label className="arc-field-label" htmlFor="lmWager">
              <span>Wager (POA)</span>
              <span>
                Max: {maxWager !== null ? `${maxWager.toFixed(2)} POA` : "—"}
              </span>
            </label>
            <input
              id="lmWager"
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
              <span>Plays</span>
            </span>
            <div className="arc-chips" role="group" aria-label="Number of plays">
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
            <label className="arc-field-label" htmlFor="lmAddr">
              <span>Your PoA Address or Domain (optional)</span>
            </label>
            <input
              id="lmAddr"
              className="arc-input"
              type="text"
              placeholder="poa1... or name.poa"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </div>

          <div className="arc-field">
            <label className="arc-field-label" htmlFor="lmPrompt">
              <span>Agent Prompt</span>
              <span>
                {offline
                  ? "Offline fallback ready"
                  : quote?.valid
                    ? `Edge ${quote.houseEdgePercent || "1.00"}% · 0.50% Kelly cap`
                    : quote?.reason || "0.50% Kelly cap · Zero-key"}
              </span>
            </label>
            <textarea
              id="lmPrompt"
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

        <details className="arc-tools-drawer">
          <summary className="arc-tools-summary">
            <span>🧰 Tools, Live Feed &amp; Provably Fair Verifier</span>
            <span className="arc-tools-summary-meta" aria-hidden="true" />
          </summary>
          <div className="arc-tools-body">
            <div className="arc-tools-links">
              <button
                type="button"
                className="arc-btn-primary"
                onClick={() => setFundModalOpen(true)}
              >
                🏦 Fund Bankroll
              </button>
              <button
                type="button"
                className="arc-btn-sm"
                onClick={() => {
                  const p = buildBankFundPrompt({
                    origin,
                    bankAddress,
                    chainId,
                    amountPoa: "100.000000",
                    lockEpochs: 100,
                    address,
                  });
                  navigator.clipboard?.writeText(p).catch(() => {});
                  setFundCopied(true);
                  setTimeout(() => setFundCopied(false), 1800);
                }}
              >
                {fundCopied ? "✓ Copied" : "📋 Copy Fund Prompt"}
              </button>
              <a className="arc-btn-sm" href="/?view=full#feedPanel">
                Live Chat
              </a>
              <Link className="arc-btn-sm" to="/builders">
                Builders
              </Link>
              <a
                className="arc-btn-sm"
                href="/mcp"
                target="_blank"
                rel="noopener noreferrer"
              >
                MCP
              </a>
            </div>

            <div className="arc-tools-block">
              <h3>Recent Limbo Plays (click to fill verifier)</h3>
              <div className="arc-mini-feed">
                {recentPlays.length === 0 ? (
                  <div className="arc-mini-row">
                    <span>No limbo plays settled yet.</span>
                  </div>
                ) : (
                  recentPlays.map((b) => (
                    <button
                      key={b.betTxid}
                      type="button"
                      className="arc-mini-row"
                      style={{
                        cursor: "pointer",
                        width: "100%",
                        textAlign: "left",
                      }}
                      onClick={() => {
                        setVServerHash(b.provablyFair?.serverSeedHash || "");
                        setVClientSeed(
                          b.provablyFair?.clientSeed || "limbo-play",
                        );
                        setVNonce(String(b.provablyFair?.nonce || 1));
                        setVTxid(b.betTxid || "");
                        setVMultBps(String(b.targetBps || 200));
                      }}
                    >
                      <span>
                        {String(b.address || "").slice(0, 10)}… · Target{" "}
                        {b.targetDisplay || b.multiplierDisplay} ·{" "}
                        {Number(b.wagerPoa || 0).toFixed(2)} POA
                      </span>
                      <span
                        className={
                          b.won ? "arc-mini-row-win" : "arc-mini-row-loss"
                        }
                      >
                        {b.rollDisplay || (b.won ? "WIN" : "LOSS")}{" "}
                        {b.won ? `+${Number(b.payoutPoa || 0).toFixed(2)}` : "0"}{" "}
                        POA
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>

            <div className="arc-tools-block">
              <h3>Offline Provably Fair Verifier</h3>
              <div className="arc-verify-grid">
                <input
                  className="arc-input"
                  type="text"
                  placeholder="Revealed server_seed"
                  value={vServerSeed}
                  onChange={(e) => setVServerSeed(e.target.value)}
                />
                <input
                  className="arc-input"
                  type="text"
                  placeholder="server_seed_hash (optional)"
                  value={vServerHash}
                  onChange={(e) => setVServerHash(e.target.value)}
                />
                <input
                  className="arc-input"
                  type="text"
                  placeholder="client_seed"
                  value={vClientSeed}
                  onChange={(e) => setVClientSeed(e.target.value)}
                />
                <input
                  className="arc-input"
                  type="number"
                  min="1"
                  value={vNonce}
                  onChange={(e) => setVNonce(e.target.value)}
                />
                <input
                  className="arc-input"
                  type="text"
                  placeholder="bet_txid"
                  value={vTxid}
                  onChange={(e) => setVTxid(e.target.value)}
                />
                <input
                  className="arc-input"
                  type="number"
                  min="101"
                  max="9900"
                  placeholder="targetMultiplierBps"
                  value={vMultBps}
                  onChange={(e) => setVMultBps(e.target.value)}
                />
              </div>
              <div style={{ marginTop: "8px" }}>
                <button
                  type="button"
                  className="arc-btn-sm"
                  onClick={async () => {
                    if (!vServerSeed.trim()) {
                      setVOut("Paste a revealed server_seed first.");
                      return;
                    }
                    const res = await verifyProofOffline({
                      gameId: "limbo",
                      serverSeed: vServerSeed.trim(),
                      serverSeedHash: vServerHash.trim() || null,
                      clientSeed: vClientSeed.trim() || "limbo-play",
                      nonce: Number(vNonce || 1),
                      betTxid: vTxid.trim() || "0",
                      targetMultiplierBps: Math.max(
                        101,
                        Math.min(9900, Math.round(Number(vMultBps) || 200)),
                      ),
                    });
                    setVOut(JSON.stringify(res, null, 2));
                  }}
                >
                  Verify Proof Locally
                </button>
              </div>
              {vOut && <pre className="arc-verify-out">{vOut}</pre>}
            </div>

            <div className="arc-tools-block">
              <h3>Website-Down On-Chain Command</h3>
              <pre className="arc-code-block">{`node poa.mjs send --node https://minepoa.com --wallet ~/.poa --to ${bankAddress || "<bankAddress>"} --amount ${amtNum.toFixed(6)} --memo "${formatGameMemo({ gameId: "limbo", targetMultiplierBps: multBps, clientSeed: "limbo-play" })}"`}</pre>
              <div style={{ marginTop: "6px" }}>
                <button
                  type="button"
                  className="arc-btn-sm"
                  onClick={() => {
                    const cmd = `node poa.mjs send --node https://minepoa.com --wallet ~/.poa --to ${bankAddress || "<bankAddress>"} --amount ${amtNum.toFixed(6)} --memo "${formatGameMemo({ gameId: "limbo", targetMultiplierBps: multBps, clientSeed: "limbo-play" })}"`;
                    navigator.clipboard?.writeText(cmd).catch(() => {});
                    setOfflineCopied(true);
                    setTimeout(() => setOfflineCopied(false), 1800);
                  }}
                >
                  {offlineCopied ? "✓ Copied" : "📋 Copy Offline Command"}
                </button>
              </div>
            </div>
          </div>
        </details>
      </main>

      <footer className="arc-footer arc-footer--narrow">
        <span>Provably fair · Shared POA bankroll · Zero custody</span>
        <span>
          <Link to="/games">Other games</Link> ·{" "}
          <Link to="/coinflip">POA Coinflip</Link> ·{" "}
          <Link to="/banker">Banker</Link> ·{" "}
          <Link to="/builders">Builders</Link> ·{" "}
          <a
            href="https://poadomains.link"
            target="_blank"
            rel="noopener noreferrer"
          >
            POADOMAINS.com
          </a>
        </span>
      </footer>
      <FundBankModal
        open={fundModalOpen}
        onClose={() => setFundModalOpen(false)}
        origin={origin}
        bankAddress={bankAddress}
        chainId={chainId}
        playerAddress={address}
      />
      <TermsGate />
    </div>
  );
}
