// GitHub public sync — no token required for public data.
// Optional GITHUB_TOKEN (public_repo scope only) raises the rate limit.
// OAuth is honest: /github/oauth/start reports NOT CONFIGURED until an
// admin registers an OAuth App (public client ID only; the secret is
// never accepted or stored by this app).
async function gh(path) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'ARC-OS' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com${path}`, { headers });
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status} for ${path}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function verifyUser(username) {
  const u = await gh(`/users/${encodeURIComponent(username)}`);
  return { github_id: u.id, username: u.login, avatar: u.avatar_url, name: u.name, html_url: u.html_url, public_repos: u.public_repos };
}

async function listRepos(username) {
  return gh(`/users/${encodeURIComponent(username)}/repos?per_page=100&sort=updated`);
}

async function publicEvents(username) {
  return gh(`/users/${encodeURIComponent(username)}/events/public?per_page=30`);
}

module.exports = { gh, verifyUser, listRepos, publicEvents };
