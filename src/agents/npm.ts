/** Containerfile lines that install an agent from npm, bringing Node along for stacks without it. */
export function npmAgentLayer(pkg: string): string {
  return [
    "COPY --from=docker.io/library/node:24-trixie-slim /usr/local/bin/node /usr/local/bin/node",
    "COPY --from=docker.io/library/node:24-trixie-slim /usr/local/lib/node_modules /usr/local/lib/node_modules",
    "RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \\",
    `  && npm install --global ${pkg} \\`,
    "  && npm cache clean --force",
  ].join("\n");
}
