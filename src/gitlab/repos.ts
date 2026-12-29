/** Whether a project exists, whether Ash may create it, and creating it. */

import type { NewRepo, RepoMaker } from "../hosts/types.js";
import { GitLabError, type GitLab } from "./host.js";

const missing = (err: unknown): boolean => err instanceof GitLabError && err.status === 404;

/** GitLab's roles, and the least one that each of a group's settings lets create projects. */
const LEAST: Readonly<Record<string, number>> = {
  administrator: 60,
  owner: 50,
  maintainer: 40,
  developer: 30,
};

export class GitLabRepoMaker implements RepoMaker {
  private readonly group: string;
  private readonly slug: string;

  constructor(
    private readonly gl: GitLab,
    private readonly path: string,
  ) {
    const i = path.lastIndexOf("/");
    this.group = path.slice(0, i);
    this.slug = path.slice(i + 1);
  }

  private async find<T>(path: string): Promise<T | undefined> {
    try {
      return await this.gl.get<T>(path);
    } catch (err) {
      if (missing(err)) return undefined;
      throw err;
    }
  }

  async exists(): Promise<boolean> {
    return (await this.find(`/projects/${encodeURIComponent(this.path)}`)) !== undefined;
  }

  private namespace(): Promise<{ id: number; kind: string; path: string } | undefined> {
    return this.find(`/namespaces/${encodeURIComponent(this.group)}`);
  }

  async whyNot(): Promise<string | undefined> {
    const space = await this.namespace();
    if (!space)
      return `GitLab has no group called ${this.group} that this token can see. Check the name, or create it first.`;
    const me = await this.gl.get<{ id: number; username: string; is_admin?: boolean }>("/user");
    if (space.kind === "user") {
      return space.path.toLowerCase() === me.username.toLowerCase()
        ? undefined
        : `${this.group} is someone else's account, and you're signed in as ${me.username}.`;
    }
    if (me.is_admin) return undefined;
    const group = encodeURIComponent(this.group);
    const setting = (await this.find<{ project_creation_level?: string }>(`/groups/${group}`))
      ?.project_creation_level;
    if (setting === "noone")
      return `${this.group} doesn't allow anyone to create projects in it. An owner can change that in the group's settings.`;
    const member = await this.find<{ access_level: number }>(
      `/groups/${group}/members/all/${String(me.id)}`,
    );
    if ((member?.access_level ?? 0) >= (LEAST[setting ?? "maintainer"] ?? 40)) return undefined;
    return `${me.username} can't create projects in ${this.group}. An owner can give them the ${setting ?? "maintainer"} role there, or create the projects.`;
  }

  async create(repo: NewRepo): Promise<string> {
    const space = await this.namespace();
    if (!space) throw new Error(`GitLab has no group called ${this.group}`);
    try {
      const made = await this.gl.request<{ web_url: string }>("POST", "/projects", {
        name: this.slug,
        path: this.slug,
        namespace_id: space.id,
        description: repo.description.slice(0, 350),
        visibility: repo.private ? "private" : "public",
        initialize_with_readme: true,
      });
      return made.web_url;
    } catch (err) {
      if (!(err instanceof GitLabError && [401, 403].includes(err.status))) throw err;
      throw new Error(
        `this token can't create projects in ${this.group}. It needs the "api" scope and a role there that allows it.`,
        { cause: err },
      );
    }
  }
}
