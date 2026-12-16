// R GAME FEST — Cloudflare Worker: API + images. Static site files come from ./public.
//
// Bindings (wrangler.jsonc): DB (D1), IMAGES (KV), ASSETS (static files),
// optional EMAIL (send_email).
// Secrets: ADMIN_PASSWORD (required), TG_BOT_TOKEN (optional; the admin picks the chat in the
// admin panel, or TG_CHAT_ID overrides it),
// vars: NOTIFY_EMAIL_FROM + NOTIFY_EMAIL_TO (optional, need EMAIL binding).

const AGES = ["6–8", "9–13"];
const CONTENT_KEYS = ["banner", "bt", "logo", "tg", "ig", "wa", "start", "an", "abn", "intro", "events", "rules"];
const MAX_TEAM = 4;
const MAX_TEAM_INVITES = 12; // pending invitations one team may have at once
const MAX_IMAGE = 3 * 1024 * 1024;
const MAX_CONTENT = 200 * 1024;
const TG_CHAT_KEY = "_tg_chat"; // content rows starting with "_" are private settings

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/")) return await api(req, env, ctx, url);
      if (url.pathname.startsWith("/img/") && req.method === "GET") return await image(env, url);
      if (url.pathname.startsWith("/q/") && req.method === "GET") return await qrLink(env, url);
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "server_error" }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, msg) => { throw new HttpError(status, msg); };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function body(req) {
  const len = +req.headers.get("content-length") || 0;
  if (len > MAX_IMAGE * 1.4) fail(413, "too_large");
  try { return await req.json(); } catch { fail(400, "bad_json"); }
}

const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

// ---------- auth ----------

async function sha(s) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
async function isAdmin(req, env) {
  // The page sends the password URI-encoded, so any characters (Cyrillic, spaces) survive the header.
  let key = req.headers.get("x-admin-key") || "";
  try { key = decodeURIComponent(key); } catch {}
  key = key.normalize("NFC").trim();
  const secret = String(env.ADMIN_PASSWORD || "").normalize("NFC").trim();
  if (!secret || !key) return false;
  const [a, b] = await Promise.all([sha(key), sha(secret)]);
  return crypto.subtle.timingSafeEqual(a, b);
}
async function requireAdmin(req, env) {
  if (!(await isAdmin(req, env))) fail(401, "admin_only");
}
async function playerByToken(env, token) {
  if (!token) return null;
  return env.DB.prepare("SELECT * FROM players WHERE token = ?").bind(token).first();
}
async function requirePlayer(req, env) {
  const p = await playerByToken(env, req.headers.get("x-player-token"));
  if (!p) fail(401, "not_registered");
  return p;
}

// ---------- state ----------

async function state(env, admin) {
  const [pl, tm, ct] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM players ORDER BY id"),
    env.DB.prepare("SELECT * FROM teams ORDER BY id"),
    env.DB.prepare("SELECT key, value FROM content"),
  ]);
  const players = pl.results;
  const teams = tm.results.map((t) => {
    const members = players
      .filter((p) => p.team_id === t.id)
      .sort((a, b) => (b.id === t.cap) - (a.id === t.cap) || String(a.joined_at).localeCompare(String(b.joined_at)) || a.id - b.id)
      .map((p) => p.id);
    return { id: t.id, name: t.name, cap: t.cap, code: t.code, m: members };
  });
  const content = {};
  for (const r of ct.results) {
    if (r.key.startsWith("_")) continue;
    try { content[r.key] = JSON.parse(r.value); } catch {}
  }
  return {
    players: players.map((p) => {
      const o = { id: p.id, nick: p.nick, rb: p.rb, age: p.age, photo: p.photo, team: p.team_id };
      if (admin) Object.assign(o, { email: p.email, phone: p.phone, confirmed: !!p.confirmed, created: p.created_at });
      return o;
    }),
    teams,
    content,
  };
}

// ---------- team helpers ----------

function newCode() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = crypto.getRandomValues(new Uint8Array(6));
  return "RGF" + Array.from(b, (x) => abc[x % abc.length]).join("").slice(0, 4);
}

// Puts a player into a team if there is room. Returns false when the team is full.
async function addToTeam(env, playerId, teamId) {
  const r = await env.DB.prepare(
    `UPDATE players SET team_id = ?1, joined_at = datetime('now')
     WHERE id = ?2 AND team_id IS NULL
       AND (SELECT COUNT(*) FROM players WHERE team_id = ?1) < ${MAX_TEAM}`
  ).bind(teamId, playerId).run();
  return r.meta.changes === 1;
}

// Takes a player out of their team; hands captaincy on or removes an empty team.
async function leaveTeam(env, playerId) {
  const p = await env.DB.prepare("SELECT team_id FROM players WHERE id = ?").bind(playerId).first();
  if (!p || p.team_id == null) return;
  const teamId = p.team_id;
  await env.DB.prepare("UPDATE players SET team_id = NULL, joined_at = NULL WHERE id = ?").bind(playerId).run();
  const next = await env.DB.prepare("SELECT id FROM players WHERE team_id = ? ORDER BY joined_at, id LIMIT 1").bind(teamId).first();
  if (!next) await env.DB.prepare("DELETE FROM teams WHERE id = ?").bind(teamId).run();
  else await env.DB.prepare("UPDATE teams SET cap = ?1 WHERE id = ?2 AND cap = ?3").bind(next.id, teamId, playerId).run();
}

// ---------- invitations ----------

// Invitations that can still be accepted: the player has no team and the team exists and has room.
const LIVE_INVITES = `
  SELECT i.id, i.team_id AS team, i.player_id AS player, i.created_at AS created
  FROM invites i
  JOIN players p ON p.id = i.player_id AND p.team_id IS NULL
  JOIN teams t ON t.id = i.team_id
  WHERE (SELECT COUNT(*) FROM players WHERE team_id = i.team_id) < ${MAX_TEAM}`;

async function cleanInvites(env) {
  await env.DB.prepare(`DELETE FROM invites WHERE id NOT IN (SELECT id FROM (${LIVE_INVITES}))`).run();
}

// ---------- images ----------

async function saveImage(env, dataUrl, folder) {
  const m = /^data:(image\/(jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) fail(400, "bad_image");
  const bin = Uint8Array.from(atob(m[3]), (c) => c.charCodeAt(0));
  if (bin.length > MAX_IMAGE) fail(413, "image_too_large");
  const ext = m[2] === "jpeg" ? "jpg" : m[2];
  const key = `${folder}/${crypto.randomUUID()}.${ext}`;
  await env.IMAGES.put(key, bin, { metadata: { ct: m[1] } });
  return "/img/" + key;
}

async function deleteImage(env, url) {
  if (typeof url === "string" && url.startsWith("/img/")) await env.IMAGES.delete(url.slice(5));
}

async function image(env, url) {
  const key = decodeURIComponent(url.pathname.slice(5));
  if (!/^[a-z]+\/[0-9a-f-]+\.(jpg|png|webp|gif)$/.test(key)) return new Response("Not found", { status: 404 });
  const { value, metadata } = await env.IMAGES.getWithMetadata(key, { type: "stream", cacheTtl: 86400 });
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, {
    headers: { "content-type": (metadata && metadata.ct) || "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" },
  });
}

// ---------- notifications ----------

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

// Telegram Bot API call. TG_API is only for local tests with a fake Telegram.
async function tg(env, method, payload) {
  const base = env.TG_API || "https://api.telegram.org";
  const r = await fetch(`${base}/bot${env.TG_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload || {}),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(d.description || `telegram ${r.status}`);
  return d.result;
}

async function tgChat(env) {
  if (env.TG_CHAT_ID) return { id: String(env.TG_CHAT_ID), title: "", fixed: true };
  const r = await env.DB.prepare("SELECT value FROM content WHERE key = ?").bind(TG_CHAT_KEY).first();
  try { return r ? JSON.parse(r.value) : null; } catch { return null; }
}

// Groups the bot was added to or got a command in (Telegram keeps updates for 24 hours).
async function tgFindChats(env) {
  const ups = await tg(env, "getUpdates", { allowed_updates: ["message", "my_chat_member", "channel_post"] });
  const seen = new Map();
  for (const u of ups) {
    const c = (u.message || u.my_chat_member || u.channel_post || {}).chat;
    if (c && c.type !== "private") seen.set(String(c.id), { id: String(c.id), title: c.title || "", type: c.type });
  }
  return [...seen.values()];
}

async function tgSaveChat(env, chat) {
  await env.DB.prepare("INSERT INTO content (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2")
    .bind(TG_CHAT_KEY, JSON.stringify({ id: chat.id, title: chat.title })).run();
}

// The saved chat; when none is saved and the bot is in exactly one group, that group is chosen.
async function tgChatOrAuto(env) {
  const chat = await tgChat(env);
  if (chat) return chat;
  let chats;
  try { chats = await tgFindChats(env); } catch (e) { console.error("telegram getUpdates:", e.message); return null; }
  if (chats.length !== 1) {
    const me = await tg(env, "getMe").catch(() => ({}));
    console.error(`telegram: bot @${me.username} is in ${chats.length} groups (${chats.map((c) => c.title).join(", ")}); pick one in the admin panel`);
    return null;
  }
  await tgSaveChat(env, chats[0]);
  return chats[0];
}

function regLines(p) {
  return [
    `👤 Ник: ${p.nick}`,
    `🎮 Roblox: ${p.rb}`,
    `🎂 Возрастная группа: ${p.age}`,
    `✉️ Email родителя: ${p.email}`,
    `📞 Телефон родителя: ${p.phone}`,
    `№ участника: ${p.id}`,
  ];
}
const CALL_TEXT = "Позвоните родителю, чтобы подтвердить регистрацию, и отметьте участника «Подтверждён» в админке:";

async function tgSendReg(env, origin, p, chat, title) {
  const text = `🎮 <b>${title} — R GAME FEST</b>\n\n` +
    regLines(p).map(esc).join("\n") + `\n\n${CALL_TEXT} ${esc(origin)}/#admin`;
  await tg(env, "sendMessage", { chat_id: chat.id, text, parse_mode: "HTML", disable_web_page_preview: true });
}

async function notify(env, origin, p) {
  const lines = regLines(p);
  const jobs = [];
  const chat = env.TG_BOT_TOKEN ? await tgChatOrAuto(env) : null;
  if (chat) {
    jobs.push(tgSendReg(env, origin, p, chat, "Новая регистрация")
      .catch((e) => console.error("telegram", e.message)));
  }
  if (env.EMAIL && env.NOTIFY_EMAIL_FROM && env.NOTIFY_EMAIL_TO) {
    jobs.push(sendEmail(env, `Новая регистрация: ${p.nick}`,
      "Новая регистрация — R GAME FEST\n\n" + lines.join("\n") + `\n\n${CALL_TEXT} ${origin}/#admin\n`)
      .catch((e) => console.error("email", e)));
  }
  await Promise.all(jobs);
}

async function sendEmail(env, subject, text) {
  const { EmailMessage } = await import("cloudflare:email");
  const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const domain = env.NOTIFY_EMAIL_FROM.split("@")[1];
  const raw = [
    `From: R GAME FEST <${env.NOTIFY_EMAIL_FROM}>`,
    `To: ${env.NOTIFY_EMAIL_TO}`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(text).replace(/.{76}/g, "$&\r\n"),
  ].join("\r\n");
  await env.EMAIL.send(new EmailMessage(env.NOTIFY_EMAIL_FROM, env.NOTIFY_EMAIL_TO, raw));
}

// ---------- routes ----------

async function api(req, env, ctx, url) {
  const path = url.pathname.slice(4); // after /api
  const M = req.method;

  if (path === "/admin/telegram" && M === "GET") {
    await requireAdmin(req, env);
    const out = { token: !!env.TG_BOT_TOKEN, chat: await tgChat(env), chats: [] };
    if (!out.token) return json(out);
    try {
      const me = await tg(env, "getMe");
      out.bot = me.username;
      out.chats = await tgFindChats(env);
    } catch (e) {
      out.error = e.message;
    }
    return json(out);
  }

  if (path === "/admin/telegram" && M === "POST") {
    await requireAdmin(req, env);
    if (!env.TG_BOT_TOKEN) fail(400, "tg_no_token");
    const b = await body(req);
    let chat = await tgChat(env);
    if (b.chat) {
      if (!/^-?\d{1,20}$/.test(String(b.chat.id))) fail(400, "need");
      chat = { id: String(b.chat.id), title: str(b.chat.title, 120) };
    }
    if (!chat) fail(400, "tg_no_chat");
    try {
      await tg(env, "sendMessage", {
        chat_id: chat.id,
        text: "✅ Бот R GAME FEST подключён. Сюда будут приходить новые регистрации с сайта.",
      });
    } catch (e) {
      return json({ error: "tg_send", detail: e.message }, 400);
    }
    if (b.chat && !chat.fixed) {
      await tgSaveChat(env, chat);
    }
    return json({ ok: true, chat });
  }

  if (path === "/state" && M === "GET") {
    const admin = await isAdmin(req, env);
    const s = await state(env, admin);
    const me = await playerByToken(env, req.headers.get("x-player-token"));
    let invites = [];
    if (me) {
      // Only what this player needs: invitations to them, or sent by their team.
      invites = (await env.DB.prepare(`SELECT * FROM (${LIVE_INVITES}) WHERE player = ?1 OR team = ?2 ORDER BY id`)
        .bind(me.id, me.team_id ?? -1).all()).results;
    }
    return json({ ...s, me: me ? me.id : null, admin, invites });
  }

  if (path === "/register" && M === "POST") {
    const b = await body(req);
    if (b.website) return json({ ok: true }); // honeypot: bots fill hidden fields
    const p = {
      nick: str(b.nick, 20), rb: str(b.rb, 30), age: str(b.age, 20),
      email: str(b.email, 120), phone: str(b.phone, 60),
    };
    if (!p.nick || !p.rb || !p.email || !p.phone) fail(400, "need");
    if (!AGES.includes(p.age)) fail(400, "need");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) fail(400, "emerr");
    if (b.consent !== true) fail(400, "consent");
    const photo = b.photo ? await saveImage(env, b.photo, "players") : "";
    const token = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, "");
    const r = await env.DB.prepare(
      "INSERT INTO players (nick, rb, age, email, phone, photo, token) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id"
    ).bind(p.nick, p.rb, p.age, p.email, p.phone, photo, token).first();
    p.id = r.id;
    ctx.waitUntil(notify(env, url.origin, p));
    return json({ id: r.id, token });
  }

  if (path === "/teams" && M === "POST") {
    const me = await requirePlayer(req, env);
    if (me.team_id != null) fail(409, "e3");
    const name = str((await body(req)).name, 24);
    if (!name) fail(400, "need");
    let team;
    for (let i = 0; i < 5 && !team; i++) {
      team = await env.DB.prepare("INSERT OR IGNORE INTO teams (name, cap, code) VALUES (?, ?, ?) RETURNING id")
        .bind(name, me.id, newCode()).first();
    }
    if (!team) fail(500, "server_error");
    if (!(await addToTeam(env, me.id, team.id))) {
      await env.DB.prepare("DELETE FROM teams WHERE id = ?").bind(team.id).run();
      fail(409, "e3");
    }
    return json({ id: team.id });
  }

  if (path === "/invites" && M === "POST") {
    const me = await requirePlayer(req, env);
    const team = me.team_id != null && await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(me.team_id).first();
    if (!team || team.cap !== me.id) fail(403, "inv_cap");
    const pid = +(await body(req)).player || 0;
    const target = await env.DB.prepare("SELECT id, team_id FROM players WHERE id = ?").bind(pid).first();
    if (!target || target.id === me.id) fail(404, "e4");
    if (target.team_id != null) fail(409, "inv_has_team");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM players WHERE team_id = ?").bind(team.id).first();
    if (n.n >= MAX_TEAM) fail(409, "e5");
    await cleanInvites(env);
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE team_id = ?").bind(team.id).first();
    if (pending.n >= MAX_TEAM_INVITES) fail(429, "inv_many");
    await env.DB.prepare("INSERT OR IGNORE INTO invites (team_id, player_id) VALUES (?, ?)").bind(team.id, pid).run();
    return json({ ok: true });
  }

  const im = /^\/invites\/(\d+)(?:\/(accept))?$/.exec(path);
  if (im) {
    const me = await requirePlayer(req, env);
    const inv = await env.DB.prepare(`SELECT * FROM (${LIVE_INVITES}) WHERE id = ?`).bind(+im[1]).first();
    if (!inv) {
      await cleanInvites(env);
      fail(404, "inv_gone");
    }
    if (im[2] && M === "POST") {
      if (inv.player !== me.id) fail(403, "inv_not_yours");
      if (!(await addToTeam(env, me.id, inv.team))) fail(409, "e5");
      await cleanInvites(env);
      return json({ id: inv.team });
    }
    if (!im[2] && M === "DELETE") {
      // The invited player declines, or the team's captain cancels.
      const team = await env.DB.prepare("SELECT cap FROM teams WHERE id = ?").bind(inv.team).first();
      if (inv.player !== me.id && !(team && team.cap === me.id)) fail(403, "inv_not_yours");
      await env.DB.prepare("DELETE FROM invites WHERE id = ?").bind(inv.id).run();
      return json({ ok: true });
    }
  }

  if (path === "/teams/join" && M === "POST") {
    const me = await requirePlayer(req, env);
    const b = await body(req);
    const team = b.code
      ? await env.DB.prepare("SELECT id FROM teams WHERE code = ?").bind(str(b.code, 12).toUpperCase()).first()
      : await env.DB.prepare("SELECT id FROM teams WHERE id = ?").bind(+b.id || 0).first();
    if (!team) fail(404, "e4");
    if (me.team_id != null) fail(409, "e2");
    if (!(await addToTeam(env, me.id, team.id))) fail(409, "e5");
    return json({ id: team.id });
  }

  // ----- admin -----

  if (path === "/admin/login" && M === "POST") {
    await requireAdmin(req, env);
    return json({ ok: true });
  }

  if (path.startsWith("/admin/")) {
    await requireAdmin(req, env);

    if (path === "/admin/content" && M === "PUT") {
      const b = await body(req);
      if (!CONTENT_KEYS.includes(b.key)) fail(400, "bad_key");
      if (b.value == null || b.value === "") {
        await env.DB.prepare("DELETE FROM content WHERE key = ?").bind(b.key).run();
      } else {
        const v = JSON.stringify(b.value);
        if (v.length > MAX_CONTENT) fail(413, "too_large");
        await env.DB.prepare("INSERT INTO content (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2")
          .bind(b.key, v).run();
      }
      return json({ ok: true });
    }

    if (path === "/admin/upload" && M === "POST") {
      const b = await body(req);
      return json({ url: await saveImage(env, b.data, "site") });
    }

    if (path === "/admin/image" && M === "DELETE") {
      const b = await body(req);
      if (typeof b.url === "string" && b.url.startsWith("/img/site/")) await deleteImage(env, b.url);
      return json({ ok: true });
    }

    const pm = /^\/admin\/players\/(\d+)(?:\/(\w+))?$/.exec(path);
    if (pm) {
      const id = +pm[1], action = pm[2] || "";
      const p = await env.DB.prepare("SELECT * FROM players WHERE id = ?").bind(id).first();
      if (!p) fail(404, "not_found");
      if (!action && M === "DELETE") {
        await leaveTeam(env, id);
        await env.DB.prepare("DELETE FROM players WHERE id = ?").bind(id).run();
        await deleteImage(env, p.photo);
        return json({ ok: true });
      }
      if (action === "team" && M === "POST") {
        const to = (await body(req)).team;
        if (to === p.team_id) return json({ ok: true });
        await leaveTeam(env, id);
        if (to != null && to !== "") {
          const t = await env.DB.prepare("SELECT id FROM teams WHERE id = ?").bind(+to).first();
          if (!t) fail(404, "e4");
          if (!(await addToTeam(env, id, t.id))) fail(409, "e5");
        }
        return json({ ok: true });
      }
      if (action === "photo" && M === "DELETE") {
        await env.DB.prepare("UPDATE players SET photo = '' WHERE id = ?").bind(id).run();
        await deleteImage(env, p.photo);
        return json({ ok: true });
      }
      if (action === "notify" && M === "POST") {
        if (!env.TG_BOT_TOKEN) fail(400, "tg_no_token");
        const p = await env.DB.prepare("SELECT * FROM players WHERE id = ?").bind(id).first();
        if (!p) fail(404, "not_found");
        const chat = await tgChatOrAuto(env);
        if (!chat) fail(400, "tg_no_chat");
        try {
          await tgSendReg(env, url.origin, p, chat, p.confirmed ? "Заявка (уже подтверждена)" : "Заявка");
        } catch (e) {
          return json({ error: "tg_send", detail: e.message }, 400);
        }
        return json({ ok: true });
      }

      if (action === "confirm" && M === "POST") {
        const on = (await body(req)).confirmed ? 1 : 0;
        await env.DB.prepare("UPDATE players SET confirmed = ? WHERE id = ?").bind(on, id).run();
        return json({ ok: true });
      }
    }

    const tm = /^\/admin\/teams\/(\d+)$/.exec(path);
    if (tm && M === "DELETE") {
      const id = +tm[1];
      await env.DB.batch([
        env.DB.prepare("UPDATE players SET team_id = NULL, joined_at = NULL WHERE team_id = ?").bind(id),
        env.DB.prepare("DELETE FROM teams WHERE id = ?").bind(id),
      ]);
      return json({ ok: true });
    }
  }

  return json({ error: "not_found" }, 404);
}

// Expiring short links for printed QR codes: /q/<code> redirects to the site until the date in
// the private content row "_qr_<code>" = {"until":"<ISO time>","to":"/path"}; after that it
// shows an "expired" page. Unknown codes count as expired.
async function qrLink(env, url) {
  const code = url.pathname.slice(3).replace(/\/+$/, "");
  let link = null;
  if (/^[\w-]{1,40}$/.test(code)) {
    const r = await env.DB.prepare("SELECT value FROM content WHERE key = ?").bind("_qr_" + code).first();
    try { link = r && JSON.parse(r.value); } catch { link = null; }
  }
  const until = link && Date.parse(link.until);
  if (until && Date.now() <= until) {
    const to = typeof link.to === "string" && link.to.startsWith("/") && !link.to.startsWith("//") ? link.to : "/";
    return new Response(null, { status: 302, headers: { location: new URL(to, url).href, "cache-control": "no-store" } });
  }
  const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>R GAME FEST</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#0e1030;color:#fff;text-align:center;padding:24px;box-sizing:border-box}
.b{max-width:420px}.l{display:inline-grid;place-items:center;width:64px;height:64px;border-radius:18px;background:linear-gradient(135deg,#7b3cff,#33d6ff);font:italic 900 36px system-ui;margin-bottom:16px}
h1{font-size:22px;margin:0 0 10px}p{color:#b8bce8;margin:6px 0;line-height:1.4}</style></head>
<body><div class="b"><div class="l">R</div><h1>Срок действия QR-кода истёк</h1><p>This QR code has expired.</p><p>Ο κωδικός QR έχει λήξει.</p></div></body></html>`;
  return new Response(html, { status: 410, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
