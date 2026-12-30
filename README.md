# ATM Terminal

An ATM-style web application with side buttons, a keypad, card and cash prompts, receipt printing, account records, and backups.

## Deploy to Vercel

The Vercel deployment builds `dist/index.html` and exposes the `api/` directory as serverless functions. Ledger data is stored in Upstash Redis; serverless local files are not used for persistence.

1. Create a Vercel project from the GitHub repository. Keep the project root at this repository's root and use the Other framework preset (also set in `vercel.json`).
2. Add the Upstash Redis integration to the Vercel project. Confirm it provides `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to Production, Preview, and Development as needed.
3. In Vercel Project Settings > Environment Variables, set `ATM_PIN` to a private 6–12 digit PIN and `ATM_SESSION_SECRET` to a randomly generated secret with at least 32 bytes. Never put either value in source code, `vercel.json`, or a committed environment file.
4. Deploy. Vercel uses `npm run build`, serves the `dist` output with `index.html` as the home page, and discovers `api/auth.js`, `api/ledger.js`, and `api/health.js` automatically.
5. Verify `/api/health` returns `{"status":"ok","authConfigured":true,"storageConfigured":true,"storageReachable":true}` and test card insertion, PIN rejection and acceptance, account creation/rename/delete, balance, deposit, withdrawal, receipt, and transaction history. Confirm a refresh preserves the session and ledger.

The ledger and PIN gate are shared by everyone with the project URL. This is a demonstration ledger, not real banking, identity verification, or a production ATM. Do not enter real PINs, account credentials, or sensitive financial data. The shared PIN is a basic access gate, not separate customer accounts.

By default, hosted ledger snapshots cap at `900 KB` (`MAX_LEDGER_BYTES=921600`) for safe compatibility with Upstash Redis Free Tier (`1 MB` max record size).

## Static preview

Run `npm run build:static` and publish `dist/` to a static host, or serve the project files together. Static mode stores data only in the current page session and requires creating a temporary 6–12 digit demo PIN during account setup. Refreshing clears both. Static mode does not call the serverless API or persist records.

## Features

- Create, rename, switch, and delete ledger accounts.
- Record deposits, withdrawals and bills already paid elsewhere.
- Review amounts, fees and resulting balances before recording.
- View transaction history, print receipts and download receipt text.
- Export and restore validated JSON backups (including corrupt-ledger recovery and raw export).
- Use display-side buttons, the numeric keypad (with Backspace), keyboard, speech synthesis, and local per-browser display options (English/Français, Large text, High contrast).

Withdrawals use multiples of GHS 20 up to GHS 1,000 with a GHS 2 fee. Amounts are stored as integer pesewas.

## Scope

The card, cash and receipt slots are interactive illustrations. Hosted PIN verification is a shared demonstration gate; it does not authenticate cards or customers. The application records entries and can open the browser print dialog. It does not connect to a bank, accept cash, dispense cash, or send payments.

If you have records from an earlier version, export a JSON backup there and use Restore backup in this version. Restore saves a pre-restore snapshot backup on the server and replaces the current ledger after confirmation.

## Development

No external npm packages are required. Use Node.js 22 or newer and npm.

```sh
cp .env.example .env
npm test
npm run build
npm run dev
```

`npm run build` produces `dist/index.html` in server mode for Vercel and syncs SHA-256 `Content-Security-Policy` script hashes in `vercel.json`. `npm run build:static` creates a self-contained static preview. The local Node server (`npm start` / `npm run dev`) uses the source files directly and requires `DATA_FILE`, `ATM_PIN`, and `ATM_SESSION_SECRET` environment variables. Never commit `.env` or secret values.

| Path | Purpose |
| --- | --- |
| `src/client/index.html` | Terminal page shell |
| `src/client/styles.css` | Kiosk appearance, accessibility targets, and print layout |
| `src/client/runtime.js` | Static-mode setting, supplied dynamically by the server when hosted |
| `src/client/i18n.js` | English and French localization dictionaries and error code messages |
| `src/client/app.js` | Interface state machine, keypad, speech, and persistence adapter |
| `src/domain/ledger.js` | Isomorphic ledger rules, error codes, account lifecycle, and validation |
| `src/server/auth.cjs` | PIN verification, signed `jti` session cookies, and revocation |
| `src/server/redis.cjs` | Upstash Redis atomic Lua persistence, backups, and login throttling |
| `src/server/backend.cjs` | Unified HTTP API controller shared by Vercel functions and local server |
| `src/server/server.cjs` | Optional local HTTP host with atomic file persistence |
| `api/` | Vercel serverless authentication, ledger, and health endpoints |
| `scripts/build.cjs` | Zero-dependency single-file bundler & `vercel.json` CSP hash generator |
| `tests/` | Unit (`unit/`), integration (`integration/`), and UI (`ui/`) test suites |
| `.env.example` | Safe environment variable template |
| `docs/HUMAN_FACTORS.md` | Design rationale and evaluation notes |
