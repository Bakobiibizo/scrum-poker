import crypto from 'node:crypto';
import express from 'express';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

const VOTES = new Set(['0', '0.5', '1', '2', '3', '5', '8', '13', '20', '21', '40', '100', '?', '☕']);
const MAX_MESSAGE_BYTES = 16 * 1024;
const clean = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';

interface Participant { id: string; name: string; vote: string | null; is_host: false; reconnect_token: string }
interface Room { id: string; name: string; invite_code: string; participants: Participant[]; votes_revealed: boolean; current_ticket: unknown; host_ws: WebSocket | null }
interface Connection { type: 'host' | 'participant'; roomId: string | null; participantId: string | null; alive: boolean; messages: number; windowStarted: number }

export interface RelayOptions { hostToken?: string; relayUrl?: string; allowedOrigins?: string[] }

export function createRelay(options: RelayOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  const server = createServer(app);
  const rooms = new Map<string, Room>();
  const connections = new Map<WebSocket, Connection>();
  const inviteCodes = new Map<string, string>();
  const allowedOrigins = options.allowedOrigins ?? [];
  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: ({ origin }: { origin: string }) => allowedOrigins.length === 0 || !origin || allowedOrigins.includes(origin),
  });

  const publicParticipant = (p: Participant, revealed: boolean) => ({ id: p.id, name: p.name, vote: revealed ? p.vote : null, has_voted: p.vote !== null, is_host: false });
  const view = (room: Room, host = false) => ({
    id: room.id, name: room.name, invite_code: room.invite_code,
    participants: room.participants.map(p => host ? { ...publicParticipant(p, true), reconnect_token: undefined } : publicParticipant(p, room.votes_revealed)),
    votes_revealed: room.votes_revealed, current_ticket: room.current_ticket,
  });
  const send = (ws: WebSocket, value: unknown) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(value));
  const error = (ws: WebSocket, message: string) => send(ws, { type: 'error', message });
  const broadcast = (room: Room) => connections.forEach((c, ws) => {
    if (c.roomId === room.id) send(ws, { type: 'room_update', room: view(room, c.type === 'host') });
  });
  const hostRoom = (ws: WebSocket, id: unknown) => {
    const room = rooms.get(clean(id, 64));
    return room?.host_ws === ws ? room : undefined;
  };
  const generateCode = () => crypto.randomBytes(5).toString('hex');

  wss.on('connection', ws => {
    const conn: Connection = { type: 'participant', roomId: null, participantId: null, alive: true, messages: 0, windowStarted: Date.now() };
    connections.set(ws, conn);
    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', raw => {
      const now = Date.now();
      if (now - conn.windowStarted > 10_000) { conn.windowStarted = now; conn.messages = 0; }
      if (++conn.messages > 50) return ws.close(1008, 'Rate limit exceeded');
      let m: Record<string, any>;
      try { m = JSON.parse(raw.toString()); } catch { return error(ws, 'Invalid JSON'); }
      if (!m || typeof m.type !== 'string') return error(ws, 'Invalid message');

      if (m.type === 'ping') return send(ws, { type: 'pong' });
      if (m.type === 'host_register') {
        if (options.hostToken && m.token !== options.hostToken) return error(ws, 'Unauthorized');
        conn.type = 'host';
        return send(ws, { type: 'host_registered', rooms: [], relay_url: options.relayUrl ?? '' });
      }
      if (m.type === 'host_create_room') {
        if (conn.type !== 'host') return error(ws, 'Unauthorized');
        const name = clean(m.name, 80);
        if (!name) return error(ws, 'Room name is required');
        const room: Room = { id: crypto.randomUUID(), name, invite_code: generateCode(), participants: [], votes_revealed: false, current_ticket: null, host_ws: ws };
        rooms.set(room.id, room); inviteCodes.set(room.invite_code, room.id); conn.roomId = room.id;
        return send(ws, { type: 'room_created', room: view(room, true) });
      }
      if (m.type === 'host_sync_room') {
        if (conn.type !== 'host' || !m.room) return error(ws, 'Unauthorized');
        const id = clean(m.room.id, 64), name = clean(m.room.name, 80), code = clean(m.room.invite_code, 64).toLowerCase();
        if (!id || !name || !code) return error(ws, 'Invalid room');
        const old = rooms.get(id); if (old?.host_ws && old.host_ws !== ws) return error(ws, 'Room already hosted');
        const room: Room = { id, name, invite_code: code, participants: old?.participants ?? [], votes_revealed: Boolean(m.room.votes_revealed), current_ticket: m.room.current_ticket ?? null, host_ws: ws };
        rooms.set(id, room); inviteCodes.set(code, id); conn.roomId = id;
        return send(ws, { type: 'room_synced', room: view(room, true) });
      }
      if (m.type.startsWith('host_')) {
        const room = hostRoom(ws, m.room_id); if (!room) return error(ws, 'Unauthorized');
        if (m.type === 'host_reveal_votes') room.votes_revealed = true;
        else if (m.type === 'host_hide_votes') room.votes_revealed = false;
        else if (m.type === 'host_reset_votes') { room.participants.forEach(p => p.vote = null); room.votes_revealed = false; }
        else if (m.type === 'host_set_ticket') room.current_ticket = m.ticket ?? null;
        else if (m.type === 'host_clear_ticket') room.current_ticket = null;
        else if (m.type === 'host_kick_participant') {
          const id = clean(m.participant_id, 64); room.participants = room.participants.filter(p => p.id !== id);
          connections.forEach((c, client) => { if (c.roomId === room.id && c.participantId === id) { send(client, { type: 'kicked' }); client.close(1000); } });
        } else if (m.type === 'host_delete_room') {
          connections.forEach((c, client) => { if (c.roomId === room.id && c.type === 'participant') { send(client, { type: 'kicked' }); client.close(1000); } });
          rooms.delete(room.id); inviteCodes.delete(room.invite_code); return send(ws, { type: 'room_deleted', room_id: room.id });
        } else return error(ws, 'Unknown message type');
        return broadcast(room);
      }
      if (m.type === 'join') {
        const rawKey = clean(m.room_id, 64).toLowerCase(); const inviteKey = rawKey.replace(/-/g, ' ');
        const room = rooms.get(rawKey) ?? rooms.get(inviteCodes.get(inviteKey) ?? '') ?? rooms.get(inviteCodes.get(rawKey) ?? '');
        const name = clean(m.name, 50); if (!room) return error(ws, 'Room not found'); if (!name) return error(ws, 'Name is required');
        let participant = room.participants.find(p => p.reconnect_token === m.reconnect_token);
        if (!participant) participant = { id: crypto.randomUUID(), name, vote: null, is_host: false, reconnect_token: crypto.randomBytes(24).toString('base64url') };
        else participant.name = name;
        if (!room.participants.includes(participant)) room.participants.push(participant);
        connections.forEach((c, old) => { if (old !== ws && c.participantId === participant!.id) old.close(1000, 'Reconnected'); });
        conn.type = 'participant'; conn.roomId = room.id; conn.participantId = participant.id;
        send(ws, { type: 'joined', participant_id: participant.id, reconnect_token: participant.reconnect_token, room: view(room) }); return broadcast(room);
      }
      if (m.type === 'vote') {
        const room = conn.roomId ? rooms.get(conn.roomId) : undefined; const participant = room?.participants.find(p => p.id === conn.participantId);
        if (!room || !participant) return error(ws, 'Join a room first');
        if (room.votes_revealed) return error(ws, 'Voting is closed');
        if (m.vote !== null && !VOTES.has(m.vote)) return error(ws, 'Invalid vote');
        participant.vote = m.vote; return broadcast(room);
      }
      return error(ws, 'Unknown message type');
    });
    ws.on('close', () => { connections.delete(ws); if (conn.type === 'host') rooms.forEach(r => { if (r.host_ws === ws) r.host_ws = null; }); });
  });

  const heartbeat = setInterval(() => connections.forEach((c, ws) => { if (!c.alive) return ws.terminate(); c.alive = false; ws.ping(); }), 30_000);
  server.on('close', () => clearInterval(heartbeat));
  app.get('/api/health', (_req, res) => res.json({ status: 'ok', rooms: rooms.size, connections: connections.size }));
  app.get('/api/ready', (_req, res) => res.json({ status: 'ready' }));
  app.get('/api/room/:id', (req, res) => { const raw = req.params.id.toLowerCase(), key = raw.replace(/-/g, ' '); const room = rooms.get(raw) ?? rooms.get(inviteCodes.get(key) ?? '') ?? rooms.get(inviteCodes.get(raw) ?? ''); return room ? res.json(view(room)) : res.status(404).json({ error: 'Room not found' }); });
  app.get('/api/story-points', (_req, res) => res.json([...VOTES]));
  app.use(express.static(path.join(__dirname, '../public'), { fallthrough: true, maxAge: '1h' }));
  app.get('*', (_req, res) => res.sendFile(path.join(__dirname, '../public/index.html')));
  const shutdown = () => { clearInterval(heartbeat); wss.clients.forEach(ws => ws.terminate()); server.close(); };
  return { app, server, rooms, shutdown };
}

if (process.env.NODE_ENV !== 'test') {
  const { server } = createRelay({ hostToken: process.env.HOST_TOKEN, relayUrl: process.env.RELAY_URL, allowedOrigins: process.env.ALLOWED_ORIGINS?.split(',').filter(Boolean) });
  const port = Number(process.env.PORT ?? 8070);
  server.listen(port, () => console.log(`Scrum Poker relay listening on ${port}`));
  const shutdown = () => server.close(() => process.exit(0)); process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
