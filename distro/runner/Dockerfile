# syntax=docker/dockerfile:1.7
# The release process records the resulting image digest; tags are never trusted at run time.
FROM node:24.4.1-bookworm-slim@sha256:59dc16b4f436d8b03119f93de0d74236cba204ebe474d6545dfb4a9b0b1c2676 AS node-runtime

FROM python:3.12.11-slim-bookworm@sha256:c00fc7b44d844b6da22861ec24af43968a5200eac4ec607b4725d585165d6b49

LABEL org.opencontainers.image.title="Orchize sealed runner" \
      org.opencontainers.image.description="Offline Node 24 and Python 3.12 runtime for generated Orchize programs" \
      org.opencontainers.image.version="0.1.0"

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm

# npm is present only so sealed verification can execute existing package scripts.
# Runs have no network, mount source read-only, and cannot install into the workspace.
RUN set -eux; \
    ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm; \
    node --version | grep '^v24\.'; \
    npm --version; \
    python3 --version | grep '^Python 3\.12\.'; \
    rm -f /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.12; \
    rm -rf /root/.cache /usr/local/lib/python3.12/ensurepip /usr/local/lib/python3.12/site-packages/pip*; \
    mkdir -p /orchize/inputs /orchize/outputs /orchize/verifier; \
    chown -R 65532:65532 /orchize

ENV HOME=/tmp/home \
    TMPDIR=/tmp \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONNOUSERSITE=1 \
    NODE_OPTIONS=--no-addons

WORKDIR /orchize/outputs
USER 65532:65532

# Execution supplies a bounded Node/Python program or an existing npm script.
ENTRYPOINT []
CMD ["node", "--version"]
