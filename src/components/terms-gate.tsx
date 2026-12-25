import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { TermsDocument } from "@/components/terms-document";
import {
  TERMS_ASSENT,
  readTermsAcceptance,
  writeTermsAcceptance,
} from "@/lib/site-terms";

type Phase = "required" | "declined" | "accepted";

export function TermsGate() {
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>("required");
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (readTermsAcceptance()) setPhase("accepted");
  }, []);

  const blocked = phase !== "accepted";

  useEffect(() => {
    const root = document.getElementById("poa-dice-root");
    if (blocked) {
      root?.setAttribute("inert", "");
      document.body.style.overflow = "hidden";
    } else {
      root?.removeAttribute("inert");
      document.body.style.overflow = "";
    }
    return () => {
      root?.removeAttribute("inert");
      document.body.style.overflow = "";
    };
  }, [blocked]);

  if (!blocked) return null;

  function agree() {
    if (!checked) return;
    writeTermsAcceptance();
    setPhase("accepted");
    try {
      window.dispatchEvent(new CustomEvent("poa-dice:terms-accepted"));
    } catch {
      // ignore if CustomEvent unavailable
    }
  }

  return (
    <div className="terms-gate" role="presentation">
      <div
        className="terms-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="terms-gate-title"
      >
        {phase === "declined" ? (
          <div className="terms-lock">
            <p className="terms-kicker">Utility unavailable</p>
            <h2 id="terms-gate-title">Acceptance is required</h2>
            <p>
              This is a governance-token utility only. No monetary value is
              exchanged here. The utility stays closed unless you accept the
              Terms of Use and the complete release of liability.
            </p>
            <div className="terms-actions">
              <button
                type="button"
                className="terms-btn-agree"
                onClick={() => setPhase("required")}
              >
                Review the terms
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="terms-dialog-bar">
              <h2 id="terms-gate-title">Read and accept before use</h2>
              <button
                type="button"
                className="terms-text-btn"
                onClick={() => void navigate({ to: "/terms" })}
              >
                Open full page
              </button>
            </div>
            <div className="terms-scroll">
              <TermsDocument
                onJumpToRelease={() => {
                  document.getElementById("complete-release")?.scrollIntoView({
                    block: "start",
                  });
                }}
              />
            </div>
            <div className="terms-dialog-foot">
              <label className="terms-check">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => setChecked(event.target.checked)}
                />
                <span>{TERMS_ASSENT}</span>
              </label>
              <div className="terms-actions">
                <button
                  type="button"
                  className="terms-btn-decline"
                  onClick={() => {
                    setChecked(false);
                    setPhase("declined");
                  }}
                >
                  I do not agree
                </button>
                <button
                  type="button"
                  className="terms-btn-agree"
                  disabled={!checked}
                  onClick={agree}
                >
                  I agree and release all claims
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
