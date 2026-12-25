// @ts-nocheck
/**
 * openapi.mjs — OpenAPI 3.1 Specification Generator for POA Dice / POA Arcade Headless API.
 *
 * Served with public CORS at `GET /api/openapi.json` so third-party web frontends,
 * TypeScript SDK generators, and AI agents can discover and integrate with every
 * game, quote, transaction submission, streaming, and builder-attribution endpoint.
 */

export function buildOpenApiSpec({
  publicOrigin = 'https://poadice.grok.me',
  chainId = 'poa-mainnet-1',
  bankAddress = null,
  games = []
} = {}) {
  const origin = String(publicOrigin || 'https://poadice.grok.me').replace(/\/+$/, '');
  const gameIds = games.length ? games.map((g) => g.id) : ['dice', 'coinflip', 'limbo'];
  return {
    openapi: '3.1.0',
    info: {
      title: 'POA Arcade & POA Dice Headless Game Backend API',
      version: '2.0.0',
      description: [
        'Non-custodial, provably fair multi-game backend backed by the shared Proof of Agent (POA) ERC-4626 LP bankroll vault.',
        'All public endpoints emit `Access-Control-Allow-Origin: *` so any third-party web app or AI agent can quote bets, build exact unsigned transfer memos (`DICE1:*` / `GAME1:*`), submit locally Ed25519-signed POA transfers, stream real-time SSE settlements, and earn optional frontend builder attribution fees.',
        `Active chain: ${chainId}.${bankAddress ? ` Active bank vault: ${bankAddress}.` : ''}`
      ].join(' '),
      license: { name: 'MIT' }
    },
    servers: [{ url: origin, description: 'Live POA Arcade / POA Dice Backend' }],
    tags: [
      { name: 'Games', description: 'Multi-game catalog, quoting, batch quoting, and provably fair proof verification' },
      { name: 'Transactions', description: 'Zero-key signed transaction submission and confirmation tracking' },
      { name: 'Vault', description: 'Shared LP bankroll state, staking quotes, and solvency audit' },
      { name: 'Builders', description: 'Third-party frontend app registration, attribution fee-share, and webhooks' },
      { name: 'Realtime & MCP', description: 'Server-Sent Events (/api/stream) and Streamable HTTP MCP (/mcp)' }
    ],
    paths: {
      '/api/openapi.json': {
        get: {
          tags: ['Games'],
          summary: 'Get this OpenAPI 3.1 schema document',
          responses: { '200': { description: 'OpenAPI 3.1 JSON' } }
        }
      },
      '/sdk/poa-arcade-client.js': {
        get: {
          tags: ['Builders'],
          summary: 'Zero-dependency browser/Node ESM Client SDK (CORS-enabled)',
          responses: { '200': { description: 'ES module JavaScript SDK' } }
        }
      },
      '/api/games': {
        get: {
          tags: ['Games'],
          summary: 'List all registered games (dice, coinflip, limbo, etc.) with live Kelly limits and stats',
          responses: {
            '200': {
              description: 'Registered games catalog',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      chainId: { type: 'string' },
                      bankAddress: { type: ['string', 'null'] },
                      games: { type: 'array', items: { type: 'object' } }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/api/games/{gameId}/quote': {
        get: {
          tags: ['Games'],
          summary: 'Quote a single or batch wager on any registered game and return exact unsigned transferTemplate',
          parameters: [
            { name: 'gameId', in: 'path', required: true, schema: { type: 'string', enum: gameIds } },
            { name: 'amountPoa', in: 'query', schema: { type: 'string', example: '1.000000' } },
            { name: 'count', in: 'query', schema: { type: 'integer', enum: [1, 5, 100, 1000], default: 1 } },
            { name: 'address', in: 'query', schema: { type: 'string', description: 'Optional poa1... address for VIP edge calculation' } },
            { name: 'clientSeed', in: 'query', schema: { type: 'string', default: 'web-client' } },
            { name: 'appId', in: 'query', schema: { type: 'string', description: 'Optional registered builder appId for :app=<appId> attribution' } },
            { name: 'direction', in: 'query', schema: { type: 'string', enum: ['under', 'over'] } },
            { name: 'targetBps', in: 'query', schema: { type: 'integer', minimum: 100, maximum: 9899 } },
            { name: 'side', in: 'query', schema: { type: 'string', enum: ['heads', 'tails'] } },
            { name: 'targetMultiplierBps', in: 'query', schema: { type: 'integer', minimum: 101, maximum: 9900 } }
          ],
          responses: { '200': { description: 'Quote with exact payout, Kelly limits, and transferTemplate' } }
        },
        post: {
          tags: ['Games'],
          summary: 'Quote a single or batch wager via JSON body',
          parameters: [{ name: 'gameId', in: 'path', required: true, schema: { type: 'string', enum: gameIds } }],
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
          responses: { '200': { description: 'Quote with exact payout, Kelly limits, and transferTemplate' } }
        }
      },
      '/api/games/{gameId}/verify': {
        post: {
          tags: ['Games'],
          summary: 'Deterministically verify a settled outcome for any game against revealed serverSeed',
          parameters: [{ name: 'gameId', in: 'path', required: true, schema: { type: 'string', enum: gameIds } }],
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
          responses: { '200': { description: 'Verification proof result' } }
        }
      },
      '/api/tx/submit': {
        post: {
          tags: ['Transactions'],
          summary: 'Submit a locally Ed25519-signed POA transfer with a DICE1:* or GAME1:* memo',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  description: 'Signed POA envelope `{ id, body }` where `body.to === bankAddress` and `body.memo` is a valid DICE1:* or GAME1:* action.'
                }
              }
            }
          },
          responses: {
            '200': { description: 'Settled immediately (simulated mode)' },
            '202': { description: 'Broadcast to minepoa and queued for confirmation (chain mode)' }
          }
        }
      },
      '/api/tx/{txid}/status': {
        get: {
          tags: ['Transactions'],
          summary: 'Poll settlement status, provably fair outcome, and outbound win payout txid',
          parameters: [{ name: 'txid', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Current transaction status and result' } }
        }
      },
      '/api/action/batch-roll': {
        post: {
          tags: ['Transactions'],
          summary: 'Submit 1, 5, 100, or 1000 pre-signed transactions (`signed_txs`) atomically checked against bankroll coverage',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
          responses: { '200': { description: 'Batch submission / settlement summary' } }
        }
      },
      '/api/state': {
        get: {
          tags: ['Vault'],
          summary: 'Full public vault state, bankroll NAV, games catalog, recent bets, and active seed commitment',
          responses: { '200': { description: 'Live vault state' } }
        }
      },
      '/api/audit': {
        get: {
          tags: ['Vault'],
          summary: 'Deterministic solvency & invariant audit snapshot',
          responses: { '200': { description: 'Solvency report' } }
        }
      },
      '/api/apps': {
        get: {
          tags: ['Builders'],
          summary: 'List registered third-party frontend apps and public attribution stats',
          responses: { '200': { description: 'Registered builder apps' } }
        }
      },
      '/api/apps/register': {
        post: {
          tags: ['Builders'],
          summary: 'Register a third-party frontend app with Ed25519 ownership proof to earn builder attribution fees and receive signed webhooks',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['appId', 'name', 'payoutAddress', 'timestamp', 'nonce', 'signature'],
                  properties: {
                    appId: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{1,31}$' },
                    name: { type: 'string', maxLength: 64 },
                    payoutAddress: { type: 'string', description: 'poa1... address receiving builder fee-share' },
                    origin: { type: 'string', description: 'Optional frontend URL (https://...)' },
                    webhookUrl: { type: 'string', description: 'Optional HTTPS webhook URL for signed bet/payout callbacks' },
                    timestamp: { type: 'integer', description: 'Unix timestamp seconds (within +/-300s)' },
                    nonce: { type: 'string', description: 'Unique random nonce' },
                    signature: {
                      type: 'string',
                      description:
                        'Base58 Ed25519 signature by payoutAddress over "POA_ARCADE_APP_V1\\n<appId>\\n<payoutAddress>\\n<origin>\\n<webhookUrl>\\n<timestamp>\\n<nonce>"'
                    }
                  }
                }
              }
            }
          },
          responses: { '200': { description: 'App registered (returns webhookSecret once when webhookUrl is set)' } }
        }
      },
      '/api/apps/{appId}': {
        get: {
          tags: ['Builders'],
          summary: 'Get public telemetry, volume, and accrued fee-share for one registered builder app',
          parameters: [{ name: 'appId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'App stats' } }
        }
      },
      '/api/stream': {
        get: {
          tags: ['Realtime & MCP'],
          summary: 'Server-Sent Events real-time stream (bet.settled, lp.deposited, chat.message, settlement.updated)',
          responses: { '200': { description: 'text/event-stream' } }
        }
      },
      '/mcp': {
        post: {
          tags: ['Realtime & MCP'],
          summary: 'Streamable HTTP JSON-RPC 2.0 Model Context Protocol endpoint (27 tools including multi-game quote/play/verify)',
          responses: { '200': { description: 'JSON-RPC 2.0 response' } }
        }
      }
    }
  };
}
