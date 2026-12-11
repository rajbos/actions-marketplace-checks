export type MirrorExistence =
  | { kind: 'exists' }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

export interface MirrorCreationDependencies {
  sourceExists: (owner: string, repo: string) => Promise<MirrorExistence>;
  mirrorExists: (name: string) => Promise<MirrorExistence>;
  createRepository: (name: string) => Promise<{ kind: 'success' } | { kind: 'error'; message: string }>;
  initialize: (owner: string, repo: string, name: string) => Promise<{ kind: 'success' } | { kind: 'error'; message: string }>;
  injectCodeql: (owner: string, repo: string, name: string) => Promise<{ kind: 'success' } | { kind: 'error'; message: string }>;
  report: (message: string) => void;
}

export async function createMirror(
  owner: string, repo: string, dependencies: MirrorCreationDependencies,
): Promise<{ kind: 'success' } | { kind: 'error'; message: string }> {
  const safePart = (value: string) => value.trim().length > 0 && value !== '.' && value !== '..' &&
    !/[\u0000-\u001f\u007f/\\]/.test(value);
  if (!safePart(owner) || !repo.split('/').every(safePart)) {
    return { kind: 'error', message: 'Invalid upstream owner or repository' };
  }
  const name = `${owner}_${repo.replaceAll('/', '_')}`;
  const source = await dependencies.sourceExists(owner, repo);
  if (source.kind === 'error') return source;
  if (source.kind === 'missing') return { kind: 'error', message: 'Upstream repository not found' };
  const mirror = await dependencies.mirrorExists(name);
  if (mirror.kind === 'error') return mirror;
  if (mirror.kind === 'exists') return { kind: 'success' };
  const created = await dependencies.createRepository(name);
  if (created.kind === 'error') {
    const recheck = await dependencies.mirrorExists(name);
    if (recheck.kind === 'exists') return { kind: 'success' };
    if (recheck.kind === 'error') return recheck;
    return created;
  }
  const initialized = await dependencies.initialize(owner, repo, name);
  if (initialized.kind === 'error') return initialized;
  const injection = await dependencies.injectCodeql(owner, repo, name);
  if (injection.kind === 'error') dependencies.report(`CodeQL injection failed for ${name}: ${injection.message}`);
  return { kind: 'success' };
}
