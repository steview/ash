import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Stands in for Docker: writes down what it was asked, and runs what should
 * run in a container on this machine instead.
 */
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE/calls"
case "$1" in
  info) exit 0 ;;
  image) exit 1 ;;
  build) if [ -e "$FAKE/no-build" ]; then echo "error: no such package"; exit 1; fi ;;
  inspect) [ -e "$FAKE/running" ] && echo true ;;
  run) case "$*" in *"--name ash-project"*) touch "$FAKE/running" ;; esac ;;
  exec)
    # What Ash sets up as the container's root has no place on this machine.
    case "$*" in *"--user root"*) exit 0 ;; esac
    shift
    while [ "$1" != ash-project ]; do
      case "$1" in ash-service-*) exit 0 ;; --env) export "$2"; shift ;; esac
      shift
    done
    shift
    IN_CONTAINER=yes exec "$@" ;;
esac
`;

/** Puts the stand-in first on the path a session's commands get, and says where it writes. */
export async function fakeDocker(root: string): Promise<{ fake: string; env: NodeJS.ProcessEnv }> {
  const bin = join(root, "bin");
  const fake = join(root, "fake");
  await mkdir(bin);
  await mkdir(fake);
  await writeFile(join(bin, "docker"), FAKE_DOCKER);
  // Tests don't run as root, and nothing here needs another owner.
  await writeFile(join(bin, "chown"), "#!/bin/sh\n");
  for (const f of ["docker", "chown"]) await chmod(join(bin, f), 0o755);
  const env = {
    FAKE: fake,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  return { fake, env };
}
