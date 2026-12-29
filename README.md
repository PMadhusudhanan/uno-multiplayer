# UNO Multiplayer

A private, invite-only multiplayer UNO game that runs entirely in the browser.
No backend, no accounts, no public room list — the host creates a room and
shares an unguessable invite link; only people with that link can join.

Built for crowds: one room comfortably holds **20+ players** (the deck
auto-scales with extra decks), plus bots the host can add any time.

## How to play

1. **Host:** open the page, enter your name, pick an avatar, tap
   **Create Private Room**.
2. Tap **🔗 Invite** to copy the private invite link and send it to friends
   (WhatsApp, etc.). The link looks like `…/index.html#<random-room-id>`.
3. **Friends:** open the link, enter a name, pick an avatar, tap the big
   **▶ Join Game** button. They land straight in the room.
4. **Host** taps **▶ Start Game** when everyone is in. Playing solo or short
   on people? The host can add bots with **🤖 +1 Bot** / **🤖 +5 Bots** —
   before or during the game. Late joiners are dealt 7 cards and join in
   mid-game automatically.

### Rules (standard UNO)

- Everyone starts with 7 cards. Match the top card by **color, number, or
  symbol**. Wild cards can be played any time — you pick the new color.
- **Skip ⊘** — next player loses their turn.
  **Reverse ⇄** — direction flips (with 2 players it acts as Skip).
  **+2 / Wild +4** — next player draws and loses their turn.
- Can't play? Tap the deck to draw. If the drawn card matches, you may play
  it right away or tap **Pass**. If it doesn't match, your turn passes.
- **30-second turn timer:** if time runs out you auto-draw and pass, so AFK
  players never stall the game.
- First to empty their hand wins the round and scores the points left in
  everyone else's hands (numbers = face value, action cards = 20,
  wilds = 50). Scores carry across rounds; the host taps **Next Round**
  for a rematch.
- Extras: quick chat + emotes (💬 button), sound effects with mute (🔊),
  bouncing **UNO!** badge at one card, confetti for the winner.
- Your name, avatar, and seat are remembered on your device — if you reload
  or your connection drops, reopen the same invite link and you get your
  hand and seat back.

## Deploy on GitHub Pages (free)

The game is three static files (`index.html`, `style.css`, `app.js`) with
relative paths, so it works from any subpath.

1. Create a new GitHub repository (public or private-with-Pages) and push
   these files to it:
   ```bash
   git init
   git add index.html style.css app.js README.md .nojekyll
   git commit -m "UNO Multiplayer"
   git branch -M main
   git remote add origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```
2. On GitHub open **Settings → Pages**.
3. Under **Build and deployment**, set **Source: Deploy from a branch**,
   **Branch: `main`**, folder **`/ (root)`**, then **Save**.
4. After a minute your game is live at
   `https://<you>.github.io/<repo>/`. Open it, create a room, and share the
   invite link.

The included `.nojekyll` file stops GitHub Pages from processing the site
with Jekyll (not needed here, and it avoids surprises).

Prefer a single file? `uno-single.html` (in the parent folder of this
project) has all CSS/JS inlined — it can be hosted anywhere or opened
directly. It still needs internet for the PeerJS library and connections.

## How it works

- **PeerJS (WebRTC)** connects browsers directly to each other using the
  free public PeerJS broker for introductions only. There is no game server.
- The **host's browser is authoritative**: it runs the full game state,
  validates every move, runs the bots and the turn timer, and sends each
  player a snapshot containing the public state plus **only their own
  hand** (everyone else is just a card count). Guests only send intents
  ("play card X", "draw", "pass", chat) — they can't forge moves or see
  other hands.
- The room id in the invite link is a long random string, and there is no
  room directory anywhere, so rooms are private by design.

## Limitations

- **The host must stay online** with the tab open for the whole game. If
  the host leaves or loses connection, the room ends and guests see a
  "Host disconnected" message. (If the host reloads the page on the same
  device, reopening the room link offers **Resume Room (Host)** and
  restores the game; guests then rejoin with the same link.)
- Connections are peer-to-peer WebRTC. It works on most home/mobile
  networks, but strict NATs/firewalls (some office/school networks) can
  block it. **Test with two real phones on different networks** (e.g. one
  on Wi-Fi, one on mobile data) before a big game night.
- Everyone needs internet: the PeerJS library loads from a CDN and the
  broker introduces players to each other.
- Very large rooms (20+) mean the host's phone sends a snapshot to every
  guest on each move — fine on normal connections, but the host device
  does the most work, so a stable connection for the host matters most.
