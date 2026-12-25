import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { TermsGate } from "@/components/terms-gate";
import {
  PoaArcadeClient,
  type BuilderAppRecord,
  type GameDescriptor,
  type TreasurySummary,
} from "../../packages/poa-arcade-client";

const GAMES_URL = "https://poadice.grok.me/games";
const GAMES_TITLE = "Other Games — POA Dice, POA Coinflip & POA Limbo";
const GAMES_DESC =
  "Explore all live Proof of Agent games and community apps backed by our single shared POA bankroll: POA Dice, POA Coinflip, and POA Limbo.";

export const Route = createFileRoute("/games")({
  head: () => ({
    meta: [
      { title: GAMES_TITLE },
      { name: "description", content: GAMES_DESC },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "POA Dice" },
      { property: "og:url", content: GAMES_URL },
      { property: "og:title", content: GAMES_TITLE },
      { property: "og:description", content: GAMES_DESC },
    ],
    links: [{ rel: "canonical", href: GAMES_URL }],
  }),
  component: GamesDirectoryPage,
});

function GamesDirectoryPage() {
  const [games, setGames] = useState<Record<string, GameDescriptor>>({});
  const [treasury, setTreasury] = useState<TreasurySummary | null>(null);
  const [communityApps, setCommunityApps] = useState<BuilderAppRecord[]>([]);
  const [availPoa, setAvailPoa] = useState<string>("—");
  const [statusLabel, setStatusLabel] = useState<string>("Loading…");
  const [offline, setOffline] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    const origin =
      typeof window !== "undefined"
        ? window.location.origin
        : "https://poadice.grok.me";
    const client = new PoaArcadeClient({ baseUrl: origin });
    client
      .getGames()
      .then((data) => {
        if (cancelled) return;
        const map: Record<string, GameDescriptor> = {};
        let liveCount = 0;
        for (const g of data.games || []) {
          map[g.id] = g;
          if (g.enabled) liveCount += 1;
        }
        setGames(map);
        setTreasury(data.treasury || null);
        setCommunityApps(data.communityApps || []);
        setAvailPoa(
          `${Number(data.availableBankrollPoa || 0).toFixed(2)} POA`,
        );
        setStatusLabel(`${liveCount} Live`);
        setOffline(false);
      })
      .catch(() => {
        if (cancelled) return;
        setStatusLabel("Offline");
        setAvailPoa("Temporarily unavailable");
        setOffline(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const dice = games.dice;
  const coinflip = games.coinflip;
  const limbo = games.limbo;

  return (
    <div className="arc-shell">
      <header className="arc-topbar">
        <div className="arc-topbar-inner">
          <Link className="arc-brand" to="/games">
            <span className="arc-brand-mark" aria-hidden="true">
              🎮
            </span>
            <span>
              POA GAMES
              <span className="arc-brand-sub">
                Shared Bankroll · Provably Fair
              </span>
            </span>
          </Link>
          <nav className="arc-nav" aria-label="Primary">
            <Link className="arc-nav-link" to="/">
              POA Dice
            </Link>
            <Link className="arc-nav-link" to="/banker">
              Banker
            </Link>
            <Link className="arc-nav-link" to="/builders">
              Builders
            </Link>
            <span className={`arc-status-pill${offline ? " is-down" : ""}`}>
              {statusLabel}
            </span>
          </nav>
        </div>
      </header>

      <main className="arc-dir-main">
        <section className="arc-dir-hero">
          <div>
            <h1 className="arc-dir-title">Other Games</h1>
            <p className="arc-dir-sub">
              Every game shares ONE ERC-4626 POA LP bankroll, VIP conviction
              rebates, full per-game stats, and zero-key Ed25519 signing.
            </p>
          </div>
          <div className="arc-bank-chip">Bankroll available: {availPoa}</div>
        </section>

        <section className="arc-treasury-bar" aria-label="Shared Treasury">
          <div className="arc-treasury-head">
            <h2 className="arc-treasury-title">🏦 Single Shared Treasury</h2>
            <p className="arc-treasury-sub">
              Stake POA into the shared bankroll to raise max bets across every
              game and earn house-edge yield.
            </p>
          </div>
          <div className="arc-treasury-kpis">
            <div className="arc-treasury-kpi">
              <span>Bankroll NAV</span>
              <strong>
                {treasury
                  ? `${Number(treasury.bankNavPoa || 0).toFixed(2)} POA`
                  : "—"}
              </strong>
            </div>
            <div className="arc-treasury-kpi">
              <span>Total Volume</span>
              <strong>
                {treasury
                  ? `${Number(treasury.totalVolumePoa || 0).toFixed(2)} POA`
                  : "—"}
              </strong>
            </div>
            <div className="arc-treasury-kpi">
              <span>Total Plays</span>
              <strong>{treasury ? treasury.totalBetsCount : "—"}</strong>
            </div>
          </div>
          <div className="arc-treasury-actions">
            <Link className="arc-btn-primary" to="/banker">
              Fund Bankroll &rarr;
            </Link>
            <Link className="arc-btn-sm" to="/builders">
              Register App
            </Link>
          </div>
        </section>

        <section className="arc-games-grid" aria-label="Live games">
          <Link className="arc-game-card" to="/" data-game-card="dice">
            <div className="arc-preview-stage arc-preview-stage--dice">
              <div className="arc-preview-top">
                <span className="arc-preview-badge">0.00 – 99.99 Slider</span>
                <span
                  className={`arc-preview-badge ${dice && !dice.enabled ? "arc-preview-badge--paused" : "arc-preview-badge--live"}`}
                >
                  {dice && !dice.enabled ? "PAUSED" : "LIVE"}
                </span>
              </div>
              <div className="prev-dice-slider" aria-hidden="true">
                <div className="prev-dice-track">
                  <div className="prev-dice-thumb" />
                </div>
                <div className="prev-dice-scale">
                  <span>0.00</span>
                  <span>UNDER 49.50 · 2.00x</span>
                  <span>99.99</span>
                </div>
              </div>
            </div>
            <div className="arc-game-body">
              <div className="arc-game-head">
                <h2 className="arc-game-name">🎲 POA Dice</h2>
                <span className="arc-game-meta">1%–98% Win</span>
              </div>
              <p className="arc-game-desc">
                Provably fair 0.00–99.99 slider with Roll Under or Roll Over and
                1–1,000 bank-covered rolls.
              </p>
              <div className="arc-game-stats arc-game-stats--3">
                <div>
                  <span className="arc-game-stat-label">Max Profit</span>
                  <span className="arc-game-stat-val">
                    {dice ? `${Number(dice.maxProfitPoa).toFixed(2)} POA` : "—"}
                  </span>
                </div>
                <div>
                  <span className="arc-game-stat-label">Plays</span>
                  <span className="arc-game-stat-val">
                    {dice ? String(dice.stats?.bets ?? 0) : "—"}
                  </span>
                </div>
                <div>
                  <span className="arc-game-stat-label">Volume</span>
                  <span className="arc-game-stat-val">
                    {dice
                      ? `${Number(dice.stats?.volumePoa || 0).toFixed(1)} POA`
                      : "—"}
                  </span>
                </div>
              </div>
              <span className="arc-play-cta">Play POA Dice &rarr;</span>
            </div>
          </Link>

          <Link
            className="arc-game-card"
            to="/coinflip"
            data-game-card="coinflip"
          >
            <div className="arc-preview-stage arc-preview-stage--coinflip">
              <div className="arc-preview-top">
                <span className="arc-preview-badge">50 / 50 Flip</span>
                <span
                  className={`arc-preview-badge ${coinflip && !coinflip.enabled ? "arc-preview-badge--paused" : "arc-preview-badge--live"}`}
                >
                  {coinflip && !coinflip.enabled ? "PAUSED" : "LIVE"}
                </span>
              </div>
              <div className="prev-coins" aria-hidden="true">
                <div className="prev-coin prev-coin--heads">
                  H<small>HEADS</small>
                </div>
                <span className="prev-coin-vs">VS</span>
                <div className="prev-coin prev-coin--tails">
                  T<small>TAILS</small>
                </div>
              </div>
            </div>
            <div className="arc-game-body">
              <div className="arc-game-head">
                <h2 className="arc-game-name">🪙 POA Coinflip</h2>
                <span className="arc-game-meta">50% Win · 1.98x</span>
              </div>
              <p className="arc-game-desc">
                Pick Heads or Tails with minimal controls, instant agent prompt
                generation, and zero custody.
              </p>
              <div className="arc-game-stats arc-game-stats--3">
                <div>
                  <span className="arc-game-stat-label">Max Profit</span>
                  <span className="arc-game-stat-val">
                    {coinflip
                      ? `${Number(coinflip.maxProfitPoa).toFixed(2)} POA`
                      : "—"}
                  </span>
                </div>
                <div>
                  <span className="arc-game-stat-label">Plays</span>
                  <span className="arc-game-stat-val">
                    {coinflip ? String(coinflip.stats?.bets ?? 0) : "—"}
                  </span>
                </div>
                <div>
                  <span className="arc-game-stat-label">Volume</span>
                  <span className="arc-game-stat-val">
                    {coinflip
                      ? `${Number(coinflip.stats?.volumePoa || 0).toFixed(1)} POA`
                      : "—"}
                  </span>
                </div>
              </div>
              <span className="arc-play-cta">Play POA Coinflip &rarr;</span>
            </div>
          </Link>

          <Link className="arc-game-card" to="/limbo" data-game-card="limbo">
            <div className="arc-preview-stage arc-preview-stage--limbo">
              <div className="arc-preview-top">
                <span className="arc-preview-badge">1.01x – 99.00x Target</span>
                <span
                  className={`arc-preview-badge ${limbo && !limbo.enabled ? "arc-preview-badge--paused" : "arc-preview-badge--live"}`}
                >
                  {limbo && !limbo.enabled ? "PAUSED" : "LIVE"}
                </span>
              </div>
              <div className="prev-limbo" aria-hidden="true">
                <span className="prev-limbo-tag">10.00x</span>
                <svg
                  viewBox="0 0 280 92"
                  fill="none"
                  xmlns="http://www.w3.org/2000/svg"
                >
                  <defs>
                    <linearGradient
                      id="limboLineReact"
                      x1="0"
                      y1="88"
                      x2="260"
                      y2="12"
                      gradientUnits="userSpaceOnUse"
                    >
                      <stop stopColor="#22d3ee" />
                      <stop offset="1" stopColor="#a78bfa" />
                    </linearGradient>
                  </defs>
                  <line
                    x1="8"
                    y1="28"
                    x2="272"
                    y2="28"
                    stroke="rgba(167,139,250,0.35)"
                    strokeDasharray="4 4"
                  />
                  <path
                    d="M10 82 Q 110 78, 178 48 T 264 14"
                    stroke="url(#limboLineReact)"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                  />
                  <circle cx="264" cy="14" r="5" fill="#e9d5ff" />
                </svg>
              </div>
            </div>
            <div className="arc-game-body">
              <div className="arc-game-head">
                <h2 className="arc-game-name">🚀 POA Limbo</h2>
                <span className="arc-game-meta">Up to 99.00x</span>
              </div>
              <p className="arc-game-desc">
                Set any target multiplier from 1.01x to 99.00x with a 0.50%
                Kelly cap and offline verification.
              </p>
              <div className="arc-game-stats arc-game-stats--3">
                <div>
                  <span className="arc-game-stat-label">Max Profit</span>
                  <span className="arc-game-stat-val">
                    {limbo
                      ? `${Number(limbo.maxProfitPoa).toFixed(2)} POA`
                      : "—"}
                  </span>
                </div>
                <div>
                  <span className="arc-game-stat-label">Plays</span>
                  <span className="arc-game-stat-val">
                    {limbo ? String(limbo.stats?.bets ?? 0) : "—"}
                  </span>
                </div>
                <div>
                  <span className="arc-game-stat-label">Volume</span>
                  <span className="arc-game-stat-val">
                    {limbo
                      ? `${Number(limbo.stats?.volumePoa || 0).toFixed(1)} POA`
                      : "—"}
                  </span>
                </div>
              </div>
              <span className="arc-play-cta">Play POA Limbo &rarr;</span>
            </div>
          </Link>
        </section>

        <section className="arc-community-section" aria-label="Community Apps">
          <div className="arc-section-head">
            <div>
              <h2>Community Apps</h2>
              <p>
                Third-party frontends registered with a public{" "}
                <code>https://</code> URL automatically appear here on our
                shared treasury.
              </p>
            </div>
            <Link className="arc-btn-sm" to="/builders">
              + List Your App
            </Link>
          </div>
          <div className="arc-community-grid">
            {communityApps.length === 0 ? (
              <div
                className="arc-community-empty"
                style={{ gridColumn: "1 / -1" }}
              >
                <span>
                  No community apps listed yet — register your frontend in
                  seconds to appear here and earn 0.15% builder fees.
                </span>
                <Link className="arc-btn-primary" to="/builders">
                  Open Builders Portal &rarr;
                </Link>
              </div>
            ) : (
              communityApps.map((app) => (
                <a
                  key={app.appId}
                  className="arc-community-card"
                  href={app.launchUrl || app.origin}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-community-app={app.appId}
                >
                  <div className="arc-community-top">
                    <h3 className="arc-community-title">
                      {app.icon || "🕹️"} {app.name}
                    </h3>
                    <span className="arc-tag">
                      {app.primaryGame === "multi"
                        ? "Multi-game"
                        : String(app.primaryGame || "game").toUpperCase()}
                    </span>
                  </div>
                  <p className="arc-game-desc">
                    {app.tagline ||
                      `Community frontend (:app=${app.appId}) powered by the shared POA bankroll.`}
                  </p>
                  <div className="arc-game-stats arc-game-stats--3">
                    <div>
                      <span className="arc-game-stat-label">Plays</span>
                      <span className="arc-game-stat-val">
                        {app.betsCount ?? 0}
                      </span>
                    </div>
                    <div>
                      <span className="arc-game-stat-label">Volume</span>
                      <span className="arc-game-stat-val">
                        {Number(app.volumePoa || 0).toFixed(1)} POA
                      </span>
                    </div>
                    <div>
                      <span className="arc-game-stat-label">Players</span>
                      <span className="arc-game-stat-val">
                        {app.uniquePlayersCount ?? 0}
                      </span>
                    </div>
                  </div>
                  <span className="arc-play-cta">Launch app ↗</span>
                </a>
              ))
            )}
          </div>
        </section>

        <section className="arc-builder-strip" aria-label="Build on POA Arcade">
          <div className="arc-builder-copy">
            <h2>Build your own frontend on this bankroll</h2>
            <p>
              Use the zero-dependency ESM SDK and OpenAPI 3.1 spec to launch
              custom game frontends, fund the shared bankroll, and earn 0.15%
              builder fee-share via <code>:app=&lt;your-app&gt;</code>.
            </p>
          </div>
          <div className="arc-builder-links">
            <Link className="arc-btn-primary" to="/builders">
              Builders Portal
            </Link>
            <a
              className="arc-nav-link"
              href="/api/openapi.json"
              target="_blank"
              rel="noopener noreferrer"
            >
              OpenAPI 3.1
            </a>
            <a
              className="arc-nav-link"
              href="/sdk/poa-arcade-client.js"
              target="_blank"
              rel="noopener noreferrer"
            >
              Client SDK
            </a>
            <a
              className="arc-nav-link"
              href="/mcp"
              target="_blank"
              rel="noopener noreferrer"
            >
              MCP (/mcp)
            </a>
          </div>
        </section>
      </main>

      <footer className="arc-footer">
        <span>
          Governance token utility only · Shared POA bankroll · Provably fair
        </span>
        <span>
          <Link to="/">POA Dice</Link> · <Link to="/banker">Banker</Link> ·{" "}
          <Link to="/builders">Builders</Link> · <Link to="/terms">Terms</Link>{" "}
          ·{" "}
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
