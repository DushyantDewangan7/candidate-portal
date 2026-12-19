#!/bin/bash
# ParikshaHub on one Ubuntu 24.04 virtual machine: paste this as EC2 "User data" (or run it as root).
#
# It installs Docker, clones the public repository, writes a .env with this machine's public
# address and fresh random secrets (nothing secret is in git), starts the whole platform with the
# same `docker compose up` as a laptop, and then runs the full exam lifecycle once so there are
# admit cards, scores and published results to look at.
#
# Needs: 8 GB of memory (e.g. m7i-flex.large), 30 GB of disk, inbound TCP 80 (the app) and 8333
# (signed links to admit cards, photos and sheet images). Progress: /var/log/parikshahub-setup.log
# and /var/log/parikshahub-runner.log.
#
# Behind a CDN (e.g. CloudFront for HTTPS), set PUBLIC_URL=https://<cdn domain> before running it:
# links are then made for that address, and the CDN sends /admit-cards/*, /photos/* and /sheets/*
# to port 8333 and everything else to port 80. Without it, the machine's own address is used.
set -euxo pipefail
exec > >(tee -a /var/log/parikshahub-setup.log) 2>&1

REPO="${PARIKSHAHUB_REPO:-https://github.com/DushyantDewangan7/candidate-portal.git}"
DIR=/opt/parikshahub

# Swap gives the build and the 10,000-candidate seed headroom on an 8 GB machine.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

apt-get update -y
apt-get install -y docker.io docker-compose-v2 git openssl
systemctl enable --now docker

[ -d "$DIR/.git" ] || git clone "$REPO" "$DIR"
cd "$DIR"

# This machine's public address (IMDSv2), for links in admit cards, QR codes and file downloads.
TOKEN=$(curl -sfX PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')
HOST=$(curl -sf -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-hostname || true)
[ -n "$HOST" ] || HOST=$(curl -sf -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)

PUBLIC_URL="${PUBLIC_URL:-}"
if [ -n "$PUBLIC_URL" ]; then WEB="${PUBLIC_URL%/}"; FILES="${PUBLIC_URL%/}"; else WEB="http://$HOST"; FILES="http://$HOST:8333"; fi

if [ ! -f .env ]; then
  umask 077
  cat > .env <<EOF
WEB_PORT=80
WEB_URL=$WEB
S3_PUBLIC_ENDPOINT=$FILES
S3_ACCESS_KEY=ph$(openssl rand -hex 8)
S3_SECRET_KEY=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -hex 32)
QR_SECRET=$(openssl rand -hex 32)
EOF
fi

# Every service uses one image (parikshahub/app:local): build it once, then the web image, then
# start. Building them in parallel makes newer Docker fail with "image ... already exists".
docker compose build registration
docker compose build web
docker compose up -d

# Wait for the demo data, then play the exam lifecycle once (all 18 scenarios, seed 42).
for _ in $(seq 1 120); do
  docker compose logs seed 2>/dev/null | grep -q "Seed done" && break
  sleep 15
done
nohup docker compose run --rm runner all --seed 42 > /var/log/parikshahub-runner.log 2>&1 &
echo "ParikshaHub is starting at $WEB (the lifecycle run continues in the background)"
