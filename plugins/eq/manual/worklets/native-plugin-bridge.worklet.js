//#region src/lib/pluginBufferPresets.ts
/** DAW-buffer-style pipeline-depth presets for the native-plugin bridge.
*  The render quantum (128 frames) and the device buffer are browser-owned, so the
*  only controllable latency/headroom lever is the plugin pipeline depth
*  (MAX_PENDING): how many 1024-frame process commands may be in flight to the
*  companion. Worst case is MAX_PENDING × 1024 / sampleRate — the formula this
*  module derives every value from, so labels can never drift from it. */
var DEFAULT_SAMPLE_RATE = 48e3;
var ALLOWED_MAX_PENDING = [
	2,
	4,
	8,
	16
];
1024 / DEFAULT_SAMPLE_RATE * 1e3;
pipelineBoundMs(2), pipelineBoundMs(4), pipelineBoundMs(8), pipelineBoundMs(16);
function pipelineBoundMs(maxPending, sampleRate = DEFAULT_SAMPLE_RATE) {
	return Math.round(maxPending * (1024 / sampleRate * 1e3));
}
/** Whitelists the stored value to {2, 4, 8, 16}; anything else becomes the default. */
function normalizeMaxPending(value) {
	return typeof value === "number" && ALLOWED_MAX_PENDING.includes(value) ? value : 4;
}
//#endregion
//#region src/lib/nativeBridgeTransport.ts
/**
* Manages the outbound input credit and the inbound processed-block buffer.
*
* The audio thread calls {@link sendInputBlock} for every render quantum it produces and
* {@link takeProcessedBlock} for every quantum it must emit. `pipelineDepth` blocks may be
* in flight (sent but not yet returned); exceeding it signals a stall (the buffer is
* absorbing too much RTT — raise the depth or this reports an overrun). When no processed
* block is ready, the transport reports an underrun so the caller can emit silence rather
* than block.
*/
var NativeBridgeBuffer = class {
	/** Max blocks awaiting a processed counterpart before we flag an overrun.
	*  Mutable so a host can raise/lower pipeline depth at runtime (a DAW-style
	*  buffer preset) without recreating the transport — see
	*  docs/studio-audio-processing-buffer-plan.md. */
	#maxInFlight;
	/** Inbound processed blocks, FIFO, matched by sequence. */
	#ready = [];
	/** Sequence numbers we have sent but not yet received back. */
	#inFlight = [];
	/** Ring of received blocks for exact-sequence matching against out-of-order arrival. */
	#pendingBySeq = /* @__PURE__ */ new Map();
	/** Monotonic counters. */
	#nextSendSeq = 0;
	#nextExpectSeq = 0;
	#lastOrder = 0;
	constructor(options = {}) {
		const depth = options.pipelineDepth ?? 4;
		this.#maxInFlight = Math.max(1, depth);
	}
	/** The next sequence number to send, and whether sending is allowed (credit available). */
	reserveSend() {
		if (this.#inFlight.length >= this.#maxInFlight) return {
			seq: this.#nextSendSeq,
			allowed: false
		};
		const seq = this.#nextSendSeq++;
		this.#inFlight.push(seq);
		return {
			seq,
			allowed: true
		};
	}
	/** Change the pipeline depth at runtime. Shrinking: sends are simply gated
	*  until in-flight count drains below the new cap (no discontinuity, in-flight
	*  blocks still resolve). Growing: immediate headroom. Bounded to ≥ 1. */
	setMaxInFlight(depth) {
		this.#maxInFlight = Math.max(1, Math.floor(depth));
	}
	/**
	* Record a processed block arriving from the host. `order` is the arrival order; when
	* blocks arrive in order relative to the send sequence we can release them immediately,
	* otherwise they wait for their missing predecessors. Returns the block to release now,
	* or null if it must wait / is already covered by a gap.
	*/
	onProcessedBlock(seq, block) {
		const full = {
			...block,
			seq,
			order: this.#lastOrder++
		};
		if (seq === this.#nextExpectSeq) {
			this.#consumeInFlight(seq);
			this.#nextExpectSeq++;
			this.#ready.push(full);
			this.#drainWaiting();
			return full;
		}
		if (seq > this.#nextExpectSeq) {
			this.#consumeInFlight(seq);
			this.#pendingBySeq.set(seq, full);
			return null;
		}
		return null;
	}
	/** Pop the next processed block the transport can emit, or null on underrun. */
	takeProcessedBlock() {
		return this.#ready.shift() ?? null;
	}
	/** How many blocks are currently presentable (non-blocking). */
	get readyCount() {
		return this.#ready.length;
	}
	/** Total blocks sent but not yet returned (credit in use). */
	get inFlightCount() {
		return this.#inFlight.length;
	}
	/** True when a send would be rejected (all credit consumed), signalling a pipeline stall. */
	get stalled() {
		return this.#inFlight.length >= this.#maxInFlight;
	}
	/** True when no processed block is immediately available. */
	get hasUnderrun() {
		return this.#ready.length === 0;
	}
	/** Reset to a clean state (e.g. after a reconnect). */
	reset() {
		this.#ready.length = 0;
		this.#inFlight.length = 0;
		this.#pendingBySeq.clear();
		this.#nextSendSeq = 0;
		this.#nextExpectSeq = 0;
		this.#lastOrder = 0;
	}
	#consumeInFlight(seq) {
		const i = this.#inFlight.indexOf(seq);
		if (i >= 0) this.#inFlight.splice(i, 1);
	}
	#drainWaiting() {
		for (;;) {
			const held = this.#pendingBySeq.get(this.#nextExpectSeq);
			if (!held) break;
			this.#pendingBySeq.delete(this.#nextExpectSeq);
			this.#nextExpectSeq++;
			this.#ready.push(held);
		}
	}
};
//#endregion
//#region src/lib/blockValidation.ts
function validateProcessedBlock(block, options) {
	const { expectedFrames, maxChannels = 2 } = options;
	if (block.framesPerChannel !== expectedFrames) return {
		ok: false,
		issue: "bad-frames"
	};
	if (!Number.isInteger(block.channels) || block.channels < 1 || block.channels > maxChannels) return {
		ok: false,
		issue: "bad-channels"
	};
	if (block.audio.length !== block.framesPerChannel * block.channels) return {
		ok: false,
		issue: "size-mismatch"
	};
	const buf = block.audio;
	for (let i = 0; i < buf.length; i++) {
		const sample = buf[i];
		if (!Number.isFinite(sample)) return {
			ok: false,
			issue: Number.isNaN(sample) ? "nan" : "overflow"
		};
	}
	return { ok: true };
}
/** The output slot of input block `seq` under a fixed depth: latency is
*  exactly `depth` blocks (= depth × 1024 frames) after capture. */
function releaseBlockIndex(seq, depth) {
	return seq + depth;
}
/** First free slot at or after `desired`, skipping every occupied slot —
*  the depth-change seam rule: pending backlog blocks keep their old
*  release slots (they drain at the old depth, seamless and contiguous),
*  and new blocks queue behind them at first-free — at exactly their
*  `seq + depth` offset once the backlog has drained. Self-stabilising:
*  in steady state the queue is empty and every block lands on its exact
*  fixed offset. */
function findFirstFreeSlot(desired, occupied) {
	let slot = desired;
	while (occupied.has(slot)) slot++;
	return slot;
}
/** Whether a block may be re-run again (budget: MAX_RERUNS per block, on
*  both the arrival-corruption path and the dead-man path). */
function canRerun(attemptsSoFar, maxReruns = 2) {
	return attemptsSoFar < maxReruns;
}
//#endregion
//#region src/worklets/native-plugin-bridge.worklet.ts
/** Blend the input block that fed a plugin block into its output sample (dry thru).
*  Instrument nodes mix the audio they receive into their output so stacked instruments
*  accumulate — each adds its own sound to everything upstream of it — instead of the
*  last instrument swallowing the chain audio (0-input plugins ignore what's fed to
*  them). The thru block is the input batch sent with the same block index as the
*  buffered plugin block, so it is sample-aligned with the (delayed) plugin output.
*  Extracted as a pure function so it can be unit-tested without an AudioWorkletGlobalScope. */
function mixThruSample(pluginSample, thruBlock, readOffset, channel) {
	if (!thruBlock) return pluginSample;
	const thruChannel = Math.min(channel, thruBlock.channels - 1);
	return pluginSample + (thruBlock.audio[readOffset * thruBlock.channels + thruChannel] ?? 0);
}
/** Frames over which to fade IN after a genuine underrun (real silence written
*  because no companion block was ready in time, followed by real audio
*  resuming). This is NOT applied at every normal block-to-block boundary —
*  consecutive companion blocks are contiguous samples of the same continuous
*  DSP stream (the companion's dedicated audio thread carries plugin state
*  across blocks), so crossfading between them mixes each sample with a
*  same-signal sample ~CROSSFADE_FRAMES in the past. For a sustained tone that
*  is comb-filtering/phase-cancellation, audible as a periodic crackle at the
*  block rate (1024 frames ≈ 21ms ≈ 47Hz) — this was a real regression
*  (worse the larger CROSSFADE_FRAMES is). Only a silence→audio transition is
*  a genuine discontinuity worth smoothing. 128 frames ≈ 2.67ms at 48kHz. */
var CROSSFADE_FRAMES = 128;
/** Frames per process batch sent to the companion. Accumulating
*  1024 frames (≈21.3ms at 48kHz) instead of firing per 128-frame
*  render quantum cuts the companion call rate from ~370/s to ~46/s,
*  reducing per-command protocol overhead (JSON, Base64, pipe I/O)
*  from ~37% of the companion's time to ~5%. */
var TARGET_BLOCK_FRAMES = 1024;
/** Live-MIDI queue cap (messages): 1024 three-byte messages. Bounds the
*  worklet's pending-live-note memory if the pipeline stalls (e.g. a long
*  host freeze). */
var LIVE_MIDI_CAP_MSGS = 1024;
/** Minimum separation, in frames, between two live messages for the SAME note
*  number. The companion places every message of one attachment at one sample
*  offset (main.mm addMidiEvents) and JUCE's MidiBuffer sorts by sample
*  position, so two same-note messages sharing an offset reach the plugin as an
*  ordered pair with a zero-frame gap — a note-off that closes its own note-on
*  instantly (silent note), or a re-trigger the synth cannot separate from the
*  note it replaces. 128 frames (one render quantum, 2.67 ms at 48 kHz) is the
*  smallest gap the drain can express, since offsets are quantum-granular. */
var MIN_NOTE_GATE_FRAMES = 128;
/** Accept a live-MIDI message arriving on the audio port (item 4, worklet
*  side). The worker relays main-thread liveMidi() over this channel; the
*  message joins `queue` and is attached to the next input block this worklet
*  sends. Returns true when the message was consumed. Pure + exported so the
*  regression (the worker relay being dropped by the audio-port handler) is
*  unit-testable. */
function queueLiveMidi(msg, queue) {
	if (msg.type !== "liveMidi" || !Array.isArray(msg.bytes)) return false;
	queue.push({
		bytes: [...msg.bytes],
		t: typeof msg.t === "number" ? msg.t : 0
	});
	if (queue.length > LIVE_MIDI_CAP_MSGS) queue.splice(0, queue.length - LIVE_MIDI_CAP_MSGS);
	return true;
}
/**
* FIXED-LOOKAHEAD PLUGIN PIPELINE (plan Decision 8).
*
* Latency is a literal constant per preset: every input block waits exactly
* `depth × 1024` frames before its processed result is released — 2/4/8/16 →
* 43/85/171/341 ms @ 48 kHz, idle or loaded. This replaces the old
* send-on-demand pace (whose idle latency was pinned by BUFFER_THRESHOLD on
* every preset — the shipped knob changed nothing at idle: the "no audible
* change" report).
*
*   capture → send → companion → validate → hold in slot → release exactly
*   `seq + depth` blocks after capture (the release SCHEDULE, not the
*   arrival time).
*
* Catch-and-rerun rides the hold window: every result is validated (NaN/Inf
* scan + structural check, ~µs/block) before it commits to its slot. A
* corrupt result is re-run — the SAME input block is re-sent to the companion
* (up to MAX_RERUNS) using the archived copy the input ring already keeps —
* and only if the deadline still cannot be met is silence released (never
* late, never desynced) and the corruption counter bumped. A dead-man sweep
* issues a preemptive rerun when a sent block's slot is RERUN_LEAD_BLOCKS
* from the head with no result yet, catching dropped/desynced WS responses.
*
* Depth changes are seamless for shrink (held blocks keep their slots; new
* blocks queue behind them at first-free and land on their exact offset once
* the backlog drains). Grow has a documented, bounded lead-in of silence —
* the pipeline can only ever be `oldDepth` blocks deep at the switch, so the
* extra slots have no content by construction (a DAW's buffer resize stutters
* for the same reason). The mix stays glued throughout — PDC re-solves to the
* new depth on the main thread.
*
* On transport stop the output slate is FLUSHED — up to `depth × 1024` frames
* of already-processed queued audio is dropped (the accepted stop-flush
* deviation) so a stop never leaves a long reverb-ish tail.
*/
var NativePluginBridgeProcessor = class extends AudioWorkletProcessor {
	/** Output slots (fixed-lookahead schedule): slot s plays block s−depth,
	*  i.e. block `seq` is released at slot `seq + depth`. One entry per
	*  committed, validated result. */
	slotMap = /* @__PURE__ */ new Map();
	/** seq → output slot for every input block sent but not yet resolved. */
	seqToSlot = /* @__PURE__ */ new Map();
	/** slot → seq (deadline/miss accounting at the playout head). */
	slotToSeq = /* @__PURE__ */ new Map();
	/** Every slot currently claimed (sent-but-pending OR holding content). */
	occupiedSlots = /* @__PURE__ */ new Set();
	/** Archived input per sent block — the rerun archive (input ring doubling
	*  as retry storage, no extra allocation) and the dry-thru source. Deleted
	*  when the block's slot is consumed, failed, or dropped. Bounded by the
	*  in-flight cap (≤ depth + a couple). */
	archivedInputs = /* @__PURE__ */ new Map();
	/** Rerun attempts consumed per sent block (arrival corruption + dead-man). */
	attempts = /* @__PURE__ */ new Map();
	/** Blocks with a rerun request in flight (their responses bypass the
	*  normal arrival path — the original already consumed the bridge credit). */
	rerunPending = /* @__PURE__ */ new Set();
	/** Corrupted blocks whose reruns also failed → released as silence. */
	corruptionCount = 0;
	/** Rerun requests actually issued (repairs attempted). */
	rerunCount = 0;
	/** Grid re-anchors performed (GUI-open wedge recovery, 2026-08-17): a
	*  block arrived at a live slot behind the head after a host stall, and
	*  the playout grid was re-synced at it instead of dropping (silence). */
	reanchorCount = 0;
	/** Stats throttle: report at most once per second while changing. */
	lastStatsAt = 0;
	readOffset = 0;
	stopped = false;
	/** Credit + in-flight gate for the audio leg. With fixed lookahead the
	*  gate means "ring depth" — at most `depth` blocks in flight — and stays
	*  load-bearing (it is what keeps the slot schedule bounded). */
	bridge;
	/** Pending live-MIDI messages (item 4): posted via {type:'liveMidi'} by the
	*  worker (fast path from the main thread), attached to the next input block
	*  this worklet sends. The host merges them into that block's events before
	*  processing — live notes ride the non-blocking process leg end to end,
	*  with no separate command, no message-thread hop, no batching timers. */
	liveMidiQueue = [];
	/** Live-MIDI attachment slots, each carrying its sample offset measured from
	*  the start of the block currently under accumulation. Draining per render
	*  quantum — not once per block send — spreads a short note's noteOn/noteOff
	*  by their arrival times: a ≤10ms note lands ~480 frames apart inside one
	*  block instead of collapsing to the same sample (a zero-length gate most
	*  plugins never sound — the ~10ms-note bug).
	*
	*  Offsets are NOT capped at TARGET_BLOCK_FRAMES. An entry pushed past the
	*  block end by the ordering rules below stays here with an offset ≥ 1024 and
	*  is re-based by −1024 on each send, so it rides the NEXT block at its true
	*  relative position. Consecutive sends are consecutive blocks on the playout
	*  grid, so "1024 + x in this block" is exactly "x in the next one". */
	liveAttachments = [];
	/** Last offset placed for each note number, in the same block-relative space
	*  as `liveAttachments` (so it is re-based on every send alongside them).
	*  Enforces MIN_NOTE_GATE_FRAMES between successive messages for one note. */
	liveNoteCursor = /* @__PURE__ */ new Map();
	/** Highest offset placed so far, same space. Keeps the delivered stream in
	*  posting order: the gate rule only ever pushes an entry LATER, which
	*  without this could sort it behind an entry that was posted after it. */
	liveOrderCursor = 0;
	/** True for instrument nodes: the audio this node receives is mixed into its
	*  output (dry thru) alongside the plugin's processed audio, so stacked
	*  instruments blend together. Set via processorOptions.thruInput by
	*  buildNativePluginNode — instruments pass it, effects do not (an effect's
	*  plugin output already carries the processed input; adding thru would
	*  double it). */
	thruInput;
	/** Pipeline depth applied to NEW sends (ring depth under Decision 8 — the
	*  fixed lookahead). Boots from processorOptions.maxPending; runtime changes
	*  arrive as {type:'setMaxPending'} messages. Blocks already in flight keep
	*  their old slots (the seamless-trim seam rule). */
	slotDepth;
	/** True once setAudioPort has been received — the worklet must not send input
	*  requests before this, because early messages fall back to this.port (main
	*  thread) where nobody handles them, incrementing pendingRequests without
	*  ever getting a response, permanently deadlocking the pipeline. */
	portReady = false;
	/** True while the worklet is currently writing silence because no companion
	*  block is buffered (a genuine underrun). Used to gate the crossfade so it
	*  only fires on real silence→audio recovery, never on ordinary contiguous
	*  block-to-block handoffs (see CROSSFADE_FRAMES doc). */
	wasUnderrun = false;
	/** True while the device power button is off: the worklet stops streaming
	*  input to the companion (the plugin goes silent — no processing, held
	*  voices die) and writes the dry input straight through so stacked
	*  instruments keep blending, mirroring the unity passthrough built-in
	*  instruments keep when bypassed. Set via a {type:'bypass', bypass}
	*  message from buildNativePluginNode. */
	bypassed = false;
	accInput = new Float32Array(TARGET_BLOCK_FRAMES * 2);
	accFrames = 0;
	/** Number of 1024-frame input blocks posted to the worker so far. This is the
	*  web-side block index shared with the companion host (and the midi timing
	*  grid): the k-th posted input block ↔ k-th processed block ↔ k-th slot on
	*  the playout grid, which under fixed lookahead is `k + 1024 × depth` frames
	*  after capture. */
	sentBlockIndex = 0;
	/** The slot currently at the playout head (0-based). Advances one per block;
	*  a realtime clock — slots 0..depth−1 are the lead-in silence before the
	*  first captured block is released. */
	playedBlockIndex = 0;
	/** True until the playout anchor has been (re)published. Set on start and
	*  whenever silence is written (underrun or a deadline miss) — the playout
	*  grid shifts by the gap, so the anchor frame must be refreshed on
	*  recovery. */
	anchorDirty = true;
	/** Dedicated port for audio I/O that bypasses the main thread.
	*  Set via a {type:'setAudioPort', port} message from the main thread
	*  during initialisation. When unset, the worklet falls back to this.port. */
	audioPort = null;
	constructor(options) {
		super();
		this.slotDepth = normalizeMaxPending((options?.processorOptions)?.maxPending);
		this.bridge = new NativeBridgeBuffer({ pipelineDepth: this.slotDepth });
		this.thruInput = Boolean((options?.processorOptions)?.thruInput);
		this.port.onmessage = (event) => {
			const message = event.data;
			if (message.type === "setAudioPort" && message.port) {
				this.audioPort = message.port;
				this.portReady = true;
				this.audioPort.onmessage = (e) => {
					const m = e.data;
					if (queueLiveMidi(m, this.liveMidiQueue)) return;
					this.handleAudioMessage(m);
				};
				return;
			}
			if (message.type === "stop") {
				this.stopped = true;
				this.flushPipeline();
				this.bridge.reset();
				return;
			}
			if (message.type === "bypass") {
				this.bypassed = Boolean(message.bypass);
				if (this.bypassed) {
					this.flushPipeline();
					this.readOffset = 0;
					this.accFrames = 0;
				}
				this.anchorDirty = true;
				this.wasUnderrun = true;
				return;
			}
			if (queueLiveMidi(message, this.liveMidiQueue)) return;
			if (message.type === "setMaxPending") {
				this.slotDepth = normalizeMaxPending(message.value);
				this.bridge.setMaxInFlight(this.slotDepth);
				return;
			}
			if (message.type !== "audio" || !(message.audio instanceof ArrayBuffer)) return;
			this.handleAudioMessage(message);
		};
	}
	/** Drop every pending job and held slot (stop-flush / bypass power-off).
	*  Input blocks already SENT to the companion may still return — their
	*  responses drop on arrival via the stale-slot path. */
	flushPipeline() {
		this.slotMap.clear();
		this.seqToSlot.clear();
		this.slotToSeq.clear();
		this.occupiedSlots.clear();
		this.archivedInputs.clear();
		this.attempts.clear();
		this.rerunPending.clear();
		this.liveMidiQueue.length = 0;
		this.liveAttachments.length = 0;
		this.liveNoteCursor.clear();
		this.liveOrderCursor = 0;
	}
	/** Route an audio response arriving on either port. Shared by the dedicated
	*  audio port and the legacy this.port fallback. */
	handleAudioMessage(m) {
		if (m.type !== "audio" || !(m.audio instanceof ArrayBuffer)) return;
		const seq = typeof m.block === "number" ? m.block : this.sentBlockIndex - 1;
		this.bridge.onProcessedBlock(seq, {
			audio: /* @__PURE__ */ new Float32Array(0),
			framesPerChannel: typeof m.frames === "number" ? m.frames : 0,
			channels: Math.max(1, Math.min(2, typeof m.channels === "number" ? m.channels : 2)),
			latencySamples: typeof m.latency === "number" ? m.latency : 0
		});
		this.onProcessedResponse(seq, {
			audio: new Float32Array(m.audio),
			framesPerChannel: typeof m.frames === "number" ? m.frames : 0,
			channels: Math.max(1, Math.min(2, typeof m.channels === "number" ? m.channels : 2))
		});
	}
	/** Validate a processed response and commit it to its fixed slot, or rerun
	*  / fail it. The validation gate is what makes the hold window a retry
	*  opportunity: a corrupt block is re-processed from the archived input
	*  instead of being stitched into the output. */
	onProcessedResponse(seq, block) {
		if (this.bypassed) {
			this.dropJob(seq);
			return;
		}
		const slot = this.seqToSlot.get(seq);
		if (slot === void 0) {
			this.dropJob(seq);
			return;
		}
		if (slot < this.playedBlockIndex) {
			if (validateProcessedBlock(block, { expectedFrames: 1024 }).ok) this.reanchorGrid(seq, slot, block);
			else {
				this.corruptionCount++;
				this.dropJob(seq);
				this.reportStats();
			}
			return;
		}
		if (this.slotMap.has(slot)) {
			this.dropJob(seq);
			return;
		}
		if (validateProcessedBlock(block, { expectedFrames: 1024 }).ok) {
			this.placeBlock(seq, slot, block);
			return;
		}
		const attempts = (this.attempts.get(seq) ?? 0) + 1;
		this.attempts.set(seq, attempts);
		if (canRerun(attempts)) this.issueRerun(seq);
		else this.failJob(seq);
	}
	/** Commit a validated block to its scheduled output slot. */
	placeBlock(seq, slot, block) {
		this.slotMap.set(slot, {
			audio: block.audio,
			frames: block.framesPerChannel,
			channels: block.channels,
			seq
		});
		this.seqToSlot.delete(seq);
		this.slotToSeq.delete(slot);
		this.attempts.delete(seq);
		this.rerunPending.delete(seq);
	}
	/** A block has exhausted its retry budget: its slot will play as silence.
	*  Removes the job so the playout head doesn't double-count the miss, and
	*  arms the anchor/crossfade for the gap. */
	failJob(seq) {
		this.corruptionCount++;
		this.anchorDirty = true;
		this.wasUnderrun = true;
		this.dropJob(seq);
		this.reportStats();
	}
	/** Option B — grid-desync recovery (GUI-open wedge, 2026-08-17): a block
	*  whose slot is BEHIND the head proves the host stalled long enough for
	*  the timebase to outrun every placeable slot. Drop every live job parked
	*  behind this block (their slots are unreachable — the head already walked
	*  past them), park the head here, place the block, and let the built-in
	*  anchor/crossfade machinery smooth the seam. The fixed-latency ladder
	*  (slot == seq + depth) re-establishes naturally from this position:
	*  subsequent sends are born at seq+depth > head again. */
	reanchorGrid(seq, slot, block) {
		for (const [otherSlot, otherSeq] of [...this.slotToSeq]) if (otherSlot < slot) this.dropJob(otherSeq);
		this.playedBlockIndex = slot;
		this.readOffset = 0;
		this.wasUnderrun = true;
		this.anchorDirty = true;
		this.reanchorCount++;
		this.placeBlock(seq, slot, block);
		this.reportStats();
	}
	/** Remove every trace of a job (called on resolve, fail, drop, flush). */
	dropJob(seq) {
		const slot = this.seqToSlot.get(seq);
		if (slot !== void 0) {
			this.seqToSlot.delete(seq);
			this.slotToSeq.delete(slot);
			this.occupiedSlots.delete(slot);
		}
		this.archivedInputs.delete(seq);
		this.attempts.delete(seq);
		this.rerunPending.delete(seq);
	}
	/** Re-send the ARCHIVED input of block `seq` to the companion (a rerun:
	*  same input, re-processed). Rides the normal process command channel with
	*  a `rerun` flag — zero companion changes. The response arrives on the
	*  audio port; it is routed via rerunPending so it can never collide with
	*  the original response's bridge bookkeeping. */
	issueRerun(seq) {
		const archive = this.archivedInputs.get(seq);
		if (!archive) return;
		this.attempts.set(seq, (this.attempts.get(seq) ?? 0) + 1);
		this.rerunCount++;
		this.rerunPending.add(seq);
		const copy = new Float32Array(archive.audio);
		(this.audioPort ?? this.port).postMessage({
			type: "input",
			frames: archive.audio.length / archive.channels,
			channels: archive.channels,
			audio: copy.buffer,
			block: seq,
			rerun: true
		}, [copy.buffer]);
		this.reportStats();
	}
	/** Deadline / health telemetry to the main thread (surfaced in Settings).
	*  Throttled: posted on first nonzero value, then at most once per second
	*  while the counters move. In normal use nothing is ever posted. */
	reportStats() {
		const now = currentTime;
		if (this.lastStatsAt !== 0 && now - this.lastStatsAt < 1) return;
		this.lastStatsAt = now;
		this.port.postMessage({
			type: "stats",
			rerunCount: this.rerunCount,
			corruptionCount: this.corruptionCount,
			reanchorCount: this.reanchorCount
		});
	}
	process(inputs, outputs) {
		if (this.stopped) return false;
		const output = outputs[0];
		const frames = output[0]?.length ?? 128;
		const input = inputs[0] ?? [];
		const inputChannels = Math.max(1, Math.min(2, input.length || 2));
		if (this.bypassed) {
			for (let frame = 0; frame < frames; frame++) for (let channel = 0; channel < output.length; channel++) output[channel][frame] = input[channel]?.[frame] ?? 0;
			return true;
		}
		if (this.portReady && this.slotToSeq.size > 0) for (const [slot, seq] of this.slotToSeq) {
			if (slot <= this.playedBlockIndex) continue;
			if (slot - this.playedBlockIndex > 2) continue;
			if (this.slotMap.has(slot)) continue;
			if (this.rerunPending.has(seq)) continue;
			if (!canRerun(this.attempts.get(seq) ?? 0)) continue;
			this.issueRerun(seq);
		}
		if (this.accFrames < TARGET_BLOCK_FRAMES && this.liveMidiQueue.length) {
			const entries = this.liveMidiQueue.splice(0);
			let shift = 0;
			for (const e of entries) {
				const delta = e.t > 0 ? Math.round((e.t - currentTime) * sampleRate) : 0;
				if (delta < shift) shift = delta;
			}
			for (const e of entries) {
				const delta = e.t > 0 ? Math.round((e.t - currentTime) * sampleRate) : 0;
				let offset = Math.max(this.accFrames + delta - shift, this.liveOrderCursor);
				const bytes = e.bytes;
				for (let i = 0; i + 2 < bytes.length; i += 3) {
					const status = bytes[i] & 240;
					if (status !== 128 && status !== 144) continue;
					const previous = this.liveNoteCursor.get(bytes[i + 1]);
					if (previous !== void 0 && offset < previous + MIN_NOTE_GATE_FRAMES) offset = previous + MIN_NOTE_GATE_FRAMES;
				}
				for (let i = 0; i + 2 < bytes.length; i += 3) {
					const status = bytes[i] & 240;
					if (status === 128 || status === 144) this.liveNoteCursor.set(bytes[i + 1], offset);
				}
				this.liveOrderCursor = offset;
				this.liveAttachments.push({
					bytes,
					offset
				});
			}
			if (this.liveAttachments.length > LIVE_MIDI_CAP_MSGS) this.liveAttachments.splice(0, this.liveAttachments.length - LIVE_MIDI_CAP_MSGS);
		}
		if (this.accFrames < TARGET_BLOCK_FRAMES) {
			const writeOffset = this.accFrames * inputChannels;
			const maxWrite = Math.min(frames, TARGET_BLOCK_FRAMES - this.accFrames);
			for (let frame = 0; frame < maxWrite; frame++) for (let channel = 0; channel < inputChannels; channel++) this.accInput[writeOffset + frame * inputChannels + channel] = input[channel]?.[frame] ?? 0;
			this.accFrames += maxWrite;
		}
		if (this.accFrames >= TARGET_BLOCK_FRAMES && this.portReady) {
			const { allowed } = this.bridge.reserveSend();
			if (allowed) {
				const seq = this.sentBlockIndex;
				const slot = findFirstFreeSlot(releaseBlockIndex(seq, this.slotDepth), this.occupiedSlots);
				const sendAudio = this.accInput.slice(0, this.accFrames * inputChannels);
				this.archivedInputs.set(seq, {
					audio: new Float32Array(sendAudio),
					channels: inputChannels
				});
				this.seqToSlot.set(seq, slot);
				this.slotToSeq.set(slot, seq);
				this.occupiedSlots.add(slot);
				let liveMidi;
				if (this.liveAttachments.length) {
					const events = this.liveAttachments.filter((a) => a.offset < TARGET_BLOCK_FRAMES);
					if (events.length) liveMidi = { events };
				}
				this.rebaseLiveOffsets();
				(this.audioPort ?? this.port).postMessage({
					type: "input",
					frames: this.accFrames,
					channels: inputChannels,
					audio: sendAudio.buffer,
					block: seq,
					...liveMidi ? { liveMidi } : {}
				}, [sendAudio.buffer]);
				this.sentBlockIndex++;
				this.accFrames = 0;
			}
		}
		for (let frame = 0; frame < frames; frame++) {
			let entry = this.slotMap.get(this.playedBlockIndex);
			while (entry && this.readOffset >= entry.frames) {
				this.consumeSlot(this.playedBlockIndex, entry);
				this.playedBlockIndex++;
				this.readOffset = 0;
				entry = this.slotMap.get(this.playedBlockIndex);
			}
			if (!entry) {
				const missed = this.slotToSeq.get(this.playedBlockIndex);
				if (missed !== void 0) {
					this.corruptionCount++;
					this.anchorDirty = true;
					this.wasUnderrun = true;
					this.dropJob(missed);
					this.reportStats();
				}
				for (const channel of output) channel[frame] = 0;
			} else {
				if (this.anchorDirty) {
					this.anchorDirty = false;
					(this.audioPort ?? this.port).postMessage({
						type: "anchor",
						block: entry.seq,
						frame: currentFrame + frame - this.readOffset
					});
				}
				const inCrossfade = this.wasUnderrun && this.readOffset < CROSSFADE_FRAMES;
				for (let channel = 0; channel < output.length; channel++) {
					const sourceChannel = Math.min(channel, entry.channels - 1);
					let currentSample = entry.audio[this.readOffset * entry.channels + sourceChannel] ?? 0;
					if (this.thruInput) currentSample = mixThruSample(currentSample, this.archivedInputs.get(entry.seq), this.readOffset, channel);
					if (inCrossfade) {
						const fadeIn = this.readOffset / CROSSFADE_FRAMES;
						output[channel][frame] = currentSample * fadeIn;
					} else output[channel][frame] = currentSample;
				}
			}
			this.readOffset++;
			if (this.readOffset >= TARGET_BLOCK_FRAMES) {
				const spent = this.slotMap.get(this.playedBlockIndex);
				if (spent) this.consumeSlot(this.playedBlockIndex, spent);
				this.readOffset = 0;
				this.playedBlockIndex++;
			}
			if (this.wasUnderrun && this.readOffset >= CROSSFADE_FRAMES) this.wasUnderrun = false;
		}
		return true;
	}
	/** Move the live-MIDI placement space forward by one block, after the block
	*  under accumulation has been sent. Attachments that fit in the block just
	*  sent are gone (they shipped with it); everything else — the spill, and the
	*  two cursors that ordered it — is re-based by −TARGET_BLOCK_FRAMES so it is
	*  measured from the start of the block now under accumulation. Cursors older
	*  than one whole block are dropped: they can no longer constrain anything. */
	rebaseLiveOffsets() {
		this.liveAttachments = this.liveAttachments.filter((a) => a.offset >= TARGET_BLOCK_FRAMES).map((a) => ({
			bytes: a.bytes,
			offset: a.offset - TARGET_BLOCK_FRAMES
		}));
		for (const [note, offset] of this.liveNoteCursor) {
			const next = offset - TARGET_BLOCK_FRAMES;
			if (next <= -1024) this.liveNoteCursor.delete(note);
			else this.liveNoteCursor.set(note, next);
		}
		this.liveOrderCursor = Math.max(0, this.liveOrderCursor - TARGET_BLOCK_FRAMES);
	}
	/** A slot's block has fully played: free its maps and its archived input. */
	consumeSlot(slot, entry) {
		this.slotMap.delete(slot);
		this.occupiedSlots.delete(slot);
		this.archivedInputs.delete(entry.seq);
		this.attempts.delete(entry.seq);
		this.rerunPending.delete(entry.seq);
	}
};
registerProcessor("native-plugin-bridge", NativePluginBridgeProcessor);
//#endregion
export { queueLiveMidi };
