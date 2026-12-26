import { describe, expect, it } from 'vitest';
import { TenantStore } from '../src/tenant-store';
import type { ProjectRecord } from '../src/tenancy';
import { makeState } from './tenant-state';

function save(store: TenantStore, input: Partial<ProjectRecord> = {}) {
  return store.fetch(new Request('https://tenant.internal/project', {
    method: 'POST',
    body: JSON.stringify(project(input)),
  }));
}

function lookup(store: TenantStore, repository = 'owner/repo', environment = 'production') {
  const query = new URLSearchParams({ repository, environment });
  return store.fetch(new Request(`https://tenant.internal/project?${query}`));
}

function project(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    tenantId: 'ten_1',
    projectId: 'prj_1',
    provider: 'github',
    repository: 'owner/repo',
    environments: {
      production: {
        minApprovals: 1,
        providerApprovalMode: 'user',
      },
    },
    policyVersion: 1,
    status: 'active',
    createdAt: '2026-10-27T00:00:00Z',
    updatedAt: '2026-10-27T00:00:00Z',
    ...overrides,
  };
}

describe('TenantStore', () => {
  it('resolves a repository/environment to one tenant-scoped project', async () => {
    const { state } = makeState();
    const store = new TenantStore(state);
    const write = await store.fetch(new Request('https://tenant.internal/project', {
      method: 'POST',
      body: JSON.stringify(project()),
    }));
    expect(write.status).toBe(200);

    const read = await store.fetch(new Request(
      'https://tenant.internal/project?repository=owner/repo&environment=production'
    ));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      tenantId: 'ten_1',
      projectId: 'prj_1',
      environment: 'production',
      policy: { minApprovals: 1, providerApprovalMode: 'user' },
    });
  });

  it('returns 404 for a cross-environment lookup', async () => {
    const { state } = makeState();
    const store = new TenantStore(state);
    await store.fetch(new Request('https://tenant.internal/project', {
      method: 'POST',
      body: JSON.stringify(project()),
    }));
    const read = await store.fetch(new Request(
      'https://tenant.internal/project?repository=owner/repo&environment=staging'
    ));
    expect(read.status).toBe(404);
  });

  it('moves the scope on rename and releases the previous repository', async () => {
    const { state, values } = makeState();
    const store = new TenantStore(state);
    await save(store);
    const update = await save(store, { repository: 'Owner/New', createdAt: '2026-11-01T00:00:00Z' });
    expect(await update.json()).toMatchObject({ policyVersion: 2 });
    expect((await lookup(store)).status).toBe(404);
    expect(values.has('repo:owner/repo:production')).toBe(false);
    expect(await (await lookup(store, 'owner/NEW')).json()).toMatchObject({
      projectId: 'prj_1', createdAt: project().createdAt, policyVersion: 2,
    });
    expect((await save(store, { tenantId: 'ten_2' })).status).toBe(200);
    expect(await (await lookup(store)).json()).toMatchObject({ tenantId: 'ten_2' });
  });

  it('releases only removed environments on a case-only repository change', async () => {
    const { state, values } = makeState();
    const store = new TenantStore(state);
    const { production } = project().environments;
    const environments = { staging: production };
    await save(store, { environments: { ...environments, production } });
    await save(store, { repository: 'OWNER/REPO' });
    expect(values.has('repo:owner/repo:staging')).toBe(false);
    expect((await save(store, { projectId: 'prj_2', environments })).status).toBe(200);
    expect((await save(store, { projectId: 'prj_2' })).status).toBe(409);
    expect(await (await lookup(store)).json()).toMatchObject({ projectId: 'prj_1' });
  });

  it.each([
    ['renamed', project({ repository: 'owner/new' })],
    ['removed environment', project({ environments: { staging: project().environments.production } })],
    ['missing project', undefined],
  ] as const)('ignores and reclaims a stale index (%s)', async (_, existing) => {
    const { state, values } = makeState();
    const store = new TenantStore(state);
    const index = { tenantId: 'ten_1', projectId: 'prj_1' };
    values.set('repo:owner/repo:production', index);
    if (existing) values.set('project:ten_1:prj_1', existing);
    expect((await lookup(store)).status).toBe(404);
    expect((await save(store, { tenantId: 'ten_2' })).status).toBe(200);
    expect(await (await lookup(store)).json()).toMatchObject({ tenantId: 'ten_2' });
  });

  it('leaves all keys unchanged when a later environment conflicts', async () => {
    const { state, values } = makeState();
    const store = new TenantStore(state);
    await save(store);
    await save(store, { tenantId: 'ten_2', repository: 'owner/new' });
    const before = new Map(values);
    const { production } = project().environments;
    const response = await save(store, {
      repository: 'owner/new', environments: { staging: production, production },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'project_scope_conflict' });
    expect(values).toEqual(before);
  });

  it('serializes competing claims so only one project can win', async () => {
    const { state, values } = makeState();
    const store = new TenantStore(state);
    const responses = await Promise.all([save(store), save(store, { tenantId: 'ten_2' })]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect([...values.keys()].filter(key => key.startsWith('project:'))).toHaveLength(1);
  });

  it('appends redacted audit events and returns an event id', async () => {
    const { state, values } = makeState();
    const store = new TenantStore(state);
    const response = await store.fetch(new Request('https://tenant.internal/audit', {
      method: 'POST',
      body: JSON.stringify({
        tenantId: 'ten_1',
        eventType: 'approval.decided',
        actorType: 'human',
        result: 'approved',
      }),
    }));
    const body = await response.json() as { eventId: string };
    expect(body.eventId).toMatch(/^evt_/);
    expect([...values.keys()].some(key => key.startsWith('audit:ten_1:'))).toBe(true);
  });
});
