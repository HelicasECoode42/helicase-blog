import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { writeJsonAtomically } from './public-data.mjs';

const file = name => fileURLToPath(new URL('../src/data/' + name + '.json', import.meta.url));
const read = async name => JSON.parse(await readFile(file(name), 'utf8'));

export async function snapshot(user, hidden, request = fetch, now = new Date()) {
  const end = now.toISOString();
  const since = new Date(+now - 30 * 86400000).toISOString();
  const excluded = new Set(hidden.map(name => name.toLowerCase()));
  async function pages(path, params, allowEmpty = false) {
    const items = [];
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({...params, per_page: '100', page: String(page)});
      const headers = {Accept: 'application/vnd.github+json'};
      if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
      const response = await request('https://api.github.com/' + path + '?' + query, {
        headers, signal: AbortSignal.timeout(20000), redirect: 'error'
      });
      if (allowEmpty && response.status === 409 && /repository is empty/i.test(await response.text())) return [];
      if (!response.ok) throw Error(path + ': GitHub HTTP ' + response.status);
      const batch = await response.json();
      if (!Array.isArray(batch)) throw Error('Invalid response for ' + path);
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  }
  const repos = await pages('users/' + user + '/repos', {type:'owner', sort:'full_name'});
  const repositories = [];
  for (const repo of repos) {
    const name = repo.full_name;
    if (repo.private !== false || repo.visibility !== 'public' || excluded.has(name.toLowerCase())) continue;
    const commits = await pages('repos/' + name + '/commits', {author:user, since, until:end}, true);
    const unique = new Map();
    for (const item of commits) {
      const date = item.commit.committer.date;
      if (Date.parse(date) >= Date.parse(since) && Date.parse(date) <= +now) unique.set(item.sha, date);
    }
    repositories.push({name, dates:[...unique.values()].sort().reverse()});
  }
  return repositories.sort((a,b) => (b.dates[0] || '').localeCompare(a.dates[0] || '') || a.name.localeCompare(b.name));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {github} = await read('integrations');
  const settings = await read('work-settings');
  const previous = await read('github-snapshot');
  const repositories = await snapshot(github.username, settings.hiddenRepositories);
  if (!previous.updatedAt || JSON.stringify(previous.repositories) !== JSON.stringify(repositories)) {
    await writeJsonAtomically(file('github-snapshot'), {updatedAt:new Date().toISOString(), repositories});
  }
}
