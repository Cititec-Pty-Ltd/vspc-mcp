import type { Api } from '../client.js';
import { VspcRateLimitError } from '../types.js';
import { InputError, isUuid, oneLine } from './shared.js';

/** How long the organisation and backup server name lists are reused. */
export const NAME_CACHE_TTL_MS = 5 * 60_000;

/**
 * How long lists that rarely change are reused: alarm templates, Pulse tenants,
 * VDC Vault tenants. A new or renamed one can take up to this long to show.
 */
export const SLOW_CACHE_TTL_MS = 60 * 60_000;

type NameMap = Map<string, string>;
// Process-wide: one entry per console and key (Api.cacheKey) and list. A request in flight is
// shared; a failed one is dropped at once, so the next call tries again.
const nameCache = new Map<string, { expires: number; value: Promise<unknown> }>();

export function clearNameCacheForTests(): void {
  nameCache.clear();
}

/** Drops the cached organisation list of a console and key, after a write changed an organisation. */
export function forgetOrganizations(cacheKey: string): void {
  nameCache.delete(`${cacheKey}|organizations`);
}

/**
 * One list per console and key, reused for `ttlMs`. A failed load is never
 * kept, nor one `keep` rejects (a list read only in part).
 */
export function cachedValue<T>(api: Api, list: string, ttlMs: number, load: () => Promise<T>, keep?: (value: T) => boolean): Promise<T> {
  const key = `${api.cacheKey}|${list}`;
  const now = Date.now();
  const hit = nameCache.get(key);
  if (hit && hit.expires > now) return hit.value as Promise<T>;
  const value = load();
  nameCache.set(key, { expires: now + ttlMs, value });
  const drop = () => {
    if (nameCache.get(key)?.value === value) nameCache.delete(key);
  };
  value.then((v) => (keep && !keep(v) ? drop() : undefined), drop);
  return value;
}

/** Every item of a rarely-changing collection, cached for SLOW_CACHE_TTL_MS when read in full. */
export function cachedAll<T = Record<string, unknown>>(
  api: Api,
  path: string,
  maxItems: number,
  apiVersion?: string
): Promise<{ items: T[]; total: number; complete: boolean }> {
  return cachedValue(api, `all:${path}`, SLOW_CACHE_TTL_MS, () => api.all<T>(path, { apiVersion }, { maxItems }), (r) => r.complete);
}

function cachedNames(api: Api, list: string, load: () => Promise<NameMap>): Promise<NameMap> {
  return cachedValue(api, list, NAME_CACHE_TTL_MS, load);
}

function uidNameMap(items: { instanceUid?: string; name?: string }[]): NameMap {
  return new Map(items.filter((o) => o.instanceUid).map((o) => [String(o.instanceUid).toLowerCase(), String(o.name ?? '')]));
}

/** An organisation from GET /organizations: its name and `companyId` (the ID other systems, such as a PSA, know it by; null when not set). */
export interface OrgRecord {
  name: string;
  companyId: string | null;
}

/** An organisation's companyId, or null when it is not set (VSPC returns null or ""). */
export function companyIdOf(org: { companyId?: unknown } | null | undefined): string | null {
  const v = org?.companyId;
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

const derivedNames = new WeakMap<Map<string, OrgRecord>, NameMap>();

/**
 * Name lookups, so results show company and server names instead of bare
 * UIDs. The organisation and backup server lists are cached for
 * NAME_CACHE_TTL_MS per console and key; agent names are per call.
 */
export class Names {
  private agents = new Map<string, Promise<string | undefined>>();

  constructor(private readonly api: Api) {}

  /**
   * UID -> name and companyId for every organization (companies, resellers,
   * the provider): one paged GET /organizations, cached for NAME_CACHE_TTL_MS
   * (vspc_set_company_ids drops it after a change).
   */
  organizationRecords(): Promise<Map<string, OrgRecord>> {
    return cachedValue(this.api, 'organizations', NAME_CACHE_TTL_MS, () =>
      this.api
        .all<{ instanceUid?: string; name?: string; companyId?: string | null }>('/organizations', {}, { maxItems: 20_000 })
        .then(
          (r) =>
            new Map(
              r.items
                .filter((o) => o.instanceUid)
                .map((o) => [String(o.instanceUid).toLowerCase(), { name: String(o.name ?? ''), companyId: companyIdOf(o) }])
            )
        )
    );
  }

  /** UID -> name for every organization (companies, resellers, the provider). */
  async organizations(): Promise<NameMap> {
    const records = await this.organizationRecords();
    let names = derivedNames.get(records);
    if (!names) {
      names = new Map([...records].map(([uid, r]) => [uid, r.name]));
      derivedNames.set(records, names);
    }
    return names;
  }

  /** UID -> name for every managed Veeam Backup & Replication server. */
  backupServers(): Promise<NameMap> {
    return cachedNames(this.api, 'backupServers', () =>
      this.api
        .all<{ instanceUid?: string; name?: string }>('/infrastructure/backupServers', {}, { maxItems: 20_000 })
        .then((r) => uidNameMap(r.items))
    );
  }

  /**
   * Computer name of a Veeam backup agent (one GET per agent, remembered for
   * this call). It rejects when the GET fails: callers go through
   * agentNames(), which records the failure in the LookupLog.
   */
  agentName(uid: string): Promise<string | undefined> {
    const key = uid.toLowerCase();
    let p = this.agents.get(key);
    if (!p) {
      p = this.api.get<{ name?: string }>(`/infrastructure/backupAgents/${key}`).then((a) => (a?.name ? String(a.name) : undefined));
      this.agents.set(key, p);
    }
    return p;
  }

  async org(uid: unknown): Promise<string | undefined> {
    if (typeof uid !== 'string' || !uid) return undefined;
    return (await this.organizations()).get(uid.toLowerCase());
  }

  async server(uid: unknown): Promise<string | undefined> {
    if (typeof uid !== 'string' || !uid) return undefined;
    return (await this.backupServers()).get(uid.toLowerCase());
  }
}

/**
 * A failure, safe to return: the message (request errors are written by the
 * client with the method and path only, never the key or the query string,
 * and any bearer token is masked again here), the HTTP status, and for a 429
 * the wait. Used for sourceErrors, lookupErrors and sessionCountsError.
 */
export interface ErrorInfo {
  error: string;
  httpStatus?: number;
  rateLimited?: true;
  retryAfterSeconds?: number;
}

export function errorInfo(err: unknown): ErrorInfo {
  const raw = err instanceof Error ? err.message : String(err);
  const out: ErrorInfo = {
    error: oneLine(raw.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [REDACTED]'), 400) ?? 'unknown error',
  };
  const status = (err as { httpStatus?: unknown })?.httpStatus;
  if (typeof status === 'number') out.httpStatus = status;
  if (err instanceof VspcRateLimitError) {
    out.rateLimited = true;
    out.retryAfterSeconds = err.retryAfterSeconds;
  }
  return out;
}

/**
 * Lookups are a convenience: if one fails, results still come back (with UIDs
 * instead of names, or without session counts), but the reason is kept and
 * returned as lookupErrors, so a 403 is not mistaken for a passing glitch.
 */
export type LookupError = { lookup: string } & ErrorInfo & { count?: number };

const UID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export class LookupLog {
  private readonly errors: LookupError[] = [];

  async safely<T>(lookup: string, p: Promise<T>): Promise<T | undefined> {
    try {
      return await p;
    } catch (err) {
      this.record(lookup, err);
      return undefined;
    }
  }

  /**
   * Records a failed lookup. The same failure again (e.g. 30 agent-name GETs
   * all refused with 403) adds to `count` instead of a new entry.
   */
  record(lookup: string, err: unknown): void {
    const info = errorInfo(err);
    // Per-item requests (one GET per agent) differ only in the UID in the path.
    const shape = (s: string) => s.replace(UID_IN_TEXT, '{uid}');
    const same = this.errors.find((e) => e.lookup === lookup && shape(e.error) === shape(info.error) && e.httpStatus === info.httpStatus);
    if (same) {
      same.count = (same.count ?? 1) + 1;
      same.error = shape(same.error);
    } else {
      this.errors.push({ lookup, ...info });
    }
  }

  /** The error for one lookup, if it failed. */
  errorFor(lookup: string): ErrorInfo | undefined {
    const e = this.errors.find((x) => x.lookup === lookup);
    if (!e) return undefined;
    const { lookup: _l, count: _c, ...info } = e;
    return info;
  }

  /** `{ lookupErrors }` when any lookup failed; spread into a tool's output. */
  report(): { lookupErrors?: LookupError[] } {
    return this.errors.length ? { lookupErrors: this.errors.map((e) => ({ ...e })) } : {};
  }
}

/** Most agent-name lookups per tool call (one GET each); agents past it show their UID, and the log says so. */
export const MAX_AGENT_LOOKUPS = 40;

/**
 * Computer names for these agent UIDs (lower-cased keys), at most
 * MAX_AGENT_LOOKUPS of them. Every agent that is not named, because its GET
 * failed or because of the cap, is reported in the log.
 */
export async function agentNames(names: Names, uids: string[], log: LookupLog): Promise<Map<string, string | undefined>> {
  const unique = [...new Set(uids.map((u) => u.toLowerCase()).filter(Boolean))];
  const looked = unique.slice(0, MAX_AGENT_LOOKUPS);
  const out = new Map<string, string | undefined>();
  await Promise.all(looked.map(async (u) => out.set(u, await log.safely('agent names', names.agentName(u)))));
  const skipped = unique.length - looked.length;
  if (skipped > 0) {
    log.record(
      'agent names',
      new Error(`${skipped} of ${unique.length} agents were not looked up (at most ${MAX_AGENT_LOOKUPS} per call); they show their UID`)
    );
  }
  return out;
}

/** Most company-name matches read when resolving a name. */
export const MAX_NAME_MATCHES = 1_000;

/**
 * A company given as a UID or a name. A name matches case-insensitively,
 * exactly first, then as part of the name; more than one partial match is an
 * error that lists them. Every match is read (up to MAX_NAME_MATCHES) before
 * deciding, so an exact match is found wherever it sorts.
 */
export async function resolveCompany(api: Api, value: string): Promise<{ uid: string; name?: string }> {
  if (isUuid(value)) return { uid: value.trim().toLowerCase() };
  const wanted = value.trim();
  const found = await api.all<{ instanceUid?: string; name?: string }>(
    '/organizations/companies',
    {
      filter: [{ property: 'name', operation: 'contains', collation: 'ignorecase', value: wanted }],
      sort: [{ property: 'name', direction: 'ascending' }],
    },
    { maxItems: MAX_NAME_MATCHES }
  );
  const companies = found.items.filter((c) => c.instanceUid && c.name);
  const exact = companies.filter((c) => String(c.name).toLowerCase() === wanted.toLowerCase());
  // A partial match only counts as the answer when every match was read.
  const pickOne = exact.length === 1 ? exact : companies.length === 1 && found.complete ? companies : [];
  if (pickOne.length === 1) return { uid: String(pickOne[0].instanceUid).toLowerCase(), name: String(pickOne[0].name) };
  if (companies.length === 0) {
    throw new InputError(`No VSPC company name contains "${wanted}". vspc_list_companies lists them.`);
  }
  const names = companies.slice(0, 15).map((c) => `${c.name} (${c.instanceUid})`);
  const partial = found.complete ? '' : ` (only the first ${found.items.length} were read)`;
  throw new InputError(
    `"${wanted}" matches ${found.total} companies${partial}${exact.length > 1 ? `, ${exact.length} of them exactly` : ''}; give the full name or the UID: ${names.join('; ')}${found.total > 15 ? '; ...' : ''}`
  );
}

/**
 * How every tool names a company, server or computer: the name when the lookup
 * found one, otherwise the UID itself, so a failed or incomplete lookup never
 * loses the reference. Undefined only when there is no UID at all.
 */
export function nameOrUid(names: ReadonlyMap<string, string | undefined> | undefined, uid: unknown): string | undefined {
  if (typeof uid !== 'string' || uid.trim() === '') return undefined;
  const id = uid.trim();
  return names?.get(id.toLowerCase()) || id;
}
