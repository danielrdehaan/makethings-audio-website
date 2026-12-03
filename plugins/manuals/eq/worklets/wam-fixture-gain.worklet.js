//#region src/worklets/wam-fixture-gain.worklet.ts
var WamFixtureGain = class extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [{
			name: "gain",
			defaultValue: 1,
			minValue: 0,
			maxValue: 1
		}, {
			name: "bypass",
			defaultValue: 0,
			minValue: 0,
			maxValue: 1
		}];
	}
	dead = false;
	latencySamples = 0;
	constructor() {
		super();
		this.port.onmessage = (e) => {
			const msg = e.data;
			if (!msg || typeof msg !== "object") return;
			if (msg.type === "wam-destroy" || msg.type === "stop") this.dead = true;
		};
	}
	process(inputs, outputs, params) {
		if (this.dead) return false;
		const out = outputs[0];
		if (!out || !out[0]) return true;
		const frames = out[0].length;
		const inCh = Math.min(inputs[0]?.length ?? 0, out.length);
		if ((params.bypass?.[0] ?? 0) >= .5) {
			for (let c = 0; c < out.length; c++) {
				const src = inputs[0]?.[c];
				const dst = out[c];
				for (let i = 0; i < frames; i++) dst[i] = src?.[i] ?? 0;
			}
			return true;
		}
		const gain = params.gain?.[0] ?? 1;
		for (let c = 0; c < out.length; c++) {
			const src = inputs[0]?.[Math.min(c, inCh - 1)];
			const dst = out[c];
			for (let i = 0; i < frames; i++) dst[i] = (src?.[i] ?? 0) * gain;
		}
		this.port.postMessage({
			type: "wam-output",
			latencySamples: this.latencySamples,
			peak: this.computePeak(out)
		});
		return true;
	}
	computePeak(buf) {
		let peak = 0;
		for (let c = 0; c < buf.length; c++) for (let i = 0; i < buf[c].length; i++) {
			const s = buf[c][i] < 0 ? -buf[c][i] : buf[c][i];
			if (s > peak) peak = s;
		}
		return peak;
	}
};
registerProcessor("wam-fixture-gain", WamFixtureGain);
//#endregion
