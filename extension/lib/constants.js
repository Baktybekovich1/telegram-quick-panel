// Shared between the extension, its preferences and the companion.
// Keep free of Shell-only imports.

// Gtk.Application id of the companion. It is also its Wayland app_id (wm_class)
// and its D-Bus name; the object path is derived from it.
export const APP_ID = 'io.github.baktybekovich1.TelegramQuickPanel';
export const APP_PATH = `/${APP_ID.replaceAll('.', '/')}`;

export const SCHEMA_ID = 'org.gnome.shell.extensions.telegram-quick-panel';
export const GETTEXT_DOMAIN = 'telegram-quick-panel';
