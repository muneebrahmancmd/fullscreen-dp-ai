# Contributing to Fullscreen DP AI

Thanks for your interest! Issues and pull requests are welcome.

## Getting started

```bash
git clone https://github.com/muneebrahmancmd/fullscreen-dp-ai.git
cd fullscreen-dp-ai
pnpm install
pnpm --filter @workspace/api-server run dev
```

Copy `.env.example` names into your local environment — never commit real secret values.

## Guidelines

- Keep changes focused; one fix/feature per PR.
- Test locally: the server should boot and `/api/healthz` should return `{"status":"ok"}`.
- Never commit secrets, `.env` files, WhatsApp session data (`.wwebjs_auth/`), database files, or user uploads.
- Be respectful in issues and reviews.

## Reporting bugs

Use the bug report template and include steps to reproduce, expected vs actual behaviour, and your environment (OS, Node version, host).
