import type { AuditEvent, ProjectRecord, ResolvedProject, TenantRecord } from './tenancy';

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

type ProjectId = Pick<ProjectRecord, 'tenantId' | 'projectId'>;

function projectKey(id: ProjectId): string {
  return `project:${id.tenantId}:${id.projectId}`;
}

function scopeKey(repository: string, environment: string): string {
  return `repo:${repository.toLowerCase()}:${environment}`;
}

function sameProject(a: ProjectId, b: ProjectId): boolean {
  return a.tenantId === b.tenantId && a.projectId === b.projectId;
}

// Older writes left stale indexes after a rename. The project record is authoritative.
async function indexedProject(
  storage: Pick<DurableObjectTransaction, 'get'>,
  repository: string,
  environment: string
): Promise<ProjectRecord | undefined> {
  const owner = await storage.get<ProjectId>(scopeKey(repository, environment));
  if (!owner) return;
  const project = await storage.get<ProjectRecord>(projectKey(owner));
  if (!project || !sameProject(owner, project)) return;
  if (project.repository.toLowerCase() !== repository.toLowerCase()) return;
  return project;
}

async function saveProject(txn: DurableObjectTransaction, input: ProjectRecord) {
  const key = projectKey(input);
  const existing = await txn.get<ProjectRecord>(key);
  if (existing && !sameProject(existing, input)) return;

  // Check every claim before changing any keys, including ones held by this project.
  const scopes = new Set<string>();
  for (const environment of Object.keys(input.environments)) {
    const current = await indexedProject(txn, input.repository, environment);
    if (current && Object.hasOwn(current.environments, environment) && !sameProject(current, input)) {
      return;
    }
    scopes.add(scopeKey(input.repository, environment));
  }

  if (existing) {
    for (const environment of Object.keys(existing.environments)) {
      const oldKey = scopeKey(existing.repository, environment);
      if (scopes.has(oldKey)) continue;
      const owner = await txn.get<ProjectId>(oldKey);
      if (owner && sameProject(owner, input)) await txn.delete(oldKey);
    }
  }

  const project: ProjectRecord = {
    ...input,
    policyVersion: existing ? existing.policyVersion + 1 : input.policyVersion,
    createdAt: existing?.createdAt ?? input.createdAt,
    updatedAt: new Date().toISOString(),
  };
  await txn.put(key, project);
  const owner = { tenantId: project.tenantId, projectId: project.projectId };
  for (const scope of scopes) await txn.put(scope, owner);
  return { ...owner, policyVersion: project.policyVersion };
}

export class TenantStore {
  constructor(private state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/tenant' && request.method === 'POST') {
      const tenant = await request.json() as TenantRecord;
      if (!tenant.tenantId || !tenant.name) return json({ error: 'invalid_tenant' }, 400);
      await this.state.storage.put(`tenant:${tenant.tenantId}`, tenant);
      return json({ tenantId: tenant.tenantId });
    }

    if (url.pathname === '/project' && request.method === 'POST') {
      const input = await request.json() as ProjectRecord;
      if (!input.tenantId || !input.projectId || !input.repository || !input.environments) {
        return json({ error: 'invalid_project' }, 400);
      }
      const result = await this.state.storage.transaction(txn => saveProject(txn, input));
      if (!result) return json({ error: 'project_scope_conflict' }, 409);
      return json(result);
    }

    if (url.pathname === '/project' && request.method === 'GET') {
      const repository = url.searchParams.get('repository');
      const environment = url.searchParams.get('environment');
      if (!repository || !environment) return json({ error: 'invalid_lookup' }, 400);
      const project = await indexedProject(this.state.storage, repository, environment);
      if (!project) return json({ error: 'project_not_found' }, 404);
      if (!Object.hasOwn(project.environments, environment)) {
        return json({ error: 'environment_not_found' }, 404);
      }
      const policy = project.environments[environment];
      return json({ ...project, environment, policy } satisfies ResolvedProject);
    }

    if (url.pathname === '/audit' && request.method === 'POST') {
      const input = await request.json() as AuditEvent;
      const eventId = `evt_${crypto.randomUUID()}`;
      const event: AuditEvent = {
        ...input,
        eventId,
        createdAt: input.createdAt ?? new Date().toISOString(),
      };
      await this.state.storage.put(
        `audit:${input.tenantId}:${Date.now()}:${eventId}`,
        event
      );
      return json({ eventId });
    }

    return json({ error: 'not_found' }, 404);
  }
}
