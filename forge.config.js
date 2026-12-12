module.exports = {
	packagerConfig: {
		// The builds land in out/: copying them into the app makes the next
		// build bigger than the app itself.
		ignore: [/^\/out(\/|$)/, /^\/\.github(\/|$)/],

		extendInfo: {
			NSAudioCaptureUsageDescription:
				"This app captures system audio for remote desktop."
		}
	},

	makers: [
		{
			name: "@electron-forge/maker-zip"
		}
	],

	rebuildConfig: {
		ignoreModules: ["native-apis"]
	}
};
