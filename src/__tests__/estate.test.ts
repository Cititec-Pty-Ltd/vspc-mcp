import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { READ_TOOL_NAMES, dispatchToolCall } from '../tools/index.js';
import { ESTATE_READ_SPECS } from '../tools/estate.js';
import { runWithConfig, setFetchForTests } from '../client.js';
import { clearNameCacheForTests } from '../tools/lookups.js';
import { dataOf, fakeVspc, filterOf, json, page, textOf } from './test-helpers.js';

const config = { origin: 'https://vspc.test:1280', apiKey: 'SECRET-VSPC-KEY-0123456789abcdef', acceptSelfSigned: false };
const C1 = '11111111-1111-4111-8111-111111111111';
const C2 = '22222222-2222-4222-8222-222222222222';
const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const S2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const V1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const NOW = Date.parse('2026-12-31T00:00:00Z');
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const GIB = 1024 ** 3;

const ORGS = page([{ instanceUid: C1, name: 'Provider' }, { instanceUid: C2, name: 'Client Two' }]);
// S1 is the provider's shared server; S2 belongs to Client Two.
const SERVERS = page([{ instanceUid: S1, name: 'VBR-01', organizationUid: C1 }, { instanceUid: S2, name: 'VBR-02', organizationUid: C2 }]);
const base = { '/organizations': ORGS, '/infrastructure/backupServers': SERVERS };
const refused = () => json({ data: null, errors: [{ message: 'Not allowed', type: 'security', code: 403 }] }, 403);

function call(name: string, args: Record<string, unknown> = {}) {
  return runWithConfig(config, () => dispatchToolCall(name, args));
}
function serve(routes: Parameters<typeof fakeVspc>[0]) {
  const vspc = fakeVspc({ ...base, ...routes });
  setFetchForTests(vspc.fn);
  return vspc;
}
const version = (c: { init: RequestInit }) => (c.init.headers as Record<string, string>)['X-Client-Version'];

beforeEach(() => {
  clearNameCacheForTests();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});
afterEach(() => {
  setFetchForTests();
  vi.useRealTimers();
});

it('are all read tools', () => {
  expect(ESTATE_READ_SPECS).toHaveLength(8);
  for (const s of ESTATE_READ_SPECS) expect(READ_TOOL_NAMES).toContain(s.name);
});

describe('vspc_list_repositories', () => {
  const PATH = '/infrastructure/backupServers/repositories';
  const repos = page([
    { instanceUid: 'r1', name: 'Local', backupServerUid: S1, _embedded: { capacity: 100 * GIB, freeSpace: 50 * GIB, isImmutabilityEnabled: false, type: 'Windows' } },
    { instanceUid: 'r1', name: 'Hardened', backupServerUid: S2, _embedded: { capacity: 200 * GIB, freeSpace: 10 * GIB, isImmutabilityEnabled: true, immutabilityInterval: 14 * 86_400, parentRepositoryUid: 'r2' } },
    { instanceUid: 'r2', name: 'Scale-out', backupServerUid: S2, _embedded: { capacity: 0, isCapacityAvailable: false, freeSpace: 0, isFreeSpaceAvailable: false } },
  ]);

  it('lists the fullest first, and those without a size last', async () => {
    const vspc = serve({ [PATH]: repos });
    const out = dataOf(await call('vspc_list_repositories'));
    expect(out.repositories.map((r: { name: string }) => r.name)).toEqual(['Hardened', 'Local', 'Scale-out']);
    expect(out.repositories[0]).toMatchObject({ backupServer: 'VBR-02', company: 'Client Two', freePercent: 5, freeGiB: 10, capacityGiB: 200, immutability: true, immutabilityDays: 14, extentOf: 'Scale-out' });
    expect(out.repositories[2].freePercent).toBeUndefined();
    expect(out.note).toContain('1 of these');
    expect(vspc.calls.find((c) => c.path === PATH)!.url.searchParams.get('expand')).toBe('BackupRepositoryInfo');
  });
  it('filters by free space, company and server, and pages', async () => {
    serve({ [PATH]: repos });
    expect(dataOf(await call('vspc_list_repositories', { max_free_percent: 50 })).total).toBe(2);
    expect(dataOf(await call('vspc_list_repositories', { company: C2 })).total).toBe(2);
    expect(dataOf(await call('vspc_list_repositories', { backup_server_uid: S1 })).total).toBe(1);
    expect(dataOf(await call('vspc_list_repositories', { limit: 1, offset: 1 }))).toMatchObject({ total: 3, count: 1, nextOffset: 2 });
  });
  it('fails rather than show nothing when a company cannot be matched to servers', async () => {
    serve({ [PATH]: repos, '/infrastructure/backupServers': refused });
    expect((await call('vspc_list_repositories', { company: C2 })).isError).toBe(true);
    expect(dataOf(await call('vspc_list_repositories')).lookupErrors).toBeDefined();
  });
  it('treats a server list that was cut short as a failed lookup', async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ instanceUid: `s${i}`, name: 'x', organizationUid: C1 }));
    serve({ [PATH]: repos, '/infrastructure/backupServers': (url) => page(many, 20_001, Number(url.searchParams.get('offset'))) });
    const r = await call('vspc_list_repositories', { company: C2 });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('20000 of 20001');
    expect(dataOf(await call('vspc_list_repositories')).lookupErrors[0].error).toContain('20000 of 20001');
  });
});

describe('vspc_list_stale_backups', () => {
  const VMS = '/protectedWorkloads/virtualMachines';
  const AGENTS = '/protectedWorkloads/computersManagedByConsole';
  const COMPUTERS = '/protectedWorkloads/computersManagedByBackupServer';
  const routes = {
    [VMS]: page([{ name: 'vm-old', organizationUid: C2, backupServerUid: S1, latestRestorePointDate: ago(10) }, { name: 'vm-ok', organizationUid: C2, backupServerUid: S1, latestRestorePointDate: ago(1) }]),
    [AGENTS]: page([{ name: 'pc-never', organizationUid: C1, latestRestorePointDate: '0001-01-01T00:00:00.0000000+00:00' }]),
    [COMPUTERS]: page([{ name: 'srv-null', organizationUid: C2, backupServerUid: S2, latestRestorePointDate: null }]),
  };
  it('lists machines with an old backup or none, across all three sources', async () => {
    serve(routes);
    const out = dataOf(await call('vspc_list_stale_backups'));
    expect(out).toMatchObject({ complete: true, total: 3, olderThanDays: 3 });
    expect(out.machines.map((m: { name: string }) => m.name)).toEqual(['pc-never', 'srv-null', 'vm-old']);
    expect(out.machines[0]).toMatchObject({ latestRestorePoint: null, daysAgo: null, managedBy: 'VSPC' });
    expect(out.machines[2]).toMatchObject({ daysAgo: 10, company: 'Client Two', backupServer: 'VBR-01' });
    expect(out.byCompany).toEqual([{ company: 'Client Two', count: 2 }, { company: 'Provider', count: 1 }]);
  });
  it('says so when a source could not be read, and fails when none could', async () => {
    serve({ ...routes, [AGENTS]: refused });
    const out = dataOf(await call('vspc_list_stale_backups'));
    expect(out).toMatchObject({ complete: false, total: 2 });
    expect(out.warning).toContain('could not read computers managed by VSPC');
    serve({ ...routes, [VMS]: refused });
    expect((await call('vspc_list_stale_backups', { kinds: ['vm'] })).isError).toBe(true);
  });
  it('lists an old copy of a machine that is still backed up last, and does not count it', async () => {
    const vm = (name: string, days: number, server = S1) => ({ name, organizationUid: C2, backupServerUid: server, latestRestorePointDate: ago(days) });
    serve({ ...routes, [VMS]: page([vm('DC01', 90), vm('dc01', 1), vm('RED', 80), vm('RED', 70), vm('APP', 60), vm('APP', 1, S2)]) });
    const out = dataOf(await call('vspc_list_stale_backups', { kinds: ['vm'] }));
    expect(out.machines.map((m: { name: string }) => m.name)).toEqual(['RED', 'RED', 'APP', 'DC01']);
    expect(out.machines[3].newerCopy).toBe(ago(1));
    expect(out.machines[2].newerCopy).toBeUndefined();
    expect(out.byCompany).toEqual([{ company: 'Client Two', count: 3 }]);
    expect(out.note).toContain('1 of these');
    // A computer of the same name is another machine: its backup does not cover the VM.
    serve({ ...routes, [VMS]: page([vm('SRV', 90)]), [COMPUTERS]: page([vm('SRV', 1)]) });
    expect(dataOf(await call('vspc_list_stale_backups', { name: 'SRV' })).machines[0].newerCopy).toBeUndefined();
  });
  it('sends the company to VSPC', async () => {
    const vspc = serve(routes);
    await call('vspc_list_stale_backups', { company: C2, kinds: ['vm'] });
    expect(filterOf(vspc.calls.find((c) => c.path === VMS)!.url)).toEqual([{ property: 'organizationUid', operation: 'equals', value: C2 }]);
    expect(vspc.calls.some((c) => c.path === AGENTS)).toBe(false);
  });
});

describe('vspc_list_server_licenses', () => {
  const routes = {
    '/licensing/backupServers': page([
      { backupServerUid: S1, type: 'Rental', status: 'Valid', expirationDate: ago(-200), units: 10, usedUnits: 4, email: 'person@example.test' },
      { backupServerUid: S2, type: 'Perpetual', status: 'Warning', expirationDate: null, supportExpirationDate: ago(-20) },
    ]),
    '/licensing/vb365Servers': page([{ vb365ServerUid: 'm1', type: 'Subscription', status: 'Expired', expirationDate: ago(5), licensedUsers: 50 }]),
    '/infrastructure/vb365Servers': page([{ instanceUid: 'm1', name: 'M365-01', organizationUid: C1 }]),
  };
  it('puts the soonest expiry first and leaves out contact details', async () => {
    serve(routes);
    const r = await call('vspc_list_server_licenses');
    const out = dataOf(r);
    expect(out.licenses.map((l: { server: string }) => l.server)).toEqual(['M365-01', 'VBR-01', 'VBR-02']);
    expect(out.licenses[0]).toMatchObject({ daysLeft: -5, product: 'Backup for Microsoft 365', company: 'Provider' });
    expect(textOf(r)).not.toContain('person@example.test');
  });
  it('counts support expiry too, and filters by owner', async () => {
    serve(routes);
    expect(dataOf(await call('vspc_list_server_licenses', { expiring_within_days: 30 })).total).toBe(2);
    expect(dataOf(await call('vspc_list_server_licenses', { company: C2 })).licenses[0]).toMatchObject({ server: 'VBR-02', supportDaysLeft: 20 });
  });
});

it('vspc_list_management_agents sends its filters and shows the longest silent first', async () => {
  const PATH = '/infrastructure/managementAgents';
  const vspc = serve({
    [PATH]: page([{ instanceUid: 'g1', hostName: 'SRV1', organizationUid: C2, connectionStatus: 'Inaccessible', lastHeartbeatTime: ago(9), isRebootRequired: true, computerInfo: { guestOs: 'Windows', macAddresses: ['00-00-5E-00-53-01'] } }]),
  });
  const r = await call('vspc_list_management_agents', { connection_statuses: ['inaccessible'], name: 'srv' });
  expect(dataOf(r).agents[0]).toMatchObject({ hostName: 'SRV1', company: 'Client Two', guestOs: 'Windows', rebootRequired: true });
  expect(textOf(r)).not.toContain('00-00-5E');
  const url = vspc.calls.find((c) => c.path === PATH)!.url;
  expect(filterOf(url)).toEqual([
    { property: 'hostName', operation: 'contains', collation: 'ignorecase', value: 'srv' },
    { property: 'connectionStatus', operation: 'equals', value: 'Inaccessible' },
  ]);
  expect(JSON.parse(url.searchParams.get('sort')!)).toEqual([{ property: 'lastHeartbeatTime', direction: 'ascending' }]);
});

describe('vspc_list_m365_objects', () => {
  const PATH = '/protectedWorkloads/vb365ProtectedObjects';
  const MAP = '/infrastructure/vb365Servers/organizations';
  const objects = page([
    { name: 'Alex', protectedDataType: 'User', vb365OrganizationUid: 'o2', vb365OrganizationName: 'two.example', organizationUid: C1, organizationName: 'Provider', latestRestorePointDate: ago(1), restorePointsCount: 3 },
    { name: 'Own', protectedDataType: 'Site', vb365OrganizationUid: 'o1', organizationUid: C1, organizationName: 'Provider', latestRestorePointDate: ago(2) },
  ]);
  const map = page([{ instanceUid: 'o2', mappedOrganizationUid: C2, mappedOrganizationName: 'Client Two' }, { instanceUid: 'o1', mappedOrganizationUid: null }]);
  it('uses the mapped company, not the owner of a shared server', async () => {
    const vspc = serve({ [PATH]: objects, [MAP]: map });
    const out = dataOf(await call('vspc_list_m365_objects', { oldest_first: true, type: 'user' }));
    expect(out.objects.map((o: { company?: string }) => o.company)).toEqual(['Client Two', undefined]);
    expect(out.objects[1]).toMatchObject({ mappedToCompany: false, serverOwner: 'Provider' });
    const q = vspc.calls.find((c) => c.path === PATH)!.url.searchParams;
    expect([q.get('orderBy'), q.get('objectTypeFilter')]).toEqual(['latestRestorePointDate', 'User']);
    expect(dataOf(await call('vspc_list_m365_objects', { company: C2 })).objects.map((o: { name: string }) => o.name)).toEqual(['Alex']);
    expect(dataOf(await call('vspc_list_m365_objects', { company: C1 })).objects.map((o: { name: string }) => o.name)).toEqual(['Own']);
  });
  it('leaves the company out when the mappings cannot be read', async () => {
    serve({ [PATH]: objects, [MAP]: refused });
    const out = dataOf(await call('vspc_list_m365_objects'));
    expect(out.objects[0].company).toBeUndefined();
    expect(out.lookupErrors).toBeDefined();
    expect((await call('vspc_list_m365_objects', { company: C2 })).isError).toBe(true);
  });
});

describe('VSPC 9.4 reads', () => {
  const EVENTS = '/protectedWorkloads/malwareEvents';
  const SURE = '/infrastructure/backupServers/jobs/sureBackupJobs';
  const RECOVERY = '/infrastructure/backupServers/instantRecoverySessions';

  it('lists malware events with the VM\'s own company', async () => {
    const vspc = serve({
      [EVENTS]: page([
        { instanceUid: 'm1', detectedTime: ago(1), type: 'EncryptedData', state: 'Created', malwareState: 'Suspicious', backupServerUid: S1, virtualMachineUid: V1, virtualMachineName: 'vm1' },
        { instanceUid: 'm2', detectedTime: ago(2), state: 'FalsePositive', backupServerUid: S1, virtualMachineUid: 'gone', virtualMachineName: 'vm-gone' },
        { instanceUid: 'm3', detectedTime: ago(3), state: 'Created', backupServerUid: S1, backupObjectUid: 'x' },
        { instanceUid: 'm4', detectedTime: ago(60), state: 'Created', backupServerUid: S1 },
      ]),
      '/protectedWorkloads/virtualMachines': page([{ instanceUid: V1, organizationUid: C2 }]),
    });
    const out = dataOf(await call('vspc_list_malware_events'));
    expect(out.events.map((e: { company?: string }) => e.company)).toEqual(['Client Two', undefined, 'Provider']);
    expect(out.note).toContain('1 events');
    expect(version(vspc.calls.find((c) => c.path === EVENTS)!)).toBe('3.8');
    expect(dataOf(await call('vspc_list_malware_events', { company: C2 })).total).toBe(1);
    expect(dataOf(await call('vspc_list_malware_events', { unreviewed_only: true })).total).toBe(2);
  });

  it('lists SureBackup jobs, failures first', async () => {
    const job = (name: string, status: string, org: string) => ({ uniqueUid: name, linkedJobUids: ['a', 'b'], nextRunTime: null, _embedded: { backupServerJob: { name, status, backupServerUid: S1, mappedOrganizationUid: org, failureMessage: status === 'Failed' ? 'VM did\r\nnot start' : null } } });
    const vspc = serve({ [SURE]: page([job('A', 'Success', C1), job('B', 'Failed', C2)]) });
    const out = dataOf(await call('vspc_list_surebackup_jobs'));
    expect(out.jobs[0]).toMatchObject({ name: 'B', status: 'Failed', company: 'Client Two', linkedJobs: 2, failureMessage: 'VM did not start' });
    const c = vspc.calls.find((x) => x.path === SURE)!;
    expect([version(c), c.url.searchParams.get('expand')]).toEqual(['3.8', 'BackupServerJob']);
    expect(dataOf(await call('vspc_list_surebackup_jobs', { company: C1 })).total).toBe(1);
  });

  it('lists open Instant Recovery sessions, oldest first', async () => {
    serve({ [RECOVERY]: page([{ instanceUid: 'i1', name: 'new', organizationUid: C1, startTime: ago(1) }, { instanceUid: 'i2', name: 'old', organizationUid: C2, startTime: ago(3) }]) });
    const out = dataOf(await call('vspc_list_instant_recovery_sessions'));
    expect(out.sessions[0]).toMatchObject({ name: 'old', hoursOpen: 72, company: 'Client Two' });
    serve({ [RECOVERY]: page([]) });
    expect(dataOf(await call('vspc_list_instant_recovery_sessions')).note).toContain('No Instant Recovery');
  });

  it.each([['vspc_list_malware_events', EVENTS], ['vspc_list_surebackup_jobs', SURE], ['vspc_list_instant_recovery_sessions', RECOVERY]])('%s says when the console is too old', async (tool, path) => {
    serve({ [path]: () => json({ data: null, errors: [{ message: 'Not found', type: 'logical', code: 404 }] }, 404) });
    const r = await call(tool);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('needs VSPC REST API 3.8 (VSPC 9.4 or later)');
    serve({ [path]: () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) });
    expect(textOf(await call(tool))).toContain('needs VSPC REST API 3.8 (VSPC 9.4 or later)');
  });
});
