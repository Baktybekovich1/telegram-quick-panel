// Injected into web.telegram.org only (see main.js). It adapts the page to
// WebKitGTK and to running in a panel that is hidden most of the time, and
// tells the companion what WebKitGTK's API does not expose: the title, text and
// sender's picture of notifications, unused Escape presses, and when the
// interface is ready.
(() => {
    'use strict';
    const handler = window.webkit?.messageHandlers?.tgqp;
    if (!handler)
        return;

    // WebKit stops animation frames while the panel is hidden, but Telegram Web
    // waits for one while it starts, so a page loaded in the background would
    // never get past its first screen (and never notify). While hidden, hand
    // out frames from a slow timer instead; visible pages use real frames.
    const HIDDEN_FRAME_MS = 100;
    const nativeRequest = window.requestAnimationFrame.bind(window);
    const nativeCancel = window.cancelAnimationFrame.bind(window);
    const frames = new Map(); // id -> {callback, native, timer}
    let lastFrameId = 0;

    function takeFrame(id) {
        const frame = frames.get(id);
        if (!frame)
            return null;
        frames.delete(id);
        nativeCancel(frame.native);
        clearTimeout(frame.timer);
        return frame.callback;
    }

    function armTimer(id, frame) {
        frame.timer ??= setTimeout(() => takeFrame(id)?.(performance.now()), HIDDEN_FRAME_MS);
    }

    window.requestAnimationFrame = callback => {
        const id = ++lastFrameId;
        const frame = {callback};
        frame.native = nativeRequest(time => takeFrame(id)?.(time));
        frames.set(id, frame);
        if (document.hidden)
            armTimer(id, frame);
        return id;
    };
    window.cancelAnimationFrame = id => void takeFrame(id);
    document.addEventListener('visibilitychange', () => {
        if (document.hidden)
            frames.forEach((frame, id) => armTimer(id, frame));
    });

    // Telegram Web drops scrolled away video stickers from the page and leaves
    // stopping them to the browser. WebKitGTK keeps decoding them, each with a
    // dozen threads, so let go of those that have been off the page for a while
    // and give them their file back if they return.
    function releaseUnusedStickerVideos() {
        const CHECK_MS = 400;
        const CHECKS_BEFORE_RELEASE = 5;
        const videos = new Map(); // WeakRef -> {checks, src}
        let timer = 0;

        function check() {
            for (const [ref, state] of videos) {
                const video = ref.deref();
                if (!video) {
                    videos.delete(ref);
                } else if (video.isConnected) {
                    state.checks = 0;
                    if (state.src) {
                        video.setAttribute('src', state.src);
                        state.src = null;
                    }
                } else if (!state.src && video.classList.contains('media-sticker') &&
                    video.hasAttribute('src') && ++state.checks >= CHECKS_BEFORE_RELEASE) {
                    state.src = video.getAttribute('src');
                    video.removeAttribute('src');
                    video.load();
                }
            }
            if (!videos.size) {
                clearInterval(timer);
                timer = 0;
            }
        }

        const createElement = document.createElement;
        document.createElement = function (name, ...args) {
            const element = createElement.call(this, name, ...args);
            if (element instanceof HTMLVideoElement) {
                videos.set(new WeakRef(element), {checks: 0, src: null});
                timer ||= setInterval(check, CHECK_MS);
            }
            return element;
        };
    }

    // Telegram Web takes any "Safari" for one that cannot play WebM and leaves
    // video stickers out of the user's sets. WebKitGTK plays them (VP9 with
    // alpha, through GStreamer), so do not look like Safari if that is the case.
    if (document.createElement('video').canPlayType('video/webm; codecs="vp9"')) {
        const userAgent = navigator.userAgent.replace(/ Version\/\S+ Safari\/\S+/, '');
        Object.defineProperty(navigator, 'userAgent', {get: () => userAgent});
        // For other browsers Telegram Web draws stickers by passing canvases and
        // frames between (shared) workers, which crashes WebKitGTK 2.52 now and
        // then. Without these two it draws them on the page, as for Safari.
        delete window.SharedWorker;
        delete HTMLCanvasElement.prototype.transferControlToOffscreen;
        releaseUnusedStickerVideos();
    }

    // Telegram Web plays its short sounds (new message, sent, ...) with <audio>.
    // WebKitGTK announces every <audio> to the desktop as a media player, so
    // media widgets in the top bar would flash up with each message. Play
    // those sounds with Web Audio, which is not announced.
    const SOUND_RE = /(^|\/)assets\/audio\//;
    const NativeAudio = window.Audio;
    const sounds = new Map(); // url -> Promise<AudioBuffer>
    let audioContext = null;
    let soundsPlaying = 0;

    async function startSound(url, {volume, loop}) {
        audioContext ??= new AudioContext();
        if (!sounds.has(url)) {
            sounds.set(url, fetch(url).then(r => r.arrayBuffer())
                .then(data => audioContext.decodeAudioData(data)));
        }
        const source = audioContext.createBufferSource();
        source.buffer = await sounds.get(url);
        source.loop = loop;
        const gain = audioContext.createGain();
        gain.gain.value = volume;
        source.connect(gain).connect(audioContext.destination);
        soundsPlaying++;
        source.onended = () => {
            if (--soundsPlaying === 0)
                audioContext.suspend();
        };
        await audioContext.resume();
        source.start();
        return source;
    }

    window.Audio = function Audio(...args) {
        const element = new NativeAudio(...args);
        const nativeSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
        let sound = null; // {url, source}
        const stop = () => {
            const source = sound?.source;
            if (sound)
                sound.source = null;
            source?.then(s => s.stop()).catch(() => {});
        };
        Object.defineProperties(element, {
            src: {
                get: () => sound?.url ?? nativeSrc.get.call(element),
                set: value => {
                    stop();
                    sound = SOUND_RE.test(value) ? {url: String(value), source: null} : null;
                    if (!sound)
                        nativeSrc.set.call(element, value);
                },
            },
            play: {value: () => {
                if (!sound)
                    return NativeAudio.prototype.play.call(element);
                stop();
                sound.source = startSound(sound.url, element);
                return sound.source.then(() => {});
            }},
            pause: {value: () => (sound ? stop() : NativeAudio.prototype.pause.call(element))},
        });
        return element;
    };
    window.Audio.prototype = NativeAudio.prototype;

    // The panel's title bar takes the color of Telegram's current theme.
    let lastColor = '';
    function reportColor() {
        const color = getComputedStyle(document.documentElement)
            .getPropertyValue('--surface-color').trim();
        if (color && color !== lastColor) {
            lastColor = color;
            handler.postMessage(JSON.stringify({kind: 'color', color}));
        }
    }
    document.addEventListener('DOMContentLoaded', () => {
        reportColor();
        new MutationObserver(reportColor).observe(document.documentElement,
            {attributes: true, attributeFilter: ['class', 'style']});
    });

    // Tell the companion when there is something to show instead of its spinner.
    const readyTimer = setInterval(() => {
        // Any screen will do: chats, sign-in, passcode, ...
        if ((document.body?.innerText.trim().length ?? 0) < 20)
            return;
        clearInterval(readyTimer);
        reportColor();
        handler.postMessage(JSON.stringify({kind: 'ready'}));
    }, 150);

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
