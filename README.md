# R GAME FEST

Cyprus Kids Gaming & Game Creation Festival — registration and team-finder site.

Runs on Cloudflare: one Worker serves the site (`public/`) and the API (`src/worker.js`),
with a D1 database for players, teams and site content, and Workers KV for images.

## Layout

| Path | What |
| --- | --- |
| `public/index.html` | The whole site (EN / RU / ΕΛ) |
| `src/worker.js` | API, image hosting, registration notifications |
| `schema.sql` | Database tables |
| `wrangler.jsonc` | Cloudflare configuration |

## Local development

Needs Node.js 20 or newer.

```bash
npm install
echo 'ADMIN_PASSWORD=local-test-password' > .dev.vars
npm run db:local
npm run dev
```

Open http://localhost:8787. The admin panel is at `/#admin` (or tap the logo 5 times).

## First deploy

```bash
npx wrangler login
npx wrangler d1 create r-game-fest      # put the printed database_id into wrangler.jsonc
npx wrangler kv namespace create r-game-fest-images  # put the id into wrangler.jsonc
npm run db:remote
npx wrangler secret put ADMIN_PASSWORD
npm run deploy
```

### Registration notifications (optional)

Telegram — create a bot with @BotFather, add it to the admins' group and send
`/start@<bot username>` there. Set the bot token as the secret `TG_BOT_TOKEN`
(Cloudflare dashboard → Workers → r-game-fest → Settings → Variables and secrets, or
`npx wrangler secret put TG_BOT_TOKEN`). Then in the admin panel press
**Telegram: find chat** and pick the group; the bot posts a check message there and
every new registration from then on. The chosen chat is stored in D1 (content key
`_tg_chat`, never sent to visitors). A `TG_CHAT_ID` secret, if set, overrides it.

Email — once the domain is on Cloudflare with Email Routing enabled and the admin address
verified, uncomment `send_email` and `vars` in `wrangler.jsonc` and deploy again.

## Privacy

Parent email and phone are visible only in the admin panel (they are never sent to
the public pages). Registration requires a parent consent tick. Admins can delete a
player, which removes their data and photo.
