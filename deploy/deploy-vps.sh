#!/usr/bin/env bash
# Builds the web app and ships it to the VPS (/opt/quantum-elysium). Atomic swap of the html folder.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
D="$(cygpath -u "$USERPROFILE/.quantum-elysium" 2>/dev/null || echo "$HOME/.quantum-elysium")"
# The server comes from VPS_HOST or from $D/vps_host (outside the repo), e.g. root@203.0.113.7.
HOST="${VPS_HOST:-$(cat "$D/vps_host" 2>/dev/null || true)}"
[ -n "$HOST" ] || { echo "Set VPS_HOST or write user@host to $D/vps_host" >&2; exit 1; }
export SSH_ASKPASS="$D/askpass.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
SSH=(ssh -i "$D/vps_ed25519" -o IdentitiesOnly=yes)
[ "${SKIP_BUILD:-}" = 1 ] || (cd "$ROOT/web" && npm run build)
# Relayer + keeper: one self-contained bundle (the private key lives only in /opt/quantum-elysium/relayer.env, mode 600).
(cd "$ROOT/relayer" && npx --prefix ../sdk --no-install esbuild src/server.ts --bundle --platform=node --format=esm --target=node22   --minify-syntax --legal-comments=none --outfile=dist/relayer.mjs --log-level=warning   --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);")
# Data indexer: same bundling (no secrets; it only reads public RPC/API data and writes www/data).
(cd "$ROOT/indexer" && npx --prefix ../sdk --no-install esbuild src/main.ts --bundle --platform=node --format=esm --target=node22   --minify-syntax --legal-comments=none --outfile=dist/indexer.mjs --log-level=warning   --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);")
TAR="$(mktemp -u).tgz"
tar -czf "$TAR" -C "$ROOT/web/dist" .
"${SSH[@]}" "$HOST" "mkdir -p /opt/quantum-elysium/relayer/deployments /opt/quantum-elysium/indexer/state /opt/quantum-elysium/www/data"
scp -i "$D/vps_ed25519" -o IdentitiesOnly=yes -q "$ROOT/relayer/dist/relayer.mjs" "$HOST:/opt/quantum-elysium/relayer/"
scp -i "$D/vps_ed25519" -o IdentitiesOnly=yes -q "$ROOT/indexer/dist/indexer.mjs" "$HOST:/opt/quantum-elysium/indexer/"
for f in 99901.json 99901-token.json 99901-lifeboat.json; do
  [ -f "$ROOT/contracts/deployments/$f" ] && scp -i "$D/vps_ed25519" -o IdentitiesOnly=yes -q "$ROOT/contracts/deployments/$f" "$HOST:/opt/quantum-elysium/relayer/deployments/"
done
scp -i "$D/vps_ed25519" -o IdentitiesOnly=yes -q "$TAR" "$ROOT/deploy/vps/docker-compose.yml" "$ROOT/deploy/vps/nginx.conf" "$HOST:/opt/quantum-elysium/"
[ -f "$ROOT/deploy/vps/.env" ] && scp -i "$D/vps_ed25519" -o IdentitiesOnly=yes -q "$ROOT/deploy/vps/.env" "$HOST:/opt/quantum-elysium/.env"
"${SSH[@]}" "$HOST" "set -e; cd /opt/quantum-elysium; mkdir -p www; rm -rf www/html.new; mkdir www/html.new;
  tar -xzf $(basename "$TAR") -C www/html.new; rm $(basename "$TAR"); chmod -R a+rX www relayer indexer;
  chown -R 1000:1000 www/data indexer/state;
  rm -rf www/html.old; if [ -d www/html ]; then mv www/html www/html.old; fi; mv www/html.new www/html; rm -rf html html.old;
  docker compose up -d --remove-orphans; docker restart quantum-relayer quantum-indexer >/dev/null;
  docker exec quantum-web nginx -t 2>&1 | tail -1; docker exec quantum-web nginx -s reload"
rm -f "$TAR"
echo "deployed"
