import { PoaArcadeClient, buildAgentPrompt } from 'https://poadice.grok.me/sdk/poa-arcade-client.js';

const out = document.getElementById('out');
const client = new PoaArcadeClient({
  baseUrl: new URLSearchParams(window.location.search).get('api') || 'https://poadice.grok.me',
  appId: new URLSearchParams(window.location.search).get('app') || null
});

async function main() {
  const { bankAddress, chainId, games } = await client.getGames();
  const quote = await client.quoteGame({
    gameId: 'coinflip',
    side: 'heads',
    amountPoa: '1.000000',
    count: 1
  });
  const prompt = buildAgentPrompt({
    origin: client.baseUrl,
    bankAddress,
    chainId,
    gameId: 'coinflip',
    side: 'heads',
    amountPoa: '1.000000',
    count: 1,
    appId: client.appId,
    quote
  });
  out.textContent = JSON.stringify({ bankAddress, games: games.map((g) => g.id), quote, prompt }, null, 2);
}

main().catch((err) => {
  out.textContent = `Error: ${err.message}`;
});
