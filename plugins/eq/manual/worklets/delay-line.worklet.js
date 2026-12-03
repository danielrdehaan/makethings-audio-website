//#region src/lib/studioEngine/portable/delayLine.ts
/**
* One line's output `delayFrames` back from the write cursor, linearly interpolated.
*
* `delayFrames` may be fractional — this is I8.16's mechanism A1, the half-sample of timing error a
* plain ring pays and the live device does not. `b` is one frame FURTHER back, i.e. the longer
* delay. The caller guarantees `ring.length > Math.floor(delayFrames) + 1`, so the two reads cannot
* alias the slot about to be written.
*/
function readDelayLine(ring, position, delayFrames) {
	const length = ring.length;
	const whole = Math.floor(delayFrames);
	const a = ring[(position - whole + length) % length];
	const fraction = delayFrames - whole;
	if (fraction === 0) return a;
	return a + fraction * (ring[(position - whole - 1 + length) % length] - a);
}
//#endregion
//#region src/worklets/delay-line.worklet.ts
/** Stereo: line 0 and line 1, whatever the routing matrix outside decides they mean. */
var LINES = 2;
/** Ring headroom over the longest reachable delay: one slot for the interpolator's second tap. */
var RING_HEADROOM = 2;
var clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
var DelayLineProcessor = class extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [
			{
				name: "time",
				defaultValue: 0,
				minValue: 0,
				maxValue: 4194304,
				automationRate: "a-rate"
			},
			{
				name: "timeR",
				defaultValue: 0,
				minValue: 0,
				maxValue: 4194304,
				automationRate: "a-rate"
			},
			{
				name: "loopExtraFrames",
				defaultValue: 0,
				minValue: 0,
				maxValue: 8192,
				automationRate: "k-rate"
			}
		];
	}
	rings;
	position = 0;
	/** Absolute frame this node has written up to; -1 until the first `process()` call. */
	writtenThrough = -1;
	dead = false;
	constructor(options) {
		super();
		const maxSeconds = clamp(options?.processorOptions?.maxDelaySeconds ?? 6.2, .02, 60);
		const slots = Math.ceil(maxSeconds * sampleRate) + RING_HEADROOM;
		const rings = [];
		for (let line = 0; line < LINES; line++) rings.push(new Float32Array(slots));
		this.rings = rings;
		this.port.onmessage = (event) => {
			if (event.data?.type === "stop") this.dead = true;
		};
	}
	process(inputs, outputs, parameters) {
		if (this.dead) return false;
		const input = inputs[0];
		const taps = outputs[0];
		const send = outputs[1];
		if (!taps || !taps.length) return true;
		const frames = taps[0].length;
		const slots = this.rings[0].length;
		const longest = slots - RING_HEADROOM;
		const time = parameters.time;
		const timeR = parameters.timeR;
		const compensation = frames + parameters.loopExtraFrames[0];
		let position = this.position;
		if (this.writtenThrough >= 0 && currentFrame > this.writtenThrough) {
			const gap = currentFrame - this.writtenThrough;
			if (gap >= slots) {
				for (let line = 0; line < LINES; line++) this.rings[line].fill(0);
				position = 0;
			} else for (let skipped = 0; skipped < gap; skipped++) {
				for (let line = 0; line < LINES; line++) this.rings[line][position] = 0;
				position++;
				if (position === slots) position = 0;
			}
		}
		this.writtenThrough = currentFrame + frames;
		for (let frame = 0; frame < frames; frame++) {
			for (let line = 0; line < LINES; line++) {
				const source = input && line < input.length ? input[line] : null;
				this.rings[line][position] = Math.fround(source ? source[frame] : 0) || 0;
			}
			for (let line = 0; line < LINES; line++) {
				const authored = line === 0 ? time : timeR;
				const delayFrames = clamp(authored.length === 1 ? authored[0] : authored[frame], 1, longest);
				const ring = this.rings[line];
				if (taps[line]) taps[line][frame] = readDelayLine(ring, position, delayFrames);
				if (send && send[line]) send[line][frame] = readDelayLine(ring, position, Math.max(0, delayFrames - compensation));
			}
			position++;
			if (position === slots) position = 0;
		}
		this.position = position;
		return true;
	}
};
registerProcessor("delay-line-processor", DelayLineProcessor);
//#endregion
