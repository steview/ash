import { parse } from "yaml";
import { z } from "zod";
import { connectOne } from "../hosts/connect.js";
import { LABELS } from "../hosts/labels.js";
import { projectName, type ProjectSpec } from "../hosts/resolve.js";
import { allowFiles, isShared } from "./shared.js";
import type { Exec } from "../util/exec.js";
import { diagnose } from "./diagnose.js";
import { renderDoctor, type DoctorReport } from "./doctor.js";
import { COMPOSE_FILES, detectStacks, initProject, type RootFiles } from "./init.js";
import { Cancelled, type Prompter } from "./prompter.js";
import { createSecretsFile, missingSecrets, secretsFile } from "./secrets.js";
import { planSetup, readFacts, type InitFlags, type Plan } from "./wizard.js";

export interface SetUpDeps {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  /** Asks the questions no flag answers. Without it, they take their defaults. */
  ask?: Prompter;
  /** Adds Ash's labels to a project's tracker. */
  addLabels?: (project: ProjectSpec) => Promise<void>;
  diagnose?: (dir: string, project?: ProjectSpec) => Promise<DoctorReport>;
}

/** What to do about the services a project's check needs, which Ash can't tell for itself. */
function servicesStep(files: RootFiles): string {
  for (const name of COMPOSE_FILES) {
    const images = composeImages(files.get(name) ?? "");
    if (images.length)
      return `Ash doesn't read ${name}, which starts ${images.join(" and ")}: add what the check needs of it in .ash/services.yml, with the address the check looks for under worker_env.`;
  }
  return "If the check needs a database or another service, add it in .ash/services.yml.";
}

/** The ready-made images a compose file starts, by the name of each service. */
function composeImages(text: string): string[] {
  const shape = z.object({
    services: z.record(z.string(), z.object({ image: z.string().optional() })),
  });
  try {
    const { services } = shape.parse(parse(text));
    return Object.entries(services).flatMap(([n, s]) => (s.image ? [`${n} (${s.image})`] : []));
  } catch {
    return [];
  }
}

/**
 * `ash init`: works out the settings, writes `.ash/`, adds the labels, then
 * says what is left to do. False if it stopped, or couldn't add the labels.
 */
export async function setUp(dir: string, flags: InitFlags, deps: SetUpDeps): Promise<boolean> {
  const { exec, env, say, ask } = deps;
  const facts = await readFacts(dir, exec, env);
  const [stack, ...others] = detectStacks(facts.files).map((s) => s.name);
  say(
    stack
      ? `Setting up Ash in ${facts.root}. Looks like a ${stack} project.${others.length ? ` Also found ${others.join(", ")}: add what it needs to .ash/Containerfile and .ash/check.` : ""}`
      : `Setting up Ash in ${facts.root}. ${
          facts.below.length
            ? `Found ${facts.below.map((b) => `${b.stack} in ${b.folder}`).join(", ")}, and nothing at the root: .ash/Containerfile needs the tools for all of it, and .ash/check has to go into each folder.`
            : "No stack recognised."
        }`,
  );
  if (!facts.git)
    say(
      "This isn't a git repository yet. Ash needs one, on GitHub, GitLab or Bitbucket, before it can work.",
    );

  let plan: Plan;
  try {
    plan = await planSetup(facts, flags, exec, env, ask);
    if (ask) {
      const { sharedConfig } = plan.files;
      if (sharedConfig) ask.note(sharedConfig.text.trimEnd(), `${sharedConfig.path} (new, shared)`);
      ask.note(plan.configText.trimEnd(), ".ash/config.yml");
      if (!(await ask.confirm("Write the .ash folder with these settings?", true)))
        throw new Cancelled("Stopped.");
    }
  } catch (err) {
    if (!(err instanceof Cancelled)) throw err;
    say("Stopped. Nothing was written.");
    return false;
  }

  const result = await initProject(
    facts.root,
    facts.files,
    {
      ...plan.files,
      ...(plan.configText === facts.configText ? {} : { config: plan.configText }),
    },
    env,
  );
  await allowFiles(plan.shared, env);
  for (const f of result.written) say(`  wrote ${f}`);
  for (const f of result.kept) say(`  kept ${f}, which was already there`);
  for (const f of plan.shared)
    if (!result.written.includes(f) && !result.kept.includes(f)) say(`  uses ${f}`);
  if (flags.check && result.kept.includes(".ash/check"))
    say("  --check wasn't used: edit .ash/check instead");
  const { image } = plan.config;
  if (flags.baseImage && result.kept.includes(image))
    say(`  --base-image wasn't used: edit ${image} instead`);

  const { project } = plan;
  let labelled = true;
  if (plan.labels && project) {
    const add =
      deps.addLabels ??
      (async (p: ProjectSpec) => (await connectOne(p, exec, env)).hosts.tracker.ensureLabels());
    try {
      await add(project);
      say(`  added Ash's labels to ${projectName(project)}`);
    } catch (err) {
      labelled = false;
      say(
        `  couldn't add Ash's labels to ${projectName(project)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const report = await (deps.diagnose ?? ((d, p) => diagnose(exec, env, d, p)))(
    facts.root,
    project,
  );
  const findings = report.findings.filter((f) => f.status !== "ok");
  say("");
  say(
    findings.length
      ? `${String(report.findings.length - findings.length)} checks passed. Left to sort out:`
      : `All ${String(report.findings.length)} checks passed.`,
  );
  if (findings.length) say(renderDoctor({ findings }));

  const secrets = missingSecrets(plan.config, project, env);
  if (secrets.length) {
    const file = secretsFile(env);
    const created = ask ? await createSecretsFile(file, secrets) : false;
    say("");
    say("Secrets this terminal doesn't have:");
    for (const s of secrets) say(`  ${s.name}: ${s.how}`);
    say(
      created
        ? `Fill them in between the quotes in ${file}, which was made just now. Only you can read it.`
        : `Put each on its own line in ${file}, as export NAME='value', unless it's there already.`,
    );
    say(`Then load the file in each terminal that runs Ash:\n  . "${file}"`);
    say(
      "Keep them out of .ash/ and the repository, and don't paste them into any other file or chat.",
    );
  }

  const name = project ? projectName(project) : "owner/name";
  const shared = [...new Set([...plan.shared, ...(isShared(image) ? [image] : [])])];
  const steps = [
    `Read .ash/check and ${image}, and change what doesn't match your CI. ${servicesStep(facts.files)}`,
    ...(shared.length
      ? [
          `Keep ${shared.join(" and ")} on every machine that runs Ash, at the same path. Other projects can use ${shared.length > 1 ? "them" : "it"} too: a change there applies to all of them from their next run.`,
        ]
      : []),
    `Get the .ash folder onto ${plan.config.base}: Ash reads it from there, not from this folder.\n     git add .ash${isShared(image) || image.startsWith(".ash/") ? "" : ` ${image}`} && git commit -m "Set up Ash"\n     Then push it, or open a pull request with it.`,
    ...(findings.length || secrets.length
      ? [`Check again once you've sorted out the points above:\n     ash doctor --repo ${name}`]
      : []),
    `Label a ticket ${LABELS.go}, and start Ash:\n     ash serve --repo ${name}`,
  ];
  say("");
  say("Next:");
  steps.forEach((s, i) => {
    say(`  ${String(i + 1)}. ${s}`);
  });
  return labelled;
}
