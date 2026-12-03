/** How many render quanta were skipped given the render-clock advance `now - prevNow`. Returns 0 for
*  a normal one-quantum step (with a 1.5× tolerance for scheduling jitter) and ≥ 1 when the audio
*  thread missed a deadline. Non-finite or backwards clocks report 0. */
function missedRenderQuanta(prevNow, now, sampleRate, quantumFrames = 128) {
	const quantumSec = quantumFrames / Math.max(1, sampleRate);
	const gap = now - prevNow;
	if (!Number.isFinite(gap) || gap <= quantumSec * 1.5) return 0;
	return Math.max(1, Math.round((gap - quantumSec) / quantumSec));
}
//#endregion
//#region src/lib/audioWarpSlice.ts
var clamp$1 = (value, min, max) => Math.max(min, Math.min(max, value));
var equalPowerOut = (fraction) => Math.cos(clamp$1(fraction, 0, 1) * Math.PI / 2);
/** Write result frames `[rangeStart, rangeEnd)` for every slice (with its crossfade windows and the
*  once-crossfade-complete cut) and every loop-fill gap. Fills `output[channel][result - rangeStart]`,
*  so a contiguous result range maps onto a contiguous output block — the offline renderer passes
*  `[0, resultLength)` into a whole-length buffer, the streaming worklet passes one render quantum's
*  result range into its 128-frame output. Pure over the range, so the two stay byte-identical by
*  construction. */
function fillSliceRange(pcm, streamPlan, output, rangeStart, rangeEnd, outputOffset = 0) {
	const end = Math.min(streamPlan.resultLength, rangeEnd);
	if (end <= rangeStart) return;
	for (let sliceIndex = 0; sliceIndex < streamPlan.slices.length; sliceIndex += 1) {
		const slice = streamPlan.slices[sliceIndex];
		const next = streamPlan.slices[sliceIndex + 1];
		const sliceEnd = slice.resultStart + (slice.sourceEnd - slice.sourceStart);
		const from = Math.max(rangeStart, slice.resultStart);
		const to = Math.min(end, sliceEnd);
		for (let result = from; result < to; result += 1) {
			if (next && result >= next.resultStart + slice.fadeOut) continue;
			const local = result - slice.resultStart;
			let gain = 1;
			if (slice.fadeIn && local < slice.fadeIn) gain *= Math.sin((local + 1) / slice.fadeIn * Math.PI / 2);
			if (next && slice.fadeOut && result >= next.resultStart) gain *= equalPowerOut((result - next.resultStart + 1) / slice.fadeOut);
			const source = slice.sourceStart + local;
			for (let channel = 0; channel < output.length; channel += 1) output[channel][outputOffset + result - rangeStart] += (pcm.channels[channel]?.[source] ?? 0) * gain;
		}
	}
	for (const gap of streamPlan.gaps) {
		if (!gap.cycleCount) continue;
		const from = Math.max(rangeStart, gap.gapStart);
		const to = Math.min(end, gap.gapEnd);
		for (let cycleIndex = 0; cycleIndex < gap.cycleCount; cycleIndex += 1) {
			const cycleStart = gap.gapStart + cycleIndex * gap.spacing;
			const cycleEnd = Math.min(gap.gapEnd, cycleStart + gap.cycle);
			const cycleFrom = Math.max(from, cycleStart);
			const cycleTo = Math.min(to, cycleEnd);
			for (let result = cycleFrom; result < cycleTo; result += 1) {
				const local = result - cycleStart;
				let gain = 1;
				if (gap.xf > 0 && cycleIndex > 0 && local < gap.xf) gain *= Math.sin((local + 1) / gap.xf * Math.PI / 2);
				if (gap.xf > 0 && cycleIndex < gap.cycleCount - 1 && local >= gap.spacing) gain *= equalPowerOut((local - gap.spacing + 1) / gap.xf);
				const source = gap.loopMode === "reverse" || gap.loopMode === "ping-pong" && cycleIndex % 2 === 0 ? gap.loopStart + (gap.cycle - 1 - local) : gap.loopStart + local;
				for (let channel = 0; channel < output.length; channel += 1) output[channel][outputOffset + result - rangeStart] += (pcm.channels[channel]?.[source] ?? 0) * gain;
			}
		}
	}
}
//#endregion
//#region src/lib/audioWarpStreamConstants.ts
/** Maximum render block accepted by the Warp worklet without a runtime allocation or reconfiguration. */
var AUDIO_WARP_MAX_QUANTUM_FRAMES = 2048;
//#endregion
//#region src/lib/audioWarpGranular.ts
function seededUnit(seed) {
	let value = (Math.trunc(seed) ^ 2654435769) >>> 0;
	value = Math.imul(value ^ value >>> 16, 2246822507) >>> 0;
	value = Math.imul(value ^ value >>> 13, 3266489909) >>> 0;
	return ((value ^ value >>> 16) >>> 0) / 4294967295;
}
/** The compiled plan's `resultToSource` reconstructed from its segments, so the streaming worklet
*  (which can't hold the plan's closures) places grains exactly as the offline kernel does. Shared
*  with the WSOLA stream plan, which carries the same segment geometry. */
function resultToSourceFromSegments(plan, resultSample) {
	if (!plan.segments.length) return 0;
	const absolute = Math.min(plan.endResult, Math.max(plan.startResult, resultSample + plan.startResult));
	for (const segment of plan.segments) if (absolute < segment.resultEndSample) return segment.sourceStartSample + (absolute - segment.resultStartSample) / segment.stretchFactor;
	const last = plan.segments[plan.segments.length - 1];
	return last.sourceStartSample + (absolute - last.resultStartSample) / last.stretchFactor;
}
/** Source start sample of the grain at `resultStart` for `grainIndex`, including the seeded
*  position variation. */
function grainSourceStart(plan, resultStart, grainIndex) {
	const center = resultToSourceFromSegments(plan, Math.min(plan.resultLength - 1, resultStart + Math.floor(plan.grain / 2)));
	const variation = (seededUnit(plan.seed + grainIndex) * 2 - 1) * plan.positionVariation * plan.grain;
	return Math.round(center - plan.grain / 2 + variation);
}
function grainEnvelope(index, grain) {
	return .5 - .5 * Math.cos(2 * Math.PI * index / Math.max(1, grain - 1));
}
function createGranularStreamState(plan, channelCount, sourceLength) {
	const ringSize = plan.grain + plan.hop + AUDIO_WARP_MAX_QUANTUM_FRAMES;
	return {
		grainIndex: 0,
		cursor: 0,
		ring: Array.from({ length: channelCount }, () => new Float32Array(ringSize)),
		weights: new Float32Array(ringSize),
		ringSize,
		emitFrontier: 0,
		sourceLength
	};
}
/** Skip grains whose whole window lies before `fromResult` (a mid-clip seek), preserving the seeded
*  grain-index sequence so position variation matches the whole-buffer render. */
function primeGranularStream(state, plan, fromResult) {
	while (state.cursor + plan.grain <= fromResult) {
		state.cursor += plan.hop;
		state.grainIndex += 1;
	}
	state.emitFrontier = Math.max(state.emitFrontier, fromResult);
	state.ring.forEach((channel) => channel.fill(0));
	state.weights.fill(0);
}
/** Fill `out[0..frames)` with the finalized (weight-normalized) result frames `[f0, f0+frames)`,
*  processing every grain whose result start is needed to finalize those frames (a frame is final
*  once the last grain starting at or before it has run). Byte-identical to the whole-buffer pass. */
function processGranularQuantum(pcm, plan, state, out, f0, frames, outOffset = 0) {
	if (frames <= 0) return;
	const needUntil = Math.floor((f0 + frames - 1) / plan.hop) * plan.hop;
	while (state.cursor <= needUntil) {
		const resultStart = state.cursor;
		const sourceStart = grainSourceStart(plan, resultStart, state.grainIndex);
		for (let index = 0; index < plan.grain && resultStart + index < plan.resultLength; index += 1) {
			const result = resultStart + index;
			if (result < state.emitFrontier) continue;
			const source = sourceStart + index;
			const envelope = grainEnvelope(index, plan.grain);
			if (source < 0 || source >= state.sourceLength) continue;
			const cell = result % state.ringSize;
			state.weights[cell] += envelope;
			for (let channel = 0; channel < state.ring.length; channel += 1) state.ring[channel][cell] += (pcm.channels[channel][source] ?? 0) * envelope;
		}
		state.cursor += plan.hop;
		state.grainIndex += 1;
	}
	for (let frame = 0; frame < frames; frame += 1) {
		const result = f0 + frame;
		const cell = result % state.ringSize;
		const weight = state.weights[cell];
		for (let channel = 0; channel < out.length; channel += 1) out[channel][outOffset + frame] = weight > 1e-6 ? state.ring[channel][cell] / weight : state.ring[channel][cell];
		if (result >= state.emitFrontier) {
			state.weights[cell] = 0;
			for (let channel = 0; channel < state.ring.length; channel += 1) state.ring[channel][cell] = 0;
		}
	}
	state.emitFrontier = f0 + frames;
}
//#endregion
//#region src/lib/audioWarpWsola.ts
var clamp = (value, min, max) => Math.max(min, Math.min(max, value));
/** Choose one offset for every channel using summed normalized correlation. Ties prefer the smallest
*  offset, making stereo decisions deterministic and phase-coherent. */
function chooseWsolaOffset(pcm, target, window, search, referenceChannels, referenceLength = Number.POSITIVE_INFINITY) {
	const sourceLength = Math.min(...pcm.channels.map((channel) => channel.length));
	const boundedWindow = Math.max(1, Math.min(window, sourceLength));
	const expected = clamp(Math.round(target), 0, Math.max(0, sourceLength - boundedWindow));
	if (!referenceChannels?.length) return {
		offset: expected,
		score: 1
	};
	let best = {
		offset: 0,
		score: Number.NEGATIVE_INFINITY
	};
	const start = Math.max(0, expected - Math.max(0, Math.floor(search)));
	const end = Math.min(Math.max(0, sourceLength - boundedWindow), expected + Math.max(0, Math.floor(search)));
	for (let offset = start; offset <= end; offset += 1) {
		let dot = 0;
		let referenceEnergy = 0;
		let candidateEnergy = 0;
		for (let channel = 0; channel < pcm.channels.length; channel += 1) {
			const data = pcm.channels[channel];
			const reference = referenceChannels[Math.min(channel, referenceChannels.length - 1)];
			for (let index = 0; index < boundedWindow && index < reference.length && index < referenceLength; index += 1) {
				const left = reference[index];
				const right = data[offset + index];
				dot += left * right;
				referenceEnergy += left * left;
				candidateEnergy += right * right;
			}
		}
		const normalized = referenceEnergy > 1e-12 && candidateEnergy > 1e-12 ? dot / Math.sqrt(referenceEnergy * candidateEnergy) : Number.NEGATIVE_INFINITY;
		if (normalized > best.score + 1e-12 || Math.abs(normalized - best.score) <= 1e-12 && offset < best.offset) best = {
			offset,
			score: normalized
		};
	}
	return Number.isFinite(best.score) ? best : {
		offset: expected,
		score: 0
	};
}
var hann$1 = (index, size) => .5 - .5 * Math.cos(2 * Math.PI * index / Math.max(1, size - 1));
function createWsolaStreamState(plan, channelCount, sourceLength) {
	const ringSize = plan.window + plan.hop + AUDIO_WARP_MAX_QUANTUM_FRAMES;
	return {
		cursor: 0,
		ring: Array.from({ length: channelCount }, () => new Float32Array(ringSize)),
		weights: new Float32Array(ringSize),
		ringSize,
		emitFrontier: 0,
		sourceLength,
		reference: Array.from({ length: channelCount }, () => new Float32Array(plan.overlap)),
		resets: new Set(plan.resetResultSamples)
	};
}
/** Fill `out[0..frames)` with the finalized result frames `[f0, f0+frames)`, processing every grain
*  (and its linked-offset correlation against the ring's previous-grain tail) needed to finalize
*  them. Byte-identical to the whole-buffer pass. */
function processWsolaQuantum(pcm, plan, state, out, f0, frames, outOffset = 0) {
	if (frames <= 0) return;
	const needUntil = Math.floor((f0 + frames - 1) / plan.hop) * plan.hop;
	while (state.cursor <= needUntil) {
		const resultStart = state.cursor;
		const target = resultToSourceFromSegments(plan, resultStart);
		const reset = resultStart === 0 || state.resets.has(resultStart);
		let reference;
		if (!reset) {
			for (let channel = 0; channel < state.reference.length; channel += 1) {
				const data = state.ring[channel];
				for (let index = 0; index < plan.overlap; index += 1) state.reference[channel][index] = data[(resultStart + index) % state.ringSize];
			}
			reference = state.reference;
		}
		const choice = chooseWsolaOffset(pcm, target, plan.correlationWindow, plan.search, reference, Math.min(plan.overlap, plan.resultLength - resultStart));
		for (let index = 0; index < plan.window && resultStart + index < plan.resultLength; index += 1) {
			const result = resultStart + index;
			if (result < state.emitFrontier) continue;
			const envelope = hann$1(index, plan.window);
			const source = choice.offset + index;
			if (source < 0 || source >= state.sourceLength) continue;
			const cell = result % state.ringSize;
			state.weights[cell] += envelope;
			for (let channel = 0; channel < state.ring.length; channel += 1) state.ring[channel][cell] += (pcm.channels[channel][source] ?? 0) * envelope;
		}
		state.cursor += plan.hop;
	}
	for (let frame = 0; frame < frames; frame += 1) {
		const result = f0 + frame;
		const cell = result % state.ringSize;
		const weight = state.weights[cell];
		for (let channel = 0; channel < out.length; channel += 1) out[channel][outOffset + frame] = weight > 1e-6 ? state.ring[channel][cell] / weight : state.ring[channel][cell];
		if (result >= state.emitFrontier) {
			state.weights[cell] = 0;
			for (let channel = 0; channel < state.ring.length; channel += 1) state.ring[channel][cell] = 0;
		}
	}
	state.emitFrontier = f0 + frames;
}
//#endregion
//#region src/lib/filterDesign.ts
/** In-place radix-2 Cooley-Tukey FFT over separate real/imaginary arrays (length must be a power of
*  two — SPEC_WINDOW satisfies this). Pure and allocation-free; the caller owns re/im as scratch.
*  Exported for reuse by repeatLagMatcher.ts's envelope cross-correlation (same algorithm, a
*  different domain — no reason to fork it). */
function fftRadix2(re, im) {
	const n = re.length;
	for (let i = 1, j = 0; i < n; i++) {
		let bit = n >> 1;
		for (; j & bit; bit >>= 1) j ^= bit;
		j ^= bit;
		if (i < j) {
			const tr = re[i];
			re[i] = re[j];
			re[j] = tr;
			const ti = im[i];
			im[i] = im[j];
			im[j] = ti;
		}
	}
	for (let len = 2; len <= n; len <<= 1) {
		const ang = -2 * Math.PI / len;
		const wr = Math.cos(ang), wi = Math.sin(ang);
		const half = len / 2;
		for (let i = 0; i < n; i += len) {
			let curWr = 1, curWi = 0;
			for (let k = 0; k < half; k++) {
				const ur = re[i + k], ui = im[i + k];
				const vr = re[i + k + half] * curWr - im[i + k + half] * curWi;
				const vi = re[i + k + half] * curWi + im[i + k + half] * curWr;
				re[i + k] = ur + vr;
				im[i + k] = ui + vi;
				re[i + k + half] = ur - vr;
				im[i + k + half] = ui - vi;
				const nwr = curWr * wr - curWi * wi;
				curWi = curWr * wi + curWi * wr;
				curWr = nwr;
			}
		}
	}
}
//#endregion
//#region src/lib/audioWarpPhaseVocoder.ts
var hann = (index, size) => .5 - .5 * Math.cos(2 * Math.PI * index / Math.max(1, size - 1));
function wrapPhase(value) {
	while (value > Math.PI) value -= Math.PI * 2;
	while (value < -Math.PI) value += Math.PI * 2;
	return value;
}
function fft(real, imag, inverse) {
	if (inverse) for (let index = 0; index < imag.length; index += 1) imag[index] = -imag[index];
	fftRadix2(real, imag);
	if (inverse) for (let index = 0; index < real.length; index += 1) {
		real[index] /= real.length;
		imag[index] = -imag[index] / real.length;
	}
}
/** Assign every spectrum bin (0..half) to the magnitude peak that owns it, so identity phase locking
*  can rotate a whole spectral lobe rigidly by its peak's phase twist instead of letting each bin
*  drift independently (Laroche & Dolson 1999). A bin is a peak when it dominates its ±2 neighbours.
*  Fills the provided `owner` array (pre-allocated in the stream state) so the render path never
*  allocates. */
function assignPeakRegions(mag, half, owner, peaks) {
	let peakCount = 0;
	for (let bin = 0; bin <= half; bin += 1) {
		const value = mag[bin];
		if (value > 0 && value >= (mag[bin - 1] ?? -Infinity) && value >= (mag[bin + 1] ?? -Infinity) && value >= (mag[bin - 2] ?? -Infinity) && value >= (mag[bin + 2] ?? -Infinity)) peaks[peakCount++] = bin;
	}
	if (!peakCount) {
		owner.fill(0);
		return;
	}
	let peakIndex = 0;
	for (let bin = 0; bin <= half; bin += 1) {
		while (peakIndex < peakCount - 1 && Math.abs(peaks[peakIndex + 1] - bin) < Math.abs(peaks[peakIndex] - bin)) peakIndex += 1;
		owner[bin] = peaks[peakIndex];
	}
}
function createPvScratch(window) {
	const half = window >> 1;
	return {
		real: new Float32Array(window),
		imag: new Float32Array(window),
		outReal: new Float32Array(window),
		outImag: new Float32Array(window),
		magnitude: new Float64Array(half + 1),
		analysisPhase: new Float64Array(half + 1),
		owner: new Int32Array(half + 1),
		peaks: new Int32Array(half + 1)
	};
}
function createPhaseVocoderStreamState(plan, channelCount) {
	const ringSize = plan.window + plan.synthesisHop + AUDIO_WARP_MAX_QUANTUM_FRAMES;
	return {
		frameIndex: 0,
		previousCenter: NaN,
		previousAnalysisPhase: Array.from({ length: channelCount }, () => new Float64Array(plan.half + 1)),
		synthesisPhase: Array.from({ length: channelCount }, () => new Float64Array(plan.half + 1)),
		scratch: createPvScratch(plan.window),
		ring: Array.from({ length: channelCount }, () => new Float32Array(ringSize)),
		weights: new Float32Array(ringSize),
		ringSize,
		emitFrontier: 0,
		resetFrames: new Set(plan.resetFrames)
	};
}
/** Run one synthesis frame: FFT the analysis window, propagate/lock synthesis phase (re-locking on a
*  reset frame), rebuild a Hermitian spectrum, inverse-FFT, and overlap-add into `target[result %
*  ringSize]` with the accumulated `weights`. Shared verbatim by the whole-buffer render (ringSize =
*  Infinity → cell = result) and the streaming worklet (ringSize = the ring). */
function processPvFrame(pcm, plan, target, weights, ringSize, state, reset) {
	const frameIndex = state.frameIndex;
	const resultStart = frameIndex * plan.synthesisHop;
	const sourceCenter = resultToSourceFromSegments(plan, Math.min(plan.resultLength - 1, resultStart + Math.floor(plan.window / 2)));
	const analysisHop = frameIndex === 0 || !Number.isFinite(state.previousCenter) ? plan.synthesisHop : Math.max(1e-6, sourceCenter - state.previousCenter);
	const scratch = state.scratch;
	for (let channel = 0; channel < pcm.channels.length; channel += 1) {
		const sourceStart = Math.round(sourceCenter - plan.window / 2);
		scratch.real.fill(0);
		scratch.imag.fill(0);
		for (let index = 0; index < plan.window; index += 1) scratch.real[index] = (pcm.channels[channel][sourceStart + index] ?? 0) * hann(index, plan.window);
		fft(scratch.real, scratch.imag, false);
		for (let bin = 0; bin <= plan.half; bin += 1) {
			scratch.magnitude[bin] = Math.hypot(scratch.real[bin], scratch.imag[bin]);
			scratch.analysisPhase[bin] = Math.atan2(scratch.imag[bin], scratch.real[bin]);
		}
		const synth = state.synthesisPhase[channel];
		const previous = state.previousAnalysisPhase[channel];
		if (reset) for (let bin = 0; bin <= plan.half; bin += 1) synth[bin] = scratch.analysisPhase[bin];
		else {
			assignPeakRegions(scratch.magnitude, plan.half, scratch.owner, scratch.peaks);
			for (let bin = 0; bin <= plan.half; bin += 1) {
				if (scratch.owner[bin] !== bin || scratch.magnitude[bin] <= 0) continue;
				const expected = 2 * Math.PI * bin * analysisHop / plan.window;
				const deviation = wrapPhase(scratch.analysisPhase[bin] - previous[bin] - expected);
				const trueFrequency = 2 * Math.PI * bin / plan.window + deviation / analysisHop;
				synth[bin] += plan.synthesisHop * trueFrequency;
			}
			for (let bin = 0; bin <= plan.half; bin += 1) {
				const peak = scratch.owner[bin];
				if (peak !== bin) synth[bin] = synth[peak] + (scratch.analysisPhase[bin] - scratch.analysisPhase[peak]);
			}
		}
		synth[0] = scratch.analysisPhase[0];
		synth[plan.half] = scratch.analysisPhase[plan.half];
		for (let bin = 0; bin <= plan.half; bin += 1) previous[bin] = scratch.analysisPhase[bin];
		scratch.outReal.fill(0);
		scratch.outImag.fill(0);
		for (let bin = 0; bin <= plan.half; bin += 1) {
			const value = scratch.magnitude[bin];
			const phase = synth[bin];
			const re = value * Math.cos(phase);
			const im = bin === 0 || bin === plan.half ? 0 : value * Math.sin(phase);
			scratch.outReal[bin] = re;
			scratch.outImag[bin] = im;
			if (bin > 0 && bin < plan.half) {
				scratch.outReal[plan.window - bin] = re;
				scratch.outImag[plan.window - bin] = -im;
			}
		}
		fft(scratch.outReal, scratch.outImag, true);
		for (let index = 0; index < plan.window; index += 1) {
			const result = resultStart + index;
			if (result >= plan.resultLength) break;
			const envelope = hann(index, plan.window);
			const cell = result % ringSize;
			target[channel][cell] += scratch.outReal[index] * envelope;
			if (channel === 0) weights[cell] += envelope * envelope;
		}
	}
	state.previousCenter = sourceCenter;
	state.frameIndex += 1;
}
/** Fill `out[0..frames)` with the finalized result frames `[f0, f0+frames)`, processing every
*  synthesis frame needed to finalize them (a frame is final once the last STFT window covering it has
*  been overlap-added). Byte-identical to the whole-buffer pass. PV streams only from the clip start,
*  so frames always process in order ahead of the emit frontier. */
function processPhaseVocoderQuantum(pcm, plan, state, out, f0, frames, outOffset = 0) {
	if (frames <= 0) return;
	const needUntil = Math.floor((f0 + frames - 1) / plan.synthesisHop) * plan.synthesisHop;
	while (state.frameIndex < plan.numFrames && state.frameIndex * plan.synthesisHop <= needUntil) {
		const frame = state.frameIndex;
		processPvFrame(pcm, plan, state.ring, state.weights, state.ringSize, state, frame === 0 || state.resetFrames.has(frame));
	}
	for (let frame = 0; frame < frames; frame += 1) {
		const result = f0 + frame;
		const cell = result % state.ringSize;
		const weight = state.weights[cell];
		for (let channel = 0; channel < out.length; channel += 1) out[channel][outOffset + frame] = weight > 1e-6 ? state.ring[channel][cell] / weight : state.ring[channel][cell];
		if (result >= state.emitFrontier) {
			state.weights[cell] = 0;
			for (let channel = 0; channel < state.ring.length; channel += 1) state.ring[channel][cell] = 0;
		}
	}
	state.emitFrontier = f0 + frames;
}
//#endregion
//#region src/lib/audioWarpAdaptiveStream.ts
function createAdaptiveStreamState(plan, channelCount, sourceLength) {
	if (channelCount == null || sourceLength == null) return { states: plan.segments.map(() => null) };
	return { states: plan.segments.map((segment) => {
		if (segment.kernel === "granular") return createGranularStreamState(segment.plan, channelCount, sourceLength);
		if (segment.kernel === "wsola") return createWsolaStreamState(segment.plan, channelCount, sourceLength);
		if (segment.kernel === "phase-vocoder") return createPhaseVocoderStreamState(segment.plan, channelCount);
		return null;
	}) };
}
/** Fill `out[0..frames)` with the finalized result frames `[f0, f0+frames)`, dispatching each
*  intersected segment's portion to that segment's kernel state machine in LOCAL coordinates. */
function processAdaptiveQuantum(pcm, plan, state, out, f0, frames, outOffset = 0) {
	const end = Math.min(plan.resultLength, f0 + frames);
	if (end <= f0) return;
	const channelCount = pcm.channels.length;
	for (let index = 0; index < plan.segments.length; index += 1) {
		const segment = plan.segments[index];
		if (segment.resultEnd <= f0) continue;
		if (segment.resultStart >= end) break;
		const localStart = Math.max(0, f0 - segment.resultStart);
		const localEnd = Math.min(segment.resultEnd - segment.resultStart, end - segment.resultStart);
		if (localEnd <= localStart) continue;
		const localFrames = localEnd - localStart;
		const localOutputOffset = outOffset + segment.resultStart + localStart - f0;
		if (segment.kernel === "slice-crossfade") {
			fillSliceRange(pcm, segment.plan, out, localStart, localEnd, localOutputOffset);
			continue;
		}
		if (segment.kernel === "granular") {
			const granularPlan = segment.plan;
			const kernelState = state.states[index] ?? createGranularStreamState(granularPlan, channelCount, pcm.channels[0]?.length ?? 0);
			state.states[index] = kernelState;
			processGranularQuantum(pcm, granularPlan, kernelState, out, localStart, localFrames, localOutputOffset);
			continue;
		}
		if (segment.kernel === "wsola") {
			const wsolaPlan = segment.plan;
			const kernelState = state.states[index] ?? createWsolaStreamState(wsolaPlan, channelCount, pcm.channels[0]?.length ?? 0);
			state.states[index] = kernelState;
			processWsolaQuantum(pcm, wsolaPlan, kernelState, out, localStart, localFrames, localOutputOffset);
			continue;
		}
		const pvPlan = segment.plan;
		const kernelState = state.states[index] ?? createPhaseVocoderStreamState(pvPlan, channelCount);
		state.states[index] = kernelState;
		processPhaseVocoderQuantum(pcm, pvPlan, kernelState, out, localStart, localFrames, localOutputOffset);
	}
}
//#endregion
//#region src/worklets/audio-warp.worklet.ts
var buffers = /* @__PURE__ */ new Map();
var MAX_CACHE_BYTES = 33554432;
var useClock = 0;
function cacheBytes() {
	let total = 0;
	for (const entry of buffers.values()) total += entry.bytes;
	return total;
}
function trimCache(protectedId) {
	const evicted = [];
	while (cacheBytes() > MAX_CACHE_BYTES) {
		let victim = null;
		let oldest = Number.POSITIVE_INFINITY;
		for (const [id, entry] of buffers) if (id !== protectedId && entry.used < oldest) {
			oldest = entry.used;
			victim = id;
		}
		if (!victim) break;
		buffers.delete(victim);
		evicted.push(victim);
	}
	return evicted;
}
function hermite(data, position) {
	const base = Math.floor(position);
	const at = (index) => data[Math.max(0, Math.min(data.length - 1, index))] ?? 0;
	const fraction = position - base;
	const y0 = at(base - 1), y1 = at(base), y2 = at(base + 1), y3 = at(base + 2);
	const c0 = y1;
	const c1 = .5 * (y2 - y0);
	const c2 = y0 - 2.5 * y1 + 2 * y2 - .5 * y3;
	return (((.5 * (y3 - y0) + 1.5 * (y1 - y2)) * fraction + c2) * fraction + c1) * fraction + c0;
}
var AudioWarpProcessor = class extends AudioWorkletProcessor {
	dead = false;
	active = false;
	id = "";
	entry = null;
	mode = "varispeed";
	segments = [];
	streamPlan = null;
	granularPlan = null;
	granularState = null;
	wsolaPlan = null;
	wsolaState = null;
	pvPlan = null;
	pvState = null;
	adaptivePlan = null;
	adaptiveState = null;
	startWhen = 0;
	resultOffset = 0;
	resultEnd = 0;
	transportSpeed = 1;
	ended = false;
	lastProcessTime = NaN;
	lastUnderrunPostedAt = NaN;
	underruns = 0;
	constructor() {
		super();
		this.port.onmessage = (event) => {
			const message = event.data;
			if (!message || typeof message.type !== "string") return;
			if (message.type === "buffer" && typeof message.id === "string" && Array.isArray(message.channels)) {
				const channels = message.channels.filter((value) => value instanceof Float32Array);
				const rate = typeof message.sampleRate === "number" ? message.sampleRate : sampleRate;
				const bytes = channels.reduce((total, channel) => total + channel.byteLength, 0);
				buffers.set(message.id, {
					sampleRate: rate,
					channels,
					bytes,
					used: ++useClock
				});
				const evicted = trimCache(message.id);
				this.port.postMessage({
					type: "cache",
					bytes: cacheBytes(),
					entries: buffers.size,
					evicted
				});
				return;
			}
			if (message.type === "evict" && typeof message.id === "string") {
				buffers.delete(message.id);
				return;
			}
			if (message.type === "dispose") {
				this.active = false;
				this.dead = true;
				return;
			}
			if (message.type === "stop") {
				this.active = false;
				return;
			}
			if (message.type !== "start" || typeof message.bufferId !== "string") return;
			const entry = buffers.get(message.bufferId);
			if (!entry?.channels.length) {
				this.port.postMessage({
					type: "error",
					message: "Warp PCM was not available in the worklet cache."
				});
				return;
			}
			this.id = message.bufferId;
			this.entry = entry;
			entry.used = ++useClock;
			this.startWhen = typeof message.when === "number" ? message.when : currentTime;
			this.resultOffset = Math.max(0, Number(message.resultOffsetSample) || 0);
			this.resultEnd = Math.max(this.resultOffset, Number(message.resultEndSample) || this.resultOffset);
			this.transportSpeed = Math.max(.01, Number(message.transportSpeed) || 1);
			if (message.mode === "slice" && message.streamPlan) {
				this.mode = "slice";
				this.streamPlan = message.streamPlan;
				this.segments = [];
				this.granularPlan = null;
				this.granularState = null;
				this.wsolaPlan = null;
				this.wsolaState = null;
				this.pvPlan = null;
				this.pvState = null;
				this.adaptivePlan = null;
				this.adaptiveState = null;
			} else if (message.mode === "granular" && message.granularPlan) {
				this.mode = "granular";
				this.granularPlan = message.granularPlan;
				this.granularState = createGranularStreamState(this.granularPlan, this.entry.channels.length, this.entry.channels[0]?.length ?? 0);
				primeGranularStream(this.granularState, this.granularPlan, this.resultOffset);
				this.segments = [];
				this.streamPlan = null;
				this.wsolaPlan = null;
				this.wsolaState = null;
				this.pvPlan = null;
				this.pvState = null;
				this.adaptivePlan = null;
				this.adaptiveState = null;
			} else if (message.mode === "wsola" && message.wsolaPlan) {
				this.mode = "wsola";
				this.wsolaPlan = message.wsolaPlan;
				this.wsolaState = createWsolaStreamState(this.wsolaPlan, this.entry.channels.length, this.entry.channels[0]?.length ?? 0);
				this.segments = [];
				this.streamPlan = null;
				this.granularPlan = null;
				this.granularState = null;
				this.pvPlan = null;
				this.pvState = null;
				this.adaptivePlan = null;
				this.adaptiveState = null;
			} else if (message.mode === "pv" && message.pvPlan) {
				this.mode = "pv";
				this.pvPlan = message.pvPlan;
				this.pvState = createPhaseVocoderStreamState(this.pvPlan, this.entry.channels.length);
				this.segments = [];
				this.streamPlan = null;
				this.granularPlan = null;
				this.granularState = null;
				this.wsolaPlan = null;
				this.wsolaState = null;
				this.adaptivePlan = null;
				this.adaptiveState = null;
			} else if (message.mode === "adaptive" && message.adaptivePlan) {
				this.mode = "adaptive";
				this.adaptivePlan = message.adaptivePlan;
				this.adaptiveState = createAdaptiveStreamState(this.adaptivePlan, this.entry.channels.length, this.entry.channels[0]?.length ?? 0);
				this.segments = [];
				this.streamPlan = null;
				this.granularPlan = null;
				this.granularState = null;
				this.wsolaPlan = null;
				this.wsolaState = null;
				this.pvPlan = null;
				this.pvState = null;
			} else {
				this.mode = "varispeed";
				this.streamPlan = null;
				this.granularPlan = null;
				this.granularState = null;
				this.wsolaPlan = null;
				this.wsolaState = null;
				this.pvPlan = null;
				this.pvState = null;
				this.adaptivePlan = null;
				this.adaptiveState = null;
				if (!Array.isArray(message.segments)) {
					this.port.postMessage({
						type: "error",
						message: "Warp start message lacks segments."
					});
					return;
				}
				this.segments = message.segments;
			}
			this.active = true;
			this.ended = false;
			this.lastProcessTime = NaN;
			this.lastUnderrunPostedAt = NaN;
			this.underruns = 0;
		};
	}
	process(_inputs, outputs) {
		if (this.dead) return false;
		const output = outputs[0];
		const frames = output[0]?.length ?? 0;
		for (let channel = 0; channel < output.length; channel += 1) output[channel].fill(0);
		if (!this.active || !this.entry || !frames) return true;
		if (frames > 2048) {
			this.active = false;
			this.port.postMessage({
				type: "error",
				message: `Warp quantum of ${frames} frames exceeds the supported ${AUDIO_WARP_MAX_QUANTUM_FRAMES}-frame limit.`
			});
			return true;
		}
		if (Number.isFinite(this.lastProcessTime)) {
			const missed = missedRenderQuanta(this.lastProcessTime, currentTime, sampleRate);
			if (missed > 0) {
				this.underruns += missed;
				if (Number.isNaN(this.lastUnderrunPostedAt) || currentTime - this.lastUnderrunPostedAt >= 1) {
					this.lastUnderrunPostedAt = currentTime;
					this.port.postMessage({
						type: "underrun",
						count: this.underruns
					});
				}
			}
		}
		this.lastProcessTime = currentTime;
		if (this.mode === "slice" && this.streamPlan) {
			const start = Math.max(0, Math.ceil((this.startWhen - currentTime) * sampleRate));
			const quantumStart = this.resultOffset + Math.max(0, Math.round((currentTime + start / sampleRate - this.startWhen) * sampleRate));
			const framesToRender = Math.min(frames - start, Math.max(0, this.resultEnd - quantumStart));
			if (framesToRender > 0) fillSliceRange({ channels: this.entry.channels }, this.streamPlan, output, quantumStart, quantumStart + framesToRender, start);
			if (quantumStart + framesToRender >= this.resultEnd) this.active = false;
			if (!this.active && !this.ended) {
				this.ended = true;
				this.port.postMessage({
					type: "ended",
					bufferId: this.id
				});
			}
			return true;
		}
		if (this.mode === "granular" && this.granularPlan && this.granularState) {
			const start = Math.max(0, Math.ceil((this.startWhen - currentTime) * sampleRate));
			const quantumStart = this.resultOffset + Math.max(0, Math.round((currentTime + start / sampleRate - this.startWhen) * sampleRate));
			const framesToRender = Math.min(frames - start, Math.max(0, this.resultEnd - quantumStart));
			if (framesToRender > 0) processGranularQuantum({ channels: this.entry.channels }, this.granularPlan, this.granularState, output, quantumStart, framesToRender, start);
			if (quantumStart + framesToRender >= this.resultEnd) this.active = false;
			if (!this.active && !this.ended) {
				this.ended = true;
				this.port.postMessage({
					type: "ended",
					bufferId: this.id
				});
			}
			return true;
		}
		if (this.mode === "wsola" && this.wsolaPlan && this.wsolaState) {
			const start = Math.max(0, Math.ceil((this.startWhen - currentTime) * sampleRate));
			const quantumStart = this.resultOffset + Math.max(0, Math.round((currentTime + start / sampleRate - this.startWhen) * sampleRate));
			const framesToRender = Math.min(frames - start, Math.max(0, this.resultEnd - quantumStart));
			if (framesToRender > 0) processWsolaQuantum({ channels: this.entry.channels }, this.wsolaPlan, this.wsolaState, output, quantumStart, framesToRender, start);
			if (quantumStart + framesToRender >= this.resultEnd) this.active = false;
			if (!this.active && !this.ended) {
				this.ended = true;
				this.port.postMessage({
					type: "ended",
					bufferId: this.id
				});
			}
			return true;
		}
		if (this.mode === "pv" && this.pvPlan && this.pvState) {
			const start = Math.max(0, Math.ceil((this.startWhen - currentTime) * sampleRate));
			const quantumStart = this.resultOffset + Math.max(0, Math.round((currentTime + start / sampleRate - this.startWhen) * sampleRate));
			const framesToRender = Math.min(frames - start, Math.max(0, this.resultEnd - quantumStart));
			if (framesToRender > 0) processPhaseVocoderQuantum({ channels: this.entry.channels }, this.pvPlan, this.pvState, output, quantumStart, framesToRender, start);
			if (quantumStart + framesToRender >= this.resultEnd) this.active = false;
			if (!this.active && !this.ended) {
				this.ended = true;
				this.port.postMessage({
					type: "ended",
					bufferId: this.id
				});
			}
			return true;
		}
		if (this.mode === "adaptive" && this.adaptivePlan && this.adaptiveState) {
			const start = Math.max(0, Math.ceil((this.startWhen - currentTime) * sampleRate));
			const quantumStart = this.resultOffset + Math.max(0, Math.round((currentTime + start / sampleRate - this.startWhen) * sampleRate));
			const framesToRender = Math.min(frames - start, Math.max(0, this.resultEnd - quantumStart));
			if (framesToRender > 0) processAdaptiveQuantum({ channels: this.entry.channels }, this.adaptivePlan, this.adaptiveState, output, quantumStart, framesToRender, start);
			if (quantumStart + framesToRender >= this.resultEnd) this.active = false;
			if (!this.active && !this.ended) {
				this.ended = true;
				this.port.postMessage({
					type: "ended",
					bufferId: this.id
				});
			}
			return true;
		}
		const start = Math.max(0, Math.ceil((this.startWhen - currentTime) * sampleRate));
		for (let frame = start; frame < frames; frame += 1) {
			const result = this.resultOffset + (currentTime + frame / sampleRate - this.startWhen) * sampleRate * this.transportSpeed;
			if (result >= this.resultEnd) {
				this.active = false;
				break;
			}
			let segment = this.segments[this.segments.length - 1];
			for (let index = 0; index < this.segments.length; index += 1) {
				const candidate = this.segments[index];
				if (result < candidate.resultEndSample) {
					segment = candidate;
					break;
				}
			}
			if (!segment) continue;
			const bufferPosition = (segment.sourceStartSample + (result - segment.resultStartSample) * (segment.sourceEndSample - segment.sourceStartSample) / Math.max(1, segment.resultEndSample - segment.resultStartSample)) * this.entry.sampleRate / sampleRate;
			for (let channel = 0; channel < output.length; channel += 1) {
				const data = this.entry.channels[Math.min(channel, this.entry.channels.length - 1)];
				output[channel][frame] = data ? hermite(data, bufferPosition) : 0;
			}
		}
		if (!this.active && !this.ended) {
			this.ended = true;
			this.port.postMessage({
				type: "ended",
				bufferId: this.id
			});
		}
		return true;
	}
};
registerProcessor("audio-warp", AudioWarpProcessor);
//#endregion
