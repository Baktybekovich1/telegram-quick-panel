// Top bar button with an unread badge. It has no menu: a click emits 'toggle'.

import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

export const Indicator = GObject.registerClass({
    Signals: {'toggle': {}},
}, class TgqpIndicator extends PanelMenu.Button {
    _init(iconPath, name) {
        super._init(0.5, name, true);

        const box = new St.Widget({layout_manager: new Clutter.BinLayout()});
        this._icon = new St.Icon({style_class: 'system-status-icon'});
        this.setIcon(iconPath);
        box.add_child(this._icon);
        this._badge = new St.Label({
            style_class: 'tgqp-badge',
            visible: false,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
        });
        box.add_child(this._badge);
        this.add_child(box);
    }

    setIcon(path) {
        this._icon.gicon = new Gio.FileIcon({file: Gio.File.new_for_path(path)});
    }

    setUnread(count) {
        this._badge.visible = count > 0;
        this._badge.text = count > 99 ? '99+' : String(count);
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            this.emit('toggle');
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_key_release_event(event) {
        const key = event.get_key_symbol();
        if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter ||
            key === Clutter.KEY_space) {
            this.emit('toggle');
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});
