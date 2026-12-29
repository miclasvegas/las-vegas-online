
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

app.use(express.static('public'));
app.get('/health', (_req, res) =>
  res.json({ ok: true, service: 'las-vegas-online' })
);

const rooms = new Map();
const MAX_PLAYERS = 8;
const STARTING_CHIPS = 1000;
const ANTE = 5;
const MIN_BET = 5;

const SUITS = ['Denari', 'Coppe', 'Spade', 'Bastoni'];
const RANKS = [1,2,3,4,5,6,7,8,9,10];

const makeCode = () =>
  crypto.randomBytes(3).toString('hex').toUpperCase();

const cleanName = s =>
  String(s || '').trim().replace(/[<>]/g, '').slice(0, 18);

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function deck() {
  return shuffle(
    SUITS.flatMap(s => RANKS.map(r => ({ rank: r, suit: s })))
  );
}

function cardLabel(c) {
  return `${c.rank} di ${c.suit}`;
}

function roomFor(socket) {
  return rooms.get(socket.data.roomCode);
}

function playerFor(room, socket) {
  return room?.players.find(p => p.id === socket.id);
}

function publicRoom(room) {
  const g = room.game;

  return {
    code: room.code,
    hostId: room.hostId,
    status: room.status,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      stack: p.stack,
      connected: p.connected,
      folded: g?.folded.includes(p.id) || false,
      handCount: g?.hands[p.id]?.length ?? null,
      contribution: g?.contrib[p.id] ?? 0
    })),
    maxPlayers: MAX_PLAYERS,
    game: g ? {
      phase: g.phase,
      round: g.round,
      pot: g.pot,
      currentBet: g.currentBet,
      turnId: g.turnId,
      center: g.center.map((c, i) =>
        i < g.round ? { rank: c.rank, suit: c.suit } : null
      ),
      message: g.message,
      ante: ANTE,
      minBet: MIN_BET
    } : null
  };
}

function emitRoom(room) {
  io.to(room.code).emit('room:update', publicRoom(room));
}

function emitPrivate(room) {
  for (const p of room.players) {
    const s = io.sockets.sockets.get(p.id);
    if (s && room.game) {
      s.emit('game:private', {
        hand: room.game.hands[p.id] || [],
        canAct: room.game.turnId === p.id,
        folded: room.game.folded.includes(p.id)
      });
    }
  }
}

function broadcast(room) {
  emitRoom(room);
  emitPrivate(room);
}

function nextNeedingAction(room, from) {
  const g = room.game;

  for (let step = 1; step <= room.players.length; step++) {
    const idx = (from + step) % room.players.length;
    const p = room.players[idx];

    if (
      p &&
      !g.folded.includes(p.id) &&
      !g.acted.includes(p.id) &&
      p.stack > 0
    ) return p.id;
  }

  return null;
}

function settleMinMax(room) {
  const g = room.game;
  const eligible = room.players.filter(
    p => !g.folded.includes(p.id)
  );

  if (!eligible.length) {
    g.phase = 'finished';
    g.message = 'Tutti hanno passato. Piattino non assegnato.';
    return broadcast(room);
  }

  const scores = eligible.map(p => ({
    p,
    score: g.hands[p.id].reduce((n, c) => n + c.rank, 0)
  }));

  const min = Math.min(...scores.map(x => x.score));
  const max = Math.max(...scores.map(x => x.score));

  const mins = scores.filter(x => x.score === min).map(x => x.p);
  const maxs = scores.filter(x => x.score === max).map(x => x.p);

  const half = Math.floor(g.pot / 2);
  const other = g.pot - half;
  const awards = new Map();

  mins.forEach(p =>
    awards.set(p, (awards.get(p) || 0) + Math.floor(half / mins.length))
  );

  maxs.forEach(p =>
    awards.set(p, (awards.get(p) || 0) + Math.floor(other / maxs.length))
  );

  if (half % mins.length) {
    awards.set(mins[0], awards.get(mins[0]) + half % mins.length);
  }

  if (other % maxs.length) {
    awards.set(maxs[0], awards.get(maxs[0]) + other % maxs.length);
  }

  awards.forEach((v, p) => p.stack += v);

  g.winners = [...new Set([...mins, ...maxs].map(p => p.name))];
  g.message =
    `Fine mano. MINIMA: ${mins.map(p => p.name).join(', ')} (${min}). ` +
    `MASSIMA: ${maxs.map(p => p.name).join(', ')} (${max}).`;

  g.phase = 'finished';
  room.status = 'finished';
  g.pot = 0;
  broadcast(room);
}

function finishBetting(room) {
  const g = room.game;
  g.turnId = null;

  if (g.round < 3) {
    g.phase = 'reveal';
    g.message = 'Giro concluso. Il mazziere può scoprire la prossima carta.';
    broadcast(room);
    return;
  }

  const vegas = room.players.filter(
    p => !g.folded.includes(p.id) && g.hands[p.id].length === 0
  );

  if (vegas.length) {
    const share = Math.floor(g.pot / vegas.length);
    let paid = 0;

    vegas.forEach((p, i) => {
      const amount = i === vegas.length - 1
        ? g.pot - paid
        : share;

      p.stack += amount;
      paid += amount;
    });

    g.message =
      `LAS VEGAS! ${vegas.map(p => p.name).join(', ')} vincono il piattino.`;

    g.winners = vegas.map(p => p.name);
    g.phase = 'finished';
    room.status = 'finished';
    g.pot = 0;
    broadcast(room);
    return;
  }

  settleMinMax(room);
}

function beginBetting(room) {
  const g = room.game;

  g.phase = 'betting';
  g.currentBet = 0;
  g.contrib = {};
  g.acted = [];

  room.players.forEach(p => g.contrib[p.id] = 0);

  const first = room.players.findIndex(
    p => !g.folded.includes(p.id)
  );

  g.turnId = room.players[first]?.id || null;
  g.message = `Carta ${g.round} scoperta. Inizia il giro di puntate.`;

  broadcast(room);
}

function revealNext(room) {
  const g = room.game;
  if (g.round >= 4) return;

  const card = g.center[g.round];

  for (const p of room.players) {
    if (!g.folded.includes(p.id)) {
      g.hands[p.id] = g.hands[p.id].filter(
        c => c.rank !== card.rank
      );
    }
  }

  g.round++;

  const empty = room.players.filter(
    p => !g.folded.includes(p.id) && g.hands[p.id].length === 0
  );

  if (empty.length) {
    g.message =
      `${empty.map(p => p.name).join(', ')} non ha più carte: ` +
      'può dichiarare LAS VEGAS oppure bluffare.';
  }

  beginBetting(room);
}

function startGame(room) {
  const eligible = room.players.filter(
    p => p.stack >= ANTE && p.connected
  );

  if (eligible.length < 2) {
    return {
      ok: false,
      error: 'Servono almeno 2 giocatori con almeno 5 punti.'
    };
  }

  room.players = eligible;

  const d = deck();
  const hands = {};

  for (const p of room.players) {
    p.stack -= ANTE;
    hands[p.id] = [d.pop(), d.pop(), d.pop()];
  }

  const center = [];
  const seen = new Set();

  while (center.length < 4) {
    const c = d.pop();

    if (!seen.has(c.rank)) {
      seen.add(c.rank);
      center.push(c);
    }
  }

  room.game = {
    phase: 'reveal',
    round: 0,
    deck: d,
    hands,
    center,
    folded: [],
    pot: ANTE * room.players.length,
    currentBet: 0,
    contrib: {},
    acted: [],
    turnId: null,
    message: 'Partita avviata.',
    winners: []
  };

  revealNext(room);
  return { ok: true };
}

function finishImmediateVegas(room, player) {
  const g = room.game;

  player.stack += g.pot;
  g.winners = [player.name];
  g.message =
    `${player.name} dichiara LAS VEGAS e vince ${g.pot} punti!`;

  g.pot = 0;
  g.phase = 'finished';
  g.turnId = null;
  room.status = 'finished';

  broadcast(room);
}

io.on('connection', socket => {

  socket.on('room:create', ({ name }, cb = () => {}) => {
    name = cleanName(name);

    if (!name) {
      return cb({ ok: false, error: 'Inserisci un nickname.' });
    }

    let code;
    do {
      code = makeCode();
    } while (rooms.has(code));

    const room = {
      code,
      hostId: socket.id,
      status: 'lobby',
      players: [{
        id: socket.id,
        name,
        stack: STARTING_CHIPS,
        connected: true
      }],
      game: null
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;

    cb({ ok: true, room: publicRoom(room) });
    emitRoom(room);
  });

  socket.on('room:join', ({ code, name }, cb = () => {}) => {
    code = String(code || '').trim().toUpperCase();
    name = cleanName(name);

    const room = rooms.get(code);

    if (!name) return cb({ ok: false, error: 'Inserisci un nickname.' });
    if (!room) return cb({ ok: false, error: 'Stanza non trovata.' });
    if (room.status !== 'lobby') {
      return cb({ ok: false, error: 'La partita è già iniziata.' });
    }
    if (room.players.length >= MAX_PLAYERS) {
      return cb({ ok: false, error: 'Tavolo completo.' });
    }
    if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) {
      return cb({ ok: false, error: 'Nickname già utilizzato.' });
    }

    room.players.push({
      id: socket.id,
      name,
      stack: STARTING_CHIPS,
      connected: true
    });

    socket.join(code);
    socket.data.roomCode = code;

    cb({ ok: true, room: publicRoom(room) });
    emitRoom(room);
  });

  socket.on('room:start', (cb = () => {}) => {
    const room = roomFor(socket);

    if (!room) return cb({ ok: false, error: 'Stanza non disponibile.' });
    if (room.hostId !== socket.id) {
      return cb({ ok: false, error: 'Solo il creatore può avviare.' });
    }
    if (room.status !== 'lobby') {
      return cb({ ok: false, error: 'Partita già avviata.' });
    }

    room.status = 'playing';
    const result = startGame(room);

    if (result.ok) {
      broadcast(room);
      cb(result);
    } else {
      room.status = 'lobby';
      cb(result);
    }
  });

  socket.on('game:reveal', (cb = () => {}) => {
    const room = roomFor(socket);

    if (!room || room.hostId !== socket.id) {
      return cb({ ok: false, error: 'Solo il creatore può scoprire la carta.' });
    }

    if (room.game?.phase !== 'reveal') {
      return cb({ ok: false, error: 'Non è il momento di scoprire una carta.' });
    }

    revealNext(room);
    cb({ ok: true });
  });

  socket.on('game:action', ({ action, amount = 0 }, cb = () => {}) => {
    const room = roomFor(socket);
    const g = room?.game;
    const p = room && playerFor(room, socket);

    if (!g || !p) return cb({ ok: false, error: 'Partita non disponibile.' });
    if (g.phase !== 'betting' || g.turnId !== socket.id) {
      return cb({ ok: false, error: 'Non è il tuo turno.' });
    }
    if (g.folded.includes(p.id)) {
      return cb({ ok: false, error: 'Hai già passato.' });
    }

    const owed = Math.max(
      0,
      g.currentBet - (g.contrib[p.id] || 0)
    );

    if (action === 'fold') {
      g.folded.push(p.id);
      g.acted.push(p.id);

    } else if (action === 'check') {
      if (owed > 0) {
        return cb({ ok: false, error: 'Devi chiamare oppure passare.' });
      }
      g.acted.push(p.id);

    } else if (action === 'call') {
      if (owed === 0) {
        return cb({ ok: false, error: 'Non c’è nulla da chiamare.' });
      }
      if (p.stack < owed) {
        return cb({ ok: false, error: 'Punti insufficienti per chiamare.' });
      }

      p.stack -= owed;
      g.pot += owed;
      g.contrib[p.id] += owed;
      g.acted.push(p.id);

    } else if (action === 'bet' || action === 'raise') {
      const n = Math.floor(Number(amount));

      if (!Number.isFinite(n) || n < MIN_BET || n % 5 !== 0) {
        return cb({
          ok: false,
          error: 'Importo minimo 5, multiplo di 5.'
        });
      }

      if (action === 'bet' && g.currentBet !== 0) {
        return cb({ ok: false, error: 'Devi chiamare o rilanciare.' });
      }

      if (action === 'raise' && g.currentBet === 0) {
        return cb({ ok: false, error: 'Non c’è una puntata da rilanciare.' });
      }

      const target = (action === 'bet' ? 0 : g.currentBet) + n;
      const paid = target - (g.contrib[p.id] || 0);

      if (paid <= 0 || paid > p.stack) {
        return cb({ ok: false, error: 'Importo non valido o fiches insufficienti.' });
      }

      p.stack -= paid;
      g.pot += paid;
      g.contrib[p.id] += paid;
      g.currentBet = target;
      g.acted = [p.id];

    } else if (action === 'vegas') {
      if (g.hands[p.id].length !== 0) {
        return cb({
          ok: false,
          error: 'Puoi dichiarare LAS VEGAS solo senza carte.'
        });
      }

      finishImmediateVegas(room, p);
      return cb({ ok: true });

    } else if (action === 'bluff') {
      if (g.hands[p.id].length !== 0) {
        return cb({ ok: false, error: 'Non hai ancora finito le carte.' });
      }

      g.acted.push(p.id);
      g.message = `${p.name} continua a bluffare.`;

    } else {
      return cb({ ok: false, error: 'Azione non riconosciuta.' });
    }

    const still = room.players.filter(
      x => !g.folded.includes(x.id)
    );

    if (still.length === 1) {
      const winner = still[0];

      winner.stack += g.pot;
      g.message = `${winner.name} vince: tutti gli altri hanno passato.`;
      g.winners = [winner.name];
      g.pot = 0;
      g.phase = 'finished';
      g.turnId = null;
      room.status = 'finished';

      broadcast(room);
      return cb({ ok: true });
    }

    const allActed = still.every(x => g.acted.includes(x.id));
    const matched = still.every(
      x => (g.contrib[x.id] || 0) === g.currentBet
    );

    if (allActed && matched) {
      finishBetting(room);
      cb({ ok: true });
      return;
    }

    const idx = room.players.findIndex(x => x.id === p.id);
    g.turnId = nextNeedingAction(room, idx);

    if (!g.turnId) {
      finishBetting(room);
    } else {
      g.message = `Turno di ${room.players.find(x => x.id === g.turnId).name}.`;
    }

    broadcast(room);
    cb({ ok: true });
  });

  socket.on('game:new-hand', (cb = () => {}) => {
    const room = roomFor(socket);

    if (!room || room.hostId !== socket.id) {
      return cb({ ok: false, error: 'Solo il creatore può iniziare una nuova mano.' });
    }

    if (room.game?.phase !== 'finished') {
      return cb({ ok: false, error: 'La mano non è ancora terminata.' });
    }

    room.status = 'playing';
    const result = startGame(room);

    if (result.ok) broadcast(room);
    else room.status = 'finished';

    cb(result);
  });

  socket.on('disconnect', () => {
    const room = roomFor(socket);
    if (!room) return;

    const p = playerFor(room, socket);
    if (p) p.connected = false;

    emitRoom(room);
  });
});

server.listen(PORT, () => {
  console.log(`Las Vegas Online listening on ${PORT}`);
});
