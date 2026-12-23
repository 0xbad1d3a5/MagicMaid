#!/usr/bin/env bash
# Moves a sandbox user's /workspace onto its own fixed-size disk, so nothing in the sandbox can use more space.
# Teto's own limit (COPILOT_BRIDGE_SANDBOX_DISK_LIMIT_MB) should be a little lower: it stops a command with a clear
# message, while this disk just runs full.
#
# For COPILOT_BRIDGE_SANDBOX_DOCKER_BACKEND=wsl with COPILOT_BRIDGE_SANDBOX_WORKSPACE_MODE=volume. Run it while the
# user's chats are idle, because it removes their container. Teto starts a new one with the next command.
#
#   wsl -d Ubuntu -u root -- bash scripts/limit-sandbox-disk.sh <discord-user-id> [size in MB, default 1280]
set -euo pipefail

user="${1:?Usage: limit-sandbox-disk.sh <discord-user-id> [size in MB]}"
size_mb="${2:-1280}"
[[ "$user" =~ ^[A-Za-z0-9_-]+$ && "$size_mb" =~ ^[0-9]+$ ]] || { echo "Invalid user ID or size." >&2; exit 2; }
[[ $EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 2; }

export DOCKER_HOST="${SANDBOX_DOCKER_HOST:-unix:///run/discord-sandbox-docker.sock}"
container="magic-maid-sandbox-$user"
volume="magic-maid-sandbox-ws-$user"
image="/var/lib/discord-sandbox-disks/$user.img"
mount_dir="/var/lib/discord-sandbox-disks/$user"
# Only exists while the disk is mounted. Without it, Docker refuses to start the container instead of using the main disk.
data="$mount_dir/data"
unit="$(systemd-escape -p --suffix=mount "$mount_dir")"

old="$(docker volume inspect "$volume" --format '{{.Mountpoint}}')"
if [[ "$(docker volume inspect "$volume" --format '{{if .Options}}{{index .Options "device"}}{{end}}')" == "$data" ]]; then
  echo "$volume is already on its own disk."
  exit 0
fi
used_mb="$(du -sm "$old" | cut -f1)"
(( used_mb < size_mb * 9 / 10 )) || { echo "$used_mb MB are in use, which doesn't fit on $size_mb MB." >&2; exit 1; }

install -d -m 0711 /var/lib/discord-sandbox-disks "$mount_dir"
if [[ ! -e "$image" ]]; then
  fallocate -l "${size_mb}M" "$image"
  chmod 0600 "$image"
  mkfs.ext4 -q -m 0 -i 8192 -L sandbox-ws "$image"
fi
cat > "/etc/systemd/system/$unit" <<UNIT
[Unit]
Description=Fixed-size disk for sandbox workspace $user
Before=discord-sandbox-dockerd.service

[Mount]
What=$image
Where=$mount_dir
Type=ext4
Options=loop,nosuid,nodev,noatime

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --quiet --now "$unit"
mountpoint -q "$mount_dir"
install -d -o 1000 -g 1000 -m 0755 "$data"

echo "Copying $used_mb MB..."
rsync -aHAX --delete "$old/" "$data/"
docker rm -f "$container" >/dev/null 2>&1 || true
rsync -aHAX --delete "$old/" "$data/"
[[ -z "$(rsync -aHAXnc --delete --itemize-changes "$old/" "$data/")" ]] || { echo "The copy differs. Nothing was replaced." >&2; exit 1; }

backup="/var/lib/discord-sandbox-disks/$user.before-$(date +%Y%m%d-%H%M%S).tar"
tar -C "$old" -cpf "$backup" .
chmod 0600 "$backup"
docker volume rm "$volume" >/dev/null
docker volume create --driver local --opt type=none --opt o=bind --opt device="$data" "$volume" >/dev/null
echo "Done: $volume is limited to $size_mb MB. The old files are in $backup."
