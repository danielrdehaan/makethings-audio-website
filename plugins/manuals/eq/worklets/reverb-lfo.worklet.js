//#region src/lib/studioEngine/portable/reverbLfo.ts
/** One turn of phase. */
var REVERB_LFO_TWO_PI = 2 * Math.PI;
/** Radians of phase one frame advances at `frequencyHz`. */
function reverbLfoPhaseStep(frequencyHz, sampleRate) {
	return REVERB_LFO_TWO_PI * frequencyHz / sampleRate;
}
/**
* The phase one frame later, wrapped into `[0, 2*PI)`.
*
* **Accumulated rather than evaluated closed-form, and that is a decision rather than a habit.**
* `sin(2*PI*f*n/sr)` from the absolute frame index is simpler, needs no state at all and is
* skip-proof — but it is only equal to what an `OscillatorNode` does while `f` is CONSTANT. An
* oscillator integrates its frequency, so automating `modRate` moves its phase continuously;
* evaluating the closed form at the new `f` jumps the phase by `2*PI*Δf*t`, which at ten seconds
* and a 0.1 Hz move is a whole cycle of delay time in one frame. `modRate` is an automatable
* parameter in the catalog (`automation: 'audioParam'`), so the accumulator is the faithful model.
*
* With a constant frequency the accumulation differs from the closed form by the rounding of `n`
* additions — about 1e-11 rad over a 32,768-frame render, three orders below the float32 ULP of the
* modulation it scales. That is irrelevant to the SOUND and it is exactly why both callers must
* accumulate rather than one of each: the two sides agree because they run the same additions in
* the same order, not because both are near the same ideal.
*
* One subtraction wraps because {@link reverbModRateHz} clamps at 20 Hz, so the step is at most
* `2*PI*20/44100` ≈ 0.00285 rad.
*/
function advanceReverbLfoPhase(phase, step) {
	const next = phase + step;
	return next >= REVERB_LFO_TWO_PI ? next - REVERB_LFO_TWO_PI : next;
}
/**
* The seconds this LFO adds to the modulation delay's `delayTime` at `phase`.
*
* float32 because the live worklet's output is a `Float32Array` and the bus that carries it to
* `DelayNode.delayTime` is float32. The caller then sums it with the 8 ms base the way the platform
* sums an `AudioParam`'s intrinsic value with its connected input: one float32 add.
*
* At `depthSeconds` 0 this is `±0` and the sum is exactly the base, so there is no separate
* zero-depth branch — the ablation `reverb-bare-tail` authors is the same code path.
*/
function reverbLfoModulationSeconds(phase, depthSeconds) {
	return Math.fround(depthSeconds * Math.sin(phase));
}
//#endregion
//#region src/worklets/reverb-lfo.worklet.ts
var ReverbLfoProcessor = class extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [{
			name: "frequency",
			defaultValue: .4,
			minValue: .01,
			maxValue: 20,
			automationRate: "a-rate"
		}, {
			name: "depth",
			defaultValue: 0,
			minValue: 0,
			maxValue: .005,
			automationRate: "a-rate"
		}];
	}
	/** Radians, wrapped into `[0, 2*PI)`. 0 at the render's frame 0. */
	phase = 0;
	/** Absolute frame this node has produced up to; -1 until the first `process()` call. */
	producedThrough = -1;
	dead = false;
	constructor() {
		super();
		this.port.onmessage = (event) => {
			if (event.data?.type === "stop") this.dead = true;
		};
	}
	process(_inputs, outputs, parameters) {
		if (this.dead) return false;
		const channel = outputs[0]?.[0];
		if (!channel) return true;
		const frames = channel.length;
		const frequency = parameters.frequency;
		const depth = parameters.depth;
		let phase = this.phase;
		if (this.producedThrough >= 0 && currentFrame > this.producedThrough) {
			const step = reverbLfoPhaseStep(frequency[0], sampleRate);
			for (let skipped = currentFrame - this.producedThrough; skipped > 0; skipped--) phase = advanceReverbLfoPhase(phase, step);
		}
		this.producedThrough = currentFrame + frames;
		for (let frame = 0; frame < frames; frame++) {
			const depthSeconds = depth.length === 1 ? depth[0] : depth[frame];
			channel[frame] = reverbLfoModulationSeconds(phase, depthSeconds);
			const hz = frequency.length === 1 ? frequency[0] : frequency[frame];
			phase = advanceReverbLfoPhase(phase, reverbLfoPhaseStep(hz, sampleRate));
		}
		this.phase = phase;
		return true;
	}
};
registerProcessor("reverb-lfo-processor", ReverbLfoProcessor);
//#endregion
