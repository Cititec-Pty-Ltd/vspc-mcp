# Changelog

Releases are cut by semantic-release from the commit messages on `main` (the
"Cititec release" workflow), which publishes the image to
`ghcr.io/cititec-pty-ltd/vspc-mcp`. Add an entry under Unreleased in the PR
that makes the change; it moves under the version number when that release is
cut.

## Unreleased

### Added

- **Eight read tools.** On any console: `vspc_list_repositories` (free space and
  immutability), `vspc_list_stale_backups` (machines with no recent restore
  point), `vspc_list_server_licenses` (expiry), `vspc_list_management_agents`
  (machines that stopped reporting in) and `vspc_list_m365_objects`. On VSPC 9.4
  (REST API 3.8): `vspc_list_malware_events`, `vspc_list_surebackup_jobs` and
  `vspc_list_instant_recovery_sessions`. None of them changes anything.

### Fixed

- `vspc_list_stale_backups` lists an old copy of a machine that is still backed up under the same name last, with
  `newerCopy`, and does not count it. `vspc_list_m365_objects` no longer shows the owner of a shared backup server as
  the company of a Microsoft organization that is not mapped. A 9.4 tool on an older console that answers with a web
  page now also says it needs 9.4.
- Rate-limit retry: the "asked us to slow down" log line shows the call without record IDs.

- **Stays on HTTP/1.1 with undici 8.** undici 8 uses HTTP/2 when the server offers
  it, which can fail a request sent as the console closes an idle connection.
- **Tool results are labelled as untrusted data.** Every successful result is
  wrapped in a `<vspc-data>` block followed by a notice that it is data, not
  instructions (job names, company names, alarm text and failure messages are
  free text written by other people). A closing tag inside the data is
  neutralized. The 60,000-character cap is unchanged and applies inside the
  block. Error results are unchanged. **A program that parses a result as JSON
  must now read the text inside the block**, or set
  `VSPC_UNTRUSTED_MARKERS=off`.
- **Redirects are refused.** Requests to VSPC use `redirect: 'error'`, so the
  API key is never sent again to a redirect target. A redirect gives the error
  "was redirected" and is not retried. A `VSPC_URL` that only worked through a
  redirect must be changed to the console's own address.
- **New `VSPC_ENABLE_WRITES`.** `false` or `0` removes the write tools: they
  are not listed and a direct call is refused (`writes_disabled`) before
  anything is sent. Not set, the write tools are registered as before.
- **Reads retry once after a network drop.** A read (GET) that times out or
  loses its connection (reset, broken pipe, socket closed, connect, header or
  body timeout) is tried once more after a 1 s pause; the error then ends
  "(tried twice)". A refused connection, a DNS failure or a certificate error
  is not retried, and writes are never retried.
- **One time budget per read.** Each attempt waits at most 20 s, and both
  attempts, any VSPC rate-limit wait and reading the response share one 45 s
  budget, so a read always answers within the MCP host's 60 s limit. A
  rate-limit wait that would run past the budget is not taken, and the second
  attempt only starts with at least 5 s left.
- The response body is read inside the attempt, so a connection that stalls
  after the headers arrive is retried too.

## 1.3.0 (4 December 2026)

- New write tool `vspc_set_company_ids`: sets each listed organisation's
  `companyId` (its Autotask company ID), reading it first and skipping any
  item that no longer matches.
- Company reads (`vspc_list_companies`, `vspc_get_company`) include
  `companyId`.

## 1.2.1 (3 December 2026)

- A console without VDC Vault reports that as a note, not an error.

## 1.2.0 (3 December 2026)

- Reads VDC Vault storage vaults, monthly VDC usage and labels (REST API
  3.7): `vspc_list_vdc_vaults`, `vspc_get_vdc_usage`, `vspc_list_labels`.
- VDC usage is not narrowed when the tenant list is only partly read.
- Rarely changing lists are cached for an hour.

## 1.1.0 (20 November 2026)

- Findable as VCSP (Veeam Cloud Service Provider) as well as VSPC.
- Failure tools never report a clean zero when a source could not be read.
- A failed lookup keeps why it failed (HTTP status, rate limit, network)
  instead of a fixed message.
- Every fallback to a UID is reported, including agent names.

## 1.0.0 (20 November 2026)

First release: a read-mostly MCP server for Veeam Service Provider Console
9.1 (REST API v3) covering companies, backup servers, jobs and failures,
protected VMs, agents, alarms, licensing and backup policies, with write tools
for acknowledging and resolving alarms and starting or retrying jobs.

- A failed or incomplete name lookup keeps the UID.
- Alarm paging stays right with the hours filter.
- A write's `X-Request-id` comes from the tool and its arguments, so a repeat
  within 5 minutes is the same request.
- Jobs are filtered by their effective company only (the mapped company
  first).
- Licence usage keeps and totals new and rental units.
- Company names are resolved over every match and cached for 5 minutes.
- Sends `X-Client-Version` 3.6.1, and on HTTP 429 reads `retryAfter` from
  VSPC's `errors[]`.
