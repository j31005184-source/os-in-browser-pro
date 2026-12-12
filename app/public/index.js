import ClientPeer from "./ClientPeer.js";
import { bindInput } from "./input.js";
import { createHud } from "./hud.js";

const video = document.getElementById("screenshare");
const overlay = document.getElementById("overlay");
const status = document.getElementById("status");
const start = document.getElementById("start");
const grab = document.getElementById("grab");
const grabButton = document.getElementById("grab-button");
const refreshButton = document.getElementById("refresh-button");
const settingsButton = document.getElementById("settings-button");

const controls = {
	sensitivity: document.getElementById("sensitivity"),
	sharp: document.getElementById("sharp"),
	stats: document.getElementById("stats")
};

const hud = createHud({
	root: document.getElementById("hud"),
	fps: document.getElementById("hud-fps"),
	bitrate: document.getElementById("hud-bitrate"),
	latency: document.getElementById("hud-latency"),
	loss: document.getElementById("hud-loss"),
	resolution: document.getElementById("hud-resolution")
});

const settings = loadSettings();
const peer = new ClientPeer();

let started = false;
let picture = false;
let trouble = false;
let message = "Connecting…";

applySettings();

const codeMap = await loadKeyMap();

bindInput({ video, peer, codeMap, settings });

peer.addEventListener("state", ({ detail }) => {
	message = detail.message ?? "…";

	if (detail.state === "connected") trouble = false;
	if (detail.state === "reconnecting" || detail.state === "closed") trouble = true;

	render();
});

peer.addEventListener("track", ({ detail }) => {
	video.srcObject = detail.stream;

	// Muted autoplay is allowed everywhere, so the picture starts on its
	// own and sound waits for the click that starts the session.
	video.play().catch(() => {});

	picture = true;

	render();
});

peer.addEventListener("stats", ({ detail }) => hud.update(detail));

peer.addEventListener("bye", () => {
	started = false;
	picture = false;
	trouble = true;

	render();
});

start.addEventListener("click", () => {
	started = true;

	// Sound needs a gesture, and this click is the only one on offer.
	video.muted = false;
	video.play().catch(() => {});

	render();
	requestImmersive();
});

grabButton.addEventListener("click", () => requestImmersive());

refreshButton.addEventListener("click", () => peer.refresh());

settingsButton.addEventListener("click", () => {
	overlay.hidden = false;
	grab.hidden = true;
});

/*
 * Any click on the picture takes the mouse back: after Escape released it,
 * the next click should put the player back in control, not select a
 * window on the remote desktop.
 */
window.addEventListener("pointerdown", (event) => {
	if (!started || overlay.contains(event.target) || grab.contains(event.target)) return;
	if (!document.pointerLockElement) requestImmersive();
}, { passive: true });

document.addEventListener("pointerlockchange", render);

/*
 * Keyboard lock keeps Escape for the remote desktop, where it closes a game
 * menu, instead of letting the browser use it to leave full screen. It only
 * works while the page is full screen, and the browser's own press-and-hold
 * Escape still gets out.
 */
if (typeof navigator.keyboard?.lock === "function") {
	document.addEventListener("fullscreenchange", () => {
		try {
			if (document.fullscreenElement) {
				navigator.keyboard.lock()?.catch(() => {});
			} else {
				navigator.keyboard.unlock?.();
			}
		} catch {
			// Keyboard lock is a nicety, never a requirement.
		}
	});
}

if (typeof navigator.wakeLock?.request === "function") {
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "visible") return;

		navigator.wakeLock.request("screen").catch(() => {});
	});
}

window.addEventListener("beforeunload", () => peer.close());

controls.sensitivity.addEventListener("input", () => {
	settings.sensitivity = Number(controls.sensitivity.value);
	saveSettings();
});

controls.sharp.addEventListener("change", () => {
	settings.sharp = controls.sharp.checked;

	applySharpness();
	saveSettings();
});

controls.stats.addEventListener("change", () => {
	settings.stats = controls.stats.checked;

	hud.visible = settings.stats;
	saveSettings();
});

render();
peer.connect();

function render() {
	const locked = document.pointerLockElement != null;

	document.body.dataset.locked = String(locked);

	overlay.hidden = started && !trouble && picture;
	start.hidden = !picture;
	start.textContent = started ? "Resume" : "Click to start";
	status.textContent = message;

	grab.hidden = !(started && overlay.hidden && !locked);
}

/*
 * Pointer lock and full screen both need the user gesture that asked for
 * them, and an await before the second one can spend it: they are asked
 * for in the same tick, and neither is waited on.
 */
function requestImmersive() {
	if (!document.pointerLockElement) {
		requestUntilSupported(document.documentElement, "requestPointerLock", [
			// Unadjusted movement is raw input: no operating system
			// acceleration smoothed into every aim.
			{ unadjustedMovement: true },
			{}
		]);
	}

	if (document.fullscreenEnabled && !document.fullscreenElement) {
		requestUntilSupported(document.documentElement, "requestFullscreen", [
			{ navigationUI: "hide", keyboardLock: "browser" },
			{ navigationUI: "hide" },
			{}
		]);
	}

	video.play().catch(() => {});
}

/*
 * Older browsers throw NotSupportedError for the options they do not know,
 * which is a reason to try the next set, and NotAllowedError when there was
 * no user gesture, which is not.
 */
async function requestUntilSupported(element, name, optionSets) {
	const method = element[name]?.bind(element);

	if (typeof method !== "function") return;

	for (const options of optionSets) {
		try {
			await method(options);

			return;
		} catch (error) {
			if (error?.name !== "NotSupportedError") return;
		}
	}
}

async function loadKeyMap() {
	try {
		const response = await fetch("./code-map.json");

		if (!response.ok) throw new Error(`HTTP ${response.status}`);

		return await response.json();
	} catch (error) {
		console.error("Keyboard mapping unavailable:", error);

		return {};
	}
}

function loadSettings() {
	let stored = {};

	try {
		stored = JSON.parse(localStorage.getItem("remote-desktop") ?? "{}");
	} catch {
		// Nothing stored yet, or nothing readable.
	}

	return {
		sensitivity: Number(stored.sensitivity) > 0 ? Number(stored.sensitivity) : 1,
		sharp: Boolean(stored.sharp),
		stats: stored.stats !== false
	};
}

function saveSettings() {
	try {
		localStorage.setItem("remote-desktop", JSON.stringify(settings));
	} catch {
		// Private browsing: the session just does not remember.
	}
}

function applySettings() {
	controls.sensitivity.value = String(settings.sensitivity);
	controls.sharp.checked = settings.sharp;
	controls.stats.checked = settings.stats;

	applySharpness();
	hud.visible = settings.stats;
}

function applySharpness() {
	video.style.imageRendering = settings.sharp ? "pixelated" : "auto";
}
