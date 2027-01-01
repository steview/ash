/** Whether a repository exists, whether Ash may create it, and creating it. */

import type { NewRepo, RepoMaker } from "../hosts/types.js";
import { BITBUCKET_URL, BitbucketError, type Bitbucket } from "./host.js";

const FIRST_COMMIT_WAITS = [1000, 2000, 4000, 8000, 15_000];

const answered = (err: unknown, ...statuses: number[]): boolean =>
  err instanceof BitbucketError && statuses.includes(err.status);

export class BitbucketRepoMaker implements RepoMaker {
  private readonly workspace: string;
  private readonly name: string;

  constructor(
    private readonly bb: Bitbucket,
    private readonly path: string,
    private readonly sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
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
    try {
      await this.bb.request("POST", `/repositories/${this.path}`, {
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
    await this.firstCommit();
    return `${BITBUCKET_URL}/${this.path}`;
  }

  /** Gives Ash a branch to work from. Bitbucket may not find a new repository for a moment. */
  private async firstCommit(): Promise<void> {
    const form = new URLSearchParams({
      "/README.md": `# ${this.name}\n`,
      message: "Initial commit",
      branch: "main",
    });
    for (const wait of [...FIRST_COMMIT_WAITS, undefined]) {
      try {
        await this.bb.text("POST", `/repositories/${this.path}/src`, form);
        return;
      } catch (err) {
        if (!answered(err, 404)) throw err;
        if (wait === undefined) {
          throw new Error(
            `Bitbucket made ${this.path}, but wouldn't take a first commit in it. Push one to its main branch yourself: Ash needs a branch to work from.`,
            { cause: err },
          );
        }
        await this.sleep(wait);
      }
    }
  }
}
