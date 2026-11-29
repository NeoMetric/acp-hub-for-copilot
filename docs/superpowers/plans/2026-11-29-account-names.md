# Account names, keys and prefixes: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Separate each account's fixed key from its name and its model-id prefix. A name can be blank (the account is then the default) and can be renamed at any time. Model ids follow the name. Existing users move to the new records without any loss.

**Architecture:**
- **Records.** Each record keeps its `id`, which is now the fixed key. Records gain `prefix` and `aliases`, and move to new config keys (`agentAccounts.<typeId>`, `providerAccounts`). The old keys are read once and never written again.
- **Pure rules module.** `src/core/accountNames.ts` holds every naming rule and the prefix resolution. It has no dependencies, so the server, the dashboard and the VS Code client all share it.
- **Server.** It lists models under each account's prefix. It routes a chat request by the neutral `acp.account` key when one is sent, and otherwise by prefix and then alias.
- **Live names.** Agent adapters read their display name, vendor and name from the stored record each time they are used, so a rename needs no restart.

**Tech stack:** TypeScript, vitest, esbuild, the VS Code extension API.

**Spec:** `docs/superpowers/specs/2026-11-29-account-names-design.md`

## Global constraints

- **Client-neutral server.** The rules in `.github/copilot-instructions.md` apply. Nothing in `src/core`, `src/engine`, `src/adapters`, `src/composition`, `src/main` or `src/hosts/http` may name VS Code, Copilot or a picker. New wire fields are `account` and `accountName`.
- **Names.**
  - 0 to 20 characters, matching `^[A-Za-z0-9 -]*$`, with at least one letter or digit when not blank.
  - The slug is `name.trim().toLowerCase().replace(/[ -]+/g, '-')` and must not start or end with `-`.
  - Names compare case-insensitively after trimming.
- **Prefixes.** A blank name gives `<base>`. A name gives `<base>-<slug>`. `<base>` is the agent type id (`claude`) or the provider type's `idPrefix` (`opencode`, `openrouter`).
- **Future-proofing.** A stored prefix is valid when it matches `ID_SHAPE` (`/^[a-z0-9]+(-[a-z0-9]+)*$/`), whatever its base. Readers never require it to start with the type id. Uniqueness is checked when a record is written (`nameProblem`), against the prefixes and aliases actually in use. This is so that a later per-type or per-account custom prefix (`anthropic/…`, `ant/…`) needs no further migration. Build no UI for custom prefixes now.
- **New keys.**
  - The agent account on the agent's own sign-in keeps the key `<typeId>`.
  - Every other new account gets `<base>-<6 chars [a-z0-9]>`, checked against every existing key.
- **Config keys** (without the `acpHub.` prefix):
  - new: `agentAccounts.<typeId>` and `providerAccounts`;
  - old: `accounts.<typeId>` and `providers`. The old ones are **never written, cleared or deleted** by new code.
- **Legacy conversion:**
  - `prefix = id` and `aliases = []`;
  - the name or label becomes `''` exactly when it trims and lowercases to `default` **and** `id === base`;
  - everything else is copied unchanged.
- **One default per type.** At most one account of each agent type or provider type has a blank name. The server never promotes, renames or moves an account, and never hands its prefix or an alias to another account.
- `API_VERSION` goes from `2` to `3`.
- **The dashboard** labels a blank-named account `Default`. The word never appears in a model id, a provider id or a picker group.

## Review focus

1. **Before the migration runs.** The extension reads `config.json` before the server has copied the records forward. Its fallback read must return exactly what the migration writes. Tested in Tasks 2 and 3.
2. **A request naming a gone account.** A request carries `acp.account` for a key that no longer exists, with a model prefix that some other account still uses. It must get a 404, never be sent to the prefix's account (that would bill the wrong account). Tested in Task 5.
3. **Renaming back.** Renaming an account to the name its alias came from restores the prefix, drops that alias, and isn't refused as taken. Tested in Tasks 1, 6 and 7.
4. **Accounts that aren't serving still hold their prefixes.** Disabled accounts, and extra accounts that are ignored off Windows, keep their prefixes and aliases for every collision check. Tested in Task 5.
5. **Case and spacing.** ` Work ` and `work` are the same name with the same prefix. Renaming `Work` to `WORK` is allowed, keeps the prefix and adds no alias. Tested in Task 1.

---

### Task 1: Naming rules module

**Files:**
- Create: `src/core/accountNames.ts`
- Test: `test/unit/accountNames.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const MAX_NAME_LENGTH = 20;
  export function slugOf(name: string): string;
  export function prefixFor(base: string, name: string): string;
  /** Shape only; '' is allowed. */
  export function nameShapeProblem(name: string): string | undefined;
  /** Whether a stored prefix or alias is usable: ID_SHAPE only, any base. */
  export function isValidPrefix(prefix: string): boolean;
  export function newAccountKey(base: string, taken: ReadonlySet<string>, random?: () => string): string;
  export function isLegacyDefaultName(name: string): boolean;
  export interface PrefixOwner {
    readonly key: string; readonly kind: 'agent' | 'provider';
    /** Agent type id or provider type. */
    readonly group: string;
    /** typeId or idPrefix. */
    readonly base: string;
    readonly name: string; readonly displayName: string;
    readonly prefix: string; readonly aliases: readonly string[];
  }
  export function resolvePrefix(owners: readonly PrefixOwner[], prefix: string): { owner: PrefixOwner; viaAlias: boolean } | undefined;
  export function resolveModel(owners: readonly PrefixOwner[], model: string, account?: string): { owner: PrefixOwner; model: string; viaAlias: boolean } | undefined;
  export function nameProblem(input: { owners: readonly PrefixOwner[]; self?: string; group: string; base: string; typeName: string; name: string; reserved: ReadonlySet<string> }): string | undefined;
  export function aliasesAfterRename(current: { prefix: string; aliases: readonly string[] }, newPrefix: string): string[];
  export function legacyAccount(record: { id: string; name: string }, typeId: string): { id: string; name: string; prefix: string; aliases: string[] };
  export function legacyProvider<T extends { id: string; label: string }>(record: T, idPrefix: string): T & { prefix: string; aliases: string[] };
  ```

- [ ] **Step 1: Write the failing tests** in `test/unit/accountNames.test.ts`:
  - `prefixFor('claude', '')` is `'claude'`; `prefixFor('claude', ' My  Team - 2 ')` is `'claude-my-team-2'`.
  - `nameShapeProblem('')` is `undefined`. It is defined for `'x'.repeat(21)`, `'a/b'`, `'-'` and `'-work'` (the slug starts with `-`).
  - `newAccountKey('claude', new Set(['claude-aaaaaa']), seq('aaaaaa', 'bbbbbb'))` is `'claude-bbbbbb'`. The result always matches `/^claude-[a-z0-9]{6}$/`.
  - `isLegacyDefaultName(' DEFAULT ')` is true; `isLegacyDefaultName('Defaults')` is false.
  - `isValidPrefix('anthropic')` and `isValidPrefix('ant-work')` are true. `isValidPrefix('')`, `isValidPrefix('-a')`, `isValidPrefix('A')` and `isValidPrefix('a/b')` are false.
  - **`resolvePrefix`:** a current prefix wins over another owner's alias with the same value (`viaAlias: false`). An alias alone resolves with `viaAlias: true`. Unknown gives `undefined`.
  - **`resolveModel`:**
    - `(owners, 'claude-work/opus')` resolves the owner whose prefix is `claude-work`, with model `'opus'`.
    - `(owners, 'x/opus', 'claude-k1')` resolves by key and ignores the prefix.
    - `(owners, 'claude-work/opus', 'gone-key')` is `undefined` (Review Focus 2).
    - `'opus'` with no `/` is `undefined`.
    - `'openrouter/anthropic/claude'` gives model `'anthropic/claude'`.
  - **`nameProblem`** with owners `claude` (name `''`), `claude-k1` (name `Work`, aliases `['claude-personal']`), and reserved `{'claude', 'codex', 'opencode'}`:
    - `''` for a new account in group `claude` matches `/already has a default account/`.
    - `'work'` matches `/already/`.
    - `'Personal'` for a new account matches `/still reaches/` and names `Claude · Work`.
    - `'Personal'` with `self: 'claude-k1'` is `undefined` (Review Focus 3).
    - `'WORK'` with `self: 'claude-k1'` is `undefined` (Review Focus 5).
    - For a provider in group `opencode-go` with base `opencode`, a name whose prefix equals `codex` is refused. So is any prefix equal to another base in `reserved`.
  - **`aliasesAfterRename`:** `({prefix:'claude-personal', aliases:[]}, 'claude-work')` gives `['claude-personal']`. `({prefix:'claude-work', aliases:['claude-personal']}, 'claude-personal')` gives `['claude-work']`. `({prefix:'claude-work', aliases:[]}, 'claude-work')` gives `[]`.
  - **`legacyAccount`:** `({id:'claude', name:'Default'}, 'claude')` gives `{id:'claude', name:'', prefix:'claude', aliases:[]}`. `({id:'claude-default', name:'Default'}, 'claude')` keeps `name:'Default'`. `({id:'claude', name:'Personal'}, 'claude')` keeps `'Personal'`.
  - **`legacyProvider`:** `({id:'opencode', type:'opencode-go', label:'Default', baseUrl:'u'}, 'opencode')` gives `label:''`, `prefix:'opencode'`, `aliases:[]`, and keeps `baseUrl`.
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/accountNames.test.ts`. Expected: FAIL, the module isn't found.
- [ ] **Step 3: Implement `src/core/accountNames.ts`.**
  - No imports.
  - `nameProblem` checks, in this order: shape; blank while another owner in `group` (not `self`) has a blank name (`${typeName} already has a default account (${displayName}).`); same name in `group`; the prefix is in `reserved` and isn't `base`; the prefix equals another owner's prefix; the prefix equals another owner's alias (`` `${prefix}/` still reaches ${displayName}. Remove that old prefix there first, or choose another name. ``).
  - The default `random` uses `crypto.getRandomValues` over `[a-z0-9]`.
- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git add src/core/accountNames.ts test/unit/accountNames.test.ts`, then `git commit -m "Add account naming rules"`.

### Task 2: Agent account records, reader fallback and copy-forward

**Files:**
- Modify: `src/core/accounts.ts`
- Modify: `src/composition/headless.ts` (startup migration calls only)
- Test: `test/unit/accounts.test.ts`

**Interfaces:**
- Consumes: `legacyAccount` and `prefixFor` from Task 1.
- Produces:
  ```ts
  export interface AccountRecord { id: string; name: string; prefix: string; aliases: string[] }
  export function accountsKey(typeId: string): string;        // 'agentAccounts.<typeId>'
  export function legacyAccountsKey(typeId: string): string;  // 'accounts.<typeId>'
  export function readAccounts(config: ConfigReader, typeId: string, warn?: (m: string) => void): AccountRecord[];
  export function copyAccountsForward(options: { typeIds: readonly string[]; config: ConfigReader; write(key: string, value: AccountRecord[]): Promise<void>; warn?: (m: string) => void }): Promise<void>;
  export const MIGRATED_ACCOUNT_NAME = '';
  ```
  `validateAccountName` and `accountId` are removed. Their callers move to `nameProblem` and `newAccountKey` in Tasks 6 and 8.

- [ ] **Step 1: Write the failing tests** in `test/unit/accounts.test.ts`. Replace the tests of the removed functions.
  - **Fixture A** (pre-accounts): no account keys, and `signedIn.claude` is true in the state. `migratePrimaryAccounts` writes `agentAccounts.claude` = `[{id:'claude', name:'', prefix:'claude', aliases:[]}]`.
  - **Fixture B:** `accounts.claude = [{id:'claude', name:'Default'}, {id:'claude-work', name:'Work'}]`.
    - `copyAccountsForward` writes `agentAccounts.claude = [{id:'claude', name:'', prefix:'claude', aliases:[]}, {id:'claude-work', name:'Work', prefix:'claude-work', aliases:[]}]`.
    - It never writes `accounts.claude`. Assert the write spy's keys.
  - **Fixture C:** `accounts.claude = [{id:'claude', name:'Personal'}]` keeps `name:'Personal'`, `prefix:'claude'`.
  - **Fixture D:** `{id:'claude-default', name:'Default'}` keeps its name.
  - **Fixture E:** a malformed entry (`{id: 5}`) is dropped with a warning that matches `/is not an account/`.
  - **Reader parity (Review Focus 1):** for each fixture, `readAccounts` on the un-migrated config equals what `copyAccountsForward` wrote.
  - **Idempotent:** when `agentAccounts.claude` already exists, `copyAccountsForward` writes nothing for `claude`. `readAccounts` returns the new key's records, even when the old key differs.
  - **Validation of the new key:**
    - A record with `prefix:'anthropic'` is accepted (future-proofing).
    - A record whose `prefix` fails `isValidPrefix` is dropped with a warning.
    - An alias that fails `isValidPrefix` is dropped from `aliases` with a warning.
    - A record whose prefix duplicates an earlier record's prefix in the same list is dropped with a warning that it is listed twice.
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/accounts.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `readAccounts` reads `accountsKey`. If that is `undefined`, it reads `legacyAccountsKey`, applies today's validation, and maps through `legacyAccount`.
  - `copyAccountsForward` writes `accountsKey(t)` only where it is `undefined` **and** the legacy key is an array.
  - `migratePrimaryAccounts` reads with `readAccounts` and writes `accountsKey`, with `name: MIGRATED_ACCOUNT_NAME`, `prefix: id` and `aliases: []`. Drop the `taken` branch: only the bare-id record can be blank.
  - In `createHeadlessComposition`, push `copyAccountsForward({ typeIds: base adapter ids, config: host.settings, write: host.writeSetting })` onto `startup` **before** `migratePrimaryAccounts`, chaining them so the primary pass sees the copied records.
- [ ] **Step 4: Run the tests and see them pass.** `npx vitest run test/unit/accounts.test.ts test/unit/engine/headlessWiring.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "Move agent accounts to keyed records with prefixes"`.

### Task 3: Provider records, reader fallback, copy-forward and the window's stored providers

**Files:**
- Modify: `src/core/providerRecords.ts`
- Modify: `src/composition/headless.ts` (startup call)
- Modify: `src/hosts/vscode/storedProviders.ts`
- Test: `test/unit/providers/records.test.ts`, plus whichever existing test covers `storedProviders` (`test/unit/providers/vscodeProviderGroups.test.ts`)

**Interfaces:**
- Consumes: `legacyProvider` from Task 1.
- Produces:
  ```ts
  export interface ProviderRecord { id: string; type: string; label: string; prefix: string; aliases: string[]; baseUrl?: string; headers?: Record<string, string> }
  export const PROVIDERS_KEY = 'providerAccounts';
  export const LEGACY_PROVIDERS_KEY = 'providers';
  export function copyProvidersForward(options: { config: ConfigReader; write(key: string, value: ProviderRecord[]): Promise<void>; warn?: (m: string) => void; adapterOf?: (type: string) => Pick<ProviderAdapter, 'idPrefix'> | undefined }): Promise<void>;
  ```
  `readProviders` keeps its signature. `validateProviderLabel` and `providerIdOf` are removed (Task 7 uses `nameProblem` instead).

- [ ] **Step 1: Write the failing tests.**
  - **Fixture:** `providers = [{id:'opencode', type:'opencode-go', label:'Default', headers:{a:'b'}}, {id:'opencode-work', type:'opencode-go', label:'Work'}, {id:'openrouter', type:'openrouter', label:'Main'}]`.
    - The migration writes `providerAccounts`, with the first entry `label:''`, `prefix:'opencode'`, headers kept; the second `prefix:'opencode-work'`; the third `label:'Main'`, `prefix:'openrouter'`.
    - `providers` is never written.
  - **Reader parity:** `readProviders` on the un-migrated config equals the written records.
  - **Validation of the new key:**
    - `id:'opencode-x1y2z3'` with `prefix:'opencode-work'` is accepted, because the id no longer has to match the label.
    - `prefix:'ocg'` is accepted (future-proofing).
    - A `prefix:'Bad/One'` is dropped with a warning.
  - **`storedProviders`:** given only the legacy `providers` above, it returns vendors `OpenCode Go`, `OpenCode Go · Work` and `OpenRouter · Main`. Given `providerAccounts`, it reads that key and ignores `providers`.
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/providers/records.test.ts test/unit/providers/vscodeProviderGroups.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The new-key validation checks that `id` matches `ID_SHAPE` and that `isValidPrefix(prefix)` holds. It doesn't tie the prefix to `idPrefix`.
  - `storedProviders` reads `providerAccounts`, or falls back to `providers` through `legacyProvider`, using `idPrefix` from `registry/providers.json`.
  - Startup pushes `copyProvidersForward({ config: host.settings, write: host.writeSetting, adapterOf: … })` onto `startup`.
- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "Move provider accounts to keyed records with prefixes"`.

### Task 4: Live-named adapters and an explicit extra-account flag

**Files:**
- Modify: `src/core/accounts.ts`, `src/core/adapter.ts`, `src/core/installers.ts`, `src/core/auth.ts`
- Modify: `src/composition/headless.ts`, `src/engine/control/ControlService.ts`, `src/ui/controlPage.ts`
- Modify: `src/extension.ts` (only `accountVendor` callers)
- Test: `test/unit/accounts.test.ts`

**Interfaces:**
- Consumes: `AccountRecord` and `readAccounts` from Task 2.
- Produces:
  ```ts
  export function isExtraAccount(adapter: AgentAdapter): boolean; // installId !== undefined && installId !== id
  export function namedAdapter(base: AgentAdapter, record: () => AccountRecord | undefined): AgentAdapter;
  export function accountAdapter(base: AgentAdapter, key: string, record: () => AccountRecord | undefined): AgentAdapter;
  export function accountVendor(typeVendor: string, name: string): string; // '' gives typeVendor
  ```
  - `displayName`, `vendor` and `accountName` are getters that read `record()` every time: `''` gives the base values, and a name gives `` `${base} · ${name}` ``.
  - `AgentAdapter.accountName` becomes display-only: "the account's current name, `''` for the default". Nothing may test it for truthiness to decide whether an adapter is an extra account.

- [ ] **Step 1: Write the failing tests.**
  - `accountAdapter(base, 'claude-k1', () => rec)` has `id:'claude-k1'` and `installId:'claude'`. While `rec.name` is `'Work'`, its `displayName` is `` `${base.displayName} · Work` ``. After `rec.name = ''`, its `displayName` is `base.displayName` and its vendor is `base.vendor`.
  - `isExtraAccount` is true for that copy, and false for `namedAdapter(base, () => primaryRecord)` and for the base itself.
  - `accountsSupported(copy)` is false, and `accountsSupported(namedAdapter(base, …), 'win32')` is true when `base.accounts` is set.
  - The launch environment and `unsetEnv` behave as in today's test.
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/accounts.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Replace every `adapter.accountName` and `base.accountName` truthiness check with `isExtraAccount(adapter)`. Today they are in `accounts.ts`, `installers.ts:112`, `auth.ts:126`, `headless.ts:134/325/357`, `ControlService.ts:212/298/311` and `controlPage.ts:260/307/519`. Find them with `rg "accountName" src`.
  - In `createHeadlessComposition`, build `host` before `adapters`. Then `adapters = (options.adapters ?? ADAPTERS).map(base => namedAdapter(base, () => readAccounts(host.settings, base.id).find(r => r.id === base.id)))`, and the extras with `accountAdapter(base, record.id, () => readAccounts(host.settings, base.id).find(r => r.id === record.id))`.
- [ ] **Step 4: Run the tests and see them pass.** `npx vitest run test/unit/accounts.test.ts test/unit/controlPage.test.ts test/unit/engine/headlessWiring.test.ts`, then `npm run typecheck`. Expected: PASS, no type errors.
- [ ] **Step 5: Commit.** `git commit -am "Read account names live and flag extra accounts explicitly"`.

### Task 5: Prefix listing and routing on the server

**Files:**
- Modify: `src/hosts/http/wire.ts`, `src/hosts/http/server.ts`
- Modify: `src/composition/headless.ts`
- Modify: `src/engine/providers/directory.ts`, `src/engine/providers/catalog.ts`
- Test: `test/unit/server.test.ts`, `test/unit/providers/providerRoute.test.ts`, `test/unit/providers/catalog.test.ts`

**Interfaces:**
- Consumes: `PrefixOwner` and `resolveModel` (Task 1), `readAccounts` (Task 2), `readProviders` (Task 3).
- Produces:
  - `wire.ts`: `API_VERSION = 3`; `ModelInfoWire.account?: string`; `ModelInfoWire.accountName?: string`; `AcpRequestExtras.account?: string`.
  - `HeadlessComposition`:
    - `prefixOwners(): PrefixOwner[]`, covering every stored agent record of every type, whether or not it serves on this platform, plus every provider record;
    - `prefixOf(key: string): string`, which falls back to `key`;
    - `reservedBases(): ReadonlySet<string>`, the agent type ids plus the provider `idPrefix`es.
  - `ConfiguredProvider` gains `prefix: string` and `aliases: readonly string[]`.
  - Every published model has `id: '<prefix>/<value>'`, `owned_by: '<prefix>'`, `acp.account: '<key>'` and `acp.accountName: '<name>'`.

- [ ] **Step 1: Write the failing tests.**
  - **`server.test.ts`:**
    - With the claude record `{id:'claude', name:'Work', prefix:'claude-work', aliases:['claude']}`, `GET /v1/models` lists `claude-work/<model>` with `owned_by:'claude-work'` and `acp.account:'claude'`.
    - `POST /v1/chat/completions` with `model:'claude/opus'` reaches the `claude` service through the alias, and logs once at `info` a line matching `/reached the account now named .*Work.* through its old prefix/`. A second such request logs nothing more.
    - `model:'claude-work/opus'` with `acp.account:'claude-gone'` gets 404 `model_not_found` (Review Focus 2).
  - **`providerRoute.test.ts`:** a provider `{id:'opencode-k1', prefix:'opencode', label:''}` is reached by `model:'opencode/glm'` and by `acp.account:'opencode-k1'`, and its turn is recorded under `opencode-k1`.
  - **`catalog.test.ts`:** provider wire ids use the prefix, and `acp.account` is the key.
  - **`headlessWiring.test.ts`:** a disabled agent account's prefix and an extra account's alias on `platform:'linux'` both appear in `prefixOwners()` (Review Focus 4).
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/server.test.ts test/unit/providers/providerRoute.test.ts test/unit/providers/catalog.test.ts test/unit/engine/headlessWiring.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `complete()` reads `account` from `body.acp` and calls `resolveModel(composition.prefixOwners(), model, account)`. It then picks `providers.directory.find(owner.key)` or `composition.serviceOf(owner.key)` by `owner.kind`, and passes `target.model` on as today.
  - `sendModel` resolves the provider the same way.
  - `ModelCatalog.wireOf` and `publishedModelsOf` take `composition.prefixOf(adapter.id)`. `ProviderCatalog.wiresOf` takes the prefix from `directory.find(id)`.
  - `ModelNames` and the `server.models.*` state stay keyed by key.
  - The alias log goes through a `Set<string>` on `ServerContext`.
- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "List and route models by account prefix"`.

### Task 6: Adding, renaming and removing old prefixes for agent accounts

**Files:**
- Modify: `src/engine/control/ControlService.ts`
- Modify: `src/composition/headless.ts` (pass `owners` and `reservedBases`)
- Test: `test/unit/controlPage.test.ts`, or the `ControlService` tests in `test/unit/accounts.test.ts`, wherever `addAccount` is tested today

**Interfaces:**
- Consumes: `nameProblem`, `prefixFor`, `newAccountKey` and `aliasesAfterRename` (Task 1); `accountAdapter` (Task 4); `prefixOwners` and `reservedBases` (Task 5).
- Produces:
  - `ControlServiceOptions` gains `owners(): readonly PrefixOwner[]` and `reservedBases(): ReadonlySet<string>`.
  - `ControlSurface` gains:
    ```ts
    renameAccount(key: string, name: string): Promise<void>;  // rejects with the nameProblem message
    removeAccountAlias(key: string, alias: string): Promise<void>;
    ```
  - `addAccount(typeId, name)` accepts `''`.

- [ ] **Step 1: Write the failing tests.**
  - **Adding:**
    - With no records, `addAccount('claude', '')` stores `{id:'claude', name:'', prefix:'claude', aliases:[]}` under `agentAccounts.claude`.
    - On `win32`, a second `addAccount('claude', 'Work')` stores an id matching `/^claude-[a-z0-9]{6}$/` with `prefix:'claude-work'`.
    - A further `addAccount('claude', '')` rejects with `/already has a default account/`.
  - **Renaming:**
    - `renameAccount('claude', 'Work')`, when the extra is named `Team`, gives `name:'Work'`, `prefix:'claude-work'`, `aliases:['claude']`. It calls `refreshAgent('claude')` and `publishModels('claude')`, and calls neither `closeSessions` nor `restartAgent`.
    - `renameAccount('claude', '')` afterwards restores `prefix:'claude'` and `aliases:[]` (Review Focus 3).
  - **Removing the default:** `removeAccount` on the blank-named account leaves the other record's name and prefix untouched (no promotion).
  - **Removing an old prefix:** `removeAccountAlias('claude', 'claude')` empties the aliases. An unknown alias is a no-op.
  - **Off Windows:** with `platform:'linux'`, `renameAccount('claude', 'Work')` is allowed.
- [ ] **Step 2: Run the tests and see them fail.** Run the test file(s) above with `npx vitest run`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Each write replaces the one record inside `accountsKey(typeId)` in a single `writeConfig` call.
  - `typeIdOf(adapter)` gives the type of a key.
  - The add path's `accountAdded(accountAdapter(base, key, () => stored ?? pending))` lets the copy carry its name before it is stored.
- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "Rename agent accounts and allow a nameless default"`.

### Task 7: Adding, renaming and removing old prefixes for provider accounts

**Files:**
- Modify: `src/engine/providers/control.ts`
- Modify: `src/composition/headless.ts` (replace `takenIds` with `owners` and `reservedBases`)
- Test: `test/unit/providers/control.test.ts`, `test/unit/providers/controlAgentIds.test.ts`

**Interfaces:**
- Consumes: the Task 1 rules; `prefixOwners` and `reservedBases` (Task 5).
- Produces:
  - The deps `owners(): readonly PrefixOwner[]` and `reservedBases(): ReadonlySet<string>` replace `takenIds()`.
  - New methods:
    ```ts
    rename(id: string, label: string): Promise<ProviderOutcome>;
    removeAlias(id: string, alias: string): Promise<ProviderOutcome>;
    ```
  - `add(type, label, key)` accepts `label: ''` and stores `id: newAccountKey(idPrefix, keys)` and `prefix: prefixFor(idPrefix, label)`. The secret and `enabled` setting are stored under that id.

- [ ] **Step 1: Write the failing tests.**
  - **Adding:**
    - `add('opencode-go', '', key)` stores an id matching `/^opencode-[a-z0-9]{6}$/` with `prefix:'opencode'` and `label:''`, and the secret is saved under that id.
    - A second `add` with `''` gives `{ok:false}` and a message matching `/already has a default account/`.
  - **Renaming:**
    - `rename(id, 'Work')` gives `prefix:'opencode-work'` and `aliases:['opencode']`. It leaves the secret and the `enabled` setting under the same id and refreshes the catalog.
    - `rename(id, '')` restores the bare prefix.
    - A rename to a name whose prefix is another provider's alias gives `{ok:false}` with `/still reaches/`.
  - **`controlAgentIds.test.ts`:** a provider name whose prefix equals an agent account's prefix or alias is refused.
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/providers/control.test.ts test/unit/providers/controlAgentIds.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** through the existing `edit()` and `locked()` helpers. Re-run `nameProblem` inside the lock, as `add` does today.
- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "Rename provider accounts and allow a nameless default"`.

### Task 8: Dashboard

**Files:**
- Modify: `src/ui/messages.ts`, `src/ui/controlPage.ts`, `src/ui/render.ts`, `src/ui/page.ts`, `src/ui/attention.ts`
- Test: `test/unit/controlPage.test.ts`, `test/unit/sidebarRender.test.ts`, `test/unit/providers/providerRender.test.ts`, `test/unit/providers/controlPageProviders.test.ts`

**Interfaces:**
- Consumes: Tasks 6 and 7; `prefixFor` and `nameShapeProblem` (Task 1).
- Produces:
  - `AgentCardState` gains `prefix?: string` and `aliases?: string[]`. These are set on every added account, the primary included. `accountName` is set on every added account, and is `''` for the default.
  - `ProviderCardState` gains `prefix: string` and `aliases: string[]`.
  - `FromWebview` gains:
    ```ts
    | { type: 'renameAccount'; agentId: string; name: string }
    | { type: 'removeAccountAlias'; agentId: string; alias: string }
    | { type: 'renameProvider'; providerId: string; label: string }
    | { type: 'removeProviderAlias'; providerId: string; alias: string }
    ```
  - `AccountUi` and `ProviderUi` each gain `renameOpen?: ReadonlySet<string>` and `renameDrafts?: ReadonlyMap<string, string>`.
  - `defaultAccountName` and `defaultProviderName` are removed.
  - `accountNameProblem(name, used, typeName, hasDefault: boolean)` allows `''` unless `hasDefault` is true.
  - `accountIdPreview` and `providerIdPreview` return `prefixFor(base, name)`.

- [ ] **Step 1: Write the failing tests.**
  - **Render:**
    - An added account with `accountName:''` is labelled `Default`.
    - The add panel's name input starts with `value=""`, and its preview shows `claude/<model>` while it is empty.
    - Rendering an account with `aliases:['claude-personal']` shows `claude-personal/` with a remove button `data-action="removeAccountAlias"`.
    - Opening the rename panel shows the preview `claude-work/…` for the draft `Work`, and the note that the old prefix keeps working.
  - **`controlPage`:** `renameAccount` calls `control.renameAccount`, and a rejection lands in that card's error. `renameProvider` with a refused name sets that provider card's error. Both alias actions call through to their control methods.
  - **`attention.ts`:** a blank-named account's name shows as the type's display name, with no ` · `.
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/controlPage.test.ts test/unit/sidebarRender.test.ts test/unit/providers/providerRender.test.ts test/unit/providers/controlPageProviders.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The rename action sits in each account row's existing menu, following `DESIGN.md` and the compact account UI.
  - The rename panel reuses `renderNameField`.
  - The name field's caption: "Leave the name blank to make this the default account." It is shown only when the type has no default.
  - If the page bundle cannot import `src/core/accountNames.ts`, mirror `prefixFor` in `render.ts`, the way `slugOf` is mirrored today.
- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "Rename accounts and old prefixes on the dashboard"`.

### Task 9: VS Code client

**Files:**
- Modify: `src/hosts/vscode/requestMapping.ts`, `src/hosts/vscode/serverProvider.ts`, `src/hosts/vscode/modelMapping.ts`, `src/hosts/vscode/syncModels.ts`, `src/extension.ts`
- Test: `test/unit/serverProvider.test.ts`, `test/unit/extension.test.ts`, `test/unit/providers/vscodeProviders.test.ts`, `test/unit/providers/providerBody.test.ts`

**Interfaces:**
- Consumes: the wire fields from Task 5, the card fields from Task 8, and `accountVendor` from Task 4.
- Produces:
  - `bodyOf` and `providerBodyOf` add `acp.account: agentId` (the key) and keep `model: '<key>/<value>'`.
  - `bareModelValueOf(prefix, wireId)` is called with `model.owned_by`.
  - The provider list filters with `(model.acp?.account ?? model.owned_by) === agentId`.
  - In `extension.ts`, registrations are keyed by vendor: `Map<string /* vendor */, { agentId: string; registration: vscode.Disposable }>`, reconciled from each server state.

- [ ] **Step 1: Write the failing tests.**
  - **`providerBody.test.ts` and the agent body test:** `acp.account` equals the agent id passed in.
  - **`serverProvider.test.ts`:** a wire model `{id:'claude-work/opus', owned_by:'claude-work', acp:{account:'claude', …}}` is offered by the provider of `agentId:'claude'` with the bare value `opus`. A model with `acp.account:'claude-k1'` isn't offered by `claude`.
  - **`extension.test.ts`:**
    - A state in which the `claude` entry has `vendor:'Claude Agent · Work'` disposes the `Claude Agent` registration for `claude`, registers `Claude Agent · Work` for `claude`, and puts that vendor in the manifest sync.
    - A state in which an extra `claude-k1` has the base vendor `Claude Agent` registers it there.
    - Off `win32`, the primary's rename still re-registers.
- [ ] **Step 2: Run the tests and see them fail.** `npx vitest run test/unit/serverProvider.test.ts test/unit/extension.test.ts test/unit/providers/vscodeProviders.test.ts test/unit/providers/providerBody.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The initial registration loop reads `readAccounts` for every type: the primary on every platform, the extras on `win32` only. Each vendor is `accountVendor(vendorOf(typeId), record.name)`.
  - The relay `onState` handler reconciles every added agent entry (primary and extras) and every provider entry by `entry.vendor` and `entry.id`. It disposes a registration whose vendor is gone or now points at another key.
  - A base vendor with no account mapped to it stays unregistered.
  - `syncManifest` receives every registered vendor that isn't a base vendor.
- [ ] **Step 4: Run the tests and see them pass.** Same command, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -am "Follow account renames in the VS Code picker"`.

### Task 10: Documentation and full verification

**Files:**
- Modify: `README.md`, `CHANGELOG.md`

- [ ] **Step 1: Update `README.md`.** Explain account names, the nameless default, renaming, and that old prefixes keep working until they are removed.
- [ ] **Step 2: Add a `CHANGELOG.md` entry** under the next version. It covers:
  - accounts are stored under `agentAccounts.*` and `providerAccounts`, and the old keys are kept;
  - an account named `Default` on the bare prefix becomes nameless (the picker drops ` · Default`, and VS Code forgets that group's picked models once);
  - a first agent account with any other name now shows it in the picker;
  - renaming;
  - API version 3.
- [ ] **Step 3: Run the full checks.** `npm run typecheck`, then `npm run lint`, then `npm test`. Expected: all pass, with no new lint warnings.
- [ ] **Step 4: Check the server stays client-neutral.** `git --no-pager diff main -U0 -- src/core src/engine src/hosts/http src/composition src/main src/adapters | rg -i "^\+.*(vscode|copilot|picker)"`. Expected: no output.
- [ ] **Step 5: Commit.** `git commit -am "Document account names and the migration"`.
