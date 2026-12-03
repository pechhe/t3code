import { createFileRoute } from "@tanstack/react-router";

import { SecretsSettingsPanel } from "../components/settings/SecretsSettings";

// Always reachable, like its nav entry: saved and temporary secrets do not need a secret provider.
export const Route = createFileRoute("/_chat/settings/secrets")({
  component: SecretsSettingsPanel,
});
