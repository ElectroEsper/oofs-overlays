// Grid Ledger relay: passes "show this" from the control page to the overlay.
// One Durable Object per room. A room's name is a hash of its control key, so only somebody with
// the key can change what is shown; anybody can listen (the overlay is public anyway).
import { DurableObject } from 'cloudflare:workers';

const VERSION = 1, KEEP = 12 * 3600e3;   // a card left on is forgotten after twelve hours
const keyOf = s => s.type ? 'card:' + s.type : s.id;
const roomOf = async key => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 24);

export default {
  async fetch(request, env) {
    const url = new URL(request.url), room = (url.pathname.match(/^\/room\/([0-9a-f]{24})$/) || [])[1];
    if (!room) return Response.json({ app: 'grid-ledger-relay', version: VERSION }, { headers: { 'Access-Control-Allow-Origin': '*' } });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('A web page connects here.', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
  }
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));   // answered without waking the room
  }
  async fetch(request) {
    const url = new URL(request.url), [page, line] = Object.values(new WebSocketPair());
    if (this.ctx.getWebSockets().length >= 50) return new Response('This room is full.', { status: 503 });
    this.ctx.acceptWebSocket(line);
    line.serializeAttachment({ room: url.pathname.split('/')[2], overlay: url.searchParams.get('as') === 'overlay', control: false });
    line.send(JSON.stringify({ state: await this.state(), overlays: this.overlays() }));
    this.tell({ overlays: this.overlays() }, line);
    return new Response(null, { status: 101, webSocket: page });
  }
  async state() {
    const s = await this.ctx.storage.get('state');
    return s && Date.now() - s.at < KEEP ? s : null;
  }
  overlays(gone) { return this.ctx.getWebSockets().filter(w => w !== gone && w.readyState === 1 && (w.deserializeAttachment() || {}).overlay).length }
  tell(what, but) { const t = JSON.stringify(what); for (const w of this.ctx.getWebSockets()) if (w !== but) try { w.send(t) } catch (e) {} }
  async webSocketMessage(line, text) {
    let m; try { if (typeof text !== 'string' || text.length > 16000) return; m = JSON.parse(text) } catch (e) { return }
    const who = line.deserializeAttachment();
    if (typeof m.key === 'string') {
      who.control = await roomOf(m.key) === who.room; line.serializeAttachment(who);
      return line.send(JSON.stringify({ control: who.control }));
    }
    if (!who.control || !Array.isArray(m.shown)) return;
    const shown = m.shown.filter(s => s && typeof s === 'object').slice(0, 12), old = (await this.state()) || {}, until = {}, hide = m.hide || {}, now = Date.now();
    for (const s of shown) { const k = keyOf(s); if (k in hide) { if (hide[k] > 0) until[k] = now + Math.min(+hide[k], 3600) * 1000 } else if (old.until && old.until[k]) until[k] = old.until[k] }
    await this.save({ shown, until, at: now }, line);
  }
  // hiding after some seconds happens here: a phone that locks its screen stops its own timers
  async save(s, but) {
    await this.ctx.storage.put('state', s);
    const next = Object.values(s.until); if (next.length) await this.ctx.storage.setAlarm(Math.min(...next)); else await this.ctx.storage.deleteAlarm();
    this.tell({ state: s }, but);
  }
  async alarm() {
    const s = await this.state(); if (!s) return; const now = Date.now() + 50, over = k => s.until[k] && s.until[k] <= now;
    await this.save({ shown: s.shown.filter(x => !over(keyOf(x))), until: Object.fromEntries(Object.entries(s.until).filter(([k]) => !over(k))), at: s.at });
  }
  async webSocketClose(line) { try { line.close() } catch (e) {} this.tell({ overlays: this.overlays(line) }, line) }
  async webSocketError(line) { this.tell({ overlays: this.overlays(line) }, line) }
}
