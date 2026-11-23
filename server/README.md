# MoneyTracker server

The server serves the frontend (only the whitelisted files) and `/api/*` from one origin, so no API URL is needed.
See the root `README.md` for setup, environment variables and the API list.

```bash
npm install   # from the repository root
npm start     # http://localhost:3000
```

The SQLite DB and rotating backups live in `server/data/` (or next to `DB_PATH`). That folder is git-ignored and is never served over HTTP.
