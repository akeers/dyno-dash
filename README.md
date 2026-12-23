# The relay

Passes messages between the players of a race. The game connects browsers directly first, and only uses this when that fails: some phone, school and work networks block it. Everyone can reach the relay, because it works like a normal website.

It runs on the free plan of Cloudflare Workers. When a day's free use is up, only direct connections work until the next day, and nothing is charged.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/StellaK521/climbing-game/tree/main/relay)

After that, put its address in `partyRelay` in `settings.js`, starting with `wss://` instead of `https://`.

To try it on your own computer: `npm install`, `npm run dev`, and `partyRelay: "ws://localhost:8787"`.
