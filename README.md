# sh-ivy Browser Lab

Minimal setup focused on two things:
1. Tiny in-browser server (Service Worker routes under `/tiny/*`).
2. Instant reflection while coding (auto-reload watcher).
3. Bottom session dock attached to local Codex process.

## What changed
- Removed Android-style capability surface.
- Kept a simple store with one app package: `web/apps/sh-ivy`.
- Added `sw.js` so the browser can serve tiny routes directly.

## Use it
1. Start host server:
```bash
python3 dev_server.py
```
2. Open:
- `http://127.0.0.1:8000`
3. In **Tiny Browser Server**:
- Set route `/tiny/hello`, body, and content type.
- Click **Serve Route**.
- Open the shown route URL.

## Codex dock
- There is an always-on input dock pinned at the bottom.
- It moves above the mobile keyboard using `visualViewport`.
- Codex bridge status and response log are inside that same keyboard pane.
- Submitting sends text to `POST /api/codex/send`.
- It continues the latest Codex session via `codex exec resume --last`.

## Viewer-browser mode (what you asked)
- The tiny route now auto-starts in each viewer's own browser tab on load.
- You can share a preconfigured URL:
  - `http://127.0.0.1:8000/?tiny_route=/tiny/demo&tiny_type=text/plain&tiny_body=hello`
- When that page opens, that viewer's service worker creates `/tiny/demo` locally in their browser session.

## Notes
- In-browser server requires secure context (localhost/127.0.0.1 or HTTPS).
- Service worker routes are in-memory and reset when worker restarts.
- Auto-reload watches key files and reloads when changes are detected.
