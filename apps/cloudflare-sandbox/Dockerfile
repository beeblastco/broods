# The image every cloudflare sandbox boots: bash, python3 and node on PATH, like
# every other provider. The Container idles on sleep; commands arrive by exec.
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl fuse3 git python3 ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /workspace \
  && printf '%s\n' '[ -n "$BROODS_SANDBOX_NAME" ] && PS1="\\u@$BROODS_SANDBOX_NAME:\\w\\\$ "' >> /root/.bashrc

WORKDIR /workspace
CMD ["sleep", "infinity"]
