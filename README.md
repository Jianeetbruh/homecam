# HomeCam

Two Android phones as cameras, live two-way audio on modern devices, and a video-only viewer that runs on an iPhone 4S (iOS 9.3.6).

## Folder structure

```
homecam/
├── package.json
├── server.js
├── .env.example
├── .gitignore
├── README.md
└── public/
    ├── index.html    role selector
    ├── cam.html      camera phone
    ├── view.html     modern viewer (WebRTC)
    └── legacy.html   iPhone 4S viewer (ES5)
```

`certs/` is created on first run. Keep it private.

## Why there are two addresses

| Device | Address | Reason |
|---|---|---|
| Camera phones, modern viewer | `https://PC-IP:3443` | Browsers only allow camera and mic on HTTPS |
| iPhone 4S | `http://PC-IP:3000` | No certificates involved |

## 1. Install and run

Install Node.js 18 or newer on the PC, then in this folder:

```
npm install
node server.js
```

The first `npm install` needs internet. After that everything runs offline. The console prints the exact links to open.

Windows: when the firewall asks, allow Node.js on **Private** networks. Set your home Wi-Fi to "Private" if it is "Public".

## 2. Find the PC's IP address

The server prints it. To check by hand:

- Windows: `ipconfig`, then "IPv4 Address" under your Wi-Fi adapter
- macOS: `ipconfig getifaddr en0`
- Linux: `hostname -I`

It usually looks like `192.168.1.x`. Reserve it in your router's DHCP settings so it does not change.

## 3. Connect the camera phones

All devices must be on the same Wi-Fi (not a guest network).

1. In Chrome open `https://PC-IP:3443/cam?id=cam1` (second phone: `id=cam2`).
2. Chrome warns about the certificate. This is expected, because your own PC made it. Tap **Advanced > Proceed**.
3. Type a label, tap **Start Camera**, allow camera and microphone.
4. Keep the page on screen and the phone plugged in. **Blackout screen** turns it black (double-tap to wake). Do not press the power button or switch apps, as Android will stop the camera.

On the Redmi (MIUI/HyperOS) also set Chrome's battery saver to "No restrictions", and set a long screen timeout in case Wake Lock is not honoured.

## 4. Modern viewer

Open `https://PC-IP:3443/view` and accept the warning.

- **Sound off / on**: hear that camera. It starts muted.
- **Hold to talk**: speak through that phone only, while held.
- **Open mic**: keeps your mic on for that camera.

Use headphones, or keep Sound off while talking, if you hear echo.

## 5. iPhone 4S

1. In Safari open `http://PC-IP:3000/legacy`.
2. Share button > **Add to Home Screen**, then launch from the icon for fullscreen.
3. Set Settings > General > Auto-Lock to **Never** and keep it charging if it is a permanent monitor.

**Stream** (MJPEG) is smoothest. If it freezes, tap **Snapshot**. The FPS button cycles 1/2/3/5/8 in Snapshot mode. Frame rate and size of both modes are set on the camera phone. The resolution setting is a maximum box, so a 4:3 camera at "480x320" sends 427x320.

The 4S gets video only, no sound.

## Settings

Copy `.env.example` to `.env`.

- `PIN=` turns on a login page. Use 6 or more characters. Ten wrong tries block that address for 5 minutes.
- `HTTP_PORT`, `HTTPS_PORT` change the ports.
- `ICE_SERVERS` adds STUN/TURN servers (JSON).

On plain HTTP the PIN and video travel unencrypted on your Wi-Fi. It keeps out casual visitors, not someone capturing traffic.

## Access from outside home

**Never forward these ports on your router, and set a PIN before using any tunnel.**

### Tailscale (recommended)

1. Install Tailscale on the PC, the camera phones and your modern viewer, signed into one account.
2. Restart `node server.js` so the certificate includes the Tailscale IP (starts with `100.`).
3. Open `https://100.x.y.z:3443/view`.

The iPhone 4S cannot run the Tailscale app, so it works on home Wi-Fi only. If camera phones are also at another location and video does not connect, you need a TURN server in `ICE_SERVERS`.

### Cloudflare Tunnel

```
cloudflared tunnel --url http://localhost:3000
```

This gives a public `https://` address with a trusted certificate. Pages, signalling and camera frames pass through it, but **WebRTC live video and audio do not**. Outside your network, `/view` needs a TURN server, for example:

```
ICE_SERVERS=[{"urls":"turn:your-turn-host:3478","username":"user","credential":"pass"}]
```

The iPhone 4S may reject the tunnel's certificate. Treat remote 4S access as unsupported.

## Status API

`GET /api/status` returns, for each camera, `online`, `label`, `hasVideo`, `lastFrameAt` and `frameAgeMs`, plus viewer counts. With a PIN, add `?pin=...`.

## Troubleshooting

| Problem | Fix |
|---|---|
| Devices cannot open the page | Check firewall, same Wi-Fi, and router "AP/client isolation" off |
| "Camera blocked" | Use the `https://` address on port 3443 |
| Certificate warning returns | The PC's IP changed, or the certificate is a year old (delete `certs/`) |
| Viewer stuck on "connecting" | Turn off VPNs on the phones, check AP isolation |
| 4S shows "no video" | The camera page is in the background. Bring it to the front |
