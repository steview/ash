import { endpointHost, onHost } from "../agents/endpoint.js";
import { ENDPOINT_KEY_ENV } from "../agents/opencode.js";
import { agentSettings, ROLES, type Config } from "../project/config.js";
import { DAYTONA_KEY_ENV } from "./client.js";

/** Why a project's runs can't go to Daytona as it is set up, or undefined if they can. */
export function whyNotHosted(config: Config, env: NodeJS.ProcessEnv): string | undefined {
  if (!env[DAYTONA_KEY_ENV])
    return `sandbox: daytona needs ${DAYTONA_KEY_ENV}: create an API key at https://app.daytona.com`;
  for (const role of ROLES) {
    const { endpoint } = agentSettings(config, role);
    if (!endpoint) continue;
    if (onHost(endpointHost(endpoint.url)))
      return `A sandbox in Daytona can't reach the model server at ${endpoint.url}, which is on this machine: use sandbox: docker or podman`;
    if (env[ENDPOINT_KEY_ENV] && !endpoint.url.startsWith("https:"))
      return `Daytona only keeps ${ENDPOINT_KEY_ENV} out of the sandbox over HTTPS, and ${endpoint.url} isn't`;
  }
  return undefined;
}
