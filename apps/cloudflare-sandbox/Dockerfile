# The image every cloudflare sandbox boots: bash, python3 and node on PATH, like
# every other provider. The Container idles on sleep; commands arrive by exec.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git python3 ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /workspace \
  && printf '%s\n' '[ -n "$BROODS_SANDBOX_NAME" ] && PS1="\\u@$BROODS_SANDBOX_NAME:\\w\\\$ "' >> /root/.bashrc

WORKDIR /workspace
CMD ["sleep", "infinity"]
