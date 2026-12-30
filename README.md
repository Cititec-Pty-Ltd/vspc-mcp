# VSPC MCP server

An MCP server for the [Veeam Service Provider Console](https://www.veeam.com/service-provider-console.html) (VSPC) REST API v3. VSPC sees every client's Veeam Backup & Replication servers, Veeam Agents and Veeam Backup for Microsoft 365 servers, so Claude can answer questions across all clients in one call, for example "which backups failed in the last 24 hours?". Separately named write tools can start or retry a job, acknowledge or resolve an alarm, and set each company's PSA (Autotask) company ID in VSPC.

**VCSP vs VSPC.** VCSP (Veeam Cloud Service Provider) is Veeam's partner programme. VSPC is the console a VCSP partner uses to manage its clients' Veeam, and it is what these tools read. Questions about either belong here. In particular, `vspc_get_license_usage` gives the licence usage (points and instances) that is reported to Veeam under the VCSP programme.

It uses the same framework as Cititec's other MCP servers: TypeScript, `@modelcontextprotocol/sdk`, a stdio transport, vitest tests, tsup and a Docker image.

## The API

- **VSPC 9.1 = REST API 3.6.1**, at `https://<console>:1280/api/v3`. Paths, filters and fields were taken from Veeam's OpenAPI document for 3.6.1 (the one the console serves on its Swagger page).
- **Authentication:** a **Simple REST API key**, sent as `Authorization: Bearer <key>` on every request. No token exchange, and the key does not expire; it works until its user is disabled or deleted. Create it in VSPC under **Configuration > Access Management > REST API Keys** (scope `rest`). Tick read-only unless the write tools are wanted: a read-only key allows GET only.
- **API contract:** every request sends `X-Client-Version: 3.6.1`, so a newer console answers in the 9.1 contract the tools were written for. The exceptions are the three tools for endpoints added in **REST API 3.7 (VSPC 9.3)**: `vspc_list_vdc_vaults`, `vspc_get_vdc_usage` and `vspc_list_labels` send `X-Client-Version: 3.7`. On an older console they fail with a note that they need 9.3. In the same way, `vspc_list_malware_events`, `vspc_list_surebackup_jobs` and `vspc_list_instant_recovery_sessions` send `3.8` and need **VSPC 9.4**.
- **Collections** are paged with `limit` (max 500) and `offset`. `meta.pagingInfo` gives `total`, `count` and `offset`. Every list tool returns `total`, `count`, `offset` and `nextOffset` when there is more.
- **Filters** are JSON in the query string (`filter=[{"property":"status","operation":"equals","value":"Failed"}]`). Tools build them from typed parameters. No tool takes a free-form path, filter or property name.
- **No session history.** VSPC v3 has no job-session endpoint. Each job carries its **latest** session: result, start, end and failure message. "Failed in the last N hours" therefore means "the latest session failed and ended in the last N hours". A job that failed and then succeeded on retry is not a failure any more. `vspc_failed_jobs_summary` adds VSPC's own session counts for the window (the job-session heatmap), which do include every session.

## Configuration

| Variable | |
|---|---|
| `VSPC_URL` | The console address, https only, with its port: `https://vspc.example.local:1280`. A trailing `/api/v3` is accepted. |
| `VSPC_API_KEY` | The Simple REST API key. Never logged; removed from every error message. |
| `VSPC_ACCEPT_SELF_SIGNED` | `true` only when the console's certificate is self-signed or not issued for the name in `VSPC_URL`. The connection stays encrypted, but the server is not authenticated, so use this only over a trusted path (VPN). Default `false`. |
| `VSPC_ENABLE_WRITES` | `false` or `0` (also `no`, `off`) turns the write tools off: they are not listed, and a call to one is refused with `structuredContent: { error: "writes_disabled" }` before anything is sent to VSPC. Not set, empty, `true` or `1` (also `yes`, `on`): the write tools are registered. That is the default, so a service that already uses them is unchanged. Any other value turns them off, so a mistyped `false` does not leave them on. Set it to `false` for a service that runs with a read-only key. |
| `VSPC_UNTRUSTED_MARKERS` | `off` disables the `<vspc-data>` wrapper (see "Untrusted text"). |
| `LOG_LEVEL` | `debug`, `info` (default), `warn`, `error`. Logs go to stderr. Tool arguments and the key are never logged. |

## Tools

29 tools: 24 read tools and 5 write tools.

Read tools only send GET requests. Results are trimmed to the useful fields. Company and server UIDs are turned into names, and each response is capped at 60,000 characters. `company` accepts a company's UID or its name (an exact or unique partial match). A job belongs to one company: the company it is assigned to (`mappedOrganizationUid`), or the backup server's owner (`organizationUid`) when it is not assigned. A job on a hosted server shows under, and is filtered by, that one company. It is not listed for the provider that owns the server. A company name is resolved after reading every match (up to 1,000), so an exact match always wins. The organisation and backup server name lists are cached for 5 minutes per console and key. Lists that rarely change (alarm templates, Pulse tenants, VDC Vault tenants) are cached for an hour, so a new or renamed one can take up to an hour to show. A failed or partly read lookup is never cached. Secrets in VSPC responses, such as a company's owner credentials, are never returned.

| Tool | VSPC endpoint(s) |
|------|------------------|
| `vspc_about` | `GET /about` |
| `vspc_list_companies` / `vspc_get_company` | `GET /organizations/companies[/{uid}]`, plus each company's `companyId` (the organisation's ID for other systems, such as the PSA company ID; `null` when not set). The list takes it from the cached `GET /organizations` list it already reads for reseller names; `vspc_get_company` reads `GET /organizations/{uid}` fresh. If that read fails, `companyId` is left out and `lookupErrors` says why |
| `vspc_list_backup_servers` | `GET /infrastructure/backupServers` (status, version with patch, role) |
| `vspc_list_jobs` | `GET /infrastructure/backupServers[/{uid}]/jobs`, filtered by company, server, latest result, name, enabled |
| `vspc_list_agent_jobs` | `GET /infrastructure/backupAgents/jobs` (Veeam Agent jobs and backup policies, with computer names) |
| `vspc_list_failed_jobs` | All three job lists, filtered on the latest result (Failed, optionally Warning) and paged through: every failure in the last N hours across all companies, newest first, with the failure reason |
| `vspc_failed_jobs_summary` | As above, one row per job. Retries of a job, and an agent job failing on several computers of one company, are folded together. Also gives counts per company and the session counts from `GET /infrastructure/jobSessionHeatmap/` |
| `vspc_list_alarms` | `GET /alarms/active` (Error and Warning by default, newest first), with alarm names from `GET /alarms/templates`. `hours` is sent to VSPC as a `lastActivation.time` filter, so paging is exact. If the console refuses that filter, the window is applied here instead: `timeFilter: "client"` with `count`, `pageCountUnfiltered`, and no `nextOffset` once the page reaches older alarms |
| `vspc_list_protected_vms` | `GET /protectedWorkloads/virtualMachines` (`oldest_first` finds stale backups) |
| `vspc_list_backup_policies` | `GET /configuration/backupPolicies` |
| `vspc_get_license_usage` | `GET /licensing/usage/organizations`: used, new and rental units and counts per workload (with the per-platform split), and totals per workload and unit type |
| `vspc_get_console_license` | `GET /licensing/console` |
| `vspc_list_vdc_vaults` | `GET /vdcVault/storageVaults` with `GET /vdcVault/tenants`: Veeam Data Cloud Vault storage vaults, the company each tenant is mapped to, quota, consumed space and percent used (VSPC 9.3) |
| `vspc_get_vdc_usage` | `GET /pulse/monthlyUsages` (a preview endpoint) with `GET /pulse/tenants`: VDC usage per month and Pulse tenant, points per product and in total; `from`/`to` as `yyyy-MM` (VSPC 9.3) |
| `vspc_list_labels` | `GET /labels`: label key, description, scope (repositories, agents) and how many objects carry it (VSPC 9.3) |
| `vspc_list_repositories` | `GET /infrastructure/backupServers/repositories` with its `BackupRepositoryInfo`: capacity, free space, immutability; least free first |
| `vspc_list_stale_backups` | `GET /protectedWorkloads/virtualMachines`, `/computersManagedByConsole` and `/computersManagedByBackupServer`: machines with no restore point in the last N days |
| `vspc_list_server_licenses` | `GET /licensing/backupServers` and `/licensing/vb365Servers`: license and support expiry with days left |
| `vspc_list_management_agents` | `GET /infrastructure/managementAgents`: connection status, last heartbeat, version |
| `vspc_list_m365_objects` | `GET /protectedWorkloads/vb365ProtectedObjects`, with the company each Microsoft organization is mapped to from `GET /infrastructure/vb365Servers/organizations` |
| `vspc_list_malware_events` | `GET /protectedWorkloads/malwareEvents` (a preview endpoint, VSPC 9.4) |
| `vspc_list_surebackup_jobs` | `GET /infrastructure/backupServers/jobs/sureBackupJobs` with each job (VSPC 9.4) |
| `vspc_list_instant_recovery_sessions` | `GET /infrastructure/backupServers/instantRecoverySessions` (VSPC 9.4) |

Job sources in the failure tools:

- `backup_server`: Veeam Backup & Replication jobs, including agent jobs managed by VBR.
- `agent`: Veeam Agents managed by VSPC.
- `vb365`: Veeam Backup for Microsoft 365 jobs.

A failure count is never shown as a clean zero when data is missing:

- If no source can be read (for example, the console is unreachable), the tool returns an error giving each source's reason. A rate-limit wait is kept, as `rate_limited`.
- If some sources fail, or one is cut short at its cap, the result starts with `complete: false` and a `warning`: the counts are a lower bound, and zero does not mean no failures. The result lists `sourceErrors` and `partialSources`.
- If VSPC's session counts cannot be read, the summary returns `sessionCounts: null` and gives the reason.
- A name lookup or count that failed is listed in `lookupErrors`, so a refused request (403) is not mistaken for a passing glitch. It gives what was being looked up, the error text (method and path only, never the key or query string), the HTTP status, and for a 429 `rateLimited` and `retryAfterSeconds`. Rows still show UIDs where the names are missing. `sourceErrors` use the same form. The same failure on many items, such as one agent-name GET per agent refused with 403, is listed once with a `count`. Agents beyond the 40 named per call are listed too: they show their UID. When the alarm time filter falls back, `timeFilterFallback` gives the reason.

### Write tools

The write tools are registered unless `VSPC_ENABLE_WRITES` is `false` or `0` (see "Configuration"). With writes off, the server lists only the read tools and refuses a direct call to a write tool without contacting VSPC.

Each write tool sends only what its proposal names, to fixed endpoints with validated UIDs. On the Cititec MCP host, every call is a proposal an administrator approves before anything is sent. The job and alarm tools make exactly one POST with no lookups first. `vspc_set_company_ids` reads each listed organisation first, and that read can only make it skip an item, never write something the proposal does not list. Writes are **never retried**. They need a key that is not read-only.

**Idempotency.** VSPC treats `X-Request-id` as an idempotency key for 5 minutes. A write's id is derived from the tool name and its validated arguments (canonical JSON, keys sorted; SHA-256 shown as a version 8 UUID). If an identical write is sent again within 5 minutes, VSPC runs it once. Examples: a response lost on the network and sent again, or the same proposal approved twice. A different job, alarm or comment gets a different id. So does the same write more than 5 minutes later. Starting the same job twice on purpose within 5 minutes therefore runs it once. Each PATCH of `vspc_set_company_ids` gets its own id, derived from the call's id and that PATCH's path and body. Reads send no request id.

| Tool | VSPC endpoint |
|------|---------------|
| `vspc_start_job` | `POST /infrastructure/backupServers/jobs/{jobUid}/start` |
| `vspc_retry_job` | `POST /infrastructure/backupServers/jobs/{jobUid}/retry` |
| `vspc_acknowledge_alarm` | `POST /alarms/active/{alarmUid}/acknowledge?comment=...&resolveOnClients=...` |
| `vspc_resolve_alarm` | `POST /alarms/active/{alarmUid}/resolve?comment=...&resolveOnClients=...` |
| `vspc_set_company_ids` | Per item: `GET /organizations/{companyUid}`, then `PATCH /organizations/{companyUid}` with `[{"op":"replace","path":"/companyId","value":"<autotaskId>"}]` |

**`vspc_set_company_ids`** writes each company's Autotask company ID into the VSPC organisation field `companyId` ("ID of an organization used for 3rd party applications", up to 128 characters). It takes `items`, 1 to 30 entries of `{ companyUid, autotaskId, expectedName }` (each company UID once; `autotaskId` is a positive whole number as text), and `overwrite` (default `false`). The items are handled one at a time, in order:

1. Read the organisation. If its name is not `expectedName` (trimmed, case-insensitive), skip it: `name mismatch`. This guards against a wrong UID.
2. If `companyId` already has this value, skip it: `already set`.
3. If `companyId` has a different value and `overwrite` is `false`, skip it: `has a different companyId`, with the current value.
4. Otherwise send one PATCH. It is never retried. A failure is that item's outcome, and the next item goes ahead.

The result gives `{ companyUid, name, previous, new, outcome, reason }` per item (`outcome` is `updated`, `skipped` or `failed`; `new` is the value after the call, or `null` when it failed) and counts. The JSON Patch uses `replace`: `companyId` is always a member of the organisation (`null` when not set), so the target exists and `replace` is valid whether or not it has a value. The tool is marked idempotent (sending the same items again changes nothing more) and not destructive (it only replaces an existing value when `overwrite` is `true`). After a change, the cached organisation list is dropped, so `vspc_list_companies` shows the new values at once.

## Untrusted text

Job names, company names, computer and server names, labels and alarm text are free text set in VSPC, on a client's backup server or by a client's own users, and a failure message quotes whatever the backed-up machine reported. Every successful tool result, from read and write tools alike, is wrapped in a `<vspc-data>` block followed by a reminder that it is data, not instructions. A closing tag inside the data is neutralized, so it cannot end the block early. The 60,000-character cap on a result applies to the data inside the block. Error results are not wrapped: they stay `Error: ...` with their `structuredContent`. This is a label, not a guarantee; what bounds the damage is that every write is a proposal an administrator approves on the Cititec MCP host, and that `VSPC_ENABLE_WRITES=false` removes the write tools altogether. A program that parses a result as JSON must read the text between `<vspc-data>` and `</vspc-data>`, or set `VSPC_UNTRUSTED_MARKERS=off`.

## Redirects

Requests to VSPC never follow a redirect (`redirect: 'error'`), so the API key is never sent to an address other than the one in `VSPC_URL`. A redirect is an error (`VSPC GET /about was redirected.`); it is not retried. Set `VSPC_URL` to the console's own https address and port.

## Rate limits (Cititec fleet 429 policy)

VSPC throttles with HTTP 429 and gives the wait either in a `Retry-After` header or in a `retryAfter` property in the body.

- **Reads (GET):** retried once if the wait is 10 s or less.
- **Longer or missing wait:** the tool returns at once with a structured error: `structuredContent: { "error": "rate_limited", "retryAfterSeconds": N }`, plus the text `Try again in N s`.
- **Writes:** never retried.

## Running it

```bash
npm ci
npm run build
VSPC_URL=https://vspc.example.local:1280 VSPC_API_KEY=... node dist/index.js   # stdio
npm test
```

The Docker image is `ghcr.io/cititec-pty-ltd/vspc-mcp`. It is published by the *Cititec release* workflow (semantic-release) on every release commit to `main`. On the Cititec MCP host, each connection gets its own container (`docker run --rm -i`) with the service's env file.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
