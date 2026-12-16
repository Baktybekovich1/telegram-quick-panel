// Forwards Telegram Web's own web notifications to the desktop notification
// server (org.freedesktop.Notifications). We never invent notifications: we only
// relay the ones Telegram Web decides to show, so there are no duplicates.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const BUS_NAME = 'org.freedesktop.Notifications';
const OBJ_PATH = '/org/freedesktop/Notifications';
const IFACE = 'org.freedesktop.Notifications';

export class Notifier {
    // labels: {open, reply}; onActivate(action) is called before Telegram's
    // own click handler runs, so the panel is visible when the chat opens.
    constructor({appName, iconPath, labels, onActivate}) {
        this._appName = appName;
        this._icon = iconPath ?? '';
        this._labels = labels;
        this._onActivate = onActivate;
        this._bus = Gio.DBus.session;
        this._byId = new Map(); // server id -> WebKit.Notification
        this._idByTag = new Map(); // web notification tag -> server id

        this._actionSub = this._bus.signal_subscribe(BUS_NAME, IFACE,
            'ActionInvoked', OBJ_PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [id, action] = params.deepUnpack();
                const wk = this._byId.get(id);
                if (!wk)
                    return;
                this._onActivate?.(action);
                wk.clicked();
            });
        this._closedSub = this._bus.signal_subscribe(BUS_NAME, IFACE,
            'NotificationClosed', OBJ_PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [id] = params.deepUnpack();
                this._forget(id);
            });
    }

    // wk: WebKit.Notification. opts: {title, body, imagePath, replyButton}
    show(wk, opts) {
        const tag = wk.get_tag() || null;
        const replaces = tag ? this._idByTag.get(tag) ?? 0 : 0;
        const actions = ['default', this._labels.open];
        if (opts.replyButton)
            actions.push('reply', this._labels.reply);
        const hints = {'category': GLib.Variant.new_string('im.received')};
        if (opts.imagePath)
            hints['image-path'] = GLib.Variant.new_string(opts.imagePath);

        this._notify(opts.title, opts.body, replaces, actions, hints, id => {
            this._byId.set(id, wk);
            if (tag)
                this._idByTag.set(tag, id);
            // Telegram Web closes its notification when the chat is read.
            wk.connect('closed', () => this._close(id));
        });
    }

    // A plain informational notification (e.g. "download finished").
    simple(summary, body) {
        this._notify(summary, body, 0, [],
            {'category': GLib.Variant.new_string('transfer.complete')}, null);
    }

    _notify(summary, body, replaces, actions, hints, onId) {
        this._bus.call(BUS_NAME, OBJ_PATH, IFACE, 'Notify',
            new GLib.Variant('(susssasa{sv}i)',
                [this._appName, replaces, this._icon, summary, body, actions, hints, -1]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    const [id] = conn.call_finish(res).deepUnpack();
                    onId?.(id);
                } catch (e) {
                    console.warn(`Notify failed: ${e.message}`);
                }
            });
    }

    _close(id) {
        if (!this._byId.has(id))
            return;
        this._bus.call(BUS_NAME, OBJ_PATH, IFACE, 'CloseNotification',
            new GLib.Variant('(u)', [id]), null, Gio.DBusCallFlags.NONE, -1, null, null);
        this._forget(id);
    }

    _forget(id) {
        this._byId.delete(id);
        for (const [tag, tid] of this._idByTag) {
            if (tid === id)
                this._idByTag.delete(tag);
        }
    }

    destroy() {
        this._bus.signal_unsubscribe(this._actionSub);
        this._bus.signal_unsubscribe(this._closedSub);
        this._byId.clear();
        this._idByTag.clear();
    }
}
