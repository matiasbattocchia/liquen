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

# one module cache for the box, at a path every uid can read: the harness fills it (the
# package here at build, the file shims' module at boot) and the agents' shims read it —
# an agent's uid has no cache of its own and no road to the registry (the egress proxy)
ENV DENO_DIR=/deno-dir
RUN deno install && chmod -R a+rX /deno-dir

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
