# OAuth-only agents and one Add account flow

## Intent

ACP agents are used as a sign-in bridge to plans the user already pays for (Claude, ChatGPT, Google). Pay-per-token use now has its own home in the API Key providers, so the agents' API key path is dead weight: few people use it, it adds a precedence trap (a saved key silently wins over the signed-in account), and it widens the surface of every adapter.

At the same time, adding an account should be a first-class action that works the same way for agents and API Key providers. Both are "a credential that belongs to an account": a sign-in for an agent, a key for a provider.

## Goals

- Agents sign in with OAuth only. No saved agent keys, no `authPreference` setting, and key variables from the environment never reach an agent.
- Every account, the first one included, is added through **Add account**. There is no implicit Default row tied to the CLI's own login.
- One add flow for both kinds of card: a name, then the credential (sign in, or a key), then a usage read.
- An account appears only when the flow finished: the credential is accepted **and** a usage read came back. A cancelled, failed or abandoned flow leaves nothing behind.

## Non-goals

- Lifting the Windows-only limit on extra agent accounts. Elsewhere an agent card can hold one account.
- Changing how sign-in itself works in each host (browser flow, CLI login with pasted code).
- Choosing among several sign-in methods on the page. The host's existing sign-in picks the method as it does today.

## Decisions

### Agents lose API keys

- Adapters declare no `api-key` auth method; launches drop `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `GEMINI_API_KEY` and `GOOGLE_API_KEY` from the inherited environment every time (what `authPreference=oauth` did before).
- `authPreference` is removed from the registry. `PER_ACCOUNT_SETTINGS` keeps only `enabled`.
- The launch context loses `apiKey`; the control surface loses `saveApiKey`, `hasSavedKey` and the key part of `signOut`.
- A saved agent key is deleted at startup. Reporting what an agent says about itself (for example Codex's "API key configured" usage note) stays, because a user can still sign the CLI in with a key outside the hub.

### Accounts are explicit records

- `accounts.<typeId>` holds every account of a type. A record whose `id` equals the type id is the **primary** account: it runs on the CLI's own login folder and keeps the short model ids (`claude/…`), so model choices already saved in a client keep working. Other records are extra accounts with their own folders, as before.
- An agent adapter serves (lists models, starts for chats) only when its record exists.
- Migration: on first start after the upgrade, a type with no primary record gets `{ id: typeId, name: "Default" }` when the store says it was signed in. Nobody who was working loses their agent.
- Removing the primary account drops its record and its stored state. It never deletes the CLI's own login folder.

### API Key providers

- Adding needs a name on every account. The first account of a type keeps the short id (`openrouter`); later ones are `openrouter-<name>`.
- Existing unnamed records show as "Default".
- A key the provider cannot be reached to check is no longer saved with a warning: the add fails and nothing is saved.

### The add flow

For an agent (`addAccount(typeId, name)`):

1. Check the name. The id is the type id when no primary record exists, else `<typeId>-<name>` (Windows only).
2. An extra account's adapter is built and handed to the host, but has no record, so it does not serve.
3. Sign in through the host. For the primary account, a usage read that already proves the CLI's login skips this step.
4. Read usage. An agent without a usage source counts the sign-in as enough.
5. On success, write the record. On failure or cancel, drop the adapter, delete its folder (never for the primary) and its state, and report why.

For a provider (`add(type, name, key)`): check the key, read the meters with the candidate key when the type has meters, then save the key and the record.

The page tracks each flow's step (`signIn`, `usage`, `failed`) and shows it as a two-line checklist; the failure keeps the name so Try again is one click.

### Page

- Cards are types; rows are accounts, all equal. A card without an account shows "No account yet" and the signal-coloured **Add account**; the attention line names it.
- Otherwise **Add account** is a normal button in the card footer, outside Settings. It shows on an agent card only when the type can hold another account.
- Each row's ⋯ menu offers **Sign in again** (agents, when signed out), **Replace key** (providers) and **Remove account**.
- Settings keeps the shared settings and Uninstall. The per-account section and the add field leave it.

Mockups: `add-account.html` (session artifact), frames 1 to 6.

## Approaches considered

1. **Pending state in the service (chosen).** The add flow lives in `ControlService` and `ProviderControl`; the record is written last. The pending agent runs as a normal adapter that is not serving. Small change to the hosts; nothing half-added is ever persisted.
2. **Persist the account first and hide it until verified.** Simpler bookkeeping, but a crash mid-flow leaves a stored half-account, which is the state the user rejected.
3. **A separate onboarding wizard.** More UI, and it would split adding the first account from adding the next one, which breaks the "all accounts equal" rule.

## Left to the builder

Copy, the exact cancel mechanics per sign-in kind, and test layout.
