/*
 * The keyboard a phone does not have.
 *
 * Two ways in: the bar's own keys, which send one tap of a fixed key code,
 * and the typing field, which summons the software keyboard and forwards
 * whatever it produces. Modifiers latch, because a phone cannot hold Ctrl and
 * a letter at the same time: tap Ctrl, then A, and the runner sees Ctrl+A.
 */
export function createKeyboard({ root, typing, peer, codeMap }) {
	const latched = new Set();

	let press = null;

	/*
	 * A key fires on release, not on press, so that dragging a row sideways
	 * to reach F12 does not fire F1 on the way. The default is prevented on
	 * the press because the typing field has to keep the focus: losing it
	 * closes the software keyboard on every tap.
	 */
	root.addEventListener("pointerdown", (event) => {
		const button = event.target.closest("button");

		if (!button) return;

		event.preventDefault();

		press = { button, x: event.clientX, y: event.clientY };
	});

	root.addEventListener("pointerup", (event) => {
		const started = press;

		press = null;

		if (!started) return;

		const moved =
			Math.abs(event.clientX - started.x) > 10 ||
			Math.abs(event.clientY - started.y) > 10;

		if (moved) return;

		activate(started.button);
	});

	root.addEventListener("pointercancel", () => {
		press = null;
	});

	/*
	 * A paste is not a keystroke: the text goes to the runner's clipboard,
	 * where Ctrl+V puts it wherever it is needed. Typing a paragraph one
	 * synthetic key at a time would be slower and wrong on any layout that is
	 * not the runner's.
	 */
	typing.addEventListener("paste", (event) => {
		const text = event.clipboardData?.getData("text/plain");

		if (!text) return;

		event.preventDefault();
		peer.sendClipboard(text);
	});

	// Autocorrect can still write into the field; it is a keyboard, not a
	// text box, so nothing stays in it.
	typing.addEventListener("input", () => {
		typing.value = "";
	});

	window.addEventListener("resize", measure);

	function activate(button) {
		if (button.dataset.action === "hide") {
			hide();

			return;
		}

		const modifier = button.dataset.modifier;

		if (modifier) {
			if (latched.has(modifier)) {
				latched.delete(modifier);
			} else {
				latched.add(modifier);
			}

			button.classList.toggle("on", latched.has(modifier));

			return;
		}

		const code = button.dataset.key;

		if (code) tap(code);
	}

	function tap(code) {
		const key = codeMap[code];

		if (key === undefined) return;

		const modifiers = [...latched]
			.map((name) => codeMap[name])
			.filter((value) => value !== undefined);

		for (const modifier of modifiers) peer.sendKeyboard({ down: true, key: modifier });

		peer.sendKeyboard({ down: true, key });
		peer.sendKeyboard({ down: false, key });

		for (const modifier of modifiers.reverse()) peer.sendKeyboard({ down: false, key: modifier });

		clear();
	}

	function clear() {
		latched.clear();

		for (const button of root.querySelectorAll("[data-modifier]")) {
			button.classList.remove("on");
		}
	}

	/*
	 * The picture is sized with this: a keyboard that covers the bottom of
	 * the screen is a keyboard that hides half of what is being driven.
	 */
	function measure() {
		const height = root.hidden ? 0 : root.offsetHeight;

		document.documentElement.style.setProperty("--keyboard-height", `${height}px`);
	}

	function show() {
		root.hidden = false;
		measure();

		// The software keyboard only exists while something is focused.
		typing.focus({ preventScroll: true });
	}

	function hide() {
		clear();

		press = null;

		typing.blur();
		root.hidden = true;
		measure();
	}

	return {
		get visible() {
			return !root.hidden;
		},

		show,
		hide
	};
}
