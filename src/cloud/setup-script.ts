import { loadConfig } from "../project/config.js";
import { loadServices } from "../project/services.js";
import { isShared, readShared } from "../project/shared.js";
import { readInside } from "../util/files.js";
import { buildableInCloud, setupScript, type ImageSource } from "./container.js";

/** The cloud environment's setup script for the project in a checkout. */
export async function setupScriptFor(dir: string): Promise<string> {
  const config = await loadConfig(dir);
  if (!config.cloud.container)
    throw new Error(
      "Cloud sessions don't use this project's Containerfile. Set `cloud: { container: true }` in .ash/config.yml first",
    );
  const source: ImageSource = isShared(config.image)
    ? { containerfile: await readShared(config.image) }
    : { containerfile: (await readInside(dir, config.image)) ?? "", context: ".ash" };
  if (!source.containerfile.trim()) throw new Error(`${config.image} is missing`);
  buildableInCloud(source, config.image);
  return setupScript({ source, services: await loadServices(dir, config.services) });
}
