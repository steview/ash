/** Whether a repository exists, whether Ash may create it, and creating it. */

import type { NewRepo, RepoMaker } from "../hosts/types.js";
import { GitHubError, type GitHub, type RepoRef } from "./client.js";

const missing = (err: unknown): boolean => err instanceof GitHubError && err.status === 404;
const refused = (err: unknown): boolean =>
  err instanceof GitHubError && [401, 403, 404].includes(err.status);

export class GitHubRepoMaker implements RepoMaker {
  constructor(
    private readonly gh: GitHub,
    private readonly repo: RepoRef,
    /** Ash signs in as a GitHub App rather than with someone's token. */
    private readonly app: boolean,
  ) {}

  async exists(): Promise<boolean> {
    try {
      await this.gh.get(`/repos/${this.repo.owner}/${this.repo.name}`);
      return true;
    } catch (err) {
      if (missing(err)) return false;
      throw err;
    }
  }

  private async me(): Promise<string> {
    return (await this.gh.get<{ login: string }>("/user")).login;
  }

  private async ownerIsOrganisation(): Promise<boolean | undefined> {
    try {
      return (
        (await this.gh.get<{ type: string }>(`/users/${this.repo.owner}`)).type === "Organization"
      );
    } catch (err) {
      if (missing(err)) return undefined;
      throw err;
    }
  }

  async whyNot(): Promise<string | undefined> {
    const { owner } = this.repo;
    if (this.app)
      return "Ash is signed in as a GitHub App here, which can't create repositories for you. Create them on GitHub and add the App to them, or run this with your own token.";
    const organisation = await this.ownerIsOrganisation();
    if (organisation === undefined)
      return `GitHub has no account or organisation called ${owner}. Check the name, or create it first.`;
    const scopes = await this.gh.scopes();
    if (scopes && !scopes.includes("repo"))
      return `this token can't create private repositories: it lacks the "repo" scope. Use a token that has it.`;
    const me = await this.me();
    if (!organisation) {
      return me.toLowerCase() === owner.toLowerCase()
        ? undefined
        : `${owner} is someone else's account, and you're signed in as ${me}. Ask them to create the repositories, or sign in as ${owner}.`;
    }
    const role = await this.gh
      .get<{ role: string }>(`/user/memberships/orgs/${owner}`)
      .then((m) => m.role)
      .catch((err: unknown) => {
        // A token that may not read memberships can still be allowed to create repositories.
        if (refused(err)) return missing(err) ? "none" : "unknown";
        throw err;
      });
    if (role === "none")
      return `you're signed in as ${me}, who isn't a member of ${owner}. Ask one of its owners to add you, or to create the repositories.`;
    if (role !== "admin") {
      const org = await this.gh.get<{ members_can_create_repositories?: boolean }>(
        `/orgs/${owner}`,
      );
      if (org.members_can_create_repositories === false)
        return `only owners of ${owner} can create repositories in it. Ask one of them to create these, or to let members do it.`;
    }
    return undefined;
  }

  async create(repo: NewRepo): Promise<string> {
    const { owner, name } = this.repo;
    const path = (await this.ownerIsOrganisation()) ? `/orgs/${owner}/repos` : "/user/repos";
    try {
      const made = await this.gh.request<{ html_url: string }>("POST", path, {
        name,
        description: repo.description.slice(0, 350),
        private: repo.private,
        // A first commit gives Ash a branch to work from.
        auto_init: true,
      });
      return made.html_url;
    } catch (err) {
      if (!refused(err)) throw err;
      throw new Error(
        `this token can't create repositories in ${owner}. A fine-grained token needs the "Administration" permission set to write, for all of ${owner}'s repositories. Or create it on GitHub yourself.`,
        { cause: err },
      );
    }
  }
}
