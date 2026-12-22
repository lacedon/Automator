import type { Core, Project } from '@core/index';
import { McpFailure, notFound } from './errors';

// What one request may see and do: the token user's permissions, narrowed to the Projects named in the URL.
export class Context {
  private constructor(
    readonly core: Core,
    readonly userId: number,
    // null when the URL names no Project.
    private readonly requested: ReadonlySet<number> | null,
  ) {}

  // null when the query string is not acceptable. Every reason gets the same answer.
  static from(core: Core, userId: number, query: URLSearchParams): Context | null {
    if ([...query.keys()].some((key) => key !== 'project')) return null;
    const values = query.getAll('project');
    if (values.length === 0) return new Context(core, userId, null);
    const projects = core.projects.list();
    const requested = new Set<number>();
    for (const value of values) {
      const project = projects.find((p) => p.name.toLowerCase() === value.toLowerCase());
      if (project === undefined || !core.access.can(userId, 'read', project.id)) return null;
      requested.add(project.id);
    }
    return new Context(core, userId, requested);
  }

  projects(): Project[] {
    return this.core.projects
      .list()
      .filter((p) =>
        this.requested === null ? this.core.access.can(this.userId, 'read', p.id) : this.requested.has(p.id),
      );
  }

  // Takes a Repository name as stored.
  sees(repository: string): boolean {
    if (this.requested !== null) {
      const project = this.core.access.projectOfRepository(repository);
      return project !== null && this.requested.has(project);
    }
    return this.core.access.canOnRepository(this.userId, 'read', repository);
  }

  repositories() {
    return this.core.repositories.list().filter((repository) => this.sees(repository.name));
  }

  // The visible Repository called `name`, in its stored spelling.
  repository(name: string) {
    const repository = this.core.repositories.get(name);
    if (repository === null || !this.sees(repository.name)) throw notFound('Repository not found');
    return repository;
  }

  requireWrite(repository: string): void {
    if (!this.core.access.canOnRepository(this.userId, 'write', repository)) {
      throw new McpFailure('FORBIDDEN', 'Permission denied: this needs write access');
    }
  }
}
