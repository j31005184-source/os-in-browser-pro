import ServerPeer from "./ServerPeer.js";
import { acquire, onStatus, resolvePreset } from "./capture.js";

const { ipcRenderer } = require("electron");

const parameters = new URLSearchParams(location.search);

const quality = parameters.get("quality") ?? "gaming";
const codec = parameters.get("codec") ?? "auto";
const fps = Number(parameters.get("fps")) || 0;
const tunnel = parameters.get("tunnel") ?? "";
const port = parameters.get("port") ?? "8080";
const turn = parameters.get("turn") ?? "";
const turnUser = parameters.get("turnUser") ?? "";
const turnPass = parameters.get("turnPass") ?? "";

/*
 * The preset sets the frame size and the bitrate; the frame rate can be
 * lifted above it from the workflow, for a runner whose display is faster
 * than 60 Hz.
 */
const base = resolvePreset(quality);
const preset = fps > 0 ? { ...base, frameRate: fps } : base;
const iceServers = buildIceServers();
const url = tunnel || `http://localhost:${port}`;

const view = {
	url: document.getElementById("url"),
	local: document.getElementById("local"),
	viewer: document.getElementById("viewer"),
	capture: document.getElementById("capture"),
	fps: document.getElementById("fps"),
	bitrate: document.getElementById("bitrate"),
	quality: document.getElementById("quality"),
	preset: document.getElementById("preset"),
	codec: document.getElementById("codec")
};

view.url.textContent = url;
view.url.href = url;
view.local.textContent = `http://localhost:${port}`;
view.preset.textContent = quality;
view.codec.textContent = codec;

onStatus((message) => {
	view.capture.textContent = message;
	view.capture.dataset.level = message.startsWith("Capturing") ? "good" : "warn";

	/*
	 * Into the job log as well. The dashboard is on the runner's screen,
	 * which nobody can look at afterwards, and "why is there no picture?"
	 * is a question that has to be answerable from the log.
	 */
	console.warn(message);
});

/*
 * Capture before somebody connects: it proves the display works while
 * there is still time to read the reason, and it makes the first click on
 * the link a picture instead of a four second wait.
 */
console.log(`Starting on ${process.platform ?? "unknown"}, preset ${quality}${fps ? ` at ${fps} fps` : ""}`);

acquire(preset);

let peer = null;

ipcRenderer.on("client-connected", () => {
	peer?.close();

	peer = new ServerPeer({
		send: (text) => ipcRenderer.send("signal", text),
		preset,
		presetName: quality,
		codec,
		iceServers,
		onStats: showStats
	});

	view.viewer.textContent = "Connected";
	view.viewer.dataset.level = "good";
});

ipcRenderer.on("client-disconnected", () => {
	peer?.close();
	peer = null;

	view.viewer.textContent = "Nobody connected";
	view.viewer.dataset.level = "";

	view.fps.textContent = "–";
	view.bitrate.textContent = "–";
	view.quality.textContent = "–";
	view.quality.dataset.level = "";
});

ipcRenderer.on("signal", (event, text) => peer?.receive(text));

function showStats(stats) {
	if (stats.framesPerSecond && stats.width) {
		view.fps.textContent = `${Math.round(stats.framesPerSecond)} fps at ${stats.width}×${stats.height}`;
	} else {
		view.fps.textContent = "waiting for the first frame…";
	}

	view.bitrate.textContent = stats.bitrate
		? `${(stats.bitrate / 1e6).toFixed(1)} Mb/s`
		: "–";

	/*
	 * "bandwidth" here means the tunnel is the limit, "cpu" means the
	 * runner is: they lead to different fixes, so it is shown, not hidden.
	 */
	view.quality.textContent = stats.limitation === "none"
		? "not limited"
		: `limited by ${stats.limitation}`;

	view.quality.dataset.level = stats.limitation === "none" ? "good" : "warn";
}


function buildIceServers() {
	const servers = [{ urls: "stun:stun.l.google.com:19302" }];

	if (!turn) return servers;

	servers.push({
		urls: turn.split(",").map((entry) => entry.trim()).filter(Boolean),
		username: turnUser,
		credential: turnPass
	});

	return servers;
}
