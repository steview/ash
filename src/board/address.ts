/** Where a board is. Each tool Ash has an adapter for is known by its boards' addresses. */
export interface BoardAddress {
  tool: "github";
  /** Whether an organisation or a person owns it. */
  owner: "organization" | "user";
  login: string;
  number: number;
}

export const BOARD_ADDRESS_RULE =
  "isn't a board Ash knows. Use a GitHub Project's address, such as https://github.com/users/you/projects/3 or https://github.com/orgs/acme/projects/3";

/** Reads a board's address as a browser shows it, or gives undefined if Ash has no adapter for it. */
export function boardAddress(url: string): BoardAddress | undefined {
  const m =
    /^https:\/\/github\.com\/(users|orgs)\/([\w-]+)\/projects\/(\d+)(?:\/views\/\d+)?\/?(?:[?#].*)?$/i.exec(
      url.trim(),
    );
  if (!m?.[1] || !m[2] || !m[3]) return undefined;
  return {
    tool: "github",
    owner: m[1].toLowerCase() === "orgs" ? "organization" : "user",
    login: m[2],
    number: Number(m[3]),
  };
}
