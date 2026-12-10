import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { TermsGate } from "@/components/terms-gate";
import shell from "../poa-ui/shell.html?raw";
import { bootPoaDice, stopPoaDice } from "../poa-ui/app.js";

export const Route = createFileRoute("/")({
  component: Home,
});

function Home() {
  const navigate = useNavigate();

  useEffect(() => {
    bootPoaDice();
    return () => stopPoaDice();
  }, []);

  return (
    <>
      <div
        id="poa-dice-root"
        onClick={(event) => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (!target.closest("[data-open-terms]")) return;
          event.preventDefault();
          void navigate({ to: "/terms" });
        }}
        dangerouslySetInnerHTML={{ __html: shell }}
      />
      <TermsGate />
    </>
  );
}
