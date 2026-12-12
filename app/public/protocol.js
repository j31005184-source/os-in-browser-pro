/*
 * The wire format, imported by both ends so the two sides cannot drift.
 *
 * Data channels. The ids are negotiated, so both ends agree before the
 * connection is up and input can flow on the first frame instead of after
 * a handshake:
 *
 *   0 pointer-move    unreliable, unordered   [flags][x i32][y i32]
 *   1 pointer-button  reliable,   ordered     [down][button][flags][x i32][y i32]
 *   2 pointer-scroll  unreliable, unordered   [mode][dx f32][dy f32]
 *   3 keyboard        reliable,   ordered     [down][key]
 *   4 clipboard       reliable,   ordered     utf-8 text
 *   5 control         reliable,   ordered     utf-8 JSON
 *
 * A button message carries the position it happened at. Moves travel on an
 * unreliable channel and a click travels on a reliable one, so without it
 * a click would land where the cursor was a frame or two earlier, which is
 * exactly when a shot goes wide.
 */

export const CHANNEL = Object.freeze({
	POINTER_MOVE: 0,
	POINTER_BUTTON: 1,
	POINTER_SCROLL: 2,
	KEYBOARD: 3,
	CLIPBOARD: 4,
	CONTROL: 5
});

/*
 * An unreliable, unordered channel is a lost packet here and there for the
 * cursor, which nobody notices, but never a queue that grows while the
 * link is busy: stale mouse events are worse than missing ones.
 */
const UNRELIABLE = Object.freeze({
	negotiated: true,
	ordered: false,
	maxRetransmits: 0
});

const RELIABLE = Object.freeze({
	negotiated: true,
	ordered: true
});

const NAMES = Object.freeze({
	[CHANNEL.POINTER_MOVE]: "pointer-movement",
	[CHANNEL.POINTER_BUTTON]: "pointer-click",
	[CHANNEL.POINTER_SCROLL]: "pointer-scroll",
	[CHANNEL.KEYBOARD]: "keyboard-type",
	[CHANNEL.CLIPBOARD]: "clipboard-sync",
	[CHANNEL.CONTROL]: "control"
});

export function channelName(id) {
	return NAMES[id] ?? `channel-${id}`;
}

export function channelOptions(id) {
	const options = id === CHANNEL.POINTER_MOVE || id === CHANNEL.POINTER_SCROLL
		? UNRELIABLE
		: RELIABLE;

	return { ...options, id };
}

/*
 * One buffer per message shape, reused: a raw pointer stream is hundreds of
 * events a second, and allocating for each one is work the browser pays
 * for twice. send() copies the bytes before it returns.
 */
const scratch = new ArrayBuffer(16);
const scratchBytes = new Uint8Array(scratch);
const scratchView = new DataView(scratch);

export function encodePointerMove({ relative, x, y }) {
	scratchView.setUint8(0, relative ? 1 : 0);

	if (relative) {
		scratchView.setInt32(1, Math.round(x), true);
		scratchView.setInt32(5, Math.round(y), true);
	} else {
		scratchView.setUint32(1, x >>> 0, true);
		scratchView.setUint32(5, y >>> 0, true);
	}

	return scratchBytes.subarray(0, 9);
}

export function decodePointerMove(data) {
	const view = dataView(data);

	if (!view || view.byteLength < 9) return null;

	return view.getUint8(0) === 1
		? { relative: true, x: view.getInt32(1, true), y: view.getInt32(5, true) }
		: { relative: false, x: view.getUint32(1, true), y: view.getUint32(5, true) };
}

export function encodePointerButton({ down, button, relative, x, y }) {
	scratchView.setUint8(0, down ? 1 : 0);
	scratchView.setUint8(1, button & 0xff);
	scratchView.setUint8(2, relative ? 1 : 0);

	if (relative) {
		scratchView.setInt32(3, Math.round(x), true);
		scratchView.setInt32(7, Math.round(y), true);
	} else {
		scratchView.setUint32(3, x >>> 0, true);
		scratchView.setUint32(7, y >>> 0, true);
	}

	return scratchBytes.subarray(0, 11);
}

export function decodePointerButton(data) {
	const view = dataView(data);

	if (!view || view.byteLength < 11) return null;

	const down = view.getUint8(0) === 1;
	const button = view.getUint8(1);

	return view.getUint8(2) === 1
		? { down, button, relative: true, x: view.getInt32(3, true), y: view.getInt32(7, true) }
		: { down, button, relative: false, x: view.getUint32(3, true), y: view.getUint32(7, true) };
}

export function encodePointerScroll({ mode, deltaX, deltaY }) {
	scratchView.setUint8(0, mode & 0xff);
	scratchView.setFloat32(1, deltaX, true);
	scratchView.setFloat32(5, deltaY, true);

	return scratchBytes.subarray(0, 9);
}

export function decodePointerScroll(data) {
	const view = dataView(data);

	if (!view || view.byteLength < 9) return null;

	return {
		mode: view.getUint8(0),
		deltaX: view.getFloat32(1, true),
		deltaY: view.getFloat32(5, true)
	};
}

export function encodeKeyboard({ down, key }) {
	scratchView.setUint8(0, down ? 1 : 0);
	scratchView.setUint8(1, key & 0xff);

	return scratchBytes.subarray(0, 2);
}

export function decodeKeyboard(data) {
	const view = dataView(data);

	if (!view || view.byteLength < 2) return null;

	return { down: view.getUint8(0) === 1, key: view.getUint8(1) };
}

export function encodeControl(message) {
	return JSON.stringify(message);
}

export function decodeControl(data) {
	if (typeof data !== "string") return null;

	try {
		return JSON.parse(data);
	} catch {
		return null;
	}
}

function dataView(data) {
	if (data instanceof ArrayBuffer) return new DataView(data);
	if (ArrayBuffer.isView(data)) return new DataView(data.buffer, data.byteOffset, data.byteLength);

	return null;
}
