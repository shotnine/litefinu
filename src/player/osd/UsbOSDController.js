/*
 * ============================================================================
 * UsbOSDController - the Litefin player OSD for files on a USB drive
 * ============================================================================
 *
 * The regular OSDController with what needs a Jellyfin server taken out
 * (favorite, chapters, queue, lyrics, SyncPlay, description, quality and
 * media info), Previous/Next walking the files of the folder, and a Rotate
 * button for videos filmed sideways.
 * ============================================================================
 */

import OSDController from './OSDController.js';

/** Controls that only make sense with a server behind them. */
const HIDDEN_ACTIONS = [
    'previousChapter',
    'nextChapter',
    'chapters',
    'queue',
    'lyrics',
    'syncplay',
    'description',
    'favorite',
    'lock'
];

/** Settings menu entries that need a server item or media source. */
const HIDDEN_SETTINGS = ['mediaInfo', 'quality', 'playbackMode', 'repeatMode', 'playbackInfo'];

const ROTATE_ICON = `<svg width="32" height="32" viewBox="0 0 24 24"><path fill="currentColor" d="M16.48 2.52c3.27 1.55 5.61 4.72 5.97 8.48h1.5C23.44 4.84 18.29 0 12 0l-.66.03l3.81 3.81zm-6.25-.77a1.49 1.49 0 0 0-2.12 0L1.75 8.11a1.49 1.49 0 0 0 0 2.12l12.02 12.02c.59.59 1.54.59 2.12 0l6.36-6.36c.59-.59.59-1.54 0-2.12zm4.6 19.44L2.81 9.17l6.36-6.36l12.02 12.02zm-7.31.29C4.25 19.94 1.91 16.76 1.55 13H.05C.56 19.16 5.71 24 12 24l.66-.03l-3.81-3.81z"/></svg>`;

const ROTATE_DEBOUNCE_MS = 400;

export default class UsbOSDController extends OSDController {
    /**
     * @param {import('../../tizen/UsbAvPlayer.js').UsbAvPlayer} player
     * @param {Object} options - OSDController options, plus:
     * @param {function(): boolean} options.hasPrevious
     * @param {function(): boolean} options.hasNext
     * @param {function(): void} [options.onRotate]
     */
    constructor(player, options = {}) {
        super(player, options);
        this._usb = {
            hasPrevious: options.hasPrevious || (() => false),
            hasNext: options.hasNext || (() => false),
            onRotate: options.onRotate || null,
            lastRotate: 0
        };
        // Read by SettingsMenu and TrackMenu
        this.hiddenSettings = HIDDEN_SETTINGS;
        this.subtitleExtrasEnabled = false;
    }

    render() {
        const el = super.render();

        for (let i = 0; i < HIDDEN_ACTIONS.length; i++) {
            const btn = el.querySelector(`[data-action="${HIDDEN_ACTIONS[i]}"]`);
            if (btn) {
                // Inline display:none survives the base class toggling .hidden
                btn.style.display = 'none';
                btn.setAttribute('tabindex', '-1');
            }
        }

        if (!this._isAudio) {
            const settingsBtn = el.querySelector('.osd-controls-right [data-action="settings"]');
            if (settingsBtn) {
                const rotateBtn = document.createElement('button');
                rotateBtn.className = 'osd-btn osd-rotate-btn';
                rotateBtn.setAttribute('data-action', 'rotate');
                rotateBtn.setAttribute('tabindex', '0');
                rotateBtn.setAttribute('aria-label', 'Rotate');
                rotateBtn.innerHTML = ROTATE_ICON;
                settingsBtn.parentNode.insertBefore(rotateBtn, settingsBtn);
            }
        }

        return el;
    }

    /** Previous/Next follow the files of the folder rather than the play queue. */
    _updateNavigationButtons() {
        if (!this._osdEl) return;
        this._updateSkipButtonIcons();
        const toggle = (action, enabled) => {
            const btn = this._osdEl.querySelector(`[data-action="${action}"]`);
            if (!btn) return;
            btn.classList.toggle('osd-btn-disabled', !enabled);
            btn.setAttribute('tabindex', enabled ? '0' : '-1');
        };
        toggle('previousTrack', this._usb.hasPrevious());
        toggle('nextTrack', this._usb.hasNext());
    }

    _executeActionDirect(action) {
        if (action === 'rotate') {
            const now = Date.now();
            if (now - this._usb.lastRotate < ROTATE_DEBOUNCE_MS) return;
            this._usb.lastRotate = now;
            if (this._usb.onRotate) this._usb.onRotate();
            this.resetAutoHide();
            return;
        }
        // Playback data reads a server media source; just show the OSD instead
        if (action === 'playbackInfo') {
            this.show();
            return;
        }
        super._executeActionDirect(action);
    }
}
