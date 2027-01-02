/** How Azure DevOps addresses its projects and repositories. */

/** Where Azure DevOps Services serves its API, git and its pages. */
export const AZURE_URL = "https://dev.azure.com";

/** A name as it goes in an address. Azure DevOps allows spaces in names, typed as they are or as %20. */
function segment(name: string): string {
  let plain = name;
  try {
    plain = decodeURIComponent(name);
  } catch {
    // A % of its own.
  }
  return encodeURIComponent(plain);
}

const NAMES = /^[^/\\:*?"<>|#@]+(?:\/[^/\\:*?"<>|#@]+)+$/;

/** `organisation/project`, or undefined if the text isn't that. */
export function azureProject(text: string): string | undefined {
  const parts = NAMES.test(text) ? text.split("/") : [];
  return parts.length === 2 ? parts.map(segment).join("/") : undefined;
}

/** `organisation/project/repository`. A project's first repository has its name, and can be left out. */
export function azureRepository(text: string): string | undefined {
  const parts = NAMES.test(text) ? text.split("/") : [];
  if (parts.length === 2) parts.push(parts[1] ?? "");
  return parts.length === 3 ? parts.map(segment).join("/") : undefined;
}

/** The repository that an address names: a web or clone address, over HTTPS or SSH, or one of the old kind. */
export function azureRepositoryAt(url: string): string | undefined {
  const ssh =
    /^(?:ssh:\/\/)?(?:[^@/]+@)?(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)[:/](?:\d+\/)?v3\/([^/]+\/[^/]+\/[^/?#]+)/i.exec(
      url,
    )?.[1];
  if (ssh) return azureRepository(ssh);
  if (!URL.canParse(url)) return undefined;
  const { protocol, hostname, pathname } = new URL(url);
  const old = /^([\w-]+)\.visualstudio\.com$/i.exec(hostname)?.[1];
  if (protocol !== "https:" || (hostname !== "dev.azure.com" && !old)) return undefined;
  const path = old ? `/${old}${pathname.replace(/^\/DefaultCollection(?=\/)/i, "")}` : pathname;
  const [, organisation = "", project, name = ""] =
    /^\/([^/]+)(?:\/([^/]+))?\/_git\/([^/]+)/.exec(path) ?? [];
  return azureRepository(`${organisation}/${project ?? name}/${name}`);
}
