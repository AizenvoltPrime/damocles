#!/bin/sh
# Installs Ubuntu packages, without recommends, on a GitHub-hosted runner: `sh .github/scripts/apt-install.sh <package>...`.
# Some AWS-hosted runners boot with an empty ubuntu.sources although cloud-init logs writing it (actions/runner-images#15501),
# so apt reads no Ubuntu archive. The image keeps that file's content as cloud-init's template, which this writes back first.
set -eu

sources=/etc/apt/sources.list.d/ubuntu.sources
template=/etc/cloud/templates/sources.list.ubuntu.deb822.tmpl
if [ ! -s "$sources" ]; then
  if ! grep -qs '^Types: deb' "$template" || grep -qs '^## template:' "$template"; then
    echo "$sources is empty and $template is not a rendered deb822 source to restore it from." >&2
    exit 1
  fi
  echo "::warning::$sources was empty (actions/runner-images#15501); restored it from $template."
  sudo cp "$template" "$sources"
fi

sudo apt-get update
sudo apt-get install -y --no-install-recommends "$@"
