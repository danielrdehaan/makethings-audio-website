//#region src/worklets/lib/drums/drumParams.ts
/** The seven Drum Synth engines (also their instrument types). */
var DRUM_ENGINES = [
	"drumKick",
	"drumSnare",
	"drumClap",
	"drumTom",
	"drumPerc",
	"drumHat",
	"drumCymbal"
];
var isDrumEngine = (x) => typeof x === "string" && DRUM_ENGINES.includes(x);
/** Model names per engine, in the order of the `model` parameter (the Modular module's own names). */
var DRUM_MODELS = {
	drumKick: ["808", "909"],
	drumSnare: ["808", "909"],
	drumClap: ["808", "909"],
	drumTom: [
		"808",
		"808 conga",
		"909"
	],
	drumPerc: [
		"808 rim",
		"808 clave",
		"808 cowbell",
		"808 maracas",
		"909 rim"
	],
	drumHat: ["808", "909"],
	drumCymbal: [
		"808",
		"909 crash",
		"909 ride"
	]
};
/** The Tom's `range` parameter. */
var DRUM_TOM_RANGES = [
	"Low",
	"Mid",
	"High"
];
/** The `bits` parameter, index → the kernel's Bit depth (Full last: the knob turns up to more bits). */
var DRUM_BITS = [
	"4",
	"6",
	"8",
	"10",
	"12",
	"Full"
];
/** The `keyTrack` parameter: Fixed (every note plays the voice as set) or Key (a note transposes it
*  by its distance from `rootKey`, a semitone per key). */
var DRUM_KEY_MODES = ["Fixed", "Key"];
var audio$1 = (key, label, min, max, def, step, unit, taper) => ({
	key,
	label,
	min,
	max,
	default: def,
	step,
	kind: "audio",
	...unit ? { unit } : {},
	...taper !== void 0 ? { taper } : {}
});
var mode$1 = (key, label, min, max, def) => ({
	key,
	label,
	min,
	max,
	default: def,
	step: 1,
	kind: "mode"
});
var model = (engine, def = 0) => mode$1("model", "Model", 0, DRUM_MODELS[engine].length - 1, def);
/** Tune in semitones for Key mode, on the voices drumTakesKeyTune names (ignored in Fixed). */
var KEY_TUNE = audio$1("keyTune", "Key tune", -24, 24, 0, .1, "st");
/** The trims every voice has: Accent (how far velocity moves the hit), Level, Bit depth, and the key
*  tracking switch with its root. */
var TRIMS = [
	audio$1("accent", "Accent", 0, 1, 1, .01),
	audio$1("level", "Level", 0, 1, .8, .01),
	mode$1("bits", "Bit depth", 0, DRUM_BITS.length - 1, DRUM_BITS.length - 1),
	mode$1("keyTrack", "Key tracking", 0, DRUM_KEY_MODES.length - 1, 0),
	mode$1("rootKey", "Root key", 0, 127, 60)
];
var DRUM_ENGINE_PARAMS = {
	drumKick: [
		model("drumKick"),
		audio$1("tune", "Tune", 0, 1, .5, .001),
		audio$1("decay", "Decay", 0, 1, .5, .001),
		audio$1("tone", "Tone", 0, 1, .5, .001),
		KEY_TUNE,
		...TRIMS
	],
	drumSnare: [
		model("drumSnare"),
		audio$1("tune", "Tune", -12, 12, 0, .01, "st"),
		audio$1("tone", "Tone", 0, 1, .5, .01),
		audio$1("snappy", "Snappy", 0, 1, .5, .01),
		...TRIMS
	],
	drumClap: [
		model("drumClap"),
		audio$1("tail", "Tail", .02, 2, .1, .001, "s", "log"),
		audio$1("tone", "Tone", -1, 1, 0, .01, "oct"),
		KEY_TUNE,
		...TRIMS
	],
	drumTom: [
		model("drumTom"),
		mode$1("range", "Range", 0, DRUM_TOM_RANGES.length - 1, 1),
		audio$1("tune", "Tune", -12, 12, 0, .1, "st"),
		audio$1("decay", "Decay", 0, 1, .5, .01),
		...TRIMS
	],
	drumPerc: [
		model("drumPerc", 2),
		audio$1("tune", "Tune", -12, 12, 0, .1, "st"),
		audio$1("decay", "Decay", 0, 1, .5, .01),
		...TRIMS
	],
	drumHat: [
		model("drumHat"),
		mode$1("hat", "Closed or open", 0, 1, 0),
		audio$1("tone", "Tone", 0, 1, .5, .01),
		audio$1("closedDecay", "Closed decay", .01, 1, .06, .001, "s", "log"),
		audio$1("openDecay", "Open decay", .05, 5, .6, .001, "s", "log"),
		KEY_TUNE,
		...TRIMS
	],
	drumCymbal: [
		model("drumCymbal"),
		audio$1("tone", "Tone", 0, 1, .5, .01),
		audio$1("decay", "Decay", .1, 8, 1.5, .001, "s", "log"),
		KEY_TUNE,
		...TRIMS
	]
};
//#endregion
//#region src/worklets/lib/synth/combine.ts
/** The Combine modes (`combine`; stored, append only). */
var WT_COMBINE = {
	MIX: 0,
	NEG: 1,
	AM: 2,
	RING: 3,
	SIGN: 4,
	MAX: 5
};
var WT_COMBINE_NAMES = [
	"Mix",
	"Neg",
	"AM",
	"Ring",
	"Sign",
	"Max"
];
/** The modes that make new frequencies, and so run oversampled. */
var combineOversampled = (mode) => mode >= WT_COMBINE.AM;
/** Osc A's and Osc B's weights for Blend `t` (Mix, Neg, Sign and Max): both 1 at 0.5. */
var blendWeightA = (t) => Math.min(1, 2 * (1 - t));
var blendWeightB = (t) => Math.min(1, 2 * t);
/** Half the odd taps' count: 47 taps, 12 coefficient pairs and the centre. */
var HB_PAIRS = 12;
var HB_CENTER = 23;
HB_CENTER / 2;
var HB_BETA = 8;
/** Kaiser-windowed (β 8) half-band taps at the odd offsets ±1, ±3 … from the centre (the centre is
*  0.5, the even offsets 0), scaled so the DC gain is exactly 1. In terms of the real sample rate fs:
*  passes to 0.40·fs within 0.01 dB; 63 dB down at 0.60·fs, 70 dB from 0.61·fs. What folds back
*  less attenuated (0.50…0.60·fs) lands at 0.40…0.50·fs, above 19 kHz at 48 kHz. */
var HB_COEF = (() => {
	const i0 = (x) => {
		let s = 1, term = 1;
		for (let k = 1; k < 40; k++) {
			term *= (x / (2 * k)) ** 2;
			s += term;
		}
		return s;
	};
	const h = new Float64Array(HB_PAIRS);
	let sum = 0;
	for (let j = 0; j < HB_PAIRS; j++) {
		const n = 2 * j + 1;
		const sinc = (j & 1 ? -1 : 1) * 2 / (Math.PI * n);
		const w = i0(HB_BETA * Math.sqrt(1 - (n / 24) ** 2)) / i0(HB_BETA);
		h[j] = .5 * sinc * w;
		sum += 2 * h[j];
	}
	for (let j = 0; j < HB_PAIRS; j++) h[j] *= .5 / sum;
	return h;
})();
/** Two samples in at the doubled rate, one out at the real rate. */
var HalfbandDecimator = class {
	/** The last HB_TAPS input samples, written twice (at w and w + HB_TAPS) so a window never wraps. */
	buf = /* @__PURE__ */ new Float64Array(94);
	w = 0;
	reset() {
		this.buf.fill(0);
		this.w = 0;
	}
	push(x) {
		this.w = this.w + 1 === 47 ? 0 : this.w + 1;
		this.buf[this.w] = x;
		this.buf[this.w + 47] = x;
	}
	process(x0, x1) {
		this.push(x0);
		this.push(x1);
		const b = this.buf;
		const c = this.w + 47 - HB_CENTER;
		let y = .5 * b[c];
		for (let j = 0; j < HB_PAIRS; j++) y += HB_COEF[j] * (b[c - 2 * j - 1] + b[c + 2 * j + 1]);
		return y;
	}
};
/** First-order ADAA of sign(x) between x0 and x1: the mean of sign over the segment. */
function signAdaa(x0, x1) {
	const d = x1 - x0;
	if (d > 1e-7 || d < -1e-7) return (Math.abs(x1) - Math.abs(x0)) / d;
	const mid = .5 * (x0 + x1);
	return mid > 0 ? 1 : mid < 0 ? -1 : 0;
}
/** First-order ADAA of |x| between x0 and x1 (antiderivative x·|x| / 2). */
function absAdaa(x0, x1) {
	const d = x1 - x0;
	if (d > 1e-7 || d < -1e-7) return .5 * (x1 * Math.abs(x1) - x0 * Math.abs(x0)) / d;
	return Math.abs(.5 * (x0 + x1));
}
var CombineState = class {
	dec = new HalfbandDecimator();
	/** The previous doubled-rate a and b (ADAA's segment start). */
	pa = 0;
	pb = 0;
	/** DC blocker: its last input and output. */
	dcX = 0;
	dcY = 0;
	reset() {
		this.dec.reset();
		this.pa = 0;
		this.pb = 0;
		this.dcX = 0;
		this.dcY = 0;
	}
	/** One doubled-rate sample of an oversampled mode (AM, Ring, Sign, Max). */
	step(mode, t, wA, wB, a, b, mScale) {
		const pa = this.pa, pb = this.pb;
		this.pa = a;
		this.pb = b;
		switch (mode) {
			case WT_COMBINE.AM: return a * (1 - .5 * t + .5 * t * b * mScale);
			case WT_COMBINE.RING: return (1 - t) * a + t * a * b * mScale;
			case WT_COMBINE.SIGN: return wA * .5 * (a + pa) + wB * absAdaa(pb, b) * signAdaa(pa, a);
			default: {
				const am = .5 * (a + pa), bm = .5 * (b + pb);
				const mn = .5 * (am + bm) - .5 * absAdaa(pa - pb, a - b);
				return wA * am + wB * bm - wA * wB * mn;
			}
		}
	}
	/** The DC blocker (one pole at `r`). */
	dc(x, r) {
		const y = x - this.dcX + r * this.dcY;
		this.dcX = x;
		this.dcY = y;
		return y;
	}
};
/** The DC blocker's pole for sample rate `sr` (5 Hz). */
var dcPole = (sr) => 1 - 2 * Math.PI * 5 / sr;
/** The comb's feedback at Res 100 %. */
var COMB_MAX_FEEDBACK = .998;
/** Damp's default (`fDamp`). */
var COMB_DAMP_DEFAULT = .3;
var SQRT2 = Math.SQRT2;
/** Damping k = 1/Q for a Res setting 0..1: Butterworth (Q 0.707) at 0, self-oscillating at 1. */
function resToDamping(res) {
	const r = Math.min(1, Math.max(0, res));
	return SQRT2 * (1 - r) - .004 * Math.max(0, (r - .97) / .03);
}
/** Soft limit on the band-pass state: linear to ±LIN, easing into ±MAX. */
var LIN = 2.5;
function limit(x) {
	const a = Math.abs(x);
	if (a <= LIN) return x;
	const y = LIN + .5 * Math.tanh((a - LIN) / .5);
	return x < 0 ? -y : y;
}
/** The comb's coefficients at a fundamental (CombCoefs.set). */
var CombCoefs = class {
	/** The loop delay in samples (the period less the damping filter's phase delay), ≥ 2. */
	delay = 2;
	/** Feedback, 0..COMB_MAX_FEEDBACK. */
	g = 0;
	/** The damping low-pass's pole (y = (1 − c)·x + c·y₁; 0 = none). */
	c = 0;
	/** Input gain: (1 − g²)^¼, so Res 0 passes the signal at unit gain and a sustained noise rises at
	*  most about 12 dB as the feedback grows, while a plucked burst still rings out loud. */
	gain = 1;
	/** For a fundamental `f0` Hz, Res 0..1 and Damp 0..1 at `sr`. */
	set(f0, res, damp, sr) {
		const f = Math.min(sr / 4, Math.max(20, f0));
		const g = COMB_MAX_FEEDBACK * (1 - Math.pow(10, -3 * Math.min(1, Math.max(0, res)))) / .999;
		const d = Math.min(1, Math.max(0, damp));
		const fc = d <= 0 ? Infinity : f * Math.pow(2, 1 + 6 * (1 - d));
		const c = fc >= .45 * sr ? 0 : Math.exp(-2 * Math.PI * fc / sr);
		const w0 = 2 * Math.PI * f / sr;
		const period = sr / f;
		const mag = (1 - c) / Math.sqrt(1 - 2 * c * Math.cos(w0) + c * c);
		const radius = Math.pow(Math.max(1e-9, g * mag), 1 / period);
		const cr = c / Math.max(1e-9, radius);
		const lpDelay = c > 0 ? Math.atan2(cr * Math.sin(w0), 1 - cr * Math.cos(w0)) / w0 : 0;
		this.delay = Math.max(2, period - lpDelay);
		this.g = g;
		this.c = c;
		this.gain = Math.pow(Math.max(0, 1 - g * g), .25);
		return this;
	}
};
/** The comb's delay line and loop state, for one channel of one voice. */
var CombLine = class {
	buf;
	mask;
	w = 0;
	lp = 0;
	i = 2;
	h0 = 0;
	h1 = 1;
	h2 = 0;
	h3 = 0;
	g = 0;
	c = 0;
	gain = 1;
	constructor(sr) {
		let n = 8;
		while (n < Math.ceil(sr / 20) + 8) n <<= 1;
		this.buf = new Float32Array(n);
		this.mask = n - 1;
	}
	set(k) {
		const i = Math.floor(k.delay);
		const f = k.delay - i;
		this.i = i;
		this.h0 = -f * (f - 1) * (f - 2) / 6;
		this.h1 = (f + 1) * (f - 1) * (f - 2) / 2;
		this.h2 = -(f + 1) * f * (f - 2) / 2;
		this.h3 = (f + 1) * f * (f - 1) / 6;
		this.g = k.g;
		this.c = k.c;
		this.gain = k.gain;
	}
	tick(x) {
		const b = this.buf, m = this.mask, w = this.w, i = this.i;
		const back = this.h0 * b[w - i + 1 & m] + this.h1 * b[w - i & m] + this.h2 * b[w - i - 1 & m] + this.h3 * b[w - i - 2 & m];
		this.lp = (1 - this.c) * back + this.c * this.lp;
		const y = limit(this.gain * x + this.g * this.lp);
		b[w] = y;
		this.w = w + 1 & m;
		return y;
	}
	reset() {
		this.buf.fill(0);
		this.lp = 0;
	}
};
/** One 2-pole stage. */
var SvfStage = class {
	ic1 = 0;
	ic2 = 0;
	a1 = 1;
	a2 = 0;
	a3 = 0;
	k = SQRT2;
	set(g, k) {
		this.k = k;
		this.a1 = 1 / (1 + g * (g + k));
		this.a2 = g * this.a1;
		this.a3 = g * this.a2;
	}
	/** Process one sample; returns the mode's output. */
	tick(v0, mode) {
		const v3 = v0 - this.ic2;
		const v1 = this.a1 * this.ic1 + this.a2 * v3;
		const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
		this.ic1 = limit(2 * v1 - this.ic1);
		this.ic2 = 2 * v2 - this.ic2;
		switch (mode) {
			case 1: return v0 - this.k * v1 - v2;
			case 2: return SQRT2 * v1;
			case 3: return v0 - this.k * v1;
			default: return v2;
		}
	}
	reset() {
		this.ic1 = 0;
		this.ic2 = 0;
	}
};
/** A 12 / 24 dB filter: one stage, or a Butterworth stage then the resonant one — or the comb. */
var VoiceFilter = class {
	a = new SvfStage();
	b = new SvfStage();
	_mode = 0;
	poles24 = false;
	/** Comb damping 0..1 (read at `set`). */
	damp = COMB_DAMP_DEFAULT;
	sr;
	/** The comb's line, made the first time the filter is a comb (`ensureComb`): a 20 Hz period per
	*  voice channel is too much to hold for synths that never use it. */
	comb = null;
	coefs = new CombCoefs();
	constructor(sampleRate) {
		this.sr = sampleRate;
	}
	get mode() {
		return this._mode;
	}
	/** Switch type. Entering Comb starts its loop empty (the SVF's state means nothing to it). */
	set mode(m) {
		if (m === this._mode) return;
		if (m === 4) {
			this.ensureComb();
			this.comb.reset();
		}
		this._mode = m;
	}
	/** Allocate the comb's line (outside the audio loop's hot path; once per filter). */
	ensureComb() {
		if (!this.comb) this.comb = new CombLine(this.sr);
	}
	/** Set the cutoff (Hz; the comb's fundamental) and Res (0..1). Cheap enough per few samples. */
	set(cutoffHz, res) {
		if (this._mode === 4) {
			this.comb.set(this.coefs.set(cutoffHz, res, this.damp, this.sr));
			return;
		}
		const fc = Math.min(this.sr * .45, Math.max(10, cutoffHz));
		const g = Math.tan(Math.PI * fc / this.sr);
		const k = resToDamping(res);
		if (this.poles24) {
			this.a.set(g, SQRT2);
			this.b.set(g, k);
		} else this.a.set(g, k);
	}
	tick(x) {
		if (this._mode === 4) return this.comb.tick(x);
		if (!this.poles24) return this.a.tick(x, this._mode);
		return this.b.tick(this.a.tick(x, this._mode), this._mode);
	}
	reset() {
		this.a.reset();
		this.b.reset();
		this.comb?.reset();
	}
};
new CombCoefs();
//#endregion
//#region src/worklets/lib/synth/params.ts
var audio = (key, label, min, max, def, step, unit, taper) => ({
	key,
	label,
	min,
	max,
	default: def,
	step,
	kind: "audio",
	...unit ? { unit } : {},
	...taper !== void 0 ? { taper } : {}
});
var mode = (key, label, min, max, def) => ({
	key,
	label,
	min,
	max,
	default: def,
	step: 1,
	kind: "mode"
});
/** The Filter panel. `fType`: LP 0, HP 1, BP 2, Notch 3, Comb 4 (filter.ts FILTER_*; stored, append
*  only). `fDamp` is the Comb's damping (the low-pass inside its loop); the other types ignore it. */
var CORE_FILTER_PARAMS = [
	mode("fType", "Filter type", 0, 4, 0),
	mode("fSlope", "Filter slope", 0, 1, 1),
	audio("cutoff", "Cutoff", 20, 2e4, 2e3, 1, "Hz", "log"),
	audio("res", "Resonance", 0, 1, .15, .01),
	audio("fEnv", "Filter env amount", -5, 5, 2, .01, "oct"),
	audio("fKey", "Key tracking", 0, 1, .5, .01),
	audio("fDamp", "Comb damping", 0, 1, COMB_DAMP_DEFAULT, .01)
];
/** Filter 2 (the Wavetable's): the same filter with its own keys, after Filter 1 or beside it
*  (`fRoute`: Serial 0, Parallel 1). Off by default; one filter envelope drives both, each with its
*  own amount. Absent from a synth's table, the voice has one filter. */
var CORE_FILTER2_PARAMS = [
	mode("f2On", "Filter 2 on", 0, 1, 0),
	mode("fRoute", "Filter routing", 0, 1, 0),
	mode("f2Type", "Filter 2 type", 0, 4, 1),
	mode("f2Slope", "Filter 2 slope", 0, 1, 0),
	audio("cutoff2", "Filter 2 cutoff", 20, 2e4, 200, 1, "Hz", "log"),
	audio("res2", "Filter 2 resonance", 0, 1, .1, .01),
	audio("f2Env", "Filter 2 env amount", -5, 5, 0, .01, "oct"),
	audio("f2Key", "Filter 2 key tracking", 0, 1, 0, .01),
	audio("f2Damp", "Filter 2 comb damping", 0, 1, COMB_DAMP_DEFAULT, .01)
];
/** The Filter panel's power switch, for synths whose panel has one (off: the voice skips the filter).
*  Absent from a synth's table, the filter is always on. */
var CORE_FILTER_ON_PARAM = mode("fOn", "Filter on", 0, 1, 1);
/** The amp and filter envelopes (the Envelopes panel's Amp and Filter tabs, the Analog's contours). */
var CORE_ENV_PARAMS = [
	audio("aA", "Amp attack", .001, 10, .005, .001, "s", "log"),
	audio("aD", "Amp decay", 0, 10, .6, .001, "s", 3),
	audio("aS", "Amp sustain", 0, 1, .8, .01),
	audio("aR", "Amp release", .001, 10, .3, .001, "s", "log"),
	audio("aVel", "Amp velocity", 0, 1, 1, .01),
	audio("fA", "Filter attack", .001, 10, .005, .001, "s", "log"),
	audio("fD", "Filter decay", 0, 10, .4, .001, "s", 3),
	audio("fS", "Filter sustain", 0, 1, .3, .01),
	audio("fR", "Filter release", .001, 10, .3, .001, "s", "log"),
	audio("fVel", "Filter velocity", 0, 1, 0, .01),
	mode("decayRel", "Decay = release", 0, 1, 0)
];
/** The Envelopes panel's Pitch tab: attack and decay, an amount in semitones. */
var CORE_PITCH_ENV_PARAMS = [
	audio("pA", "Pitch attack", .001, 10, .001, .001, "s", "log"),
	audio("pD", "Pitch decay", 0, 10, .15, .001, "s", 3),
	audio("pAmt", "Pitch env amount", -48, 48, 0, .1, "st")
];
/** The Voice panel. */
var CORE_VOICE_PARAMS = [
	mode("voiceMode", "Voice mode", 0, 2, 0),
	mode("voices", "Voices", 1, 32, 8),
	mode("unison", "Unison", 1, 8, 1),
	audio("detune", "Detune", 0, 100, 10, .1, "ct"),
	audio("spread", "Spread", 0, 1, .5, .01),
	audio("glide", "Glide", 0, 5, 0, .001, "s", 3),
	mode("bend", "Bend range", 0, 24, 2)
];
/** The Shaper (per voice, before the filter). Every core synth has it (the Analog since step 1, the
*  rest since 2026-10-19), off by default, so a project saved before sounds the same. */
var CORE_SHAPER_PARAMS = [mode("shaper", "Shaper", 0, 7, 0), audio("drive", "Drive", .1, 20, 1, .01, "×", "log")];
/** The Out panel. `pan` is optional per synth (the Analog's Output has none). */
var CORE_VOLUME_PARAM = audio("volume", "Volume", 0, 1, .7, .01);
var CORE_PAN_PARAM = audio("pan", "Pan", -1, 1, 0, .01);
/** A modulation-only destination every synth has: a pitch offset with no stored setting (the Mod
*  panel's ADSR on it makes the 808 kick's drop). One AudioParam, centred on 0. */
var CORE_PITCH_MOD = {
	key: "pitch",
	label: "Pitch",
	min: -48,
	max: 48,
	default: 0,
	step: .01,
	unit: "st"
};
/** Footage dial positions, in semitones from 8′ (the written pitch). Lo is an LFO range. */
var ANALOG_RANGE_SEMIS = [
	-72,
	-24,
	-12,
	0,
	12,
	24
];
/** Waveform dial positions → OSC_SHAPE (oscillator.ts). Sine leads, for the articles and the migrated
*  Simple Synth; oscillator 3's third shape is the reverse saw. */
var ANALOG_WAVES = [
	0,
	1,
	2,
	3,
	4,
	5,
	6
];
var ANALOG_WAVES_OSC3 = [
	0,
	1,
	7,
	3,
	4,
	5,
	6
];
var ANALOG_SOURCE_PARAMS = [
	audio("tune", "Tune", -100, 100, 0, .1, "ct"),
	audio("modMix", "Mod mix", 0, 1, 0, .01),
	audio("modWheel", "Mod wheel", 0, 1, 0, .01),
	mode("oscMod", "Osc mod", 0, 1, 0),
	mode("osc3Keys", "Osc 3 keys", 0, 1, 1),
	mode("o1Range", "Osc 1 range", 0, 5, 3),
	mode("o1Wave", "Osc 1 waveform", 0, 6, 3),
	mode("o2Range", "Osc 2 range", 0, 5, 3),
	audio("o2Freq", "Osc 2 frequency", -7, 7, 0, .01, "st"),
	mode("o2Wave", "Osc 2 waveform", 0, 6, 3),
	mode("o2Sync", "Osc 2 sync", 0, 1, 0),
	mode("o3Range", "Osc 3 range", 0, 5, 2),
	audio("o3Freq", "Osc 3 frequency", -7, 7, 0, .01, "st"),
	mode("o3Wave", "Osc 3 waveform", 0, 6, 3),
	audio("o1Level", "Osc 1 level", 0, 1, 1, .01),
	mode("o1On", "Osc 1 on", 0, 1, 1),
	audio("o2Level", "Osc 2 level", 0, 1, .75, .01),
	mode("o2On", "Osc 2 on", 0, 1, 0),
	audio("o3Level", "Osc 3 level", 0, 1, .5, .01),
	mode("o3On", "Osc 3 on", 0, 1, 0),
	audio("ringLevel", "Ring level", 0, 1, .5, .01),
	mode("ringOn", "Ring on", 0, 1, 0),
	mode("ringMode", "Ring / AM", 0, 1, 0),
	audio("noiseLevel", "Noise level", 0, 1, .3, .01),
	mode("noiseOn", "Noise on", 0, 1, 0),
	mode("noiseColor", "Noise colour", 0, 1, 0),
	mode("a440", "A-440", 0, 1, 0)
];
/** The Analog's filter: the core's, without the Comb (its Model D panel's TYPE selector has the four
*  SVF types, and its Modifiers row no room for Damp). */
var ANALOG_FILTER_PARAMS = CORE_FILTER_PARAMS.filter((d) => d.key !== "fDamp").map((d) => d.key === "fType" ? {
	...d,
	max: 3
} : d);
/** Every Analog parameter, in panel order. */
var ANALOG_PARAMS = [
	...ANALOG_SOURCE_PARAMS,
	...ANALOG_FILTER_PARAMS,
	...CORE_ENV_PARAMS,
	...CORE_SHAPER_PARAMS,
	CORE_VOLUME_PARAM,
	...CORE_VOICE_PARAMS
];
/** The key of partial k's level (k = 1…16). Saved in projects: never rename. */
var additiveLevelKey = (k) => `pl${k}`;
/** A core group with this synth's own starting values (the keys and ranges stay the core's). */
var withDefaults = (defs, defaults) => defs.map((d) => d.key in defaults ? {
	...d,
	default: defaults[d.key]
} : d);
/** Every Additive parameter, in panel order. The filter starts nearly open and unswept. */
var ADDITIVE_PARAMS = [
	...[
		...Array.from({ length: 16 }, (_, i) => audio(additiveLevelKey(i + 1), `Partial ${i + 1}`, 0, 1, Math.round(100 / (i + 1)) / 100, .01)),
		audio("spacing", "Spacing", 0, 2, 1, .001),
		audio("oddEven", "Odd/Even", -1, 1, 0, .01),
		audio("damping", "Damping", 0, 1, 0, .01),
		mode("partials", "Partials", 1, 16, 16)
	],
	CORE_FILTER_ON_PARAM,
	...withDefaults(CORE_FILTER_PARAMS, {
		cutoff: 12e3,
		res: .1,
		fEnv: 0
	}),
	...CORE_ENV_PARAMS,
	...CORE_PITCH_ENV_PARAMS,
	...CORE_VOICE_PARAMS,
	...CORE_SHAPER_PARAMS,
	CORE_VOLUME_PARAM,
	CORE_PAN_PARAM
];
/** Warp modes (stored: append only). FM / AM / Ring take the other oscillator as the modulator. */
var WT_WARP = {
	OFF: 0,
	BEND: 1,
	SYNC: 2,
	MIRROR: 3,
	FOLD: 4,
	FM: 5,
	AM: 6,
	RING: 7
};
/** One table oscillator's parameters, keys prefixed `a` or `b`. */
function wtOscParams(o, d) {
	const n = `Osc ${o.toUpperCase()}`;
	return [
		mode(`${o}On`, `${n} on`, 0, 1, d.on),
		mode(`${o}Table`, `${n} table`, 0, 5, d.table),
		audio(`${o}Pos`, `${n} position`, 0, 1, d.pos, .001),
		mode(`${o}Semi`, `${n} semi`, -24, 24, 0),
		audio(`${o}Fine`, `${n} fine`, -100, 100, d.fine, .1, "ct"),
		audio(`${o}Level`, `${n} level`, 0, 1, d.level, .001),
		mode(`${o}BL`, `${n} band-limit`, 0, 1, 1),
		mode(`${o}Warp`, `${n} warp`, 0, 7, d.warp),
		audio(`${o}WarpAmt`, `${n} warp amount`, 0, 1, d.warpAmt, .001),
		audio(`${o}WarpRes`, `${n} warp reso`, 1, 8, d.warpRes, .01, "×")
	];
}
/** Every Wavetable parameter, in panel order. Its defaults are the Morph Pad the device opens with. */
var WAVETABLE_PARAMS = [
	...[
		...wtOscParams("a", {
			on: 1,
			table: 0,
			pos: .38,
			fine: 0,
			level: 1,
			warp: WT_WARP.BEND,
			warpAmt: .2,
			warpRes: 2
		}),
		...wtOscParams("b", {
			on: 1,
			table: 1,
			pos: 0,
			fine: 7,
			level: .708,
			warp: WT_WARP.OFF,
			warpAmt: 0,
			warpRes: 1
		}),
		mode("subOn", "Sub on", 0, 1, 1),
		mode("subShape", "Sub shape", 0, 2, 0),
		mode("subOct", "Sub octave", 0, 1, 0),
		audio("subLevel", "Sub level", 0, 1, .5, .001),
		audio("subPan", "Sub pan", -1, 1, 0, .01),
		mode("aDest", "Osc A route", 0, 3, 0),
		mode("bDest", "Osc B route", 0, 3, 0),
		mode("subDest", "Sub route", 0, 3, 0),
		mode("combine", "Combine", 0, WT_COMBINE_NAMES.length - 1, WT_COMBINE.MIX),
		audio("blend", "Combine blend", 0, 1, .5, .001)
	],
	CORE_FILTER_ON_PARAM,
	...withDefaults(CORE_FILTER_PARAMS, {
		fSlope: 0,
		cutoff: 3e3,
		res: .15,
		fEnv: 1.5,
		fKey: .5
	}),
	...CORE_FILTER2_PARAMS,
	...withDefaults(CORE_ENV_PARAMS, {
		aA: .7,
		aD: 1.2,
		aS: .75,
		aR: 2,
		aVel: .2,
		fA: .4,
		fD: 1.5,
		fS: .4,
		fR: 2,
		fVel: 0
	}),
	...CORE_PITCH_ENV_PARAMS,
	...withDefaults(CORE_VOICE_PARAMS, {
		voices: 8,
		unison: 5,
		detune: 15,
		spread: .8
	}),
	...CORE_SHAPER_PARAMS,
	{
		...CORE_VOLUME_PARAM,
		default: .398
	},
	CORE_PAN_PARAM
];
/** Every Physical parameter, in panel order. The amp has only Release and Vel: the resonator makes
*  the decay (sources/physical.ts pins the rest of the amp envelope). */
var PHYSICAL_PARAMS = [
	...[
		mode("exType", "Exciter", 0, 2, 0),
		audio("exLen", "Length", 5e-4, .03, .002, 1e-4, "s", "log"),
		audio("exStiff", "Stiffness", 0, 1, .7, .01),
		audio("exLevel", "Level", -24, 6, 0, .1, "dB"),
		mode("resType", "Resonator", 0, 1, 0),
		mode("structure", "Structure", 0, 4, 1),
		audio("decay", "Decay", .05, 30, 1.5, .001, "s", "log"),
		audio("bright", "Bright", 0, 1, .6, .01),
		audio("damping", "Damping", 0, 1, .4, .01),
		audio("position", "Position", 0, 1, .3, .01)
	],
	CORE_FILTER_ON_PARAM,
	...withDefaults(CORE_FILTER_PARAMS, {
		fSlope: 0,
		cutoff: 14e3,
		res: 0,
		fEnv: 0,
		fKey: .5
	}),
	...withDefaults(CORE_ENV_PARAMS.filter((d) => d.key === "aR" || d.key === "aVel"), {
		aR: .25,
		aVel: .7
	}),
	...withDefaults(CORE_VOICE_PARAMS, {
		detune: 0,
		spread: .3
	}),
	...CORE_SHAPER_PARAMS,
	withDefaults([CORE_VOLUME_PARAM], { volume: .5 })[0],
	CORE_PAN_PARAM
];
/** One operator's parameters: frequency (ratio, or fixed Hz), level, velocity, key scaling, ADSR. */
function fmOperatorParams(n, level) {
	return [
		mode(`op${n}Mode`, `Op ${n} frequency mode`, 0, 1, 0),
		audio(`op${n}Ratio`, `Op ${n} ratio`, .5, 32, 1, .01, "×", "log"),
		audio(`op${n}Fixed`, `Op ${n} fixed frequency`, 1, 1e4, 440, .1, "Hz", "log"),
		audio(`op${n}Level`, `Op ${n} level`, 0, 1, level, .001),
		audio(`op${n}Vel`, `Op ${n} velocity`, 0, 1, n === 1 ? .3 : .5, .01),
		audio(`op${n}Key`, `Op ${n} key scaling`, 0, 1, 0, .01),
		audio(`op${n}A`, `Op ${n} attack`, .001, 10, .002, .001, "s", "log"),
		audio(`op${n}D`, `Op ${n} decay`, 0, 10, n === 1 ? 1.5 : .8, .001, "s", 3),
		audio(`op${n}S`, `Op ${n} sustain`, 0, 1, n === 1 ? .7 : .4, .01),
		audio(`op${n}R`, `Op ${n} release`, .001, 10, .4, .001, "s", "log")
	];
}
/** Every FM parameter, in panel order. The filter starts bypassed and wide open; its envelope has no
*  panel of its own (the Env knob uses the core's filter envelope at its defaults, and the Mod panel
*  can reach it). The operators' envelopes are the FM's amplitude (no core amp envelope). */
var FM_PARAMS = [
	...[
		mode("algo", "Algorithm", 0, 7, 0),
		audio("fb", "Op 4 feedback", 0, 4, 0, .01),
		...fmOperatorParams(1, 1),
		...fmOperatorParams(2, .2),
		...fmOperatorParams(3, 0),
		...fmOperatorParams(4, 0)
	],
	{
		...CORE_FILTER_ON_PARAM,
		default: 0
	},
	...withDefaults(CORE_FILTER_PARAMS, {
		fSlope: 0,
		cutoff: 2e4,
		res: 0,
		fEnv: 0
	}),
	...CORE_ENV_PARAMS.filter((d) => d.key.startsWith("f")),
	...withDefaults(CORE_VOICE_PARAMS, {
		voices: 12,
		detune: 0,
		spread: 0
	}),
	...CORE_SHAPER_PARAMS,
	CORE_VOLUME_PARAM,
	CORE_PAN_PARAM
];
/** The "grains per voice" choices (the window select's second half). */
var GRANULAR_GRAIN_COUNTS = [
	8,
	16,
	24,
	32
];
/** The synth engines the worklet can run, and their parameter tables. A new synth adds a row here
*  (and a source in ./sources). */
var SYNTH_ENGINE_PARAMS = {
	analog: ANALOG_PARAMS,
	additive: ADDITIVE_PARAMS,
	wavetable: WAVETABLE_PARAMS,
	physical: PHYSICAL_PARAMS,
	fm: FM_PARAMS,
	granular: [
		...[
			audio("gPos", "Position", 0, 1, .3, .001),
			audio("gSize", "Grain size", .005, 1, .08, .001, "s", "log"),
			audio("gDensity", "Density", 1, 200, 24, .1, "/s", "log"),
			audio("gSpeed", "Speed", -2, 2, 1, .01, "×"),
			audio("gRStart", "Random start", 0, 1, 0, .001, "s", 3),
			audio("gRSize", "Random size", 0, .5, 0, .001, "s", 3),
			audio("gRPitch", "Random pitch", 0, 24, 0, .01, "st", 2),
			audio("gRPan", "Random pan", 0, 1, 0, .01),
			mode("gWindow", "Window", 0, 5, 0),
			mode("gMax", "Grains per voice", 1, 32, 24)
		],
		CORE_FILTER_ON_PARAM,
		...withDefaults(CORE_FILTER_PARAMS, {
			fSlope: 0,
			cutoff: 6e3,
			res: .1,
			fEnv: 0
		}),
		...withDefaults(CORE_ENV_PARAMS, {
			aA: .4,
			aD: .5,
			aS: .85,
			aR: 1.5,
			aVel: .3
		}),
		...CORE_PITCH_ENV_PARAMS,
		CORE_VOLUME_PARAM,
		CORE_PAN_PARAM,
		...withDefaults(CORE_VOICE_PARAMS, {
			voices: 6,
			detune: 0,
			spread: .4
		}),
		...CORE_SHAPER_PARAMS
	],
	...DRUM_ENGINE_PARAMS
};
/** The AudioParams of an engine's node: its `audio` parameters plus the modulation-only pitch. */
function engineAudioParams(engine) {
	return [...(SYNTH_ENGINE_PARAMS[engine] ?? []).filter((d) => d.kind === "audio").map((d) => ({
		name: d.key,
		defaultValue: d.default,
		minValue: d.min,
		maxValue: d.max
	})), {
		name: CORE_PITCH_MOD.key,
		defaultValue: 0,
		minValue: CORE_PITCH_MOD.min,
		maxValue: CORE_PITCH_MOD.max
	}];
}
var Envelope = class {
	level = 0;
	stage = 0;
	/** Seconds spent in the current stage, counted per `next`: back to 0 at a gate, when the attack
	*  hands over to the decay, at the release, and when the envelope goes idle. */
	time = 0;
	peak = 1;
	releaseStep = 0;
	sr;
	constructor(sampleRate) {
		this.sr = sampleRate;
	}
	/** Start (or restart, from the current level — no click) the attack toward `peak`. */
	gate(peak) {
		this.peak = peak;
		this.stage = 1;
		this.time = 0;
	}
	/** The peak the last gate aims for (the amp envelope's carries the note's velocity). */
	get peakLevel() {
		return this.peak;
	}
	/** Begin the release from the current level. */
	release(releaseSec) {
		if (this.stage === 0 || this.stage === 3) return;
		this.stage = 3;
		this.time = 0;
		this.releaseStep = this.level / Math.max(1, Math.max(.001, releaseSec) * this.sr);
	}
	/** Silence now (a voice handed to a new note without a fade is restarted with `gate` instead). */
	kill() {
		this.stage = 0;
		this.level = 0;
		this.time = 0;
	}
	get active() {
		return this.stage !== 0;
	}
	/** Advance one sample and return the level. */
	next(t) {
		switch (this.stage) {
			case 1: {
				const attack = Math.max(.001, t.attack);
				this.level += (this.peak - this.level) * (1 - Math.exp(-3 / (attack * this.sr)));
				this.time += 1 / this.sr;
				if (this.time >= attack) {
					this.stage = 2;
					this.time = 0;
				}
				return this.level;
			}
			case 2: {
				const target = this.peak * Math.min(1, Math.max(0, t.sustain));
				if (t.decay <= 0) this.level = target;
				else this.level += (target - this.level) * (1 - Math.exp(-3 / (t.decay * this.sr)));
				this.time += 1 / this.sr;
				return this.level;
			}
			case 3:
				this.level -= this.releaseStep;
				this.time += 1 / this.sr;
				if (this.level <= 0) {
					this.level = 0;
					this.stage = 0;
					this.time = 0;
				}
				return this.level;
			default: return 0;
		}
	}
};
//#endregion
//#region src/worklets/lib/synth/noise.ts
/** A 32-bit xorshift generator, uniform in −1…1. */
var Noise = class {
	s = 2654435769;
	/** Pink-filter state (Paul Kellet's economy filter). */
	b0 = 0;
	b1 = 0;
	b2 = 0;
	seed(seed) {
		this.s = seed >>> 0 || 2654435769;
		this.b0 = this.b1 = this.b2 = 0;
	}
	white() {
		let s = this.s;
		s ^= s << 13;
		s >>>= 0;
		s ^= s >>> 17;
		s ^= s << 5;
		s >>>= 0;
		this.s = s;
		return s / 4294967296 * 2 - 1;
	}
	/** Pink (−3 dB/octave), scaled to about white's level. */
	pink() {
		const w = this.white();
		this.b0 = .99765 * this.b0 + w * .099046;
		this.b1 = .963 * this.b1 + w * .2965164;
		this.b2 = .57 * this.b2 + w * 1.0526913;
		return (this.b0 + this.b1 + this.b2 + w * .1848) * .22;
	}
};
/** A stable 32-bit hash of a few integers (the seed of a voice's noise and start phases). */
function hashSeed(...parts) {
	let h = 2166136261;
	for (const p of parts) {
		h ^= Math.round(p) & 4294967295;
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h >>> 0;
}
/** Chebyshev polynomial T_n(x), |x| ≤ 1. */
function chebyshev(n, x) {
	let t0 = 1, t1 = x;
	if (n === 0) return 1;
	for (let i = 1; i < n; i++) {
		const t2 = 2 * x * t1 - t0;
		t0 = t1;
		t1 = t2;
	}
	return t1;
}
/** Triangle fold: identity on −1…1, then reflected back at each edge. */
function fold$1(u) {
	const m = ((u + 1) % 4 + 4) % 4;
	return 1 - Math.abs(m - 2);
}
/** Shape one sample: `drive` scales the signal into the curve. */
function shape(mode, x, drive) {
	if (mode === 0) return x;
	const u = x * drive;
	switch (mode) {
		case 1: return Math.tanh(u);
		case 2: return u > 1 ? 1 : u < -1 ? -1 : u;
		case 3: return fold$1(u);
		default: return chebyshev(mode - 4 + 2, u > 1 ? 1 : u < -1 ? -1 : u);
	}
}
/** Where each field sits in one voice's row of a `voiceActivity` snapshot (see `voiceActivity`). */
var VOICE_ROW = {
	slot: 0,
	pan: 1,
	width: 2,
	level: 3,
	amp: 4,
	filter: 7,
	pitch: 10,
	/** The source's part (SynthSource.voiceInfo): its read position, then its own envelopes. */
	source: 13,
	/** After the source's part (added 2026-10-19 for the voice-lifespan strip): the key the voice
	*  plays, 1 while a key (or the pedal) holds it, and 1 when its note took the voice from another
	*  note that was still sounding (a steal). */
	key: 26,
	gated: 27,
	stolen: 28
};
/** Within the source's part: the read position, then SOURCE_ENVELOPES envelopes from this offset. */
var SOURCE_ROW = {
	read: 0,
	envelopes: 1
};
/** Floats per voice in a `voiceActivity` snapshot (29). */
var VOICE_ACTIVITY_STRIDE = VOICE_ROW.stolen + 1;
/** One envelope's stage, level ÷ peak and seconds in the stage, at `out[o..o+3)`. */
function writeEnvelope(out, o, e) {
	const peak = e.peakLevel;
	out[o] = e.stage;
	out[o + 1] = e.stage === 0 ? 0 : peak > 0 ? Math.max(0, e.level / peak) : 0;
	out[o + 2] = e.time;
}
var midiHz = (n) => 440 * Math.pow(2, (n - 69) / 12);
var clampInt$1 = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
/** Samples between filter-coefficient updates (the cutoff follows its envelope at this rate). */
var COEF_EVERY$1 = 8;
var VoiceCore = class {
	/** Current parameter values (audio params refreshed each block, modes when they change). */
	p;
	sampleRate;
	source;
	voices = [];
	queue = [];
	order = 0;
	/** Last key played, for poly glide. NaN before the first note. */
	lastKey = NaN;
	/** Mono/legato: keys held, oldest first. */
	held = [];
	bend = /* @__PURE__ */ new Float64Array(16);
	wheel = /* @__PURE__ */ new Float64Array(16);
	sustain = /* @__PURE__ */ new Uint8Array(16);
	chanGain = (/* @__PURE__ */ new Float64Array(16)).fill(1);
	chanGainTarget = (/* @__PURE__ */ new Float64Array(16)).fill(1);
	pitchBuf;
	/** Each sample's glided note (no bend, pitch envelope or modulation): what the filters' key
	*  tracking follows, so a gliding note's cutoff glides with it. */
	trackBuf;
	memberBuf;
	memberBufR;
	vL;
	vR;
	mono;
	sideBuf;
	/** Routed rendering: a member's buses, and the voice's buses per channel (ROUTES each). */
	memberBus;
	busL;
	busR;
	/** This block's routes (SynthSource.routes; 1 << ROUTE_F1 for a source without them). */
	routeMask = 1;
	/** This block's voice-signal route (SynthSource.voiceSignal), null for none. */
	side = null;
	volume = NaN;
	pan = NaN;
	a440Phase = 0;
	/** Exact output of the last block, for tests: active voice count. */
	activeVoices = 0;
	/** Per-voice modulation (VoiceModulationHook), set by the worklet while a routing plays per voice. */
	voiceMod = null;
	/** The block's first absolute frame and the span applying events now: where a gate or release lands. */
	blockFrame = 0;
	spanAt = 0;
	constructor(sampleRate, source, params, maxBlock = 128) {
		this.sampleRate = sampleRate;
		this.source = source;
		this.p = {
			...source.fixed,
			...params
		};
		this.pitchBuf = new Float32Array(maxBlock);
		this.trackBuf = new Float32Array(maxBlock);
		this.memberBuf = new Float32Array(maxBlock);
		this.memberBufR = new Float32Array(maxBlock);
		this.vL = new Float32Array(maxBlock);
		this.vR = new Float32Array(maxBlock);
		this.mono = new Float32Array(maxBlock);
		this.sideBuf = new Float32Array(maxBlock);
		const buses = () => Array.from({ length: 4 }, () => new Float32Array(maxBlock));
		this.memberBus = buses();
		this.busL = buses();
		this.busR = buses();
		for (let i = 0; i < 32; i++) {
			const members = [];
			for (let u = 0; u < 8; u++) members.push(source.createMember(sampleRate));
			this.voices.push({
				active: false,
				gated: false,
				key: 60,
				pitch: 60,
				velocity: 0,
				channel: 0,
				id: 0,
				order: 0,
				members,
				memberCount: 1,
				amp: new Envelope(sampleRate),
				fenv: new Envelope(sampleRate),
				penv: new Envelope(sampleRate),
				filterL: new VoiceFilter(sampleRate),
				filterR: new VoiceFilter(sampleRate),
				filter2L: new VoiceFilter(sampleRate),
				filter2R: new VoiceFilter(sampleRate),
				stereo: false,
				ampPeak: 1,
				fenvScale: 1,
				stolen: false,
				slot: i
			});
		}
		if (Math.round(this.num("fType", 0)) === 4) for (const v of this.voices) {
			v.filterL.ensureComb();
			v.filterR.ensureComb();
		}
		if (Math.round(this.num("f2Type", 0)) === 4 && this.num("f2On", 0) >= .5) for (const v of this.voices) {
			v.filter2L.ensureComb();
			v.filter2R.ensureComb();
		}
	}
	/** The slots sounding now (per-voice modulation's dots). */
	activeSlots() {
		const out = [];
		for (const v of this.voices) if (v.active) out.push(v.slot);
		return out;
	}
	/** Set parameter values (any subset). */
	set(values) {
		for (const k in values) {
			const v = values[k];
			if (typeof v === "number" && Number.isFinite(v)) this.p[k] = v;
		}
	}
	/** Queue an event (kept in time order; equal times keep arrival order). */
	push(e) {
		let i = this.queue.length;
		while (i > 0 && this.queue[i - 1].t > e.t) i--;
		this.queue.splice(i, 0, e);
	}
	get pending() {
		return this.queue.length;
	}
	num(key, def) {
		const v = this.p[key];
		return typeof v === "number" && Number.isFinite(v) ? v : def;
	}
	apply(e) {
		const ch = clampInt$1(e.ch, -1, 15);
		switch (e.kind) {
			case 1:
				if (e.b <= 0) this.noteOff(e.a, Math.max(0, ch), e.id);
				else this.noteOn(e.a, e.b, Math.max(0, ch), e.id);
				break;
			case 2: {
				const c = Math.max(0, ch);
				if (this.sustain[c]) this.pedalHeld.push({
					key: e.a,
					ch: c,
					id: e.id
				});
				else this.noteOff(e.a, c, e.id);
				break;
			}
			case 3:
				this.allOff(ch);
				break;
			case 4:
				this.bend[Math.max(0, ch)] = (Math.max(0, Math.min(16383, e.a)) - 8192) / 8192;
				break;
			case 5: this.cc(e.a, e.b, Math.max(0, ch));
		}
	}
	cc(n, v, ch) {
		if (n === 1) this.wheel[ch] = Math.max(0, Math.min(127, v)) / 127;
		else if (n === 7 || n === 11) this.chanGainTarget[ch] = .35 + .65 * (Math.max(0, Math.min(127, v)) / 127);
		else if (n === 64) {
			const down = v >= 64;
			if (this.sustain[ch] && !down) {
				this.sustain[ch] = 0;
				const offs = this.pedalHeld.filter((o) => o.ch === ch);
				this.pedalHeld = this.pedalHeld.filter((o) => o.ch !== ch);
				for (const o of offs) this.noteOff(o.key, o.ch, o.id);
			} else this.sustain[ch] = down ? 1 : 0;
		} else if (n === 120 || n === 123) this.allOff(ch);
	}
	/** Note-offs the sustain pedal is holding. */
	pedalHeld = [];
	voiceMode() {
		return clampInt$1(this.num("voiceMode", 0), 0, 2);
	}
	unisonCount() {
		return clampInt$1(this.num("unison", 1), 1, 8);
	}
	/** Polyphony after the member cap. */
	polyphony() {
		if (this.voiceMode() !== 0) return 1;
		return Math.max(1, Math.min(clampInt$1(this.num("voices", 8), 1, 32), Math.floor(64 / this.unisonCount())));
	}
	gate(v, key, vel, ch, id, retrigger, glideFrom) {
		const p = this.p;
		const members = this.unisonCount();
		const vel01 = Math.max(0, Math.min(127, vel)) / 127;
		const aVel = Math.max(0, Math.min(1, this.num("aVel", 1)));
		const fVel = Math.max(0, Math.min(1, this.num("fVel", 0)));
		const wasActive = v.active;
		v.active = true;
		v.gated = true;
		v.key = key;
		v.velocity = vel;
		v.channel = ch;
		v.id = id;
		v.order = ++this.order;
		v.pitch = Number.isFinite(glideFrom) && this.num("glide", 0) > 0 ? glideFrom : key;
		v.ampPeak = this.source.ownsAmp ? 1 : 1 - aVel + aVel * vel01;
		v.fenvScale = 1 - fVel + fVel * vel01;
		if (retrigger) this.voiceMod?.gate(v.slot, key, vel01, this.blockFrame + this.spanAt);
		if (retrigger) {
			if (this.source.ownsAmp ? !wasActive : !v.amp.active) {
				v.filterL.reset();
				v.filterR.reset();
				v.filter2L.reset();
				v.filter2R.reset();
			}
			if (!this.source.ownsAmp) v.amp.gate(v.ampPeak);
			v.fenv.gate(1);
			v.penv.gate(1);
			v.memberCount = members;
			for (let u = 0; u < members; u++) this.source.noteOn(v.members[u], hashSeed(key, vel, u), true, u, members, p);
		} else for (let u = 0; u < v.memberCount; u++) this.source.noteOn(v.members[u], hashSeed(key, vel, u), false, u, v.memberCount, p);
		this.lastKey = key;
	}
	releaseVoice(v) {
		v.gated = false;
		this.voiceMod?.release(v.slot, this.blockFrame + this.spanAt);
		if (this.source.ownsAmp) for (let u = 0; u < v.memberCount; u++) this.source.noteOff?.(v.members[u]);
		const decayRel = this.num("decayRel", 0) >= .5;
		v.amp.release(decayRel ? this.num("aD", .3) : this.num("aR", .3));
		v.fenv.release(decayRel ? this.num("fD", .3) : this.num("fR", .3));
		v.penv.release(.001);
	}
	noteOn(key, vel, ch, id) {
		const mode = this.voiceMode();
		if (mode !== 0) {
			const v = this.voices[0];
			const overlapping = this.held.length > 0 && v.active && v.gated;
			this.held.push({
				key,
				vel,
				ch,
				id
			});
			const legato = mode === 2 && overlapping;
			const from = mode === 1 ? v.active ? v.pitch : this.lastKey : legato ? v.pitch : NaN;
			if (legato) {
				v.key = key;
				v.id = id;
				v.channel = ch;
				v.order = ++this.order;
				this.lastKey = key;
				return;
			}
			this.gate(v, key, vel, ch, id, true, from);
			v.stolen = false;
			return;
		}
		const limit = this.polyphony();
		let free = null;
		let active = 0;
		for (let i = 0; i < 32; i++) {
			const v = this.voices[i];
			if (v.active) active++;
			else if (!free && i < limit) free = v;
		}
		if (!free || active >= limit) free = this.steal(limit);
		const stolen = free.active;
		this.gate(free, key, vel, ch, id, true, this.lastKey);
		free.stolen = stolen;
	}
	/** The voice a new note takes when none is free: the quietest releasing one, else the oldest. */
	steal(limit) {
		let quietest = null;
		let oldest = null;
		for (let i = 0; i < limit; i++) {
			const v = this.voices[i];
			if (!v.active) return v;
			if (!v.gated && (!quietest || v.amp.level < quietest.amp.level)) quietest = v;
			if (!oldest || v.order < oldest.order) oldest = v;
		}
		return quietest ?? oldest ?? this.voices[0];
	}
	noteOff(key, ch, id) {
		const mode = this.voiceMode();
		if (mode !== 0) {
			const idx = id ? this.held.findIndex((h) => h.id === id) : this.held.findIndex((h) => h.key === key && h.ch === ch);
			if (idx < 0) return;
			this.held.splice(idx, 1);
			const v = this.voices[0];
			if (!v.active || !v.gated) return;
			if (!(id ? v.id === id : v.key === key && v.channel === ch)) return;
			const back = this.held[this.held.length - 1];
			if (back) {
				if (mode === 2) {
					v.key = back.key;
					v.id = back.id;
					v.channel = back.ch;
					this.lastKey = back.key;
				} else this.gate(v, back.key, back.vel, back.ch, back.id, true, v.pitch);
				return;
			}
			this.releaseVoice(v);
			return;
		}
		let best = null;
		for (const v of this.voices) {
			if (!v.active || !v.gated) continue;
			if (id) {
				if (v.id !== id) continue;
				if (v.channel !== ch) return;
			} else if (v.key !== key || v.channel !== ch) continue;
			if (!best || v.order < best.order) best = v;
		}
		if (best) this.releaseVoice(best);
	}
	allOff(ch) {
		if (ch < 0) {
			this.sustain.fill(0);
			this.pedalHeld = [];
		} else {
			this.sustain[ch] = 0;
			this.pedalHeld = this.pedalHeld.filter((o) => o.ch !== ch);
		}
		for (let i = this.held.length - 1; i >= 0; i--) if (ch < 0 || this.held[i].ch === ch) this.held.splice(i, 1);
		for (const v of this.voices) if (v.active && v.gated && (ch < 0 || v.channel === ch)) this.releaseVoice(v);
	}
	/**
	* Render one block. `now` is the block's start in context seconds; events due before its end are
	* applied at their sample. `pre` (optional) receives the mono pre-filter tap.
	*/
	process(outL, outR, n, now, pre) {
		outL.fill(0, 0, n);
		outR.fill(0, 0, n);
		if (pre) pre.fill(0, 0, n);
		this.source.prepare?.(this.p);
		this.side = this.source.renderVoiceSignal ? this.source.voiceSignal?.() ?? null : null;
		this.routeMask = this.source.renderRouted ? this.source.routes?.() ?? 1 : 1;
		const mod = this.voiceMod;
		this.blockFrame = Math.round(now * this.sampleRate);
		let i0 = 0;
		while (i0 < n) {
			let i1 = n;
			this.spanAt = i0;
			while (this.queue.length) {
				const e = this.queue[0];
				const at = Math.round((e.t - now) * this.sampleRate);
				if (at > i0) {
					i1 = Math.min(n, at);
					break;
				}
				this.queue.shift();
				this.apply(e);
			}
			if (mod) {
				const f = this.blockFrame + i0;
				i1 = Math.min(i1, i0 + (Math.floor(f / 32) + 1) * 32 - f);
				mod.render(f, i1 - i0);
			}
			if (i1 > i0) this.renderSpan(outL, outR, pre, i0, i1);
			i0 = i1;
		}
		this.finish(outL, outR, n);
	}
	renderSpan(outL, outR, pre, i0, i1) {
		const p = this.p;
		const sr = this.sampleRate;
		const glide = Math.max(0, this.num("glide", 0));
		const glideK = glide > 0 ? 1 - Math.exp(-3 / (glide * sr)) : 1;
		const bendRange = Math.max(0, this.num("bend", 2));
		const pitchMod = this.num("pitch", 0);
		const pAmt = this.num("pAmt", 0);
		const detune = Math.max(0, this.num("detune", 0)) / 100;
		const spread = Math.max(0, Math.min(1, this.num("spread", 0)));
		const shaperMode = clampInt$1(this.num("shaper", 0), 0, 7);
		const drive = Math.max(.01, this.num("drive", 1));
		const cutoff = this.num("cutoff", 2e4);
		const res = this.num("res", 0);
		const fEnvAmt = this.num("fEnv", 0);
		const fKey = this.num("fKey", 0);
		const fType = clampInt$1(this.num("fType", 0), 0, 4);
		const poles24 = this.num("fSlope", 0) >= .5;
		const fDamp = this.num("fDamp", COMB_DAMP_DEFAULT);
		const filterOn = this.num("fOn", 1) >= .5;
		const ownsAmp = this.source.ownsAmp === true;
		const decayRel = this.num("decayRel", 0) >= .5;
		const ampT = {
			attack: this.num("aA", .005),
			decay: this.num("aD", .1),
			sustain: this.num("aS", .7),
			release: decayRel ? this.num("aD", .1) : this.num("aR", .3)
		};
		const fT = {
			attack: this.num("fA", .005),
			decay: this.num("fD", .1),
			sustain: this.num("fS", 0),
			release: decayRel ? this.num("fD", .1) : this.num("fR", .3)
		};
		const pT = {
			attack: this.num("pA", .001),
			decay: this.num("pD", .15),
			sustain: 0,
			release: .001
		};
		const pitch = this.pitchBuf, track = this.trackBuf, mbuf = this.memberBuf, mbufR = this.memberBufR, vL = this.vL, vR = this.vR, mono = this.mono;
		const renderStereo = this.source.renderStereo;
		mono.fill(0, i0, i1);
		const side0 = this.side;
		const routed = this.num("f2On", 0) >= .5 || (this.routeMask & -2) !== 0 || side0 !== null && side0.dest !== 0 && side0.dest !== 3;
		let count = 0;
		for (const v of this.voices) {
			if (!v.active) continue;
			count++;
			if (routed) {
				this.renderRoutedVoice(v, outL, outR, pre, i0, i1, glideK, bendRange, pitchMod, pAmt, pT, fT, ampT);
				continue;
			}
			const ch = v.channel;
			const vm = this.voiceMod;
			const vPitch = vm ? pitchMod + vm.pitch(v.slot) : pitchMod;
			const vCutoff = vm ? vm.cutoff(v.slot, cutoff) : cutoff, vRes = vm ? vm.res(v.slot, res) : res;
			const vGain = vm ? vm.amp(v.slot) : 1;
			const bendSemis = this.bend[ch] * bendRange;
			const wheel = Math.max(this.num("modWheel", 0), this.wheel[ch]);
			for (let i = i0; i < i1; i++) {
				v.pitch += (v.key - v.pitch) * glideK;
				track[i] = v.pitch;
				const pe = v.penv.next(pT) * pAmt;
				pitch[i] = v.pitch + bendSemis + pe + vPitch;
			}
			const members = v.memberCount;
			const side = this.side;
			const sideIn = side !== null && side.dest !== 3;
			const stereo = members > 1 || sideIn || !!renderStereo;
			if (stereo && !v.stereo) v.filterR.reset();
			v.stereo = stereo;
			vL.fill(0, i0, i1);
			if (stereo) vR.fill(0, i0, i1);
			const norm = 1 / Math.sqrt(members);
			for (let u = 0; u < members; u++) {
				const r = {
					pitch,
					detune: members > 1 ? detune * (u / (members - 1) - .5) : 0,
					key: v.key,
					wheel,
					velocity: v.velocity / 127,
					p,
					sampleRate: sr
				};
				if (renderStereo) renderStereo.call(this.source, v.members[u], r, mbuf, mbufR, i0, i1);
				else this.source.render(v.members[u], r, mbuf, i0, i1);
				if (!stereo) for (let i = i0; i < i1; i++) vL[i] += mbuf[i];
				else {
					const pos = members > 1 ? spread * (u / (members - 1) * 2 - 1) : 0;
					const gl = Math.min(1, 1 - pos) * norm, gr = Math.min(1, 1 + pos) * norm;
					const right = renderStereo ? mbufR : mbuf;
					for (let i = i0; i < i1; i++) {
						vL[i] += mbuf[i] * gl;
						vR[i] += right[i] * gr;
					}
				}
			}
			const sbuf = this.sideBuf;
			const sgl = side ? Math.min(1, 1 - side.pan) : 0, sgr = side ? Math.min(1, 1 + side.pan) : 0;
			if (side) {
				this.source.renderVoiceSignal(v.members[0], {
					pitch,
					detune: 0,
					key: v.key,
					wheel,
					velocity: v.velocity / 127,
					p,
					sampleRate: sr
				}, sbuf, i0, i1);
				if (sideIn) for (let i = i0; i < i1; i++) {
					vL[i] += sbuf[i] * sgl;
					vR[i] += sbuf[i] * sgr;
				}
			}
			const sideOut = side !== null && side.dest === 3;
			v.filterL.mode = fType;
			v.filterR.mode = fType;
			v.filterL.poles24 = poles24;
			v.filterR.poles24 = poles24;
			v.filterL.damp = fDamp;
			v.filterR.damp = fDamp;
			const keyPerSemi = fKey / 12;
			const cg = this.chanGain;
			for (let i = i0; i < i1; i++) {
				if ((i - i0) % COEF_EVERY$1 === 0) {
					const fe = v.fenv.next(fT);
					if (filterOn) {
						const hz = vCutoff * Math.pow(2, fEnvAmt * fe * v.fenvScale + keyPerSemi * (track[i] - 60));
						v.filterL.set(hz, vRes);
						if (stereo) v.filterR.set(hz, vRes);
					}
				} else v.fenv.next(fT);
				const a = (ownsAmp ? 1 : v.amp.next(ampT)) * cg[ch] * vGain;
				let xl = vL[i];
				if (shaperMode !== 0) xl = shape(shaperMode, xl, drive);
				const yl = filterOn ? v.filterL.tick(xl) : xl;
				if (stereo) {
					let xr = vR[i];
					if (shaperMode !== 0) xr = shape(shaperMode, xr, drive);
					const yr = filterOn ? v.filterR.tick(xr) : xr;
					outL[i] += yl * a;
					outR[i] += yr * a;
					if (pre) pre[i] += (xl + xr) * .5 * a;
				} else {
					mono[i] += yl * a;
					if (pre) pre[i] += xl * a;
				}
				if (sideOut) {
					outL[i] += sbuf[i] * sgl * a;
					outR[i] += sbuf[i] * sgr * a;
				}
			}
			if (!v.gated && (ownsAmp ? !this.membersSounding(v) : !v.amp.active)) v.active = false;
		}
		for (let i = i0; i < i1; i++) {
			outL[i] += mono[i];
			outR[i] += mono[i];
		}
		this.activeVoices = count;
	}
	/**
	* One voice through the routed path: each member's signal split by route (or all at Filter 1), the
	* voice signal at its own route; then per channel the Shaper on each filter's input, Filter 1 and
	* Filter 2 in series or side by side (a filter switched off passes its input), the direct signals
	* added after them, all under the amp envelope. Pitch and envelopes run as in the plain path.
	*/
	renderRoutedVoice(v, outL, outR, pre, i0, i1, glideK, bendRange, pitchMod, pAmt, pT, fT, ampT) {
		const p = this.p;
		const sr = this.sampleRate;
		const vm = this.voiceMod;
		const vPitch = vm ? pitchMod + vm.pitch(v.slot) : pitchMod, vGain = vm ? vm.amp(v.slot) : 1;
		const pitch = this.pitchBuf, track = this.trackBuf, mbuf = this.memberBuf, mbufR = this.memberBufR, mono = this.mono;
		const ch = v.channel;
		const bendSemis = this.bend[ch] * bendRange;
		const wheel = Math.max(this.num("modWheel", 0), this.wheel[ch]);
		for (let i = i0; i < i1; i++) {
			v.pitch += (v.key - v.pitch) * glideK;
			track[i] = v.pitch;
			const pe = v.penv.next(pT) * pAmt;
			pitch[i] = v.pitch + bendSemis + pe + vPitch;
		}
		const detune = Math.max(0, this.num("detune", 0)) / 100;
		const spread = Math.max(0, Math.min(1, this.num("spread", 0)));
		const shaperMode = clampInt$1(this.num("shaper", 0), 0, 7);
		const shaping = shaperMode !== 0;
		const drive = Math.max(.01, this.num("drive", 1));
		const filterOn = this.num("fOn", 1) >= .5;
		const f2On = this.num("f2On", 0) >= .5;
		const parallel = this.num("fRoute", 0) >= .5;
		const ownsAmp = this.source.ownsAmp === true;
		const side = this.side;
		const sideDirect = side !== null && side.dest === 3;
		const routedSource = this.source.renderRouted !== void 0 && this.routeMask !== 1;
		const srcMask = routedSource ? this.routeMask : 1;
		const mask = srcMask | (side && !sideDirect ? 1 << side.dest : 0);
		const hasF1 = (mask & 1) !== 0, hasF2 = (mask & 2) !== 0;
		const hasBoth = (mask & 4) !== 0, hasDirect = (mask & 8) !== 0;
		const in1 = hasF1 || hasBoth;
		const in2 = hasF2 || parallel && hasBoth;
		const stereo = v.memberCount > 1 || side !== null && !sideDirect || !!this.source.renderStereo;
		if (stereo && !v.stereo) {
			v.filterR.reset();
			v.filter2R.reset();
		}
		v.stereo = stereo;
		const bL = this.busL, bR = this.busR, mb = this.memberBus;
		for (let r = 0; r < 4; r++) if (mask & 1 << r) {
			bL[r].fill(0, i0, i1);
			if (stereo) bR[r].fill(0, i0, i1);
		}
		const members = v.memberCount;
		const norm = 1 / Math.sqrt(members);
		for (let u = 0; u < members; u++) {
			const rr = {
				pitch,
				detune: members > 1 ? detune * (u / (members - 1) - .5) : 0,
				key: v.key,
				wheel,
				velocity: v.velocity / 127,
				p,
				sampleRate: sr
			};
			const pos = members > 1 ? spread * (u / (members - 1) * 2 - 1) : 0;
			const gl = Math.min(1, 1 - pos) * norm, gr = Math.min(1, 1 + pos) * norm;
			if (routedSource) {
				this.source.renderRouted(v.members[u], rr, mb, i0, i1);
				for (let r = 0; r < 4; r++) {
					if (!(srcMask & 1 << r)) continue;
					const src = mb[r], dl = bL[r], dr = bR[r];
					if (stereo) for (let i = i0; i < i1; i++) {
						dl[i] += src[i] * gl;
						dr[i] += src[i] * gr;
					}
					else for (let i = i0; i < i1; i++) dl[i] += src[i];
				}
			} else {
				const dl = bL[0], dr = bR[0];
				if (this.source.renderStereo) {
					this.source.renderStereo(v.members[u], rr, mbuf, mbufR, i0, i1);
					for (let i = i0; i < i1; i++) {
						dl[i] += mbuf[i] * gl;
						dr[i] += mbufR[i] * gr;
					}
				} else {
					this.source.render(v.members[u], rr, mbuf, i0, i1);
					if (stereo) for (let i = i0; i < i1; i++) {
						dl[i] += mbuf[i] * gl;
						dr[i] += mbuf[i] * gr;
					}
					else for (let i = i0; i < i1; i++) dl[i] += mbuf[i];
				}
			}
		}
		const sbuf = this.sideBuf;
		const sgl = side ? Math.min(1, 1 - side.pan) : 0, sgr = side ? Math.min(1, 1 + side.pan) : 0;
		if (side) {
			this.source.renderVoiceSignal(v.members[0], {
				pitch,
				detune: 0,
				key: v.key,
				wheel,
				velocity: v.velocity / 127,
				p,
				sampleRate: sr
			}, sbuf, i0, i1);
			if (!sideDirect) {
				const dl = bL[side.dest], dr = bR[side.dest];
				for (let i = i0; i < i1; i++) {
					dl[i] += sbuf[i] * sgl;
					dr[i] += sbuf[i] * sgr;
				}
			}
		}
		const F1L = v.filterL, F1R = v.filterR, F2L = v.filter2L, F2R = v.filter2R;
		const fType = clampInt$1(this.num("fType", 0), 0, 4), f2Type = clampInt$1(this.num("f2Type", 0), 0, 4);
		const poles24 = this.num("fSlope", 0) >= .5, poles24b = this.num("f2Slope", 0) >= .5;
		const fDamp = this.num("fDamp", COMB_DAMP_DEFAULT), f2Damp = this.num("f2Damp", COMB_DAMP_DEFAULT);
		F1L.mode = fType;
		F1R.mode = fType;
		F1L.poles24 = poles24;
		F1R.poles24 = poles24;
		F1L.damp = fDamp;
		F1R.damp = fDamp;
		F2L.mode = f2Type;
		F2R.mode = f2Type;
		F2L.poles24 = poles24b;
		F2R.poles24 = poles24b;
		F2L.damp = f2Damp;
		F2R.damp = f2Damp;
		const cutoff = vm ? vm.cutoff(v.slot, this.num("cutoff", 2e4)) : this.num("cutoff", 2e4), res = vm ? vm.res(v.slot, this.num("res", 0)) : this.num("res", 0);
		const fEnvAmt = this.num("fEnv", 0);
		const cutoff2 = this.num("cutoff2", 2e4), res2 = this.num("res2", 0), fEnvAmt2 = this.num("f2Env", 0);
		const keyPerSemi = this.num("fKey", 0) / 12, keyPerSemi2 = this.num("f2Key", 0) / 12;
		const cg = this.chanGain;
		for (let i = i0; i < i1; i++) {
			if ((i - i0) % COEF_EVERY$1 === 0) {
				const fe = v.fenv.next(fT) * v.fenvScale;
				const tr = track[i] - 60;
				if (filterOn) {
					const hz = cutoff * Math.pow(2, fEnvAmt * fe + keyPerSemi * tr);
					F1L.set(hz, res);
					if (stereo) F1R.set(hz, res);
				}
				if (f2On) {
					const hz = cutoff2 * Math.pow(2, fEnvAmt2 * fe + keyPerSemi2 * tr);
					F2L.set(hz, res2);
					if (stereo) F2R.set(hz, res2);
				}
			} else v.fenv.next(fT);
			const a = (ownsAmp ? 1 : v.amp.next(ampT)) * cg[ch] * vGain;
			for (let c = 0; c < (stereo ? 2 : 1); c++) {
				const b = c === 0 ? bL : bR;
				const both = hasBoth ? b[2][i] : 0;
				let x1 = 0, x2 = 0;
				if (in1) {
					x1 = (hasF1 ? b[0][i] : 0) + both;
					if (shaping) x1 = shape(shaperMode, x1, drive);
				}
				if (in2) {
					x2 = (hasF2 ? b[1][i] : 0) + (parallel ? both : 0);
					if (shaping) x2 = shape(shaperMode, x2, drive);
				}
				const f1 = c === 0 ? F1L : F1R, f2 = c === 0 ? F2L : F2R;
				const y1 = filterOn ? f1.tick(x1) : x1;
				let y = parallel ? y1 + (f2On ? f2.tick(x2) : x2) : f2On ? f2.tick(y1 + x2) : y1 + x2;
				if (hasDirect) y += b[3][i];
				if (!stereo) {
					mono[i] += y * a;
					if (pre) pre[i] += (x1 + x2) * a;
				} else if (c === 0) {
					outL[i] += y * a;
					if (pre) pre[i] += (x1 + x2) * .5 * a;
				} else {
					outR[i] += y * a;
					if (pre) pre[i] += (x1 + x2) * .5 * a;
				}
			}
			if (sideDirect) {
				outL[i] += sbuf[i] * sgl * a;
				outR[i] += sbuf[i] * sgr * a;
			}
		}
		if (!v.gated && (ownsAmp ? !this.membersSounding(v) : !v.amp.active)) v.active = false;
	}
	/** With an `ownsAmp` source: whether any of the voice's members still makes sound. */
	membersSounding(v) {
		const sounding = this.source.sounding;
		if (!sounding) return false;
		for (let u = 0; u < v.memberCount; u++) if (sounding.call(this.source, v.members[u])) return true;
		return false;
	}
	/** Volume, pan, channel-gain smoothing and the A-440 tone, over the whole block. */
	finish(outL, outR, n) {
		const vol = Math.max(0, this.num("volume", .7));
		const pan = Math.max(-1, Math.min(1, this.num("pan", 0)));
		if (Number.isNaN(this.volume)) this.volume = vol;
		if (Number.isNaN(this.pan)) this.pan = pan;
		const k = 1 - Math.exp(-1 / (.01 * this.sampleRate));
		const a440 = this.num("a440", 0) >= .5;
		const step = 440 / this.sampleRate;
		for (let i = 0; i < n; i++) {
			this.volume += (vol - this.volume) * k;
			this.pan += (pan - this.pan) * k;
			const gl = Math.min(1, 1 - this.pan) * this.volume, gr = Math.min(1, 1 + this.pan) * this.volume;
			let l = outL[i] * gl, r = outR[i] * gr;
			if (a440) {
				const s = .25 * Math.sin(2 * Math.PI * this.a440Phase);
				this.a440Phase += step;
				if (this.a440Phase >= 1) this.a440Phase -= 1;
				l += s;
				r += s;
			}
			outL[i] = l;
			outR[i] = r;
		}
		if (!a440) this.a440Phase = 0;
		const kc = 1 - Math.exp(-n / (.02 * this.sampleRate));
		for (let c = 0; c < 16; c++) this.chanGain[c] += (this.chanGainTarget[c] - this.chanGain[c]) * kc;
	}
	/** The voice count new notes are allotted: 1 in Mono and Legato, else Voices after the member cap.
	*  (Voices above a just-lowered limit may still be finishing their release.) */
	get voiceLimit() {
		return this.polyphony();
	}
	/** Whether any voice is sounding (held, or still in its release). */
	get sounding() {
		for (let i = 0; i < 32; i++) if (this.voices[i].active) return true;
		return false;
	}
	/**
	* The sounding voices as of the end of the last block, written into `out` (at least
	* MAX_VOICES × VOICE_ACTIVITY_STRIDE floats), VOICE_ACTIVITY_STRIDE floats each, in slot order, at
	* the VOICE_ROW offsets:
	*   slot   the voice's index (0..MAX_VOICES−1; always 0 in Mono and Legato);
	*   pan    the centre of the voice on the L–R field, −1..1: the device's (smoothed) Pan, since the
	*          unison members sit symmetrically about it;
	*   width  how far the outermost unison members sit from that centre, 0..1 (Spread with two or
	*          more members, else 0). The members are at pan ± width, before the balance law;
	*   level  the amp envelope's level 0..1 (velocity included). A source that shapes its own
	*          loudness (`ownsAmp`: the FM) has no such level: 1 while held, 0.5 in its release;
	*   amp, filter, pitch
	*          the core's three envelopes, VOICE_ENV_FLOATS each: stage (ENV_IDLE, ENV_ATTACK, ENV_DECAY,
	*          which runs on into the held sustain, or ENV_RELEASE), level ÷ the envelope's peak (the
	*          amp's carries the velocity, divided out here; above 1 when a softer note re-gates a
	*          louder voice), and seconds in that stage. An envelope that was never gated (an
	*          `ownsAmp` source's amp) or has finished is ENV_IDLE, level 0;
	*   source the source's part (VOICE_SOURCE_FLOATS, SynthSource.voiceInfo): its read position 0..1
	*          and its own envelopes, NaN where the source has none;
	*   key, gated, stolen
	*          the key the voice plays; 1 while a key or the pedal holds it (0 in its release); 1 when
	*          its note took the voice from a note still sounding (stealing: all voices were busy).
	* Returns how many voices were written. Allocation-free.
	*/
	voiceActivity(out) {
		const spread = Math.max(0, Math.min(1, this.num("spread", 0)));
		const pan = Number.isNaN(this.pan) ? Math.max(-1, Math.min(1, this.num("pan", 0))) : this.pan;
		const ownsAmp = this.source.ownsAmp === true;
		const info = this.source.voiceInfo;
		let n = 0;
		for (let i = 0; i < 32; i++) {
			const v = this.voices[i];
			if (!v.active) continue;
			const o = n * VOICE_ACTIVITY_STRIDE;
			out[o + VOICE_ROW.slot] = i;
			out[o + VOICE_ROW.pan] = pan;
			out[o + VOICE_ROW.width] = v.memberCount > 1 ? spread : 0;
			out[o + VOICE_ROW.level] = ownsAmp ? v.gated ? 1 : .5 : Math.max(0, Math.min(1, v.amp.level));
			writeEnvelope(out, o + VOICE_ROW.amp, v.amp);
			writeEnvelope(out, o + VOICE_ROW.filter, v.fenv);
			writeEnvelope(out, o + VOICE_ROW.pitch, v.penv);
			const so = o + VOICE_ROW.source;
			out.fill(NaN, so, so + 13);
			if (info) info.call(this.source, v.members[0], this.p, out, so);
			out[o + VOICE_ROW.key] = v.key;
			out[o + VOICE_ROW.gated] = v.gated ? 1 : 0;
			out[o + VOICE_ROW.stolen] = v.stolen ? 1 : 0;
			n++;
		}
		return n;
	}
	/** Silence everything at once (a reset). */
	panic() {
		for (const v of this.voices) {
			v.active = false;
			v.gated = false;
			v.stereo = false;
			v.amp.kill();
			v.fenv.kill();
			v.penv.kill();
			v.filterL.reset();
			v.filterR.reset();
			v.filter2L.reset();
			v.filter2R.reset();
			v.stolen = false;
		}
		this.held.length = 0;
		this.queue.length = 0;
		this.pedalHeld = [];
		this.sustain.fill(0);
	}
	/** Midi-to-Hz, exported for sources. */
	static hz = midiHz;
};
/** Where the band-limit fade starts, as a fraction of Nyquist. */
var NYQUIST_FADE_START = .9;
/** The level scale: Saw (1/k) has the band-limited saw's harmonic amplitudes. */
var ADDITIVE_LEVEL_SCALE = 2 / Math.PI;
var TABLE_SIZE$1 = 4096;
/** One sine cycle plus a guard point, for linear interpolation (error below −140 dB). */
var SINE$1 = (() => {
	const t = /* @__PURE__ */ new Float32Array(4097);
	for (let i = 0; i <= TABLE_SIZE$1; i++) t[i] = Math.sin(2 * Math.PI * i / TABLE_SIZE$1);
	return t;
})();
var clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
/** The odd/even balance's gain on partial k (1-based). The fundamental always sounds. */
function oddEvenGain(k, balance) {
	if (k === 1) return 1;
	const b = Math.max(-1, Math.min(1, balance));
	return k % 2 === 1 ? Math.min(1, 1 - b) : Math.min(1, 1 + b);
}
/** Partial k's frequency as a multiple of the note's (1-based k). */
var partialRatio = (k, spacing) => 1 + (k - 1) * spacing;
/** How many partials sound per member: the Partials setting, within the CPU cap at the configured
*  voice and unison counts. */
function additivePartialCount(p) {
	const partials = clampInt(p.partials ?? 16, 1, 16);
	const unison = clampInt(p.unison ?? 1, 1, 8);
	const poly = clampInt(p.voiceMode ?? 0, 0, 2) === 0 ? Math.max(1, Math.min(clampInt(p.voices ?? 8, 1, 32), Math.floor(64 / unison))) : 1;
	return Math.max(1, Math.min(partials, Math.floor(512 / (poly * unison))));
}
/** The band-limit weight of a partial moving `inc` cycles per sample (Nyquist is 0.5). */
function nyquistWeight(inc) {
	const top = .5, start = .5 * NYQUIST_FADE_START;
	if (inc >= top) return 0;
	if (inc <= start) return 1;
	return (top - inc) / .04999999999999999;
}
function createAdditiveSource() {
	let count = 16;
	let sr = 48e3;
	const level = /* @__PURE__ */ new Float64Array(16);
	const ratio = /* @__PURE__ */ new Float64Array(16);
	const dampStep = /* @__PURE__ */ new Float64Array(16);
	return {
		createMember(sampleRate) {
			sr = sampleRate;
			return {
				phase: /* @__PURE__ */ new Float64Array(16),
				damp: (/* @__PURE__ */ new Float64Array(16)).fill(1)
			};
		},
		prepare(p) {
			count = additivePartialCount(p);
			const spacing = Math.max(0, p.spacing ?? 1);
			const balance = p.oddEven ?? 0;
			const d = Math.max(0, Math.min(1, p.damping ?? 0));
			const rate = 16 * d * d;
			for (let j = 0; j < 16; j++) {
				const k = j + 1;
				const lv = Math.max(0, Math.min(1, p[additiveLevelKey(k)] ?? 0));
				level[j] = j < count ? lv * oddEvenGain(k, balance) * ADDITIVE_LEVEL_SCALE : 0;
				ratio[j] = partialRatio(k, spacing);
				dampStep[j] = Math.exp(-(rate * j) / sr);
			}
		},
		noteOn(m, seed, retrigger, member) {
			if (!retrigger) return;
			m.damp.fill(1);
			let s = seed >>> 0 || 1;
			for (let j = 0; j < 16; j++) {
				if (member === 0) {
					m.phase[j] = 0;
					continue;
				}
				s = Math.imul(s, 1664525) + 1013904223 >>> 0;
				m.phase[j] = s / 4294967296;
			}
		},
		render(m, r, out, i0, i1) {
			const n = count;
			const ph = m.phase, damp = m.damp;
			const k440 = 440 / r.sampleRate;
			const det = r.detune;
			for (let i = i0; i < i1; i++) {
				const dt = k440 * Math.pow(2, (r.pitch[i] + det - 69) / 12);
				let sum = 0;
				for (let j = 0; j < n; j++) {
					const inc = dt * ratio[j];
					let x = ph[j] + inc;
					x -= Math.floor(x);
					ph[j] = x;
					const g = level[j] * damp[j];
					damp[j] *= dampStep[j];
					if (g === 0) continue;
					const w = nyquistWeight(inc);
					if (w === 0) continue;
					const pos = x * TABLE_SIZE$1;
					const idx = pos | 0;
					const frac = pos - idx;
					const a = SINE$1[idx];
					sum += g * w * (a + (SINE$1[idx + 1] - a) * frac);
				}
				out[i] = sum;
			}
		}
	};
}
//#endregion
//#region src/worklets/lib/synth/oscillator.ts
/** The shapes an oscillator can draw. Indices are stable: they are stored in saved projects. */
var OSC_SHAPE = {
	SINE: 0,
	TRIANGLE: 1,
	/** The 1970 mono synth's "triangle-sawtooth": half a triangle, half a ramp (a shark fin). */
	TRISAW: 2,
	SAW: 3,
	SQUARE: 4,
	/** Pulse at 30 % duty. */
	WIDE: 5,
	/** Pulse at 12 % duty. */
	NARROW: 6,
	/** A falling ramp (oscillator 3's second shape on the 1970 synth). */
	REVSAW: 7,
	/** Pulse at the oscillator's own `width` (0.01–0.99). */
	PULSE: 8
};
var PULSE_WIDTH = {
	[OSC_SHAPE.SQUARE]: .5,
	[OSC_SHAPE.WIDE]: .3,
	[OSC_SHAPE.NARROW]: .12
};
var TWO_PI = Math.PI * 2;
/** Naive (aliasing) value of a shape at phase 0..1. Pulses are DC-free: a 30 % pulse sits at
*  +1.4 / −0.6, not ±1, so every shape centres on zero before the shaper and the filter. */
function naiveShape(shape, phase, width) {
	switch (shape) {
		case OSC_SHAPE.SINE: return Math.sin(TWO_PI * phase);
		case OSC_SHAPE.TRIANGLE: return phase < .5 ? 4 * phase - 1 : 3 - 4 * phase;
		case OSC_SHAPE.TRISAW: return .5 * ((phase < .5 ? 4 * phase - 1 : 3 - 4 * phase) + (2 * phase - 1));
		case OSC_SHAPE.SAW: return 2 * phase - 1;
		case OSC_SHAPE.REVSAW: return 1 - 2 * phase;
		default: {
			const w = shapeWidth(shape, width);
			return (phase < w ? 1 : -1) - (2 * w - 1);
		}
	}
}
function shapeWidth(shape, width) {
	const fixed = PULSE_WIDTH[shape];
	return fixed !== void 0 ? fixed : Math.min(.99, Math.max(.01, width));
}
function edgesOf(shape, width) {
	switch (shape) {
		case OSC_SHAPE.SINE: return [];
		case OSC_SHAPE.TRIANGLE: return [{
			at: 0,
			jump: 0,
			slope: 8
		}, {
			at: .5,
			jump: 0,
			slope: -8
		}];
		case OSC_SHAPE.TRISAW: return [{
			at: 0,
			jump: -1,
			slope: 4
		}, {
			at: .5,
			jump: 0,
			slope: -4
		}];
		case OSC_SHAPE.SAW: return [{
			at: 0,
			jump: -2,
			slope: 0
		}];
		case OSC_SHAPE.REVSAW: return [{
			at: 0,
			jump: 2,
			slope: 0
		}];
		default: return [{
			at: 0,
			jump: 2,
			slope: 0
		}, {
			at: shapeWidth(shape, width),
			jump: -2,
			slope: 0
		}];
	}
}
/** A band-limited phase oscillator. `step` advances one sample and returns the previous sample
*  (see the file comment); `wrapAgo` then reports whether, and how long ago, this sample's phase
*  wrapped — what a hard-synced slave needs from its master. */
var Oscillator = class {
	phase = 0;
	shape = OSC_SHAPE.SAW;
	width = .5;
	/** Samples since this step's wrap (0 ≤ d < 1), or −1 if the phase did not wrap this step. */
	wrapAgo = -1;
	prev = 0;
	cur = 0;
	edges = edgesOf(OSC_SHAPE.SAW, .5);
	edgeKey = "";
	/** Start the cycle over at `phase`, silent history (a new note). */
	reset(phase = 0) {
		this.phase = phase - Math.floor(phase);
		this.prev = 0;
		this.cur = naiveShape(this.shape, this.phase, this.width);
		this.wrapAgo = -1;
	}
	setShape(shape, width = this.width) {
		this.shape = shape;
		this.width = width;
		const key = `${shape}:${shape === OSC_SHAPE.PULSE ? width : ""}`;
		if (key !== this.edgeKey) {
			this.edges = edgesOf(shape, width);
			this.edgeKey = key;
		}
	}
	/** Add the residuals of every edge crossed between phases `from` (exclusive) and `to`
	*  (inclusive), `to` ≤ from + 1 with no wrap inside; `agoAtTo` is how many samples ago `to` was. */
	crossEdges(from, to, dt, agoAtTo) {
		for (const e of this.edges) {
			const at = e.at === 0 ? 1 : e.at;
			if (at > from && at <= to) this.residual(agoAtTo + (to - at) / dt, e.jump, e.slope * dt);
		}
	}
	/** A jump of `jump` and a slope change of `slopePerSample`, `d` samples before the current
	*  sample (0 ≤ d < 1): the polyBLEP / polyBLAMP residuals for the sample before and this one. */
	residual(d, jump, slopePerSample) {
		if (d < 0 || d >= 1) return;
		if (jump !== 0) {
			this.prev += jump * .5 * d * d;
			this.cur -= jump * .5 * (1 - d) * (1 - d);
		}
		if (slopePerSample !== 0) {
			this.prev += slopePerSample * d * d * d / 6;
			const e = 1 - d;
			this.cur += slopePerSample * e * e * e / 6;
		}
	}
	/**
	* Advance one sample at `dt` cycles per sample and return the previous sample.
	* `syncAgo` ≥ 0: the master wrapped that many samples ago, so this cycle restarts there.
	*/
	step(dt, syncAgo = -1) {
		const out = this.prev;
		this.prev = this.cur;
		this.cur = 0;
		dt = Math.min(.45, Math.max(0, dt));
		const from = this.phase;
		this.wrapAgo = -1;
		let phase;
		if (syncAgo >= 0 && syncAgo < 1) {
			const before = from + (1 - syncAgo) * dt;
			if (before >= 1) {
				this.crossEdges(from, 1, dt, syncAgo + (before - 1) / dt);
				this.crossEdges(0, before - 1, dt, syncAgo);
			} else this.crossEdges(from, before, dt, syncAgo);
			const pre = naiveShape(this.shape, before - Math.floor(before), this.width);
			const post = naiveShape(this.shape, 0, this.width);
			this.residual(syncAgo, post - pre, 0);
			phase = syncAgo * dt;
			this.crossEdges(0, phase, dt, 0);
			this.wrapAgo = syncAgo;
		} else {
			phase = from + dt;
			if (phase >= 1) {
				phase -= 1;
				this.crossEdges(from, 1, dt, phase / dt);
				this.crossEdges(0, phase, dt, 0);
				this.wrapAgo = dt > 0 ? phase / dt : 0;
			} else this.crossEdges(from, phase, dt, 0);
		}
		this.phase = phase;
		this.cur += naiveShape(this.shape, phase, this.width);
		return out;
	}
};
//#endregion
//#region src/worklets/lib/synth/sources/analog.ts
/** The key oscillator 3 sits at when it ignores the keyboard (middle C). */
var OSC3_FIXED_KEY = 60;
var rangeSemis = (i) => ANALOG_RANGE_SEMIS[Math.max(0, Math.min(5, Math.round(i)))] ?? 0;
var waveOf = (table, i) => table[Math.max(0, Math.min(table.length - 1, Math.round(i)))] ?? OSC_SHAPE.SAW;
function createAnalogSource() {
	let r1 = 0, r2 = 0, r3 = 0, w1 = OSC_SHAPE.SAW, w2 = OSC_SHAPE.SAW, w3 = OSC_SHAPE.SAW;
	let sync = false, keys3 = true, oscMod = false;
	let on1 = true, on2 = false, on3 = false, onRing = false, onNoise = false, am = false, pink = false;
	return {
		createMember() {
			return {
				o1: new Oscillator(),
				o2: new Oscillator(),
				o3: new Oscillator(),
				noise: new Noise(),
				last3: 0
			};
		},
		prepare(p) {
			r1 = rangeSemis(p.o1Range);
			r2 = rangeSemis(p.o2Range);
			r3 = rangeSemis(p.o3Range);
			w1 = waveOf(ANALOG_WAVES, p.o1Wave);
			w2 = waveOf(ANALOG_WAVES, p.o2Wave);
			w3 = waveOf(ANALOG_WAVES_OSC3, p.o3Wave);
			sync = p.o2Sync >= .5;
			keys3 = (p.osc3Keys ?? 1) >= .5;
			oscMod = p.oscMod >= .5;
			on1 = (p.o1On ?? 1) >= .5;
			on2 = p.o2On >= .5;
			on3 = p.o3On >= .5;
			onRing = p.ringOn >= .5;
			onNoise = p.noiseOn >= .5;
			am = p.ringMode >= .5;
			pink = p.noiseColor >= .5;
		},
		noteOn(m, seed, retrigger, member) {
			m.noise.seed(seed);
			if (!retrigger) return;
			const ph = (k) => member === 0 ? 0 : (seed >>> k * 8 & 255) / 256;
			m.o1.setShape(w1);
			m.o2.setShape(w2);
			m.o3.setShape(w3);
			m.o1.reset(ph(0));
			m.o2.reset(ph(1));
			m.o3.reset(ph(2));
			m.last3 = 0;
		},
		render(m, r, out, i0, i1) {
			const p = r.p;
			const sr = r.sampleRate;
			m.o1.setShape(w1);
			m.o2.setShape(w2);
			m.o3.setShape(w3);
			const tune = (p.tune ?? 0) / 100;
			const f2 = p.o2Freq ?? 0, f3 = p.o3Freq ?? 0;
			const l1 = on1 ? p.o1Level ?? 1 : 0;
			const l2 = on2 ? p.o2Level ?? 0 : 0;
			const l3 = on3 ? p.o3Level ?? 0 : 0;
			const lr = onRing ? p.ringLevel ?? 0 : 0;
			const ln = onNoise ? p.noiseLevel ?? 0 : 0;
			const modMix = Math.max(0, Math.min(1, p.modMix ?? 0));
			const modDepth = oscMod ? r.wheel * 12 : 0;
			const det = r.detune;
			const k = 440 / sr;
			const m1 = Math.pow(2, r1 / 12), m2 = Math.pow(2, (r2 + f2) / 12), m3 = Math.pow(2, (r3 + f3) / 12);
			const dt3Fixed = k * Math.pow(2, (OSC3_FIXED_KEY + tune - 69) / 12) * m3;
			for (let i = i0; i < i1; i++) {
				const nz = pink ? m.noise.pink() : m.noise.white();
				const mod = modDepth !== 0 ? ((1 - modMix) * m.last3 + modMix * nz) * modDepth : 0;
				const key = k * Math.pow(2, (r.pitch[i] + det + tune - 69) / 12);
				const modded = mod !== 0 ? key * Math.pow(2, mod / 12) : key;
				const dt1 = modded * m1;
				const dt2 = modded * m2;
				const dt3 = keys3 ? key * m3 : dt3Fixed;
				const s1 = m.o1.step(dt1);
				const s2 = m.o2.step(dt2, sync ? m.o1.wrapAgo : -1);
				const s3 = m.o3.step(dt3);
				m.last3 = s3;
				const ring = am ? s1 * (.5 + .5 * s2) : s1 * s2;
				out[i] = l1 * s1 + l2 * s2 + l3 * s3 + lr * ring + ln * nz;
			}
		}
	};
}
//#endregion
//#region src/worklets/lib/synth/fmAlgorithms.ts
var FM_ALGORITHMS = [
	{
		label: "Algorithm 1: series 4, 3, 2, 1",
		edges: [
			[4, 3],
			[3, 2],
			[2, 1]
		],
		carriers: [1],
		pos: [
			[16, 32],
			[16, 22],
			[16, 12],
			[16, 2]
		]
	},
	{
		label: "Algorithm 2: 3 and 4 into 2 into 1",
		edges: [
			[3, 2],
			[4, 2],
			[2, 1]
		],
		carriers: [1],
		pos: [
			[16, 32],
			[16, 20],
			[6, 6],
			[26, 6]
		]
	},
	{
		label: "Algorithm 3: 4 into 3 into 1, and 2 into 1",
		edges: [
			[4, 3],
			[3, 1],
			[2, 1]
		],
		carriers: [1],
		pos: [
			[16, 32],
			[27, 18],
			[6, 18],
			[6, 4]
		]
	},
	{
		label: "Algorithm 4: two stacks",
		edges: [[2, 1], [4, 3]],
		carriers: [1, 3],
		pos: [
			[7, 30],
			[7, 14],
			[25, 30],
			[25, 14]
		]
	},
	{
		label: "Algorithm 5: one into three",
		edges: [
			[4, 1],
			[4, 2],
			[4, 3]
		],
		carriers: [
			1,
			2,
			3
		],
		pos: [
			[3, 30],
			[16, 30],
			[29, 30],
			[16, 10]
		]
	},
	{
		label: "Algorithm 6: three into one",
		edges: [
			[2, 1],
			[3, 1],
			[4, 1]
		],
		carriers: [1],
		pos: [
			[16, 30],
			[3, 12],
			[16, 12],
			[29, 12]
		]
	},
	{
		label: "Algorithm 7: one stack plus two carriers",
		edges: [[4, 3]],
		carriers: [
			1,
			2,
			3
		],
		pos: [
			[3, 30],
			[14, 30],
			[26, 30],
			[26, 12]
		]
	},
	{
		label: "Algorithm 8: all carriers",
		edges: [],
		carriers: [
			1,
			2,
			3,
			4
		],
		pos: [
			[1, 30],
			[11, 30],
			[21, 30],
			[31, 30]
		]
	}
];
var fmAlgorithm = (i) => FM_ALGORITHMS[Math.max(0, Math.min(FM_ALGORITHMS.length - 1, Math.round(i)))] ?? FM_ALGORITHMS[0];
/** Bitmask (bit n−1 = operator n) of the operators that modulate operator `op`. */
function fmInputMask(alg, op) {
	let m = 0;
	for (const [from, to] of alg.edges) if (to === op) m |= 1 << from - 1;
	return m;
}
//#endregion
//#region src/worklets/lib/synth/sources/fm.ts
var TABLE_SIZE = 4096;
var SINE = /* @__PURE__ */ new Float32Array(4097);
for (let i = 0; i <= TABLE_SIZE; i++) SINE[i] = Math.sin(2 * Math.PI * i / TABLE_SIZE);
/** sin(2π·x) for any x (cycles). */
function sinCycles(x) {
	const p = (x - Math.floor(x)) * TABLE_SIZE;
	const i = p | 0;
	const t = p - i;
	return SINE[i] + (SINE[i + 1] - SINE[i]) * t;
}
var INV_2PI = 1 / (2 * Math.PI);
/** Each operator's parameter keys, built once (render reads them every block, allocation-free). */
var KEYS = [
	1,
	2,
	3,
	4
].map((n) => ({
	mode: `op${n}Mode`,
	ratio: `op${n}Ratio`,
	fixed: `op${n}Fixed`,
	level: `op${n}Level`,
	vel: `op${n}Vel`,
	key: `op${n}Key`,
	a: `op${n}A`,
	d: `op${n}D`,
	s: `op${n}S`,
	r: `op${n}R`
}));
function createFmSource() {
	let carrierMask = 1;
	let carrierGain = 1;
	const inputs = /* @__PURE__ */ new Int32Array(4);
	const fixed = /* @__PURE__ */ new Uint8Array(4);
	const times = [
		0,
		1,
		2,
		3
	].map(() => ({
		attack: .002,
		decay: .8,
		sustain: .5,
		release: .4
	}));
	const gain = /* @__PURE__ */ new Float64Array(4);
	const ratio = /* @__PURE__ */ new Float64Array(4);
	const fixedHz = /* @__PURE__ */ new Float64Array(4);
	return {
		ownsAmp: true,
		createMember(sampleRate) {
			return {
				phase: /* @__PURE__ */ new Float64Array(4),
				env: [
					0,
					1,
					2,
					3
				].map(() => new Envelope(sampleRate)),
				fb1: 0,
				fb2: 0,
				release: (/* @__PURE__ */ new Float64Array(4)).fill(.4),
				timeScale: (/* @__PURE__ */ new Float64Array(4)).fill(1)
			};
		},
		prepare(p) {
			const alg = fmAlgorithm(p.algo ?? 0);
			carrierMask = 0;
			for (const c of alg.carriers) carrierMask |= 1 << c - 1;
			carrierGain = 1 / alg.carriers.length;
			for (let j = 0; j < 4; j++) {
				inputs[j] = fmInputMask(alg, j + 1);
				fixed[j] = (p[KEYS[j].mode] ?? 0) >= .5 ? 1 : 0;
			}
		},
		noteOn(m, seed, retrigger, member) {
			if (!retrigger) return;
			for (let j = 0; j < 4; j++) m.phase[j] = member === 0 ? 0 : (seed >>> j * 8 & 255) / 256;
			m.fb1 = 0;
			m.fb2 = 0;
			for (let j = 0; j < 4; j++) m.env[j].gate(1);
		},
		noteOff(m) {
			for (let j = 0; j < 4; j++) m.env[j].release(m.release[j]);
		},
		voiceInfo(m, _p, out, o) {
			for (let j = 0; j < 4; j++) {
				const e = m.env[j], q = o + SOURCE_ROW.envelopes + j * 3;
				out[q] = e.stage;
				out[q + 1] = e.stage === 0 ? 0 : e.level;
				out[q + 2] = e.time / m.timeScale[j];
			}
		},
		sounding(m) {
			for (let j = 0; j < 4; j++) if (carrierMask & 1 << j && m.env[j].active) return true;
			return false;
		},
		render(m, r, out, i0, i1) {
			const p = r.p;
			const sr = r.sampleRate;
			const vel = r.velocity;
			const keyOct = (r.key - 60) / 12;
			for (let j = 0; j < 4; j++) {
				const k = KEYS[j];
				const isCarrier = (carrierMask & 1 << j) !== 0;
				const velAmt = Math.max(0, Math.min(1, p[k.vel] ?? 0));
				const level = Math.max(0, Math.min(1, p[k.level] ?? 0)) * (1 - velAmt + velAmt * vel);
				gain[j] = isCarrier ? level * carrierGain : level * 10;
				ratio[j] = Math.max(0, p[k.ratio] ?? 1);
				fixedHz[j] = Math.max(0, p[k.fixed] ?? 440);
				const scale = Math.pow(2, -Math.max(0, Math.min(1, p[k.key] ?? 0)) * keyOct);
				const t = times[j];
				t.attack = (p[k.a] ?? .002) * scale;
				t.decay = (p[k.d] ?? .8) * scale;
				t.sustain = p[k.s] ?? .5;
				t.release = (p[k.r] ?? .4) * scale;
				m.release[j] = t.release;
				m.timeScale[j] = scale;
			}
			const fb = Math.max(0, Math.min(4, p.fb ?? 0));
			const detRatio = Math.pow(2, r.detune / 12);
			const inv = 1 / sr;
			const ph = m.phase, env = m.env;
			const in1 = inputs[0], in2 = inputs[1], in3 = inputs[2];
			const g1 = gain[0], g2 = gain[1], g3 = gain[2], g4 = gain[3];
			const c1 = carrierMask & 1, c2 = carrierMask & 2, c3 = carrierMask & 4, c4 = carrierMask & 8;
			const fx1 = fixedHz[0] * detRatio * inv, fx2 = fixedHz[1] * detRatio * inv, fx3 = fixedHz[2] * detRatio * inv, fx4 = fixedHz[3] * detRatio * inv;
			for (let i = i0; i < i1; i++) {
				const f0 = 440 * Math.pow(2, (r.pitch[i] + r.detune - 69) / 12) * inv;
				const e1 = env[0].next(times[0]), e2 = env[1].next(times[1]), e3 = env[2].next(times[2]), e4 = env[3].next(times[3]);
				const raw4 = sinCycles(ph[3] + fb * .5 * (m.fb1 + m.fb2) * INV_2PI);
				m.fb2 = m.fb1;
				m.fb1 = raw4;
				const op4 = raw4 * e4 * g4;
				const op3 = sinCycles(ph[2] + (in3 & 8 ? op4 : 0) * INV_2PI) * e3 * g3;
				const op2 = sinCycles(ph[1] + ((in2 & 8 ? op4 : 0) + (in2 & 4 ? op3 : 0)) * INV_2PI) * e2 * g2;
				const op1 = sinCycles(ph[0] + ((in1 & 8 ? op4 : 0) + (in1 & 4 ? op3 : 0) + (in1 & 2 ? op2 : 0)) * INV_2PI) * e1 * g1;
				out[i] = (c1 ? op1 : 0) + (c2 ? op2 : 0) + (c3 ? op3 : 0) + (c4 ? op4 : 0);
				ph[0] += fixed[0] ? fx1 : f0 * ratio[0];
				ph[1] += fixed[1] ? fx2 : f0 * ratio[1];
				ph[2] += fixed[2] ? fx3 : f0 * ratio[2];
				ph[3] += fixed[3] ? fx4 : f0 * ratio[3];
				if (ph[0] >= 1) ph[0] -= Math.floor(ph[0]);
				if (ph[1] >= 1) ph[1] -= Math.floor(ph[1]);
				if (ph[2] >= 1) ph[2] -= Math.floor(ph[2]);
				if (ph[3] >= 1) ph[3] -= Math.floor(ph[3]);
			}
		}
	};
}
/** Grain slots per member: twice the largest cap, so a slot is always free for a grain that fits. */
var SLOTS = 2 * Math.max(...GRANULAR_GRAIN_COUNTS);
var WINDOW_SIZE = 1024;
/** The Window choices, in the select's order. */
var GRANULAR_WINDOWS = [
	"Hann",
	"Triangle",
	"Tukey",
	"Gauss",
	"Expodec",
	"Rect"
];
/** A window's shape at x in 0..1 (0 at both ends except Rect). */
function windowShape(index, x) {
	const t = Math.max(0, Math.min(1, x));
	switch (index) {
		case 1: return 1 - Math.abs(2 * t - 1);
		case 2: {
			const a = .25;
			if (t < a) return .5 - .5 * Math.cos(Math.PI * t / a);
			if (t > .75) return .5 - .5 * Math.cos(Math.PI * (1 - t) / a);
			return 1;
		}
		case 3: {
			const g0 = Math.exp(-.5 * (.5 / .15) ** 2);
			return Math.max(0, (Math.exp(-.5 * ((t - .5) / .15) ** 2) - g0) / (1 - g0));
		}
		case 4: {
			const e = Math.exp(-6);
			return Math.min(1, t / .01) * Math.max(0, (Math.exp(-6 * t) - e) / (1 - e));
		}
		case 5: return 1;
		default: return .5 - .5 * Math.cos(2 * Math.PI * t);
	}
}
/** Each window as a table (WINDOW_SIZE + 1 points) and its mean (the overlap's expected weight). */
var WINDOW_TABLES = GRANULAR_WINDOWS.map((_, w) => {
	const t = /* @__PURE__ */ new Float32Array(1025);
	for (let i = 0; i <= WINDOW_SIZE; i++) t[i] = windowShape(w, i / WINDOW_SIZE);
	return t;
});
var WINDOW_MEANS = WINDOW_TABLES.map((t) => {
	let s = 0;
	for (let i = 0; i < WINDOW_SIZE; i++) s += (t[i] + t[i + 1]) / 2;
	return s / WINDOW_SIZE;
});
/** The cloud's level for a density (grains/s), size (s) and window: 1/√(expected overlap). */
function granularGain(density, size, window) {
	return 1 / Math.sqrt(Math.max(1, density * size * (WINDOW_MEANS[window] ?? .5)));
}
var clamp$1 = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
var num = (v, def) => typeof v === "number" && Number.isFinite(v) ? v : def;
function createGranularSource() {
	let data = null;
	let rate = 48e3;
	let win = 0;
	let maxGrains = 24;
	let scratch = /* @__PURE__ */ new Float32Array(128);
	const source = {
		get sample() {
			return data ? {
				data,
				rate
			} : null;
		},
		setData(d) {
			const m = d && typeof d === "object" ? d : {};
			const channels = Array.isArray(m.channels) ? m.channels.filter((c) => c instanceof Float32Array) : [];
			source.setSample(channels, typeof m.sampleRate === "number" ? m.sampleRate : 0);
		},
		setSample(channels, sampleRate) {
			const chans = channels.filter((c) => c && c.length > 0);
			if (!chans.length || !(sampleRate > 0)) {
				data = null;
				return;
			}
			const n = Math.min(Math.min(...chans.map((c) => c.length)), Math.floor(30 * sampleRate));
			const mono = new Float32Array(n);
			const k = 1 / chans.length;
			for (const c of chans) for (let i = 0; i < n; i++) mono[i] += c[i] * k;
			data = n >= 2 ? mono : null;
			rate = sampleRate;
		},
		createMember() {
			return {
				rng: new Noise(),
				pos: new Float64Array(SLOTS),
				inc: new Float64Array(SLOTS),
				len: new Int32Array(SLOTS),
				age: new Int32Array(SLOTS),
				gl: new Float32Array(SLOTS),
				gr: new Float32Array(SLOTS),
				on: new Uint8Array(SLOTS),
				next: 0,
				scan: 0
			};
		},
		prepare(p) {
			win = clamp$1(Math.round(num(p.gWindow, 0)), 0, GRANULAR_WINDOWS.length - 1);
			maxGrains = clamp$1(Math.round(num(p.gMax, 24)), 1, SLOTS / 2);
		},
		noteOn(m, seed, retrigger) {
			if (!retrigger) return;
			m.rng.seed(seed);
			m.on.fill(0);
			m.next = 0;
			m.scan = 0;
		},
		renderStereo(m, r, outL, outR, i0, i1) {
			outL.fill(0, i0, i1);
			outR.fill(0, i0, i1);
			const buf = data;
			if (!buf) return;
			const p = r.p;
			const sr = r.sampleRate;
			const len = buf.length;
			const ratio = rate / sr;
			const position = clamp$1(num(p.gPos, .3), 0, 1);
			const size = clamp$1(num(p.gSize, .08), .002, 2);
			const density = clamp$1(num(p.gDensity, 24), .1, 400);
			const speed = clamp$1(num(p.gSpeed, 1), -4, 4);
			const rStart = Math.max(0, num(p.gRStart, 0));
			const rSize = Math.max(0, num(p.gRSize, 0));
			const rPitch = Math.max(0, num(p.gRPitch, 0));
			const rPan = clamp$1(num(p.gRPan, 0), 0, 1);
			const interval = sr / density;
			const dir = speed < 0 ? -1 : 1;
			const step = speed * ratio;
			const gain = granularGain(density, size, win);
			const table = WINDOW_TABLES[win];
			for (let i = i0; i < i1; i++) {
				while (m.next <= 0) {
					m.next += interval;
					const uStart = m.rng.white(), uSize = m.rng.white(), uPitch = m.rng.white(), uPan = m.rng.white();
					let alive = 0, free = -1;
					for (let g = 0; g < SLOTS; g++) if (m.on[g] && m.len[g] - m.age[g] > i - i0) alive++;
					else if (free < 0 && !m.on[g]) free = g;
					if (alive >= maxGrains || free < 0) continue;
					const n = Math.max(2, Math.round(Math.max(.002, size + rSize * uSize) * sr));
					const inc = dir * ratio * Math.pow(2, (r.pitch[i] + r.detune - 60 + rPitch * uPitch) / 12);
					let start = position * len + m.scan + rStart * rate * uStart - inc * n / 2;
					start = (start % len + len) % len;
					const pan = rPan * uPan;
					m.pos[free] = start;
					m.inc[free] = inc;
					m.len[free] = n;
					m.age[free] = -(i - i0);
					m.gl[free] = Math.min(1, 1 - pan) * gain;
					m.gr[free] = Math.min(1, 1 + pan) * gain;
					m.on[free] = 1;
				}
				m.next -= 1;
				m.scan += step;
				if (m.scan >= len || m.scan <= -len) m.scan %= len;
			}
			const scale = WINDOW_SIZE;
			for (let g = 0; g < SLOTS; g++) {
				if (!m.on[g]) continue;
				let pos = m.pos[g], age = m.age[g];
				const inc = m.inc[g], n = m.len[g], gl = m.gl[g], gr = m.gr[g];
				const inv = scale / n;
				let i = i0;
				if (age < 0) {
					i -= age;
					age = 0;
				}
				for (; i < i1; i++) {
					if (age >= n) break;
					const wx = age * inv;
					const wi = wx | 0;
					const w = table[wi] + (table[wi + 1] - table[wi]) * (wx - wi);
					if (pos >= len || pos < 0) pos = (pos % len + len) % len;
					const xi = pos | 0;
					const xf = pos - xi;
					const a = buf[xi];
					const s = (a + (buf[xi + 1 < len ? xi + 1 : 0] - a) * xf) * w;
					outL[i] += s * gl;
					outR[i] += s * gr;
					pos += inc;
					age++;
				}
				m.pos[g] = pos;
				m.age[g] = age;
				if (age >= n) m.on[g] = 0;
			}
		},
		voiceInfo(m, p, out, o) {
			if (!data) return;
			const len = data.length;
			const at = clamp$1(num(p.gPos, .3), 0, 1) * len + m.scan;
			out[o + SOURCE_ROW.read] = (at % len + len) % len / len;
		},
		render(m, r, out, i0, i1) {
			if (scratch.length < i1) scratch = new Float32Array(i1);
			source.renderStereo(m, r, out, scratch, i0, i1);
			for (let i = i0; i < i1; i++) out[i] = (out[i] + scratch[i]) * .5;
		}
	};
	return source;
}
/** The String's delay line (a power of two): the lowest pitch is sampleRate / (DELAY_SIZE − 96). */
var DELAY_SIZE = 4096;
var MASK = 4095;
/** Samples between coefficient checks (a glide or bend retunes at this rate). */
var COEF_EVERY = 16;
var LN1000 = Math.log(1e3);
/** Output gain: a 2 ms pluck at middle C peaks near −8 dBFS at full velocity and Volume. */
var OUT_GAIN = 2;
/** A free–free bar (marimba, xylophone before tuning): (βₘ / β₁)², βₘ ≈ (2m + 1)π / 2. */
var BAR_BETA = [
	4.7300408,
	7.8532046,
	10.9956078,
	14.1371655,
	17.2787596
];
var BAR = Array.from({ length: 16 }, (_, i) => {
	return ((i < BAR_BETA.length ? BAR_BETA[i] : (2 * (i + 1) + 1) * Math.PI / 2) / BAR_BETA[0]) ** 2;
});
/** A church bell's partials (hum, prime, tierce, quint, nominal…), the hum on the key. */
var BELL = [
	.5,
	1,
	1.183,
	1.506,
	2,
	2.514,
	2.662,
	3.011,
	4.166,
	5.433,
	6.796,
	8.215
].map((r) => r * 2);
/** An ideal circular membrane: zeros of the Bessel functions over j₀₁. */
var MEMBRANE = [
	2.4048,
	3.8317,
	5.1356,
	5.5201,
	6.3802,
	7.0156,
	7.5883,
	8.4172,
	8.6537,
	8.7715,
	9.761,
	9.9361,
	10.1735,
	11.0647,
	11.0864,
	11.6198
].map((j) => j / 2.4048);
/** A simply supported rectangular plate, sides 1 : 0.7: f ∝ m² + (0.7 n)². */
var PLATE = (() => {
	const v = [];
	for (let m = 1; m <= 8; m++) for (let n = 1; n <= 8; n++) v.push(m * m + .49 * n * n);
	v.sort((a, b) => a - b);
	return v.slice(0, 16).map((x) => x / v[0]);
})();
/** Each structure's mode ratios (PHYSICAL_STRUCTURES order: Harmonic, Bar, Bell, Membrane, Plate). */
var STRUCTURE_RATIOS = [
	Array.from({ length: 16 }, (_, i) => i + 1),
	BAR,
	BELL,
	MEMBRANE,
	PLATE
];
var clamp01 = (x) => x > 1 ? 1 : x < 0 ? 0 : x;
/** Strike position as a fraction of the length: 0.02 (the end) to 0.5 (the middle). */
var strikeBeta = (position) => .02 + .48 * clamp01(position);
/** The brightness corner as a multiple of the note. */
var brightCorner = (bright) => Math.pow(2, 1 + 6.5 * clamp01(bright));
/** Partial `index` (1-based) at `ratio` × the note: its level at the strike. */
var partialWeight = (index, ratio, beta, bright) => Math.abs(Math.sin(Math.PI * index * beta)) / Math.sqrt(1 + (ratio / brightCorner(bright)) ** 2);
/** A Modal mode's t60. */
var modalT60 = (decay, ratio, damping) => Math.max(.002, decay * Math.pow(ratio, -2 * clamp01(damping)));
/** The String's loss-filter pole (0 = no loss filter). */
function stringLossPole(f0, damping, sr) {
	const d = clamp01(damping);
	if (d <= 0) return 0;
	const fc = f0 * Math.pow(2, 1 + 6 * (1 - d));
	return fc >= .45 * sr ? 0 : Math.exp(-2 * Math.PI * fc / sr);
}
/** |H| of the one-pole y = (1 − c)x + c·y₁ at ω (radians per sample). */
var onePoleMag = (c, w) => (1 - c) / Math.sqrt(1 - 2 * c * Math.cos(w) + c * c);
/** The String's loop gain per period (below 1). */
function stringLoopGain(f0, decay, c, sr) {
	const want = Math.pow(10, -3 / (Math.max(.01, decay) * f0));
	return Math.min(.99999, want / onePoleMag(c, 2 * Math.PI * f0 / sr));
}
/** The Stiffness colour filter's pole. */
var exciterPole = (stiffness, sr) => {
	const fc = 150 * Math.pow(2, 7.4 * clamp01(stiffness));
	return fc >= .45 * sr ? 0 : Math.exp(-2 * Math.PI * fc / sr);
};
function resetResonator(m) {
	m.buf.fill(0);
	m.apX = m.apY = m.lpY = m.inLp = 0;
	m.y1.fill(0);
	m.y2.fill(0);
	m.dcX = m.dcY = 0;
	m.exX = m.exY = 0;
	m.exLp = 0;
	m.pitch = NaN;
}
/** One exciter sample (before Level). */
function excite(m, noise, type, len, c, click, norm) {
	const n = m.n++;
	let raw = 0;
	if (type === 1) {
		if (n < len) raw = Math.sin(Math.PI * (n + .5) / len) + click * noise.white();
	} else if (type === 2) raw = noise.white() * Math.min(1, (n + 1) / len) * norm;
	else if (n < len) raw = noise.white() * Math.min(1, (n + 1) / 8, (len - n) / 8);
	m.exLp = (1 - c) * raw + c * m.exLp;
	return m.exLp;
}
function createPhysicalSource() {
	let exType = 0, resType = 0, structure = 1;
	let decay = 1.5, bright = .6, damping = .4, position = .3;
	let exLen = .002, exStiff = .7, level = 1;
	let ver = 0;
	const update = (m, pitch, sr) => {
		m.pitch = pitch;
		m.ver = ver;
		const f0 = Math.min(sr / 5, Math.max(sr / 4e3, 440 * Math.pow(2, (pitch - 69) / 12)));
		m.f0 = f0;
		const w0 = 2 * Math.PI * f0 / sr;
		const period = sr / f0;
		m.period = period;
		const beta = strikeBeta(position);
		let wSum = 0, ringSum = 0;
		const addPartial = (w, r) => {
			const w2 = w * w;
			wSum += w2;
			ringSum += w2 / Math.max(1e-9, 1 - r * r);
		};
		if (resType === 0) {
			const c = stringLossPole(f0, damping, sr);
			const g = stringLoopGain(f0, decay, c, sr);
			const cr = c / Math.pow(g * onePoleMag(c, w0), 1 / period);
			const lpDelay = Math.atan2(cr * Math.sin(w0), 1 - cr * Math.cos(w0)) / w0;
			const delay = Math.max(1, Math.floor(period - lpDelay - .5));
			const frac = period - lpDelay - delay;
			const t = Math.tan(w0 * (1 - frac) / 2);
			m.delay = delay;
			m.ap = t / (Math.sin(w0) - t * Math.cos(w0));
			m.lc = c;
			m.g = g;
			const fb = f0 * brightCorner(bright);
			m.cb = fb >= .45 * sr ? 0 : Math.exp(-2 * Math.PI * fb / sr);
			m.tap = Math.max(1, beta * period);
			for (let k = 1; k <= 16 && k * f0 < .45 * sr; k++) addPartial(Math.abs(Math.sin(Math.PI * k * beta)) * onePoleMag(m.cb, k * w0), g * onePoleMag(c, k * w0));
		} else {
			const table = STRUCTURE_RATIOS[structure];
			const inScale = 2 * f0 / sr;
			let count = 0;
			for (let j = 0; j < table.length && j < 16; j++) {
				const ratio = table[j];
				const f = ratio * f0;
				if (f >= .45 * sr) break;
				const th = 2 * Math.PI * f / sr;
				const R = Math.exp(-LN1000 / (modalT60(decay, ratio, damping) * sr));
				const w = partialWeight(j + 1, ratio, beta, bright);
				m.c1[j] = 2 * R * Math.cos(th);
				m.c2[j] = R * R;
				m.amp[j] = w * Math.sin(th) * inScale;
				addPartial(w, Math.pow(R, period));
				count = j + 1;
			}
			for (let j = count; j < m.modes; j++) {
				m.y1[j] = 0;
				m.y2[j] = 0;
			}
			m.modes = count;
		}
		m.norm = ringSum > 0 ? Math.sqrt(wSum / ringSum) : 1;
	};
	return {
		fixed: {
			aA: .001,
			aD: 0,
			aS: 1,
			decayRel: 0,
			fA: .001,
			fD: .5,
			fS: 0,
			fR: .5,
			fVel: 1,
			pAmt: 0
		},
		createMember() {
			return {
				noise: new Noise(),
				n: 0,
				exLp: 0,
				pitch: NaN,
				ver: -1,
				res: 0,
				tick: 0,
				f0: 440,
				norm: 1,
				buf: new Float32Array(DELAY_SIZE),
				w: 0,
				delay: 100,
				ap: 0,
				apX: 0,
				apY: 0,
				lc: 0,
				lpY: 0,
				g: 0,
				cb: 0,
				inLp: 0,
				tap: 1,
				modes: 0,
				c1: /* @__PURE__ */ new Float64Array(16),
				c2: /* @__PURE__ */ new Float64Array(16),
				amp: /* @__PURE__ */ new Float64Array(16),
				y1: /* @__PURE__ */ new Float64Array(16),
				y2: /* @__PURE__ */ new Float64Array(16),
				period: 100,
				exX: 0,
				exY: 0,
				dcX: 0,
				dcY: 0
			};
		},
		prepare(p) {
			const nextRes = Math.round(p.resType ?? 0) === 1 ? 1 : 0;
			const nextStruct = Math.max(0, Math.min(STRUCTURE_RATIOS.length - 1, Math.round(p.structure ?? 1)));
			const d = p.decay ?? 1.5, b = p.bright ?? .6, dm = p.damping ?? .4, pos = p.position ?? .3;
			if (nextRes !== resType || nextStruct !== structure || d !== decay || b !== bright || dm !== damping || pos !== position) {
				ver++;
				resType = nextRes;
				structure = nextStruct;
				decay = d;
				bright = b;
				damping = dm;
				position = pos;
			}
			exType = Math.max(0, Math.min(2, Math.round(p.exType ?? 0)));
			exLen = p.exLen ?? .002;
			exStiff = p.exStiff ?? .7;
			level = Math.pow(10, (p.exLevel ?? 0) / 20);
		},
		noteOn(m, seed, retrigger) {
			if (!retrigger) return;
			m.noise.seed(seed);
			m.n = 0;
			m.tick = 0;
			resetResonator(m);
		},
		render(m, r, out, i0, i1) {
			const sr = r.sampleRate;
			const len = Math.max(1, Math.round(exLen * sr));
			const cEx = exciterPole(exStiff, sr);
			const click = exStiff * exStiff * .25;
			const dcR = 1 - 2 * Math.PI * 10 / sr;
			if (m.res !== resType) {
				resetResonator(m);
				m.res = resType;
			}
			const buf = m.buf;
			for (let i = i0; i < i1; i++) {
				if (m.tick++ % COEF_EVERY === 0) {
					const pitch = r.pitch[i] + r.detune;
					if (pitch !== m.pitch || m.ver !== ver) update(m, pitch, sr);
				}
				const gain = exType !== 2 && len > m.period ? level * Math.sqrt(m.period / len) : level;
				const ex = excite(m, m.noise, exType, len, cEx, click, m.norm) * gain;
				const e = ex - m.exX + dcR * m.exY;
				m.exX = ex;
				m.exY = e;
				let y;
				if (resType === 0) {
					const rd = buf[m.w - m.delay & MASK];
					const ap = m.ap * rd + m.apX - m.ap * m.apY;
					m.apX = rd;
					m.apY = ap;
					m.lpY = (1 - m.lc) * ap + m.lc * m.lpY;
					m.inLp = (1 - m.cb) * e + m.cb * m.inLp;
					const s = m.g * m.lpY + m.inLp;
					buf[m.w] = s;
					const at = m.w - m.tap;
					const ti = Math.floor(at), tf = at - ti;
					y = .5 * (s - (buf[ti & MASK] * (1 - tf) + buf[ti + 1 & MASK] * tf));
					m.w = m.w + 1 & MASK;
				} else {
					y = 0;
					const c1 = m.c1, c2 = m.c2, amp = m.amp, y1 = m.y1, y2 = m.y2;
					for (let j = 0; j < m.modes; j++) {
						const v = c1[j] * y1[j] - c2[j] * y2[j] + amp[j] * e;
						y2[j] = y1[j];
						y1[j] = v;
						y += v;
					}
				}
				const dc = y - m.dcX + dcR * m.dcY;
				m.dcX = y;
				m.dcY = dc;
				out[i] = dc * OUT_GAIN;
			}
			if (!Number.isFinite(m.dcY)) {
				resetResonator(m);
				out.fill(0, i0, i1);
			}
		}
	};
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
//#region src/worklets/lib/synth/wavetable.ts
/** Samples per frame. */
var WT_FRAME = 2048;
/** Harmonics a frame can hold (WT_FRAME / 2). */
var WT_MAX_HARMONICS = WT_FRAME / 2;
function emptySpectrum(harmonics = WT_MAX_HARMONICS) {
	return {
		cos: new Float32Array(harmonics + 1),
		sin: new Float32Array(harmonics + 1)
	};
}
var fre = new Float32Array(WT_FRAME);
var fim = new Float32Array(WT_FRAME);
/** Draw harmonics 1…maxH of `s` into `out[0..WT_FRAME)` (plus a guard sample `out[WT_FRAME]` =
*  `out[0]` for interpolation), times `gain`. */
function drawFrame(s, maxH, gain, out) {
	fre.fill(0);
	fim.fill(0);
	const top = Math.min(maxH, s.cos.length - 1, 1023);
	for (let h = 1; h <= top; h++) {
		fre[h] = s.cos[h];
		fim[h] = s.sin[h];
	}
	fftRadix2(fre, fim);
	for (let n = 0; n < WT_FRAME; n++) out[n] = fre[n] * gain;
	out[WT_FRAME] = out[0];
}
/** A table: its frames' recipes and their band-limited copies. */
var Wavetable = class {
	frames;
	spectra;
	name;
	copies;
	drawn;
	gain;
	constructor(spectra, name = "") {
		this.spectra = spectra.length ? spectra.slice(0, 64) : [sineSpectrum()];
		this.frames = this.spectra.length;
		this.name = name;
		const stride = 2049;
		const store = new Float32Array(this.frames * 11 * stride);
		this.copies = [];
		for (let i = 0; i < this.frames * 11; i++) this.copies.push(store.subarray(i * stride, (i + 1) * stride));
		this.drawn = new Uint8Array(this.frames * 11);
		this.gain = new Float32Array(this.frames);
		for (let f = 0; f < this.frames; f++) {
			const full = this.copies[f * 11];
			drawFrame(this.spectra[f], WT_MAX_HARMONICS, 1, full);
			let peak = 0;
			for (let n = 0; n < WT_FRAME; n++) {
				const a = Math.abs(full[n]);
				if (a > peak) peak = a;
			}
			const g = peak > 1e-9 ? 1 / peak : 0;
			this.gain[f] = g;
			for (let n = 0; n <= WT_FRAME; n++) full[n] *= g;
			this.drawn[f * 11] = 1;
		}
	}
	/** Frame `f`'s copy at `level` (WT_FRAME + 1 samples, the last a guard). */
	copy(f, level) {
		const i = f * 11 + level;
		const c = this.copies[i];
		if (!this.drawn[i]) {
			drawFrame(this.spectra[f], WT_MAX_HARMONICS >> level, this.gain[f], c);
			this.drawn[i] = 1;
		}
		return c;
	}
};
/** The copy a read at `dt` cycles per sample needs so that harmonics × `spread` stay under Nyquist
*  (`spread` > 1 when a warp widens the spectrum). */
function mipLevel(dt, spread = 1) {
	const top = .5 / Math.max(1e-9, dt * spread);
	if (top >= 1024) return 0;
	if (top < 2) return 10;
	return Math.min(10, Math.max(0, Math.ceil(Math.log2(WT_MAX_HARMONICS / Math.floor(top)))));
}
/** Read a copy at phase 0…1 (linear interpolation). */
function readCopy(c, phase) {
	const x = (phase - Math.floor(phase)) * WT_FRAME;
	const i = x | 0;
	const t = x - i;
	return c[i] + (c[i + 1] - c[i]) * t;
}
/** Built-in table indices (stored in saved projects: append only). USER reads the oscillator's own
*  imported or drawn table. */
var WT_TABLE = {
	BASIC: 0,
	STRING: 1,
	PWM: 2,
	VOCAL: 3,
	BELL: 4,
	USER: 5
};
var WT_TABLE_NAMES = [
	"Basic Shapes",
	"Plucked String",
	"PWM",
	"Vocal",
	"Bell"
];
function sineSpectrum() {
	const s = emptySpectrum(1);
	s.sin[1] = 1;
	return s;
}
function fromAmps(amp, harmonics = 1023) {
	const s = emptySpectrum(harmonics);
	for (let h = 1; h <= harmonics; h++) s.sin[h] = amp(h);
	return s;
}
function mix(a, b, t) {
	const n = Math.max(a.sin.length, b.sin.length);
	const s = emptySpectrum(n - 1);
	for (let h = 1; h < n; h++) {
		s.cos[h] = (1 - t) * (a.cos[h] ?? 0) + t * (b.cos[h] ?? 0);
		s.sin[h] = (1 - t) * (a.sin[h] ?? 0) + t * (b.sin[h] ?? 0);
	}
	return s;
}
/** Sine-phase shapes, all with a positive fundamental so neighbours crossfade without cancelling. */
var SHAPE = {
	sine: () => sineSpectrum(),
	triangle: () => fromAmps((h) => h % 2 ? ((h - 1) / 2 % 2 ? -1 : 1) / (h * h) : 0),
	/** A falling ramp, 1 − 2φ: every harmonic at 1/h, in phase. */
	saw: () => fromAmps((h) => 1 / h),
	square: () => fromAmps((h) => h % 2 ? 1 / h : 0)
};
/** A pulse of duty `w` (centred: DC removed). */
function pulse(w) {
	const s = emptySpectrum(1023);
	for (let h = 1; h < WT_MAX_HARMONICS; h++) {
		s.cos[h] = 2 * Math.sin(2 * Math.PI * h * w) / (Math.PI * h);
		s.sin[h] = 2 * (1 - Math.cos(2 * Math.PI * h * w)) / (Math.PI * h);
	}
	return s;
}
/** One sung vowel at a nominal 130 Hz: a 1/h source through three formant resonances. */
function vowel(formants) {
	const f0 = 130, bw = [
		90,
		110,
		160
	], gains = [
		1,
		.6,
		.3
	];
	return fromAmps((h) => {
		const f = h * f0;
		let g = 0;
		for (let k = 0; k < 3; k++) {
			const d = (f - formants[k]) / bw[k];
			g += gains[k] / (1 + d * d);
		}
		return (g + .01) / Math.sqrt(h);
	}, 160);
}
function buildBuiltin(index) {
	switch (index) {
		case WT_TABLE.STRING: {
			const frames = [];
			for (let f = 0; f < 7; f++) {
				const damp = f / 6;
				frames.push(fromAmps((h) => 1 / h * (h % 3 === 0 ? .2 : 1) * (h > 12 ? .3 : 1) * Math.exp(-damp * .45 * (h - 1)), 256));
			}
			return frames;
		}
		case WT_TABLE.PWM: {
			const frames = [];
			for (let f = 0; f < 7; f++) frames.push(pulse(.5 - .45 * f / 6));
			return frames;
		}
		case WT_TABLE.VOCAL: return [
			vowel([
				300,
				870,
				2240
			]),
			vowel([
				570,
				840,
				2410
			]),
			vowel([
				730,
				1090,
				2440
			]),
			vowel([
				530,
				1840,
				2480
			]),
			vowel([
				270,
				2290,
				3010
			])
		];
		case WT_TABLE.BELL: {
			const partials = [
				[1, 1],
				[2, .8],
				[3, .5],
				[5, .45],
				[6, .3],
				[8, .35],
				[11, .3],
				[13, .22],
				[17, .18],
				[21, .12],
				[26, .08]
			];
			const frames = [];
			for (let f = 0; f < 7; f++) {
				const t = f / 6;
				const s = emptySpectrum(32);
				for (const [h, a] of partials) {
					const bright = h <= 2 ? 1 : Math.pow(.15 + .85 * t, 1.2) * (1 + .6 * t);
					s.cos[h] = h % 4 === 1 ? 0 : a * bright * .5;
					s.sin[h] = a * bright;
				}
				frames.push(s);
			}
			return frames;
		}
		default: {
			const sine = SHAPE.sine(), tri = SHAPE.triangle(), saw = SHAPE.saw(), sq = SHAPE.square();
			return [
				sine,
				mix(sine, tri, .5),
				tri,
				mix(tri, saw, .5),
				saw,
				mix(saw, sq, .5),
				sq
			];
		}
	}
}
var builtins = WT_TABLE_NAMES.map(() => null);
/** A built-in table (drawn on first use, then shared by every voice in this scope). */
function builtinTable(index) {
	const i = Math.max(0, Math.min(WT_TABLE_NAMES.length - 1, Math.round(index)));
	let t = builtins[i];
	if (!t) {
		t = new Wavetable(buildBuiltin(i), WT_TABLE_NAMES[i]);
		builtins[i] = t;
	}
	return t;
}
//#endregion
//#region src/worklets/lib/synth/sources/wavetable.ts
var SUB_SHAPES = [
	OSC_SHAPE.SINE,
	OSC_SHAPE.TRIANGLE,
	OSC_SHAPE.SQUARE
];
/** Headroom on the source mix: both oscillators and the sub at full level sum to about one, so a
*  chord of the default patch stays under full scale. */
var WT_MIX = .5;
var clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
/** A triangle fold into ±1. */
function fold(x) {
	const t = (x + 1) * .25;
	return 1 - 4 * Math.abs(t - Math.floor(t) - .5);
}
/** What one table oscillator does this block (modes and k-rate values, read once). */
var TableOsc = class {
	/** Parameter keys (built once: no strings made per block). */
	k;
	constructor(o) {
		this.k = {
			table: `${o}Table`,
			on: `${o}On`,
			warp: `${o}Warp`,
			bl: `${o}BL`,
			semi: `${o}Semi`,
			fine: `${o}Fine`,
			level: `${o}Level`,
			amt: `${o}WarpAmt`,
			res: `${o}WarpRes`,
			pos: `${o}Pos`
		};
	}
	table = builtinTable(0);
	on = true;
	needed = true;
	warp = WT_WARP.OFF;
	amt = 0;
	res = 1;
	bandLimit = true;
	/** Pitch ratio from Semi and Fine. */
	ratio = 1;
	level = 1;
	/** Target frame position. */
	frameTarget = 0;
	/** Spectrum widening of the warp (for the band-limited copy). */
	spread = 1;
	copyLevel = 0;
	knee = .5;
	resWin = 0;
	syncRatio = 1;
	mirror = .5;
	foldGain = 1;
	/** Modes and k-rate values, once per block. */
	configure(p, user) {
		const k = this.k;
		const t = Math.round(p[k.table] ?? 0);
		this.table = t === WT_TABLE.USER ? user ?? builtinTable(0) : builtinTable(t);
		this.on = (p[k.on] ?? 1) >= .5;
		this.warp = clamp(Math.round(p[k.warp] ?? 0), 0, 7);
		this.bandLimit = (p[k.bl] ?? 1) >= .5;
		this.ratio = Math.pow(2, ((p[k.semi] ?? 0) + (p[k.fine] ?? 0) / 100) / 12);
		this.level = clamp(p[k.level] ?? 1, 0, 1);
		this.amt = clamp(p[k.amt] ?? 0, 0, 1);
		this.res = clamp(p[k.res] ?? 1, 1, 8);
		this.frameTarget = clamp(p[k.pos] ?? 0, 0, 1) * (this.table.frames - 1);
		this.knee = clamp(this.amt, .02, .98);
		this.resWin = Math.min(1, this.res - 1);
		this.syncRatio = 1 + 7 * this.amt;
		this.mirror = clamp(this.amt, .05, .95);
		this.foldGain = 1 + 7 * this.amt;
		switch (this.warp) {
			case WT_WARP.BEND:
				this.spread = (1 + .5 * (Math.max(.5 / this.knee, .5 / (1 - this.knee)) - 1)) * this.res;
				break;
			case WT_WARP.SYNC:
				this.spread = this.syncRatio;
				break;
			case WT_WARP.MIRROR:
				this.spread = Math.max(1 / this.mirror, 1 / (1 - this.mirror));
				break;
			case WT_WARP.FOLD:
				this.spread = this.foldGain;
				break;
			case WT_WARP.FM:
				this.spread = 1 + 4 * this.amt;
				break;
			case WT_WARP.AM:
			case WT_WARP.RING:
				this.spread = 1 + this.amt;
				break;
			default: this.spread = 1;
		}
	}
	/** Pick the band-limited copy for the highest rate this span reaches. */
	span(dtMax) {
		this.copyLevel = this.bandLimit ? mipLevel(dtMax, this.spread) : 0;
	}
	/** Read a fixed copy (a drawing's). */
	drawLevel(level) {
		this.copyLevel = level;
	}
	/** The warped, morphed output at phase φ (0…1), frame position `frame`, modulator `mod`. */
	value(phase, frame, mod) {
		let ph = phase;
		switch (this.warp) {
			case WT_WARP.BEND: {
				const k = this.knee;
				const bent = phase < k ? .5 * phase / k : .5 + .5 * (phase - k) / (1 - k);
				if (this.res > 1.0001) return this.read(bent * this.res, frame) * (1 - this.resWin * phase);
				ph = bent;
				break;
			}
			case WT_WARP.SYNC:
				ph = phase * this.syncRatio;
				break;
			case WT_WARP.MIRROR:
				ph = phase < this.mirror ? phase / this.mirror : (1 - phase) / (1 - this.mirror);
				break;
			case WT_WARP.FM: ph = phase + this.amt * mod;
		}
		const y = this.read(ph, frame);
		switch (this.warp) {
			case WT_WARP.FOLD: return fold(y * this.foldGain);
			case WT_WARP.AM: return y * (1 - this.amt + this.amt * (.5 + .5 * mod));
			case WT_WARP.RING: return y * (1 - this.amt + this.amt * mod);
			default: return y;
		}
	}
	read(phase, frame) {
		const t = this.table;
		const last = t.frames - 1;
		const i = frame >= last ? last : Math.floor(frame);
		const f = frame - i;
		const a = readCopy(t.copy(i, this.copyLevel), phase);
		if (f <= 1e-6 || i >= last) return a;
		return a + (readCopy(t.copy(i + 1, this.copyLevel), phase) - a) * f;
	}
	/** Advance one member one sample at `dt`; returns the previous sample (band-limited restarts). */
	step(s, dt, mod) {
		const out = s.prev;
		s.prev = s.cur;
		let phase = s.phase + dt;
		let cur;
		if (phase >= 1) {
			phase -= 1;
			cur = this.value(phase, s.frame, mod);
			const jump = this.value(0, s.frame, mod) - this.value(.9999999, s.frame, mod);
			const d = dt > 0 ? phase / dt : 0;
			if (jump !== 0 && d < 1) {
				s.prev += jump * .5 * d * d;
				cur -= jump * .5 * (1 - d) * (1 - d);
			}
		} else cur = this.value(phase, s.frame, mod);
		s.phase = phase;
		s.cur = cur;
		s.out = cur;
		return out;
	}
};
function createWavetableSource() {
	const A = new TableOsc("a"), B = new TableOsc("b");
	let userA = null, userB = null;
	let subOn = true, subShape = OSC_SHAPE.SINE, subOct = 1, subLevel = .5;
	const route = {
		pan: 0,
		dest: 0
	};
	let aDest = 0, bDest = 0, mask = 1;
	const dest = (v) => clamp(Math.round(v ?? 0), 0, 3);
	const usesOther = (w) => w === WT_WARP.FM || w === WT_WARP.AM || w === WT_WARP.RING;
	const userTable = (d) => {
		const t = d;
		return t && Array.isArray(t.frames) && t.frames.length ? new Wavetable(t.frames, t.name ?? "") : null;
	};
	const newOsc = () => ({
		phase: 0,
		frame: 0,
		prev: 0,
		cur: 0,
		out: 0
	});
	let combine = WT_COMBINE.MIX, blend = .5;
	/** Render samples i0..i1 of one member. Mix: Osc A into `outA`, Osc B into `outB` — overwriting
	*  when they are the same buffer (the plain render), else adding (the routed render zeroed them).
	*  Any other Combine mode: the one combined signal into `outA` (overwriting). */
	const renderInto = (m, r, outA, outB, i0, i1) => {
		const sr = r.sampleRate;
		const k = 440 / sr;
		const det = r.detune;
		const hi = Math.max(r.pitch[i0], r.pitch[i1 - 1]);
		const dtTop = k * Math.pow(2, (hi + det - 69) / 12);
		A.span(dtTop * A.ratio);
		B.span(dtTop * B.ratio);
		const g = 1 - Math.exp(-1 / (.005 * sr));
		const wA = blendWeightA(blend), wB = blendWeightB(blend);
		const la0 = A.on ? A.level * WT_MIX : 0, lb0 = B.on ? B.level * WT_MIX : 0;
		const sa = m.a, sb = m.b;
		const mode = combine;
		if (m.combMode !== mode) {
			m.comb.reset();
			m.combMode = mode;
		}
		if (mode === WT_COMBINE.MIX) {
			const la = la0 * wA, lb = lb0 * wB;
			for (let i = i0; i < i1; i++) {
				const dt = k * Math.pow(2, (r.pitch[i] + det - 69) / 12);
				let ya = 0, yb = 0;
				if (A.needed) {
					sa.frame += (A.frameTarget - sa.frame) * g;
					ya = la * A.step(sa, dt * A.ratio, sb.out);
				}
				if (B.needed) {
					sb.frame += (B.frameTarget - sb.frame) * g;
					yb = lb * B.step(sb, dt * B.ratio, sa.out);
				}
				if (outA === outB) outA[i] = ya + yb;
				else {
					outA[i] += ya;
					outB[i] += yb;
				}
			}
			return;
		}
		if (!combineOversampled(mode)) {
			for (let i = i0; i < i1; i++) {
				const dt = k * Math.pow(2, (r.pitch[i] + det - 69) / 12);
				let ya = 0, yb = 0;
				if (A.needed) {
					sa.frame += (A.frameTarget - sa.frame) * g;
					ya = la0 * A.step(sa, dt * A.ratio, sb.out);
				}
				if (B.needed) {
					sb.frame += (B.frameTarget - sb.frame) * g;
					yb = lb0 * B.step(sb, dt * B.ratio, sa.out);
				}
				outA[i] = wA * ya - wB * yb;
			}
			return;
		}
		const cs = m.comb;
		const dcR = dcPole(sr);
		const mScale = 1 / WT_MIX;
		const an = A.needed, bn = B.needed;
		for (let i = i0; i < i1; i++) {
			const dt = .5 * k * Math.pow(2, (r.pitch[i] + det - 69) / 12);
			const da = dt * A.ratio, db = dt * B.ratio;
			if (an) sa.frame += (A.frameTarget - sa.frame) * g;
			if (bn) sb.frame += (B.frameTarget - sb.frame) * g;
			let ya = an ? la0 * A.step(sa, da, sb.out) : 0;
			let yb = bn ? lb0 * B.step(sb, db, sa.out) : 0;
			const c0 = cs.step(mode, blend, wA, wB, ya, yb, mScale);
			ya = an ? la0 * A.step(sa, da, sb.out) : 0;
			yb = bn ? lb0 * B.step(sb, db, sa.out) : 0;
			const c1 = cs.step(mode, blend, wA, wB, ya, yb, mScale);
			outA[i] = cs.dc(cs.dec.process(c0, c1), dcR);
		}
	};
	return {
		setData(d) {
			const data = d ?? {};
			userA = userTable(data.a);
			userB = userTable(data.b);
		},
		createMember() {
			return {
				a: newOsc(),
				b: newOsc(),
				sub: new Oscillator(),
				comb: new CombineState(),
				combMode: WT_COMBINE.MIX
			};
		},
		prepare(p) {
			A.configure(p, userA);
			B.configure(p, userB);
			A.needed = A.on || usesOther(B.warp);
			B.needed = B.on || usesOther(A.warp);
			subOn = (p.subOn ?? 1) >= .5;
			subShape = SUB_SHAPES[clamp(Math.round(p.subShape ?? 0), 0, 2)];
			subOct = Math.round(p.subOct ?? 0) >= 1 ? 2 : 1;
			subLevel = clamp(p.subLevel ?? .5, 0, 1);
			route.pan = clamp(p.subPan ?? 0, -1, 1);
			route.dest = dest(p.subDest);
			aDest = dest(p.aDest);
			bDest = dest(p.bDest);
			combine = clamp(Math.round(p.combine ?? WT_COMBINE.MIX), WT_COMBINE.MIX, WT_COMBINE.MAX);
			blend = clamp(p.blend ?? .5, 0, 1);
			mask = combine !== WT_COMBINE.MIX ? A.on || B.on ? 1 << aDest : 0 : (A.on ? 1 << aDest : 0) | (B.on ? 1 << bDest : 0);
			if (mask === 0) mask = 1;
		},
		noteOn(m, seed, retrigger, member) {
			if (!retrigger) return;
			const ph = (k) => member === 0 ? 0 : (seed >>> k * 8 & 255) / 256;
			const reset = (s, phase, frame) => {
				s.phase = phase;
				s.frame = frame;
				s.prev = 0;
				s.cur = 0;
				s.out = 0;
			};
			reset(m.a, ph(0), A.frameTarget);
			reset(m.b, ph(1), B.frameTarget);
			m.comb.reset();
			m.combMode = combine;
			m.sub.setShape(subShape);
			m.sub.reset(0);
		},
		render(m, r, out, i0, i1) {
			renderInto(m, r, out, out, i0, i1);
		},
		routes() {
			return mask;
		},
		renderRouted(m, r, buses, i0, i1) {
			for (let d = 0; d <= 3; d++) if (mask & 1 << d) buses[d].fill(0, i0, i1);
			renderInto(m, r, buses[aDest], buses[bDest], i0, i1);
		},
		voiceSignal() {
			return subOn ? route : null;
		},
		renderVoiceSignal(m, r, out, i0, i1) {
			const k = 440 / r.sampleRate;
			const shift = A.ratio / (1 << subOct);
			m.sub.setShape(subShape);
			const level = subLevel * WT_MIX;
			for (let i = i0; i < i1; i++) out[i] = level * m.sub.step(k * Math.pow(2, (r.pitch[i] - 69) / 12) * shift);
		}
	};
}
//#endregion
//#region src/worklets/lib/synth/engines.ts
var SYNTH_SOURCES = {
	analog: createAnalogSource,
	additive: createAdditiveSource,
	wavetable: createWavetableSource,
	physical: createPhysicalSource,
	fm: createFmSource,
	granular: createGranularSource
};
[
	"lfo",
	"random",
	"steps",
	"segments",
	"globals",
	"macro",
	"button",
	"xy",
	"envFollower",
	"sidechainFollower",
	"pitchFollower",
	"transient",
	"math",
	"sampleHold",
	"shaper",
	"slew",
	"quantize",
	"range",
	"adsr",
	"expressions",
	"keytrack"
].filter((t) => t !== "sidechainFollower");
/** The modulation core's type order (plugins/core/mod/mod_core.h Type, a wire format: append only). */
var MOD_CORE_TYPES = [
	"lfo",
	"random",
	"steps",
	"macro",
	"envFollower",
	"adsr",
	"expressions",
	"pitchFollower",
	"segments",
	"sidechainFollower",
	"math",
	"sampleHold",
	"shaper",
	"keytrack",
	"slew",
	"quantize",
	"range",
	"button",
	"xy",
	"globals",
	"voltage",
	"transient"
];
/** A drawn point's kind, in the core's order (mod_core.h PointKind, a wire format: append only). A corner turns the
*  curve, the stretch after it straight or bent by `curve`; a smooth point carries one slope through it; a step holds
*  its level until the next point (a last one, to the end). Absent: a corner. */
var POINT_KINDS = [
	"corner",
	"smooth",
	"step"
];
/** A routing's response curve, applied to the source after its polarity and before the amount (Bitwig's transfer
*  functions): the order is the core's (mod_core.h Curve, a wire format: append only). */
var MOD_CURVES = [
	"linear",
	"positives",
	"negatives",
	"absolute",
	"towardZero",
	"exp",
	"log"
];
/** Note values a synced modulator can lock to, in beats (quarter notes). Index 0 is Free (Hz). */
var MOD_SYNC_DIVISIONS = [
	{
		label: "Free",
		beats: 0
	},
	{
		label: "4 bars",
		beats: 16
	},
	{
		label: "2 bars",
		beats: 8
	},
	{
		label: "1/1",
		beats: 4
	},
	{
		label: "1/2",
		beats: 2
	},
	{
		label: "1/4.",
		beats: 1.5
	},
	{
		label: "1/4",
		beats: 1
	},
	{
		label: "1/4T",
		beats: 2 / 3
	},
	{
		label: "1/8.",
		beats: .75
	},
	{
		label: "1/8",
		beats: .5
	},
	{
		label: "1/8T",
		beats: 1 / 3
	},
	{
		label: "1/16",
		beats: .25
	},
	{
		label: "1/16T",
		beats: 1 / 6
	},
	{
		label: "1/32",
		beats: .125
	}
];
var SYNC_OPTIONS = MOD_SYNC_DIVISIONS.map((d) => d.label);
var syncIndex = (label) => MOD_SYNC_DIVISIONS.findIndex((d) => d.label === label);
/** The level a trigger input rises through to act (and falls back below to re-arm): appended to every type that takes
*  one (mod_core.h trigThresholdParam); its default is the fixed 0.5 Segments and Sample & Hold used before it. Shown
*  only while a trigger is connected (and for Segments, while it plays on the Modulator trigger). */
var trigThreshold = (when = () => true) => ({
	key: "trigThreshold",
	label: "Trigger level",
	min: 0,
	max: 1,
	default: .5,
	step: .01,
	format: "pct",
	showWhen: when
});
/** The single inputs a type took before its signal fields (Modulator.inputs): a save may still carry them; they become
*  routings to the fields on load (migrateModInputs). */
var TRIGGER_INPUT = [{
	key: "trigger",
	label: "Trigger"
}];
/** A trigger field: what's routed to it, blended, plus its own setting; rising past the Trigger level acts. */
var trigField = (when) => ({
	key: "trigIn",
	label: "Trigger",
	min: 0,
	max: 1,
	default: 0,
	step: .01,
	format: "pct",
	signal: true,
	...when ? { showWhen: when } : {}
});
/** A source field (Source, A, B): what's routed to it, blended, plus its own setting. */
var inField = (key, label) => ({
	key,
	label,
	min: -1,
	max: 1,
	default: 0,
	step: .01,
	signal: true
});
/** Every modulator's Amount: its output × −200..200 %, on every routing it has and wherever another modulator reads it. */
var AMOUNT = {
	key: "amount",
	label: "Amount",
	min: -2,
	max: 2,
	default: 1,
	step: .01,
	format: "pct"
};
/** The signal field each old single input feeds (Modulator.inputs → a routing to `mod:<id>/<field>`). */
var INPUT_FIELDS = {
	a: "inA",
	b: "inB",
	trigger: "trigIn"
};
new Set(Object.values(INPUT_FIELDS));
/** The routings (on) feeding modulator `id`'s field `key`. */
var fieldRoutings = (routings, id, key) => (routings ?? []).filter((r) => r.on && r.target.kind === "modulator" && r.target.modulatorId === id && r.target.key === key);
/** Whether a signal field brings anything (mod_core.h fieldConnected): a saved single input, a routing, or its own setting. */
function fieldFed(m, key, routings) {
	const legacy = Object.keys(INPUT_FIELDS).find((k) => INPUT_FIELDS[k] === key);
	return !!(legacy && m.inputs?.[legacy]) || (m.params[key] ?? 0) !== 0 || fieldRoutings(routings, m.id, key).length > 0;
}
/** Sample & Hold's clock while a trigger feeds it: its Rate and Smooth do nothing. */
var shTriggered = (m, routings) => fieldFed(m, "trigIn", routings) ? "Its Trigger sets its steps" : null;
/** A Transient's Source (its `source` param, the core's numbering): 0 the device's audio (its own detector), 1…24 an EQ's
*  band 1…24, 25 the EQ's shared detector (mod_types.h). A host that hands it no hits (any but the EQ) reads 0 from the
*  last two. */
var TRANSIENT_SOURCES = [
	"Audio",
	...Array.from({ length: 24 }, (_, k) => `Band ${k + 1}`),
	"This EQ"
];
/** Whether a Transient listens to the device's audio with its own detector (its Speed and Sens then play). */
var ownHits = (m) => Math.round(m.params.source ?? 0) === 0;
/** The LFO's shapes (the core's order: append only). Drawn plays the modulator's points as one cycle. */
var LFO_SHAPES = [
	"Sine",
	"Triangle",
	"Saw",
	"Ramp",
	"Square",
	"Drawn"
];
var MODULATOR_INFO = {
	lfo: {
		label: "LFO",
		group: "Periodic",
		blurb: "A repeating wave, or one you draw",
		bipolar: true,
		outputs: ["out"],
		points: "cycle",
		params: [
			{
				key: "shape",
				label: "Shape",
				min: 0,
				max: LFO_SHAPES.length - 1,
				default: 0,
				step: 1,
				options: LFO_SHAPES
			},
			{
				key: "sync",
				label: "Rate",
				min: 0,
				max: MOD_SYNC_DIVISIONS.length - 1,
				default: syncIndex("1/4"),
				step: 1,
				options: SYNC_OPTIONS
			},
			{
				key: "rate",
				label: "Free rate",
				min: 0,
				max: 20,
				default: 1,
				step: .01,
				unit: "Hz",
				taper: 4,
				showWhen: (m) => Math.round(m.params.sync ?? 0) === 0
			},
			{
				key: "phase",
				label: "Phase",
				min: 0,
				max: 1,
				default: 0,
				step: .01,
				format: "deg",
				wrap: true
			},
			trigThreshold(),
			trigField(),
			AMOUNT,
			{
				key: "lock",
				label: "Sync",
				min: 0,
				max: 1,
				default: 1,
				step: 1,
				options: ["Off", "On"],
				showWhen: (m) => Math.round(m.params.sync ?? 0) > 0
			}
		],
		inputs: TRIGGER_INPUT
	},
	random: {
		label: "Random",
		group: "Periodic",
		blurb: "A new random value on each step",
		bipolar: true,
		outputs: ["out"],
		params: [
			{
				key: "sync",
				label: "Rate",
				min: 0,
				max: MOD_SYNC_DIVISIONS.length - 1,
				default: syncIndex("1/8"),
				step: 1,
				options: SYNC_OPTIONS
			},
			{
				key: "rate",
				label: "Free rate",
				min: 0,
				max: 40,
				default: 4,
				step: .01,
				unit: "Hz",
				taper: 4,
				showWhen: (m) => Math.round(m.params.sync ?? 0) === 0
			},
			{
				key: "smooth",
				label: "Smooth",
				min: 0,
				max: 1,
				default: .1,
				step: .01,
				format: "pct"
			},
			trigThreshold(),
			trigField(),
			AMOUNT,
			{
				key: "lock",
				label: "Sync",
				min: 0,
				max: 1,
				default: 1,
				step: 1,
				options: ["Off", "On"],
				showWhen: (m) => Math.round(m.params.sync ?? 0) > 0
			}
		],
		inputs: TRIGGER_INPUT
	},
	steps: {
		label: "Steps",
		group: "Periodic",
		blurb: "A drawn sequence, one value per step",
		bipolar: true,
		outputs: ["out"],
		params: [
			{
				key: "sync",
				label: "Rate",
				min: 0,
				max: MOD_SYNC_DIVISIONS.length - 1,
				default: syncIndex("1/16"),
				step: 1,
				options: SYNC_OPTIONS
			},
			{
				key: "count",
				label: "Length",
				min: 2,
				max: 32,
				default: 8,
				step: 1
			},
			{
				key: "smooth",
				label: "Smooth",
				min: 0,
				max: 1,
				default: 0,
				step: .01,
				format: "pct"
			},
			trigThreshold(),
			trigField(),
			AMOUNT,
			{
				key: "lock",
				label: "Sync",
				min: 0,
				max: 1,
				default: 1,
				step: 1,
				options: ["Off", "On"],
				showWhen: (m) => Math.round(m.params.sync ?? 0) > 0
			},
			{
				key: "rate",
				label: "Rate",
				min: 0,
				max: 40,
				default: 4,
				step: .01,
				unit: "Hz",
				taper: 4,
				showWhen: (m) => Math.round(m.params.sync ?? 0) === 0
			}
		],
		inputs: TRIGGER_INPUT
	},
	macro: {
		label: "Macro",
		group: "Hand",
		blurb: "One knob that moves many",
		bipolar: false,
		outputs: ["out"],
		params: [{
			key: "value",
			label: "Value",
			min: 0,
			max: 1,
			default: 0,
			step: .001,
			format: "pct"
		}, AMOUNT]
	},
	envFollower: {
		label: "Env Follower",
		group: "Audio",
		blurb: "Follows the loudness of the device’s audio (on an instrument, its own sound)",
		bipolar: false,
		outputs: ["out"],
		params: [
			{
				key: "gain",
				label: "Gain",
				min: -24,
				max: 24,
				default: 0,
				step: .1,
				unit: "dB"
			},
			{
				key: "attack",
				label: "Attack",
				min: .001,
				max: .5,
				default: .01,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "release",
				label: "Release",
				min: .01,
				max: 2,
				default: .15,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "floor",
				label: "Floor",
				min: -90,
				max: -12,
				default: -60,
				step: .5,
				unit: "dB"
			},
			AMOUNT
		]
	},
	adsr: {
		label: "ADSR",
		group: "Notes",
		blurb: "An envelope played by each note, or by a trigger",
		bipolar: false,
		outputs: ["out"],
		params: [
			{
				key: "attack",
				label: "Attack",
				min: .001,
				max: 4,
				default: .01,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "decay",
				label: "Decay",
				min: .001,
				max: 4,
				default: .3,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "sustain",
				label: "Sustain",
				min: 0,
				max: 1,
				default: .6,
				step: .01,
				format: "pct"
			},
			{
				key: "release",
				label: "Release",
				min: .001,
				max: 8,
				default: .4,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "single",
				label: "Legato",
				min: 0,
				max: 1,
				default: 0,
				step: 1,
				options: ["Off", "On"]
			},
			{
				key: "velocity",
				label: "Velocity",
				min: 0,
				max: 1,
				default: 0,
				step: .01,
				format: "pct"
			},
			trigThreshold(),
			trigField(),
			AMOUNT
		],
		inputs: TRIGGER_INPUT
	},
	expressions: {
		label: "Expressions",
		group: "Notes",
		blurb: "Velocity, release velocity, pressure and timbre of the notes",
		bipolar: false,
		outputs: [
			"velocity",
			"release",
			"pressure",
			"timbre"
		],
		params: [AMOUNT]
	},
	pitchFollower: {
		label: "Pitch Follower",
		group: "Audio",
		blurb: "Follows the pitch of the incoming audio",
		bipolar: false,
		outputs: ["out"],
		params: [
			{
				key: "low",
				label: "Low",
				min: 0,
				max: 127,
				default: 36,
				step: 1,
				format: "note"
			},
			{
				key: "high",
				label: "High",
				min: 0,
				max: 127,
				default: 84,
				step: 1,
				format: "note"
			},
			{
				key: "glide",
				label: "Glide",
				min: 0,
				max: 500,
				default: 20,
				step: 1,
				unit: "ms"
			},
			AMOUNT
		]
	},
	segments: {
		label: "Segments",
		group: "Periodic",
		blurb: "A drawn envelope, looped or triggered",
		bipolar: false,
		outputs: ["out"],
		points: "envelope",
		params: [
			{
				key: "mode",
				label: "Loop",
				min: 0,
				max: 4,
				default: 0,
				step: 1,
				options: [
					"Infinite",
					"Off",
					"Sustain",
					"Ping Pong",
					"Reverse"
				]
			},
			{
				key: "trigger",
				label: "Restart on",
				min: 0,
				max: 3,
				default: 0,
				step: 1,
				options: [
					"Song",
					"Audio",
					"Off",
					"Note"
				]
			},
			{
				key: "sync",
				label: "Length",
				min: 0,
				max: MOD_SYNC_DIVISIONS.length - 1,
				default: syncIndex("1/1"),
				step: 1,
				options: SYNC_OPTIONS
			},
			{
				key: "time",
				label: "Time",
				min: .01,
				max: 30,
				default: 1,
				step: .01,
				unit: "s",
				taper: "log",
				format: "time",
				showWhen: (m) => Math.round(m.params.sync ?? 0) === 0
			},
			{
				key: "threshold",
				label: "Threshold",
				min: -60,
				max: 0,
				default: -24,
				step: .1,
				unit: "dB",
				showWhen: (m) => Math.round(m.params.trigger ?? 0) === 1
			},
			trigThreshold(),
			trigField(),
			AMOUNT,
			{
				key: "loopStart",
				label: "Loop start",
				min: 0,
				max: 1,
				default: 0,
				step: .001,
				format: "pct",
				showWhen: (m) => Math.round(m.params.mode ?? 0) !== 1
			},
			{
				key: "loopEnd",
				label: "Loop end",
				min: 0,
				max: 1,
				default: 1,
				step: .001,
				format: "pct",
				showWhen: (m) => Math.round(m.params.mode ?? 0) !== 1
			},
			{
				key: "lock",
				label: "Sync",
				min: 0,
				max: 1,
				default: 1,
				step: 1,
				options: ["Off", "On"],
				showWhen: (m) => Math.round(m.params.sync ?? 0) > 0
			}
		],
		inputs: TRIGGER_INPUT
	},
	sidechainFollower: {
		label: "Sidechain",
		group: "Audio",
		blurb: "Follows the loudness of the sidechain",
		bipolar: false,
		outputs: ["out"],
		params: [
			{
				key: "gain",
				label: "Gain",
				min: -24,
				max: 24,
				default: 0,
				step: .1,
				unit: "dB"
			},
			{
				key: "attack",
				label: "Attack",
				min: .001,
				max: .5,
				default: .01,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "release",
				label: "Release",
				min: .01,
				max: 2,
				default: .15,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "floor",
				label: "Floor",
				min: -90,
				max: -12,
				default: -60,
				step: .5,
				unit: "dB"
			},
			AMOUNT
		]
	},
	math: {
		label: "Math",
		group: "Combine",
		blurb: "Two modulators combined: added, multiplied, subtracted or blended",
		bipolar: true,
		outputs: ["out"],
		params: [
			{
				key: "op",
				label: "Op",
				min: 0,
				max: 6,
				default: 0,
				step: 1,
				options: [
					"A + B",
					"A × B",
					"Min",
					"Max",
					"Blend",
					"A − B",
					"|A − B|"
				]
			},
			{
				key: "mix",
				label: "Blend",
				min: 0,
				max: 1,
				default: .5,
				step: .01,
				format: "pct",
				showWhen: (m) => Math.round(m.params.op ?? 0) === 4
			},
			inField("inA", "A"),
			inField("inB", "B"),
			AMOUNT
		],
		inputs: [{
			key: "a",
			label: "A"
		}, {
			key: "b",
			label: "B"
		}]
	},
	sampleHold: {
		label: "Sample & Hold",
		group: "Combine",
		blurb: "Holds a modulator on each step",
		bipolar: true,
		outputs: ["out"],
		params: [
			{
				key: "sync",
				label: "Rate",
				min: 0,
				max: MOD_SYNC_DIVISIONS.length - 1,
				default: syncIndex("1/8"),
				step: 1,
				options: SYNC_OPTIONS,
				inactiveWhy: shTriggered
			},
			{
				key: "rate",
				label: "Free rate",
				min: 0,
				max: 40,
				default: 4,
				step: .01,
				unit: "Hz",
				taper: 4,
				showWhen: (m) => Math.round(m.params.sync ?? 0) === 0,
				inactiveWhy: shTriggered
			},
			{
				key: "smooth",
				label: "Smooth",
				min: 0,
				max: 1,
				default: 0,
				step: .01,
				format: "pct",
				inactiveWhy: shTriggered
			},
			trigThreshold(),
			inField("inA", "Source"),
			trigField(),
			AMOUNT,
			{
				key: "lock",
				label: "Sync",
				min: 0,
				max: 1,
				default: 1,
				step: 1,
				options: ["Off", "On"],
				showWhen: (m) => Math.round(m.params.sync ?? 0) > 0
			}
		],
		inputs: [{
			key: "a",
			label: "Source"
		}, {
			key: "trigger",
			label: "Trigger"
		}]
	},
	shaper: {
		label: "Shaper",
		group: "Combine",
		blurb: "A modulator through a drawn curve",
		bipolar: true,
		outputs: ["out"],
		points: "transfer",
		params: [
			{
				key: "mix",
				label: "Mix",
				min: 0,
				max: 1,
				default: 1,
				step: .01,
				format: "pct"
			},
			{
				key: "range",
				label: "Input",
				min: 0,
				max: 2,
				default: 0,
				step: 1,
				options: [
					"Auto",
					"±1",
					"0 to 1"
				]
			},
			inField("inA", "Source"),
			AMOUNT
		],
		inputs: [{
			key: "a",
			label: "Source"
		}]
	},
	keytrack: {
		label: "Keytrack",
		group: "Notes",
		blurb: "The note played, low to high",
		bipolar: false,
		outputs: ["out"],
		params: [
			{
				key: "low",
				label: "Low",
				min: 0,
				max: 127,
				default: 36,
				step: 1,
				format: "note"
			},
			{
				key: "high",
				label: "High",
				min: 0,
				max: 127,
				default: 96,
				step: 1,
				format: "note"
			},
			AMOUNT
		]
	},
	slew: {
		label: "Slew",
		group: "Combine",
		blurb: "A modulator glided: slower to rise or to fall",
		bipolar: true,
		outputs: ["out"],
		params: [
			{
				key: "rise",
				label: "Rise",
				min: .001,
				max: 10,
				default: .05,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			{
				key: "fall",
				label: "Fall",
				min: .001,
				max: 10,
				default: .25,
				step: .001,
				unit: "s",
				taper: "log",
				format: "time"
			},
			inField("inA", "Source"),
			AMOUNT
		],
		inputs: [{
			key: "a",
			label: "Source"
		}]
	},
	quantize: {
		label: "Quantize",
		group: "Combine",
		blurb: "A modulator in steps",
		bipolar: true,
		outputs: ["out"],
		params: [
			{
				key: "steps",
				label: "Steps",
				min: 2,
				max: 64,
				default: 8,
				step: 1
			},
			{
				key: "smooth",
				label: "Smooth",
				min: 0,
				max: 1,
				default: 0,
				step: .01,
				format: "pct"
			},
			inField("inA", "Source"),
			AMOUNT
		],
		inputs: [{
			key: "a",
			label: "Source"
		}]
	},
	range: {
		label: "Range",
		group: "Combine",
		blurb: "A modulator kept between two levels, then scaled",
		bipolar: true,
		outputs: ["out"],
		params: [
			{
				key: "low",
				label: "Low",
				min: -1,
				max: 1,
				default: -1,
				step: .01
			},
			{
				key: "high",
				label: "High",
				min: -1,
				max: 1,
				default: 1,
				step: .01
			},
			{
				key: "gain",
				label: "Gain",
				min: 0,
				max: 4,
				default: 1,
				step: .01,
				unit: "×"
			},
			inField("inA", "Source"),
			AMOUNT
		],
		inputs: [{
			key: "a",
			label: "Source"
		}]
	},
	button: {
		label: "Button",
		group: "Hand",
		blurb: "A switch you click: on or off",
		bipolar: false,
		outputs: ["out"],
		params: [
			{
				key: "on",
				label: "On",
				min: 0,
				max: 1,
				default: 0,
				step: 1
			},
			{
				key: "smooth",
				label: "Smooth",
				min: 0,
				max: 1,
				default: 0,
				step: .01,
				format: "pct"
			},
			{
				key: "bipolar",
				label: "Bipolar",
				min: 0,
				max: 1,
				default: 0,
				step: 1,
				options: ["Off", "On"]
			},
			AMOUNT
		]
	},
	xy: {
		label: "XY",
		group: "Hand",
		blurb: "A pad you drag: two values at once",
		bipolar: false,
		outputs: ["x", "y"],
		params: [
			{
				key: "x",
				label: "X",
				min: 0,
				max: 1,
				default: .5,
				step: .001,
				format: "pct"
			},
			{
				key: "y",
				label: "Y",
				min: 0,
				max: 1,
				default: .5,
				step: .001,
				format: "pct"
			},
			AMOUNT
		]
	},
	globals: {
		label: "Transport",
		group: "Periodic",
		blurb: "Whether the song plays, and where it is in the bar",
		bipolar: false,
		outputs: ["playing", "bar"],
		params: [AMOUNT]
	},
	voltage: {
		label: "CV",
		group: "Combine",
		blurb: "A voltage from the patch, as a modulator",
		bipolar: true,
		outputs: ["out"],
		host: true,
		params: [{
			key: "range",
			label: "Range",
			min: 0,
			max: 1,
			default: 0,
			step: 1,
			options: ["±5 V", "0–10 V"]
		}, AMOUNT]
	},
	transient: {
		label: "Transient",
		group: "Audio",
		blurb: "Follows the hits of a band or of the device’s audio",
		bipolar: false,
		outputs: ["env", "hit"],
		params: [
			{
				key: "source",
				label: "Source",
				min: 0,
				max: TRANSIENT_SOURCES.length - 1,
				default: 0,
				step: 1,
				options: TRANSIENT_SOURCES
			},
			{
				key: "speed",
				label: "Speed",
				min: -1,
				max: 100,
				default: -1,
				step: 1,
				unit: "%",
				auto: true,
				showWhen: ownHits
			},
			{
				key: "sens",
				label: "Sens",
				min: 0,
				max: 24,
				default: 3,
				step: .1,
				unit: "dB",
				showWhen: ownHits
			},
			AMOUNT
		]
	}
};
/** Stable text for a routing's target — the key routings and the Inspector group by. */
function modTargetKey(target) {
	return target.kind === "param" ? target.key : target.kind === "modulator" ? `mod:${target.modulatorId}/${target.key}` : target.kind === "mixer" ? `mix:${target.key}` : `${target.deviceId}/${target.key}`;
}
//#endregion
//#region src/lib/modStage.ts
var taperCode = (t) => t === "log" ? [1, 1] : typeof t === "number" && t > 0 ? [2, t] : [0, 1];
/**
* Stages a device's modulators, routings and targets on a core and commits them. Each modulator's params go by index in
* MODULATOR_INFO's order, its type by MOD_CORE_TYPES. `targets`: the parameters to stage (a list), or, for a core with
* its own, the index a routing's target key names (a function). `handleOf` gives each modulator id a stable number, so a
* surviving modulator keeps its running state. Routings that are bypassed or name a missing modulator or target are
* left out (they stay in the document, unresolved).
*/
function stageModStructure(stager, modulators, routings, targets, handleOf) {
	stager.begin();
	const index = /* @__PURE__ */ new Map();
	const source = (src) => {
		const i = src ? index.get(src.modulatorId) : void 0;
		if (i === void 0) return [-1, 0];
		return [i, Math.max(0, MODULATOR_INFO[modulators[i].type].outputs.indexOf(src.output))];
	};
	modulators.forEach((m, i) => index.set(m.id, i));
	for (const m of modulators) {
		const [aM, aO] = source(m.inputs?.a), [bM, bO] = source(m.inputs?.b), [tM, tO] = source(m.inputs?.trigger);
		const i = stager.addModulator(handleOf(m.id), MOD_CORE_TYPES.indexOf(m.type), m.on ? 1 : 0, m.perVoice ? 1 : 0, m.seed ?? 1, aM, aO, bM, bO, tM, tO);
		if (i < 0) continue;
		MODULATOR_INFO[m.type].params.forEach((spec, k) => stager.setParam(i, k, m.params[spec.key] ?? spec.default));
		(m.steps ?? []).forEach((v, k) => stager.setStep(i, k, v));
		[...m.points ?? []].sort((a, b) => a.x - b.x).forEach((p, k) => {
			stager.setPoint(i, k, p.x, p.y, p.curve ?? 0);
			if (p.kind && p.kind !== "corner") stager.setPointKind(i, k, POINT_KINDS.indexOf(p.kind));
		});
	}
	let targetOf;
	if (typeof targets === "function") targetOf = targets;
	else {
		const map = /* @__PURE__ */ new Map();
		for (const t of targets) {
			const [taper, exponent] = taperCode(t.taper);
			const k = stager.addTarget?.(t.min, t.max, taper, exponent, t.perVoice ? 1 : 0) ?? -1;
			if (k >= 0) map.set(t.key, k);
		}
		targetOf = (key) => map.get(key);
	}
	for (const r of routings) {
		if (!r.on) continue;
		const [mi, out] = source(r.source);
		if (mi < 0) continue;
		let k;
		if (r.target.kind === "modulator") {
			const tm = index.get(r.target.modulatorId), key = r.target.key;
			const pk = tm === void 0 ? -1 : MODULATOR_INFO[modulators[tm].type].params.findIndex((p) => p.key === key && !p.options);
			if (tm === void 0 || pk < 0) continue;
			k = stager.addModulatorRouting(mi, out, tm, pk, r.amount, r.polarity === "unipolar" ? 1 : 0);
		} else {
			const ti = targetOf(modTargetKey(r.target));
			if (ti === void 0) continue;
			k = stager.addRouting(mi, out, ti, r.amount, r.polarity === "unipolar" ? 1 : 0);
		}
		const curve = r.curve ? MOD_CURVES.indexOf(r.curve) : 0;
		if (k >= 0 && curve > 0) stager.setRoutingCurve(k, curve);
		const [si, so] = source(r.scaleBy);
		if (k >= 0 && si >= 0) stager.setRoutingScale(k, si, so);
	}
	stager.commit();
}
//#endregion
//#region src/worklets/lib/synth/perVoiceTargets.ts
/** The per-voice targets (routing keys), staged in this order. */
var PER_VOICE_TARGET_KEYS = [
	"pitch",
	"cutoff",
	"res",
	"amp"
];
//#endregion
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/dan-worrall-youtube-326c32/plugins/core/mod/mod-core.wasm
var mod_core_default = "AGFzbQEAAAABlgImYAF/AX9gAX8AYAN/f38AYAF8AXxgA39/fwF/YAR/f39/AGACf38BfGAEf39/fwF/YAAAYAJ/fwF/YAR/f398AGADf39/AXxgAnx/AX9gAnx8AXxgAnx/AXxgBX9/f39/AGACf38AYAR/fn9/AX9gDH9/f39/fH9/f39/fwF/YAZ/f398fHwAYAZ/fHx/fH8Bf2AGf39/f3x/AX9gB39/f39/fH8Bf2AEf3x8fABgAn98AGAGf3x/f3x8AGAGf3x/f39/AGACf3wBf2AFf398fHwAYAR/f39/AXxgAn98AXxgBH98fHwBfGAEf398fwF8YAV8fH98fAF8YAN/fn8BfmACfn8Bf2AHf3x/f39/fwF/YAABfwKMAQQDZW52H2Vtc2NyaXB0ZW5fbm90aWZ5X21lbW9yeV9ncm93dGgAARZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX2Nsb3NlAAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQAHFndhc2lfc25hcHNob3RfcHJldmlldzEHZmRfc2VlawARA1pZCAwBCQICCAAAAAESCgoTBRQVAhYFCgEHAgEXARgZGhscBgYGCwsdBgkLBh4HHyAhAwMMAwMDAw0IDQ4FAgUPCQIFAgAAAAEABCIACQ4HAgACIw8kEAEBJRAEBQFwAQcHBQYBASCAgAIGCAF/AUGAqgULB/wFKQZtZW1vcnkCAAptb2RfY3JlYXRlAAULbW9kX2Rlc3Ryb3kABgZtb2RfaW8ABwxtb2RfZXh0ZXJuYWwACwltb2RfdW5pdHMADAltb2RfYmFzZXMADQltb2RfYmVnaW4ADhFtb2RfYWRkX21vZHVsYXRvcgAPDW1vZF9zZXRfcGFyYW0AEAxtb2Rfc2V0X3N0ZXAAEQ1tb2Rfc2V0X3BvaW50ABISbW9kX3NldF9wb2ludF9raW5kABMObW9kX2FkZF90YXJnZXQAFA9tb2RfYWRkX3JvdXRpbmcAFRVtb2Rfc2V0X3JvdXRpbmdfY3VydmUAFhltb2RfYWRkX21vZHVsYXRvcl9yb3V0aW5nABcVbW9kX3NldF9yb3V0aW5nX3NjYWxlABgObW9kX2xpdmVfcGFyYW0AGQptb2RfY29tbWl0ABoTbW9kX3RyYW5zcG9ydF9iZWdpbgAdEW1vZF90cmFuc3BvcnRfYWRkAB4UbW9kX3RyYW5zcG9ydF9jb21taXQAHw1tb2Rfc2V0X21ldGVyACAObW9kX3B1c2hfZXZlbnQAIQttb2RfcHJvY2VzcwAiDW1vZF9saXZlX3VuaXQAJQ1tb2RfYmFzZV91bml0ACYObW9kX3ZvaWNlX3VuaXQAKBNtb2RfbW9kdWxhdG9yX3ZhbHVlACkZbW9kX21vZHVsYXRvcl92b2ljZV92YWx1ZQAqFm1vZF9tb2R1bGF0b3JfcG9zaXRpb24AKxVtb2RfbW9kdWxhdG9yX2JpcG9sYXIALBhtb2RfbW9kdWxhdG9yX3BhcmFtX3VuaXQALRZtb2RfbW9kdWxhdG9yX3Jlc3RhcnRzAC4LbW9kX2JlYXRfYXQALxlfX2luZGlyZWN0X2Z1bmN0aW9uX3RhYmxlAQALX2luaXRpYWxpemUAPAhzZXRUaHJldwBcGV9lbXNjcmlwdGVuX3N0YWNrX3Jlc3RvcmUAWhxlbXNjcmlwdGVuX3N0YWNrX2dldF9jdXJyZW50AFsJDAEAQQELBgRLTE1XWAwCogMKwtcEWS8AQfSoAUGAqgU2AgBB3KgBQSo2AgBB+KgBQYCABDYCAEH8qAFBwKQBKAIANgIAC8MsAgV/A3xB2KgaEEkiAyAARAAAAAAAcOdAIABEAAAAAAAAAABkGyIARAAAAAAAcOdAIABEAAAAAAAAAABkGzkDACADQRBBASABIAFBAUwbIgEgAUEQThs2AgggA0EQaiEFA0AgBSAGaiIEQQE7AQggBEL/////DzcDACAEQRBqQQBB5AL8CwAgBEKAgICAgICA+D83A/gCQYADIQIDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIAJBgAJqIgJBgBNHDQALIARBADYCmBMgBEKAgICAcDcDkBMgBEKAgICAcDcDiBMgBEKAgICAcDcDgBMgBkGgE2oiBkGAtAJHDQALIANBADYCkLQCQYi0AiECA0AgAiAFaiIBQQA2AlwgAUKAgICAcDcCVCABQoCAgIBwNwJMIAFBADoASCABQgA3A0AgAUIANwI0IAFCADcCLCABQoCAgIBwNwIkIAFCgICAgHA3AhwgAUEAOgAYIAFCADcDECABQQA2AgggAUIANwMAIAJB4ABqIgJBiMwCRw0ACyADQQA2ApjMAkGQzAIhAgNAIAIgBWoiAUEAOgCYASABQoCAgICAgID4PzcDkAEgAUEANgKIASABQoCAgICAgID4PzcDgAEgAUIANwN4IAFBADoAcCABQoCAgICAgID4PzcDaCABQQA2AmAgAUKAgICAgICA+D83A1ggAUIANwNQIAFBADoASCABQoCAgICAgID4PzcDQCABQQA2AjggAUKAgICAgICA+D83AzAgAUIANwMoIAFBADoAICABQoCAgICAgID4PzcDGCABQQA2AhAgAUKAgICAgICA+D83AwggAUIANwMAIAJBoAFqIgJBkOwDRw0ACyADQQA2AqDsAyADQajsA2ohBUEAIQYDQCAFIAZqIgRBATsBCCAEQv////8PNwMAIARBEGpBAEHkAvwLACAEQoCAgICAgID4PzcD+AJBgAMhAgNAIAIgBGoiAUEANgIYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDICABQgA3AyggAUIANwMwIAFBADYCOCABQgA3A0AgAUIANwNIIAFCADcDUCABQQA2AlggAUIANwNgIAFCADcDaCABQgA3A3AgAUEANgJ4IAFBADYCmAEgAUIANwOQASABQgA3A4gBIAFCADcDgAEgAUEANgK4ASABQgA3A7ABIAFCADcDqAEgAUIANwOgASABQgA3A8ABIAFCADcDyAEgAUIANwPQASABQQA2AtgBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFBADYC+AEgAkGAAmoiAkGAE0cNAAsgBEEANgKYEyAEQoCAgIBwNwOQEyAEQoCAgIBwNwOIEyAEQoCAgIBwNwOAEyAGQaATaiIGQYC0AkcNAAsgA0EANgKooAZBiLQCIQIDQCACIAVqIgFBADYCXCABQoCAgIBwNwJUIAFCgICAgHA3AkwgAUEAOgBIIAFCADcDQCABQgA3AjQgAUIANwIsIAFCgICAgHA3AiQgAUKAgICAcDcCHCABQQA6ABggAUIANwMQIAFBADYCCCABQgA3AwAgAkHgAGoiAkGIzAJHDQALIANBADYCsLgGQZDMAiECA0AgAiAFaiIBQQA6AJgBIAFCgICAgICAgPg/NwOQASABQQA2AogBIAFCgICAgICAgPg/NwOAASABQgA3A3ggAUEAOgBwIAFCgICAgICAgPg/NwNoIAFBADYCYCABQoCAgICAgID4PzcDWCABQgA3A1AgAUEAOgBIIAFCgICAgICAgPg/NwNAIAFBADYCOCABQoCAgICAgID4PzcDMCABQgA3AyggAUEAOgAgIAFCgICAgICAgPg/NwMYIAFBADYCECABQoCAgICAgID4PzcDCCABQgA3AwAgAkGgAWoiAkGQ7ANHDQALIANBADYCuNgHQcDYByEGA0AgAyAGaiICQQE7AQggAkL/////DzcDACACQRBqQQBB5AL8CwAgAkKAgICAgICA+D83A/gCQYADIQQDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIARBgAJqIgRBgBNHDQALIAJBADYCmBMgAkKAgICAcDcDkBMgAkKAgICAcDcDiBMgAkKAgICAcDcDgBMgAkGgE2pBAEGQBPwLACACQgA3A9gXIAJBADYC0BcgAkKAgICAgICA/P8ANwPIFyACQoCAgICAgID8/wA3A8AXIAJCADcDuBcgAkKAgICAgICA/P8ANwOwFyACQgA3A+AXIAJCADcD6BcgAkIANwPwFyACQoCAgICAgICnwAA3A/gXIAJBgBhqQQBBlAr8CwAgAkEAOwHIIiACQgA3A8AiIAJCADcDuCIgAkIANwOwIiACQgA3A6giIAJCADcDoCIgAkIANwOYIiACQQE6AMoiIAJByyJqQQBByQD8CwAgAkGYI2pBAEHCAfwLACACQgA3A/AkIAJCADcD6CQgAkIANwPgJCACQn83A/gkIAJCfzcDgCUgAkJ/NwOIJSACQgA3A6glIAJBADYCoCUgAkKAgICAgICA+D83A5glIAJC/////x83A5AlIAJCADcDsCUgAkIANwPAJSACQoCAgICAgID4/wA3A7glIAJCADcDyCUgAkKAgICAgICA/P8ANwPQJSACQdglakEAQYAB/AsAIAJCADcD+CYgAkKAgICAgICA+D83A/AmIAJCADcD6CYgAkEBOgDgJiACQoCAgICAgID8/wA3A9gmIAJCADcDgCcgAkIANwOIJyACQgA3A5AnIAJCADcDsCcgAkKAgICAgICA+L9/NwOoJyACQoCAgICAgID4v383A6AnIAJBBzYCnCcgAkEBOgCYJyACQgA3A7gnIAJCADcDwCcgAkIANwPIJyACQgA3A9AnIAJCADcD2CcgAkKAgICAgICA+L9/NwPgJyACQgA3A+gnIAJCgICAgICAgPg/NwPwJyACQgA3A5AoIAJCADcDiCggAkIANwOAKCACQgA3A/gnIAJBADYCpCggAkEANgLYKCACQgA3A9AoIAJCgICAgICAgPg/NwPIKCACQoCAgICAgID4PzcDwCggAkIANwO4KCACQoCAgICAgID4v383A7AoIAJCgICAgICAgITAADcDqCggAkEAOgCgKCACQoCAgICAgNDHQDcDmChBwOQMIQUgBkHgKGoiBkHA5AxHDQALA0AgAyAFaiICQQE7AQggAkL/////DzcDACACQRBqQQBB5AL8CwAgAkKAgICAgICA+D83A/gCQYADIQQDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIARBgAJqIgRBgBNHDQALIAJBADYCmBMgAkKAgICAcDcDkBMgAkKAgICAcDcDiBMgAkKAgICAcDcDgBMgAkGgE2pBAEGQBPwLACACQgA3A9gXIAJBADYC0BcgAkKAgICAgICA/P8ANwPIFyACQoCAgICAgID8/wA3A8AXIAJCADcDuBcgAkKAgICAgICA/P8ANwOwFyACQgA3A+AXIAJCADcD6BcgAkIANwPwFyACQoCAgICAgICnwAA3A/gXIAJBgBhqQQBBlAr8CwAgAkEAOwHIIiACQgA3A8AiIAJCADcDuCIgAkIANwOwIiACQgA3A6giIAJCADcDoCIgAkIANwOYIiACQQE6AMoiIAJByyJqQQBByQD8CwAgAkGYI2pBAEHCAfwLACACQgA3A/AkIAJCADcD6CQgAkIANwPgJCACQn83A/gkIAJCfzcDgCUgAkJ/NwOIJSACQgA3A6glIAJBADYCoCUgAkKAgICAgICA+D83A5glIAJC/////x83A5AlIAJCADcDsCUgAkIANwPAJSACQoCAgICAgID4/wA3A7glIAJCADcDyCUgAkKAgICAgICA/P8ANwPQJSACQdglakEAQYAB/AsAIAJCADcD+CYgAkKAgICAgICA+D83A/AmIAJCADcD6CYgAkEBOgDgJiACQoCAgICAgID8/wA3A9gmIAJCADcDgCcgAkIANwOIJyACQgA3A5AnIAJCADcDsCcgAkKAgICAgICA+L9/NwOoJyACQoCAgICAgID4v383A6AnIAJBBzYCnCcgAkEBOgCYJyACQgA3A7gnIAJCADcDwCcgAkIANwPIJyACQgA3A9AnIAJCADcD2CcgAkKAgICAgICA+L9/NwPgJyACQgA3A+gnIAJCgICAgICAgPg/NwPwJyACQgA3A5AoIAJCADcDiCggAkIANwOAKCACQgA3A/gnIAJBADYCpCggAkEANgLYKCACQgA3A9AoIAJCgICAgICAgPg/NwPIKCACQoCAgICAgID4PzcDwCggAkIANwO4KCACQoCAgICAgID4v383A7AoIAJCgICAgICAgITAADcDqCggAkEAOgCgKCACQoCAgICAgNDHQDcDmCggBUHgKGoiBUHA8BFHDQALIANBwPARakEAQcgA/AsAQYjxESECA0AgAiADaiIBQQA2AlwgAUKAgICAcDcCVCABQoCAgIBwNwJMIAFBADoASCABQgA3A0AgAUIANwI0IAFCADcCLCABQoCAgIBwNwIkIAFCgICAgHA3AhwgAUEAOgAYIAFCADcDECABQQA2AgggAUIANwMAIAJB4ABqIgJBiIkSRw0ACyADQQA2AoiJEkGQiRIhAgNAIAIgA2oiAUEANgJcIAFCgICAgHA3AlQgAUKAgICAcDcCTCABQQA6AEggAUIANwNAIAFCADcCNCABQgA3AiwgAUKAgICAcDcCJCABQoCAgIBwNwIcIAFBADoAGCABQgA3AxAgAUEANgIIIAFCADcDACACQeAAaiICQZChEkcNAAsgA0EANgKQoRIgA0GgtRNqQQBBgIAE/AsAIANBmKESakEAQYWUAfwLAEGgtRchAgNAIAIgA2oiAUJ/NwNIIAFCADcDQCABQoCAgICAgICnwAA3AzggAUKAgICAcDcDMCABQgA3AyggAUJ/NwMgIAFCADcDGCABQoCAgICAgICnwAA3AxAgAUKAgICAcDcDCCABQgA3AwAgAkHQAGoiAkGg1RhHDQALIANBoNUYakEAQcwB/AsAIANB7NYYakH/AUHEAPwLAEGw1xghAgNAIAIgA2oiAUIANwMIIAFCADcDACABQgA3AxggAUKAgICAgICAr8AANwMQIAFCADcDICABQgA3AzAgAUKAgICAgICAr8AANwMoIAFCADcDOCABQgA3A0ggAUKAgICAgICAr8AANwNAIAFCADcDUCABQoCAgICAgICvwAA3A1ggAkHgAGoiAkGw4xhHDQALIANCADcD8OMYIANCgICAgICAgPg/NwPo4xggA0KtgoCA4PgANwPg4xggA0KBgICAwAE3A9jjGCADQoCAgICAgNzjwAA3A9DjGCADQgA3A8jjGCADQQA2AsDjGCADQn83A7jjGCADQQA2ArTjGCADQgA3A/jjGCADQgA3A4DkGCADQgA3A4jkGCADQQA6AID6GSADQgA3A/j5GSADQoCAgICAgID4PzcDkOQYIANBmOQYakEAQdyVAfwLACADQQA7AYj6GSADQYz6GWpBAEGNAvwLACADQgA3A7DXGCADQoCAgICAgICIwAA3A6D8GSADQgA3A7jXGCADQQE2ArDjGCADQoCAgICAgICvwAA3A8DXGCAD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BEAgBCABIAhrQQN0aiEDIAIrAwAhCwNAIAQgCzkDACAEQQhqIgQgA0cNAAsgACADNgIEDwsgACAFIAFBA3RqNgIEDwsgBQRAIAAgBTYCBCAFEEogAEEANgIIIABCADcCAEEAIQMLAkAgAUGAgICAAk8NAEH/////ASADQQJ1IgQgASABIARJGyADQfj///8HTxsiA0GAgICAAk8NACAAIANBA3QiAxBJIgc2AgAgACADIAdqNgIIIAIrAwAhCyAHIQMgAUEDdCIJQQhrIgFBA3ZBAWpBB3EiBgRAQQAhBANAIAMgCzkDACADQQhqIQMgBEEBaiIEIAZHDQALCyAHIAlqIQQgAUE4TwRAA0AgAyALOQM4IAMgCzkDMCADIAs5AyggAyALOQMgIAMgCzkDGCADIAs5AxAgAyALOQMIIAMgCzkDACADQUBrIgMgBEcNAAsLIAAgBDYCBA8LEAoAC8UEAQR/IwBBEGsiAiQAIAJBlgk2AgAjAEEQayIAJAAgACACNgIMQaCfASgCACEAIwBB0AFrIgMkACADIAI2AswBIANBoAFqQQBBKPwLACADIAMoAswBNgLIAUEAIANByAFqIANB0ABqIANBoAFqEFFBAE4EQCAAIAAoAgAiAkFfcTYCAAJAAkACQCAAKAIwRQRAIABB0AA2AjAgAEEANgIcIABCADcDECAAKAIsIQEgACADNgIsDAELIAAoAhANAQsgABBODQELIAAgA0HIAWogA0HQAGogA0GgAWoQURoLIAJBIHEhAiABBEAgAEEAQQAgACgCJBEEABogAEEANgIwIAAgATYCLCAAQQA2AhwgACgCFBogAEIANwMQCyAAIAAoAgAgAnI2AgALIANB0AFqJABBjAwhAgNAIAIiAUEEaiECQYCChAggASgCACIDayADckGAgYKEeHFBgIGChHhGDQALA0AgASICQQFqIQEgAi0AAA0ACyACQQFrLQAAQQpHBEACQAJAIAAoAkwiAUEATgRAIAFFDQFB3KgBKAIAIAFB/////wNxRw0BCwJAIAAoAlBBCkYNACAAKAIUIgEgACgCEEYNACAAIAFBAWo2AhQgAUEKOgAADAILIAAQWQwBCyAAQcwAaiICIgEgASgCACIBQf////8DIAEbNgIAAkACQCAAKAJQQQpGDQAgACgCFCIBIAAoAhBGDQAgACABQQFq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QfgS/AsAIAVCgICAgICAgPg/NwP4AiAFQQA2AvACIAVBAToACCAFQv////8PNwMAQYADIQIDQCACIAVqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIAJBgAJqIgJBgBNHDQALIAVBADYCmBMgBUKAgICAcDcDkBMgBUKAgICAcDcDiBMgBUKAgICAcDcDgBMgHkEAQZAE/AsAIAVBADYC0BcgBUKAgICAgICA/P8ANwPIFyAFQoCAgICAgID8/wA3A8AXIAVCADcDuBcgBUKAgICAgICA/P8ANwOwFyAOQgA3AxggDkIANwMQIA5CADcDCCAOQgA3AwAgBUKAgICAgICAp8AANwP4FyAdQQBBlAr8CwAgC0EAOwEwIAtCADcDKCALQgA3AyAgC0IANwMYIAtCADcDECALQgA3AwggC0IANwMAIAVBAToAyiIgH0EAQckA/AsAIBxBAEHCAfwLACAUQgA3AxAgFEIANwMIIBRCADcDACAMQX82AhggDEJ/NwMQIAxCfzcDCCAMQn83AwAgBUEANgKgJSAFQoCAgICAgID4PzcDmCUgBUEBNgKUJSATQgA3AwggE0IANwMAIAVCgICAgICAgPj/ADcDuCUgFkIANwMIIBZCADcDACAFQoCAgICAgID8/wA3A9AlIBtBAEGAAfwLACAFQQE6AOAmIAVCgICAgICAgPz/ADcD2CYgCkIANwMwIApCADcDKCAKQgA3AyAgCkIANwMYIApCADcDECAKQgA3AwggCkIANwMAIAVCgICAgICAgPg/NwPwJiANQgA3AxggDUIANwMQIA1CADcDCCANQgA3AwAgBUKAgICAgICA+L9/NwOoJyAFQoCAgICAgID4v383A6AnIAVBBzYCnCcgBUEBOgCYJyAQQgA3AyggEEIANwMgIBBCADcDGCAQQgA3AxAgEEIANwMIIBBCADcDACAFQoCAgICAgID4PzcD8CcgBUIANwPoJyAFQoCAgICAgID4v383A+AnIA9CADcDKCAPQgA3AyAgD0IANwMYIA9CADcDECAPQgA3AwggD0IANwMAIAVBADYC2CggBUIANwPQKCAFQoCAgICAgID4PzcDyCggBUKAgICAgICA+D83A8AoIAVCADcDuCggBUKAgICAgICA+L9/NwOwKCAFQoCAgICAgICEwAA3A6goIAVBADYCpCggBUKAgICAgIDQx0A3A5goIBUgEUHgKGxqIAVB3Cj8CgAAIAUoAuQoIQQMAQsgFSARQeAobGogAkHcKPwKAAALIBUgEUHgKGxqIgcgBUHgKGpBnBP8CgAAAkAgBEEWTwRAIAdCfzcD+CQgB0L/////HzcDkCUgB0J/NwOIJUF/IQMgB0F/NgKAJQwBC0EBIARBuAZsIhIoAoATIgEgAUEBTBshAyASQYANaiEBQQAhAgJAA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICA4ABRBEAgIKciCCgAAEH05KW7BnMgCC8ABEHJ3AFzckUNAgsgAkEBaiICIANHDQALQX8hAgsgByACNgL4JEEAIQICQANAIAEgAkEGdGopAwAiIEKAgICAcINCgICAgMAAUQRAICCnKAAAQezejdsGRg0CCyACQQFqIgIgA0cNAAtBfyECCyAHIAI2AoglQQAhAgJAA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAABB8/K5mwZGDQILIAJBAWoiAiADRw0AC0F/IQILIAcgAjYCkCVBASASKAKAEyICIAJBAUwbIQJBkQtB4wogBEEIRiISGyEIQQAhAwJAA0AgASADQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAAAgCCgAAEYNAgsgA0EBaiIDIAJHDQALQX8hAwsgByADNgKMJSAHQX9BASASGzYClCVBACEDAkADQCABIANBBnRqKQMAIiBCgICAgHCDQoCAgIAwUQRAICCnIggvAABB6dwBcyAILQACQcEAc3JFDQILIANBAWoiAyACRw0AC0F/IQMLIAcgAzYC/CRBACEDAkADQCABIANBBnRqKQMAIiBCgICAgHCDQoCAgIAwUQRAICCnIggvAABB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AiADIARqIgMpAxA3AxAgAiADKQMINwMIIAIgAykDADcDACABQQFqIgEgACgCsOMYIgJIDQALQQEhBCACQQFKBEADQCAFIARBGGxqIgErAxAhByABKwMIIQggASkDACEGIAQhAQJAA0AgBSABQRhsaiICQRhrIgMpAwAgBlcNASACIAMpAxA3AxAgAiADKQMINwMIIAIgAykDADcDACABQQFKIQIgAUEBayEBIAINAAtBACEBCyAFIAFBGGxqIgEgBzkDECABIAg5AwggASAGNwMAIARBAWoiBCAAKAKw4xhIDQALCyAAQQA2ArTjGAsLTgEBfiABvSICQgF9Qv7///////8HViACQgBTIAJC////////////AINCgICAgICAgAh9Qv/////////v/wBWcnFFBEAgACABOQOg/BkLC88BAgN/AX4gACgCoNUYIgZB/wNMBEAgAfwGIQkgACAGQQFqNgKg1RggAEGgtRdqIQgCQCAGQQBMDQADQCAIIAZBKGxqIgBBKGsiBykDACAJVw0BIAAgBykDIDcDICAAIAcpAxg3AxggACAHKQMQNwMQIAAgBykDCDcDCCAAIAcpAwA3AwAgBkEBSiEAIAZBAWshBiAADQALQQAhBgsgCCAGQShsaiIAQn83AyAgACAFOQMYIAAgBDkDECAAIAM2AgwgACACNgIIIAAgCTcDAAsLv0oEKn8HfAZ+An0jAEEQayIWJAAgACgC1KgaIgYgAkgEQCAAIAI2AtSoGiAWQQA2AgggAEGo/BlqIAJBAnQgFkEIahAIIBZBADYCCCAAQbT8GWogAkEEdCAWQQhqEAggFkIANwMIIABBwPwZaiACQQl0IBZBCGoQCSAAKALUqBohBgsgACAAKAK0/BkiBzYCjPoZIAAgByAGQTxsajYCyPoZIAAgByAGQThsajYCxPoZIAAgByAGQTRsajYCwPoZIAAgByAGQSxsajYCuPoZIAAgByAGQShsajYCtPoZIAAgByAGQSRsajYCsPoZIAAgByAGQQV0ajYCrPoZIAAgByAGQRxsajYCqPoZIAAgByAGQRhsajYCpPoZIAAgByAGQRRsajYCoPoZIAAgByAGQQR0ajYCnPoZIAAgByAGQQxsIgtqNgKY+hkgACAHIAZBA3QiDmo2ApT6GSAAIAcgBkECdCIQajYCkPoZIAAgByALQQJ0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DAQLIAEgASABIAGiIgCiIgJESVVVVVVVxT+iIAAgBisDCCIDRAAAAAAAAOA/oiACIAAgACAAIABEfNXPWjrZ5T2iROucK4rm5Vq+oKJEff6xV+Mdxz6gokTVYcEZoAEqv6CiRKb4EBEREYE/oKKhoiADoaChIQAMAwsgBisDCCECIAG9QiCIp0H/////B3EiBUH////xA00EQEQAAAAAAADwPyEAIAH8AkUNAwsgASABoiIAIAAgACAAIAAgAETUOIi+6fqovaJExLG0vZ7uIT6gokStUpyAT36SvqCiRJAVyxmgAfo+oKJEd1HBFmzBVr+gokRMVVVVVVWlP6CiIQMgBUGy5sz+A00EQCAAIAOiIAEgAqKhIABEAAAAAAAA4L+ioEQAAAAAAADwP6AhAAwDC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAAgA6IgASACoqEgAEQAAAAAAADgP6IgBKGhoCEADAILIAH8AkUgAb1CgICAgICAgOD/AINC/////////58+WHEEfCABBSABIAEgASABoiIAoiICRElVVVVVVcU/oiAAIAYrAwgiA0QAAAAAAADgP6IgAiAAIAAgACAARHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoQuaIQAMAQsgBisDCCECAnwgAb1CIIinQf////8HcSIFQf////EDTQRARAAAAAAAAPA/IAH8AkUNARoLIAEgAaIiACAAIAAgACAAIABE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6gokSQFcsZoAH6PqCiRHdRwRZswVa/oKJETFVVVVVVpT+goiEDIAVBsubM/gNNBEAgACADoiABIAKioSAARAAAAAAAAOC/oqBEAAAAAAAA8D+gDAELRAAAAAAAAPA/RAAAAAAAANI/IAVBgICAAWutQiCGvyAFQYCApP8DSxsiBKEgACADoiABIAKioSAARAAAAAAAAOA/oiAEoaGgC5ohAAsgBkEQaiQAIAAL0REDBXwIfwN+IAG9Ig9CIIgiEaciCkH/////B3EiByAPpyIIckUEQEQAAAAAAADwPw8LAkACQCAAvSIQQiCIpyILQf////8HcSIJQYCAwP8HSw0AIAlBgIDA/wdGIBCnIg5BAEdxDQAgB0GAgMD/B0sNACAIRQ0BIAdBgIDA/wdHDQELIAAgAaAPCwJAAkACQAJAAkACQAJAAn9BACAQQgBZDQAaQQIgB0H///+ZBEsNABpBACAHQYCAwP8DSQ0AGiAHQRR2IQ0gB0GAgICKBEkNAUEAIAhBswggDWsiDXYiDCANdCAIRw0AGkECIAxBAXFrCyEMIAgNBSAHQYCAwP8HRw0BIAlBgIDA/wNrIA5yDQIgASABoQ8LIAgNBCAHQZMIIA1rIgh2Ig0gCHQgB0cNAEECIA1BAXFrIQwLIAdBgIDA/wNHDQIgD0IAWQ0EIABEAAAAAAAAAABhDQFEAAAAAAAA8D8gAKMPCyAJQYCAwP8DTwRAIAFEAAAAAAAAAAAgD0IAWRsPCyABmkQAAAAAAAAAACAPQgBTGw8LRAAAAAAAAPB/RAAAAAAAAPD/IBBCAFkbDwsgEUKAgICABFEEQCAAIACiDwsgEEIAUw0AIBFCgICA/wNSDQAgAJ8PCyAAmSECAkAgDg0AAkAgC0EASARAIAtBgICAgHhGDQEgC0GAgMD/e0YNASALQYCAQEYNAQwCCyALRQ0AIAtBgIDA/wdGDQAgC0GAgMD/A0cNAQsCQCAPQgBZDQAgAEQAAAAAAAAAAGEEQEQAAAAAAADwfyECDAELRAAAAAAAAPA/IAKjIQILIBBCAFkEQCACDwsgDCAJQYCAwP8Da3JFBEBEAAAAAAAA9H8PCyACmiACIAxBAUYbDwsgDCAQQgBZIghyRQRARAAAAAAAAPR/DwtEAAAAAAAA8D9EAAAAAAAA8L8gDEEBayAIchshBQJ8IAdBgYCAjwRPBEAgB0GBgMCfBE8EQCAJQf//v/8DTQRARAAAAAAAAPB/RAAAAAAAAAAAIA9CAFMbDwtEAAAAAAAA8H9EAAAAAAAAAAAgCkEAShsPCyAJQf7/v/8DTQRAIAVEnHUAiDzkN36iRJx1AIg85Dd+oiAFRFnz+MIfbqUBokRZ8/jCH26lAaIgD0IAUxsPCyAJQYGAwP8DTwRAIAVEnHUAiDzkN36iRJx1AIg85Dd+oiAFRFnz+MIfbqUBokRZ8/jCH26lAaIgCkEAShsPCyACRAAAAAAAAPC/oCIARETfXfgLrlQ+oiAAIACiRAAAAAAAAOA/IAAgAEQAAAAAAADQv6JEVVVVVVVV1T+goqGiRP6CK2VHFfe/oqAiAiACIABEAAAAYEcV9z+iIgOgvUKAgICAcIO/IgAgA6GhDAELIAJEAAAAAAAAQEOiIgAgAiAJQYCAwABJIggbIQIgAL1CIIinIAkgCBsiCUH//z9xIgpBgIDA/wNyIQcgCUEUdUHMd0GBeCAIG2ohCUEAIQgCQCAKQY+xDkkNACAKQfrsLkkEQEEBIQgMAQsgCkGAgID/A3IhByAJQQFqIQkLIAhBA3QiCisDgJwBRAAAAAAAAPA/IAorA+CbASIAIAK9Qv////8PgyAHrUIghoS/IgSgIgKjRAAAAAAAAPB/IAJEAAAAAAAAAABiGyICIAQgAKEiAyAIQRJ0IAdBAXZqQYCAoIACaq1CIIa/IgYgAyACoiIDvUKAgICAcIO/IgKioSAAIAahIASgIAKioaIiACACIAKiIgREAAAAAAAACECgIAAgAyACoKIgAyADoiIAIACiIAAgACAAIAAgAETvTkVKKH7KP6JEZdvJk0qGzT+gokQBQR2pYHTRP6CiRE0mj1FVVdU/oKJE/6tv27Zt2z+gokQDMzMzMzPjP6CioCIGoL1CgICAgHCDvyIAoiADIAYgAEQAAAAAAAAIwKAgBKGhoqAiAyADIAIgAKIiAqC9QoCAgIBwg78iACACoaFE/QM63AnH7j+iIABE9QFbFOAvPr6ioKAiAiAKKwPwmwEiAyACIABEAAAA4AnH7j+iIgSgoCAJtyICoL1CgICAgHCDvyIAIAKhIAOhIAShoQshBCAAIA9CgICAgHCDvyIDoiICIAEgA6EgAKIgASAEoqAiAaAiAL0iD6chCAJAIA9CIIinIgdBgIDAhAROBEAgB0GAgMCEBGsgCHIEQCAFRJx1AIg85Dd+okScdQCIPOQ3fqIPCyABRP6CK2VHFZc8oCAAIAKhZEUNASAFRJx1AIg85Dd+okScdQCIPOQ3fqIPCyAHQYD4//8HcUGAmMOEBEkNACAHQYDovPsDaiAIcgRAIAVEWfP4wh9upQGiRFnz+MIfbqUBog8LIAEgACACoWVFDQAgBURZ8/jCH26lAaJEWfP4wh9upQGiDwtBACEIIAdB/////wdxIgpBgYCA/wNPBH5BAEGAgMAAIApBFHZB/gdrdiAHaiIHQf//P3FBgIDAAHJBkwggB0EUdkH/D3EiCmt2IghrIAggD0IAUxshCCABIAJBgIBAIApB/wdrdSAHca1CIIa/oSICoL0FIA8LQoCAgIBwg78iAEQAAAAAQy7mP6IiAyABIAAgAqGhRO85+v5CLuY/oiAARDlsqAxhXCC+oqAiAqAiASABIAEgAaIiACAAIAAgACAARNCkvnJpN2Y+okTxa9LFQb27vqCiRCzeJa9qVhE/oKJEk72+FmzBZr+gokQ+VVVVVVXFP6CioSIEoiEAIAUCfCABAnwgBEQAAAAAAAAAwKAgAiABIAOhoSICIAEgAqKgoSICRAAAAAAAAAAAYgRAIAAgAqMMAQtEAAAAAAAA+H8gAEQAAAAAAAAAAGMgAEQAAAAAAAAAAGRyRQ0AGkQAAAAAAADwf0QAAAAAAADw/yAARAAAAAAAAAAAZhsLoUQAAAAAAADwP6AiAb0iD0IgiKcgCEEUdGoiB0H//z9MBEAgASAIED4MAQsgD0L/////D4MgB61CIIaEvwuiIQALIAALBAAQBAuDBAIEfgJ/AkACQCABvSIEQgGGIgJQDQAgAb1C////////////AINCgICAgICAgPj/AFYNACAAvSIFQjSIp0H/D3EiBkH/D0cNAQsgACABoiIBIAGjDwsgAiAFQgGGIgNaBEAgAEQAAAAAAAAAAKIgACACIANRGw8LIARCNIinQf8PcSEHAn4gBkUEQEEAIQYgBUIMhiICQgBZBEADQCAGQQFrIQYgAkIBhiICQgBZDQALCyAFQQEgBmuthgwBCyAFQv////////8Hg0KAgICAgICACIQLIQICfiAHRQRAQQAhByAEQgyGIgNCAFkEQANAIAdBAWshByADQgGGIgNCAFkNAAsLIARBASAHa62GDAELIARC/////////weDQoCAgICAgIAIhAshBCAGIAdKBEADQAJAIAIgBH0iA0IAUw0AIAMiAkIAUg0AIABEAAAAAAAAAACiDwsgAkIBhiECIAZBAWsiBiAHSg0ACyAHIQYLAkAgAiAEfSIDQgBTDQAgAyICQgBSDQAgAEQAAAAAAAAAAKIPCyACQv////////8HWARAA0AgBkEBayEGIAIiA0IBhiECIANCgICAgICAgARUDQALCyAFQoCAgICAgICAgH+DIQMCfiAGQQBKBEAgAkKAgICAgICACH0gBq1CNIaEDAELIAJBASAGa62ICyADhL8LqAEAAkAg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IAxB/////wdzSg0DQT0hDyANIAggDGoiByAHIA1IGyIEIAlLDQQgAEEgIAQgByAFEFYgACAQIAwQUiAAQTAgBCAHIAVBgIAEcxBWIABBMCAIIA5BABBWIAAgCiAOEFIgAEEgIAQgByAFQYDAAHMQVgwBCwsLQQAhCwwDC0E9IQ8LQcikASAPNgIAC0F/IQsLIAZBQGskACALC8cBAQN/IAAtAABBIHFFBEACQCAAKAIQIgMEfyADBSAAEE4NASAAKAIQCyAAKAIUIgRrIAJJBEAgACABIAIgACgCJBEEABoMAQsCQAJAIAAoAlBBAEgNACACRQ0AIAIhAwNAIAEgA2oiBUEBay0AAEEKRwRAIANBAWsiAw0BDAILCyAAIAEgAyAAKAIkEQQAIANJDQIgAiADayECIAAoAhQhBAwBCyABIQULIAIEQCAEIAUgAvwKAAALIAAgACgCFCACajYCFAsLC3MBBX8gACgCACIDLAAAQTBrIgJBCUsEQEEADwsDQEF/IQQgAUHMmbPmAE0EQEF/IAIgAUEKbCIBaiACIAFB/////wdzSxshBAsgACADQQFqIgI2AgAgAywAASEFIAQhASACIQMgBUEwayICQQpJDQALIAELswQAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAUEJaw4SAAECBQMEBgcICQoLDA0ODxAREgsgAiACKAIAIgFBBGo2AgAgACABKAIANgIADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABMgEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMwEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMAAANwMADwsgAiACKAIAIgFBBGo2AgAgACABMQAANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKwMAOQMADwsgACACEFgLC4gBAgJ/AX4gAEKAgICAEFoEQANAIAFBAWsiASAAIgQgAEIKgCIAQgp+fadBMHI6AAAgBEL/////nwFWDQALCyAApyECIABCCloEQANAIAFBAWsiASACIgMgAkEKbiICQQpsa0EwcjoAACADQeMASw0ACwsgAgRAIAFBAWsiASACQTByOgAACyABC3IBAX8jAEGAAmsiBSQAAkAgAiADTA0AIARBgMAEcQ0AIAIgA2siA0GAAiADQYACSSICGyIEBEAgBSABIAT8CwALIAJFBEADQCAAIAVBgAIQUiADQYACayIDQf8BSw0ACwsgACAFIAMQUgsgBUGAAmokAAvJFwMRfwF8A34jAEGwBGsiDCQAIAxBADYCrAQCQCABvSIZQgBTBEBBASEQQaAIIRMgAZoiAb0hGQwBCyAEQYAQcQRAQQEhEEGjCCETDAELQaYIQaEIIARBAXEiEBshEyAQRSEXCwJAIBlCgICAgICAgPj/AINCgICAgICAgPj/AFEEQCAAQSAgAiAQQQNqIgYgBEH//3txEFYgACATIBAQUiAAQYsKQfMLIAVBIHEiBxtB0ApB9wsgBxsgASABYhtBAxBSIABBICACIAYgBEGAwABzEFYgAiAGIAIgBkobIQoMAQsgDEGQBGohEgJAAn8CQCABIAxBrARqEFAiASABoCIBRAAAAAAAAAAAYgRAIAwgDCgCrAQiBkEBazYCrAQgBUEgciIVQeEARw0BDAMLIAVBIHIiFUHhAEYNAiAMKAKsBCEUQQYgAyADQQBIGwwBCyAMIAZBHWsiFDYCrAQgAUQAAAAAAACwQaIhAUEGIAMgA0EASBsLIQsgDEHoA0EAIBRBAE4baiIRIQcDQCAHIAH8AyIGNgIAIAdBBGohByABIAa4oUQAAAAAZc3NQaIiAUQAAAAAAAAAAGINAAsCQCAUQQBMBEAgFCEIIBEhCSAHIQYMAQsgESEJIBQhCANAQR0gCCAIQR1PGyEIAkAgB0EEayIGIAlJDQAgCK0hG0IAIRkDQCAGIAY1AgAgG4YgGXwiGiAaQoCU69wDgCIZQoCU69wDfn0+AgAgBkEEayIGIAlPDQALIBpCgJTr3ANUDQAgCUEEayIJIBk+AgALA0AgCSAHIgZJBEAgBkEEayIHKAIARQ0BCwsgDCAMKAKsBCAIayIINgKsBCAGIQcgCEEASg0ACwsgCEEASARAIAtBGWpBCW5BAWohDiAVQeYARiEWA0BBCUEAIAhrIgcgB0EJTxshCgJAIAYgCU0EQEEAQQQgCSgCABshBwwBC0GAlOvcAyAKdiENQX8gCnRBf3MhD0EAIQggCSEHA0AgByAHKAIAIgMgCnYgCGo2AgAgAyAPcSANbCEIIAdBBGoiByAGSQ0AC0EAQQQgCSgCABshByAIRQ0AIAYgCDYCACAGQQRqIQYLIAwgDCgCrAQgCmoiCDYCrAQgESAHIAlqIgkgFhsiByAOQQJ0aiAGIAYgB2tBAnUgDkobIQYgCEEASA0ACwtBACEIAkAgBiAJTQ0AIBEgCWtBAnVBCWwhCEEKIQcgCSgCACIDQQpJDQADQCAIQQFqIQggAyAHQQpsIgdPDQALCyALIAhBACAVQeYARxtrIBVB5wBGIAtBAEdxayIHIAYgEWtBAnVBCWxBCWtIBEAgDEGEYEHsYyAUQQBIG2ogB0GAyABqIgNBCW0iDUECdGohCkEKIQcgAyANQQlsayIDQQdMBEADQCAHQQpsIQcgA0EBaiIDQQhHDQALCwJAIAooAgAiAyADIAduIg4gB2xrIg1FIApBBGoiDyAGRnENAAJAIA5BAXFFBEBEAAAAAAAAQEMhASAHQYCU69wDRw0BIAkgCk8NASAKQQRrLQAAQQFxRQ0BC0QBAAAAAABAQyEBC0QAAAAAAADgP0QAAAAAAADwP0QAAAAAAAD4PyAGIA9GG0QAAAAAAAD4PyANIAdBAXYiD0YbIA0gD0kbIRgCQCAXDQAgEy0AAEEtRw0AIBiaIRggAZohAQsgCiADIA1rIgM2AgAgASAYoCABYQ0AIAogAyAHaiIHNgIAIAdBgJTr3ANPBEADQCAKQQA2AgAgCSAKQQRrIgpLBEAgCUEEayIJQQA2AgALIAogCigCAEEBaiIHNgIAIAdB/5Pr3ANLDQALCyARIAlrQQJ1QQlsIQhBCiEHIAkoAgAiA0EKSQ0AA0AgCEEBaiEIIAMgB0EKbCIHTw0ACwsgCkEEaiIHIAYgBiAHSxshBgsDQCAGIgcgCU0iA0UEQCAGQQRrIgYoAgBFDQELCwJAIBVB5wBHBEAgBEEIcSENDAELIAhBf3NBfyALQQEgCxsiBiAISiAIQXtKcSIKGyAGaiELQX9BfiAKGyAFaiEFIARBCHEiDQ0AQXchBgJAIAMNACAHQQRrKAIAIgpFDQBBCiEDQQAhBiAKQQpwDQADQCAGIg1BAWohBiAKIANBCmwiA3BFDQALIA1Bf3MhBgsgByARa0ECdUEJbCEDIAVBX3FBxgBGBEBBACENIAsgAyAGakEJayIGQQAgBkEAShsiBiAGIAtKGyELDAELQQAhDSALIAMgCGogBmpBCWsiBkEAIAZBAEobIgYgBiALShshCwtBfyEKIAtB/f///wdB/v///wcgCyANciIPG0oNASALIA9BAEdqQQFqIQMCQCAFQV9xIhZBxgBGBEAgCCADQf////8Hc0oNAyAIQQAgCEEAShshBgwBCyASIAggCEEfdSIGcyAGa60gEhBVIgZrQQFMBEADQCAGQQFrIgZBMDoAACASIAZrQQJIDQALCyAGQQJrIg4gBToAACAGQQFrQS1BKyAIQQBIGzoAACASIA5rIgYgA0H/////B3NKDQILIAMgBmoiBiAQQf////8Hc0oNASAAQSAgAiAGIBBqIgUgBBBWIAAgEyAQEFIgAEEwIAIgBSAEQYCABHMQVgJAAkACQCAWQcYARgRAIAxBkARqQQlyIQggESAJIAkgEUsbIgMhCQNAIAk1AgAgCBBVIQYCQCADIAlHBEAgBiAMQZAEak0NAQNAIAZBAWsiBkEwOgAAIAYgDEGQBGpLDQALDAELIAYgCEcNACAGQQFrIgZBMDoAAAsgACAGIAggBmsQUiAJQQRqIgkgEU0NAAsgDwRAIABBgwxBARBSCyAHIAlNDQEgC0EATA0BA0AgCTUCACAIEFUiBiAMQZAEaksEQANAIAZBAWsiBkEwOgAAIAYgDEGQBGpLDQALCyAAIAZBCSALIAtBCU4bEFIgC0EJayEGIAlBBGoiCSAHTw0DIAtBCUohAyAGIQsgAw0ACwwCCwJAIAtBAEgNACAHIAlBBGogByAJSxshCiAMQZAEakEJciEIIAkhBwNAIAggBzUCACAIEFUiBkYEQCAGQQFrIgZBMDoAAAsCQCAHIAlHBEAgBiAMQZAEak0NAQNAIAZBAWsiBkEwOgAAIAYgDEGQBGpLDQALDAELIAAgBkEBEFIgBkEBaiEGIAsgDXJFDQAgAEGDDEEBEFILIAAgBiAIIAZrIgMgCyADIAtIGxBSIAsgA2shCyAHQQRqIgcgCk8NASALQQBODQALCyAAQTAgC0ESakESQQAQViAAIA4gEiAOaxBSDAILIAshBgsgAEEwIAZBCWpBCUEAEFYLIABBICACIAUgBEGAwABzEFYgAiAFIAIgBUobIQoMAQsgEyAFQRp0QR91QQlxaiEPAkAgA0EMSw0AIA8tAAAhBkQAAAAAAADwP0E0IANBAnRrED4hGCAGQS1GBEAgGCABmiAYoaCaIQEMAQsgASAYoCAYoSEBCyASIAwoAqwEIgcgB0EfdSIGcyAGa60gEhBVIgZGBEAgBkEBayIGQTA6AAAgDCgCrAQhBwsgEEECciEOIAVBIHEhCSAGQQJrIg0gBUEPajoAACAGQQFrQS1BKyAHQQBIGzoAACAEQQhxRSADQQBMcSEIIAxBkARqIQcDQCAHIgYgAfwCIgdBgKMBai0AACAJcjoAACABIAe3oUQAAAAAAAAwQKIhAQJAIAZBAWoiByAMQZAEamtBAUcNACABRAAAAAAAAAAAYSAIcQ0AIAZBLjoAASAGQQJqIQcLIAFEAAAAAAAAAABiDQALQX8hCiADQfv///8HIBAgEiANayIJamtKDQAgAEEgIAIgA0ECaiAHIAxBkARqayIGIAZBAmsgA0gbIAYgAxsiCCAJIA5qaiIHIAQQViAAIA8gDhBSIABBMCACIAcgBEGAgARzEFYgACAMQZAEaiAGEFIgAEEwIAggBmtBAEEAEFYgACANIAkQUiAAQSAgAiAHIARBgMAAcxBWIAIgByACIAdKGyEKCyAMQbAEaiQAIAoLuQUCBn4DfyABIAEoAgBBB2pBeHEiAUEQajYCACAAIAEpAwAhAiABKQMIIQYjAEEgayIJJAAgBkL///////8/gyEDAn4gBkIwiEL//wGDIgSnIghBgfgAa0H9D00EQCADQgSGIAJCPIiEIQMgCEGA+ABrrSEEAkAgAkL//////////w+DIgJCgYCAgICAgIAIWgRAIANCAXwhAwwBCyACQoCAgICAgICACFINACADQgGDIAN8IQMLQgAgAyADQv////////8HViIIGyECIAitIAR8DAELAkAgAiADhFANACAEQv//AVINACADQgSGIAJCPIiEQoCAgICAgIAEhCECQv8PDAELIAhB/ocBSwRAQgAhAkL/DwwBC0GA+ABBgfgAIARQIgobIgAgCGsiAUHwAEoEQEIAIQJCAAwBCyADIANCgICAgICAwACEIAobIQNBACEKIAAgCEcEQCAJQRBqIQogAiEEIAMhBQJAQYABIAFrIghBwABxBEAgAiAIQUBqrYYhBUIAIQQMAQsgCEUNACAFIAitIgeGIARBwAAgCGutiIQhBSAEIAeGIQQLIAogBDcDACAKIAU3AwggCSkDECAJKQMYhEIAUiEKCwJAIAFBwABxBEAgAyABQUBqrYghAkIAIQMMAQsgAUUNACADQcAAIAFrrYYgAiABrSIEiIQhAiADIASIIQMLIAkgAjcDACAJIAM3AwggCSkDCEIEhiAJKQMAIgNCPIiEIQICQCAKrSADQv//////////D4OEIgNCgYCAgICAgIAIWgRAIAJCAXwhAgwBCyADQoCAgICAgICACFINACACQgGDIAJ8IQILIAJCgICAgICAgAiFIAIgAkL/////////B1YiCBshAiAIrQshAyAJQSBqJAAgBkKAgICAgICAgIB/gyADQjSGhCAChL85AwALfAECfyMAQRBrIgEkACABQQo6AA8CQAJAIAAoAhAiAgR/IAIFIAAQTg0CIAAoAhALIAAoAhQiAkYNACAAKAJQQQpGDQAgACACQQFqNgIUIAJBCjoAAAwBCyAAIAFBD2pBASAAKAIkEQQAQQFHDQAgAS0ADxoLIAFBEGokAAsGACAAJAALBAAjAAsfAEH4qQEoAgBFBEBB/KkBIAE2AgBB+KkBIAA2AgALCwuCQaIDAEGACAvdBHh5AHZlbG9jaXR5AGRlY2F5AG1peAAtKyAgIDBYMHgALTBYKzBYIDBYLTB4KzB4IDB4AGxvdwBzbGV3AGVudgBvdXQAbG9vcFN0YXJ0AGFtb3VudABjb3VudAB0cmFuc2llbnQAaGl0AHNlZ21lbnRzAHN0ZXBzAGV4cHJlc3Npb25zAHNlbnMAZ2xvYmFscwBhZHNyAHZlY3RvcgBmbG9vcgBlbnZGb2xsb3dlcgBzaWRlY2hhaW5Gb2xsb3dlcgBwaXRjaEZvbGxvd2VyAHNoYXBlcgB0cmlnZ2VyAGJpcG9sYXIAYmFyAG9wAG1hY3JvAGxmbwBidXR0b24Ac3VzdGFpbgBnYWluAG5hbgB0cmlnSW4AcmFuZG9tAGZhbGwAbG9jawBhdHRhY2sAa2V5dHJhY2sAc21vb3RoAG1hdGgAaGlnaABwbGF5aW5nAGluZgBxdWFudGl6ZQB2YWx1ZQByYXRlAHJpc2UAcGhhc2UAcmVsZWFzZQBwcmVzc3VyZQB0aW1icmUAc2hhcGUAdGltZQBzaW5nbGUAcmFuZ2UAdm9sdGFnZQBtb2RlAGdsaWRlAHNvdXJjZQBsb29wRW5kAHRocmVzaG9sZAB0cmlnVGhyZXNob2xkAHNhbXBsZUhvbGQAc3BlZWQAc3luYwBOQU4ASU5GAGluQgBpbkEALgAobnVsbCkAbGVuZ3RoX2Vycm9yIHdhcyB0aHJvd24gaW4gLWZuby1leGNlcHRpb25zIG1vZGUgd2l0aCBtZXNzYWdlICIlcyIAAADzBAAAAwAAAEAEAAADAEH4DAsNAQAAAAAAAACLBQAABQBBlg0LCxRAAAAAAAAAAAABAEG2DQsP8D8AAAAAAAAAAO4FAAAEAEHWDQsLKkAAAAAAAAAYQAEAQfYNCw/wPwAAAAAAAAAAYwUAAAQAQZYOCw80QAAAAAAAAPA/AAAAAAIAQbYOCw8QQAAAAAAAAAAAbQUAAAUAQdYOCwLwPwBB9g4LD/A/AQAAAAAAAADPBQAADQBBlg8LCvA/AAAAAAAA4D8AQbYPCw/wPwAAAAAAAAAADwUAAAYAQdYPCwLwPwBB6A8LAQEAQfYPCw/wPwAAAAAAAAAATgQAAAYAQY8QCxHAAAAAAAAAAEAAAAAAAADwPwBBthALD/A/AAAAAAAAAAAiBQAABABB1hALC/A/AAAAAAAA8D8BAEH2EAsC8D8AQbYRCwLwPwBB9hELAvA/AEG2EgsC8D8AQfYSCx/wPwAAAAAAAAAACAAAAAQAAAAWBQAABgAAAEAEAAADAEGwEwsNAQAAAAAAAADuBQAABABBzhMLCypAAAAAAAAAIkABAEHuEwsP8D8AAAAAAAAAAGMFAAAEAEGOFAsPREAAAAAAAAAQQAAAAAACAEGuFAsPEEAAAAAAAAAAADcFAAAGAEHOFAsK8D+amZmZmZm5PwBB7hQLD/A/AAAAAAAAAADPBQAADQBBjhULCvA/AAAAAAAA4D8AQa4VCw/wPwAAAAAAAAAADwUAAAYAQc4VCwLwPwBB4BULAQEAQe4VCw/wPwAAAAAAAAAATgQAAAYAQYcWCxHAAAAAAAAAAEAAAAAAAADwPwBBrhYLD/A/AAAAAAAAAAAiBQAABABBzhYLC/A/AAAAAAAA8D8BAEHuFgsC8D8AQa4XCwLwPwBB7hcLAvA/AEGuGAsC8D8AQe4YCwLwPwBBrhkLH/A/AAAAAAAAAAAHAAAABAAAAHIEAAAFAAAAQAQAAAMAQegZCw0BAAAAAAAAAO4FAAAEAEGGGgsLKkAAAAAAAAAmQAEAQaYaCw/wPwAAAAAAAAAAVQQAAAUAQb8aCxFAAAAAAAAAQEAAAAAAAAAgQABB5hoLD/A/AAAAAAAAAAA3BQAABgBBhhsLAvA/AEGmGwsP8D8AAAAAAAAAAM8FAAANAEHGGwsK8D8AAAAAAADgPwBB5hsLD/A/AAAAAAAAAAAPBQAABgBBhhwLAvA/AEGYHAsBAQBBphwLD/A/AAAAAAAAAABOBAAABgBBvxwLEcAAAAAAAAAAQAAAAAAAAPA/AEHmHAsP8D8AAAAAAAAAACIFAAAEAEGGHQsL8D8AAAAAAADwPwEAQaYdCw/wPwAAAAAAAAAAYwUAAAQAQcYdCw9EQAAAAAAAABBAAAAAAAIAQeYdCwIQQABBph4LAvA/AEHmHgsC8D8AQaYfCwLwPwBB5h8LH/A/AAAAAAAAAAAIAAAABAAAAO0EAAAFAAAAQAQAAAMAQaAgCw0BAAAAAAAAAF0FAAAFAEG+IAsC8D8AQd4gCw/wPwAAAAAAAAAATgQAAAYAQfcgCxHAAAAAAAAAAEAAAAAAAADwPwBBniELAvA/AEHeIQsC8D8AQZ4iCwLwPwBB3iILAvA/AEGeIwsC8D8AQd4jCwLwPwBBniQLAvA/AEHeJAsC8D8AQZ4lCwLwPwBB3iULAvA/AEGeJgsf8D8AAAAAAAAAAAIAAAAAAAAAowQAAAsAAABABAAAAwBB2CYLDQEAAAAAAAAABgUAAAQAQe4mCwo4wAAAAAAAADhAAEGWJwsv8D8AAAAAAAAAACcFAAAGAAAA/Knx0k1iUD8AAAAAAADgP3sUrkfheoQ/AAAAAAEAQdYnCy/wPwAAAAAAAAAAcwUAAAcAAAB7FK5H4XqEPwAAAAAAAABAMzMzMzMzwz8AAAAAAQBBligLKvA/AAAAAAAAAACdBAAABQAAAAAAAAAAgFbAAAAAAAAAKMAAAAAAAABOwABB1igLD/A/AAAAAAAAAABOBAAABgBB7ygLEcAAAAAAAAAAQAAAAAAAAPA/AEGWKQsC8D8AQdYpCwLwPwBBlioLAvA/AEHWKgsC8D8AQZYrCwLwPwBB1isLAvA/AEGWLAsC8D8AQdYsCx/wPwAAAAAAAAAABQAAAAAAAACRBAAABAAAAEAEAAADAEGQLQstAQAAAAAAAAAnBQAABgAAAPyp8dJNYlA/AAAAAAAAEEB7FK5H4XqEPwAAAAABAEHOLQsv8D8AAAAAAAAAAAwEAAAFAAAA/Knx0k1iUD8AAAAAAAAQQDMzMzMzM9M/AAAAAAEAQY4uCw/wPwAAAAAAAAAA/gQAAAcAQa4uCwrwPzMzMzMzM+M/AEHOLgsv8D8AAAAAAAAAAHMFAAAHAAAA/Knx0k1iUD8AAAAAAAAgQJqZmZmZmdk/AAAAAAEAQY4vCw/wPwAAAAAAAAAAlgUAAAYAQa4vCwvwPwAAAAAAAAAAAQBBzi8LD/A/AAAAAAAAAAADBAAACABB7i8LAvA/AEGOMAsP8D8AAAAAAAAAAM8FAAANAEGuMAsK8D8AAAAAAADgPwBBzjALD/A/AAAAAAAAAAAPBQAABgBB7jALAvA/AEGAMQsBAQBBjjELD/A/AAAAAAAAAABOBAAABgBBpzELEcAAAAAAAAAAQAAAAAAAAPA/AEHOMQsC8D8AQY4yCwLwPwBBzjILAvA/AEGOMwtH8D8AAAAAAAAAAAkAAAAEAAAAeAQAAAsAAAADBAAACAAAAHMFAAAHAAAAewUAAAgAAACEBQAABgAAAAQAAAAAAAAATgQAAAYAQd8zCxHAAAAAAAAAAEAAAAAAAADwPwBBhjQLAvA/AEHGNAsC8D8AQYY1CwLwPwBBxjULAvA/AEGGNgsC8D8AQcY2CwLwPwBBhjcLAvA/AEHGNwsC8D8AQYY4CwLwPwBBxjgLAvA/AEGGOQsC8D8AQcY5Cx/wPwAAAAAAAAAAAQAAAAAAAADBBAAADQAAAEAEAAADAEGAOgsNAQAAAAAAAAAzBAAAAwBBnToLC8BfQAAAAAAAAEJAAEG+OgsP8D8AAAAAAAAAAEMFAAAEAEHdOgsLwF9AAAAAAAAAVUAAQf46Cw/wPwAAAAAAAAAAsAUAAAUAQZ07CwtAf0AAAAAAAAA0QABBvjsLD/A/AAAAAAAAAABOBAAABgBB1zsLEcAAAAAAAAAAQAAAAAAAAPA/AEH+OwsC8D8AQb48CwLwPwBB/jwLAvA/AEG+PQsC8D8AQf49CwLwPwBBvj4LAvA/AEH+PgsC8D8AQb4/CwLwPwBB/j8LH/A/AAAAAAAAAAAEAAAAAAAAAGkEAAAIAAAAQAQAAAMAQbjAAAsNAQAAAAAAAACrBQAABABB1sAACwsQQAAAAAAAAAAAAQBB9sAACw/wPwAAAAAAAAAA1gQAAAcAQZbBAAsLCEAAAAAAAAAAAAEAQbbBAAsP8D8AAAAAAAAAAO4FAAAEAEHWwQALCypAAAAAAAAACEABAEH2wQALL/A/AAAAAAAAAACRBQAABAAAAHsUrkfheoQ/AAAAAAAAPkAAAAAAAADwPwAAAAABAEG2wgALD/A/AAAAAAAAAADFBQAACQBBzsIACwJOwABB3sIACwI4wABB9sIACw/wPwAAAAAAAAAAzwUAAA0AQZbDAAsK8D8AAAAAAADgPwBBtsMACw/wPwAAAAAAAAAADwUAAAYAQdbDAAsC8D8AQejDAAsBAQBB9sMACw/wPwAAAAAAAAAATgQAAAYAQY/EAAsRwAAAAAAAAABAAAAAAAAA8D8AQbbEAAsP8D8AAAAAAAAAAEQEAAAJAEHWxAALAvA/AEH2xAALD/A/AAAAAAAAAAC9BQAABwBBlsUACwrwPwAAAAAAAPA/AEG2xQALD/A/AAAAAAAAAAAiBQAABABB1sUACwvwPwAAAAAAAPA/AQBB9sUACwLwPwBBtsYACx/wPwAAAAAAAAAACwAAAAQAAACvBAAAEQAAAEAEAAADAEHwxgALDQEAAAAAAAAABgUAAAQAQYbHAAsKOMAAAAAAAAA4QABBrscACy/wPwAAAAAAAAAAJwUAAAYAAAD8qfHSTWJQPwAAAAAAAOA/exSuR+F6hD8AAAAAAQBB7scACy/wPwAAAAAAAAAAcwUAAAcAAAB7FK5H4XqEPwAAAAAAAABAMzMzMzMzwz8AAAAAAQBBrsgACyrwPwAAAAAAAAAAnQQAAAUAAAAAAAAAAIBWwAAAAAAAACjAAAAAAAAATsAAQe7IAAsP8D8AAAAAAAAAAE4EAAAGAEGHyQALEcAAAAAAAAAAQAAAAAAAAPA/AEGuyQALAvA/AEHuyQALAvA/AEGuygALAvA/AEHuygALAvA/AEGuywALAvA/AEHuywALAvA/AEGuzAALAvA/AEHuzAALH/A/AAAAAAAAAAAFAAAAAAAAAD4FAAAEAAAAQAQAAAMAQajNAAsNAQAAAAAAAADqBAAAAgBBxs0ACwsYQAAAAAAAAAAAAQBB5s0ACw/wPwAAAAAAAAAAEgQAAAMAQYbOAAsK8D8AAAAAAADgPwBBps4ACw/wPwAAAAAAAAAA/wUAAAMAQb7OAAsK8L8AAAAAAADwPwBB2M4ACwEBAEHmzgALD/A/AAAAAAAAAAD7BQAAAwBB/s4ACwrwvwAAAAAAAPA/AEGYzwALAQEAQabPAAsP8D8AAAAAAAAAAE4EAAAGAEG/zwALEcAAAAAAAAAAQAAAAAAAAPA/AEHmzwALAvA/AEGm0AALAvA/AEHm0AALAvA/AEGm0QALAvA/AEHm0QALAvA/AEGm0gALAvA/AEHm0gALAvA/AEGm0wALH/A/AAAAAAAAAAAFAAAAAwAAAN0FAAAKAAAAQAQAAAMAQeDTAAsNAQAAAAAAAADuBQAABABB/tMACwsqQAAAAAAAACJAAQBBntQACw/wPwAAAAAAAAAAYwUAAAQAQb7UAAsPREAAAAAAAAAQQAAAAAACAEHe1AALDxBAAAAAAAAAAAA3BQAABgBB/tQACwLwPwBBntUACw/wPwAAAAAAAAAAzwUAAA0AQb7VAAsK8D8AAAAAAADgPwBB3tUACw/wPwAAAAAAAAAA/wUAAAMAQfbVAAsK8L8AAAAAAADwPwBBkNYACwEBAEGe1gALD/A/AAAAAAAAAAAPBQAABgBBvtYACwLwPwBB0NYACwEBAEHe1gALD/A/AAAAAAAAAABOBAAABgBB99YACxHAAAAAAAAAAEAAAAAAAADwPwBBntcACw/wPwAAAAAAAAAAIgUAAAQAQb7XAAsL8D8AAAAAAADwPwEAQd7XAAsC8D8AQZ7YAAsC8D8AQd7YAAsC8D8AQZ7ZAAsC8D8AQd7ZAAsf8D8AAAAAAAAAAAgAAAAFAAAAzwQAAAYAAABABAAAAwBBmNoACw0BAAAAAAAAABIEAAADAEG22gALCvA/AAAAAAAA8D8AQdbaAAsP8D8AAAAAAAAAAJ0FAAAFAEH32gALCkAAAAAAAAAAAAEAQZbbAAsP8D8AAAAAAAAAAP8FAAADAEGu2wALCvC/AAAAAAAA8D8AQcjbAAsBAQBB1tsACw/wPwAAAAAAAAAATgQAAAYAQe/bAAsRwAAAAAAAAABAAAAAAAAA8D8AQZbcAAsC8D8AQdbcAAsC8D8AQZbdAAsC8D8AQdbdAAsC8D8AQZbeAAsC8D8AQdbeAAsC8D8AQZbfAAsC8D8AQdbfAAsC8D8AQZbgAAsf8D8AAAAAAAAAAAQAAAABAAAALgUAAAgAAABABAAAAwBB0OAACw0BAAAAAAAAADMEAAADAEHt4AALC8BfQAAAAAAAAEJAAEGO4QALD/A/AAAAAAAAAABDBQAABABBreEACwvAX0AAAAAAAABYQABBzuEACw/wPwAAAAAAAAAATgQAAAYAQefhAAsRwAAAAAAAAABAAAAAAAAA8D8AQY7iAAsC8D8AQc7iAAsC8D8AQY7jAAsC8D8AQc7jAAsC8D8AQY7kAAsC8D8AQc7kAAsC8D8AQY7lAAsC8D8AQc7lAAsC8D8AQY7mAAsC8D8AQc7mAAsf8D8AAAAAAAAAAAMAAAAAAAAANwQAAAQAAABABAAAAwBBiOcACy0BAAAAAAAAAGgFAAAEAAAA/Knx0k1iUD8AAAAAAAAkQJqZmZmZmak/AAAAAAEAQcbnAAsv8D8AAAAAAAAAAB0FAAAEAAAA/Knx0k1iUD8AAAAAAAAkQAAAAAAAANA/AAAAAAEAQYboAAsP8D8AAAAAAAAAAP8FAAADAEGe6AALCvC/AAAAAAAA8D8AQbjoAAsBAQBBxugACw/wPwAAAAAAAAAATgQAAAYAQd/oAAsRwAAAAAAAAABAAAAAAAAA8D8AQYbpAAsC8D8AQcbpAAsC8D8AQYbqAAsC8D8AQcbqAAsC8D8AQYbrAAsC8D8AQcbrAAsC8D8AQYbsAAsC8D8AQcbsAAsC8D8AQYbtAAsf8D8AAAAAAAAAAAQAAAABAAAAVAUAAAgAAABABAAAAwBBwO0ACw0BAAAAAAAAAHIEAAAFAEHX7QALEUAAAAAAAABQQAAAAAAAACBAAEH+7QALD/A/AAAAAAAAAAA3BQAABgBBnu4ACwLwPwBBvu4ACw/wPwAAAAAAAAAA/wUAAAMAQdbuAAsK8L8AAAAAAADwPwBB8O4ACwEBAEH+7gALD/A/AAAAAAAAAABOBAAABgBBl+8ACxHAAAAAAAAAAEAAAAAAAADwPwBBvu8ACwLwPwBB/u8ACwLwPwBBvvAACwLwPwBB/vAACwLwPwBBvvEACwLwPwBB/vEACwLwPwBBvvIACwLwPwBB/vIACwLwPwBBvvMACx/wPwAAAAAAAAAABAAAAAEAAACdBQAABQAAAEAEAAADAEH48wALDQEAAAAAAAAAMwQAAAMAQY70AAsS8L8AAAAAAADwPwAAAAAAAPC/AEG29AALD/A/AAAAAAAAAABDBQAABABBzvQACxLwvwAAAAAAAPA/AAAAAAAA8D8AQfb0AAsP8D8AAAAAAAAAAAYFAAAEAEGW9QALChBAAAAAAAAA8D8AQbb1AAsP8D8AAAAAAAAAAP8FAAADAEHO9QALCvC/AAAAAAAA8D8AQej1AAsBAQBB9vUACw/wPwAAAAAAAAAATgQAAAYAQY/2AAsRwAAAAAAAAABAAAAAAAAA8D8AQbb2AAsC8D8AQfb2AAsC8D8AQbb3AAsC8D8AQfb3AAsC8D8AQbb4AAsC8D8AQfb4AAsC8D8AQbb5AAsC8D8AQfb5AAsf8D8AAAAAAAAAAAUAAAABAAAA9wQAAAYAAABABAAAAwBBsPoACw0BAAAAAAAAAPsEAAACAEHO+gALAvA/AEHu+gALD/A/AAAAAAAAAAA3BQAABgBBjvsACwLwPwBBrvsACw/wPwAAAAAAAAAA3gQAAAcAQc77AAsL8D8AAAAAAAAAAAEAQe77AAsP8D8AAAAAAAAAAE4EAAAGAEGH/AALEcAAAAAAAAAAQAAAAAAAAPA/AEGu/AALAvA/AEHu/AALAvA/AEGu/QALAvA/AEHu/QALAvA/AEGu/gALAvA/AEHu/gALAvA/AEGu/wALAvA/AEHu/wALAvA/AEGugAELJ/A/AAAAAAAAAAAEAAAAAAAAAAAEAAACAAAAMQQAAAEAAAAQBAAAAQBB6IABCw0CAAAAAAAAADEEAAABAEGGgQELCvA/AAAAAAAA4D8AQaaBAQsP8D8AAAAAAAAAABAEAAABAEHGgQELCvA/AAAAAAAA4D8AQeaBAQsP8D8AAAAAAAAAAE4EAAAGAEH/gQELEcAAAAAAAAAAQAAAAAAAAPA/AEGmggELAvA/AEHmggELAvA/AEGmgwELAvA/AEHmgwELAvA/AEGmhAELAvA/AEHmhAELAvA/AEGmhQELAvA/AEHmhQELAvA/AEGmhgELAvA/AEHmhgELJ/A/AAAAAAAAAAADAAAAAAAAAIkEAAAHAAAASAUAAAcAAADmBAAAAwBBoIcBCw0CAAAAAAAAAE4EAAAGAEG3hwELEcAAAAAAAAAAQAAAAAAAAPA/AEHehwELAvA/AEGeiAELAvA/AEHeiAELAvA/AEGeiQELAvA/AEHeiQELAvA/AEGeigELAvA/AEHeigELAvA/AEGeiwELAvA/AEHeiwELAvA/AEGejAELAvA/AEHejAELAvA/AEGejQELH/A/AAAAAAAAAAABAAAAAAAAAKMFAAAHAAAAQAQAAAMAQdiNAQsNAQAAAAAAAACdBQAABQBB9o0BCwvwPwAAAAAAAAAAAQBBlo4BCw/wPwAAAAAAAAAATgQAAAYAQa+OAQsRwAAAAAAAAABAAAAAAAAA8D8AQdaOAQsC8D8AQZaPAQsC8D8AQdaPAQsC8D8AQZaQAQsC8D8AQdaQAQsC8D8AQZaRAQsC8D8AQdaRAQsC8D8AQZaSAQsC8D8AQdaSAQsC8D8AQZaTAQsC8D8AQdaTAQsn8D8AAAAAAAAAAAIAAAAAAAAAWwQAAAkAAAA8BAAAAwAAAGUEAAADAEGQlAELDQIAAAAAAAAAtgUAAAYAQa6UAQsLOUAAAAAAAAAAAAEAQc6UAQsP8D8AAAAAAAAAAOgFAAAFAEHmlAELEvC/AAAAAAAAWUAAAAAAAADwvwBBjpUBCw/wPwAAAAAAAAAAhAQAAAQAQa6VAQsKOEAAAAAAAAAIQABBzpUBCw/wPwAAAAAAAAAATgQAAAYAQeeVAQsRwAAAAAAAAABAAAAAAAAA8D8AQY6WAQsC8D8AQc6WAQsC8D8AQY6XAQsC8D8AQc6XAQsC8D8AQY6YAQsC8D8AQc6YAQsC8D8AQY6ZAQsC8D8AQc6ZAQsC8D8AQY6aAQsU8D8AAAAAAAAAAAQAAAAAAAAAAAIAQb6aAQtuMEAAAAAAAAAgQAAAAAAAABBAAAAAAAAAAEAAAAAAAAD4PwAAAAAAAPA/VVVVVVVV5T8AAAAAAADoPwAAAAAAAOA/VVVVVVVV1T8AAAAAAADQP1VVVVVVVcU/AAAAAAAAwD8EAwMAAAYAAAUAAAMAQbabAQs64D8AAAAAAADgvwAA4P5CLuY/AADg/kIu5r92PHk17znqPXY8eTXvOeq9AAAAAAAA8D8AAAAAAAD4PwBB+5sBC5wCQAO44j8AAAAAAAAAAAbQz0Pr/Uw+g/miAERObgD8KRUA0VcnAN009QBi28AAPJmVAEGQQwBjUf4Au96rALdhxQA6biQA0k1CAEkG4AAJ6i4AHJLRAOsd/gApsRwA6D6nAPU1ggBEuy4AnOmEALQmcABBfl8A1pE5AFODOQCc9DkAi1+EACj5vQD4HzsA3v+XAA+YBQARL+8AClqLAG0fbQDPfjYACcsnAEZPtwCeZj8ALepfALondQDl68cAPXvxAPc5BwCSUooA+2vqAB+xXwAIXY0AMANWAHv8RgDwq2sAILzPADb0mgDjqR0AXmGRAAgb5gCFmWUAoBRfAI1AaACA2P8AJ3NNAAYGMQDKVhUAyahzAHviYABrjMAAQaCeAQuCAfsh+T/7IQlAfNkSQPshGUB6ah9AfNkiQLv9JUD7ISlAOkYsQHpqL0BcRzFAfNkyQJxrNEC7/TVA2483QPshOUAbtDpAOkY8QFrYPUB6aj9ATH5AQFxHQUBsEEJAfNlCQIyiQ0Cca0RArDRFQLv9RUDLxkZA249HQOtYSED7IUlAsFEAQbCfAQtBGQALABkZGQAAAAAFAAAAAAAACQAAAAALAAAAAAAAAAAZAAoKGRkZAwoHAAEACQsYAAAJBgsAAAsABhkAAAAZGRkAQYGgAQshDgAAAAAAAAAAGQALDRkZGQANAAACAAkOAAAACQAOAAAOAEG7oAELAQwAQcegAQsVEwAAAAATAAAAAAkMAAAAAAAMAAAMAEH1oAELARAAQYGhAQsVDwAAAAQPAAAAAAkQAAAAAAAQAAAQAEGvoQELARIAQbuhAQseEQAAAAARAAAAAAkSAAAAAAASAAASAAAaAAAAGhoaAEHyoQELDhoAAAAaGhoAAAAAAAAJAEGjogELARQAQa+iAQsVFwAAAAAXAAAAAAkUAAAAAAAUAAAUAEHdogELARYAQemiAQsnFQAAAAAVAAAAAAkWAAAAAAAWAAAWAAAwMTIzNDU2Nzg5QUJDREVGAEGQowELIZx1AIg85Dd+AAAAAAAAcAEAAAAAAADgfwBVAQAAAAAABQBBvKMBCwECAEHUowELCgMAAAAEAAAARFQAQeyjAQsBAgBB/KMBCwj//////////wBBwaQBCwUgAADcVA==";
//#endregion
//#region src/worklets/lib/base64.ts
/** Base64 by hand: AudioWorkletGlobalScope has no atob in every browser. Decodes the committed wasm the worklets and
*  the app inline at build time (drumWasm.ts, eqWasm.ts). */
function decodeBase64(text) {
	const table = /* @__PURE__ */ new Uint8Array(128);
	for (let i = 0; i < 64; i++) table["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(i)] = i;
	const clean = text.replace(/=+$/, ""), out = new Uint8Array(clean.length * 3 >> 2);
	for (let i = 0, j = 0; i < clean.length; i += 4) {
		const n = table[clean.charCodeAt(i)] << 18 | table[clean.charCodeAt(i + 1)] << 12 | table[clean.charCodeAt(i + 2)] << 6 | table[clean.charCodeAt(i + 3)];
		if (j < out.length) out[j++] = n >> 16;
		if (j < out.length) out[j++] = n >> 8 & 255;
		if (j < out.length) out[j++] = n & 255;
	}
	return out;
}
//#endregion
//#region src/worklets/lib/mod/modWasm.ts
var instance$1 = null;
/** The realm's instance, made on first call. */
function modWasm() {
	if (instance$1) return instance$1;
	const module = new WebAssembly.Module(decodeBase64(mod_core_default));
	const exports = new WebAssembly.Instance(module, {
		env: { emscripten_notify_memory_growth: () => {} },
		wasi_snapshot_preview1: {
			fd_close: () => 0,
			fd_write: () => 0,
			fd_seek: () => 0
		}
	}).exports;
	exports._initialize();
	instance$1 = exports;
	return instance$1;
}
/** An event's type as the core takes it (mod_push_event). */
var MOD_EVENT = {
	noteOn: 0,
	noteOff: 1,
	allOff: 2,
	pressure: 3,
	timbre: 4,
	start: 5,
	stop: 6
};
var VoiceModulation = class {
	w = modWasm();
	ptr;
	handles = /* @__PURE__ */ new Map();
	/** Each staged target's index by key, and its range for turning a unit back into the knob's value. */
	targetIndex = /* @__PURE__ */ new Map();
	targets = [];
	/** Each target's base this block: the knob (the worklet's AudioParam) for cutoff and Res, 0 for pitch, 1 for amp. */
	bases = new Float64Array(PER_VOICE_TARGET_KEYS.length);
	constructor(sampleRate) {
		this.ptr = this.w.mod_create(sampleRate, 16);
	}
	setStructure(s) {
		const w = this.w, h = this.ptr;
		const stager = {
			begin: () => w.mod_begin(h),
			addModulator: (...a) => w.mod_add_modulator(h, ...a),
			setParam: (...a) => w.mod_set_param(h, ...a),
			setStep: (...a) => w.mod_set_step(h, ...a),
			setPoint: (...a) => w.mod_set_point(h, ...a),
			setPointKind: (...a) => w.mod_set_point_kind(h, ...a),
			addTarget: (...a) => w.mod_add_target(h, ...a),
			addRouting: (...a) => w.mod_add_routing(h, ...a),
			setRoutingCurve: (...a) => w.mod_set_routing_curve(h, ...a),
			setRoutingScale: (...a) => w.mod_set_routing_scale(h, ...a),
			addModulatorRouting: (...a) => w.mod_add_modulator_routing(h, ...a),
			commit: () => w.mod_commit(h)
		};
		this.targets = s.targets.map((t) => ({
			...t,
			perVoice: true
		}));
		this.targetIndex = new Map(this.targets.map((t, i) => [t.key, i]));
		stageModStructure(stager, s.modulators, s.routings, this.targets, (id) => {
			let x = this.handles.get(id);
			if (x === void 0) {
				x = this.handles.size + 1;
				this.handles.set(id, x);
			}
			return x;
		});
	}
	setTransport(anchors) {
		if (!anchors.length) return;
		this.w.mod_transport_begin(this.ptr);
		for (const a of anchors) this.w.mod_transport_add(this.ptr, a.frame, a.beat, a.bpm);
		this.w.mod_transport_commit(this.ptr);
	}
	/** This block's knob values for cutoff and Res (the per-voice routings move around them). */
	setBases(cutoff, res) {
		for (const [key, i] of this.targetIndex) this.bases[i] = key === "cutoff" ? cutoff : key === "res" ? res : key === "amp" ? 1 : 0;
	}
	gate(slot, key, velocity, frame) {
		this.w.mod_push_event(this.ptr, frame, MOD_EVENT.noteOn, slot < 16 ? slot : -1, key, velocity);
	}
	release(slot, frame) {
		this.w.mod_push_event(this.ptr, frame, MOD_EVENT.noteOff, slot < 16 ? slot : -1, 60, 0);
	}
	render(frame, frames) {
		new Float64Array(this.w.memory.buffer, this.w.mod_bases(this.ptr), this.targets.length).set(this.bases.subarray(0, this.targets.length));
		this.w.mod_process(this.ptr, frame, frames, 0, 0, 0);
	}
	/** A target's value for a slot (its own units), or `fallback` when nothing routes to it. */
	value(key, slot, fallback) {
		const t = this.targetIndex.get(key);
		if (t === void 0) return fallback;
		const spec = this.targets[t];
		const u = slot < 16 ? this.w.mod_voice_unit(this.ptr, t, slot) : this.w.mod_live_unit(this.ptr, t);
		if (spec.taper === "log" && spec.min > 0) return spec.min * Math.exp(Math.log(spec.max / spec.min) * u);
		const shaped = typeof spec.taper === "number" && spec.taper > 0 ? Math.pow(u, spec.taper) : u;
		return spec.min + (spec.max - spec.min) * shaped;
	}
	pitch(slot) {
		return this.value("pitch", slot, 0);
	}
	cutoff(slot, base) {
		return this.value("cutoff", slot, base);
	}
	res(slot, base) {
		return this.value("res", slot, base);
	}
	amp(slot) {
		return this.value("amp", slot, 1);
	}
	/** Each modulator's first output for each of `slots` (the sounding voices), for the cards' dots. */
	voiceValues(count, slots) {
		return Array.from({ length: count }, (_, i) => slots.map((v) => this.w.mod_modulator_voice_value(this.ptr, i, 0, Math.min(v, 15))));
	}
	dispose() {
		this.w.mod_destroy(this.ptr);
	}
};
//#endregion
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/dan-worrall-youtube-326c32/plugins/core/drums/drum-voices.wasm
var drum_voices_default = "AGFzbQEAAAABxQEdYAF/AGABfwF/YAN/f38AYAV/f3x8fABgAXwBfGADf39/AX9gA39/fABgBX9/f39/AGAGf39/f39/AGAEf39/fwBgAABgAn9/AGACf38Bf2ACfH8BfGAEf39/fwF/YAR/fn9/AX9gAn98AX9gBH98fHwBfGADf3x8AXxgBn98fHx/fAF8YAR/fHx/AXxgAnx/AX9gA3x8fwF8YAJ8fAF8YAN/fn8BfmAFf39/f38Bf2ACfn8Bf2AHf3x/f39/fwF/YAABfwKMAQQDZW52H2Vtc2NyaXB0ZW5fbm90aWZ5X21lbW9yeV9ncm93dGgAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX2Nsb3NlAAEWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQAOFndhc2lfc25hcHNob3RfcHJldmlldzEHZmRfc2VlawAPA2xrChAABgYAAwwCAQAABgYAAgMCAQAAAAMCAQAAAwIBAAADAgEAEQADAgEAAAMCAQASExQBAAMCAQAEBBUEBAQEFhcECg0BAQEAAQUYAQwNGQIBAhoHGwsACwEACgEAAAUFAgkJCQcHCAgAHAsEBQFwAU5OBQYBARCAgAIGCAF/AUHwqwQLB+gBEAZtZW1vcnkCAAlkdl9jcmVhdGUABQpkdl9kZXN0cm95AAYZX19pbmRpcmVjdF9mdW5jdGlvbl90YWJsZQEAB2R2X2luaXQABwZkdl9zZXQACAhkdl9iZWdpbgAJCGR2X2V2ZW50AAoGZHZfb3V0AAsJZHZfcmVuZGVyAAwJZHZfYWN0aXZlAA0IZHZfcGFuaWMADgtfaW5pdGlhbGl6ZQBGCHNldFRocmV3AG4ZX2Vtc2NyaXB0ZW5fc3RhY2tfcmVzdG9yZQBsHGVtc2NyaXB0ZW5fc3RhY2tfZ2V0X2N1cnJlbnQAbQlTAQBBAQtNNg8QERIUFRYXGF4PEBEZGhscHQ8QER4fICEiDxARIyQlJicPEBEpKissLQ8QES4vMDEyDxARNzg5OjsETE1OWFlfYWBgY2tpZWFqaGYMAR4KhocFayoAQdgqQfCrBDYCAEHAKkEqNgIAQdwqQYCABDYCAEHgKkGIJCgCADYCAAvUBQECfyAAQQZNBEAgAEEBdCIDLwGwFxBKIgJBADYCDCACQgA3AgQgAkKAgICAgICAp8AANwOYAiACQQA6AJACIAJCADcDiAIgAkEBOgCAAiACQpqz5syZs+b0PzcD+AEgAkKAgICAgICA+D83A/ABIAJCs+bMmbPmzPE/NwPoASACQri9lNyeiq7XPzcD4AEgAkIBNwPYASACQoCAgICAgID4PzcD0AEgAkKas+bMmbPm3D83A8gBIAJCgICAgICAgPA/NwPAASACQoCAgICAgIDwPzcDuAEgAkKAgICAgICA8D83A7ABIAJCADcDqAEgAkEANgKgASACIAA2AhggAiABOQMQIAIgAEECdCgCwBc2AgAgAkIANwOoAiACQgA3A6ACIAJBADoAwAIgAkEBOgC4AiACQoCAgICAgID4PzcDsAIgAiADLwHcF2pBADoAACACIAMvAewXakF/NgIAIAIgAy8B/BdqQoCAgICAgICnwAA3AwAgAiADLwGMGGpBATYCACACIAMvAZwYakIANwMAIAIgAy8BrBhqQoCAgICAgID4PzcDACACIAMvAbwYakEAOgAAIAIgAy8BzBhqQoCAgICAgID4v383AwAgAkKAgICAgICA/P8ANwOYASACQoCAgICAgID8/wA3A5ABIAJCgICAgICAgPz/ADcDiAEgAkKAgICAgICA/P8ANwOAASACQoCAgICAgID8/wA3A3ggAkKAgICAgICA/P8ANwNwIAJCgICAgICAgPz/ADcDaCACQoCAgICAgID8/wA3A2AgAkKAgICAgICA/P8ANwNYIAJCgICAgICAgPz/ADcDUCACQoCAgICAgID8/wA3A0ggAkKAgICAgICA/P8ANwNAIAJCgICAgICAgPz/ADcDOCACQoCAgICAgID8/wA3AzAgAkKAgICAgICA/P8ANwMoIAJCgICAgICAgPz/ADcDIAsgAgsUACAABEAgACAAKAIAKAIEEQAACwsTACAAIAEgAiAAKAIAKAIMEQYACxMAIAAgASACIAAoAgAoAggRBgALDwAgACAAKAIAKAIQEQAACxcAIAAgASACIAMgBCAAKAIAKAIUEQMAC9ICAQZ/IAEgACgCCCAAKAIEIgJrQQJ1SgR/AkACQAJAIABBBGoiACgCBCICIAAoAgAiBGsiBkECdSIDIAFJBEAgACgCCCAEayIFQQJ1IAFPBEAgASADa0ECdCIBBEAgAkEAIAH8CwALIAAgASACajYCBAwECyABQYCAgIAETw0BQf////8DIAVBAXUiAiABIAEgAkkbIAVB/P///wdPGyICQYCAgIAETw0CIAJBAnQiBRBKIgcgBmohAiABIANrQQJ0IgEEQCACQQAgAfwLAAsgAiADQQJ0ayEDIAYEQCADIAQgBvwKAAALIAAgBSAHajYCCCAAIAEgAmo2AgQgACADNgIAIARFDQMgBBBLDAMLIAEgA08NAiAAIAQgAUECdGo2AgQMAgsjAEEQayIAJAAgAEH/EzYCAEHOFiAAEFsAC0HOFEEAEFsACyAAKAIABSACCwscACAAIAAoAgQgAUECdGogAiAAKAIAKAIYEQIACw8AIAAgACgCACgCHBEBAAsPACAAIAAoAgAoAiARAAALKwEBfyAAQZgJNgIAIAAoAgQiAQRAIAAgATYCCCAAKAIMGiABEEsLIAAQSws/AAJAIAFBD0sNACACvUIBhkKAgICAgICAcFoNACAAIAFBA3RqIgErAyAgAmENACABIAI5AyAgAEEBOgC4AgsLHwAgAUEPTQRAIAAgAUEDdGogAjkDICAAQQE6ALgCCwutAwICfAF+IAAtALgCQQFGBEAgACgCGCAAQSBqIABBoAFqEBMgAAJ8RAAAAAAAAAAAIAAtAJACQQFHDQAaRAAAAAAAAPh/AnwgACsDyAMiAb1C////////////AIMiA0IBfUL+////////B1YgA0KAgICAgICACH1C/////////+//AFZxBEAgAQwBC0QAAAAAAAAAACABRAAAAAAAAOA/YyABRAAAAAAAAAAAZHENABogAUQAAAAAAAAAAGMEQEQAAAAAAAAAgCABRAAAAAAAAOC/Zg0BGgsgAZwiAkQAAAAAAADwP6AgAiABIAKhRAAAAAAAAOA/ZhsLIAArA5gCoSAAKwOgAqAiAiACYg0AGkQAAAAAAABIwEQAAAAAAABIQCACIAJEAAAAAAAASEBkGyICRAAAAAAAAEjAYQ0AGkQAAAAAAABIwCACIAJEAAAAAAAASMBjGwsiATkDqAJEAAAAAAAAAEAgAUQAAAAAAAAoQKMQRCEBIABBADoAuAIgACABOQOwAgsCQCAALQC4A0EBRw0AIAAoAsADIAAoAqABRg0AIABBADoAuAMLC+oTAwN8AX4DfyAAQQJ0KALACSEHAnwgASsDACIDRAAAAAAAAABARAAAAAAAAAAAIABBBEYbIAO9QgGGQoCAgICAgIBwVBsiBL1C////////////AIMiBkIBfUL+////////B1YgBkKAgICAgICACH1C/////////+//AFZxBEAgBAwBC0QAAAAAAAAAACAERAAAAAAAAOA/YyAERAAAAAAAAAAAZHENABogBEQAAAAAAAAAAGMEQEQAAAAAAAAAgCAERAAAAAAAAOC/Zg0BGgsgBJwiA0QAAAAAAADwP6AgAyAEIAOhRAAAAAAAAOA/ZhsLIQMgAkQAAAAAAAAAACAHQQFrtyIEIAMgAyAEZBsiAyADRAAAAAAAAAAAYxv8AkEAIANEAAAAAAAAAABiGyIINgIAIAJEAAAAAAAAAABEAAAAAAAAAEACfCABKwMIIgNEAAAAAAAA8D8gA71CAYZCgICAgICAgHBUGyIEvUL///////////8AgyIGQgF9Qv7///////8HViAGQoCAgICAgIAIfUL/////////7/8AVnEEQCAEDAELIAREAAAAAAAAAABkBEBEAAAAAAAAAAAgBEQAAAAAAADgP2MNARoLIAREAAAAAAAAAABjBEBEAAAAAAAAAIAgBEQAAAAAAADgv2YNARoLIAScIgNEAAAAAAAA8D+gIAMgBCADoUQAAAAAAADgP2YbCyIDIANEAAAAAAAAAEBkGyIDIANEAAAAAAAAAABjG/wCQQAgA0QAAAAAAAAAAGIbNgI4IAJEAAAAAAAAAABEAAAAAAAA8D8CfCABKwMQIgNEAAAAAAAAAAAgA71CAYZCgICAgICAgHBUGyIEvUL///////////8AgyIGQgF9Qv7///////8HViAGQoCAgICAgIAIfUL/////////7/8AVnEEQCAEDAELRAAAAAAAAAAAIAREAAAAAAAA4D9jIAREAAAAAAAAAABkcQ0AGiAERAAAAAAAAAAAYwRARAAAAAAAAACAIAREAAAAAAAA4L9mDQEaCyAEnCIDRAAAAAAAAPA/oCADIAQgA6FEAAAAAAAA4D9mGwsiAyADRAAAAAAAAPA/ZBsiAyADRAAAAAAAAAAAYxv8AkEAIANEAAAAAAAAAABiGzYCPEEBIQdEAAAAAAAAAABEAAAAAAAAFEACfCABKwMYIgNEAAAAAAAAFEAgA71CAYZCgICAgICAgHBUGyIEvUL///////////8AgyIGQgF9Qv7///////8HViAGQoCAgICAgIAIfUL/////////7/8AVnEEQCAEDAELRAAAAAAAAAAAIAREAAAAAAAA4D9jIAREAAAAAAAAAABkcQ0AGiAERAAAAAAAAAAAYwRARAAAAAAAAACAIAREAAAAAAAA4L9mDQEaCyAEnCIDRAAAAAAAAPA/oCADIAQgA6FEAAAAAAAA4D9mGwsiAyADRAAAAAAAABRAZBsiAyADRAAAAAAAAAAAYxv8AkEAIANEAAAAAAAAAABiGyIJQQVHBEAgCUEDdEHgCWorAwAhBUEAIQcLIAIgBTkDaCACIAc6AGBEAAAAAAAAAAAhBSACIAErAyAiA0QAAAAAAAAAAEQAAAAAAADgPyAAGyADvUIBhkKAgICAgICAcFQbOQMIIAIgASsDKCIDRAAAAAAAAPg/RAAAAAAAAOA/IABBBkYbIAO9QgGGQoCAgICAgIBwVBs5AxAgAiABKwMwIgNEAAAAAAAAAABEAAAAAAAA4D8gAEECRhsgA71CAYZCgICAgICAgHBUGzkDGCACIAErAzgiA0QAAAAAAADgPyADvUIBhkKAgICAgICAcFQbOQMgIAIgASsDQCIDRJqZmZmZmbk/IAO9QgGGQoCAgICAgIBwVBs5AyggAiABKwNIIgNEuB6F61G4rj8gA71CAYZCgICAgICAgHBUGzkDQCACIAErA1AiA0QzMzMzMzPjPyADvUIBhkKAgICAgICAcFQbOQNIRAAAAAAAAPh/IQQgAgJ8RAAAAAAAAPh/IAErA1giA0QAAAAAAADwPyADvUIBhkKAgICAgICAcFQbIgMgA2INABogA0QAAAAAAAAAAGIEQEQAAAAAAADwP0QAAAAAAAAAACADIANEAAAAAAAAAABjGyIFRAAAAAAAAPA/YQ0BGgtEAAAAAAAA8D8gBSAFRAAAAAAAAPA/ZBsLOQNQAkAgASsDYCIDRJqZmZmZmek/IAO9QgGGQoCAgICAgIBwVBsiAyADYg0ARAAAAAAAAAAAIQUgA0QAAAAAAAAAAGIEQEQAAAAAAADwPyEERAAAAAAAAAAAIAMgA0QAAAAAAAAAAGMbIgVEAAAAAAAA8D9hDQELRAAAAAAAAPA/IAUgBUQAAAAAAADwP2QbIQQLIAIgBDkDWEQAAAAAAAAAACEEAkAgASsDaCIDRAAAAAAAAAAAIAO9QgGGQoCAgICAgIBwVBsiA71C////////////AIMiBkIBfUL+////////B1YgBkKAgICAgICACH1C/////////+//AFZxBEAgAyEEDAELIANEAAAAAAAA4D9jIANEAAAAAAAAAABkcQ0AIANEAAAAAAAAAABjBEBEAAAAAAAAAIAhBCADRAAAAAAAAOC/Zg0BCyADnCIERAAAAAAAAPA/oCAEIAMgBKFEAAAAAAAA4D9mGyEECyACIAREAAAAAAAA8D9hOgBwIAICfAJAIAErA3AiA0QAAAAAAABOQCADvUIBhkKAgICAgICAcFQbIgO9Qv///////////wCDIgZCAX1C/v///////wdWIAZCgICAgICAgAh9Qv/////////v/wBWcUUEQEQAAAAAAAAAACEEIANEAAAAAAAA4D9jIANEAAAAAAAAAABkcQ0BIANEAAAAAAAAAABjIANEAAAAAAAA4L9mcQ0BIAOcIgREAAAAAAAA8D+gIAQgAyAEoUQAAAAAAADgP2YbIQMLRAAAAAAAAPh/IAMgA2INARpEAAAAAAAAAAAhBCADRAAAAAAAAAAAYQ0ARAAAAAAAwF9ARAAAAAAAAAAAIAMgA0QAAAAAAAAAAGMbIgREAAAAAADAX0BhDQEaC0QAAAAAAMBfQCAEIAREAAAAAADAX0BkGws5A3gCQCAAQQZNQQBBASAAdEHkAHEbRQRARAAAAAAAAAAAIQQgAA0BIAhBAUcNAQsgASsDeCIDRAAAAAAAAAAAIAO9QgGGQoCAgICAgIBwVBsiAyADYgRAIAJEAAAAAAAA+H85A4ABDwtEAAAAAAAAOEAhBEQAAAAAAAA4wCADIANEAAAAAAAAOMBjGyIDRAAAAAAAADhAYQ0ARAAAAAAAADhAIAMgA0QAAAAAAAA4QGQbIQQLIAIgBDkDgAELxwUBAX4CQCABQQFHDQAgA0QAAAAAAAAAAGRFDQACQAJAIAAtALgDQQFHDQAgAC0A6ANBAXENACAAKwPYAyAAKwMQRJqZmZmZmak/omYNACAAKALAAyAAKAKgAUYNAQtBACEBIABCgICAgNCs8+bBADcDwAIgACAEvUIBhkL/////////b1gEfyAEnSIEIAREAAAAAAAA8D2inUQAAAAAAADwQaKhIASmIgREAAAAAAAA8EGgIAQgBEQAAAAAAAAAAGMb/AanBSABCzYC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A7ADIABCADcDuAMgAEIANwPAAyAEvUIBhkL/////////b1gEQCAEnSIEIAREAAAAAAAA8D2inUQAAAAAAADwQaKhIASmIgREAAAAAAAA8EGgIAQgBEQAAAAAAAAAAGMb/AanIQELIAAgAUENdCABcyIBQRF2IAFzIgFBBXQgAXMiATYCqAYgAEKAgICAgICA+L9/NwPQAyAAQoCAgICAgID4v383A8gDIABCADcD2AMgAEIANwPgAyAAQgA3A+gDIABCgICAgICAgPg/NwPwAyAAQgA3A/gDIABCADcDgAQgAEIANwOIBCAAQoCAgICAgID4v383A5gEIABCgICAgICAgPi/fzcDkAQgAEGgBGpBAEH4APwLACAAQgA3A6AFIABCgICAgICAgPg/NwOYBSAAQgA3A6gFIABCADcDsAUgAEIANwPIBSAAQoCAgICAgID4v383A8AFIABCgICAgICAgPi/fzcDuAUgAEIANwPQBSAAQgA3A9gFIABCADcD6AUgAEKAgICAgICA+D83A+AFIABCADcD8AUgAEIANwP4BSAAQoCAgICAgID4v383A4gGIABCgICAgICAgPi/fzcDgAYgAEIANwOwBiAAIAAoAqABNgKYBiAAIAG4RAAAAAAAAPA9okQAAOD////vQaL8AyIBQeHZoqMCIAEbNgLEAgsgAEKAgICAgICA+D83A7gGIABBADoAwAYgACACOQOgBiAAAnxEAAAAAAAAAAAgAC0AkAJBAUcNABpEAAAAAAAA+H8CfCACIAK9Qv///////////wCDIgVCAX1C/v///////wdWIAVCgICAgICAgAh9Qv/////////v/wBWcQ0AGkQAAAAAAAAAACACRAAAAAAAAOA/YyACRAAAAAAAAAAAZHENABogAkQAAAAAAAAAAGMEQEQAAAAAAAAAgCACRAAAAAAAAOC/Zg0BGgsgApwiBEQAAAAAAADwP6AgBCACIAShRAAAAAAAAOA/ZhsLIAArA5gCoSAAKwOgAqAiBCAEYg0AGkQAAAAAAABIwEQAAAAAAABIQCAEIAREAAAAAAAASEBkGyIERAAAAAAAAEjAYQ0AGkQAAAAAAABIwCAEIAREAAAAAAAASMBjGwsiAjkDqAIgAEQAAAAAAAAAQCACRAAAAAAAAChAoxBEOQOwAiAARAAAAAAAwF9AIAMgA0QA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BEQAAAAAAADwP6AiBTkDmAQgBSAMZkUNACALRAAAAAAAAAAAY0UNACAALQD4A0EBRw0AIABBADoA+AMLIBVBAWoiFSACRw0ACwsgFkEQaiQACwgAIAAtAPgDCz8AIAAtAPgDQQFGBEAgAEEAOgD4AwsgAEKAgICAgICA+L9/NwOwBCAAQoCAgICAgID4PzcDoAQgAEEAOgCoBAutAwICfAF+IAAtALgCQQFGBEAgACgCGCAAQSBqIABBoAFqEBMgAAJ8RAAAAAAAAAAAIAAtAJACQQFHDQAaRAAAAAAAAPh/AnwgACsDuAQiAb1C////////////AIMiA0IBfUL+////////B1YgA0KAgICAgICACH1C/////////+//AFZxBEAgAQwBC0QAAAAAAAAAACABRAAAAAAAAOA/YyABRAAAAAAAAAAAZHENABogAUQAAAAAAAAAAGMEQEQAAAAAAAAAgCABRAAAAAAAAOC/Zg0BGgsgAZwiAkQAAAAAAADwP6AgAiABIAKhRAAAAAAAAOA/ZhsLIAArA5gCoSAAKwOgAqAiAiACYg0AGkQAAAAAAABIwEQAAAAAAABIQCACIAJEAAAAAAAASEBkGyICRAAAAAAAAEjAYQ0AGkQAAAAAAABIwCACIAJEAAAAAAAASMBjGwsiATkDqAJEAAAAAAAAAEAgAUQAAAAAAAAoQKMQRCEBIABBADoAuAIgACABOQOwAgsCQCAALQCoBEEBRw0AIAAoArAEIAAoAqABRg0AIABBADoAqAQLC6sGAQF+AkAgAUEBRw0AIANEAAAAAAAAAABkRQ0AAkACQCAALQCoBEEBRw0AIAAtANgEQQFxDQAgACsDyAQgACsDEESamZmZmZmpP6JmDQAgACgCsAQgACgCoAFGDQELQQAhASAAQgA3A8gCIABC/v///w83A8ACIAAgBL1CAYZC/////////29YBH8gBJ0iBCAERAAAAAAAAPA9op1EAAAAAAAA8EGioSAEpiIERAAAAAAAAPBBoCAEIAREAAAAAAAAAABjG/wGpwUgAQs2AsAEIABCADcD0AIgAEIANwPYAiAAQgA3A+ACIABCgICAgICAgPg/NwPwAiAAQoCAgICAgID4v383A+gCIABB+AJqQQBBkAH8CwAgAEIANwOQBCAAQoCAgICAgID4PzcDiAQgAEIANwOYBCAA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gID4PzcD8AIgAEKAgICAgICA+L9/NwPoAiAAQgA3A4ADIABCADcDiAMgAEIANwOQAyAAQgA3A5gDIABCADcDsAMgAEKAgICAgICA+D83A6gDIABCgICAgICAgPi/fzcDoAMgAEIANwO4AyAAQgA3A8ADIABCADcDyAMgAEIANwPQAyAAQoCAgICAgID4PzcD4AMgAEKAgICAgICA+L9/NwPYAyAAQgA3A+gDIABCADcD8AMgAEIANwP4AyAAQgA3A4AEIABCADcDiAQgAEKAgICAgICA+D83A5gEIABCgICAgICAgPi/fzcDkAQgAEIANwOgBCAAQgA3A6gEIABCADcDsAQgAEIANwO4BCAAQgA3A8AEIABCgICAgICAgPg/NwPQBCAAQoCAgICAgID4v383A8gEIABCADcD2AQgAEIANwPgBCAAQgA3A+gEIABCADcD8AQgAEIANwP4BCAAQoCAgICAgID4PzcDiAUgAEKAgICAgICA+L9/NwOABSAAQZAFakEAQcAB/AsAIABCADcD2AYgAEKAgICAgICA+D83A9AGIABCADcD4AYgAEIANwPoBiAAQQE6APAGIABCADcDkAcgACAAKAKgATYC+AYLIABCgICAgICAgPg/NwOYByAAQQA6AKAHIAAgAjkDgAcgAAJ8RAAAAAAAAAAAIAAtAJACQQFHDQAaRAAAAAAAAPh/AnwgAiACvUL///////////8AgyIFQgF9Qv7///////8HViAFQoCAgICAgIAIfUL/////////7/8AVnENABpEAAAAAAAAAAAgAkQAAAAAAADgP2MgAkQAAAAAAAAAAGRxDQAaIAJEAAAAAAAAAABjBEBEAAAAAAAAAIAgAkQAAAAAAADgv2YNARoLIAKcIgREAAAAAAAA8D+gIAQgAiAEoUQAAAAAAADgP2YbCyAAKwOYAqEgACsDoAKgIgQgBGINABpEAAAAAAAASMBEAAAAAAAASEAgBCAERAAAAAAAAEhAZBsiBEQAAAAAAABIwGENABpEAAAAAAAASMAgBCAERAAAAAAAAEjAYxsLIgI5A6gCIABEAAAAAAAAAEAgAkQAAAAAAAAoQKMQRDkDsAIgAEQAAAAAAMBfQCADIANEAAAAAADAX0BkG0QAAAAAAAAUQKJEAAAAAADAX0Cjtrs5A6gHDwsCQCABQX5xQQJHDQAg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w7fj7fc/NwPoByAAQqSWnpSIi/jrPzcD4AcgAELH7+rQ0KeK9D83A9gHIABC8M+a3vSm4uA/NwPQByAAQgA3A4gMIABCADcDkAwgAEIANwOYDCAAQgA3A6AMIABCADcDyAwgAEKAgICAgICA+L9/NwPADCAAQoCAgICAgID4v383A7gMIABCgICAgICAgPi/fzcDsAwgAEKAgICAgICA+D83A6gMIABCADcD0AwgAEIANwPYDCAAQgA3A+AMIABCADcD6AwgAEKAgICAgICA+L9/NwOIDSAAQoCAgICAgID4v383A4ANIABCgICAgICAgPi/fzcD+AwgAEKAgICAgICA+D83A/AMIABCADcDkA0gAEIANwOYDSAAQgA3A6ANIABCADcDqA0gAEIANwOwDSAAQoCAgICAgID4v383A9ANIABCgICAgICAgPi/fzcDyA0gAEKAgICAgICA+L9/NwPADSAAQoCAgICAgID4PzcDuA0gAEIANwPYDSAAQgA3A+ANIABCADcD6A0gAEIANwPwDSAAQgA3A/gNIABCgICAgICAgPi/fzcDmA4gAEKAgICAgICA+L9/NwOQDiAAQoCAgICAgID4v383A4gOIABCgICAgICAgPg/NwOADiAAQQA6AMAOIABCADcDoA4gAEIANwOoDiAAQgA3A7AOIABCADcDuA4gAEEAOgDoDiAAQgA3A+AOIABCADcD2A4gAEIANwPQDiAAQgA3A8gOIABBAToAmA8gAEIANwPwDiAAQoCAgICAgID4PzcD+A4gAEIANwOADyAAQoCAgICAgID4PzcDiA8gAEIANwOQDyAAKAKgASEBIABCADcDuA8gACABNgKgDwsgAEKAgICAgICA+D83A8APIABBADoAyA8gACACOQOoDyAAAnxEAAAAAAAAAAAgAC0AkAJBAUcNABpEAAAAAAAA+H8CfCACIAK9Qv///////////wCDIgZCAX1C/v///////wdWIAZCgICAgICAgAh9Qv/////////v/wBWcQ0AGkQAAAAAAAAAACACRAAAAAAAAOA/YyACRAAAAAAAAAAAZHENABogAkQAAAAAAAAAAGMEQEQAAAAAAAAAgCACRAAAAAAAAOC/Zg0BGgsgApwiBEQAAAAAAADwP6AgBCACIAShRAAAAAAAAOA/ZhsLIAArA5gCoSAAKwOgAqAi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wCACIAJEAAAAAAAASMBjGwsiATkDqAJEAAAAAAAAAEAgAUQAAAAAAAAoQKMQRCEBIABBADoAuAIgACABOQOwAgsCQCAALQCQFkEBRw0AIAAoApgWIAAoAqABRg0AIABBADoAkBYLC8sRAgF/AX4CQCABQQFHDQAgA0QAAAAAAAAAAGRFDQACQAJAIAAtAJAWQQFHDQAgAC0AwBZBAXENACAAKwOwFiAAKwMQRJqZmZmZmak/omYNACAAKAKYFiAAKAKgAUYNAQsgAEHAAmohASAAIAS9QgGGQv////////9vWAR/IASdIgQgBEQAAAAAAADwPaKdRAAAAAAAAPBBoqEgBKYiBEQAAAAAAADwQaAgBCAERAAAAAAAAAAAYxv8BqcFIAULNgKoFiAAQZgHakEAQdgO/AsAIAFB0BEpAwA3AyggAUHIESkDADcDICABQcARKQMANwMYIAFBuBEpAwA3AxAgAUGwESkDADcDCCABQagRKQMANwMAIABCsPae+bChre8/NwOgAyAAQagDakEAQfQD/AsAIABC0Pfu1/n8xOY/NwOYAyAAQqjC1/yqwd/xPzcDkAMgAELcprPDt+Pt9z83A4gDIABCpJaelIiL+Os/NwOAAyAAQsfv6tDQp4r0PzcD+AIgAELwz5re9Kbi4D83A/ACIABCgICAgICAgPA/NwOACCAAQfgSKQMANwOgByAAQYATKQMANwOoByAAQYgTKQMANwOwByAAQZATKQMANwO4ByAAQZgTKQMANwPAByAAQaATKQMANwPIByAAQYgIakEAQfQD/AsAIABC0Pfu1/n8xOY/NwP4ByAAQqjC1/yqwd/xPzcD8AcgAELcprPDt+Pt9z83A+gHIABCpJaelIiL+Os/NwPgByAAQsfv6tDQp4r0PzcD2AcgAELwz5re9Kbi4D83A9AHIABCgICAgICAgPA/NwPgDCAAQagTKQMANwOADCAAQbATKQMANwOIDCAAQbgTKQMANwOQDCAAQcATKQMANwOYDCAAQcgTKQMANwOgDCAAQdATKQMANwOoDCAAQegMakEAQfQD/AsAIABCADcD4BAgAELQ9+7X+fzE5j83A9gMIABCqMLX/KrB3/E/NwPQDCAAQtyms8O34+33PzcDyAwgAEKklp6UiIv46z83A8AMIABCx+/q0NCnivQ/NwO4DCAAQvDPmt70puLgPzcDsAwgAEIANwPoECAAQgA3A/AQIABCADcD+BAgAEIANwOAESAAQgA3A6gRIABCgICAgICAgPi/fzcDoBEgAEKAgICAgICA+L9/NwOYESAAQoCAgICAgID4v383A5ARIABCgICAgICAgPg/NwOIESAAQgA3A7ARIABCADcDuBEgAEIANwPAESAAQgA3A8gRIABCgICAgICAgPi/fzcD6BEgAEKAgICAgICA+L9/NwPgESAAQoCAgICAgID4v383A9gRIABCgICAgICAgPg/NwPQESAAQgA3A/ARIABCADcD+BEgAEIANwOAEiAAQgA3A4gSIABCADcDkBIgAEKAgICAgICA+L9/NwOwEiAAQoCAgICAgID4v383A6gSIABCgICAgICAgPi/fzcDoBIgAEKAgICAgICA+D83A5gSIABCADcDuBIgAEIANwPAEiAAQgA3A8gSIABCADcD0BIgAEIANwPYEiAAQoCAgICAgID4v383A/gSIABCgICAgICAgPi/fzcD8BIgAEKAgICAgICA+L9/NwPoEiAAQoCAgICAgID4PzcD4BIgAEIANwOAEyAAQgA3A4gTIABCADcDkBMgAEIANwOYEyAAQgA3A6ATIABCgICAgICAgPg/NwOoEyAAQoCAgICAgID4v383A7ATIABCgICAgICAgPi/fzcDuBMgAEKAgICAgICA+L9/NwPAEyAAQgA3A8gTIABCADcD0BMgAEIANwPYEyAAQgA3A+ATIABCADcD6BMgAEKAgICAgICA+L9/NwOIFCAAQoCAgICAgID4v383A4AUIABCgICAgICAgPi/fzcD+BMgAEKAgICAgICA+D83A/ATIABCADcDsBQgAEIANwOoFCAAQgA3A6AUIABCADcDmBQgAEIANwOQFCAAQoCAgICAgID4v383A9AUIABCgICAgICAgPi/fzcDyBQgAEKAgICAgICA+L9/NwPAFCAAQoCAgICAgID4PzcDuBQgAEIANwPgFCAAQgA3A9gUIABCgICAgICAgPi/fzcD8BQgAEKAgICAgICA+L9/NwPoFCAAQQA6AJgVIABCADcDkBUgAEIANwOIFSAAQgA3A4AVIABCADcD+BQgAEEAOgDAFSAAQgA3A7gVIABCADcDsBUgAEIANwOoFSAAQgA3A6AVIABBADoA6BUgAEIANwPgFSAAQgA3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IABEAAAAAAAA4L+ioEQAAAAAAADwP6AhAAwDC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAAgA6IgASACoqEgAEQAAAAAAADgP6IgBKGhoCEADAILIAH8AkUgAb1CgICAgICAgOD/AINC/////////58+WHEEfCABBSABIAEgASABoiIAoiICRElVVVVVVcU/oiAAIAYrAwgiA0QAAAAAAADgP6IgAiAAIAAgACAARHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoQuaIQAMAQsgBisDCCECAnwgAb1CIIinQf////8HcSIFQf////EDTQRARAAAAAAAAPA/IAH8AkUNARoLIAEgAaIiACAAIAAgACAAIABE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6gokSQFcsZoAH6PqCiRHdRwRZswVa/oKJETFVVVVVVpT+goiEDIAVBsubM/gNNBEAgACADoiABIAKioSAARAAAAAAAAOC/oqBEAAAAAAAA8D+gDAELRAAAAAAAAPA/RAAAAAAAANI/IAVBgICAAWutQiCGvyAFQYCApP8DSxsiBKEgACADoiABIAKioSAARAAAAAAAAOA/oiAEoaGgC5ohAAsgBkEQaiQAIAALdgECfyMAQRBrIgEkAAJ8IAC9QiCIp0H/////B3EiAkH7w6T/A00EQCAARAAAAAAAAAAAQQEQQwwBCyAAIAChIAJBgIDA/wdPDQAaIAAgARA+IQIgASsDACABKwMIQQEgAkEBdEECcWsQQwshACABQRBqJAAgAAuqBAMDfAJ/AX4CfyAAvSIIQiCIpyIHQf////8HcSIGQf//v/EDTQRAQQAgAPwCDQEaIAinIAJBAWpyIAZyRQRARAAAAAAAAPA/IACZow8LIAJBAUYEQCAADwtEAAAAAAAA8L8gACABoCIDoyIEIAO9QoCAgIBwg78iBSAEvUKAgICAcIO/IgOiRAAAAAAAAPA/oCABIAUgAKGhIAOioKIgA6APC0EAIAZBqKiW/wNJDQAaRBgtRFT7Iek/IACZoUQHXBQzJqaBPCABmiABIAhCAFMboaAhAEQAAAAAAAAAACEBQQELIQYgACAAIAAgAKIiBKIiBURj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KAIUIQQMAQsgASEFCyACBEAgBCAFIAL8CgAACyAAIAAoAhQgAmo2AhQLCwtzAQV/IAAoAgAiAywAAEEwayICQQlLBEBBAA8LA0BBfyEEIAFBzJmz5gBNBEBBfyACIAFBCmwiAWogAiABQf////8Hc0sbIQQLIAAgA0EBaiICNgIAIAMsAAEhBSAEIQEgAiEDIAVBMGsiAkEKSQ0ACyABC7MEAAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAIAFBCWsOEgABAgUDBAYHCAkKCwwNDg8QERILIAIgAigCACIBQQRqNgIAIAAgASgCADYCAA8LIAIgAigCACIBQQRqNgIAIAAgATQCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATQCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATIBADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATMBADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATAAADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATEAADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATQCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASsDADkDAA8LIAAgAhBZCwuIAQICfwF+IABCgICAgBBaBEADQCABQQFrIgEgACIEIABCCoAiAEIKfn2nQTByOgAAIARC/////58BVg0ACwsgAKchAiAAQgpaBEADQCABQQFrIgEgAiIDIAJBCm4iAkEKbGtBMHI6AAAgA0HjAEsNAAsLIAIEQCABQQFrIgEgAkEwcjoAAAsgAQtyAQF/IwBBgAJrIgUkAAJAIAIgA0wNACAEQYDABHENACACIANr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H3UiBnMgBmutIBIQViIGRgRAIAZBAWsiBkEwOgAAIAwoAqwEIQcLIBBBAnIhDiAFQSBxIQkgBkECayINIAVBD2o6AAAgBkEBa0EtQSsgB0EASBs6AAAgBEEIcUUgA0EATHEhCCAMQZAEaiEHA0AgByIGIAH8AiIHQcAgai0AACAJcjoAACABIAe3oUQAAAAAAAAwQKIhAQJAIAZBAWoiByAMQZAEamtBAUcNACABRAAAAAAAAAAAYSAIcQ0AIAZBLjoAASAGQQJqIQcLIAFEAAAAAAAAAABiDQALQX8hCiADQfv///8HIBAgEiANayIJamtKDQAgAEEgIAIgA0ECaiAHIAxBkARqayIGIAZBAmsgA0gbIAYgAxsiCCAJIA5qaiIHIAQQVyAAIA8gDhBTIABBMCACIAcgBEGAgARzEFcgACAMQZAEaiAGEFMgAEEwIAggBmtBAEEAEFcgACANIAkQUyAAQSAgAiAHIARBgMAAcxBXIAIgByACIAdKGyEKCyAMQbAEaiQAIAoLuQUCBn4DfyABIAEoAgBBB2pBeHEiAUEQajYCACAAIAEpAwAhAiABKQMIIQYjAEEgayIJJAAgBkL///////8/gyEDAn4gBkIwiEL//wGDIgSnIghBgfgAa0H9D00EQCADQgSGIAJCPIiEIQMgCEGA+ABrrSEEAkAgAkL//////////w+DIgJCgYCAgICAgIAIWgRAIANCAXwhAwwBCyACQoCAgICAgICACFINACADQgGDIAN8IQMLQgAgAyADQv////////8HViIIGyECIAitIAR8DAELAkAgAiADhFANACAEQv//AVINACADQgSGIAJCPIiEQoCAgICAgIAEhCECQv8PDAELIAhB/ocBSwRAQgAhAkL/DwwBC0GA+ABBgfgAIARQIgobIgAgCGsiAUHwAEoEQEIAIQJCAAwBCyADIANCgICAgICAwACEIAobIQNBACEKIAAgCEcEQCAJQRBqIQogAiEEIAMhBQJAQYABIAFrIghBwABxBEAgAiAIQUBqrYYhBUIAIQQMAQsgCEUNACAFIAitIgeGIARBwAAgCGutiIQhBSAEIAeGIQQLIAogBDcDACAKIAU3AwggCSkDECAJKQMYhEIAUiEKCwJAIAFBwABxBEAgAyABQUBqrYghAkIAIQMMAQsgAUUNACADQcAAIAFrrYYgAiABrSIEiIQhAiADIASIIQMLIAkgAjcDACAJIAM3AwggCSkDCEIEhiAJKQMAIgNCPIiEIQICQCAKrSADQv//////////D4OEIgNCgYCAgICAgIAIWgRAIAJCAXwhAgwBCyADQoCAgICAgICACFINACACQgGDIAJ8IQILIAJCgICAgICAgAiFIAIgAkL/////////B1YiCBshAiAIrQshAyAJQSBqJAAgBkKAgICAgICAgIB/gyADQjSGhCAChL85AwALfAECfyMAQRBrIgEkACABQQo6AA8CQAJAIAAoAhAiAgR/IAIFIAAQTw0CIAAoAhALIAAoAhQiAkYNACAAKAJQQQpGDQAgACACQQFqNgIUIAJBCjoAAAwBCyAAIAFBD2pBASAAKAIkEQUAQQFHDQAgAS0ADxoLIAFBEGokAAvbBAEDfyMAQRBrIgIkACACIAE2AgxB4BwoAgAhAiMAQdABayIDJAAgAyABNgLMASADQaABakEAQSj8CwAgAyADKALMATYCyAFBACAAIANByAFqIANB0ABqIANBoAFqEFJBAE4EQCACIAIoAgAiAUFfcTYCAAJAAkACQCACKAIwRQRAIAJB0AA2AjAgAkEANgIcIAJCADcDECACKAIsIQQgAiADNgIsDAELIAIoAhANAQsgAhBPDQELIAIgACADQcgBaiADQdAAaiADQaABahBSGgsgAUEgcSEBIAQEQCACQQBBACACKAIkEQUAGiACQQA2AjAgAiAENgIsIAJBADYCHCACKAIUGiACQgA3AxALIAIgAigCACABcjYCAAsgA0HQAWokAAJAIAAiAUEDcQRAA0AgAS0AAEUNAiABQQFqIgFBA3ENAAsLA0AgASIEQQRqIQFBgIKECCAEKAIAIgNrIANyQYCBgoR4cUGAgYKEeEYNAAsDQCAEIgFBAWohBCABLQAADQALCyAAIAEgAGtqQQFrLQAAQQpHBEACQAJAIAIoAkwiAEEATgRAIABFDQFBwCooAgAgAEH/////A3FHDQELAkAgAigCUEEKRg0AIAIoAhQiACACKAIQRg0AIAIgAEEBajYCFCAAQQo6AAAMAgsgAhBaDAELIAJBzABqIgEiACAAKAIAIgBB/////wMgABs2AgACQAJAIAIoAlBBCkYNACACKAIUIgAgAigCEEYNACACIABBAWo2AhQgAEEKOgAADAELIAIQWgsgASgCABogAUEANgIACwsACzQBAX8CQCAALQAABH9BAAUgAC0AASIBQQFHBEAgAUECcQ0CIABBAjoAAQsgAUEBRwsPCwALCgAgAEGBAjsAAAsDAAALBAAgAAsCAAsGACAAEEsLdAEBfyACRQRAIAAoAgQgASgCBEYPCyAAIAFGBEBBAQ8LIAEoAgQiAi0AACEBAkAgACgCBCIDLQAAIgBFDQAgACABRw0AA0AgAi0AASEBIAMtAAEiAEUNASACQQFqIQIgA0EBaiEDIAAgAUYNAAsLIAAgAUYL1AQBBn8jAEHQAGsiBCQAAkACf0EBIAAoAgQgASgCBEYNABojAEFAaiIDJAAgASABKAIAIgVBCGsoAgAiCGohBgJAIAVBBGsoAgAiBygCBEGEISgCAEYEQEEAIAYgCBshBQwBCyAGIAEiBUwEQCADQgA3AhQgA0EANgIQIANBgCE2AgwgAyABNgIIIAMgBzYCBCADQgA3AhwgA0IANwIkIANCADcCLCADQQA2AjwgA0KBgICAgICAgAE3AjQgByADQQRqIAYgBkEBQQAgBygCACgCFBEIACADKAIcDQELIANCADcCFCADQQA2AhAgA0HQIDYCDCADIAE2AgggA0GAITYCBCADQgA3AhwgA0IANwIkIANCADcCLCADQgA3ADMgA0EANgI8IANBAToAOyAHIANBBGogBkEBQQAgBygCACgCGBEHAEEAIQUCQAJAIAMoAigOAgABAgsgAygCGEEAIAMoAiRBAUYbQQAgAygCIEEBRhtBACADKAIsQQFGGyEFDAELIAMoAhxBAUcEQCADKAIsDQEgAygCIEEBRw0BIAMoAiRBAUcNAQsgAygCFCEFCyADQUBrJABBACAFIgFFDQAaIAIoAgAiBUUNASAEQRhqQQBBOPwLACAEQQE6AEsgBEF/NgIgIAQgADYCHCAEIAE2AhQgBEEBNgJEIAEgBEEUaiAFQQEgASgCACgCHBEJACAEKAIsIgFBAUYEQCACIAQoAiQ2AgALIAFBAUYLIQUgBEHQAGokACAFDwsgBEGOFTYCCCAEQecDNgIEIARBhhQ2AgAAC3YBAX8gACgCJCIDRQRAIAAgAjYCGCAAIAE2AhAgAEEBNgIkIAAgACgCODYCFA8LAkACQCAAKAIUIAAoAjhHDQAgACgCECABRw0AIAAoAhhBAkcNASAAIAI2AhgPCyAAQQE6ADYgAEECNgIYIAAgA0EBajYCJAsLGwAgACgCBCABKAIIKAIERgRAIAEgAiADEGQLCzQAIAAoAgQgASgCCCgCBEYEQCABIAIgAxBkDwsgACgCCCIAIAEgAiADIAAoAgAoAhwRCQALmgEAIABBAToANQJAIAIgACgCBEcNACAAQQE6ADQCQCAAKAIQIgJFBEAgAEEBNgIkIAAgAzYCGCAAIAE2AhAgA0EBRw0CIAAoAjBBAUYNAQwCCyABIAJGBEAgACgCGCICQQJGBEAgACADNgIYIAMhAgsgACgCMEEBRw0CIAJBAUYNAQwCCyAAIAAoAiRBAWo2AiQLIABBAToANgsLiAIAAkAgACABKAIIIAQQYgRAIAIgASgCBEcNASABKAIcQQFGDQEgASADNgIcDwsgACABKAIAIAQQYgRAAkAgASgCECACRwRAIAIgASgCFEcNAQsgA0EBRw0CIAFBATYCIA8LIAEgAzYCIAJAIAEoAixBBEYNACABQQA7ATQgACgCCCIAIAEgAiACQQEgBCAAKAIAKAIUEQgAIAEtADVBAUYEQCABQQM2AiwgAS0ANEUNAQwDCyABQQQ2AiwLIAEgAjYCFCABIAEoAihBAWo2AiggASgCJEEBRw0BIAEoAhhBAkcNASABQQE6ADYPCyAAKAIIIgAgASACIAMgBCAAKAIAKAIYEQcACwukAQACQCAAIAEoAgggBBBiBEAgAiABKAIERw0BIAEoAhxBAUYNASABIAM2AhwPCyAAIAEoAgAgBBBiRQ0AAkAgASgCECACRwRAIAIgASgCFEcNAQsgA0EBRw0BIAFBATYCIA8LIAEgAjYCFCABIAM2AiAgASABKAIoQQFqNgIoAkAgASgCJEEBRw0AIAEoAhhBAkcNACABQQE6ADYLIAFBBDYCLAsLNwAgACABKAIIIAUQYgRAIAEgAiADIAQQZw8LIAAoAggiACABIAIgAyAEIAUgACgCACgCFBEIAAsaACAAIAEoAgggBRBiBEAgASACIAMgBBBnCwsGACAAJAALBAAjAAscAEHcKygCAEUEQEHgKyABNgIAQdwrIAA2AgALCwvVGR4AQYQIC9UBLAQAAAEAAAACAAAAAwAAAAQAAAAFAAAABgAAAAcAAAAIAAAACQAAAOAQAAA4BAAAbAQAAE45c3RlbXNoYXJlOWRydW1zeW50aDhEcnVtQ29yZUlOUzBfOUtpY2tWb2ljZUVFRQAAAAC4EAAAdAQAAE45c3RlbXNoYXJlOWRydW1zeW50aDRDb3JlRQAAAAAAbAQAAAEAAAAKAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAAAAAACAAAAAgAAAAIAAAADAAAABQAAAAIAAAADAEHmCQv2ARBAAAAAAAAAGEAAAAAAAAAgQAAAAAAAACRAAAAAAAAAKEAAAAAANAUAAAEAAAAMAAAADQAAAA4AAAAPAAAAEAAAABEAAAASAAAAEwAAAOAQAABABQAAbAQAAE45c3RlbXNoYXJlOWRydW1zeW50aDhEcnVtQ29yZUlOUzBfMTBTbmFyZVZvaWNlRUVFAAAAAAAAoAUAAAEAAAAUAAAAFQAAABYAAAAXAAAAGAAAABkAAAAaAAAAGwAAAOAQAACsBQAAbAQAAE45c3RlbXNoYXJlOWRydW1zeW50aDhEcnVtQ29yZUlOUzBfOUNsYXBWb2ljZUVFRQBB5gsLgQIQQAAAAAAAACRAzczMzMzMBEAAAAAAAAAgQAAAAAAAQI9AAAAAAAAAAEAAAAAAAECPQAAAAAAAAABAAAAAAAAALkBmZmZmZmYWQAAAAAAAABBAAAAAAAAAJkAAAAAAAAAAQAAAAAAAABRAAAAAAADQkUAzMzMzMzP/PwAAAAAAkJpAmpmZmZmZ8T8AAAAAAAAsQDMzMzMzMw9AAAAAAKwGAAABAAAAHAAAAB0AAAAeAAAAHwAAACAAAAAhAAAAIgAAACMAAADgEAAAuAYAAGwEAABOOXN0ZW1zaGFyZTlkcnVtc3ludGg4RHJ1bUNvcmVJTlMwXzhUb21Wb2ljZUVFRQBB9g0LMllAAAAAAACAYUAAAAAAAMBnQAAAAAAAAAAAzczMzMzM3D9SuB6F61HYP3sUrkfhetQ/AEG2DgsS8D8AAAAAAAD4Pylcj8L1KAZAAEHWDgsS8D8AAAAAAADgP3sUrkfhetQ/AEH1Dgv+A4BWQJqZmZmZmck/AAAAAADgYECkcD0K16PAPwAAAAAAIGdAmpmZmZmZuT8AAAAAACBnQLgehetRuL4/AAAAAABAb0AK16NwPQq3PwAAAAAAAHlAuB6F61G4rj8AAAAA/AcAAAEAAAAkAAAAJQAAACYAAAAnAAAAKAAAACkAAAAqAAAAKwAAAOAQAAAICAAAbAQAAE45c3RlbXNoYXJlOWRydW1zeW50aDhEcnVtQ29yZUlOUzBfOVBlcmNWb2ljZUVFRQAAAAAAAAAAaAgAAAEAAAAsAAAALQAAAC4AAAAvAAAAMAAAADEAAAAyAAAAMwAAAOAQAAB0CAAAbAQAAE45c3RlbXNoYXJlOWRydW1zeW50aDhEcnVtQ29yZUlOUzBfOEhhdFZvaWNlRUVFAAAAAACamZmZmalpQJqZmZmZGXdAZmZmZmYGc0CamZmZmVWAQAAAAAAAAIlAAAAAAADggEAAAAAAAFiDQAAAAAAATJBAAAAAAADIikAAAAAAAPyWQAAAAAAA9JJAAAAAAAD0m0AAAAAANAkAAAEAAAA0AAAANQAAADYAAAA3AAAAOAAAADkAAAA6AAAAOwAAAOAQAABACQAAbAQAAE45c3RlbXNoYXJlOWRydW1zeW50aDhEcnVtQ29yZUlOUzBfMTFDeW1iYWxWb2ljZUVFRQBB/RIL3QVYgkAAAAAAABSRQAAAAAAA6IlAAAAAAABMlkAAAAAAAEySQAAAAAAARJ1AAAAAAAASp0AAAAAAAHqrQAAAAAAAXbBAAAAAAACfs0AAAAAAANe1QAAAAAAAf7hALSsgICAwWDB4AC0wWCswWCAwWC0weCsweCAweAAlczolZDogJXMAdmVjdG9yAC9lbXNkay9lbXNjcmlwdGVuL3N5c3RlbS9saWIvbGliY3h4YWJpL3NyYy9wcml2YXRlX3R5cGVpbmZvLmNwcABuYW4AaW5mAGJhZF9hcnJheV9uZXdfbGVuZ3RoIHdhcyB0aHJvd24gaW4gLWZuby1leGNlcHRpb25zIG1vZGUATkFOAElORgBjYXRjaGluZyBhIGNsYXNzIHdpdGhvdXQgYW4gb2JqZWN0PwBfX2N4YV9ndWFyZF9hY3F1aXJlIGRldGVjdGVkIHJlY3Vyc2l2ZSBpbml0aWFsaXphdGlvbjogZG8geW91IGhhdmUgYSBmdW5jdGlvbi1sb2NhbCBzdGF0aWMgdmFyaWFibGUgd2hvc2UgaW5pdGlhbGl6YXRpb24gZGVwZW5kcyBvbiB0aGF0IGZ1bmN0aW9uPwAuAChudWxsKQBsZW5ndGhfZXJyb3Igd2FzIHRocm93biBpbiAtZm5vLWV4Y2VwdGlvbnMgbW9kZSB3aXRoIG1lc3NhZ2UgIiVzIgBQdXJlIHZpcnR1YWwgZnVuY3Rpb24gY2FsbGVkIQAAAPgBUAM4AmgCsAPYB1ALAAAIBAAAEAUAAHwFAACIBgAA2AcAAEQIAAAQCQAAuAEQA/gBKAJwA5gHEAsAAMABGAMAAjACeAOgBxgLAADIASADCAI4AoADqAcgCwAA0AEoAxACQAKIA7AHKAsAANgBMAMYAkgCkAO4BzALAADgATgDIAJQApgDwAc4CwAA6AFAAygCWAKgA8gHQAsAAPABSAMwAmACqAPQB0gLAEHmGAs64D8AAAAAAADgvwAA4P5CLuY/AADg/kIu5r92PHk17znqPXY8eTXvOeq9AAAAAAAA8D8AAAAAAAD4PwBBqxkLrAJAA7jiPwAAAAAAAAAABtDPQ+v9TD5Z8/jCH26lAQAAAAAAAAAAg/miAERObgD8KRUA0VcnAN009QBi28AAPJmVAEGQQwBjUf4Au96rALdhxQA6biQA0k1CAEkG4AAJ6i4AHJLRAOsd/gApsRwA6D6nAPU1ggBEuy4AnOmEALQmcABBfl8A1pE5AFODOQCc9DkAi1+EACj5vQD4HzsA3v+XAA+YBQARL+8AClqLAG0fbQDPfjYACcsnAEZPtwCeZj8ALepfALondQDl68cAPXvxAPc5BwCSUooA+2vqAB+xXwAIXY0AMANWAHv8RgDwq2sAILzPADb0mgDjqR0AXmGRAAgb5gCFmWUAoBRfAI1AaACA2P8AJ3NNAAYGMQDKVhUAyahzAHviYABrjMAAQeAbC4IB+yH5P/shCUB82RJA+yEZQHpqH0B82SJAu/0lQPshKUA6RixAemovQFxHMUB82TJAnGs0QLv9NUDbjzdA+yE5QBu0OkA6RjxAWtg9QHpqP0BMfkBAXEdBQGwQQkB82UJAjKJDQJxrRECsNEVAu/1FQMvGRkDbj0dA61hIQPshSUB4EQBB8BwLQRkACwAZGRkAAAAABQAAAAAAAAkAAAAACwAAAAAAAAAAGQAKChkZGQMKBwABAAkLGAAACQYLAAALAAYZAAAAGRkZAEHBHQshDgAAAAAAAAAAGQALDRkZGQANAAACAAkOAAAACQAOAAAOAEH7HQsBDABBhx4LFRMAAAAAEwAAAAAJDAAAAAAADAAADABBtR4LARAAQcEeCxUPAAAABA8AAAAACRAAAAAAABAAABAAQe8eCwESAEH7HgseEQAAAAARAAAAAAkSAAAAAAASAAASAAAaAAAAGhoaAEGyHwsOGgAAABoaGgAAAAAAAAkAQeMfCwEUAEHvHwsVFwAAAAAXAAAAAAkUAAAAAAAUAAAUAEGdIAsBFgBBqSALnwIVAAAAABUAAAAACRYAAAAAABYAABYAADAxMjM0NTY3ODlBQkNERUbgEAAAXBAAADQRAABOMTBfX2N4eGFiaXYxMTZfX3NoaW1fdHlwZV9pbmZvRQAAAADgEAAAjBAAAFAQAABOMTBfX2N4eGFiaXYxMTdfX2NsYXNzX3R5cGVfaW5mb0UAAAAAAAAAgBAAAEIAAABDAAAARAAAAEUAAABGAAAARwAAAEgAAABJAAAAAAAAAAARAABCAAAASgAAAEQAAABFAAAARgAAAEsAAABMAAAATQAAAOAQAAAMEQAAgBAAAE4xMF9fY3h4YWJpdjEyMF9fc2lfY2xhc3NfdHlwZV9pbmZvRQAAAAC4EAAAPBEAAFN0OXR5cGVfaW5mbwBB0CILKZx1AIg85Dd+AAAAAAAAcAEAAAAAAADgf5x1AIg85Dd+8BUBAAAAAAAFAEGEIwsBPQBBnCMLCj4AAAA/AAAAKBUAQbQjCwECAEHEIwsI//////////8AQYkkCwUgAADAFQ==";
//#endregion
//#region src/worklets/lib/drums/drumWasm.ts
var instance = null;
/** The realm's drum wasm, compiled and started on the first call. */
function drumWasm() {
	if (instance) return instance;
	const module = new WebAssembly.Module(decodeBase64(drum_voices_default));
	const exports = new WebAssembly.Instance(module, {
		env: { emscripten_notify_memory_growth: () => {} },
		wasi_snapshot_preview1: {
			fd_close: () => 0,
			fd_write: () => 0,
			fd_seek: () => 0
		}
	}).exports;
	exports._initialize();
	instance = exports;
	return instance;
}
var SLOT_OF = Object.fromEntries([
	"model",
	"range",
	"hat",
	"bits",
	"tune",
	"decay",
	"tone",
	"snappy",
	"tail",
	"closedDecay",
	"openDecay",
	"accent",
	"level",
	"keyTrack",
	"rootKey",
	"keyTune"
].map((k, i) => [k, i]));
/** drum_core.h `EventKind`. */
var WASM_NOTE_ON = 1;
var WASM_CHOKE = 2;
var WASM_ALL_OFF = 3;
/** The noise seed of a hit from silence (the Modular node's generator state at the hit). */
var drumSeed = (key, velocity) => hashSeed(215, key, velocity) || 1;
/** Frees a core's C++ side when its DrumCore is collected without dispose() (a processor dropped unstopped). */
var finalizer = typeof FinalizationRegistry === "function" ? new FinalizationRegistry((ptr) => drumWasm().dv_destroy(ptr)) : null;
var DrumCore = class {
	sampleRate;
	engine;
	w;
	ptr;
	queue = [];
	/** A view of the C++ output buffer (re-made when memory grows or the buffer moves). */
	out = null;
	constructor(sampleRate, engine, params) {
		this.sampleRate = sampleRate;
		this.engine = engine;
		this.w = drumWasm();
		this.ptr = this.w.dv_create(DRUM_ENGINES.indexOf(engine), sampleRate);
		for (const key in params) {
			const slot = SLOT_OF[key], v = params[key];
			if (slot !== void 0) this.w.dv_init(this.ptr, slot, typeof v === "number" ? v : NaN);
		}
		finalizer?.register(this, this.ptr, this);
	}
	/** Changed parameters; non-finite values are ignored. */
	set(values) {
		for (const key in values) {
			const slot = SLOT_OF[key], v = values[key];
			if (slot !== void 0 && typeof v === "number") this.w.dv_set(this.ptr, slot, v);
		}
	}
	push(e) {
		let i = this.queue.length;
		while (i > 0 && this.queue[i - 1].t > e.t) i--;
		this.queue.splice(i, 0, e);
	}
	get pending() {
		return this.queue.length;
	}
	/** Whether the circuit is live (sounding, or within 50 ms of falling silent). */
	get active() {
		return this.w.dv_active(this.ptr) !== 0;
	}
	panic() {
		this.queue.length = 0;
		this.w.dv_panic(this.ptr);
	}
	/** Frees the C++ side; the core must not be used after. */
	dispose() {
		if (!this.ptr) return;
		finalizer?.unregister(this);
		this.w.dv_destroy(this.ptr);
		this.ptr = 0;
	}
	/** Hands one event to the C++ (other kinds, note-offs among them, are ignored). */
	apply(e) {
		const kind = e.kind === 1 ? WASM_NOTE_ON : e.kind === 6 ? WASM_CHOKE : e.kind === 3 ? WASM_ALL_OFF : 0;
		if (kind) this.w.dv_event(this.ptr, kind, e.a, e.b, kind === WASM_NOTE_ON ? drumSeed(e.a, e.b) : 0);
	}
	process(outL, outR, n, now, pre) {
		if (pre) pre.fill(0, 0, n);
		const w = this.w, ptr = this.ptr, sr = this.sampleRate, q = this.queue;
		const at = w.dv_out(ptr, n);
		w.dv_begin(ptr);
		for (let i = 0; i < n;) {
			while (q.length && Math.round((q[0].t - now) * sr) <= i) this.apply(q.shift());
			const end = q.length ? Math.min(n, Math.round((q[0].t - now) * sr)) : n;
			w.dv_render(ptr, i, end - i);
			i = end;
		}
		let out = this.out;
		if (!out || out.buffer !== w.memory.buffer || out.byteOffset !== at || out.length < n) out = this.out = new Float32Array(w.memory.buffer, at, n);
		outL.set(out.subarray(0, n));
		if (outR !== outL) outR.set(outL.subarray(0, n));
	}
};
//#endregion
//#region src/worklets/synth.worklet.ts
/** About 30 voice reports a second while a synth sounds, counted in samples. */
var voiceReportSamples = () => Math.max(128, Math.round(sampleRate / 30));
function defineSynthProcessor(engine) {
	const descriptors = engineAudioParams(engine).map((d) => ({
		...d,
		automationRate: "k-rate"
	}));
	const audioKeys = descriptors.map((d) => d.name);
	const defaults = {};
	for (const d of SYNTH_ENGINE_PARAMS[engine] ?? []) defaults[d.key] = d.default;
	class SynthProcessor extends AudioWorkletProcessor {
		static get parameterDescriptors() {
			return descriptors;
		}
		core;
		/** The voice core's source (null for a Drum Synth, which has no source and no data). */
		source;
		dead = false;
		reported = false;
		block = {};
		/** The voice core, for the voice report (null for a Drum Synth, or with the report off). */
		voiceCore;
		voiceMsg = {
			type: "voices",
			count: 0,
			limit: -1,
			active: new Float32Array(32 * VOICE_ACTIVITY_STRIDE)
		};
		reportEvery = voiceReportSamples();
		sinceReport = 0;
		/** The last report had a voice sounding. */
		reportedSounding = false;
		constructor(options) {
			super();
			const params = {
				...defaults,
				...options?.processorOptions?.params ?? {}
			};
			if (isDrumEngine(engine)) {
				this.source = null;
				this.core = new DrumCore(sampleRate, engine, params);
				this.voiceCore = null;
			} else {
				const source = SYNTH_SOURCES[engine]();
				this.source = source;
				if (options?.processorOptions?.data !== void 0) this.setData(options.processorOptions.data);
				const core = new VoiceCore(sampleRate, source, params);
				this.core = core;
				this.voiceCore = options?.processorOptions?.voiceReport === false ? null : core;
				this.anchors = options?.processorOptions?.transport ?? [];
				this.setVoiceMod(options?.processorOptions?.voiceMod ?? null);
			}
			this.port.onmessage = (e) => this.onMessage(e.data);
		}
		/** Per-voice modulation (null while no routing plays per voice), its modulators' ids, the transport it follows. */
		voiceMod = null;
		voiceModIds = [];
		anchors = [];
		setVoiceMod(s) {
			if (!(this.core instanceof VoiceCore)) return;
			if (!s || !s.routings.length) {
				this.voiceMod?.dispose();
				this.voiceMod = null;
				this.core.voiceMod = null;
				return;
			}
			if (!this.voiceMod) {
				this.voiceMod = new VoiceModulation(sampleRate);
				this.voiceMod.setTransport(this.anchors);
			}
			this.voiceMod.setStructure(s);
			this.voiceModIds = s.modulators.slice(0, 16).map((m) => m.id);
			this.core.voiceMod = this.voiceMod;
		}
		/** The device's data besides parameters (a Wavetable's own tables). Building it may throw on
		*  malformed input; the source then keeps what it had. */
		setData(data) {
			try {
				this.source?.setData?.(data);
			} catch (err) {
				this.port.postMessage({
					type: "error",
					message: err instanceof Error ? err.message : String(err)
				});
			}
		}
		onMessage(d) {
			if (!d || typeof d !== "object") return;
			const m = d;
			if (m.type === "ev" && Array.isArray(m.e)) {
				const e = m.e;
				for (let i = 0; i + 5 < e.length; i += 6) {
					const t = e[i], kind = e[i + 1];
					if (!Number.isFinite(t) || !Number.isFinite(kind)) continue;
					this.core.push({
						t,
						kind,
						a: +e[i + 2] || 0,
						b: +e[i + 3] || 0,
						ch: +e[i + 4] || 0,
						id: +e[i + 5] || 0
					});
				}
			} else if (m.type === "mode" && m.modes) this.core.set(m.modes);
			else if (m.type === "data") this.setData(m.data);
			else if (m.type === "sync") this.port.postMessage({
				type: "ack",
				n: m.n
			});
			else if (m.type === "voiceMod") this.setVoiceMod(d.structure ?? null);
			else if (m.type === "modTransport") {
				this.anchors = d.anchors ?? [];
				this.voiceMod?.setTransport(this.anchors);
			} else if (m.type === "panic") this.core.panic();
			else if (m.type === "stop") {
				this.dead = true;
				if (this.core instanceof DrumCore) this.core.dispose();
			}
		}
		process(_inputs, outputs, params) {
			if (this.dead) return false;
			const main = outputs[0];
			if (!main || !main.length) return true;
			const outL = main[0], outR = main[1] ?? main[0];
			const pre = outputs[1]?.[0];
			const n = outL.length;
			try {
				for (const key of audioKeys) {
					const a = params[key];
					if (a) this.block[key] = a[0];
				}
				this.core.set(this.block);
				this.voiceMod?.setBases(this.block.cutoff ?? 2e4, this.block.res ?? 0);
				this.core.process(outL, outR, n, currentTime, pre);
				if (this.voiceCore) this.reportVoices(this.voiceCore, n);
			} catch (err) {
				outL.fill(0);
				if (outR !== outL) outR.fill(0);
				pre?.fill(0);
				this.core.panic();
				if (!this.reported) {
					this.reported = true;
					this.port.postMessage({
						type: "error",
						message: err instanceof Error ? err.message : String(err)
					});
				}
			}
			return true;
		}
		/** The voice report (see the header): throttled while sounding, silent while idle. */
		reportVoices(core, n) {
			this.sinceReport += n;
			const limit = core.voiceLimit;
			const m = this.voiceMsg;
			const sounding = core.sounding;
			if (!(limit !== m.limit || sounding && (!this.reportedSounding || this.sinceReport >= this.reportEvery) || !sounding && this.reportedSounding)) return;
			m.count = core.voiceActivity(m.active);
			m.limit = limit;
			this.reportedSounding = m.count > 0;
			this.sinceReport = 0;
			this.port.postMessage(m);
			if (this.voiceMod) this.port.postMessage({
				type: "modVoices",
				ids: this.voiceModIds,
				values: this.voiceMod.voiceValues(this.voiceModIds.length, core.activeSlots())
			});
		}
	}
	registerProcessor(`synth-${engine}`, SynthProcessor);
}
for (const engine of [...Object.keys(SYNTH_SOURCES), ...DRUM_ENGINES]) defineSynthProcessor(engine);
//#endregion
