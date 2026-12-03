//#region src/lib/synthLab.ts
/** Every parameter the worklet reads, with the value it holds until the widget sends otherwise. */
var SYNTH_LAB_DEFAULTS = {
	shape: 0,
	pw: .5,
	derived: 0,
	position: 0,
	a1: 1,
	a2: .5,
	a3: .33,
	a4: .25,
	a5: .2,
	a6: .17,
	spacing: 1,
	rate: 4,
	amount: 1,
	polarity: 1,
	depth: 50,
	ratio: 2,
	index: 3,
	syncRatio: 2,
	pdAmount: 1,
	pdShape: 0,
	burst: 3,
	decay: 1.5,
	damping: .25,
	grainSize: 80,
	grainRate: 40,
	grainStart: 0,
	grainSpeed: 1,
	randSpeed: 0,
	randSize: 0,
	randStart: 0,
	cutoff: .55,
	resonance: .2,
	envAmount: .4,
	envAttack: 10,
	envDecay: 250,
	envSustain: .6,
	envRelease: 300,
	modSource: 0,
	lfoShape: 0,
	lfoRate: 5,
	modDest: 0,
	modDepth: .5,
	modAttack: 1,
	modDecay: 200,
	gateRelease: 30,
	filterSource: 0,
	filterType: 0,
	slope: 0,
	curve: 0,
	drive: 1,
	voices: 3,
	detune: 12,
	spread: .5,
	structure: 0,
	modalDecay: 2,
	brightness: .5,
	strike: 2,
	algorithm: 0,
	ratio2: 1,
	ratio3: 2,
	index2: 2,
	index3: 1,
	feedback: 0,
	glideTime: 100,
	legato: 0,
	sampleRoot: 60,
	sampleStart: 0,
	sampleEnd: 1,
	loopMode: 0,
	loopStart: .25,
	loopEnd: .75,
	reverse: 0,
	tune: 0,
	velocity: 100,
	roundRobin: 1,
	bend: 0,
	bendRange: 2,
	modWheel: 0,
	pressure: 0,
	sustain: 0,
	velCurve: 0,
	velToAmp: 1,
	velToCutoff: .5
};
/** Velocity 1…127 → 0…1 gain through one of the widget's curves. Shared so the article can draw
*  the curve the worklet applies. */
function velocityGain(velocity, curve) {
	const v = Math.max(0, Math.min(1, velocity / 127));
	if (curve === 1) return Math.sqrt(v);
	if (curve === 2) return v * v;
	if (curve === 3) return 1;
	return v;
}
/** Waveshaping transfer functions — shared so the widget can draw the same curve the worklet
*  applies. `u` is the (already driven) input, `drive` the factor it was multiplied by. */
function shapeCurve(curve, u, drive) {
	if (curve === 0) return Math.tanh(u) / Math.tanh(Math.max(1, drive));
	if (curve === 1) return Math.max(-1, Math.min(1, u));
	if (curve === 2) {
		const t = (u + 1) / 4;
		return 4 * Math.abs(t - Math.floor(t) - .5) - 1;
	}
	const c = Math.max(-1, Math.min(1, u / 4));
	return 4 * c * c * c - 3 * c;
}
//#endregion
//#region src/worklets/synth-lab.worklet.ts
var TWO_PI = Math.PI * 2;
var ATTACK_S = .004;
var RELEASE_S = .03;
/** One-pole smoothing for continuous params — ~8 ms time constant at 48 kHz, enough to kill
*  zipper noise on a dragged slider without making the change feel laggy. */
var SMOOTH = .0025;
var TABLE_SIZE = 2048;
var KS_MAX_DELAY = 8192;
var KS_VOICES = 4;
var GRAIN_VOICES = 24;
/** polyBLEP residual for a discontinuity at phase 0 (Välimäki/Huovilainen). `t` is the phase in
*  0..1, `dt` the per-sample increment. Subtracting it from a naive saw/pulse edge removes most of
*  the aliasing for a couple of multiplies — cheap enough for a teaching demo. */
function polyBlep(t, dt) {
	if (t < dt) {
		const x = t / dt;
		return x + x - x * x - 1;
	}
	if (t > 1 - dt) {
		const x = (t - 1) / dt;
		return x * x + x + x + 1;
	}
	return 0;
}
/** Additive single-cycle frame. `amp(k)` gives partial k's amplitude; the result is normalised to
*  ±1 so every frame in the wavetable sits at the same level. */
function makeFrame(amp, harmonics = 48) {
	const t = new Float32Array(TABLE_SIZE);
	let peak = 0;
	for (let i = 0; i < TABLE_SIZE; i++) {
		const ph = i / TABLE_SIZE * TWO_PI;
		let s = 0;
		for (let k = 1; k <= harmonics; k++) s += amp(k) * Math.sin(k * ph);
		t[i] = s;
		if (Math.abs(s) > peak) peak = Math.abs(s);
	}
	if (peak > 0) for (let i = 0; i < TABLE_SIZE; i++) t[i] /= peak;
	return t;
}
function readTable(t, phase) {
	const x = phase * TABLE_SIZE;
	const i = x | 0;
	const f = x - i;
	const a = t[i % TABLE_SIZE];
	return a + (t[(i + 1) % TABLE_SIZE] - a) * f;
}
var SAMPLE_VOICES = 8;
var MIDI_VOICES = 8;
/** Mod wheel fully up = this much vibrato, at MIDI_VIBRATO_HZ. */
var MIDI_VIBRATO_SEMIS = .5;
var MIDI_VIBRATO_HZ = 5.5;
/** Cytomic/TPT state-variable filter: one `tick` returns [low, band, high] for the sample. `k` is
*  2 − 2·resonance (0 = lossless, it rings forever at the cutoff). Stable under audio-rate cutoff
*  modulation, which the modulation and subtractive modes both do. */
var Svf = class {
	ic1 = 0;
	ic2 = 0;
	reset() {
		this.ic1 = 0;
		this.ic2 = 0;
	}
	tick(x, g, k) {
		const a1 = 1 / (1 + g * (g + k));
		const a2 = g * a1;
		const a3 = g * a2;
		const v3 = x - this.ic2;
		const v1 = a1 * this.ic1 + a2 * v3;
		const v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
		this.ic1 = 2 * v1 - this.ic1;
		this.ic2 = 2 * v2 - this.ic2;
		return [
			v2,
			v1,
			x - k * v1 - v2
		];
	}
};
/** Cutoff slider (0…1) → Hz: ten octaves above 20 Hz, so the slider feels like a real synth's. */
function cutoffHz(v, sr) {
	return Math.min(.45 * sr, 20 * Math.pow(2, 10 * Math.min(1, Math.max(0, v))));
}
/** One period of the four basic shapes from a phase in 0…1 (polyBLEP on the two with edges). */
function basicShape(shape, ph, dt, pw) {
	if (shape === 0) return Math.sin(TWO_PI * ph);
	if (shape === 1) return 1 - 4 * Math.abs(ph - .5);
	if (shape === 2) return 2 * ph - 1 - polyBlep(ph, dt);
	const w = Math.min(.95, Math.max(.05, pw));
	return (ph < w ? 1 : -1) + polyBlep(ph, dt) - polyBlep((ph + 1 - w) % 1, dt);
}
/** LFO shapes share the numbering of the audio shapes, plus sample-and-hold at 4. */
function lfoShape(shape, ph, held) {
	if (shape === 0) return Math.sin(TWO_PI * ph);
	if (shape === 1) return 1 - 4 * Math.abs(ph - .5);
	if (shape === 2) return 2 * ph - 1;
	if (shape === 3) return ph < .5 ? 1 : -1;
	return held;
}
/** Modal structures as partial ratios of the struck note. */
var MODAL_RATIOS = [
	[
		1,
		2,
		3,
		4,
		5,
		6,
		7,
		8
	],
	[
		1,
		2.756,
		5.404,
		8.933,
		13.34,
		18.64
	],
	[
		.5,
		1,
		1.2,
		1.5,
		2,
		2.5,
		2.667,
		3,
		4
	],
	[
		1,
		1.594,
		2.136,
		2.296,
		2.653,
		2.918,
		3.156,
		3.501
	]
];
var SynthLabProcessor = class extends AudioWorkletProcessor {
	mode = "oscillators";
	dead = false;
	target = { ...SYNTH_LAB_DEFAULTS };
	p = { ...this.target };
	freqTarget = 220;
	freq = 220;
	gate = 0;
	env = 0;
	phase = 0;
	modPhase = 0;
	sahValue = 0;
	adsrStage = "off";
	adsr = 0;
	svf = new Svf();
	svf2 = new Svf();
	lfoPhase = 0;
	lfoHeld = 0;
	adStage = "off";
	ad = 0;
	pink = [
		0,
		0,
		0
	];
	uniPhase = Array.from({ length: 8 }, () => Math.random());
	modalVoices = Array.from({ length: 4 }, () => ({
		y1: /* @__PURE__ */ new Float64Array(9),
		y2: /* @__PURE__ */ new Float64Array(9),
		burstLeft: 0,
		on: false,
		level: 0,
		f: 220
	}));
	modalNext = 0;
	op2Phase = 0;
	op3Phase = 0;
	op3Prev = 0;
	legatoPress = false;
	slots = [
		null,
		null,
		null,
		null
	];
	zones = [];
	sampleVoices = Array.from({ length: SAMPLE_VOICES }, () => ({
		slot: 0,
		midi: 0,
		pos: 0,
		rate: 1,
		stage: "off",
		env: 0,
		age: 0,
		gain: 1
	}));
	rrCounter = 0;
	midiVoices = Array.from({ length: MIDI_VOICES }, () => ({
		midi: -1,
		velocity: 0,
		phase: 0,
		stage: "off",
		env: 0,
		age: 0,
		sustained: false,
		svf: new Svf()
	}));
	midiLfo = 0;
	midiPresses = 0;
	queue = [];
	frames = [
		makeFrame((k) => k === 1 ? 1 : 0, 1),
		makeFrame((k) => k % 2 === 1 ? ((k - 1) % 4 === 0 ? 1 : -1) / (k * k) : 0),
		makeFrame((k) => 1 / k),
		makeFrame((k) => k % 2 === 1 ? 1 / k : 0),
		makeFrame((k) => 1 / k * (k % 3 === 0 ? .2 : 1) * (k > 12 ? .3 : 1))
	];
	ks = Array.from({ length: KS_VOICES }, () => ({
		buf: new Float32Array(KS_MAX_DELAY),
		write: 0,
		len: 100,
		prev: 0,
		burstLeft: 0,
		g: .99,
		on: false,
		level: 0
	}));
	ksNext = 0;
	source = null;
	grains = Array.from({ length: GRAIN_VOICES }, () => ({
		pos: 0,
		inc: 1,
		len: 1,
		age: 0,
		active: false
	}));
	nextGrainIn = 0;
	constructor() {
		super();
		this.port.onmessage = (e) => this.onMessage(e.data);
	}
	onMessage(m) {
		switch (m.type) {
			case "mode":
				this.mode = m.mode;
				this.phase = 0;
				this.modPhase = 0;
				this.svf.reset();
				this.svf2.reset();
				break;
			case "set":
				if (Number.isFinite(m.value)) this.target[m.key] = m.value;
				if (m.key === "sustain" && m.value < 64) {
					for (const v of this.midiVoices) if (v.sustained) {
						v.sustained = false;
						if (v.stage !== "off") v.stage = "release";
					}
				}
				break;
			case "noteOn":
				if (Number.isFinite(m.freq) && m.freq > 0) this.freqTarget = m.freq;
				if (this.mode === "midi") this.midiNoteOn(m.midi ?? 60, m.velocity ?? 100);
				else if (this.mode === "karplus") this.pluck(m.freq);
				else if (this.mode === "modal") this.strike(m.freq);
				else if (this.mode === "sampler" || this.mode === "multisampler") this.sampleNoteOn(m.midi ?? 60, m.velocity ?? this.target.velocity);
				else if (this.mode === "granular") {
					this.gate = 1;
					this.nextGrainIn = 0;
				} else if (this.mode === "glide") {
					this.legatoPress = this.gate === 1;
					if (this.target.legato >= .5 && !this.legatoPress) this.freq = this.freqTarget;
					this.gate = 1;
				} else {
					if (this.gate === 0) this.freq = this.freqTarget;
					this.gate = 1;
					this.adsrStage = "attack";
					this.adStage = "attack";
				}
				break;
			case "noteOff":
				if (this.mode === "midi") {
					for (const v of this.midiVoices) {
						if (v.stage === "off" || v.stage === "release" || m.midi != null && v.midi !== m.midi) continue;
						if (m.midi != null && this.target.sustain >= 64) v.sustained = true;
						else v.stage = "release";
					}
					break;
				}
				if (this.mode === "sampler" || this.mode === "multisampler") {
					for (const v of this.sampleVoices) if (v.stage !== "off" && v.stage !== "release" && (m.midi == null || v.midi === m.midi)) v.stage = "release";
					break;
				}
				this.gate = 0;
				if (this.adsrStage !== "off") this.adsrStage = "release";
				break;
			case "buffer": {
				const data = m.data instanceof Float32Array ? m.data : null;
				const slot = Math.max(0, Math.min(this.slots.length - 1, Math.round(m.slot ?? 0)));
				this.slots[slot] = data;
				if (slot === 0) this.source = data;
				for (const v of this.sampleVoices) if (v.slot === slot) v.stage = "off";
				break;
			}
			case "zones":
				this.zones = Array.isArray(m.zones) ? m.zones.slice(0, 8) : [];
				break;
			case "schedule":
				if (Array.isArray(m.events)) {
					for (const e of m.events) if (Number.isFinite(e.frame) && e.msg) this.queue.push(e);
					this.queue.sort((a, b) => a.frame - b.frame);
				}
				break;
			case "cancel":
				this.queue.length = 0;
				break;
			case "ping":
				this.port.postMessage({
					type: "pong",
					id: m.id
				});
				break;
			case "stop": this.dead = true;
		}
	}
	pluck(freq) {
		const v = this.ks[this.ksNext];
		this.ksNext = (this.ksNext + 1) % KS_VOICES;
		v.len = Math.max(2, Math.min(8190, sampleRate / freq));
		v.buf.fill(0);
		v.write = 0;
		v.prev = 0;
		v.burstLeft = Math.max(1, Math.round(this.target.burst / 1e3 * sampleRate));
		v.g = Math.pow(10, -3 / (Math.max(.01, this.target.decay) * freq));
		v.level = 1;
		v.on = true;
	}
	strike(freq) {
		const v = this.modalVoices[this.modalNext];
		this.modalNext = (this.modalNext + 1) % this.modalVoices.length;
		v.y1.fill(0);
		v.y2.fill(0);
		v.f = freq;
		v.burstLeft = Math.max(1, Math.round(this.target.strike / 1e3 * sampleRate));
		v.level = 1;
		v.on = true;
	}
	midiNoteOn(midi, velocity) {
		if (velocity <= 0) {
			this.onMessage({
				type: "noteOff",
				midi
			});
			return;
		}
		let v = this.midiVoices.find((x) => x.stage !== "off" && x.midi === midi) ?? this.midiVoices.find((x) => x.stage === "off");
		if (!v) {
			v = this.midiVoices[0];
			for (const x of this.midiVoices) if (x.age > v.age) v = x;
		}
		v.midi = midi;
		v.velocity = velocity;
		v.stage = "attack";
		v.sustained = false;
		v.age = -++this.midiPresses;
		if (v.env === 0) {
			v.phase = 0;
			v.svf.reset();
		}
	}
	/** Mix the `midi` voices for one frame; returns [sum, loudest envelope]. The arithmetic per voice is
	*  the subtractive voice's, plus what the controllers do to it: bend and vibrato move the pitch,
	*  velocity scales the amplifier and opens the filter, pressure opens the filter further. */
	renderMidiVoices(sr, p) {
		let sum = 0, envMax = 0;
		const shape = Math.round(p.shape);
		const attack = 1 / Math.max(1, p.envAttack / 1e3 * sr);
		const decayCoef = 1 - Math.exp(-4.6 / Math.max(1, p.envDecay / 1e3 * sr));
		const releaseCoef = 1 - Math.exp(-6.9 / Math.max(1, p.envRelease / 1e3 * sr));
		this.midiLfo = (this.midiLfo + MIDI_VIBRATO_HZ / sr) % 1;
		const vibrato = Math.sin(TWO_PI * this.midiLfo) * MIDI_VIBRATO_SEMIS * Math.max(0, Math.min(1, p.modWheel / 127));
		const bendSemis = Math.max(-1, Math.min(1, p.bend)) * p.bendRange;
		const pressure = Math.max(0, Math.min(1, p.pressure / 127));
		const k = 2 - 1.95 * Math.min(1, Math.max(0, p.resonance));
		for (const v of this.midiVoices) {
			if (v.stage === "off") continue;
			const semis = v.midi - 69 + bendSemis + vibrato;
			const dt = 440 * Math.pow(2, semis / 12) / sr;
			const osc = basicShape(shape, v.phase, dt, p.pw);
			v.phase = (v.phase + dt) % 1;
			if (v.stage === "attack") {
				const next = v.env + attack;
				if (next >= 1) {
					v.env = 1;
					v.stage = "decay";
				} else v.env = next;
			} else if (v.stage === "decay") v.env += (p.envSustain - v.env) * decayCoef;
			else {
				v.env += (0 - v.env) * releaseCoef;
				if (v.env < 1e-4) {
					v.env = 0;
					v.stage = "off";
					continue;
				}
			}
			const vel = velocityGain(v.velocity, Math.round(p.velCurve));
			const amp = 1 - p.velToAmp + p.velToAmp * vel;
			const octaves = 10 * Math.min(1, Math.max(0, p.cutoff)) + 6 * p.envAmount * v.env - 4 * p.velToCutoff * (1 - vel) + 2 * pressure;
			const fc = Math.min(.45 * sr, Math.max(20, 20 * Math.pow(2, octaves)));
			const g = Math.tan(Math.PI * fc / sr);
			const [low] = v.svf.tick(osc, g, k);
			sum += low * v.env * amp;
			if (v.env * amp > envMax) envMax = v.env * amp;
			v.age++;
		}
		return [sum * .45, envMax];
	}
	sampleNoteOn(midi, velocity) {
		let slot = 0;
		let root = this.target.sampleRoot;
		if (this.mode === "multisampler") {
			const matches = this.zones.filter((z) => midi >= z.lo && midi <= z.hi && velocity >= z.velLo && velocity <= z.velHi && this.slots[z.slot]);
			if (!matches.length) return;
			const zone = this.target.roundRobin >= .5 ? matches[this.rrCounter++ % matches.length] : matches[0];
			slot = zone.slot;
			root = zone.root;
		}
		const buf = this.slots[slot];
		if (!buf) return;
		let v = this.sampleVoices.find((x) => x.stage !== "off" && x.midi === midi && x.slot === slot) ?? this.sampleVoices.find((x) => x.stage === "off");
		if (!v) {
			v = this.sampleVoices[0];
			for (const x of this.sampleVoices) if (x.age > v.age) v = x;
		}
		const reverse = this.mode === "sampler" && this.target.reverse >= .5;
		const startFrac = this.mode === "sampler" ? this.target.sampleStart : 0;
		const endFrac = this.mode === "sampler" ? this.target.sampleEnd : 1;
		const semis = midi - root + (this.mode === "sampler" ? this.target.tune : 0);
		v.slot = slot;
		v.midi = midi;
		v.rate = Math.pow(2, semis / 12) * (reverse ? -1 : 1);
		v.pos = (reverse ? Math.max(startFrac, endFrac) : Math.min(startFrac, endFrac)) * (buf.length - 1);
		v.stage = "attack";
		v.env = 0;
		v.age = 0;
		v.gain = this.mode === "multisampler" ? Math.max(.05, velocity / 127) : 1;
	}
	/** Mix every sounding sampler voice for one frame; returns [sum, loudest envelope]. */
	renderSampleVoices(sr, p) {
		let sum = 0, envMax = 0;
		const attack = 1 / Math.max(1, p.envAttack / 1e3 * sr);
		const decayCoef = 1 - Math.exp(-4.6 / Math.max(1, p.envDecay / 1e3 * sr));
		const releaseCoef = 1 - Math.exp(-6.9 / Math.max(1, p.envRelease / 1e3 * sr));
		const sustain = Math.min(1, Math.max(0, p.envSustain));
		const single = this.mode === "sampler";
		const loop = single && p.loopMode >= .5;
		this.midiLfo = (this.midiLfo + MIDI_VIBRATO_HZ / sr) % 1;
		const vibrato = Math.sin(TWO_PI * this.midiLfo) * MIDI_VIBRATO_SEMIS * Math.max(0, Math.min(1, p.modWheel / 127));
		const bendSemis = Math.max(-1, Math.min(1, p.bend)) * p.bendRange;
		const speed = single ? Math.pow(2, (bendSemis + vibrato) / 12) : 1;
		for (const v of this.sampleVoices) {
			if (v.stage === "off") continue;
			const buf = this.slots[v.slot];
			if (!buf) {
				v.stage = "off";
				continue;
			}
			if (v.stage === "attack") {
				v.env += attack;
				if (v.env >= 1) {
					v.env = 1;
					v.stage = "decay";
				}
			} else if (v.stage === "decay") v.env += (sustain - v.env) * decayCoef;
			else {
				v.env += (0 - v.env) * releaseCoef;
				if (v.env < 1e-4) {
					v.stage = "off";
					continue;
				}
			}
			const i0 = Math.floor(v.pos);
			const fr = v.pos - i0;
			const a = buf[Math.max(0, Math.min(buf.length - 1, i0))];
			const b = buf[Math.max(0, Math.min(buf.length - 1, i0 + 1))];
			sum += (a + (b - a) * fr) * v.env * v.gain;
			if (v.env > envMax) envMax = v.env;
			v.pos += v.rate * speed;
			v.age++;
			const n = buf.length - 1;
			const start = (single ? Math.min(p.sampleStart, p.sampleEnd) : 0) * n;
			const end = (single ? Math.max(p.sampleStart, p.sampleEnd) : 1) * n;
			if (loop) {
				const ls = Math.max(start, Math.min(p.loopStart, p.loopEnd) * n);
				const le = Math.min(end, Math.max(p.loopStart, p.loopEnd) * n);
				if (le - ls > 8) {
					if (v.rate > 0 && v.pos >= le) v.pos = ls + (v.pos - le);
					else if (v.rate < 0 && v.pos <= ls) v.pos = le - (ls - v.pos);
					continue;
				}
			}
			if (v.rate > 0 && v.pos >= end || v.rate < 0 && v.pos <= start) v.stage = "off";
		}
		return [sum * .8, envMax];
	}
	process(_inputs, outputs) {
		if (this.dead) return false;
		const out = outputs[0];
		const audio = out?.[0];
		const vis = out?.[1];
		const right = out?.[2];
		if (!audio) return true;
		const n = audio.length;
		const sr = sampleRate;
		const p = this.p;
		const t = this.target;
		while (this.queue.length && this.queue[0].frame < currentFrame + n) this.onMessage(this.queue.shift().msg);
		const attack = 1 / (ATTACK_S * sr);
		const release = 1 / (RELEASE_S * sr);
		for (let i = 0; i < n; i++) {
			for (const k in t) p[k] += (t[k] - p[k]) * SMOOTH;
			if (this.mode === "glide") {
				const glideCoef = 1 - Math.exp(-5 / Math.max(1, t.glideTime / 1e3 * sr));
				const useGlide = t.legato < .5 || this.legatoPress;
				this.freq = useGlide ? this.freq * Math.pow(this.freqTarget / this.freq, glideCoef) : this.freqTarget;
			} else this.freq += (this.freqTarget - this.freq) * SMOOTH;
			const f = this.freq;
			const dt = f / sr;
			let y = 0;
			let v = 0;
			let yR = null;
			switch (this.mode) {
				case "oscillators": {
					const ph = this.phase;
					const shape = Math.round(p.shape);
					if (shape === 0) y = Math.sin(TWO_PI * ph);
					else if (shape === 1) y = 1 - 4 * Math.abs(ph - .5);
					else if (shape === 2) y = 2 * ph - 1 - polyBlep(ph, dt);
					else {
						const pw = Math.min(.95, Math.max(.05, p.pw));
						y = (ph < pw ? 1 : -1) + polyBlep(ph, dt) - polyBlep((ph + 1 - pw) % 1, dt);
					}
					v = ph * 2 - 1;
					this.phase = (ph + dt) % 1;
					break;
				}
				case "phasor": {
					const ph = this.phase;
					const ramp = ph * 2 - 1;
					const which = Math.round(p.derived);
					if (which === 0) y = ramp;
					else if (which === 1) y = Math.cos(TWO_PI * ph);
					else if (which === 2) y = Math.abs(ramp) * 2 - 1;
					else if (which === 3) y = ph >= 1 - Math.min(.95, Math.max(.05, p.pw)) ? 1 : -1;
					else y = this.sahValue;
					v = ramp;
					let next = ph + dt;
					if (next >= 1) {
						next -= 1;
						this.sahValue = Math.random() * 2 - 1;
					}
					this.phase = next;
					break;
				}
				case "wavetable": {
					const pos = Math.min(this.frames.length - 1, Math.max(0, p.position));
					const a = Math.floor(pos);
					const b = Math.min(this.frames.length - 1, a + 1);
					const mix = pos - a;
					const ya = readTable(this.frames[a], this.phase);
					y = ya + (readTable(this.frames[b], this.phase) - ya) * mix;
					v = this.phase * 2 - 1;
					this.phase = (this.phase + dt) % 1;
					break;
				}
				case "additive": {
					let s = 0, norm = 0;
					const base = this.phase;
					for (let k = 1; k <= 6; k++) {
						const a = p[`a${k}`];
						const mult = 1 + (k - 1) * p.spacing;
						s += a * Math.sin(TWO_PI * (base * mult % 1));
						norm += a;
					}
					y = norm > 0 ? s / Math.max(1, norm) : 0;
					v = 0;
					this.phase = (this.phase + dt) % 1;
					break;
				}
				case "am": {
					const carrier = Math.sin(TWO_PI * this.phase);
					const m = Math.sin(TWO_PI * this.modPhase);
					const mod = p.polarity >= .5 ? m : .5 * (1 + m);
					const amt = Math.min(1, Math.max(0, p.amount));
					const g = 1 - amt + amt * mod;
					y = carrier * g;
					v = g;
					this.phase = (this.phase + dt) % 1;
					this.modPhase = (this.modPhase + p.rate / sr) % 1;
					break;
				}
				case "fm": {
					const m = Math.sin(TWO_PI * this.modPhase);
					const inst = Math.max(0, f + p.depth * m);
					y = Math.sin(TWO_PI * this.phase);
					v = m;
					this.phase = (this.phase + inst / sr) % 1;
					this.modPhase = (this.modPhase + p.rate / sr) % 1;
					break;
				}
				case "harmonic": {
					const m = Math.sin(TWO_PI * this.modPhase);
					y = Math.sin(TWO_PI * this.phase + p.index * m);
					v = m;
					this.phase = (this.phase + dt) % 1;
					this.modPhase = (this.modPhase + f * p.ratio / sr) % 1;
					break;
				}
				case "sync": {
					const master = this.phase;
					y = master * p.syncRatio % 1 * 2 - 1;
					v = master * 2 - 1;
					this.phase = (this.phase + dt) % 1;
					break;
				}
				case "pd": {
					const ph = this.phase;
					const knee = Math.min(.95, Math.max(.05, p.pw));
					const bent = ph < knee ? ph * .5 / knee : .5 + (ph - knee) * .5 / (1 - knee);
					const amount = Math.max(1, p.pdAmount);
					const read = bent * amount % 1;
					const shape = Math.round(p.pdShape);
					let w;
					if (shape === 0) w = Math.cos(TWO_PI * read);
					else if (shape === 1) w = 1 - 4 * Math.abs(read - .5);
					else if (shape === 2) w = read * 2 - 1;
					else w = read < .5 ? 1 : -1;
					const window = 1 - ph * Math.min(1, amount - 1);
					y = w * window;
					v = bent * 2 - 1;
					this.phase = (ph + dt) % 1;
					break;
				}
				case "karplus": {
					let s = 0;
					for (const voice of this.ks) {
						if (!voice.on) continue;
						const len = voice.len;
						let rp = voice.write - len;
						if (rp < 0) rp += KS_MAX_DELAY;
						const ri = rp | 0;
						const rf = rp - ri;
						const d = voice.buf[ri] + (voice.buf[(ri + 1) % KS_MAX_DELAY] - voice.buf[ri]) * rf;
						const avg = (d + voice.prev) * .5;
						voice.prev = d;
						const fb = (d + (avg - d) * p.damping) * voice.g;
						const excite = voice.burstLeft > 0 ? Math.random() * 2 - 1 : 0;
						if (voice.burstLeft > 0) voice.burstLeft--;
						const inSample = excite + fb;
						voice.buf[voice.write] = inSample;
						voice.write = (voice.write + 1) % KS_MAX_DELAY;
						s += inSample;
						voice.level = Math.max(Math.abs(inSample), voice.level * .9995);
						if (voice.burstLeft === 0 && voice.level < 1e-4) voice.on = false;
					}
					y = s * .7;
					v = 0;
					break;
				}
				case "subtractive": {
					const ph = this.phase;
					const osc = basicShape(Math.round(p.shape), ph, dt, p.pw);
					this.phase = (ph + dt) % 1;
					const env = this.adsr;
					if (this.adsrStage === "attack") {
						const next = env + 1 / Math.max(1, p.envAttack / 1e3 * sr);
						if (next >= 1) {
							this.adsr = 1;
							this.adsrStage = "decay";
						} else this.adsr = next;
					} else if (this.adsrStage === "decay") {
						const coef = 1 - Math.exp(-4.6 / Math.max(1, p.envDecay / 1e3 * sr));
						this.adsr = env + (p.envSustain - env) * coef;
					} else if (this.adsrStage === "release") {
						const coef = 1 - Math.exp(-6.9 / Math.max(1, p.envRelease / 1e3 * sr));
						this.adsr = env + (0 - env) * coef;
						if (this.adsr < 1e-4) {
							this.adsr = 0;
							this.adsrStage = "off";
						}
					}
					const octaves = 10 * Math.min(1, Math.max(0, p.cutoff)) + 6 * p.envAmount * this.adsr;
					const fc = Math.min(.45 * sr, 20 * Math.pow(2, octaves));
					const g = Math.tan(Math.PI * fc / sr);
					const k = 2 - 1.95 * Math.min(1, Math.max(0, p.resonance));
					const [low] = this.svf.tick(osc, g, k);
					y = low * this.adsr;
					v = this.adsr * 2 - 1;
					break;
				}
				case "modulation": {
					const useEnv = p.modSource >= .5;
					if (useEnv) {
						if (this.adStage === "attack") {
							const next = this.ad + 1 / Math.max(1, p.modAttack / 1e3 * sr);
							if (next >= 1) {
								this.ad = 1;
								this.adStage = "decay";
							} else this.ad = next;
						} else if (this.adStage === "decay") {
							this.ad += (0 - this.ad) * (1 - Math.exp(-6.9 / Math.max(1, p.modDecay / 1e3 * sr)));
							if (this.ad < 1e-4) {
								this.ad = 0;
								this.adStage = "off";
							}
						}
					}
					const lfo = lfoShape(Math.round(p.lfoShape), this.lfoPhase, this.lfoHeld);
					let lp = this.lfoPhase + p.lfoRate / sr;
					if (lp >= 1) {
						lp -= 1;
						this.lfoHeld = Math.random() * 2 - 1;
					}
					this.lfoPhase = lp;
					const mod = useEnv ? this.ad : lfo;
					const depth = Math.min(1, Math.max(0, p.modDepth));
					const dest = Math.round(p.modDest);
					const semis = dest === 0 ? 36 * depth * mod : 0;
					const fInst = f * Math.pow(2, semis / 12);
					const pw = dest === 2 ? .5 + .45 * depth * mod : p.pw;
					const ph = this.phase;
					const osc = basicShape(Math.round(p.shape), ph, fInst / sr, pw);
					this.phase = (ph + fInst / sr) % 1;
					const octs = 10 * Math.min(1, Math.max(0, p.cutoff)) + (dest === 3 ? 6 * depth * mod : 0);
					const g = Math.tan(Math.PI * Math.min(.45 * sr, 20 * Math.pow(2, octs)) / sr);
					const [low] = this.svf.tick(osc, g, 2 - 1.9 * Math.min(1, Math.max(0, p.resonance)));
					y = low * (dest === 1 ? 1 - depth * (useEnv ? 1 - mod : .5 - .5 * mod) : 1);
					v = useEnv ? mod * 2 - 1 : mod;
					break;
				}
				case "filters": {
					const src = Math.round(p.filterSource);
					let x;
					if (src === 0 || src === 1) {
						x = basicShape(src === 0 ? 2 : 3, this.phase, dt, p.pw);
						this.phase = (this.phase + dt) % 1;
					} else if (src === 2) x = Math.random() * 2 - 1;
					else {
						const w = Math.random() * 2 - 1;
						const pk = this.pink;
						pk[0] = .99765 * pk[0] + w * .099046;
						pk[1] = .963 * pk[1] + w * .2965164;
						pk[2] = .57 * pk[2] + w * 1.0526913;
						x = (pk[0] + pk[1] + pk[2] + w * .1848) * .25;
					}
					const g = Math.tan(Math.PI * cutoffHz(p.cutoff, sr) / sr);
					const k = Math.max(.02, 2 - 2 * Math.min(1, Math.max(0, p.resonance)));
					const type = Math.round(p.filterType);
					const pick = (o, input) => type === 0 ? o[0] : type === 1 ? o[2] : type === 2 ? o[1] * k : input - o[1] * k;
					let out = pick(this.svf.tick(x, g, k), x);
					if (p.slope >= .5) out = pick(this.svf2.tick(out, g, k), out);
					y = Math.max(-1.5, Math.min(1.5, out));
					v = x;
					break;
				}
				case "waveshaping": {
					const ph = this.phase;
					const input = basicShape(Math.min(2, Math.round(p.shape)), ph, dt, .5);
					this.phase = (ph + dt) % 1;
					const drive = Math.max(.1, p.drive);
					y = shapeCurve(Math.round(p.curve), input * drive, drive);
					v = input;
					break;
				}
				case "unison": {
					const n = Math.max(1, Math.min(8, Math.round(p.voices)));
					let l = 0, r = 0, first = 0;
					for (let k = 0; k < n; k++) {
						const pos = n === 1 ? 0 : k / (n - 1) * 2 - 1;
						const fk = f * Math.pow(2, pos * p.detune / 1200);
						const ph = this.uniPhase[k];
						const sawK = 2 * ph - 1 - polyBlep(ph, fk / sr);
						this.uniPhase[k] = (ph + fk / sr) % 1;
						const pan = pos * Math.min(1, Math.max(0, p.spread));
						l += sawK * Math.cos((pan + 1) / 4 * Math.PI);
						r += sawK * Math.sin((pan + 1) / 4 * Math.PI);
						if (k === 0) first = sawK;
					}
					const norm = 1 / Math.sqrt(n);
					y = l * norm;
					yR = r * norm;
					v = first;
					break;
				}
				case "modal": {
					const ratios = MODAL_RATIOS[Math.max(0, Math.min(MODAL_RATIOS.length - 1, Math.round(p.structure)))];
					let s = 0;
					for (const voice of this.modalVoices) {
						if (!voice.on) continue;
						const excite = voice.burstLeft > 0 ? (Math.random() * 2 - 1) * .5 : 0;
						if (voice.burstLeft > 0) voice.burstLeft--;
						let vs = 0;
						for (let k = 0; k < ratios.length; k++) {
							const fk = voice.f * ratios[k];
							if (fk >= .45 * sr) continue;
							const t60 = Math.max(.02, p.modalDecay) / (1 + k * .6);
							const rr = Math.exp(-6.9 / (t60 * sr));
							const c = 2 * rr * Math.cos(TWO_PI * fk / sr);
							const yk = excite * (1 - rr) * 40 + c * voice.y1[k] - rr * rr * voice.y2[k];
							voice.y2[k] = voice.y1[k];
							voice.y1[k] = yk;
							vs += yk * Math.pow(1 / (1 + k), 2 * (1 - Math.min(1, Math.max(0, p.brightness))));
						}
						s += vs;
						voice.level = Math.max(Math.abs(vs), voice.level * .9995);
						if (voice.burstLeft === 0 && voice.level < 1e-4) voice.on = false;
					}
					y = Math.max(-1, Math.min(1, s));
					v = 0;
					break;
				}
				case "fmstack": {
					const m3 = Math.sin(TWO_PI * this.op3Phase + p.feedback * this.op3Prev);
					this.op3Prev = m3;
					this.op3Phase = (this.op3Phase + f * p.ratio3 / sr) % 1;
					const series = p.algorithm < .5;
					const m2 = Math.sin(TWO_PI * this.op2Phase + (series ? p.index3 * m3 : 0));
					this.op2Phase = (this.op2Phase + f * p.ratio2 / sr) % 1;
					const modIn = series ? p.index2 * m2 : p.index2 * m2 + p.index3 * m3;
					y = Math.sin(TWO_PI * this.phase + modIn);
					this.phase = (this.phase + dt) % 1;
					v = Math.max(-1, Math.min(1, modIn / Math.max(1, p.index2 + (series ? 0 : p.index3))));
					break;
				}
				case "glide": {
					const ph = this.phase;
					y = 2 * ph - 1 - polyBlep(ph, dt);
					this.phase = (ph + dt) % 1;
					v = Math.max(-1, Math.min(1, Math.log2(f / 261.63) / 2));
					break;
				}
				case "sampler":
				case "multisampler": {
					const [mix, envMax] = this.renderSampleVoices(sr, p);
					y = Math.max(-1, Math.min(1, mix));
					v = envMax * 2 - 1;
					break;
				}
				case "midi": {
					const [mix, envMax] = this.renderMidiVoices(sr, p);
					y = Math.max(-1, Math.min(1, mix));
					v = envMax * 2 - 1;
					break;
				}
				case "granular": {
					const src = this.source;
					if (src && this.gate > 0) {
						if (this.nextGrainIn <= 0) {
							this.scheduleGrain(src);
							const interval = Math.max(1, p.grainRate / 1e3 * sr);
							this.nextGrainIn = interval;
						}
						this.nextGrainIn--;
					}
					let s = 0, env = 0;
					if (src) for (const g of this.grains) {
						if (!g.active) continue;
						const w = .5 - .5 * Math.cos(TWO_PI * (g.age / g.len));
						const pos = g.pos;
						const i0 = pos | 0;
						if (i0 >= 0 && i0 < src.length - 1) {
							const fr = pos - i0;
							s += (src[i0] + (src[i0 + 1] - src[i0]) * fr) * w;
						}
						if (w > env) env = w;
						g.pos += g.inc;
						g.age++;
						if (g.age >= g.len || g.pos < 0 || g.pos >= src.length - 1) g.active = false;
					}
					y = s * .5;
					v = env * 2 - 1;
					break;
				}
			}
			if (this.mode === "karplus" || this.mode === "granular" || this.mode === "subtractive" || this.mode === "modal" || this.mode === "sampler" || this.mode === "multisampler" || this.mode === "midi") this.env = 1;
			else if (this.gate > 0) this.env = Math.min(1, this.env + attack);
			else if (this.mode === "modulation") {
				this.env *= Math.exp(-6.9 / Math.max(1, t.gateRelease / 1e3 * sr));
				if (this.env < 1e-4) this.env = 0;
			} else this.env = Math.max(0, this.env - release);
			audio[i] = y * this.env;
			if (right) right[i] = (yR ?? y) * this.env;
			if (vis) vis[i] = v;
		}
		return true;
	}
	scheduleGrain(src) {
		const p = this.p;
		const g = this.grains.find((x) => !x.active);
		if (!g) return;
		const sr = sampleRate;
		const sizeMs = Math.max(5, p.grainSize + (Math.random() * 2 - 1) * p.randSize);
		const startMs = Math.max(0, p.grainStart + (Math.random() * 2 - 1) * p.randStart);
		let speed = p.grainSpeed + (Math.random() * 2 - 1) * p.randSpeed;
		if (Math.abs(speed) < .05) speed = speed < 0 ? -.05 : .05;
		g.len = Math.max(8, Math.round(sizeMs / 1e3 * sr));
		g.inc = speed;
		const startSample = Math.min(src.length - 2, startMs / 1e3 * sr);
		g.pos = speed >= 0 ? startSample : Math.min(src.length - 2, startSample + g.len * Math.abs(speed));
		g.age = 0;
		g.active = true;
	}
};
registerProcessor("synth-lab-processor", SynthLabProcessor);
//#endregion
