import type { Api, Page } from '../client.js';
import type { FilterExpression } from '../types.js';
import { VspcApiError } from '../types.js';
import { JOB_SOURCES, RESULT_STATUSES, companyFilter, findFailedJobs, groupFailures, jobBelongsTo, jobCompanyFilter, jobCompanyUid, statusFilter } from './jobs.js';
import type { FailedJobsResult, JobSource } from './jobs.js';
import { LookupLog, Names, SLOW_CACHE_TTL_MS, agentNames, cachedAll, cachedValue, companyIdOf, errorInfo, nameOrUid, resolveCompany } from './lookups.js';
import type { ErrorInfo } from './lookups.js';
import type { ParamSpec, ReadSpec } from './spec.js';
import { InputError, hoursAgo, oneLine, pick, timeOf } from './shared.js';

// --- Shared parameters ------------------------------------------------------------------------

export const COMPANY: ParamSpec = {
  type: 'string',
  maxLength: 200,
  description: 'Company (client) as its VSPC UID or its name (exact, or a unique part of it). Leave out for every company.',
};
export const LIMIT: ParamSpec = { type: 'int', min: 1, max: 500, default: 100, description: 'Page size (VSPC maximum 500).' };
export const OFFSET: ParamSpec = { type: 'int', min: 0, max: 1_000_000, default: 0, description: 'Items to skip (for the next page).' };
export const NAME: ParamSpec = { type: 'string', maxLength: 200, description: 'Only items whose name contains this text (case-insensitive).' };

const JOB_STATUSES = [
  'Unknown', 'None', 'Idle', 'Success', 'Warning', 'Failed', 'Running', 'Starting', 'Stopping', 'Enabling', 'Disabling',
  'WaitingTape', 'WaitingRepository',
] as const;
const AGENT_JOB_STATUSES = ['Unknown', 'None', 'Success', 'Warning', 'Failed', 'Starting', 'Running', 'Stopping'] as const;
const SERVER_STATUSES = ['Unknown', 'Healthy', 'Warning', 'Inaccessible'] as const;
const ALARM_STATUSES = ['Error', 'Warning', 'Info', 'Acknowledged', 'Resolved', 'Unknown'] as const;
const COMPANY_STATUSES = ['Active', 'Disabled', 'Unknown'] as const;

function nameFilter(value: unknown): FilterExpression[] {
  return typeof value === 'string' ? [{ property: 'name', operation: 'contains', collation: 'ignorecase', value }] : [];
}

export async function companyOf(api: Api, args: Record<string, unknown>): Promise<{ uid: string; name?: string } | undefined> {
  return typeof args.company === 'string' ? resolveCompany(api, args.company) : undefined;
}

export function paging(p: { total: number; count: number; offset: number }) {
  const next = p.offset + p.count;
  return { total: p.total, count: p.count, offset: p.offset, ...(next < p.total ? { nextOffset: next } : {}) };
}

const JOB_FIELDS = [
  'type', 'status', 'isEnabled', 'scheduleType', 'lastRun', 'lastEndTime', 'lastDuration', 'avgDuration', 'transferredData',
  'destination', 'targetType', 'retentionLimit', 'retentionLimitType', 'bottleneck',
] as const;

/** License usage figures per workload (CurrentLicenseUsageWorkload, REST API 3.6.1). */
const USAGE_FIELDS = ['usedUnits', 'newUnits', 'rentalUnits', 'usedCount', 'newCount', 'rentalCount'] as const;
type UsageField = (typeof USAGE_FIELDS)[number];

/** Most jobs read for one company in vspc_list_jobs (it pages them here; see there). */
const MAX_COMPANY_JOBS = 5_000;

/**
 * What a failure result covers, put first in the output. When a source could
 * not be read (or was cut short), `complete` is false and `warning` says the
 * counts are a lower bound, so a zero is never read as "no failures".
 */
function coverage(r: FailedJobsResult): Record<string, unknown> {
  if (r.complete) return { complete: true };
  const missing = r.sourceErrors.map((e) => e.source);
  const parts = [
    missing.length ? `could not read ${missing.join(', ')}` : '',
    r.partialSources.length ? `read only part of ${r.partialSources.join(', ')}` : '',
  ].filter(Boolean);
  return {
    complete: false,
    warning: `INCOMPLETE: ${parts.join('; ')}. The counts below cover only what was read: they are a lower bound, and zero does not mean no failures.`,
    ...(r.sourceErrors.length ? { sourceErrors: r.sourceErrors } : {}),
    ...(r.partialSources.length ? { partialSources: r.partialSources } : {}),
  };
}

/** The failure path's lookup errors, plus any of this tool's own. */
function lookupErrorsOf(r: FailedJobsResult, log?: LookupLog): Record<string, unknown> {
  const all = [...(r.lookupErrors ?? []), ...(log?.report().lookupErrors ?? [])];
  return all.length ? { lookupErrors: all } : {};
}

/** X-Client-Version for the endpoints added in REST API 3.7 (VSPC 9.3): VDC Vault, VDC usage, labels. */
const API_3_7 = '3.7';

/** An endpoint added in a later REST API, refused by an older console (400/404), gets a hint saying why. */
export async function needsApi<T>(p: Promise<T>, apiVersion: string, vspcVersion: string): Promise<T> {
  try {
    return await p;
  } catch (err) {
    // An older console may also answer an unknown path with its web page instead of an error.
    if (err instanceof VspcApiError && (err.httpStatus === 400 || err.httpStatus === 404 || err.message.includes('the response is not JSON'))) {
      throw new VspcApiError(
        `${err.message}. This tool needs VSPC REST API ${apiVersion} (VSPC ${vspcVersion} or later); check the console version with vspc_about.`,
        err.httpStatus,
        err.vspcCode
      );
    }
    throw err;
  }
}

const needs37 = <T>(p: Promise<T>) => needsApi(p, API_3_7, '9.3');

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
function monthArg(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !MONTH.test(value)) throw new InputError(`${name} must be a month as yyyy-MM (example: 2026-11).`);
  return value;
}

const GIB = 1024 ** 3;
export const gib = (bytes: unknown) => (typeof bytes === 'number' ? Math.round((bytes / GIB) * 10) / 10 : undefined);

/** Rows in vspc_failed_jobs_summary (Failed rows sort first; byCompany always counts every row). */
const MAX_SUMMARY_ROWS = 120;

// --- Tools ------------------------------------------------------------------------------------

export const READ_SPECS: ReadSpec[] = [
  {
    name: 'vspc_about',
    kind: 'read',
    description:
      'Veeam Service Provider Console version and installation details (server version, current Veeam Agent and management agent versions). A cheap first call to check the connection and key.',
    params: {},
    run: async (_args, api) =>
      pick(await api.get('/about'), [
        'serverVersion', 'installationId', 'installationDate', 'actualVawVersion', 'actualValVersion', 'actualVamVersion',
        'windowsManagementAgentVersion', 'linuxManagementAgentVersion', 'macManagementAgentVersion',
      ]),
  },
  {
    name: 'vspc_list_companies',
    kind: 'read',
    description:
      'Companies (clients) managed in VSPC, sorted by name: UID, name, status, and companyId (the organisation\'s ID for other systems, e.g. the PSA company ID; null when not set). Use a UID or name from here as `company` in the other tools.',
    params: {
      name: NAME,
      status: { type: 'string', enum: COMPANY_STATUSES, description: 'Only companies with this status.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const filter = nameFilter(args.name);
      if (args.status) filter.push({ property: 'status', operation: 'equals', value: args.status });
      const p = await api.page('/organizations/companies', {
        filter,
        sort: [{ property: 'name', direction: 'ascending' }],
        limit: args.limit as number,
        offset: args.offset as number,
      });
      const log = new LookupLog();
      // One cached organisation list gives both the reseller names and each company's companyId.
      const lookup = 'organisation list (reseller names, companyId)';
      const orgs = await log.safely(lookup, new Names(api).organizationRecords());
      const missing = orgs ? p.items.filter((c) => typeof c.instanceUid === 'string' && !orgs.has(c.instanceUid.toLowerCase())).length : 0;
      if (missing > 0) {
        log.record(lookup, new Error(`${missing} of these companies are not in the organisation list read (it may be incomplete or out of date); their companyId is left out`));
      }
      return {
        ...log.report(),
        ...paging(p),
        companies: p.items.map((c) => {
          const uid = typeof c.instanceUid === 'string' ? c.instanceUid.toLowerCase() : '';
          const reseller = typeof c.resellerUid === 'string' ? orgs?.get(c.resellerUid.toLowerCase())?.name || c.resellerUid : undefined;
          return {
            ...pick(c, ['instanceUid', 'name', 'status']),
            // Left out (not null) when the organisation list could not be read (lookupErrors says why)
            // or does not have this company, so a missing value is never shown as "not set".
            ...(orgs?.has(uid) ? { companyId: orgs.get(uid)!.companyId } : {}),
            ...(reseller ? { reseller } : {}),
          };
        }),
      };
    },
  },
  {
    name: 'vspc_get_company',
    kind: 'read',
    description:
      'One company: status, reseller, subscription plan, services enabled for it (owner credentials are never returned), and companyId (the organisation\'s ID for other systems, e.g. the PSA company ID; null when not set).',
    params: { company: { ...COMPANY, required: true, description: 'Company UID or name.' } },
    run: async (args, api) => {
      const { uid } = (await companyOf(api, args))!;
      const log = new LookupLog();
      const [c, org] = await Promise.all([
        api.get<Record<string, unknown>>(`/organizations/companies/${uid}`),
        // companyId is on the organisation, not the company; read fresh, not from the cached list.
        log.safely('companyId', api.get<{ companyId?: unknown }>(`/organizations/${uid}`)),
      ]);
      const { ownerCredentials: _hidden, _embedded: _e, ...rest } = c ?? {};
      return { ...log.report(), ...rest, ...(org !== undefined ? { companyId: companyIdOf(org) } : {}) };
    },
  },
  {
    name: 'vspc_list_backup_servers',
    kind: 'read',
    description:
      'Veeam Backup & Replication servers managed by VSPC, across every client: name, company, version (with patch), role, and status (Healthy, Warning, Inaccessible).',
    params: {
      company: COMPANY,
      name: NAME,
      statuses: { type: 'string_list', enum: SERVER_STATUSES, maxItems: 4, description: 'Only servers with one of these statuses, e.g. ["Inaccessible","Warning"].' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const filter = nameFilter(args.name);
      if (company) filter.push(companyFilter(['organizationUid'], company.uid));
      if (args.statuses) filter.push(statusFilter('status', args.statuses as string[]));
      const p = await api.page('/infrastructure/backupServers', {
        filter,
        sort: [{ property: 'name', direction: 'ascending' }],
        limit: args.limit as number,
        offset: args.offset as number,
      });
      const names = new Names(api);
      const log = new LookupLog();
      const orgs = await log.safely('company names', names.organizations());
      return {
        ...log.report(),
        ...paging(p),
        backupServers: p.items.map((s) => ({
          ...pick(s, ['instanceUid', 'name']),
          company: nameOrUid(orgs, s.organizationUid),
          ...pick(s, ['status', 'displayVersion', 'version', 'backupServerRoleType', 'inHighAvailabilityCluster']),
        })),
      };
    },
  },
  {
    name: 'vspc_list_jobs',
    kind: 'read',
    description:
      'Jobs on managed Veeam Backup & Replication servers (VM backup, replication, backup copy, tape, file share, agent jobs managed by VBR): latest result, last run and end, duration, destination, failure message. Filter by company, backup server, latest result and name. For "what failed recently" across all clients, use vspc_list_failed_jobs or vspc_failed_jobs_summary.',
    params: {
      company: COMPANY,
      backup_server_uid: { type: 'uuid', description: 'Only jobs on this backup server (UID from vspc_list_backup_servers).' },
      statuses: { type: 'string_list', enum: JOB_STATUSES, maxItems: 13, description: 'Only jobs whose latest session has one of these results, e.g. ["Failed","Warning"].' },
      name: NAME,
      enabled: { type: 'boolean', description: 'true: only jobs whose schedule is enabled; false: only disabled ones.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const filter = nameFilter(args.name);
      if (company) filter.push(jobCompanyFilter('backup_server', company.uid));
      if (args.statuses) filter.push(statusFilter('status', args.statuses as string[]));
      if (typeof args.enabled === 'boolean') filter.push({ property: 'isEnabled', operation: 'equals', value: args.enabled });
      const path = args.backup_server_uid ? `/infrastructure/backupServers/${args.backup_server_uid}/jobs` : '/infrastructure/backupServers/jobs';
      const sort = [{ property: 'name', direction: 'ascending' as const }];
      const limit = args.limit as number;
      const offset = args.offset as number;
      let p: Page<Record<string, unknown>>;
      let complete = true;
      if (company) {
        // VSPC can only pre-filter on either company field, which also returns hosted jobs to the
        // server's owner. A company's jobs are few, so read them all, keep the ones whose effective
        // company (jobCompanyUid) it is, and page here: total, count and nextOffset stay exact.
        const all = await api.all<Record<string, unknown>>(path, { filter, sort }, { maxItems: MAX_COMPANY_JOBS });
        complete = all.complete;
        const mine = all.items.filter((j) => jobBelongsTo('backup_server', j, company.uid));
        const items = mine.slice(offset, offset + limit);
        p = { total: mine.length, count: items.length, offset, items };
      } else {
        p = await api.page(path, { filter, sort, limit, offset });
      }
      const names = new Names(api);
      const log = new LookupLog();
      const [orgs, servers] = await Promise.all([log.safely('company names', names.organizations()), log.safely('backup server names', names.backupServers())]);
      return {
        ...log.report(),
        ...paging(p),
        ...(complete
          ? {}
          : { complete: false, note: `Only the first ${MAX_COMPANY_JOBS} matching jobs were read; narrow by backup server, status or name.` }),
        jobs: p.items.map((j) => {
          const owner = jobCompanyUid('backup_server', j);
          return {
            ...pick(j, ['instanceUid', 'name']),
            company: nameOrUid(orgs, owner),
            companyUid: owner,
            backupServer: nameOrUid(servers, j.backupServerUid),
            ...pick(j, JOB_FIELDS),
            ...(oneLine(j.failureMessage, 400) ? { failureMessage: oneLine(j.failureMessage, 400) } : {}),
          };
        }),
      };
    },
  },
  {
    name: 'vspc_list_agent_jobs',
    kind: 'read',
    description:
      'Jobs of Veeam Agents (Windows, Linux, Mac) managed by VSPC, such as backup policies on workstations and servers: computer, company, policy, latest result, last run, next run, failure message.',
    params: {
      company: COMPANY,
      statuses: { type: 'string_list', enum: AGENT_JOB_STATUSES, maxItems: 8, description: 'Only jobs whose latest session has one of these results.' },
      name: NAME,
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const filter = nameFilter(args.name);
      if (company) filter.push(jobCompanyFilter('agent', company.uid));
      if (args.statuses) filter.push(statusFilter('status', args.statuses as string[]));
      const p = await api.page('/infrastructure/backupAgents/jobs', {
        filter,
        sort: [{ property: 'name', direction: 'ascending' }],
        limit: args.limit as number,
        offset: args.offset as number,
      });
      const names = new Names(api);
      const log = new LookupLog();
      const orgs = await log.safely('company names', names.organizations());
      const computers = await agentNames(names, p.items.map((j) => String(j.backupAgentUid ?? '')), log);
      return {
        ...log.report(),
        ...paging(p),
        agentJobs: p.items.map((j) => ({
          ...pick(j, ['instanceUid', 'name']),
          computer: nameOrUid(computers, j.backupAgentUid),
          company: nameOrUid(orgs, jobCompanyUid('agent', j)),
          companyUid: jobCompanyUid('agent', j),
          ...pick(j, ['systemType', 'backupPolicyName', 'backupPolicyAssignStatus', 'status', 'lastRun', 'lastEndTime', 'lastDuration', 'nextRun', 'backupMode', 'targetType', 'destination', 'isEnabled']),
          ...(oneLine(j.failureMessage ?? j.backupPolicyFailureMessage, 400)
            ? { failureMessage: oneLine(j.failureMessage ?? j.backupPolicyFailureMessage, 400) }
            : {}),
        })),
      };
    },
  },
  {
    name: 'vspc_list_failed_jobs',
    kind: 'read',
    description:
      'Every job across ALL companies whose latest session failed (or ended with a warning) in the last N hours, newest first, with company, backup server or computer, and the failure reason. Covers Veeam Backup & Replication server jobs, Veeam Agent jobs and Veeam Backup for Microsoft 365 jobs in one call. VSPC keeps only the latest session of each job, so a job that failed and then succeeded on retry is not listed. For one row per job with retries folded together, use vspc_failed_jobs_summary.',
    params: {
      hours: { type: 'int', min: 1, max: 720, default: 24, description: 'Look-back window in hours (default 24).' },
      statuses: { type: 'string_list', enum: RESULT_STATUSES, maxItems: 2, default: ['Failed'], description: 'Results to include: ["Failed"] (default) or ["Failed","Warning"].' },
      company: COMPANY,
      backup_server_uid: { type: 'uuid', description: 'Only jobs on this Veeam Backup & Replication server (then agent and VB365 jobs are skipped).' },
      sources: { type: 'string_list', enum: JOB_SOURCES, maxItems: 3, default: [...JOB_SOURCES], description: 'Job kinds: backup_server (VBR jobs), agent (Veeam Agent jobs), vb365 (Microsoft 365 jobs). Default all.' },
      max_rows: { type: 'int', min: 1, max: 200, default: 50, description: 'Most rows returned (newest first); `count` is always the full number.' },
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const r = await findFailedJobs(api, {
        hours: args.hours as number,
        statuses: args.statuses as string[],
        sources: args.sources as JobSource[],
        companyUid: company?.uid,
        backupServerUid: args.backup_server_uid as string | undefined,
      });
      return {
        ...coverage(r),
        window: r.window,
        statuses: r.statuses,
        ...lookupErrorsOf(r),
        count: r.jobs.length,
        ...(r.jobs.length > (args.max_rows as number) ? { shown: args.max_rows, more: 'Narrow by company, sources or hours, or use vspc_failed_jobs_summary.' } : {}),
        jobs: r.jobs.slice(0, args.max_rows as number),
        scanned: r.scanned,
        note: 'Latest session per job only (VSPC keeps no session history).',
      };
    },
  },
  {
    name: 'vspc_failed_jobs_summary',
    kind: 'read',
    description:
      'Summary of backup failures across ALL companies (VCSP / Veeam Cloud Service Provider clients) in the last N hours: one row per job (retries of the same job, and one agent job failing on several computers of a company, are folded together, worst result first), counts per company, and VSPC\'s session counts (successful, warning, failed sessions) for the window. The best first call for "which backups failed in the last 24 hours?".',
    params: {
      hours: { type: 'int', min: 1, max: 720, default: 24, description: 'Look-back window in hours (default 24).' },
      include_warnings: { type: 'boolean', default: false, description: 'Also include jobs whose latest session ended with a warning.' },
      company: COMPANY,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const now = Date.now();
      const hours = args.hours as number;
      const statuses = args.include_warnings ? ['Failed', 'Warning'] : ['Failed'];
      const log = new LookupLog();
      const [r, heat] = await Promise.all([
        findFailedJobs(api, { hours, statuses, sources: [...JOB_SOURCES], companyUid: company?.uid, now }),
        company
          ? Promise.resolve(undefined)
          : log.safely('session counts', api.get<Record<string, unknown>>('/infrastructure/jobSessionHeatmap/', { from: hoursAgo(hours, now), to: new Date(now).toISOString() })),
      ]);
      const groups = groupFailures(r.jobs);
      const perCompany = new Map<string, { failed: number; warning: number }>();
      for (const g of groups) {
        const k = g.company ?? '(unknown)';
        const c = perCompany.get(k) ?? { failed: 0, warning: 0 };
        if (g.status === 'Failed') c.failed++;
        else c.warning++;
        perCompany.set(k, c);
      }
      return {
        ...coverage(r),
        window: r.window,
        ...(heat
          ? { sessionCounts: pick(heat, ['successJobsCount', 'warningJobsCount', 'failJobsCount']) }
          : company
            ? {}
            : { sessionCounts: null, sessionCountsError: log.errorFor('session counts') ?? { error: 'VSPC returned no session counts for this window.' } }),
        ...lookupErrorsOf(r, log),
        failingJobs: groups.length,
        byCompany: [...perCompany.entries()]
          .map(([name, c]) => ({ company: name, ...c }))
          .sort((a, b) => b.failed - a.failed || b.warning - a.warning),
        ...(groups.length > MAX_SUMMARY_ROWS ? { shownRows: MAX_SUMMARY_ROWS } : {}),
        rows: groups.slice(0, MAX_SUMMARY_ROWS),
        scanned: r.scanned,
        note: 'Rows come from each job\'s latest session (VSPC keeps no session history): a job that failed and then succeeded is not a row. sessionCounts are VSPC\'s own count of sessions in the window (all companies).',
      };
    },
  },
  {
    name: 'vspc_list_alarms',
    kind: 'read',
    description:
      'Triggered (active) VSPC alarms across every client, newest first: alarm name, status (Error, Warning, ...), time, message, the object (job, server, agent, repository...), computer and company. Defaults to Error and Warning alarms.',
    params: {
      statuses: { type: 'string_list', enum: ALARM_STATUSES, maxItems: 6, default: ['Error', 'Warning'], description: 'Alarm statuses to include (default Error and Warning).' },
      company: COMPANY,
      hours: { type: 'int', min: 1, max: 8760, description: 'Only alarms last triggered within this many hours.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const filter: FilterExpression[] = [statusFilter('lastActivation.status', args.statuses as string[])];
      if (company) filter.push({ property: 'object.organizationUid', operation: 'equals', value: company.uid });
      const since = typeof args.hours === 'number' ? Date.now() - (args.hours as number) * 3_600_000 : undefined;
      const query = (f: FilterExpression[]) =>
        api.page('/alarms/active', {
          filter: f,
          sort: [{ property: 'lastActivation.time', direction: 'descending' }],
          limit: args.limit as number,
          offset: args.offset as number,
        });
      // The time window goes to VSPC, so total, count and nextOffset are exact. If the console
      // refuses a date comparison (HTTP 400), filter here instead and say so (see the paging below).
      let timeFilter: 'vspc' | 'client' | undefined = since === undefined ? undefined : 'vspc';
      let timeFilterFallback: ErrorInfo | undefined;
      let p;
      try {
        p = await query(
          since === undefined
            ? filter
            : [...filter, { property: 'lastActivation.time', operation: 'greaterThanOrEqual', value: new Date(since).toISOString() }]
        );
      } catch (err) {
        if (!(since !== undefined && err instanceof VspcApiError && err.httpStatus === 400)) throw err;
        timeFilter = 'client';
        timeFilterFallback = errorInfo(err);
        p = await query(filter);
      }
      const names = new Names(api);
      const log = new LookupLog();
      const [orgs, templates] = await Promise.all([
        log.safely('company names', names.organizations()),
        log.safely('alarm names', cachedAll<Record<string, unknown>>(api, '/alarms/templates', 5_000)),
      ]);
      const templateName = new Map((templates?.items ?? []).map((t) => [String(t.instanceUid ?? '').toLowerCase(), String(t.name ?? '')]));
      const inWindow = (a: Record<string, unknown>) =>
        since === undefined || (timeOf((a.lastActivation as Record<string, unknown>)?.time) ?? 0) >= since;
      const alarms = p.items
        .filter(inWindow)
        .map((a) => {
          const last = (a.lastActivation ?? {}) as Record<string, unknown>;
          const obj = (a.object ?? {}) as Record<string, unknown>;
          return {
            instanceUid: a.instanceUid,
            alarm: templateName.get(String(a.alarmTemplateUid ?? '').toLowerCase()) || a.alarmTemplateUid,
            status: last.status,
            time: last.time,
            message: oneLine(last.message, 400),
            objectType: obj.type,
            objectName: obj.objectName ?? undefined,
            computer: obj.computerName || undefined,
            company: nameOrUid(orgs, obj.organizationUid),
            repeatCount: a.repeatCount,
          };
        });
      if (timeFilter !== 'client' && alarms.length === p.items.length) {
        return { ...log.report(), ...paging(p), ...(timeFilter ? { timeFilter } : {}), alarms };
      }
      // Filtered here: `count` is what this page shows, `pageCountUnfiltered` what VSPC returned.
      // Alarms come newest first, so once this page reaches one outside the window there is
      // nothing later to page to; otherwise nextOffset follows VSPC's (unfiltered) paging.
      const nextRaw = p.offset + p.count;
      const reachedWindowEnd = p.items.some((a) => !inWindow(a));
      return {
        ...log.report(),
        totalUnfiltered: p.total,
        count: alarms.length,
        pageCountUnfiltered: p.count,
        offset: p.offset,
        ...(!reachedWindowEnd && nextRaw < p.total ? { nextOffset: nextRaw } : {}),
        timeFilter: 'client',
        ...(timeFilterFallback ? { timeFilterFallback } : {}),
        note: reachedWindowEnd
          ? 'Time filter applied after fetching; this page reached alarms older than the window, so there are no more in it.'
          : 'Time filter applied after fetching; a page can show fewer alarms than limit. Follow nextOffset for more.',
        alarms,
      };
    },
  },
  {
    name: 'vspc_list_protected_vms',
    kind: 'read',
    description:
      'Virtual machines protected by managed Veeam Backup & Replication servers: VM, company, backup server, restore points, latest restore point date, sizes, immutability. `oldest_first: true` puts the VMs with the oldest latest restore point first (stale backups).',
    params: {
      company: COMPANY,
      name: NAME,
      oldest_first: { type: 'boolean', default: false, description: 'Sort by latest restore point date, oldest first.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const filter = nameFilter(args.name);
      if (company) filter.push({ property: 'organizationUid', operation: 'equals', value: company.uid });
      const p = await api.page('/protectedWorkloads/virtualMachines', {
        filter,
        sort: [args.oldest_first ? { property: 'latestRestorePointDate', direction: 'ascending' } : { property: 'name', direction: 'ascending' }],
        limit: args.limit as number,
        offset: args.offset as number,
      });
      const names = new Names(api);
      const log = new LookupLog();
      const [orgs, servers] = await Promise.all([log.safely('company names', names.organizations()), log.safely('backup server names', names.backupServers())]);
      return {
        ...log.report(),
        ...paging(p),
        vms: p.items.map((v) => ({
          ...pick(v, ['instanceUid', 'name']),
          company: nameOrUid(orgs, v.organizationUid),
          backupServer: nameOrUid(servers, v.backupServerUid),
          ...pick(v, ['restorePoints', 'latestRestorePointDate', 'provisionedSourceSize', 'usedSourceSize', 'totalRestorePointSize', 'immutable', 'malwareState']),
        })),
      };
    },
  },
  {
    name: 'vspc_list_backup_policies',
    kind: 'read',
    description: 'Veeam Agent backup policies defined in VSPC: name, OS, mode, who created it, last change, and how many companies and agents use it.',
    params: { name: NAME, limit: LIMIT, offset: OFFSET },
    run: async (args, api) => {
      const p = await api.page('/configuration/backupPolicies', {
        filter: nameFilter(args.name),
        sort: [{ property: 'name', direction: 'ascending' }],
        limit: args.limit as number,
        offset: args.offset as number,
      });
      return {
        ...paging(p),
        policies: p.items.map((x) => ({
          ...pick(x, ['instanceUid', 'name', 'systemType', 'type', 'operationMode', 'accessMode', 'createdBy', 'modifiedDate']),
          ...(oneLine(x.description, 200) ? { description: oneLine(x.description, 200) } : {}),
          companies: Array.isArray(x.companies) ? x.companies.length : undefined,
          agents: Array.isArray(x.agents) ? x.agents.length : undefined,
        })),
      };
    },
  },
  {
    name: 'vspc_get_license_usage',
    kind: 'read',
    description:
      'VCSP (Veeam Cloud Service Provider) licence usage, as reported to Veeam under the VCSP programme: current license usage by organization and server (Veeam Backup & Replication, Cloud Connect, VB365, VSPC, Veeam ONE): per workload type the used, new and rental units and counts, plus totals per workload across the result. Optionally one company.',
    params: {
      company: COMPANY,
      server_type: { type: 'string', enum: ['BackupAndReplication', 'CloudConnect', 'VSPC', 'VONE', 'VB365'], description: 'Only usage on servers of this product.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const p = await api.page('/licensing/usage/organizations', {
        extra: { organizationUid: company?.uid, serverType: args.server_type as string | undefined },
        limit: args.limit as number,
        offset: args.offset as number,
      });
      const names = new Names(api);
      const log = new LookupLog();
      const [orgs, servers] = await Promise.all([log.safely('company names', names.organizations()), log.safely('backup server names', names.backupServers())]);
      // Every unit and count field of CurrentLicenseUsageWorkload (and ...ByPlatform) in the 3.6.1 spec.
      const nonZero = (w: Record<string, unknown>) => USAGE_FIELDS.some((f) => Number(w[f] ?? 0) !== 0);
      const totals = new Map<string, { workload: string; unitType?: unknown } & Record<UsageField, number>>();
      const organizations = p.items.map((o) => ({
        organization: nameOrUid(orgs, o.organizationUid),
        organizationType: o.organizationType,
        servers: (Array.isArray(o.servers) ? (o.servers as Record<string, unknown>[]) : []).map((s) => ({
          server: nameOrUid(servers, s.serverUid),
          serverType: s.serverType,
          workloads: (Array.isArray(s.workloads) ? (s.workloads as Record<string, unknown>[]) : []).filter(nonZero).map((w) => {
            const workload = String(w.description ?? w.id ?? 'workload');
            // Units of different kinds (instances vs points) are never added together.
            const key = `${workload}|${String(w.unitType ?? '')}`;
            const t =
              totals.get(key) ??
              ({ workload, unitType: w.unitType, ...Object.fromEntries(USAGE_FIELDS.map((f) => [f, 0])) } as {
                workload: string;
                unitType?: unknown;
              } & Record<UsageField, number>);
            for (const f of USAGE_FIELDS) t[f] += Number(w[f] ?? 0);
            totals.set(key, t);
            // The platform breakdown splits the same units: shown, never added to the totals again.
            const platforms = (Array.isArray(w.workloadsByPlatform) ? (w.workloadsByPlatform as Record<string, unknown>[]) : [])
              .filter(nonZero)
              .map((x) => pick(x, ['description', 'weight', ...USAGE_FIELDS]));
            return { ...pick(w, ['description', 'unitType', ...USAGE_FIELDS]), ...(platforms.length ? { byPlatform: platforms } : {}) };
          }),
        })),
      }));
      return {
        ...log.report(),
        ...paging(p),
        totals: [...totals.values()],
        organizations,
      };
    },
  },
  {
    name: 'vspc_get_console_license',
    kind: 'read',
    description: 'The VSPC console license: edition, package, status, expiry and support expiry, last update result.',
    params: {},
    run: async (_args, api) =>
      pick(await api.get('/licensing/console'), [
        'edition', 'package', 'type', 'status', 'statusMessage', 'expirationDate', 'supportExpirationDate', 'licenseeCompany',
        'cloudConnect', 'lastUpdateDate', 'lastUpdateStatus', 'lastUpdateMessage',
      ]),
  },
  {
    name: 'vspc_list_vdc_vaults',
    kind: 'read',
    description:
      'Veeam Data Cloud (VDC) Vault storage vaults managed in VSPC: vault, VDC tenant and the company it is mapped to, platform (Azure/AWS), status, quota and consumed space (bytes and GiB, percent used), whether the quota is enforced, read-only state. Needs VSPC 9.3 (REST API 3.7).',
    params: { company: COMPANY, name: NAME },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      let vaults: Record<string, unknown>[] | null;
      let tenants: Record<string, unknown>[] | null;
      try {
        [vaults, tenants] = await Promise.all([
          needs37(api.get<Record<string, unknown>[]>('/vdcVault/storageVaults', {}, { apiVersion: API_3_7 })),
          needs37(
            cachedValue(api, 'vdcVaultTenants', SLOW_CACHE_TTL_MS, () =>
              api.get<Record<string, unknown>[]>('/vdcVault/tenants', {}, { apiVersion: API_3_7 })
            )
          ),
        ]);
      } catch (err) {
        // A console that does not use VDC Vault answers HTTP 520 "The Veeam Vault plugin is not configured".
        if (err instanceof VspcApiError && /not configured/i.test(err.message)) {
          return {
            count: 0,
            configured: false,
            note: 'Veeam Data Cloud Vault is not set up on this console (VSPC: "The Veeam Vault plugin is not configured"), so it has no storage vaults.',
            vaults: [],
          };
        }
        throw err;
      }
      const tenantOf = new Map((tenants ?? []).map((t) => [String(t.instanceUid ?? '').toLowerCase(), t]));
      const log = new LookupLog();
      const orgs = await log.safely('company names', new Names(api).organizations());
      const needle = typeof args.name === 'string' ? args.name.toLowerCase() : undefined;
      const rows = (vaults ?? [])
        .map((v) => {
          const t = tenantOf.get(String(v.tenantUid ?? '').toLowerCase());
          return { v, t, orgUid: t?.organizationUid ? String(t.organizationUid) : undefined };
        })
        .filter(({ orgUid }) => !company || orgUid?.toLowerCase() === company.uid.toLowerCase())
        .filter(({ v }) => !needle || String(v.name ?? '').toLowerCase().includes(needle))
        .map(({ v, t, orgUid }) => {
          const quota = typeof v.storageQuota === 'number' ? v.storageQuota : undefined;
          const used = typeof v.consumedSpace === 'number' ? v.consumedSpace : undefined;
          return {
            ...pick(v, ['instanceUid', 'name', 'status', 'platform', 'vaultType']),
            tenant: t?.name ?? v.tenantUid,
            ...(t?.vdcStatus ? { tenantStatus: t.vdcStatus } : {}),
            company: orgUid ? nameOrUid(orgs, orgUid) : null,
            storageQuota: quota,
            consumedSpace: used,
            quotaGiB: gib(quota),
            consumedGiB: gib(used),
            ...(quota && used !== undefined ? { percentUsed: Math.round((used / quota) * 1000) / 10 } : {}),
            ...pick(v, ['quotaEnforced', 'isReadOnly', 'readOnlyReason', 'countryId', 'dataCenterId']),
          };
        })
        .sort((a, b) => String((a as Record<string, unknown>).name ?? '').localeCompare(String((b as Record<string, unknown>).name ?? '')));
      return {
        ...log.report(),
        count: rows.length,
        ...(rows.length === 0
          ? { note: (vaults ?? []).length === 0 ? 'No Veeam Data Cloud Vault storage vaults on this console.' : 'No storage vaults match.' }
          : {}),
        vaults: rows,
      };
    },
  },
  {
    name: 'vspc_get_vdc_usage',
    kind: 'read',
    description:
      'Monthly Veeam Data Cloud (VDC) usage reported through VCSP Pulse, per month and Pulse tenant (with the company it is mapped to): per product the unit type, used and total units, points used, weight, minimum commit and location, plus total points per month. `from`/`to` are months as yyyy-MM. Preview endpoint in VSPC 9.3 (REST API 3.7).',
    params: {
      from: { type: 'string', maxLength: 7, description: 'First month, inclusive, as yyyy-MM (example: 2026-09). Leave out for VSPC\'s default.' },
      to: { type: 'string', maxLength: 7, description: 'Last month, inclusive, as yyyy-MM.' },
      company: COMPANY,
    },
    run: async (args, api) => {
      const from = monthArg(args.from, 'from');
      const to = monthArg(args.to, 'to');
      if (from && to && from > to) throw new InputError('from must not be after to.');
      const company = await companyOf(api, args);
      const usage = await needs37(
        api.all<Record<string, unknown>>('/pulse/monthlyUsages', { extra: { from, to }, apiVersion: API_3_7 }, { maxItems: 600 })
      );
      const log = new LookupLog();
      const [pulse, orgs] = await Promise.all([
        log.safely('Pulse tenants', cachedAll<Record<string, unknown>>(api, '/pulse/tenants', 20_000)),
        log.safely('company names', new Names(api).organizations()),
      ]);
      // Narrowing to a company needs every tenant's mapping: a missing one would silently drop its usage.
      if (company && !pulse?.complete) {
        throw new VspcApiError(
          pulse
            ? `Read only ${pulse.items.length} of ${pulse.total} Pulse tenants, so the usage cannot be narrowed to one company reliably. Try again without company.`
            : 'Could not read the Pulse tenants, so the usage cannot be narrowed to one company. Try again without company.'
        );
      }
      const tenantNote =
        pulse && !pulse.complete
          ? { tenantWarning: `Read only ${pulse.items.length} of ${pulse.total} Pulse tenants: some tenants show as a UID with no company.` }
          : {};
      const tenantOf = new Map((pulse?.items ?? []).map((t) => [String(t.instanceUid ?? '').toLowerCase(), t]));
      const orgUidsOf = (t: Record<string, unknown> | undefined): string[] =>
        t
          ? [t.mappedMasterOrganizationUid, ...(Array.isArray(t.mergedOrganizationUids) ? t.mergedOrganizationUids : [])]
              .filter((x): x is string => typeof x === 'string' && x !== '')
              .map((x) => x.toLowerCase())
          : [];
      const months = usage.items
        .map((m) => {
          const tenants = (Array.isArray(m.tenants) ? (m.tenants as Record<string, unknown>[]) : [])
            .map((t) => ({ t, pt: tenantOf.get(String(t.tenantUid ?? '').toLowerCase()) }))
            .filter(({ pt }) => !company || orgUidsOf(pt).includes(company.uid.toLowerCase()))
            .map(({ t, pt }) => {
              const workloads = (Array.isArray(t.workloads) ? (t.workloads as Record<string, unknown>[]) : []).map((w) =>
                pick(w, ['productName', 'productCode', 'unitType', 'usedUnits', 'totalUnits', 'usedPoints', 'weight', 'minCommitQty', 'minCommitEnforcement', 'location'])
              );
              const mapped = pt?.mappedMasterOrganizationUid;
              return {
                tenant: pt?.name ?? t.tenantUid,
                company: typeof mapped === 'string' && mapped ? nameOrUid(orgs, mapped) : null,
                usedPoints: workloads.reduce((s, w) => s + Number(w.usedPoints ?? 0), 0),
                workloads,
              };
            });
          return { month: m.month, usedPoints: tenants.reduce((s, t) => s + t.usedPoints, 0), tenants };
        })
        .filter((m) => !company || m.tenants.length > 0)
        .sort((a, b) => String(a.month ?? '').localeCompare(String(b.month ?? '')));
      return {
        ...log.report(),
        ...(usage.complete ? {} : { complete: false, warning: `Read ${usage.items.length} of ${usage.total} months only.` }),
        ...tenantNote,
        count: months.length,
        ...(months.length === 0 ? { note: 'No VDC usage reported for this period.' } : {}),
        months,
      };
    },
  },
  {
    name: 'vspc_list_labels',
    kind: 'read',
    description:
      'Labels defined in VSPC (tags on backup repositories and Veeam Agents): key, description, what they can be put on, and how many objects carry each. Needs VSPC 9.3 (REST API 3.7).',
    params: {
      scope: { type: 'string', enum: ['VbrRepositories', 'Agents'], description: 'Only labels that can be put on this kind of object.' },
      name: { type: 'string', maxLength: 200, description: 'Only labels whose key contains this text (case-insensitive).' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const filter: FilterExpression[] =
        typeof args.name === 'string' ? [{ property: 'key', operation: 'contains', collation: 'ignorecase', value: args.name }] : [];
      const p = await needs37(
        api.page('/labels', {
          filter,
          sort: [{ property: 'key', direction: 'ascending' }],
          extra: { scope: args.scope as string | undefined },
          limit: args.limit as number,
          offset: args.offset as number,
          apiVersion: API_3_7,
        })
      );
      return {
        ...paging(p),
        ...(p.total === 0 && !args.name && !args.scope ? { note: 'No labels are defined on this console.' } : {}),
        labels: p.items.map((l) => ({
          ...pick(l, ['instanceUid', 'key', 'scope', 'objectCount']),
          ...(oneLine(l.description, 200) ? { description: oneLine(l.description, 200) } : {}),
        })),
      };
    },
  },
];
