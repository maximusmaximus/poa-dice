import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { TermsDocument } from "@/components/terms-document";
import {
  TERMS_ASSENT,
  TERMS_EFFECTIVE,
  readTermsAcceptance,
  writeTermsAcceptance,
  type TermsAcceptance,
} from "@/lib/site-terms";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms & Complete Release of Liability · POA Dice" },
      {
        name: "description",
        content:
          "POA Dice is a governance-token utility only. No monetary value is exchanged. Complete release of liability.",
      },
    ],
  }),
  component: TermsPage,
});

function TermsPage() {
  const navigate = useNavigate();
  const [checked, setChecked] = useState(false);
  const [acceptance, setAcceptance] = useState<TermsAcceptance | null>(null);

  useEffect(() => {
    document.title = "Terms & Complete Release of Liability · POA Dice";
    setAcceptance(readTermsAcceptance());
  }, []);

  function agree() {
    if (!checked) return;
    const record = writeTermsAcceptance();
    setAcceptance(record);
    void navigate({ to: "/" });
  }

  return (
    <div className="terms-page">
      <header className="terms-page-bar">
        <div>
          <p className="terms-kicker">POA Dice</p>
          <strong>Terms & complete release</strong>
        </div>
        <Link to="/" className="terms-text-btn">
          Back to the utility
        </Link>
      </header>

      <TermsDocument />

      <footer className="terms-page-foot">
        {acceptance ? (
          <div className="terms-accepted-note">
            <p>
              You accepted version {acceptance.version} (effective {TERMS_EFFECTIVE}
              ).
              {acceptance.acceptedAt
                ? ` Recorded ${new Date(acceptance.acceptedAt).toLocaleString()}.`
                : ""}
            </p>
            <Link to="/" className="terms-btn-agree terms-btn-link">
              Return to the utility
            </Link>
          </div>
        ) : (
          <>
            <label className="terms-check">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => setChecked(event.target.checked)}
              />
              <span>{TERMS_ASSENT}</span>
            </label>
            <div className="terms-actions">
              <Link to="/" className="terms-btn-decline terms-btn-link">
                Back without agreeing
              </Link>
              <button
                type="button"
                className="terms-btn-agree"
                disabled={!checked}
                onClick={agree}
              >
                I agree and release all claims
              </button>
            </div>
          </>
        )}
      </footer>
    </div>
  );
}
