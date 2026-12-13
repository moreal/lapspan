#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

guest_user=${LIMA_CIDATA_USER:?}
[[ $(id -u) == 0 && $guest_user =~ ^[a-z_][a-z0-9_-]{0,31}$ && $(id -u "$guest_user") != 0 ]]

. /etc/os-release
[[ $ID == debian && $VERSION_ID == 13 ]]

packages=(nix-bin nix-setup-systemd bubblewrap ca-certificates sudo socat)
for package in "${packages[@]}"; do
  if [[ $(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || :) != 'install ok installed' ]]; then
    apt-get -q update
    DEBIAN_FRONTEND=noninteractive apt-get -qy install "${packages[@]}"
    break
  fi
done

if ! id -u lapspan-foreground >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin lapspan-foreground
fi
if ! getent group lapspan-foreground-client >/dev/null; then
  groupadd --system lapspan-foreground-client
fi
usermod -aG lapspan-foreground-client,nix-users "$guest_user"

install -d -m 0700 /etc/lapspan-foreground
install -d -m 0755 /usr/local/libexec /usr/local/sbin

cat >/usr/local/libexec/lapspan-foreground-connect <<'CONNECT'
#!/bin/sh
set -eu
[ "$#" -eq 0 ]
exec /usr/bin/env -i /usr/bin/socat -t 5 STDIO UNIX-CONNECT:/run/lapspan-foreground.sock
CONNECT
chmod 0755 /usr/local/libexec/lapspan-foreground-connect

cat >/usr/local/libexec/lapspan-foreground-launch <<'LAUNCH'
#!/bin/bash
set -euo pipefail
IFS= read -r runtime <"${CREDENTIALS_DIRECTORY:?}/runtime"
[[ $runtime =~ ^/nix/store/[a-z0-9]{32}-lapspan-lima-foreground-runtime([._-][a-zA-Z0-9._+-]+)?$ ]]
export LAPSPAN_BWRAP=/usr/bin/bwrap
exec "$runtime/bin/lapspan-device-delegated" "$runtime/bin/lapspan-foreground-lima-guest" cpu memory pids
LAUNCH
chmod 0755 /usr/local/libexec/lapspan-foreground-launch

cat >/etc/systemd/system/lapspan-foreground.slice <<'SLICE'
[Unit]
Description=lapspan foreground tool budget

[Slice]
CPUQuota=200%
MemoryMax=2G
MemorySwapMax=0
TasksMax=256
SLICE

cat >/etc/systemd/system/lapspan-foreground.socket <<'SOCKET'
[Unit]
Description=lapspan foreground tool socket
ConditionPathExists=/etc/lapspan-foreground/runtime

[Socket]
ListenStream=/run/lapspan-foreground.sock
Accept=yes
SocketGroup=lapspan-foreground-client
SocketMode=0660
MaxConnections=16
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
SOCKET

cat >/etc/systemd/system/lapspan-foreground@.service <<'SERVICE'
[Unit]
Description=lapspan foreground tool connection

[Service]
Type=exec
ExecStart=/usr/local/libexec/lapspan-foreground-launch
User=lapspan-foreground
Group=lapspan-foreground
Slice=lapspan-foreground.slice
Delegate=cpu memory pids
DelegateSubgroup=daemon
NoNewPrivileges=yes
ProtectHome=yes
ProtectSystem=strict
PrivateTmp=yes
UMask=0077
LoadCredential=runtime:/etc/lapspan-foreground/runtime
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=3700s
TimeoutStopSec=5s
SERVICE

cat >/usr/local/sbin/lapspan-foreground-configure <<'CONFIGURE'
#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
umask 077
base=/etc/lapspan-foreground

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ $# == 0 ]] || fail 'The runtime must be supplied on standard input'
exec 9>"$base/configure.lock"
flock -x -w 15 9 || fail 'Another foreground runtime installation is in progress'
stage=$(mktemp -d "$base/runtime.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
timeout 15 head -c 513 >"$stage/input" || fail 'Could not read runtime'
[[ $(stat -c %s "$stage/input") -le 512 ]] || fail 'Runtime path is too long'
cmp -s "$stage/input" <(tr -d '\000\r' <"$stage/input") || fail 'Invalid runtime path encoding'
mapfile -t records <"$stage/input"
[[ ${#records[@]} == 1 ]] || fail 'Expected one runtime path'
runtime=${records[0]}
[[ $runtime =~ ^/nix/store/[a-z0-9]{32}-lapspan-lima-foreground-runtime([._-][a-zA-Z0-9._+-]+)?$ &&
   -d $runtime && $(realpath -e "$runtime") == "$runtime" &&
   -x $runtime/bin/lapspan-foreground-lima-guest && -x $runtime/bin/lapspan-device-delegated ]] ||
  fail 'Invalid foreground runtime bundle'
nix-store --check-validity "$runtime" >/dev/null 2>&1 || fail 'Foreground runtime bundle is unavailable'
printf '%s\n' "$runtime" >"$stage/runtime"
if [[ -f $base/runtime ]]; then cp "$base/runtime" "$stage/previous"; fi
mv -Tf -- "$stage/runtime" "$base/runtime"
if ! systemctl start lapspan-foreground.socket || ! systemctl is-active --quiet lapspan-foreground.socket; then
  if [[ -f $stage/previous ]]; then
    mv -Tf -- "$stage/previous" "$base/runtime"
  else
    rm -f -- "$base/runtime"
  fi
  fail 'Foreground socket could not start'
fi
CONFIGURE
chmod 0755 /usr/local/sbin/lapspan-foreground-configure

cloud_sudo=/etc/sudoers.d/90-cloud-init-users
if [[ -f $cloud_sudo ]]; then
  sed -i -E "/^[[:space:]]*${guest_user}[[:space:]]/d" "$cloud_sudo"
fi
for group in sudo wheel; do
  if id -nG "$guest_user" | tr ' ' '\n' | grep -Fxq "$group"; then
    gpasswd -d "$guest_user" "$group" >/dev/null
  fi
done
sudo_rule=/etc/sudoers.d/lapspan-foreground
printf '%s ALL=(root) NOPASSWD: /usr/local/sbin/lapspan-foreground-configure ""\n' "$guest_user" >"$sudo_rule"
chmod 0440 "$sudo_rule"
visudo -cf "$sudo_rule" >/dev/null

systemctl daemon-reload
systemctl enable --now nix-daemon.service
systemctl enable lapspan-foreground.socket
