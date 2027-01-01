# Easy setup: cloud server (no PC, no Termux, no tunnel)

The server runs free on Render. Camera phones and viewers only open links.

## One time (about 10 minutes)

1. Metered TURN (free, no card): metered.ca > sign up > TURN Server > Credentials.
   Make one line like this (put your own USER and PASS):
   [{"urls":["turn:global.relay.metered.ca:80","turn:global.relay.metered.ca:80?transport=tcp","turn:global.relay.metered.ca:443","turns:global.relay.metered.ca:443?transport=tcp"],"username":"USER","credential":"PASS"}]
   Free data is small (500 MB). Watch it in the Metered dashboard.
2. Render: render.com > New > Blueprint > pick this repo > Apply.
   Fill in two values:
   - PIN = 6 or more characters (new one, not shared anywhere)
   - ICE_SERVERS = the line from step 1
3. Render shows your link, for example https://homecam-xxxx.onrender.com

## Every day

- Camera phone (on home Wi-Fi): open `LINK/cam?id=cam1&pin=PIN` (second phone: `cam2`, third: `cam3`). Tap Start Camera.
  Opening this page also wakes the server (wait up to 1 minute).
- Family: open `LINK/view?pin=PIN`. Tap Sound on / Hold to talk.
- Old iPhone: `LINK/legacy?pin=PIN` (video only).

Keep the camera phone plugged in with the screen on (Blackout button saves power).
The free server sleeps after 15 minutes with nobody connected. A camera page that stays open wakes it again.
