<div align="center">

# 🛡️ TEPEGÖZ

**A zero-dependency Node.js personal assistant with a hardened security core.**

Kişisel bilgisayar asistanı: sohbet, not, alarm, görev, pomodoro ve kendine yeni buton ekleyebilen bir "dijital ikiz".

[![Live security showcase](https://img.shields.io/badge/Live-Security%20Showcase-22c55e?style=for-the-badge)](https://tepegoz-demo.onrender.com)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%E2%89%A5%2022-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-0ea5e9?style=flat-square)](package.json)
[![CI](https://github.com/deswear/Tepegoz/actions/workflows/ci.yml/badge.svg)](https://github.com/deswear/Tepegoz/actions/workflows/ci.yml)

</div>

**Live security showcase:** [https://tepegoz-demo.onrender.com](https://tepegoz-demo.onrender.com)

Try the protections below on the live server: secret vault, PIN + per-IP rate limit, sha256 CSP, source tagging (prompt injection), key-leak shield and tamper-evident audit log. Nothing you type is stored.

## 🔒 Security

- **Secrets encrypted on disk:** API keys are sealed with Windows DPAPI. Without DPAPI (e.g. a Linux server) secrets are never written to disk in plaintext; they stay in memory only.
- **Constant-time token check:** HMAC tokens are compared with `timingSafeEqual`.
- **Per-IP rate limit:** failed PIN/token attempts are stopped with 429. Behind a proxy, only the `X-Forwarded-For` entry added by your own proxy is trusted (`ARGUS_TRUST_PROXY=<hop count>`).
- **sha256 CSP:** each page's Content-Security-Policy header is generated at runtime from the sha256 hashes of the scripts in the served HTML; no `unsafe-inline`.
- **Source tagging (taint tracking):** when text from the web, email or clipboard enters the chat, the chat is tagged for 15 minutes; during that time every tool with side effects (opening a site, deleting a file, writing to memory) waits for human approval. The decision is based on where the text came from, not what it says, so attacks that evade known patterns are stopped too. Known attack patterns also raise a warning.
- **Key-leak shield:** the app's own keys and known key formats (Google, OpenAI, Groq, xAI, GitHub, AWS, Slack, JWT, private keys) are stripped from every text sent to the AI provider (message, chat history, system instruction).
- **Tamper-evident audit log:** every tool decision of the assistant (ran / waited for approval / blocked) is written to `audit-log.json` linked to the previous one with sha256; if a single line changes, the chain breaks (`GET /api/audit` verifies it). Arguments are stored only as hashes.
- **Demo mode:** with `ARGUS_DEMO_MODE=1` only the security showcase is served; every other request returns 403.

## 🚀 Quick start

```bash
node server.js              # http://localhost:4545
NODE_ENV=test npm test      # unit tests
npm run check               # syntax check of all .js files
```

Requires Node.js 22 or newer.

## 🧰 Tech stack

Node.js (built-ins only) · Windows DPAPI · HMAC / sha256 · Content-Security-Policy · Render

## 📄 License

No license file is present in this repository.

---

## English summary

TEPEGÖZ is a zero-dependency Node.js personal assistant (chat, notes, alarms, tasks, a self-extending "digital twin"). Security highlights: DPAPI-sealed secrets that never fall back to plaintext on disk, constant-time token checks, per-IP rate limiting that trusts only your own proxy's `X-Forwarded-For` entry, a runtime sha256 CSP without `unsafe-inline`, source-based taint tracking that gates every side-effect tool after external text enters the chat, a secret shield that strips API keys from everything sent to the AI provider, a hash-chained tamper-evident audit log, and a public demo mode that serves only a live security showcase.
