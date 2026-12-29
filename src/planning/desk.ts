/**
 * Where planning happens: one container with every repository side by side,
 * and a conversation with the agent in it. The agent reaches its own model and
 * nothing else, so it can't read a tracker or change a code host. It leaves
 * questions in a file; Ash asks them in the terminal and carries the session
 * on with the answers, which works the same with every coding agent.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { onHost } from "../agents/endpoint.js";
import { agentFor } from "../agents/index.js";
import type { AgentProvider } from "../agents/types.js";
import { Docker, runtimeFor } from "../docker/docker.js";
import { EXTRA_CA_FILE, hash, workerContainerfile } from "../docker/images.js";
import { proxyEnv, summariseEgress } from "../egress/egress.js";
import { startEgress } from "../egress/start.js";
import { agentSettings, type AgentSettings, type Config, type Role } from "../project/config.js";
import type { Prompter } from "../project/prompter.js";
import { workerUser } from "../run/machine.js";
import { run, type Exec } from "../util/exec.js";
import { insidePath, readRegular } from "../util/files.js";
import { fill } from "../util/fill.js";
import { answer, parseQuestions, renderAnswers, type Answer, type Question } from "./questions.js";

/** What planning containers start from. The repositories' own images aren't needed: nothing is built. */
const BASE_IMAGE = "docker.io/library/node:24-trixie-slim";
const PROMPTS = new URL("../../prompts/", import.meta.url);
const MAX_FILE = 1024 * 1024;
/** Rounds of questions, or of putting right what Ash found wrong, before Ash stops. */
const MAX_ROUNDS = 8;
const MAX_FIXES = 3;

export interface Room {
  exec: Exec;
  config: Config;
  /** Overrides from the command line, such as `--model`. */
  agentOverride?: Partial<AgentSettings>;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** Asks a person the agent's questions. Without it, the recommended answers are used. */
  ask?: Prompter | undefined;
  /** Show the agent's output as it works. */
  echo?: boolean;
}

/** What a stopped conversation needs to carry on. */
interface State {
  /** What the conversation is about. When this changes, the old conversation is no use. */
  about: string;
  sessions: Record<string, string>;
  answers: Answer[];
  /** Questions nobody has answered yet, and who asked. */
  waiting?: { by: string; questions: Question[] };
  /** Anything a command keeps between its steps. */
  notes: Record<string, string>;
}

/** Set once the repositories are in place. A conversation that didn't get that far starts over. */
const READY = "ready";

async function load(folder: string): Promise<State | undefined> {
  const text = await readFile(join(folder, "state.json"), "utf8").catch(() => "");
  try {
    return text ? (JSON.parse(text) as State) : undefined;
  } catch {
    return undefined;
  }
}

/** What an unfinished conversation about the same thing noted, if there is one. */
export async function savedNotes(
  folder: string,
  about: string,
): Promise<Record<string, string> | undefined> {
  const state = await load(folder);
  return state?.about === about && state.notes[READY] ? state.notes : undefined;
}

export class Desk {
  private readonly docker: Docker;
  private readonly started: string[] = [];
  private readonly images = new Map<string, string>();
  private state: State = { about: "", sessions: {}, answers: [], notes: {} };
  private readonly name: string;

  constructor(
    /** The conversation's own folder on this machine. */
    readonly folder: string,
    id: string,
    private readonly room: Room,
  ) {
    this.name = `ash-${id}`;
    this.docker = new Docker(
      room.exec,
      runtimeFor(room.config.sandbox === "podman" ? "podman" : "docker"),
    );
  }

  /** Where the repositories are cloned, each in a folder of its own. */
  get workspace(): string {
    return join(this.folder, "workspace");
  }
  private get input(): string {
    return join(this.folder, "in");
  }
  private get output(): string {
    return join(this.folder, "out");
  }

  /**
   * Opens the conversation. Carries an earlier one on if it was about the
   * same thing and hadn't finished; returns whether it did.
   */
  async open(about: string, fresh = false): Promise<boolean> {
    const saved = fresh ? undefined : await load(this.folder);
    const same = saved?.about === about && saved.notes[READY] !== undefined;
    this.state = same ? saved : { about, sessions: {}, answers: [], notes: {} };
    if (!same) await rm(this.folder, { recursive: true, force: true });
    for (const d of [this.workspace, this.input, this.output, "home", "logs"].map((d) =>
      d.startsWith("/") ? d : join(this.folder, d),
    ))
      await mkdir(d, { recursive: true });
    await this.save();
    return same;
  }

  private async save(): Promise<void> {
    await writeFile(join(this.folder, "state.json"), `${JSON.stringify(this.state, null, 2)}\n`);
  }

  note(key: string): string | undefined {
    return this.state.notes[key];
  }

  async setNote(key: string, value: string): Promise<void> {
    this.state.notes[key] = value;
    await this.save();
  }

  /** The repositories are in place: from now on this conversation can be carried on. */
  ready(): Promise<void> {
    return this.setNote(READY, "yes");
  }

  get answers(): readonly Answer[] {
    return this.state.answers;
  }

  /** Hands the folders over, and starts the private network with the agent's way out. */
  async start(roles: readonly Role[]): Promise<void> {
    const user = workerUser();
    if (user.handOver) {
      const owner = `${user.uid}:${user.gid}`;
      for (const d of [this.workspace, this.output, join(this.folder, "home")])
        await run(this.room.exec, "chown", ["-R", owner, d]);
    }
    const agents = roles.map((r) => this.agent(r).agent);
    for (const a of agents) await this.imageFor(a);
    const allow = [...new Set(agents.flatMap((a) => a.hosts))];
    await this.stop();
    await this.docker.createNetwork(this.name, true);
    if (this.docker.runtime.ownOutboundNetwork) await this.docker.createNetwork(`${this.name}-out`);
    const proxy = `${this.name}-egress`;
    this.started.push(proxy);
    await startEgress(this.docker, {
      name: proxy,
      network: this.name,
      outbound: `${this.name}-out`,
      allow,
      mode: "enforce",
      reachHost: allow.some(onHost),
      env: this.room.env,
      log: this.room.log,
    });
  }

  /** Removes the containers and networks, but keeps the folder so that the conversation can carry on. */
  async stop(): Promise<void> {
    const proxy = `${this.name}-egress`;
    if (this.started.includes(proxy)) {
      const { blocked } = summariseEgress(await this.docker.logs(proxy).catch(() => ""));
      if (blocked.length)
        this.room.log(`The agent tried to reach ${blocked.join(", ")}, and was blocked`);
    }
    for (const c of [proxy, `${this.name}-agent`]) await this.docker.remove(c);
    for (const n of [this.name, `${this.name}-out`]) await this.docker.removeNetwork(n);
    this.started.length = 0;
  }

  /** Forgets the conversation, once what it was for is done. */
  async finish(): Promise<void> {
    await this.stop();
    await rm(this.folder, { recursive: true, force: true });
  }

  private agent(role: Role): { settings: AgentSettings; agent: AgentProvider } {
    const settings = { ...agentSettings(this.room.config, role), ...this.room.agentOverride };
    return { settings, agent: agentFor(settings) };
  }

  private async imageFor(agent: AgentProvider): Promise<string> {
    const layer = agent.imageLayer();
    const known = this.images.get(layer);
    if (known) return known;
    const { env, log } = this.room;
    const extraCa = env.ASH_EXTRA_CA_CERT
      ? await readFile(env.ASH_EXTRA_CA_CERT, "utf8")
      : undefined;
    const { uid, gid } = workerUser();
    const text = workerContainerfile(BASE_IMAGE, agent, { extraCa: extraCa !== undefined });
    const tag = `ash-planner:${hash(text, uid, gid, extraCa ?? "").slice(0, 12)}`;
    if (!(await this.docker.imageExists(tag))) {
      log(`Building the planning image ${tag}`);
      await this.docker.buildText(
        tag,
        text,
        { ASH_UID: uid, ASH_GID: gid },
        { logFile: join(this.folder, "logs", "build.log") },
        extraCa === undefined ? {} : { [EXTRA_CA_FILE]: extraCa },
      );
    }
    this.images.set(layer, tag);
    return tag;
  }

  /** Gives the agent a file to read, as `/ash/in/<name>`. */
  async give(name: string, text: string): Promise<void> {
    const path = join(this.input, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
  }

  /** The text of a file the agent wrote, or "". */
  async read(name: string): Promise<string> {
    // An agent could leave a folder that is really a link to somewhere else on this machine.
    const path = await insidePath(this.output, name);
    const data = path && (await readRegular(path, MAX_FILE));
    if (data === "too big") throw new Error(`the agent's ${name} is over 1 MB`);
    return data ? data.toString("utf8") : "";
  }

  /** The names of the files the agent left in a folder. */
  async list(folder: string): Promise<string[]> {
    const path = await insidePath(this.output, folder);
    return path ? (await readdir(path)).sort() : [];
  }

  /** Takes something back that the agent was given to read. */
  async clearInput(name: string): Promise<void> {
    await rm(join(this.input, name), { recursive: true, force: true });
  }

  /** Clears something an agent wrote, so that what is there next is new. */
  async clear(name: string): Promise<void> {
    await rm(join(this.output, name), { recursive: true, force: true });
  }

  /**
   * Has one agent do a job, and returns what `result` makes of it. The agent
   * may stop to ask questions first. When `result` finds problems, the agent
   * gets them to put right.
   */
  async work<T>(job: {
    role: Role;
    /** Names the conversation: the same name carries it on. */
    label: string;
    /** What a person sees while it works. */
    doing: string;
    prompt: string;
    values: Record<string, string>;
    /** What to do next, when the conversation already knows the prompt. */
    next?: string;
    result: () => Promise<{ value: T } | { problems: string[] }>;
  }): Promise<T> {
    const template = await readFile(new URL(job.prompt, PROMPTS), "utf8");
    const full = fill(template, job.values);
    let next = job.next;
    if (this.state.waiting?.by === job.label) {
      next = await this.settle(job.label, this.state.waiting.questions);
    }
    let fixes = 0;
    for (let round = 1; ; round += 1) {
      await this.turn(job.role, job.label, job.doing, full, next);
      const asked = await this.asked();
      if (asked.length && round <= MAX_ROUNDS) {
        next = await this.settle(job.label, asked);
        continue;
      }
      const made = await job.result();
      if ("value" in made) return made.value;
      fixes += 1;
      if (fixes > MAX_FIXES) {
        throw new Error(
          `the agent couldn't put this right: ${made.problems.join("; ")}. Its files are in ${this.output}`,
        );
      }
      this.room.log(`Sending it back: ${made.problems.join("; ")}`);
      next = [
        "What you wrote can't be used yet. Put these right in the files in `/ash/out`, and change nothing else:",
        "",
        ...made.problems.map((p) => `- ${p}`),
      ].join("\n");
    }
  }

  /** The questions the agent left, if it left any that can be read. */
  private async asked(): Promise<Question[]> {
    const text = await this.read("questions.json");
    if (!text.trim()) return [];
    await this.clear("questions.json");
    try {
      return parseQuestions(text);
    } catch {
      this.room.log("The agent asked questions in a shape Ash can't read: asking it again");
      return [
        {
          question: "(Ash couldn't read your questions)",
          options: [
            {
              label:
                "Write questions.json again in exactly the shape you were given, or carry on without asking",
            },
          ],
          recommended: 0,
        },
      ];
    }
  }

  /** Gets answers to the agent's questions, and returns what to tell it. */
  private async settle(by: string, questions: Question[]): Promise<string> {
    this.state.waiting = { by, questions };
    await this.save();
    const unread = questions[0]?.question.startsWith("(Ash");
    const answers = await answer(questions, unread ? undefined : this.room.ask);
    this.state.answers.push(...answers);
    delete this.state.waiting;
    await this.save();
    return "Your questions are answered in `/ash/in/answers.md`. Carry on from where you stopped, as your first instructions say. Ask again only if an answer raises something new that matters.";
  }

  private async turn(
    role: Role,
    label: string,
    doing: string,
    full: string,
    next: string | undefined,
  ): Promise<void> {
    const { room } = this;
    const { settings, agent } = this.agent(role);
    const image = await this.imageFor(agent);
    const known = this.state.sessions[label];
    const resume = known !== undefined && next !== undefined;
    const session = { id: resume ? known : randomUUID(), resume };
    if (this.state.answers.length) await this.give("answers.md", renderAnswers(this.state.answers));
    // A session that didn't get going, or that this agent can't carry on, starts over with everything.
    await this.give(
      "prompt.md",
      resume ? next : `${full}${next === undefined ? "" : `\n\n## Where you are\n\n${next}\n`}`,
    );
    const credentials = agent.credentials(room.env);
    const name = `${this.name}-agent`;
    room.log(`${doing}: running ${agent.name}${settings.model ? ` (${settings.model})` : ""}`);
    await this.docker.remove(name);
    const print = (line: string): void => {
      const text = agent.formatLine(line);
      if (text !== undefined)
        for (const l of text.split("\n")) process.stdout.write(`  ${label.padEnd(9)}│ ${l}\n`);
    };
    const r = await this.docker.run(
      {
        name,
        image,
        network: this.name,
        env: { ...proxyEnv([]), ...agent.quietEnv, ASH_ROLE: label },
        secretEnv: Object.keys(credentials),
        mounts: [
          { source: this.workspace, target: "/workspace" },
          { source: join(this.folder, "home"), target: "/home/ash" },
          { source: this.input, target: "/ash/in", readOnly: true },
          { source: this.output, target: "/ash/out" },
        ],
        workdir: "/workspace",
        command: agent.command({ promptPath: "/ash/in/prompt.md", model: settings.model, session }),
      },
      {
        env: { ...room.env, ...credentials },
        logFile: join(this.folder, "logs", `${label}.log`),
        ...(room.echo ? { onLine: print } : {}),
        timeoutMs: room.config.timeouts.agent_minutes * 60_000,
      },
    );
    const why = r.timedOut
      ? `it ran for over ${String(room.config.timeouts.agent_minutes)} minutes`
      : r.code === 0
        ? undefined
        : (agent.failure?.(r.stdout) ??
          (r.stderr.trim().split("\n").slice(-3).join(" ") || `exit ${String(r.code)}`));
    if (why) {
      this.state.sessions = Object.fromEntries(
        Object.entries(this.state.sessions).filter(([l]) => l !== label),
      );
      await this.save();
      throw new Error(
        `${agent.name} stopped with an error: ${why}. Run the same command to carry on. The log is ${join(this.folder, "logs", `${label}.log`)}`,
      );
    }
    this.state.sessions[label] = session.id;
    await this.save();
  }
}
