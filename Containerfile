# Ash's control plane as a container image: ghcr.io/steview/ash.
# It drives the host's Docker through its socket. Workers run as the host's
# containers and bind-mount Ash's run folders, so give Ash's folder the same
# path inside and out:
#   -v /var/run/docker.sock:/var/run/docker.sock -v /srv/ash:/srv/ash -e ASH_HOME=/srv/ash
FROM docker.io/library/node:22-bookworm-slim

RUN apt-get update \
 && apt-get install --yes --no-install-recommends git ca-certificates docker.io \
 && rm -rf /var/lib/apt/lists/*

ARG ASH_VERSION
RUN npm install --global "@steview/ash@${ASH_VERSION}" && npm cache clean --force

ENTRYPOINT ["ash"]
CMD ["--help"]
