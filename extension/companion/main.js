#!/usr/bin/env -S gjs -m
// Companion process: a borderless GTK4 window hosting the official Telegram Web
// in WebKitGTK. It runs as a separate process from GNOME Shell. The Shell
// extension launches it, positions its window and tells it to show/hide via the
// org.gtk.Actions D-Bus interface that Gtk.Application exports.
//
// Run standalone for debugging:  gjs -m main.js --show   (TGQP_DEBUG=1 for inspector)

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Adw from 'gi://Adw?version=1';
import WebKit from 'gi://WebKit?version=6.0';
import Gettext from 'gettext';
import System from 'system';

import {APP_ID, APP_PATH, SCHEMA_ID, GETTEXT_DOMAIN} from '../lib/constants.js';
import {Notifier} from './notifier.js';

const TELEGRAM_URL = 'https://web.telegram.org/k/';
const APP_NAME = 'Quick Panel for Telegram';
const DEBUG = GLib.getenv('TGQP_DEBUG') === '1';

const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const EXT_DIR = GLib.path_get_dirname(HERE);
const ICON_PATH = GLib.build_filenamev([EXT_DIR, 'icons', 'tgqp-plane-symbolic.svg']);

Gettext.bindtextdomain(GETTEXT_DOMAIN, GLib.build_filenamev([EXT_DIR, 'locale']));
const _ = s => Gettext.dgettext(GETTEXT_DOMAIN, s);

// How long a web notification waits for its title/text/picture from page-hook.js.
const META_WAIT_MS = 600;
const META_TTL_MS = 5000;
// Telegram Web blinks the tab title ("2 notifications" <-> "Telegram Web") every
// second while there are unseen messages; it is steady once they are seen.
const UNREAD_RESET_MS = 2500;
// Longest time the "connecting" screen may cover the page.
const LOADING_MAX_S = 20;

// D-Bus interface of the signals the extension listens to for its pop-ups.
const SIGNAL_IFACE = APP_ID;
const MAX_TRACKED_MESSAGES = 50;

// Runs inside Telegram Web after its notification click opened the chat:
// waits for the message field, types `text` and presses Send. Relies on
// Telegram Web K's markup; returns a status string instead of throwing.
const REPLY_JS = `
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    for (let i = 0; i < 25; i++) {
        const input = document.querySelector(
            '.chat-input .input-message-input[contenteditable="true"]');
        if (input) {
            input.focus();
            if (!document.execCommand('insertText', false, text) ||
                !input.textContent.includes(text)) {
                input.textContent += text;
                input.dispatchEvent(new InputEvent('input',
                    {bubbles: true, inputType: 'insertText', data: text}));
            }
            await sleep(100);
            const send = document.querySelector('.chat-input .btn-send');
            if (!send)
                return 'no-send-button';
            send.click();
            return 'sent';
        }
        await sleep(120);
    }
    return 'no-input';
`;

const AVATAR_RE = /^data:image\/(png|jpe?g|webp|gif|avif|bmp)(?:;[^,;]*)*;base64,([A-Za-z0-9+/=\s]+)$/;

function loadSettings() {
    const source = Gio.SettingsSchemaSource.new_from_directory(
        GLib.build_filenamev([EXT_DIR, 'schemas']),
        Gio.SettingsSchemaSource.get_default(), false);
    return new Gio.Settings({settings_schema: source.lookup(SCHEMA_ID, false)});
}

function ensurePrivateDir(path) {
    GLib.mkdir_with_parents(path, 0o700);
    // mkdir_with_parents does not change an existing dir's mode.
    Gio.File.new_for_path(path).set_attribute_uint32('unix::mode', 0o700,
        Gio.FileQueryInfoFlags.NONE, null);
    return path;
}

function readTextFile(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return new TextDecoder().decode(bytes);
}

function parseUri(uri) {
    try {
        return GLib.Uri.parse(uri, GLib.UriFlags.NONE);
    } catch {
        return null;
    }
}

// Pages the panel itself may navigate to. Everything else goes to the browser.
function isInternal(uri) {
    const u = parseUri(uri);
    if (!u)
        return false;
    const scheme = u.get_scheme();
    if (scheme === 'about' || scheme === 'blob' || scheme === 'data')
        return true;
    if (scheme !== 'https')
        return false;
    const host = u.get_host() ?? '';
    return host === 'telegram.org' || host.endsWith('.telegram.org');
}

function uniqueDownloadPath(suggested) {
    const dir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ??
        GLib.get_home_dir();
    let name = GLib.path_get_basename(suggested || 'download');
    if (name === '.' || name === '..' || name === '/')
        name = 'download';
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let path = GLib.build_filenamev([dir, name]);
    for (let i = 1; GLib.file_test(path, GLib.FileTest.EXISTS); i++)
        path = GLib.build_filenamev([dir, `${stem} (${i})${ext}`]);
    return path;
}

class Companion {
    constructor() {
        this._app = new Adw.Application({
            application_id: APP_ID,
            flags: Gio.ApplicationFlags.DEFAULT_FLAGS,
        });
        this._app.add_main_option('show', 0, GLib.OptionFlags.NONE,
            GLib.OptionArg.NONE, 'Show the panel right away', null);
        this._app.connect('handle-local-options', (_a, opts) => {
            this._showAtStart = opts.contains('show');
            return -1;
        });
        this._app.connect('startup', () => this._startup());
        this._app.connect('activate', () => {
            if (this._showAtStart)
                this._show();
        });
        this._app.connect('shutdown', () => this._notifier?.destroy());

        this._pendingWeb = new Map(); // key -> {wk, timeoutId}
        this._pageMeta = new Map(); // key -> {meta, expires}
        this._messages = new Map(); // pop-up id -> WebKit.Notification
        this._messageSeq = 0;
    }

    run(argv) {
        return this._app.run(argv);
    }

    _startup() {
        // Keep running while the window is hidden.
        this._app.hold();

        this._settings = loadSettings();
        this._cacheDir = ensurePrivateDir(GLib.build_filenamev(
            [GLib.get_user_cache_dir(), 'telegram-quick-panel']));

        this._css = new Gtk.CssProvider();
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(),
            this._css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        this._settings.connect('changed::theme', () => this._applyStyle());
        this._settings.connect('changed::corner-radius', () => this._applyStyle());

        this._notifier = new Notifier({
            appName: APP_NAME,
            iconPath: ICON_PATH,
            labels: {open: _('Open'), reply: _('Reply')},
            onActivate: () => this._show(),
        });

        this._buildActions();
        this._buildWebView();
        this._buildWindow();
        this._applyStyle();
        this._watchNetwork();

        this._reloadNow();
    }

    _applyStyle() {
        const theme = this._settings.get_string('theme');
        Adw.StyleManager.get_default().color_scheme = {
            dark: Adw.ColorScheme.FORCE_DARK,
            light: Adw.ColorScheme.FORCE_LIGHT,
        }[theme] ?? Adw.ColorScheme.DEFAULT;
        const radius = this._settings.get_int('corner-radius');
        // Telegram's own theme color once known, so frame and page look like one.
        const background = this._pageColor ??
            (Adw.StyleManager.get_default().dark ? '#212121' : '#ffffff');
        const [r, g, b] = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
        const isDark = r * 0.299 + g * 0.587 + b * 0.114 < 128;
        const [text, border] = isDark
            ? ['#ffffff', 'rgba(255, 255, 255, 0.12)'] : ['#000000', 'rgba(0, 0, 0, 0.14)'];
        this._css.load_from_string(`
            window.tgqp-window { background: transparent; }
            .tgqp-frame {
                border-radius: ${radius}px;
                border: 1px solid ${border};
                background-color: ${background};
                color: ${text};
            }
            .tgqp-header { padding: 4px 6px 4px 12px; min-height: 28px; }
            .tgqp-header .title { font-weight: 600; font-size: 0.95em; }
            .tgqp-header button { min-width: 26px; min-height: 26px; padding: 0; }
            .tgqp-header button { color: alpha(${text}, 0.7); }
            .tgqp-header button:checked { color: ${text}; }
            .tgqp-state { background-color: ${background}; color: ${text}; }
        `);
        if (!this._styleWatch) {
            this._styleWatch = Adw.StyleManager.get_default().connect('notify::dark',
                () => this._applyStyle());
        }
    }

    _buildActions() {
        const add = (name, cb) => {
            const action = new Gio.SimpleAction({name});
            action.connect('activate', cb);
            this._app.add_action(action);
        };
        add('show', () => this._show());
        add('hide', () => this._hide());
        add('toggle', () => (this._window.visible ? this._hide() : this._show()));
        add('reload', () => this._reloadNow());
        add('quit', () => this._app.quit());

        // Used by the extension's own pop-up notifications.
        const openMessage = new Gio.SimpleAction({
            name: 'open-message',
            parameter_type: new GLib.VariantType('s'),
        });
        openMessage.connect('activate', (_a, param) => this._openMessage(param.unpack()));
        this._app.add_action(openMessage);

        const replyMessage = new Gio.SimpleAction({
            name: 'reply-message',
            parameter_type: new GLib.VariantType('(ss)'),
        });
        replyMessage.connect('activate', (_a, param) => {
            const [id, text] = param.deepUnpack();
            this._replyMessage(id, text);
        });
        this._app.add_action(replyMessage);

        // Read-only state the extension watches for the badge.
        this._unreadAction = Gio.SimpleAction.new_stateful('unread', null,
            GLib.Variant.new_int32(0));
        this._unreadAction.set_enabled(false);
        this._app.add_action(this._unreadAction);
    }

    _buildWebView() {
        const dataDir = ensurePrivateDir(GLib.build_filenamev(
            [GLib.get_user_data_dir(), 'telegram-quick-panel', 'webkit']));
        const cacheDir = ensurePrivateDir(GLib.build_filenamev([this._cacheDir, 'webkit']));

        // Own, persistent profile: Telegram Web keeps its session here, not in
        // any other browser's profile.
        const session = WebKit.NetworkSession.new(dataDir, cacheDir);
        session.get_cookie_manager().set_persistent_storage(
            GLib.build_filenamev([dataDir, 'cookies.sqlite']),
            WebKit.CookiePersistentStorage.SQLITE);
        session.connect('download-started', (_s, download) => this._onDownload(download));

        const settings = new WebKit.Settings({
            enable_developer_extras: DEBUG,
            javascript_can_open_windows_automatically: false,
            allow_file_access_from_file_urls: false,
            allow_universal_access_from_file_urls: false,
            enable_back_forward_navigation_gestures: false,
            enable_media_stream: false,
        });

        this._webView = new WebKit.WebView({
            network_session: session,
            settings,
            vexpand: true,
            hexpand: true,
        });

        // Our own script, from our own files, on Telegram's origin only.
        const ucm = this._webView.get_user_content_manager();
        ucm.add_script(new WebKit.UserScript(
            readTextFile(GLib.build_filenamev([HERE, 'page-hook.js'])),
            WebKit.UserContentInjectedFrames.TOP_FRAME,
            WebKit.UserScriptInjectionTime.START,
            ['https://web.telegram.org/*'], null));
        ucm.register_script_message_handler('tgqp', null);
        ucm.connect('script-message-received::tgqp', (_m, value) =>
            this._onPageMessage(value.to_string()));

        // Pre-grant notifications for Telegram only, so Telegram Web's own
        // notification logic stays in charge.
        this._webView.get_context().connect('initialize-notification-permissions', ctx => {
            ctx.initialize_notification_permissions(
                [WebKit.SecurityOrigin.new_for_uri(TELEGRAM_URL)], []);
        });

        this._webView.connect('permission-request', (_v, request) => {
            if (request instanceof WebKit.NotificationPermissionRequest)
                request.allow();
            else
                request.deny();
            return true;
        });

        this._webView.connect('show-notification', (_v, wk) => {
            this._onWebNotification(wk);
            return true;
        });

        this._webView.connect('decide-policy', (_v, decision, type) =>
            this._decidePolicy(decision, type));

        this._webView.connect('notify::title', () => this._onTitleChanged());

        this._webView.connect('load-changed', (_v, event) => {
            if (event === WebKit.LoadEvent.FINISHED && !this._loadFailed)
                this._retryDelay = 2;
        });
        this._webView.connect('load-failed', (_v, _event, _uri, error) => {
            if (error.matches(WebKit.NetworkError, WebKit.NetworkError.CANCELLED))
                return false;
            this._loadFailed = true;
            this._setState('offline');
            this._scheduleRetry();
            return true; // our own screen instead of WebKit's error page
        });
        this._webView.connect('web-process-terminated', () => {
            this._setState('loading');
            this._scheduleRetry();
        });
    }

    _buildWindow() {
        this._window = new Gtk.ApplicationWindow({
            application: this._app,
            title: 'Telegram',
            decorated: false,
            default_width: 440,
            default_height: 700,
        });
        this._window.add_css_class('tgqp-window');

        // The page stays in place underneath; loading and connection problems
        // are shown on top of it.
        const overlay = new Gtk.Overlay({child: this._webView});
        this._statePage = this._buildStatePage();
        overlay.add_overlay(this._statePage);

        const frame = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        frame.add_css_class('tgqp-frame');
        frame.set_overflow(Gtk.Overflow.HIDDEN);
        frame.append(this._buildHeader());
        frame.append(overlay);
        this._window.set_child(frame);

        // Closing only hides: Telegram keeps running and keeps its state.
        this._window.connect('close-request', () => {
            this._hide();
            return true;
        });

        // Escape is handled in page-hook.js, which knows whether Telegram
        // used the key (see _onPageMessage).
    }

    _buildHeader() {
        const header = new Gtk.Box({spacing: 2});
        header.add_css_class('tgqp-header');
        this._settings.bind('show-header', header, 'visible', Gio.SettingsBindFlags.GET);

        const title = new Gtk.Label({label: 'Telegram', xalign: 0, hexpand: true});
        title.add_css_class('title');
        header.append(title);

        const add = (button, iconName, tooltip) => {
            button.set({icon_name: iconName, tooltip_text: tooltip,
                valign: Gtk.Align.CENTER, focus_on_click: false});
            button.add_css_class('flat');
            button.add_css_class('circular');
            header.append(button);
            return button;
        };
        const pin = add(new Gtk.ToggleButton(), 'view-pin-symbolic', _('Keep open'));
        this._settings.bind('pinned', pin, 'active', Gio.SettingsBindFlags.DEFAULT);
        add(new Gtk.Button(), 'view-refresh-symbolic', _('Reload'))
            .connect('clicked', () => this._reloadNow());
        add(new Gtk.Button(), 'emblem-system-symbolic', _('Settings'))
            .connect('clicked', () => this._emit('OpenPreferences', null));
        add(new Gtk.Button(), 'window-close-symbolic', _('Close'))
            .connect('clicked', () => this._hide());
        return header;
    }

    _buildStatePage() {
        const page = new Gtk.Stack({transition_type: Gtk.StackTransitionType.CROSSFADE});
        page.add_css_class('tgqp-state');
        page.add_named(new Adw.StatusPage({
            title: _('Connecting to Telegram…'),
            child: new Adw.Spinner({width_request: 36, height_request: 36,
                halign: Gtk.Align.CENTER}),
        }), 'loading');

        const retry = new Gtk.Button({label: _('Try again'), halign: Gtk.Align.CENTER});
        retry.add_css_class('pill');
        retry.add_css_class('suggested-action');
        retry.connect('clicked', () => this._reloadNow());
        page.add_named(new Adw.StatusPage({
            icon_name: 'network-offline-symbolic',
            title: _('No connection'),
            description: _('Telegram opens by itself once the internet is back.'),
            child: retry,
        }), 'offline');
        return page;
    }

    // state: 'loading', 'offline', or null when the page itself is ready
    _setState(state) {
        if (this._loadingId) {
            GLib.source_remove(this._loadingId);
            this._loadingId = 0;
        }
        if (state)
            this._statePage.visible_child_name = state;
        this._statePage.visible = !!state;
        if (state !== 'loading')
            return;
        // Never hide a page we failed to recognise as ready.
        this._loadingId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LOADING_MAX_S, () => {
            this._loadingId = 0;
            this._setState(null);
            return GLib.SOURCE_REMOVE;
        });
    }

    // --- notifications ---------------------------------------------------

    _notificationKey(tag, title) {
        return tag || `title:${title}`;
    }

    _onWebNotification(wk) {
        const s = this._settings;
        if (!s.get_boolean('notifications-enabled'))
            return;
        if (this._window.visible && this._window.is_active &&
            !s.get_boolean('notifications-when-open'))
            return;

        const key = this._notificationKey(wk.get_tag(), wk.get_title());
        const cached = this._pageMeta.get(key);
        if (cached && cached.expires > GLib.get_monotonic_time()) {
            this._pageMeta.delete(key);
            this._deliver(wk, cached.meta);
            return;
        }
        // A newer notification for the same chat replaces a pending one.
        const previous = this._pendingWeb.get(key);
        if (previous)
            GLib.source_remove(previous.timeoutId);
        // The picture comes from page-hook.js a moment later; wait briefly.
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, META_WAIT_MS, () => {
            this._pendingWeb.delete(key);
            this._deliver(wk, null);
            return GLib.SOURCE_REMOVE;
        });
        this._pendingWeb.set(key, {wk, timeoutId});
    }

    _onPageMessage(json) {
        let meta;
        try {
            meta = JSON.parse(json);
        } catch {
            return;
        }
        if (typeof meta !== 'object' || meta === null)
            return;
        if (meta.kind === 'ready') {
            this._setState(null);
            return;
        }
        if (meta.kind === 'color') {
            if (/^#[0-9a-f]{6}$/i.test(meta.color)) {
                this._pageColor = meta.color;
                this._applyStyle();
            }
            return;
        }
        if (meta.kind === 'escape') {
            if (this._settings.get_boolean('close-on-escape') && this._window.visible)
                this._hide();
            return;
        }
        if (DEBUG) {
            console.log(`[tgqp-debug] page notification kind=${meta.kind} ` +
                `body=${meta.body ? 'yes' : 'no'} icon=${String(meta.icon).slice(0, 32)} len=${String(meta.icon).length} tag=${meta.tag ? 'yes' : 'no'}`);
        }
        const key = this._notificationKey(String(meta.tag ?? ''), String(meta.title ?? ''));
        const pending = this._pendingWeb.get(key);
        if (pending) {
            GLib.source_remove(pending.timeoutId);
            this._pendingWeb.delete(key);
            this._deliver(pending.wk, meta);
            return;
        }
        const now = GLib.get_monotonic_time();
        for (const [k, v] of this._pageMeta) {
            if (v.expires < now)
                this._pageMeta.delete(k);
        }
        this._pageMeta.set(key, {meta, expires: now + META_TTL_MS * 1000});
    }

    _deliver(wk, meta) {
        const s = this._settings;
        const title = wk.get_title() || meta?.title || 'Telegram';
        const body = s.get_boolean('notification-preview')
            ? wk.get_body() || meta?.body || ''
            : _('New message');
        const imagePath = s.get_boolean('notification-avatar') && meta?.icon
            ? this._saveAvatar(meta.icon) : null;
        if (s.get_string('notification-style') === 'popup') {
            this._sendToExtension(wk, this._notificationKey(wk.get_tag(), title),
                title, body, imagePath);
            return;
        }
        this._notifier.show(wk, {
            title,
            body,
            imagePath,
            replyButton: s.get_boolean('notification-reply-button'),
        });
    }

    // --- pop-up notifications drawn by the extension -----------------------

    _emit(signal, variant) {
        this._app.get_dbus_connection()?.emit_signal(null, APP_PATH, SIGNAL_IFACE,
            signal, variant);
    }

    _sendToExtension(wk, chat, title, body, imagePath) {
        const id = String(++this._messageSeq);
        this._messages.set(id, wk);
        // Keep only recent ones; older pop-ups are long gone.
        while (this._messages.size > MAX_TRACKED_MESSAGES)
            this._messages.delete(this._messages.keys().next().value);
        // Telegram Web closes its notification when the chat gets read.
        wk.connect('closed', () => {
            if (this._messages.delete(id))
                this._emit('MessageClosed', new GLib.Variant('(s)', [id]));
        });
        this._emit('Message', new GLib.Variant('(sssssb)', [
            id, chat, title, body, imagePath ?? '',
            this._settings.get_boolean('notification-reply-button'),
        ]));
    }

    _openMessage(id) {
        const wk = this._messages.get(id);
        this._show();
        wk?.clicked();
    }

    // Opens the chat in the (possibly hidden) page and sends `text` there.
    _replyMessage(id, text) {
        const wk = this._messages.get(id);
        const result = (ok, reason) =>
            this._emit('ReplyResult', new GLib.Variant('(sbs)', [id, ok, reason]));
        text = String(text ?? '').trim();
        if (!wk || !text) {
            result(false, wk ? 'empty' : 'expired');
            return;
        }
        wk.clicked(); // Telegram's own handler opens the right chat.
        this._webView.call_async_javascript_function(REPLY_JS, -1,
            new GLib.Variant('a{sv}', {text: GLib.Variant.new_string(text)}),
            null, null, null, (view, res) => {
                let status;
                try {
                    status = view.call_async_javascript_function_finish(res).to_string();
                } catch (e) {
                    status = `error: ${e.message}`;
                }
                result(status === 'sent', status);
            });
    }

    // Writes a validated data: URL image to the private cache; returns its path.
    _saveAvatar(dataUrl) {
        const m = AVATAR_RE.exec(dataUrl);
        if (!m) {
            const head = String(dataUrl).slice(0, Math.min(String(dataUrl).indexOf(',') + 1 || 40, 60));
            console.warn(`[tgqp] avatar skipped: ${head}`);
            return null;
        }
        try {
            const dir = ensurePrivateDir(GLib.build_filenamev([this._cacheDir, 'avatars']));
            const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, dataUrl, -1);
            const path = GLib.build_filenamev([dir, `${hash}.${m[1] === 'jpg' ? 'jpeg' : m[1]}`]);
            if (!GLib.file_test(path, GLib.FileTest.EXISTS))
                GLib.file_set_contents(path, GLib.base64_decode(m[2].replace(/\s+/g, '')));
            return path;
        } catch (e) {
            console.warn(`[tgqp] avatar: ${e.message}`);
            return null;
        }
    }

    // --- unread badge ----------------------------------------------------

    _onTitleChanged() {
        const title = this._webView.title ?? '';
        const match = /^(\d+)\s/.exec(title);
        if (match) {
            if (this._unreadResetId) {
                GLib.source_remove(this._unreadResetId);
                this._unreadResetId = 0;
            }
            this._setUnread(parseInt(match[1], 10));
        } else if (!this._unreadResetId) {
            this._unreadResetId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNREAD_RESET_MS, () => {
                this._unreadResetId = 0;
                this._setUnread(0);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _setUnread(n) {
        if (n !== this._unreadAction.state.unpack())
            this._unreadAction.set_state(GLib.Variant.new_int32(n));
    }

    // --- network, navigation, downloads ----------------------------------

    _watchNetwork() {
        this._netMonitor = Gio.NetworkMonitor.get_default();
        this._netMonitor.connect('network-changed', (_m, available) => {
            if (available && this._loadFailed)
                this._reloadNow();
        });
    }

    _scheduleRetry() {
        if (this._retryId)
            return;
        this._retryDelay = Math.min((this._retryDelay ?? 2) * 2, 60);
        this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE,
            this._retryDelay, () => {
                this._retryId = 0;
                this._reloadNow(true);
                return GLib.SOURCE_REMOVE;
            });
    }

    // automatic: a background retry, which leaves the "no connection" screen up
    _reloadNow(automatic = false) {
        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }
        this._loadFailed = false;
        if (!automatic || !this._statePage.visible)
            this._setState('loading');
        this._webView.load_uri(TELEGRAM_URL);
    }

    _decidePolicy(decision, type) {
        switch (type) {
        case WebKit.PolicyDecisionType.NEW_WINDOW_ACTION: {
            // target=_blank links from messages: open in the default browser.
            const uri = decision.get_navigation_action().get_request().get_uri();
            this._openExternal(uri);
            decision.ignore();
            return true;
        }
        case WebKit.PolicyDecisionType.NAVIGATION_ACTION: {
            // This also covers frames inside the page: bots' mini apps live on
            // their own sites, so web pages are fine here. The panel itself is
            // kept on Telegram when the response arrives, see below.
            const uri = decision.get_navigation_action().get_request().get_uri();
            if (isInternal(uri) || parseUri(uri)?.get_scheme() === 'https')
                return false;
            if (decision.get_navigation_action().is_user_gesture())
                this._openExternal(uri);
            decision.ignore();
            return true;
        }
        case WebKit.PolicyDecisionType.RESPONSE:
            if (decision.is_main_frame_main_resource() &&
                !isInternal(decision.get_response().get_uri())) {
                this._openExternal(decision.get_response().get_uri());
                decision.ignore();
                return true;
            }
            if (!decision.is_mime_type_supported()) {
                decision.download();
                return true;
            }
            return false;
        default:
            return false;
        }
    }

    _openExternal(uri) {
        const scheme = parseUri(uri)?.get_scheme();
        if (!['http', 'https', 'mailto', 'tg'].includes(scheme))
            return;
        new Gtk.UriLauncher({uri}).launch(this._window, null, (launcher, res) => {
            try {
                launcher.launch_finish(res);
            } catch (e) {
                console.warn(`Could not open ${uri}: ${e.message}`);
            }
        });
    }

    _onDownload(download) {
        download.connect('decide-destination', (d, suggested) => {
            d.set_destination(uniqueDownloadPath(suggested));
            return true;
        });
        let failed = false;
        download.connect('failed', () => (failed = true));
        download.connect('finished', d => {
            const dest = d.get_destination();
            if (!failed && dest)
                this._notifier.simple(_('Download complete'), GLib.path_get_basename(dest));
        });
    }

    _show() {
        this._window.present();
        this._webView.grab_focus();
    }

    _hide() {
        this._window.set_visible(false);
    }
}

const companion = new Companion();
const status = companion.run([System.programInvocationName, ...System.programArgs]);
System.exit(status);
