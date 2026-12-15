const path = require("node:path");
const {
	app,
	BrowserWindow,
	desktopCapturer,
	ipcMain,
	powerSaveBlocker,
	screen
} = require("electron");
const { Session } = require("../server.js");

/*
 * Chromium throttles windows it believes nobody is watching: timers fall
 * back to once a second and painting stops. For a remote desktop that is a
 * frozen picture the moment the window is minimised or covered, so every
 * backgrounding switch is turned off before anything else starts.
 */
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

if (process.platform === "linux") {
	app.commandLine.appendSwitch("enable-features", "PulseaudioLoopbackForScreenShare");
}

const PORT = Number(process.env.PORT ?? 8080);

/*
 * Not USERNAME/PASSWORD on purpose: on Windows the runner already sets
 * USERNAME to the account that is logged in, which quietly became the
 * login name of the session.
 */
const USER = process.env.REMOTE_USER || "admin";
const PASS = process.env.REMOTE_PASS || "admin";

const TUNNEL_URL = process.env.TUNNEL_URL || "";
const QUALITY = process.env.QUALITY || "gaming";
const CODEC = process.env.CODEC || "auto";

/*
 * The frame rate cap, in frames per second. Zero means "whatever the preset
 * asks for". A runner's virtual display is usually 60 Hz, so asking for more
 * only pays off where it is not.
 */
const FPS = Number(process.env.FPS) || 0;

/*
 * A runner and a browser on two networks find each other through STUN
 * most of the time. A TURN relay is the answer for the rest, and it has to
 * be handed to both ends, so it is read here and passed along.
 */
const TURN_URL = process.env.TURN_URL || "";
const TURN_USER = process.env.TURN_USER || "";
const TURN_PASS = process.env.TURN_PASS || "";

let window = null;
let session = null;
let blocker = null;

app.whenReady()
	.then(start)
	.catch((error) => {
		console.error("Could not start the session:", error);
		app.quit();
	});

app.on("window-all-closed", () => {
	session?.stop();
	app.quit();
});

async function start() {
	// A sleeping, blanked or locked display captures the same frame forever.
	blocker = powerSaveBlocker.start("prevent-display-sleep");

	window = createWindow();

	session = new Session({
		username: USER,
		password: PASS,
		staticDir: path.join(__dirname, "public")
	});

	session.on("connect", () => send("client-connected"));
	session.on("disconnect", () => send("client-disconnected"));
	session.on("message", (text) => send("signal", text));

	ipcMain.on("signal", (event, text) => {
		if (event.sender !== window.webContents) return;

		session.sendRaw(text);
	});

	ipcMain.on("disconnect", (event) => {
		if (event.sender !== window.webContents) return;

		session.drop();
	});

	try {
		await session.listen(PORT);
	} catch (error) {
		console.error(`Could not listen on port ${PORT}:`, error.message);
		app.quit();
		return;
	}

	announce();
	publish();
}

function createWindow() {
	/*
	 * The runner's desktop can be smaller than a laptop screen — 1024×768
	 * on Windows, and on Linux the preset's size — so the dashboard is a
	 * window that fits it rather than a 1280×720 one clipped by its own
	 * desktop.
	 */
	const { width, height } = screen.getPrimaryDisplay().workAreaSize;

	const window = new BrowserWindow({
		width: Math.min(1280, width),
		height: Math.min(720, height),
		title: "Remote Desktop",
		backgroundColor: "#0b0d10",
		autoHideMenuBar: true,
		webPreferences: {
			nodeIntegration: true,
			contextIsolation: false,
			backgroundThrottling: false
		}
	});

	const { webContents } = window;

	webContents.session.setDisplayMediaRequestHandler(handleDisplayMedia);

	webContents.on("console-message", (event, ...legacy) => {
		if (typeof event?.message === "string") {
			console.log(`[renderer:${event.level ?? "log"}] ${event.message}`);
		} else {
			const [level, message] = legacy;
			console.log(`[renderer:${level}] ${message}`);
		}
	});

	webContents.on("render-process-gone", (event, details) => {
		console.error(`[renderer] process gone: ${details.reason} (exit ${details.exitCode})`);
	});

	window.loadFile(path.join(__dirname, "index.html"), {
		query: {
			tunnel: TUNNEL_URL,
			port: String(PORT),
			quality: QUALITY,
			codec: CODEC,
			fps: String(FPS),
			turn: TURN_URL,
			turnUser: TURN_USER,
			turnPass: TURN_PASS
		}
	});

	return window;
}

async function handleDisplayMedia(request, callback) {
	const options = {};

	console.log(
		`[capture] the page asked for video=${request.videoRequested} audio=${request.audioRequested}`
	);

	if (request.audioRequested) {
		// Loopback means "capture what the machine plays", not a microphone.
		options.audio = "loopback";
	}

	if (request.videoRequested) {
		try {
			const sources = await desktopCapturer.getSources({
				types: ["screen"],
				// Thumbnails cost time on every capture and are never shown.
				thumbnailSize: { width: 0, height: 0 }
			});

			const primary = String(screen.getPrimaryDisplay().id);

			options.video =
				sources.find((source) => source.display_id === primary) ??
				sources[0];

			console.log(
				`[capture] ${sources.length} screen source(s), ` +
				`using "${options.video?.name ?? "none"}" ` +
				`(display id ${options.video?.display_id || "none"})`
			);
		} catch (error) {
			// This is where macOS refuses without Screen Recording.
			console.error("[capture] could not list the screens:", error.message);
		}
	}

	// No source means the page sees NotAllowedError and retries by itself.
	callback(options.video ? options : {});
}

function send(channel, payload) {
	if (!window || window.isDestroyed()) return;

	window.webContents.send(channel, payload);
}

function announce() {
	const url = TUNNEL_URL || `http://localhost:${PORT}`;

	console.log(`
==============================
 Remote Desktop is ready

 ${url}

 Sign in with the username and
 password you started the run
 with.
==============================
`);
}

/*
 * GitHub shows a deployment's URL as a link on the run page, which is how
 * the workflow hands out its address without anybody reading logs. It needs
 * a run with an environment, so it is skipped when started locally.
 */
async function publish() {
	const { GITHUB_RUN_ID, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;

	if (!TUNNEL_URL || !GITHUB_RUN_ID || !GITHUB_SHA || !GITHUB_REPOSITORY || !GITHUB_TOKEN) return;

	try {
		const { Octokit } = require("@octokit/action");
		const octokit = new Octokit();

		const [owner, repo] = GITHUB_REPOSITORY.split("/");

		const deployments = await octokit.paginate(octokit.rest.repos.listDeployments, {
			owner,
			repo,
			environment: GITHUB_RUN_ID,
			sha: GITHUB_SHA
		});

		const [deployment] = deployments;

		if (!deployment) {
			console.warn("No deployment for this run, so the URL is only in the log.");
			return;
		}

		await octokit.rest.repos.createDeploymentStatus({
			owner,
			repo,
			deployment_id: deployment.id,
			state: "in_progress",
			description: "Remote desktop ready",
			environment_url: TUNNEL_URL
		});

		console.log("The session URL is on the run page.");
	} catch (error) {
		// A missing permission is not a reason to lose the desktop itself.
		console.warn("Could not publish the session URL:", error.message);
	}
}
