import { createFileRoute } from "@tanstack/react-router";

async function handle({ request }: { request: Request }) {
  const { handleDiceWebRequest } = await import("../../../poa-engine/src/web-handler.mjs");
  return handleDiceWebRequest(request);
}

export const Route = createFileRoute("/sdk/$")({
  server: {
    handlers: {
      GET: handle,
      HEAD: handle,
      OPTIONS: handle,
    },
  },
});
