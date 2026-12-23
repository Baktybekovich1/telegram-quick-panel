// Our own message pop-ups under the top bar: one card per chat with its
// latest messages, and a reply field that opens on demand. The companion sends
// the data over D-Bus; opening and replying go back to it as actions.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const LINES_SHOWN = 3;
// Longer than the companion waits for a sender's picture (META_WAIT_MS).
const CLOSE_GRACE_MS = 1000;
const MAX_LINE_CHARS = 200;
const SAFE_PATH_RE = /^\/[\w/.-]+$/;
const AVATAR_COLORS = ['#e17076', '#7bc862', '#e5ca77', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774'];

function initials(name) {
    const words = name.trim().split(/\s+/).filter(Boolean);
    return (words.slice(0, 2).map(w => w[0]).join('') || '?').toUpperCase();
}

function colorFor(name) {
    let h = 0;
    for (const ch of name)
        h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function oneLine(text) {
    const t = text.replace(/\s+/g, ' ').trim();
    return t.length > MAX_LINE_CHARS ? `${t.slice(0, MAX_LINE_CHARS)}…` : t;
}

export class MessagePopups {
    // anchorActor: the top bar button; callbacks: {onOpen(id), onReply(id, text)}
    // labels: {reply, replyHint, sending, sent, failed, more(n)}
    constructor(settings, anchorActor, callbacks, labels) {
        this._settings = settings;
        this._anchor = anchorActor;
        this._cb = callbacks;
        this._labels = labels;
        this._cards = new Map(); // chat -> card state
        this._chatById = new Map(); // message id -> chat
        this._grab = null;
        this._grabbedChat = null;
        this._gnomeNotifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});

        this._box = new St.BoxLayout({
            style_class: 'tgqp-popups',
            orientation: Clutter.Orientation.VERTICAL,
            visible: false,
        });
        // Above windows; hidden while a fullscreen app is in front.
        Main.layoutManager.addTopChrome(this._box, {trackFullscreen: true});
        this._box.connect('captured-event', (_a, event) => this._onCapturedEvent(event));

        this._settingsIds = ['popup-width', 'popup-position', 'panel-margin'].map(key =>
            settings.connect(`changed::${key}`, () => this._relayout()));
        this._settingsIds.push(settings.connect('changed::popup-opacity', () => {
            for (const c of this._cards.values())
                this._applyOpacity(c.card);
        }));
    }

    // A new message. `chat` groups messages of one conversation into one card.
    add({id, chat, title, body, imagePath, canReply}) {
        // Respect GNOME's "Do Not Disturb".
        if (!this._gnomeNotifications.get_boolean('show-banners'))
            return;

        let c = this._cards.get(chat);
        if (!c) {
            this._trimTo(Math.max(this._settings.get_int('popup-max') - 1, 0));
            c = this._createCard(chat, title, imagePath, canReply);
        } else {
            // Newest chat goes to the top.
            this._box.set_child_at_index(c.card, 0);
        }
        this._chatById.set(id, chat);
        c.latestId = id;
        c.title.text = title;
        c.time.text = GLib.DateTime.new_now_local().format('%H:%M');
        if (imagePath)
            this._setAvatar(c, title, imagePath);
        if (body)
            c.messages.push(oneLine(body));
        this._renderLines(c);
        this._relayout();
        this._syncTimeout(chat);
    }

    // Telegram Web closed a notification: the chat was read, or a newer
    // notification of the same chat replaced it (then we keep the card).
    closed(id) {
        const chat = this._chatById.get(id);
        this._chatById.delete(id);
        const c = chat && this._cards.get(chat);
        if (!c || c.latestId !== id)
            return;
        // For every further message Telegram Web first closes the previous
        // notification and only then sends the next one. Wait for it, or the
        // card would vanish and reappear with each message.
        this._clearTimeout(c, 'closeId');
        c.closeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_GRACE_MS, () => {
            c.closeId = 0;
            if (c.latestId === id && !c.busy && this._grabbedChat !== chat)
                this.remove(chat);
            return GLib.SOURCE_REMOVE;
        });
    }

    replyResult(id, ok) {
        const c = this._cards.get(this._chatById.get(id));
        if (!c)
            return;
        c.busy = false;
        this._setStatus(c, ok ? this._labels.sent : this._labels.failed, !ok);
        if (ok) {
            this._collapseReply(c);
            this._clearTimeout(c);
            c.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
                c.timeoutId = 0;
                this.remove(c.chat);
                return GLib.SOURCE_REMOVE;
            });
        } else {
            c.entry.reactive = true;
            this._syncTimeout(c.chat);
        }
    }

    remove(chat) {
        const c = this._cards.get(chat);
        if (!c)
            return;
        this._cards.delete(chat);
        this._clearTimeout(c);
        this._clearTimeout(c, 'closeId');
        if (this._grabbedChat === chat)
            this._ungrab();
        c.card.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                c.card.destroy();
                this._relayout();
            },
        });
    }

    clear() {
        for (const chat of [...this._cards.keys()])
            this.remove(chat);
    }

    destroy() {
        this._ungrab();
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        for (const c of this._cards.values()) {
            this._clearTimeout(c);
            this._clearTimeout(c, 'closeId');
        }
        this._cards.clear();
        this._box.destroy();
    }

    // --- building -----------------------------------------------------------

    _createCard(chat, title, imagePath, canReply) {
        const card = new St.BoxLayout({
            style_class: 'tgqp-popup',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
        });
        const c = {chat, card, messages: [], timeoutId: 0, closeId: 0, busy: false};
        this._applyOpacity(card);

        const row = new St.BoxLayout({style_class: 'tgqp-popup-row', reactive: true});
        c.avatarSlot = new St.Bin({y_align: Clutter.ActorAlign.START});
        row.add_child(c.avatarSlot);

        const texts = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'tgqp-popup-texts',
        });
        const header = new St.BoxLayout({style_class: 'tgqp-popup-header'});
        c.title = new St.Label({style_class: 'tgqp-popup-title', x_expand: true});
        c.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        c.count = new St.Label({style_class: 'tgqp-popup-count', visible: false,
            y_align: Clutter.ActorAlign.CENTER});
        c.time = new St.Label({style_class: 'tgqp-popup-time', y_align: Clutter.ActorAlign.CENTER});
        const close = new St.Button({
            style_class: 'tgqp-popup-close',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            y_align: Clutter.ActorAlign.CENTER,
        });
        close.connect('clicked', () => this.remove(chat));
        header.add_child(c.title);
        header.add_child(c.count);
        header.add_child(c.time);
        header.add_child(close);
        texts.add_child(header);

        c.more = new St.Label({style_class: 'tgqp-popup-more', visible: false});
        texts.add_child(c.more);
        c.lines = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL,
            style_class: 'tgqp-popup-lines'});
        texts.add_child(c.lines);
        row.add_child(texts);
        card.add_child(row);

        // Clicking the message opens the chat in the panel.
        row.connect('button-release-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            this._cb.onOpen(c.latestId);
            this.remove(chat);
            return Clutter.EVENT_STOP;
        });

        if (canReply)
            this._buildReply(c);
        c.status = new St.Label({style_class: 'tgqp-popup-status', visible: false});
        card.add_child(c.status);

        this._setAvatar(c, title, imagePath);
        card.connect('notify::hover', () => this._syncTimeout(chat));
        this._cards.set(chat, c);

        this._box.insert_child_at_index(card, 0);
        card.set({opacity: 0, translation_y: -8});
        card.ease({opacity: 255, translation_y: 0, duration: 160,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        return c;
    }

    // Background transparency only; text stays fully readable.
    _applyOpacity(card) {
        const alpha = this._settings.get_int('popup-opacity') / 100;
        card.style = `background-color: rgba(36, 36, 38, ${alpha.toFixed(2)});`;
    }

    _setAvatar(c, name, imagePath) {
        let avatar;
        if (imagePath && SAFE_PATH_RE.test(imagePath) &&
            GLib.file_test(imagePath, GLib.FileTest.EXISTS)) {
            avatar = new St.Bin({
                style_class: 'tgqp-popup-avatar',
                style: `background-image: url("file://${imagePath}");`,
            });
        } else {
            avatar = new St.Bin({
                style_class: 'tgqp-popup-avatar tgqp-popup-initials',
                style: `background-color: ${colorFor(name)};`,
                child: new St.Label({
                    text: initials(name),
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            });
        }
        c.avatarSlot.set_child(avatar);
    }

    _renderLines(c) {
        c.lines.destroy_all_children();
        const shown = c.messages.slice(-LINES_SHOWN);
        for (const [i, text] of shown.entries()) {
            const label = new St.Label({
                text,
                style_class: i === shown.length - 1 ? 'tgqp-popup-body' : 'tgqp-popup-body tgqp-popup-older',
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            c.lines.add_child(label);
        }
        const hidden = c.messages.length - shown.length;
        c.more.visible = hidden > 0;
        c.more.text = hidden > 0 ? this._labels.more(hidden) : '';
        c.count.visible = c.messages.length > 1;
        c.count.text = String(c.messages.length);
    }

    _buildReply(c) {
        // Collapsed: a small "Reply" link. Expanded: a compact field.
        c.replyLink = new St.Button({
            style_class: 'tgqp-popup-reply-link',
            label: this._labels.reply,
            x_align: Clutter.ActorAlign.END,
        });
        c.replyLink.connect('clicked', () => this._expandReply(c));
        c.card.add_child(c.replyLink);

        c.replyRow = new St.BoxLayout({style_class: 'tgqp-popup-reply', visible: false});
        c.entry = new St.Entry({
            style_class: 'tgqp-popup-entry',
            hint_text: this._labels.replyHint,
            can_focus: true,
            x_expand: true,
        });
        const send = new St.Button({
            style_class: 'tgqp-popup-send',
            child: new St.Icon({icon_name: 'mail-send-symbolic', icon_size: 14}),
            y_align: Clutter.ActorAlign.CENTER,
        });
        const submit = () => {
            const text = c.entry.text.trim();
            if (!text || c.busy)
                return;
            c.busy = true;
            c.entry.text = '';
            c.entry.reactive = false;
            this._setStatus(c, this._labels.sending, false);
            this._ungrab();
            this._syncTimeout(c.chat);
            this._cb.onReply(c.latestId, text);
        };
        c.entry.clutter_text.connect('activate', submit);
        c.entry.clutter_text.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._collapseReply(c);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        // St.Entry takes the click itself, so react to it getting focus.
        c.entry.clutter_text.connect('key-focus-in', () => this._grabFor(c));
        send.connect('clicked', submit);
        c.replyRow.add_child(c.entry);
        c.replyRow.add_child(send);
        c.card.add_child(c.replyRow);
    }

    _expandReply(c) {
        c.replyLink.visible = false;
        c.replyRow.visible = true;
        this._grabFor(c);
    }

    _collapseReply(c) {
        if (!c.replyRow)
            return;
        if (this._grabbedChat === c.chat)
            this._ungrab();
        c.replyRow.visible = false;
        c.replyLink.visible = !c.busy;
    }

    _setStatus(c, text, error) {
        c.status.visible = true;
        c.status.text = text;
        c.status.style_class = error ? 'tgqp-popup-status tgqp-popup-error' : 'tgqp-popup-status';
    }

    // --- keyboard grab while typing ---------------------------------------
    // The top bar layer does not get keyboard input by itself: take it while
    // the user types, give it back afterwards.

    _grabFor(c) {
        if (this._grabbing)
            return;
        this._grabbing = true;
        if (!this._grab)
            this._grab = Main.pushModal(this._box, {actionMode: Shell.ActionMode.POPUP});
        this._grabbedChat = c.chat;
        // pushModal moves key focus to the box; put it back into the field.
        c.entry.clutter_text.grab_key_focus();
        this._grabbing = false;
        this._syncTimeout(c.chat);
    }

    _ungrab() {
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        const chat = this._grabbedChat;
        this._grabbedChat = null;
        if (chat)
            this._syncTimeout(chat);
    }

    _onCapturedEvent(event) {
        if (!this._grab || event.type() !== Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_PROPAGATE;
        // While typing, a click outside the pop-ups ends the typing.
        const [x, y] = event.get_coords();
        const [bx, by] = this._box.get_transformed_position();
        const [bw, bh] = this._box.get_transformed_size();
        if (x < bx || x >= bx + bw || y < by || y >= by + bh) {
            const c = this._cards.get(this._grabbedChat);
            if (c && !c.entry.text)
                this._collapseReply(c);
            else
                this._ungrab();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // --- timing and layout -------------------------------------------------

    _trimTo(n) {
        // Drop the oldest cards that are not busy sending.
        const order = this._box.get_children().map(card =>
            [...this._cards.values()].find(c => c.card === card)).filter(Boolean);
        while (this._cards.size > n) {
            const victim = [...order].reverse().find(c => this._cards.has(c.chat) && !c.busy);
            if (!victim)
                break;
            this.remove(victim.chat);
        }
    }

    _clearTimeout(c, key = 'timeoutId') {
        if (c[key]) {
            GLib.source_remove(c[key]);
            c[key] = 0;
        }
    }

    _syncTimeout(chat) {
        const c = this._cards.get(chat);
        if (!c)
            return;
        this._clearTimeout(c);
        // Stay while hovered, typed in, or sending.
        if (c.card.hover || this._grabbedChat === chat || c.busy)
            return;
        c.timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            this._settings.get_int('notification-timeout'), () => {
                c.timeoutId = 0;
                this.remove(chat);
                return GLib.SOURCE_REMOVE;
            });
    }

    _relayout() {
        const width = this._settings.get_int('popup-width');
        const margin = this._settings.get_int('panel-margin');
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        const minX = area.x + margin;
        const maxX = area.x + area.width - width - margin;
        let x;
        switch (this._settings.get_string('popup-position')) {
        case 'left':
            x = minX;
            break;
        case 'center':
            x = Math.round(area.x + (area.width - width) / 2);
            break;
        case 'right':
            x = maxX;
            break;
        default: {
            const [ax] = this._anchor.get_transformed_position();
            const [aw] = this._anchor.get_transformed_size();
            x = Math.round(ax + aw / 2 - width / 2);
        }
        }
        this._box.width = width;
        this._box.set_position(Math.max(minX, Math.min(x, maxX)), area.y + margin);
        this._box.visible = this._cards.size > 0;
    }
}
