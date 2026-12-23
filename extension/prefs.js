// Preferences window (opened from the Extensions app).

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from
    'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {APP_ID, APP_PATH} from './lib/constants.js';

// System keybinding schemas checked for conflicts with our shortcut.
const KEYBINDING_SCHEMAS = [
    'org.gnome.desktop.wm.keybindings',
    'org.gnome.shell.keybindings',
    'org.gnome.mutter.keybindings',
    'org.gnome.mutter.wayland.keybindings',
    'org.gnome.settings-daemon.plugins.media-keys',
];

function normalizeAccel(accel) {
    const [ok, keyval, mods] = Gtk.accelerator_parse(accel);
    return ok && keyval ? `${Gdk.keyval_to_lower(keyval)}:${mods}` : null;
}

// Returns a human readable name of a system shortcut using `accel`, or null.
function findConflict(accel) {
    const wanted = normalizeAccel(accel);
    if (!wanted)
        return null;
    const source = Gio.SettingsSchemaSource.get_default();
    for (const id of KEYBINDING_SCHEMAS) {
        const schema = source.lookup(id, true);
        if (!schema)
            continue;
        const settings = new Gio.Settings({settings_schema: schema});
        for (const key of schema.list_keys()) {
            const type = schema.get_key(key).get_value_type().dup_string();
            let values;
            if (type === 'as')
                values = settings.get_strv(key);
            else if (type === 's')
                values = [settings.get_string(key)];
            else
                continue;
            if (values.some(v => v && normalizeAccel(v) === wanted))
                return schema.get_key(key).get_summary() || key;
        }
    }
    return null;
}

function callCompanion(action) {
    Gio.DBus.session.call(APP_ID, APP_PATH, 'org.gtk.Actions', 'Activate',
        new GLib.Variant('(sava{sv})', [action, [], {}]),
        null, Gio.DBusCallFlags.NONE, -1, null, null);
}

export default class QuickPanelPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings; // keep alive with the window
        window.set_default_size(640, 720);

        window.add(this._panelPage(window, settings));
        window.add(this._notificationsPage(settings));
    }

    // --- pages -------------------------------------------------------------

    _panelPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Panel'),
            icon_name: 'preferences-desktop-display-symbolic',
        });

        const size = new Adw.PreferencesGroup({title: _('Size and position')});
        size.add(this._spin(settings, 'panel-width', _('Width'), 360, 900, 10));
        size.add(this._spin(settings, 'panel-height', _('Height'),
            400, 1400, 10, _('Never taller than the screen')));
        size.add(this._combo(settings, 'panel-position', _('Position'), [
            ['under-icon', _('Under the icon')],
            ['left', _('Left edge')],
            ['center', _('Center')],
            ['right', _('Right edge')],
        ]));
        size.add(this._spin(settings, 'panel-margin', _('Gap to the top bar and edges'), 0, 48, 1));
        page.add(size);

        const look = new Adw.PreferencesGroup({title: _('Appearance')});
        look.add(this._switch(settings, 'show-header', _('Title bar'),
            _('Pin, reload, settings and close buttons')));
        look.add(this._combo(settings, 'icon-style', _('Top bar icon'), [
            ['plane', _('Paper plane')],
            ['bubble-dots', _('Chat bubble')],
            ['bubbles', _('Two chat bubbles')],
            ['plane-circle', _('Paper plane in a circle')],
            ['bubble-down', _('Bubble with arrow')],
        ]));
        look.add(this._combo(settings, 'theme', _('Theme'), [
            ['system', _('Follow system')],
            ['dark', _('Dark')],
            ['light', _('Light')],
        ], _('Telegram follows it when its own theme is set to "System"')));
        look.add(this._spin(settings, 'corner-radius', _('Corner radius'), 0, 28, 1));
        look.add(this._spin(settings, 'panel-opacity', _('Opacity, %'), 50, 100, 5,
            _('The whole panel, including Telegram itself')));
        look.add(this._switch(settings, 'animations', _('Animations')));
        const duration = this._spin(settings, 'animation-duration',
            _('Animation duration, ms'), 60, 600, 10);
        settings.bind('animations', duration, 'sensitive', Gio.SettingsBindFlags.GET);
        look.add(duration);
        page.add(look);

        const behaviour = new Adw.PreferencesGroup({title: _('Behaviour')});
        behaviour.add(this._switch(settings, 'close-on-focus-loss', _('Close when clicking outside')));
        behaviour.add(this._switch(settings, 'close-on-escape', _('Close with Escape'),
            _('Only when Telegram itself does not use the key')));
        behaviour.add(this._switch(settings, 'show-badge', _('New message counter on the icon')));
        behaviour.add(this._switch(settings, 'preload-at-login', _('Start Telegram at login'),
            _('Off: uses no memory until the first click, but notifications arrive only after that')));
        page.add(behaviour);

        const keys = new Adw.PreferencesGroup({title: _('Keyboard')});
        keys.add(this._shortcutRow(window, settings, 'toggle-shortcut', _('Open or close the panel')));
        page.add(keys);

        const tools = new Adw.PreferencesGroup({title: _('Telegram')});
        tools.add(this._buttonRow(_('Reload Telegram Web'), _('Reload'),
            () => callCompanion('reload')));
        tools.add(this._buttonRow(_('Restart Telegram'),
            _('Restart'), () => callCompanion('quit'),
            _('Your sign-in is kept')));
        page.add(tools);

        return page;
    }

    _notificationsPage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Notifications'),
            icon_name: 'preferences-system-notifications-symbolic',
        });

        const group = new Adw.PreferencesGroup({
            title: _('Desktop notifications'),
            description: _('Shown for what Telegram Web itself notifies about. ' +
                'Telegram\'s own settings (Settings → Notifications and Sounds) also apply, ' +
                'including message previews.'),
        });
        group.add(this._switch(settings, 'notifications-enabled', _('Show notifications')));
        const dependent = [
            this._combo(settings, 'notification-style', _('Style'), [
                ['popup', _('Own pop-up with reply field')],
                ['system', _('Standard GNOME notifications')],
            ]),
            this._spin(settings, 'notification-timeout', _('Pop-up stays for, seconds'), 3, 60, 1,
                _('Hovering or typing keeps it open')),
            this._spin(settings, 'popup-width', _('Pop-up width'), 280, 560, 10),
            this._combo(settings, 'popup-position', _('Pop-up position'), [
                ['under-icon', _('Under the icon')],
                ['left', _('Left edge')],
                ['center', _('Center')],
                ['right', _('Right edge')],
            ]),
            this._spin(settings, 'popup-opacity', _('Pop-up background opacity, %'), 40, 100, 5),
            this._spin(settings, 'popup-max', _('Chats shown at once'), 1, 5, 1,
                _('Messages from one chat are grouped in one pop-up')),
            this._switch(settings, 'notification-preview', _('Show message text')),
            this._switch(settings, 'notification-avatar', _('Show sender picture')),
            this._switch(settings, 'notification-reply-button', _('Reply from the notification'),
                _('Pop-up: a reply field. Standard: a button that opens the chat')),
            this._switch(settings, 'notifications-when-open', _('Also while the panel is open')),
        ];
        for (const row of dependent) {
            settings.bind('notifications-enabled', row, 'sensitive', Gio.SettingsBindFlags.GET);
            group.add(row);
        }
        page.add(group);
        return page;
    }

    // --- rows --------------------------------------------------------------

    _switch(settings, key, title, subtitle = null) {
        const row = new Adw.SwitchRow({title});
        if (subtitle)
            row.subtitle = subtitle;
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _spin(settings, key, title, min, max, step, subtitle = null) {
        const row = Adw.SpinRow.new_with_range(min, max, step);
        row.title = title;
        if (subtitle)
            row.subtitle = subtitle;
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    // choices: [[value, label], ...]
    _combo(settings, key, title, choices, subtitle = null) {
        const row = new Adw.ComboRow({
            title,
            model: Gtk.StringList.new(choices.map(c => c[1])),
        });
        if (subtitle)
            row.subtitle = subtitle;
        const sync = () => {
            const i = choices.findIndex(c => c[0] === settings.get_string(key));
            row.selected = Math.max(i, 0);
        };
        sync();
        const id = settings.connect(`changed::${key}`, sync);
        row.connect('notify::selected', () => {
            const value = choices[row.selected]?.[0];
            if (value && value !== settings.get_string(key))
                settings.set_string(key, value);
        });
        row.connect('destroy', () => settings.disconnect(id));
        return row;
    }

    _buttonRow(title, label, onClick, subtitle = null) {
        const row = new Adw.ActionRow({title});
        if (subtitle)
            row.subtitle = subtitle;
        const button = new Gtk.Button({label, valign: Gtk.Align.CENTER});
        button.connect('clicked', onClick);
        row.add_suffix(button);
        return row;
    }

    _shortcutRow(window, settings, key, title) {
        const row = new Adw.ActionRow({title});
        const label = new Gtk.ShortcutLabel({
            disabled_text: _('Disabled'),
            valign: Gtk.Align.CENTER,
        });
        const sync = () => {
            label.accelerator = settings.get_strv(key)[0] ?? '';
        };
        sync();
        const id = settings.connect(`changed::${key}`, sync);
        row.connect('destroy', () => settings.disconnect(id));

        const button = new Gtk.Button({label: _('Change'), valign: Gtk.Align.CENTER});
        button.connect('clicked', () => this._captureShortcut(window, settings, key));
        row.add_suffix(label);
        row.add_suffix(button);
        row.activatable_widget = button;
        return row;
    }

    _captureShortcut(window, settings, key) {
        const status = new Adw.StatusPage({
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
            title: _('Press the new shortcut'),
            description: _('Escape to cancel, Backspace to disable'),
        });
        const dialog = new Adw.Dialog({
            title: _('Shortcut'),
            content_width: 420,
            content_height: 300,
            child: status,
        });

        const controller = new Gtk.EventControllerKey();
        controller.connect('key-pressed', (_c, keyval, keycode, state) => {
            const mask = state & Gtk.accelerator_get_default_mod_mask() &
                ~Gdk.ModifierType.LOCK_MASK;
            if (!mask && keyval === Gdk.KEY_Escape) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            if (!mask && keyval === Gdk.KEY_BackSpace) {
                settings.set_strv(key, []);
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            // Wait for a real key; a shortcut needs at least one modifier.
            if (!mask || !Gtk.accelerator_valid(keyval, mask))
                return Gdk.EVENT_STOP;

            const accel = Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask);
            const conflict = findConflict(accel);
            if (conflict) {
                status.description = _('Already used by "%s". Try another one.').replace('%s', conflict);
                return Gdk.EVENT_STOP;
            }
            settings.set_strv(key, [accel]);
            dialog.close();
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(controller);
        dialog.present(window);
    }
}
