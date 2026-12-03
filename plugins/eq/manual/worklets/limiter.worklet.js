//#region src/worklets/lib/dsp.ts
var dbToGain = (db) => Math.pow(10, db / 20);
var gainToDb = (g) => 20 * Math.log10(Math.max(1e-7, g));
/** One-pole smoothing coefficient for a time constant (seconds) at a sample rate. */
var onePoleCoeff = (seconds, sampleRate) => seconds <= 0 ? 0 : Math.exp(-1 / (Math.max(1e-5, seconds) * sampleRate));
//#endregion
//#region src/worklets/limiter.worklet.ts
var MAX_LOOKAHEAD_MS = 5;
var RENDER = 128;
var LimiterProcessor = class extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [
			{
				name: "inputGain",
				defaultValue: 0,
				minValue: 0,
				maxValue: 24,
				automationRate: "k-rate"
			},
			{
				name: "ceiling",
				defaultValue: -.3,
				minValue: -12,
				maxValue: 0,
				automationRate: "k-rate"
			},
			{
				name: "release",
				defaultValue: .1,
				minValue: .01,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "lookahead",
				defaultValue: 1.5,
				minValue: 0,
				maxValue: MAX_LOOKAHEAD_MS,
				automationRate: "k-rate"
			}
		];
	}
	envDb = 0;
	holdLeft = 0;
	prev1L = 0;
	prev2L = 0;
	prev1R = 0;
	prev2R = 0;
	lookCur = -1;
	ring = [];
	ringPos = 0;
	ringSize = Math.ceil(MAX_LOOKAHEAD_MS / 1e3 * sampleRate) + RENDER;
	mIn = [0, 0];
	mOut = [0, 0];
	mGr = 0;
	mDet = 0;
	mBlocks = 0;
	meterEvery = Math.max(1, Math.round(sampleRate / RENDER / 30));
	dead = false;
	constructor() {
		super();
		this.port.onmessage = (e) => {
			const d = e.data;
			if (d && (d.type === "stop" || d.stop)) this.dead = true;
		};
	}
	chanOf(buf, c) {
		return buf ? buf[c] ?? buf[0] ?? null : null;
	}
	process(inputs, outputs, params) {
		if (this.dead) return false;
		const main = inputs[0];
		const out = outputs[0];
		const nCh = out.length;
		const frames = out[0]?.length ?? 0;
		if (!frames) return true;
		const inGain = dbToGain(params.inputGain[0]);
		const ceilingDb = params.ceiling[0];
		const ceilLin = dbToGain(ceilingDb);
		const rCoeff = onePoleCoeff(params.release[0], sampleRate);
		const lookMs = params.lookahead[0];
		const lookTarget = Math.min(this.ringSize - RENDER, Math.round(lookMs / 1e3 * sampleRate));
		if (this.lookCur < 0) this.lookCur = lookTarget;
		if (this.ring.length !== nCh) {
			this.ring = Array.from({ length: nCh }, () => new Float32Array(this.ringSize));
			this.ringPos = 0;
		}
		const src0 = this.chanOf(main, 0);
		const src1 = this.chanOf(main, 1);
		for (let i = 0; i < frames; i++) {
			if (this.lookCur < lookTarget) this.lookCur++;
			else if (this.lookCur > lookTarget) this.lookCur--;
			const look = this.lookCur;
			const s0 = src0 ? src0[i] : 0;
			const s1 = src1 ? src1[i] : 0;
			const m0 = (6 * this.prev1L + 3 * s0 - this.prev2L) * .125;
			const m1 = (6 * this.prev1R + 3 * s1 - this.prev2R) * .125;
			this.prev2L = this.prev1L;
			this.prev1L = s0;
			this.prev2R = this.prev1R;
			this.prev1R = s1;
			const am0 = m0 < 0 ? -m0 : m0;
			const am1 = m1 < 0 ? -m1 : m1;
			const as0 = s0 < 0 ? -s0 : s0;
			const as1 = s1 < 0 ? -s1 : s1;
			const a0 = (am0 > as0 ? am0 : as0) * inGain;
			const a1 = (am1 > as1 ? am1 : as1) * inGain;
			const peak = a0 > a1 ? a0 : a1;
			if (peak > this.mDet) this.mDet = peak;
			const overDb = peak > ceilLin ? gainToDb(peak) - ceilingDb : 0;
			if (overDb >= this.envDb) {
				this.envDb = overDb;
				this.holdLeft = look;
			} else if (this.holdLeft > 0) this.holdLeft--;
			else {
				this.envDb = overDb + (this.envDb - overDb) * rCoeff;
				if (overDb === 0 && this.envDb < 1e-4) this.envDb = 0;
			}
			const g = this.envDb > 0 ? dbToGain(-this.envDb) : 1;
			let rd = this.ringPos - look;
			if (rd < 0) rd += this.ringSize;
			for (let c = 0; c < nCh; c++) {
				const mc = c < 2 ? c : 1;
				const src = c === 0 ? src0 : src1;
				const cur = (src ? src[i] : 0) * inGain;
				const ring = this.ring[c];
				ring[this.ringPos] = cur;
				const y = (look > 0 ? ring[rd] : cur) * g;
				out[c][i] = y;
				const ai = cur < 0 ? -cur : cur;
				if (ai > this.mIn[mc]) this.mIn[mc] = ai;
				const ao = y < 0 ? -y : y;
				if (ao > this.mOut[mc]) this.mOut[mc] = ao;
			}
			if (this.envDb > this.mGr) this.mGr = this.envDb;
			this.ringPos = (this.ringPos + 1) % this.ringSize;
		}
		if (++this.mBlocks >= this.meterEvery) {
			this.port.postMessage({
				inL: gainToDb(this.mIn[0]),
				inR: gainToDb(nCh > 1 ? this.mIn[1] : this.mIn[0]),
				outL: gainToDb(this.mOut[0]),
				outR: gainToDb(nCh > 1 ? this.mOut[1] : this.mOut[0]),
				grL: this.mGr,
				grR: this.mGr,
				det: gainToDb(this.mDet)
			});
			this.mIn[0] = this.mIn[1] = 0;
			this.mOut[0] = this.mOut[1] = 0;
			this.mGr = 0;
			this.mDet = 0;
			this.mBlocks = 0;
		}
		return true;
	}
};
registerProcessor("limiter-processor", LimiterProcessor);
//#endregion
