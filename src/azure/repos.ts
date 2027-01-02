/** Whether a repository exists, whether Ash may create it, and creating it. */

import type { NewRepo, RepoMaker } from "../hosts/types.js";
import { AzureAccess } from "./access.js";
import { AZURE_URL } from "./address.js";
import { AzureError, type AzureDevOps } from "./client.js";
import { GIT_PERMISSIONS } from "./host.js";

const answered = (err: unknown, ...statuses: number[]): boolean =>
  err instanceof AzureError && statuses.includes(err.status);

interface Project {
  id: string;
  visibility?: string;
}

export class AzureRepoMaker implements RepoMaker {
  private readonly project: string;
  private readonly name: string;

  constructor(
    private readonly api: AzureDevOps,
    /** `organisation/project/repository`. */
    private readonly path: string,
  ) {
    [, this.project = "", this.name = ""] = path.split("/");
  }

  private async find<T>(path: string): Promise<T | undefined> {
    try {
      return await this.api.get<T>(path);
    } catch (err) {
      if (answered(err, 404)) return undefined;
      throw err;
    }
  }

  async exists(): Promise<boolean> {
    return (await this.find(`/${this.project}/_apis/git/repositories/${this.name}`)) !== undefined;
  }

  private projectFound(): Promise<Project | undefined> {
    return this.find<Project>(`/_apis/projects/${this.project}`);
  }

  async whyNot(): Promise<string | undefined> {
    const project = await this.projectFound();
    const name = decodeURIComponent(this.project);
    if (!project)
      return `Azure DevOps has no project called ${name} in ${this.api.organisation} that this token can see. Check the name, or create the project first.`;
    const access = new AzureAccess(this.api, {
      namespace: GIT_PERMISSIONS,
      name: "CreateRepository",
      label: "Create repository",
      where: name,
      tokens: () => Promise.resolve([`repoV2/${project.id}`]),
    });
    try {
      if (await access.ours()) return undefined;
    } catch (err) {
      // It can create one without being allowed to ask.
      if (answered(err, 401, 403)) return undefined;
      throw err;
    }
    return `your account needs the "Create repository" permission in ${name}, which its administrators have`;
  }

  async create(repo: NewRepo): Promise<string> {
    const project = await this.projectFound();
    if (!project) throw new Error(await this.whyNot());
    // A repository is as open as its project.
    if (repo.private && project.visibility === "public") {
      throw new Error(
        `${decodeURIComponent(this.project)} is a public project, so a repository in it can't be private. Create it in a private project.`,
      );
    }
    const at = `/${this.project}/_apis/git/repositories`;
    const name = decodeURIComponent(this.name);
    try {
      await this.api.request("POST", at, { name, project: { id: project.id } });
    } catch (err) {
      if (!answered(err, 401, 403)) throw err;
      throw new Error(
        `this token can't create repositories in ${decodeURIComponent(this.project)}. It needs the Code (Read, write, & manage) scope, and your account the "Create repository" permission there.`,
        { cause: err },
      );
    }
    // Gives Ash a branch to work from.
    await this.api.request("POST", `${at}/${this.name}/pushes`, {
      refUpdates: [{ name: "refs/heads/main", oldObjectId: "0".repeat(40) }],
      commits: [
        {
          comment: "Initial commit",
          changes: [
            {
              changeType: "add",
              item: { path: "/README.md" },
              newContent: { content: `# ${name}\n`, contentType: "rawtext" },
            },
          ],
        },
      ],
    });
    const [organisation = ""] = this.path.split("/");
    return `${AZURE_URL}/${organisation}/${this.project}/_git/${this.name}`;
  }
}
