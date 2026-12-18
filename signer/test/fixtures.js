/**
 * Node-side test fixtures, evaluated once when vitest loads its config. Generates a FRESH throwaway
 * Ed25519 test key and HMAC secrets for every run; nothing is written to disk. The real bank key is
 * never used by tests: TEST_MODE=1 lets the signer accept the throwaway test bank address instead of
 * the pinned live bank (production config never sets TEST_MODE).
 */
import crypto from 'node:crypto';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(buf) {
  let n = 0n;
  for (const b of buf) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of buf) {
    if (b === 0) s = '1' + s;
    else break;
  }
  return s || '1';
}

function testKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(16);
  return { address: 'poa1' + b58(pub), privkey: b58(priv) };
}

const bank = testKey();
const other = testKey();

export const testBindings = {
  TEST_MODE: '1',
  BANK_ADDRESS: bank.address,
  BANK_PRIVKEY: bank.privkey,
  // A valid key for a different address, used to prove the signer refuses a key/pin mismatch.
  TEST_OTHER_PRIVKEY: other.privkey,
  SITE_HMAC_SECRET: crypto.randomBytes(32).toString('hex'),
  SITE_HMAC_SECRET_NEXT: crypto.randomBytes(32).toString('hex'),
  ADMIN_HMAC_SECRET: crypto.randomBytes(32).toString('hex'),
  MINEPOA_URL: 'https://minepoa.test',
  POASCAN_URL: 'https://poascan.test'
};
