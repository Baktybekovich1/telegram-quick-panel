// Quick Panel for Telegram: a top bar button that drops Telegram Web down
// under the panel. The page lives in a separate companion process; this
// extension only launches it, positions its window and shows/hides it.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {CompanionManager} from './lib/companion.js';
import {Indicator} from './lib/indicator.js';
import {MessagePopups} from './lib/popups.js';

const ANIM_OUT_RATIO = 0.7; // closing is a bit faster than opening
const SLIDE_PX = 10;
// A click on the button that itself caused the focus-loss close must not reopen.
const REOPEN_GUARD_MS = 300;

export default class QuickPanelExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new Indicator(this._iconPath(), _('Quick Panel for Telegram'));
        this._toggleId = this._indicator.connect('toggle', () => this._toggle());
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');

        // companion/main.js (with notifier.js and page-hook.js) is not imported
        // here: it is a separate GJS process that CompanionManager starts.
        this._companion = new CompanionManager(
            GLib.build_filenamev([this.path, 'companion', 'main.js']), {
                onWindowShown: w => this._onWindowShown(w),
                onWindowGone: () => (this._closing = false),
                onUnread: n => {
                    this._unread = n;
                    this._syncBadge();
                },
                onFailed: msg => Main.notifyError(_('Quick Panel for Telegram'), msg),
                onMessage: m => this._popups?.add(m),
                onMessageClosed: id => this._popups?.closed(id),
                onOpenPreferences: () => {
                    this._close(true);
                    this.openPreferences();
                },
                onReplyResult: (id, ok) => this._popups?.replyResult(id, ok),
            },
            () => this._settings.get_boolean('preload-at-login'));
        this._companion.start();

        this._popups = new MessagePopups(this._settings, this._indicator, {
            onOpen: id => this._companion.activate('open-message', GLib.Variant.new_string(id)),
            onReply: (id, text) => this._companion.activate('reply-message',
                new GLib.Variant('(ss)', [id, text])),
        }, {
            reply: _('Reply'),
            replyHint: _('Message…'),
            more: n => _('+%d earlier').replace('%d', String(n)),
            sending: _('Sending…'),
            sent: _('Sent'),
            failed: _('Could not send. Click the message to open the chat.'),
        });

        this._settingsIds = [
            this._settings.connect('changed::show-badge', () => this._syncBadge()),
            this._settings.connect('changed::icon-style',
                () => this._indicator.setIcon(this._iconPath())),
            this._settings.connect('changed::preload-at-login', () => {
                if (this._settings.get_boolean('preload-at-login'))
                    this._companion.ensureRunning();
            }),
        ];
        for (const key of ['panel-width', 'panel-height', 'panel-position', 'panel-margin']) {
            this._settingsIds.push(this._settings.connect(`changed::${key}`, () => {
                const w = this._companion.window;
                if (w && !this._closing)
                    this._place(w);
            }));
        }

        this._settingsIds.push(this._settings.connect('changed::panel-opacity', () => {
            const actor = this._companion.window?.get_compositor_private();
            if (actor && !this._closing)
                actor.opacity = this._opacity();
        }));

        Main.wm.addKeybinding('toggle-shortcut', this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._toggle());

        this._focusId = global.display.connect('notify::focus-window',
            () => this._onFocusChanged());
        // Clicks on the desktop, the top bar or other Shell UI do not move window
        // focus, so they are caught here.
        this._stageEventId = global.stage.connect('captured-event',
            (_s, event) => this._onStageEvent(event));

        // We stay enabled on the lock screen so Telegram keeps running there
        // (see "session-modes"), but nothing is shown while locked.
        this._sessionId = Main.sessionMode.connect('updated', () => this._syncSessionMode());
        this._syncSessionMode();
    }

    disable() {
        // This extension uses the "unlock-dialog" session mode so that disable()
        // is not called when the screen locks: Telegram keeps running in the
        // companion process and no messages are missed while locked. Nothing is
        // shown on the lock screen: _syncSessionMode() hides the button, closes
        // the panel and clears pop-ups, and the shortcut only works in normal mode.
        this._indicator.disconnect(this._toggleId);
        Main.wm.removeKeybinding('toggle-shortcut');
        global.display.disconnect(this._focusId);
        global.stage.disconnect(this._stageEventId);
        Main.sessionMode.disconnect(this._sessionId);
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._popups.destroy();
        this._popups = null;
        this._companion.destroy();
        this._companion = null;
        this._indicator.destroy();
        this._indicator = null;
        this._settings = null;
    }

    _iconPath() {
        const style = this._settings.get_string('icon-style');
        return GLib.build_filenamev([this.path, 'icons', `tgqp-${style}-symbolic.svg`]);
    }

    _syncBadge() {
        this._indicator?.setUnread(this._settings.get_boolean('show-badge') ? this._unread ?? 0 : 0);
    }

    _syncSessionMode() {
        const locked = Main.sessionMode.isLocked;
        this._indicator.visible = !locked;
        if (locked) {
            this._close(false);
            this._popups?.clear();
        }
    }

    _toggle() {
        if (this._companion.window && !this._closing) {
            this._close(true);
            return;
        }
        if (GLib.get_monotonic_time() / 1000 - (this._focusClosedAt ?? 0) < REOPEN_GUARD_MS)
            return;
        // The companion maps its window; _onWindowShown places and focuses it.
        this._companion.requestShow();
    }

    _geometry() {
        const margin = this._settings.get_int('panel-margin');
        const monitor = Main.layoutManager.primaryIndex;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor);
        const width = Math.min(this._settings.get_int('panel-width'), area.width - 2 * margin);
        const height = Math.min(this._settings.get_int('panel-height'), area.height - 2 * margin);
        const minX = area.x + margin;
        const maxX = area.x + area.width - width - margin;

        let x;
        switch (this._settings.get_string('panel-position')) {
        case 'left':
            x = minX;
            break;
        case 'center':
            x = Math.round(area.x + (area.width - width) / 2);
            break;
        case 'right':
            x = maxX;
            break;
        default: { // under the button
            const [bx] = this._indicator.get_transformed_position();
            const [bw] = this._indicator.get_transformed_size();
            x = Math.round(bx + bw / 2 - width / 2);
        }
        }
        x = Math.max(minX, Math.min(x, maxX));
        return {x, y: area.y + margin, width, height};
    }

    // Called when the companion window is created, before Mutter has placed
    // it. Mutter's initial placement would override a move made now, so the
    // window stays transparent until 'shown', then gets moved and faded in.
    _onWindowShown(w) {
        this._closing = false;
        this._hadFocus = false;
        this._place(w);
        w.get_compositor_private()?.set({opacity: 0});

        const shownId = w.connect('shown', () => {
            w.disconnect(shownId);
            this._place(w);
            this._animateIn(w);
            w.activate(global.get_current_time());
        });
    }

    _place(w) {
        const {x, y, width, height} = this._geometry();
        w.move_resize_frame(false, x, y, width, height);
    }

    // Whole-panel transparency, applied by the compositor (0-255).
    _opacity() {
        return Math.round(this._settings.get_int('panel-opacity') * 255 / 100);
    }

    _duration() {
        return this._settings.get_boolean('animations')
            ? this._settings.get_int('animation-duration') : 0;
    }

    _animateIn(w) {
        const actor = w.get_compositor_private();
        if (!actor)
            return;
        actor.remove_all_transitions();
        const duration = this._duration();
        if (!duration) {
            actor.set({opacity: this._opacity(), translation_y: 0, scale_x: 1, scale_y: 1});
            return;
        }
        actor.set({opacity: 0, translation_y: -SLIDE_PX, scale_x: 1, scale_y: 1});
        actor.ease({
            opacity: this._opacity(),
            translation_y: 0,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _close(animate) {
        const w = this._companion?.window;
        if (!w || this._closing)
            return;
        this._closing = true;
        const actor = w.get_compositor_private();
        const duration = Math.round(this._duration() * ANIM_OUT_RATIO);
        if (!animate || !actor || !duration) {
            this._companion.activate('hide');
            return;
        }
        actor.ease({
            opacity: 0,
            translation_y: -SLIDE_PX,
            duration,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            // The window may already be gone (companion exited mid-animation).
            onStopped: () => {
                if (this._companion?.window === w)
                    this._companion.activate('hide');
            },
        });
    }

    _closeFromOutside() {
        if (!this._settings.get_boolean('close-on-focus-loss') ||
            this._settings.get_boolean('pinned'))
            return;
        this._focusClosedAt = GLib.get_monotonic_time() / 1000;
        this._close(true);
    }

    _onFocusChanged() {
        const w = this._companion?.window;
        if (!w || this._closing)
            return;
        if (global.display.focus_window === w) {
            this._hadFocus = true;
            return;
        }
        // Ignore focus churn while the window is still appearing.
        if (this._hadFocus)
            this._closeFromOutside();
    }

    _onStageEvent(event) {
        const type = event.type();
        if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
            return Clutter.EVENT_PROPAGATE;
        const w = this._companion?.window;
        if (!w || this._closing)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        const r = w.get_frame_rect();
        const inside = x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
        // The button handles its own clicks (toggle).
        const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        const onButton = !!target && this._indicator.contains(target);
        if (!inside && !onButton)
            this._closeFromOutside();
        return Clutter.EVENT_PROPAGATE;
    }
}
