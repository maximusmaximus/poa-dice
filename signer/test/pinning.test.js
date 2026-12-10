import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { SignerLedger, expectedBankAddress } from '../src/ledger.js';
import { LIVE_BANK_ADDRESS } from '../src/policy.js';

// Calls the object's key loader directly with a crafted env (no network, no storage writes).
async function loaderWith(extraEnv) {
  const fake = Object.create(SignerLedger.prototype);
  fake.env = { ...env, ...extraEnv };
  fake._signer = null;
  return fake._getSigner();
}

describe('key pinning', () => {
  it('without TEST_MODE the signer only accepts the live bank address', async () => {
    expect(expectedBankAddress({})).toBe(LIVE_BANK_ADDRESS);
    // A test key is not the live bank key: refused.
    const r = await loaderWith({ TEST_MODE: undefined, BANK_ADDRESS: undefined });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('MISCONFIGURED');
  });

  it('refuses a key that does not match the pinned address', async () => {
    const r = await loaderWith({ BANK_PRIVKEY: env.TEST_OTHER_PRIVKEY });
    expect(r.code).toBe('MISCONFIGURED');
  });

  it('refuses when the key is missing or malformed', async () => {
    expect((await loaderWith({ BANK_PRIVKEY: undefined })).reason).toMatch(/MISSING/);
    expect((await loaderWith({ BANK_PRIVKEY: 'not-base58-0OIl' })).code).toBe('MISCONFIGURED');
  });

  it('accepts the matching test key in TEST_MODE', async () => {
    const r = await loaderWith({});
    expect(r.address).toBe(env.BANK_ADDRESS);
  });
});
