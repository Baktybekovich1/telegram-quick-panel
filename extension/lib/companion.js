// Starts and supervises the companion process, finds its window, and talks to
// it over D-Bus (org.gtk.Actions, exported by Gtk.Application).

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';

import {APP_ID, APP_PATH} from './constants.js';

const ACTIONS_IFACE = 'org.gtk.Actions';
const MIN_RESPAWN_DELAY = 2;
const MAX_RESPAWN_DELAY = 60;

export class CompanionManager {
    // callbacks: {onWindowShown(metaWindow), onWindowGone(), onUnread(n), onFailed(message)}
    // autostart(): whether to start the companion before it is first needed.
    constructor(scriptPath, callbacks, autostart) {
        this._scriptPath = scriptPath;
        this._cb = callbacks;
        this._autostart = autostart;
        this._wanted = false;
        this._nameOwned = false;
        this._pendingShow = false;
        this._client = null;
        this._window = null;
        this._respawnDelay = MIN_RESPAWN_DELAY;
        this._respawnId = 0;
        this._destroyed = false;
    }

    get window() {
        return this._window;
    }

    start() {
        this._windowCreatedId = global.display.connect('window-created',
            (_d, w) => this._onWindowCreated(w));
        for (const actor of global.get_window_actors())
            this._onWindowCreated(actor.meta_window);

        this._changedSub = Gio.DBus.session.signal_subscribe(APP_ID, ACTIONS_IFACE,
            'Changed', APP_PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => this._onActionsChanged(params));

        // Pop-up notifications sent by the companion (see companion/main.js).
        this._messageSubs = [
            ['Message', p => {
                const [id, chat, title, body, imagePath, canReply] = p.deepUnpack();
                this._cb.onMessage?.({id, chat, title, body, imagePath, canReply});
            }],
            ['MessageClosed', p => this._cb.onMessageClosed?.(p.deepUnpack()[0])],
            ['OpenPreferences', () => this._cb.onOpenPreferences?.()],
            ['ReplyResult', p => {
                const [id, ok, reason] = p.deepUnpack();
                this._cb.onReplyResult?.(id, ok, reason);
            }],
        ].map(([signal, handler]) => Gio.DBus.session.signal_subscribe(APP_ID, APP_ID,
            signal, APP_PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => handler(params)));

        // Spawns the companion whenever its bus name is not owned: at start
        // (fires at once if nobody owns it) and after a crash. If it is
        // already running (e.g. started by hand) we just use it.
        this._watchId = Gio.bus_watch_name(Gio.BusType.SESSION, APP_ID,
            Gio.BusNameWatcherFlags.NONE,
            () => this._onNameAppeared(),
            () => {
                this._nameOwned = false;
                this._scheduleSpawn();
            });
    }

    // Shows the panel, starting the companion first if needed.
    requestShow() {
        this._wanted = true;
        if (this._nameOwned) {
            this.activate('show');
            return;
        }
        this._pendingShow = true;
        this.ensureRunning();
    }

    ensureRunning() {
        if (this._nameOwned || this._client)
            return;
        if (this._respawnId) {
            GLib.source_remove(this._respawnId);
            this._respawnId = 0;
        }
        this._spawn();
    }

    // param: optional GLib.Variant for actions that take one.
    activate(action, param = null) {
        Gio.DBus.session.call(APP_ID, APP_PATH, ACTIONS_IFACE, 'Activate',
            new GLib.Variant('(sava{sv})', [action, param ? [param] : [], {}]),
            null, Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    console.warn(`[tgqp] action ${action} failed: ${e.message}`);
                }
            });
    }

    _scheduleSpawn() {
        if (this._destroyed || this._respawnId || this._client)
            return;
        if (!this._wanted && !this._autostart())
            return;
        // The very first spawn happens immediately.
        const delay = this._spawnedOnce ? this._respawnDelay : 0;
        this._respawnId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delay, () => {
            this._respawnId = 0;
            this._spawn();
            return GLib.SOURCE_REMOVE;
        });
    }

    _spawn() {
        if (this._destroyed || this._client)
            return;
        this._spawnedOnce = true;
        this._respawnDelay = Math.min(this._respawnDelay * 2, MAX_RESPAWN_DELAY);

        const gjs = GLib.find_program_in_path('gjs');
        if (!gjs) {
            this._cb.onFailed?.('gjs was not found in PATH.');
            return;
        }

        // Output is inherited, so it lands in the user journal next to the Shell's.
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
        let client;
        try {
            // A client created this way is known to the compositor, which lets
            // us hide its window from Alt+Tab, the overview and the dock.
            client = Meta.WaylandClient.new_subprocess(global.context, launcher,
                [gjs, '-m', this._scriptPath]);
        } catch (e) {
            this._cb.onFailed?.(`Could not start the companion: ${e.message}`);
            return;
        }
        this._client = client;
        const proc = client.get_subprocess();
        const startedAt = GLib.get_monotonic_time();

        proc.wait_async(null, (p, res) => {
            try {
                p.wait_finish(res);
            } catch (e) {
                console.warn(`[tgqp] wait: ${e.message}`);
            }
            if (this._client === client)
                this._client = null;
            if (this._destroyed)
                return;

            const ranFor = (GLib.get_monotonic_time() - startedAt) / GLib.USEC_PER_SEC;
            if (p.get_if_exited() && p.get_exit_status() === 0 && ranFor < 5) {
                // Another instance already owns the name; it forwarded to that one.
                return;
            }
            if (ranFor < 5) {
                this._cb.onFailed?.('The companion exited at startup. ' +
                    'Details: journalctl --user -b | grep -i -A3 webkit');
                return; // do not loop on a startup error
            }
            this._scheduleSpawn();
        });
    }

    _onNameAppeared() {
        this._nameOwned = true;
        this._respawnDelay = MIN_RESPAWN_DELAY;
        if (this._pendingShow) {
            this._pendingShow = false;
            this.activate('show');
        }
        this._fetchUnread();
    }

    // The companion can be too busy starting up to answer; later changes
    // arrive as signals anyway, so a missed answer is not an error.
    _fetchUnread() {
        Gio.DBus.session.call(APP_ID, APP_PATH, ACTIONS_IFACE, 'Describe',
            new GLib.Variant('(s)', ['unread']), new GLib.VariantType('((bgav))'),
            Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    const [[, , state]] = conn.call_finish(res).deepUnpack();
                    if (state.length && !this._destroyed)
                        this._cb.onUnread?.(state[0].unpack());
                } catch {
                }
            });
    }

    _onActionsChanged(params) {
        const [, , stateChanges] = params.deepUnpack();
        if ('unread' in stateChanges)
            this._cb.onUnread?.(stateChanges.unread.unpack());
    }

    _isOurs(w) {
        if (!w || w.get_window_type() !== Meta.WindowType.NORMAL)
            return false;
        if (this._client?.owns_window(w))
            return true;
        return w.get_wm_class() === APP_ID;
    }

    _onWindowCreated(w) {
        if (!this._isOurs(w))
            return;

        this._window = w;
        try {
            w.hide_from_window_list();
        } catch (e) {
            console.warn(`[tgqp] hide_from_window_list: ${e.message}`);
        }
        w.make_above();
        w.stick();

        const unmanagedId = w.connect('unmanaged', () => {
            w.disconnect(unmanagedId);
            if (this._window === w) {
                this._window = null;
                this._cb.onWindowGone?.();
            }
        });
        this._cb.onWindowShown?.(w);
    }

    destroy() {
        this._destroyed = true;
        if (this._respawnId)
            GLib.source_remove(this._respawnId);
        if (this._watchId)
            Gio.bus_unwatch_name(this._watchId);
        if (this._changedSub)
            Gio.DBus.session.signal_unsubscribe(this._changedSub);
        for (const sub of this._messageSubs ?? [])
            Gio.DBus.session.signal_unsubscribe(sub);
        if (this._windowCreatedId)
            global.display.disconnect(this._windowCreatedId);
        this.activate('quit');
        this._client = null;
        this._window = null;
    }
}
