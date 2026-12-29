'use strict';
/* UNO Multiplayer — host-authoritative game over PeerJS (WebRTC).
   The host runs the full game state and validates every move.
   Guests only send intents and receive a snapshot containing
   public state plus their own hand. Bots run on the host. */

/* ================= Pure game logic (also tested in Node) ================= */

var COLORS = ['red', 'yellow', 'green', 'blue'];
var TURN_SECONDS = 30;

function decksForPlayers(playerCount) {
  // One 108-card deck serves ~10 players; scale up for crowds (20+ -> 2 decks).
  return Math.max(1, Math.ceil((playerCount * 7 + 30) / 100));
}

function buildDeck(numDecks, startId) {
  var cards = [];
  var id = startId || 0;
  for (var d = 0; d < numDecks; d++) {
    COLORS.forEach(function (color) {
      cards.push({ id: id++, color: color, type: 'number', value: 0 });
      for (var v = 1; v <= 9; v++) {
        cards.push({ id: id++, color: color, type: 'number', value: v });
        cards.push({ id: id++, color: color, type: 'number', value: v });
      }
      ['skip', 'reverse', 'draw2'].forEach(function (type) {
        cards.push({ id: id++, color: color, type: type, value: null });
        cards.push({ id: id++, color: color, type: type, value: null });
      });
    });
    for (var w = 0; w < 4; w++) {
      cards.push({ id: id++, color: 'wild', type: 'wild', value: null });
      cards.push({ id: id++, color: 'wild', type: 'wild4', value: null });
    }
  }
  return { cards: cards, nextId: id };
}

function shuffle(arr, rng) {
  rng = rng || Math.random;
  for (var i = arr.length - 1; i > 0; i--) {
    var j = Math.floor(rng() * (i + 1));
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

function createState(rng) {
  return {
    players: [], deck: [], discard: [], currentColor: null,
    direction: 1, turnIndex: 0, phase: 'lobby', // lobby | playing | roundEnd
    hasDrawn: false, drawnCardId: null, winnerId: null, round: 0,
    lastEvent: '', nextCardId: 0, rng: rng || Math.random
  };
}

function findPlayer(state, playerId) {
  for (var i = 0; i < state.players.length; i++) {
    if (state.players[i].id === playerId) return state.players[i];
  }
  return null;
}

function topCard(state) {
  return state.discard.length ? state.discard[state.discard.length - 1] : null;
}

function ensureDeck(state, needed) {
  if (state.deck.length >= needed) return;
  if (state.discard.length > 1) {
    var top = state.discard.pop();
    state.deck = state.deck.concat(shuffle(state.discard, state.rng));
    state.discard = [top];
  }
  while (state.deck.length < needed) {
    // Very large crowd exhausted the shoe: shuffle in a fresh deck.
    var built = buildDeck(1, state.nextCardId);
    state.nextCardId = built.nextId;
    state.deck = state.deck.concat(shuffle(built.cards, state.rng));
  }
}

function drawCards(state, player, count) {
  ensureDeck(state, count);
  var drawn = state.deck.splice(0, count);
  player.hand = player.hand.concat(drawn);
  return drawn;
}

function addPlayer(state, info) {
  var existing = findPlayer(state, info.id);
  if (existing) {
    existing.name = info.name || existing.name;
    existing.avatar = info.avatar || existing.avatar;
    existing.connected = true;
    return { player: existing, rejoined: true };
  }
  var player = {
    id: info.id, name: info.name || 'Player', avatar: info.avatar || '😀',
    isBot: !!info.isBot, connected: true, hand: [], score: 0, wins: 0
  };
  state.players.push(player);
  if (state.phase === 'playing') {
    drawCards(state, player, 7); // late joiners are dealt in mid-game
    state.lastEvent = player.name + ' joined mid-game!';
  } else {
    state.lastEvent = player.name + ' joined the room';
  }
  return { player: player, rejoined: false };
}

function startRound(state) {
  if (state.players.length < 2) return { ok: false, error: 'Need at least 2 players (add a bot!)' };
  var built = buildDeck(decksForPlayers(state.players.length), state.nextCardId);
  state.nextCardId = built.nextId;
  state.deck = shuffle(built.cards, state.rng);
  state.discard = [];
  state.players.forEach(function (p) { p.hand = []; });
  for (var r = 0; r < 7; r++) {
    state.players.forEach(function (p) { p.hand.push(state.deck.pop()); });
  }
  // Flip a starter; keep flipping until it is a plain number card.
  var starter = state.deck.pop();
  var guard = 0;
  while (starter.type !== 'number' && guard++ < 200) {
    state.deck.unshift(starter);
    starter = state.deck.pop();
  }
  state.discard.push(starter);
  state.currentColor = starter.color;
  state.direction = 1;
  state.round += 1;
  state.turnIndex = (state.round - 1) % state.players.length;
  state.phase = 'playing';
  state.hasDrawn = false;
  state.drawnCardId = null;
  state.winnerId = null;
  state.lastEvent = 'Round ' + state.round + ' started!';
  return { ok: true };
}

function isPlayable(card, top, currentColor) {
  if (!card || !top) return false;
  if (card.color === 'wild') return true;
  if (card.color === currentColor) return true;
  if (card.type === 'number' && top.type === 'number' && card.value === top.value) return true;
  if (card.type !== 'number' && card.type === top.type) return true;
  return false;
}

function cardPoints(card) {
  if (card.type === 'number') return card.value;
  if (card.type === 'wild' || card.type === 'wild4') return 50;
  return 20; // skip, reverse, draw2
}

function handPoints(hand) {
  return hand.reduce(function (sum, c) { return sum + cardPoints(c); }, 0);
}

function advance(state, steps) {
  var n = state.players.length;
  state.turnIndex = ((state.turnIndex + state.direction * steps) % n + n) % n;
  state.hasDrawn = false;
  state.drawnCardId = null;
}

function currentPlayer(state) {
  return state.players[state.turnIndex] || null;
}

function applyPlay(state, playerId, cardId, chosenColor) {
  if (state.phase !== 'playing') return { ok: false, error: 'Game is not running' };
  var player = currentPlayer(state);
  if (!player || player.id !== playerId) return { ok: false, error: 'Not your turn' };
  var idx = -1;
  for (var i = 0; i < player.hand.length; i++) {
    if (player.hand[i].id === cardId) { idx = i; break; }
  }
  if (idx === -1) return { ok: false, error: 'Card not in your hand' };
  var card = player.hand[idx];
  if (state.hasDrawn && cardId !== state.drawnCardId) {
    return { ok: false, error: 'You can only play the card you drew, or pass' };
  }
  if (!isPlayable(card, topCard(state), state.currentColor)) {
    return { ok: false, error: 'That card does not match' };
  }
  if (card.color === 'wild' && COLORS.indexOf(chosenColor) === -1) {
    return { ok: false, error: 'Pick a color' };
  }

  player.hand.splice(idx, 1);
  state.discard.push(card);
  state.currentColor = card.color === 'wild' ? chosenColor : card.color;
  state.hasDrawn = false;
  state.drawnCardId = null;

  var n = state.players.length;
  var nextIdx = ((state.turnIndex + state.direction) % n + n) % n;
  var next = state.players[nextIdx];
  var event = player.name + ' played ' + describeCard(card);
  if (card.color === 'wild') event += ' → ' + state.currentColor;

  if (card.type === 'draw2') {
    drawCards(state, next, 2);
    event += ' · ' + next.name + ' draws 2';
  } else if (card.type === 'wild4') {
    drawCards(state, next, 4);
    event += ' · ' + next.name + ' draws 4';
  }

  if (player.hand.length === 0) {
    var gained = 0;
    state.players.forEach(function (p) { if (p !== player) gained += handPoints(p.hand); });
    player.score += gained;
    player.wins += 1;
    state.phase = 'roundEnd';
    state.winnerId = player.id;
    state.lastEvent = '🏆 ' + player.name + ' wins the round! +' + gained + ' points';
    return { ok: true, won: true, gained: gained, card: card };
  }
  if (player.hand.length === 1) event += ' · UNO!';

  if (card.type === 'skip') {
    event += ' · ' + next.name + ' is skipped';
    advance(state, 2);
  } else if (card.type === 'reverse') {
    state.direction *= -1;
    event += ' · direction reversed';
    advance(state, n === 2 ? 2 : 1); // with 2 players reverse acts as skip
  } else if (card.type === 'draw2' || card.type === 'wild4') {
    advance(state, 2); // victim draws and loses their turn
  } else {
    advance(state, 1);
  }
  state.lastEvent = event;
  return { ok: true, card: card };
}

function applyDraw(state, playerId) {
  if (state.phase !== 'playing') return { ok: false, error: 'Game is not running' };
  var player = currentPlayer(state);
  if (!player || player.id !== playerId) return { ok: false, error: 'Not your turn' };
  if (state.hasDrawn) return { ok: false, error: 'Already drew this turn' };
  var drawn = drawCards(state, player, 1)[0];
  if (isPlayable(drawn, topCard(state), state.currentColor)) {
    state.hasDrawn = true;
    state.drawnCardId = drawn.id;
    state.lastEvent = player.name + ' drew a card';
    return { ok: true, drawn: drawn, playable: true };
  }
  state.lastEvent = player.name + ' drew and passed';
  advance(state, 1);
  return { ok: true, drawn: drawn, playable: false };
}

function applyPass(state, playerId) {
  if (state.phase !== 'playing') return { ok: false, error: 'Game is not running' };
  var player = currentPlayer(state);
  if (!player || player.id !== playerId) return { ok: false, error: 'Not your turn' };
  if (!state.hasDrawn) return { ok: false, error: 'Draw first, then you may pass' };
  state.lastEvent = player.name + ' passed';
  advance(state, 1);
  return { ok: true };
}

/* AFK / timer expiry: draw (and pass), or pass if already drew. */
function applyTimeout(state) {
  if (state.phase !== 'playing') return { ok: false };
  var player = currentPlayer(state);
  if (!player) return { ok: false };
  if (state.hasDrawn) {
    state.lastEvent = '⏰ ' + player.name + ' ran out of time and passed';
    advance(state, 1);
    return { ok: true, action: 'pass' };
  }
  var drawn = drawCards(state, player, 1)[0];
  state.lastEvent = '⏰ ' + player.name + ' ran out of time, drew a card and passed';
  advance(state, 1);
  return { ok: true, action: 'draw', drawn: drawn };
}

function describeCard(card) {
  if (card.type === 'number') return card.color + ' ' + card.value;
  if (card.type === 'skip') return card.color + ' Skip ⊘';
  if (card.type === 'reverse') return card.color + ' Reverse ⇄';
  if (card.type === 'draw2') return card.color + ' +2';
  if (card.type === 'wild') return 'Wild';
  if (card.type === 'wild4') return 'Wild +4';
  return card.type;
}

function bestColorFor(hand) {
  var counts = { red: 0, yellow: 0, green: 0, blue: 0 };
  hand.forEach(function (c) { if (counts[c.color] !== undefined) counts[c.color]++; });
  var best = 'red';
  COLORS.forEach(function (c) { if (counts[c] > counts[best]) best = c; });
  return best;
}

function botChoose(state, player) {
  var top = topCard(state);
  if (state.hasDrawn) {
    var drawn = null;
    player.hand.forEach(function (c) { if (c.id === state.drawnCardId) drawn = c; });
    if (drawn && isPlayable(drawn, top, state.currentColor)) {
      return { action: 'play', cardId: drawn.id, color: bestColorFor(player.hand) };
    }
    return { action: 'pass' };
  }
  var playable = player.hand.filter(function (c) {
    return isPlayable(c, top, state.currentColor);
  });
  if (!playable.length) return { action: 'draw' };
  // Prefer action cards, save wilds for later, shed high numbers.
  playable.sort(function (a, b) {
    var rank = function (c) {
      if (c.type === 'wild4') return 0;
      if (c.type === 'wild') return 1;
      if (c.type === 'number') return 2 + c.value / 100;
      return 4;
    };
    return rank(b) - rank(a);
  });
  var pick = playable[0];
  // Small chance to hold a wild even if it is the only option is never useful; always play.
  return { action: 'play', cardId: pick.id, color: bestColorFor(player.hand) };
}

/* Snapshot for one viewer: public state + ONLY their own hand. */
function snapshotFor(state, viewerId, extra) {
  var turn = currentPlayer(state);
  var me = findPlayer(state, viewerId);
  var snap = {
    type: 'state',
    phase: state.phase,
    round: state.round,
    direction: state.direction,
    currentColor: state.currentColor,
    topCard: topCard(state),
    deckCount: state.deck.length,
    turnPlayerId: turn ? turn.id : null,
    winnerId: state.winnerId,
    lastEvent: state.lastEvent,
    players: state.players.map(function (p) {
      return {
        id: p.id, name: p.name, avatar: p.avatar, isBot: p.isBot,
        connected: p.connected, cardCount: p.hand.length,
        score: p.score, wins: p.wins, isTurn: !!turn && p.id === turn.id
      };
    }),
    hand: me ? me.hand.slice() : [],
    hasDrawn: !!(turn && turn.id === viewerId && state.hasDrawn),
    drawnCardId: (turn && turn.id === viewerId) ? state.drawnCardId : null
  };
  if (extra) {
    Object.keys(extra).forEach(function (k) { snap[k] = extra[k]; });
  }
  return snap;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    COLORS: COLORS, TURN_SECONDS: TURN_SECONDS,
    decksForPlayers: decksForPlayers, buildDeck: buildDeck, shuffle: shuffle,
    createState: createState, addPlayer: addPlayer, startRound: startRound,
    isPlayable: isPlayable, cardPoints: cardPoints, handPoints: handPoints,
    applyPlay: applyPlay, applyDraw: applyDraw, applyPass: applyPass,
    applyTimeout: applyTimeout, botChoose: botChoose, snapshotFor: snapshotFor,
    topCard: topCard, currentPlayer: currentPlayer, findPlayer: findPlayer,
    describeCard: describeCard, bestColorFor: bestColorFor
  };
}

/* ================= Browser app ================= */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
(function () {
  'use strict';

  var AVATARS = ['😀','😎','🦊','🐼','🦁','🐸','🤖','👾','🦄','🐙','🔥','⚡','🌟','🎮','🍕','🚀'];
  var BOT_NAMES = ['Robo','Pixel','Turbo','Nova','Echo','Bolt','Ziggy','Momo','Kiki','Rex',
    'Luna','Orion','Pepper','Sushi','Vega','Coco','Dash','Ivy','Juno','Milo','Nina','Omar','Pip','Rhea'];
  var QUICK_CHAT = ['Nice! 👍','UNO! 😱','Hurry up! ⏰','Good luck! 🍀','Oops! 🙈','+4 incoming… 😈','Rematch? 🔁','GG! 🎉'];
  var EMOTES = ['😂','😱','🔥','👏','😭','😎','🤔','🎉','❤️','👍'];

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
    });
  }
  function randomId(len) {
    var chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    var out = '';
    var buf = new Uint8Array(len);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(buf);
    else for (var i = 0; i < len; i++) buf[i] = Math.floor(Math.random() * 256);
    for (var j = 0; j < len; j++) out += chars[buf[j] % chars.length];
    return out;
  }
  function store(key, val) {
    try {
      if (val === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, val);
    } catch (e) { return null; }
  }

  /* ---- Identity (remembered across reloads) ---- */
  var myId = store('uno_playerId');
  if (!myId) { myId = 'p-' + randomId(14); store('uno_playerId', myId); }
  var myName = store('uno_name') || '';
  var myAvatar = store('uno_avatar') || AVATARS[Math.floor(Math.random() * AVATARS.length)];
  var muted = store('uno_muted') === '1';

  var isHost = false;
  var roomId = (location.hash || '').replace(/^#/, '').trim();
  var peer = null;
  var hostConn = null;              // guest -> host connection
  var guestConns = {};              // host: playerId -> connection
  var state = null;                 // host-only authoritative state
  var snap = null;                  // latest snapshot for rendering
  var joined = false;
  var prevHandIds = {};
  var prevTopId = null;
  var prevTurnId = null;
  var prevEvent = '';
  var shownWinRound = -1;
  var pendingWild = null;           // {cardId, el}
  var chatUnread = 0;
  var turnDeadline = 0;             // host: authoritative; guest: local estimate
  var lastTurnKey = '';
  var botTimer = null;
  var toastTimer = null;

  /* ---- Sound (synthesized, no audio files) ---- */
  var audioCtx = null;
  function tone(freq, at, dur, type, vol) {
    if (muted) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var o = audioCtx.createOscillator();
      var g = audioCtx.createGain();
      o.type = type || 'sine';
      o.frequency.value = freq;
      var t = audioCtx.currentTime + (at || 0);
      g.gain.setValueAtTime(vol || 0.12, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + (dur || 0.15));
      o.connect(g); g.connect(audioCtx.destination);
      o.start(t); o.stop(t + (dur || 0.15) + 0.02);
    } catch (e) { /* audio unavailable */ }
  }
  function sfx(name) {
    if (name === 'play') { tone(520, 0, .12, 'triangle'); tone(780, .07, .14, 'triangle'); }
    else if (name === 'draw') tone(320, 0, .12, 'sine', .09);
    else if (name === 'uno') { tone(660, 0, .13, 'square', .06); tone(880, .11, .13, 'square', .06); tone(1175, .22, .22, 'square', .06); }
    else if (name === 'win') [523, 659, 784, 1047, 1319].forEach(function (f, i) { tone(f, i * .13, .3, 'triangle', .13); });
    else if (name === 'turn') tone(990, 0, .16, 'sine', .1);
    else if (name === 'chat') tone(740, 0, .07, 'sine', .05);
    else if (name === 'error') tone(170, 0, .2, 'sawtooth', .06);
    else if (name === 'join') { tone(587, 0, .1, 'triangle'); tone(880, .09, .14, 'triangle'); }
  }

  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 2600);
  }

  /* ---- Home screen ---- */
  var nameInput = $('nameInput');
  nameInput.value = myName;
  nameInput.addEventListener('input', function () {
    myName = nameInput.value.trim();
    store('uno_name', myName);
  });
  var picker = $('avatarPicker');
  AVATARS.forEach(function (a) {
    var b = document.createElement('button');
    b.className = 'avatar-opt' + (a === myAvatar ? ' selected' : '');
    b.textContent = a;
    b.setAttribute('role', 'radio');
    b.addEventListener('click', function () {
      myAvatar = a;
      store('uno_avatar', a);
      picker.querySelectorAll('.avatar-opt').forEach(function (x) {
        x.classList.toggle('selected', x.textContent === a);
      });
      tone(700, 0, .08, 'triangle', .07);
    });
    picker.appendChild(b);
  });

  var savedHost = null;
  try { savedHost = JSON.parse(store('uno_hostRoom') || 'null'); } catch (e) { savedHost = null; }
  var resumeAsHost = !!(roomId && savedHost && savedHost.roomId === roomId);

  if (roomId) {
    var joinBtn = $('joinBtn');
    joinBtn.classList.remove('hidden');
    joinBtn.textContent = resumeAsHost ? '▶  Resume Room (Host)' : '▶  Join Game';
    $('homeHint').textContent = resumeAsHost
      ? 'You hosted this room on this device. Resume to restore the game for everyone.'
      : 'You were invited to a private UNO room. Tap Join Game to take your seat.';
    $('createBtn').textContent = 'Create a different room';
  }

  function ensureName() {
    myName = nameInput.value.trim();
    if (!myName) {
      myName = 'Player ' + randomId(3).toUpperCase();
      nameInput.value = myName;
    }
    store('uno_name', myName);
    store('uno_avatar', myAvatar);
  }
  function peerAvailable() {
    if (typeof Peer === 'undefined') {
      $('homeStatus').textContent = 'Could not load the connection library. Check your internet and reload.';
      return false;
    }
    return true;
  }

  $('createBtn').addEventListener('click', function () {
    if (!peerAvailable()) return;
    ensureName();
    roomId = randomId(18);
    history.replaceState(null, '', '#' + roomId);
    startHost(false);
  });
  $('joinBtn').addEventListener('click', function () {
    if (!peerAvailable()) return;
    ensureName();
    if (resumeAsHost) startHost(true);
    else startGuest();
  });

  function inviteLink() {
    return location.href.split('#')[0] + '#' + roomId;
  }
  function showGame() {
    $('homeScreen').classList.add('hidden');
    $('gameScreen').classList.remove('hidden');
    $('inviteLink').value = inviteLink();
    if (isHost) $('inviteBar').classList.remove('hidden');
    updateSoundBtn();
  }
  function copyInvite() {
    var link = inviteLink();
    $('inviteBar').classList.remove('hidden');
    $('inviteLink').value = link;
    function done() { toast('🔗 Invite link copied — send it to your friends!'); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(done, function () {
        $('inviteLink').select(); document.execCommand('copy'); done();
      });
    } else {
      $('inviteLink').select(); document.execCommand('copy'); done();
    }
  }
  $('copyLinkBtn').addEventListener('click', copyInvite);
  $('copyLinkBtn2').addEventListener('click', copyInvite);

  function updateSoundBtn() { $('soundBtn').textContent = muted ? '🔇' : '🔊'; }
  $('soundBtn').addEventListener('click', function () {
    muted = !muted;
    store('uno_muted', muted ? '1' : '0');
    updateSoundBtn();
    if (!muted) sfx('chat');
  });

  /* ================= Host ================= */
  function hostPeerId() { return 'uno-room-' + roomId; }

  function startHost(restore) {
    isHost = true;
    $('homeStatus').textContent = restore ? 'Restoring your room…' : 'Creating your private room…';
    if (restore && savedHost && savedHost.state) {
      state = savedHost.state;
      state.rng = Math.random;
      var me = findPlayer(state, myId);
      if (me) { me.name = myName; me.avatar = myAvatar; me.connected = true; }
      else addPlayer(state, { id: myId, name: myName, avatar: myAvatar });
      state.players.forEach(function (p) { if (!p.isBot && p.id !== myId) p.connected = false; });
    } else {
      state = createState();
      addPlayer(state, { id: myId, name: myName, avatar: myAvatar });
    }
    peer = new Peer(hostPeerId());
    peer.on('open', function () {
      joined = true;
      showGame();
      toast('🎉 Room ready! Copy the invite link and share it.');
      afterStateChange(true);
    });
    peer.on('connection', function (conn) { setupGuestConn(conn); });
    peer.on('disconnected', function () { try { peer.reconnect(); } catch (e) {} });
    peer.on('error', function (err) {
      if (err && err.type === 'unavailable-id' && !restore) {
        // Random id collision (extremely unlikely): pick a fresh room id.
        roomId = randomId(18);
        history.replaceState(null, '', '#' + roomId);
        try { peer.destroy(); } catch (e) {}
        startHost(false);
      } else if (err && err.type === 'unavailable-id' && restore) {
        $('homeStatus').textContent = 'That room is already live in another tab. Close the other tab, then reload.';
      } else {
        $('homeStatus').textContent = 'Connection problem (' + (err && err.type || 'unknown') + '). Check internet and reload.';
      }
    });
    setInterval(hostTick, 250);
  }

  function saveHostState() {
    if (!isHost || !state) return;
    try {
      var copy = JSON.parse(JSON.stringify(state, function (k, v) {
        return k === 'rng' ? undefined : v;
      }));
      store('uno_hostRoom', JSON.stringify({ roomId: roomId, state: copy }));
    } catch (e) { /* storage full/unavailable: game continues in memory */ }
  }

  function setupGuestConn(conn) {
    var playerId = null;
    conn.on('data', function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'join') {
        playerId = String(msg.playerId || ('p-' + randomId(10)));
        var name = String(msg.name || 'Player').slice(0, 16);
        var avatar = AVATARS.indexOf(msg.avatar) !== -1 ? msg.avatar : '😀';
        var res = addPlayer(state, { id: playerId, name: name, avatar: avatar });
        guestConns[playerId] = conn;
        sendTo(playerId, { type: 'welcome' });
        systemChat(res.rejoined ? name + ' reconnected' : name + ' joined the room');
        sfx('join');
        afterStateChange();
      } else if (playerId) {
        handleIntent(playerId, msg);
      }
    });
    conn.on('close', function () {
      if (playerId && guestConns[playerId] === conn) {
        delete guestConns[playerId];
        var p = findPlayer(state, playerId);
        if (p) {
          p.connected = false;
          systemChat(p.name + ' disconnected (seat kept for reconnect)');
          afterStateChange();
        }
      }
    });
    conn.on('error', function () { /* close handler covers cleanup */ });
  }

  function sendTo(playerId, msg) {
    if (playerId === myId) { onHostMessage(msg); return; }
    var conn = guestConns[playerId];
    if (conn && conn.open) { try { conn.send(msg); } catch (e) {} }
  }
  function broadcast(msg) {
    Object.keys(guestConns).forEach(function (pid) { sendTo(pid, msg); });
    onHostMessage(msg);
  }
  function onHostMessage(msg) {
    // Host receives its own broadcasts locally (chat, fx, errors).
    if (msg.type === 'chat') appendChat(msg);
    else if (msg.type === 'fx') sfx(msg.fx);
    else if (msg.type === 'error') { toast(msg.message); sfx('error'); }
  }

  function broadcastState() {
    var endsIn = state.phase === 'playing' ? Math.max(0, turnDeadline - Date.now()) : 0;
    Object.keys(guestConns).forEach(function (pid) {
      var conn = guestConns[pid];
      if (conn && conn.open) {
        try { conn.send(snapshotFor(state, pid, { isHost: false, turnEndsInMs: endsIn })); } catch (e) {}
      }
    });
    render(snapshotFor(state, myId, { isHost: true, turnEndsInMs: endsIn }));
    saveHostState();
  }

  function afterStateChange(forceTimer) {
    if (!isHost || !state) return;
    var turn = currentPlayer(state);
    var key = state.phase + '|' + state.round + '|' + (turn ? turn.id : '') + '|' + state.hasDrawn;
    if (state.phase === 'playing' && (forceTimer || key !== lastTurnKey)) {
      turnDeadline = Date.now() + TURN_SECONDS * 1000;
    }
    lastTurnKey = key;
    broadcastState();
    scheduleBot();
  }

  function scheduleBot() {
    if (!isHost || !state || state.phase !== 'playing') return;
    var turn = currentPlayer(state);
    if (!turn || !turn.isBot) return;
    clearTimeout(botTimer);
    var expectedKey = lastTurnKey + '|' + turn.hand.length;
    botTimer = setTimeout(function () {
      if (!state || state.phase !== 'playing') return;
      var now = currentPlayer(state);
      if (!now || now.id !== turn.id) return;
      if (lastTurnKey + '|' + now.hand.length !== expectedKey) { scheduleBot(); return; }
      var move = botChoose(state, now);
      if (move.action === 'play') handleIntent(now.id, { type: 'play', cardId: move.cardId, color: move.color });
      else if (move.action === 'draw') handleIntent(now.id, { type: 'draw' });
      else handleIntent(now.id, { type: 'pass' });
    }, 900 + Math.random() * 800);
  }

  function hostTick() {
    if (!isHost || !state || state.phase !== 'playing') return;
    if (Date.now() >= turnDeadline) {
      var turn = currentPlayer(state);
      if (turn && turn.isBot) { turnDeadline = Date.now() + TURN_SECONDS * 1000; scheduleBot(); return; }
      applyTimeout(state);
      broadcast({ type: 'fx', fx: 'draw' });
      afterStateChange();
    }
  }

  function handleIntent(playerId, msg) {
    if (!isHost || !state) return;
    var player = findPlayer(state, playerId);
    if (!player) return;
    if (msg.type === 'play') {
      var res = applyPlay(state, playerId, msg.cardId, msg.color);
      if (!res.ok) { sendTo(playerId, { type: 'error', message: res.error }); return; }
      if (res.won) broadcast({ type: 'fx', fx: 'win' });
      else if (player.hand.length === 1) broadcast({ type: 'fx', fx: 'uno' });
      else broadcast({ type: 'fx', fx: 'play' });
      afterStateChange();
    } else if (msg.type === 'draw') {
      var d = applyDraw(state, playerId);
      if (!d.ok) { sendTo(playerId, { type: 'error', message: d.error }); return; }
      broadcast({ type: 'fx', fx: 'draw' });
      afterStateChange();
    } else if (msg.type === 'pass') {
      var p = applyPass(state, playerId);
      if (!p.ok) { sendTo(playerId, { type: 'error', message: p.error }); return; }
      afterStateChange();
    } else if (msg.type === 'chat') {
      var text = String(msg.text || '').slice(0, 120).trim();
      if (!text) return;
      broadcast({ type: 'chat', kind: msg.kind === 'emote' ? 'emote' : 'text',
        name: player.name, avatar: player.avatar, text: text });
    }
  }

  function systemChat(text) {
    broadcast({ type: 'chat', kind: 'system', name: '', avatar: '', text: text });
  }

  /* Host controls */
  function addBots(count) {
    if (!isHost) return;
    for (var i = 0; i < count; i++) {
      var used = {};
      state.players.forEach(function (p) { used[p.name] = true; });
      var name = null;
      for (var j = 0; j < BOT_NAMES.length; j++) {
        var candidate = '🤖 ' + BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)];
        if (!used[candidate]) { name = candidate; break; }
      }
      if (!name) name = '🤖 Bot ' + randomId(3);
      addPlayer(state, {
        id: 'bot-' + randomId(10), name: name,
        avatar: AVATARS[Math.floor(Math.random() * AVATARS.length)], isBot: true
      });
    }
    sfx('join');
    afterStateChange();
  }
  $('addBotBtn').addEventListener('click', function () { addBots(1); });
  $('addBots5Btn').addEventListener('click', function () { addBots(5); });
  function hostStart() {
    if (!isHost) return;
    var res = startRound(state);
    if (!res.ok) { toast(res.error); sfx('error'); return; }
    $('winOverlay').classList.add('hidden');
    broadcast({ type: 'fx', fx: 'play' });
    systemChat('Round ' + state.round + ' started — good luck!');
    afterStateChange(true);
  }
  $('startBtn').addEventListener('click', hostStart);
  $('nextRoundBtn').addEventListener('click', hostStart);
  $('rematchBtn').addEventListener('click', hostStart);

  /* ================= Guest ================= */
  function startGuest() {
    isHost = false;
    $('homeStatus').textContent = 'Connecting to the room…';
    peer = new Peer();
    var joinTimeout = setTimeout(function () {
      if (!joined) {
        $('homeStatus').textContent = 'Could not reach the room. The host may be offline — ask them to open the room, then reload this link.';
      }
    }, 15000);
    peer.on('open', function () {
      hostConn = peer.connect(hostPeerId(), { reliable: true });
      hostConn.on('open', function () {
        hostConn.send({ type: 'join', playerId: myId, name: myName, avatar: myAvatar });
      });
      hostConn.on('data', function (msg) {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'state') {
          if (!joined) { joined = true; clearTimeout(joinTimeout); showGame(); }
          turnDeadline = Date.now() + (msg.turnEndsInMs || 0);
          render(msg);
        } else if (msg.type === 'chat') {
          appendChat(msg);
        } else if (msg.type === 'fx') {
          sfx(msg.fx);
        } else if (msg.type === 'error') {
          toast(msg.message); sfx('error');
        }
      });
      hostConn.on('close', function () {
        if (joined) showFatal('Host disconnected',
          'The host left or lost connection, so this room has ended. Ask the host to reopen the room and send the invite link again.');
      });
      hostConn.on('error', function () { /* peer error handler reports */ });
    });
    peer.on('disconnected', function () { try { peer.reconnect(); } catch (e) {} });
    peer.on('error', function (err) {
      if (err && err.type === 'peer-unavailable') {
        clearTimeout(joinTimeout);
        if (!joined) {
          $('homeStatus').textContent = 'Room not found. The host is offline or the link is wrong. Ask the host to open the room first.';
        } else {
          showFatal('Host disconnected', 'The host went offline, so this room has ended.');
        }
      }
    });
  }

  function showFatal(title, text) {
    $('fatalTitle').textContent = title;
    $('fatalText').textContent = text;
    $('fatalOverlay').classList.remove('hidden');
  }
  $('fatalReloadBtn').addEventListener('click', function () { location.reload(); });

  function sendIntent(msg) {
    if (isHost) { handleIntent(myId, msg); return; }
    if (hostConn && hostConn.open) hostConn.send(msg);
    else toast('Not connected — wait a moment or reload.');
  }

  /* ================= Rendering ================= */
  function cardSymbol(card) {
    if (card.type === 'number') return String(card.value);
    if (card.type === 'skip') return '⊘';
    if (card.type === 'reverse') return '⇄';
    if (card.type === 'draw2') return '+2';
    if (card.type === 'wild') return '✦';
    if (card.type === 'wild4') return '+4';
    return '?';
  }
  function cardEl(card) {
    var el = document.createElement('div');
    el.className = 'card c-' + card.color;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', describeCard(card));
    var sym = cardSymbol(card);
    el.innerHTML =
      '<span class="card-corner tl">' + esc(sym) + '</span>' +
      '<span class="card-oval"><span class="card-symbol">' + esc(sym) + '</span></span>' +
      '<span class="card-corner br">' + esc(sym) + '</span>';
    return el;
  }

  function flyCard(fromEl, card) {
    try {
      var from = fromEl.getBoundingClientRect();
      var to = $('discardPile').getBoundingClientRect();
      var clone = cardEl(card);
      clone.classList.add('fly-card');
      clone.style.left = from.left + 'px';
      clone.style.top = from.top + 'px';
      clone.style.width = from.width + 'px';
      clone.style.height = from.height + 'px';
      document.body.appendChild(clone);
      var dx = to.left + to.width / 2 - (from.left + from.width / 2);
      var dy = to.top + to.height / 2 - (from.top + from.height / 2);
      var anim = clone.animate([
        { transform: 'translate(0,0) rotate(0deg) scale(1)', opacity: 1 },
        { transform: 'translate(' + dx + 'px,' + dy + 'px) rotate(10deg) scale(1)', opacity: 0.95 }
      ], { duration: 380, easing: 'cubic-bezier(.34,1.3,.64,1)' });
      anim.onfinish = function () { clone.remove(); };
      setTimeout(function () { if (clone.parentNode) clone.remove(); }, 600);
    } catch (e) { /* animation is decorative */ }
  }

  function isMyTurn(s) { return s.phase === 'playing' && s.turnPlayerId === myId; }
  function playableNow(s, card) {
    if (!isMyTurn(s)) return false;
    if (s.hasDrawn && card.id !== s.drawnCardId) return false;
    return isPlayable(card, s.topCard, s.currentColor);
  }

  function render(s) {
    snap = s;
    var me = null;
    s.players.forEach(function (p) { if (p.id === myId) me = p; });

    $('playerCount').textContent = '👥 ' + s.players.length;
    var roundInfo = $('roundInfo');
    roundInfo.classList.toggle('hidden', s.round === 0);
    roundInfo.textContent = 'Round ' + Math.max(1, s.round);
    var dir = $('directionInfo');
    dir.classList.toggle('hidden', s.phase !== 'playing');
    dir.textContent = s.direction === 1 ? '↻' : '↺';

    /* Opponents */
    var oppWrap = $('opponents');
    oppWrap.innerHTML = '';
    var turnEl = null;
    s.players.forEach(function (p) {
      if (p.id === myId) return;
      var el = document.createElement('div');
      el.className = 'opp' + (p.isTurn && s.phase === 'playing' ? ' turn' : '') +
        (p.connected ? '' : ' offline');
      var minis = '';
      var shown = Math.min(p.cardCount, 7);
      for (var i = 0; i < shown; i++) minis += '<span class="mini-card"></span>';
      el.innerHTML =
        (s.phase === 'playing' && p.cardCount === 1 ? '<span class="uno-badge">UNO!</span>' : '') +
        '<div class="opp-avatar">' + esc(p.avatar) + '</div>' +
        '<div class="opp-name">' + esc(p.name) + '</div>' +
        '<div class="opp-cards">' + minis + '</div>' +
        '<div class="opp-meta">' + (s.phase === 'lobby' ? 'waiting' :
          p.cardCount + ' card' + (p.cardCount === 1 ? '' : 's')) +
          (p.score ? ' · ' + p.score + ' pts' : '') +
          (p.connected ? '' : ' · offline') + '</div>';
      if (p.isTurn) turnEl = el;
      oppWrap.appendChild(el);
    });
    if (turnEl && s.turnPlayerId !== prevTurnId) {
      turnEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }

    /* Table */
    var banner = $('turnBanner');
    if (s.phase === 'lobby') {
      banner.textContent = 'Waiting to start…';
      banner.className = 'turn-banner';
    } else if (s.phase === 'roundEnd') {
      var winner = null;
      s.players.forEach(function (p) { if (p.id === s.winnerId) winner = p; });
      banner.textContent = winner ? '🏆 ' + winner.name + ' wins!' : 'Round over';
      banner.className = 'turn-banner' + (s.winnerId === myId ? ' mine' : '');
    } else if (isMyTurn(s)) {
      banner.textContent = s.hasDrawn ? 'Play the drawn card or pass' : '✨ Your turn!';
      banner.className = 'turn-banner mine';
      if (prevTurnId !== myId) sfx('turn');
    } else {
      var turnP = null;
      s.players.forEach(function (p) { if (p.id === s.turnPlayerId) turnP = p; });
      banner.textContent = turnP ? turnP.avatar + ' ' + turnP.name + "'s turn" : '';
      banner.className = 'turn-banner';
    }
    prevTurnId = s.turnPlayerId;
    $('eventText').textContent = s.lastEvent || '';
    $('deckCount').textContent = s.deckCount;
    var ci = $('colorIndicator');
    ci.className = 'color-indicator' + (s.currentColor ? ' c-' + s.currentColor : '');
    ci.title = s.currentColor ? 'Current color: ' + s.currentColor : '';

    if (s.topCard && s.topCard.id !== prevTopId) {
      prevTopId = s.topCard.id;
      var slot = $('discardPile');
      slot.innerHTML = '';
      slot.appendChild(cardEl(s.topCard));
    } else if (!s.topCard) {
      $('discardPile').innerHTML = '';
      prevTopId = null;
    }
    $('drawPile').classList.toggle('can-draw', isMyTurn(s) && !s.hasDrawn);

    /* Host controls + hints */
    var showHost = isHost && s.phase !== 'playing';
    $('hostControls').classList.toggle('hidden', !showHost);
    if (showHost) {
      $('startBtn').classList.toggle('hidden', s.phase !== 'lobby');
      $('startBtn').disabled = s.players.length < 2;
      $('nextRoundBtn').classList.toggle('hidden', s.phase !== 'roundEnd');
    }
    var hint = '';
    if (s.phase === 'lobby') {
      hint = isHost
        ? (s.players.length < 2
            ? 'Share the invite link, or add bots to play solo. Start when everyone is in — late joiners can still be dealt in mid-game.'
            : s.players.length + ' players in. Press Start Game when ready!')
        : 'Waiting for the host to start the game…';
    } else if (s.phase === 'playing' && isMyTurn(s) && !s.hand.some(function (c) { return playableNow(s, c); }) && !s.hasDrawn) {
      hint = 'No matching card — tap the deck to draw.';
    }
    $('lobbyHint').textContent = hint;

    /* Scoreboard */
    var sb = $('scoreboard');
    var anyScore = s.players.some(function (p) { return p.score > 0 || p.wins > 0; });
    if ((s.phase === 'roundEnd' || s.phase === 'lobby') && anyScore) {
      sb.classList.remove('hidden');
      sb.innerHTML = '<h3>🏅 Scoreboard</h3>' + scoreRows(s);
    } else {
      sb.classList.add('hidden');
    }

    /* My hand */
    $('myInfo').textContent = (me ? me.avatar + ' ' + me.name : myAvatar + ' ' + myName) +
      (s.phase !== 'lobby' ? ' · ' + s.hand.length + ' cards' : '') +
      (me && me.score ? ' · ' + me.score + ' pts' : '');
    $('myInfo').className = 'my-info' + (isMyTurn(s) ? ' turn' : '');
    $('unoBadgeMe').classList.toggle('hidden', !(s.phase === 'playing' && s.hand.length === 1));
    $('drawBtn').classList.toggle('hidden', !(isMyTurn(s) && !s.hasDrawn));
    $('passBtn').classList.toggle('hidden', !(isMyTurn(s) && s.hasDrawn));

    var colorOrder = { red: 0, yellow: 1, green: 2, blue: 3, wild: 4 };
    var sorted = s.hand.slice().sort(function (a, b) {
      if (colorOrder[a.color] !== colorOrder[b.color]) return colorOrder[a.color] - colorOrder[b.color];
      var av = a.type === 'number' ? a.value : 10;
      var bv = b.type === 'number' ? b.value : 10;
      return av - bv;
    });
    var handEl = $('hand');
    handEl.innerHTML = '';
    if (!sorted.length) {
      var empty = document.createElement('div');
      empty.className = 'hand-empty';
      empty.textContent = s.phase === 'lobby' ? 'Your cards will appear here when the game starts 🃏' : 'No cards!';
      handEl.appendChild(empty);
    }
    var newCount = 0;
    var nowIds = {};
    sorted.forEach(function (card) {
      nowIds[card.id] = true;
      var el = cardEl(card);
      if (!prevHandIds[card.id]) {
        el.classList.add('dealt');
        el.style.animationDelay = Math.min(newCount * 70, 900) + 'ms';
        newCount++;
      }
      if (isMyTurn(s)) {
        el.classList.add(playableNow(s, card) ? 'playable' : 'dim');
      }
      el.addEventListener('click', function () { onCardTap(card, el); });
      handEl.appendChild(el);
    });
    prevHandIds = nowIds;

    /* Win overlay (once per round) */
    if (s.phase === 'roundEnd' && shownWinRound !== s.round) {
      shownWinRound = s.round;
      var w = null;
      s.players.forEach(function (p) { if (p.id === s.winnerId) w = p; });
      $('winEmoji').textContent = s.winnerId === myId ? '🏆' : '🎉';
      $('winTitle').textContent = s.winnerId === myId ? 'You win!' : (w ? w.name + ' wins!' : 'Round over');
      $('winText').textContent = s.lastEvent || '';
      $('winScores').innerHTML = scoreRows(s);
      $('rematchBtn').classList.toggle('hidden', !isHost);
      $('rematchHint').textContent = isHost ? '' : 'Waiting for the host to start the next round…';
      $('winOverlay').classList.remove('hidden');
      if (s.winnerId === myId) confetti();
    }
    if (s.phase === 'playing') $('winOverlay').classList.add('hidden');
  }

  function scoreRows(s) {
    return s.players.slice().sort(function (a, b) { return b.score - a.score; })
      .map(function (p) {
        return '<div class="score-row"><span>' + esc(p.avatar) + ' ' + esc(p.name) +
          (p.wins ? ' · ' + p.wins + ' win' + (p.wins === 1 ? '' : 's') : '') +
          '</span><b>' + p.score + ' pts</b></div>';
      }).join('');
  }

  function confetti() {
    var layer = $('confetti');
    var colors = ['#e53935', '#1e88e5', '#43a047', '#fdd835', '#ab47bc'];
    for (var i = 0; i < 90; i++) {
      var piece = document.createElement('i');
      piece.style.left = Math.random() * 100 + 'vw';
      piece.style.background = colors[i % colors.length];
      piece.style.animationDuration = (2.2 + Math.random() * 1.8) + 's';
      piece.style.animationDelay = (Math.random() * 0.7) + 's';
      piece.style.transform = 'rotate(' + Math.random() * 360 + 'deg)';
      layer.appendChild(piece);
    }
    setTimeout(function () { layer.innerHTML = ''; }, 5200);
  }

  /* ---- Player actions ---- */
  function onCardTap(card, el) {
    if (!snap) return;
    if (!isMyTurn(snap)) { toast('Wait for your turn ⏳'); return; }
    if (!playableNow(snap, card)) {
      toast(snap.hasDrawn ? 'Play the card you drew, or tap Pass' : 'That card does not match');
      sfx('error');
      return;
    }
    if (card.color === 'wild') {
      pendingWild = { cardId: card.id, card: card, el: el };
      $('colorPicker').classList.remove('hidden');
      return;
    }
    flyCard(el, card);
    sendIntent({ type: 'play', cardId: card.id });
  }
  document.querySelectorAll('.color-choice').forEach(function (btn) {
    btn.addEventListener('click', function () {
      $('colorPicker').classList.add('hidden');
      if (!pendingWild) return;
      flyCard(pendingWild.el, pendingWild.card);
      sendIntent({ type: 'play', cardId: pendingWild.cardId, color: btn.getAttribute('data-color') });
      pendingWild = null;
    });
  });
  $('colorCancelBtn').addEventListener('click', function () {
    $('colorPicker').classList.add('hidden');
    pendingWild = null;
  });
  function doDraw() {
    if (!snap || !isMyTurn(snap) || snap.hasDrawn) {
      if (snap && snap.phase === 'playing' && !isMyTurn(snap)) toast('Wait for your turn ⏳');
      return;
    }
    sendIntent({ type: 'draw' });
  }
  $('drawPile').addEventListener('click', doDraw);
  $('drawBtn').addEventListener('click', doDraw);
  $('passBtn').addEventListener('click', function () { sendIntent({ type: 'pass' }); });
  $('winCloseBtn').addEventListener('click', function () { $('winOverlay').classList.add('hidden'); });

  /* ---- Turn timer bar ---- */
  setInterval(function () {
    var bar = $('timerBar');
    if (!snap || snap.phase !== 'playing') { bar.style.width = '100%'; bar.classList.remove('low'); return; }
    var remain = Math.max(0, turnDeadline - Date.now());
    var pct = Math.min(100, remain / (TURN_SECONDS * 1000) * 100);
    bar.style.width = pct + '%';
    bar.classList.toggle('low', remain < 8000);
  }, 200);

  /* ---- Chat ---- */
  var quickWrap = $('quickChat');
  QUICK_CHAT.forEach(function (text) {
    var b = document.createElement('button');
    b.className = 'quick-btn';
    b.textContent = text;
    b.addEventListener('click', function () { sendIntent({ type: 'chat', kind: 'text', text: text }); });
    quickWrap.appendChild(b);
  });
  var emoteWrap = $('emoteRow');
  EMOTES.forEach(function (e) {
    var b = document.createElement('button');
    b.className = 'emote-btn';
    b.textContent = e;
    b.addEventListener('click', function () { sendIntent({ type: 'chat', kind: 'emote', text: e }); });
    emoteWrap.appendChild(b);
  });
  function sendChat() {
    var input = $('chatInput');
    var text = input.value.trim();
    if (!text) return;
    input.value = '';
    sendIntent({ type: 'chat', kind: 'text', text: text });
  }
  $('chatSendBtn').addEventListener('click', sendChat);
  $('chatInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendChat(); });

  function appendChat(msg) {
    var wrap = $('chatMessages');
    var el = document.createElement('div');
    if (msg.kind === 'system') {
      el.className = 'chat-msg system';
      el.textContent = msg.text;
    } else if (msg.kind === 'emote') {
      el.className = 'chat-msg emote';
      el.textContent = msg.text;
      el.title = msg.name;
      floatEmote(msg.text);
    } else {
      el.className = 'chat-msg';
      el.innerHTML = '<span class="who">' + esc(msg.avatar) + ' ' + esc(msg.name) + ':</span> ' + esc(msg.text);
    }
    wrap.appendChild(el);
    while (wrap.children.length > 120) wrap.removeChild(wrap.firstChild);
    wrap.scrollTop = wrap.scrollHeight;
    if ($('chatPanel').classList.contains('hidden') && msg.kind !== 'system') {
      chatUnread++;
      var badge = $('chatBadge');
      badge.textContent = chatUnread > 9 ? '9+' : String(chatUnread);
      badge.classList.remove('hidden');
      sfx('chat');
    }
  }
  function floatEmote(e) {
    var el = document.createElement('div');
    el.className = 'float-emote';
    el.textContent = e;
    el.style.left = (8 + Math.random() * 80) + 'vw';
    $('emoteLayer').appendChild(el);
    setTimeout(function () { el.remove(); }, 2500);
  }
  $('chatToggleBtn').addEventListener('click', function () {
    $('chatPanel').classList.remove('hidden');
    chatUnread = 0;
    $('chatBadge').classList.add('hidden');
    $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
  });
  $('chatCloseBtn').addEventListener('click', function () {
    $('chatPanel').classList.add('hidden');
  });

  window.addEventListener('beforeunload', function () {
    if (isHost) saveHostState();
    try { if (hostConn) hostConn.close(); } catch (e) {}
  });
})();
}
