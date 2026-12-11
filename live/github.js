import fetch from 'node-fetch';

// Resilient GitHub fetch: optional token (lifts the 60/hr unauth limit to 5000/hr),
// one retry on transient network failure, and clear handling of 404 / rate-limit.
async function ghFetch(url) {
  const headers = { 'User-Agent': 'sammy-v0' };
  if (process.env.GITHUB_TOKEN && !process.env.GITHUB_TOKEN.startsWith('your_')) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
      if (res.status === 404) return { notFound: true };
      if (res.status === 403) return { rateLimited: true }; // unauth limit — don't retry
      if (res.ok) return { data: await res.json() };
    } catch {
      // network blip — fall through and retry once
    }
  }
  return {};
}

export async function getGitHubStats(username) {
  if (!username || username.startsWith('your_') || !username.trim()) return null;
  try {
    const u = await ghFetch(`https://api.github.com/users/${username}`);
    if (u.notFound || u.rateLimited || !u.data) return null;
    const user = u.data;

    const r = await ghFetch(`https://api.github.com/users/${username}/repos?per_page=5&sort=pushed`);
    // repos fetch can fail independently of the user fetch (rate limit hit between the two
    // calls, transient network blip after both retries, etc). Array.isArray(r.data) is only
    // true on a genuine 200 with a JSON array body, so its absence means "fetch failed" —
    // keep that distinguishable from "user really has zero repos" via reposUnavailable.
    const repos = Array.isArray(r.data) ? r.data : [];
    const reposUnavailable = !Array.isArray(r.data);

    return {
      public_repos: user.public_repos,
      followers: user.followers,
      latest_repo: repos[0]?.name ?? null,
      latest_push: repos[0]?.pushed_at?.slice(0, 10) ?? null,
      reposUnavailable,
    };
  } catch {
    return null;
  }
}
