Object.freeze([
	"portableFinite",
	"roundToFloat32",
	"gainReductionDbScalar",
	"saturationShape",
	"portableBiquad",
	"portableCurveLookup",
	"portableOversampledCurveShape",
	"portableSaturationEnvelope",
	"portableSaturationChannel",
	"processUtility",
	"processDynamics",
	"processSaturation",
	"processOversampledChannel",
	"processOversampledSaturation"
]);
/** `x` when finite, else `0`. C: `isfinite(x) ? x : 0.0`. */
function portableFinite(value) {
	return Number.isFinite(value) ? value : 0;
}
/**
* Quantize to the nearest `float32`. C: `(double)(float)x`.
*
* Two distinct jobs, both deliberate. Rendered output goes through it because the shipped
* processors write into `Float32Array` outputs and the harness compares `Float32` samples. The
* dynamics lookahead ring goes through it because the shipped ring *was* a `Float32Array`; see the
* module doc.
*/
function roundToFloat32(value) {
	return Math.fround(value);
}
var dbGain = (db) => Math.pow(10, db / 20);
/** Relative size at which {@link besselI0}'s series has stopped contributing to a `float64`. */
var BESSEL_SERIES_EPSILON = 1e-18;
/** Modified Bessel function of the first kind, order 0. Design plane; the series is truncated on
*  relative magnitude rather than a fixed term count so the tail cannot silently matter. */
function besselI0(value) {
	let sum = 1;
	let term = 1;
	for (let k = 1; k < 80; k++) {
		const half = value / (2 * k);
		term *= half * half;
		sum += term;
		if (term < sum * BESSEL_SERIES_EPSILON) break;
	}
	return sum;
}
/**
* Both stages' taps, written at `base`: `TAPS` interpolator taps then `TAPS` decimator taps.
*
* Split out of {@link designOversampler} by I8.26 so the live worklet, the compiled `saturator` and
* I8.21's standalone kernel all design **one** tap set from one function rather than three spellings
* of a Kaiser window. `base` rather than a fixed slot because the three carry different coefficient
* layouts around the same taps.
*
* Design plane: `Math.sin`, `Math.sqrt` and a Bessel series, none of which the process plane may
* call. The taps travel to the C build and to a native island already designed.
*/
function designOversamplerTaps(coeffs, base) {
	const middle = 64;
	const cutoff = .5 / 4;
	const shape = besselI0(8);
	const raw = /* @__PURE__ */ new Float64Array(129);
	let sum = 0;
	for (let index = 0; index < 129; index++) {
		const offset = index - middle;
		const sinc = offset === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset);
		const ratio = offset / middle;
		const window = besselI0(8 * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / shape;
		raw[index] = sinc * window;
		sum += raw[index];
	}
	for (let index = 0; index < 129; index++) {
		const normalized = raw[index] / sum;
		coeffs[base + index] = normalized * 4;
		coeffs[base + 129 + index] = normalized;
	}
}
/**
* I8.25 — the compiled `saturator`, rebuilt as a model of the device rather than a sketch of it.
*
* ## What this replaced, and why
*
* I8.20 decomposed the live `buildSaturator` against the compiled kernel and found **eight**
* mechanisms; I8.21 named a ninth. Seven of the eight said the LIVE side was right, and the old
* 38-line kernel modelled none of them: it divided by `max(1, driveGain * 0.5)` where the device
* divides by `saturate(driveGain, character)`, it carried a Tube curve asymmetric the opposite way
* round, it had no DC blocker, its tone stage was a 1.5 kHz one-pole tilt against the device's
* 3 kHz `highshelf` biquad, its crossover was one one-pole against a complementary LR4, and its
* dynamic drive was an instantaneous per-sample dB offset against a rectified 16 Hz envelope
* driving a linear pre-gain. The ninth is the one nothing modelled at all: the shaper is a
* **1,024-point curve LUT** read with the browser's own linear interpolation and clamping, not a
* closed-form transfer function.
*
* All eight of those are fixed here. The **eighth mechanism was the one I8.25 deliberately left**:
* the live `WaveShaperNode` ran `oversample = '4x'`, which is Chrome's private 4x FIR pair — 192
* frames of undeclared linear-phase latency and a response that is not transparent even to an
* identity curve. Nothing in this repository can reproduce it, so that kernel shaped at the base
* rate and the family stayed refused for exactly that one reason.
*
* **I8.26 closed it from the other end.** The live device stopped running Chrome's filter: its
* shaper is now `src/worklets/saturator-shaper.worklet.ts`, which calls
* {@link portableOversampledCurveShape} — the same exported function {@link
* portableSaturationChannel} calls, over the same taps from {@link designOversamplerTaps} — and its
* {@link OVERSAMPLER_LATENCY_FRAMES} of group delay are declared on both sides in one commit, in
* `EffectNode.latencySamples` and in `effectCapabilities`. Declaring on one side alone is I8.16's
* `sampleDelay` defect and is why I8.21 shipped the oversampler unwired.
*
* The family is `float-equivalent` as a result: 12 of its 14 golden cases moved from
* `non-equivalent`, worst peak error 4.768e-7 against §17.3's 1e-5, and the two that did not move
* were already bit-exact because their wet path is closed. What is left is one float32 ULP between a
* native `BiquadFilterNode` and this file's own cookbook, which is what the class exists for.
*
* ## The live graph this models, node for node
*
* ```text
*   input --+-- sfDry ------------------------------+-- driveMod -- shaper -- dcBlock --+
*           |                                       |    (gain = 1 + envelope)          |
*           +-- sfHp1 -- sfHp2 -- sfHi -------------+                                   |
*           |                                                                       shapeSum
*           +-- sfLp1 -- sfLp2 -- sfLow ----------------------------------------------+ |
*           |                                                                           |
*           +-- keyHp -- keyLp -- rect -- envLP -- modGain --> driveMod.gain           tone
*           |                                                                           |
*           +-- dry (1 - mix) ----------------> output <-- makeup <-- wet (mix) --------+
* ```
*
* Every arrow in that diagram is a float32 buffer, so every stage's output is rounded to float32
* before the next stage reads it — {@link roundToFloat32} appears once per node, not decoratively.
* The biquads keep their `float64` delay elements across that rounding, which is what Chrome's own
* `Biquad::Process` does: a `double` recurrence with a `float` destination.
*
* ## What was measured before any of it was written
*
* Three properties of Chrome this model depends on, each measured in Google Chrome 151.0.7922.174
* rather than read out of a specification:
*
* 1. **The biquads.** `biquadCoeffs` plus this file's DF2T recurrence, rounded to float32, agrees
*    with a real `BiquadFilterNode` to **at most one float32 ULP** on all seven filters this device
*    uses (worst 5.96e-8 on a unit-scale signal; 4.77e-7 on the +12 dB shelf, whose output is
*    larger). That is what makes it legitimate to model a native node with this repository's own
*    cookbook — and it settles two conventions the code assumes: `Q` really is in **dB** for
*    `lowpass`/`highpass`, and a shelf really does ignore `Q`.
* 2. **The curve lookup.** Chrome interpolates as `v1 + f * (v2 - v1)`, **not** as
*    `(1 - f) * v1 + f * v2`. The two are algebraically identical and differ in the last float32
*    bit; written the second way this lookup mismatched a real `WaveShaperNode` on 1,262 of 8,192
*    samples, and written the first way it is **bit-exact, 0 of 8,192**, on curves at drive 0,
*    drive 36 and Tube.
* 3. **The `AudioParam` down-mix.** A stereo signal driving `driveMod.gain` reaches it as
*    `0.5 * (L + R)`, not as its left channel. Probed directly: `(L=1, R=0)` and `(L=0, R=1)` both
*    produce a gain of exactly **0.5**. The Web Audio specification gives an `AudioParam` input
*    `channelInterpretation: "discrete"`, which would have meant "take the left channel"; Chrome
*    speaker-down-mixes. The model follows the measurement.
*
* ## Two spellings of the transfer curve, and the test that keeps them one
*
* {@link designSaturationCurve} re-spells `audioEffects.saturate` and its `saturatorCurve` rather
* than importing them, because `audioEffects.ts` is a 700 KB main-thread module and importing a
* *value* from it would pull it into every shipped worklet that touches this file. `portableDsp.test.ts`
* asserts the two agree **bit-for-bit** over a grid of drives and characters, so the duplication
* cannot drift silently.
*/
/**
* Points in the shipped `saturatorCurve` — the ninth mechanism, and the reason there is a table
* here at all. The live device does not evaluate `tanh` per sample; it evaluates a 1,024-point
* sampling of it and interpolates. At 36 dB of drive the curve's useful range is compressed into a
* handful of entries and that interpolation is a real part of the sound.
*/
var SATURATION_CURVE_POINTS = 1024;
20 * Math.log10(Math.SQRT1_2);
/**
* `audioEffects.saturate`, re-spelled for the design plane. See the section doc for why it is not
* imported, and `portableDsp.test.ts` for the assertion that keeps the two identical.
*
* `character | 0` rather than `Math.round(clamp(...))` is itself one of the fixes: the live device
* truncates and lets anything outside 0..2 fall through to Tape, where the old compiled model
* rounded and clamped — so an authored 1.4 was a hard clip on one side and a `tanh` on the other.
*/
function saturateLive(sample, character) {
	switch (character | 0) {
		case 1: return Math.max(-1, Math.min(1, sample));
		case 2: return sample < 0 ? Math.tanh(sample) : Math.tanh(sample * 1.6) / Math.tanh(1.6);
		default: return Math.tanh(sample);
	}
}
/**
* The shipped `saturatorCurve(driveDb, character)`, written into `coeffs` from `base`.
*
* Two things about it are load-bearing and neither is obvious. The **normaliser** is
* `saturate(driveGain, character)` — the transfer function evaluated at the drive itself, which
* saturates towards 1 — where the old kernel divided by `max(1, driveGain * 0.5)`, which grows
* without bound: at the catalog maximum of 36 dB those two are 1.0 and 31.5, a 30 dB level error
* (mechanism S2). And the device's curve is a `Float32Array`, so every entry is rounded to float32
* here; a float64 table would be a different filter in the last bits of every rendered sample.
*/
function designSaturationCurve(driveDb, character, coeffs, base) {
	const drive = dbGain(driveDb);
	const norm = saturateLive(drive, character) || 1;
	for (let index = 0; index < SATURATION_CURVE_POINTS; index++) {
		const x = index / 1023 * 2 - 1;
		coeffs[base + index] = Math.fround(saturateLive(x * drive, character) / norm);
	}
}
/**
* A `WaveShaperNode` curve read the way Chrome reads it.
*
* The whole computation is float32, index included, because the browser's is: the input arrives in
* a float32 bus and `WaveShaperDSPKernel` computes `0.5f * (input + 1) * (length - 1)` in `float`.
* An out-of-range input **clamps to an end entry** rather than extrapolating, which is what keeps a
* saturator bounded when its pre-gain pushes past +/-1.
*
* The interpolation is written `v1 + f * (v2 - v1)` rather than the specification's own
* `(1 - f) * v1 + f * v2`. That is not a stylistic choice: the two differ in the last float32 bit,
* and only the first is what Chrome computes — measured at 0 of 8,192 samples against 1,262 of
* 8,192 for the second form.
*/
function portableCurveLookup(coeffs, base, points, sample) {
	const scaled = roundToFloat32(roundToFloat32(roundToFloat32(sample + 1) * .5) * (points - 1));
	if (scaled < 0) return coeffs[base];
	if (scaled >= points - 1) return coeffs[base + points - 1];
	const index = scaled | 0;
	const fraction = roundToFloat32(scaled - index);
	const low = coeffs[base + index];
	return roundToFloat32(low + roundToFloat32(fraction * roundToFloat32(coeffs[base + index + 1] - low)));
}
/**
* I8.26 — one input frame through the owned 4x oversampler around a curve table.
*
* This is the function that **both sides of the saturator run**: the compiled
* {@link portableSaturationChannel} calls it, and so does `src/worklets/saturator.worklet.ts`, which
* is the node the live `buildSaturator` now puts where a `WaveShaperNode` with `oversample = '4x'`
* used to be. Not two implementations argued equal — one function, two callers, with the tap set
* designed once by {@link designOversamplerTaps}. That is what §17.3's "one DSP source or one
* rigorously equivalent implementation" asks for, taken literally.
*
* Per sample rather than per block, because the live graph's pre-gain (`driveMod`) is applied at the
* base rate one frame at a time and the compiled kernel is written the same way. `tapBase` and
* `curveBase` are explicit because the three coefficient layouts that carry these taps —
* {@link designOversampler}'s, the saturation block's and the worklet's — put them at different
* slots.
*
* Three float32 roundings, each a real buffer in the graph being modelled and none decorative:
*
*  1. the interpolator's output, which is the oversampled bus a shaper reads;
*  2. the shaped value, rounded inside {@link portableCurveLookup} because a `WaveShaperNode`'s
*     curve is a `Float32Array`; and
*  3. the decimator's output, which is the node's own output bus.
*
* The decimated sample is emitted at **phase 0**, which is what makes the pair's delay
* `TAPS - 1` samples at 4x and therefore {@link OVERSAMPLER_LATENCY_FRAMES} base-rate frames
* exactly. Unlike I8.21's {@link processOversampledChannel} this does **not** normalise `-0` to
* `+0`: a `WaveShaperNode` does not, and the normalisation belongs at the device's output, where
* {@link processSaturation} still does it.
*/
function portableOversampledCurveShape(coeffs, tapBase, curveBase, curvePoints, state, stateOffset, sample) {
	const historyBase = stateOffset + 1;
	const ringCursor = stateOffset + 1 + 33;
	const ringBase = ringCursor + 1;
	let historyPos = state[stateOffset];
	let ringPos = state[ringCursor];
	let emitted = 0;
	state[historyBase + historyPos] = portableFinite(sample);
	historyPos = historyPos + 1;
	if (historyPos >= 33) historyPos = 0;
	for (let phase = 0; phase < 4; phase++) {
		let upsampled = 0;
		let read = historyPos - 1;
		for (let k = 0; k < 33; k++) {
			if (read < 0) read = 32;
			const tap = phase + k * 4;
			if (tap < 129) upsampled += coeffs[tapBase + tap] * state[historyBase + read];
			read = read - 1;
		}
		state[ringBase + ringPos] = portableCurveLookup(coeffs, curveBase, curvePoints, roundToFloat32(upsampled));
		ringPos = ringPos + 1;
		if (ringPos >= 129) ringPos = 0;
		if (phase === 0) {
			let decimated = 0;
			let back = ringPos - 1;
			for (let j = 0; j < 129; j++) {
				if (back < 0) back = 128;
				decimated += coeffs[tapBase + 129 + j] * state[ringBase + back];
				back = back - 1;
			}
			emitted = roundToFloat32(decimated);
		}
	}
	state[stateOffset] = historyPos;
	state[ringCursor] = ringPos;
	return emitted;
}
//#endregion
//#region src/worklets/saturator-shaper.worklet.ts
/** Taps first, then the 1,024-point transfer curve. This worklet's own coefficient layout. */
var TAP_BASE = 0;
var CURVE_BASE = TAP_BASE + 258;
var COEFF_SLOTS = CURVE_BASE + SATURATION_CURVE_POINTS;
/** Enough for a stereo bus with room to spare; the effect chain is never wider. */
var MAX_CHANNELS = 8;
var SaturatorShaperProcessor = class extends AudioWorkletProcessor {
	coeffs = new Float64Array(COEFF_SLOTS);
	state = new Float64Array(MAX_CHANNELS * 164);
	dead = false;
	/** One curve application, reached from `processorOptions` and from a runtime port message. */
	applyCurve(drive, character) {
		designSaturationCurve(drive, character, this.coeffs, CURVE_BASE);
	}
	constructor(options) {
		super();
		designOversamplerTaps(this.coeffs, TAP_BASE);
		const authored = options?.processorOptions;
		this.applyCurve(authored?.drive ?? 6, authored?.character ?? 0);
		this.port.onmessage = (e) => {
			const d = e.data;
			if (d?.type === "stop") {
				this.dead = true;
				return;
			}
			if (d?.type === "curve") this.applyCurve(d.drive ?? 6, d.character ?? 0);
		};
	}
	process(inputs, outputs) {
		if (this.dead) return false;
		const input = inputs[0];
		const output = outputs[0];
		const channels = output.length;
		if (!channels) return true;
		const frames = output[0].length;
		for (let channel = 0; channel < channels; channel++) {
			const source = input && channel < input.length ? input[channel] : null;
			const target = output[channel];
			if (channel >= MAX_CHANNELS) {
				target.fill(0);
				continue;
			}
			const stateOffset = channel * 164;
			for (let frame = 0; frame < frames; frame++) target[frame] = portableOversampledCurveShape(this.coeffs, TAP_BASE, CURVE_BASE, SATURATION_CURVE_POINTS, this.state, stateOffset, source ? source[frame] : 0);
		}
		return true;
	}
};
registerProcessor("saturator-shaper-processor", SaturatorShaperProcessor);
//#endregion
