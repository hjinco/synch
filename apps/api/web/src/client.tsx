import { StrictMode, startTransition } from "react";
import { hydrateRoot } from "react-dom/client";

const auth = document.documentElement.dataset.auth;
if (auth !== undefined) {
  const { AuthDocument, authDocumentSchema } = await import("./pages/auth-document");
  hydrateRoot(document, <AuthDocument {...authDocumentSchema.parse(JSON.parse(auth))} />);
} else {
  const { StartClient } = await import("@tanstack/react-start/client");
  startTransition(() => {
    hydrateRoot(
      document,
      <StrictMode>
        <StartClient />
      </StrictMode>,
    );
  });
}
