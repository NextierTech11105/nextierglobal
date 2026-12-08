# Nextier integrations

The pieces an operating agent needs to run one client's workspace: Signal House with a lock on every write, estate enrichment from public record, a walled data lake per client, a one-command onboarding, and a content plan that uses every asset.

Everything here is agnostic. A client is one slug (`--tenant my-client`), and that slug is the only thing that changes between installs. No client name, account id, phone number or key is in this repository, and a test fails the build if one appears.

```
Source  ->  Enrich  ->  Client lake  ->  Skip trace  ->  Draft text  ->  Approved send  ->  Conversation
 list      public       one walled       a person's      draft only      a person's
           record       database         press                           press
```

Nothing in this folder sends a text, runs a trace, buys a number or posts on its own. It prepares, checks and records. A person approves.

## Start

- Node 18 or newer. No packages to install.
- `psql` (the PostgreSQL client) for the lake commands only.
- Run every command from this folder: `cd integrations`.
- Run the tests: `node --test`

## Tenants, and where secrets live

Each tenant has one file, `tenant.json`, written by the onboarding command. It holds no secret. It holds the *names* of the environment variables its secrets are read from:

| What | Variable | Used by |
|---|---|---|
| The tenant's Signal House key | `SIGNALHOUSE_API_KEY_<SLUG>` | `signalhouse/cli.mjs` |
| The tenant's lake address | `LAKE_URL_<SLUG>` | `lake/load.mjs`, `lake/isolation.mjs` |
| A login that may create databases | `PG_ADMIN_URL` | `lake/provision.mjs`, onboarding |
| The password to give a new tenant login | `LAKE_ROLE_PASSWORD` | `lake/provision.mjs`, onboarding |

`<SLUG>` is the slug in upper case with hyphens as underscores (`my-client` becomes `MY_CLIENT`). Keys are read from the environment, passed in memory, and never written to a file, a log or an error message.

Tenant files, runbooks and the registry name real clients, so they are written to a private folder: `--out <folder>`, or `NEXTIER_TENANTS_DIR`, or by default `integrations/tenants-local/`, which git ignores. This repository is public. Do not commit them here.

## 1. Signal House (`signalhouse/`)

### An agent that speaks MCP

Signal House runs its own MCP server. An agent that supports remote MCP servers connects to it directly and signs in with OAuth, with no key to copy:

- Server: `https://mcp.signalhouse.io/mcp`
- Discovery: `node signalhouse/cli.mjs discover` prints the authorization, token and registration endpoints (OAuth 2.1, PKCE, dynamic client registration).
- Docs: https://docs.signalhouse.io/mcp

### The command line

For a client that cannot do OAuth, the same server takes a Signal House API key as a bearer token. This command line does that, one tenant at a time:

```
node signalhouse/cli.mjs verify --tenant <slug>              numbers + wallet, the two reads that prove the connection
node signalhouse/cli.mjs tools  --tenant <slug>              every tool, marked read / write / send
node signalhouse/cli.mjs call list_campaigns --tenant <slug>
node signalhouse/cli.mjs call get_message_status --tenant <slug> --args '{"messageId":"..."}'
```

The OAuth sign-in itself is not built into this command line. It uses a key.

### Reads, writes, sends

| Kind | Examples | What happens |
|---|---|---|
| read | `list_numbers`, `get_wallet_balance`, `get_campaign_status`, `get_fee_schedule` | Runs at once |
| write | `purchase_number`, `register_brand`, `create_campaign`, anything not on the read list | Stored, shown, and run only by `confirm` |
| send | `send_sms`, `send_mms`, approving an AI agent's held reply | A write, plus the rules below |

A tool the server adds later is treated as a write until it is put on the read list.

A write goes like this:

```
$ node signalhouse/cli.mjs call send_sms --tenant <slug> --args-file text.json
NOT RUN. Waiting for a person.
{ "tool": "send_sms", "from": "...", "to": "...", "text": "...", "segments": 1, "cost": 0.0065, ... }
To approve this one call (good until ...):
  node signalhouse/cli.mjs confirm 3f9a1c0b7d2e --tenant <slug> --approved-by "<your name>"
```

- Writes are locked unless `SIGNALHOUSE_WRITES=on`. As installed it is off.
- One approval runs one call, once, within 15 minutes, for the tenant it was made for.
- A send also needs `"sends": "on"` in the tenant's file, exactly one recipient, a sender number listed in the tenant's file, and copy with no banned word. A list of recipients is refused: bulk sends do not go from here.
- Some Signal House tools answer with their own preview and `confirmToken`. This command line never confirms those for you. A person asks again with the token, and approves again.
- A call that names another tenant's group, subgroup or number is refused before anything leaves the machine.

Texts to leads belong in the workspace's own send path, where the opt-out list, the line the conversation is on and the message ledger are. A text sent from this command line passes Signal House's checks only. Keep `sends` off unless you mean a single hand-approved text.

### The log

Every write leaves lines in `.atlas/log/signalhouse-YYYY-MM.jsonl` (git ignores it): `asked`, then `approved` written *before* the call goes out, then `done` or `failed`. Each line carries the tenant, the campaign, the sender, the recipient, the cost, the message id and who approved it. A locked or refused attempt is logged too.

### AI agents

The Signal House AI Agents API (profiles, channels, deployments, number bindings, pauses, the held-replies queue, tools, knowledge) goes through the same lock. Reference: https://docs.signalhouse.io/agents

```
node signalhouse/cli.mjs agents GET /agent/profiles --tenant <slug>
node signalhouse/cli.mjs agents GET /agent/drafts --tenant <slug> --query '{"status":"pending"}'
node signalhouse/cli.mjs agents plan --tenant <slug> --spec agent.json      the ordered calls to build an agent; calls nothing
node signalhouse/cli.mjs agents POST /agent/profiles --tenant <slug> --body-file profile.json      waits for confirm
```

- A new agent is created with `sendAuthority: "review"`: every reply is held for a person.
- `"autopilot"` is refused unless `SIGNALHOUSE_ALLOW_AUTOPILOT=on`. Leave it off.
- Approving a held reply sends it, so it needs the tenant's `sends` on.
- Binding a number makes the agent answer **every** inbound text on that number. If another system already answers that number, decide which one does before you bind.
- The agent's system prompt is the tenant's own. Put it in a private file and name it in the spec as `systemPromptFile`. A webhook secret never goes in a spec file.

## 2. Estate enrichment (`estate/`)

```
node estate/run-estate.mjs --tenant <slug> --address "<street address>" --borough Queens --out record.json
```

One record per property. Each stage either ran or says what it is waiting for:

| Stage | Source | Cost | How |
|---|---|---|---|
| Address to tax lot (BBL) | NYC PLUTO `64uk-42ks` | none, no key | automatic |
| Deeds, mortgages, parties | NYC ACRIS master `bnx9-e6tj`, legals `8h5j-fqxa`, parties `636b-3b5g`, joined on `document_id`; labels from the city's code table `7isb-wh4c` | none, no key | automatic |
| The court file | NY WebSurrogates | none | **manual**, see below |
| Ranked phones | a skip trace someone already ran, saved to a file (`--trace`) | the trace is a person's press | reads the file |
| First text | the tenant's opener (`outreach.opener` in its file) | none | a draft, never sent |

**Coverage.** PLUTO and ACRIS cover the five boroughs only. An address in Nassau, Suffolk or anywhere else comes back `not in NYC records`. It is never matched to the nearest thing.

**Two lots at one address** comes back `more than one lot` with the candidates. Say the borough or the ZIP. A lot is never picked by guess.

### The court file is a manual step

WebSurrogates (https://websurrogates.nycourts.gov) has no public API, and this toolkit does not fetch it. It does the clerical work on both sides of the one manual step:

```
node estate/run-estate.mjs worklist --in names.csv --out worklist.csv
```

1. `names.csv` has `name` (or `last`, `first`), `county`, and optionally `file_number` and `ref`. Out comes one row per search with the court's name and blank columns.
2. A person, or an agent driving a browser, opens the site, searches that county's court by name or file number, reads the file, and types what it says: estate found or not, file number, probate or administration, date of death, executor or administrator, whether letters are issued and who can sign, heirs with relationship and address, the estate's attorney, the next step, the blocker. Set `checked` to `Y` only when the file was read.
3. Pass the filled sheet back: `--surrogate worklist.csv --ref <row ref>`.

A row with `checked` not `Y` is "not checked". It is never read as "no estate". A date in the wrong format or a missing file number marks the row "needs a second look" and keeps it.

### Relatives

`--relatives relatives.json --friends friends.json`. Each relative is marked **"Facebook friend match"** or **"not found in friends"**. The friends list is the connected account's friends only, so the record never says a person is not on Facebook. With no friends file the mark is "not checked".

### Disagreements are flagged, never smoothed over

Each source keeps its own value under its own name. Nothing is merged into one "owner" field, so a source value is never overwritten.

| Flag | Means |
|---|---|
| `OWNER_NAME_DIFFERS` | PLUTO's owner and the last deed's buyer share no name |
| `FREE_AND_CLEAR_AND_PRE_FORECLOSURE` | the lead source claims both on one record |
| `FREE_AND_CLEAR_BUT_MORTGAGE_ON_RECORD` | claimed clear, but ACRIS shows a mortgage with no satisfaction (a count, not a title search) |
| `DECEDENT_NOT_ON_TITLE` | the named decedent is on neither the deed nor PLUTO |
| `NO_LETTERS_YET` | an estate file exists but nobody can sign yet |
| `NO_MOBILE`, `NO_LINE_MAY_BE_CONTACTED`, `NO_PHONE_FOUND` | what the trace did and did not give |
| `DRAFT_NEEDS_FIXING` | the draft breaks a rule below |

### The draft

Permission first. The first text asks whether it is okay to text, and nothing else. A draft is rejected for approval if it names the person's situation, carries a link, uses a banned word, has no question, has no opt-out, or runs past one segment. Phones are ranked with a line that may be contacted first, mobile first, then the vendor's own rank. A Do Not Call line and the line of someone who has died stay on the list, at the bottom, marked.

## 3. The lake (`lake/`)

One database per tenant. Three layers keep tenants apart:

1. A tenant's login can connect to its own database and no other.
2. Every row carries the tenant slug, and a CHECK pins it to that database's tenant. A row tagged for someone else cannot be stored there, even by mistake.
3. The tenant login can read and add. It cannot change or delete. A record that changed is stored as a new version beside the old one.

```
node lake/provision.mjs --tenant <slug>                  what it would do
node lake/provision.mjs --tenant <slug> --go             the database (if missing), the login, the schema
node lake/load.mjs --tenant <slug> --file records.jsonl          count only
node lake/load.mjs --tenant <slug> --file records.jsonl --go     load
node lake/isolation.mjs --tenants <slug-a>,<slug-b>      prove the wall; prints ISOLATION_OK
```

- If the tenant's database already exists (a copy of your master lake, made by your own lake tooling), `provision` adopts it: it adds the `atlas` schema and the login, and leaves the data and everyone else's access as they were.
- The loader refuses a record tagged for another tenant before it reaches the database, counts it, and says why. The same file twice changes nothing.
- `load --go` refuses an onboarded tenant whose wall has not been proven.
- The proof uses only the tenants' own logins. Its one write is expected to be refused and is rolled back.

Known limit: on a shared cluster, a login can see the *names* of the other databases. Tenant logins are for the loader. A client who is handed direct database access gets a cluster of their own.

## 4. Onboarding a client (`onboarding/`)

```
node onboarding/onboard.mjs --tenant <slug> --workspace "<name>" --owner "<name>" \
     --capacity <agent|wholesaling|fix-and-flip> --lead-source <lake|reapi-block|tracerfy-list|csv> \
     --counties "<County>,<County>" --states <ST> [--sender <number>] \
     [--social "instagram:<handle>,facebook:<page>"] [--out <private folder>] [--go]
```

Without `--go` it prints the twelve steps and writes nothing. With `--go` it:

- writes `tenant.json`, `atlas-rules.json` (what the agent may do for this tenant, and only this tenant) and `RUNBOOK.md`
- adds one line to `registry.jsonl`: tenant, owner, capacity, lake id, Signal House group, date
- provisions the tenant's lake and proves its wall against every tenant already in the registry, when `PG_ADMIN_URL` and `LAKE_ROLE_PASSWORD` are set
- makes the two Signal House reads, when the tenant's key is set

It never buys, registers, traces, texts or posts. The runbook lists those as the owner's presses, with the command for each. Running it again updates the same tenant and keeps the first date. A slug that belongs to another owner is refused.

`onboarding/example/` is the output for a made-up tenant, so you can see the shape.

### The checklist the agent runs (the owner approves each step)

1. Workspace name
2. Capacity: agent, wholesaling, fix-and-flip
3. Lead source: our lake, a Real Estate API block, a Tracerfy list, or the client's own file
4. Enrichment counties and states
5. Signal House sender number
6. Facebook and Instagram accounts to link

### Social, per tenant

- Monday: deal story. Wednesday: owner education. Friday: market signal.
- Every post is prepared and scheduled as a draft. Nothing goes live until the owner presses publish.
- A hand raise in comments or messages reaches the owner the same hour, with a drafted reply.
- A channel the agent cannot read is reported as unread, never as quiet.

## 5. Use every asset (`content/`)

```
node content/squeeze.mjs --tenant <slug> --assets assets.csv --made derivatives.csv --out plan.json
```

| Asset | Becomes |
|---|---|
| podcast | clips, quotes, reel scripts, posts |
| video | stills, captions, shorts |
| document | posts, carousels, checklists |
| space | clips, quotes, posts |
| image | posts, carousels |

It lists what exists, what is still to prepare, and every asset with nothing made from it. Each item is a draft for the owner to publish. The map is `content/map.json`.

## Tests

`node --test` runs everything. The tests use made-up people, a made-up lot, and stand-ins for Signal House and NYC Open Data, so they run offline. Two tests need a real Postgres and run when `PG_ADMIN_URL` is set. The repository workflow starts one on every pull request: it creates throwaway tenants, proves the wall both ways, onboards a new test tenant with the real command, and removes them.

## What this does not do

- It does not sign in with OAuth. An MCP-capable agent does that itself. The command line uses a key.
- It does not run a skip trace. It reads a result a person already paid for.
- It does not fetch the court site.
- It does not cover property outside New York City.
- It does not send, buy or post without a person's approval, and has no switch that makes it.
