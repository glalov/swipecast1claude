#!/bin/bash
# CastSlate standby: first-boot setup for a free Oracle Cloud server (Ubuntu 24.04, Ampere A1).
# Paste this whole file into "Cloud-init script" when creating the server. It holds no secrets:
# every password and key is made on the server itself, and keys from other services arrive
# encrypted to this server's own key (see README.txt). Log: /var/log/castslate-setup.log
set -euo pipefail
exec > >(tee -a /var/log/castslate-setup.log) 2>&1
echo "== CastSlate standby setup $(date -u)"
BRANCH=standby/neon-cloudflare
REPO=https://github.com/glalov/swipecast1claude.git
C=/opt/castslate

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q docker.io docker-compose-v2 git jq openssl unattended-upgrades nodejs npm iptables-persistent curl

# Security updates install themselves every night; the server restarts at 09:00 UTC
# (4 AM New York) only when an update needs it. Everything comes back up on its own.
cat > /etc/apt/apt.conf.d/52castslate-upgrades <<'CONF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "09:00";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
CONF
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
systemctl enable --now unattended-upgrades docker

# 4 GB of swap as a cushion for the database copy.
if [ ! -f /swapfile ]; then fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab; fi

# Only Cloudflare may reach the web port; everyone else is refused (SSH stays as Oracle set it).
for net in $(curl -fsS https://www.cloudflare.com/ips-v4); do
  iptables -C INPUT -p tcp -s "$net" --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp -s "$net" --dport 443 -j ACCEPT
done
netfilter-persistent save

mkdir -p $C/{secrets,pgdata,dumps,built,public,caddy,build}
chmod 700 $C/secrets
[ -d $C/repo/.git ] || git clone -q --depth 1 --branch "$BRANCH" "$REPO" $C/repo

# Passwords and keys, made here and kept here.
if [ ! -f $C/secrets/core.env ]; then
  PW=$(openssl rand -hex 24); JWT=$(openssl rand -hex 32)
  KEYS=$(node $C/repo/standby/tools/mint-keys.mjs "$JWT")
  ANON=$(echo "$KEYS" | sed -n 's/^ANON_KEY=//p'); SVC=$(echo "$KEYS" | sed -n 's/^SERVICE_ROLE_KEY=//p')
  cat > $C/secrets/core.env <<ENV
POSTGRES_PASSWORD=$PW
JWT_SECRET=$JWT
ANON_KEY=$ANON
SERVICE_ROLE_KEY=$SVC
SUPABASE_ANON_KEY=$ANON
SUPABASE_SERVICE_ROLE_KEY=$SVC
SUPABASE_DB_URL=postgres://postgres:$PW@db:5432/postgres
PGRST_DB_URI=postgres://authenticator:$PW@db:5432/postgres
PGRST_JWT_SECRET=$JWT
PGRST_APP_SETTINGS_JWT_SECRET=$JWT
PGRST_APP_SETTINGS_JWT_EXP=3600
GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:$PW@db:5432/postgres?search_path=auth
GOTRUE_JWT_SECRET=$JWT
DB_PASSWORD=$PW
API_JWT_SECRET=$JWT
SECRET_KEY_BASE=$(openssl rand -hex 32)
ENV
  # While on standby, the login server sends no email and has no Google sign-in.
  printf 'GOTRUE_EXTERNAL_GOOGLE_ENABLED=false\nGOTRUE_SECURITY_CAPTCHA_ENABLED=false\nGOTRUE_SMTP_HOST=localhost\nGOTRUE_SMTP_PORT=1\nGOTRUE_SMTP_ADMIN_EMAIL=hello@castslate.com\n' > $C/secrets/auth.env
  printf 'APP_URL=https://www.castslate.com\n' > $C/secrets/functions.env
  chmod 600 $C/secrets/*.env
fi
# This server's own key pair: keys from other services are encrypted to the public half.
[ -f $C/secrets/vm-private.pem ] || { openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -out $C/secrets/vm-private.pem 2>/dev/null; chmod 600 $C/secrets/vm-private.pem; }
openssl pkey -in $C/secrets/vm-private.pem -pubout -out $C/public/vm-public.pem
echo standby > $C/mode

install -m 755 $C/repo/standby/oracle/sync.sh /usr/local/bin/castslate-sync
install -m 755 $C/repo/standby/oracle/copy-db.sh /usr/local/bin/castslate-copy-db
cat > /etc/systemd/system/castslate-sync.service <<'UNIT'
[Unit]
Description=CastSlate standby: pull updates and keep services running
After=docker.service network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/bin/castslate-sync
UNIT
cat > /etc/systemd/system/castslate-sync.timer <<'UNIT'
[Unit]
Description=CastSlate standby sync every 5 minutes
[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
UNIT
cat > /etc/systemd/system/castslate-copy-db.service <<'UNIT'
[Unit]
Description=CastSlate standby: nightly copy of the live database
After=docker.service network-online.target
[Service]
Type=oneshot
TimeoutStartSec=2h
ExecStart=/usr/local/bin/castslate-copy-db
UNIT
cat > /etc/systemd/system/castslate-copy-db.timer <<'UNIT'
[Unit]
Description=CastSlate standby database copy, 08:30 UTC (3:30 AM New York)
[Timer]
OnCalendar=*-*-* 08:30:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now castslate-sync.timer castslate-copy-db.timer
/usr/local/bin/castslate-sync || true
echo "== setup finished $(date -u). Public key: https://api.castslate.com/.standby/vm-public.pem"
