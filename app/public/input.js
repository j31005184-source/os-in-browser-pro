/*
 * Input leaves this page as messages, not as events.
 *
 * A gaming mouse reports a thousand raw updates a second and a high
 * refresh display paints sixty to a hundred and fifty frames in the same
 * time. Sending an event for each update puts a thousand messages a second
 * on a tunnel that carries a screen, and the queue that builds up is the
 * lag the cursor feels. Everything that happens during one frame is folded
 * into one message, sent with that frame.
 *
 * A click carries the position it happened at, because a move and a click
 * travel on different channels and there is no order between them.
 */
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

		const key = codeMap[event.code];

		// Keys this page does not map are left to the browser.
		if (key === undefined) return;

		event.preventDefault();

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

		const key = pressedKeys.get(event.code) ?? codeMap[event.code];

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

		if (!moveFrame) moveFrame = requestAnimationFrame(flushMove);
	}

	function flushMove() {
		moveFrame = 0;

		const message = takeMove();

		if (message) peer.sendPointerMove(message);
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
