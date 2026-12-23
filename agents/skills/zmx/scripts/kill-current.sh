#!/usr/bin/env bash
set -euo pipefail

if (( $# != 0 )) || [[ ! ${ZMX_SESSION:-} =~ ^[[:alnum:]_][[:alnum:]_.:[:space:]-]*$ || $ZMX_SESSION == *[[:cntrl:]]* ]]; then
    echo 'Expected no arguments and a valid current ZMX session.' >&2
    exit 1
fi

# An attach client's parent can be systemd --user. Never signal ancestors.
# ZMX_SESSION already includes any prefix. Leave the outer shell to the client.
export ZMX_SESSION_PREFIX=
exec zmx kill "$ZMX_SESSION"
