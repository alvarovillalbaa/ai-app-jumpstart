# Five ways to start a real project

Use the [identity preview](index.html) offline with no account, token or API key. The full exercises below use a fresh template copy, Node 24.15.0 or a later 24.x release and the root application. For exercises 2–5, follow the [SQLite quickstart](../../README.md#start-locally) with disposable local data and an owner-scoped records token. Keep the token private. No chat model is required.

## 1. Scaffold a client portal

Enter **Café Atlas** into the offline preview. Inspect the proposed display name and the derived slug `cafe-atlas`. Supply `atlas-team` if the package needs a fixed ID. From the root of your new template copy, preview the actual changes.

```sh
npm run init:template -- --name "Café Atlas" --slug atlas-team
```

Inspect the file list before repeating the command with `--apply`. Review the diff, including the marked delivery log and both package files, then use `npm ci`. The real initializer checks your source and can skip unchanged files. Preserve your own project history.

## 2. Prepare repeatable onboarding data

Run the app locally. Point `APP_API_URL` at its loopback URL and configure `APP_API_TOKEN` privately for the same owner. Run `npm run seed:records` twice, sequentially. Open `/records` with that owner and compare the fixture titles.

**Expected result.** The same two sample records appear after the second run. A conflicting title with different content should stop the seed. Investigate the existing content before continuing. See [getting started](../getting-started.md).

## 3. Reconcile browser and CLI views

Create a synthetic handoff note in `/records`. With the same local owner, run `npm run app -- list`, find the note and copy its UUID. Run `npm run app -- get RECORD_UUID` with the actual ID. Compare the record ID, title and revision with the browser and the authenticated REST response from `GET /api/v1/records/{id}`.

**Expected result.** All three views refer to the same stored object. If a record is missing, check the API URL, owner, scopes and pagination before creating another one.

## 4. Recover a lost creation response

Prepare a valid example payload using the [record contract](../data-access.md). Generate a fresh UUID for this creation and substitute it in both commands below. Keep the input unchanged.

```sh
npm run app -- create ./record.json --key CREATION_UUID
npm run app -- creation CREATION_UUID
```

**Expected result.** The lookup returns the current record or a deleted locator for that owner. A retry of the original creation with the same input and key can recover the original response. Fetch the current revision before editing. A replayed creation result can be older.

## 5. Give a local tool read access to a record

Configure a compatible MCP client for the local `/api/mcp` Streamable HTTP endpoint using an owner-scoped read credential. Resolve `records:///UUID` for the synthetic note, replacing `UUID` with the real ID. Compare it with an authenticated REST read for that same owner. Use a second disposable owner to confirm the first owner's note stays inaccessible.

**Expected result.** A client can inspect the permitted note through a resource without a model turn. Do not copy tokens into tool arguments, screenshots or a repository. See the [MCP guide](../reference-mcp.md) and [testing guide](../testing.md).
