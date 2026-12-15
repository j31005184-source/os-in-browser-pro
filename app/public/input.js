/*
 * Input leaves this page as messages, not as events.
 *
 * A gaming mouse reports a thousand raw updates a second and a high
 * refresh display paints sixty to a hundred and fifty frames in the same
 * time. Movement is sent the moment it arrives while the channel has room,
 * so a shot is not aimed a frame late; when the channel backs up, what
 * happened during one frame is folded into one message, because a queue of
 * stale positions on a tunnel that also carries a screen is the lag the
 * cursor feels. Scroll is always folded per frame: a wheel has no aim.
 *
 * A click carries the position it happened at, because a move and a click
 * travel on different channels and there is no order between them.
 */
/*
 * A phone's software keyboard usually reports no code at all, only the
 * character that was typed. These are the physical keys those characters sit
 * on in a US layout, which is what the runner is set to.
 */
const NAMED_KEYS = Object.freeze({
	" ": "Space",
	Enter: "Enter",
	Escape: "Escape",
	Backspace: "Backspace",
	Tab: "Tab",
	Delete: "Delete",
	ArrowUp: "ArrowUp",
	ArrowDown: "ArrowDown",
	ArrowLeft: "ArrowLeft",
	ArrowRight: "ArrowRight",
	Home: "Home",
	End: "End",
	PageUp: "PageUp",
	PageDown: "PageDown",
	Insert: "Insert",
	"-": "Minus",
	"=": "Equal",
	"[": "BracketLeft",
	"]": "BracketRight",
	"\\": "Backslash",
	";": "Semicolon",
	"'": "Quote",
	"`": "Backquote",
	",": "Comma",
	".": "Period",
	"/": "Slash"
});

/*
 * A character that needs Shift says so, because no key press carries the
 * modifier it happened under: "!" is Digit1 with Shift, and a software
 * keyboard sends neither the code nor the modifier.
 */
const SHIFTED_KEYS = Object.freeze({
	"!": "Digit1",
	"@": "Digit2",
	"#": "Digit3",
	"$": "Digit4",
	"%": "Digit5",
	"^": "Digit6",
	"&": "Digit7",
	"*": "Digit8",
	"(": "Digit9",
	")": "Digit0",
	"_": "Minus",
	"+": "Equal",
	"{": "BracketLeft",
	"}": "BracketRight",
	"|": "Backslash",
	":": "Semicolon",
	"\"": "Quote",
	"~": "Backquote",
	"<": "Comma",
	">": "Period",
	"?": "Slash"
});

export function bindInput({ video, peer, codeMap, settings }) {
	const pressedKeys = new Map();
	const pressedButtons = new Set();

	let pendingMove = null;
	let pendingScroll = null;
	let moveFrame = 0;
	let scrollFrame = 0;
	let lastClipboard = null;

	const moveEvent = "onpointerrawupdate" in window ? "pointerrawupdate" : "pointermove";

	/*
	 * Raw updates do not bubble, so a plain window listener never sees
	 * them: the capture phase sees every pointer event in the page. The
	 * same option covers both event names.
	 */
	window.addEventListener(moveEvent, (event) => {
		if (!peer.inputReady) return;

		if (document.pointerLockElement) {
			// Raw, unaccelerated movement: a game's sensitivity is the
			// player's, not the operating system's.
			const x = event.movementX * settings.sensitivity;
			const y = event.movementY * settings.sensitivity;

			if (!x && !y) return;

			queueMove({ relative: true, x, y });

			return;
		}

		const point = remotePoint(event.clientX, event.clientY);

		if (point) queueMove({ relative: false, ...point });
	}, { capture: true, passive: true });

	window.addEventListener("pointerdown", (event) => {
		if (!peer.inputReady) return;

		event.preventDefault();

		pressedButtons.add(event.button);

		peer.sendPointerButton({
			down: true,
			button: event.button,
			...positionOf(event)
		});
	}, { passive: false });

	window.addEventListener("pointerup", (event) => {
		if (!peer.inputReady || !pressedButtons.has(event.button)) return;

		event.preventDefault();

		pressedButtons.delete(event.button);

		peer.sendPointerButton({
			down: false,
			button: event.button,
			...positionOf(event)
		});
	}, { passive: false });

	window.addEventListener("pointercancel", () => releaseButtons());

	window.addEventListener("wheel", (event) => {
		if (!peer.inputReady) return;

		event.preventDefault();

		if (pendingScroll) {
			pendingScroll.mode = event.deltaMode;
			pendingScroll.deltaX += event.deltaX;
			pendingScroll.deltaY += event.deltaY;
		} else {
			pendingScroll = {
				mode: event.deltaMode,
				deltaX: event.deltaX,
				deltaY: event.deltaY
			};
		}

		if (!scrollFrame) scrollFrame = requestAnimationFrame(flushScroll);
	}, { passive: false });

	window.addEventListener("keydown", (event) => {
		if (!peer.inputReady) return;

		const resolved = resolveKey(event);

		if (!resolved) return;

		const key = codeMap[resolved.code];

		if (key === undefined) return;

		event.preventDefault();

		/*
		 * A character that needs Shift is sent as a tap with Shift held
		 * around it, because the software keyboard sent the character alone:
		 * an uppercase A arrives as "A" with no code and no modifier.
		 */
		if (resolved.shift) {
			const shift = codeMap.ShiftLeft;

			peer.sendKeyboard({ down: true, key: shift });
			peer.sendKeyboard({ down: true, key });
			peer.sendKeyboard({ down: false, key });
			peer.sendKeyboard({ down: false, key: shift });

			return;
		}

		pressedKeys.set(event.code, key);

		/*
		 * Repeats are forwarded as presses: a synthetic key press does not
		 * repeat on its own the way a held physical key does, so holding a
		 * letter down would otherwise produce one character.
		 */
		peer.sendKeyboard({ down: true, key });
	}, { passive: false });

	window.addEventListener("keyup", (event) => {
		if (!peer.inputReady) return;

		const resolved = resolveKey(event);

		if (!resolved || resolved.shift) return;

		const key = pressedKeys.get(event.code) ?? codeMap[resolved.code];

		if (key === undefined) return;

		event.preventDefault();

		pressedKeys.delete(event.code);

		peer.sendKeyboard({ down: false, key });
	}, { passive: false });

	window.addEventListener("contextmenu", (event) => event.preventDefault());

	/*
	 * Leaving the tab mid-drag used to leave the remote's mouse button, or
	 * a modifier, held down forever: alt-tab away while dragging and the
	 * desktop behaves as if the button never came up.
	 */
	window.addEventListener("blur", releaseAll);
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) releaseAll();
	});

	window.addEventListener("focus", syncClipboard);

	if (navigator.clipboard && "onclipboardchange" in navigator.clipboard) {
		navigator.clipboard.addEventListener("clipboardchange", syncClipboard);
	}

	/*
	 * The key a press means, and whether it needs Shift: a phone reports a
	 * character and no code, and a character alone says neither which key it
	 * sits on nor that Shift was down.
	 */
	function resolveKey(event) {
		if (codeMap[event.code] !== undefined) return { code: event.code, shift: false };

		const key = event.key;

		if (typeof key !== "string" || key.length === 0) return null;

		if (/^[a-z]$/i.test(key)) {
			return { code: `Key${key.toUpperCase()}`, shift: key !== key.toLowerCase() };
		}

		if (/^[0-9]$/.test(key)) return { code: `Digit${key}`, shift: false };
		if (SHIFTED_KEYS[key]) return { code: SHIFTED_KEYS[key], shift: true };
		if (NAMED_KEYS[key]) return { code: NAMED_KEYS[key], shift: false };

		return null;
	}

	function positionOf(event) {
		const point = document.pointerLockElement
			? null
			: remotePoint(event.clientX, event.clientY);

		if (point) return { relative: false, x: point.x, y: point.y };

		return takeMove() ?? { relative: true, x: 0, y: 0 };
	}

	/*
	 * Where a point on this page is on the runner's screen. The picture is
	 * letterboxed to fit, so a click in the black bar belongs to nothing,
	 * and a click on the picture is scaled by however much it was shrunk:
	 * sending the raw page coordinates puts the remote cursor somewhere
	 * else entirely whenever the two screens are not the same shape.
	 */
	function remotePoint(clientX, clientY) {
		const width = video.videoWidth;
		const height = video.videoHeight;

		if (!width || !height) return null;

		const rect = video.getBoundingClientRect();

		if (!rect.width || !rect.height) return null;

		const scale = Math.min(rect.width / width, rect.height / height);
		const left = rect.left + (rect.width - width * scale) / 2;
		const top = rect.top + (rect.height - height * scale) / 2;

		const x = (clientX - left) / (width * scale);
		const y = (clientY - top) / (height * scale);

		if (x < 0 || x > 1 || y < 0 || y > 1) return null;

		const screen = peer.screen ?? { width, height };

		return {
			x: Math.round(x * (screen.width - 1)),
			y: Math.round(y * (screen.height - 1))
		};
	}

	function queueMove(message) {
		if (message.relative && pendingMove?.relative) {
			pendingMove.x += message.x;
			pendingMove.y += message.y;
		} else {
			pendingMove = message;
		}

		/*
		 * Out now, not at the next frame: a raw update is already on its
		 * way to the game, and a display frame spent accumulating is a
		 * display frame of aim. Only a channel that says it is busy waits
		 * for the next frame, and only while it stays busy.
		 */
		if (!moveFrame) flushMove();
	}

	function flushMove() {
		moveFrame = 0;

		if (!pendingMove) return;

		const result = peer.sendPointerMove(pendingMove);

		if (result !== "busy") {
			pendingMove = null;

			return;
		}

		moveFrame = requestAnimationFrame(flushMove);
	}

	function takeMove() {
		const message = pendingMove;

		pendingMove = null;

		if (moveFrame) cancelAnimationFrame(moveFrame);

		moveFrame = 0;

		return message;
	}

	function flushScroll() {
		scrollFrame = 0;

		const message = pendingScroll;

		pendingScroll = null;

		if (message) peer.sendPointerScroll(message);
	}

	function releaseButtons() {
		for (const button of pressedButtons) {
			peer.sendPointerButton({ down: false, button, relative: true, x: 0, y: 0 });
		}

		pressedButtons.clear();
	}

	function releaseAll() {
		for (const key of pressedKeys.values()) peer.sendKeyboard({ down: false, key });

		pressedKeys.clear();

		releaseButtons();

		takeMove();

		pendingScroll = null;
	}

	async function syncClipboard() {
		if (!document.hasFocus() || typeof navigator.clipboard?.readText !== "function") return;

		let value;

		try {
			value = await navigator.clipboard.readText();
		} catch {
			// Not permitted here: the clipboard simply stays local.
			return;
		}

		if (typeof value !== "string" || value === lastClipboard) return;

		lastClipboard = value;
		peer.sendClipboard(value);
	}
}
