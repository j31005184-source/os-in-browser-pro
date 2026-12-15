import {
	CHANNEL,
	channelName,
	channelOptions,
	encodeControl,
	encodeKeyboard,
	encodePointerButton,
	encodePointerMove,
	encodePointerScroll
} from "./protocol.js";

const RETRY_MIN = 500;
const RETRY_MAX = 8000;
const HELLO_TIMEOUT = 20000;
const STATS_INTERVAL = 1000;
const KEEP_ALIVE = 10000;

/*
 * Bytes a movement channel may have waiting before the caller folds
 * movement into one message per frame instead of sending it as it happens.
 * A channel that has not drained is a tunnel that is busy, and more
 * positions queued into it only arrive older.
 */
const MOVE_BACKLOG = 1024;

/*
 * The viewer's half of the connection.
 *
 * It owns the signaling socket, the peer connection and the data channels,
 * and it reconnects by itself: a tunnel that drops for ten seconds used to
 * end the session with an alert and a reload, and now it ends with a
 * frozen frame and a new offer.
 */
export default class ClientPeer extends EventTarget {
	pc = null;
	stream = null;
	screen = null;

	#socket = null;
	#channels = new Map();
	#remoteReady = deferred();

	#retry = RETRY_MIN;
	#retryTimer = 0;
	#helloTimer = 0;
	#statsTimer = 0;
	#keepAlive = 0;

	#stopped = false;

	#lastSampleAt = 0;
	#lastBytes = null;
	#lastLost = null;
	#lastReceived = null;

	#lastFrames = 0;
	#nudgeTimer = 0;

	constructor() {
		super();

		// A tab somebody is watching still needs to say it is there, or the
		// tunnel drops an idle signaling socket out from under it.
		this.#keepAlive = setInterval(() => this.#sendMessage("ping", null), KEEP_ALIVE);
	}

	connect() {
		if (this.#stopped) return;

		this.#setState("connecting", "Connecting to the runner…");

		let socket;

		try {
			socket = new WebSocket(signalingUrl());
		} catch (error) {
			this.#restart(`Could not reach the runner: ${error.message}`);

			return;
		}

		this.#socket = socket;

		socket.addEventListener("open", () => {
			this.#retry = RETRY_MIN;

			this.#setState("waiting", "Waiting for the runner's display…");

			clearTimeout(this.#helloTimer);

			this.#helloTimer = setTimeout(
				() => this.#restart("The runner did not answer"),
				HELLO_TIMEOUT
			);
		});

		socket.addEventListener("message", (event) => this.#onSignal(event.data));
		socket.addEventListener("close", () => this.#onClose());

		// "error" is always followed by "close", which does the retrying.
	}

	close() {
		this.#stopped = true;

		clearInterval(this.#keepAlive);
		clearTimeout(this.#retryTimer);

		this.#closeSocket();
		this.#teardown();
		this.#stopStats();
	}

	get inputReady() {
		for (const id of [
			CHANNEL.POINTER_MOVE,
			CHANNEL.POINTER_BUTTON,
			CHANNEL.POINTER_SCROLL,
			CHANNEL.KEYBOARD
		]) {
			if (this.#channels.get(id)?.readyState !== "open") return false;
		}

		return true;
	}

	/*
	 * Returns "sent", "busy" or "closed". Movement is the one thing sent
	 * the moment it happens: waiting for the next painted frame is up to a
	 * frame of aim the player paid for, and the channel only says "busy"
	 * when its queue is already deep enough to be the lag itself.
	 */
	sendPointerMove(message) {
		return this.#sendBinary(CHANNEL.POINTER_MOVE, encodePointerMove(message), MOVE_BACKLOG);
	}

	sendPointerButton(message) {
		this.#sendBinary(CHANNEL.POINTER_BUTTON, encodePointerButton(message));
	}

	sendPointerScroll(message) {
		this.#sendBinary(CHANNEL.POINTER_SCROLL, encodePointerScroll(message));
	}

	sendKeyboard(message) {
		this.#sendBinary(CHANNEL.KEYBOARD, encodeKeyboard(message));
	}

	sendClipboard(text) {
		this.#sendText(CHANNEL.CLIPBOARD, text);
	}

	sendControl(message) {
		this.#sendText(CHANNEL.CONTROL, encodeControl(message));
	}

	/*
	 * Ask the runner for another preset: fewer pixels for more frames, or
	 * more pixels for a sharper picture, without a new run.
	 */
	setPreset(name) {
		this.sendControl({ type: "preset", name });
	}

	#onSignal(text) {
		let packet;

		try {
			packet = JSON.parse(text);
		} catch {
			return;
		}

		switch (packet.type) {
			case "hello":
				this.#onHello(packet.message);
				break;

			case "answer":
				this.#onAnswer(packet.message);
				break;

			case "ice-candidate":
				this.#onCandidate(packet.message);
				break;

			case "restart":
				this.#restart(packet.message ?? "The runner asked to reconnect");
				break;

			case "notice":
				this.dispatchEvent(new CustomEvent("notice", { detail: packet.message }));
				break;

			case "bye":
				this.#stopped = true;
				this.#closeSocket();
				this.#teardown();
				this.#setState("closed", packet.message ?? "Session ended");
				break;

			case "ping":
				break;

			default:
				console.warn(`Unknown packet type: ${packet.type}`);
		}
	}

	#onHello(payload) {
		clearTimeout(this.#helloTimer);

		this.screen = payload?.screen ?? null;

		this.dispatchEvent(new CustomEvent("hello", { detail: payload }));

		if (this.pc) return;

		this.#createPeerConnection(payload?.iceServers);
	}

	#createPeerConnection(iceServers) {
		this.#remoteReady = deferred();

		const pc = new RTCPeerConnection({
			iceServers: iceServers?.length
				? iceServers
				: [{ urls: "stun:stun.l.google.com:19302" }],
			// One transport for everything: every extra bundle is another
			// handshake and another thing to break.
			bundlePolicy: "max-bundle"
		});

		this.pc = pc;
		this.stream = new MediaStream();

		pc.addEventListener("negotiationneeded", () => this.#negotiate());
		pc.addEventListener("icecandidate", ({ candidate }) => {
			if (candidate) this.#sendMessage("ice-candidate", candidate);
		});
		pc.addEventListener("track", (event) => this.#onTrack(event));
		pc.addEventListener("connectionstatechange", () => this.#onConnectionStateChange());

		pc.addTransceiver("video", { direction: "recvonly" });
		pc.addTransceiver("audio", { direction: "recvonly" });

		this.#initializeDataChannels();
	}

	async #onAnswer(description) {
		try {
			await this.pc?.setRemoteDescription(description);

			this.#remoteReady.resolve();
		} catch (error) {
			console.error("Could not read the runner's answer:", error);

			this.#restart("The runner's answer was refused");
		}
	}

	async #onCandidate(candidate) {
		try {
			/*
			 * Candidates for a description that has not arrived yet cannot
			 * be added, and they are not lost: they wait for the answer.
			 */
			await this.#remoteReady.promise;
			await this.pc?.addIceCandidate(candidate);
		} catch (error) {
			// Candidates that arrive after a reconnect are expected.
			console.warn("Dropped an ICE candidate:", error.message);
		}
	}

	async #negotiate() {
		const pc = this.pc;

		if (!pc || pc.signalingState !== "stable") return;

		try {
			const offer = await pc.createOffer();

			await pc.setLocalDescription(offer);

			this.#sendMessage("offer", pc.localDescription);
		} catch (error) {
			console.error("Could not make an offer:", error);

			this.#restart("The connection could not be started");
		}
	}

	#onTrack({ track, receiver }) {
		/*
		 * The stream is ours, not the event's: a track can arrive in no
		 * stream at all (an SDP whose msid is a dash), and a viewer that
		 * waits for event.streams shows a black screen with no error
		 * anywhere, which is the hardest failure there is to read.
		 */
		if (this.stream && !this.stream.getTracks().includes(track)) {
			this.stream.addTrack(track);
		}

		/*
		 * The browser buffers a little of every stream to smooth out jitter,
		 * which is comfort for a video and latency added to every click for
		 * a game. Both hints ask for the shortest buffer the browser will
		 * accept, and the older name is there for browsers that only know
		 * that one.
		 */
		try {
			receiver.jitterBufferTarget = 0;
		} catch {
			// Not implemented: the other hint or nothing.
		}

		try {
			receiver.playoutDelayHint = 0;
		} catch {
			// Not implemented in this browser.
		}

		/*
		 * The runner's capture ends when its display sleeps or the session
		 * is ended, and the track says so before the connection does.
		 */
		track.addEventListener("ended", () => {
			this.#restart("The runner's display ended");
		});

		this.dispatchEvent(new CustomEvent("track", { detail: { stream: this.stream, track } }));
	}

	#onConnectionStateChange() {
		const pc = this.pc;

		if (!pc) return;

		switch (pc.connectionState) {
			case "connected": {
				this.#retry = RETRY_MIN;

				this.#setState("connected", "Connected");
				this.#startStats();
				this.#nudgeFrames();

				break;
			}

			case "disconnected": {
				// A tunnel hiccup often heals by itself: say so, keep the
				// picture and give it a few seconds before rebuilding.
				this.#setState("reconnecting", "Connection interrupted, waiting…");

				break;
			}

			case "failed": {
				this.#restart("Connection failed");
				break;
			}

			case "closed": {
				this.#stopStats();
				break;
			}

			default:
				break;
		}
	}

	#onClose() {
		if (this.#stopped) {
			this.#setState("closed", "Session ended");

			return;
		}

		this.#stopStats();
		this.#teardown();
		this.#scheduleRetry("Connection lost. Reconnecting…");
	}

	#restart(reason) {
		this.#closeSocket();
		this.#teardown();
		this.#stopStats();
		this.#scheduleRetry(`${reason}. Reconnecting…`);
	}

	#scheduleRetry(message) {
		clearTimeout(this.#retryTimer);

		this.#setState("reconnecting", message);

		this.#retryTimer = setTimeout(() => this.connect(), this.#retry);
		this.#retry = Math.min(this.#retry * 2, RETRY_MAX);
	}

	#closeSocket() {
		const socket = this.#socket;

		this.#socket = null;

		try {
			socket?.close();
		} catch {
			// Already closed.
		}
	}

	#teardown() {
		clearTimeout(this.#helloTimer);

		if (this.pc) {
			try {
				this.pc.close();
			} catch {
				// Already closed.
			}

			this.pc = null;
		}

		this.#channels.clear();
		this.stream = null;
		this.screen = null;

		clearTimeout(this.#nudgeTimer);
	}

	#initializeDataChannels() {
		for (const id of Object.values(CHANNEL)) {
			const channel = this.pc.createDataChannel(channelName(id), channelOptions(id));

			channel.binaryType = "arraybuffer";

			if (id === CHANNEL.CLIPBOARD) {
				channel.addEventListener("message", ({ data }) => this.#writeClipboard(data));
			}

			this.#channels.set(id, channel);
		}
	}

	#writeClipboard(text) {
		/*
		 * A page that is not in front cannot touch the clipboard, and the
		 * browser does not ask on its behalf: leaving it alone is the only
		 * option that does not throw.
		 */
		if (typeof text !== "string" || !document.hasFocus()) return;

		try {
			navigator.clipboard?.writeText(text).catch(() => {});
		} catch {
			// No clipboard here, so the text stays on the other machine.
		}
	}

	#sendBinary(id, payload, backlog = Infinity) {
		const channel = this.#channels.get(id);

		if (channel?.readyState !== "open") return "closed";

		if (channel.bufferedAmount > backlog) return "busy";

		try {
			channel.send(payload);

			return "sent";
		} catch {
			// The channel closed between the check and the send.
			return "closed";
		}
	}

	#sendText(id, text) {
		const channel = this.#channels.get(id);

		if (channel?.readyState !== "open") return;

		try {
			channel.send(text);
		} catch {
			// See above.
		}
	}

	#sendMessage(type, message) {
		const socket = this.#socket;

		if (socket?.readyState !== WebSocket.OPEN) return;

		try {
			socket.send(JSON.stringify({ type, message }));
		} catch {
			// The socket closed between the check and the send.
		}
	}

	#setState(state, message) {
		this.dispatchEvent(new CustomEvent("state", { detail: { state, message } }));
	}

	#startStats() {
		this.#stopStats();

		this.#lastSampleAt = 0;

		this.#statsTimer = setInterval(() => {
			this.#sample().catch(() => {});
		}, STATS_INTERVAL);
	}

	#stopStats() {
		clearInterval(this.#statsTimer);

		this.#statsTimer = 0;
		this.#lastSampleAt = 0;
		this.#lastBytes = null;
		this.#lastLost = null;
		this.#lastReceived = null;
	}

	async #sample() {
		const pc = this.pc;

		if (!pc || pc.connectionState !== "connected") return;

		const report = await pc.getStats();

		let video = null;
		let pair = null;

		for (const entry of report.values()) {
			if (entry.type === "inbound-rtp" && (entry.kind ?? entry.mediaType) === "video") {
				video = entry;
			} else if (
				entry.type === "candidate-pair" &&
				entry.state === "succeeded" &&
				(entry.selected || entry.nominated)
			) {
				pair = entry;
			}
		}

		const now = performance.now();
		const seconds = this.#lastSampleAt ? (now - this.#lastSampleAt) / 1000 : 1;

		const bytes = video?.bytesReceived ?? 0;
		const bitrate = this.#lastBytes === null
			? 0
			: Math.max(0, ((bytes - this.#lastBytes) * 8) / seconds);

		const lost = video?.packetsLost ?? 0;
		const received = video?.packetsReceived ?? 0;

		const lostSince = this.#lastLost === null ? 0 : Math.max(0, lost - this.#lastLost);
		const receivedSince = this.#lastReceived === null
			? 0
			: Math.max(0, received - this.#lastReceived);

		const packets = lostSince + receivedSince;

		this.#lastSampleAt = now;
		this.#lastBytes = bytes;
		this.#lastLost = lost;
		this.#lastReceived = received;

		this.#lastFrames = video?.framesDecoded ?? 0;

		this.dispatchEvent(new CustomEvent("stats", {
			detail: {
				framesPerSecond: video?.framesPerSecond ?? 0,
				frames: this.#lastFrames,
				bytes,
				width: video?.frameWidth ?? 0,
				height: video?.frameHeight ?? 0,
				bitrate,
				loss: packets > 0 ? lostSince / packets : 0,
				jitter: video?.jitter ?? 0,
				roundTripTime: pair?.currentRoundTripTime ?? null,
				relayed: isRelayed(report, pair)
			}
		}));
	}

	/*
	 * A session can be connected while the encoder has never sent a frame:
	 * the first keyframe was lost, or the sender was tuned before the
	 * transport was up. Asking for a fresh one a few times costs nothing,
	 * because it stops the moment a frame has been decoded.
	 */
	#nudgeFrames() {
		clearTimeout(this.#nudgeTimer);

		let attempts = 0;

		const nudge = () => {
			if (this.#stopped || !this.pc || this.#lastFrames > 0) return;
			if (attempts >= 3) return;

			attempts += 1;

			this.refresh();

			this.#nudgeTimer = setTimeout(nudge, 2000);
		};

		this.#nudgeTimer = setTimeout(nudge, 2000);
	}

	/*
	 * Ask for a fresh keyframe. A picture smeared by a burst of packet loss
	 * stays smeared until one arrives, and a screen that Chromium stopped
	 * encoding altogether needs one to start again. Nothing here runs on a
	 * timer: a still screen sends no frames, and that is not a failure.
	 */
	refresh() {
		for (const receiver of this.pc?.getReceivers() ?? []) {
			if (receiver.track?.kind !== "video") continue;

			try {
				receiver.requestKeyFrame?.();
			} catch {
				// Not in this browser: the message below asks the runner.
			}
		}

		this.sendControl({ type: "keyframe" });
	}
}

function signalingUrl() {
	const url = new URL(location.href);

	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.search = "";
	url.hash = "";

	return url.toString();
}

function isRelayed(report, pair) {
	if (!pair) return false;

	const local = report.get(pair.localCandidateId);
	const remote = report.get(pair.remoteCandidateId);

	return local?.candidateType === "relay" || remote?.candidateType === "relay";
}

function deferred() {
	let resolve;

	const promise = new Promise((resolved) => {
		resolve = resolved;
	});

	return { promise, resolve };
}
