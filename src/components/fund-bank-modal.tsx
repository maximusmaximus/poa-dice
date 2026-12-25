import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  PoaArcadeClient,
  buildBankFundPrompt,
  formatBankMemo,
} from "../../packages/poa-arcade-client";

const AMT_PRESETS = ["10", "50", "100", "500"];
const LOCK_PRESETS: Array<{ epochs: number; label: string }> = [
  { epochs: 0, label: "0 (1.00x)" },
  { epochs: 10, label: "10 (1.10x)" },
  { epochs: 100, label: "100 (1.60x)" },
  { epochs: 250, label: "250 (2.15x)" },
  { epochs: 1000, label: "1,000 (4.00x)" },
];

export interface FundBankModalProps {
  open: boolean;
  onClose: () => void;
  origin: string;
  bankAddress: string | null;
  chainId: string;
  playerAddress?: string;
}

export function FundBankModal({
  open,
  onClose,
  origin,
  bankAddress,
  chainId,
  playerAddress = "",
}: FundBankModalProps) {
  const [amount, setAmount] = useState<string>("100");
  const [lockEpochs, setLockEpochs] = useState<number>(100);
  const [referrer, setReferrer] = useState<string>("");
  const [quote, setQuote] = useState<Record<string, any> | null>(null);
  const [copied, setCopied] = useState<boolean>(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const amtNum = Math.max(10, Number(amount) || 10);
    const timer = setTimeout(() => {
      const client = new PoaArcadeClient({ baseUrl: origin });
      client
        .quoteBankDeposit({
          amountPoa: amtNum.toFixed(6),
          lockEpochs,
          address: playerAddress.startsWith("poa1") ? playerAddress : "",
        })
        .then((q) => {
          if (!cancelled) setQuote(q);
        })
        .catch(() => {
          if (!cancelled) setQuote(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, origin, amount, lockEpochs, playerAddress]);

  const amtFixed = Math.max(10, Number(amount) || 10).toFixed(6);
  const memo = useMemo(
    () =>
      formatBankMemo({
        action: "LP_ADD",
        lockEpochs,
        referrer: referrer.trim() || null,
      }),
    [lockEpochs, referrer],
  );
  const promptText = useMemo(
    () =>
      buildBankFundPrompt({
        origin,
        bankAddress,
        chainId,
        amountPoa: amtFixed,
        lockEpochs,
        referrer: referrer.trim(),
        address: playerAddress,
      }),
    [origin, bankAddress, chainId, amtFixed, lockEpochs, referrer, playerAddress],
  );

  if (!open) return null;

  const poolShare = quote?.shareOfLpPoolPercent
    ? `${Number(quote.shareOfLpPoolPercent).toFixed(2)}%`
    : "—";
  const multLabel =
    quote?.projectedConvictionMultiplier ||
    quote?.initialConvictionMultiplier ||
    "—";
  const vipLabel = quote?.unlockedVipTier?.houseEdgePercent
    ? `${quote.unlockedVipTier.houseEdgePercent}%`
    : "1.00%";

  return (
    <div
      className="arc-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fundModalTitle"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="arc-modal-card">
        <div className="arc-modal-head">
          <h2 id="fundModalTitle">🏦 Fund the Shared Bankroll</h2>
          <button
            type="button"
            className="arc-modal-close"
            aria-label="Close fund bankroll dialog"
            onClick={onClose}
          >
            &times;
          </button>
        </div>
        <p className="arc-panel-sub">
          Every game shares ONE POA LP bankroll. Staking raises max bets across
          Dice, Coinflip &amp; Limbo and earns house-edge yield + staking
          incentives (min 10 POA).
        </p>

        <div className="arc-metrics">
          <div className="arc-metric">
            <span className="arc-metric-label">Pool Share</span>
            <span className="arc-metric-val">{poolShare}</span>
          </div>
          <div className="arc-metric">
            <span className="arc-metric-label">Conviction</span>
            <span className="arc-metric-val">{multLabel}</span>
          </div>
          <div className="arc-metric">
            <span className="arc-metric-label">VIP Edge</span>
            <span className="arc-metric-val">{vipLabel}</span>
          </div>
        </div>

        <div className="arc-field">
          <label className="arc-field-label" htmlFor="fmAmt">
            <span>Stake Amount (POA · min 10)</span>
            <span>{quote?.valid === false ? quote.error : "ERC-4626 LP"}</span>
          </label>
          <input
            id="fmAmt"
            className="arc-input"
            type="number"
            min="10"
            step="10"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <div className="arc-chips">
            {AMT_PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={`arc-chip${Number(amount) === Number(p) ? " is-active" : ""}`}
                onClick={() => setAmount(p)}
              >
                {p} POA
              </button>
            ))}
          </div>
        </div>

        <div className="arc-field">
          <span className="arc-field-label">
            <span>Conviction Lock (1h epochs)</span>
          </span>
          <div className="arc-chips">
            {LOCK_PRESETS.map((p) => (
              <button
                key={p.epochs}
                type="button"
                className={`arc-chip${lockEpochs === p.epochs ? " is-active" : ""}`}
                onClick={() => setLockEpochs(p.epochs)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="arc-field">
          <label className="arc-field-label" htmlFor="fmRef">
            <span>Referrer Address (optional · +10–15% boost)</span>
          </label>
          <input
            id="fmRef"
            className="arc-input"
            type="text"
            placeholder="poa1… (optional)"
            value={referrer}
            onChange={(e) => setReferrer(e.target.value)}
          />
        </div>

        <div className="arc-field">
          <div className="arc-field-label">
            <span>Zero-Key Agent Stake Prompt</span>
            <span>Memo: {memo}</span>
          </div>
          <textarea
            className="arc-prompt"
            readOnly
            value={promptText}
            aria-label="Bankroll funding agent prompt"
          />
          <button
            type="button"
            className="arc-copy-btn"
            onClick={() => {
              navigator.clipboard?.writeText(promptText).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }}
          >
            <span>{copied ? "✓ Stake Prompt Copied!" : "Copy Stake Prompt"}</span>
          </button>
        </div>

        <div className="arc-modal-footer">
          <span>Zero browser private keys · signs via MCP bank_stake</span>
          <Link to="/banker" onClick={onClose}>
            Full /banker dashboard &rarr;
          </Link>
        </div>
      </div>
    </div>
  );
}
