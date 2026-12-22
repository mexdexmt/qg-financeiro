# QG Financeiro — Self-Hosting, Hardening & Encrypted Backup Runbook

This runbook covers safely deploying **QG Financeiro** on a private Linux host (Ubuntu Server + Docker + Nginx reverse proxy) and maintaining verified, encrypted backups of your individual and family financial ledger.

---

## 1. Pre-Deployment Security Checklist

Before starting QG Financeiro with `NODE_ENV=production`:

1. **Generate strong unique secrets** (never reuse `.env.example` values):
   ```bash
   # 64-hex-char (32-byte) secrets for JWT and database roles
   openssl rand -hex 32
   ```
2. **Enforce strict production env vars in `.env` (`chmod 600 .env`):**
   - `NODE_ENV=production`
   - `ALLOW_PUBLIC_REGISTRATION=false` *(allows only the very first bootstrap owner registration when `users` is empty, then locks signup automatically)*
   - `HOST=127.0.0.1` *(keep Express behind Nginx TLS; never expose Express or PostgreSQL directly on `0.0.0.0`)*
   - `DATABASE_URL` → least-privilege **`qg_app`** role (`NOSUPERUSER`, `SELECT/INSERT` only on append-only ledger/payment/split tables)
   - `DATABASE_MIGRATION_URL` → **`qg_migrator`** role (used *only* when running `npm run db:migrate`, never by the web server)
   - `CORS_ORIGIN=https://finance.your-private-domain.example` *(exact origin only; wildcard `*` is rejected at boot)*
   - `TRUST_PROXY_HOPS=1` *(exact hop count for your Nginx reverse proxy so rate limiters see real client IPs without trusting spoofed `X-Forwarded-For` headers)*
3. **Firewall (`ufw`) & SSH Hardening:**
   - Allow only `22/tcp` (SSH keys only, `PasswordAuthentication no`), `80/tcp`, and `443/tcp` (or restrict even further to a private WireGuard/Tailscale VPN!).
   - Never expose PostgreSQL port `5432` outside `127.0.0.1`.

---

## 2. Applying Migrations & Booting Production

```bash
# 1. Start PostgreSQL 16 (loopback-bound, non-privileged container options)
docker compose up -d postgres

# 2. Apply pending migrations cleanly using the migrator role
npm run db:migrate

# 3. Build production backend (excludes demo-server & in-memory repos; 0 source maps)
npm run build

# 4. Build production frontend (tree-shakes all dev-only demo UI/credentials)
npm --prefix frontend run build
```

Serve `frontend/dist/` via Nginx with HTTPS (Let's Encrypt or private CA) and proxy `/api/` and `/health` to `http://127.0.0.1:3000`.

---

## 3. Encrypted PostgreSQL Backups (`pg_dump` + `age`)

Your financial ledger is sensitive personal/family data — **never store unencrypted `.sql` or `.dump` files in cloud storage or Git repositories.**

### One-Time Key Setup (`age`)
```bash
sudo apt-get install -y age
age-keygen -o ~/.config/age/qg-financeiro-backup.key
chmod 600 ~/.config/age/qg-financeiro-backup.key
# Copy the printed `age1...` public recipient key into BACKUP_AGE_RECIPIENT
# Store an offline paper/password-manager copy of the private key!
```

### Daily Encrypted Backup Command
```bash
mkdir -p backups && chmod 700 backups
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

# Streams compressed custom-format dump directly into age encryption (no unencrypted dump touches disk)
docker compose exec -T postgres \
  pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -Fc --no-owner \
  | age -r "${BACKUP_AGE_RECIPIENT}" -o "backups/qg-financeiro-${STAMP}.dump.age"

chmod 600 "backups/qg-financeiro-${STAMP}.dump.age"
sha256sum "backups/qg-financeiro-${STAMP}.dump.age" > "backups/qg-financeiro-${STAMP}.dump.age.sha256"
```

### Restore & Drill Verification (Test Monthly!)
```bash
# 1. Verify integrity checksum first
sha256sum -c "backups/qg-financeiro-${STAMP}.dump.age.sha256"

# 2. Decrypt directly into a clean test database to verify recoverability
age -d -i ~/.config/age/qg-financeiro-backup.key "backups/qg-financeiro-${STAMP}.dump.age" \
  | docker compose exec -T postgres_test \
    pg_restore -U qg_test_migrator -d qg_financeiro_test --clean --if-exists --no-owner
```

---

## 4. Incident & Key Rotation Notes
- **Compromised JWT Secret:** Rotate `JWT_SECRET` in `.env` and restart the API — all active tokens invalidate immediately.
- **Compromised User Session:** Increment `users.token_version` (`UPDATE public.users SET token_version = token_version + 1 WHERE id = ...`) — every existing JWT for that user is rejected live on the very next request (`401 UNAUTHORIZED`).
- **Audit Log Hygiene:** Structured JSON logs automatically redact `password`, `passwordHash`, `authorization`, `token`, `cookie`, `jwt`, and `secret` keys so credentials and bearer tokens never appear in server logs.
