#!/usr/bin/env bash
# Creates a Docker network for sandboxes that reaches the internet, but no private addresses: not the LAN, a VPN, this
# host or other sandboxes. Safe to run again, and it has to run after every start of the Docker daemon, because the
# rules are gone after a reboot. For COPILOT_BRIDGE_SANDBOX_DOCKER_BACKEND=wsl:
#
#   install -m 755 scripts/sandbox-network.sh /usr/local/sbin/
#   # In discord-sandbox-dockerd.service, one line per network:
#   ExecStartPost=/usr/local/sbin/sandbox-network.sh <network> <bridge> <subnet> [private address that's allowed...]
#
# Then pick the network for someone with COPILOT_BRIDGE_SANDBOX_USER_NETWORKS.
set -euo pipefail

usage="Usage: sandbox-network.sh <network> <bridge, starting with br-> <subnet> [allowed address...]"
network="${1:?$usage}" bridge="${2:?$usage}" subnet="${3:?$usage}"
allowed=("${@:4}")
[[ "$bridge" =~ ^br-[a-z0-9]{1,12}$ ]] || { echo "$usage" >&2; exit 2; }
[[ $EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 2; }

export DOCKER_HOST="${SANDBOX_DOCKER_HOST:-unix:///run/discord-sandbox-docker.sock}"
for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 0.5; done
docker network inspect "$network" >/dev/null 2>&1 || docker network create --driver bridge --subnet "$subnet" \
  -o "com.docker.network.bridge.name=$bridge" -o "com.docker.network.bridge.enable_icc=false" "$network"

# Private and other addresses that aren't on the public internet.
blocked=(
  0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24
  192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4
)
chain="SANDBOX-$(tr '[:lower:]' '[:upper:]' <<<"${bridge#br-}")"
# Replaced in one go, so a running sandbox is never without its rules.
{
  echo "*filter"
  echo ":$chain - [0:0]"
  echo "-A $chain -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
  for address in "${allowed[@]}"; do echo "-A $chain -d $address -j ACCEPT"; done
  for address in "${blocked[@]}"; do echo "-A $chain -d $address -j DROP"; done
  echo "-A $chain -j ACCEPT"
  echo "COMMIT"
} | iptables-restore --noflush

first() { "$1" -C "${@:2}" 2>/dev/null || "$1" -I "${@:2}"; }
first iptables DOCKER-USER -i "$bridge" -j "$chain"
# Services on this host. The second one ends up first, and lets replies through.
first iptables INPUT -i "$bridge" -j DROP
first iptables INPUT -i "$bridge" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
if command -v ip6tables >/dev/null; then
  first ip6tables DOCKER-USER -i "$bridge" -j DROP
  first ip6tables INPUT -i "$bridge" -j DROP
fi
