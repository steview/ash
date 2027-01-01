/** Whether a repository exists, whether Ash may create it, and creating it. */

import type { NewRepo, RepoMaker } from "../hosts/types.js";
import { BITBUCKET_URL, BitbucketError, type Bitbucket } from "./host.js";

const answered = (err: unknown, ...statuses: number[]): boolean =>
  err instanceof BitbucketError && statuses.includes(err.status);

export class BitbucketRepoMaker implements RepoMaker {
  private readonly workspace: string;
  private readonly name: string;

  constructor(
    private readonly bb: Bitbucket,
    private readonly path: string,
  ) {
    [this.workspace = "", this.name = ""] = path.split("/");
  }

  async exists(): Promise<boolean> {
    try {
      await this.bb.get(`/repositories/${this.path}`);
      return true;
    } catch (err) {
      if (answered(err, 404)) return false;
      throw err;
    }
  }

  async whyNot(): Promise<string | undefined> {
    try {
      // Who may create repositories is set in each Bitbucket project, so only trying tells.
      await this.bb.get(`/user/workspaces/${this.workspace}/permission`);
      return undefined;
    } catch (err) {
      if (!answered(err, 403, 404)) throw err;
      return `Bitbucket has no workspace called ${this.workspace} that this token can see. Check the name and that you are a member, and that the token has the read:workspace:bitbucket scope.`;
    }
  }

  async create(repo: NewRepo): Promise<string> {
    const at = `/repositories/${this.path}`;
    try {
      await this.bb.request("POST", at, {
        scm: "git",
        is_private: repo.private,
        description: repo.description.slice(0, 350),
      });
    } catch (err) {
      // Bitbucket puts a new repository in the workspace's oldest project, and blames that project.
      if (answered(err, 400) && /under this project/i.test((err as BitbucketError).message))
        throw new Error(
          `Bitbucket wouldn't let your account create ${this.path} in the workspace's oldest project, or the workspace has no project yet. Add a project on ${BITBUCKET_URL}/${this.workspace}, or ask for permission to create repositories in that one. Or create the repository there yourself.`,
          { cause: err },
        );
      if (!answered(err, 401, 403)) throw err;
      throw new Error(
        `this token can't create repositories in ${this.workspace}. It needs the admin:repository:bitbucket scope, and your account has to be allowed to create them there.`,
        { cause: err },
      );
    }
    // A first commit gives Ash a branch to work from.
    await this.bb.text(
      "POST",
      `${at}/src`,
      new URLSearchParams({
        "/README.md": `# ${this.name}\n`,
        message: "Initial commit",
        branch: "main",
      }),
    );
    return `${BITBUCKET_URL}/${this.path}`;
  }
}
