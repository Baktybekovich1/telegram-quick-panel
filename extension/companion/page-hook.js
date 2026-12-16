// Injected into web.telegram.org only (see main.js). It does not change what
// Telegram does: it lets every notification through unchanged and, alongside,
// tells the companion its title, text and the sender's picture, which the
// WebKitGTK notification API does not expose.
(() => {
    'use strict';
    const handler = window.webkit?.messageHandlers?.tgqp;
    if (!handler)
        return;

    const MAX_ICON_BYTES = 256 * 1024;

    async function iconToDataUrl(icon) {
        if (typeof icon !== 'string' || !icon)
            return '';
        try {
            const blob = await (await fetch(icon)).blob();
            if (!blob.type.startsWith('image/') || blob.size > MAX_ICON_BYTES)
                return '';
            return await new Promise(resolve => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result));
                reader.onerror = () => resolve('');
                reader.readAsDataURL(blob);
            });
        } catch {
            return '';
        }
    }

    async function report(kind, title, options) {
        const o = options ?? {};
        handler.postMessage(JSON.stringify({
            kind,
            tag: String(o.tag ?? ''),
            title: String(title ?? ''),
            body: String(o.body ?? ''),
            icon: await iconToDataUrl(o.icon),
        }));
    }

    const Native = window.Notification;
    if (Native) {
        const Hooked = function Notification(title, options) {
            const n = new Native(title, options);
            report('page', title, options);
            return n;
        };
        Hooked.prototype = Native.prototype;
        Object.defineProperty(Hooked, 'permission', {get: () => Native.permission});
        Object.defineProperty(Hooked, 'maxActions', {get: () => Native.maxActions});
        Hooked.requestPermission = (...args) => Native.requestPermission(...args);
        window.Notification = Hooked;
    }

    // Escape closes the panel only when Telegram did not use the key itself
    // (closing a menu, a pop-up or the media viewer). Checked after Telegram's
    // own handlers ran.
    const OVERLAYS = '.media-viewer-whole, .popup.active, .btn-menu.active, ' +
        '.emoji-dropdown.active, .is-visible[role="dialog"]';
    let overlayOpen = false;
    // Capture phase: runs before any of Telegram's handlers.
    window.addEventListener('keydown', event => {
        if (event.key === 'Escape')
            overlayOpen = !!document.querySelector(OVERLAYS);
    }, true);
    // Bubble phase on window: runs after them, unless they stopped the event.
    window.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.repeat || overlayOpen)
            return;
        setTimeout(() => {
            if (!event.defaultPrevented)
                handler.postMessage(JSON.stringify({kind: 'escape'}));
        }, 0);
    });

    const proto = window.ServiceWorkerRegistration?.prototype;
    if (proto?.showNotification) {
        const original = proto.showNotification;
        proto.showNotification = function (title, options) {
            report('sw', title, options);
            return original.call(this, title, options);
        };
    }
})();
