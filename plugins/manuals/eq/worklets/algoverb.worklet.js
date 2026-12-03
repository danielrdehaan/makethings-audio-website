//#region src/lib/interp.ts
/**
* 4-point cubic (Catmull-Rom / Hermite) interpolation of a fractional read. `t` ∈ [0,1) between
* `y0` and `y1`; `ym1`/`y2` are the neighbours. Smoother/brighter than linear, fewer HF artifacts.
*/
function hermite(ym1, y0, y1, y2, t) {
	const c0 = y0;
	const c1 = .5 * (y1 - ym1);
	const c2 = ym1 - 2.5 * y0 + 2 * y1 - .5 * y2;
	return (((.5 * (y2 - ym1) + 1.5 * (y0 - y1)) * t + c2) * t + c1) * t + c0;
}
//#endregion
//#region src/lib/reverbDesign.ts
/** Base delay lengths (ms) for the 8 FDN lines — mutually coprime-ish so the modal density stays
*  smooth and no two lines reinforce into a flutter. Scaled by size × mode at runtime. */
var BASE_DELAYS_MS = [
	23.1,
	29.7,
	37.3,
	43.9,
	52.7,
	61.3,
	68.9,
	79.3
];
/**
* Base delay lengths for N lines. For N ≤ 8 we take a spread-out subset of BASE_DELAYS_MS; for
* larger N we extend geometrically past the last base length keeping the coprime-ish spacing.
*/
function baseDelaysMs(n) {
	const N = Math.max(1, n | 0);
	if (N <= BASE_DELAYS_MS.length) {
		const out = [];
		for (let i = 0; i < N; i++) out.push(BASE_DELAYS_MS[Math.round(i * (BASE_DELAYS_MS.length - 1) / (N - 1 || 1))]);
		return out;
	}
	const out = [...BASE_DELAYS_MS];
	const ratio = 79.3 / 68.9;
	let last = 79.3;
	for (let i = BASE_DELAYS_MS.length; i < N; i++) {
		last = last * ratio + (i % 2 ? 1.7 : 2.3);
		out.push(Math.round(last * 10) / 10);
	}
	return out;
}
/**
* Apply an in-place Householder reflection about the all-ones vector: y = x − (2/N)·Σx.
* Orthogonal, energy-preserving, mixes every line into every other, and costs O(N) (one sum +
* one pass) — Signalsmith's choice and cheaper than the FWHT. Mutates `v`.
*/
function householderMix(v, n = v.length) {
	if (n === 0) return;
	let sum = 0;
	for (let i = 0; i < n; i++) sum += v[i];
	const c = 2 * sum / n;
	for (let i = 0; i < n; i++) v[i] -= c;
}
/**
* In-place normalized fast Walsh–Hadamard transform (requires N a power of two). Energy-preserving
* after the 1/√N scale. Kept for the Phase 2 matrix selector (Identity/Hadamard/Householder). Mutates
* `v`.
*/
function hadamardMix(v, n = v.length) {
	if (!isPow2(n)) {
		householderMix(v, n);
		return;
	}
	for (let s = 1; s < n; s <<= 1) for (let a = 0; a < n; a += s << 1) for (let j = a; j < a + s; j++) {
		const x = v[j], y = v[j + s];
		v[j] = x + y;
		v[j + s] = x - y;
	}
	const inv = 1 / Math.sqrt(n);
	for (let i = 0; i < n; i++) v[i] *= inv;
}
/** Allowed FDN line counts, exposed in the hood (the 8→4→2 density demo). */
var LINE_OPTIONS = [
	2,
	4,
	8,
	12,
	16
];
/** Snap an arbitrary line count to the nearest allowed option. */
function clampLines(n) {
	const x = n | 0;
	let best = LINE_OPTIONS[0];
	let bestD = Infinity;
	for (const o of LINE_OPTIONS) {
		const d = Math.abs(o - x);
		if (d < bestD) {
			bestD = d;
			best = o;
		}
	}
	return best;
}
/** Whether the FWHT (Hadamard) is valid for this line count (needs a power of two). */
function isPow2(n) {
	return n > 0 && (n & n - 1) === 0;
}
/** Deterministic PRNG (mulberry32) — so a "Random" matrix (and any seeded noise, e.g. the
*  convolution reverb's IR) is stable across reloads/offline bounces. */
function mulberry32(seed) {
	let s = seed >>> 0;
	return () => {
		s = s + 1831565813 >>> 0;
		let t = s;
		t = Math.imul(t ^ t >>> 15, t | 1);
		t ^= t + Math.imul(t ^ t >>> 7, t | 61);
		return ((t ^ t >>> 14) >>> 0) / 4294967296;
	};
}
/**
* A deterministic random orthonormal n×n matrix (seeded PRNG + Gram–Schmidt). Energy-preserving like
* the others, but with no structure — a distinct, "wilder" diffusion character for the hood selector.
*/
function randomOrthogonalMatrix(n, seed = 2654435769) {
	const rnd = mulberry32(seed);
	const cols = [];
	for (let c = 0; c < n; c++) {
		const v = new Array(n);
		for (let i = 0; i < n; i++) v[i] = rnd() * 2 - 1;
		for (const u of cols) {
			let dot = 0;
			for (let i = 0; i < n; i++) dot += v[i] * u[i];
			for (let i = 0; i < n; i++) v[i] -= dot * u[i];
		}
		let norm = 0;
		for (let i = 0; i < n; i++) norm += v[i] * v[i];
		norm = Math.sqrt(norm) || 1;
		for (let i = 0; i < n; i++) v[i] /= norm;
		cols.push(v);
	}
	const M = Array.from({ length: n }, () => new Array(n));
	for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) M[i][j] = cols[j][i];
	return M;
}
/** In-place matrix·vector: `v ← M·v`, using `scratch` (length ≥ n) to avoid allocation. */
function matrixVecInPlace(v, M, scratch, n = v.length) {
	for (let i = 0; i < n; i++) {
		const row = M[i];
		let acc = 0;
		for (let j = 0; j < n; j++) acc += row[j] * v[j];
		scratch[i] = acc;
	}
	for (let i = 0; i < n; i++) v[i] = scratch[i];
}
/** RT60 → per-pass linear gain for a delay of `d` samples: g = 10^(−3·d / (sr·rt60)). */
function decayGain(delaySamp, rt60Sec, sampleRate) {
	const g = Math.pow(10, -3 * delaySamp / (sampleRate * Math.max(.05, rt60Sec)));
	return Math.min(.9999, Math.max(0, g));
}
/**
* Low-frequency decay multiplier from the `bass` macro (0..1, 0.5 = neutral). Below 0.5 the lows
* decay *faster* than the mid RT60 (down to 0.5×); above, *slower* (up to 2.5×) — the "lows ring
* longer in a big hall" cue.
*/
function bassMultiplier(bass) {
	const b = Math.min(1, Math.max(0, bass));
	return b < .5 ? .5 + b : 1 + (b - .5) * 3;
}
/**
* High-frequency decay multiplier from `damping` (0..1). 0 = highs decay with the mid; 1 = highs
* decay to ~0.15× the mid RT60 (air absorption). Clamped so the tail never fully dies instantly.
*/
function trebleMultiplier(damping) {
	return Math.max(.15, 1 - .85 * Math.min(1, Math.max(0, damping)));
}
/**
* Frozen per-pass gain for a line of `delaySamp` samples — length-normalized so every line decays
* at the same (very long) RT60. The old constant 0.9997 made short lines die in ~1 minute while
* long lines rang for hours, so a frozen bed audibly thinned toward the long lines' character.
*/
function freezeGain(delaySamp, sampleRate) {
	const g = Math.pow(10, -3 * delaySamp / (sampleRate * 300));
	return Math.min(.99995, Math.max(0, g));
}
/** Input-injection attenuation while frozen — keeps playing over a frozen bed from accumulating
*  into tanh saturation (the loop is near-unity, so full-strength injection grows without bound). */
var FREEZE_INJECT_SCALE = .15;
/**
* One-pole lowpass smoothing coefficient for a given crossover frequency: the fraction of the new
* sample blended into the running low-band state (`lp += coef·(x − lp)`). 1 = fully open (high
* crossover), →0 = very dark. Clamped to a stable (0, 1] range.
*/
function onePoleCoef(freqHz, sampleRate) {
	const f = Math.max(1, Math.min(sampleRate * .49, freqHz));
	const c = 1 - Math.exp(-2 * Math.PI * f / sampleRate);
	return Math.min(1, Math.max(5e-4, c));
}
/** Base input-diffusion allpass delays (ms). Coprime-ish; scaled/gated by per-mode depth. */
var DIFFUSION_MS = [
	4.77,
	3.59,
	12.73,
	9.31
];
/**
* Series input-diffusion allpass stages for a mode. `amount` (0..1) scales the count *and* the
* coefficient — Plate wants heavy diffusion (all 4, high coef), Room light (fewer, gentler). Returns
* an empty array when amount ≈ 0 (diffusion bypassed).
*/
function diffusionStages(amount, sampleRate) {
	const a = Math.min(1, Math.max(0, amount));
	const s = a * DIFFUSION_MS.length;
	const full = Math.floor(s);
	const frac = s - full;
	const coef = .55 + .2 * a;
	const samp = (i) => Math.round(DIFFUSION_MS[i] * .001 * sampleRate);
	const out = [];
	for (let i = 0; i < full; i++) out.push({
		delaySamp: samp(i),
		coef,
		mix: 1
	});
	if (frac > 1e-4 && full < DIFFUSION_MS.length) out.push({
		delaySamp: samp(full),
		coef,
		mix: frac
	});
	return out;
}
/** Base in-tank allpass delays (ms) — coprime-ish, short so they thicken without smearing pitch. */
var TANK_AP_MS = [
	2.39,
	3.17,
	4.13,
	5.21,
	6.11,
	7.07,
	8.11,
	9.13
];
/** Per-line in-tank allpass delays (ms) for N lines — subsets/extends TANK_AP_MS like baseDelaysMs. */
function tankAllpassMs(n) {
	const N = Math.max(1, n | 0);
	const out = [];
	for (let i = 0; i < N; i++) {
		const base = TANK_AP_MS[i % TANK_AP_MS.length];
		out.push(i < TANK_AP_MS.length ? base : Math.min(11.8, base + 1.73));
	}
	return out;
}
/**
* Orthogonal L/R output mixing vectors over the N lines. Rather than the old even→L / odd→R split
* (which correlates the channels), we use two orthogonal sign patterns so the stereo image is wide
* and mono-robust. Returns unit-norm vectors with `l · r = 0`.
*/
function stereoOutputVectors(n) {
	const l = new Float32Array(n);
	const r = new Float32Array(n);
	for (let i = 0; i < n; i++) {
		l[i] = (i & 1) === 0 ? 1 : -1;
		r[i] = (i & 2) === 0 ? 1 : -1;
	}
	normalize(l);
	normalize(r);
	return {
		l,
		r
	};
}
function normalize(v) {
	let e = 0;
	for (let i = 0; i < v.length; i++) e += v[i] * v[i];
	const inv = e > 0 ? 1 / Math.sqrt(e) : 0;
	for (let i = 0; i < v.length; i++) v[i] *= inv;
}
/**
* Output level compensation. The summed tap over N unit-norm lines scales with the tank state; this
* returns a gain that keeps perceived loudness roughly constant as line-count / decay change so
* soloing or big decays never blast. Empirically a mild function of N.
*/
function outputCompGain(n) {
	return .7 * Math.sqrt(8 / Math.max(1, n));
}
/**
* Gentle in-loop soft clipper — a rational (Padé) tanh approximation: `x(27+x²)/(27+9x²)`, clamped
* to ±1 for |x| ≥ 3. Near-linear for small signals (slope exactly 1 at 0), smoothly saturating as
* the feedback path gets hot — the main thing that keeps a recirculating loop from blowing up, and
* musical as it does. Odd-symmetric, monotonic, bounded to [−1, 1]. The rational form replaces
* Math.tanh because this runs per line per sample in the worklet's hot loop (~768k calls/s at 16
* lines); max deviation from true tanh is ~0.02 (slightly harder knee) — inaudible for a clipper.
*/
function softClip(x) {
	if (x >= 3) return 1;
	if (x <= -3) return -1;
	return x * (27 + x * x) / (27 + 9 * x * x);
}
/**
* Fast sine of a phase in *turns* (p ∈ ℝ, 1.0 = one cycle) — parabolic approximation with one
* refinement term, max error ~1e-3. Replaces per-line-per-sample `Math.sin(2πp)` for the chorus
* LFOs (inaudible error for a delay-time wobble); deterministic, so offline bounces stay exact.
*/
function fastSin01(p) {
	const t = p - Math.floor(p + .5);
	const y = t * (8 - 16 * Math.abs(t));
	return y * (.775 + .225 * Math.abs(y));
}
/**
* DC-blocker pole for a 1-pole high-pass `y = x − x₁ + R·y₁`, derived from a target corner in Hz so
* the corner is sample-rate invariant. A fixed R (the old 0.999) put the corner at ~7 Hz @44.1k but
* ~15 Hz @96k, and because the blocker sits *inside* the recirculating loop its loss compounds per
* pass — silently capping the Bass=2.5× long-low-decay feature. A 2 Hz corner still kills DC drift
* while costing ≲0.02 dB/s at 30 Hz.
*/
function dcBlockerR(sampleRate, cornerHz = 2) {
	return Math.min(.99999, Math.max(.9, 1 - 2 * Math.PI * cornerHz / sampleRate));
}
/**
* Denormal flush — snap subnormal magnitudes to zero. Denormals from a decaying feedback tail cost
* 10–100× CPU on some hardware; flushing keeps the worklet cheap. Leaves normal values untouched.
*/
function flushDenormal(x) {
	return x > -1e-25 && x < 1e-25 ? 0 : x;
}
/** Small-signal gain of {@link paletteDrive} — the factor the Safe-mode regen clamp must divide out
*  (drive multiplies quiet recirculating signal by up to 9× before saturating). */
function paletteDriveGain(amt) {
	return 1 + Math.min(1, Math.max(0, amt)) * 8;
}
/** Soft-saturation drive for the feedback path. `amt` 0..1 pushes harder; odd, bounded to [−1, 1]. */
function paletteDrive(x, amt) {
	return softClip(x * paletteDriveGain(amt));
}
/** Bit-crusher — quantize to `bits` (1..16) levels. Fewer bits → coarser, grungier feedback. */
function paletteCrush(x, bits) {
	const step = 2 / Math.pow(2, Math.max(1, Math.min(16, bits)));
	return Math.round(x / step) * step;
}
/** Sample-and-hold factor from the crush module's `param2` (rate-reduction, 0..1): how many samples
*  each held/quantized value repeats for. 0 → 1 (no reduction — the old Crush behaviour, and the
*  migration default so pre-existing modules are unaffected), 1 → 40 (heavy downsample/aliasing). */
function paletteCrushHoldFactor(param2) {
	return 1 + Math.round(Math.min(1, Math.max(0, param2)) * 39);
}
/** Filter module type from `param2`: 0 = low-pass (the module's only mode before Type was added —
*  the migration/new-module default), ≥0.5 = high-pass. */
function paletteFilterIsHighpass(param2) {
	return param2 >= .5;
}
/** Log map a 0..1 knob to a filter cutoff in Hz (≈20 Hz … 18 kHz). */
function paletteCutoffHz(param) {
	return 20 * Math.pow(900, Math.min(1, Math.max(0, param)));
}
/** Log map a 0..1 knob to a ring-modulator frequency in Hz (≈20 Hz … 4 kHz). */
function paletteRingHz(param) {
	return 20 * Math.pow(200, Math.min(1, Math.max(0, param)));
}
/** Base regen clamp — a fixed cap on the recirculating send. In Safe mode the worklet further
*  limits regen via {@link safeRegenLimit}, which accounts for the rack's actual gain and the
*  matrix; outside Safe mode the only backstops are the in-loop soft-clip and output limiter
*  (the loop MAY self-oscillate — that's what defeating Safe means). */
function clampRegen(regen, safe) {
	const r = Math.min(1, Math.max(0, regen));
	return safe ? Math.min(r, .9) : Math.min(r, .995);
}
/**
* Loop-gain-aware Safe-mode regen limit — the actual "below self-oscillation" guarantee for one
* loop. Total loop gain is regen × (product of the rack modules' small-signal gains, `chainGain`) ×
* the line gain × the matrix's coupling on the injected (all-ones) direction:
* - Mixing matrices (Householder/Hadamard/Random) disperse or sign-flip the injection each pass, so
*   the send's own recirculation just needs `regen·chainGain ≤ 0.9`.
* - Identity never disperses (Loop T injects on the all-ones direction every line shares): the
*   ones-mode loop gain is `g·(1 + regen·chainGain)`, so with the per-pass line gain `gMax` near 1
*   (long decays / freeze) almost NO regen is safe — the limit honestly collapses toward 0 and the
*   teaching mode stays stable by construction.
* The resonator module's narrowband ring is deliberately outside this guarantee (see
* CoreRack.gainBound); {@link combinedLoopScale} then caps the loops' combined budget on top.
*/
function safeRegenLimit(gMax, chainGain, identity) {
	const a = Math.max(1e-6, chainGain);
	if (identity) return Math.max(0, (.99 / Math.max(1e-6, Math.min(1, gMax)) - 1) / a);
	return .9 / a;
}
/**
* Combined-loop-gain safety (Build C, §11.5). Three loops (D/T/L) can recirculate concurrently;
* each is already individually clamped by {@link clampRegen}, but running several hot loops at once
* can still approach self-oscillation together. In Safe mode, cap the *sum* of active loop gains at
* a combined ceiling and scale every active loop down proportionally (never up) to fit it.
*/
function combinedLoopScale(activeRegens, safe) {
	let sum = 0;
	for (const r of activeRegens) sum += Math.max(0, r);
	if (sum <= 0) return 1;
	const ceiling = safe ? 1.15 : 2.4;
	return sum > ceiling ? ceiling / sum : 1;
}
/** Resonator pole radius from the `param2` (Q) knob — 0.90 (loose, filter-like) .. 0.999 (near-
*  infinite ring). Strictly < 1 for every input, so the 2-pole recursion is BIBO-stable regardless
*  of Q — a long ring, never a runaway one. */
function resonatorR(q) {
	return .9 + Math.min(1, Math.max(0, q)) * .099;
}
/**
* Resonator palette module (Build C) — a 2-pole ringing bandpass: `y[n] = a1·y[n-1] + a2·y[n-2] +
* x[n]`. `param` (0..1) log-maps to pitch like the filter/ring-mod modules; `q` (0..1, → {@link
* resonatorR}) sets the ring's sharpness/length. Coefficients only (the running y1/y2 state lives
* in the worklet's per-module ModuleState).
*/
function resonatorCoeffs(param, q, sampleRate) {
	const freq = Math.min(sampleRate * .49, paletteCutoffHz(param));
	const w = 2 * Math.PI * freq / sampleRate;
	const R = resonatorR(q);
	return {
		a1: 2 * R * Math.cos(w),
		a2: -R * R
	};
}
/** Chorus LFO rate (Hz) from the single 0..1 knob — a gentle 0.15–3.5 Hz sweep. */
function chorusRateHz(param) {
	return .15 + Math.min(1, Math.max(0, param)) * 3.35;
}
/** Chorus modulation depth (ms) from the single 0..1 knob — up to ~8 ms of movement. */
function chorusDepthMs(param) {
	return 1 + Math.min(1, Math.max(0, param)) * 7;
}
/** Coarse pitch (`param`) quantized to whole semitones: 0 → −12 st, 0.5 → unison, 1 → +12 st. Same
*  range as the module's original single-knob design, just snapped — "coarse" by definition. */
function pitchCoarseSemitones(coarse) {
	return Math.round((Math.min(1, Math.max(0, coarse)) - .5) * 24);
}
/** Fine pitch trim (`param2`), continuous cents on top of the coarse semitone: 0 → −50¢, 0.5 → 0¢
*  (the migration default for pre-existing racks — no coarse/fine split existed before), 1 → +50¢. */
function pitchFineCents(fine) {
	return (Math.min(1, Math.max(0, fine)) - .5) * 100;
}
/**
* Playback-speed ratio for the pitch-shift palette module (a dual delay-line grain-crossfade
* shifter) from the coarse (semitones) + fine (cents) pair.
*/
function pitchRatioCoarseFine(coarse, fine) {
	const semis = pitchCoarseSemitones(coarse) + pitchFineCents(fine) / 100;
	return Math.pow(2, semis / 12);
}
/**
* Triangular crossfade weight for a delay-line read position within its grain window: 0 at the
* edges (where the read would otherwise jump), 1 at the centre. Two voices, their windows offset by
* half a period, sum to a roughly constant-power crossfade as one fades in while the other fades out.
*/
function pitchWindowEnvelope(delaySamples, windowSamples) {
	if (windowSamples <= 0) return 0;
	return 1 - Math.abs(2 * delaySamples / windowSamples - 1);
}
/** Shift amount (Hz) from the single 0..1 knob — 0 → −150 Hz, 0.5 → 0 (no shift), 1 → +150 Hz. */
function freqShiftHz(param) {
	return (Math.min(1, Math.max(0, param)) - .5) * 300;
}
/**
* A windowed-sinc FIR Hilbert transformer (odd length, antisymmetric: zero at the centre and every
* even tap, `2/(π·n)` at each odd tap `n` relative to the centre, tapered by a Hamming window). This
* is the exact truncated-and-windowed ideal Hilbert kernel — derived from the definition, not a
* memorized/optimized coefficient set — so its ~90° phase-quadrature behaviour against a matching
* `HILBERT_FIR_LEN >> 1`-sample delay is verified directly in reverbDesign.test.ts rather than
* assumed. `length` is forced odd (Type-III linear-phase FIR); group delay is exactly `(length-1)/2`
* samples — the worklet delays its dry reference tap by the same amount to stay in phase.
*/
function hilbertFirTaps(length) {
	const L = length % 2 === 0 ? length + 1 : length;
	const M = (L - 1) / 2;
	const taps = new Array(L).fill(0);
	for (let i = 0; i < L; i++) {
		const n = i - M;
		if (n === 0 || n % 2 === 0) continue;
		const ideal = 2 / (Math.PI * n);
		const window = .54 + .46 * Math.cos(Math.PI * n / M);
		taps[i] = ideal * window;
	}
	return taps;
}
var HILBERT_TAPS = hilbertFirTaps(31);
/** One-pole envelope-follower coefficient for a given time constant (ms): `env += coef·(target − env)`. */
function envelopeCoef(timeMs, sampleRate) {
	return 1 - Math.exp(-1 / (Math.max(.1, timeMs) * .001 * sampleRate));
}
/**
* Duck gain (palette module) from the running envelope level and the 0..1 amount knob — a simple
* self-ducking auto-gain: louder input → lower gain, scaled by amount. `env` is expected in the
* signal's own (roughly 0..1-ish) range; a ×3 sensitivity boost keeps typical reverb-tap levels
* (often much quieter than 1.0) audibly reactive.
*/
function duckGain(env, amount) {
	return 1 - Math.min(1, Math.max(0, amount)) * Math.min(1, Math.max(0, env) * 3);
}
[...Object.keys({
	decay: {
		min: .5,
		max: 8
	},
	size: {
		min: .2,
		max: .9
	},
	diffusion: {
		min: .2,
		max: .95
	},
	damping: {
		min: .1,
		max: .8
	},
	dampXover: {
		min: 900,
		max: 3e3
	},
	bass: {
		min: .2,
		max: .8
	},
	width: {
		min: .5,
		max: 1.5
	},
	density: {
		min: .2,
		max: .7
	},
	modRate: {
		min: .1,
		max: 1.2
	},
	modDepth: {
		min: .05,
		max: .35
	},
	modSpread: {
		min: .4,
		max: .9
	},
	erLevel: {
		min: .3,
		max: .8
	},
	erSize: {
		min: .2,
		max: .8
	},
	erShape: {
		min: 0,
		max: 1
	}
})];
//#endregion
//#region src/lib/filterDesign.ts
/** Number of cascaded 2nd-order sections a slope (dB/oct) needs — 12 dB/oct per section. Pure;
*  mirrors audioEffects.ts's own cutSectionCount (which becomes a thin wrapper around this). */
function cutSectionCount(slope) {
	return Math.max(1, Math.round(Math.min(96, Math.max(12, slope)) / 12));
}
/** Butterworth per-stage Q table (linear) for a cascade of `sections` 2nd-order sections, all tuned
*  to the same corner — the composite response is a flat, textbook Butterworth cut of that order.
*  Ascending: flattest stage first (kinder intermediate headroom in the cascade). Pure; mirrors
*  audioEffects.ts's own butterworthQs (which becomes a thin wrapper around this). */
function butterworthQs(sections) {
	const n = Math.max(1, Math.round(sections));
	return Array.from({ length: n }, (_, k) => 1 / (2 * Math.sin((2 * k + 1) * Math.PI / (4 * n)))).reverse();
}
/** RBJ Audio EQ Cookbook coefficients for one 2nd-order section, matching the Web Audio API spec's
*  own BiquadFilterNode formulas exactly (Q-parameterized shelves included) — see the module doc for
*  why bit-parity with the native node matters. `q` is always LINEAR; the Web Audio dB-Q convention
*  for lowpass/highpass is a native-`BiquadFilterNode`-API quirk this module has no opinion on (see
*  audioEffects.ts's cutSectionQDb, used only when constructing real native nodes for the EQ device).
*  `gainDb` is ignored by every type except lowshelf/peaking/highshelf. */
function biquadCoeffs(type, freq, q, gainDb, sampleRate) {
	const w0 = 2 * Math.PI * Math.max(1, Math.min(freq, sampleRate / 2 - 1)) / sampleRate;
	const cosw0 = Math.cos(w0);
	const sinw0 = Math.sin(w0);
	const alpha = sinw0 / (2 * Math.max(1e-4, q));
	const A = Math.pow(10, gainDb / 40);
	let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
	switch (type) {
		case "lowpass":
			b0 = (1 - cosw0) / 2;
			b1 = 1 - cosw0;
			b2 = (1 - cosw0) / 2;
			a0 = 1 + alpha;
			a1 = -2 * cosw0;
			a2 = 1 - alpha;
			break;
		case "highpass":
			b0 = (1 + cosw0) / 2;
			b1 = -(1 + cosw0);
			b2 = (1 + cosw0) / 2;
			a0 = 1 + alpha;
			a1 = -2 * cosw0;
			a2 = 1 - alpha;
			break;
		case "bandpass":
			b0 = alpha;
			b1 = 0;
			b2 = -alpha;
			a0 = 1 + alpha;
			a1 = -2 * cosw0;
			a2 = 1 - alpha;
			break;
		case "notch":
			b0 = 1;
			b1 = -2 * cosw0;
			b2 = 1;
			a0 = 1 + alpha;
			a1 = -2 * cosw0;
			a2 = 1 - alpha;
			break;
		case "allpass":
			b0 = 1 - alpha;
			b1 = -2 * cosw0;
			b2 = 1 + alpha;
			a0 = 1 + alpha;
			a1 = -2 * cosw0;
			a2 = 1 - alpha;
			break;
		case "peaking": {
			const alphaA = alpha * A;
			const alphaOverA = alpha / A;
			b0 = 1 + alphaA;
			b1 = -2 * cosw0;
			b2 = 1 - alphaA;
			a0 = 1 + alphaOverA;
			a1 = -2 * cosw0;
			a2 = 1 - alphaOverA;
			break;
		}
		case "lowshelf": {
			const shelfAlpha = sinw0 / 2 * Math.SQRT2;
			const twoSqrtAalpha = 2 * Math.sqrt(A) * shelfAlpha;
			b0 = A * (A + 1 - (A - 1) * cosw0 + twoSqrtAalpha);
			b1 = 2 * A * (A - 1 - (A + 1) * cosw0);
			b2 = A * (A + 1 - (A - 1) * cosw0 - twoSqrtAalpha);
			a0 = A + 1 + (A - 1) * cosw0 + twoSqrtAalpha;
			a1 = -2 * (A - 1 + (A + 1) * cosw0);
			a2 = A + 1 + (A - 1) * cosw0 - twoSqrtAalpha;
			break;
		}
		case "highshelf": {
			const shelfAlpha = sinw0 / 2 * Math.SQRT2;
			const twoSqrtAalpha = 2 * Math.sqrt(A) * shelfAlpha;
			b0 = A * (A + 1 + (A - 1) * cosw0 + twoSqrtAalpha);
			b1 = -2 * A * (A - 1 + (A + 1) * cosw0);
			b2 = A * (A + 1 + (A - 1) * cosw0 - twoSqrtAalpha);
			a0 = A + 1 - (A - 1) * cosw0 + twoSqrtAalpha;
			a1 = 2 * (A - 1 - (A + 1) * cosw0);
			a2 = A + 1 - (A - 1) * cosw0 - twoSqrtAalpha;
			break;
		}
	}
	return {
		b0: b0 / a0,
		b1: b1 / a0,
		b2: b2 / a0,
		a1: a1 / a0,
		a2: a2 / a0
	};
}
/** Process one sample through one biquad section — Direct Form II Transposed (the numerically robust
*  standard form). Mutates `state` in place. Mono: one state pair per section per channel — the
*  standalone worklet runs two independent chains (L/R); the Reverb's palette CoreRack.process(x) is
*  already single-channel (Diffusion/Tank loops are mono taps; Color/Series runs one CoreRack per
*  channel), so it only ever needs one state set per section, never a channel pair. */
function processSample(c, s, x) {
	const y = c.b0 * x + s.z1;
	s.z1 = c.b1 * x - c.a1 * y + s.z2;
	s.z2 = c.b2 * x - c.a2 * y;
	return y;
}
/** Window size for the palette Filter's spectrum FFT — matches the standalone Filter's AnalyserNode
*  fftSize (2048) bin-for-bin. Was 1024 (half-resolution, chosen as a cheaper compromise for the
*  audio thread) until live testing showed why that matters more than it looks: the log-frequency x
*  axis gives the LOW end the most pixels per bin, so halving the bin count doubles how much visual
*  width each low-frequency bin's own frame-to-frame noise gets stretched across — small, ordinary
*  magnitude jitter in a couple of bass bins read as the whole left side of the curve violently
*  reshaping, even with the same per-bin EMA smoothing (spectrumMagnitudeDb's smoothState) applied at
*  the standalone Filter's rate. Matching resolution removes that amplification. Must be a power of
*  two; the FFT cost roughly doubles but stays trivial next to the audio thread's real budget. */
var SPEC_WINDOW = 2048;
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
/** AnalyserNode's own default `smoothingTimeConstant` — reused here so the palette Filter's
*  hand-rolled spectrum settles at the same rate as the standalone Filter's real AnalyserNode pair
*  (`buildFilter` in audioEffects.ts sets the same constant explicitly). */
var SPECTRUM_SMOOTHING = .75;
/** Windowed-FFT magnitude spectrum in dBFS, matching AnalyserNode.getFloatFrequencyData's rough
*  scale (a full-scale sine reads close to 0 dB) closely enough for the same [-96,-18] dB display
*  range (see eqPlot.ts's SPEC_MIN/SPEC_MAX) to look right. `time` must be `SPEC_WINDOW` samples;
*  `reScratch`/`imScratch` are caller-owned working buffers (same length, reused call to call — no
*  per-call allocation); `out` receives `SPEC_WINDOW / 2` dB bins (mirrors frequencyBinCount).
*
*  `smoothState`, if given, is a caller-owned linear-magnitude buffer (same length as `out`) that
*  persists across calls: each bin is blended with its own prior value (`smoothing` toward the old
*  value, matching AnalyserNode's own exponential-decay smoothing) before being read out as dB. A
*  single windowed FFT is a noisy instantaneous snapshot — AnalyserNode never shows a raw one either;
*  it always blends across successive reads. Without this the palette Filter's spectrum (posted at a
*  throttled ~30 Hz with no caller-side smoothing of its own) reads visibly jumpier than the
*  standalone Filter's real AnalyserNode, which smooths on every ~60 Hz rAF read. Omit for a raw
*  single-window reading (e.g. the unit tests below, which assert on one exact snapshot). */
function spectrumMagnitudeDb(time, reScratch, imScratch, out, smoothState, smoothing = SPECTRUM_SMOOTHING) {
	const n = time.length;
	for (let i = 0; i < n; i++) {
		const w = .5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
		reScratch[i] = time[i] * w;
		imScratch[i] = 0;
	}
	fftRadix2(reScratch, imScratch);
	const norm = n / 2;
	const bins = n / 2;
	for (let k = 0; k < bins; k++) {
		let mag = Math.sqrt(reScratch[k] * reScratch[k] + imScratch[k] * imScratch[k]) / norm;
		if (smoothState) {
			mag = smoothing * smoothState[k] + (1 - smoothing) * mag;
			smoothState[k] = mag;
		}
		out[k] = 20 * Math.log10(Math.max(1e-8, mag));
	}
}
//#endregion
//#region src/worklets/reverbPalette.ts
var FILTER_BAND_TYPES = [
	"highpass",
	"lowshelf",
	"peaking",
	"notch",
	"bandpass",
	"highshelf",
	"lowpass",
	"allpass"
];
var FILTER_MAX_SECTIONS = 8;
var effective = (m, field) => {
	const v = m.base[field] + m.off[field];
	return v < 0 ? 0 : v > 1 ? 1 : v;
};
var CoreRack = class CoreRack {
	/** Hard cap on rack length — snapshots are user JSON; a thousand modules must not reach process(). */
	static MAX_MODULES = 16;
	sr;
	duckAtk;
	duckRel;
	mods = [];
	rng = 625341585;
	gain = 1;
	active = false;
	peaks = /* @__PURE__ */ new Float32Array(1);
	specTimeLin = new Float32Array(SPEC_WINDOW);
	specRe = new Float32Array(SPEC_WINDOW);
	specIm = new Float32Array(SPEC_WINDOW);
	constructor(sampleRate) {
		this.sr = sampleRate;
		this.duckAtk = envelopeCoef(8, sampleRate);
		this.duckRel = envelopeCoef(180, sampleRate);
	}
	/** Structural signature (types + order) so the worklet knows when to rebuild vs. just re-param. */
	static sig(cfg) {
		return cfg.map((m) => m.type).join(",");
	}
	/** Product of the active modules' small-signal *broadband* gains. The worklet's loop-gain-aware
	*  Safe clamp (safeRegenLimit) divides the regen budget by this so e.g. Drive's up-to-9× gain
	*  can't push the recirculating loop past self-oscillation in Safe mode. Deliberately excludes
	*  the resonator's narrowband peak (~46 dB at its pole): counting it would clamp regen to ~0 and
	*  neuter the module, whose sustained tonal ring at resonance *is* the intended sound — that ring
	*  stays bounded by the in-loop soft-clip, combinedLoopScale, and the wet-path limiter. */
	gainBound() {
		return this.gain;
	}
	/** Whether any module is on — i.e. whether process() changes its input at all. The worklet's Loop T
	*  reinjects its tap only while this is true: with nothing in the rack the send would be a rank-one
	*  change to the tank's mixing matrix (an energy sink under Householder, a source under Identity),
	*  not a "normal reverb until you reach in". */
	hasActive() {
		return this.active;
	}
	/** Grow/shrink a filter module's state array to match its coefficient count — same job as
	*  the old Filter worklet's ensureState. Only touches length on an actual section-count change (shape/
	*  slope); a plain freq/gain/q edit recomputes filterCoeffs but keeps the SAME length, so this is
	*  a no-op then and the running memory survives untouched. */
	ensureFilterState(m) {
		const n = m.filterCoeffs?.length ?? 0;
		if (!m.filterState) m.filterState = [];
		while (m.filterState.length < n) m.filterState.push({
			z1: 0,
			z2: 0
		});
		if (m.filterState.length > n) m.filterState.length = n;
	}
	/** Refresh a module's cached derived coefficients (called only when param/param2/shape/q/slope/gain
	*  change). */
	refresh(m) {
		switch (m.type) {
			case "filter": {
				const type = FILTER_BAND_TYPES[Math.max(0, Math.min(FILTER_BAND_TYPES.length - 1, Math.round(m.shape ?? (paletteFilterIsHighpass(m.param2) ? 0 : 6))))];
				const freq = paletteCutoffHz(m.param);
				if (type === "highpass" || type === "lowpass") m.filterCoeffs = butterworthQs(Math.min(FILTER_MAX_SECTIONS, cutSectionCount(m.slope ?? 12))).map((sq) => biquadCoeffs(type, freq, sq, 0, this.sr));
				else m.filterCoeffs = [biquadCoeffs(type, freq, m.q ?? .71, m.gain ?? 0, this.sr)];
				this.ensureFilterState(m);
				break;
			}
			case "ringmod":
				m.phInc = paletteRingHz(m.param) / this.sr;
				break;
			case "crush":
				m.holdFactor = paletteCrushHoldFactor(m.param2);
				break;
			case "resonator": {
				const { a1, a2 } = resonatorCoeffs(m.param, m.param2, this.sr);
				m.a1 = a1;
				m.a2 = a2;
				break;
			}
			case "chorus":
				m.rateInc = chorusRateHz(m.param) / this.sr;
				m.depthSamp = chorusDepthMs(m.param2) * .001 * this.sr;
				break;
			case "pitch":
				m.pitchInc = 1 - pitchRatioCoarseFine(m.param, m.param2);
				break;
			case "freqshift": m.phInc = freqShiftHz(m.param) / this.sr;
		}
	}
	refreshGain() {
		let g = 1;
		let active = false;
		for (const m of this.mods) {
			if (!m.on) continue;
			active = true;
			if (m.type === "drive") g *= paletteDriveGain(m.param);
		}
		this.gain = g;
		this.active = active;
	}
	/** Rebuild the module list (types/order changed). State is carried over by greedy type-matching so
	*  adding/removing/reordering modules never snaps a running filter's memory to 0 mid-tail (which
	*  would inject a click straight into the feedback loop); only genuinely new modules start cold. */
	rebuild(cfg) {
		const old = this.mods;
		const used = new Array(old.length).fill(false);
		this.mods = cfg.slice(0, CoreRack.MAX_MODULES).map((c) => {
			let carried;
			for (let i = 0; i < old.length; i++) if (!used[i] && old[i].type === c.type) {
				used[i] = true;
				carried = old[i];
				break;
			}
			const m = {
				type: c.type,
				on: c.on,
				param: c.param,
				param2: c.param2,
				mix: c.mix,
				base: {
					param: c.param,
					param2: c.param2,
					mix: c.mix
				},
				off: {
					param: 0,
					param2: 0,
					mix: 0
				},
				shape: c.shape,
				q: c.q,
				slope: c.slope,
				gain: c.gain,
				lp: carried?.lp ?? 0,
				ph: carried?.ph ?? 0,
				y1: carried?.y1 ?? 0,
				y2: carried?.y2 ?? 0,
				env: carried?.env ?? 0,
				filterState: carried?.filterState,
				specPreRing: c.type === "filter" ? carried?.specPreRing ?? /* @__PURE__ */ new Float32Array(2048) : void 0,
				specPostRing: c.type === "filter" ? carried?.specPostRing ?? /* @__PURE__ */ new Float32Array(2048) : void 0,
				specRingIdx: carried?.specRingIdx ?? 0,
				specOutPre: c.type === "filter" ? carried?.specOutPre ?? /* @__PURE__ */ new Float32Array(1024) : void 0,
				specOutPost: c.type === "filter" ? carried?.specOutPost ?? /* @__PURE__ */ new Float32Array(1024) : void 0,
				specMagPre: c.type === "filter" ? carried?.specMagPre ?? /* @__PURE__ */ new Float32Array(1024) : void 0,
				specMagPost: c.type === "filter" ? carried?.specMagPost ?? /* @__PURE__ */ new Float32Array(1024) : void 0,
				phInc: 0,
				a1: 0,
				a2: 0,
				rateInc: 0,
				depthSamp: 0,
				pitchInc: 0,
				buf: carried?.buf,
				bufIdx: carried?.bufIdx ?? 0,
				d1: carried?.d1 ?? 0,
				d2: carried?.d2 ?? 0,
				diffStages: carried?.diffStages,
				diffParam: carried?.diffParam,
				holdFactor: 1,
				holdCtr: carried?.holdCtr ?? 0,
				held: carried?.held ?? 0
			};
			this.refresh(m);
			return m;
		});
		this.refreshGain();
		this.peaks = new Float32Array(this.mods.length + 1);
	}
	/** Read + reset the per-boundary peak meters. */
	readPeaks() {
		const out = this.peaks.slice();
		this.peaks.fill(0);
		return out;
	}
	/** Compute the live pre/post magnitude spectrum for each 'filter' module (keyed by its index in
	*  this rack), for LoopRail's FilterCurve — called only at the owning worklet's throttled telemetry
	*  rate (mirrors readPeaks' own cadence), never per-sample; each call performs one windowed FFT per
	*  active filter module. Returns null when the rack has no filter module to report. */
	readFilterSpectra() {
		let out = null;
		for (let i = 0; i < this.mods.length; i++) {
			const m = this.mods[i];
			if (m.type !== "filter" || !m.specPreRing || !m.specPostRing || !m.specOutPre || !m.specOutPost) continue;
			this.unrollRing(m.specPreRing, m.specRingIdx, this.specTimeLin);
			spectrumMagnitudeDb(this.specTimeLin, this.specRe, this.specIm, m.specOutPre, m.specMagPre);
			this.unrollRing(m.specPostRing, m.specRingIdx, this.specTimeLin);
			spectrumMagnitudeDb(this.specTimeLin, this.specRe, this.specIm, m.specOutPost, m.specMagPost);
			if (!out) out = {};
			out[i] = {
				pre: m.specOutPre,
				post: m.specOutPost
			};
		}
		return out;
	}
	/** Copy a ring buffer into linear (oldest-first) time order — the FFT needs a contiguous window. */
	unrollRing(ring, idx, out) {
		const n = ring.length;
		for (let k = 0; k < n; k++) out[k] = ring[(idx + k) % n];
	}
	/** Push new on/param/param2/mix(/shape/q/slope/gain) values without disturbing state (same
	*  structure). shape/q/slope/gain are filter-only and undefined for every other type, so this
	*  dirty-check is a plain no-op for them (undefined !== undefined is false). A plain param-only
	*  edit recomputes filterCoeffs via refresh() but ensureFilterState only reallocates on an actual
	*  section-count change (shape/slope) — a freq/gain/q tweak alone never resets the running state. */
	setParams(cfg) {
		for (let i = 0; i < this.mods.length && i < cfg.length; i++) {
			const m = this.mods[i];
			const c = cfg[i];
			m.on = c.on;
			m.base.param = c.param;
			m.base.param2 = c.param2;
			m.base.mix = c.mix;
			m.mix = effective(m, "mix");
			const param = effective(m, "param"), param2 = effective(m, "param2");
			if (m.param !== param || m.param2 !== param2 || m.shape !== c.shape || m.q !== c.q || m.slope !== c.slope || m.gain !== c.gain) {
				m.param = param;
				m.param2 = param2;
				m.shape = c.shape;
				m.q = c.q;
				m.slope = c.slope;
				m.gain = c.gain;
				this.refresh(m);
			}
		}
		this.refreshGain();
	}
	/** Modulate module `index`'s `field` by `offset` (in its 0..1 travel) around its stored setting —
	*  the owning worklet calls this once per render quantum for each modulated field. A Diffuse
	*  module's amount isn't modulatable (a new amount rebuilds its allpass chain). */
	setModOffset(index, field, offset) {
		const m = this.mods[index];
		if (!m || m.type === "diffuse" && field === "param") return;
		m.off[field] = Number.isFinite(offset) ? offset : 0;
		const v = effective(m, field);
		if (m[field] === v) return;
		m[field] = v;
		if (field !== "mix") {
			this.refresh(m);
			if (m.type === "drive") this.refreshGain();
		}
	}
	/** Zero all per-module state — called from the worklet's clearState (panic / NaN auto-recovery),
	*  so a NaN-poisoned filter/resonator memory can't re-poison the tank after a reset. */
	reset() {
		for (const m of this.mods) {
			m.lp = 0;
			m.ph = 0;
			m.y1 = 0;
			m.y2 = 0;
			m.env = 0;
			m.bufIdx = 0;
			m.d1 = 0;
			m.d2 = 0;
			m.holdCtr = 0;
			m.held = 0;
			if (m.buf) m.buf.fill(0);
			if (m.diffStages) for (const st of m.diffStages) st.buf.fill(0);
			if (m.filterState) for (const st of m.filterState) {
				st.z1 = 0;
				st.z2 = 0;
			}
			if (m.specPreRing) m.specPreRing.fill(0);
			if (m.specPostRing) m.specPostRing.fill(0);
		}
	}
	/** Process one mono sample through the active module chain. */
	process(x) {
		let s = x;
		const ax = x < 0 ? -x : x;
		if (ax > this.peaks[0]) this.peaks[0] = ax;
		for (let i = 0; i < this.mods.length; i++) {
			const m = this.mods[i];
			if (!m.on) {
				const a = s < 0 ? -s : s;
				if (a > this.peaks[i + 1]) this.peaks[i + 1] = a;
				continue;
			}
			const dryIn = s;
			switch (m.type) {
				case "filter": {
					let v = dryIn;
					const coeffs = m.filterCoeffs, state = m.filterState;
					if (coeffs && state) for (let k = 0; k < coeffs.length; k++) {
						const st = state[k];
						v = processSample(coeffs[k], st, v);
						if (!(v === v) || !(st.z1 === st.z1) || !(st.z2 === st.z2)) {
							v = 0;
							st.z1 = 0;
							st.z2 = 0;
						} else {
							st.z1 = flushDenormal(st.z1);
							st.z2 = flushDenormal(st.z2);
						}
					}
					s = v;
					break;
				}
				case "drive":
					s = paletteDrive(s, m.param);
					break;
				case "crush":
					if (m.holdCtr <= 0) {
						m.held = paletteCrush(dryIn, Math.max(1, Math.round(1 + (1 - m.param) * 15)));
						m.holdCtr = m.holdFactor;
					}
					m.holdCtr--;
					s = m.held;
					break;
				case "ringmod":
					m.ph += m.phInc;
					if (m.ph >= 1) m.ph -= 1;
					s = s * fastSin01(m.ph);
					break;
				case "noise": {
					const a = s < 0 ? -s : s;
					m.env = flushDenormal(m.env + 5e-4 * (a - m.env));
					let r = this.rng;
					r ^= r << 13;
					r ^= r >>> 17;
					r ^= r << 5;
					this.rng = r >>> 0;
					const nz = this.rng / 4294967296 * 2 - 1;
					const gate = m.env * 20;
					s = s + nz * m.param * .3 * (gate < 1 ? gate : 1);
					break;
				}
				case "resonator": {
					let y = flushDenormal(m.a1 * m.y1 + m.a2 * m.y2 + s);
					if (!(y === y)) {
						y = 0;
						m.y1 = 0;
					}
					m.y2 = m.y1;
					m.y1 = y;
					s = y;
					break;
				}
				case "chorus": {
					if (!m.buf || m.buf.length !== Math.ceil(this.sr * .02)) {
						m.buf = new Float32Array(Math.ceil(this.sr * .02));
						m.bufIdx = 0;
					}
					m.ph += m.rateInc;
					if (m.ph >= 1) m.ph -= 1;
					const mod = 1 + m.depthSamp * (.5 + .5 * fastSin01(m.ph));
					const bufLen = m.buf.length;
					m.buf[m.bufIdx] = s;
					let rp = m.bufIdx - mod;
					while (rp < 0) rp += bufLen;
					const i0 = rp | 0, frac = rp - i0, i1 = (i0 + 1) % bufLen;
					const wet = m.buf[i0] + (m.buf[i1] - m.buf[i0]) * frac;
					m.bufIdx = (m.bufIdx + 1) % bufLen;
					s = .5 * s + .5 * wet;
					break;
				}
				case "pitch": {
					const winSamp = Math.max(8, Math.round(.06 * this.sr));
					const bufLen = winSamp * 2 + 8;
					if (!m.buf || m.buf.length !== bufLen) {
						m.buf = new Float32Array(bufLen);
						m.bufIdx = 0;
						m.d1 = 0;
						m.d2 = winSamp / 2;
					}
					m.d1 += m.pitchInc;
					m.d2 += m.pitchInc;
					if (m.d1 < 0) m.d1 += winSamp;
					else if (m.d1 >= winSamp) m.d1 -= winSamp;
					if (m.d2 < 0) m.d2 += winSamp;
					else if (m.d2 >= winSamp) m.d2 -= winSamp;
					const buf = m.buf, L = buf.length;
					const readAt = (delay) => {
						let rp = m.bufIdx - delay;
						while (rp < 0) rp += L;
						const i0 = rp | 0, frac = rp - i0, i1 = (i0 + 1) % L;
						return buf[i0] + (buf[i1] - buf[i0]) * frac;
					};
					const r1 = readAt(m.d1), r2 = readAt(m.d2);
					const e1 = pitchWindowEnvelope(m.d1, winSamp), e2 = pitchWindowEnvelope(m.d2, winSamp);
					buf[m.bufIdx] = s;
					m.bufIdx = (m.bufIdx + 1) % L;
					const norm = e1 + e2 || 1;
					s = (r1 * e1 + r2 * e2) / norm;
					break;
				}
				case "freqshift": {
					const L = HILBERT_TAPS.length;
					if (!m.buf || m.buf.length !== L) {
						m.buf = new Float32Array(L);
						m.bufIdx = 0;
					}
					const buf = m.buf;
					buf[m.bufIdx] = s;
					let acc = 0;
					let idx = m.bufIdx;
					for (let k = 0; k < L; k++) {
						acc += HILBERT_TAPS[k] * buf[idx];
						idx = idx === 0 ? L - 1 : idx - 1;
					}
					const dry = buf[(m.bufIdx - 15 + L) % L];
					m.bufIdx = (m.bufIdx + 1) % L;
					m.ph += m.phInc;
					m.ph -= Math.floor(m.ph);
					s = dry * Math.cos(2 * Math.PI * m.ph) - acc * Math.sin(2 * Math.PI * m.ph);
					break;
				}
				case "diffuse": {
					if (m.diffParam !== m.param || !m.diffStages) {
						m.diffStages = diffusionStages(m.param, this.sr).map((st) => ({
							buf: new Float32Array(Math.max(1, st.delaySamp)),
							idx: 0,
							size: Math.max(1, st.delaySamp),
							coef: st.coef
						}));
						m.diffParam = m.param;
					}
					let v = s;
					for (const st of m.diffStages) {
						const y = st.buf[st.idx] - st.coef * v;
						st.buf[st.idx] = v + st.coef * y;
						st.idx = st.idx + 1 >= st.size ? 0 : st.idx + 1;
						v = y;
					}
					s = v;
					break;
				}
				case "duck": {
					const target = s < 0 ? -s : s;
					const coef = target > m.lp ? this.duckAtk : this.duckRel;
					m.lp = flushDenormal(m.lp + coef * (target - m.lp));
					s = s * duckGain(m.lp, m.param);
					break;
				}
			}
			s = dryIn + (s - dryIn) * m.mix;
			if (m.type === "filter" && m.specPreRing && m.specPostRing) {
				m.specPreRing[m.specRingIdx] = dryIn;
				m.specPostRing[m.specRingIdx] = s;
				m.specRingIdx = m.specRingIdx + 1 >= 2048 ? 0 : m.specRingIdx + 1;
			}
			const a = s < 0 ? -s : s;
			if (a > this.peaks[i + 1]) this.peaks[i + 1] = a;
		}
		return s;
	}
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
MOD_SYNC_DIVISIONS.map((d) => d.label);
var syncIndex = (label) => MOD_SYNC_DIVISIONS.findIndex((d) => d.label === label);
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
new Set(Object.values({
	a: "inA",
	b: "inB",
	trigger: "trigIn"
}));
/** A Transient's Source (its `source` param, the core's numbering): 0 the device's audio (its own detector), 1…24 an EQ's
*  band 1…24, 25 the EQ's shared detector (mod_types.h). A host that hands it no hits (any but the EQ) reads 0 from the
*  last two. */
var TRANSIENT_SOURCES = [
	"Audio",
	...Array.from({ length: 24 }, (_, k) => `Band ${k + 1}`),
	"This EQ"
];
MOD_SYNC_DIVISIONS.length - 1, syncIndex("1/4"), trigField(), MOD_SYNC_DIVISIONS.length - 1, syncIndex("1/8"), trigField(), MOD_SYNC_DIVISIONS.length - 1, syncIndex("1/16"), trigField(), trigField(), MOD_SYNC_DIVISIONS.length - 1, syncIndex("1/1"), trigField(), MOD_SYNC_DIVISIONS.length - 1, syncIndex("1/8"), trigField(), TRANSIENT_SOURCES.length - 1;
//#endregion
//#region src/worklets/algoverb.worklet.ts
var MOD_SLOT_COUNT = 16;
var RENDER = 128;
var AlgoverbProcessor = class AlgoverbProcessor extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [
			{
				name: "decay",
				defaultValue: 2.5,
				minValue: .2,
				maxValue: 20,
				automationRate: "k-rate"
			},
			{
				name: "size",
				defaultValue: .6,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "damping",
				defaultValue: .4,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "bass",
				defaultValue: .5,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "modRate",
				defaultValue: .5,
				minValue: .05,
				maxValue: 5,
				automationRate: "k-rate"
			},
			{
				name: "modDepth",
				defaultValue: .2,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "regenD",
				defaultValue: .35,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "regenT",
				defaultValue: .35,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "regenL",
				defaultValue: .35,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			},
			...Array.from({ length: MOD_SLOT_COUNT }, (_, i) => ({
				name: `mod${i}`,
				defaultValue: 0,
				minValue: -1,
				maxValue: 1,
				automationRate: "k-rate"
			}))
		];
	}
	bufLen = Math.ceil(500 / 1e3 * sampleRate);
	bufs = Array.from({ length: 16 }, () => new Float32Array(this.bufLen));
	wp = 0;
	lp = /* @__PURE__ */ new Float32Array(16);
	lp2 = /* @__PURE__ */ new Float32Array(16);
	phase = /* @__PURE__ */ new Float32Array(16);
	rateFactor = /* @__PURE__ */ new Float32Array(16);
	v = /* @__PURE__ */ new Float32Array(16);
	y = /* @__PURE__ */ new Float32Array(16);
	mscratch = /* @__PURE__ */ new Float32Array(16);
	delaySamp = /* @__PURE__ */ new Float32Array(16);
	gLow = /* @__PURE__ */ new Float32Array(16);
	gMid = /* @__PURE__ */ new Float32Array(16);
	gHigh = /* @__PURE__ */ new Float32Array(16);
	dcx1 = /* @__PURE__ */ new Float32Array(16);
	dcy1 = /* @__PURE__ */ new Float32Array(16);
	dcR = dcBlockerR(sampleRate);
	coefBass = onePoleCoef(300, sampleRate);
	tapLen = Math.max(2, Math.ceil(12 / 1e3 * sampleRate));
	tapBuf = Array.from({ length: 16 }, () => new Float32Array(this.tapLen));
	tapIdx = /* @__PURE__ */ new Int32Array(16);
	tapSize = /* @__PURE__ */ new Int32Array(16);
	tapCoef = .5;
	panicPending = false;
	modSlots = [];
	/** Each slot's last applied offset (NaN = apply on the next block: a new slot map or a rebuilt rack). */
	modLast = new Float64Array(MOD_SLOT_COUNT).fill(NaN);
	dead = false;
	n = 8;
	lvec = /* @__PURE__ */ new Float32Array(16);
	rvec = /* @__PURE__ */ new Float32Array(16);
	outComp = outputCompGain(8);
	baseMs = baseDelaysMs(8);
	randMatrix = randomOrthogonalMatrix(8);
	diffMaxLen = Math.max(1, Math.ceil(Math.max(...DIFFUSION_MS) / 1e3 * sampleRate));
	diffL = Array.from({ length: DIFFUSION_MS.length }, () => ({
		buf: new Float32Array(this.diffMaxLen),
		idx: 0,
		size: 1,
		coef: 0,
		mix: 0
	}));
	diffR = Array.from({ length: DIFFUSION_MS.length }, () => ({
		buf: new Float32Array(this.diffMaxLen),
		idx: 0,
		size: 1,
		coef: 0,
		mix: 0
	}));
	nDiffStages = 0;
	matrix = 2;
	interp = 0;
	diffOff = false;
	dampOff = false;
	modOff = false;
	linesDirty = true;
	safe = true;
	diffusion = .55;
	diffusionDirty = true;
	dampXoverHz = 1400;
	modSpread = .7;
	coreD = new CoreRack(sampleRate);
	coreT = new CoreRack(sampleRate);
	coreL = new CoreRack(sampleRate);
	seriesL = new CoreRack(sampleRate);
	seriesR = new CoreRack(sampleRate);
	loopDOn = false;
	loopTOn = false;
	loopLOn = false;
	loopDFreeze = false;
	loopTFreeze = false;
	loopLFreeze = false;
	loopDSig = "";
	loopTSig = "";
	loopLSig = "";
	seriesSig = "";
	fbD = 0;
	fbL = 0;
	dcxD = 0;
	dcyD = 0;
	dcxL = 0;
	dcyL = 0;
	meterBlocks = 0;
	meterEvery = Math.max(1, Math.round(sampleRate / RENDER / 60));
	constructor(options) {
		super();
		this.initLines(8);
		if (options?.processorOptions && typeof options.processorOptions === "object") this.onMessage(options.processorOptions);
		this.port.onmessage = (e) => this.onMessage(e.data);
	}
	static applyLoopMsg(m, rack, lastSig, setOn, setFreeze) {
		if (!m) return lastSig;
		if (typeof m.on === "number") setOn(m.on >= .5);
		if (typeof m.freeze === "number") setFreeze(m.freeze >= .5);
		if (Array.isArray(m.modules)) {
			const sig = CoreRack.sig(m.modules);
			if (sig !== lastSig) {
				rack.rebuild(m.modules);
				return sig;
			}
			rack.setParams(m.modules);
		}
		return lastSig;
	}
	onMessage(m) {
		if (typeof m.matrix === "number") this.matrix = Math.max(0, Math.min(3, m.matrix | 0));
		if (typeof m.lines === "number") {
			const nl = clampLines(m.lines);
			if (nl !== this.n) {
				this.n = nl;
				this.linesDirty = true;
			}
		}
		if (typeof m.interp === "number") this.interp = Math.max(0, Math.min(1, m.interp | 0));
		if (typeof m.bypDiffusion === "number") this.diffOff = m.bypDiffusion >= .5;
		if (typeof m.bypDamping === "number") this.dampOff = m.bypDamping >= .5;
		if (typeof m.bypMod === "number") this.modOff = m.bypMod >= .5;
		if (typeof m.diffusion === "number") {
			const d = Math.max(0, Math.min(1, m.diffusion));
			if (d !== this.diffusion) {
				this.diffusion = d;
				this.diffusionDirty = true;
			}
		}
		if (typeof m.dampXover === "number") this.dampXoverHz = Math.max(200, Math.min(12e3, m.dampXover));
		if (typeof m.density === "number") this.tapCoef = Math.max(0, Math.min(1, m.density));
		if (typeof m.modSpread === "number") this.modSpread = Math.max(0, Math.min(1, m.modSpread));
		if (typeof m.safeMode === "number") this.safe = m.safeMode >= .5;
		this.loopDSig = AlgoverbProcessor.applyLoopMsg(m.loopD, this.coreD, this.loopDSig, (v) => this.loopDOn = v, (v) => this.loopDFreeze = v);
		this.loopTSig = AlgoverbProcessor.applyLoopMsg(m.loopT, this.coreT, this.loopTSig, (v) => this.loopTOn = v, (v) => this.loopTFreeze = v);
		this.loopLSig = AlgoverbProcessor.applyLoopMsg(m.loopL, this.coreL, this.loopLSig, (v) => this.loopLOn = v, (v) => this.loopLFreeze = v);
		if (Array.isArray(m.modSlots)) {
			for (let i = 0; i < this.modSlots.length; i++) if (this.modSlots[i]) this.applyMod(this.modSlots[i], 0);
			this.modSlots = m.modSlots.slice(0, MOD_SLOT_COUNT);
		}
		if (Array.isArray(m.series)) {
			const sig = CoreRack.sig(m.series);
			if (sig !== this.seriesSig) {
				this.seriesL.rebuild(m.series);
				this.seriesR.rebuild(m.series);
				this.seriesSig = sig;
			} else {
				this.seriesL.setParams(m.series);
				this.seriesR.setParams(m.series);
			}
		}
		if (m.panic) this.panicPending = true;
		if (m.stop) this.dead = true;
		if (m.loopD || m.loopT || m.loopL || m.series || m.modSlots) this.modLast.fill(NaN);
	}
	rackOf(rack) {
		return rack === "S" ? [this.seriesL, this.seriesR] : rack === "D" ? [this.coreD] : rack === "T" ? [this.coreT] : [this.coreL];
	}
	applyMod(slot, offset) {
		for (const r of this.rackOf(slot.rack)) r.setModOffset(slot.index, slot.field, offset);
	}
	/** Clear every buffer + filter state — the panic / ring-out reset, and the NaN auto-recovery. */
	clearState() {
		for (let i = 0; i < 16; i++) {
			this.bufs[i].fill(0);
			this.tapBuf[i].fill(0);
			this.tapIdx[i] = 0;
			this.lp[i] = 0;
			this.lp2[i] = 0;
			this.dcx1[i] = 0;
			this.dcy1[i] = 0;
		}
		for (const st of this.diffL) st.buf.fill(0);
		for (const st of this.diffR) st.buf.fill(0);
		this.wp = 0;
		this.fbD = 0;
		this.fbL = 0;
		this.dcxD = 0;
		this.dcyD = 0;
		this.dcxL = 0;
		this.dcyL = 0;
		this.coreD.reset();
		this.coreT.reset();
		this.coreL.reset();
		this.seriesL.reset();
		this.seriesR.reset();
	}
	/** Recompute all n-dependent structure. Cheap (small arrays); called on a line-count change. */
	initLines(n) {
		this.n = n;
		this.lvec.fill(0);
		this.rvec.fill(0);
		const { l, r } = stereoOutputVectors(n);
		this.lvec.set(l);
		this.rvec.set(r);
		this.outComp = outputCompGain(n);
		this.baseMs = baseDelaysMs(n);
		this.randMatrix = randomOrthogonalMatrix(n);
		const apMs = tankAllpassMs(n);
		for (let i = 0; i < n; i++) {
			this.phase[i] = i / n;
			this.rateFactor[i] = i / (n - 1 || 1) - .5;
			this.tapSize[i] = Math.max(2, Math.min(this.tapLen, Math.round(apMs[i] * .001 * sampleRate)));
		}
		for (let i = 0; i < 16; i++) {
			this.lp[i] = 0;
			this.lp2[i] = 0;
			this.dcx1[i] = 0;
			this.dcy1[i] = 0;
			if (i >= n) {
				this.bufs[i].fill(0);
				this.tapBuf[i].fill(0);
				this.tapIdx[i] = 0;
			}
		}
	}
	/** Retune one preallocated diffusion stage in place. State is cleared only when the delay
	*  length actually changes or the stage was previously inactive (stale audio must not replay);
	*  a coef-only retune — every Amount scrub within a stage-count band, since each stage's
	*  delaySamp is fixed by the DIFFUSION_MS table — carries the ring state. Zero allocation. */
	static retuneStage(ap, size, coef, mix, wasInactive) {
		if (size !== ap.size || wasInactive) {
			ap.buf.fill(0);
			ap.idx = 0;
			ap.size = size;
		}
		ap.coef = coef;
		ap.mix = mix;
	}
	/** Retune the input-diffusion allpass chains (mode / Amount change). Safe to call mid-stream
	*  from process() — the stage buffers are preallocated at max size, nothing is allocated. */
	rebuildDiffusers(diffusion) {
		const stages = diffusionStages(diffusion, sampleRate);
		const count = Math.min(stages.length, this.diffL.length);
		for (let k = 0; k < count; k++) {
			const size = Math.max(1, Math.min(this.diffMaxLen, stages[k].delaySamp));
			const wasInactive = k >= this.nDiffStages;
			AlgoverbProcessor.retuneStage(this.diffL[k], size, stages[k].coef, stages[k].mix, wasInactive);
			AlgoverbProcessor.retuneStage(this.diffR[k], size, stages[k].coef, stages[k].mix, wasInactive);
		}
		this.nDiffStages = count;
	}
	/** Process one Schroeder allpass stage (magnitude-1: smears phase, not level). */
	static ap(st, x) {
		const yv = st.buf[st.idx] - st.coef * x;
		st.buf[st.idx] = x + st.coef * yv;
		st.idx = st.idx + 1 >= st.size ? 0 : st.idx + 1;
		return x + st.mix * (yv - x);
	}
	process(inputs, outputs, params) {
		if (this.dead) return false;
		const inp = inputs[0];
		const out = outputs[0];
		const frames = out[0]?.length ?? 0;
		if (!frames) return true;
		const L = inp?.[0];
		const R = inp?.[1] ?? inp?.[0];
		const outL = out[0];
		const outR = out[1] ?? out[0];
		const diffOut = outputs[1];
		const diffOutL = diffOut?.[0];
		const diffOutR = diffOut?.[1] ?? diffOut?.[0];
		for (let i = 0; i < this.modSlots.length; i++) {
			const slot = this.modSlots[i];
			const v = params[`mod${i}`]?.[0] ?? 0;
			if (!slot || v === this.modLast[i]) continue;
			this.modLast[i] = v;
			this.applyMod(slot, v);
		}
		const decay = params.decay[0];
		const size = params.size[0];
		const damping = params.damping[0];
		const bass = params.bass[0];
		const modRate = params.modRate[0];
		const modDepth = params.modDepth[0];
		if (this.panicPending) {
			this.clearState();
			this.panicPending = false;
		}
		if (this.linesDirty) {
			this.initLines(this.n);
			this.linesDirty = false;
			this.diffusionDirty = true;
		}
		if (this.diffusionDirty) {
			this.rebuildDiffusers(this.diffusion);
			this.diffusionDirty = false;
		}
		const n = this.n;
		const frozen = this.loopTFreeze;
		const modSamp = this.modOff ? 0 : modDepth * .001 * sampleRate;
		const sizeScale = .4 + .85 * size;
		const bMul = bassMultiplier(bass);
		const tMul = this.dampOff ? 1 : trebleMultiplier(Math.max(0, Math.min(1, damping)));
		const rtMid = Math.max(.1, decay);
		const dMin = 3 + modSamp;
		const dMax = this.bufLen - 3 - modSamp;
		const tankAp = !this.diffOff && this.tapCoef > 0;
		let gMax = 0;
		for (let i = 0; i < n; i++) {
			let d = this.baseMs[i] * .001 * sampleRate * sizeScale;
			if (d > dMax) d = dMax;
			if (d < dMin) d = dMin;
			this.delaySamp[i] = d;
			const dTot = d + (tankAp ? this.tapSize[i] : 0);
			if (frozen) {
				const gf = freezeGain(dTot, sampleRate);
				this.gLow[i] = gf;
				this.gMid[i] = gf;
				this.gHigh[i] = gf;
			} else {
				this.gLow[i] = decayGain(dTot, rtMid * bMul, sampleRate);
				this.gMid[i] = decayGain(dTot, rtMid, sampleRate);
				this.gHigh[i] = decayGain(dTot, rtMid * tMul, sampleRate);
			}
			const gi = Math.max(this.gLow[i], this.gMid[i], this.gHigh[i]);
			if (gi > gMax) gMax = gi;
		}
		const matrixType = this.matrix === 1 && !isPow2(n) ? 2 : this.matrix;
		let rawD = this.loopDOn ? this.loopDFreeze ? .999 : clampRegen(params.regenD[0], this.safe) : 0;
		let rawT = this.loopTOn ? this.loopTFreeze ? .999 : clampRegen(params.regenT[0], this.safe) : 0;
		let rawL = this.loopLOn ? this.loopLFreeze ? .999 : clampRegen(params.regenL[0], this.safe) : 0;
		if (this.safe) {
			if (this.loopDOn && !this.loopDFreeze) rawD = Math.min(rawD, safeRegenLimit(gMax, this.coreD.gainBound(), false));
			if (this.loopTOn && !this.loopTFreeze) rawT = Math.min(rawT, safeRegenLimit(gMax, this.coreT.gainBound(), matrixType === 0));
			if (this.loopLOn && !this.loopLFreeze) rawL = Math.min(rawL, safeRegenLimit(gMax, this.coreL.gainBound(), false));
		}
		const loopScale = combinedLoopScale([
			rawD,
			rawT,
			rawL
		], this.safe);
		const gD = rawD * loopScale, gT = rawT * loopScale, gL = rawL * loopScale;
		const tSend = this.loopTOn && this.coreT.hasActive();
		const coefX = onePoleCoef(this.dampXoverHz, sampleRate);
		const coefB = this.coefBass;
		const baseInc = modRate / sampleRate;
		const spread = this.modSpread;
		const diffL = this.diffL, diffR = this.diffR, nDiff = this.diffOff ? 0 : this.nDiffStages;
		const v = this.v, yb = this.y, lvec = this.lvec, rvec = this.rvec;
		const useHermite = this.interp === 1 || modSamp > 2 || frozen;
		const bufLen = this.bufLen;
		const half = n >> 1;
		const apCoef = this.tapCoef;
		const dcR = this.dcR;
		const injScale = frozen ? .4 * FREEZE_INJECT_SCALE : .4;
		for (let s = 0; s < frames; s++) {
			let inL = L ? L[s] : 0;
			let inR = R ? R[s] : 0;
			if (!(inL - inL === 0)) inL = 0;
			if (!(inR - inR === 0)) inR = 0;
			let dL = inL + this.fbD + this.fbL;
			let dR = inR + this.fbD + this.fbL;
			for (let k = 0; k < nDiff; k++) {
				dL = AlgoverbProcessor.ap(diffL[k], dL);
				dR = AlgoverbProcessor.ap(diffR[k], dR);
			}
			if (this.loopDOn) {
				const raw = this.coreD.process(.5 * (dL + dR));
				const dcy = raw - this.dcxD + dcR * this.dcyD;
				this.dcxD = raw;
				this.dcyD = dcy;
				this.fbD = flushDenormal(softClip(dcy) * gD);
			} else this.fbD = 0;
			const sL = this.seriesL.process(dL);
			const sR = this.seriesR.process(dR);
			if (diffOutL) diffOutL[s] = sL;
			if (diffOutR) diffOutR[s] = sR;
			for (let i = 0; i < n; i++) {
				const mod = modSamp === 0 ? 0 : modSamp * fastSin01(this.phase[i]);
				let rp = this.wp - (this.delaySamp[i] + mod);
				while (rp < 0) rp += bufLen;
				const i0 = rp | 0;
				const frac = rp - i0;
				const b = this.bufs[i];
				const ip1 = i0 + 1 >= bufLen ? 0 : i0 + 1;
				let smp;
				if (useHermite) {
					const im1 = i0 - 1 < 0 ? bufLen - 1 : i0 - 1;
					const ip2 = i0 + 2 >= bufLen ? i0 + 2 - bufLen : i0 + 2;
					smp = hermite(b[im1], b[i0], b[ip1], b[ip2], frac);
				} else smp = b[i0] + (b[ip1] - b[i0]) * frac;
				this.lp2[i] += coefB * (smp - this.lp2[i]);
				const low = this.lp2[i];
				this.lp[i] += coefX * (smp - this.lp[i]);
				const mid = this.lp[i] - low;
				const high = smp - this.lp[i];
				let yv = low * this.gLow[i] + mid * this.gMid[i] + high * this.gHigh[i];
				if (tankAp) {
					const tb = this.tapBuf[i];
					const ti = this.tapIdx[i];
					const apy = tb[ti] - apCoef * yv;
					tb[ti] = yv + apCoef * apy;
					this.tapIdx[i] = ti + 1 >= this.tapSize[i] ? 0 : ti + 1;
					yv = apy;
				}
				yb[i] = yv;
				let ph = this.phase[i] + baseInc * (1 + spread * this.rateFactor[i]);
				if (ph >= 1) ph -= 1;
				this.phase[i] = ph;
			}
			let oL = 0, oR = 0;
			let tapSum = 0;
			for (let i = 0; i < n; i++) {
				const yv = yb[i];
				oL += lvec[i] * yv;
				oR += rvec[i] * yv;
				tapSum += yv;
			}
			outL[s] = oL * this.outComp;
			outR[s] = oR * this.outComp;
			const tapMono = tapSum / n;
			const tapOut = this.loopTOn ? this.coreT.process(tapMono) : 0;
			const reinjT = tSend ? gT * tapOut : 0;
			if (this.loopLOn) {
				const raw = this.coreL.process(tapMono);
				const dcy = raw - this.dcxL + dcR * this.dcyL;
				this.dcxL = raw;
				this.dcyL = dcy;
				this.fbL = flushDenormal(softClip(dcy) * gL);
			} else this.fbL = 0;
			for (let i = 0; i < n; i++) v[i] = yb[i];
			if (matrixType === 1) hadamardMix(v, n);
			else if (matrixType === 2) householderMix(v, n);
			else if (matrixType === 3) matrixVecInPlace(v, this.randMatrix, this.mscratch, n);
			for (let i = 0; i < n; i++) {
				const fb = v[i];
				const dcy = fb - this.dcx1[i] + dcR * this.dcy1[i];
				this.dcx1[i] = fb;
				this.dcy1[i] = dcy;
				const inj = (i < half ? sL : sR) * injScale;
				this.bufs[i][this.wp] = flushDenormal(inj + softClip(dcy + reinjT));
			}
			this.wp = this.wp + 1 >= bufLen ? 0 : this.wp + 1;
		}
		for (let i = 0; i < n; i++) {
			this.lp[i] = flushDenormal(this.lp[i]);
			this.lp2[i] = flushDenormal(this.lp2[i]);
			this.dcx1[i] = flushDenormal(this.dcx1[i]);
			this.dcy1[i] = flushDenormal(this.dcy1[i]);
		}
		this.dcyD = flushDenormal(this.dcyD);
		this.dcyL = flushDenormal(this.dcyL);
		if (!(outL[0] === outL[0]) || !(outL[frames - 1] === outL[frames - 1]) || !(this.dcy1[0] === this.dcy1[0]) || !(this.fbD === this.fbD) || !(this.fbL === this.fbL)) {
			this.clearState();
			for (let i = 0; i < frames; i++) {
				outL[i] = 0;
				outR[i] = 0;
				if (diffOutL) diffOutL[i] = 0;
				if (diffOutR) diffOutR[i] = 0;
			}
		}
		if (++this.meterBlocks >= this.meterEvery) {
			this.port.postMessage({
				coreMeters: {
					D: this.coreD.readPeaks(),
					T: this.coreT.readPeaks(),
					L: this.coreL.readPeaks(),
					seriesL: this.seriesL.readPeaks(),
					seriesR: this.seriesR.readPeaks()
				},
				filterSpectra: {
					D: this.coreD.readFilterSpectra(),
					T: this.coreT.readFilterSpectra(),
					L: this.coreL.readFilterSpectra(),
					seriesL: this.seriesL.readFilterSpectra(),
					seriesR: this.seriesR.readFilterSpectra()
				}
			});
			this.meterBlocks = 0;
		}
		return true;
	}
};
registerProcessor("algoverb-processor", AlgoverbProcessor);
//#endregion
