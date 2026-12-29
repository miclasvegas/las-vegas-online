
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

app.use(express.static('public'));
app.get('/health', (req, res) => res.json({ ok: true }));

const rooms = new Map();
const MAX_PLAYERS = 8;
const STARTING_CHIPS = 1000;

function makeCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function cleanName(name) {
  return String(name || '').trim().replace(/[<>]/g, '').slice(0, 18);
}

function publicRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      stack: p.stack,
      connected: p.connected
    }))
  };
}

function updateRoom(room) {
  io.to(room.code).emit('room:update', publicRoom(room));
}

io.on('connection', socket => {
  socket.on('room:create', ({ name }, callback) => {
    name = cleanName(name);
    if (!name) return callback({ ok: false, error: 'Inserisci un nickname.' });

    let code;
    do { code = makeCode(); } while (rooms.has(code));

    const room = {
      code,
      hostId: socket.id,
      players: [{
        id: socket.id,
        name,
        stack: STARTING_CHIPS,
        connected: true
      }]
    };

    rooms.set(code, room);
    socket.join(code);
    callback({ ok: true, room: publicRoom(room) });
    updateRoom(room);
  });

  socket.on('room:join', ({ code, name }, callback) => {
    code = String(code || '').trim().toUpperCase();
    name = cleanName(name);
    const room = rooms.get(code);

    if (!name) return callback({ ok: false, error: 'Inserisci un nickname.' });
    if (!room) return callback({ ok: false, error: 'Stanza non trovata.' });
    if (room.players.length >= MAX_PLAYERS) return callback({ ok: false, error: 'Tavolo completo.' });
    if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase()))
      return callback({ ok: false, error: 'Nickname già utilizzato.' });

    room.players.push({
      id: socket.id,
      name,
      stack: STARTING_CHIPS,
      connected: true
    });

    socket.join(code);
    callback({ ok: true, room: publicRoom(room) });
    updateRoom(room);
  });

  socket.on('disconnect', () => {
    for (const room of rooms.values()) {
      const player = room.players.find(p => p.id === socket.id);
      if (player) {
        player.connected = false;
        updateRoom(room);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log('Las Vegas Online avviato sulla porta ' + PORT);
});
