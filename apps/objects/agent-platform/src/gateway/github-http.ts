export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';

export function sameLogin(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function isBotAccountLogin(login: string | null | undefined, botLogin: string): boolean {
  if (!login) return false;
  const target = botLogin.trim().toLowerCase();
  const short = target.replace(/\[bot\]$/, '');
  const actual = login.trim().toLowerCase();
  return actual === target || actual === short;
}

export function githubHeaders(
  token: string,
  accept = 'application/vnd.github+json',
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'User-Agent': 'homelab-agent-platform/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export function parseNextLinkHeader(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

export async function fetchPaginatedJson<T>(
  initialUrl: string,
  token: string,
  errorLabel: string,
  maxPages = 50,
): Promise<T[]> {
  const results: T[] = [];
  let nextUrl: string | null = initialUrl;
  let pages = 0;

  while (nextUrl && pages < maxPages) {
    pages += 1;
    const res = await fetch(nextUrl, { headers: githubHeaders(token) });
    if (!res.ok) {
      throw new Error(`GitHub ${errorLabel} HTTP ${res.status}`);
    }
    const items = (await res.json()) as T[];
    results.push(...items);
    nextUrl = parseNextLinkHeader(res.headers.get('link'));
  }

  return results;
}

export async function executeGraphql<T>(
  query: string,
  variables: Record<string, unknown>,
  token: string,
  operationName: string,
): Promise<T> {
  const res = await fetch(GITHUB_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      ...githubHeaders(token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `GitHub GraphQL ${operationName} failed (${res.status}): ${errText.slice(0, 300)}`,
    );
  }

  const payload = (await res.json()) as {
    data?: T;
    errors?: Array<{ message?: string }>;
  };

  if (payload.errors && payload.errors.length > 0) {
    throw new Error(
      `GitHub GraphQL ${operationName} errors: ${payload.errors.map((e) => e.message ?? 'unknown').join('; ')}`,
    );
  }
  if (!payload.data) {
    throw new Error(`GitHub GraphQL ${operationName} returned empty data`);
  }
  return payload.data;
}
