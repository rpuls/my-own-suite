#!/bin/sh
set -eu

if [ "${MOS_ONLINE_METADATA:-true}" = false ] && [ "${ND_AGENTS+x}" != x ]; then
  export ND_AGENTS=''
fi

exec /app/navidrome "$@"
