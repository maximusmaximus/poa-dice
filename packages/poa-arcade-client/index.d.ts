export interface PoaArcadeClientOptions {
  baseUrl?: string;
  appId?: string | null;
  fetchImpl?: typeof fetch;
}

export interface GameDescriptor {
  id: 'dice' | 'coinflip' | 'limbo' | string;
  name: string;
  shortName: string;
  route: string;
  icon: string;
  tagline: string;
  previewLabel: string;
  previewMeta: string;
  enabled: boolean;
  baseEdgePercent: string;
  kellyMaxProfitBps: number;
  maxProfitPoa: string;
  minWagerPoa: string;
  memoPrefix: string;
  memoExample: string;
  paramSchema: Record<string, unknown>;
  stats: { bets: number; wins: number; volumePoa: string };
}

export interface TransferTemplate {
  ok: boolean;
  tool: string;
  chainId: string;
  from: string;
  kind: 'transfer' | 'signature';
  signedField: 'signed_tx' | 'signed_txs' | 'signature';
  to?: string;
  amount?: string;
  memo?: string;
  count?: number;
  totalPoa?: string;
  transfers: Array<{ to: string; amount: string; memo: string; count: number }>;
  note?: string | null;
}

export interface GameQuoteRequest {
  gameId: 'dice' | 'coinflip' | 'limbo' | string;
  amountPoa: string;
  count?: 1 | 5 | 100 | 1000 | null;
  address?: string;
  side?: 'heads' | 'tails' | null;
  targetMultiplierBps?: number | null;
  direction?: 'under' | 'over' | null;
  targetBps?: number | null;
  clientSeed?: string | null;
  appId?: string | null;
}

export interface GameQuote {
  valid: boolean;
  code?: string;
  reason?: string | null;
  error?: string | null;
  gameId: string;
  gameName?: string;
  count: number;
  winChancePercent?: string;
  multiplierDisplay?: string;
  houseEdgePercent?: string;
  wagerPoa?: string;
  payoutOnWinPoa?: string;
  profitOnWinPoa?: string;
  totalWagerPoa?: string;
  maxAllowedWagerPoa?: string;
  maxWagerForCountPoa?: string;
  builderAppId?: string | null;
  builderFeePoa?: string;
  transferTemplate?: TransferTemplate;
  single?: GameQuote;
  counts?: GameQuote[];
}

export interface BuilderAppRecord {
  appId: string;
  name: string;
  payoutAddress: string;
  origin: string;
  webhookUrl: string;
  webhookConfigured: boolean;
  feeBps: number;
  feePercent: string;
  betsCount: number;
  volumePoa: string;
  accruedPoa: string;
  totalEarnedPoa: string;
  totalSweptPoa: string;
  createdAt: number;
  updatedAt: number;
}

export interface RegisterAppRequest {
  appId: string;
  name?: string;
  payoutAddress: string;
  origin?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  feeBps?: number;
  timestamp: number;
  nonce: string;
  signature: string;
}

export interface VerifyProofOptions {
  gameId: 'dice' | 'coinflip' | 'limbo' | string;
  serverSeed: string;
  serverSeedHash?: string | null;
  clientSeed?: string;
  nonce?: number;
  betTxid?: string;
  side?: 'heads' | 'tails';
  targetMultiplierBps?: number;
  direction?: 'under' | 'over';
  targetBps?: number;
  houseEdgeBps?: number;
}

export interface ProofResult {
  valid: boolean;
  seedHashMatches: boolean;
  serverSeedHash: string;
  gameId: string;
  won: boolean;
  outcomeDisplay: string;
  message: string;
  hmacHex: string;
  [key: string]: unknown;
}

export function formatMultiplierBps(bps: number | bigint): string;

export function formatGameMemo(options: {
  gameId?: string;
  side?: 'heads' | 'tails';
  targetMultiplierBps?: number;
  direction?: 'under' | 'over';
  targetBps?: number;
  clientSeed?: string;
  appId?: string | null;
}): string;

export function buildAgentPrompt(options: {
  origin?: string;
  bankAddress?: string | null;
  chainId?: string;
  gameId?: string;
  amountPoa?: string;
  count?: 1 | 5 | 100 | 1000;
  side?: 'heads' | 'tails';
  targetMultiplierBps?: number;
  direction?: 'under' | 'over';
  targetBps?: number;
  address?: string;
  clientSeed?: string;
  appId?: string | null;
  quote?: GameQuote | null;
  serviceOffline?: boolean;
}): string;

export function verifyProofOffline(options: VerifyProofOptions): Promise<ProofResult>;

export class PoaArcadeClient {
  baseUrl: string;
  appId: string | null;
  constructor(options?: PoaArcadeClientOptions);
  getHealth(): Promise<Record<string, unknown>>;
  getState(address?: string): Promise<Record<string, unknown>>;
  getGames(): Promise<{ ok: boolean; bankAddress: string | null; chainId: string; availableBankrollPoa: string; games: GameDescriptor[] }>;
  getOpenApi(): Promise<Record<string, unknown>>;
  quoteGame(req: GameQuoteRequest): Promise<GameQuote>;
  submitSignedTx(signedTx: Record<string, unknown>): Promise<Record<string, unknown>>;
  getTxStatus(txid: string): Promise<Record<string, unknown>>;
  waitForTx(txid: string, options?: { timeoutMs?: number; pollMs?: number }): Promise<Record<string, unknown>>;
  verifyOutcome(payload: VerifyProofOptions): Promise<ProofResult>;
  getApps(): Promise<{ ok: boolean; defaultBuilderFeeBps: number; maxBuilderFeeBps: number; accruedBuilderReservePoa: string; apps: BuilderAppRecord[] }>;
  getApp(appId: string): Promise<{ ok: boolean; app: BuilderAppRecord }>;
  registerApp(payload: RegisterAppRequest): Promise<{ ok: boolean; app: BuilderAppRecord }>;
  resolveDomains(queries: string | string[]): Promise<Record<string, unknown>>;
  subscribeEvents(options: {
    onEvent: (event: { type: string; ts: number; payload: unknown }) => void;
    onError?: (err: unknown) => void;
    pollMs?: number;
  }): () => void;
}

export default PoaArcadeClient;
