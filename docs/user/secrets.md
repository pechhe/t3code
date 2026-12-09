# Secrets

Keep credentials in 1Password instead of storing raw values in T3 Code, and let agents request one-off secrets in a private card instead of chat history.

Saved and temporary secret management is available in T3 Peach. Older clients retain temporary secret requests; use an updated client to answer a Bitwarden save request.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the **T3 Code server machine**. On headless or remote servers, use a [1Password service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) so `op` doesn't wait for desktop approval.

1. Open **Settings → Secrets → Providers → Add provider** (configured per environment).
2. Enter a name and the 1Password account shorthand, sign-in address (without `https://`), or ID from `op account list`.

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your 1Password provider and paste a reference like `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- T3 Code reads secrets on demand (e.g. when starting a provider). If 1Password is locked, unlock it on the server and click **Refresh** in **Settings → Providers**.
- Removing a secret provider clears fields referencing it in T3 Code without touching 1Password.

## Saved and temporary secrets

Open **Settings → Secrets** and select the environment that owns the credentials. **Saved
in Bitwarden** lets you search, add, reveal, copy, replace, rename and delete keys in that
server's configured Bitwarden project. The server uses the uniquely named `localdev` project
from `bws project list` by default. Install and configure the `bws` CLI on that server, or set
`T3CODE_BWS_PROJECT_ID` to select an explicit project UUID. The server pins that project when
it first connects; restart the server to select a different default. An open card or Settings
editor refuses a save if its displayed project no longer matches. SDK authentication uses
`BWS_ACCESS_TOKEN`, the `bws-access-token` macOS Keychain entry, or the owner-only
`~/.config/bws/access-token` file on Linux. Values stay masked until you choose Reveal or Copy.
Renaming can break consumers that look up a key by name. Replacing or deleting a saved value
does not rotate or revoke the credential at its issuing service, or restart apps using it.

**Temporary** shows active one-use references and private files, with their expiry. You can
remove a handoff early. Removal does not erase copies a command has already received.
**Providers** retains external provider configuration, such as 1Password.

## When an agent asks for a secret

An agent first checks for an existing connection or saved key. When it needs your input,
it shows a secure card instead of asking you to paste the value into chat. The card states
where the value will live before you enter it:

- **Save to Bitwarden** saves a reusable credential until you delete it, naming its key and project.
- **Use temporarily** keeps the value on this T3 environment without saving to Bitwarden. A
  tool reference is consumed once or expires after 24 hours; a private file for commands is
  deleted after 24 hours or earlier removal.

If the environment has a secret provider, the card also lets you pick it and enter a reference
instead of the value. Answering with a reference needs permission to manage providers, as saving a
reference in Settings does; a session without it sees only the value field. T3 Code reads the secret once, when you answer. If 1Password is locked, the
card says so and the request stays open: unlock it and try again, or enter the value.

Choose **Decline** to continue without the secret. You can answer from web, desktop or an
updated mobile client. An older client cannot save an ambiguous answer to Bitwarden; use
an updated client for that request.

Temporary cards may also accept a configured provider reference, such as 1Password. T3
reads that reference when you answer. If the provider is locked, unlock it on the server's
machine and retry. Values are kept out of the conversation; a file-delivery card explains
that the agent's commands can read the private file.

Agent deletion also requires a run started by a connection with settings-write access, as well
as full-access/default mode. Earlier runs and automated runs without that recorded authority
cannot delete saved entries; use Settings or start a new authorised run.
