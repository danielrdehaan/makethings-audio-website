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
//#region src/lib/samplerPlayerCore.ts
/** Pure Hermite buffer-player core for the Sampler worklet — unit-tested, no AudioContext. */
/** Instantaneous playback ratio: base rate × detune (cents). */
function samplerPlayerEffectiveRate(playbackRate, detuneCents) {
	return playbackRate * Math.pow(2, detuneCents / 1200);
}
/** Buffer-index advance per output sample (accounts for buffer vs context sample-rate mismatch). */
function samplerPlayerAdvancePerSample(playbackRate, detuneCents, bufferSampleRate, contextSampleRate) {
	const ratio = contextSampleRate > 0 ? bufferSampleRate / contextSampleRate : 1;
	return samplerPlayerEffectiveRate(playbackRate, detuneCents) * ratio;
}
/** Clamp index into `[0, length)` for Hermite neighbour taps. */
function tapIndex(i, length) {
	if (length <= 0) return 0;
	if (i < 0) return 0;
	if (i >= length) return length - 1;
	return i;
}
/** Hermite sample at fractional buffer index `pos` (clamped at edges). */
function sampleHermiteAt(channel, pos) {
	const len = channel.length;
	if (len === 0) return 0;
	if (len === 1) return channel[0];
	const i0 = Math.floor(pos);
	const t = pos - i0;
	const ym1 = channel[tapIndex(i0 - 1, len)];
	const y0 = channel[tapIndex(i0, len)];
	const y1 = channel[tapIndex(i0 + 1, len)];
	const y2 = channel[tapIndex(i0 + 2, len)];
	return hermite(ym1, y0, y1, y2, t);
}
function createSamplerPlayerState(startPos, cfg) {
	return {
		pos: startPos,
		dir: 1,
		playing: true,
		ended: false,
		cfg: normalizeConfig(cfg)
	};
}
function normalizeConfig(cfg) {
	const loopStart = Math.max(0, cfg.loopStart);
	let loopEnd = Math.max(loopStart + 1, cfg.loopEnd);
	const loopLen = loopEnd - loopStart;
	return {
		loopStart,
		loopEnd,
		xfade: cfg.loop ? Math.min(Math.max(0, cfg.xfade), Math.floor(loopLen * .45)) : 0,
		loop: cfg.loop,
		pingPong: cfg.pingPong && cfg.loop,
		end: Math.max(0, cfg.end)
	};
}
/** Equal-power weights for crossfade progress `u` ∈ [0, 1] (out fades, in rises). */
function equalPowerWeights(u) {
	const a = Math.max(0, Math.min(1, u)) * (Math.PI / 2);
	return {
		outW: Math.cos(a),
		inW: Math.sin(a)
	};
}
function readAt(channels, pos, out) {
	const lCh = channels[0];
	const rCh = channels[1] ?? lCh;
	if (!lCh) {
		out.l = 0;
		out.r = 0;
		return;
	}
	out.l = sampleHermiteAt(lCh, pos);
	out.r = sampleHermiteAt(rCh, pos);
}
/**
* Render `frames` of audio into `outL`/`outR`, advancing `state`. Returns whether the voice is
* still playing after this block. `advance` is buffer-samples per output sample (unsigned; direction
* comes from `state.dir`).
*/
function renderSamplerPlayerBlock(state, channels, outL, outR, frames, advance) {
	if (!state.playing) {
		for (let i = 0; i < frames; i++) {
			outL[i] = 0;
			outR[i] = 0;
		}
		return false;
	}
	const cfg = state.cfg;
	const bufLen = channels[0]?.length ?? 0;
	const tmpA = {
		l: 0,
		r: 0
	};
	const tmpB = {
		l: 0,
		r: 0
	};
	const step = Math.abs(advance);
	for (let i = 0; i < frames; i++) {
		if (!state.playing) {
			outL[i] = 0;
			outR[i] = 0;
			continue;
		}
		let l = 0;
		let r = 0;
		if (cfg.loop && cfg.pingPong) {
			const sample = renderPingPong(state, channels, tmpA, tmpB, bufLen);
			l = sample.l;
			r = sample.r;
		} else if (cfg.loop) {
			const sample = renderForwardLoop(state, channels, tmpA, tmpB, bufLen);
			l = sample.l;
			r = sample.r;
		} else {
			if (state.pos >= cfg.end - 1e-9 || state.pos >= bufLen - 1e-9) {
				state.playing = false;
				state.ended = true;
				outL[i] = 0;
				outR[i] = 0;
				continue;
			}
			readAt(channels, state.pos, tmpA);
			l = tmpA.l;
			r = tmpA.r;
		}
		outL[i] = l;
		outR[i] = r;
		state.pos += state.dir * step;
		if (!cfg.loop && state.pos >= cfg.end) {
			state.playing = false;
			state.ended = true;
		}
	}
	return state.playing;
}
function renderForwardLoop(state, channels, tmpA, tmpB, bufLen) {
	const { loopStart: ls, loopEnd: le, xfade } = state.cfg;
	state.pos = wrapForwardLoop(state.cfg, state.pos);
	if (xfade > 0 && state.pos >= le - xfade && state.pos < le) {
		const { outW, inW } = equalPowerWeights((state.pos - (le - xfade)) / xfade);
		readAt(channels, Math.min(state.pos, bufLen - 1e-6), tmpA);
		readAt(channels, ls + (state.pos - (le - xfade)), tmpB);
		return {
			l: tmpA.l * outW + tmpB.l * inW,
			r: tmpA.r * outW + tmpB.r * inW
		};
	}
	readAt(channels, Math.min(Math.max(0, state.pos), bufLen - 1e-6), tmpA);
	return {
		l: tmpA.l,
		r: tmpA.r
	};
}
/** A forward loop's read head with an overshoot past `loopEnd` wrapped back by one lap (the loop
*  length less the crossfade, which the incoming lap has already played). */
function wrapForwardLoop(cfg, pos) {
	const span = Math.max(1, cfg.loopEnd - cfg.loopStart - cfg.xfade);
	while (pos >= cfg.loopEnd) pos -= span;
	return pos;
}
/** Ping-pong turn: writes `from` folded into `[loopStart, loopEnd)` to `out` (which may be `from`). */
function foldPingPongHead(cfg, from, out) {
	const { loopStart: ls, loopEnd: le } = cfg;
	let pos = from.pos;
	let dir = from.dir;
	const last = le - 1;
	for (let n = 0; n < 4; n++) if (dir > 0 && pos >= le) {
		pos = 2 * last - pos;
		dir = -1;
	} else if (dir < 0 && pos < ls) {
		pos = 2 * ls - pos;
		dir = 1;
	} else break;
	if (pos >= le) pos = last;
	if (pos < ls) pos = ls;
	out.pos = pos;
	out.dir = dir;
}
function foldPingPong(state) {
	foldPingPongHead(state.cfg, state, state);
}
/** Where the next sample will be read from: `state`'s head with the loop wrap or ping-pong turn the
*  render applies before its next read, written to `out` without changing `state`. (After a block
*  the head can sit just past the loop end until then.) */
function samplerPlayerHead(state, out) {
	const cfg = state.cfg;
	if (cfg.loop && cfg.pingPong) {
		foldPingPongHead(cfg, state, out);
		return;
	}
	out.pos = cfg.loop ? wrapForwardLoop(cfg, state.pos) : state.pos;
	out.dir = state.dir;
}
function renderPingPong(state, channels, tmpA, tmpB, bufLen) {
	const { loopStart: ls, loopEnd: le, xfade } = state.cfg;
	foldPingPong(state);
	if (xfade > 0) {
		if (state.dir > 0 && state.pos >= le - xfade && state.pos < le) {
			const { outW, inW } = equalPowerWeights((state.pos - (le - xfade)) / xfade);
			readAt(channels, state.pos, tmpA);
			readAt(channels, le - (state.pos - (le - xfade)), tmpB);
			return {
				l: tmpA.l * outW + tmpB.l * inW,
				r: tmpA.r * outW + tmpB.r * inW
			};
		}
		if (state.dir < 0 && state.pos <= ls + xfade && state.pos > ls) {
			const { outW, inW } = equalPowerWeights((ls + xfade - state.pos) / xfade);
			readAt(channels, state.pos, tmpA);
			readAt(channels, ls + (ls + xfade - state.pos), tmpB);
			return {
				l: tmpA.l * outW + tmpB.l * inW,
				r: tmpA.r * outW + tmpB.r * inW
			};
		}
	}
	readAt(channels, Math.min(Math.max(0, state.pos), bufLen - 1e-6), tmpA);
	return {
		l: tmpA.l,
		r: tmpA.r
	};
}
/** Force-stop a voice (note-off / steal) — silences further renders and clears `ended` signaling. */
function stopSamplerPlayer(state) {
	state.playing = false;
	state.ended = false;
}
//#endregion
//#region src/worklets/sampler-player.worklet.ts
var buffers = /* @__PURE__ */ new Map();
/** About 30 voice reports a second while the voice sounds, counted in samples. */
var voiceReportSamples = () => Math.max(128, Math.round(sampleRate / 30));
var SamplerPlayerProcessor = class extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [{
			name: "playbackRate",
			defaultValue: 1,
			minValue: .001,
			maxValue: 16,
			automationRate: "k-rate"
		}, {
			name: "detune",
			defaultValue: 0,
			minValue: -4800,
			maxValue: 4800,
			automationRate: "k-rate"
		}];
	}
	dead = false;
	state = null;
	channels = null;
	bufferSampleRate = sampleRate;
	startWhen = 0;
	stopWhen = Number.POSITIVE_INFINITY;
	releaseAt = Number.POSITIVE_INFINITY;
	active = false;
	endedSent = false;
	reversed = false;
	report;
	voiceMsg = {
		type: "voice",
		sounding: false,
		pos: 0,
		level: 0,
		releasing: false,
		loop: false,
		dir: 1
	};
	head = {
		pos: 0,
		dir: 1
	};
	reportEvery = voiceReportSamples();
	sinceReport = 0;
	/** The last report had the voice sounding. */
	reportedSounding = false;
	constructor(options) {
		super();
		this.report = options?.processorOptions?.voiceReport !== false;
		this.port.onmessage = (e) => {
			const d = e.data;
			if (!d || typeof d !== "object") return;
			if (d.type === "dispose") {
				this.dead = true;
				this.active = false;
				this.state = null;
				if (this.reportedSounding) this.postSilent();
				return;
			}
			if (d.type === "buffer") {
				const msg = d;
				if (typeof msg.id === "string" && Array.isArray(msg.channels) && msg.channels.length) buffers.set(msg.id, {
					sampleRate: msg.sampleRate,
					channels: msg.channels
				});
				return;
			}
			if (d.type === "start") {
				this.handleStart(d);
				return;
			}
			if (d.type === "stop") {
				const { when, releaseAt } = d;
				if (typeof releaseAt === "number" && Number.isFinite(releaseAt)) this.releaseAt = releaseAt;
				if (typeof when === "number" && Number.isFinite(when)) this.stopWhen = when;
				else {
					if (this.state) stopSamplerPlayer(this.state);
					this.active = false;
				}
			}
		};
	}
	handleStart(msg) {
		const entry = buffers.get(msg.bufferId);
		if (!entry?.channels.length) return;
		this.channels = entry.channels;
		this.bufferSampleRate = entry.sampleRate;
		const bufLen = entry.channels[0]?.length ?? 0;
		const sr = entry.sampleRate > 0 ? entry.sampleRate : sampleRate;
		const offsetSamp = Math.max(0, msg.offsetSec * sr);
		const loopStart = Math.max(0, msg.loopStartSec * sr);
		const loopEnd = Math.min(bufLen, Math.max(loopStart + 1, msg.loopEndSec * sr));
		const xfade = Math.max(0, msg.xfadeSec * sr);
		const end = msg.durationSec != null ? Math.min(bufLen, offsetSamp + Math.max(0, msg.durationSec * sr)) : bufLen;
		this.state = createSamplerPlayerState(offsetSamp, {
			loopStart,
			loopEnd,
			xfade,
			loop: Boolean(msg.loop),
			pingPong: Boolean(msg.pingPong),
			end
		});
		this.startWhen = typeof msg.when === "number" && Number.isFinite(msg.when) ? msg.when : currentTime;
		this.stopWhen = Number.POSITIVE_INFINITY;
		this.releaseAt = Number.POSITIVE_INFINITY;
		this.reversed = Boolean(msg.reversed);
		this.active = true;
		this.endedSent = false;
	}
	process(_inputs, outputs, params) {
		if (this.dead) return false;
		const out = outputs[0];
		const outL = out[0];
		const outR = out[1] ?? out[0];
		const frames = outL?.length ?? 0;
		if (!frames) return true;
		for (let i = 0; i < frames; i++) {
			outL[i] = 0;
			if (outR) outR[i] = 0;
		}
		const sounding = this.render(outL, outR, frames, params);
		if (this.report) this.reportVoice(sounding, frames);
		return true;
	}
	/** Render one block into the zeroed outputs; returns whether the voice is still playing after it
	*  (false before its start, after its stop or end, and while idle). */
	render(outL, outR, frames, params) {
		if (!this.active || !this.state || !this.channels) return false;
		const blockStart = currentTime;
		const blockEnd = blockStart + frames / sampleRate;
		if (blockEnd <= this.startWhen) return false;
		if (blockStart >= this.stopWhen) {
			if (this.state) stopSamplerPlayer(this.state);
			this.active = false;
			return false;
		}
		let from = 0;
		let to = frames;
		if (blockStart < this.startWhen) from = Math.min(frames, Math.max(0, Math.ceil((this.startWhen - blockStart) * sampleRate)));
		if (blockEnd > this.stopWhen) to = Math.min(frames, Math.max(from, Math.floor((this.stopWhen - blockStart) * sampleRate)));
		if (to <= from) return false;
		const advance = samplerPlayerAdvancePerSample(params.playbackRate[0] ?? 1, params.detune[0] ?? 0, this.bufferSampleRate, sampleRate);
		const subL = outL.subarray(from, to);
		const subR = (outR ?? outL).subarray(from, to);
		const still = renderSamplerPlayerBlock(this.state, this.channels, subL, subR, to - from, advance);
		if (!still) {
			this.active = false;
			if (this.state.ended && !this.endedSent) {
				this.endedSent = true;
				this.port.postMessage({ type: "ended" });
			}
		}
		return still;
	}
	/** The voice report (see the header): throttled while sounding, one final report when it stops. */
	reportVoice(sounding, frames) {
		this.sinceReport += frames;
		if (!sounding) {
			if (this.reportedSounding) this.postSilent();
			return;
		}
		if (this.reportedSounding && this.sinceReport < this.reportEvery) return;
		const state = this.state;
		const head = this.head;
		samplerPlayerHead(state, head);
		const len = this.channels?.[0]?.length ?? 0;
		const frac = len > 0 ? Math.max(0, Math.min(1, head.pos / len)) : 0;
		const now = currentTime + frames / sampleRate;
		const releasing = now > this.releaseAt;
		const m = this.voiceMsg;
		m.sounding = true;
		m.pos = this.reversed ? 1 - frac : frac;
		m.dir = this.reversed ? -head.dir : head.dir;
		m.loop = state.cfg.loop;
		m.releasing = releasing;
		m.level = !releasing ? 1 : Number.isFinite(this.stopWhen) && this.stopWhen > this.releaseAt ? Math.max(0, Math.min(1, (this.stopWhen - now) / (this.stopWhen - this.releaseAt))) : 0;
		this.reportedSounding = true;
		this.sinceReport = 0;
		this.port.postMessage(m);
	}
	/** The final report: the voice no longer sounds. */
	postSilent() {
		const m = this.voiceMsg;
		m.sounding = false;
		m.releasing = false;
		m.level = 0;
		this.reportedSounding = false;
		this.sinceReport = 0;
		this.port.postMessage(m);
	}
};
registerProcessor("sampler-player", SamplerPlayerProcessor);
//#endregion
