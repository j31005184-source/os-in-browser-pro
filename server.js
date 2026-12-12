const crypto = require("node:crypto");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const express = require("express");
const { WebSocketServer, WebSocket } = require("ws");

/*
 * The signaling server lives in the main process, not in the renderer.
 *
 * The renderer is the fragile half of this app: it holds a screen capture
 * and an encoder, it can be reloaded, it can be slow to get a display, and
 * on a bad day it can crash. The URL, the login and the tunnel should not
 * go down with it, so only the packets cross into it over IPC.
 *
 * Events: "connect", "disconnect", "message" (the raw JSON text).
 */
class Session extends EventEmitter {
	#username;
	#password;
	#server;
	#sockets;
	#client = null;
	#keepAlive = null;

	constructor({ username, password, staticDir }) {
		super();

		this.#username = String(username);
		this.#password = String(password);

		const app = express();

		app.disable("x-powered-by");
		app.use(this.#authorize.bind(this));
		app.use(express.static(staticDir, { etag: false, maxAge: 0 }));

		const server = http.createServer(app);
		const sockets = new WebSocketServer({ noServer: true });

		server.on("upgrade", (request, socket, head) => {
			if (!this.#allowed(request.headers.authorization)) {
				socket.end(
					"HTTP/1.1 401 Unauthorized\r\n" +
					"WWW-Authenticate: Basic realm=\"Remote Desktop\"\r\n" +
					"Connection: close\r\n\r\n"
				);

				return;
			}

			sockets.handleUpgrade(request, socket, head, (ws) => {
				sockets.emit("connection", ws, request);
			});
		});

		sockets.on("connection", (ws) => this.#attach(ws));

		this.#server = server;
		this.#sockets = sockets;
	}

	listen(port) {
		return new Promise((resolve, reject) => {
			const onError = (error) => reject(error);

			this.#server.once("error", onError);
			this.#server.listen(port, () => {
				this.#server.off("error", onError);

				/*
				 * A browser tab that nobody touches sends nothing for
				 * minutes, and Cloudflare drops idle tunnels long before
				 * that. Protocol pings are answered by the browser itself,
				 * so they cost the page nothing.
				 */
				this.#keepAlive = setInterval(() => {
					try {
						this.#client?.ping();
					} catch {
						// Socket already closing: the close handler takes it from here.
					}
				}, 20000);

				resolve();
			});
		});
	}

	get connected() {
		return this.#client?.readyState === WebSocket.OPEN;
	}

	send(type, message) {
		this.sendRaw(JSON.stringify({ type, message }));
	}

	sendRaw(text) {
		const client = this.#client;

		if (!client || client.readyState !== WebSocket.OPEN) return;

		try {
			client.send(text);
		} catch (error) {
			console.warn("Could not reach the viewer:", error.message);
		}
	}

	drop() {
		this.#client?.close(4001, "Closed by the runner");
	}

	stop() {
		clearInterval(this.#keepAlive);

		for (const client of this.#sockets.clients) client.terminate();

		this.#sockets.close();
		this.#server.close();
	}

	#attach(ws) {
		/*
		 * One viewer at a time. The newest tab wins: driving a desktop from
		 * two places at once means two cursors fighting over one pointer,
		 * so the older tab is told why it stopped instead of silently
		 * going black.
		 */
		const previous = this.#client;

		this.#client = ws;

		previous?.close(4000, "Another device connected");

		ws.on("error", (error) => {
			console.warn("Viewer socket error:", error.message);
		});

		ws.on("message", (data) => this.emit("message", data.toString()));

		ws.on("close", () => {
			if (this.#client !== ws) return;

			this.#client = null;
			this.emit("disconnect");
		});

		this.emit("connect");
	}

	#authorize(request, response, next) {
		if (this.#allowed(request.headers.authorization)) return next();

		response
			.status(401)
			.set("WWW-Authenticate", "Basic realm=\"Remote Desktop\", charset=\"UTF-8\"")
			.type("text")
			.send("Unauthorized");
	}

	#allowed(header) {
		if (typeof header !== "string") return false;

		const separator = header.indexOf(" ");
		if (separator === -1) return false;

		if (header.slice(0, separator).toLowerCase() !== "basic") return false;

		let decoded;

		try {
			decoded = Buffer.from(header.slice(separator + 1), "base64").toString("utf8");
		} catch {
			return false;
		}

		const colon = decoded.indexOf(":");
		if (colon === -1) return false;

		return (
			same(decoded.slice(0, colon), this.#username) &&
			same(decoded.slice(colon + 1), this.#password)
		);
	}
}

function same(actual, expected) {
	const left = Buffer.from(String(actual));
	const right = Buffer.from(String(expected));

	return left.length === right.length && crypto.timingSafeEqual(left, right);
}

module.exports = { Session };
