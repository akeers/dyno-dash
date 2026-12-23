// Passes messages between the players of a race, for networks where their browsers cannot connect directly.
// It runs on Cloudflare Workers. Every party is one "Room". Nothing is kept, except for ten minutes who made the party.
//
// The other end of this is relay.js in the game. What goes over the line, always text:
//   from a player    "!words" a message that must arrive, ".words" one that may get lost
//   from the host    the same, but "words" starts with who it is for: "id,id\nmessage". Also "xid" (send someone away) and "end".
//                    "ping" now and then keeps a quiet connection open
//   to everyone      "=" you are in, "mwords" a message (for the host "mid\nmessage")
//   to the host      "+id" someone joined, "-id" someone left

const PLACES = ["https://stellak521.github.io", "null"];   // where the game may run. "null" is index.html opened from a folder.
const allowed = (origin) => PLACES.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

const MOST = 8;             // connections to one party. The host only lets four players in.
const LONGEST = 8000;       // characters in one message
const FASTEST = 120;        // messages in one second from one player
const HOST_AWAY = 600000;   // milliseconds a party waits for its host to come back
const GUEST_AWAY = 20000;   // and for someone else, before the place is free again
const KEPT = 40;            // messages kept for someone whose connection dropped for a moment

const TAKEN = 4009, NO_PARTY = 4004, NO_HOST = 4005, FULL = 4006, ENDED = 4010, REPLACED = 4011;

export default {
  async fetch(request, env) {
    const url = new URL(request.url), room = url.pathname.match(/^\/party\/([A-Z]{5})$/);
    if (!room) return new Response("The Dyno Dash relay is running.");
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Only for the game.", { status: 426 });
    if (!allowed(request.headers.get("Origin"))) return new Response("Not from here.", { status: 403 });
    if (!/^[0-9a-f]{32}$/.test(url.searchParams.get("key") || "")) return new Response("No key.", { status: 400 });
    return env.ROOMS.get(env.ROOMS.idFromName(room[1])).fetch(request);
  },
};

// Between messages Cloudflare may put a room to sleep, which costs nothing, and forgets everything except the connections and "storage".
export class Room {
  constructor(ctx) {
    this.ctx = ctx;
    this.host = null;           // { key, socket, missed }
    this.guests = new Map();    // the same by id. The id is the first part of the key, the rest stays secret.
    this.speed = new Map();     // how many messages each connection sent this second
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    for (const socket of ctx.getWebSockets()) {   // awake again
      const { key, id, turn } = socket.deserializeAttachment() || {};
      if (!key || socket.readyState !== 1) continue;
      const player = { key, socket, turn, missed: [] };
      id ? this.guests.set(id, player) : (this.host = player);
    }
  }

  async fetch(request) {
    const url = new URL(request.url), key = url.searchParams.get("key"), isHost = url.searchParams.has("host");
    const known = await this.ctx.storage.get("host");
    const [client, socket] = Object.values(new WebSocketPair());
    const answer = () => new Response(null, { status: 101, webSocket: client });
    const refuse = (code) => { socket.accept(); socket.close(code); return answer(); };

    let player, id = null;
    if (isHost) {
      if (known && known.key !== key && (this.host?.socket || known.until > Date.now())) return refuse(TAKEN);
      if (this.host?.key !== key) this.host = { key, missed: [] };
      player = this.host;
      await this.remember();
    } else {
      this.tidy();
      id = key.slice(0, 10);
      player = this.guests.get(id);
      if (!player || player.key !== key) {
        if (player) return refuse(TAKEN);
        if (!known) return refuse(NO_PARTY);
        if (!this.host?.socket) return refuse(known.until < Date.now() ? NO_PARTY : NO_HOST);
        if (this.guests.size >= MOST) return refuse(FULL);
        player = { key, missed: [] };
        this.guests.set(id, player);
        this.toHost("+" + id, true);
      }
    }
    this.ctx.acceptWebSocket(socket);
    const before = player.socket;
    player.socket = socket;
    player.turn = crypto.randomUUID();   // to tell this connection from the one before
    socket.serializeAttachment({ key, id, turn: player.turn });
    if (before) { before.serializeAttachment(null); before.close(REPLACED); }
    socket.send("=");
    if (isHost) for (const other of this.guests.keys()) socket.send("+" + other);   // a host who comes back may have missed someone
    for (const words of player.missed.splice(0)) socket.send(words);
    return answer();
  }

  playerOf(socket) {
    const { id, turn } = socket.deserializeAttachment() || {}, player = id ? this.guests.get(id) : this.host;
    return turn && player?.turn === turn ? { player, id } : null;
  }
  webSocketMessage(socket, data) {
    const who = this.playerOf(socket);
    if (!who) return;
    const now = Math.floor(Date.now() / 1000), speed = this.speed.get(socket);
    const count = speed?.second === now ? speed.count + 1 : 1;
    this.speed.set(socket, { second: now, count });
    if (typeof data !== "string" || data.length > LONGEST || count > FASTEST) { this.webSocketClose(socket); socket.close(1008); return; }
    who.id ? this.fromGuest(who.id, data) : this.fromHost(data);
  }
  // The connection is gone, but the player may come back
  webSocketClose(socket) {
    const who = this.playerOf(socket);
    this.speed.delete(socket);
    try { socket.close(); } catch { /* closed already */ }
    if (!who) return;
    who.player.socket = who.player.turn = null;
    who.player.away = Date.now();
    if (!who.id) this.ctx.waitUntil(this.remember());
  }
  webSocketError(socket) { this.webSocketClose(socket); }

  // Remembered outside of memory, because an empty room is soon forgotten
  remember() { return this.ctx.storage.put("host", { key: this.host.key, until: Date.now() + HOST_AWAY }); }

  give(player, words, keep) {
    if (player.socket) { try { player.socket.send(words); return; } catch { player.socket = null; } }
    if (keep && player.missed.length < KEPT) player.missed.push(words);
  }
  toHost(words, keep) { if (this.host) this.give(this.host, words, keep); }

  fromGuest(id, data) {
    if (data === "end") this.leave(id);
    else if (data[0] === "!" || data[0] === ".") this.toHost(`m${id}\n${data.slice(1)}`, data[0] === "!");
  }
  fromHost(data) {
    if (data === "end") this.end();
    else if (data[0] === "x") this.leave(data.slice(1));
    else if (data[0] === "!" || data[0] === ".") {
      const cut = data.indexOf("\n");
      if (cut < 0) return;
      for (const id of new Set(data.slice(1, cut).split(","))) {
        const guest = this.guests.get(id);
        if (guest) this.give(guest, "m" + data.slice(cut + 1), data[0] === "!");
      }
    }
  }

  tidy() {
    for (const [id, guest] of this.guests) if (!guest.socket && Date.now() - guest.away > GUEST_AWAY) this.leave(id);
  }
  leave(id) {
    const guest = this.guests.get(id);
    if (!guest) return;
    this.guests.delete(id);
    if (guest.socket) guest.socket.close(ENDED);
    this.toHost("-" + id, true);
  }
  end() {
    const { host } = this;
    this.host = null;
    for (const guest of this.guests.values()) if (guest.socket) guest.socket.close(ENDED);
    this.guests.clear();
    this.ctx.waitUntil(this.ctx.storage.deleteAll());
    if (host.socket) host.socket.close(1000);
  }
}
