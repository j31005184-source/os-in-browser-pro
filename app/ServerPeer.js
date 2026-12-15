import { acquire, onStatus, reportStatus, resolvePreset, screenSize } from "./capture.js";
import {
	CHANNEL,
	channelName,
	channelOptions,
	decodeKeyboard,
	decodePointerButton,
	decodePointerMove,
	decodePointerScroll
} from "./public/protocol.js";

const { clipboard } = require("electron");

let nativeApis = null;

try {
	nativeApis = require("native-apis");

	// Into the log, because a session where the picture works and nothing
	// moves is this line's absence or presence, and nothing else.
	console.log(`native-apis loaded for ${process.platform}/${process.arch}`);
} catch (error) {
	// Without the addon the screen still streams, it just cannot be driven.
	console.error("native-apis is unavailable:", error.message);
}

const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

/*
 * An encoder that cannot keep up does not drop the frames it cannot encode:
 * they queue inside it, and the queue is a picture that arrives later and
 * later. Below this many frames a second there is nothing worth watching, so
 * this is the floor the capture is taken down to.
 */
const MIN_FRAMERATE = 15;

/*
 * Presets whose whole job is to keep a software encoder ahead of the
 * capture, and so want the cheapest software codec first.
 */
const SOFTWARE_FIRST = new Set(["gaming", "high-refresh"]);

/*
 * Chromium picks a codec for screen content that is not the one to play a
 * game with, so the order is set here. The viewer has to support the first
 * entry; the rest are fallbacks, and "auto" keeps every codec it offers.
 */
const CODEC_ORDER = Object.freeze({
	/*
	 * A runner has no hardware encoder, so the cheapest software one is the
	 * one that keeps the frame rate up, and that is VP8. H.264 stays for a
	 * sharper picture when a codec is chosen by name.
	 */
	gaming: ["video/vp8", "video/h264", "video/vp9", "video/av1"],
	h264: ["video/h264"],
	vp8: ["video/vp8"],
	vp9: ["video/vp9"],
	av1: ["video/av1"]
});

export default class ServerPeer extends RTCPeerConnection {
	static #Current = null;

	#send;
	#preset;
	#presetName;
	#codec;
	#onStats;
	#iceServers;

	#channels = new Map();
	#queue = [];
	#ready = false;

	#stream = null;
	#scale = 1;

	#statsTimer = null;
	#lastBytes = null;
	#disconnectedTimer = null;
	#sampleCount = 0;
	#stopStatus = null;

	#captureFrameRate = 0;
	#limitedSamples = 0;
	#freeSamples = 0;

	#remoteReady = deferred();

	constructor(options) {
		super({ iceServers: options.iceServers ?? ICE_SERVERS });

		ServerPeer.#Current?.close();
		ServerPeer.#Current = this;

		this.#send = options.send;
		this.#preset = options.preset;
		this.#presetName = options.presetName ?? "gaming";
		this.#codec = options.codec;
		this.#onStats = options.onStats ?? (() => {});
		this.#iceServers = options.iceServers ?? ICE_SERVERS;

		this.addEventListener("icecandidate", this.#onIceCandidate.bind(this));
		this.addEventListener("connectionstatechange", this.#onConnectionStateChange.bind(this));

		/*
		 * What the capture is doing is the answer to the question the viewer
		 * is actually asking ("why is there no picture?"), so it is sent
		 * along with the signaling instead of only being written to a window
		 * on the runner, which nobody can see.
		 */
		this.#stopStatus = onStatus((message) => this.#sendMessage("notice", message));

		// What the capture already knows, for a viewer that arrives later.
		reportStatus();

		this.#init().catch((error) => {
			console.error("Could not start the session:", error);
		});
	}

	/*
	 * Packets from the viewer. Everything that arrives before the display
	 * is ready waits here, because it cannot be answered without tracks.
	 */
	receive(text) {
		if (!this.#ready) {
			this.#queue.push(text);

			return;
		}

		let packet;

		try {
			packet = JSON.parse(text);
		} catch {
			return;
		}

		switch (packet.type) {
			case "offer":
				this.#onOffer(packet.message);
				break;

			case "ice-candidate":
				this.#onCandidate(packet.message);
				break;

			case "ping":
				break;

			case "bye":
				this.close();
				break;

			default:
				console.warn(`Unknown packet type: ${packet.type}`);
		}
	}

	async #init() {
		const stream = await acquire(this.#preset);

		/*
		 * Tracks have to exist before the viewer's offer is answered: an
		 * answer cannot add media sections the offer did not have. The
		 * first offer usually arrives before the display is ready, so it
		 * sits in the queue until here.
		 */
		this.#stream = stream;
		this.#scale = scaleFor(stream, this.#preset);
		this.#captureFrameRate = this.#preset.frameRate;

		for (const track of stream.getTracks()) {
			/*
			 * addTrack, not addTransceiver: Chromium writes no stream id for
			 * addTransceiver(track, …) (the SDP says a=msid:- <id>), and the
			 * viewer then gets a track that belongs to no stream at all. That
			 * is a connected session with a black picture and no error
			 * anywhere, which is exactly the failure that is hardest to read.
			 */
			const sender = this.addTrack(track, stream);

			if (track.kind === "video") this.#preferCodecs(this.#transceiverOf(sender));
		}

		this.#initializeDataChannels();
		this.#startClipboardWatch();

		this.#ready = true;

		this.#sendMessage("hello", {
			screen: screenSize(stream),
			frameRate: this.#preset.frameRate,
			preset: this.#presetName,
			iceServers: this.#iceServers
		});

		for (const text of this.#queue.splice(0)) this.receive(text);
	}

	#initializeDataChannels() {
		this.#newChannel(CHANNEL.POINTER_MOVE, (data) => {
			const message = decodePointerMove(data);

			if (message) applyPointer(message);
		});

		this.#newChannel(CHANNEL.POINTER_BUTTON, (data) => {
			const message = decodePointerButton(data);

			if (!message) return;

			// The click carries where it happened, so it cannot land late.
			applyPointer(message);
			nativeApis?.setMouseButton(message.button, message.down);
		});

		this.#newChannel(CHANNEL.POINTER_SCROLL, (data) => {
			const message = decodePointerScroll(data);

			if (!message) return;

			nativeApis?.scrollMouse(message.mode, message.deltaX, message.deltaY, 0);
		});

		this.#newChannel(CHANNEL.KEYBOARD, (data) => {
			const message = decodeKeyboard(data);

			if (message) nativeApis?.setKeyboardKey(message.key, message.down);
		});

		this.#newChannel(CHANNEL.CLIPBOARD, (data) => {
			if (typeof data === "string") clipboard?.writeText(data);
		});

		this.#newChannel(CHANNEL.CONTROL, (data) => {
			const message = typeof data === "string" ? JSON.parse(data) : null;

			if (message?.type === "keyframe") this.#forceKeyFrame();
			if (message?.type === "preset" && message.name) this.#applyPreset(message.name);
		});
	}

	/*
	 * The preset can be changed from the viewer instead of from a new run:
	 * how many pixels a frame has is entirely a matter of the sender's
	 * parameters and the capture's frame rate.
	 */
	#applyPreset(name) {
		const preset = resolvePreset(name);

		this.#preset = preset;
		this.#presetName = name;
		this.#scale = scaleFor(this.#stream, preset);
		this.#captureFrameRate = preset.frameRate;
		this.#limitedSamples = 0;
		this.#freeSamples = 0;

		for (const track of this.#stream?.getVideoTracks() ?? []) {
			track.applyConstraints({ frameRate: { max: preset.frameRate } }).catch(() => {});
		}

		this.#applyEncoderSettings().catch(() => {});
	}

	/*
	 * A viewer staring at a still picture asks for a fresh keyframe.
	 * Dropping the track and putting it straight back is the only way this
	 * side can make the encoder start over on one: an encoder only sends a
	 * keyframe on demand if the sender is asked to, and a sender has no
	 * such request.
	 */
	async #forceKeyFrame() {
		for (const sender of this.getSenders()) {
			if (sender.track?.kind !== "video") continue;

			const track = sender.track;

			try {
				await sender.replaceTrack(null);
				await sender.replaceTrack(track);
			} catch (error) {
				console.warn("Could not force a keyframe:", error.message);
			}
		}
	}

	#newChannel(id, handler) {
		const channel = this.createDataChannel(channelName(id), channelOptions(id));

		channel.binaryType = "arraybuffer";

		channel.addEventListener("message", ({ data }) => {
			try {
				handler(data);
			} catch (error) {
				console.error(`Failed to handle a ${channelName(id)} message:`, error);
			}
		});

		this.#channels.set(id, channel);
	}

	#startClipboardWatch() {
		if (!nativeApis) return;

		try {
			nativeApis.startClipboardWatch(() => {
				const channel = this.#channels.get(CHANNEL.CLIPBOARD);

				if (channel?.readyState === "open") channel.send(clipboard?.readText() ?? "");
			});
		} catch (error) {
			console.warn("Clipboard sync is unavailable:", error.message);
		}
	}

	#stopClipboardWatch() {
		try {
			nativeApis?.stopClipboardWatch();
		} catch {
			// Watching was never started.
		}
	}

	#onOffer(description) {
		this.#answer(description);
	}

	async #answer(description) {
		try {
			await this.setRemoteDescription(description);

			this.#remoteReady.resolve();

			await this.setLocalDescription();

			this.#sendMessage("answer", this.localDescription);

			await this.#applyEncoderSettings();
		} catch (error) {
			console.error("Could not answer the viewer:", error);

			this.#restart("The viewer's offer could not be answered");
		}
	}

	async #onCandidate(candidate) {
		try {
			await this.#remoteReady.promise;
			await this.addIceCandidate(candidate);
		} catch (error) {
			// Late candidates after a reconnect are expected, not fatal.
			console.warn("Dropped an ICE candidate:", error.message);
		}
	}

	#onIceCandidate({ candidate }) {
		if (candidate) this.#sendMessage("ice-candidate", candidate);
	}

	#onConnectionStateChange() {
		switch (this.connectionState) {
			case "connected": {
				clearTimeout(this.#disconnectedTimer);

				this.#applyEncoderSettings();
				this.#startStats();

				break;
			}

			case "disconnected": {
				/*
				 * A tunnel hiccup shows up as "disconnected" and often heals
				 * by itself, so it gets a few seconds before the session is
				 * torn down and rebuilt.
				 */
				clearTimeout(this.#disconnectedTimer);

				this.#disconnectedTimer = setTimeout(() => {
					if (this.connectionState !== "connected" && this.connectionState !== "closed") {
						this.#restart("Connection lost");
					}
				}, 5000);

				break;
			}

			case "failed": {
				this.#restart("Connection failed");
				break;
			}

			case "closed": {
				this.#stopStats();
				clearTimeout(this.#disconnectedTimer);

				this.#stopStatus?.();
				this.#stopStatus = null;

				/*
				 * A peer replaced by a newer one closes after the new peer
				 * has already started its own clipboard watch, so only the
				 * current one may stop it.
				 */
				if (ServerPeer.#Current === this) {
					this.#stopClipboardWatch();
					ServerPeer.#Current = null;
				}

				break;
			}

			default:
				break;
		}
	}

	/*
	 * Only the offerer can restart ICE: an answerer has no way to trigger
	 * renegotiation. Tearing this connection down makes the viewer
	 * reconnect, which is the one path back to a picture.
	 */
	#restart(reason) {
		console.warn(`${reason}: asking the viewer to reconnect`);

		this.#sendMessage("restart", reason);
		this.close();
	}

	async #applyEncoderSettings() {
		const preset = this.#preset;
		const frameRate = this.#captureFrameRate || preset.frameRate;

		for (const sender of this.getSenders()) {
			if (sender.track?.kind !== "video") continue;

			/*
			 * The browser balances frame rate against sharpness by default:
			 * when the link gets tight it drops frames to keep the picture
			 * crisp. For a game that is backwards.
			 */
			sender.degradationPreference = "maintain-framerate";

			try {
				const parameters = sender.getParameters();

				if (!parameters.encodings?.length) parameters.encodings = [{}];

				for (const encoding of parameters.encodings) {
					encoding.maxBitrate = preset.maxBitrate;
					encoding.maxFramerate = frameRate;
					encoding.priority = "high";
					encoding.networkPriority = "high";

					/*
					 * Only a real downscale is applied. A fractional 1.07 for
					 * a screen that is barely wider than the preset buys
					 * nothing and is one more thing the encoder has to
					 * accept.
					 */
					encoding.scaleResolutionDownBy = this.#scale >= 1.25 ? this.#scale : 1;
				}

				await sender.setParameters(parameters);
			} catch (error) {
				console.warn("Could not tune the encoder:", error.message);
			}
		}
	}

	/*
	 * A sender has no way back to its transceiver, so it is looked up: the
	 * codec preferences live on the transceiver, and the track was added
	 * with addTrack for the stream id in the SDP.
	 */
	#transceiverOf(sender) {
		if (!sender) return null;

		return this.getTransceivers().find((transceiver) => transceiver.sender === sender) ?? null;
	}

	#preferCodecs(transceiver) {
		if (!transceiver) return;

		/*
		 * Chromium's own choice for screen content is good, and its SDP is
		 * delicate, so the order is only changed for a codec asked for by
		 * name, or for a frame-rate preset, which wants the cheapest
		 * software encoder a runner without a GPU can run.
		 */
		const order = this.#codec === "auto"
			? (SOFTWARE_FIRST.has(this.#presetName) ? CODEC_ORDER.gaming : null)
			: CODEC_ORDER[this.#codec];

		if (!order) return;

		const capabilities = RTCRtpSender.getCapabilities?.("video");

		if (!capabilities) return;
		const rank = (codec) => {
			const index = order.indexOf(codec.mimeType.toLowerCase());

			return index === -1 ? order.length : index;
		};

		try {
			transceiver.setCodecPreferences([...capabilities.codecs].sort((a, b) => rank(a) - rank(b)));
		} catch (error) {
			console.warn("Could not set codec preferences:", error.message);
		}
	}

	#startStats() {
		this.#stopStats();

		this.#statsTimer = setInterval(() => this.#sample().catch(() => {}), 1000);
	}

	#stopStats() {
		clearInterval(this.#statsTimer);

		this.#statsTimer = null;
		this.#lastBytes = null;
	}

	/*
	 * The delay nobody can see: an encoder that falls behind the capture does
	 * not drop the frames it cannot encode, it queues them, so the picture
	 * arrives one queue later for as long as the job runs. Asking the capture
	 * for fewer frames drains that queue — the picture is less smooth and
	 * arrives now, which is the trade a game wants. It goes back up when the
	 * encoder has room again.
	 */
	#adapt(limitation) {
		const limit = this.#preset.frameRate;

		if (this.#captureFrameRate === 0) this.#captureFrameRate = limit;

		if (limitation === "none") {
			this.#freeSamples += 1;
			this.#limitedSamples = 0;
		} else {
			this.#limitedSamples += 1;
			this.#freeSamples = 0;
		}

		if (this.#limitedSamples === 3 && this.#captureFrameRate > MIN_FRAMERATE) {
			this.#setCaptureFrameRate(Math.max(MIN_FRAMERATE, Math.round(this.#captureFrameRate / 2)));
		}

		if (this.#freeSamples === 10 && this.#captureFrameRate < limit) {
			this.#setCaptureFrameRate(Math.min(limit, this.#captureFrameRate + 15));
		}
	}

	#setCaptureFrameRate(frameRate) {
		this.#captureFrameRate = frameRate;

		console.log(`[encoder] asking the capture for ${frameRate} fps, of ${this.#preset.frameRate}`);

		for (const track of this.#stream?.getVideoTracks() ?? []) {
			track.applyConstraints({ frameRate: { max: frameRate } }).catch(() => {});
		}

		this.#applyEncoderSettings().catch(() => {});
	}

	async #sample() {
		if (this.connectionState !== "connected") return;

		const report = await this.getStats();

		let video = null;
		let pair = null;

		for (const entry of report.values()) {
			if (entry.type === "outbound-rtp" && entry.kind === "video") {
				video = entry;
			} else if (entry.type === "candidate-pair" && (entry.selected || entry.nominated)) {
				pair = entry;
			}
		}

		this.#adapt(video?.qualityLimitationReason ?? "none");

		const bytes = video?.bytesSent ?? 0;
		const previous = this.#lastBytes ?? bytes;

		this.#lastBytes = bytes;
		this.#sampleCount += 1;

		/*
		 * Also into the run log, so a session with no picture can be read
		 * from outside the app: an encoder at zero frames is the runner's
		 * problem, one at sixty is everybody else's.
		 */
		if (this.#sampleCount % 5 === 0) {
			console.log(
				`[encoder] ${Math.round(video?.framesPerSecond ?? 0)} fps, ` +
				`${video?.framesEncoded ?? 0} frames encoded, ` +
				`${(bytes / 1e6).toFixed(2)} MB sent, ` +
				`${this.#captureFrameRate} fps asked of the capture, ` +
				`limited by ${video?.qualityLimitationReason ?? "none"}`
			);
		}

		this.#onStats({
			framesPerSecond: video?.framesPerSecond ?? 0,
			width: video?.frameWidth ?? 0,
			height: video?.frameHeight ?? 0,
			bitrate: Math.max(0, (bytes - previous) * 8),
			limitation: video?.qualityLimitationReason ?? "none",
			roundTripTime: pair?.currentRoundTripTime ?? null
		});
	}

	#sendMessage(type, message) {
		try {
			this.#send(JSON.stringify({ type, message }));
		} catch (error) {
			console.warn("Could not reach the viewer:", error.message);
		}
	}
}

function applyPointer({ relative, x, y }) {
	if (!nativeApis) return;

	if (relative) {
		nativeApis.moveMousePosition(Math.round(x), Math.round(y));
	} else {
		nativeApis.setMousePosition(x >>> 0, y >>> 0);
	}
}

function scaleFor(stream, preset) {
	const size = screenSize(stream);

	if (!size) return 1;

	/*
	 * scaleResolutionDownBy is 1 or more: the encoder can shrink the screen
	 * but it cannot invent pixels for it.
	 */
	const scale = Math.max(size.width / preset.width, size.height / preset.height);

	return Math.max(1, Math.round(scale * 100) / 100);
}

function deferred() {
	let resolve;

	const promise = new Promise((resolved) => {
		resolve = resolved;
	});

	return { promise, resolve };
}
