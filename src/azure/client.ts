import { once } from "../hosts/trust.js";
import { HostError } from "../util/retry.js";
import { AZURE_URL } from "./address.js";

export class AzureError extends HostError {
  override name = "AzureError";
}

/** Someone, as Azure DevOps names them on what they did. */
export interface AzureUser {
  id: string;
  displayName?: string;
  /** Usually an email address. */
  uniqueName?: string | null;
}

export const nameOf = (u: AzureUser | null | undefined): string =>
  u ? (u.displayName ?? u.uniqueName ?? u.id) : "a deleted account";

/** Who Azure DevOps says a visitor is. */
const ANONYMOUS = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

/** One change to a work item, in the JSON Patch format. */
export interface Patch {
  op: "add" | "replace" | "test";
  path: string;
  value: unknown;
}

/** A small client for one organisation in Azure DevOps Services, signed in with a personal access token. */
export class AzureDevOps {
  /** Who the token belongs to. */
  readonly me: () => Promise<AzureUser>;
  private readonly auth: string;

  constructor(
    readonly organisation: string,
    token: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.auth = `Basic ${Buffer.from(`:${token}`).toString("base64")}`;
    this.me = once(async () => {
      const { authenticatedUser: u } = await this.get<{
        authenticatedUser: {
          id: string;
          providerDisplayName?: string;
          properties?: { Account?: { $value?: string } };
        };
      }>("/_apis/connectionData?api-version=7.1-preview.1");
      // A public project answers whoever asks, so a token that is refused can look like one that works.
      if (u.id === ANONYMOUS) throw this.refused();
      return {
        id: u.id,
        ...(u.providerDisplayName ? { displayName: u.providerDisplayName } : {}),
        uniqueName: u.properties?.Account?.$value ?? null,
      };
    });
  }

  private refused(): AzureError {
    return new AzureError(
      401,
      `Azure DevOps refused Ash's sign-in to ${this.organisation}: check that AZURE_DEVOPS_TOKEN hasn't expired, was made for this organisation and has the scopes Ash needs`,
    );
  }

  /** `path` starts after the organisation, and can name an API version other than 7.1. */
  async request<T>(method: string, path: string, body?: unknown, site?: string): Promise<T> {
    const text = await this.send(method, path, body, site);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** What a path answers as plain text, such as a build's log. */
  text(path: string): Promise<string> {
    return this.send("GET", path, undefined, undefined, "text/plain");
  }

  private async send(
    method: string,
    path: string,
    body?: unknown,
    site: string = AZURE_URL,
    accept = "application/json",
  ): Promise<string> {
    const version = path.includes("api-version=")
      ? ""
      : `${path.includes("?") ? "&" : "?"}api-version=7.1`;
    const res = await this.fetchFn(`${site}/${this.organisation}${path}${version}`, {
      method,
      headers: {
        authorization: this.auth,
        accept,
        "user-agent": "ash",
        ...(body === undefined
          ? {}
          : {
              "content-type": isPatch(body) ? "application/json-patch+json" : "application/json",
            }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // To its sign-in page, which would look like an answer.
      redirect: "manual",
    });
    const text = (await res.text()).replace(/^\uFEFF/, "");
    if (res.status === 401 || res.status === 203 || (res.status >= 300 && res.status < 400))
      throw this.refused();
    if (!res.ok) {
      throw new AzureError(
        res.status,
        `Azure DevOps ${method} ${path.replace(/\?.*$/, "")} failed with ${String(res.status)}: ${reasonIn(text)}`,
      );
    }
    return text;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  /** The items of a list that Azure DevOps gives in one go. */
  async list<T>(path: string): Promise<T[]> {
    return (await this.get<{ value?: T[] }>(path)).value ?? [];
  }

  /** Every item of a list that it gives in pages. */
  async all<T>(path: string, size = 100): Promise<T[]> {
    const all: T[] = [];
    for (;;) {
      const join = path.includes("?") ? "&" : "?";
      const page = await this.list<T>(
        `${path}${join}$top=${String(size)}&$skip=${String(all.length)}`,
      );
      all.push(...page);
      if (page.length < size) return all;
    }
  }
}

const isPatch = (body: unknown): boolean =>
  Array.isArray(body) && body.every((x) => typeof x === "object" && x !== null && "op" in x);

/** Azure DevOps' own words for what went wrong. */
function reasonIn(text: string): string {
  try {
    const { message } = JSON.parse(text) as { message?: string };
    if (message) return message;
  } catch {
    // Such as a gateway's own error page.
  }
  return text.slice(0, 300);
}
