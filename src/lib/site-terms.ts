export const TERMS_VERSION = "2026-10-25";
export const TERMS_EFFECTIVE = "October 25, 2026";
export const TERMS_STORAGE_KEY = "poa-dice-terms-acceptance";

export const TERMS_ASSENT =
  "I have read the Terms of Use. I understand this site is a governance-token utility only, that no monetary value is exchanged here, and that I give a complete release of liability.";

export type TermsAcceptance = {
  version: string;
  accepted: true;
  acceptedAt: string;
};

export function readTermsAcceptance(): TermsAcceptance | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(TERMS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TermsAcceptance>;
    if (parsed.version !== TERMS_VERSION || parsed.accepted !== true) return null;
    return {
      version: TERMS_VERSION,
      accepted: true,
      acceptedAt: typeof parsed.acceptedAt === "string" ? parsed.acceptedAt : "",
    };
  } catch {
    return null;
  }
}

export function writeTermsAcceptance(): TermsAcceptance {
  const record: TermsAcceptance = {
    version: TERMS_VERSION,
    accepted: true,
    acceptedAt: new Date().toISOString(),
  };
  window.localStorage.setItem(TERMS_STORAGE_KEY, JSON.stringify(record));
  return record;
}
