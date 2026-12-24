#!/usr/bin/env bash
# work-manager deployment script (runs as root via: sudo -n /usr/local/bin/deploy-work-manager)
# Source of truth: deploy/scripts/deploy-work-manager.sh in Git.
# Installed by scripts/deploy.ps1 through: sudo -n tee /usr/local/bin/deploy-work-manager
#
# Usage:
#   deploy-work-manager              deploy /home/deploy/work-manager-release.tgz
#   deploy-work-manager rollback     restore the most recent pre-deploy backup
#   deploy-work-manager backup-kb    snapshot /var/lib/work-manager/kb-files to /var/backups/work-manager
#   deploy-work-manager cleanup-legacy  archive (chmod 600) & remove retired /opt/work-manager + old nginx backup, audit storage
#   deploy-work-manager recover-task    surgically inspect or restore a single deleted task from user_state_history
#   deploy-work-manager seed-org     run idempotent company org seed
#   deploy-work-manager migrate-admin-to-liuhao  back up DB and migrate admin data to liuhao work account
#   deploy-work-manager setup-https  install Certbot, issue TLS cert, enable auto-renew & update .env
set -euo pipefail

APP_DIR=/opt/work-manager-clean
RELEASE_TGZ=/home/deploy/work-manager-release.tgz
BACKUP_DIR=/var/backups/work-manager
NGINX_CONF=/etc/nginx/conf.d/work-manager.conf
DOMAIN=jswc.ai-nanjing.cn
PUBLIC_HOST=jswc.ai-nanjing.cn
PM2_APP=work-manager-api
KEEP_BACKUPS=5

log() { printf '[deploy] %s\n' "$*"; }
fail() { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }

http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H "Host: $PUBLIC_HOST" "http://127.0.0.1$1" || true; }
https_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$PUBLIC_HOST:443:127.0.0.1" "https://$PUBLIC_HOST$1" || true; }

wait_for_api() {
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 5 http://127.0.0.1:8787/api/health/ready >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

restart_api() {
  if [ -f "$APP_DIR/deploy/pm2/ecosystem.config.cjs" ]; then
    pm2 startOrRestart "$APP_DIR/deploy/pm2/ecosystem.config.cjs" --only "$PM2_APP" --update-env >/dev/null
  elif pm2 describe "$PM2_APP" >/dev/null 2>&1; then
    pm2 restart "$PM2_APP" --update-env >/dev/null
  else
    fail "PM2 app $PM2_APP not found and ecosystem.config.cjs missing"
  fi
}

secure_permissions() {
  chown -R root:root "$APP_DIR"
  chmod 755 "$APP_DIR"
  find "$APP_DIR" -path "$APP_DIR/node_modules" -prune -o -type d -exec chmod 755 {} +
  find "$APP_DIR" -path "$APP_DIR/node_modules" -prune -o -type f -exec chmod 644 {} +
  if [ -f "$APP_DIR/.env" ]; then chmod 600 "$APP_DIR/.env"; fi
  mkdir -p /var/lib/work-manager/kb-files
  chmod 750 /var/lib/work-manager/kb-files
}

# Remove everything except server-only state (.env) and installed dependencies.
clean_app_dir() {
  find "$APP_DIR" -mindepth 1 -maxdepth 1 ! -name .env ! -name node_modules -exec rm -rf {} +
}

backup_current() {
  local ts="$1"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  # Exclude .env and node_modules so rollbacks never overwrite live secrets/config.
  tar -czf "$BACKUP_DIR/app-$ts.tgz" -C "$APP_DIR" --exclude=./node_modules --exclude=./.env .
  if [ -f "$NGINX_CONF" ]; then cp -p "$NGINX_CONF" "$BACKUP_DIR/nginx-$ts.conf"; fi
  # prune old backups
  ls -1t "$BACKUP_DIR"/app-*.tgz 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while read -r f; do
    rm -f "$f" "$BACKUP_DIR/nginx-$(basename "$f" .tgz | sed 's/^app-//').conf"
  done
  log "backup written: $BACKUP_DIR/app-$ts.tgz"
}

restore_backup() {
  local ts="$1"
  log "restoring backup $ts"
  clean_app_dir
  tar --no-same-owner --no-same-permissions -xzf "$BACKUP_DIR/app-$ts.tgz" -C "$APP_DIR" --exclude=./.env
  if [ -n "$STAGE" ] && [ -d "$STAGE/old_node_modules" ]; then
    rm -rf "$APP_DIR/node_modules"
    mv "$STAGE/old_node_modules" "$APP_DIR/node_modules"
  fi
  secure_permissions
  if [ -f "$BACKUP_DIR/nginx-$ts.conf" ]; then
    cp -p "$BACKUP_DIR/nginx-$ts.conf" "$NGINX_CONF"
    nginx -t && systemctl reload nginx
  fi
  restart_api
  wait_for_api || log "WARNING: api health still failing after restore"
}

install_nginx_conf() {
  local src="$1"
  if [ ! -f "$src" ]; then log "no nginx conf in release; leaving current config"; return 0; fi
  if cmp -s "$src" "$NGINX_CONF"; then log "nginx conf unchanged"; return 0; fi
  install -m 644 -o root -g root "$src" "$NGINX_CONF"
  if ! nginx -t; then return 1; fi
  systemctl reload nginx
  sleep 1
  log "nginx conf installed and reloaded"
}

# The legacy setup served the whole app directory with `python3 -m http.server 8080`.
# Nginx now serves public/ directly, so retire that process once nginx is verified.
retire_legacy_static_server() {
  local ids
  ids=$(pm2 jlist 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      try {
        const list = JSON.parse(s);
        const ids = list.filter(p => {
          const env = p.pm2_env || {};
          const cmd = [env.pm_exec_path, ...(env.args || [])].join(" ");
          return /http\.server/.test(cmd) && /8080/.test(cmd);
        }).map(p => p.pm_id);
        console.log(ids.join(" "));
      } catch { console.log(""); }
    });') || ids=""
  if [ -n "$ids" ]; then
    for id in $ids; do pm2 delete "$id" >/dev/null && log "retired legacy static server (pm2 id $id)"; done
    pm2 save >/dev/null
  fi
}

verify() {
  local ok=0
  wait_for_api || { log "direct api readiness failed"; ok=1; }
  [ "$(http_code /)" = "301" ] || { log "nginx http->https redirect failed"; ok=1; }
  [ "$(https_code /api/health)" = "200" ] || { log "nginx https /api/health failed"; ok=1; }
  [ "$(https_code /api/health/ready)" = "200" ] || { log "nginx https /api/health/ready failed"; ok=1; }
  [ "$(https_code /)" = "200" ] || { log "nginx https / failed"; ok=1; }
  for p in /.env /.git/config /server/db.js /package.json; do
    local c; c=$(https_code "$p")
    case "$c" in 403|404) ;; *) log "sensitive path $p returned $c"; ok=1 ;; esac
  done
  return $ok
}

STAGE=""
cleanup() { if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi; }
trap cleanup EXIT

deploy() {
  [ -f "$RELEASE_TGZ" ] || fail "release package not found: $RELEASE_TGZ"
  local ts stage need_install
  ts=$(date +%Y%m%d-%H%M%S)
  STAGE=$(mktemp -d /opt/.work-manager-stage.XXXXXX)
  stage="$STAGE"

  tar --no-same-owner --no-same-permissions -xzf "$RELEASE_TGZ" -C "$stage"
  for f in server/index.js public/index.html public/app.js package.json package-lock.json; do
    [ -f "$stage/$f" ] || fail "release package is missing $f"
  done
  log "release version: $(cat "$stage/VERSION" 2>/dev/null || echo unknown)"

  need_install=1
  if [ -d "$APP_DIR/node_modules" ] && [ -f "$APP_DIR/package-lock.json" ] && cmp -s "$stage/package-lock.json" "$APP_DIR/package-lock.json"; then
    need_install=0
    log "package-lock unchanged; reusing node_modules"
  else
    log "installing production dependencies in staging"
    (cd "$stage" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund) || fail "npm ci failed; live app untouched"
  fi

  backup_current "$ts"

  clean_app_dir
  cp -a "$stage/server" "$stage/public" "$stage/package.json" "$stage/package-lock.json" "$APP_DIR/"
  if [ -d "$stage/deploy" ]; then cp -a "$stage/deploy" "$APP_DIR/"; fi
  if [ -f "$stage/VERSION" ]; then cp -a "$stage/VERSION" "$APP_DIR/"; fi
  if [ "$need_install" = "1" ]; then
    if [ -d "$APP_DIR/node_modules" ]; then mv "$APP_DIR/node_modules" "$stage/old_node_modules"; fi
    mv "$stage/node_modules" "$APP_DIR/node_modules"
  fi
  secure_permissions

  if ! install_nginx_conf "$stage/deploy/nginx/work-manager.conf"; then
    restore_backup "$ts"; fail "nginx config test failed; previous version restored"
  fi

  restart_api

  if ! verify; then
    restore_backup "$ts"; fail "post-deploy verification failed; previous version restored"
  fi

  retire_legacy_static_server
  rm -f "$RELEASE_TGZ"
  log "deploy ok: $(cat "$APP_DIR/VERSION" 2>/dev/null || echo unknown)"
}

rollback() {
  local latest
  latest=$(ls -1t "$BACKUP_DIR"/app-*.tgz 2>/dev/null | head -n 1) || true
  [ -n "$latest" ] || fail "no backups found in $BACKUP_DIR"
  local ts; ts=$(basename "$latest" .tgz); ts=${ts#app-}
  restore_backup "$ts"
  log "rollback complete: $(cat "$APP_DIR/VERSION" 2>/dev/null || echo unknown)"
}

seed_org() {
  [ -f "$APP_DIR/server/seed-company-org.js" ] || fail "seed script not found: $APP_DIR/server/seed-company-org.js"
  log "running idempotent company org seed"
  (cd "$APP_DIR" && node server/seed-company-org.js)
  log "company org seed complete"
}

migrate_admin_to_liuhao() {
  [ -f "$APP_DIR/server/migrate-admin-to-liuhao.js" ] || fail "migration script not found: $APP_DIR/server/migrate-admin-to-liuhao.js"
  local ts
  ts=$(date +%Y%m%d-%H%M%S)
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"

  if [ "${1:-}" != "--dry-run" ] && [ -f "$APP_DIR/.env" ] && command -v mysqldump >/dev/null 2>&1; then
    local dump_file="$BACKUP_DIR/db-pre-liuhao-$ts.sql.gz"
    log "backing up MySQL database to $dump_file"
    (
      set -a
      # shellcheck disable=SC1091
      . "$APP_DIR/.env"
      set +a
      MYSQL_PWD="${DB_PASSWORD:-}" mysqldump \
        --single-transaction --quick --routines --triggers \
        -h "${DB_HOST:-127.0.0.1}" -P "${DB_PORT:-3306}" -u "${DB_USER:-root}" "${DB_NAME:-work_manager}" \
        | gzip > "$dump_file"
    )
    chmod 600 "$dump_file"
    log "MySQL backup complete: $dump_file ($(stat -c%s "$dump_file" 2>/dev/null || echo 0) bytes)"
  fi

  log "running admin -> liuhao migration ($*)"
  (cd "$APP_DIR" && node server/migrate-admin-to-liuhao.js "$@")
  log "admin -> liuhao migration complete"
}

setup_https() {
  local domain="${1:-$DOMAIN}"
  local webroot=/var/www/certbot
  local certbot_bin=/opt/certbot/bin/certbot
  local pypi_mirror=https://mirrors.aliyun.com/pypi/simple/

  mkdir -p "$webroot"
  chmod 755 "$webroot"

  if [ ! -x "$certbot_bin" ]; then
    log "installing Certbot in /opt/certbot"
    python3 -m venv /opt/certbot
    /opt/certbot/bin/pip install --quiet --upgrade pip -i "$pypi_mirror"
    /opt/certbot/bin/pip install --quiet certbot -i "$pypi_mirror"
  else
    log "Certbot already installed at $certbot_bin"
  fi
  ln -sf "$certbot_bin" /usr/local/bin/certbot

  if [ -f "/etc/letsencrypt/live/$domain/fullchain.pem" ] && [ -f "/etc/letsencrypt/live/$domain/privkey.pem" ]; then
    log "certificate already exists for $domain"
  else
    log "issuing Let's Encrypt certificate for $domain via webroot $webroot"
    /usr/local/bin/certbot certonly --webroot -w "$webroot" \
      -d "$domain" \
      --non-interactive --agree-tos --register-unsafely-without-email \
      --deploy-hook "systemctl reload nginx"
  fi

  [ -f "/etc/letsencrypt/live/$domain/fullchain.pem" ] || fail "missing fullchain.pem for $domain"
  [ -f "/etc/letsencrypt/live/$domain/privkey.pem" ] || fail "missing privkey.pem for $domain"
  log "cert expiry: $(openssl x509 -in "/etc/letsencrypt/live/$domain/fullchain.pem" -noout -enddate)"

  cat >/etc/systemd/system/certbot-renew.service <<'EOF'
[Unit]
Description=Renew Let's Encrypt certificates

[Service]
Type=oneshot
ExecStart=/usr/local/bin/certbot renew --quiet --deploy-hook "systemctl reload nginx"
EOF

  cat >/etc/systemd/system/certbot-renew.timer <<'EOF'
[Unit]
Description=Run Certbot renewal twice daily

[Timer]
OnCalendar=*-*-* 03,15:00:00
RandomizedDelaySec=1800
Persistent=true

[Install]
WantedBy=timers.target
EOF

  systemctl daemon-reload
  systemctl enable --now certbot-renew.timer
  if [ "${2:-}" != "--skip-dry-run" ]; then
    log "validating automatic renewal (dry-run)"
    /usr/local/bin/certbot renew --dry-run
  fi

  if [ -f "$APP_DIR/.env" ]; then
    log "updating COOKIE_SECURE, PUBLIC_APP_URL, and CORS_ORIGIN in $APP_DIR/.env"
    python3 - "$APP_DIR/.env" "https://$domain" <<'PY'
import sys
from pathlib import Path

env_path = Path(sys.argv[1])
public_url = sys.argv[2]
lines = env_path.read_text(encoding="utf-8").splitlines()
updates = {
    "CORS_ORIGIN": "",
    "COOKIE_SECURE": "true",
    "PUBLIC_APP_URL": public_url,
}
seen = set()
out = []
for line in lines:
    stripped = line.lstrip()
    key = line.split("=", 1)[0].strip() if "=" in line and not stripped.startswith("#") else None
    if key in updates:
        out.append(f"{key}={updates[key]}")
        seen.add(key)
    else:
        out.append(line)
for k, v in updates.items():
    if k not in seen:
        out.append(f"{k}={v}")
env_path.write_text("\n".join(out) + "\n", encoding="utf-8")
PY
    chmod 600 "$APP_DIR/.env"
    grep -E '^(COOKIE_SECURE|PUBLIC_APP_URL|CORS_ORIGIN)=' "$APP_DIR/.env" || true
    restart_api
    wait_for_api || fail "api failed to become ready after setup-https env update"
  else
    log "WARNING: $APP_DIR/.env not found"
  fi

  log "setup-https complete for $domain"
}

backup_kb() {
  local kb_dir=/var/lib/work-manager/kb-files
  local ts out_file
  ts=$(date +%Y%m%d-%H%M%S)
  mkdir -p "$BACKUP_DIR" "$kb_dir"
  chmod 700 "$BACKUP_DIR"
  out_file="$BACKUP_DIR/kb-files-$ts.tgz"
  tar -czf "$out_file" -C "$kb_dir" --exclude='./.tmp' .
  chmod 600 "$out_file"
  ls -1t "$BACKUP_DIR"/kb-files-*.tgz 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while read -r old; do
    rm -f "$old"
  done
  log "kb files backup written: $out_file ($(stat -c%s "$out_file" 2>/dev/null || echo 0) bytes)"
}

cleanup_legacy() {
  local ts
  ts=$(date +%Y%m%d-%H%M%S)
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"

  # 1. Archive retired /opt/work-manager into a root-only (600) backup before removal
  if [ -d /opt/work-manager ]; then
    local legacy_arc="$BACKUP_DIR/legacy-opt-work-manager-$ts.tgz"
    tar -czf "$legacy_arc" -C /opt work-manager
    chmod 600 "$legacy_arc"
    rm -rf /opt/work-manager
    log "archived and removed /opt/work-manager -> $legacy_arc ($(stat -c%s "$legacy_arc" 2>/dev/null || echo 0) bytes)"
  else
    log "/opt/work-manager already absent"
  fi

  # 2. Move old Nginx backup file out of /etc/nginx/conf.d into root-only backup dir
  local old_nginx_bak=/etc/nginx/conf.d/work-manager.conf.yihe-backup-20260908-1955
  if [ -f "$old_nginx_bak" ]; then
    local bak_dest="$BACKUP_DIR/legacy-nginx-work-manager-yihe-backup-20260908-1955.conf"
    mv "$old_nginx_bak" "$bak_dest"
    chmod 600 "$bak_dest"
    nginx -t
    log "moved old nginx backup -> $bak_dest"
  else
    log "old nginx backup already absent"
  fi

  # 3. Prune orphaned KB upload temp files older than 24 hours (never touches active uploads)
  if [ -d /var/lib/work-manager/kb-files/.tmp ]; then
    local pruned
    pruned=$(find /var/lib/work-manager/kb-files/.tmp -mindepth 1 -type f -mmin +1440 -print -delete | wc -l)
    log "pruned $pruned stale kb upload temp file(s)"
  fi

  # 4. Clean leftover uploaded release package if present
  if [ -f "$RELEASE_TGZ" ]; then
    rm -f "$RELEASE_TGZ"
    log "removed leftover $RELEASE_TGZ"
  fi

  # 5. Read-only storage summary for root-protected operational dirs
  log "--- storage summary ---"
  du -sh "$BACKUP_DIR" /var/lib/work-manager/kb-files 2>/dev/null || true
  ls -lh "$BACKUP_DIR" 2>/dev/null || true
  ls -lh /root/.pm2/logs/work-manager-api* 2>/dev/null || true

  # 6. Verify live service remains completely healthy
  verify || fail "post-cleanup verification failed"
  log "cleanup-legacy complete"
}

recover_task() {
  [ -f "$APP_DIR/server/recover-deleted-task.js" ] || fail "recovery script not found: $APP_DIR/server/recover-deleted-task.js"
  (cd "$APP_DIR" && node server/recover-deleted-task.js "$@")
}

case "${1:-deploy}" in
  deploy) deploy ;;
  rollback) rollback ;;
  backup-kb) backup_kb ;;
  cleanup-legacy) cleanup_legacy ;;
  recover-task) shift; recover_task "$@" ;;
  seed-org) seed_org ;;
  migrate-admin-to-liuhao) shift; migrate_admin_to_liuhao "$@" ;;
  setup-https) setup_https "${2:-$DOMAIN}" "${3:-}" ;;
  *) fail "unknown command: $1 (expected: deploy | rollback | backup-kb | cleanup-legacy | recover-task | seed-org | migrate-admin-to-liuhao | setup-https)" ;;
esac
