/*
 * Display capture is the fragile part of this stack. It fails before the
 * desktop session is ready, asking for audio can reject the whole request
 * on a machine with no loopback device, and the track ends when the
 * display sleeps or the session is ended. Everything here retries, because
 * a session that dies after an hour is worse than one that takes three
 * seconds to start.
 */

/*
 * A capture request that never answers is treated as a refusal after this
 * long: the page can then say why, instead of waiting for the run to end.
 */
const CAPTURE_TIMEOUT = 15000;

export const PRESETS = Object.freeze({
	/*
	 * Gaming first: the whole job of this preset is a steady frame rate. A
	 * 960×540 screen is a third of the pixels of 1080p and about half of
	 * 720p, so the same tunnel and the same software encoder keep up with
	 * every frame instead of dropping the ones that do not fit.
	 */
	gaming: Object.freeze({
		width: 960,
		height: 540,
		frameRate: 60,
		maxBitrate: 8_000_000
	}),

	/*
	 * Twice the frames for slightly fewer pixels a second than gaming:
	 * 640×360 at 120 fps is about the same work for a software encoder as
	 * 960×540 at 60, so a runner without a GPU can hold it where asking
	 * gaming for 120 would fall back to 30.
	 */
	"high-refresh": Object.freeze({
		width: 640,
		height: 360,
		frameRate: 120,
		maxBitrate: 6_000_000
	}),

	"low-latency": Object.freeze({
		width: 1280,
		height: 720,
		frameRate: 60,
		maxBitrate: 12_000_000
	}),

	balanced: Object.freeze({
		width: 1600,
		height: 900,
		frameRate: 60,
		maxBitrate: 18_000_000
	}),

	sharp: Object.freeze({
		width: 1920,
		height: 1080,
		frameRate: 30,
		maxBitrate: 20_000_000
	})
});

export function resolvePreset(name) {
	return PRESETS[name] ?? PRESETS.gaming;
}

const reporters = new Set();

let current = null;
let pending = null;
let lastReport = null;

export function onStatus(callback) {
	reporters.add(callback);

	return () => reporters.delete(callback);
}

/*
 * A viewer that arrives long after the capture gave up still needs to know
 * what happened, and the loop is not going to repeat itself just for it.
 */
export function reportStatus() {
	if (lastReport) report(lastReport);
}

/*
 * Resolves with a live stream, and keeps trying until there is one: the
 * caller is the peer connection, which has nothing to send before this.
 */
export function acquire(preset) {
	const [video] = current?.getVideoTracks() ?? [];

	if (video?.readyState === "live") return Promise.resolve(current);

	pending ??= attempt(preset).finally(() => {
		pending = null;
	});

	return pending;
}

export function screenSize(stream) {
	const [track] = stream?.getVideoTracks() ?? [];
	const { width, height } = track?.getSettings() ?? {};

	return width && height ? { width, height } : null;
}

async function attempt(preset) {
	for (let tries = 1; ; tries++) {
		try {
			const stream = await capture(preset);

			current = stream;

			return stream;
		} catch (error) {
			const wait = Math.min(1000 * tries, 5000);

			/*
			 * The first few attempts are worth every line; a session that
			 * cannot capture at all would otherwise write the same sentence
			 * forever.
			 */
			if (tries <= 3 || tries % 12 === 0) report(explain(error, tries));

			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	}
}

function explain(error, tries) {
	const name = error.name || "Error";

	/*
	 * macOS gives a process no way to grant itself Screen Recording: the
	 * dialog needs somebody to click Allow, and a runner has nobody. Saying
	 * that is worth more than the same refusal repeated every two seconds.
	 */
	if (platform() === "darwin" && tries >= 3) {
		const label = name === "Error" ? "" : ` (${name})`;

		return `macOS refused screen recording${label}: a runner has nobody to click Allow. Use windows-latest or ubuntu-latest.`;
	}

	return `Capture failed (${name}): ${error.message}. Retrying…`;
}

/*
 * A capture request that never answers is the worst case: the page says
 * "waiting" for as long as the run lasts, and nothing explains it. A request
 * that is still pending after this long is treated as a refusal.
 */
function withTimeout(promise, ms, label) {
	let timer = 0;
	let timedOut = false;

	const timeout = new Promise((resolve, reject) => {
		timer = setTimeout(() => {
			timedOut = true;

			reject(new Error(`${label} did not answer within ${Math.round(ms / 1000)} seconds`));
		}, ms);
	});

	promise
		.then((value) => {
			// A late answer would otherwise hold a screen capture open for
			// the rest of the job.
			if (!timedOut) return;

			for (const track of value?.getTracks?.() ?? []) track.stop();
		})
		.catch(() => {});

	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function platform() {
	try {
		return typeof process === "object" ? process.platform : "";
	} catch {
		return "";
	}
}

async function capture(preset) {
	const video = {
		frameRate: { ideal: preset.frameRate, max: preset.frameRate }
	};

	let stream;

	try {
		stream = await withTimeout(
			navigator.mediaDevices.getDisplayMedia({
				video,
				audio: { suppressLocalAudioPlayback: false }
			}),
			CAPTURE_TIMEOUT,
			"getDisplayMedia"
		);
	} catch (error) {
		// No loopback device: a desktop without sound is still a desktop.
		report(`Audio unavailable (${error.name || "Error"}), capturing the screen only`);

		stream = await withTimeout(
			navigator.mediaDevices.getDisplayMedia({ video, audio: false }),
			CAPTURE_TIMEOUT,
			"getDisplayMedia"
		);
	}

	for (const track of stream.getTracks()) {
		/*
		 * Screen content defaults to "detail", which Chromium encodes as
		 * text: sharp stills, few frames per second, and smear as soon as
		 * anything moves. Games are the other kind of content.
		 */
		track.contentHint = track.kind === "video" ? "motion" : "speech";
	}

	const [track] = stream.getVideoTracks();

	if (track) {
		try {
			await track.applyConstraints({ frameRate: { max: preset.frameRate } });
		} catch {
			// Some platforms ignore frame rate on display capture.
		}
	}

	report(describe(stream));

	return stream;
}

function describe(stream) {
	const [track] = stream.getVideoTracks();
	const settings = track?.getSettings() ?? {};
	const size = settings.width && settings.height
		? `${settings.width}×${settings.height}`
		: "the screen";
	const fps = settings.frameRate ? Math.round(settings.frameRate) : "?";
	const audio = stream.getAudioTracks().length > 0 ? "with audio" : "without audio";

	return `Capturing ${size} at ${fps} fps, ${audio}`;
}

function report(message) {
	lastReport = message;

	for (const callback of reporters) {
		try {
			callback(message);
		} catch (error) {
			console.error("A status reporter threw:", error);
		}
	}
}
