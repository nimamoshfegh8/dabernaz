# Dabernaz 2.0

Legacy local/demo prototype only (not the authoritative online or financial backend). It demonstrates server-backed demo accounts, automatic 150-second uncapped Daberna rooms, auto-cancellation if fewer than two distinct players register, and skill-based mini-games. It has no paid entries or real-money refunds.

## Run

Requires Node.js 18+. No external dependencies.

\`\`\`bash
npm start
\`\`\`

Open \`http://localhost:8080\`. User data is stored privately in \`.private/store.json\`. Do not expose or delete this directory.

Do not use this prototype as the public financial backend. The main project uses Cloudflare Pages Functions, D1 and a Room Coordinator Durable Object; see the root \`README.md\` and \`README-CLOUDFLARE-FA.md\`. Payment, deposits, withdrawals and cash prizes are not enabled here.
