import { createSign } from 'node:crypto';
import type { GitHubTransport } from './github-api.js';

export interface AppCredential {
  appId: string;
  privateKey: string;
}

export interface AppToken {
  token: string;
  appId: string;
  expiresAt?: string | null;
}

export interface AppApiRequest {
  method: 'GET' | 'POST';
  url: string;
  jwt: string;
  body?: Record<string, unknown>;
}

export interface AppApiResponse {
  status: number;
  body: unknown;
  link?: string;
}

export interface InstallationToken {
  token: string;
  expiresAt: string | null;
  installationId: string;
  organization: string | null;
  permissions: unknown;
  repositories: unknown;
}

type AppApi = (request: AppApiRequest) => Promise<AppApiResponse>;

export function appApiTransport(transport: GitHubTransport): AppApi {
  return async (request) => {
    const response = await transport({
      method: request.method,
      url: request.url,
      headers: {
        Authorization: `Bearer ${request.jwt}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'actions-marketplace-checks',
        ...(request.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
    });
    let body: unknown;
    try {
      body = JSON.parse(response.body);
    } catch {
      throw new Error('Invalid GitHub App API response');
    }
    const link = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'link')?.[1];
    return link === undefined ? { status: response.status, body } : { status: response.status, body, link };
  };
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nextLink(header: string | undefined): string | null {
  if (!header) return null;
  for (const section of header.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(section);
    if (match) return match[1]!;
  }
  return null;
}

export async function getInstallationToken(
  request: AppApi,
  credential: AppCredential,
  organization: string,
  now: Date,
): Promise<InstallationToken> {
  if (!organization.trim()) throw new Error('Target organization is required');
  const jwt = createAppJwt(credential.appId, credential.privateKey, now);
  let url: string | null = 'https://api.github.com/app/installations?per_page=100';
  const seen = new Set<string>();
  let installationId: string | null = null;
  while (url) {
    const parsedUrl = new URL(url);
    if (parsedUrl.origin !== 'https://api.github.com' || seen.has(url)) {
      throw new Error('Invalid GitHub App installations pagination link');
    }
    seen.add(url);
    const response = await request({ method: 'GET', url, jwt });
    if (response.status < 200 || response.status >= 300) throw new Error(`GitHub App installations request failed (HTTP ${response.status})`);
    if (!Array.isArray(response.body)) throw new Error('Invalid GitHub App installations response');
    for (const item of response.body) {
      const installation = objectValue(item);
      const account = objectValue(installation?.account);
      const identifiers = [account?.login, account?.slug];
      if (identifiers.some((id) => typeof id === 'string' && id.toLowerCase() === organization.toLowerCase())) {
        const id = installation?.id;
        if ((typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) &&
            (typeof id !== 'string' || !/^[1-9][0-9]*$/.test(id))) {
          throw new Error('Invalid GitHub App installation ID');
        }
        installationId = String(id);
        break;
      }
    }
    if (installationId) break;
    url = nextLink(response.link);
  }
  if (!installationId) throw new Error(`Unable to find a GitHub App installation for organization [${organization}]`);
  const response = await request({
    method: 'POST',
    url: `https://api.github.com/app/installations/${installationId}/access_tokens`,
    jwt,
    body: {},
  });
  if (response.status < 200 || response.status >= 300) throw new Error(`GitHub App token request failed (HTTP ${response.status})`);
  const tokenData = objectValue(response.body);
  if (typeof tokenData?.token !== 'string' || !tokenData.token.trim()) {
    throw new Error('GitHub App installation token response did not include a token');
  }
  return {
    token: tokenData.token,
    expiresAt: typeof tokenData.expires_at === 'string' ? tokenData.expires_at : null,
    installationId,
    organization,
    permissions: tokenData.permissions ?? null,
    repositories: tokenData.repositories ?? null,
  };
}

export function createAppJwt(appId: string, privateKey: string, now: Date): string {
  const numericId = Number(appId);
  if (!/^[0-9]+$/.test(appId) || !Number.isInteger(numericId) || numericId < 1 || numericId > 2_147_483_647) {
    throw new Error('Invalid GitHub App ID');
  }
  if (!privateKey.trim() || !Number.isFinite(now.getTime())) throw new Error('Invalid GitHub App signing input');
  const issuedAt = Math.floor(now.getTime() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const content = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: issuedAt, exp: issuedAt + 300, iss: numericId })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(content);
  signer.end();
  return `${content}.${signer.sign(privateKey.replaceAll('\\n', '\n'), 'base64url')}`;
}

export class GitHubAppTokenManager {
  private currentIndex = 0;
  private readonly credentials: readonly AppCredential[];

  constructor(
    appIds: readonly string[],
    privateKeys: readonly string[],
    private readonly requestToken: (credential: AppCredential, organization: string) => Promise<string | InstallationToken>,
    private readonly reportFailure: (appId: string) => void,
  ) {
    this.credentials = appIds.slice(0, privateKeys.length)
      .map((appId, index) => ({ appId, privateKey: privateKeys[index]! }))
      .filter((credential) => credential.appId.trim() !== '' && credential.privateKey.trim() !== '');
    if (this.credentials.length === 0) throw new Error('No valid GitHub App ID/private key pairs');
  }

  moveToNextApp(): void {
    this.currentIndex = (this.currentIndex + 1) % this.credentials.length;
  }

  async getTokenForOrganization(organization: string): Promise<AppToken> {
    if (!organization.trim()) throw new Error('Target organization is required');
    for (let offset = 0; offset < this.credentials.length; offset++) {
      const index = (this.currentIndex + offset) % this.credentials.length;
      const credential = this.credentials[index]!;
      let issued: string | InstallationToken;
      try {
        issued = await this.requestToken(credential, organization);
      } catch {
        this.reportFailure(credential.appId);
        continue;
      }
      const token = typeof issued === 'string' ? issued : issued.token;
      if (token.trim()) {
        this.currentIndex = index;
        return typeof issued === 'string'
          ? { token, appId: credential.appId }
          : { token, appId: credential.appId, expiresAt: issued.expiresAt };
      }
      this.reportFailure(credential.appId);
    }
    throw new Error(`Failed to obtain a GitHub App token for organization [${organization}]`);
  }
}
