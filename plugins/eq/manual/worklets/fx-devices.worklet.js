//#region src/worklets/lib/dsp.ts
var dbToGain = (db) => Math.pow(10, db / 20);
/** One-pole smoothing coefficient for a time constant (seconds) at a sample rate. */
var onePoleCoeff = (seconds, sampleRate) => seconds <= 0 ? 0 : Math.exp(-1 / (Math.max(1e-5, seconds) * sampleRate));
/** A one-pole glide applied per sample: k-rate AudioParams change once per 128-frame block, and a
*  delay time or gain that steps there clicks. Starts at the first target (no ramp in from zero). */
var Smoother = class {
	v = NaN;
	k;
	constructor(seconds, sampleRate) {
		this.k = 1 - onePoleCoeff(seconds, sampleRate);
	}
	next(target) {
		if (Number.isNaN(this.v)) this.v = target;
		else this.v += (target - this.v) * this.k;
		return this.v;
	}
	/** Jump straight to `v` (a mode change, a reset). */
	set(v) {
		this.v = v;
	}
};
//#endregion
//#region src/worklets/lib/crusher.ts
/** Quantise `x` (clamped to ±1) to `bits`: mid-tread, so silence stays silent at any depth. */
function quantize(x, bits) {
	const q = Math.pow(2, Math.max(1, Math.min(24, bits)) - 1);
	return Math.round((x > 1 ? 1 : x < -1 ? -1 : x) * q) / q;
}
var CrusherKernel = class {
	phase = [1, 1];
	held = [0, 0];
	sampleRate;
	sDrive;
	sMix;
	sOut;
	constructor(sampleRate) {
		this.sampleRate = sampleRate;
		const two = () => [new Smoother(.01, sampleRate), new Smoother(.01, sampleRate)];
		this.sDrive = two();
		this.sMix = two();
		this.sOut = two();
	}
	reset() {
		this.phase = [1, 1];
		this.held = [0, 0];
	}
	/** Process one channel's block. Each channel keeps its own hold phase (they advance identically). */
	process(ch, input, output, n, p) {
		const step = Math.min(1, Math.max(0, p.rate) / this.sampleRate);
		const tg = dbToGain(p.drive), tOut = dbToGain(p.output);
		const tMix = Math.max(0, Math.min(1, p.mix));
		const sD = this.sDrive[ch], sM = this.sMix[ch], sO = this.sOut[ch];
		let phase = this.phase[ch], held = this.held[ch];
		for (let i = 0; i < n; i++) {
			const x = input[i];
			const g = sD.next(tg), wet = sM.next(tMix), out = sO.next(tOut);
			if (step >= 1) held = x;
			else {
				if (phase >= 1) {
					phase -= 1;
					held = x;
				}
				phase += step;
			}
			output[i] = ((1 - wet) * x + wet * quantize(held * g, p.bits)) * out;
		}
		this.phase[ch] = phase;
		this.held[ch] = held;
	}
};
//#endregion
//#region src/worklets/lib/lfo.ts
/** A repeatable value in −1…1 for cycle `n`: the random shapes are the same on every play (and in a
*  bounce), not new noise each time. */
function cycleRandom(n) {
	let x = Math.imul((n | 0) ^ 2654435769, 2246822507);
	x ^= x >>> 13;
	x = Math.imul(x, 3266489909);
	x ^= x >>> 16;
	return (x >>> 0) / 4294967295 * 2 - 1;
}
/** `shape` at `phase` (0…1) of cycle `cycle`, in −1…1. Jumps (the square's switches, the saws' resets,
*  a new random step) are ramped over `edge` (a fraction of a cycle), so nothing steps between two
*  samples. */
function lfoValue(shape, phase, edge = 0, cycle = 0) {
	const p = phase - Math.floor(phase);
	const e = Math.min(.25, Math.max(0, edge));
	switch (shape) {
		case 1: return p < .5 ? 4 * p - 1 : 3 - 4 * p;
		case 2: {
			if (e <= 0) return p < .5 ? 1 : -1;
			const ramp = (d) => Math.sin(Math.PI / 2 * Math.max(-1, Math.min(1, d / e)));
			if (p < .25) return ramp(p);
			if (p < .75) return -ramp(p - .5);
			return ramp(p - 1);
		}
		case 3: return e > 0 && p > 1 - e ? 1 - 2 * (p - (1 - e)) / e : -1 + 2 * p / Math.max(1e-9, 1 - (e > 0 ? e : 0));
		case 4: return e > 0 && p > 1 - e ? -1 + 2 * (p - (1 - e)) / e : 1 - 2 * p / Math.max(1e-9, 1 - (e > 0 ? e : 0));
		case 5: {
			const v = cycleRandom(cycle);
			if (e > 0 && p < e) {
				const prev = cycleRandom(cycle - 1);
				return prev + (v - prev) * (p / e);
			}
			return v;
		}
		case 6: {
			const a = cycleRandom(cycle);
			return a + (cycleRandom(cycle + 1) - a) * (.5 - .5 * Math.cos(Math.PI * p));
		}
		default: return Math.sin(2 * Math.PI * p);
	}
}
/** The song position (beats) at context time `t`. */
function anchoredBeat(a, t) {
	return a.beat + (t - a.time) * (a.bpm / 60);
}
/** Which cycle a synced LFO is in at context time `t` (counted from beat 0). */
function anchoredCycle(a, t, beatsPerCycle) {
	return Math.floor((a.beat + (t - a.time) * (a.bpm / 60)) / Math.max(1e-6, beatsPerCycle));
}
/** A synced LFO's phase at context time `t`: beats since the anchor ÷ beats per cycle. */
function anchoredPhase(a, t, beatsPerCycle) {
	const ph = (a.beat + (t - a.time) * (a.bpm / 60)) / Math.max(1e-6, beatsPerCycle);
	return ph - Math.floor(ph);
}
/** A phase accumulator. `advance` moves it by one sample at `hz`; `lock` jumps it to an anchored
*  phase (called once per block when synced and playing, so it can't drift from the beat). */
var Phasor = class {
	phase = 0;
	/** Completed cycles (the random shapes pick their value by it). */
	cycle = 0;
	/** The cycle the last `advance` returned a phase of. */
	lastCycle = 0;
	advance(hz, sampleRate) {
		const p = this.phase;
		this.lastCycle = this.cycle;
		this.phase += hz / sampleRate;
		if (this.phase >= 1) {
			const w = Math.floor(this.phase);
			this.phase -= w;
			this.cycle += w;
		}
		return p;
	}
	lock(phase, cycle) {
		const w = Math.floor(phase);
		this.phase = phase - w;
		if (cycle != null) this.cycle = cycle;
		else if (w) this.cycle += w;
	}
};
//#endregion
//#region src/worklets/lib/modulation.ts
/** Tone at or above this is off (the copy passes unfiltered). */
var TONE_OPEN_HZ = 2e4;
/** The one-pole low-pass coefficient for a corner at `hz` (1 = no filtering). */
var toneCoeff = (hz, sampleRate) => hz >= 2e4 ? 1 : 1 - Math.exp(-2 * Math.PI * Math.max(20, hz) / sampleRate);
var MIN_DELAY_MS = .1;
var MAX_STAGES = 12;
var MAX_DELAY_SECONDS = .1;
/** The delay (ms) a chorus or flanger reads at LFO value `v` (−1…1). */
function modDelayMs(mode, delay, depth, v) {
	const d = Math.max(MIN_DELAY_MS, delay);
	const ms = mode === 1 ? d + depth * (d - MIN_DELAY_MS) * v : d + depth * 5 * v;
	return Math.max(MIN_DELAY_MS, ms);
}
/** The phaser's all-pass corner (Hz) at LFO value `v`, kept inside the audible band. */
function phaserCorner(freq, depth, v, sampleRate) {
	return Math.max(20, Math.min(.45 * sampleRate, freq * Math.pow(2, 2 * depth * v)));
}
/** 4-point Hermite read of `buf` (a ring of power-of-two length) `delay` samples behind `write`. */
function readHermite(buf, mask, write, delay) {
	const pos = write - delay;
	const i = Math.floor(pos), f = pos - i;
	const xm1 = buf[i - 1 & mask], x0 = buf[i & mask], x1 = buf[i + 1 & mask], x2 = buf[i + 2 & mask];
	const c1 = .5 * (x1 - xm1);
	const c2 = xm1 - 2.5 * x0 + 2 * x1 - .5 * x2;
	return (((.5 * (x2 - xm1) + 1.5 * (x0 - x1)) * f + c2) * f + c1) * f + x0;
}
var ModChannel = class {
	buf;
	write = 0;
	last = 0;
	lp = 0;
	apA = 0;
	apX = new Float32Array(MAX_STAGES);
	apY = new Float32Array(MAX_STAGES);
	constructor(size) {
		this.buf = new Float32Array(size);
	}
};
/** The phaser's corner moves slowly, so its coefficient (a tan) is recomputed every few samples. */
var PHASER_COEFF_EVERY = 8;
var ModulationKernel = class {
	lfo = new Phasor();
	ch;
	mask;
	lastMode = -1;
	sampleRate;
	sDelay;
	sDepth;
	sFreq;
	sFb;
	sMix;
	sTone;
	constructor(sampleRate) {
		this.sampleRate = sampleRate;
		this.sDelay = new Smoother(.03, sampleRate);
		this.sDepth = new Smoother(.02, sampleRate);
		this.sFreq = new Smoother(.02, sampleRate);
		this.sFb = new Smoother(.02, sampleRate);
		this.sMix = new Smoother(.01, sampleRate);
		this.sTone = new Smoother(.02, sampleRate);
		let size = 1;
		while (size < MAX_DELAY_SECONDS * sampleRate + 8) size <<= 1;
		this.mask = size - 1;
		this.ch = [new ModChannel(size), new ModChannel(size)];
	}
	/** Process a stereo block (mono input: pass the same array twice). */
	process(inL, inR, outL, outR, n, p) {
		const mode = Math.round(p.mode);
		if (mode !== this.lastMode) {
			for (const c of this.ch) {
				c.last = 0;
				c.lp = 0;
				c.apX.fill(0);
				c.apY.fill(0);
				c.buf.fill(0);
				c.write = 0;
			}
			this.sDelay.set(Math.max(MIN_DELAY_MS, p.delay));
			this.lastMode = mode;
		}
		const tDepth = Math.max(0, Math.min(1, p.depth));
		const tFb = Math.max(-.95, Math.min(.95, p.feedback));
		const tMix = Math.max(0, Math.min(1, p.mix));
		const off = Math.max(0, Math.min(180, p.spread)) / 360;
		const stages = Math.max(2, Math.min(MAX_STAGES, 2 * Math.round(p.stages / 2)));
		const shape = Math.round(p.shape ?? 0);
		const sr = this.sampleRate, msToSamples = sr / 1e3;
		const rate = Math.max(0, p.rate);
		const edge = rate > 0 ? Math.min(.25, .001 * rate) : 0;
		const tTone = Math.min(TONE_OPEN_HZ, Math.max(200, p.tone ?? 2e4));
		for (let i = 0; i < n; i++) {
			const ph = this.lfo.advance(rate, sr);
			const cyc = this.lfo.lastCycle;
			const depth = this.sDepth.next(tDepth), fb = this.sFb.next(tFb), wet = this.sMix.next(tMix), dry = 1 - wet;
			const delay = this.sDelay.next(p.delay), freq = this.sFreq.next(p.freq);
			const toneA = toneCoeff(this.sTone.next(tTone), sr);
			const refresh = i % PHASER_COEFF_EVERY === 0;
			for (let c = 0; c < 2; c++) {
				const s = this.ch[c];
				const x = c === 0 ? inL[i] : inR[i];
				const r = ph - (c === 0 ? 0 : off);
				const v = lfoValue(shape, r - Math.floor(r), edge, cyc + Math.floor(r));
				let w;
				if (mode === 2) {
					if (refresh) {
						const t = Math.tan(Math.PI * phaserCorner(freq, depth, v, sr) / sr);
						s.apA = (t - 1) / (t + 1);
					}
					const a = s.apA;
					let u = x + fb * s.last;
					for (let k = 0; k < stages; k++) {
						const y = a * u + s.apX[k] - a * s.apY[k];
						s.apX[k] = u;
						s.apY[k] = y;
						u = y;
					}
					w = u;
				} else {
					w = readHermite(s.buf, this.mask, s.write, modDelayMs(mode, delay, depth, v) * msToSamples);
					if (toneA < 1) {
						s.lp += toneA * (w - s.lp);
						w = s.lp;
					}
					s.buf[s.write & this.mask] = x + fb * w;
					s.write = s.write + 1 & this.mask;
				}
				s.last = Math.abs(w) < 1e-20 ? 0 : w;
				const y = dry * x + wet * .5 * (x + w);
				if (c === 0) outL[i] = y;
				else outR[i] = y;
			}
		}
	}
};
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
//#region src/worklets/lib/pitchDetect.ts
var PitchDetector = class {
	size;
	re;
	im;
	nsdf;
	minLag;
	maxLag;
	sampleRate;
	constructor(sampleRate, size, opts = {}) {
		this.size = size;
		this.re = new Float32Array(2 * size);
		this.im = new Float32Array(2 * size);
		this.nsdf = new Float32Array(size);
		this.minLag = Math.max(2, Math.floor(sampleRate / (opts.maxHz ?? 1100)));
		this.maxLag = Math.min(size - 2, Math.ceil(sampleRate / (opts.minHz ?? 60)));
		this.sampleRate = sampleRate;
	}
	/** The pitch of `size` samples of `x` from `offset`, searched between `minHz` and `maxHz` (within
	*  the range the detector was built for). */
	detect(x, offset = 0, opts = {}) {
		const cutoff = opts.cutoff ?? .93;
		const minLag = opts.maxHz ? Math.max(this.minLag, Math.floor(this.sampleRate / opts.maxHz)) : this.minLag;
		const maxLag = opts.minHz ? Math.min(this.maxLag, Math.ceil(this.sampleRate / opts.minHz)) : this.maxLag;
		const W = this.size, { re, im, nsdf } = this;
		let energy = 0;
		for (let i = 0; i < W; i++) {
			const v = x[offset + i];
			re[i] = v;
			energy += v * v;
		}
		if (energy < 1e-8 * W) return {
			hz: 0,
			clarity: 0
		};
		re.fill(0, W);
		im.fill(0);
		fftRadix2(re, im);
		for (let i = 0; i < 2 * W; i++) {
			re[i] = re[i] * re[i] + im[i] * im[i];
			im[i] = 0;
		}
		fftRadix2(re, im);
		const scale = 1 / (2 * W);
		let m = 2 * energy;
		for (let t = 0; t < W; t++) {
			nsdf[t] = m > 0 ? 2 * re[t] * scale / m : 0;
			const a = x[offset + t], b = x[offset + W - 1 - t];
			m -= a * a + b * b;
		}
		let t = 1;
		while (t < maxLag && nsdf[t] > 0) t++;
		let best = 0, bestLag = 0;
		const peaks = [];
		while (t < maxLag) {
			while (t < maxLag && nsdf[t] <= 0) t++;
			let pk = -1, pv = 0;
			while (t < maxLag && nsdf[t] > 0) {
				if (nsdf[t] > pv) {
					pv = nsdf[t];
					pk = t;
				}
				t++;
			}
			if (pk > 0 && pk >= minLag) {
				peaks.push(pk);
				if (pv > best) {
					best = pv;
					bestLag = pk;
				}
			}
		}
		if (!bestLag) return {
			hz: 0,
			clarity: 0
		};
		const threshold = cutoff * best;
		let lag = bestLag;
		for (const pk of peaks) if (nsdf[pk] >= threshold) {
			lag = pk;
			break;
		}
		const y0 = nsdf[lag - 1], y1 = nsdf[lag], y2 = nsdf[lag + 1];
		const den = y0 - 2 * y1 + y2;
		const shift = den !== 0 ? .5 * (y0 - y2) / den : 0;
		return {
			hz: this.sampleRate / (lag + shift),
			clarity: Math.min(1, y1)
		};
	}
};
/** Scales as semitone masks above the key: chromatic, major, natural minor, the two pentatonics. */
var SCALES = [
	[
		0,
		1,
		2,
		3,
		4,
		5,
		6,
		7,
		8,
		9,
		10,
		11
	],
	[
		0,
		2,
		4,
		5,
		7,
		9,
		11
	],
	[
		0,
		2,
		3,
		5,
		7,
		8,
		10
	],
	[
		0,
		2,
		4,
		7,
		9
	],
	[
		0,
		3,
		5,
		7,
		10
	]
];
var hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440);
//#endregion
//#region src/worklets/lib/pitchShifter.ts
/** Window choices: 0 → 1024, 1 → 2048, 2 → 4096 samples. */
var PITCH_WINDOWS = [
	1024,
	2048,
	4096
];
var pitchWindowSize = (w) => PITCH_WINDOWS[Math.max(0, Math.min(2, Math.round(w)))];
var OVERSAMPLE = 4;
var LIFTER_SECONDS = .0015;
var EPS = 1e-9;
/** The envelope is estimated from a log spectrum floored this far below the frame's peak, so empty
*  bins between sparse partials don't carve the envelope into spikes around each one. */
var FLOOR_RATIO = .001;
/** Most the envelope correction may change a moved bin, either way (±24 dB): a guard against an
*  envelope estimate gone wrong on an odd frame, not part of the normal sound. */
var MAX_CORRECTION = 16;
/** Pitch ratio for a shift in semitones and cents. */
var pitchRatio = (semitones, cents) => Math.pow(2, (semitones + cents / 100) / 12);
/** Forward FFT in place (or inverse, scaled by 1/N). */
function fft(re, im, inverse) {
	const n = re.length;
	if (inverse) for (let i = 0; i < n; i++) im[i] = -im[i];
	fftRadix2(re, im);
	if (inverse) for (let i = 0; i < n; i++) {
		re[i] /= n;
		im[i] = -im[i] / n;
	}
}
/** One channel's STFT state. Exported for subclasses (Pitch Correction reads `inFifo`). */
var PitchChannel = class {
	inFifo;
	outFifo;
	acc;
	lastPhase;
	sumPhase;
	dryRing;
	dryPos = 0;
	rover;
	constructor(n, fifoLatency) {
		this.inFifo = new Float32Array(n);
		this.outFifo = new Float32Array(n);
		this.acc = new Float32Array(2 * n);
		this.lastPhase = new Float32Array(n / 2 + 1);
		this.sumPhase = new Float32Array(n / 2 + 1);
		this.dryRing = new Float32Array(n);
		this.rover = fifoLatency;
	}
};
var PitchShiftKernel = class {
	n;
	hop;
	/** Total input→output delay in samples (N). */
	latency;
	/** Samples the input FIFO holds before each frame (N − hop). */
	fifoLatency;
	window;
	lifter;
	ch;
	re;
	im;
	cepRe;
	cepIm;
	mag;
	freq;
	env;
	synMag;
	synFreq;
	synBest;
	logMag;
	/** `size` overrides the window index with any power of two (Pitch Correction's low-latency modes). */
	constructor(sampleRate, windowIndex, size) {
		const n = size ?? pitchWindowSize(windowIndex);
		this.n = n;
		this.hop = n / OVERSAMPLE;
		this.fifoLatency = n - this.hop;
		this.latency = n;
		this.window = Float32Array.from({ length: n }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / n));
		this.lifter = Math.max(4, Math.min(n / 4, Math.round(LIFTER_SECONDS * sampleRate)));
		this.ch = [new PitchChannel(n, this.fifoLatency), new PitchChannel(n, this.fifoLatency)];
		const half = n / 2 + 1;
		this.re = new Float32Array(n);
		this.im = new Float32Array(n);
		this.cepRe = new Float32Array(n);
		this.cepIm = new Float32Array(n);
		this.mag = new Float32Array(half);
		this.freq = new Float32Array(half);
		this.env = new Float32Array(half);
		this.synMag = new Float32Array(half);
		this.synFreq = new Float32Array(half);
		this.synBest = new Float32Array(half);
		this.logMag = new Float32Array(half);
	}
	/** Process one channel's block (0 = left, 1 = right). */
	process(c, input, output, frames, p) {
		const s = this.ch[c];
		const wet = Math.max(0, Math.min(1, p.mix)), dry = 1 - wet;
		for (let i = 0; i < frames; i++) {
			const x = input[i];
			s.inFifo[s.rover] = x;
			const d = s.dryRing[s.dryPos];
			s.dryRing[s.dryPos] = x;
			s.dryPos = s.dryPos + 1 === this.latency ? 0 : s.dryPos + 1;
			output[i] = dry * d + wet * s.outFifo[s.rover - this.fifoLatency];
			s.rover++;
			if (s.rover >= this.n) {
				s.rover = this.fifoLatency;
				this.frame(s, p, c);
			}
		}
	}
	/** The smoothed spectral envelope (linear magnitude) at fractional bin `k`. */
	envAt(k) {
		const half = this.n / 2;
		if (k <= 0) return this.env[0];
		if (k >= half) return this.env[half];
		const i = Math.floor(k), f = k - i;
		return this.env[i] * (1 - f) + this.env[i + 1] * f;
	}
	/** This frame's pitch ratio. Pitch Correction overrides it with a ratio from the frame's own pitch
	*  (`s.inFifo` holds the frame's input, oldest first). */
	frameRatio(_c, _s, p) {
		return pitchRatio(p.semitones, p.cents);
	}
	frame(s, p, c) {
		const { n, hop, re, im, mag, freq, env, synMag, synFreq, synBest, logMag, cepRe, cepIm } = this;
		const half = n / 2;
		const expected = 2 * Math.PI * hop / n;
		const ratio = this.frameRatio(c, s, p);
		const formantRatio = p.formantMode >= .5 ? Math.pow(2, p.formant / 12) : ratio;
		for (let i = 0; i < n; i++) {
			re[i] = s.inFifo[i] * this.window[i];
			im[i] = 0;
		}
		fft(re, im, false);
		for (let k = 0; k <= half; k++) {
			const m = Math.hypot(re[k], im[k]);
			const ph = Math.atan2(im[k], re[k]);
			let dp = ph - s.lastPhase[k] - k * expected;
			s.lastPhase[k] = ph;
			dp -= 2 * Math.PI * Math.round(dp / (2 * Math.PI));
			mag[k] = m;
			freq[k] = k + dp * OVERSAMPLE / (2 * Math.PI);
		}
		let peak = EPS;
		for (let k = 0; k <= half; k++) if (mag[k] > peak) peak = mag[k];
		const floorLog = Math.log(peak * FLOOR_RATIO);
		for (let k = 0; k <= half; k++) logMag[k] = Math.max(floorLog, Math.log(mag[k] + EPS));
		let prev = -1;
		for (let k = 0; k <= half; k++) {
			if (!(logMag[k] > floorLog && (k === 0 || logMag[k] >= logMag[k - 1]) && (k === half || logMag[k] > logMag[k + 1]))) continue;
			if (prev < 0) for (let j = 0; j < k; j++) cepRe[j] = logMag[k];
			else for (let j = prev + 1; j < k; j++) cepRe[j] = logMag[prev] + (logMag[k] - logMag[prev]) * (j - prev) / (k - prev);
			cepRe[k] = logMag[k];
			prev = k;
		}
		if (prev < 0) for (let k = 0; k <= half; k++) cepRe[k] = logMag[k];
		else for (let j = prev + 1; j <= half; j++) cepRe[j] = logMag[prev];
		for (let k = 1; k < half; k++) cepRe[n - k] = cepRe[k];
		cepIm.fill(0);
		fft(cepRe, cepIm, true);
		for (let q = this.lifter; q <= n - this.lifter; q++) {
			cepRe[q] = 0;
			cepIm[q] = 0;
		}
		fft(cepRe, cepIm, false);
		for (let k = 0; k <= half; k++) env[k] = Math.exp(cepRe[k]);
		synMag.fill(0);
		synFreq.fill(0);
		synBest.fill(0);
		for (let k = 0; k <= half; k++) {
			const j = Math.round(k * ratio);
			if (j > half) break;
			const corr = this.envAt(j / formantRatio) / Math.max(EPS, env[k]);
			synMag[j] += mag[k] * Math.max(1 / MAX_CORRECTION, Math.min(MAX_CORRECTION, corr));
			if (mag[k] > synBest[j]) {
				synBest[j] = mag[k];
				synFreq[j] = freq[k] * ratio;
			}
		}
		for (let j = 0; j <= half; j++) {
			s.sumPhase[j] += (synFreq[j] - j) * (2 * Math.PI / OVERSAMPLE) + j * expected;
			s.sumPhase[j] -= 2 * Math.PI * Math.round(s.sumPhase[j] / (2 * Math.PI));
			re[j] = synMag[j] * Math.cos(s.sumPhase[j]);
			im[j] = synMag[j] * Math.sin(s.sumPhase[j]);
		}
		for (let j = 1; j < half; j++) {
			re[n - j] = re[j];
			im[n - j] = -im[j];
		}
		fft(re, im, true);
		const gain = 2 / 3;
		for (let i = 0; i < n; i++) s.acc[i] += this.window[i] * re[i] * gain;
		for (let i = 0; i < hop; i++) s.outFifo[i] = s.acc[i];
		s.acc.copyWithin(0, hop, 2 * n);
		s.acc.fill(0, 2 * n - hop);
		s.inFifo.copyWithin(0, hop, n);
	}
};
//#endregion
//#region src/worklets/lib/pitchCorrect.ts
/** The nearest note to `midi` whose pitch class is one of `pcs` (any octave). */
function nearestOf(midi, pcs) {
	let best = Math.round(midi), dist = Infinity;
	const base = Math.floor(midi) - 12;
	for (let n = base; n <= base + 25; n++) {
		if (!pcs.includes((n % 12 + 12) % 12)) continue;
		const d = Math.abs(n - midi);
		if (d < dist) {
			dist = d;
			best = n;
		}
	}
	return best;
}
/** The latency modes: vocoder window per mode. */
var PITCH_CORRECT_SIZES = [
	2048,
	1024,
	512
];
var pitchCorrectSize = (latency) => PITCH_CORRECT_SIZES[Math.max(0, Math.min(2, Math.round(latency)))];
/** Detection always reads this much input history. */
var DETECT_SIZE = 2048;
/** The device's defaults (also EFFECT_PARAMS.pitchCorrect's), so a partial params object still runs. */
var PITCH_CORRECT_DEFAULTS = {
	semitones: 0,
	cents: 0,
	formantMode: 1,
	formant: 0,
	mix: 1,
	inputType: 1,
	key: 0,
	scale: 0,
	removeMask: 0,
	bypassMask: 0,
	speed: 20,
	humanize: 0,
	tolerance: 0,
	vibrato: 0,
	transpose: 0,
	ref: 440,
	tracking: 50,
	follow: 0,
	beat: NaN,
	bps: 0
};
/** Each input type's detection range, Hz. */
var INPUT_TYPES = [
	{
		name: "Soprano",
		minHz: 140,
		maxHz: 1400
	},
	{
		name: "Alto/Tenor",
		minHz: 80,
		maxHz: 1e3
	},
	{
		name: "Low Male",
		minHz: 55,
		maxHz: 500
	},
	{
		name: "Instrument",
		minHz: 55,
		maxHz: 1400
	},
	{
		name: "Bass Inst.",
		minHz: 40,
		maxHz: 350
	}
];
/** The clarity a frame needs to count as voiced, from Tracking (0 → strict, 100 → relaxed). */
var clarityThreshold = (tracking) => .92 - .32 * Math.max(0, Math.min(100, tracking)) / 100;
/** How fast the correction lets go over unvoiced frames, seconds. */
var RELEASE_SECONDS = .05;
/** The held part of the pitch is its average over about this long; faster movement is vibrato. */
var HELD_SECONDS = .15;
/** Humanize at 100%: a note held past HUMANIZE_START is retuned this much slower, ramping over HUMANIZE_RAMP. */
var HUMANIZE_MAX_MS = 400;
var HUMANIZE_START = .12;
var HUMANIZE_RAMP = .35;
/** The note `midi` should be pulled to: the nearest of the scale on the key, without the removed
*  pitch classes, and whether that note is bypassed. `midi` is already relative to the reference. */
function targetNote(midi, key, scale, removeMask = 0, bypassMask = 0) {
	const notes = SCALES[Math.max(0, Math.min(SCALES.length - 1, Math.round(scale)))];
	const k = (Math.round(key) % 12 + 12) % 12;
	let best = Math.round(midi), dist = Infinity;
	const base = Math.floor(midi) - 12;
	for (let n = base; n <= base + 25; n++) {
		const pc = (n % 12 + 12) % 12;
		if (!notes.includes(((n - k) % 12 + 12) % 12) || removeMask >> pc & 1) continue;
		const d = Math.abs(n - midi);
		if (d < dist) {
			dist = d;
			best = n;
		}
	}
	return {
		note: best,
		bypass: (bypassMask >> (best % 12 + 12) % 12 & 1) === 1
	};
}
/** Tolerance's weight for a note `dev` semitones from its target: 1 = correct it fully. At 0 every
*  note is corrected; as tolerance rises, only notes already within (1 − tolerance) × ½ semitone are. */
function toleranceWeight(dev, tolerance) {
	const f = Math.max(0, Math.min(100, tolerance)) / 100;
	if (f <= 0) return 1;
	const window = .5 * (1 - f) + .02;
	return Math.max(0, Math.min(1, (window + .05 - Math.abs(dev)) / .1));
}
var PitchCorrectKernel = class extends PitchShiftKernel {
	detector;
	sr;
	history = new Float32Array(DETECT_SIZE);
	correction = 0;
	ratio = 1;
	held = NaN;
	note = NaN;
	heldFor = 0;
	notes = [];
	live = [];
	reading = {
		midi: 0,
		target: 0,
		out: 0,
		clarity: 0,
		notes: 0
	};
	constructor(sampleRate, latency = 0) {
		super(sampleRate, 1, pitchCorrectSize(latency));
		this.sr = sampleRate;
		this.detector = new PitchDetector(sampleRate, DETECT_SIZE, {
			minHz: 40,
			maxHz: 1400
		});
	}
	/** The MIDI target track's notes (beats), and the pitches held on it live. */
	setNotes(notes) {
		this.notes = notes.slice().sort((a, b) => a.start - b.start);
	}
	setLive(pitches) {
		this.live = pitches.slice();
	}
	process(c, input, output, frames, p) {
		if (c === 0) {
			const h = this.history;
			if (frames >= h.length) h.set(input.subarray(frames - h.length, frames));
			else {
				h.copyWithin(0, frames);
				h.set(input.subarray(0, frames), h.length - frames);
			}
		}
		super.process(c, input, output, frames, p);
	}
	/** Pitch classes sounding on the MIDI track at `beat` (its notes, plus live), or null. */
	targetPcs(beat) {
		const pcs = /* @__PURE__ */ new Set();
		for (const p of this.live) pcs.add((p % 12 + 12) % 12);
		if (Number.isFinite(beat)) for (const n of this.notes) {
			if (n.start > beat) break;
			if (beat < n.end) pcs.add((n.pitch % 12 + 12) % 12);
		}
		return pcs.size ? [...pcs] : null;
	}
	frameRatio(c, _s, p) {
		if (c !== 0) return this.ratio;
		const q = {
			...PITCH_CORRECT_DEFAULTS,
			...p
		};
		const range = INPUT_TYPES[Math.max(0, Math.min(INPUT_TYPES.length - 1, Math.round(q.inputType)))];
		const { hz, clarity } = this.detector.detect(this.history, 0, {
			minHz: range.minHz,
			maxHz: range.maxHz
		});
		const dt = this.hop / this.sr;
		const transpose = q.transpose;
		const beat = Number.isFinite(q.beat) ? q.beat - DETECT_SIZE / 2 / this.sr * q.bps : NaN;
		const pcs = q.follow >= .5 ? this.targetPcs(beat) : null;
		let notes = 0;
		if (pcs) for (const pc of pcs) notes |= 1 << pc;
		if (hz > 0 && clarity >= clarityThreshold(q.tracking)) {
			const midi = hzToMidi(hz) + 12 * Math.log2(440 / (q.ref || 440));
			if (Number.isNaN(this.held) || Math.abs(midi - this.held) > .75) this.held = midi;
			else this.held += (midi - this.held) * (1 - Math.exp(-dt / HELD_SECONDS));
			const vib = Math.max(-1.5, Math.min(1.5, midi - this.held));
			const vibShift = (Math.pow(10, (q.vibrato || 0) / 20) - 1) * vib;
			const heard = midi + vibShift;
			let target;
			if (q.follow >= .5) target = pcs ? nearestOf(this.held, pcs) : null;
			else {
				const t = targetNote(this.held, q.key, q.scale, q.removeMask, q.bypassMask);
				target = t.bypass ? null : t.note;
			}
			const weight = target == null ? 1 : toleranceWeight(target - this.held, q.tolerance);
			const noteNow = target == null ? NaN : Math.round(target);
			if (noteNow !== this.note) {
				this.note = noteNow;
				this.heldFor = 0;
			} else this.heldFor += dt;
			let want = target == null ? 0 : (target - heard) * weight;
			if (!Number.isFinite(want)) want = 0;
			const human = Math.max(0, Math.min(100, q.humanize)) / 100 * HUMANIZE_MAX_MS * Math.max(0, Math.min(1, (this.heldFor - HUMANIZE_START) / HUMANIZE_RAMP));
			const speed = Math.max(0, q.speed) + human;
			const k = speed <= 0 ? 1 : 1 - Math.exp(-dt / (speed / 1e3));
			this.correction += (want - this.correction) * k;
			const total = vibShift + this.correction;
			this.reading = {
				midi,
				target: target ?? 0,
				out: midi + total + transpose,
				clarity,
				notes
			};
			this.ratio = Math.pow(2, (total + transpose) / 12);
		} else {
			this.correction *= Math.exp(-dt / RELEASE_SECONDS);
			this.held = NaN;
			this.note = NaN;
			this.reading = {
				midi: 0,
				target: 0,
				out: 0,
				clarity,
				notes
			};
			this.ratio = Math.pow(2, (this.correction + transpose) / 12);
		}
		return this.ratio;
	}
};
//#endregion
//#region src/worklets/lib/tremolo.ts
/** Edge for the shapes' jumps: a ramp of this long either side (~2 ms in all), long enough not to
*  click, short enough to still chop. */
var EDGE_SECONDS = .001;
/** One side's gain at LFO value `v` (−1…1): from 1 at the top to 1 − depth at the bottom, raised to
*  1 − spread/360 — linear for tremolo, a square root at 180° so the two (opposite) sides sum to
*  constant power. */
function tremoloGain(v, depth, spread = 0) {
	const lin = 1 - depth * (.5 - .5 * v);
	const exp = 1 - Math.max(0, Math.min(180, spread)) / 360;
	return Math.pow(Math.max(0, lin), exp);
}
var TremoloKernel = class {
	lfo = new Phasor();
	sampleRate;
	sDepth;
	sMix;
	sSpread;
	constructor(sampleRate) {
		this.sampleRate = sampleRate;
		this.sDepth = new Smoother(.01, sampleRate);
		this.sMix = new Smoother(.01, sampleRate);
		this.sSpread = new Smoother(.02, sampleRate);
	}
	/** Process a stereo block (mono input: pass the same array twice). */
	process(inL, inR, outL, outR, n, p) {
		const tDepth = Math.max(0, Math.min(1, p.depth));
		const tMix = Math.max(0, Math.min(1, p.mix));
		const tSpread = Math.max(0, Math.min(180, p.spread));
		const rate = Math.max(0, p.rate);
		const edge = rate > 0 ? Math.min(.25, EDGE_SECONDS * rate) : 0;
		for (let i = 0; i < n; i++) {
			const ph = this.lfo.advance(rate, this.sampleRate);
			const cyc = this.lfo.lastCycle;
			const depth = this.sDepth.next(tDepth), wet = this.sMix.next(tMix), dry = 1 - wet;
			const spread = this.sSpread.next(tSpread);
			const r = ph - spread / 360;
			const rc = cyc + Math.floor(r);
			const gl = tremoloGain(lfoValue(p.shape, ph, edge, cyc), depth, spread);
			const gr = spread > 0 ? tremoloGain(lfoValue(p.shape, r - Math.floor(r), edge, rc), depth, spread) : gl;
			outL[i] = inL[i] * (dry + wet * gl);
			outR[i] = inR[i] * (dry + wet * gr);
		}
	}
};
//#endregion
//#region src/worklets/fx-devices.worklet.ts
var k = (name, defaultValue, minValue, maxValue) => ({
	name,
	defaultValue,
	minValue,
	maxValue,
	automationRate: "k-rate"
});
/** One-beat note values (quarter notes) by division index — DELAY_DIVISIONS in audioEffects.ts. */
var DIVISION_BEATS = [
	4,
	2,
	1.5,
	1,
	2 / 3,
	.75,
	.5,
	1 / 3,
	.25,
	1 / 6
];
var FxProcessor = class extends AudioWorkletProcessor {
	modes = {};
	anchor = null;
	dead = false;
	silent = /* @__PURE__ */ new Float32Array(128);
	constructor(options) {
		super();
		if (options?.processorOptions?.modes) this.applyModes(options.processorOptions.modes);
		this.anchor = options?.processorOptions?.anchor ?? null;
		this.port.onmessage = (e) => {
			const d = e.data;
			if (!d) return;
			if (d.type === "stop") this.dead = true;
			else if (d.type === "mode") this.applyModes(d);
			else if (d.type === "transport") this.anchor = d.anchor ?? null;
			else this.onMessage(d);
		};
	}
	/** Device-specific port messages. */
	onMessage(_d) {}
	applyModes(m) {
		for (const key of Object.keys(m)) if (key !== "type") this.modes[key] = +m[key] || 0;
	}
	/** A synced LFO's phase now and its rate (the anchor's tempo, which carries the playback speed and
	*  the tempo map; the `rate` param is resolved from the session BPM alone), or null to run free. */
	synced() {
		if (!this.anchor || (this.modes.sync ?? 0) < .5) return null;
		const beats = DIVISION_BEATS[Math.max(0, Math.min(DIVISION_BEATS.length - 1, Math.round(this.modes.division ?? 6)))];
		return {
			phase: anchoredPhase(this.anchor, currentTime, beats),
			cycle: anchoredCycle(this.anchor, currentTime, beats),
			rate: this.anchor.bpm / 60 / beats
		};
	}
	/** Bring `lfo` to the synced phase: snap on the first lock, otherwise slew a quarter of the error per
	*  block (~10 ms), so a re-anchor mid-play (seek, tempo change) doesn't jump the LFO in one sample. */
	lockedOnce = false;
	follow(lfo, phase, cycle) {
		if (!this.lockedOnce) {
			lfo.lock(phase, cycle);
			this.lockedOnce = true;
			return;
		}
		let err = phase - lfo.phase;
		err -= Math.round(err);
		lfo.lock(lfo.phase + (Math.abs(err) < 1e-4 ? err : err * .25));
	}
	/** Free-running (or stopped): the next lock snaps again. */
	unlock() {
		this.lockedOnce = false;
	}
	process(inputs, outputs, params) {
		if (this.dead) return false;
		const out = outputs[0];
		if (!out || !out.length) return true;
		const frames = out[0].length;
		const inp = inputs[0];
		const inL = inp && inp[0] ? inp[0] : this.silent.subarray(0, frames);
		const inR = inp && inp[1] ? inp[1] : inL;
		const outL = out[0], outR = out[1] ?? out[0];
		this.render(inL, inR, outL, outR, frames, params);
		return true;
	}
};
var CrusherProcessor = class extends FxProcessor {
	static get parameterDescriptors() {
		return [
			k("bits", 8, 1, 24),
			k("rate", 11025, 200, 96e3),
			k("drive", 0, 0, 24),
			k("mix", 1, 0, 1),
			k("output", 0, -24, 24)
		];
	}
	kernel = new CrusherKernel(sampleRate);
	render(inL, inR, outL, outR, n, p) {
		const q = {
			bits: p.bits[0],
			rate: p.rate[0],
			drive: p.drive[0],
			mix: p.mix[0],
			output: p.output[0]
		};
		this.kernel.process(0, inL, outL, n, q);
		if (outR !== outL) {
			if (inR === inL) outR.set(outL);
			else this.kernel.process(1, inR, outR, n, q);
		}
	}
};
var TremoloProcessor = class extends FxProcessor {
	static get parameterDescriptors() {
		return [
			k("rate", 4, .01, 40),
			k("depth", .6, 0, 1),
			k("spread", 0, 0, 180),
			k("mix", 1, 0, 1)
		];
	}
	kernel = new TremoloKernel(sampleRate);
	blocks = 0;
	meterEvery = Math.max(1, Math.round(sampleRate / 128 / 30));
	render(inL, inR, outL, outR, n, p) {
		const sy = this.synced();
		if (sy) this.follow(this.kernel.lfo, sy.phase, sy.cycle);
		else this.unlock();
		const rate = sy ? sy.rate : p.rate[0];
		this.kernel.process(inL, inR, outL, outR, n, {
			shape: this.modes.shape ?? 0,
			rate,
			depth: p.depth[0],
			spread: p.spread[0],
			mix: p.mix[0]
		});
		if (++this.blocks >= this.meterEvery) {
			this.blocks = 0;
			this.port.postMessage({
				phase: this.kernel.lfo.phase,
				cycle: this.kernel.lfo.cycle,
				rate
			});
		}
	}
};
var ModulationProcessor = class extends FxProcessor {
	static get parameterDescriptors() {
		return [
			k("rate", .8, .01, 40),
			k("depth", .5, 0, 1),
			k("delay", 20, .1, 40),
			k("freq", 800, 100, 5e3),
			k("feedback", 0, -.95, .95),
			k("spread", 90, 0, 180),
			k("mix", 1, 0, 1),
			k("tone", 2e4, 200, 2e4)
		];
	}
	kernel = new ModulationKernel(sampleRate);
	blocks = 0;
	meterEvery = Math.max(1, Math.round(sampleRate / 128 / 30));
	render(inL, inR, outL, outR, n, p) {
		const sy = this.synced();
		if (sy) this.follow(this.kernel.lfo, sy.phase, sy.cycle);
		else this.unlock();
		const rate = sy ? sy.rate : p.rate[0];
		this.kernel.process(inL, inR, outL, outR, n, {
			mode: this.modes.mode ?? 0,
			stages: this.modes.stages ?? 6,
			shape: this.modes.shape ?? 0,
			rate,
			depth: p.depth[0],
			delay: p.delay[0],
			freq: p.freq[0],
			feedback: p.feedback[0],
			spread: p.spread[0],
			mix: p.mix[0],
			tone: p.tone[0]
		});
		if (++this.blocks >= this.meterEvery) {
			this.blocks = 0;
			this.port.postMessage({
				phase: this.kernel.lfo.phase,
				cycle: this.kernel.lfo.cycle,
				rate
			});
		}
	}
};
var PitchShiftProcessor = class extends FxProcessor {
	static get parameterDescriptors() {
		return [
			k("semitones", 0, -24, 24),
			k("cents", 0, -100, 100),
			k("formant", 0, -12, 12),
			k("mix", 1, 0, 1)
		];
	}
	kernel;
	constructor(options) {
		super(options);
		this.kernel = new PitchShiftKernel(sampleRate, this.modes.window ?? 1);
	}
	applyModes(m) {
		const before = this.modes.window;
		super.applyModes(m);
		if (this.kernel && this.modes.window !== before) this.kernel = new PitchShiftKernel(sampleRate, this.modes.window ?? 1);
	}
	render(inL, inR, outL, outR, n, p) {
		const q = {
			semitones: p.semitones[0],
			cents: p.cents[0],
			formantMode: this.modes.formantMode ?? 1,
			formant: p.formant[0],
			mix: p.mix[0]
		};
		this.kernel.process(0, inL, outL, n, q);
		if (outR !== outL) {
			if (inR === inL) outR.set(outL);
			else this.kernel.process(1, inR, outR, n, q);
		}
	}
};
var PitchCorrectProcessor = class extends FxProcessor {
	static get parameterDescriptors() {
		return [
			k("speed", 20, 0, 400),
			k("humanize", 0, 0, 100),
			k("tolerance", 0, 0, 100),
			k("vibrato", 0, -12, 12),
			k("transpose", 0, -24, 24),
			k("ref", 440, 410, 470),
			k("tracking", 50, 0, 100),
			k("formant", 0, -12, 12),
			k("mix", 1, 0, 1)
		];
	}
	kernel;
	notes;
	live = [];
	blocks = 0;
	constructor(options) {
		super(options);
		this.notes = options?.processorOptions?.notes ?? [];
		this.kernel = this.makeKernel();
	}
	makeKernel() {
		const k = new PitchCorrectKernel(sampleRate, this.modes.latency ?? 0);
		k.setNotes(this.notes);
		k.setLive(this.live);
		return k;
	}
	applyModes(m) {
		const before = this.modes.latency;
		super.applyModes(m);
		if (this.kernel && this.modes.latency !== before) this.kernel = this.makeKernel();
	}
	onMessage(d) {
		if (d.type === "notes") {
			this.notes = d.notes ?? [];
			this.kernel.setNotes(this.notes);
		} else if (d.type === "live") {
			this.live = d.pitches ?? [];
			this.kernel.setLive(this.live);
		}
	}
	meterEvery = Math.max(1, Math.round(sampleRate / 128 / 30));
	render(inL, inR, outL, outR, n, p) {
		const q = {
			semitones: 0,
			cents: 0,
			formantMode: this.modes.formantMode ?? 1,
			formant: p.formant[0],
			mix: p.mix[0],
			inputType: this.modes.inputType ?? 1,
			key: this.modes.key ?? 0,
			scale: this.modes.scale ?? 0,
			removeMask: this.modes.removeMask ?? 0,
			bypassMask: this.modes.bypassMask ?? 0,
			follow: this.modes.follow ?? 0,
			speed: p.speed[0],
			humanize: p.humanize[0],
			tolerance: p.tolerance[0],
			vibrato: p.vibrato[0],
			transpose: p.transpose[0],
			ref: p.ref[0],
			tracking: p.tracking[0],
			beat: this.anchor ? anchoredBeat(this.anchor, currentTime + n / sampleRate) : NaN,
			bps: this.anchor ? this.anchor.bpm / 60 : 0
		};
		this.kernel.process(0, inL, outL, n, q);
		if (outR !== outL) {
			if (inR === inL) outR.set(outL);
			else this.kernel.process(1, inR, outR, n, q);
		}
		if (++this.blocks >= this.meterEvery) {
			this.blocks = 0;
			this.port.postMessage(this.kernel.reading);
		}
	}
};
registerProcessor("crusher-processor", CrusherProcessor);
registerProcessor("tremolo-processor", TremoloProcessor);
registerProcessor("modulation-processor", ModulationProcessor);
registerProcessor("pitch-shift-processor", PitchShiftProcessor);
registerProcessor("pitch-correct-processor", PitchCorrectProcessor);
//#endregion
