# Example Realty: onboarding runbook

Tenant `example-tenant` · owner Pat Example · capacity agent · onboarded 2026-01-02

This page names a client. Keep it in the private folder it was written to.

## What was chosen

|  |  |
| --- | --- |
| Lead source | our own data lake, sized for the tenant's counties |
| Counties | Queens, Kings |
| States | NY |
| Lake | database `example_tenant_lake`, login `example_tenant_atlas`, address in `LAKE_URL_EXAMPLE_TENANT` |
| Signal House | the tenant's own account, key in `SIGNALHOUSE_API_KEY_EXAMPLE_TENANT` |
| Sender number | 15550100001 |
| Social | instagram examplerealty, facebook Example Realty |

## Steps

| # | Step | Who | Cost | State | Command |
| --- | --- | --- | --- | --- | --- |
| 1 | Confirm the answers with the owner: workspace name, capacity, lead source, counties and states, sender number, social accounts | Atlas asks, owner approves | none | done |  |
| 2 | Tenant record and tag | this command | none | done | `node onboarding/onboard.mjs --tenant example-tenant ... --go` |
| 3 | The tenant's lake: a copy of the master cut to its counties (your lake tooling), then its walled schema and login | this command | none | waiting: PG_ADMIN_URL and LAKE_ROLE_PASSWORD are not set | `node lake/provision.mjs --tenant example-tenant --go` |
| 4 | Prove the wall BEFORE the first lead is loaded | this command | none | waiting: the lake is not provisioned yet | `node lake/isolation.mjs --tenants example-tenant,<another tenant>` |
| 5 | Signal House on the tenant's OWN account: its key goes in the secret store, then two reads | owner supplies the key | none | waiting: the key is not in SIGNALHOUSE_API_KEY_EXAMPLE_TENANT | `node signalhouse/cli.mjs verify --tenant example-tenant` |
| 6 | Signal House registration: subgroup, brand, numbers, campaign | owner's press, one at a time | the account's own prices: read get_fee_schedule first | waiting: owner | `node signalhouse/cli.mjs call <tool> --tenant example-tenant  (then confirm)` |
| 7 | Build the list from: our own data lake, sized for the tenant's counties | owner approves the size | none from the lake; a provider list is priced by the provider | waiting: owner |  |
| 8 | Enrich: public record, then the court file (manual read), then load into the tenant's lake | Atlas, owner approves | none | waiting: list | `node estate/run-estate.mjs --tenant example-tenant --address "<address>"  ->  node lake/load.mjs --tenant example-tenant --file records.jsonl --go` |
| 9 | Skip trace on the tenant's own key | owner's press | per hit: read the balance and the price before the press | waiting: owner |  |
| 10 | First text: a draft per record. Approved and sent from the workspace, never from here | owner's press | per segment | waiting: owner |  |
| 11 | Register the tenant with Atlas: hand it atlas-rules.json | owner | none | done |  |
| 12 | Social: link instagram examplerealty, facebook Example Realty; drafts on Monday, Wednesday, Friday | Atlas drafts, owner publishes | none | waiting: owner | `node content/squeeze.mjs --tenant example-tenant --assets assets.csv` |

## The wall

Not proven yet (the lake is not provisioned yet). `lake/load.mjs` refuses to load this tenant until it is.

## Switches (all off as installed)

| Switch | Where | Turns on |
| --- | --- | --- |
| `SIGNALHOUSE_WRITES=on` | environment | asking for a Signal House change. Each one still needs its own approval. |
| `signalhouse.sends: "on"` | this tenant's file | a single approved text from the command line. One recipient per call. |
| `SIGNALHOUSE_ALLOW_AUTOPILOT=on` | environment | an AI agent that texts with nobody approving. Leave it off. |

## Social

- Monday: deal story
- Wednesday: owner education
- Friday: market signal
- Every post is a draft until the owner presses publish.
- A hand raise in comments or messages reaches the owner the same hour, with a drafted reply.
- A channel that cannot be read is reported as unread, never as quiet.
