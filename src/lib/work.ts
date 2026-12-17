import projects from '../data/projects.json';
import snapshot from '../data/github-snapshot.json';
import settings from '../data/work-settings.json';
import { getProjectActivity } from './project-activity';

type Repository = { name: string; dates: string[] };
const hidden = new Set(settings.hiddenRepositories.map((name: string) => name.toLowerCase()));
export const repositories = (snapshot.repositories as Repository[])
  .filter(repo => !hidden.has(repo.name.toLowerCase()));
export const updatedAt = snapshot.updatedAt as string | null;

function rank(project: typeof projects[number]) {
  if (project.id === settings.pinnedProject) return Infinity;
  const names = project.githubRepos.map(name => name.toLowerCase());
  const latest = repositories.find(repo => names.includes(repo.name.toLowerCase()))?.dates[0];
  return Math.max(Date.parse(latest || '') || 0, Date.parse(getProjectActivity(project).lastActivityAt || '') || 0);
}

export const activeProjects = projects
  .filter(project => project.status === 'active' && project.visibility === 'public')
  .sort((a, b) => rank(b) - rank(a));
