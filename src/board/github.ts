/** A GitHub Project (the new kind, which GitHub's API calls ProjectV2) as a board. */
import { GitHubError, type GitHub } from "../github/client.js";
import type { Issue, Tracker } from "../hosts/types.js";
import type { BoardAddress } from "./address.js";
import { BoardError, type Board, type BoardState, type Card } from "./board.js";

/** The field whose options are a GitHub Project's columns. */
const FIELD = "Status";

export const readQuery = (
  owner: BoardAddress["owner"],
): string => `query($login: String!, $number: Int!, $after: String) {
  owner: ${owner}(login: $login) {
    projectV2(number: $number) {
      id title closed viewerCanUpdate
      field(name: "${FIELD}") { ... on ProjectV2SingleSelectField { id options { id name } } }
      items(first: 100, after: $after, archivedStates: [ARCHIVED, NOT_ARCHIVED]) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isArchived
          content { ... on Issue { id } }
          fieldValueByName(name: "${FIELD}") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
        }
      }
    }
  }
}`;

export const ADD_MUTATION = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) {
    item {
      id isArchived
      fieldValueByName(name: "${FIELD}") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    }
  }
}`;

export const MOVE_MUTATION = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }
  ) { projectV2Item { id } }
}`;

interface Item {
  id: string;
  isArchived: boolean;
  /** Empty for pull requests, notes, and tickets the sign-in can't see. */
  content?: { id?: string } | null;
  fieldValueByName: { name?: string | null } | null;
}

interface Project {
  id: string;
  title: string;
  closed: boolean;
  viewerCanUpdate: boolean;
  /** Empty when the field isn't a choice from a list. */
  field: { id?: string; options?: { id: string; name: string }[] } | null;
  items: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (Item | null)[] };
}

interface Reply<T> {
  data?: T | null;
  errors?: { type?: string; message: string }[];
}

/** What a sign-in to GitHub needs before it can change a project. */
export function accessNeeded(owner: BoardAddress["owner"]): string {
  return owner === "user"
    ? "A person's board needs a classic token with the project scope: run `gh auth refresh -s project` if Ash uses the GitHub CLI's login, or set ASH_BOARD_TOKEN to one. A GitHub App or a fine-grained token can't reach it"
    : "An organisation's board needs one of these: a GitHub App or fine-grained token with read and write access to the organisation's Projects, or a classic token with the project scope (`gh auth refresh -s project` if Ash uses the GitHub CLI's login). ASH_BOARD_TOKEN can hold a token just for the board";
}

const toCard = (item: Item): Card => ({
  id: item.id,
  archived: item.isArchived,
  ...(item.fieldValueByName?.name ? { column: item.fieldValueByName.name } : {}),
});

export class GitHubBoard implements Board {
  name: string;
  private project: Pick<Project, "id"> | undefined;
  private field: { id: string; options: { id: string; name: string }[] } | undefined;

  constructor(
    private readonly gh: Pick<GitHub, "request">,
    private readonly at: BoardAddress,
  ) {
    this.name = `${at.login}'s GitHub Project ${String(at.number)}`;
  }

  whyNotFrom(tracker: Tracker): string | undefined {
    return tracker.kind === "github"
      ? undefined
      : `a GitHub Project only holds GitHub issues, and this project's tickets are in ${tracker.name}`;
  }

  /** Asks GitHub, and explains a refusal. Other trouble, such as a rate limit, is thrown as it is. */
  private async ask<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    let reply: Reply<T>;
    try {
      reply = await this.gh.request<Reply<T>>("POST", "/graphql", { query, variables });
    } catch (err) {
      const refused = err instanceof GitHubError && [401, 403].includes(err.status);
      if (refused && !/rate limit|abuse/i.test(err.message)) throw this.refused(err.message);
      throw err;
    }
    const errors = reply.errors ?? [];
    const says = errors.map((e) => e.message).join("; ");
    const refused = errors.some(
      (e) =>
        ["INSUFFICIENT_SCOPES", "FORBIDDEN"].includes(e.type ?? "") ||
        /resource not accessible|required scopes/i.test(e.message),
    );
    if (refused) throw this.refused(says);
    if (!reply.data || (errors.length && !errors.every((e) => e.type === "NOT_FOUND")))
      throw new Error(`GitHub couldn't do that on ${this.name}: ${says || "no answer"}`);
    return reply.data;
  }

  private refused(says: string): BoardError {
    return new BoardError(
      `Ash's sign-in to GitHub isn't allowed to use ${this.name}. ${accessNeeded(this.at.owner)}. GitHub said: ${says.replace(/\s+/g, " ").slice(0, 200)}`,
    );
  }

  async read(): Promise<BoardState> {
    const cards = new Map<string, Card>();
    let project: Project;
    let after: string | null = null;
    do {
      const data: { owner: { projectV2: Project | null } | null } = await this.ask(
        readQuery(this.at.owner),
        { login: this.at.login, number: this.at.number, after },
      );
      const page = data.owner?.projectV2;
      if (!page) {
        throw new BoardError(
          `GitHub shows Ash no board at ${this.name}. Check the address. If it is right, Ash's sign-in can't see it: ${accessNeeded(this.at.owner)}`,
        );
      }
      project = page;
      for (const item of page.items.nodes) {
        if (item?.content?.id) cards.set(item.content.id, toCard(item));
      }
      after = page.items.pageInfo.hasNextPage ? page.items.pageInfo.endCursor : null;
    } while (after);

    this.project = project;
    this.name = `the GitHub Project "${project.title}"`;
    const { id, options } = project.field ?? {};
    if (!id || !options) {
      throw new BoardError(
        `${this.name} has no "${FIELD}" field to choose from, which is what Ash uses for its columns. Add a single select field with that name`,
      );
    }
    this.field = { id, options };
    this.cards = cards;
    return {
      columns: options.map((o) => o.name),
      find: (ticket) => cards.get(ticket.node_id ?? ""),
      ...(project.closed
        ? { readOnly: `${this.name} is closed. Reopen it, or take board out of .ash/config.yml` }
        : project.viewerCanUpdate
          ? {}
          : {
              readOnly: `Ash's sign-in can see ${this.name} but not change it. Give that account write access to the board. ${accessNeeded(this.at.owner)}`,
            }),
    };
  }

  private cards = new Map<string, Card>();

  private ready(): { project: string; field: NonNullable<GitHubBoard["field"]> } {
    if (!this.project || !this.field) throw new Error(`${this.name} hasn't been read yet`);
    return { project: this.project.id, field: this.field };
  }

  async add(ticket: Issue): Promise<Card> {
    const { project } = this.ready();
    if (!ticket.node_id) throw new Error("GitHub gave no id for the ticket");
    const data = await this.ask<{ addProjectV2ItemById: { item: Item | null } | null }>(
      ADD_MUTATION,
      { project, content: ticket.node_id },
    );
    const item = data.addProjectV2ItemById?.item;
    if (!item) throw new Error(`GitHub didn't add it to ${this.name}`);
    const card = toCard(item);
    this.cards.set(ticket.node_id, card);
    return card;
  }

  async move(card: Card, column: string): Promise<void> {
    const { project, field } = this.ready();
    const option = field.options.find((o) => o.name === column)?.id;
    if (!option) throw new BoardError(`${this.name} has no column "${column}"`);
    const data = await this.ask<{
      updateProjectV2ItemFieldValue: { projectV2Item: { id: string } | null } | null;
    }>(MOVE_MUTATION, { project, item: card.id, field: field.id, option });
    if (!data.updateProjectV2ItemFieldValue?.projectV2Item)
      throw new Error(`GitHub didn't move it on ${this.name}`);
    card.column = column;
  }
}
