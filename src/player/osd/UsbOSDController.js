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
import { createRotateButton } from './RotateButton.js';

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
                settingsBtn.parentNode.insertBefore(createRotateButton(), settingsBtn);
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
