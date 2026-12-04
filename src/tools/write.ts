import type { JsonPatch, WriteApi } from '../client.js';
import { companyIdOf, errorInfo, forgetOrganizations } from './lookups.js';
import type { WriteSpec } from './spec.js';

/** Most companies vspc_set_company_ids changes in one call (one proposal). */
export const MAX_COMPANY_ID_ITEMS = 30;

export interface CompanyIdResult {
  companyUid: string;
  /** The name VSPC has (the expected name when the organisation could not be read). */
  name: string;
  /** companyId before this call; null when it was not set or could not be read. */
  previous: string | null;
  /** companyId after this call: the new value when updated, the unchanged one when skipped, null when failed. */
  new: string | null;
  outcome: 'updated' | 'skipped' | 'failed';
  reason?: string;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * One item of vspc_set_company_ids: read the organisation, check it is the one
 * the caller means and that its companyId may be set, then one PATCH. Never
 * throws: a failure is this item's outcome, and the batch goes on.
 */
async function setCompanyId(
  api: WriteApi,
  item: { companyUid: string; autotaskId: string; expectedName: string },
  overwrite: boolean
): Promise<CompanyIdResult> {
  const { companyUid, autotaskId, expectedName } = item;
  const path = `/organizations/${companyUid}`;
  let org: { name?: unknown; companyId?: unknown } | null;
  try {
    org = await api.get<{ name?: unknown; companyId?: unknown }>(path);
  } catch (err) {
    return { companyUid, name: expectedName, previous: null, new: null, outcome: 'failed', reason: `could not read the organisation: ${errorInfo(err).error}` };
  }
  const name = typeof org?.name === 'string' ? org.name : '';
  const previous = companyIdOf(org);
  const base = { companyUid, name: name || expectedName, previous };
  if (!sameName(name, expectedName)) {
    return { ...base, new: previous, outcome: 'skipped', reason: `name mismatch: VSPC has "${name}", expected "${expectedName}"` };
  }
  if (previous === autotaskId) return { ...base, new: previous, outcome: 'skipped', reason: 'already set' };
  if (previous !== null && !overwrite) {
    return {
      ...base,
      new: previous,
      outcome: 'skipped',
      reason: `has a different companyId (current "${previous}"); call again with overwrite: true to replace it`,
    };
  }
  // `replace` (RFC 6902): companyId is always a member of the organisation (null when not set),
  // so the target exists and replace is valid whether or not it has a value.
  const patch: JsonPatch[] = [{ op: 'replace', path: '/companyId', value: autotaskId }];
  try {
    await api.patch(path, patch);
  } catch (err) {
    return { ...base, new: null, outcome: 'failed', reason: `PATCH failed: ${errorInfo(err).error}` };
  }
  return { ...base, new: autotaskId, outcome: 'updated', ...(previous !== null ? { reason: `replaced "${previous}"` } : {}) };
}

/**
 * Write tools. Each one sends only what the approved proposal names, to fixed
 * VSPC endpoints with validated UIDs, so on the MCP host the proposal an
 * administrator approves is what is sent. Most are exactly one POST with no
 * lookups first. vspc_set_company_ids reads each listed organisation first,
 * and that read can only make it skip an item (wrong name, already set, set to
 * something else), never write anything the proposal does not list.
 * Writes are never retried (a rate-limited write returns the rate_limited
 * error, or is that item's failure in a batch). Each POST carries an
 * X-Request-id derived from the tool and its arguments (client.writeRequestId),
 * and each PATCH one derived from that and the PATCH itself, so VSPC runs an
 * identical repeat within 5 min only once.
 * They need a key that is not read-only.
 */
export const WRITE_SPECS: WriteSpec[] = [
  {
    name: 'vspc_start_job',
    kind: 'write',
    description:
      'Starts a job on a managed Veeam Backup & Replication server now (job UID from vspc_list_jobs or vspc_list_failed_jobs). VSPC queues the start and returns at once; check the result later with vspc_list_jobs.',
    params: { job_uid: { type: 'uuid', required: true, description: 'Job UID (VSPC instanceUid of the job).' } },
    run: async (args, api) => {
      const data = await api.post(`/infrastructure/backupServers/jobs/${args.job_uid}/start`);
      return { requested: 'start', jobUid: args.job_uid, accepted: true, ...(data && typeof data === 'object' ? { response: data } : {}) };
    },
  },
  {
    name: 'vspc_retry_job',
    kind: 'write',
    description:
      'Retries a failed job on a managed Veeam Backup & Replication server (only the failed objects are processed again). VSPC queues the retry and returns at once.',
    params: { job_uid: { type: 'uuid', required: true, description: 'Job UID (VSPC instanceUid of the job).' } },
    run: async (args, api) => {
      const data = await api.post(`/infrastructure/backupServers/jobs/${args.job_uid}/retry`);
      return { requested: 'retry', jobUid: args.job_uid, accepted: true, ...(data && typeof data === 'object' ? { response: data } : {}) };
    },
  },
  {
    name: 'vspc_acknowledge_alarm',
    kind: 'write',
    description: 'Acknowledges a triggered VSPC alarm (alarm UID from vspc_list_alarms) with a comment. The alarm stays until it is resolved.',
    params: {
      alarm_uid: { type: 'uuid', required: true, description: 'Triggered alarm UID (instanceUid from vspc_list_alarms).' },
      comment: { type: 'string', required: true, maxLength: 512, description: 'Why it is acknowledged (shown in VSPC; up to 512 characters).' },
      on_client_portal: { type: 'boolean', default: false, description: 'Also acknowledge it on the client\'s portal.' },
    },
    run: async (args, api) => {
      const data = await api.post(`/alarms/active/${args.alarm_uid}/acknowledge`, {
        comment: args.comment as string,
        resolveOnClients: args.on_client_portal as boolean,
      });
      return { requested: 'acknowledge', alarmUid: args.alarm_uid, accepted: true, ...(data && typeof data === 'object' ? { alarm: data } : {}) };
    },
  },
  {
    name: 'vspc_resolve_alarm',
    kind: 'write',
    description: 'Marks a triggered VSPC alarm as resolved, with a comment. If the cause is still there, VSPC triggers it again.',
    params: {
      alarm_uid: { type: 'uuid', required: true, description: 'Triggered alarm UID (instanceUid from vspc_list_alarms).' },
      comment: { type: 'string', required: true, maxLength: 512, description: 'How it was resolved (shown in VSPC; up to 512 characters).' },
      on_client_portal: { type: 'boolean', default: false, description: 'Also resolve it on the client\'s portal.' },
    },
    run: async (args, api) => {
      const data = await api.post(`/alarms/active/${args.alarm_uid}/resolve`, {
        comment: args.comment as string,
        resolveOnClients: args.on_client_portal as boolean,
      });
      return { requested: 'resolve', alarmUid: args.alarm_uid, accepted: true, ...(data && typeof data === 'object' ? { alarm: data } : {}) };
    },
  },
  {
    name: 'vspc_set_company_ids',
    kind: 'write',
    idempotent: true,
    description:
      `Proposal-gated write: sets companyId on up to ${MAX_COMPANY_ID_ITEMS} VSPC companies per call to their Autotask company ID. ` +
      'companyId is the VSPC organisation field "ID of an organization used for 3rd party applications" (shown by vspc_list_companies and vspc_get_company). ' +
      'For each item, in order: reads the organisation; skips it when its name is not expectedName (trimmed, case-insensitive), when companyId already has this value, ' +
      'or when it has a different value and overwrite is false; otherwise sends one PATCH (JSON Patch replace /companyId), never retried. ' +
      'A failed item does not stop the rest. Returns per item companyUid, name, previous, new, outcome (updated, skipped, failed) and reason, with counts.',
    params: {
      items: {
        type: 'object_list',
        required: true,
        minItems: 1,
        maxItems: MAX_COMPANY_ID_ITEMS,
        uniqueBy: 'companyUid',
        description: `The companies to set, 1 to ${MAX_COMPANY_ID_ITEMS}, each company UID once.`,
        fields: {
          companyUid: { type: 'uuid', required: true, description: 'Company UID (instanceUid from vspc_list_companies; also its organisation UID).' },
          autotaskId: { type: 'digits', required: true, maxLength: 128, description: 'Autotask company ID: a positive whole number as text, e.g. "1234".' },
          expectedName: {
            type: 'string',
            required: true,
            maxLength: 200,
            description: 'The VSPC company name this UID should have. The item is skipped if VSPC has another name (guards against a wrong UID).',
          },
        },
      },
      overwrite: {
        type: 'boolean',
        default: false,
        description: 'Replace a companyId that is already set to a different value. Default false: such companies are skipped.',
      },
    },
    run: async (args, api) => {
      const items = args.items as { companyUid: string; autotaskId: string; expectedName: string }[];
      const overwrite = args.overwrite === true;
      const results: CompanyIdResult[] = [];
      // One at a time, in order: each PATCH is sent once, and a failure never stops the rest.
      for (const item of items) results.push(await setCompanyId(api, item, overwrite));
      const count = (o: CompanyIdResult['outcome']) => results.filter((r) => r.outcome === o).length;
      // Cached organisation lists (vspc_list_companies) must show the new values at once.
      if (results.some((r) => r.outcome !== 'skipped')) forgetOrganizations(api.cacheKey);
      return {
        overwrite,
        counts: { total: results.length, updated: count('updated'), skipped: count('skipped'), failed: count('failed') },
        results,
      };
    },
  },
];
