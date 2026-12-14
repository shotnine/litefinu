/**
 * ============================================================================
 * Litefin Tizen - USB Storage Access
 * ============================================================================
 * Thin promise wrapper over the Tizen Filesystem API for browsing removable
 * (USB) drives plugged into a Samsung TV.
 *
 * Uses the File-handle API (resolve / listFiles / toURI). It is marked
 * deprecated since Tizen 5.0 but still ships on every TV firmware, and it is
 * the only flavour available on Tizen 2.3–4.0, so one code path covers all
 * build tiers.
 *
 * Paths handled here are *virtual* paths: the storage label followed by the
 * folder names, e.g. "removable_sda1/Movies/Action". They are what
 * tizen.filesystem.resolve() accepts and are safe to put in a route query.
 *
 * Requires the http://tizen.org/privilege/filesystem.read privilege.
 * ============================================================================
 */

import { logger } from '../utils/Logger.js';

const log = logger.create('UsbStorage');

/** Extensions AVPlay can open from local storage. */
const VIDEO_EXTENSIONS = [
    'mkv',
    'mp4',
    'm4v',
    'avi',
    'mov',
    'wmv',
    'asf',
    'flv',
    'webm',
    'ts',
    'm2ts',
    'mts',
    'mpg',
    'mpeg',
    'vob',
    '3gp',
    'divx',
    'ogv'
];
const AUDIO_EXTENSIONS = ['mp3', 'flac', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'wma', 'ac3', 'dts', 'mka'];
const SUBTITLE_EXTENSIONS = ['srt', 'smi', 'sami', 'ass', 'ssa', 'sub', 'vtt'];

/** Folders created by the TV / OS that only add noise to the listing. */
const HIDDEN_NAMES = ['System Volume Information', '$RECYCLE.BIN', 'lost+found', 'LOST.DIR'];

/**
 * Lower-cased extension of a file name, without the dot.
 * @param {string} name
 * @returns {string}
 */
export function getExtension(name) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.substring(dot + 1).toLowerCase() : '';
}

/**
 * Classify a file by extension.
 * @param {string} name
 * @returns {'video'|'audio'|'subtitle'|null}
 */
export function getMediaKind(name) {
    const ext = getExtension(name);
    if (VIDEO_EXTENSIONS.indexOf(ext) !== -1) return 'video';
    if (AUDIO_EXTENSIONS.indexOf(ext) !== -1) return 'audio';
    if (SUBTITLE_EXTENSIONS.indexOf(ext) !== -1) return 'subtitle';
    return null;
}

/**
 * File name without its extension.
 * @param {string} name
 * @returns {string}
 */
export function stripExtension(name) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.substring(0, dot) : name;
}

/**
 * Turn a file:// URI from File.toURI() into the absolute Linux path that
 * AVPlay.open() and setExternalSubtitlePath() expect.
 * @param {string} uri
 * @returns {string}
 */
export function uriToPath(uri) {
    if (!uri) return '';
    let path = uri.indexOf('file://') === 0 ? uri.substring(7) : uri;
    try {
        path = decodeURI(path);
    } catch (_) {
        // Keep the raw path when it holds a stray "%"
    }
    return path;
}

class UsbStorage {
    constructor() {
        this._listenerId = null;
        /** Raw storages from the last listStorages() call, shown when no drive is found. */
        this.lastStorages = [];
    }

    /**
     * Whether this runtime exposes the Tizen filesystem API at all.
     * @returns {boolean}
     */
    isSupported() {
        try {
            return (
                typeof tizen !== 'undefined' &&
                !!tizen.filesystem &&
                typeof tizen.filesystem.listStorages === 'function' &&
                typeof tizen.filesystem.resolve === 'function'
            );
        } catch (_) {
            return false;
        }
    }

    /**
     * List mounted removable drives.
     * @returns {Promise<Array<{label: string, name: string}>>}
     */
    listDrives() {
        return new Promise((resolve, reject) => {
            if (!this.isSupported()) {
                resolve([]);
                return;
            }
            try {
                tizen.filesystem.listStorages(
                    (storages) => {
                        const drives = [];
                        let usbIndex = 0;
                        this.lastStorages = [];
                        for (let i = 0; i < (storages || []).length; i++) {
                            const s = storages[i];
                            if (!s) continue;
                            this.lastStorages.push({
                                label: String(s.label),
                                type: String(s.type),
                                state: String(s.state)
                            });
                            if (!isRemovableStorage(s)) continue;
                            usbIndex++;
                            drives.push({ label: s.label, name: this._driveName(s.label, usbIndex) });
                        }
                        log.info(`Found ${drives.length} removable drive(s)`, drives);
                        resolve(drives);
                    },
                    (err) => {
                        log.warn('listStorages failed', err && err.message);
                        reject(new Error((err && err.message) || 'listStorages failed'));
                    }
                );
            } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    /**
     * List the folders and playable files in a virtual directory path.
     * Folders come first, then files, each sorted by name (natural order).
     *
     * @param {string} path - Virtual path, e.g. "removable_sda1/Movies"
     * @returns {Promise<Array<{name: string, path: string, isDirectory: boolean,
     *   kind: string|null, size: number, uri: string}>>}
     */
    listDirectory(path) {
        return new Promise((resolve, reject) => {
            if (!this.isSupported()) {
                reject(new Error('Filesystem API not available'));
                return;
            }
            try {
                tizen.filesystem.resolve(
                    path,
                    (dir) => {
                        if (!dir || !dir.isDirectory) {
                            reject(new Error('Not a directory: ' + path));
                            return;
                        }
                        dir.listFiles(
                            (files) => resolve(this._toEntries(path, files)),
                            (err) => reject(new Error((err && err.message) || 'listFiles failed'))
                        );
                    },
                    (err) => reject(new Error((err && err.message) || 'resolve failed')),
                    'r'
                );
            } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    /**
     * Watch for drives being plugged in or removed.
     * @param {Function} callback - Called with no arguments on any change
     */
    watch(callback) {
        this.unwatch();
        if (!this.isSupported() || typeof tizen.filesystem.addStorageStateChangeListener !== 'function') return;
        try {
            this._listenerId = tizen.filesystem.addStorageStateChangeListener(
                () => {
                    try {
                        callback();
                    } catch (err) {
                        log.warn('Storage change callback failed', err);
                    }
                },
                () => {}
            );
        } catch (err) {
            log.warn('addStorageStateChangeListener failed', err && err.message);
        }
    }

    /** Stop watching drive changes. */
    unwatch() {
        if (this._listenerId === null) return;
        try {
            tizen.filesystem.removeStorageStateChangeListener(this._listenerId);
        } catch (_) {
            // Listener already gone
        }
        this._listenerId = null;
    }

    // ========================================================================
    // Internals
    // ========================================================================

    /**
     * @param {string} parentPath
     * @param {Array} files - Tizen File handles
     * @returns {Array}
     * @private
     */
    _toEntries(parentPath, files) {
        const entries = [];
        for (let i = 0; i < files.length; i++) {
            const f = files[i];
            const name = f.name;
            if (!name || name.charAt(0) === '.' || HIDDEN_NAMES.indexOf(name) !== -1) continue;

            const isDirectory = !!f.isDirectory;
            const kind = isDirectory ? null : getMediaKind(name);
            if (!isDirectory && !kind) continue;

            let uri = '';
            try {
                uri = f.toURI();
            } catch (_) {
                uri = '';
            }

            entries.push({
                name,
                path: parentPath + '/' + name,
                isDirectory,
                kind,
                size: isDirectory ? 0 : f.fileSize || 0,
                uri
            });
        }

        entries.sort((a, b) => {
            if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
            return compareNatural(a.name, b.name);
        });
        return entries;
    }

    /**
     * Friendly label for a storage, e.g. "removable_sda1" → "USB 1 (sda1)".
     * @private
     */
    _driveName(label, index) {
        const match = /^removable[_/]?(.*)$/i.exec(label || '');
        const suffix = match && match[1] ? ` (${match[1]})` : '';
        return `USB ${index}${suffix}`;
    }
}

/**
 * Whether a storage from listStorages() is a USB drive.
 *
 * Samsung firmwares disagree on the details: the type is usually
 * "EXTERNAL" but not always, labels look like "removable_sda1" or
 * "removable/usb1", and some report a plugged-in drive with a state other
 * than "MOUNTED". Accept anything that looks removable unless the TV says
 * outright that it is gone or unusable.
 * @param {{label: string, type: string, state: string}} s
 * @returns {boolean}
 */
export function isRemovableStorage(s) {
    const type = String(s.type || '');
    const label = String(s.label || '');
    const state = String(s.state || '').toUpperCase();
    if (state === 'REMOVED' || state === 'UNMOUNTABLE') return false;
    return /external|removable|mmc|usb/i.test(type) || /removable|usb/i.test(label);
}

/**
 * Natural, case-insensitive compare so "Episode 2" sorts before "Episode 10".
 * Avoids Intl/localeCompare options, which old Tizen engines ignore.
 */
export function compareNatural(a, b) {
    const ax = a.toLowerCase().match(/(\d+|\D+)/g) || [];
    const bx = b.toLowerCase().match(/(\d+|\D+)/g) || [];
    const len = Math.min(ax.length, bx.length);
    for (let i = 0; i < len; i++) {
        const x = ax[i];
        const y = bx[i];
        if (x === y) continue;
        const xn = /^\d/.test(x);
        const yn = /^\d/.test(y);
        if (xn && yn) {
            const diff = parseInt(x, 10) - parseInt(y, 10);
            if (diff !== 0) return diff;
            continue;
        }
        return x < y ? -1 : 1;
    }
    return ax.length - bx.length;
}

export const usbStorage = new UsbStorage();

/**
 * Read a small text file (a subtitle) from a USB drive.
 * Tries tizen.filesystem with the virtual path, then an XHR on the file:// URI.
 * @param {string} [virtualPath] - e.g. "removable_sda1/Movies/Movie.srt"
 * @param {string} [uri] - file:// URI of the same file
 * @returns {Promise<string>}
 */
export function readUsbText(virtualPath, uri) {
    const viaTizen = () =>
        new Promise((resolve, reject) => {
            if (!virtualPath || typeof tizen === 'undefined' || !tizen.filesystem) {
                reject(new Error('No filesystem API'));
                return;
            }
            try {
                tizen.filesystem.resolve(
                    virtualPath,
                    (file) =>
                        file.readAsText(
                            (text) => resolve(text),
                            (err) => reject(new Error((err && err.message) || 'readAsText failed')),
                            'UTF-8'
                        ),
                    (err) => reject(new Error((err && err.message) || 'resolve failed')),
                    'r'
                );
            } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    const viaXhr = () =>
        new Promise((resolve, reject) => {
            if (!uri) {
                reject(new Error('No URI'));
                return;
            }
            const xhr = new XMLHttpRequest();
            xhr.open('GET', uri, true);
            xhr.onload = () => (xhr.responseText ? resolve(xhr.responseText) : reject(new Error('Empty file')));
            xhr.onerror = () => reject(new Error('XHR failed'));
            xhr.send();
        });
    return viaTizen().catch((err) => {
        log.warn('readAsText failed, trying XHR', err && err.message);
        return viaXhr();
    });
}
