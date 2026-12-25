export interface PoaArcadeClientOptions {
  baseUrl?: string;
  appId?: string | null;
  fetchImpl?: typeof fetch;
}

export interface GameStats {
  bets: number;
  wins: number;
  losses: number;
  winRatePercent: string;
  volumePoa: string;
  payoutsPoa: string;
  netHouseProfitPoa: string;
  devFeesPoa: string;
  incentiveFeesPoa: string;
  builderFeesPoa: string;
  uniquePlayersCount: number;
  lastPlayedAt: number | null;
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
  stats: GameStats;
}

export interface TreasurySummary {
  sharedTreasury: boolean;
  model: string;
  bankAddress: string | null;
  bankNavPoa: string;
  availableBankrollPoa: string;
  lockedCollateralPoa: string;
  kellyMaxProfitBps: number;
  devReserveAddress: string;
  devFeeBps: number;
  incentivePoolBps: number;
  totalBetsCount: number;
  totalVolumePoa: string;
  netHouseProfitPoa: string;
  activeGamesCount: number;
  registeredAppsCount: number;
  listedCommunityAppsCount: number;
  gamesBreakdown: Array<{ id: string; name: string; route: string; enabled: boolean; kellyMaxProfitBps: number; maxProfitPoa: string; stats: GameStats }>;
  howToFundBank: {
    summary: string;
    minDepositPoa: string;
    bankerUrl: string;
    buildersUrl: string;
    mcpTool: string;
    offlineMemo: string;
  };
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
  launchUrl: string | null;
  tagline: string;
  primaryGame: 'dice' | 'coinflip' | 'limbo' | 'multi' | string;
  icon: string;
  listed: boolean;
  adminHidden: boolean;
  webhookUrl: string;
  webhookConfigured: boolean;
  feeBps: number;
  feePercent: string;
  betsCount: number;
  winsCount: number;
  uniquePlayersCount: number;
  volumePoa: string;
  accruedPoa: string;
  totalEarnedPoa: string;
  totalSweptPoa: string;
  gamesUsed: Record<string, { bets: number; wins: number; volumePoa: string }>;
  lastBetAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RegisterAppRequest {
  appId: string;
  name?: string;
  payoutAddress: string;
  origin?: string;
  tagline?: string;
  primaryGame?: 'dice' | 'coinflip' | 'limbo' | 'multi';
  icon?: string;
  listed?: boolean;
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

export function formatBankMemo(options: {
  action?: 'LP_ADD' | 'LP_LOCK' | 'LP_WITHDRAW' | 'LP_CLAIM_YIELD' | 'APP_CLAIM';
  lockEpochs?: number;
  referrer?: string | null;
  bps?: number | null;
  shares?: string | number | null;
  forceEarly?: boolean;
  appId?: string | null;
}): string;

export function buildBankFundPrompt(options: {
  origin?: string;
  bankAddress?: string | null;
  chainId?: string;
  amountPoa?: string;
  lockEpochs?: number;
  referrer?: string;
  address?: string;
}): string;

export function buildAppRegisterPrompt(options: {
  origin?: string;
  appId?: string;
  name?: string;
  payoutAddress?: string;
  appOrigin?: string;
  tagline?: string;
  primaryGame?: 'dice' | 'coinflip' | 'limbo' | 'multi';
  icon?: string;
  listed?: boolean;
  webhookUrl?: string;
}): string;

export function buildAppClaimPrompt(options: {
  origin?: string;
  bankAddress?: string | null;
  chainId?: string;
  appId?: string;
  payoutAddress?: string;
  accruedPoa?: string | null;
}): string;

export function verifyProofOffline(options: VerifyProofOptions): Promise<ProofResult>;

export class PoaArcadeClient {
  baseUrl: string;
  appId: string | null;
  constructor(options?: PoaArcadeClientOptions);
  getHealth(): Promise<Record<string, unknown>>;
  getState(address?: string): Promise<Record<string, unknown>>;
  getGames(): Promise<{
    ok: boolean;
    bankAddress: string | null;
    chainId: string;
    availableBankrollPoa: string;
    treasury?: TreasurySummary;
    games: GameDescriptor[];
    communityApps?: BuilderAppRecord[];
  }>;
  getAudit(): Promise<Record<string, unknown>>;
  getOpenApi(): Promise<Record<string, unknown>>;
  quoteBankDeposit(options?: { amountPoa?: string; lockEpochs?: number; address?: string }): Promise<Record<string, unknown>>;
  quoteBankWithdraw(options: {
    address: string;
    mode?: 'ALL' | 'BPS' | 'SHARES' | 'YIELD';
    bps?: number | null;
    shares?: string | number | null;
    forceEarly?: boolean;
    claimYieldOnly?: boolean;
  }): Promise<Record<string, unknown>>;
  getChat(limit?: number): Promise<{ messages: Array<Record<string, unknown>> }>;
  postSignedChat(payload: {
    text: string;
    address: string;
    signature: string;
    senderName?: string;
    timestamp?: number | null;
    nonce?: string | null;
  }): Promise<Record<string, unknown>>;
  getWalletBalance(address: string): Promise<Record<string, unknown>>;
  quoteGame(req: GameQuoteRequest): Promise<GameQuote>;
  submitSignedTx(signedTx: Record<string, unknown>): Promise<Record<string, unknown>>;
  submitBatch(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  getTxStatus(txid: string): Promise<Record<string, unknown>>;
  waitForTx(txid: string, options?: { timeoutMs?: number; pollMs?: number }): Promise<Record<string, unknown>>;
  verifyOutcome(payload: VerifyProofOptions): Promise<ProofResult>;
  getApps(): Promise<{
    ok: boolean;
    defaultBuilderFeeBps: number;
    maxBuilderFeeBps: number;
    accruedBuilderReservePoa: string;
    communityAppsCount?: number;
    treasury?: Record<string, unknown>;
    apps: BuilderAppRecord[];
    communityApps?: BuilderAppRecord[];
  }>;
  getApp(appId: string): Promise<{ ok: boolean; app: BuilderAppRecord }>;
  registerApp(payload: RegisterAppRequest): Promise<{ ok: boolean; app: BuilderAppRecord }>;
  claimAppFees(appId: string, payload: { timestamp: number; nonce: string; signature: string }): Promise<Record<string, unknown>>;
  setAppModeration(
    appId: string,
    payload: { listed?: boolean; feeBps?: number },
    adminToken: string
  ): Promise<{ ok: boolean; app: BuilderAppRecord }>;
  resolveDomains(queries: string | string[]): Promise<Record<string, unknown>>;
  subscribeEvents(options: {
    onEvent: (event: { type: string; ts: number; payload: unknown }) => void;
    onError?: (err: unknown) => void;
    pollMs?: number;
  }): () => void;
}

export default PoaArcadeClient;
