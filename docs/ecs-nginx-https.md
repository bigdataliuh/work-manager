# ECS Nginx + Domain + HTTPS Guide

This guide covers attaching a domain name and HTTPS certificate on top of the current ECS layout:

- Deployment directory: `/opt/work-manager-clean`
- Public static root: `/opt/work-manager-clean/public` (only `index.html`, `app.js`, `styles.css`, `assets/`)
- API service: `127.0.0.1:8787` (PM2 app `work-manager-api`)
- Active HTTP Nginx vhost (managed by Git): `deploy/nginx/work-manager.conf`
- HTTPS template: `deploy/nginx/work-manager.https.conf.example`

## 1. DNS

Point your domain to the ECS public IP (`A @` and optionally `A www`) and wait for DNS propagation.

## 2. Firewall / Security Group

Ensure inbound rules on the ECS security group allow only:

- `80/tcp` (ACME challenge + HTTP→HTTPS redirect)
- `443/tcp` (HTTPS)
- `22/tcp` restricted to trusted source IPs

Do **not** expose `8787/tcp`, `8080/tcp`, or `3306/tcp` publicly.

## 3. Production `.env`

Keep `/opt/work-manager-clean/.env` (`chmod 600`, outside `public/`):

```env
HOST=127.0.0.1
PORT=8787
CORS_ORIGIN=
COOKIE_SECURE=true
SESSION_TTL_DAYS=14
DB_HOST=your-rds-instance.mysql.rds.aliyuncs.com
DB_PORT=3306
DB_USER=work_manager_app
DB_PASSWORD=replace_with_real_password
DB_NAME=work_manager
DB_CONNECTION_LIMIT=10
```

Because the frontend and `/api` share the same origin behind Nginx, leave `CORS_ORIGIN` empty.

## 4. PM2 Configuration

Reference config is stored in `deploy/pm2/ecosystem.config.cjs` (`cwd: "/opt/work-manager-clean"`, backoff restarts, `kill_timeout: 5000`).

## 5. Issue TLS Certificate & Switch Nginx to HTTPS

1. Install Certbot (`dnf install -y certbot python3-certbot-nginx` on Alibaba Cloud Linux).
2. Issue the certificate:
   ```bash
   sudo certbot certonly --webroot -w /var/www/certbot -d your-domain.com
   ```
3. Update `deploy/nginx/work-manager.conf` in Git based on `deploy/nginx/work-manager.https.conf.example` (preserving `root /opt/work-manager-clean/public`, gzip, security headers, HSTS, rate limits, and `yihe-lingjing.locations.conf` if still co-hosted).
4. Set `COOKIE_SECURE=true` in `/opt/work-manager-clean/.env`, then deploy via `scripts/deploy.ps1`.
5. Validate automatic renewal:
   ```bash
   sudo certbot renew --dry-run
   ```

## 6. Verification

Verify publicly:

- `https://your-domain.com/` → `200`
- `https://your-domain.com/api/health/ready` → `200` (`{"ok":true,"db":"ok",...}`)
- `https://your-domain.com/.env` and `/.git/config` → `404`
- `Set-Cookie` on login includes `HttpOnly; SameSite=Lax; Secure`
