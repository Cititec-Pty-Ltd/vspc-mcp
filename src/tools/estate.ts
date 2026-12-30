import type { Api } from '../client.js';
import type { FilterExpression } from '../types.js';
import { companyFilter, jobBelongsTo, jobCompanyUid, statusFilter } from './jobs.js';
import { LookupLog, NAME_CACHE_TTL_MS, Names, cachedValue, errorInfo, nameOrUid } from './lookups.js';
import type { ErrorInfo } from './lookups.js';
import { COMPANY, LIMIT, NAME, OFFSET, companyOf, gib, needsApi, paging } from './read.js';
import type { ReadSpec } from './spec.js';
import { oneLine, pick, timeOf } from './shared.js';

/**
 * Reads across the whole estate: repository space, stale backups, server
 * licenses, management agents and Microsoft 365 objects (REST API 3.6.1, any
 * console), and malware events, SureBackup jobs and Instant Recovery sessions
 * (REST API 3.8, VSPC 9.4).
 */

type Row = Record<string, unknown>;

/** X-Client-Version for the endpoints added in REST API 3.8 (VSPC 9.4). */
const API_3_8 = '3.8';
const needs38 = <T>(p: Promise<T>) => needsApi(p, API_3_8, '9.4');

/** Most items read from one collection when a tool sorts or filters here, and how long it may take. */
const MAX_ITEMS = 10_000;
const READ_FOR_MS = 40_000;

const DAY_MS = 86_400_000;
const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');
const contains = (v: unknown, needle: unknown) => typeof needle !== 'string' || lower(v).includes(needle.toLowerCase());

function readAll(api: Api, path: string, options: Parameters<Api['all']>[1] = {}) {
  return api.all<Row>(path, options, { maxItems: MAX_ITEMS, deadline: Date.now() + READ_FOR_MS });
}

/** Said first in a result that was cut short, so a missing row is never read as "none". */
function partial(what: string, r: { items: unknown[]; total: number; complete: boolean }): Row {
  return r.complete ? {} : { complete: false, warning: `INCOMPLETE: read ${r.items.length} of ${r.total} ${what}; others are not shown.` };
}

/** One page of rows that were filtered and sorted here. */
function pageOf<T>(rows: T[], args: Row): { info: ReturnType<typeof paging>; rows: T[] } {
  const offset = args.offset as number;
  const shown = rows.slice(offset, offset + (args.limit as number));
  return { info: paging({ total: rows.length, count: shown.length, offset }), rows: shown };
}

interface Server {
  name: string;
  org: string;
}

/** UID -> name and owning organization of every server in a collection, cached like the name lists. */
function serversIn(api: Api, path: '/infrastructure/backupServers' | '/infrastructure/vb365Servers'): Promise<Map<string, Server>> {
  return cachedValue(api, `owners:${path}`, NAME_CACHE_TTL_MS, () =>
    api
      .all<Row>(path, {}, { maxItems: 20_000 })
      .then((r) => {
        // A partial list would drop records without a word, so it counts as a failed lookup (and is not cached).
        if (!r.complete) throw new Error(`Read only ${r.items.length} of ${r.total} servers from ${path}, so their owners are not all known.`);
        return new Map(r.items.filter((s) => s.instanceUid).map((s) => [lower(s.instanceUid), { name: String(s.name ?? ''), org: lower(s.organizationUid) }]));
      })
  );
}

const nameOf = (servers: Map<string, Server> | undefined, uid: unknown) => servers?.get(lower(uid))?.name || (uid as string | undefined);

/** Whole days from now to a date; negative once it has passed. */
function daysTo(value: unknown, now: number): number | undefined {
  const t = timeOf(value);
  return t === undefined ? undefined : Math.floor((t - now) / DAY_MS);
}

/** A restore point time. VSPC writes "never" as null or as year 1. */
function backupTime(value: unknown): number | undefined {
  const t = timeOf(value);
  return t !== undefined && t > 0 ? t : undefined;
}

const LICENSE_STATUSES = ['Valid', 'Warning', 'Error', 'Expired', 'Unlicensed', 'Unknown'] as const;
const CONNECTION_STATUSES = ['Online', 'Inaccessible', 'Rejected', 'Unknown'] as const;
const VERSION_STATUSES = ['UpToDate', 'OutOfDate', 'PatchAvailable', 'Unknown'] as const;
const M365_TYPES = ['User', 'Group', 'Teams', 'Site'] as const;
const WORKLOADS = ['vm', 'computer'] as const;

const WORKLOAD_SOURCES = [
  { source: 'virtual machines', kind: 'vm', path: '/protectedWorkloads/virtualMachines' },
  { source: 'computers managed by VSPC', kind: 'computer', path: '/protectedWorkloads/computersManagedByConsole' },
  { source: 'computers managed by backup servers', kind: 'computer', path: '/protectedWorkloads/computersManagedByBackupServer' },
] as const;

export const ESTATE_READ_SPECS: ReadSpec[] = [
  {
    name: 'vspc_list_repositories',
    kind: 'read',
    description:
      'Backup repositories on every managed Veeam Backup & Replication server, least free space first: server, type, status, capacity, free space (GiB and percent), backup size, and whether immutability is on and for how many days. `max_free_percent` finds repositories running out of space. `company` is the owner of the backup server, so repositories on a shared server come under the service provider.',
    params: {
      company: COMPANY,
      name: NAME,
      backup_server_uid: { type: 'uuid', description: 'Only repositories on this backup server (UID from vspc_list_backup_servers).' },
      max_free_percent: { type: 'int', min: 0, max: 100, description: 'Only repositories with at most this much free space, in percent (example: 15). Leaves out those that do not report their size.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const log = new LookupLog();
      const load = serversIn(api, '/infrastructure/backupServers');
      // Narrowing to a company needs the owners; otherwise they only add names.
      const [all, servers, orgs] = await Promise.all([
        readAll(api, '/infrastructure/backupServers/repositories', { extra: { expand: 'BackupRepositoryInfo' } }),
        company ? load : log.safely('backup server names', load),
        log.safely('company names', new Names(api).organizations()),
      ]);
      const key = (server: unknown, uid: unknown) => `${lower(server)}|${lower(uid)}`;
      const names = new Map(all.items.map((r) => [key(r.backupServerUid, r.instanceUid), r.name]));
      const rows = all.items
        .filter((r) => !company || servers?.get(lower(r.backupServerUid))?.org === company.uid)
        .filter((r) => !args.backup_server_uid || lower(r.backupServerUid) === args.backup_server_uid)
        .filter((r) => contains(r.name, args.name))
        .map((r) => {
          const i = (r._embedded ?? {}) as Row;
          const capacity = i.isCapacityAvailable !== false && typeof i.capacity === 'number' && i.capacity > 0 ? i.capacity : undefined;
          const free = i.isFreeSpaceAvailable !== false && typeof i.freeSpace === 'number' ? i.freeSpace : undefined;
          return {
            ...pick(r, ['instanceUid', 'name']),
            backupServer: nameOf(servers, r.backupServerUid),
            company: nameOrUid(orgs, servers?.get(lower(r.backupServerUid))?.org),
            ...pick(i, ['type', 'status', 'hostName', 'path']),
            freePercent: capacity !== undefined && free !== undefined ? Math.round((free / capacity) * 1000) / 10 : undefined,
            freeGiB: gib(free),
            capacityGiB: gib(capacity),
            backupSizeGiB: gib(i.backupSize),
            immutability: i.isImmutabilityEnabled ?? undefined,
            ...(i.isImmutabilityEnabled && typeof i.immutabilityInterval === 'number' ? { immutabilityDays: Math.round(i.immutabilityInterval / 86_400) } : {}),
            ...(i.parentRepositoryUid ? { extentOf: names.get(key(r.backupServerUid, i.parentRepositoryUid)) ?? i.parentRepositoryUid } : {}),
            ...(i.isOutOfDate === true ? { serviceOutOfDate: true } : {}),
          };
        })
        .filter((r) => args.max_free_percent === undefined || (r.freePercent !== undefined && r.freePercent <= (args.max_free_percent as number)))
        .sort((a, b) => (a.freePercent ?? 101) - (b.freePercent ?? 101));
      const p = pageOf(rows, args);
      const noSize = rows.filter((r) => r.freePercent === undefined).length;
      return {
        ...partial('repositories', all),
        ...log.report(),
        ...p.info,
        ...(noSize ? { note: `${noSize} of these do not report their free space (usual for object storage); they are listed last.` } : {}),
        repositories: p.rows,
      };
    },
  },
  {
    name: 'vspc_list_stale_backups',
    kind: 'read',
    description:
      'Protected VMs and computers whose latest restore point is older than `days` (default 3), or that have none, across every client: longest without a backup first, with counts per company. Covers VMs, computers backed up by Veeam Agents that VSPC manages, and computers that a backup server manages. It finds machines whose backups quietly stopped, which failed-job lists do not show; a retired machine stays listed until its backups are deleted. An old copy of a machine that has a recent backup under the same name (usual after a VM is moved or re-added) is listed last with newerCopy and left out of byCompany. Microsoft 365 is in vspc_list_m365_objects.',
    params: {
      days: { type: 'int', min: 1, max: 3650, default: 3, description: 'Only machines with no restore point in this many days.' },
      company: COMPANY,
      name: NAME,
      kinds: { type: 'string_list', enum: WORKLOADS, maxItems: 2, default: [...WORKLOADS], description: 'vm, computer, or both (default).' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const now = Date.now();
      const before = now - (args.days as number) * DAY_MS;
      const filter = company ? [companyFilter(['organizationUid'], company.uid)] : [];
      const log = new LookupLog();
      const sources = WORKLOAD_SOURCES.filter((s) => (args.kinds as string[]).includes(s.kind));
      const [orgs, servers, results] = await Promise.all([
        log.safely('company names', new Names(api).organizations()),
        log.safely('backup server names', serversIn(api, '/infrastructure/backupServers')),
        Promise.all(
          sources.map(async (s) => {
            try {
              return { s, r: await readAll(api, s.path, { filter }) };
            } catch (err) {
              return { s, err };
            }
          })
        ),
      ]);
      const sourceErrors: ({ source: string } & ErrorInfo)[] = [];
      const parts: string[] = [];
      const checked: Record<string, number> = {};
      const rows: { row: Row; at: number; company: string; newer?: number }[] = [];
      // Latest restore point per machine name, company and backup server: a moved or re-added VM gets a new ID.
      const newest = new Map<string, number>();
      const machineKey = (kind: string, w: Row) => `${kind}|${lower(w.organizationUid)}|${lower(w.backupServerUid)}|${lower(w.name)}`;
      for (const x of results) {
        for (const w of ('r' in x && x.r?.items) || []) newest.set(machineKey(x.s.kind, w), Math.max(newest.get(machineKey(x.s.kind, w)) ?? 0, backupTime(w.latestRestorePointDate) ?? 0));
      }
      for (const x of results) {
        if (!('r' in x) || !x.r) {
          sourceErrors.push({ source: x.s.source, ...errorInfo(x.err) });
          parts.push(`could not read ${x.s.source}`);
          continue;
        }
        if (!x.r.complete) parts.push(`read ${x.r.items.length} of ${x.r.total} ${x.s.source}`);
        checked[x.s.source] = x.r.items.length;
        for (const w of x.r.items) {
          const at = backupTime(w.latestRestorePointDate);
          if ((at !== undefined && at >= before) || !contains(w.name, args.name)) continue;
          const owner = nameOrUid(orgs, w.organizationUid) ?? '(unknown)';
          const latest = newest.get(machineKey(x.s.kind, w)) ?? 0;
          const newer = w.name && latest >= before ? latest : undefined;
          rows.push({
            newer,
            at: at ?? 0,
            company: owner,
            row: {
              name: w.name,
              kind: x.s.kind,
              company: owner,
              ...(w.backupServerUid ? { backupServer: nameOf(servers, w.backupServerUid) } : { managedBy: 'VSPC' }),
              latestRestorePoint: at === undefined ? null : w.latestRestorePointDate,
              daysAgo: at === undefined ? null : Math.floor((now - at) / DAY_MS),
              ...pick(w, ['operationMode', 'guestOs', 'restorePoints']),
              ...(newer === undefined ? {} : { newerCopy: new Date(newer).toISOString() }),
            },
          });
        }
      }
      // Every source refused: an error, never an empty list.
      if (sourceErrors.length === sources.length) throw results.find((x) => 'err' in x)!.err;
      rows.sort((a, b) => Number(a.newer !== undefined) - Number(b.newer !== undefined) || a.at - b.at);
      const copies = rows.filter((r) => r.newer !== undefined).length;
      const perCompany = new Map<string, number>();
      for (const r of rows) if (r.newer === undefined) perCompany.set(r.company, (perCompany.get(r.company) ?? 0) + 1);
      const p = pageOf(rows, args);
      return {
        ...(parts.length ? { complete: false, warning: `INCOMPLETE: ${parts.join('; ')}. The counts are a lower bound.`, ...(sourceErrors.length ? { sourceErrors } : {}) } : { complete: true }),
        ...log.report(),
        olderThanDays: args.days,
        checked,
        ...p.info,
        ...(copies ? { note: `${copies} of these are old copies of a machine that has a recent backup under the same name; they are listed last, with newerCopy.` } : {}),
        byCompany: [...perCompany].map(([name, count]) => ({ company: name, count })).sort((a, b) => b.count - a.count),
        machines: p.rows.map((r) => r.row),
      };
    },
  },
  {
    name: 'vspc_list_server_licenses',
    kind: 'read',
    description:
      'Licenses installed on managed Veeam Backup & Replication and Veeam Backup for Microsoft 365 servers, soonest expiry first: server, company, type, edition, status, license and support expiry with days left, and units or users used. `expiring_within_days` finds those that expire (or whose support ends) soon, or already have. For the console\'s own license use vspc_get_console_license; for usage reported to Veeam, vspc_get_license_usage.',
    params: {
      company: { ...COMPANY, description: `${COMPANY.description} This is the owner of the server.` },
      expiring_within_days: { type: 'int', min: 0, max: 3650, description: 'Only licenses that expire, or whose support ends, within this many days, including those already expired.' },
      statuses: { type: 'string_list', enum: LICENSE_STATUSES, maxItems: 6, description: 'Only licenses with one of these statuses, e.g. ["Warning","Error","Expired"].' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const now = Date.now();
      const log = new LookupLog();
      const owners = (path: Parameters<typeof serversIn>[1], what: string) =>
        company ? serversIn(api, path) : log.safely(what, serversIn(api, path));
      const [vbr, m365, vbrServers, m365Servers, orgs] = await Promise.all([
        readAll(api, '/licensing/backupServers'),
        readAll(api, '/licensing/vb365Servers'),
        owners('/infrastructure/backupServers', 'backup server names'),
        owners('/infrastructure/vb365Servers', 'Microsoft 365 backup server names'),
        log.safely('company names', new Names(api).organizations()),
      ]);
      const row = (l: Row, product: string, uid: unknown, servers: Map<string, Server> | undefined) => ({
        server: nameOf(servers, uid),
        product,
        owner: servers?.get(lower(uid))?.org,
        company: nameOrUid(orgs, servers?.get(lower(uid))?.org),
        ...pick(l, ['type', 'edition', 'status', 'expirationDate']),
        daysLeft: daysTo(l.expirationDate, now),
        ...pick(l, ['supportExpirationDate']),
        supportDaysLeft: daysTo(l.supportExpirationDate, now),
        ...pick(l, ['units', 'usedUnits', 'unitType', 'sockets', 'usedSockets', 'licensedUsers', 'protectedUsers', 'autoUpdateEnabled']),
        issuedTo: l.company || undefined,
      });
      const within = args.expiring_within_days as number | undefined;
      const statuses = args.statuses as string[] | undefined;
      const soonest = (r: { daysLeft?: number; supportDaysLeft?: number }) => Math.min(r.daysLeft ?? Infinity, r.supportDaysLeft ?? Infinity);
      const rows = [
        ...vbr.items.map((l) => row(l, 'Backup & Replication', l.backupServerUid, vbrServers)),
        ...m365.items.map((l) => row(l, 'Backup for Microsoft 365', l.vb365ServerUid, m365Servers)),
      ]
        .filter((r) => !company || r.owner === company.uid)
        .filter((r) => !statuses || statuses.includes(String((r as Row).status)))
        .filter((r) => within === undefined || soonest(r) <= within)
        // By license expiry, then by support expiry (a perpetual license has only that).
        .sort((a, b) => (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9) || (a.supportDaysLeft ?? 1e9) - (b.supportDaysLeft ?? 1e9))
        .map(({ owner: _o, ...r }) => r);
      const p = pageOf(rows, args);
      const cut = { items: [...vbr.items, ...m365.items], total: vbr.total + m365.total, complete: vbr.complete && m365.complete };
      return { ...partial('licenses', cut), ...log.report(), ...p.info, licenses: p.rows };
    },
  },
  {
    name: 'vspc_list_management_agents',
    kind: 'read',
    description:
      'VSPC management agents (the agent that connects a client\'s server or computer to the console), longest silent first: computer, company, connection status, last heartbeat, agent version and whether it is out of date, reboot needed. connection_statuses ["Inaccessible"] finds machines that stopped reporting in, whose backups VSPC can no longer see.',
    params: {
      company: COMPANY,
      name: { type: 'string', maxLength: 200, description: 'Only computers whose host name contains this text (case-insensitive).' },
      connection_statuses: { type: 'string_list', enum: CONNECTION_STATUSES, maxItems: 4, description: 'Only agents with one of these connection statuses, e.g. ["Inaccessible"].' },
      version_statuses: { type: 'string_list', enum: VERSION_STATUSES, maxItems: 4, description: 'Only agents with one of these version statuses, e.g. ["OutOfDate"].' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const filter: FilterExpression[] = [];
      if (typeof args.name === 'string') filter.push({ property: 'hostName', operation: 'contains', collation: 'ignorecase', value: args.name });
      if (company) filter.push(companyFilter(['organizationUid'], company.uid));
      if (args.connection_statuses) filter.push(statusFilter('connectionStatus', args.connection_statuses as string[]));
      if (args.version_statuses) filter.push(statusFilter('versionStatus', args.version_statuses as string[]));
      const p = await api.page('/infrastructure/managementAgents', {
        filter,
        sort: [{ property: 'lastHeartbeatTime', direction: 'ascending' }],
        limit: args.limit as number,
        offset: args.offset as number,
      });
      const log = new LookupLog();
      const orgs = await log.safely('company names', new Names(api).organizations());
      return {
        ...log.report(),
        ...paging(p),
        agents: p.items.map((a) => ({
          ...pick(a, ['instanceUid', 'hostName', 'friendlyName']),
          company: nameOrUid(orgs, a.organizationUid),
          ...pick(a, ['connectionStatus', 'status', 'lastHeartbeatTime', 'version', 'versionStatus', 'type']),
          ...pick(a.computerInfo, ['guestOs']),
          ...(a.isRebootRequired === true ? { rebootRequired: true } : {}),
        })),
      };
    },
  },
  {
    name: 'vspc_list_m365_objects',
    kind: 'read',
    description:
      'Microsoft 365 objects with backups in Veeam Backup for Microsoft 365: users (mailbox, OneDrive), groups, teams and SharePoint sites, with the Microsoft organization, company, repository, number of restore points and latest restore point. Use it to check whether one person or site is backed up (`name`), or with `oldest_first` to find objects whose backups stopped. `company` matches the company the Microsoft organization is mapped to in VSPC; one that is not mapped shows mappedToCompany: false and only the owner of the backup server, so go by microsoftOrganization.',
    params: {
      company: COMPANY,
      name: { type: 'string', maxLength: 200, description: 'Only objects whose name contains this text.' },
      type: { type: 'string', enum: M365_TYPES, description: 'Only this kind of object. Default all.' },
      oldest_first: { type: 'boolean', default: false, description: 'Sort by latest restore point, oldest first. Default: by name.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const path = '/protectedWorkloads/vb365ProtectedObjects';
      const extra = {
        objectNameFilter: args.name as string | undefined,
        objectTypeFilter: args.type as string | undefined,
        orderBy: args.oldest_first ? 'latestRestorePointDate' : 'name',
        orderDirection: 'ascending',
      };
      const log = new LookupLog();
      const mapping = readAll(api, '/infrastructure/vb365Servers/organizations');
      const mappingOf = (r: { items: Row[] } | undefined) => new Map((r?.items ?? []).map((o) => [lower(o.instanceUid), o]));
      const companyOfObject = (o: Row) => {
        const org = mapped.get(lower(o.vb365OrganizationUid));
        if (org?.mappedOrganizationName) return { company: org.mappedOrganizationName };
        return { ...(org ? { mappedToCompany: false } : {}), serverOwner: o.organizationName ?? undefined };
      };
      let mapped: Map<string, Row>;
      let head: Row;
      let items: Row[];
      if (company) {
        // On a shared server the objects carry the server owner's organization, so a company's
        // objects are found through its mapped Microsoft organizations, and paged here.
        const m = await mapping;
        if (!m.complete) throw new Error('Could not read every Microsoft organization, so the objects cannot be narrowed to one company. Try again without company.');
        mapped = mappingOf(m);
        const all = await readAll(api, path, { extra });
        const mine = all.items.filter((o) => {
          const owner = mapped.get(lower(o.vb365OrganizationUid))?.mappedOrganizationUid ?? o.organizationUid;
          return lower(owner) === company.uid;
        });
        const p = pageOf(mine, args);
        head = { ...partial('objects', all), ...p.info };
        items = p.rows;
      } else {
        const [p, m] = await Promise.all([
          api.page(path, { extra, limit: args.limit as number, offset: args.offset as number }),
          log.safely('Microsoft organization mappings', mapping),
        ]);
        mapped = mappingOf(m);
        head = paging(p);
        items = p.items;
      }
      return {
        ...log.report(),
        ...head,
        objects: items.map((o) => ({
          name: o.name,
          type: o.protectedDataType,
          microsoftOrganization: o.vb365OrganizationName,
          // Only the mapped company: on a shared server the object's own organization is the server's owner, not the client.
          ...companyOfObject(o),
          latestRestorePoint: backupTime(o.latestRestorePointDate) === undefined ? null : o.latestRestorePointDate,
          restorePoints: o.restorePointsCount,
          ...(o.archiveRestorePointsCount ? { archiveRestorePoints: o.archiveRestorePointsCount } : {}),
          repository: o.repositoryName,
          server: o.vb365ServerName,
        })),
      };
    },
  },
  {
    name: 'vspc_list_malware_events',
    kind: 'read',
    description:
      'Malware detection events that Veeam raised on backups in the last N hours (default 30 days), newest first: machine, company, type (encrypted data, ransomware extensions or notes, deleted files), malware status, whether someone reviewed it (Created = not reviewed, FalsePositive, ConfirmedPositive), source and message. An event is a detector\'s finding, not proof of an infection. Needs VSPC 9.4 (REST API 3.8, preview).',
    params: {
      hours: { type: 'int', min: 1, max: 8760, default: 720, description: 'Look-back window in hours (default 720 = 30 days).' },
      company: COMPANY,
      unreviewed_only: { type: 'boolean', default: false, description: 'Only events nobody has marked as a false or confirmed positive.' },
      limit: LIMIT,
      offset: OFFSET,
    },
    run: async (args, api) => {
      const since = Date.now() - (args.hours as number) * 3_600_000;
      const company = await companyOf(api, args);
      const all = await needs38(readAll(api, '/protectedWorkloads/malwareEvents', { sort: [{ property: 'detectedTime', direction: 'descending' }], apiVersion: API_3_8 }));
      const recent = all.items.filter((e) => (timeOf(e.detectedTime) ?? 0) >= since);
      const log = new LookupLog();
      const strict = <T>(what: string, p: Promise<T>) => (company ? p : log.safely(what, p));
      const [orgs, vms, servers] = recent.length
        ? await Promise.all([
            log.safely('company names', new Names(api).organizations()),
            strict('virtual machine owners', cachedValue(api, 'vmOwners', NAME_CACHE_TTL_MS, () => readAll(api, '/protectedWorkloads/virtualMachines'), (r) => r.complete)),
            strict('backup server owners', serversIn(api, '/infrastructure/backupServers')),
          ])
        : [];
      const vmOwner = new Map((vms?.items ?? []).map((v) => [lower(v.instanceUid), lower(v.organizationUid)]));
      // A VM on a shared server belongs to its own company, so the server's owner is never shown for a
      // VM whose owner is not known; it is used only for objects that are not VMs.
      const ownerOf = (e: Row) => (e.virtualMachineUid ? vmOwner.get(lower(e.virtualMachineUid)) : servers?.get(lower(e.backupServerUid))?.org) || undefined;
      const unknown = recent.filter((e) => !ownerOf(e)).length;
      const rows = recent
        .filter((e) => !company || ownerOf(e) === company.uid)
        .filter((e) => !args.unreviewed_only || e.state === 'Created')
        .map((e) => ({
          ...pick(e, ['instanceUid', 'detectedTime']),
          machine: e.virtualMachineName ?? e.backupObjectUid,
          company: nameOrUid(orgs, ownerOf(e)),
          backupServer: e.backupServerName ?? nameOf(servers, e.backupServerUid),
          ...pick(e, ['type', 'malwareState', 'state', 'source']),
          message: oneLine(e.message, 400),
        }));
      const p = pageOf(rows, args);
      // Newest first: a list cut short still covers the window once it reaches older events.
      const covered = all.complete || recent.length < all.items.length;
      return { ...(covered ? {} : partial('events', all)), ...log.report(), hours: args.hours, ...p.info, ...(unknown ? { note: `${unknown} events in this window are on a machine whose company is not known${company ? ', so they are not shown here' : ''}.` } : {}), events: p.rows };
    },
  },
  {
    name: 'vspc_list_surebackup_jobs',
    kind: 'read',
    description:
      'SureBackup jobs (Veeam\'s automatic restore tests) on every managed backup server: company, latest result, last and next run, failure message, and how many backup jobs each one tests. Failed and warning results come first. A client with no SureBackup job has no automatic restore test. Needs VSPC 9.4 (REST API 3.8).',
    params: { company: COMPANY, name: NAME, limit: LIMIT, offset: OFFSET },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const all = await needs38(
        readAll(api, '/infrastructure/backupServers/jobs/sureBackupJobs', { extra: { expand: 'BackupServerJob' }, apiVersion: API_3_8 })
      );
      const names = new Names(api);
      const log = new LookupLog();
      const [orgs, servers] = await Promise.all([log.safely('company names', names.organizations()), log.safely('backup server names', names.backupServers())]);
      const rank = (s: unknown) => (s === 'Failed' ? 0 : s === 'Warning' ? 1 : 2);
      const rows = all.items
        .map((s) => ({ s, j: (((s._embedded as Row | null)?.backupServerJob as Row | null) ?? {}) as Row }))
        .filter(({ j }) => (!company || jobBelongsTo('backup_server', j, company.uid)) && contains(j.name, args.name))
        .sort((a, b) => rank(a.j.status) - rank(b.j.status) || String(a.j.name ?? '').localeCompare(String(b.j.name ?? '')))
        .map(({ s, j }) => ({
          uid: s.uniqueUid,
          name: j.name,
          company: nameOrUid(orgs, jobCompanyUid('backup_server', j)),
          backupServer: nameOrUid(servers, j.backupServerUid),
          ...pick(j, ['status', 'isEnabled', 'lastRun', 'lastEndTime', 'lastDuration']),
          ...pick(s, ['nextRunTime']),
          linkedJobs: Array.isArray(s.linkedJobUids) ? s.linkedJobUids.length : undefined,
          failureMessage: oneLine(j.failureMessage, 400),
        }));
      const p = pageOf(rows, args);
      return {
        ...partial('SureBackup jobs', all),
        ...log.report(),
        ...p.info,
        ...(rows.length === 0 ? { note: 'No SureBackup jobs match: no automatic restore tests are set up here.' } : {}),
        jobs: p.rows,
      };
    },
  },
  {
    name: 'vspc_list_instant_recovery_sessions',
    kind: 'read',
    description:
      'Instant Recovery sessions open now, oldest first: workloads running straight from a backup, with company, platform, status, restore point, start time and hours open. One left open too long runs on backup storage and should be migrated to production or stopped, in Veeam. Needs VSPC 9.4 (REST API 3.8).',
    params: { company: COMPANY, limit: LIMIT, offset: OFFSET },
    run: async (args, api) => {
      const company = await companyOf(api, args);
      const all = await needs38(readAll(api, '/infrastructure/backupServers/instantRecoverySessions', { apiVersion: API_3_8 }));
      const names = new Names(api);
      const log = new LookupLog();
      const [orgs, servers] = await Promise.all([log.safely('company names', names.organizations()), log.safely('backup server names', names.backupServers())]);
      const now = Date.now();
      const rows = all.items
        .filter((s) => !company || lower(s.organizationUid) === company.uid)
        .sort((a, b) => (timeOf(a.startTime) ?? 0) - (timeOf(b.startTime) ?? 0))
        .map((s) => {
          const started = timeOf(s.startTime);
          return {
            ...pick(s, ['instanceUid', 'name']),
            company: nameOrUid(orgs, s.organizationUid),
            backupServer: nameOrUid(servers, s.backupServerUid),
            ...pick(s, ['platform', 'status', 'hostName', 'backupName', 'restorePointDate', 'startTime']),
            hoursOpen: started === undefined ? undefined : Math.floor((now - started) / 3_600_000),
            ...pick(s, ['initiator', 'canMigrate', 'canStop']),
          };
        });
      const p = pageOf(rows, args);
      return { ...partial('sessions', all), ...log.report(), ...p.info, ...(rows.length === 0 ? { note: 'No Instant Recovery sessions are open.' } : {}), sessions: p.rows };
    },
  },
];
