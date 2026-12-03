//#region src/worklets/lib/dsp.ts
var dbToGain = (db) => Math.pow(10, db / 20);
var gainToDb = (g) => 20 * Math.log10(Math.max(1e-7, g));
/** One-pole smoothing coefficient for a time constant (seconds) at a sample rate. */
var onePoleCoeff = (seconds, sampleRate) => seconds <= 0 ? 0 : Math.exp(-1 / (Math.max(1e-5, seconds) * sampleRate));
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
/**
* Gain reduction in dB (≥ 0) for a soft-knee compressor, as scalars.
*
* The single implementation of StemShare's compressor curve. `compressorCurve.gainReductionDb`
* delegates to it so the on-screen graph and the audio cannot drift, and the process plane calls it
* without constructing a parameter object per sample — which is what the shipped `DynamicsProcessor`
* did, once per frame, on the audio thread.
*/
function gainReductionDbScalar(inDb, threshold, ratio, knee) {
	const over = inDb - threshold;
	const slope = 1 - 1 / Math.max(1, ratio);
	const k = Math.max(0, knee);
	if (k > 0 && over > -k / 2 && over < k / 2) {
		const x = over + k / 2;
		return slope * x * x / (2 * k);
	}
	return over <= 0 ? 0 : slope * over;
}
20 * Math.log10(Math.SQRT1_2);
//#endregion
//#region src/lib/compressorCurve.ts
/** Gain reduction (dB, ≥ 0) applied to a signal at `inDb`, with a quadratic soft knee. */
function gainReductionDb(inDb, p) {
	return gainReductionDbScalar(inDb, p.threshold, p.ratio, p.knee);
}
/** Auto-makeup gain (dB): ≈ half the reduction a 0 dBFS signal would get, capped at +24. Shared by
*  the worklet (applied to the audio) and CompressorBody (folded into the drawn curve/dot) so the
*  two can't drift. */
function autoMakeupDb(threshold, ratio) {
	return Math.min(24, Math.max(0, (1 - 1 / Math.max(1, ratio)) * -threshold * .5));
}
//#endregion
//#region src/worklets/compressor.worklet.ts
var MAX_LOOKAHEAD_MS = 5;
var RENDER = 128;
var CompressorPlus = class extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [
			{
				name: "threshold",
				defaultValue: -24,
				minValue: -60,
				maxValue: 0,
				automationRate: "k-rate"
			},
			{
				name: "ratio",
				defaultValue: 4,
				minValue: 1,
				maxValue: 20,
				automationRate: "k-rate"
			},
			{
				name: "attack",
				defaultValue: .003,
				minValue: 0,
				maxValue: .2,
				automationRate: "k-rate"
			},
			{
				name: "release",
				defaultValue: .25,
				minValue: .001,
				maxValue: 1,
				automationRate: "k-rate"
			},
			{
				name: "knee",
				defaultValue: 30,
				minValue: 0,
				maxValue: 40,
				automationRate: "k-rate"
			},
			{
				name: "makeup",
				defaultValue: 0,
				minValue: -20,
				maxValue: 20,
				automationRate: "k-rate"
			},
			{
				name: "mix",
				defaultValue: 1,
				minValue: 0,
				maxValue: 1,
				automationRate: "k-rate"
			}
		];
	}
	detection = 0;
	autoTiming = 0;
	scExternal = 0;
	lookaheadMs = 0;
	stereoLink = 1;
	autoMakeup = 0;
	envDb = [0, 0];
	msEnv = [0, 0];
	lookCur = -1;
	ring = [];
	ringPos = 0;
	ringSize = Math.ceil(MAX_LOOKAHEAD_MS / 1e3 * sampleRate) + RENDER;
	mIn = [0, 0];
	mOut = [0, 0];
	mGr = [0, 0];
	mDet = 0;
	mBlocks = 0;
	meterEvery = Math.max(1, Math.round(sampleRate / RENDER / 30));
	gain = [1, 1];
	curve = {
		threshold: -24,
		ratio: 4,
		knee: 30,
		makeup: 0
	};
	dead = false;
	applyModes(d) {
		this.detection = d.detection | 0;
		this.autoTiming = d.autoTiming | 0;
		this.scExternal = d.scExternal | 0;
		this.lookaheadMs = +d.lookahead || 0;
		this.stereoLink = d.stereoLink == null ? 1 : d.stereoLink | 0;
		this.autoMakeup = d.autoMakeup | 0;
	}
	constructor(options) {
		super();
		const modes = options?.processorOptions?.modes;
		if (modes) this.applyModes(modes);
		this.port.onmessage = (e) => {
			const d = e.data;
			if (d && d.type === "stop") this.dead = true;
			if (d && d.type === "mode") this.applyModes(d);
		};
	}
	chanOf(buf, c) {
		return buf ? buf[c] ?? buf[0] ?? null : null;
	}
	process(inputs, outputs, params) {
		if (this.dead) return false;
		const main = inputs[0];
		const sc = inputs[1];
		const out = outputs[0];
		const nCh = out.length;
		const frames = out[0]?.length ?? 0;
		if (!frames) return true;
		const thr = params.threshold[0];
		const ratio = params.ratio[0];
		const knee = params.knee[0];
		let makeupDb = params.makeup[0];
		if (this.autoMakeup) makeupDb += autoMakeupDb(thr, ratio);
		const makeup = dbToGain(makeupDb);
		const mix = params.mix[0];
		const aCoeff = onePoleCoeff(params.attack[0], sampleRate);
		const rCoeff = onePoleCoeff(params.release[0], sampleRate);
		const rmsCoeff = onePoleCoeff(.01, sampleRate);
		this.curve.threshold = thr;
		this.curve.ratio = ratio;
		this.curve.knee = knee;
		const det = this.scExternal && sc && sc.length ? sc : main;
		const lookTarget = Math.min(this.ringSize - RENDER, Math.round(this.lookaheadMs / 1e3 * sampleRate));
		if (this.lookCur < 0) this.lookCur = lookTarget;
		if (this.ring.length !== nCh) {
			this.ring = Array.from({ length: nCh }, () => new Float32Array(this.ringSize));
			this.ringPos = 0;
		}
		const det0 = this.chanOf(det, 0);
		const det1 = this.chanOf(det, 1);
		const src0 = this.chanOf(main, 0);
		const src1 = this.chanOf(main, 1);
		const nEnv = this.stereoLink ? 1 : 2;
		for (let i = 0; i < frames; i++) {
			if (this.lookCur < lookTarget) this.lookCur++;
			else if (this.lookCur > lookTarget) this.lookCur--;
			const look = this.lookCur;
			let dL;
			let dR;
			const sL = det0 ? det0[i] : 0;
			const sR = det1 ? det1[i] : 0;
			if (this.detection === 1) {
				this.msEnv[0] = sL * sL + (this.msEnv[0] - sL * sL) * rmsCoeff;
				this.msEnv[1] = sR * sR + (this.msEnv[1] - sR * sR) * rmsCoeff;
				if (this.msEnv[0] < 1e-20) this.msEnv[0] = 0;
				if (this.msEnv[1] < 1e-20) this.msEnv[1] = 0;
				dL = Math.sqrt(this.msEnv[0]);
				dR = Math.sqrt(this.msEnv[1]);
			} else {
				dL = sL < 0 ? -sL : sL;
				dR = sR < 0 ? -sR : sR;
			}
			if (this.stereoLink) {
				const m = dL > dR ? dL : dR;
				dL = m;
				dR = m;
			}
			const dm = dL > dR ? dL : dR;
			if (dm > this.mDet) this.mDet = dm;
			for (let c = 0; c < nEnv; c++) {
				const grTarget = Math.max(0, gainReductionDb(gainToDb(c === 0 ? dL : dR), this.curve));
				if (grTarget === 0 && this.envDb[c] < 1e-4) {
					this.envDb[c] = 0;
					this.gain[c] = 1;
				} else {
					let rc = rCoeff;
					if (this.autoTiming) rc = onePoleCoeff(.05 + .45 * Math.min(1, this.envDb[c] / 12), sampleRate);
					const coeff = grTarget > this.envDb[c] ? aCoeff : rc;
					this.envDb[c] = grTarget + (this.envDb[c] - grTarget) * coeff;
					this.gain[c] = dbToGain(-this.envDb[c]);
				}
			}
			if (this.stereoLink) {
				this.envDb[1] = this.envDb[0];
				this.gain[1] = this.gain[0];
			}
			let rd = this.ringPos - look;
			if (rd < 0) rd += this.ringSize;
			for (let c = 0; c < nCh; c++) {
				const mc = c < 2 ? c : 1;
				const src = c === 0 ? src0 : src1;
				const cur = src ? src[i] : 0;
				const ring = this.ring[c];
				ring[this.ringPos] = cur;
				const y = (look > 0 ? ring[rd] : cur) * (1 - mix + this.gain[mc] * makeup * mix);
				out[c][i] = y;
				const ai = cur < 0 ? -cur : cur;
				if (ai > this.mIn[mc]) this.mIn[mc] = ai;
				const ao = y < 0 ? -y : y;
				if (ao > this.mOut[mc]) this.mOut[mc] = ao;
				if (this.envDb[mc] > this.mGr[mc]) this.mGr[mc] = this.envDb[mc];
			}
			this.ringPos = (this.ringPos + 1) % this.ringSize;
		}
		if (++this.mBlocks >= this.meterEvery) {
			const stereo = nCh > 1 && main && main.length > 1;
			this.port.postMessage({
				inL: gainToDb(this.mIn[0]),
				inR: gainToDb(stereo ? this.mIn[1] : this.mIn[0]),
				outL: gainToDb(this.mOut[0]),
				outR: gainToDb(nCh > 1 ? this.mOut[1] : this.mOut[0]),
				grL: this.mGr[0],
				grR: nCh > 1 ? this.mGr[1] : this.mGr[0],
				det: gainToDb(this.mDet)
			});
			this.mIn[0] = this.mIn[1] = 0;
			this.mOut[0] = this.mOut[1] = 0;
			this.mGr[0] = this.mGr[1] = 0;
			this.mDet = 0;
			this.mBlocks = 0;
		}
		return true;
	}
};
registerProcessor("compressor-plus", CompressorPlus);
//#endregion
