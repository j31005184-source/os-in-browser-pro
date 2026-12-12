/*
 * A strip of numbers over the picture, because "it feels laggy" is not a
 * diagnosis: forty frames a second with no packet loss is a slow encoder,
 * sixty frames a second in a burst with loss is a tunnel, and the fixes are
 * in different places.
 */
export function createHud(elements) {
	return {
		get visible() {
			return !elements.root.hidden;
		},

		set visible(value) {
			elements.root.hidden = !value;
		},

		update(stats) {
			elements.fps.textContent = stats.framesPerSecond
				? `${Math.round(stats.framesPerSecond)} fps`
				: "– fps";

			elements.bitrate.textContent = stats.bitrate
				? `${(stats.bitrate / 1e6).toFixed(1)} Mb/s`
				: "– Mb/s";

			elements.latency.textContent = stats.roundTripTime != null
				? `${Math.round(stats.roundTripTime * 1000)} ms`
				: "– ms";

			elements.loss.textContent = `${(stats.loss * 100).toFixed(1)}% loss`;
			elements.loss.dataset.level = stats.loss > 0.02 ? "bad" : "";

			elements.resolution.textContent = stats.width
				? `${stats.width}×${stats.height}${stats.relayed ? " relayed" : ""}`
				: "–";
		}
	};
}
