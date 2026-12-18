# Alibaba Cloud ECS Deployment Guide

## Current production architecture

- **Reverse proxy & static frontend**: Nginx on ECS (`80/tcp`) serves `/opt/work-manager-clean/public` directly (`index.html`, `app.js`, `styles.css`, `assets/`) and reverse-proxies `/api/` to `127.0.0.1:8787`.
- **API service**: Node.js (`server/index.js`) managed by PM2 (`work-manager-api`), bound to `127.0.0.1:8787`.
- **Database**: Alibaba Cloud RDS for MySQL over VPC private network.
- **Source of truth**: Local Git repository. Releases are packaged from a committed `HEAD` and uploaded to ECS (do not rely on `git pull` on ECS).

## Local development

1. Install dependencies: `npm ci`
2. Copy `.env.example` to `.env` and fill in local MySQL values (including `ADMIN_PASSWORD` for first boot).
3. Start the API: `npm run dev:server`
4. In a second terminal, build and serve the frontend (proxies `/api` to `127.0.0.1:8787`):
   ```bash
   npm run build
   npm run start:web
   ```
5. Run quality gates before committing:
   ```bash
   npm run check
   ```

## Production release & deployment

1. Make changes locally, run `npm run check`, and commit all changes (including updated `app.js` and `index.html`).
2. Push to `origin/main` when GitHub is reachable (backup/history).
3. Deploy with one command:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1
   ```
   This packages committed `HEAD` (`scripts/release.ps1`), uploads the tarball and `deploy/scripts/deploy-work-manager.sh`, installs production dependencies in a staging directory, backs up the previous release, updates `/opt/work-manager-clean` and Nginx config, restarts `work-manager-api`, verifies `/api/health/ready` and blocked sensitive paths, and rolls back automatically on failure.
4. Roll back to the previous release if needed:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1 -Rollback
   ```

## Notes

- Server-only `.env` lives at `/opt/work-manager-clean/.env` (mode `600`, outside `public/`). Never commit `.env`.
- Multi-user authentication uses `httpOnly` session cookies and MySQL-backed workspace sync with revision-based optimistic concurrency and `user_state_history`.
- Once a domain name is attached, enable HTTPS following `docs/ecs-nginx-https.md` and `deploy/nginx/work-manager.https.conf.example`, then set `COOKIE_SECURE=true` in `.env`.
