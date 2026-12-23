# Quick Panel for Telegram

A GNOME Shell extension that puts Telegram in a drop-down panel under the top
bar, like a built-in part of the desktop instead of a separate app window.

Unofficial; not affiliated with Telegram. It shows the official
[Telegram Web](https://web.telegram.org/k/) — the real Telegram, with chats,
groups, channels, media, files and search.

![The panel and message pop-ups](docs/screenshot-ego.png)

## Features

- **Drop-down panel**: click the top bar icon or press <kbd>Super</kbd>+<kbd>T</kbd>;
  click outside or press <kbd>Esc</kbd> to close. The open chat stays as it was.
- **Always connected**: Telegram starts hidden at login and keeps running in the
  background, so notifications arrive without opening anything.
- **Own message pop-ups**: sender picture, name and the latest messages, grouped
  per chat; click to open the chat, or press **Reply** and answer right there.
- **Unread counter** on the top bar icon.
- **Slim title bar** in Telegram's own theme color: keep open, reload, settings.
- Bots' mini apps and video stickers work.
- **Settings for everything**: panel size, position, gap, corner radius,
  transparency, theme, animations, shortcut (with conflict check), closing
  behaviour; pop-up style, size, position, transparency, timeout and more.
  Respects GNOME's *Do Not Disturb*.
- English and Russian interface.

## Screenshots

| Panel under the icon | Reply from a pop-up |
|---|---|
| ![Panel](docs/panel.png) | ![Reply](docs/popup-reply.png) |

| Settings: panel | Settings: notifications |
|---|---|
| ![Panel settings](docs/settings-panel.png) | ![Notification settings](docs/settings-notifications.png) |

Five icons for the top bar:

![Top bar icons](docs/icons.png)

Names and messages in the screenshots are made up.

## Requirements

- GNOME Shell 50 (Ubuntu 26.04 or newer), Wayland
- WebKitGTK for GTK 4: `sudo apt install gir1.2-webkit-6.0`

## Install

From [extensions.gnome.org](https://extensions.gnome.org/extension/12372/quick-panel-for-telegram/) (once approved), or from source:

```bash
git clone https://github.com/Baktybekovich1/telegram-quick-panel.git
cd telegram-quick-panel
./scripts/install.sh
```

The script checks for and offers to install missing packages, installs and
enables the extension. On Wayland, log out and back in once. Settings:
*Extensions* app → *Quick Panel for Telegram* → ⚙.

Remove with `./scripts/uninstall.sh` (it asks before deleting your sign-in).

## How it works

- `extension/extension.js` — the Shell side: top bar button, shortcut, placing
  and animating the panel, closing it on outside clicks, message pop-ups
  (`lib/popups.js`).
- `extension/companion/main.js` — a separate GJS + GTK 4 + WebKitGTK process
  that hosts Telegram Web. The extension starts it with `Meta.WaylandClient`, so
  its window stays out of Alt+Tab, the overview and the dock, and talks to it
  over D-Bus (`org.gtk.Actions` plus a few signals for pop-ups).
- `extension/companion/page-hook.js` — a small script on web.telegram.org only.
  It lets the page start while the panel is hidden, works around WebKitGTK
  problems with stickers and sounds, and passes notifications (title, text,
  picture), the theme color and unused Escape presses to the companion.

## Privacy and security

- Telegram runs in its own WebKit profile
  (`~/.local/share/telegram-quick-panel/`, readable only by you). Nothing is
  sent anywhere except to Telegram itself.
- The panel itself stays on `*.telegram.org`; other links open in your browser.
  Mini apps of bots load from their own sites, inside Telegram's sandboxed frame.
- Camera and microphone requests are denied. Files are only sent when you pick
  them; downloads go to your Downloads folder.
- TLS checks are untouched; nothing runs as root.

## Development

```bash
sudo apt install gir1.2-webkit-6.0 mutter-dev-bin
./scripts/dev-install.sh   # links the source folder as the installed extension
./scripts/run-nested.sh    # a separate GNOME Shell in a window, your session untouched
./scripts/pack.sh          # zip for extensions.gnome.org -> dist/
```

Translations: `po/*.po`, compiled by `scripts/compile-po.py`.

## License

GPL-2.0-or-later. Telegram is a trademark of its owners; this project is not
endorsed by them.
