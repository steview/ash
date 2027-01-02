/**
 * Who can write in an Azure DevOps project. Azure DevOps answers that only for
 * whoever asks, so for anyone else Ash reads the permissions that were set and
 * the groups they are in, and works it out as Azure DevOps does.
 */
import { once, WriteAccess, type Act } from "../hosts/trust.js";
import { AzureError, nameOf, type AzureDevOps, type AzureUser } from "./client.js";

/** Where Azure DevOps keeps its people and groups. */
const PEOPLE_URL = "https://vssps.dev.azure.com";
/** How the descriptors of people start. Services, build accounts and groups have others. */
const PERSON = "Microsoft.IdentityModel.Claims.ClaimsIdentity;";

interface Identity {
  descriptor: string;
  isActive?: boolean;
  /** Every group they are in, directly or through another. */
  memberOf?: string[];
}

interface AccessList {
  token: string;
  /** False when what is set further up doesn't count here. */
  inheritPermissions?: boolean;
  acesDictionary: Record<string, { allow: number; deny: number }>;
}

/** A permission, and the places it can be set for something. */
export interface Permission {
  /** The kind of permission, by Azure DevOps' own id. */
  namespace: string;
  /** Its name in the API, such as `GenericContribute`. */
  name: string;
  /** How Azure DevOps' settings pages call it. */
  label: string;
  /** What it is for, in a message. */
  where: string;
  /** What it applies to, then everything that is in, the nearest first. */
  tokens: () => Promise<readonly string[]>;
}

/**
 * Whether these people and groups have a permission. For each, what is set
 * nearest counts. After that, one that denies it wins from any that allow it.
 */
export function allows(
  lists: readonly AccessList[],
  tokens: readonly string[],
  who: readonly string[],
  bit: number,
): boolean {
  let allowed = false;
  for (const name of who) {
    for (const token of tokens) {
      const list = lists.find((l) => l.token.toLowerCase() === token.toLowerCase());
      if (!list) continue;
      const entry = Object.entries(list.acesDictionary).find(
        ([key]) => key.toLowerCase() === name.toLowerCase(),
      )?.[1];
      if (entry && entry.deny & bit) return false;
      if (entry && entry.allow & bit) {
        allowed = true;
        break;
      }
      if (list.inheritPermissions === false) break;
    }
  }
  return allowed;
}

export class AzureAccess {
  private readonly writers: WriteAccess;
  private readonly bit: () => Promise<number>;
  private lists: { until: number; read: Promise<AccessList[]> } | undefined;

  constructor(
    private readonly api: AzureDevOps,
    private readonly permission: Permission,
  ) {
    this.bit = once(async () => {
      const { namespace, name } = permission;
      const [found] = await api.list<{ actions: { bit: number; name: string }[] }>(
        `/_apis/securitynamespaces/${namespace}`,
      );
      const bit = found?.actions.find((a) => a.name === name)?.bit;
      if (!bit) throw new Error(`Azure DevOps has no permission called ${name}`);
      return bit;
    });
    this.writers = new WriteAccess((id) => this.allowed(id));
  }

  private async allowed(id: string): Promise<boolean> {
    const person = await this.identity(id);
    if (!person?.isActive || !person.descriptor.startsWith(PERSON)) return false;
    const tokens = await this.permission.tokens();
    return allows(
      await this.accessLists(tokens),
      tokens,
      [person.descriptor, ...(person.memberOf ?? [])],
      await this.bit(),
    );
  }

  private async identity(id: string): Promise<Identity | undefined> {
    const query = `identityIds=${encodeURIComponent(id)}&queryMembership=expandedUp`;
    try {
      const { value } = await this.api.request<{ value?: (Identity | null)[] }>(
        "GET",
        `/_apis/identities?${query}`,
        undefined,
        PEOPLE_URL,
      );
      return value?.[0] ?? undefined;
    } catch (err) {
      throw this.untold(err, "Give Ash's token the Identity (Read) scope");
    }
  }

  private accessLists(tokens: readonly string[]): Promise<AccessList[]> {
    if (this.lists && this.lists.until > Date.now()) return this.lists.read;
    const read = Promise.all(
      tokens.map((token) =>
        this.api.list<AccessList>(
          `/_apis/accesscontrollists/${this.permission.namespace}?token=${encodeURIComponent(token)}&recurse=false`,
        ),
      ),
    ).then(
      (all) => all.flat(),
      (err: unknown) => {
        this.lists = undefined;
        throw this.untold(err, "Ash's account has to be able to see the project's permissions");
      },
    );
    this.lists = { until: Date.now() + 5 * 60_000, read };
    return read;
  }

  private untold(err: unknown, fix: string): unknown {
    if (!(err instanceof AzureError && [401, 403].includes(err.status))) return err;
    return new Error(
      `Azure DevOps won't say who can write to ${this.permission.where}, so Ash can't tell whose words to act on. ${fix}`,
      { cause: err },
    );
  }

  /** Whether Ash's own account has the permission. */
  async ours(): Promise<boolean> {
    const { namespace, tokens } = this.permission;
    const token = (await tokens())[0] ?? "";
    const [can] = await this.api.list<boolean>(
      `/_apis/permissions/${namespace}/${String(await this.bit())}?tokens=${encodeURIComponent(token)}`,
    );
    return can === true;
  }

  /** Throws a reason if Ash can't write here, or can't find out who else can. */
  async check(): Promise<void> {
    const me = await this.api.me();
    if (!(await this.ours())) {
      const { label, where } = this.permission;
      throw new AzureError(403, `${nameOf(me)} needs the "${label}" permission in ${where}`);
    }
    await this.allowed(me.id);
  }

  /** Whether someone can write: a person who has the permission, or Ash itself. */
  readonly who = (
    user: AzureUser | null | undefined,
  ): { name: string; canWrite: boolean | Promise<boolean> } => ({
    name: nameOf(user),
    canWrite:
      user !== null &&
      user !== undefined &&
      this.api.me().then((me) => me.id === user.id || this.writers.has(user.id)),
  });

  async act(at: string, user: AzureUser | null | undefined): Promise<Act> {
    const { name, canWrite } = this.who(user);
    return { at, by: name, canWrite: await canWrite };
  }
}
