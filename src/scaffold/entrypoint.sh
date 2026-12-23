#!/bin/sh
# entrypoint — the container's one step before the org runs. Root supervises, and boot
# gives Linux to the agents: each agent in the roster is a Linux user whose $HOME is its
# folder on the volume, made from the store's rows at every start, and the data root gets
# its owners and modes (log/ root's, shared/ the agents' group's, system/ read-only).
# What is the org's own to do before it runs goes here, above the last line.
set -eu

exec deno task start
