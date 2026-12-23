import { AuthGate } from "./components/AuthGate";
import { AppShell } from "./components/AppShell";
import type { SessionInfo } from "./api/types";
import { useState } from "react";

export interface AppProps {
  /** Injected in tests to provide a fake EventSource-backed stream client. */
  createStreamClient?: () => import("./api/stream").StreamClient | null;
  fetchImpl?: typeof fetch;
}

export function App({ createStreamClient, fetchImpl }: AppProps = {}) {
  const [session, setSession] = useState<SessionInfo | null>(null);
  return (
    <AuthGate
      {...(fetchImpl ? { fetchImpl } : {})}
      onSession={(s) => setSession(s)}
    >
      {({ onSignedOut }) => (
        <AppShell
          session={session}
          onSignedOut={() => {
            setSession(null);
            onSignedOut();
          }}
          {...(createStreamClient ? { createStreamClient } : {})}
        />
      )}
    </AuthGate>
  );
}
