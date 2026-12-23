# Dockerfile — the org in a box: root runs the system, each agent is a Linux user whose
# $HOME lives on the volume. One mount is the whole deployment:
#
#   docker run --env-file .env -v ./data:/app/data <image>
#
# config.yaml ships WITH the image (it is the project, git-tracked); data/ is the org's
# living state and stays on the volume: the roster and every knob a command set are rows
# of the store there, and survive a rebuild.
FROM denoland/deno:latest

# openssl mints the egress proxy's CA and its leaves; tzdata lets `date` in a shell honor
# the org's TZ. python3, ripgrep and fd are what an agent reaches for in its shell, as on a
# laptop: python3 to read a file or a JSON answer, rg and fd to search files in output that
# costs few tokens (rg cuts a long line at --max-columns, fd finds by name). Debian names
# fd `fdfind`
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates git curl jq acl openssl tzdata \
      python3 ripgrep fd-find && \
    ln -s /usr/bin/fdfind /usr/local/bin/fd && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

# one module cache for the box, at a path every uid can read: the harness fills it and
# the agents' shims read it — an agent's uid has no cache of its own and no road to the
# registry (the egress proxy). Filled here at the locked release, with what no import
# reaches too: the modules the org runs by their URL — main and the edge, each
# connection's run.ts and config.ts, the connect doors, the shims' modules, every export a
# task names. The release's own manifest lists them, and a container fetches none of them.
# A command comes first: it holds deno.lock to the versions the release was made with, so an
# org that has no lock, or an old one, caches those and not the newest of the day
ENV DENO_DIR=/deno-dir
RUN deno install && \
    deno run -A @liquen/liquen/status --help > /dev/null && \
    v=$(jq -r '.specifiers | to_entries[] | select(.key | startswith("jsr:@liquen/liquen@")) | .value' deno.lock) && \
    pkg="https://jsr.io/@liquen/liquen/$v" && \
    deno cache $(curl -fsS "${pkg}_meta.json" | jq -r --arg pkg "$pkg" '[(.exports[] | ltrimstr(".")), \
      (.manifest | keys[] | select(test("^/src/(main|edge|connect/[^/]+/(run|connect|config)|bin/[^/]+)\\.ts$")))] \
      | unique[] | $pkg + .') && \
    chmod -R a+rX /deno-dir

# `liquen`, as on a laptop: the org's `deno task`, at the release its deno.jsonc pins, run
# from the org, where an exec lands: `docker exec <container> liquen status`
RUN printf '%s\n' '#!/bin/sh' \
      'exec deno run -A --config /app/deno.jsonc @liquen/liquen/liquen "$@"' \
      > /usr/local/bin/liquen && chmod 755 /usr/local/bin/liquen

# the WhatsApp bridge the package runs, fetched into root's cache at build, so a container
# starts with it and fetches nothing; an org that never connects WhatsApp may drop the line
RUN deno run -A @liquen/liquen/whatsapp-bridge

# the single volume, mounted where the project addresses its data/: Deno's SQLite (2.9.7
# on) opens no database whose path passes through a symlink, and the log is a database
VOLUME /app/data
# tini, at /tini in the base image, is process 1 and collects every orphan: Linux hands
# process 1 what an agent's command leaves behind, and `deno task` and liquen start each
# wait for their own children alone — an orphan left to them stays a zombie, which keeps
# its process group alive, and the bash tool reads the command as still running
ENTRYPOINT ["/tini", "--", "./entrypoint.sh"]
