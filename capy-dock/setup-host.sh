#!/usr/bin/env bash
set -euo pipefail
umask 077
account=capy-instabox
home=/home/$account
if [[ $EUID != 0 || ! -t 0 ]]; then
    echo 'Run in an interactive Linux administrator terminal with sudo bash.'
    exit 1
fi
for bin in curl python3 loginctl runuser sha256sum useradd systemctl; do command -v "$bin" >/dev/null; done
[[ -d /run/systemd/system ]] || { echo 'Requires a systemd host.'; exit 1; }
python3 -c 'import sys; assert sys.version_info >= (3,11)'
if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null || [[ -e $home || -L $home ]]; then
    echo 'Account, group or home already exists. Inspect before continuing.'
    exit 1
fi
useradd -m -U -d "$home" -s /bin/bash "$account"
chmod 700 "$home"
loginctl enable-linger "$account"
uid=$(id -u "$account")
cd "$home"
runuser -u "$account" -- env -i HOME="$home" USER="$account" LOGNAME="$account" PATH=/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" bash -seu <<'STAGE'
umask 077
mkdir -m 700 connector
cd connector
url=https://raw.githubusercontent.com/thelaggingway/t3-instabox-sentinel/e5874534f78a4d5856383d3239ac31afeb5265c8/capy-dock
for f in README.md activate dispatch.py guest.sh test_dispatch.py check_access.py diagnose.py; do
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 "$url/$f" -o "$f"
done
sha256sum -c - <<'SUMS'
759eda5ecfd59a6fbbb0f158ae79f06df9f08391b027bf40a8c250bcd97fc339  README.md
f22684956ce2d4529bb39b9707f46702619395a171e13639fd9d0b1b20de5bdf  activate
41a86ff9dbb9a5d5e5ab081185221427d3685a4bedb76edce5e929fcf009244e  dispatch.py
d8c6ccb0445fe43dd9d4edb3d79fa05a0eb1fb10f06483391c7d67887f30bdc7  guest.sh
3ff9d22a0a48b3abfb8368d8d22292d4e657178e9b638facb6e9d41052addf28  test_dispatch.py
81ba00fb0da1c584ca0f9c780afbd23ebe2e03d4049c2af45621ad049b9dd70b  check_access.py
592aba0ea3c3e3544d4395509befd384b2fe7ffea5faa9a7c05423c54f5e9946  diagnose.py
SUMS
chmod 700 activate dispatch.py
bash -n activate
bash -n guest.sh
python3 -B -m unittest -v
curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 https://downloads.capy.ai/stable/dock/install.sh -o "$HOME/install-dock.sh"
sh "$HOME/install-dock.sh"
"$HOME/.capy/bin/capy" dock verify
systemctl --user show-environment >/dev/null
STAGE
echo "Connector staged. No keys installed. No connector running."
echo "When ready for billable verification, run: sudo -iu capy-instabox /home/capy-instabox/connector/activate"
