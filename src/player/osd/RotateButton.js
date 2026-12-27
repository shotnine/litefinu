/*
 * LiteFinU: the Rotate button of the player controls, for videos the TV shows
 * lying on their side. Sits to the left of Settings.
 */

import { i18n } from '../../utils/i18n.js';
import { toast } from '../../ui/Toast.js';

const ICON = `<svg width="32" height="32" viewBox="0 0 24 24"><path fill="currentColor" d="M16.48 2.52c3.27 1.55 5.61 4.72 5.97 8.48h1.5C23.44 4.84 18.29 0 12 0l-.66.03l3.81 3.81zm-6.25-.77a1.49 1.49 0 0 0-2.12 0L1.75 8.11a1.49 1.49 0 0 0 0 2.12l12.02 12.02c.59.59 1.54.59 2.12 0l6.36-6.36c.59-.59.59-1.54 0-2.12zm4.6 19.44L2.81 9.17l6.36-6.36l12.02 12.02zm-7.31.29C4.25 19.94 1.91 16.76 1.55 13H.05C.56 19.16 5.71 24 12 24l.66-.03l-3.81-3.81z"/></svg>`;

/** @returns {HTMLElement} */
export function createRotateButton() {
    const btn = document.createElement('button');
    btn.className = 'osd-btn osd-rotate-btn';
    btn.setAttribute('data-action', 'rotate');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('aria-label', 'Rotate');
    btn.innerHTML = ICON;
    return btn;
}

/**
 * Add the button to the controls of a server video.
 * @param {import('./OSDController.js').default} osd - Already mounted
 */
export function addRotateButton(osd) {
    const settings = osd._osdEl?.querySelector('.osd-controls-right [data-action="settings"]');
    if (osd._isAudio || !osd.player?.offersVertical || !settings) return;
    let last = 0;
    osd._pluginActions = osd._pluginActions || {};
    osd._pluginActions.rotate = () => {
        // One press can arrive as a key and as a click
        const now = Date.now();
        if (now - last < 400) return;
        last = now;
        const degrees = osd.player.rotate();
        if (degrees === null) toast.error(i18n.t('UsbRotateUnsupported'), 3000);
        else toast.show(i18n.t('UsbRotation', [String(degrees)]), 1500);
        osd.resetAutoHide();
    };
    osd._keepControlsFocus(() => settings.parentNode.insertBefore(createRotateButton(), settings));
}
