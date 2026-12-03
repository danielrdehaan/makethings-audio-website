function createFullScaleCounter(channelCount) {
	return {
		samples: 0,
		runs: 0,
		inRun: new Uint8Array(Math.max(1, Math.floor(channelCount) || 1))
	};
}
/** Counts one sample of `channel`; returns whether it was full scale. */
function countFullScaleSample(counter, channel, sample) {
	if (sample >= .999969482421875 || sample <= -.999969482421875) {
		counter.samples += 1;
		if (!counter.inRun[channel]) {
			counter.inRun[channel] = 1;
			counter.runs += 1;
		}
		return true;
	}
	counter.inRun[channel] = 0;
	return false;
}
//#endregion
//#region src/worklets/pcm-recorder.worklet.ts
var DEFAULT_CHUNK_FRAMES = 4096;
var PCM_24_MAX = 8388607;
var PCM_24_MIN = -8388608;
var PcmRecorderProcessor = class extends AudioWorkletProcessor {
	channelCount;
	/** Input channel index written to each WAV channel. */
	sourceChannels;
	chunkFrames;
	/** Full-scale samples in the recorded channels, counted before the 24-bit clamp. */
	clips;
	buffer;
	framesBuffered = 0;
	totalFrames = 0;
	chunkStartFrame = 0;
	stopped = false;
	started = false;
	constructor(options) {
		super();
		const processorOptions = options?.processorOptions;
		if (processorOptions?.bitsPerSample !== 24) throw new Error("PCM recorder requires 24-bit output");
		this.channelCount = Math.max(1, Math.min(2, Math.round(processorOptions.channelCount ?? 1)));
		const requested = processorOptions.sourceChannels;
		this.sourceChannels = Array.from({ length: this.channelCount }, (_, channel) => {
			const index = Array.isArray(requested) ? requested[channel] : void 0;
			return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 32 ? index : channel;
		});
		this.chunkFrames = Math.max(128, Math.round(processorOptions.chunkFrames ?? DEFAULT_CHUNK_FRAMES));
		this.buffer = new Uint8Array(this.chunkFrames * this.channelCount * 3);
		this.clips = createFullScaleCounter(this.channelCount);
		this.port.onmessage = (event) => {
			const type = event.data?.type;
			if (type === "stop") {
				this.flush();
				this.stopped = true;
				this.port.postMessage({
					type: "stopped",
					clippedSamples: this.clips.samples,
					clippedRuns: this.clips.runs
				});
			} else if (type === "abort") {
				this.framesBuffered = 0;
				this.stopped = true;
			}
		};
	}
	process(inputs, outputs) {
		const output = outputs[0];
		for (const channel of output ?? []) channel.fill(0);
		if (this.stopped) return false;
		const input = inputs[0];
		const frames = input?.[0]?.length ?? 0;
		if (frames > 0 && !this.started) {
			this.started = true;
			this.port.postMessage({
				type: "started",
				contextFrame: currentFrame
			});
		}
		for (let frame = 0; frame < frames; frame += 1) {
			if (this.framesBuffered === 0) this.chunkStartFrame = this.totalFrames;
			for (let channel = 0; channel < this.channelCount; channel += 1) {
				const raw = (input[this.sourceChannels[channel]] ?? input[0])?.[frame] ?? 0;
				countFullScaleSample(this.clips, channel, raw);
				const sample = Math.max(-1, Math.min(1, raw));
				const value = sample < 0 ? Math.max(PCM_24_MIN, Math.round(sample * 8388608)) : Math.min(PCM_24_MAX, Math.round(sample * PCM_24_MAX));
				const offset = (this.framesBuffered * this.channelCount + channel) * 3;
				this.buffer[offset] = value & 255;
				this.buffer[offset + 1] = value >> 8 & 255;
				this.buffer[offset + 2] = value >> 16 & 255;
			}
			this.framesBuffered += 1;
			this.totalFrames += 1;
			if (this.framesBuffered >= this.chunkFrames) this.flush();
		}
		return true;
	}
	flush() {
		if (!this.framesBuffered) return;
		const byteLength = this.framesBuffered * this.channelCount * 3;
		const chunk = this.buffer.slice(0, byteLength);
		this.port.postMessage({
			type: "chunk",
			data: chunk.buffer,
			startFrame: this.chunkStartFrame,
			frameCount: this.framesBuffered,
			clippedSamples: this.clips.samples,
			clippedRuns: this.clips.runs
		}, [chunk.buffer]);
		this.framesBuffered = 0;
	}
};
registerProcessor("pcm-recorder-processor", PcmRecorderProcessor);
//#endregion
