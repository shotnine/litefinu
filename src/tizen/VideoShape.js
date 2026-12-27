/*
 * ============================================================================
 * VideoShape - works out how a vertical video has to be sized (LiteFinU)
 * ============================================================================
 *
 * Samsung's AVPlay letterboxes landscape video well but often stretches
 * vertical video across the whole 16:9 screen. Phones make it harder: they
 * store a sideways 1920x1080 picture plus a "turn 90 degrees" note, so the
 * stored size says landscape while the TV shows it upright.
 *
 * These helpers find the shape as shown, and the rectangle it belongs in. The
 * player then asks AVPlay to fill exactly that rectangle.
 * ============================================================================
 */

/** Shape used for "Vertical" when nothing is known about the video. */
const DEFAULT_VERTICAL = 9 / 16;

/** @returns {boolean} Whether a rotation swaps width and height */
export function isSideways(degrees) {
    return Math.abs(Number(degrees) || 0) % 180 === 90;
}

/**
 * Width / height on screen once the picture is turned by the app.
 *
 * A vertical video is only turned because the TV shows it lying on its side, so
 * it ends up upright. A landscape one swaps with every quarter turn.
 *
 * @param {number} aspect - True width / height of the video, 0 when unknown
 * @param {number} rotation - Degrees the app turns it
 * @returns {number}
 */
export function shownAspect(aspect, rotation) {
    return aspect > 1 && isSideways(rotation) ? 1 / aspect : aspect;
}

/**
 * Next step of the Rotate button. The first one follows the file's own note
 * ("rotation": -90 means it needs a quarter turn clockwise), so it is most
 * likely the right one.
 */
export function nextRotation(current, noted) {
    if (!current && isSideways(noted)) return ((-noted % 360) + 360) % 360;
    return (current + 90) % 360;
}

/**
 * Width / height the player has to enforce, or 0 to leave the sizing to the TV.
 *
 * @param {string} mode - Aspect ratio setting; 'vertical' forces an upright shape
 * @param {number} aspect - Width / height as shown on screen, 0 when unknown
 * @returns {number}
 */
export function verticalAspect(mode, aspect) {
    if (mode === 'vertical') {
        if (!(aspect > 0) || aspect === 1) return DEFAULT_VERTICAL;
        return aspect > 1 ? 1 / aspect : aspect;
    }
    return mode === 'auto' && aspect > 0 && aspect < 1 ? aspect : 0;
}

/**
 * Largest centred rectangle of a shape inside the screen.
 * @returns {{x: number, y: number, width: number, height: number}}
 */
export function fitRect(aspect, screenWidth, screenHeight) {
    let width = screenWidth;
    let height = screenHeight;
    if (aspect < screenWidth / screenHeight) width = Math.round(screenHeight * aspect);
    else height = Math.round(screenWidth / aspect);
    return {
        x: Math.round((screenWidth - width) / 2),
        y: Math.round((screenHeight - height) / 2),
        width,
        height
    };
}

// ============================================================================
// MP4 / MOV headers
// ============================================================================

const MAX_BOXES = 200;

function uint32(bytes, at) {
    return (
        (bytes[at] & 255) * 16777216 + (bytes[at + 1] & 255) * 65536 + (bytes[at + 2] & 255) * 256 + (bytes[at + 3] & 255)
    );
}

/**
 * Find the picture size and rotation in an MP4/MOV file, reading only the few
 * headers needed.
 *
 * @param {function(number, number): ArrayLike<number>} read - (position, count) to bytes
 * @param {number} fileSize
 * @returns {{width: number, height: number, rotation: number}|null}
 */
export function readMp4Shape(read, fileSize) {
    let budget = MAX_BOXES;

    /** Calls visit(type, contentStart, end) for each box; stops at the first result. */
    const walk = (start, end, visit) => {
        let at = start;
        while (at + 8 <= end && budget-- > 0) {
            const head = read(at, 16);
            let size = uint32(head, 0);
            const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
            let headerSize = 8;
            if (size === 1) {
                size = uint32(head, 8) * 4294967296 + uint32(head, 12);
                headerSize = 16;
            } else if (size === 0) {
                size = end - at;
            }
            if (size < headerSize || at + size > end) return null;
            const found = visit(type, at + headerSize, at + size);
            if (found) return found;
            at += size;
        }
        return null;
    };

    const readTrackHeader = (start) => {
        const box = read(start, 96);
        const matrix = (box[0] === 1 ? 52 : 40);
        const a = uint32(box, matrix) | 0;
        const b = uint32(box, matrix + 4) | 0;
        const width = uint32(box, matrix + 36) / 65536;
        const height = uint32(box, matrix + 40) / 65536;
        // Audio tracks have no size
        if (!(width > 0) || !(height > 0)) return null;
        const degrees = Math.round((Math.atan2(b, a) * 180) / Math.PI);
        return { width, height, rotation: (degrees + 360) % 360 };
    };

    return walk(0, fileSize, (type, start, end) =>
        type !== 'moov'
            ? null
            : walk(start, end, (inner, trackStart, trackEnd) =>
                  inner !== 'trak'
                      ? null
                      : walk(trackStart, trackEnd, (leaf, leafStart) =>
                            leaf === 'tkhd' ? readTrackHeader(leafStart) : null
                        )
              )
    );
}

/**
 * Read the shape of an MP4/MOV file on a USB drive.
 * @param {string} virtualPath - e.g. "removable_sda1/Phone/clip.mp4"
 * @returns {Promise<{width: number, height: number, rotation: number}|null>} null when it can't be told
 */
export function readUsbVideoShape(virtualPath) {
    return new Promise((resolve) => {
        if (!/\.(mp4|m4v|mov|3gp)$/i.test(virtualPath || '')) {
            resolve(null);
            return;
        }
        const giveUp = () => resolve(null);
        try {
            tizen.filesystem.resolve(
                virtualPath,
                (file) => {
                    try {
                        file.openStream(
                            'r',
                            (stream) => {
                                let shape = null;
                                try {
                                    const read = (position, count) => {
                                        stream.position = position;
                                        return stream.readBytes(Math.min(count, file.fileSize - position));
                                    };
                                    shape = readMp4Shape(read, file.fileSize);
                                } catch (_) {
                                    shape = null;
                                }
                                try {
                                    stream.close();
                                } catch (_) {
                                    // Nothing left to release
                                }
                                resolve(shape);
                            },
                            giveUp
                        );
                    } catch (_) {
                        giveUp();
                    }
                },
                giveUp,
                'r'
            );
        } catch (_) {
            giveUp();
        }
    });
}
