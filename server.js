const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const ROUND_SECONDS = 20;
const NO_MORE_BETS_LEAD = 10;

const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const SUITS = ["♠", "♥", "♦", "♣"];
const WHEEL_ORDER = [
  0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36,
  11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9,
  22, 18, 29, 7, 28, 12, 35, 3, 26,
];

function buildShoe() {
  const deck = [];
  for (let d = 0; d < 8; d++) {
    for (const s of SUITS) {
      for (const r of RANKS) deck.push({ rank: r, suit: s });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function cardPoint(c) {
  if (c.rank === "A") return 1;
  if (["10", "J", "Q", "K"].includes(c.rank)) return 0;
  return Number(c.rank);
}

function handTotal(cards) {
  return cards.reduce((sum, c) => sum + cardPoint(c), 0) % 10;
}

function bankerDrawsThird(bPts, p3) {
  if (!p3) return bPts <= 5;
  const v = cardPoint(p3);
  if (bPts <= 2) return true;
  if (bPts === 3) return v !== 8;
  if (bPts === 4) return [2, 3, 4, 5, 6, 7].includes(v);
  if (bPts === 5) return [4, 5, 6, 7].includes(v);
  if (bPts === 6) return [6, 7].includes(v);
  return false;
}

const rooms = new Map();

function getOrCreateRoom(roomCode) {
  const code = (roomCode || "VIP-01").toUpperCase();
  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      clients: new Map(), // ws -> playerObj
      nextSlot: 1,
      shoe: buildShoe(),
      phase: "BETTING", // BETTING | DEALING | RESULT (바카라)
      remSec: ROUND_SECONDS,
      pCards: [],
      bCards: [],
      outcome: null,
      winSide: null,
      history: [],
      roulettePhase: "BETTING", // BETTING | SPINNING | RESULT (룰렛)
      rouletteRemSec: ROUND_SECONDS,
      rouletteLanded: null,
      rouletteHistory: [],
    });
  }
  return rooms.get(code);
}

function drawCard(room) {
  if (room.shoe.length < 24) room.shoe = buildShoe();
  return room.shoe.pop();
}

function broadcastRoom(room, payload) {
  const msg = JSON.stringify(payload);
  room.clients.forEach((_p, clientWs) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(msg);
    }
  });
}

function getPlayersList(room) {
  return Array.from(room.clients.values()).map((p) => ({
    id: p.id,
    name: p.name,
    game: p.game,
    balance: p.balance,
    betsSummary: p.betsSummary,
  }));
}

function broadcastState(room) {
  broadcastRoom(room, {
    type: "room_state",
    room: room.code,
    phase: room.phase,
    remSec: room.remSec,
    shoeLeft: room.shoe.length,
    pCards: room.pCards,
    bCards: room.bCards,
    outcome: room.outcome,
    winSide: room.winSide,
    history: room.history,
    roulettePhase: room.roulettePhase,
    rouletteRemSec: room.rouletteRemSec,
    rouletteLanded: room.rouletteLanded,
    rouletteHistory: room.rouletteHistory,
    players: getPlayersList(room),
  });
}

function runRouletteSpin(room) {
  if (room.roulettePhase !== "BETTING") return;
  room.roulettePhase = "SPINNING";
  room.rouletteRemSec = 0;

  const landed = WHEEL_ORDER[Math.floor(Math.random() * WHEEL_ORDER.length)];
  const nextHistory = room.rouletteHistory.concat(landed).slice(-10);

  broadcastRoom(room, {
    type: "roulette_spin",
    room: room.code,
    landed,
    history: nextHistory,
  });
  broadcastState(room);

  setTimeout(() => {
    room.roulettePhase = "RESULT";
    room.rouletteLanded = landed;
    room.rouletteHistory = nextHistory;
    broadcastState(room);

    setTimeout(() => {
      room.roulettePhase = "BETTING";
      room.rouletteRemSec = ROUND_SECONDS;
      broadcastState(room);
    }, 1500);
  }, 3800);
}

function runBaccaratDeal(room) {
  if (room.phase !== "BETTING") return;
  room.phase = "DEALING";
  room.remSec = 0;
  room.pCards = [];
  room.bCards = [];
  room.outcome = null;
  room.winSide = null;
  broadcastState(room);

  const seq = [
    () => room.pCards.push(drawCard(room)),
    () => room.bCards.push(drawCard(room)),
    () => room.pCards.push(drawCard(room)),
    () => room.bCards.push(drawCard(room)),
  ];

  seq.forEach((fn, idx) => {
    setTimeout(() => {
      fn();
      broadcastState(room);
    }, (idx + 1) * 550);
  });

  setTimeout(() => {
    const pPts = handTotal(room.pCards);
    const bPts = handTotal(room.bCards);
    let delay = 0;

    if (pPts < 8 && bPts < 8) {
      let p3 = null;
      if (pPts <= 5) {
        delay += 650;
        setTimeout(() => {
          p3 = drawCard(room);
          room.pCards.push(p3);
          broadcastState(room);
        }, delay);
      }
      delay += 650;
      setTimeout(() => {
        const curBPts = handTotal(room.bCards);
        if (bankerDrawsThird(curBPts, p3)) {
          room.bCards.push(drawCard(room));
          broadcastState(room);
        }
      }, delay);
    }

    setTimeout(() => {
      const fp = handTotal(room.pCards);
      const fb = handTotal(room.bCards);
      let winner = "T";
      let text = `TIE (P ${fp} : B ${fb})`;
      if (fp > fb) {
        winner = "P";
        text = `PLAYER 승 (P ${fp} : B ${fb})`;
      } else if (fb > fp) {
        winner = "B";
        text = `BANKER 승 (P ${fp} : B ${fb})`;
      }

      const pPair = room.pCards.length >= 2 && room.pCards[0].rank === room.pCards[1].rank;
      const bPair = room.bCards.length >= 2 && room.bCards[0].rank === room.bCards[1].rank;

      room.phase = "RESULT";
      room.winSide = winner;
      room.outcome = text;
      room.history.push(winner);
      if (room.history.length > 20) room.history = room.history.slice(-20);

      broadcastRoom(room, {
        type: "round_result",
        room: room.code,
        winner,
        pPair,
        bPair,
        pPts: fp,
        bPts: fb,
        outcome: text,
      });
      broadcastState(room);

      setTimeout(() => {
        room.phase = "BETTING";
        room.remSec = ROUND_SECONDS;
        room.pCards = [];
        room.bCards = [];
        room.outcome = null;
        room.winSide = null;
        broadcastState(room);
      }, 3000);
    }, delay + 800);
  }, 2600);
}

// 1초마다 모든 방 바카라 & 룰렛 타이머 동기화
setInterval(() => {
  rooms.forEach((room) => {
    if (room.clients.size === 0) return;

    let changed = false;

    if (room.phase === "BETTING") {
      room.remSec = Math.max(0, room.remSec - 1);
      changed = true;
      if (room.remSec === 0) {
        runBaccaratDeal(room);
        return;
      }
    }

    if (room.roulettePhase === "BETTING") {
      room.rouletteRemSec = Math.max(0, room.rouletteRemSec - 1);
      changed = true;
      if (room.rouletteRemSec === 0) {
        runRouletteSpin(room);
        return;
      }
    }

    if (changed) broadcastState(room);
  });
}, 1000);

const server = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("MinjunTech Casino WebSocket Server Running");
});

const wss = new WebSocket.Server({ server });

wss.on("connection", (ws) => {
  let currentRoom = null;
  let player = null;

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "join") {
      if (currentRoom && currentRoom.clients.has(ws)) {
        currentRoom.clients.delete(ws);
        broadcastState(currentRoom);
      }
      currentRoom = getOrCreateRoom(msg.room);
      const slot = currentRoom.nextSlot++;
      player = {
        id: "U" + slot + "_" + Math.random().toString(36).slice(2, 5),
        name: (msg.name || "").trim() || `플레이어${slot}`,
        game: msg.game || "baccarat",
        balance: Number(msg.balance) || 1000000,
        betsSummary: msg.betsSummary || "미배팅",
      };
      currentRoom.clients.set(ws, player);

      ws.send(JSON.stringify({ type: "welcome", id: player.id, name: player.name, room: currentRoom.code }));
      broadcastRoom(currentRoom, { type: "sys", text: `${player.name}님이 입장했습니다.` });
      broadcastState(currentRoom);
    } else if (msg.type === "update_state" && currentRoom && player) {
      if (msg.name) player.name = msg.name.trim();
      if (msg.game) player.game = msg.game;
      if (typeof msg.balance === "number") player.balance = msg.balance;
      if (typeof msg.betsSummary === "string") player.betsSummary = msg.betsSummary;
      broadcastState(currentRoom);
    } else if (msg.type === "deal_now" && currentRoom) {
      if (currentRoom.phase === "BETTING" && currentRoom.remSec > NO_MORE_BETS_LEAD) {
        runBaccaratDeal(currentRoom);
      }
    } else if (msg.type === "chat" && currentRoom && player) {
      const text = String(msg.text || "").trim().slice(0, 140);
      if (!text) return;
      broadcastRoom(currentRoom, {
        type: "chat",
        id: player.id,
        name: player.name,
        text,
      });
    }
  });

  ws.on("close", () => {
    if (currentRoom && currentRoom.clients.has(ws)) {
      const leftName = player ? player.name : "플레이어";
      currentRoom.clients.delete(ws);
      broadcastRoom(currentRoom, { type: "sys", text: `${leftName}님이 퇴장했습니다.` });
      broadcastState(currentRoom);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Casino server listening on port ${PORT}`);
});
