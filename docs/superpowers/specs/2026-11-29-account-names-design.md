# Account names, keys and prefixes

## Intent

Every account, whether an agent account (Claude, Codex, Antigravity) or a key-based provider account (OpenCode Go, OpenRouter), has one id today. It is built from the name the account was added with, and everything hangs off it:

- the model-id prefix (`claude-work/opus`), which the server splits on `/` to route a request;
- an extra agent account's sign-in folder (`agents/claude-work/`);
- the secret-store entry that holds a provider's API key;
- settings (`acpHub.agents.<id>.enabled`);
- state (`signedIn.<id>`, `server.models.<id>`, `acpHub.savedSessions.<id>`, `acpHub.forkNotice.<id>`);
- the Models page's custom names (`server.modelNames`);
- the usage ledger's `agent` column;
- the VS Code picker group (vendor `Claude Agent · Work`, `OpenCode Go · Default`).

`readProviders` even rejects a provider whose id is not `<idPrefix>-<label>`. The design assumed a name never changes. As a result:

- an account cannot be renamed;
- the first account of a type always gets the short prefix, and that is decided by its id, not by anything the user chose;
- the add form pre-fills `Default`, so the picker shows `OpenCode Go · Default`.

This change separates the three things the id does today:

1. **Key.** A fixed internal id. It never changes after the account is added. Folders, secrets, settings, state, custom names and usage history are stored under it.
2. **Name.** What the user calls the account. It can be changed at any time, and it can be blank.
3. **Prefix.** The model-id prefix, derived from the name when the account is added or renamed, and stored on the record.

The **default** account of a type is simply the one with a blank name. Its prefix is the bare type id (`claude/`, `opencode-go/`) and its picker group has no suffix (`Claude`, `OpenCode Go`). The word "Default" appears only as the dashboard's label for that account. It never appears in a model id, a provider id or a picker group. Very few users have more than one account, so this is the case most people see.

## Goals

- **Optional name.** The add form starts empty. An account added with a blank name is the default of its type.
- **Rename any account, the default included.** Renaming the default to `Work` gives `claude-work/...` and `Claude · Work`. Clearing another account's name makes it the default, provided no other account of the type has a blank name.
- **Model ids follow the name.** A renamed account's models are listed under the new prefix.
- **Nothing internal moves on a rename.** The sign-in folder, key, settings, state, sessions, custom names and usage history stay with the account, because they are stored under its key.
- **Old prefixes keep working.** After a rename, the old prefix still routes to the same account, so an API client set up with `claude-personal/opus` does not break.
- **A clean migration.** Everyone who updates, the owner included, keeps the same model ids, sign-ins, keys, settings and usage history. One visible change is intended: an account named exactly `Default` loses that name, so `OpenCode Go · Default` becomes `OpenCode Go` in the picker.

## Non-goals

- Rolling back to an older version. The old version does not read the new records, and changes made after the update do not carry back to it.
- Changing which sign-in an account uses. "Runs on the agent's own sign-in" versus "has its own folder" is fixed when the account is added (see [Agent accounts](#agent-accounts)).
- Moving or renaming anything on disk, in the secret store or in the ledger, at migration or at rename.

## Anti-goals

These would make it a failure even if it works:

- **The server changing an account by itself.** It never promotes an account to default, never clears or changes a name, and never moves a prefix from one account to another unless the user explicitly asks for that account. If the default is removed or renamed, the type has no default until the user makes one.
- **An update that changes a model id**, a sign-in or a saved key for someone who has not renamed anything. The only picker change it may make is the `Default` cleanup described in [Migration](#migration).
- **A request routed to the wrong account.** Each account has its own billing, so a wrong route charges the wrong one.
- **Client knowledge in the server.** See `.github/copilot-instructions.md`. Picker groups and vendors belong to the VS Code client. The server carries only neutral fields.

## Constraints

- **The server is client-neutral.** Every new wire field is neutral (`account`, `prefix`, `name`), and the VS Code client turns them into vendors and groups.
- **Shared store, two writers.** The server and the extension both read and write the store (`config.json` and the state). The migration runs in exactly one place: the server's startup in `createHeadlessComposition`, next to `migratePrimaryAccounts`. Every reader in both processes must also cope with records the migration has not reached yet.
- **Mixed versions.** A VS Code window that has not been reloaded keeps running the old extension against a new server until it reloads. `serverLink` replaces an older detached server, and refuses a server whose API version differs from its own. When no server is running, the old window starts its own old `dist/server.js`. That old server reads the old config keys, so the new records live under new keys and the old keys are never written again (see [Migration](#migration)).
- **Windows only for extra agent accounts**, as today (`accountsSupported`). Renaming is not adding an account, so it works on every platform. Off Windows the one agent account can still be named or left blank. The client's per-account vendor registration moves out of its `win32`-only path, and the server's own-sign-in adapter takes its display name and prefix from its record on every platform. *(Builder-check call.)*

## Approaches

**A. Fixed key, with a separate name and stored prefix. Chosen.** The key keeps everything internal in place. The name and prefix can change freely. Migration is cheap, because today's id becomes the key and today's effective prefix is written down unchanged.

**B. Re-key on rename.** Move the folder, secret, settings, state, ledger rows, saved sessions and custom names to a new id on every rename. Rejected:

- Windows locks files.
- Agents may be running.
- A failure can leave an account half-moved across several stores.
- Usage history has to be rewritten.
- Every future thing stored under the id has to join the move.

**C. Display-only names.** Keep the ids and change only the label. Rejected: the owner wants model ids to follow the name.

## Design

### Records

The records move to **new config keys**. The old keys (`acpHub.accounts.<typeId>`, `acpHub.providers`) are read once by the migration and never written again, so an old server that is still running keeps its own, consistent view.

**Agent accounts**, `acpHub.agentAccounts.<typeId>`:

```jsonc
{ "id": "claude-personal",  // the key; never changes
  "name": "Work",           // may be ""
  "prefix": "claude-work",  // the model-id prefix
  "aliases": ["claude-personal"] }  // earlier prefixes, optional
```

**Provider accounts**, `acpHub.providerAccounts`:

```jsonc
{ "id": "opencode-go", "type": "opencode-go", "label": "", "prefix": "opencode-go",
  "aliases": [], "baseUrl": "...", "headers": {} }
```

- The field stays `id` (the key) for both record kinds, so the stored shape changes as little as possible. In code it is called the key from now on.
- **New keys.**
  - The agent account on the agent's own sign-in keeps `<typeId>`, as now.
  - Any other new agent account gets `<typeId>-<6 random [a-z0-9]>`, so the folder rule (`id` starts with `<typeId>-` and matches `ID_SHAPE`) still holds.
  - A new provider account gets `<idPrefix>-<6 random [a-z0-9]>`.
  - Keys never come from the name, so a key never suggests a name.
- **Prefix.** A blank name gives the bare `<typeId>` (agents) or `<idPrefix>` (providers). A non-blank name gives `<base>-<slug(name)>`, where `slug` is today's slug.
- **One reader for each record kind**, used by both the server and the extension. It reads the new key when it is present. Otherwise it reads the old key and converts it in memory, exactly as the migration does (see [Migration](#migration)). Before and after the migration, every reader therefore sees the same records.
- **Future-proofing** *(owner's decision)*. A stored prefix only has to match `ID_SHAPE`; it is not tied to the type id. Uniqueness is checked on write. A later custom prefix per type or per account (`anthropic/…`, `ant/…`) can then be added without another migration.
- **Validation.** `readProviders` stops requiring `id == providerIdOf(prefix, label)`. Instead it checks that the id and the prefix both match `ID_SHAPE`, and that the prefix is the type's base or starts with `<base>-`. `readAccounts` keeps its id checks and adds the same prefix check.

### Names and the default

- A name is 0 to 20 characters of letters, digits, spaces and hyphens. These are today's rules, except that a blank name is now allowed.
- At most one account per type has a blank name: that account is the default. A blank name is refused while another account of the type has one, with a message such as "OpenCode Go already has a default account (…)".
- A non-blank name must be unique within its type (ignoring case, as today).
- The resulting prefix must not equal another account's current prefix, or another agent type's id or provider type's base. It may equal a key, because keys are routed only through the `account` field (see [Routing](#routing)). It may not equal another account's alias, either. The refusal names the account that still answers to that prefix, so the user can remove the old prefix there first.
- **Removing or renaming the default** leaves the type without one. Nothing else changes.
- **A named account becomes the default only when the user clears its name.** For example, an account named `Personal` or `Test` has its name cleared. If the type has no nameless account, it becomes the default (`claude/`, group `Claude`, shown as `Default` on the dashboard). If one already exists, clearing is refused.

### Aliases

- On rename, the old prefix is added to the account's `aliases`, unless it equals the new prefix. The list is de-duplicated.
- An alias keeps routing to its account until one of these happens:
  - **The user removes it.** The account's details list its old prefixes, each with a remove action.
  - **The account is removed.**
  - **The account renames back** to the name that alias came from. The alias becomes its prefix again.

  An alias is never handed to another account: using it for another account first takes the user's own removal. *(Plan-time simplification of an earlier confirm-and-claim flow.)*
- A request that arrives through an alias works, and the server logs it once per alias per run at `info`, for example "`claude-personal/opus` reached the account now named Work through its old prefix".

### Routing

The server resolves a request to an account in this order:

1. The neutral `account` field (the key), when the request carries one. The VS Code client always sends it.
2. Otherwise, the model id's prefix matched against current prefixes, then against aliases.

An unknown prefix is the same error as today.

- **Model listing.** `/v1/models` and `/v1/models/<id>` list each model under the account's current prefix. The `acp` metadata gains `account` (the key) and `accountName`.
- **Dashboard state.** The card and provider entries carry `key`, `name` (which may be empty), `prefix` and `aliases`.
- **Usage ledger.** Rows stay keyed by key. The dashboard shows the current name, or the type's display name for a blank one.

### Agent accounts

"Runs on the agent's own sign-in" is still the record whose key is `<typeId>`. It is independent of the name and prefix:

- the own-sign-in account can be named `Work` (`claude-work/`);
- an account with its own folder can be the blank-named default (`claude/`).

`accountAdapter`, `canAddAccount` and `addAccount` decide primary or extra by key, as today. They decide the display name, vendor and prefix from the name and prefix.

### Rename

- A new server operation for each kind: `ControlService.renameAccount(key, name)` and `ProviderControl.rename(key, label)`.
  - Each validates the new name, computes the new prefix, updates the name, prefix and aliases in a single config write, and changes no other store.
  - Each then refreshes the account (`refreshAgent`, `publishModels` or the catalog refresh) and emits a change.
  - Provider renames go through `ProviderControl.locked`.
- Running sessions are unaffected, because they are stored under the key. The next request uses the new prefix.
- **Dashboard:**
  - A rename action on each account opens the same name field the add panel uses. It is empty for the default, and shows a live preview of the new model ids and the old prefix that will keep working.
  - Saving with a blank name makes the account the default, when that's allowed.
  - The add panels no longer pre-fill `Default`: `defaultAccountName` and `defaultProviderName` go away. The name field's hint says that a blank name makes the account the default.
  - The dashboard labels a blank-named account `Default`. That is the only place the word appears.

### VS Code client

- The picker group (vendor) is derived from the account's current type and name, as today: blank gives the type's base vendor and display name, a name gives `… · <name>`.
  - Because names are unique within a type, vendors stay unique.
  - The client maps each vendor to the account's key, so the default account is registered under the static base vendor whatever its key.
- **A rename changes the group.** The client re-registers the account under the new vendor and uses the existing "Reload the window to update the account groups" prompt. VS Code remembers picked models per group, so a renamed account's picked models start fresh. This is an accepted consequence, the price of the name showing correctly everywhere, including the Agents window, which labels a group from its vendor.
- **Sending requests.** The client puts the key in the neutral `acp.account` field and keeps `<key>/<model>` in `model`. The server routes by `account` and ignores the prefix, so a request can never land on another account while a rename or a reload is in flight.
- **Reading models.** The client picks out an account's models by `acp.account`, and takes each model's bare value by stripping `<owned_by>/`. `owned_by` is the current prefix.
- **Before the server answers.** The client's own reading of `config.json` (`storedProviders`, the account loop in `extension.ts`) uses the stored `prefix` and `name`, and falls back the same way the server does.

### Migration

The migration copies the records forward. It runs in the server's startup, after `migratePrimaryAccounts` (which still writes the old key for upgrades from versions without accounts).

**The conversion.** This one function is shared by the migration and by every reader's fallback. For each old record:

- `id` stays as it is (it becomes the key);
- `prefix = id`, which is exactly today's effective prefix;
- `aliases = []`;
- the name or label becomes `""` when it is exactly `Default` (ignoring case and surrounding spaces) **and** the record holds the bare prefix (`id` is `<typeId>` or `<idPrefix>`);
- everything else is copied unchanged (`baseUrl`, `headers`).

Malformed entries are dropped with the same warnings as today.

**The steps, per config key:**

1. If the new key already exists, skip it: it is the truth.
2. Otherwise read the old key, convert it, and write the new key.
3. Never write, clear or delete the old key. It stays as the pre-update copy, and it is what an un-reloaded old server keeps reading.

The copy can safely run again: a key that was written is skipped next time, and one that wasn't is retried. No marker is needed, because the presence of the new key is the marker.

**What this guarantees for every existing user:**

- the same model ids;
- the same sign-in folders, saved keys, settings, state, saved sessions, custom names and usage rows, all under the same keys;
- the same picker groups, except that an account named `Default` drops the suffix (`OpenCode Go · Default` becomes `OpenCode Go`). VS Code forgets that group's picked models once. This is accepted.

**First agent accounts with a name other than `Default`.** Today that name never showed in the picker. After the update it does, for example `Claude · Personal`. This is the owner's direction, applied consistently: a name shows wherever the account is named, and very few users are affected. It goes in the CHANGELOG. *(Builder-check call.)* An extra account named `Default` with a non-bare prefix (`claude-default`) is left as it is, because it is rare and clearing its name could clash with an existing default.

**An old server during the changeover.** It reads only the old keys, so it sees the accounts as they were before the update and routes their ids to the same accounts, because keys equal old ids. Accounts it adds or removes go only to the old keys, and the new version ignores them. Nothing the new version wrote can be dropped by it.

Bump `API_VERSION`, so that an un-reloaded old window does not drive a new server. The old window then shows the existing "update that server" or reload path.

### Tests

- **Migration fixtures:** real `config.json` shapes from each released line: pre-accounts, the first accounts release, multi-account with extras, and providers with a bare-id `Default` first account plus `<prefix>-<name>` extras. Also cover malformed entries.
  - For each fixture, assert that the model ids, folder paths, secret ids, setting keys and state keys are identical before and after, and that only a bare-prefix `Default` name is cleared.
  - Assert that the old keys are byte-for-byte untouched, that a second run changes nothing, that an interrupted run (some new keys written) finishes correctly, and that the reader fallback (new key absent) returns the same records as the migration writes.
- **Rename:** the default renamed to a name; a name cleared to make a default; a blank name refused while a default exists; collisions with prefixes, aliases and type ids; renaming back onto the account's own alias; an alias removed; routing through an alias; routing by `account` taking precedence over the prefix.
- **Removal:** removing the default leaves no default and does not promote any account.

### Documentation

Update `README.md`: account names, the default, renaming, and the fact that old ids keep working. Add a `CHANGELOG.md` entry that covers:

- the new keys, and that the old keys are kept;
- the `Default` cleanup;
- first agent accounts with another name now showing it in the picker.

## Decisions by the owner

- **Approach A:** a fixed key, with a separate name and stored prefix.
- **No rollback support.**
- **The server never promotes, renames or moves an account on its own.**
- **"Default" is only a dashboard label.** A blank name means no suffix in model ids, provider ids and picker groups. Stored names that are exactly `Default` on bare-prefix accounts are cleared by the migration.
- **New config keys** guard against un-reloaded old windows. The old keys are left as they are.

## Left to the builder

- Where the rename action sits on the account cards, and its exact wording, within the dashboard's existing patterns (`DESIGN.md`).
- How the 6-character random key part is generated, as long as it is collision-checked against existing keys.
- Exactly where `account` goes in the wire types (`AcpRequestExtras` and `ModelWire.acp`), as long as it stays neutral and optional for external clients.
