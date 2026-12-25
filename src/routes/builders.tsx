import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { TermsGate } from "@/components/terms-gate";
import {
  PoaArcadeClient,
  buildAppClaimPrompt,
  buildAppRegisterPrompt,
  buildBankFundPrompt,
  type BuilderAppRecord,
  type GameDescriptor,
  type TreasurySummary,
} from "../../packages/poa-arcade-client";

const BUILDERS_URL = "https://poadice.grok.me/builders";
const BUILDERS_TITLE = "Builders Portal — POA Arcade Shared Bankroll & SDK";
const BUILDERS_DESC =
  "Build custom game frontends on the shared POA Arcade bankroll, auto-list on /games, and earn 0.15% builder fee-share.";

export const Route = createFileRoute("/builders")({
  head: () => ({
    meta: [
      { title: BUILDERS_TITLE },
      { name: "description", content: BUILDERS_DESC },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "POA Dice" },
      { property: "og:url", content: BUILDERS_URL },
      { property: "og:title", content: BUILDERS_TITLE },
      { property: "og:description", content: BUILDERS_DESC },
    ],
    links: [{ rel: "canonical", href: BUILDERS_URL }],
  }),
  component: BuildersPortalPage,
});

function BuildersPortalPage() {
  const [games, setGames] = useState<GameDescriptor[]>([]);
  const [apps, setApps] = useState<BuilderAppRecord[]>([]);
  const [treasury, setTreasury] = useState<TreasurySummary | null>(null);
  const [bankAddress, setBankAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<string>("poa-mainnet-1");
  const [statusLabel, setStatusLabel] = useState<string>("Loading…");
  const [offline, setOffline] = useState<boolean>(false);

  const [appId, setAppId] = useState<string>("my-poa-app");
  const [name, setName] = useState<string>("My POA Game");
  const [payoutAddress, setPayoutAddress] = useState<string>("");
  const [appOrigin, setAppOrigin] = useState<string>(
    "https://my-game.example.com",
  );
  const [primaryGame, setPrimaryGame] = useState<
    "multi" | "dice" | "coinflip" | "limbo"
  >("multi");
  const [tagline, setTagline] = useState<string>(
    "Fast provably fair POA frontend.",
  );
  const [webhookUrl, setWebhookUrl] = useState<string>("");
  const [listed, setListed] = useState<boolean>(true);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [claimNote, setClaimNote] = useState<string>("");

  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "https://poadice.grok.me";

  useEffect(() => {
    let cancelled = false;
    const client = new PoaArcadeClient({ baseUrl: origin });
    Promise.all([client.getGames(), client.getApps()])
      .then(([gData, aData]) => {
        if (cancelled) return;
        setGames(gData.games || []);
        setApps(aData.apps || []);
        setTreasury(gData.treasury || null);
        setBankAddress(gData.bankAddress || null);
        setChainId(gData.chainId || "poa-mainnet-1");
        const live = (gData.games || []).filter((g) => g.enabled).length;
        setStatusLabel(`${live} Games Live`);
        setOffline(false);
      })
      .catch(() => {
        if (cancelled) return;
        setStatusLabel("Offline");
        setOffline(true);
      });
    return () => {
      cancelled = true;
    };
  }, [origin]);

  const cleanId =
    appId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "") || "my-poa-app";

  const regPrompt = useMemo(
    () =>
      buildAppRegisterPrompt({
        origin,
        appId: cleanId,
        name,
        payoutAddress,
        appOrigin,
        tagline,
        primaryGame,
        listed,
        webhookUrl,
      }),
    [
      origin,
      cleanId,
      name,
      payoutAddress,
      appOrigin,
      tagline,
      primaryGame,
      listed,
      webhookUrl,
    ],
  );

  const sdkSnippet = useMemo(
    () =>
      [
        `import { PoaArcadeClient, formatBankMemo } from '${origin}/sdk/poa-arcade-client.js';`,
        "",
        `const client = new PoaArcadeClient({ baseUrl: '${origin}', appId: '${cleanId}' });`,
        `const q = await client.quoteGame({ gameId: '${primaryGame === "multi" ? "coinflip" : primaryGame}', side: 'heads', amountPoa: '1.000000', count: 1 });`,
        "// Fund the shared bankroll anytime to raise max bet limits:",
        `const lpQuote = await client.quoteBankDeposit({ amountPoa: '100.000000', lockEpochs: 100 });`,
        `const lpMemo = formatBankMemo({ action: 'LP_ADD', lockEpochs: 100 }); // -> DICE1:LP_ADD:epochs=100`,
      ].join("\n"),
    [origin, cleanId, primaryGame],
  );

  const copyText = (text: string, key: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
  };

  return (
    <div className="arc-shell">
      <header className="arc-topbar">
        <div className="arc-topbar-inner">
          <Link className="arc-brand" to="/builders">
            <span className="arc-brand-mark" aria-hidden="true">
              🛠️
            </span>
            <span>
              POA BUILDERS
              <span className="arc-brand-sub">
                Shared Treasury · Zero-Custody SDK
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
            <Link className="arc-nav-link" to="/banker">
              Banker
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
            <h1 className="arc-dir-title">Builders Portal</h1>
            <p className="arc-dir-sub">
              Launch custom game UIs backed by our single shared POA bankroll,
              auto-list on <code>/games</code>, and earn 0.15% fee-share.
            </p>
          </div>
          <div className="arc-builder-links">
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

        <section
          className="arc-treasury-bar"
          aria-label="Shared Treasury and Bankroll Funding"
        >
          <div className="arc-treasury-head">
            <h2 className="arc-treasury-title">
              🏦 Single Shared Treasury — Fund the Bankroll
            </h2>
            <p className="arc-treasury-sub">
              All games &amp; community apps share one LP vault. Stake POA (min
              10 POA) to raise max bet limits and earn house-edge yield.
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
              <span>Available</span>
              <strong>
                {treasury
                  ? `${Number(treasury.availableBankrollPoa || 0).toFixed(2)} POA`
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
              <span>Registered Apps</span>
              <strong>{apps.length}</strong>
            </div>
          </div>
          <div className="arc-treasury-actions">
            <Link className="arc-btn-primary" to="/banker">
              Fund Bankroll &rarr;
            </Link>
            <button
              type="button"
              className="arc-btn-sm"
              onClick={() =>
                copyText(
                  buildBankFundPrompt({
                    origin,
                    bankAddress,
                    chainId,
                    amountPoa: "100.000000",
                    lockEpochs: 100,
                  }),
                  "fund",
                )
              }
            >
              {copiedKey === "fund" ? "✓ Copied" : "📋 Copy Fund Prompt"}
            </button>
          </div>
        </section>

        <section className="arc-builders-grid">
          <article className="arc-panel">
            <h2>Register &amp; Auto-List Your App</h2>
            <p className="arc-panel-sub">
              Fill in your app details to generate a zero-key Ed25519
              registration prompt for your agent. Public <code>https://</code>{" "}
              apps appear automatically under Community Apps on{" "}
              <code>/games</code>.
            </p>

            <div className="arc-form-row">
              <div className="arc-field">
                <label className="arc-field-label" htmlFor="rbAppId">
                  <span>
                    App ID (<code>:app=</code>)
                  </span>
                </label>
                <input
                  id="rbAppId"
                  className="arc-input"
                  type="text"
                  maxLength={32}
                  value={appId}
                  onChange={(e) => setAppId(e.target.value)}
                />
              </div>
              <div className="arc-field">
                <label className="arc-field-label" htmlFor="rbName">
                  <span>Display Name</span>
                </label>
                <input
                  id="rbName"
                  className="arc-input"
                  type="text"
                  maxLength={60}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            </div>

            <div className="arc-field">
              <label className="arc-field-label" htmlFor="rbPayout">
                <span>
                  Payout Address (<code>poa1…</code>)
                </span>
              </label>
              <input
                id="rbPayout"
                className="arc-input"
                type="text"
                placeholder="poa1… (receives 0.15% builder fees & signs registration)"
                value={payoutAddress}
                onChange={(e) => setPayoutAddress(e.target.value)}
              />
            </div>

            <div className="arc-form-row">
              <div className="arc-field">
                <label className="arc-field-label" htmlFor="rbOrigin">
                  <span>
                    Live URL (<code>https://</code>)
                  </span>
                </label>
                <input
                  id="rbOrigin"
                  className="arc-input"
                  type="url"
                  maxLength={160}
                  value={appOrigin}
                  onChange={(e) => setAppOrigin(e.target.value)}
                />
              </div>
              <div className="arc-field">
                <label className="arc-field-label" htmlFor="rbPrimary">
                  <span>Primary Game</span>
                </label>
                <select
                  id="rbPrimary"
                  className="arc-input"
                  value={primaryGame}
                  onChange={(e) =>
                    setPrimaryGame(
                      e.target.value as "multi" | "dice" | "coinflip" | "limbo",
                    )
                  }
                >
                  <option value="multi">Multi-game</option>
                  <option value="dice">POA Dice</option>
                  <option value="coinflip">POA Coinflip</option>
                  <option value="limbo">POA Limbo</option>
                </select>
              </div>
            </div>

            <div className="arc-form-row">
              <div className="arc-field">
                <label className="arc-field-label" htmlFor="rbTagline">
                  Short Tagline
                </label>
                <input
                  id="rbTagline"
                  className="arc-input"
                  type="text"
                  maxLength={120}
                  value={tagline}
                  onChange={(e) => setTagline(e.target.value)}
                />
              </div>
              <div className="arc-field">
                <label className="arc-field-label" htmlFor="rbWebhook">
                  Optional Webhook URL
                </label>
                <input
                  id="rbWebhook"
                  className="arc-input"
                  type="url"
                  maxLength={300}
                  placeholder="https://api.example.com/poa-webhook"
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                />
              </div>
            </div>

            <label className="arc-check-row">
              <input
                type="checkbox"
                checked={listed}
                onChange={(e) => setListed(e.target.checked)}
              />
              <span>
                Auto-list under Community Apps on <code>/games</code> (requires
                public <code>https://</code> URL)
              </span>
            </label>

            <div className="arc-field">
              <div className="arc-field-label">
                <span>Zero-key Agent Registration Prompt</span>
                <button
                  type="button"
                  className="arc-btn-sm"
                  onClick={() => copyText(regPrompt, "reg")}
                >
                  {copiedKey === "reg" ? "✓ Copied" : "📋 Copy Prompt"}
                </button>
              </div>
              <textarea
                className="arc-prompt"
                readOnly
                value={regPrompt}
                aria-label="Agent registration prompt"
              />
            </div>

            <div className="arc-field">
              <div className="arc-field-label">
                <span>SDK Quick Start (includes Bank Funding)</span>
                <button
                  type="button"
                  className="arc-btn-sm"
                  onClick={() => copyText(sdkSnippet, "code")}
                >
                  {copiedKey === "code" ? "✓ Copied" : "📋 Copy Code"}
                </button>
              </div>
              <pre className="arc-code-block">{sdkSnippet}</pre>
            </div>
          </article>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "18px",
              minWidth: 0,
            }}
          >
            <article className="arc-panel">
              <h2>Registered Apps &amp; Accrued Fees</h2>
              <p className="arc-panel-sub">
                All community frontends earn 0.15% on external volume. Click{" "}
                <strong>Claim</strong> to copy a zero-key payout prompt (HTTP
                signed or offline <code>GAME1:APP_CLAIM</code>).
              </p>
              <div className="arc-table-wrap">
                <table className="arc-table">
                  <thead>
                    <tr>
                      <th>App</th>
                      <th>Plays / Vol</th>
                      <th>Accrued</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {apps.length === 0 ? (
                      <tr>
                        <td colSpan={4}>
                          No third-party apps registered yet. Use the form on
                          the left to register and auto-list on /games.
                        </td>
                      </tr>
                    ) : (
                      apps.map((app) => (
                        <tr key={app.appId}>
                          <td>
                            <div style={{ fontWeight: 700 }}>
                              {app.icon || "🕹️"} {app.name}
                            </div>
                            <div
                              style={{
                                fontSize: "0.7rem",
                                color: "#94a3b8",
                                marginTop: "2px",
                              }}
                            >
                              :app={app.appId} · {app.feePercent}{" "}
                              <span
                                className={`arc-tag ${app.listed ? "arc-tag--live" : "arc-tag--muted"}`}
                              >
                                {app.listed ? "Listed" : "Unlisted"}
                              </span>
                            </div>
                          </td>
                          <td>
                            {app.betsCount} ·{" "}
                            {Number(app.volumePoa || 0).toFixed(2)} POA
                          </td>
                          <td>{Number(app.accruedPoa || 0).toFixed(4)} POA</td>
                          <td>
                            <div
                              style={{
                                display: "flex",
                                gap: "6px",
                                flexWrap: "wrap",
                              }}
                            >
                              {app.launchUrl && (
                                <a
                                  className="arc-btn-sm"
                                  href={app.launchUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  Open ↗
                                </a>
                              )}
                              <button
                                type="button"
                                className="arc-btn-sm"
                                onClick={() => {
                                  copyText(
                                    buildAppClaimPrompt({
                                      origin,
                                      bankAddress,
                                      chainId,
                                      appId: app.appId,
                                      payoutAddress: app.payoutAddress,
                                      accruedPoa: app.accruedPoa,
                                    }),
                                    `claim-${app.appId}`,
                                  );
                                  setClaimNote(
                                    `Copied zero-key fee claim prompt for :app=${app.appId} (${app.accruedPoa} POA accrued).`,
                                  );
                                }}
                              >
                                {copiedKey === `claim-${app.appId}`
                                  ? "✓ Copied"
                                  : "Claim"}
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              {claimNote && (
                <p className="arc-copy-hint" style={{ textAlign: "left" }}>
                  {claimNote}
                </p>
              )}
            </article>

            <article className="arc-panel">
              <h2>Shared Treasury — Live Per-Game Usage</h2>
              <p className="arc-panel-sub">
                All games settle against the same bankroll vault with full
                per-game accounting and Kelly limits.
              </p>
              <div className="arc-table-wrap">
                <table className="arc-table">
                  <thead>
                    <tr>
                      <th>Game</th>
                      <th>Plays (W/L)</th>
                      <th>Volume</th>
                      <th>Players</th>
                    </tr>
                  </thead>
                  <tbody>
                    {games.map((g) => (
                      <tr key={g.id}>
                        <td>
                          <Link
                            to={g.route || "/"}
                            style={{
                              color: "#7dd3fc",
                              fontWeight: 700,
                              textDecoration: "none",
                            }}
                          >
                            {g.icon || "🎮"} {g.name}
                          </Link>
                        </td>
                        <td>
                          {g.stats?.bets ?? 0} ({g.stats?.wins ?? 0}W /{" "}
                          {g.stats?.losses ?? 0}L)
                        </td>
                        <td>{Number(g.stats?.volumePoa || 0).toFixed(2)} POA</td>
                        <td>{g.stats?.uniquePlayersCount ?? 0}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </article>
          </div>
        </section>
      </main>

      <footer className="arc-footer">
        <span>
          Governance token utility only · Shared POA bankroll · Provably fair
        </span>
        <span>
          <Link to="/">POA Dice</Link> · <Link to="/games">Other games</Link> ·{" "}
          <Link to="/banker">Banker</Link> · <Link to="/terms">Terms</Link> ·{" "}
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
