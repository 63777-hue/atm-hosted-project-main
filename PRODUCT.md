# ATM Terminal — Product Context

## Purpose
A zero-dependency, self-service ATM-style web ledger terminal for recording deposits, withdrawals (multiples of GHS 20 up to GHS 1,000 with a GHS 2 fee), and bill payments, reviewing transaction history, printing/downloading receipts, and exporting/restoring validated JSON backups.

## Users & Mode
- **Surface Mode:** Operate — visitors complete financial ledger tasks quickly and accurately with clear confirmation steps and zero ambiguity.
- **Usage Modes:**
  - **Hosted mode (Vercel + Upstash Redis or local Node server):** Shared demonstration ledger behind a 6–12 digit PIN gate with signed `jti` session cookies and atomic persistence.
  - **Static preview mode:** In-browser session-only ledger with a temporary demo PIN.

## Non-Negotiable Constraints
- Zero external npm dependencies; single-file build via `scripts/build.cjs` with strict SHA-256 CSP hashes in `vercel.json` (no external font CDNs or inline event handlers).
- Full EN / FR bilingual parity (`src/client/i18n.js`).
- Accessible across keyboard, side FDK buttons, numeric keypad, screen readers, High Contrast mode, Large Text mode, and Web Speech synthesis.
- Print-ready 80mm thermal receipt stylesheet (`@media print`).
- Interactive hardware slots (Card, Receipt, Cash) are clear simulations; no real banking or cash dispensing.
