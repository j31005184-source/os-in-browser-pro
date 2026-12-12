/*
 * Display capture is the fragile part of this stack. It fails before the
 * desktop session is ready, asking for audio can reject the whole request
 * on a machine with no loopback device, and the track ends when the
 * display sleeps or the session is ended. Everything here retries, because
 * a session that dies after an hour is worse than one that takes three
 * seconds to start.
 */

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

export function onStatus(callback) {
	reporters.add(callback);

	return () => reporters.delete(callback);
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

			report(`Capture failed (${error.name || "Error"}): ${error.message}. Retrying…`);

			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	}
}

async function capture(preset) {
	const video = {
		frameRate: { ideal: preset.frameRate, max: preset.frameRate }
	};

	let stream;

	try {
		stream = await navigator.mediaDevices.getDisplayMedia({
			video,
			audio: { suppressLocalAudioPlayback: false }
		});
	} catch (error) {
		// No loopback device: a desktop without sound is still a desktop.
		report(`Audio unavailable (${error.name || "Error"}), capturing the screen only`);

		stream = await navigator.mediaDevices.getDisplayMedia({ video, audio: false });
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
	for (const callback of reporters) {
		try {
			callback(message);
		} catch (error) {
			console.error("A status reporter threw:", error);
		}
	}
}
