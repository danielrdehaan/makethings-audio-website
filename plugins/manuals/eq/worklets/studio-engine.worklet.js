var KernelFault = {
	None: 0,
	InvalidPrepare: 1,
	StaleGeneration: 2,
	InvalidQuantum: 3,
	RenderFrameRegression: 4,
	RenderFrameGap: 5,
	EngineFrameOverflow: 6,
	PoolExhausted: 7
};
/**
* Allocation-free state transitions used by the central worklet callback. Control-plane callers
* may read the public scalar fields, but only these methods mutate render progression.
*/
var StudioKernelState = class {
	lifecycle = "idle";
	generation = -1;
	engineFrame = 0;
	maxQuantum = 0;
	renderCount = 0;
	silenceCount = 0;
	faultCount = 0;
	faultCode = KernelFault.None;
	lastRenderFrame = -1;
	lastFrameCount = 0;
	renderFrameGapCount = 0;
	renderFrameRegressionCount = 0;
	lastRegressionRenderFrame = -1;
	lastRegressionExpectedFrame = -1;
	latestObservedQuantum = 0;
	observedQuantumCount = 0;
	observedQuanta = /* @__PURE__ */ new Int32Array(8);
	prepare(preparation) {
		if (this.lifecycle === "stopped") return false;
		if (!(Number.isSafeInteger(preparation.generation) && preparation.generation >= 0 && Number.isSafeInteger(preparation.startFrame) && preparation.startFrame >= 0 && Number.isInteger(preparation.maxQuantum) && preparation.maxQuantum > 0 && preparation.maxQuantum <= 65536)) return this.fail(KernelFault.InvalidPrepare);
		if (preparation.generation <= this.generation) return this.fail(KernelFault.StaleGeneration);
		this.generation = preparation.generation;
		this.engineFrame = preparation.startFrame;
		this.maxQuantum = preparation.maxQuantum;
		this.lastRenderFrame = -1;
		this.lastFrameCount = 0;
		this.faultCode = KernelFault.None;
		this.lifecycle = "ready";
		return true;
	}
	/** Returns true only when this quantum may execute audible work. */
	beginRender(renderFrame, frameCount) {
		this.latestObservedQuantum = 0;
		if (this.lifecycle !== "ready") {
			this.silenceCount++;
			return false;
		}
		if (!Number.isSafeInteger(renderFrame) || renderFrame < 0 || !Number.isInteger(frameCount) || frameCount <= 0 || frameCount > this.maxQuantum) {
			this.silenceCount++;
			return this.fail(KernelFault.InvalidQuantum);
		}
		if (this.lastRenderFrame >= 0) {
			const expected = this.lastRenderFrame + this.lastFrameCount;
			if (renderFrame < expected) {
				this.renderFrameRegressionCount++;
				this.lastRegressionRenderFrame = renderFrame;
				this.lastRegressionExpectedFrame = expected;
			} else if (renderFrame > expected) this.renderFrameGapCount++;
		}
		const nextEngineFrame = this.engineFrame + frameCount;
		if (!Number.isSafeInteger(nextEngineFrame)) {
			this.silenceCount++;
			return this.fail(KernelFault.EngineFrameOverflow);
		}
		this.observeQuantum(frameCount);
		this.lastRenderFrame = renderFrame;
		this.lastFrameCount = frameCount;
		this.engineFrame = nextEngineFrame;
		this.renderCount++;
		return true;
	}
	stop() {
		this.lifecycle = "stopped";
	}
	reportRuntimeFault(code) {
		this.fail(code);
	}
	advanceGeneration(generation) {
		if (!Number.isSafeInteger(generation) || generation <= this.generation) return this.fail(KernelFault.StaleGeneration);
		this.generation = generation;
		return true;
	}
	observeQuantum(frameCount) {
		for (let index = 0; index < this.observedQuantumCount; index++) if (this.observedQuanta[index] === frameCount) return;
		if (this.observedQuantumCount >= this.observedQuanta.length) return;
		this.observedQuanta[this.observedQuantumCount++] = frameCount;
		this.latestObservedQuantum = frameCount;
	}
	fail(code) {
		this.lifecycle = "faulted";
		this.faultCode = code;
		this.faultCount++;
		return false;
	}
};
//#endregion
//#region src/worklets/studioEngine/fixedBufferPool.ts
/** Fixed planar float buffers. Construction is control-plane only; acquire/release never allocate. */
var FixedAudioBufferPool = class {
	capacity;
	channels;
	maxFrames;
	buffers;
	available;
	availableCount;
	exhaustionCount = 0;
	constructor(capacity, channels, maxFrames) {
		if (!Number.isInteger(capacity) || capacity < 0 || !Number.isInteger(channels) || channels <= 0 || !Number.isInteger(maxFrames) || maxFrames <= 0) throw new RangeError("FixedAudioBufferPool requires bounded positive dimensions.");
		this.capacity = capacity;
		this.channels = channels;
		this.maxFrames = maxFrames;
		this.buffers = Array.from({ length: capacity }, () => Array.from({ length: channels }, () => new Float32Array(maxFrames)));
		this.available = new Int32Array(capacity);
		for (let index = 0; index < capacity; index++) this.available[index] = capacity - index - 1;
		this.availableCount = capacity;
	}
	acquire() {
		if (this.availableCount === 0) {
			this.exhaustionCount++;
			return -1;
		}
		return this.available[--this.availableCount];
	}
	release(bufferIndex) {
		if (bufferIndex < 0 || bufferIndex >= this.capacity || this.availableCount >= this.capacity) return;
		this.available[this.availableCount++] = bufferIndex;
	}
};
//#endregion
//#region src/worklets/studioEngine/minimalExecutor.ts
/** Prepared source -> gain -> output program. All callback working storage comes from `pool`. */
var MinimalGraphExecutor = class {
	pool;
	program = null;
	poolFaultCount = 0;
	constructor(poolCapacity, channels, maxFrames) {
		this.pool = new FixedAudioBufferPool(poolCapacity, channels, maxFrames);
	}
	configure(program) {
		if (program.sourceChannels.length !== this.pool.channels || !Number.isFinite(program.gainFrom) || !Number.isFinite(program.gainTo) || !Number.isSafeInteger(program.rampStartFrame) || program.rampStartFrame < 0 || !Number.isSafeInteger(program.rampEndFrame) || program.rampEndFrame < program.rampStartFrame) return false;
		for (let channel = 0; channel < program.sourceChannels.length; channel++) if (program.sourceChannels[channel].length === 0) return false;
		this.program = program;
		return true;
	}
	/** Returns false with untouched caller output when the pool cannot supply both planned slots. */
	process(output, startFrame, frameCount) {
		const program = this.program;
		if (!program || frameCount > this.pool.maxFrames || output.length < this.pool.channels) return false;
		const sourceIndex = this.pool.acquire();
		if (sourceIndex < 0) {
			this.poolFaultCount++;
			return false;
		}
		const gainIndex = this.pool.acquire();
		if (gainIndex < 0) {
			this.pool.release(sourceIndex);
			this.poolFaultCount++;
			return false;
		}
		const sourceBuffer = this.pool.buffers[sourceIndex];
		const gainBuffer = this.pool.buffers[gainIndex];
		for (let channel = 0; channel < this.pool.channels; channel++) {
			const fixture = program.sourceChannels[channel];
			const preparedSource = sourceBuffer[channel];
			const preparedGain = gainBuffer[channel];
			const destination = output[channel];
			for (let offset = 0; offset < frameCount; offset++) {
				const absoluteFrame = startFrame + offset;
				preparedSource[offset] = fixture[absoluteFrame % fixture.length];
				const gain = gainAtFrame(program, absoluteFrame);
				preparedGain[offset] = Math.fround(preparedSource[offset] * gain);
				destination[offset] = preparedGain[offset];
			}
		}
		this.pool.release(gainIndex);
		this.pool.release(sourceIndex);
		return true;
	}
};
function gainAtFrame(program, frame) {
	if (program.rampEndFrame === program.rampStartFrame || frame <= program.rampStartFrame) return program.gainFrom;
	if (frame >= program.rampEndFrame) return program.gainTo;
	const progress = (frame - program.rampStartFrame) / (program.rampEndFrame - program.rampStartFrame);
	return program.gainFrom + (program.gainTo - program.gainFrom) * progress;
}
//#endregion
//#region src/worklets/studioEngine/snapshotSwap.ts
var SnapshotSwapController = class {
	active = null;
	pending = null;
	staleCommandCount = 0;
	staleResultCount = 0;
	invalidSnapshotCount = 0;
	processorStateReuseCount = 0;
	stage(snapshot, sourceChannels, minimumGeneration = -1) {
		const validated = validateMinimalSnapshot(snapshot, sourceChannels);
		const mixerSnapshot = sourceChannels.length === 0 && validateMixerSnapshotBoundary(snapshot);
		if (!validated && !mixerSnapshot) {
			this.invalidSnapshotCount++;
			return false;
		}
		const newest = this.pending?.snapshot ?? this.active?.snapshot;
		if (snapshot.generation < minimumGeneration || newest && (snapshot.generation < newest.generation || snapshot.generation === newest.generation && snapshot.graphRevision <= newest.graphRevision)) {
			this.staleCommandCount++;
			return false;
		}
		const compatible = !!validated && this.active?.gainNodeId === validated.gainNodeId && this.active.executor !== null && this.active.executor.pool.channels === sourceChannels.length && this.active.executor.pool.maxFrames === snapshot.maxQuantum;
		const executor = validated ? compatible ? this.active.executor : new MinimalGraphExecutor(snapshot.capacities.maxAudioBuffers, sourceChannels.length, snapshot.maxQuantum) : null;
		if (validated && !compatible && !executor.configure(validated.program)) {
			this.invalidSnapshotCount++;
			return false;
		}
		this.pending = {
			snapshot,
			gainNodeId: validated?.gainNodeId ?? null,
			program: validated?.program ?? null,
			executor,
			reusesProcessorState: compatible
		};
		return true;
	}
	/** Called exactly once at the start of a render callback. */
	swapAtRenderBoundary() {
		const pending = this.pending;
		if (!pending) return null;
		if (pending.reusesProcessorState) {
			pending.executor.configure(pending.program);
			this.processorStateReuseCount++;
		}
		this.active = pending;
		this.pending = null;
		return pending;
	}
	applyGainCommand(command) {
		const active = this.active;
		if (!active || command.generation !== active.snapshot.generation || command.graphRevision !== active.snapshot.graphRevision || !Number.isFinite(command.gainFrom) || !Number.isFinite(command.gainTo) || !Number.isSafeInteger(command.rampStartFrame) || command.rampStartFrame < 0 || !Number.isSafeInteger(command.rampEndFrame) || command.rampEndFrame < command.rampStartFrame) {
			this.staleCommandCount++;
			return false;
		}
		if (!active.executor || !active.program) {
			this.staleCommandCount++;
			return false;
		}
		return active.executor.configure({
			sourceChannels: active.program.sourceChannels,
			gainFrom: command.gainFrom,
			gainTo: command.gainTo,
			rampStartFrame: command.rampStartFrame,
			rampEndFrame: command.rampEndFrame
		});
	}
	acceptResult(generation, graphRevision) {
		const active = this.active;
		if (!active || generation !== active.snapshot.generation || graphRevision !== active.snapshot.graphRevision) {
			this.staleResultCount++;
			return false;
		}
		return true;
	}
};
function validateMixerSnapshotBoundary(snapshot) {
	return !!snapshot && Number.isSafeInteger(snapshot.generation) && snapshot.generation >= 0 && Number.isInteger(snapshot.graphRevision) && snapshot.graphRevision >= 0 && Number.isInteger(snapshot.maxQuantum) && snapshot.maxQuantum > 0 && snapshot.maxQuantum <= 16384 && snapshot.nodes.length > 0 && snapshot.nodes.length <= snapshot.capacities.maxNodes && snapshot.edges.length <= snapshot.capacities.maxEdges && snapshot.stages.length > 0 && snapshot.nodes.some((node) => node.kind === "source") && snapshot.nodes.some((node) => node.kind === "output");
}
function validateMinimalSnapshot(snapshot, sourceChannels) {
	if (!snapshot || !Number.isSafeInteger(snapshot.generation) || !Number.isInteger(snapshot.graphRevision) || !Number.isInteger(snapshot.maxQuantum) || snapshot.maxQuantum <= 0 || sourceChannels.length < 1 || sourceChannels.length > 2 || snapshot.nodes.length !== 3 || snapshot.edges.length !== 2 || snapshot.stages.length !== 3 || snapshot.capacities.maxAudioBuffers < 2) return null;
	const source = snapshot.nodes.find((node) => node.kind === "source");
	const gain = snapshot.nodes.find((node) => node.kind === "processor");
	const output = snapshot.nodes.find((node) => node.kind === "output");
	if (!source || !gain || !output) return null;
	const first = snapshot.edges.find((edge) => edge.kind === "audio" && edge.sourceNodeId === source.nodeId && edge.targetNodeId === gain.nodeId);
	const second = snapshot.edges.find((edge) => edge.kind === "audio" && edge.sourceNodeId === gain.nodeId && edge.targetNodeId === output.nodeId);
	const baseline = gain.parameterBaselines.find((parameter) => parameter.parameterId === "gain");
	if (!first || !second || !baseline || !Number.isFinite(baseline.value)) return null;
	for (let channel = 0; channel < sourceChannels.length; channel++) if (!(sourceChannels[channel] instanceof Float32Array) || sourceChannels[channel].length === 0) return null;
	return {
		gainNodeId: gain.nodeId,
		program: {
			sourceChannels,
			gainFrom: baseline.value,
			gainTo: baseline.value,
			rampStartFrame: 0,
			rampEndFrame: 0
		}
	};
}
//#endregion
//#region src/worklets/studioEngine/transportState.ts
var validFrame = (value) => Number.isSafeInteger(value) && value >= 0;
/** Musical transport owned by the render kernel. Commands are staged on the control thread and
* become effective only when `beginBoundary` is called at the start of a render callback. */
var FrameTransportState = class {
	generation;
	mode = "stopped";
	projectFrame = 0;
	loopStartFrame = 0;
	loopEndFrame = 0;
	loopEnabled = false;
	rejectedCommandCount = 0;
	supersededCommandCount = 0;
	/** Commands applied at a boundary. A main thread that must sequence two commands waits on this. */
	appliedCommandCount = 0;
	pending = null;
	resumeMode = "stopped";
	boundary;
	constructor(generation) {
		if (!validFrame(generation)) throw new RangeError("transport generation must be a non-negative safe integer");
		this.generation = generation;
		this.boundary = {
			generation,
			mode: "stopped",
			engineFrame: 0,
			projectFrame: 0,
			frameCount: 0,
			playing: false,
			recording: false,
			looping: false,
			discontinuity: "none"
		};
	}
	stage(command) {
		if (!this.validate(command)) {
			this.rejectedCommandCount++;
			return false;
		}
		if (this.pending) this.supersededCommandCount++;
		this.pending = command;
		return true;
	}
	beginBoundary(engineFrame, frameCount) {
		if (!validFrame(engineFrame) || !Number.isInteger(frameCount) || frameCount <= 0) throw new RangeError("transport boundary must use a safe engine frame and positive frame count");
		let discontinuity = "none";
		const command = this.pending;
		if (command && command.intendedFrame <= engineFrame) {
			this.pending = null;
			this.appliedCommandCount++;
			switch (command.kind) {
				case "play":
					this.mode = this.loopEnabled ? "looping" : "playing";
					break;
				case "record":
					this.mode = "recording";
					break;
				case "stop":
					this.mode = "stopped";
					this.projectFrame = 0;
					this.generation++;
					discontinuity = "stop";
					break;
				case "seek": {
					const resume = this.mode === "recording" ? "recording" : this.mode === "stopped" ? "stopped" : this.loopEnabled ? "looping" : "playing";
					this.mode = "seeking";
					this.projectFrame = command.projectFrame;
					this.generation++;
					discontinuity = "seek";
					this.mode = resume;
					break;
				}
				case "setLoop":
					this.loopEnabled = command.enabled;
					this.loopStartFrame = command.startFrame;
					this.loopEndFrame = command.endFrame;
					if (this.mode === "playing" && command.enabled) this.mode = "looping";
					if (this.mode === "looping" && !command.enabled) this.mode = "playing";
					break;
				case "suspend":
					if (this.mode !== "suspended") {
						this.resumeMode = this.mode === "recording" ? "recording" : this.mode === "looping" ? "looping" : this.mode === "playing" ? "playing" : "stopped";
						this.mode = "suspended";
					}
					break;
				case "resume": if (this.mode === "suspended") {
					this.mode = this.resumeMode;
					this.generation++;
					discontinuity = "resume";
				}
			}
		}
		const startProjectFrame = this.projectFrame;
		const advances = this.mode === "playing" || this.mode === "recording" || this.mode === "looping";
		if (advances) {
			const next = this.projectFrame + frameCount;
			if (!Number.isSafeInteger(next)) throw new RangeError("transport project frame overflow");
			this.projectFrame = next;
			if (this.loopEnabled && this.loopEndFrame > this.loopStartFrame && this.projectFrame >= this.loopEndFrame) {
				const loopLength = this.loopEndFrame - this.loopStartFrame;
				this.projectFrame = this.loopStartFrame + (this.projectFrame - this.loopStartFrame) % loopLength;
				this.generation++;
				discontinuity = "loop";
			}
		}
		const boundary = this.boundary;
		boundary.generation = this.generation;
		boundary.mode = this.mode;
		boundary.engineFrame = engineFrame;
		boundary.projectFrame = startProjectFrame;
		boundary.frameCount = frameCount;
		boundary.playing = advances;
		boundary.recording = this.mode === "recording";
		boundary.looping = this.loopEnabled;
		boundary.discontinuity = discontinuity;
		return boundary;
	}
	validate(command) {
		if (!command || !validFrame(command.intendedFrame)) return false;
		if (command.kind === "seek") return validFrame(command.projectFrame);
		if (command.kind === "setLoop") return validFrame(command.startFrame) && validFrame(command.endFrame) && (!command.enabled || command.endFrame > command.startFrame);
		return true;
	}
};
//#endregion
//#region src/lib/studioEngine/contracts/mediaPages.ts
function validatePreparedMediaPage(page) {
	if (!page || !page.contentId || !page.pageId || !Number.isInteger(page.revision) || page.revision < 0 || !Number.isSafeInteger(page.startFrame) || page.startFrame < 0 || !Number.isSafeInteger(page.endFrame) || page.endFrame <= page.startFrame || page.channelCount !== 1 && page.channelCount !== 2 || page.layout !== (page.channelCount === 1 ? "mono" : "stereo") || !Number.isFinite(page.sampleRate) || page.sampleRate <= 0 || page.channels.length !== page.channelCount) return false;
	const frames = page.endFrame - page.startFrame;
	return page.channels.every((channel) => channel instanceof Float32Array && channel.length === frames);
}
function validatePreparedSampleManifest(manifest) {
	if (!manifest || !manifest.manifestId || !manifest.contentId || !manifest.sourceRevision || manifest.manifestId !== preparedSampleManifestId(manifest.contentId, manifest.sourceRevision, manifest.mediaRevision) || !Number.isInteger(manifest.mediaRevision) || manifest.mediaRevision < 0 || !Number.isFinite(manifest.sampleRate) || manifest.sampleRate <= 0 || manifest.channelCount !== 1 && manifest.channelCount !== 2 || manifest.layout !== (manifest.channelCount === 1 ? "mono" : "stereo") || !Number.isSafeInteger(manifest.totalFrames) || manifest.totalFrames < 1 || !Number.isInteger(manifest.pageFrames) || manifest.pageFrames < 1 || !Number.isInteger(manifest.pageCount) || manifest.pageCount < 1 || manifest.pageCount > 65536 || manifest.pageCount !== Math.ceil(manifest.totalFrames / manifest.pageFrames) || manifest.pageIds.length !== manifest.pageCount || manifest.projections.length > 256) return false;
	for (let index = 0; index < manifest.pageCount; index++) {
		const start = index * manifest.pageFrames;
		const end = Math.min(manifest.totalFrames, start + manifest.pageFrames);
		if (manifest.pageIds[index] !== preparedSamplePageId(manifest.manifestId, index, start, end)) return false;
	}
	const projectionIds = /* @__PURE__ */ new Set();
	for (const projection of manifest.projections) {
		if (!validateProjection(projection, manifest.totalFrames) || projectionIds.has(projection.projectionId)) return false;
		projectionIds.add(projection.projectionId);
	}
	return true;
}
function validatePreparedSamplePage(page, manifest) {
	if (!validatePreparedMediaPage(page) || !validatePreparedSampleManifest(manifest) || page.manifestId !== manifest.manifestId || page.contentId !== manifest.contentId || page.sourceRevision !== manifest.sourceRevision || page.revision !== manifest.mediaRevision || page.sampleRate !== manifest.sampleRate || page.channelCount !== manifest.channelCount || page.layout !== manifest.layout || page.pageCount !== manifest.pageCount || !Number.isInteger(page.pageIndex) || page.pageIndex < 0 || page.pageIndex >= manifest.pageCount) return false;
	const start = page.pageIndex * manifest.pageFrames;
	const end = Math.min(manifest.totalFrames, start + manifest.pageFrames);
	return page.startFrame === start && page.endFrame === end && page.pageId === manifest.pageIds[page.pageIndex];
}
function preparedSampleManifestId(contentId, sourceRevision, mediaRevision) {
	return `${contentId}@${sourceRevision}#${mediaRevision}`;
}
function preparedSamplePageId(manifestId, pageIndex, startFrame, endFrame) {
	return `${manifestId}:${pageIndex}:${startFrame}-${endFrame}`;
}
function validateProjection(projection, totalFrames) {
	if (!projection?.projectionId || ![
		"classic",
		"one-shot",
		"slice"
	].includes(projection.mode) || !["trigger", "gate"].includes(projection.playMode) || !["forward", "reverse"].includes(projection.direction) || !["forward", "ping-pong"].includes(projection.loopStyle) || !boundedFrame(projection.regionStartFrame, totalFrames - 1) || !boundedFrame(projection.regionEndFrame, totalFrames) || projection.regionEndFrame <= projection.regionStartFrame || !boundedFrame(projection.loopStartFrame, projection.regionEndFrame - 1) || !boundedFrame(projection.loopEndFrame, projection.regionEndFrame) || projection.loopStartFrame < projection.regionStartFrame || projection.loopEndFrame <= projection.loopStartFrame || !boundedFrame(projection.loopCrossfadeFrames, projection.loopEndFrame - projection.loopStartFrame) || projection.slices.length > 128) return false;
	const ids = /* @__PURE__ */ new Set();
	for (const slice of projection.slices) {
		if (!slice.id || ids.has(slice.id) || !boundedFrame(slice.startFrame, totalFrames - 1) || !boundedFrame(slice.endFrame, totalFrames) || slice.endFrame <= slice.startFrame || slice.startFrame < projection.regionStartFrame || slice.endFrame > projection.regionEndFrame || !Number.isInteger(slice.rootPitch) || slice.rootPitch < 0 || slice.rootPitch > 127) return false;
		ids.add(slice.id);
	}
	return projection.mode === "slice" ? projection.slices.length > 0 : projection.slices.length === 0;
}
var boundedFrame = (value, maximum) => Number.isSafeInteger(value) && value >= 0 && value <= maximum;
/** Control messages populate this fixed-slot store outside `process()`. Reads only scan the fixed
* slot array and copy prepared PCM; a miss writes silence and never changes the requested frame. */
var RealtimeMediaPageStore = class {
	slots;
	manifests;
	missingPageCount = 0;
	/** I8.64 — what the last miss asked for, so a miss burst can be read as a page, not a count. */
	lastMissContentId = "";
	lastMissSourceFrame = -1;
	missingSampleFrameCount = 0;
	rejectedPageCount = 0;
	rejectedManifestCount = 0;
	manifestOverflowCount = 0;
	mediaMismatchCount = 0;
	evictionCount = 0;
	nextEviction = 0;
	capacity;
	manifestCapacity;
	constructor(capacity, manifestCapacity = 64) {
		this.capacity = capacity;
		this.manifestCapacity = manifestCapacity;
		if (!Number.isInteger(capacity) || capacity < 1 || capacity > 65536) throw new RangeError("media-page capacity must be 1..65536");
		if (!Number.isInteger(manifestCapacity) || manifestCapacity < 1 || manifestCapacity > 4096) throw new RangeError("media-manifest capacity must be 1..4096");
		this.slots = new Array(capacity).fill(null);
		this.manifests = new Array(manifestCapacity).fill(null);
	}
	publishManifest(manifest, generationRevision) {
		if (!validatePreparedSampleManifest(manifest) || manifest.mediaRevision !== generationRevision || manifest.pageCount > this.capacity) {
			this.rejectedManifestCount++;
			return false;
		}
		let empty = -1;
		for (let index = 0; index < this.manifests.length; index++) {
			const current = this.manifests[index];
			if (current?.manifest.manifestId === manifest.manifestId) {
				this.dropManifestPages(current);
				this.manifests[index] = {
					manifest,
					pageSlots: new Int32Array(manifest.pageCount).fill(-1)
				};
				return true;
			}
			if (current === null && empty < 0) empty = index;
		}
		if (empty < 0) {
			this.manifestOverflowCount++;
			return false;
		}
		this.manifests[empty] = {
			manifest,
			pageSlots: new Int32Array(manifest.pageCount).fill(-1)
		};
		return true;
	}
	publish(page, generationRevision) {
		const prepared = "manifestId" in page ? page : null;
		const manifestSlot = prepared ? this.findManifest(prepared.manifestId) : null;
		if (!validatePreparedMediaPage(page) || page.revision !== generationRevision || prepared && (!manifestSlot || !validatePreparedSamplePage(prepared, manifestSlot.manifest))) {
			this.rejectedPageCount++;
			return false;
		}
		for (let index = 0; index < this.slots.length; index++) {
			const current = this.slots[index];
			if (current?.pageId === page.pageId) {
				this.slots[index] = page;
				if (prepared) manifestSlot.pageSlots[prepared.pageIndex] = index;
				return true;
			}
			if (current === null) {
				this.slots[index] = page;
				if (prepared) manifestSlot.pageSlots[prepared.pageIndex] = index;
				return true;
			}
		}
		this.unlinkPageSlot(this.nextEviction);
		this.slots[this.nextEviction] = page;
		if (prepared) manifestSlot.pageSlots[prepared.pageIndex] = this.nextEviction;
		this.nextEviction = (this.nextEviction + 1) % this.slots.length;
		this.evictionCount++;
		return true;
	}
	resolveManifest(expected) {
		const manifest = this.findManifest(expected.manifestId)?.manifest;
		if (!manifest || manifest.contentId !== expected.contentId || manifest.sourceRevision !== expected.sourceRevision || manifest.mediaRevision !== expected.mediaRevision || manifest.sampleRate !== expected.sampleRate || manifest.channelCount !== expected.channelCount || manifest.layout !== expected.layout) {
			this.mediaMismatchCount++;
			return null;
		}
		return manifest;
	}
	/** Constant-time prepared sample lookup. A missing page returns zero while the caller advances
	* its authored source phase, so later available frames cannot shift in time. */
	readSample(manifestId, sourceFrame, channel) {
		const holder = this.findManifest(manifestId);
		const manifest = holder?.manifest;
		if (!holder || !manifest || !Number.isSafeInteger(sourceFrame) || sourceFrame < 0 || sourceFrame >= manifest.totalFrames || !Number.isInteger(channel) || channel < 0 || channel >= manifest.channelCount) {
			this.missingSampleFrameCount++;
			return 0;
		}
		const pageIndex = Math.floor(sourceFrame / manifest.pageFrames);
		const slotIndex = holder.pageSlots[pageIndex];
		const page = slotIndex >= 0 ? this.slots[slotIndex] : null;
		if (!page || page.manifestId !== manifestId || page.pageIndex !== pageIndex) {
			this.missingSampleFrameCount++;
			return 0;
		}
		const sample = page.channels[channel][sourceFrame - page.startFrame];
		return Number.isFinite(sample) ? sample : 0;
	}
	read(contentId, revision, sourceStartFrame, output, outputOffset, frameCount) {
		const end = sourceStartFrame + frameCount;
		let cursor = sourceStartFrame;
		let hops = 0;
		while (cursor < end) {
			const page = this.findPageAt(contentId, revision, cursor);
			if (!page || ++hops > 64) {
				for (let channel = 0; channel < output.length; channel++) output[channel].fill(0, outputOffset, outputOffset + frameCount);
				this.missingPageCount++;
				this.lastMissContentId = contentId;
				this.lastMissSourceFrame = cursor;
				return false;
			}
			cursor = Math.min(end, page.endFrame);
		}
		cursor = sourceStartFrame;
		while (cursor < end) {
			const page = this.findPageAt(contentId, revision, cursor);
			const segmentEnd = Math.min(end, page.endFrame);
			const pageOffset = cursor - page.startFrame;
			const destinationOffset = outputOffset + (cursor - sourceStartFrame);
			const length = segmentEnd - cursor;
			for (let channel = 0; channel < output.length; channel++) {
				const source = page.channels[Math.min(channel, page.channelCount - 1)];
				const destination = output[channel];
				for (let frame = 0; frame < length; frame++) destination[destinationOffset + frame] = source[pageOffset + frame];
			}
			cursor = segmentEnd;
		}
		return true;
	}
	/** The page holding `frame` for this content and revision, or `null`. A fixed scan of the slot array. */
	findPageAt(contentId, revision, frame) {
		for (let index = 0; index < this.slots.length; index++) {
			const candidate = this.slots[index];
			if (candidate && candidate.contentId === contentId && candidate.revision === revision && frame >= candidate.startFrame && frame < candidate.endFrame) return candidate;
		}
		return null;
	}
	discardRevision(revision) {
		for (let index = 0; index < this.slots.length; index++) if (this.slots[index]?.revision !== revision) {
			this.unlinkPageSlot(index);
			this.slots[index] = null;
		}
		for (let index = 0; index < this.manifests.length; index++) if (this.manifests[index]?.manifest.mediaRevision !== revision) this.manifests[index] = null;
	}
	clear() {
		for (let index = 0; index < this.slots.length; index++) this.slots[index] = null;
		for (let index = 0; index < this.manifests.length; index++) this.manifests[index] = null;
		this.nextEviction = 0;
	}
	/** Slots holding a page. What a supplier's residency model is a model OF. */
	get residentPageCount() {
		let count = 0;
		for (let index = 0; index < this.slots.length; index++) if (this.slots[index] !== null) count++;
		return count;
	}
	findManifest(manifestId) {
		for (let index = 0; index < this.manifests.length; index++) {
			const candidate = this.manifests[index];
			if (candidate?.manifest.manifestId === manifestId) return candidate;
		}
		return null;
	}
	dropManifestPages(holder) {
		for (let index = 0; index < holder.pageSlots.length; index++) {
			const slot = holder.pageSlots[index];
			if (slot >= 0) this.slots[slot] = null;
		}
	}
	unlinkPageSlot(slotIndex) {
		const page = this.slots[slotIndex];
		if (!page || !("manifestId" in page)) return;
		const holder = this.findManifest(page.manifestId);
		const pageIndex = page.pageIndex;
		if (holder && holder.pageSlots[pageIndex] === slotIndex) holder.pageSlots[pageIndex] = -1;
	}
};
function clampFadeBend(bend) {
	if (bend == null || !Number.isFinite(bend)) return 0;
	return Math.max(-1, Math.min(1, bend));
}
function shape(curve, amount) {
	if (curve === "eqpow") return Math.sin(amount * Math.PI / 2);
	if (curve === "exp") return amount * amount;
	return amount;
}
/**
* Gain of a fade at `amount` (0 = the silent end, 1 = full level). A fade-in's amount is its
* progress; a fade-out's is 1 − progress, so one bend bows both fades the same way. The bend is an
* exponent on the shape, 4^−bend: 0 leaves it untouched, ±1 is a quarter or a fourth power.
*/
function fadeGain$1(curve, bend, amount) {
	const base = shape(curve ?? "lin", Math.max(0, Math.min(1, amount)));
	const b = clampFadeBend(bend);
	return b === 0 ? base : Math.pow(base, Math.pow(4, -b));
}
//#endregion
//#region src/worklets/studioEngine/clipProjectExecutor.ts
var ClipProjectExecutor = class {
	scratch;
	invalidProjectCount = 0;
	pages;
	channels;
	maxQuantum;
	constructor(pages, channels, maxQuantum) {
		this.pages = pages;
		this.channels = channels;
		this.maxQuantum = maxQuantum;
		this.scratch = Array.from({ length: channels }, () => new Float32Array(maxQuantum));
	}
	process(project, output, projectFrame, frameCount) {
		if (project.commands.length > project.maxCommands || frameCount > this.maxQuantum || output.length < this.channels) {
			this.invalidProjectCount++;
			return false;
		}
		let complete = true;
		for (let index = 0; index < project.commands.length; index++) {
			const command = project.commands[index];
			const overlapStart = Math.max(projectFrame, command.timelineStartFrame);
			const overlapEnd = Math.min(projectFrame + frameCount, command.timelineEndFrame);
			if (overlapEnd <= overlapStart) continue;
			const length = overlapEnd - overlapStart;
			const outputOffset = overlapStart - projectFrame;
			const sourceFrame = command.sourceStartFrame + overlapStart - command.timelineStartFrame;
			if (!this.pages.read(command.contentId, command.mediaRevision, sourceFrame, this.scratch, 0, length)) {
				complete = false;
				continue;
			}
			const dc = command.dcOffset;
			for (let channel = 0; channel < this.channels; channel++) for (let frame = 0; frame < length; frame++) {
				const absolute = overlapStart + frame;
				const gain = command.gain * fadeGain(command, absolute);
				const sample = dc ? Math.fround(this.scratch[channel][frame] - dc[channel]) : this.scratch[channel][frame];
				output[channel][outputOffset + frame] += Math.fround(sample * gain);
			}
		}
		return complete;
	}
};
function fadeGain(command, frame) {
	const clipOffset = frame - command.clipStartFrame;
	const clipLength = command.clipEndFrame - command.clipStartFrame;
	let gain = 1;
	if (command.fadeInFrames > 0 && clipOffset < command.fadeInFrames) gain *= fadeGain$1(command.fadeInCurve, command.fadeInBend, clipOffset / command.fadeInFrames);
	const fadeOutStart = clipLength - command.fadeOutFrames;
	if (command.fadeOutFrames > 0 && clipOffset >= fadeOutStart) gain *= fadeGain$1(command.fadeOutCurve, command.fadeOutBend, (clipLength - clipOffset) / command.fadeOutFrames);
	const cf = command.containerFade;
	if (cf) {
		const fromStart = frame - cf.startFrame;
		if (cf.fadeInFrames > 0 && fromStart < cf.fadeInFrames) gain *= Math.max(0, fromStart) / cf.fadeInFrames;
		const toEnd = cf.endFrame - frame;
		if (cf.fadeOutFrames > 0 && toEnd < cf.fadeOutFrames) gain *= Math.max(0, toEnd) / cf.fadeOutFrames;
	}
	return gain;
}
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
/** The modulator settings `routings` move (each once): the key their routings name (modTargetKey), the modulator's
*  index and the param's (as stageModStructure stages them), for a host's telemetry (mod_modulator_param_unit). */
function modulatorParamTargets(modulators, routings) {
	const out = /* @__PURE__ */ new Map();
	for (const r of routings) {
		if (!r.on || r.target.kind !== "modulator") continue;
		const i = modulators.findIndex((m) => m.id === r.target.modulatorId);
		const key = r.target.key;
		const k = i < 0 ? -1 : MODULATOR_INFO[modulators[i].type].params.findIndex((p) => p.key === key && !p.options);
		if (k >= 0) out.set(modTargetKey(r.target), {
			key: modTargetKey(r.target),
			modulator: i,
			param: k
		});
	}
	return [...out.values()];
}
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
//#region src/lib/gmInstrument.ts
var GM_CHANNELS = 16;
var GM_DRUM_CHANNEL = 9;
[...Array.from({ length: GM_CHANNELS }, (_, i) => i).filter((c) => c !== GM_DRUM_CHANNEL)];
//#endregion
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/eq-manual-docked/plugins/core/eq/eq-core.wasm
var eq_core_default = "AGFzbQEAAAABwAREYAF/AX9gAX8AYAJ/fwBgA39/fwBgBH9/f38AYAN/f38Bf2AFf39/f38AYAJ/fwF/YAF8AXxgBn9/f39/fwBgAABgAn98AGADf398AGAEf39/fABgAn9/AXxgB39/f39/f38AYAR/f39/AX9gBH98fHwAYAJ8fAF8YAF/AXxgAn9+AX9gA39/fwF8YAh/f39/f39/fwBgAn98AXxgAnx/AXxgBH9+f38Bf2ABfAF/YA1/f39/fHx8fH98fHx/AGANf39/f3x8fHx8fHx8fABgCn9/f398fHx8f38AYAR/fHx/AGAJf39/f3x8fHx/AGAMf39/f3x8fHx/f3x/AGAIf39/f39/f38Bf2ALf39/fHx8f39/fH8AYAR/f3x8AGAFf398fH8AYAl/f3x/fH98fHwAYAd/f3x8fHx8AGAHf39/fH9/fwBgBX9/fH9/AGAMf39/f398f39/f39/AX9gBn9/f3x8fABgBn9/f398fwF/YAd/f39/f3x/AX9gA39/fAF/YAR/fH9/AX9gA398fABgBX98fHx8AGAGf39/fn9/AGAEf398fAF8YAR/f3x/AGACf3wBf2AFf398fHwAYAR/fHx8AXxgBH9/fH8BfGAFfHx/fHwBfGAJf39/f39/f39/AX9gCn9/f39/f39/f38AYAp/f39/f39/f3x/AGAKf39/fHx8fH9/fAF8YAJ8fwF/YAN8fH8BfGADf35/AX5gBX9/f39/AX9gAn5/AX9gB398f39/f38Bf2AAAX8CjAEEA2Vudh9lbXNjcmlwdGVuX25vdGlmeV9tZW1vcnlfZ3Jvd3RoAAEWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF9jbG9zZQAAFndhc2lfc25hcHNob3RfcHJldmlldzEIZmRfd3JpdGUAEBZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxB2ZkX3NlZWsAGQOIAoYCChoCAwcBBwoFAAAbHB0AAgICAwMLHhMCBwIDAQEBAQEAAgEfAyACIQIiIyQCAgAAAAAABQAMJQMmJwAAEREoAgACDAAAAAAHAQkGBwcDAgEAAAABAQEpDQ0qBCsDLAQBAQECDQERAQsODhUOBxUOCwsLAQADAgoCAhADAAAAAAECAQEtAQEEAAEBAwMuBi8wAwMBABQFMTISAxMCFg8WBQ8MBjMNBgkCBQwJBAc0NRA2Nzg5OjsEBhcEDA0PCQ8EBgMDAzwXAgEICD0ICAgICAg+CBIIChIYBAMEBgcDBAMAAAABAAU/AAcYQAMAA0EGQgIBAgABAAEBBQUDBAQEBgYJCQFDAgQFAXABGhoFBgEBEICAAgYIAX8BQaCDBgsHqw1eBm1lbW9yeQIACWVxX2NyZWF0ZQAFE2VxX3Jlc2VydmVfZmVlZGJhY2sABhRlcV9mZWVkYmFja19yZXNlcnZlZAAICmVxX2Rlc3Ryb3kACQVlcV9pbwAKCWVxX2tleV9pbwAMDWVxX2tleV9mcmFtZXMADQ9lcV9rZXlfY2hhbm5lbHMADhdlcV9zZXRfbW9kX2JhbmRfY29udGV4dAAPGGVxX3NldF9tb2RfZ3JvdXBfY29udGV4dAAQC2VxX3NldF9iYW5kABEIZXFfb3JkZXIAEg9lcV9jb21taXRfb3JkZXIAEwtlcV9zZXRfc29sbwAUDmVxX3NldF9jb21wYXJlABUMZXFfc2V0X2Fsb25lABYLZXFfc2V0X2hlYXIAFwplcV9zZXRfbWl4ABgNZXFfc2V0X291dHB1dAAZDGVxX2F1dG9fZ2FpbgAaDmVxX3NldF9hbmFseXplABsIZXFfcmVzZXQAHw9lcV9zZXRfYmFuZF9keW4AJxRlcV9zZXRfYmFuZF9keW5hbWljcwApDGVxX3NldF9waGFzZQAqDmVxX2xhdGVuY3lfZm9yACsQZXFfc2V0X2NoYXJhY3RlcgAsD2VxX3NldF9iYW5kX2hpdAAtEGVxX3NldF9oaXRfZ3JvdXAALhFlcV9zZXRfc2hhcmVkX2hpdAAvFWVxX3NldF9jaGFyYWN0ZXJfcGFydAAwFWVxX3NldF9hbmFseXplcl9zcGxpdAAxEGVxX2hpdF9sb29rYWhlYWQANBVlcV9wYXJ0X3NwbGl0X2xhdGVuY3kANQdlcV9oaXRzADYHZXFfbGFuZQA3DmVxX2xhbmVfYnVmZmVyADgSZXFfc2V0X2JhbmRfZm9sbG93ADkOZXFfc2V0X2JhbmRfZngAOhVlcV9zZXRfYmFuZF9meF9jb2xvdXIAPBVlcV9zZXRfYmFuZF9meF9mb2xsb3cAPQllcV9kcml2ZXMAPg5lcV9iYW5kX2xldmVscwA/FmVxX3NldF9jaGFyYWN0ZXJfc2hhcGUAQBdlcV9zZXRfY2hhcmFjdGVyX2NvbG91cgBBF2VxX3NldF9jaGFyYWN0ZXJfZm9sbG93AEIUZXFfc2V0X2FuYWx5emVyX3NpemUAQw5lcV9zZXRfdmVyc2lvbgBFDmVxX3NldF9saW1pdGVyAEYKZXFfbGF0ZW5jeQBHEmVxX2xpbWl0ZXJfbGF0ZW5jeQBJDGVxX3RlbGVtZXRyeQBKE2VxX3NwZWN0cmFsX3Byb2ZpbGUASw9lcV9wcm9jZXNzX2tleXMATQplcV9wcm9jZXNzAE4LZXFfc3BlY3RydW0ATwplcV9yZXNwX2lvAFALZXFfcmVzcG9uc2UAUQhlcV9wcmltZQBTDmVxX3N0YXRlX3Nsb3RzAFUIZXFfc3RhdGUAVgplcV9jYXB0dXJlAFcKZXFfcmVzdG9yZQBYDGVxX21vZF9iZWdpbgBZFGVxX21vZF9hZGRfbW9kdWxhdG9yAFoQZXFfbW9kX3NldF9wYXJhbQBbD2VxX21vZF9zZXRfc3RlcABcEGVxX21vZF9zZXRfcG9pbnQAXRVlcV9tb2Rfc2V0X3BvaW50X2tpbmQAXhJlcV9tb2RfYWRkX3JvdXRpbmcAXxhlcV9tb2Rfc2V0X3JvdXRpbmdfY3VydmUAYBxlcV9tb2RfYWRkX21vZHVsYXRvcl9yb3V0aW5nAGEYZXFfbW9kX3NldF9yb3V0aW5nX3NjYWxlAGINZXFfbW9kX2NvbW1pdABjEWVxX21vZF9saXZlX3BhcmFtAGcWZXFfbW9kX3RyYW5zcG9ydF9iZWdpbgBoFGVxX21vZF90cmFuc3BvcnRfYWRkAGkXZXFfbW9kX3RyYW5zcG9ydF9jb21taXQAagxlcV9zZXRfZnJhbWUAawtlcV9tb2RfdW5pdABsDGVxX21vZF92YWx1ZQBuD2VxX21vZF9wb3NpdGlvbgBvDmVxX21vZF9iaXBvbGFyAHARZXFfbW9kX3BhcmFtX3VuaXQAcQ9lcV9tb2RfcmVzdGFydHMAcgxlcV9tb2Rfc3RhcnQAcwtlcV9tb2Rfc3RvcAB0DGVxX21vZF9tZXRlcgB1GV9faW5kaXJlY3RfZnVuY3Rpb25fdGFibGUBAAtfaW5pdGlhbGl6ZQDZAQhzZXRUaHJldwCJAhlfZW1zY3JpcHRlbl9zdGFja19yZXN0b3JlAIcCHGVtc2NyaXB0ZW5fc3RhY2tfZ2V0X2N1cnJlbnQAiAIJNgEAQQELGUzLAYEBlgGXAZgBmQEE6AHpAeoB9AH1AfoB/AH7AfsB/gGGAoQCgAL8AYUCgwKBAgwC+AMK7NsThgIvAEGIggJBoIMGNgIAQfCBAkEqNgIAQYyCAkGAgAQ2AgBBkIICQbD9ASgCADYCAAvemAECE38JfEGwlAoQ5gEhASMAQRBrIgokACABIABEAAAAAABw50AgAEQAAAAAAAAAAGQbIgA5AwAgAUEBIABEexSuR+F6hD+iRAAAAAAAAOA/oJz8AiICIAJBAUwbNgIMIAFBASAARHsUrkfhepQ/okQAAAAAAADgP6Cc/AIiAiACQQFMGzYCCCABQRBqEHYgAUGwHmoQdiABQdA8ahB2IAFB8NoAahB2IAFBkPkAahB2IAFBsJcBahB2IAFB0LUBahB2IAFB8NMBahB2IAFBkPIBahB2IAFBsJACahB2IAFB0K4CahB2IAFB8MwCahB2IAFBkOsCahB2IAFBsIkDahB2IAFB0KcDahB2IAFB8MUDahB2IAFBkOQDahB2IAFBsIIEahB2IAFB0KAEahB2IAFB8L4EahB2IAFBkN0EahB2IAFBsPsEahB2IAFB0JkFahB2IAFB8LcFahB2IAFBADoAqNYFIAFCADcDoNYFIAFCADcDmNYFIAFCADcDkNYFIAFCADcD4NYFIAFCgICAgICAgPg/NwPY1gUgAUIANwPQ1gUgAUKAgICAgICA+D83A8jWBSABQgA3A8DWBSABQQA6ALjWBSABQoCAgICAgID4PzcDsNYFIAFBAjYCrNYFIAFCADcD6NYFIAFCADcD8NYFIAFCADcD+NYFIAFBADYCrNcFIAFCADcCpNcFIAFBAToAgNcFIAFBADsBoNcFIAFCADcDmNcFIAFCADcDkNcFIAFCADcDiNcFIAFCgICAgICAgIBANwOw1wUgAUIANwPA1wUgAUECNgKM2AUgAUKAgICAEDcCzNcFIAFCfzcD8NcFIAFC/////w83A/jXBSABQYACOwHI1wUgAUGAAjsB4NcFIAFBADsBgNgFIAFBADoAiNgFIAFCgICAgICAgPz/ADcD6NcFIAFCADcD2NcFIAFCgICAgICAgPz/ADcDuNcFIAFCADcDkNgFIAFCADcDmNgFIAFCADcDqNgFIAFCgICAgICAgPg/NwOg2AUgAUIANwOw2AUgAUIANwO42AUgAUIANwPA2AUgAUIANwPQ2AUgAUKAgICAgICA+D83A8jYBSABQgA3A9jYBSABQgA3A+DYBSABQgA3A+jYBSABQgA3A/jYBSABQoCAgICAgID4PzcD8NgFIAFCADcDgNkFIAFCADcDiNkFIAFCADcDkNkFIAFCADcDoNkFIAFCgICAgICAgPg/NwOY2QUgAUIANwOo2QUgAUIANwOw2QUgAUIANwO42QUgAUKAgICAgICA+D83A8DZBSABQgA3A+DZBSABQgA3A9jZBSABQgA3A9DZBSABQgA3A8jZBSABQoCAgICAgID4PzcD6NkFIAFCADcDiNoFIAFCADcDgNoFIAFCADcD+NkFIAFCADcD8NkFIAFCgICAgICAgPg/NwOQ2gUgAUIANwOw2gUgAUIANwOo2gUgAUIANwOg2gUgAUIANwOY2gUgAUKAgICAgICA+D83A7jaBSABQgA3A9jaBSABQgA3A9DaBSABQgA3A8jaBSABQgA3A8DaBSABQoCAgICAgID4PzcD4NoFIAFCADcDgNsFIAFCADcD+NoFIAFCADcD8NoFIAFCADcD6NoFIAFCgICAgICAgPg/NwOI2wUgAUIANwOo2wUgAUIANwOg2wUgAUIANwOY2wUgAUIANwOQ2wUgAUKAgICAgICA+D83A7DbBSABQgA3A9DbBSABQgA3A8jbBSABQgA3A8DbBSABQgA3A7jbBSABQoCAgICAgID4PzcD2NsFIAFCADcD+NsFIAFCADcD8NsFIAFCADcD6NsFIAFCADcD4NsFIAFCgICAgICAgPg/NwOA3AUgAUIANwOg3AUgAUIANwOY3AUgAUIANwOQ3AUgAUIANwOI3AUgAUKAgICAgICA+D83A6jcBSABQgA3A8jcBSABQgA3A8DcBSABQgA3A7jcBSABQgA3A7DcBSABQoCAgICAgID4PzcD0NwFIAFCADcD8NwFIAFCADcD6NwFIAFCADcD4NwFIAFCADcD2NwFIAFCgICAgICAgPg/NwP43AUgAUGA3QVqQQBBogL8CwAgAUIANwPo3wUgAUECNgLk3wUgAUEAOgDg3wUgAUECNgLY3wUgAUEBOgDU3wUgAUEANgLQ3wUgAUKAgICAgICAnMAANwPI3wUgAUKAgICAgICA+D83A8DfBSABQgA3A7jfBSABQoCAgICAgNDHwAA3A7DfBSABQQI2AqjfBSABQgA3A/DfBSABQgA3A4DgBSABQoCAgICAgID4PzcD+N8FIAFCADcDiOAFIAFCADcDkOAFIAFCADcDmOAFIAFCgICAgICAgPg/NwOg4AUgAUIANwPA4AUgAUIANwO44AUgAUIANwOw4AUgAUIANwOo4AUgAUIANwPQ4AUgAUKAgICAgICA+D83A8jgBSABQgA3A9jgBSABQgA3A+DgBSABQgA3A+jgBSABQoCAgICAgID4PzcD8OAFIAFCADcD+OAFIAFCADcDgOEFIAFCADcDiOEFIAFCADcDkOEFIAFCgICAgICAgPg/NwOY4QUgAUIANwOg4QUgAUIANwOo4QUgAUIANwOw4QUgAUIANwO44QUgAUKAgICAgICA+D83A8DhBSABQgA3A8jhBSABQgA3A9DhBSABQgA3A9jhBSABQgA3A+DhBSABQgA3A/DhBSABQoCAgICAgID4PzcD6OEFIAFCADcD+OEFIAFCADcDgOIFIAFCADcDiOIFIAFCADcDmOIFIAFCgICAgICAgPg/NwOQ4gUgAUIANwOg4gUgAUIANwOo4gUgAUIANwOw4gUgAUIANwPA4gUgAUKAgICAgICA+D83A7jiBSABQgA3A8jiBSABQgA3A9DiBSABQgA3A9jiBSABQgA3A+jiBSABQoCAgICAgID4PzcD4OIFIAFCADcD8OIFIAFCADcD+OIFIAFCADcDgOMFIAFCgICAgICAgPg/NwOI4wUgAUIANwOo4wUgAUIANwOg4wUgAUIANwOY4wUgAUIANwOQ4wUgAUKAgICAgICA+D83A7DjBSABQgA3A9DjBSABQgA3A8jjBSABQgA3A8DjBSABQgA3A7jjBSABQoCAgICAgID4PzcD2OMFIAFCADcD+OMFIAFCADcD8OMFIAFCADcD6OMFIAFCADcD4OMFIAFCgICAgICAgPg/NwOA5AUgAUIANwOg5AUgAUIANwOY5AUgAUIANwOQ5AUgAUIANwOI5AUgAUKAgICAgICA+D83A6jkBSABQgA3A8jkBSABQgA3A8DkBSABQgA3A7jkBSABQgA3A7DkBSABQoCAgICAgID4PzcD0OQFIAFB2OQFakEAQaIC/AsAIAFCADcDuOcFIAFBAjYCsOcFIAFBAToArOcFIAFBADYCqOcFIAFCgICAgICAgJzAADcDoOcFIAFCgICAgICAgPg/NwOY5wUgAUIANwOQ5wUgAUKAgICAgIDQx8AANwOI5wUgAUECNgKA5wVBwOcFIQcDQCABIAdqIgJCADcDCCACQQI2AgQgAkEAOgAAIAJCADcDECACQgA3AyAgAkKAgICAgICA+D83AxggAkIANwMoIAJCADcDMCACQgA3AzggAkIANwNIIAJCgICAgICAgPg/NwNAIAJCADcDUCACQgA3A1ggAkIANwNgIAJCADcDcCACQoCAgICAgID4PzcDaCACQgA3A3ggAkIANwOAASACQgA3A4gBIAJCADcDmAEgAkKAgICAgICA+D83A5ABIAJCADcDoAEgAkIANwOoASACQgA3A7ABIAJCgICAgICAgPg/NwO4ASACQgA3A8ABIAJCADcDyAEgAkIANwPQASACQgA3A9gBIAJCgICAgICAgPg/NwPgASACQgA3A+gBIAJCADcD8AEgAkIANwP4ASACQgA3A4ACIAJCgICAgICAgPg/NwOIAiACQgA3A5ACIAJCADcDmAIgAkIANwOgAiACQgA3A6gCIAJCADcDuAIgAkKAgICAgICA+D83A7ACIAJCADcDwAIgAkIANwPIAiACQgA3A9ACIAJCADcD4AIgAkKAgICAgICA+D83A9gCIAJCADcD6AIgAkIANwPwAiACQgA3A/gCIAJCADcDiAMgAkKAgICAgICA+D83A4ADIAJCADcDkAMgAkIANwOYAyACQgA3A6ADIAJCADcDsAMgAkKAgICAgICA+D83A6gDIAJCADcDuAMgAkIANwPAAyACQgA3A8gDIAJCgICAgICAgPg/NwPQAyACQgA3A/ADIAJCADcD6AMgAkIANwPgAyACQgA3A9gDIAJCgICAgICAgPg/NwP4AyACQgA3A5gEIAJCADcDkAQgAkIANwOIBCACQgA3A4AEIAJCgICAgICAgPg/NwOgBCACQgA3A8AEIAJCADcDuAQgAkIANwOwBCACQgA3A6gEIAJCgICAgICAgPg/NwPIBCACQgA3A+gEIAJCADcD4AQgAkIANwPYBCACQgA3A9AEIAJCgICAgICAgPg/NwPwBCACQfgEakEAQaIC/AsAIAJBAjYC0AcgAkEBOgDMByACQQA2AsgHIAJCgICAgICAgJzAADcDwAcgAkKAgICAgICA+D83A7gHIAJCADcDsAcgAkKAgICAgIDQx8AANwOoByACQQI2AqAHIAdB2AdqIgdBgKAHRw0ACyABQQA7AaimByABQgA3A6CmByABQYCgB2pBAEH8BfwLACABQQA2ApimByABQgA3A5CmByABQgA3A4imByABQgA3A4CmByABQgA3A7CmByABQgA3A7imByABQgA3A8CmByABQgA3A8imByABQgA3A9CmByABQgA3A9imByABQQA2AuCmByABQgA3A+imByABQQA2AvCmByABQgA3A/imByABQgA3A4CnByABQgA3A4inByABQgA3A5CnByABQgA3A5inByABQgA3A6CnByABQQA2AqinByABQfClB2ohDCABQeSlB2ohDSABQdilB2ohDiABQcylB2ohDyABQcClB2ohECABQbSlB2ohEUGwpwchBwNAIAEgB2oiAkIANwMwIAJCgICAgICAgIxANwMoIAJCgICAgICAgJxANwMgIAJCgICAgICAgPg/NwMYIAJCADcDECACQoCAgICAgNDHwAA3AwggAkL/////DzcDACACQgA3AzggAkKAgICAgICAjEA3A3AgAkKAgICAgICAnEA3A2ggAkKAgICAgICA+D83A2AgAkIANwNYIAJCgICAgICA0MfAADcDUCACQv////8PNwNIIAJBgAI7AUAgAkIANwN4IAJCADcDgAEgAkEAOgCIASACQQE6AIkBIAdBkAFqIgdB8LQHRw0ACyABQfC0B2pB0J8BQcgA/AoAACABQv////8PNwO4tQcgAUHAtQdqQdCfAUHIAPwKAAAgAUL/////DzcDiLYHIAFBkLYHakHQnwFByAD8CgAAIAFC/////w83A9i2ByABQeC2B2pB0J8BQcgA/AoAACABQv////8PNwOotwcgAUGwtwdqQdCfAUHIAPwKAAAgAUL/////DzcD+LcHIAFBgLgHakHQnwFByAD8CgAAIAFC/////w83A8i4ByABQdC4B2pB0J8BQcgA/AoAACABQv////8PNwOYuQcgAUGguQdqQdCfAUHIAPwKAAAgAUF/NgLouQdBACEHIAFB7LkHakEAQeIe/AsAIAFBADYC6NgHIAFCADcD4NgHIAFCADcD2NgHIAFCADcD0NgHIAFCADcD8NgHIAFCADcD+NgHIAFCADcDgNkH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IAJBADYCuDwgAiACKAK0PDYCsDwLIAVBkAhqJAAgAUIANwPQhAkgAUEANgLIhAkgAUIANwPYhAkgAUIANwOIhQkgAUKAgICAgIDArMAANwPghAkgAUIANwPohAkgAUIANwPwhAkgAUIANwP4hAkgAUEANgKAhQkgAUIANwO4hQkgAUKAgICAgICA+D83A7CFCSABQQA6AKiFCSABQn83A6CFCSABQQA2ApiFCSABQv////8PNwOQhQkgAUIANwPAhQkgAUIANwPIhQkgAUIANwPQhQkgAUKAgICAgICA+L9/NwPohQkgAUKAgICAgICA+L9/NwPghQkgAUEHNgLchQkgAUEBOgDYhQkgAUIANwPwhQkgAUIANwP4hQkgAUIANwOAhgkgAUIANwOIhgkgAUIANwOQhgkgAUIANwOYhgkgAUKAgICAgICA+D83A7CGCSABQgA3A6iGCSABQoCAgICAgID4v383A6CGCSABQgA3A7iGCSABQgA3A8CGCSABQgA3A8iGCSABQgA3A9CGCSABQQA6AOCGCSABQoCAgICAgNDHQDcD2IYJIAFCgICAgICAgITAADcD6IYJIAFCgICAgICAgPi/fzcD8IYJIAFCADcD+IYJIAFCgICAgICAgPg/NwOAhwkgAUKAgICAgICA+D83A4iHCSABQQA2AuSGCSABQgA3A6CHCSABQgA3A5iHCSABQgA3A5CHCSABQoCAgICAgID4PzcDqIcJIAFCgICAgICAgPg/NwOwhwkgAUKAgICAgICA+D83A7iHCSABQQA6APiHCSABQgA3A8CHCSABQgA3A8iHCSABQgA3A9CHCSABQgA3A9iHCSABQgA3A+CHCSABQgA3A+iHCSABQgA3A/CHCSABQfyHCWpBAEHFAPwLACABQcSICWpBAEHFAPwLACABQYyJCWpBAEHFAPwLACABQdSJCWpBAEHFAPwLACABQZyKCWpBAEHFAPwLACABQeSKCWpBAEHFAPwLACABQayLCWpBAEHFAPwLACABQQA6AJSMCSABQgA3AoyMCSABQgA3AoSMCSABQgA3AvyLCSABQgA3AvSLCSABQgA3A5iMCSABQQA6AKCMCSABQgA3AqSMCSABQQE7AKGMCSABQgA3AqyMCSABQgA3ArSMCSABQQA2AryMCSABQgA3A8iMCSABQoGAgIAQNwPAjAkgAUIANwPQjAkgAUEgNgLYjAkgAUEAOgDcjAkgAUGIjglqQQBByAH8CwAgAUHgjAlqIgNBAEGhAfwLACABQgA3A+CPCSABQoCAgICAgICEwAA3A9iPCSABQoCAgICAgID4v383A9CPCSABQgA3A+iPCSABQgA3A/CPCSABQgA3A/iPCSABQgA3A9CQCSABQoCAgICAgICEwAA3A8iQCSABQoCAgICAgID4v383A8CQCSABQQA6ALiQCSABQoCAgICAgID4PzcDsJAJIAFCgICAgICAgPg/NwOokAkgAUIANwOgkAkgAUKAgICAgICA+L9/NwOYkAkgAUKAgICAgICAhMAANwOQkAkgAUEANgKMkAkgAUEAOgCIkAkgAUKAgICAgIDQx0A3A4CQCSABQgA3A9iQCSABQgA3A+CQCSABQgA3A+iQCSABQoCAgICAgICEwAA3A7iRCSABQoCAgICAgID4v383A7CRCSABQQA6AKiRCSABQoCAgICAgID4PzcDoJEJIAFCgICAgICAgPg/NwOYkQkgAUIANwOQkQkgAUKAgICAgICA+L9/NwOIkQkgAUKAgICAgICAhMAANwOAkQkgAUEANgL8kAkgAUEAOgD4kAkgAUKAgICAgIDQx0A3A/CQCSABQgA3A8CRCSABQgA3A8iRCSABQgA3A9CRCSABQgA3A9iRCSABQQA2AuyRCSABQoCAgICAgICEwAA3A6iSCSABQoCAgICAgID4v383A6CSCSABQQA6AJiSCSABQoCAgICAgID4PzcDkJIJIAFCgICAgICAgPg/NwOIkgkgAUIANwOAkgkgAUKAgICAgICA+L9/NwP4kQkgAUKAgICAgICAhMAANwPwkQkgAUEAOgDokQkgAUKAgICAgIDQx0A3A+CRCSABQgA3A8iSCSABQgA3A8CSCSABQgA3A7iSCSABQgA3A7CSCSABQQA6AIiTCSABQQA6ANiSCSABQoCAgICAgNDHQDcD0JIJIAFCgICAgICAgITAADcD4JIJIAFCgICAgICAgPi/fzcD6JIJIAFCADcD8JIJIAFCgICAgICAgPg/NwP4kgkgAUKAgICAgICA+D83A4CTCSABQoCAgICAgID4v383A5CTCSABQoCAgICAgICEwAA3A5iTCSABQQA2AtySCSABQgA3A6CTCSABQgA3A6iTCSABQgA3A7CTCSABQgA3A7iTCSABQoCAgICAgICEwAA3A4iUCSABQoCAgICAgID4v383A4CUCSABQQA6APiTCSABQoCAgICAgID4PzcD8JMJIAFCgICAgICAgPg/NwPokwkgAUIANwPgkwkgAUKAgICAgICA+L9/NwPYkwkgAUKAgICAgICAhMAANwPQkwkgAUEANgLMkwkgAUEAOgDIkwkgAUKAgICAgIDQx0A3A8CTCSABQgA3A6iUCSABQgA3A6CUCSABQgA3A5iUCSABQgA3A5CUCSABQoCAgICAgICEwAA3A/iUCSABQoCAgICAgID4v383A/CUCSABQQA6AOiUCSABQoCAgICAgID4PzcD4JQJIAFCgICAgICAgPg/NwPYlAkgAUIANwPQlAkgAUKAgICAgICA+L9/NwPIlAkgAUKAgICAgICAhMAANwPAlAkgAUEANgK8lAkgAUEAOgC4lAkgAUKAgICAgIDQx0A3A7CUCSABQgA3A5iVCSABQgA3A5CVCSABQgA3A4iVCSABQgA3A4CVCSABQoCAgICAgICEwAA3A+iVCSABQoCAgICAgID4v383A+CVCSABQQA6ANiVCSABQoCAgICAgID4PzcD0JUJIAFCgICAgICAgPg/NwPIlQkgAUIANwPAlQkgAUKAgICAgICA+L9/NwO4lQkgAUKAgICAgICAhMAANwOwlQkgAUEANgKslQkgAUEAOgColQkgAUKAgICAgIDQx0A3A6CVCSABQgA3A4iWCSABQgA3A4CWCSABQgA3A/iVCSABQgA3A/CVCSABQoCAgICAgID4PzcD+JYJIAFBADYC8JYJIAFCADcD6JYJIAFCgICAgICAgITAADcD4JYJIAFCgICAgICAgPi/fzcD2JYJIAFBADsB0JYJIAFBADoAyJYJIAFCgICAgICAgPg/NwPAlgkgAUKAgICAgICA+D83A7iWCSABQgA3A7CWCSABQoCAgICAgID4v383A6iWCSABQoCAgICAgICEwAA3A6CWCSABQQA2ApyWCSABQQA6AJiWCSABQoCAgICAgNDHQDcDkJYJIAFCADcDmJcJIAFCADcDkJcJIAFCADcDiJcJIAFCADcDgJcJIAFCgICAgICAgPi/fzcDsJcJIAFCgICAgICAgPi/fzcDqJcJIAFBBzYCpJcJIAFBAToAoJcJIAFCADcD4JcJIAFCADcD2JcJIAFCADcD0JcJIAFCADcDyJcJIAFCADcDwJcJIAFCADcDuJcJIAFCgICAgICAgPg/NwP4lwkgAUIANwPwlwkgAUKAgICAgICA+L9/NwPolwkgAUIANwOYmAkgAUIANwOQmAkgAUIANwOImAkgAUIANwOAmAkgAUKAgICAgICA+D83A9CYCSABQoCAgICAgID4PzcDyJgJIAFCADcDwJgJIAFCgICAgICAgPi/fzcDuJgJIAFCgICAgICAgITAADcDsJgJIAFBADYCrJgJIAFBADoAqJgJIAFCgICAgICA0MdANwOgmAkgAUHYmAlqQQBBlCD8CwAgAUIANwP4uAkgAUKAgICAgICAr0A3A/C4CSABQgA3A4C5CSABQgA3A4i5CSABQgA3Apy5CSABQX82Api5CSABQv////8PNwOQuQkgAUIANwKkuQkgAUIANwKsuQkgAUIANwCxuQkgAUIANwK8uQkgAUIANwLEuQkgAUIANwLMuQkgAUIANwLUuQkgAUIANwLcuQkgAUIANwLkuQkgAUIANwLsuQkgAUEAOwH0uQkgAUIANwOAugkgAUKAgICAgICA+D83A/i5CSABQgA3A4i6CSABQgA3A5C6CSABQgA3A5i6CSABQQc2AqS6CSABQoCAgICAgID4v383A7C6CSABQoCAgICAgID4v383A6i6CSABQQE6AKC6CSABQgA3A7i6CSABQgA3A8C6CSABQgA3A8i6CSABQgA3A9C6CSABQgA3A9i6CSABQgA3A+C6CSABQoCAgICAgID4PzcD+LoJIAFCADcD8LoJIAFCgICAgICAgPi/fzcD6LoJIAFCADcDmLsJIAFCADcDkLsJIAFCADcDiLsJIAFCADcDgLsJIAFBADoAqLwJIAFBADoAqLsJIAFCgICAgICA0MdANwOguwkgAUKAgICAgICAhMAANwOwuwkgAUKAgICAgICA+L9/NwO4uwkgAUIANwPAuwkgAUKAgICAgICA+D83A8i7CSABQoCAgICAgID4PzcD0LsJIAFBADYCpLwJIAFBADYCrLsJIAFB2LsJakEAQckA/AsAIAFBgBAQ5gEiAjYCrLwJIAEgAkGAEGoiBDYCtLwJIAJBAEGAEPwLACABQgA3A7i8CSABIAQ2ArC8CSABQgA3A8C8CSABQgA3A8i8CSABQgA3A9C8CSAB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eCACQQA2ApgBIAJCADcDkAEgAkIANwOIASACQgA3A4ABIAJBADYCuAEgAkIANwOwASACQgA3A6gBIAJCADcDoAEgAkIANwPAASACQgA3A8gBIAJCADcD0AEgAkEANgLYASACQgA3A+ABIAJCADcD6AEgAkIANwPwASACQQA2AvgBIANBgAJqIgNBgBNHDQALIAVBADYCmBMgBUKAgICAcDcDkBMgBUKAgICAcDcDiBMgBUKAgICAcDcDgBMgBkGgE2oiBkGAtAJHDQALIARBADYCkLQCQYi0AiEDA0AgAyAHaiICQQA2AlwgAkKAgICAcDcCVCACQoCAgIBwNwJMIAJBADoASCACQgA3A0AgAkIANwI0IAJCADcCLCACQoCAgIBwNwIkIAJCgICAgHA3AhwgAkEAOgAYIAJCADcDECACQQA2AgggAkIANwMAIANB4ABqIgNBiMwCRw0ACyAEQQA2ApjMAkGQzAIhAwNAIAMgB2oiAkEAOgCYASACQoCAgICAgID4PzcDkAEgAkEANgKIASACQoCAgICAgID4PzcDgAEgAkIANwN4IAJBADoAcCACQoCAgICAgID4PzcDaCACQQA2AmAgAkKAgICAgICA+D83A1ggAkIANwNQIAJBADoASCACQoCAgICAgID4PzcDQCACQQA2AjggAkKAgICAgICA+D83AzAgAkIANwMoIAJBADoAICACQoCAgICAgID4PzcDGCACQQA2AhAgAkKAgICAgICA+D83AwggAkIANwMAIANBoAFqIgNBkOwDRw0ACyAEQQA2AqDsAyAEQajsA2ohB0EAIQYDQCAGIAdqIgVBATsBCCAFQv////8PNwMAIAVBEGpBAEHkAvwLACAFQoCAgICAgID4PzcD+AJBgAMhAwNAIAMgBWoiAkEANgIYIAJCADcDECACQgA3AwggAkIANwMAIAJCADcDICACQgA3AyggAkIANwMwIAJBADYCOCACQgA3A0AgAkIANwNIIAJCADcDUCACQQA2AlggAkIANwNgIAJCADcDaCACQgA3A3AgAkEANgJ4IAJBADYCmAEgAkIANwOQASACQgA3A4gBIAJCADcDgAEgAkEANgK4ASACQgA3A7ABIAJCADcDqAEgAkIANwOgASACQgA3A8ABIAJCADcDyAEgAkIANwPQASACQQA2AtgBIAJCADcD4AEgAkIANwPoASACQgA3A/ABIAJBADYC+AEgA0GAAmoiA0GAE0cNAAsgBUEANgKYEyAFQoCAgIBwNwOQEyAFQoCAgIBwNwOIEyAFQoCAgIBwNwOAEyAGQaATaiIGQYC0AkcNAAsgBEEANgKooAZBiLQCIQMDQCADIAdqIgJBADYCXCACQoCAgIBwNwJUIAJCgICAgHA3AkwgAkEAOgBIIAJCADcDQCACQgA3AjQgAkIANwIsIAJCgICAgHA3AiQgAkKAgICAcDcCHCACQQA6ABggAkIANwMQIAJBADYCCCACQgA3AwAgA0HgAGoiA0GIzAJHDQALIARBADYCsLgGQZDMAiEDA0AgAyAHaiICQQA6AJgBIAJCgICAgICAgPg/NwOQASACQQA2AogBIAJCgICAgICAgPg/NwOAASACQgA3A3ggAkEAOgBwIAJCgICAgICAgPg/NwNoIAJBADYCYCACQoCAgICAgID4PzcDWCACQgA3A1AgAkEAOgBIIAJCgICAgICAgPg/NwNAIAJBADYCOCACQoCAgICAgID4PzcDMCACQgA3AyggAkEAOgAgIAJCgICAgICAgPg/NwMYIAJBADYCECACQoCAgICAgID4PzcDCCACQgA3AwAgA0GgAWoiA0GQ7ANHDQALIARBADYCuNgHQcDYByEGA0AgBCAGaiIDQQE7AQggA0L/////DzcDACADQRBqQQBB5AL8CwAgA0KAgICAgICA+D83A/gCQYADIQUDQCADIAVqIgJBADYCGCACQgA3AxAgAkIANwMIIAJCADcDACACQgA3AyAgAkIANwMoIAJCADcDMCACQQA2AjggAkIANwNAIAJCADcDSCACQgA3A1AgAkEANgJYIAJCADcDYCACQgA3A2ggAkIANwNwIAJBADYCeCACQQA2ApgBIAJCADcDkAEgAkIANwOIASACQgA3A4ABIAJBADYCuAEgAkIANwOwASACQgA3A6gBIAJCADcDoAEgAkIANwPAASACQgA3A8gBIAJCADcD0AEgAkEANgLYASACQgA3A+ABIAJCADcD6AEgAkIANwPwASACQQA2AvgBIAVBgAJqIgVBgBNHDQALIANBADYCmBMgA0KAgICAcDcDkBMgA0KAgICAcDcDiBMgA0KAgICAcDcDgBMgA0GgE2pBAEGQBPwLACADQgA3A9gXIANBADYC0BcgA0KAgICAgICA/P8ANwPIFyADQoCAgICAgID8/wA3A8AXIANCADcDuBcgA0KAgICAgICA/P8ANwOwFyADQgA3A+AXIANCADcD6BcgA0IANwPwFyADQoCAgICAgICnwAA3A/gXIANBgBhqQQBBlAr8CwAgA0EAOwHIIiADQgA3A8AiIANCADcDuCIgA0IANwOwIiADQgA3A6giIANCADcDoCIgA0IANwOYIiADQQE6AMoiIANByyJqQQBByQD8CwAgA0GYI2pBAEHCAfwLACADQgA3A/AkIANCADcD6CQgA0IANwPgJCADQn83A/gkIANCfzcDgCUgA0J/NwOIJSADQgA3A6glIANBADYCoCUgA0KAgICAgICA+D83A5glIANC/////x83A5AlIANCADcDsCUgA0IANwPAJSADQoCAgICAgID4/wA3A7glIANCADcDyCUgA0KAgICAgICA/P8ANwPQJSADQdglakEAQYAB/AsAIANCADcD+CYgA0KAgICAgICA+D83A/AmIANCADcD6CYgA0EBOgDgJiADQoCAgICAgID8/wA3A9gmIANCADcDgCcgA0IANwOIJyADQgA3A5AnIANCADcDsCcgA0KAgICAgICA+L9/NwOoJyADQoCAgICAgID4v383A6AnIANBBzYCnCcgA0EBOgCYJyADQgA3A7gnIANCADcDwCcgA0IANwPIJyADQgA3A9AnIANCADcD2CcgA0KAgICAgICA+L9/NwPgJyADQgA3A+gnIANCgICAgICAgPg/NwPwJyADQgA3A5AoIANCADcDiCggA0IANwOAKCADQgA3A/gnIANBADYCpCggA0EANgLYKCADQgA3A9AoIANCgICAgICAgPg/NwPIKCADQoCAgICAgID4PzcDwCggA0IANwO4KCADQoCAgICAgID4v383A7AoIANCgICAgICAgITAADcDqCggA0EAOgCgKCADQoCAgICAgNDHQDcDmChBwOQMIQcgBkHgKGoiBkHA5AxHDQALA0AgBCAHaiIDQQE7AQggA0L/////DzcDACADQRBqQQBB5AL8CwAgA0KAgICAgICA+D83A/gCQYADIQUDQCADIAVqIgJBADYCGCACQgA3AxAgAkIANwMIIAJCADcDACACQgA3AyAgAkIANwMoIAJCADcDMCACQQA2AjggAkIANwNAIAJCADcDSCACQgA3A1AgAkEANgJYIAJCADcDYCACQgA3A2ggAkIANwNwIAJBADYCeCACQQA2ApgBIAJCADcDkAEgAkIANwOIASACQgA3A4ABIAJBADYCuAEgAkIANwOwASACQgA3A6gBIAJCADcDoAEgAkIANwPAASACQgA3A8gBIAJCADcD0AEgAkEANgLYASACQgA3A+ABIAJCADcD6AEgAkIANwPwASACQQA2AvgBIAVBgAJqIgVBgBNHDQALIANBADYCmBMgA0KAgICAcDcDkBMgA0KAgICAcDcDiBMgA0KAgICAcDcDgBMgA0GgE2pBAEGQBPwLACADQgA3A9gXIANBADYC0BcgA0KAgICAgICA/P8ANwPIFyADQoCAgICAgID8/wA3A8AXIANCADcDuBcgA0KAgICAgICA/P8ANwOwFyADQgA3A+AXIANCADcD6BcgA0IANwPwFyADQoCAgICAgICnwAA3A/gXIANBgBhqQQBBlAr8CwAgA0EAOwHIIiADQgA3A8AiIANCADcDuCIgA0IANwOwIiADQgA3A6giIANCADcDoCIgA0IANwOYIiADQQE6AMoiIANByyJqQQBByQD8CwAgA0GYI2pBAEHCAfwLACADQgA3A/AkIANCADcD6CQgA0IANwPgJCADQn83A/gkIANCfzcDgCUgA0J/NwOIJSADQgA3A6glIANBADYCoCUgA0KAgICAgICA+D83A5glIANC/////x83A5AlIANCADcDsCUgA0IANwPAJSADQoCAgICAgID4/wA3A7glIANCADcDyCUgA0KAgICAgICA/P8ANwPQJSADQdglakEAQYAB/AsAIANCADcD+CYgA0KAgICAgICA+D83A/AmIANCADcD6CYgA0EBOgDgJiADQoCAgICAgID8/wA3A9gmIANCADcDgCcgA0IANwOIJyADQgA3A5AnIANCADcDsCcgA0KAgICAgICA+L9/NwOoJyADQoCAgICAgID4v383A6AnIANBBzYCnCcgA0EBOgCYJyADQgA3A7gnIANCADcDwCcgA0IANwPIJyADQgA3A9AnIANCADcD2CcgA0KAgICAgICA+L9/NwPgJyADQgA3A+gnIANCgICAgICAgPg/NwPwJyADQgA3A5AoIANCADcDiCggA0IANwOAKCADQgA3A/gnIANBADYCpCggA0EANgLYKCADQgA3A9AoIANCgICAgICAgPg/NwPIKCADQoCAgICAgID4PzcDwCggA0IANwO4KCADQoCAgICAgID4v383A7AoIANCgICAgICAgITAADcDqCggA0EAOgCgKCADQoCAgICAgNDHQDcDmCggB0HgKGoiB0HA8BFHDQALIARBwPARakEAQcgA/AsAQYjxESEDA0AgAyAEaiICQQA2AlwgAkKAgICAcDcCVCACQoCAgIBwNwJMIAJBADoASCACQgA3A0AgAkIANwI0IAJCADcCLCACQoCAgIBwNwIkIAJCgICAgHA3AhwgAkEAOgAYIAJCADcDECACQQA2AgggAkIANwMAIANB4ABqIgNBiIkSRw0ACyAEQQA2AoiJEkGQiRIhAwNAIAMgBGoiAkEANgJcIAJCgICAgHA3AlQgAkKAgICAcDcCTCACQQA6AEggAkIANwNAIAJCADcCNCACQgA3AiwgAkKAgICAcDcCJCACQoCAgIBwNwIcIAJBADoAGCACQgA3AxAgAkEANgIIIAJCADcDACADQeAAaiIDQZChEkcNAAsgBEEANgKQoRIgBEGgtRNqQQBBgIAE/AsAIARBmKESakEAQYWUAfwLAEGgtRchAwNAIAMgBGoiAkJ/NwNIIAJCADcDQCACQoCAgICAgICnwAA3AzggAkKAgICAcDcDMCACQgA3AyggAkJ/NwMgIAJCADcDGCACQoCAgICAgICnwAA3AxAgAkKAgICAcDcDCCACQgA3AwAgA0HQAGoiA0Gg1RhHDQALIARBoNUYakEAQcwB/AsAIARB7NYYakH/AUHEAPwLAEGw1xghAwNAIAMgBGoiAkIANwMIIAJCADcDACACQgA3AxggAkKAgICAgICAr8AANwMQIAJCADcDICACQgA3AzAgAkKAgICAgICAr8AANwMoIAJCADcDOCACQgA3A0ggAkKAgICAgICAr8AANwNAIAJCADcDUCACQoCAgICAgICvwAA3A1ggA0HgAGoiA0Gw4xhHDQALIARCADcD8OMYIARCgICAgICAgPg/NwPo4xggBEKtgoCA4PgANwPg4xggBEKBgICAwAE3A9jjGCAEQoCAgICAgNzjwAA3A9DjGCAEQgA3A8jjGCAEQQA2AsDjGCAEQn83A7jjGCAEQQA2ArTjGCAEQgA3A/jjGCAEQgA3A4DkGCAEQgA3A4jkGCAEQQA6AID6GSAEQgA3A/j5GSAEQoCAgICAgID4PzcDkOQYIARBmOQYakEAQdyVAfwLACAEQQA7AYj6GSAEQYz6GWpBAEGNAvwLACAEQgA3A7DXGCAEQoCAgICAgICIwAA3A6D8GSAEQgA3A7jXGCAEQQE2ArDjGCAEQoCAgICAgICvwAA3A8DXGCAEKwMAIhQgBEHI4xhqIgIrAwBiBEAgAiAUOQMAIAJEAAAAAAAA8D8gFEQAAAAAAHDHQKNEAAAAAAAA4D+gnCIAIABEAAAAAAAA8D9jG/wCIgM2AhAgAiAUIAO4oyIVOQMIRNIhM3982fI/ENMBIQBEAAAAAABwl0AgFUSamZmZmZnZP6IiFSAVRAAAAAAAcJdAZBtEGC1EVPshGUCiIBSjIhQQzQEhFSACRAAAAAAAAPA/IBQQ0wFEAAAAAAAA8D8gACAAoKMiACAAoKMiAKEgAEQAAAAAAADwP6AiAKM5A0AgAiAVRAAAAAAAAADAoiAAozkDOCACRAAAAAAAAPA/IBWhIhVEAAAAAAAA4D+iIACjIhY5AzAgAiAVIACjOQMoIAIgFjkDIEQYLURU+yHZPxDTASEAIBQQzQEhFSAUENMBIRQgAkEANgKolgEgAkEAOgC4lgEgAkIANwOwlgEgAkIANwOglgEgAiACKwMIIhZEAAAAAABAj0Cj/AI2AhQgAkQAAAAAAADwPyAURAAAAAAAAPA/IAAgAKCjIgAgAKCjIhShIBREAAAAAAAA8D+gIhSjOQNoIAIgFUQAAAAAAAAAwKIgFKM5A2AgAkQAAAAAAADwPyAVoSIARAAAAAAAAOA/oiAUoyIVOQNYIAIgACAUozkDUCACIBU5A0ggAkHDAyAWRAAAAAAAAERAo/wCIgMgA0HDA04bIgNBgwRqNgIcIAIgA0EBajYCGCACQfAAakEAQdA8/AsACyABKAKopwchAiABIAQ2AqinByACBEAgAhDnAQsgARBkIAEoAqinBxBlIAEgASgCDCICNgLEjAkgASACNgLAjAkgCkEQaiQAIAFBgL0JakEAQazXAPwLACABC30BAX8jAEEQayICJAACQCABQRdLDQAgACABQaAebGoiASgCxBUgASgCwBVrQQJ1IAArAwBEMzMzMzMz8z+im/wDQQRqIgBPDQAgAkEANgIMIAFBwBVqIAAgAkEMahAHIAJBADYCCCABQcwVaiAAIAJBCGoQBwsgAkEQaiQAC68EAgh/AX0gACgCCCIDIAAoAgAiBWtBAnUgAU8EQAJAIAAoAgQiBCAFa0ECdSIIIAEgASAISxsiCkUNACACKgIAIQsgBSEDIAoiBkEHcSIJBEADQCADIAs4AgAgBkEBayEGIANBBGohAyAHQQFqIgcgCUcNAAsLIApBCEkNAANAIAMgCzgCHCADIAs4AhggAyALOAIUIAMgCzgCECADIAs4AgwgAyALOAIIIAMgCzgCBCADIAs4AgAgA0EgaiEDIAZBCGsiBg0ACwsgASAISwRAIAQgASAIa0ECdGohAyACKgIAIQsDQCAEIAs4AgAgBEEEaiIEIANHDQALIAAgAzYCBA8LIAAgBSABQQJ0ajYCBA8LIAUEQCAAIAU2AgQgBRDnASAAQQA2AgggAEIANwIAQQAhAwsCQCABQYCAgIAETw0AQf////8DIANBAXUiBCABIAEgBEkbIANB/P///wdPGyIDQYCAgIAETw0AIAAgA0ECdCIDEOYBIgc2AgAgACADIAdqNgIIIAIqAgAhCyAHIQMgAUECdCIJQQRrIgFBAnZBAWpBB3EiBgRAQQAhBANAIAMgCzgCACADQQRqIQMgBEEBaiIEIAZHDQALCyAHIAlqIQQgAUEcTwRAA0AgAyALOAIcIAMgCzgCGCADIAs4AhQgAyALOAIQIAMgCzgCDCADIAs4AgggAyALOAIEIAMgCzgCACADQSBqIgMgBEcNAAsLIAAgBDYCBA8LEAsACyUBAX8gAUEXTQR/IAAgAUGgHmxqIgEoAsAVIAEoAsQVRwUgAgsLvBYBBH8gAARAIAAoArCTCiIBBEAgACABNgK0kwogACgCuJMKGiABEOcBCyAAKAKMvQkiAQRAIAAgATYCkL0JIAAoApS9CRogARDnAQsgACgCgL0JIgEEQCAAIAE2AoS9CSAAKAKIvQkaIAEQ5wELIAAoAvC8CSIBBEAgACABNgL0vAkgACgC+LwJGiABEOcBCyAAKALsvAkhASAAQQA2Auy8CSABBEAgARAzEOcBCyAAKALovAkhASAAQQA2Aui8CSABBEAgARAzEOcBCyAAKALcvAkiAQRAIAAgATYC4LwJIAAoAuS8CRogARDnAQsgACgC0LwJIgEEQCAAIAE2AtS8CSAAKALYvAkaIAEQ5wELIAAoAsS8CSIBBEAgACABNgLIvAkgACgCzLwJGiABEOcBCyAAKAK4vAkiAQRAIAAgATYCvLwJIAAoAsC8CRogARDnAQsgACgCrLwJIgEEQCAAIAE2ArC8CSAAKAK0vAkaIAEQ5wELIAAoAqS8CSEBIABBADYCpLwJIAEEQCABEH8Q5wELIAAoApy8CSEBIABBADYCnLwJIAEEQCABEIABEOcBCyAAKAKQvAkiAQRAIAAgATYClLwJIAAoApi8CRogARDnAQsgACgChLwJIgEEQCAAIAE2Aoi8CSAAKAKMvAkaIAEQ5wELIAAoAvi7CSIBBEAgACABNgL8uwkgACgCgLwJGiABEOcBCyAAKALsuwkiAQRAIAAgATYC8LsJIAAoAvS7CRogARDnAQsgACgC4LsJIgEEQCAAIAE2AuS7CSAAKALouwkaIAEQ5wELIAAoAuC5CSIBBEAgACABNgLkuQkgACgC6LkJGiABEOcBCyAAKALUuQkiAQRAIAAgATYC2LkJIAAoAty5CRogARDnAQsgACgCyLkJIgEEQCAAIAE2Asy5CSAAKALQuQkaIAEQ5wELIAAoAry5CSIBBEAgACABNgLAuQkgACgCxLkJGiABEOcBCyAAKAKouQkiAQRAIAAgATYCrLkJIAAoArC5CRogARDnAQsgACgCgLkJIgEEQCAAIAE2AoS5CSAAKAKIuQkaIAEQ5wELIAAoAtyNCSIBBEAgACABNgLgjQkgACgC5I0JGiABEOcBCyAAKALQjQkiAQRAIAAgATYC1I0JIAAoAtiNCRogARDnAQsgACgCxI0JIgEEQCAAIAE2AsiNCSAAKALMjQkaIAEQ5wELIAAoAriNCSIBBEAgACABNgK8jQkgACgCwI0JGiABEOcBCyAAKAKsjQkiAQRAIAAgATYCsI0JIAAoArSNCRogARDnAQsgACgCoI0JIgEEQCAAIAE2AqSNCSAAKAKojQkaIAEQ5wELIAAoApSNCSIBBEAgACABNgKYjQkgACgCnI0JGiABEOcBCyAAKAKIjQkiAQRAIAAgATYCjI0JIAAoApCNCRogARDnAQsgACgC/IwJIgEEQCAAIAE2AoCNCSAAKAKEjQkaIAEQ5wELIAAoAuyMCSIBBEAgACABNgLwjAkgACgC9IwJGiABEOcBCyAAKALgjAkiAQRAIAAgATYC5IwJIAAoAuiMCRogARDnAQsgACgCzIwJIgEEQCAAIAE2AtCMCSAAKALUjAkaIAEQ5wELIAAoArCMCSEBIABBADYCsIwJIAEEQCABEIEBEOcBCyAAKAKsjAkhASAAQQA2AqyMCSABBEAgARCCARDnAQsgACgCqIwJIQEgAEEANgKojAkgAQRAIAEQggEQ5wELIAAoAqSMCSEBIABBADYCpIwJIAEEQCABEIIBEOcBCyAAKAKQjAkhASAAQQA2ApCMCSABBEAgARBEEOcBC0GQjAkhAwNAIAAgA0HIAGsiA2oiASgCOCICBEAgASACNgI8IAEoAkAaIAIQ5wELIAEoAiwiAgRAIAEgAjYCMCABKAI0GiACEOcBCyABKAIYIgIEQCABIAI2AhwgASgCIBogAhDnAQsgASgCDCICBEAgASACNgIQIAEoAhQaIAIQ5wELIAEoAgAiAgRAIAEgAjYCBCABKAIIGiACEOcBCyADQZiICUcNAAsgACgCjIgJIgEEQCAAIAE2ApCICSAAKAKUiAkaIAEQ5wELIAAoAoCICSIBBEAgACABNgKEiAkgACgCiIgJGiABEOcBCyAAQfyHCWpBABAdIAAoAsCHCSIBBEAgACABNgLEhwkgACgCyIcJGiABEOcBCyAAQejaB2ohAkGU7QAhAQNAIAIgAUEMayIBaiIDKAIAIgQEQCADIAQ2AgQgAygCCBogBBDnAQsgAUHU6wBHDQALIAIoApBrIgEEQCACIAE2ApRrIAIoAphrGiABEOcBCyACKAKEayIBBEAgAiABNgKIayACKAKMaxogARDnAQsgAigC6GoiAQRAIAIgATYC7GogAigC8GoaIAEQ5wELQeTqACEBA0AgAiABQQxrIgFqIgMoAgAiBARAIAMgBDYCBCADKAIIGiAEEOcBCyABQaTpAEcNAAsgACgC3NoHIgEEQCAAIAE2AuDaByAAKALk2gcaIAEQ5wELIAAoAqjaByIBBEAgACABNgKs2gcgACgCsNoHGiABEOcBCyAAKAKc2gciAQRAIAAgATYCoNoHIAAoAqTaBxogARDnAQsgACgCkNoHIgEEQCAAIAE2ApTaByAAKAKY2gcaIAEQ5wELIAAoAtzYByIBBEAgACABNgLg2AcgACgC5NgHGiABEOcBCyAAKALQ2AciAQRAIAAgATYC1NgHIAAoAtjYBxogARDnAQsgACgCqKcHIQEgAEEANgKopwcgAQRAIAEQ5wELIAAoApynByIBBEAgACABNgKgpwcgACgCpKcHGiABEOcBCyAAKAKQpwciAQRAIAAgATYClKcHIAAoApinBxogARDnAQsgACgChKcHIgEEQCAAIAE2AoinByAAKAKMpwcaIAEQ5wELIAAoAvimByIBBEAgACABNgL8pgcgACgCgKcHGiABEOcBCyAAKALwpQciAQRAIAAgATYC9KUHIAAoAvilBxogARDnAQsgACgC5KUHIgEEQCAAIAE2AuilByAAKALspQcaIAEQ5wELIAAoAtilByIBBEAgACABNgLcpQcgACgC4KUHGiABEOcBCyAAKALMpQciAQRAIAAgATYC0KUHIAAoAtSlBxogARDnAQsgACgCwKUHIgEEQCAAIAE2AsSlByAAKALIpQcaIAEQ5wELIAAoArSlByIBBEAgACABNgK4pQcgACgCvKUHGiABEOcBC0HwpAchAwNAIAAgA0EMayIDaiICKAIAIgEEQCACIAE2AgQgAigCCBogARDnAQtB0KIHIQEgA0HQogdHDQALA0AgACABQQxrIgFqIgIoAgAiAwRAIAIgAzYCBCACKAIIGiADEOcBCyABQbCgB0cNAAsgACgCpKAHIgEEQCAAIAE2AqigByAAKAKsoAcaIAEQ5wELIAAoApigByIBBEAgACABNgKcoAcgACgCoKAHGiABEOcBCyAAKAKk1wUiAQRAIAAgATYCqNcFIAAoAqzXBRogARDnAQsgACgC7NYFIgEEQCAAIAE2AvDWBSAAKAL01gUaIAEQ5wELIAAoAuDWBSIBBEAgACABNgLk1gUgACgC6NYFGiABEOcBCyAAKAKQ1gUiAQRAIAAgATYClNYFIAAoApjWBRogARDnAQtBkNYFIQMDQCAAIANBoB5rIgNqIgEoAuwZIQIgAUEANgLsGSACBEAgAhDnAQsgASgCvBUiAgRAIAEgAjYCwBUgASgCxBUaIAIQ5wELIAEoArAVIgIEQCABIAI2ArQVIAEoArgVGiACEOcBCyADQRBHDQALIAAQ5wELC08BAX8jAEEQayICJAAgACgCpJQKIAFIBEAgACABNgKklAogAkEANgIMIABBgL0JaiABQQZsIAJBDGoQBwsgACgCgL0JIQAgAkEQaiQAIAALHgEBfyMAQRBrIgAkACAAQaAJNgIAQcAOIAAQ9wEAC6YBAQN/IwBBEGsiAyQAQRggAkEAIAJBAEobIgIgAkEYThshAgJAAkAgACgCvJMKIgUgAUgEQCAAKALAkwohBAwBCyACIAAoAsCTCiIETA0BCyAAIAIgBCACIARKGyICNgLAkwogACABIAUgASAFShsiATYCvJMKIANBADYCDCAAQbCTCmogASACbEEBdCADQQxqEAcLIAAoArCTCiEAIANBEGokACAACwkAIAAoAryTCgsJACAAQcSTCmoLqgMAIAFBF00EQCAAIAFByABsaiIBIAhBAEc6APGnByABIAxBAEc6APCnByABIAM2ArSnByABIAI2ArCnByABQbCnB2ohASACQQhrQXZNBEAgAUF/NgIACyADQQBIBEAgAUEANgIECyABIAtEAAAAAAAAAAAgC71CAYZCgICAgICAgHBUGzkDOCABIApEAAAAAAAAAAAgCr1CAYZCgICAgICAgHBUGzkDMCABIAlEAAAAAAAAGMAgCb1CAYZCgICAgICAgHBUGzkDKCABIAdEAAAAAAAAOMAgB71CAYZCgICAgICAgHBUGzkDICABIAVEAAAAAAAAAAAgBb1CAYZCgICAgICAgHBUGzkDECABRHsUrkfheoQ/RAAAAAAAAEJAIAZEAAAAAAAA8D8gBr1CAYZCgICAgICAgHBUGyILIAtEAAAAAAAAQkBkGyALRHsUrkfheoQ/Yxs5AxggAUQAAAAAAAAkQEQAAAAAAIjTQCAERAAAAAAAQI9AIAS9QgGGQoCAgICAgIBwVBsiCyALRAAAAAAAiNNAZBsgC0QAAAAAAAAkQGMbOQMICwvrAwEBfyMAQdAAayINJAAgDSADNgJMIA0gAjYCSCANIAw5A0AgDSALOQM4IA0gCjkDMCANIAk5AyggDSAIOQMgIA0gBzkDGCANIAY5AxAgDSAFOQMIIA0gBDkDAAJAIAFBB0sNACAAIAFB0ABsaiIAQfC0B2oiASANQdAA/AoAACAAKQPwtAdCAYZCgICAgICAgHBaBEAgAUKAgICAgIDArMAANwMACyABKQMIQgGGQoCAgICAgIBwWgRAIAFCADcDCAsgASkDEEIBhkKAgICAgICAcFoEQCABQgA3AxALIAEpAxhCAYZCgICAgICAgHBaBEAgAUKAgICAgIDArMAANwMYCyABKQMgQgGGQoCAgICAgIBwWgRAIAFCADcDIAsgASkDKEIBhkKAgICAgICAcFoEQCABQoCAgICAgMCswAA3AygLIAErAzAiBL1CAYZCgICAgICAgHBaBEAgAUKAgICAgICAgMAANwMwRAAAAAAAAABAIQQLIAEpAzhCAYZCgICAgICAgHBaBEAgAUIANwM4CyABKQNAQgGGQoCAgICAgIBwWgRAIAFCADcDQAsgBEQAAAAAAAAAAGUEQCABQoCAgICAgICAwAA3AzALIAEoAkhBGGtBZksNACABQX82AkgLIA1B0ABqJAALrwUBA38jAEEwayIKJAAgCiAINgIoIAogBzkDICAKIAY5AxggCiAFOQMQIAogBDkDCCAKIAM2AgAgCiAJQQBHOgAsIAFBF00EQCAKKwMYIgREAAAAAAAA8D8gBL1CAYZCgICAgICAgHBUGyIERHsUrkfheoQ/IAREexSuR+F6hD9kGyIERAAAAAAAAEJAIAREAAAAAAAAQkBjGyEGIAorAxAiBEQAAAAAAAAAACAEvUIBhkKAgICAgICAcFQbIgREAAAAAAAAQsAgBEQAAAAAAABCwGQbIgREAAAAAAAAQkAgBEQAAAAAAABCQGMbIQcgCisDCCIERAAAAAAAQI9AIAS9QgGGQoCAgICAgIBwVBsiBEQAAAAAAAAkQCAERAAAAAAAACRAZBsiBEQAAAAAAIjTQCAERAAAAAAAiNNAYxshBCAKKAIoIghBACAIQQVJGyELQQIgCigCACIIIAhBCk8bIQggCisDICIFRAAAAAAAADhAIAW9QgGGQoCAgICAgIBwVBshBSAAIgMgAUGgHmxqIglBEGohASAKLQAsIQwgCigCBCEAAkACQCACQQBHIgIgCS0AECIJRw0AIAEoAgggCEcNACABKwMQIARiDQAgASsDGCAHYg0AIAErAyAgBmINACABKwMoIAViDQAgASgCMCALRw0AIAEtADQgDEYNAQsgA0EBOgDh1wULAkAgAg0AIAlFDQAgAUIANwOgESABQgA3A5gRIAFCADcDkBEgAUIANwOIESABQgA3A4ARIAFCADcDsBEgAUIANwO4ESABQoCAgICAgNDHQDcDwBEgAUIANwOoEQsgASAMOgA0IAEgCzYCMCABIAU5AyggASAGOQMgIAEgBzkDGCABIAQ5AxAgASAANgIMIAEgCDYCCCABIAI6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AAsCQCACKALwjAkgAigC7IwJIgRrIgFBAEwNACABRQ0AIARBACAB/AsACyACQQA2AviMCSACKAKcvAkiAQRAAkAgASgCQCABKAI8IgNrIgRBAEwNACAERQ0AIANBACAE/AsACwJAIAEoAkwgASgCSCIDayIEQQBMDQAgBEUNACADQQAgBPwLAAsCQCABKAJYIAEoAlQiA2siBEEATA0AIARFDQAgA0EAIAT8CwALAkAgASgCZCABKAJgIgNrIgRBAEwNACAERQ0AIANBACAE/AsACwJAIAEoAqgBIAEoAqQBIgNrIgRBAEwNACAERQ0AIANBACAE/AsACyABQgA3A7ABIAFBADYCoAELIAIQICACQfjkBWpBAEGAAvwLACACQgA3A6C5CSACQoCAgIBwNwKUuQkgAkEANgKcuQkCQCACKAKsuQkgAigCqLkJIgRrIgFBAEwNACABRQ0AIARBACAB/AsACyACKAKopwchASMAQYA8ayIAJAAgASgCwPARQQBKBEAgAUHA2AdqIRIgAEEIaiETIABB2CVqIRQgAEGYI2ohFSAAQYAYaiEWIABBoBNqIRcgAEH4J2ohByAAQbAnaiEIIABB+CZqIQkgAEHoJmohAyAAQcAlaiEPIABBqCVqIRAgAEH4JGohCiAAQeAkaiENIABByyJqIRggAEGYImohBSAAQdgXaiELA0AgAEHgKGogEiAMQeAobGoiEUGgE/wKAAAgE0EAQfgS/AsAIABCgICAgICAgPg/NwP4AiAAQQA2AvACIABBAToACCAAQv////8PNwMAQYADIQ4DQCAAIA5qIgRBADYCGCAEQgA3AxAgBEIANwMIIARCADcDACAEQgA3AyAgBEIANwMoIARCADcDMCAEQQA2AjggBEIANwNAIARCADcDSCAEQgA3A1AgBEEANgJYIARCADcDYCAEQgA3A2ggBEIANwNwIARBADYCeCAEQQA2ApgBIARCADcDkAEgBEIANwOIASAEQgA3A4ABIARBADYCuAEgBEIANwOwASAEQgA3A6gBIARCADcDoAEgBEIANwPAASAEQgA3A8gBIARCADcD0AEgBEEANgLYASAEQgA3A+ABIARCADcD6AEgBEIANwPwASAEQQA2AvgBIA5BgAJqIg5BgBNHDQALIABBADYCmBMgAEKAgICAcDcDkBMgAEKAgICAcDcDiBMgAEKAgICAcDcDgBMgF0EAQZAE/AsAIABBADYC0BcgAEKAgICAgICA/P8ANwPIFyAAQoCAgICAgID8/wA3A8AXIABCADcDuBcgAEKAgICAgICA/P8ANwOwFyALQgA3AxggC0IANwMQIAtCADcDCCALQgA3AwAgAEKAgICAgICAp8AANwP4FyAWQQBBlAr8CwAgBUEAOwEwIAVCADcDKCAFQgA3AyAgBUIANwMYIAVCADcDECAFQgA3AwggBUIANwMAIABBAToAyiIgGEEAQckA/AsAIBVBAEHCAfwLACANQgA3AxAgDUIANwMIIA1CADcDACAKQX82AhggCkJ/NwMQIApCfzcDCCAKQn83AwAgAEEANgKgJSAAQoCAgICAgID4PzcDmCUgAEEBNgKUJSAQQgA3AwggEEIANwMAIABCgICAgICAgPj/ADcDuCUgD0IANwMIIA9CADcDACAAQoCAgICAgID8/wA3A9AlIBRBAEGAAfwLACAAQQE6AOAmIABCgICAgICAgPz/ADcD2CYgA0IANwMwIANCADcDKCADQgA3AyAgA0IANwMYIANCADcDECADQgA3AwggA0IANwMAIABCgICAgICAgPg/NwPwJiAJQgA3AxggCUIANwMQIAlCADcDCCAJQgA3AwAgAEKAgICAgICA+L9/NwOoJyAAQoCAgICAgID4v383A6AnIABBBzYCnCcgAEEBOgCYJyAIQgA3AyggCEIANwMgIAhCADcDGCAIQgA3AxAgCEIANwMIIAhCADcDACAAQoCAgICAgID4PzcD8CcgAEIANwPoJyAAQoCAgICAgID4v383A+AnIAdCADcDKCAHQgA3AyAgB0IANwMYIAdCADcDECAHQgA3AwggB0IANwMAIABBADYC2CggAEIANwPQKCAAQoCAgICAgID4PzcDyCggAEKAgICAgICA+D83A8AoIABCADcDuCggAEKAgICAgICA+L9/NwOwKCAAQoCAgICAgICEwAA3A6goIABBADYCpCggAEKAgICAgIDQx0A3A5goIBEgAEHcKPwKAAAgESAAQeAoakGcE/wKAAAgDEEBaiIMIAEoAsDwEUgNAAsLIAFCfzcDuOMYIAFCADcDoNUYIAFBADoAmPwZIAFBADYCwOMYIAFBADYCtOMYIAFBADYC8PkZIAFBADoAgPoZIAFCADcD+PkZIAFCADcD6PkZIAFBuOQYakEAQdA8/AsAIABBgDxqJAAgAkIANwPw2AdEAAAAAAAA8D8hGSACKwPA1gUgAisD0NYFRAAAAAAAAAAAIAItAODXBRugIhpEAAAAAAAAAABiBEBEAAAAAAAAJEAgGkQAAAAAAAA0QKMQ1wEhGQsgAiAZOQPY1gUgAiACKAKo1wUgAigCpNcFIgFrQQN1IgBBAEoEfAJAIABBB3EiBUUEQCAAIQQMAQtBACEDIAAhBANAIAEgGTkDACAEQQFrIQQgAUEIaiEBIANBAWoiAyAFRw0ACwsgAEEITwRAA0AgASAZOQM4IAEgGTkDMCABIBk5AyggASAZOQMgIAEgGTkDGCABIBk5AxAgASAZOQMIIAEgGTkDACABQUBrIQEgBEEISiEDIARBCGshBCADDQALCyACKwPY1gUFIBkLOQO41wUgAkKAgICAgICAgEA3A7DXBSACIACtNwPA1wVBACEFIAIoAoDICCIBIAJB6NoHaiABGyIDQaAJakEAQYDgAPwLAAJAIAMoAqhpIAMoAqRpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoArRpIAMoArBpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAsBpIAMoArxpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAsxpIAMoAshpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAthpIAMoAtRpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAuRpIAMoAuBpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAvBpIAMoAuxpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAvxpIAMoAvhpIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAohqIAMoAoRqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoApRqIAMoApBqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAqBqIAMoApxqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAqxqIAMoAqhqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoArhqIAMoArRqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAsRqIAMoAsBqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAtBqIAMoAsxqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAtxqIAMoAthqIgBrIgFBAEwNACABRQ0AIABBACAB/AsACwJAIAMoAuxqIAMoAuhqIgFrQQN1IgRBAEwNAAJAIARBB3EiB0UEQCAEIQAMAQsgBCEAA0AgAUKAgICAgICA+D83AwAgAEEBayEAIAFBCGohASAFQQFqIgUgB0cNAAsLIARBB00NAANAIAFCgICAgICAgPg/NwM4IAFCgICAgICAgPg/NwMwIAFCgICAgICAgPg/NwMoIAFCgICAgICAgPg/NwMgIAFCgICAgICAgPg/NwMYIAFCgICAgICAgPg/NwMQIAFCgICAgICAgPg/NwMIIAFCgICAgICAgPg/NwMAIAFBQGshASAAQQhKIQUgAEEIayEAIAUNAAsLQQAhASADQQA2AoBrIANBADYC5GogA0EANgKgaSADQoCAgICAgID4PzcDuGsgA0KAgICAgICA+D83A7BrIANCADcDqGsgA0IANwKcayADIAMoAgC3OQP4agJAAkACQCADKALIa0EBaw4DAAIBAgtBAiEBCyADIAE2AshrC0EAIQEgAkGo2ghqQQBB7BT8CwAgAkIANwOg7wggAkIANwOY7wggAkKAgICAgICA+D83A6jvCCACQbDvCGpBAEHsFPwLACACQgA3A6iECSACQgA3A6CECSACQoCAgICAgID4PzcDsIQJIAIoAsCECUEASgRAIAJBADYCwIQJIAIgAigCvIQJNgK4hAkLAkACQAJAIAIoAsyHCUEBaw4DAAIBAgtBAiEBCyACIAE2AsyHCQsgAigCpIwJIgEEQCABECELIAIoAqiMCSIBBEAgARAhCyACKAKsjAkiAQRAIAEQIQsgAigCsIwJIgEEQCABECILIAIoAqS8CSIBBEAgARAjCyACKAK8jAkEQAJAIAItAKjWBUEBRw0AIAIQJEUNACACLQCg1wVBAUYEQCAGIAIQJSAGLQAAQQFGBEAgAigCpIwJRQ0CCyAGLQABIgFBAUYEQCACKAKojAlFDQILIAYtAAJBAUYEQCACKAKwjAlFDQIgAkGojAlBrIwJIAEbaigCAEUNAgsgBi0AA0EBRgRAIAIoAqS8CUUNAgsgBi0ABEEBRgRAIAIoApy8CUUNAgtBACEBIAYoAgwhAwNAIAMgAXYiBEEBcQRAIAIgAUGgHmxqKAL8GUUNAwsgBEECcQRAIAIgAUGgHmxqKAKcOEUNAwsgBEEEcQRAIAIgAUGgHmxqKAK8VkUNAwsgAUEDaiIBQRhHDQALIAYoAgggAigCmNcFSg0BCyACECYLIAJBADYCvIwJIAIgAigCwIwJNgLEjAkLIAZBEGokAAvpBwEDfwJAIAAoAvSJCSAAKALwiQkiAmsiAUEATA0AIAFFDQAgAkEAIAH8CwALAkAgACgCgIoJIAAoAvyJCSICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAKgigkgACgCnIoJIgJrIgFBAEwNACABRQ0AIAJBACAB/AsACwJAIAAoAqyKCSAAKAKoigkiAmsiAUEATA0AIAFFDQAgAkEAIAH8CwALIABBADYCtIoJIABBADYClIoJAkAgACgCvIoJIAAoAriKCSICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKALIigkgACgCxIoJIgJrIgFBAEwNACABRQ0AIAJBACAB/AsACwJAIAAoAuiKCSAAKALkigkiAmsiAUEATA0AIAFFDQAgAkEAIAH8CwALAkAgACgC9IoJIAAoAvCKCSICayIBQQBMDQAgAUUNACACQQAgAfwLAAsgAEEANgL8igkgAEEANgLcigkCQCAAKAKEiwkgACgCgIsJIgJrIgFBAEwNACABRQ0AIAJBACAB/AsACwJAIAAoApCLCSAAKAKMiwkiAmsiAUEATA0AIAFFDQAgAkEAIAH8CwALAkAgACgCsIsJIAAoAqyLCSICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAK8iwkgACgCuIsJIgJrIgFBAEwNACABRQ0AIAJBACAB/AsACyAAQQA2AsSLCSAAQQA2AqSLCQJAIAAoAsyLCSAAKALIiwkiAmsiAUEATA0AIAFFDQAgAkEAIAH8CwALAkAgACgC2IsJIAAoAtSLCSICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAL4iwkgACgC9IsJIgJrIgFBAEwNACABRQ0AIAJBACAB/AsACwJAIAAoAoSMCSAAKAKAjAkiAmsiAUEATA0AIAFFDQAgAkEAIAH8CwALIABBADYCjIwJIABBADYC7IsJIAAoAui8CSIBBEACQCABKAIEIAEoAgAiA2siAkEATA0AIAJFDQAgA0EAIAL8CwALAkAgASgCQCABKAI8IgNrIgJBAEwNACACRQ0AIANBACAC/AsACwJAIAEoAlQgASgCUCIDayICQQBMDQAgAkUNACADQQAgAvwLAAsgAUEANgJMIAFCADcCXAJAIAAoAuy8CSIAKAIEIAAoAgAiAmsiAUEATA0AIAFFDQAgAkEAIAH8CwALAkAgACgCQCAAKAI8IgJrIgFBAEwNACABRQ0AIAJBACAB/AsACwJAIAAoAlQgACgCUCICayIBQQBMDQAgAUUNACACQQAgAfwLAAsgAEEANgJMIABCADcCXAsL1gQBAn8CQCAAKAKkASAAKAKgASICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAK8ASAAKAK4ASICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKALUASAAKALQASICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAKEAiAAKAKAAiICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAKQAiAAKAKMAiICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAKwASAAKAKsASICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKALIASAAKALEASICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKALgASAAKALcASICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAKcAiAAKAKYAiICayIBQQBMDQAgAUUNACACQQAgAfwLAAsCQCAAKAKoAiAAKAKkAiICayIBQQBMDQAgAUUNACACQQAgAfwLAAsgAEIANwOwAiAAKAKABUEASgRAIABBADYCgAUgAEHUAmogAEG0A2oQhAEgAEHsAmogAEHMA2oQhAEgAEGEA2ogAEHkA2oQhAEgAEGcA2ogAEH8A2oQhAEgACAAKAKcBDYClAQLIAAoAqAJQQBKBEAgAEEANgKgCSAAQdQHaiAAQbQIahCEASAAQewHaiAAQcwIahCEASAAQYQIaiAAQeQIahCEASAAQZwIaiAAQfwIahCEASAAIAAoApgJNgKUCSAAIAAtAJ0JOgCcCQsLgQMBBn8CQCAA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IgEtAABBAUcNACABLQCgF0EBRw0AIAEoAggiAUEISw0AQQEgAXRBpgJxRQ0AIAAgAmpB0RdqLQAARQ0AQQEhBQwCCyADQQRqIgMgBEcNAAsLIAAgBToAqLwJQRAhBCAAQRBqIQEDQCABKALoD0EASgRAIAFBOGogAUGQCGpB1Af8CgAAIAFCADcDmAggAUECNgKUCCABQQA6AJAIIAFCADcDoAggAUIANwOwCCABQoCAgICAgID4PzcDqAggAUIANwO4CCABQgA3A8AIIAFCADcDyAggAUIANwPYCCABQoCAgICAgID4PzcD0AggAUIANwPgCCABQgA3A+gIIAFCADcD8AggAUIANwOACSABQoCAgICAgID4PzcD+AggAUIANwOICSABQgA3A5AJIAFCADcDmAkgAUIANwOoCSABQoCAgICAgID4PzcDoAkgAUIANwOwCSABQgA3A7gJIAFCADcDwAkgAUKAgICAgICA+D83A8gJIAFCADcD0AkgAUIANwPYCSABQgA3A+AJIAFCADcD6AkgAUKAgICAgICA+D83A/AJIAFCADcD+AkgAUIANwOACiABQgA3A4gKIAFCADcDkAogAUKAgICAgICA+D83A5gKIAFCADcDoAogAUIANwOoCiABQgA3A7AKIAFCADcDuAogAUIANwPICiABQoCAgICAgID4PzcDwAogAUIANwPQCiABQgA3A9gKIAFCADcD4AogAUIANwPwCiABQoCAgICAgID4PzcD6AogAUIANwP4CiABQgA3A4ALIAFCADcDiAsgAUIANwOYCyABQoCAgICAgID4PzcDkAsgAUIANwOgCyABQgA3A6gLIAFCADcDsAsgAUIANwPACyABQoCAgICAgID4PzcDuAsgAUIANwPICyABQgA3A9ALIAFCADcD2AsgAUKAgICAgICA+D83A+ALIAFCADcDgAwgAUIANwP4CyABQgA3A/ALIAFCADcD6AsgAUKAgICAgICA+D83A4gMIAFCADcDqAwgAUIANwOgDCABQgA3A5gMIAFCADcDkAwgAUKAgICAgICA+D83A7AMIAFCADcD0AwgAUIANwPIDCABQgA3A8AMIAFCADcDuAwgAUKAgICAgICA+D83A9gMIAFCADcD+AwgAUIANwPwDCABQgA3A+gMIAFCADcD4AwgAUKAgICAgICA+D83A4AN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AjAiAQRAIAAgATYCNCAAKAI4GiABEOcBCyAAKAIkIgEEQCAAIAE2AiggACgCLBogARDnAQsgACgCGCIBBEAgACABNgIcIAAoAiAaIAEQ5wELIAAoAgwiAQRAIAAgATYCECAAKAIUGiABEOcBCyAAKAIAIgEEQCAAIAE2AgQgACgCCBogARDnAQsgAAsJACAAKALYjAkLLAEBfEGACEGAEEGAICAAKwMAIgFEAAAAAABq+EBlGyABRAAAAAAAauhAZRsLnAEBA38gAEGIjglqIQMgAEHs7glqIQFBACEAA0AgASAAQQJ0aiADIABBA3RqKwMAtjgCACAAQRhGRQRAIAEgAEEBciICQQJ0aiADIAJBA3RqKwMAtjgCACABIABBAnIiAkECdGogAyACQQN0aisDALY4AgAgASAAQQNyIgJBAnRqIAMgAkEDdGorAwC2OAIAIABBBGohAAwBCwsgAQuEAwICfgZ/An8gAEGw8wlqIQkgAEGwgwpqIQpBgAQgAiACQYAEThshBkEAIQICQCABQRhLDQAgBkEATA0AIAFBGEYEQCAAKQPYuAkiBCAAKQPguAkiA31CgQRaBEAgACAEQoAEfSIDNwPguAkLIAMgBFoNASAAQdiYCWohBSAAQdioCWohBwNAAkAgCSACQQJ0IgFqIAUgA6dB/wNxQQJ0IghqKgIAOAIAIAEgCmogByAIaioCADgCACACQQFqIQIgA0IBfCIDIARaDQAgAiAGSA0BCwsgACADNwPguAkgAgwCCyAAIAFBoB5saigC/BkiBUUNACAFKQOAICIEIAUpA4ggIgN9QoEEWgRAIAUgBEKABH0iAzcDiCALIAMgBFoNACAFQYAQaiEHA0ACQCAJIAJBAnQiAWogBSADp0H/A3FBAnQiCGoqAgA4AgAgASAKaiAHIAhqKgIAOAIAIAJBAWohAiADQgF8IgMgBFoNACACIAZIDQELCyAFIAM3A4ggCyACCwsJACAAQbDzCWoLnwECAXwBfiABQRdNBEAgACABQaAebGogAkQAAAAAAACQPyACRAAAAAAAAJA/ZBsiA0QAAAAAAABQQCADRAAAAAAAAFBAYxsiA0QAAAAAAAAAACADIAK9IgRCAFMbRAAAAAAAAAAAIARC////////////AINCgICAgICAgAh9QoCAgICAgIDw/wBUGyAEQgF9Qv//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gICAgICA+D83A8jgBSAAQgA3A9jgBSAAQgA3A+DgBSAAQgA3A+jgBSAAQoCAgICAgID4PzcD8OAFIABCADcD+OAFIABCADcDgOEFIABCADcDiOEFIABCADcDkOEFIABCADcDoOEFIABCgICAgICAgPg/NwOY4QUgAEIANwOo4QUgAEIANwOw4QUgAEIANwO44QUgAEKAgICAgICA+D83A8DhBSAAQgA3A8jhBSAAQgA3A9DhBSAAQgA3A9jhBSAAQgA3A+DhBSAAQoCAgICAgID4PzcD6OEFIABCADcD8OEFIABCADcD+OEFIABCADcDgOIFIABCADcDiOIFIABCgICAgICAgPg/NwOQ4gUgAEIANwOY4gUgAEIANwOg4gUgAEIANwOo4gUgAEIANwOw4gUgAEIANwPA4gUgAEKAgICAgICA+D83A7jiBSAAQgA3A8jiBSAAQgA3A9DiBSAAQgA3A9jiBSAAQgA3A+jiBSAAQoCAgICAgID4PzcD4OIFIABCADcD8OIFIABCADcD+OIFIABCADcDgOMFIABCADcDkOMFIABCgICAgICAgPg/NwOI4wUgAEIANwOY4wUgAEIANwOg4wUgAEIANwOo4wUgAEIANwO44wUgAEKAgICAgICA+D83A7DjBSAAQgA3A8DjBSAAQgA3A8jjBSAAQgA3A9DjBSAAQoCAgICAgID4PzcD2OMFIABCADcD+OMFIABCADcD8OMFIABCADcD6OMFIABCADcD4OMFIABCgICAgICAgPg/NwOA5AUgAEIANwOg5AUgAEIANwOY5AUgAEIANwOQ5AUgAEIANwOI5AUgAEKAgICAgICA+D83A6jkBSAAQgA3A8jkBSAAQgA3A8DkBSAAQgA3A7jkBSAAQgA3A7DkBSAAQoCAgICAgID4PzcD0OQFIABB2OQFakEAQaIC/AsAIABBAjYCsOcFIABBAToArOcFIABBADYCqOcFIABCgICAgICAgJzAADcDoOcFIABCgICAgICAgPg/NwOY5wUgAEIANwOQ5wUgAEKAgICAgIDQx8AANwOI5wUgAEECNgKA5wUgAEEANgLw3wUgACAuNgLs3wUgACACNgLo3wUgACAgNgLk3wUgAEEBOgDg3wUgACAdNgL01wULIABB4N8FaiAEIAArAwAgACgCrNYFEKcBQQEhAgsgBEEwaiQAIAIhLyAAKAKcjAkhJAJAIAAoArjnBUUEQCAAKAK85wVFDQELQQAhHSMAQTBrIgQkACAAQQA2ArznBSABIAAoApygByAAKAKYoAdrQQN1SgRAIABBmKAHaiABEGYgAEGkoAdqIAEQZgsgAEHQogdqIS0gAEGwoAdqISkgAEHA5wVqISEgAEGAoAdqISMgAEEQaiExA0ACQAJAQQEgHXQiMyAAKAK45wVxBEAgMSAdQaAebGoiAi0AAA0BCyAdICNqQQA6AAAMAQsgBCACKQMwNwMoIAQgAikDKDcDICAEIAIpAyA3AxggBCACKQMYNwMQIAQgAikDEDcDCCAEIAIpAwg3AwAgBEEANgIoIAIoAggiA0EGTUEAQQEgA3RB0QBxG0UEQCAEQQQ2AgAgBCACKwMgIgZEmpmZmZmZuT8gBkSamZmZmZm5P2QbIgZEAAAAAAAAOEAgBkQAAAAAAAA4QGMbOQMYC0EAIS5BCCEDQQEhAgJAAkACQCAEKAIAIh4OCgABAQEBAQABAQIBC0QAAAAAAADwP0QAAAAAAABYQEQAAAAAAAAYQCAEKwMgIgYgBkQAAAAAAAAYQGMbIgYgBkQAAAAAAABYQGQbRAAAAAAAABhAo0QAAAAAAADgP6CcIgYgBkQAAAAAAADwP2Mb/AJBAWpBAXYhAgsgAiEDAkAgHg4HAAEBAQEBAAELRAAAAAAAAPA/RAAAAAAAAFhARAAAAAAAABhAIAQrAyAiBiAGRAAAAAAAABhAYxsiBiAGRAAAAAAAAFhAZBtEAAAAAAAAGECjRAAAAAAAAOA/oJwiBiAGRAAAAAAAAPA/Yxv8AiEuCwJAAkAgHSAjaiIgLQAAQQFHDQAgISAdQdgHbGoiAi0AAEUNACACKAIEIB5HDQAgAigCCCADRw0AIAIoAgwgLkcNACACKAIQRQ0BCyAhIB1B2AdsaiICQgA3AyAgAkKAgICAgICA+D83AxggAkIANwMQIAJCADcDKCACQgA3AzAgAkIANwM4IAJCADcDSCACQoCAgICAgID4PzcDQCACQgA3A1AgAkIANwNYIAJCADcDYCACQgA3A3AgAkKAgICAgICA+D83A2ggAkIANwN4IAJCADcDgAEgAkIANwOIASACQoCAgICAgID4PzcDkAEgAkIANwOYASACQgA3A6ABIAJCADcDqAEgAkIANwOwASACQgA3A8ABIAJCgICAgICAgPg/NwO4ASACQgA3A8gBIAJCADcD0AEgAkIANwPYASACQoCAgICAgID4PzcD4AEgAkIANwPoASACQgA3A/ABIAJCADcD+AEgAkIANwOAAiACQoCAgICAgID4PzcDiAIgAkIANwOQAiACQgA3A5gCIAJCADcDoAIgAkIANwOoAiACQoCAgICAgID4PzcDsAIgAkIANwO4AiACQgA3A8ACIAJCADcDyAIgAkIANwPQAiACQgA3A+ACIAJCgICAgICAgPg/NwPYAiACQgA3A+gCIAJCADcD8AIgAkIANwP4AiACQgA3A4gDIAJCgICAgICAgPg/NwOAAyACQgA3A5ADIAJCADcDmAMgAkIANwOgAyACQgA3A7ADIAJCgICAgICAgPg/NwOoAyACQgA3A7gDIAJCADcDwAMgAkIANwPIAyACQgA3A9gDIAJCgICAgICAgPg/NwPQAyACQgA3A+ADIAJCADcD6AMgAkIANwPwAyACQoCAgICAgID4PzcD+AMgAkIANwOYBCACQgA3A5AEIAJCADcDiAQgAkIANwOABCACQoCAgICAgID4PzcDoAQgAkIANwPABCACQgA3A7gEIAJCADcDsAQgAkIANwOoBCACQoCAgICAgID4PzcDyAQgAkIANwPoBCACQgA3A+AEIAJCADcD2AQgAkIANwPQBCACQoCAgICAgID4PzcD8AQgAkH4BGpBAEGiAvwLACACQQI2AtAHIAJBAToAzAcgAkEANgLIByACQoCAgICAgICcwAA3A8AHIAJCgICAgICAgPg/NwO4ByACQgA3A7AHIAJCgICAgICA0MfAADcDqAcgAkECNgKgByACQQA2AhAgAiAuNgIMIAIgAzYCCCACIB42AgQgAkEBOgAAICBBAToAAAsgISAdQdgHbGoiAyAEIAArAwAgACgCrNYFEKcBQQAhAiAAKAKkoAchHiAAKAKYoAchLiABQQBKBEADQCAuIAJBA3QiIGogKiACQQJ0IidqKgIAuyIGRAAAAAAAAAAAIAYgBqFEAAAAAAAAAABhGyIGOQMAIB4gIGogKAR8ICcgKGoqAgC7IgZEAAAAAAAAAAAgBiAGoUQAAAAAAAAAAGEbBSAGCzkDACACQQFqIgIgAUcNAAsLAkAgAygCFEEATA0AIANBmAVqISUgA0HYAmohKyADQRhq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IAArA4i5BzkDwNQHIAAgACsDkLkHOQPI1AcgACAAKwOguQc5A9DUByAAIAArA6i5BzkD2NQHIAAgACsDsLkHOQPg1AcgACAAKwO4uQc5A+jUByAAIAArA8C5BzkD8NQHIAAgACsDyLkHOQP41AcgACAAKwPQuQc5A4DVByAAIAArA9i5BzkDiNUHIAArA+C5ByEGIAAgAUEfakEgbTYC6NgHIAAgBjkDkNUHIAAoAqinByICQQggACgCsKUHIi1BACAtQQBKGyIwIDBBCE4bNgLo1hgCQCAtQQBMDQAgAiAAKALwpAc2AqjWGCACIAAoApClBzYCyNYYIC1BAUYNACACIAAoAvSkBzYCrNYYIAIgACgClKUHNgLM1hggLUECRg0AIAIgACgC+KQHNgKw1hggAiAAKAKYpQc2AtDWGCAtQQNGDQAgAiAAKAL8pAc2ArTWGCACIAAoApylBzYC1NYYIC1BBEYNACACIAAoAoClBzYCuNYYIAIgACgCoKUHNgLY1hggLUEFRg0AIAIgACgChKUHNgK81hggAiAAKAKkpQc2AtzWGCAtQQZGDQAgAiAAKAKIpQc2AsDWGCACIAAoAqilBzYC4NYYIC1BB0YNACACIAAoAoylBzYCxNYYIAIgACgCrKUHNgLk1hgLIAJBsPsZaiEgIAJBzPoZaiEdIABB6I0JaiEeQQAhAgNAIB0gAkECdCIwaiACIB5qLQAAQQFGBH8gACgC/IwJIAAoAvymByAAKAL4pgdrQQN2IAJsQQN0agVBAAtBACAAKALo2AciA0EASiIEGzYCACAgIDBqIANBACAEGzYCACACQQFqIgJBGUcNAAsgAUEATA0AIABBmNUHaiEtQQAhMANAIAAoAqinByEhIFwgYHwhWkEgIAEgXKciA2siAiACQSBOGyErIB8hBCAqIANBAnQiAmohOiACIChqQQAgKBshJiACICJqQQAgIhshQyACIDZqQQAgNhshHiADISdCACFZIwBBQGoiOCQAAkAgISkDuOMYIl1CAFMNACBaIF1XDQAgISgCwPARIilBAEwNACAhQcDYB2ohICBaIF19uSEHICErAwAhCSAhICEoArDjGEEBayIDICEoArTjGCICIAIgA0obQRhsakHA1xhqITdBACEDA0ACQCAgIANB4ChsaiICKAIEIiVBAUsNAAJ8AkAgAkEQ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WSBaIF18g6dBA3RqIAk5AwAgWkIBfCFaIGJCAXwiYiBeUg0ACwsgACsDuNcFBSAGCyAJYQRAIAApA8DXBSAsrHwMAQsgLKwLIVogACAJOQO41wUgACBaNwPA1wULIAQhBQwCCyAECyEFIABCADcDwNcFIAAgLKwgXXxCAX03A7DXBUEBISFBASEECyAAKAKAyAgiHSAAQejaB2oiAiAdGyEiICRBAXEhHUEAIS8gIigCyGshHwJAICItAMRrQQFGBEACQAJAIB8OBAADAwEDCyAiQaAJakEAQYDgAPwLAAJAICIoAqhpICIoAqRpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoArRpICIoArBpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAsBpICIoArxpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAsxpICIoAshpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAthpICIoAtRpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAuRpICIoAuBpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAvBpICIoAuxpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAvxpICIoAvhpIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAohqICIoAoRqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoApRqICIoApBqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAqBqICIoApxqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAqxqICIoAqhqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoArhqICIoArRqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAsRqICIoAsBqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAtBqICIoAsxqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAtxqICIoAthqIgNrIh9BAEwNACAfRQ0AIANBACAf/AsACwJAICIoAuxqICIoAuhqIh9rQQN1Ih5BAEwNAAJAIB5BB3EiJEUEQCAeIQMMAQsgHiEDA0AgH0KAgICAgICA+D83AwAgA0EBayEDIB9BCGohHyAvQQFqIi8gJEcNAAsLIB5BB00NAANAIB9CgICAgICAgPg/NwM4IB9CgICAgICAgPg/NwMwIB9CgICAgICAgPg/NwMoIB9CgICAgICAgPg/NwMgIB9CgICAgICAgPg/NwMYIB9CgICAgICAgPg/NwMQIB9CgICAgICAgPg/NwMIIB9CgICAgICAgPg/NwMAIB9BQGshHyADQQhKIS8gA0EIayEDIC8NAAsLICJBADYCgGsgIkEANgLkaiAiQQA2AqBpICJCgICAgICAgPg/NwO4ayAiQoCAgICAgID4PzcDsGsgIkIANwOoayAiQgA3ApxrICIgIigCCDYC0GsgIiAiKAIAtzkD+GoLICJBATYCyGsgHUUNASAiQQI2AshrICIgIigCwGs2AsxrDAELIB9BAWtBAUsNACAiQQM2AshrCyAAKAKAyAgiOCACIDgbKALIayEvIAAoAsyHCSECAkAgACgCyIQJIgMEQAJAAkACQAJAIAIOBAADAwEDCyAAQajaCGpBAEHsFPwLACAAQgA3A6DvCCAAQgA3A5jvCCAAQoCAgICAgID4PzcDqO8IIABBsO8IakEAQewU/AsAIABCADcDqIQJIABCADcDoIQJIAAgAzYCvIQJIABCgICAgICAgPg/NwOwhAkgAEEANgLAhAkgACADNgK4hAkgAEQAAAAAAABZQEQAAAAAAAAAACAAKwPghAkiBiAGRAAAAAAAAAAAYxsiByAHRAAAAAAAAFlAZBtEAAAAAAAAWUAgBr1CAYZCgICAgICAgHBUGzkDyMgIIABEAAAAAAAAWUBEAAAAAAAAWcAgACsD2IQJIgYgBkQAAAAAAABZwGMbIgcgB0QAAAAAAABZQGQbRAAAAAAAAAAAIAa9QgGGQoCAgICAgIBwVBs5A8DICCAARAAAAAAAAEJARAAAAAAAAAAAIAArA9CECSIGIAZEAAAAAAAAAABjGyIHIAdEAAAAAAAAQkBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbIgY5A7jICCAARAAAAAAAACRAIAZEAAAAAAAANECjENcBOQPoyAggAEEgNgLUhwkgACAAKwPAyAg5A/DICCAAIAArA8jICEQAAAAAAABZQKM5A/jICCAARAAAAAAAAFlARAAAAAAAAAAAIAArA/CECSIGIAZEAAAAAAAAAABjGyIHIAdEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbIgc5A4jJCCAARAAAAAAAAFlARAAAAAAAAFnAIAArA+iECSIGIAZEAAAAAAAAWcBjGyIIIAhEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbIgg5A4DJCCAARAAAAAAAAFlARAAAAAAAAAAAIAArA/iECSIGIAZEAAAAAAAAAABjGyILIAtEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbIgY5A+DICCAAIAc5A9jICCAAIAg5A9DICCAAIAZEAAAAAAAAWUCjOQOQyQgMAQsgACgCvIQJIgIgA0cEQCAAIAM2AryECSAAIAI2AriECSAAIAAoAojICDYCwIQJCyAARAAAAAAAAFlARAAAAAAAAAAAIAArA+CECSIGIAZEAAAAAAAAAABjGyIHIAdEAAAAAAAAWUBkG0QAAAAAAABZQCAGvUIBhkKAgICAgICAcFQbOQPIyAggAEQAAAAAAABZQEQAAAAAAABZwCAAKwPYhAkiBiAGRAAAAAAAAFnAYxsiByAHRAAAAAAAAFlAZBtEAAAAAAAAAAAgBr1CAYZCgICAgICAgHBUGzkDwMgIIABEAAAAAAAAQkBEAAAAAAAAAAAgACsD0IQJIgYgBkQAAAAAAAAAAGMbIgcgB0QAAAAAAABCQGQbRAAAAAAAAAAAIAa9QgGGQoCAgICAgIBwVBs5A7jICCAARAAAAAAAAFlARAAAAAAAAAAAIAArA/iECSIGIAZEAAAAAAAAAABjGyIHIAdEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbOQPgyAggAEQAAAAAAABZQEQAAAAAAAAAACAAKwPwhAkiBiAGRAAAAAAAAAAAYxsiByAHRAAAAAAAAFlAZBtEAAAAAAAAAAAgBr1CAYZCgICAgICAgHBUGzkD2MgIIABEAAAAAAAAWUBEAAAAAAAAWcAgACsD6IQJIgYgBkQAAAAAAABZwGMbIgcgB0QAAAAAAABZQGQbRAAAAAAAAAAAIAa9QgGGQoCAgICAgIBwVBs5A9DICAsgAEEBNgLMhwkgHUUNAiAAQQI2AsyHCSAAIAAoAgw2AtCHCQwCCyAAKAK8hAkiAiADRwRAIAAgAzYCvIQJIAAgAjYCuIQJIAAgACgCiMgINgLAhAkLIABEAAAAAAAAWUBEAAAAAAAAAAAgACsD4IQJIgYgBkQAAAAAAAAAAGMbIgcgB0QAAAAAAABZQGQbRAAAAAAAAFlAIAa9QgGGQoCAgICAgIBwVBs5A8jICCAARAAAAAAAAFlARAAAAAAAAFnAIAArA9iECSIGIAZEAAAAAAAAWcBjGyIHIAdEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbOQPAyAggAEQAAAAAAABCQEQAAAAAAAAAACAAKwPQhAkiBiAGRAAAAAAAAAAAYxsiByAHRAAAAAAAAEJAZBtEAAAAAAAAAAAgBr1CAYZCgICAgICAgHBUGyIGOQO4yAggHQRAIABEAAAAAAAAJEAgBkQAAAAAAAA0QKMQ1wE5A+jICCAAIAArA8DICDkD8MgIIAAgACsDyMgIRAAAAAAAAFlAozkD+MgICyAARAAAAAAAAFlARAAAAAAAAAAAIAArA/iECSIGIAZEAAAAAAAAAABjGyIHIAdEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbIgg5A+DICCAARAAAAAAAAFlARAAAAAAAAAAAIAArA/CECSIGIAZEAAAAAAAAAABjGyIHIAdEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbIgs5A9jICCAARAAAAAAAAFlARAAAAAAAAFnAIAArA+iECSIGIAZEAAAAAAAAWcBjGyIHIAdEAAAAAAAAWUBkG0QAAAAAAAAAACAGvUIBhkKAgICAgICAcFQbIgY5A9DICCAdRQ0BIAAgCzkDiMkIIAAgBjkDgMkIIAAgCEQAAAAAAABZQKM5A5DJCAwBCyACQQFrQQFLDQAgAEEDNgLMhwkLICEgACgCzIcJIjRFcSE4AkACQCAAKAKcjAkNACAALQCgjAkNACAALQCovAlBAUcNAQsgLEEASiA4cQRAIAkgCqEhByAsuCENQQAhHQNAICAgHUEDdCIhaiICAnwgKgRAID0gHUEDdGorAwAMAQsgCSAFRQ0AGiAKIAcgHUEBarggDaOioAsiBiACKwMAojkDACAhICdqIiEgBiAhKwMAojkDACAdQQFqIh0gLEcNAAsLQQEhKCAjQQFxIUZBACEyQQAhJkEAITpBACFBQQAhQyMAQYAaayIDJAACQCAAKAKcjAkiH0UNACAAQQFBAkEAIB9BA0YbIB9BAkYbQQJ0aiIiKAKkjAkiOg0AQegJEOYBQQEgHyAfQX5xQQJHGyAAKwMAEIcBITogIkGkjAlqIh8oAgAhIiAfIDo2AgAgIkUNACAiEIIBEOcBIB8oAgAhOgsCQCAALQCgjAlBAUcNACAAKAKcjAlBAkYNACAAKAKsjAkiJg0AQegJEOYBQQMgACsDABCHASEmIAAoAqyMCSEfIAAgJjYCrIwJIB9FDQAgHxCCARDnASAAKAKsjAkhJgsgABCLASFNAkAgJiA6ckUNAEEAISIDQCADQYACaiAiaiIfQoCAgIBwNwN4IB9CgICAgICA+LrAADcDcCAfQoCAgICAgICIwAA3A2ggH0KAgICAgICAjEA3A2AgH0IANwNYIB9CgICAgICAgJxANwNQIB9BAToASCAfQoCAgICAgMCkwAA3A0AgH0EAOwE4IB9BAToANCAfQQA2AjAgH0KAgICAgICAnMAANwMoIB9CgICAgICAgPg/NwMgIB9CADcDGCAfQoCAgICAgNDHwAA3AxAgH0ECNgIIIB9BADYCACAiQYABaiIiQYAYRw0ACwJ/QQAgAC0AoIwJQQFHDQAaIAAoApDWBSIfIAAoApTWBSIhRwRAIABBmNUHaiE5IABBEGohMwNAAkAgMyAfKAIAIiNBoB5saiIiLQAAQQFHDQAgIi0A8A9BAUcNACAiLQDxD0EBRw0AICIoAggiAkEISw0AQQEgAnRBpgJxRQ0AICItAJkeDQAgIi0ANEEBRw0AICJB8A9qITAgIkEIaiE3IANBgAJqIEFBB3RqIikgIzYCACAAKAKs1gUhKyADICIrAxgiBjkDACADICIrAyAiBzkD0AEgIkEoaiEiICtBA2tBAU0EQAJ8AkACQAJAAkAgAkECaw4HAAAAAQMAAgELIANB0AFqIQIgB0TNO39mnqDmP6IMAwsgA0HQAWohAkTNO39mnqDmPyArQQNHDQIaRAAAAAAAAAAAIAcgB0QAAAAAAAAAAGMbRAAAAAAAAOA/op8MAgsgA0QAAAAAAAAAACAHIAdEAAAAAAAAAABjG0QAAAAAAADgP6KfOQPQASADIQIgBiAGoAwBCyADQdABaiECIAdEzTt/Zp6g5j+iRM07f2aeoOY/ICtBA0YbCyEGIAIgBjkDACADKwPQASEHIAMrAwAhBgsgKSA3KQMINwMQICkgNykDADcDCCApIAc5AyAgKSAGOQMYICkgIikDADcDKCApICIpAAU3AC0gKUE4aiAwQcgA/AoAAAJAAkAgAC0AgdgHDQAgOSAjQQ9saiIiLQADDQAgIi0ABA0AICItAAUNACAiLQAGDQAgIi0ABw0AIAAgIxCwAQ0AIAAoApyMCUECRg0BICItAAANACAiLQACQQFHDQELQQEhMgsgQUEBaiFBCyAfQQRqIh8gIUcNAAtBASAyQQFxDQEaCyAAKwPI1gUhBwJAQRggQSBBQRhOGyIfIAAoArCMCSIzKAKQ+gNGBEAgByAzKwOY+gNhDQELIDNBAToAuvoDCyAzIB82ApD6AyAzQZDiA2ohAiAfQQd0Ih8EQCACIANBgAJqIB/8CgAACyAzIAc5A5j6AyADQgA3AxAgA0IANwMIIANCADcDAAJAIDMoApD6AyIiQQBMDQBBACEfICJBAUcEQCAiQQFxITIgIkH+////B3EhKUEAISIDQCACIB9BB3RqIiEoAgAiI0EXTQRAIAMgI2pBAToAAAsgISgCgAEiIUEXTQRAIAMgIWpBAToAAAsgH0ECaiEfICJBAmoiIiApRw0ACyAyRQ0BCyACIB9BB3RqKAIAIh9BF0sNACADIB9qQQE6AAALIDNB0AdqISFBACEfA0ACQCADIB9qLQAADQAgISAfQbgSbGoiIi0AAEEBRw0AAkAgIigCCCAiKAIEIgJrIiNBAEwNACAjRQ0AIAJBACAj/AsACwJAICIoAqwBICIoAqgBIgJrIiNBAEwNACAjRQ0AIAJBACAj/AsACyAiQcABakEAQZAQ/AsAICJCgICAgICA0MdANwPQESAiQoCAgICAgNDHQDcD2BEgIkIBNwOgASAiQQA6AAAgM0EBOgC6+gMLIB9BAWoiH0EYRw0AC0EACyE8IEYgAC0AoowJRwRAAkACQAJAIDoEQCBGBEACQCA6KAK8AiA6KAK4AiIiayIfQQBMDQAgH0UNACAiQQAgH/wLAAsCQCA6KALIAiA6KALEAiIiayIfQQBMDQAgH0UNACAiQQAgH/wLAAsgOkEANgLQAiAmRQ0EDAMLIDoQISAmDQEMAwsgJkUNAiBGDQELICYQIQwBCwJAICYoArwCICYoArgCIiJrIh9BAEwNACAfRQ0AICJBACAf/AsACwJAICYoAsgCICYoAsQCIiJrIh9BAEwNACAfRQ0AICJBACAf/AsACyAmQQA2AtACCyAAIEY6AKKMCQsgLEEATA0AQSBBgBAgPBshSUEYIEEgQUEYThsiTkEHdCFPIANB8AFqIVEDQCAsIENrIjIgSUghNyA8BEAgQ0EFdiEjQQAhIiBBQQBKBEADQCADQdABaiAAIANBgAJqICJBB3RqIh8oAgAiMyAjELoBIAAoAqzWBSEhIAMgAysD4AEiBjkDACADIAMrA+gBIgc5A8gBAkAgIUEDa0EBSw0AAnwCQAJAAkACQAJAIAMoAtABDgoEAQAAAAEEAAIDBgsgA0HIAWohAiAHRM07f2aeoOY/ogwECyADQcgBaiECRM07f2aeoOY/ICFBA0cNAxpEAAAAAAAAAAAgByAHRAAAAAAAAAAAYxtEAAAAAAAA4D+inwwDCyADRAAAAAAAAAAAIAcgB0QAAAAAAAAAAGMbRAAAAAAAAOA/op85A8gBCyADIQIgBiAGoAwBCyADQcgBaiECIAdEzTt/Zp6g5j+iRM07f2aeoOY/ICFBA0YbCyEGIAIgBjkDACADKwPIASEHIAMrAwAhBgsgHyADKQPYATcDECAfIAMpA9ABNwMIIB8gBzkDICAfIAY5AxggHyBRKQMANwMoIB8gUSkABTcALSADIAAgMyAjEL0BIB9BOGogA0HIAPwKAAAgIkEBaiIiIEFHDQALCyAAKAKwjAkhMwJ8IAAtAIHYB0EBRwRAIAArA8jWBUQAAAAAAABZQKIMAQsgACgC0NgHIAAoAujYB0HIFmxqICNBA3RqKwMAC0QAAAAAAABZQKMhBwJAIDMoApD6AyBORgRAIAcgMysDmPoDYQ0BCyAzQQE6ALr6AwsgMyBONgKQ+gMgM0GQ4gNqIQIgTwRAIAIgA0GAAmogT/wKAAALIDMgBzkDmPoDIANCADcDECADQgA3AwggA0IANwMAAkAgMygCkPoDIiJBAEwNAEEAIR8gIkEBRwRAICJBAXEhKyAiQf7///8HcSEpQQAhIgNAIAIgH0EHdGoiISgCACIjQRdNBEAgAyAjakEBOgAACyAhKAKAASIhQRdNBEAgAyAhakEBOgAACyAfQQJqIR8gIkECaiIiIClHDQALICtFDQELIAIgH0EHdGooAgAiH0EXSw0AIAMgH2pBAToAAAsgM0HQB2ohIUEAIR8DQAJAIAMgH2otAAANACAhIB9BuBJsaiIiLQAAQQFHDQACQCAiKAIIICIoAgQiAmsiI0EATA0AICNFDQAgAkEAICP8CwALAkAgIigCrAEgIigCqAEiAmsiI0EATA0AICNFDQAgAkEAICP8CwALICJBwAFqQQBBkBD8CwAgIkKAgICAgIDQx0A3A9ARICJCgICAgICA0MdANwPYESAiQgE3A6ABICJBADoAACAzQQE6ALr6AwsgH0EBaiIfQRhHDQALCyAyIEkgNxshHSBNBEAgA0EAQcAB/AsAAkAgACgCuIwJIitBAEwNACAAKAK0jAkhI0EAISIgK0EBRwRAICtBAXEhMCArQf7///8HcSE3QQAhMwNAIAMgIkEDdCIhaiICICEgI2oiKSgCACIyIENBAnQiH2pBACAyGzYCACACICkoAgQiKSAfakEAICkbNgIEIAMgIUEIciIhaiICICEgI2oiISgCACIpIB9qQQAgKRs2AgAgAiAhKAIEIiEgH2pBACAhGzYCBCAiQQJqISIgM0ECaiIzIDdHDQALIDBFDQELIAMgIkEDdCIfaiIiIB8gI2oiHygCACIhIENBAnQiI2pBACAhGzYCACAiIB8oAgQiHyAjakEAIB8bNgIECyAAKAKwjAkhISAuIENBAnQiH2ohHiAfIDZqQQAgNhshOyAdIQIgTSkDgAchW0EAISJCACFaIwBBEGsiKSQAICFBmANqITAgIUH4AGohOSAhQaD6A2ohRANAAkACQCADRQ0AICIgK04NACAiIERqIAMgIkEDdGooAgAiI0EARzoAACAjRQ0BIDkgIkEMbCIyaiIjKAIAICMoAgRHDQEgISgCJCE3IClCADcDCCAjIDcgKUEIahAeICEoAiQhIyApQgA3AwggMCAyaiAjIClBCGoQHgwBCyAiIERqQQA6AAALICJBAWoiIkEYRw0ACyACQQBKBEAgAq0hXCAhKAJsIQIgISgCYCE/ICE0AiQhWQNAID8gWiBbfCBZgadBA3QiK2ogHiBap0ECdCIhaioCALsiBkQAAAAAAAAAACAGIAahRAAAAAAAAAAAYRsiBjkDACACICtqIDsEfCAhIDtqKgIAuyIGRAAAAAAAAAAAIAYgBqFEAAAAAAAAAABhGwUgBgs5AwBBACEiA0ACQAJ8ICIgRGotAABBAUYEQCA5ICJBDGwiI2ooAgAgK2ogAyAiQQN0aiIyKAIAICFqKgIAuyIGRAAAAAAAAAAAIAYgBqFEAAAAAAAAAABhGyIGOQMAICMgMGooAgAhIyAyKAIEIjIEfCAhIDJqKgIAuyIGRAAAAAAAAAAAIAYgBqFEAAAAAAAAAABhGwUgBgsMAQsgOSAiQQxsIjdqIjIoAgAiIyAyKAIERg0BIDAgN2ooAgAgK2pCADcDAEQAAAAAAAAAAAshBiAjICtqIAY5AwALICJBAWoiIkEYRw0ACyBaQgF8IlogXFINAAsLIClBEGokAAsgAyAmNgIEIAMgOjYCACAnIENBA3QiH2ohMiAfICBqITcgHa0hW0EAIUQDQAJAIAMgRGooAgAiHkUNACBGBEAgHigC0AIhHyAeKALEAiEpIB4oArgCISsgHigCECEwQQAhIgNAICkgH0EDdCIhaiIjKwMAIQcgISAraiIhKwMAIQYgISA3ICJBA3QiM2oiAisDADkDACAjIDIgM2oiISsDADkDACACIAY5AwAgISAHOQMAIB9BAWogMG8hHyAiQQFqIiIgHUcNAAsgHiAfNgLQAiAeIB4pA4AHIFt8NwOABwwBC0EAITMDQCAeKAIoIjsgHigCsAIiKWsiHyAdIDNrIiIgHyAiSBsiAkEASgRAIB4oAtwBISsgHigC0AEhMCAeKALEASE5IB4oArgBIT9BACEfA0AgPyAfIClqQQN0IiJqIDcgHyAzakEDdCIhaiIjKwMAOQMAICIgOWogISAyaiIhKwMAOQMAICMgIiAwaisDADkDACAhICIgK2orAwA5AwAgH0EBaiIfIAJHDQALCyAeIAIgKWoiHzYCsAIgHiAeKQOAByACrHw3A4AHIAIgM2ohMyAfIDtGBEAgHkEANgKwAkEAISEgHigCrAEhOyAeKAKgASE/AkAgHigCKCIjQQBMBEAgHigClAEhHyAeKAKIASEiIB4oAsQBITAgHigCuAEhOQwBCyAeKALEASEwIB4oArgBITkgHigClAEhHyAeKAKIASEiA0AgIiAhQQN0IiRqICQgP2orAwA5AwAgHyAkaiAkIDtqKwMAOQMAICIgISAjakEDdCIpaiAkIDlqKwMAOQMAIB8gKWogJCAwaisDADkDACAhQQFqIiEgI0cNAAsLIB4gPzYCuAEgHiA5NgKgASAeIDs2AsQBIB4gMDYCrAEgHikCpAEhWSAeIB4pArwBNwKkASAeIFk3ArwBIB4pA8gBIVkgHiAeKQOwATcDyAEgHiBZNwOwASAeQThqICIgHxCUASAeIB4oArQCQQFqIB4oAixvIiQ2ArQCQQAhISAeKAIoIjtBAE4EQCA7QQF0IR8gHigCNCAkbEEDdCIkIB4oAqQCaiE/IB4oApgCICRqITAgHigCjAIgJGohOSAeKAKAAiAkaiErIB4oApQBISIgHigCiAEhIwNAICIgIUEDdCIkaisDACEIICIgHyAhayAfcEEDdCIpaisDACELICQgK2ogIyAkaisDACIHICMgKWorAwAiBqBEAAAAAAAA4D+iOQMAICQgOWogCCALoUQAAAAAAADgP6I5AwAgJCAwaiAIIAugRAAAAAAAAOA/ojkDACAkID9qIAcgBqFEAAAAAAAA4L+iOQMAICEgO0YhJCAhQQFqISEgJEUNAAsLAkAgHigCAEF+cUECRw0AIB4oAvwGIiRFDQAgJCAkKAIAKAIIEQAARQ0AIB4gHigClAciJEEBajYClAcgJEEATA0AIB4oAqAJDQAgHi0AsQUNACAeLQCyBQ0AIB4oAoAFDQAgHkEANgKUByAeKAL8BiIkIB4pA4AHICQoAgAoAgwRFABFBEAgHi0ApAlBAUcNAQsjAEHQAGsiHyQAIB5BADoApAkgHiAeKAL8BiICIB4oAjAgHigCiAcgAigCACgCEBEFACICOgCdCSAeIB4oApgHIiE2ApgJIAIEQCAfIB4oAjAgHigCoAciOW02AkwgH0EANgJIQQJBBCAhQQFGG0EBICEbIT8gHkG0CGohPiAeQcwJaiFAIB5BpAdqITsgOUECbSIrQf7///8DcSFFICtBAXEhR0QAAAAAAADwPyArt6MhCCA5Qf7///8HcSJKQQJHIUsDQCAfIB42AkAgHyAfQcgAajYCRCAfIB9BzABqNgI8AkAgOUEBTARAIDsgHigCqAkgHigCtAkQlAEMAQsgH0EYaiAfQTxqQQAQxQEgH0IANwMwIB8gHysDGDkDKCAfQRhqIB9BPGogKxDFASAeKAK0CSEhIB4oAqgJIiIgHysDGCIGIB8rAygiB6BEAAAAAAAA4D+iIB8rAzAiC0QAAAAAAADgP6IiDCAeKALYBisDACINoiAHIAahRAAAAAAAAOA/oiIGIB4oAuQGKwMAIgeioKE5AwAgISALRAAAAAAAAAAAoEQAAAAAAADgP6IgBiANoiAMIAeioaCaOQMAQQEhAgJAIEtFBEAgOyAiICEQlAEMAQsDQCAfQShqIB9BPGogAhDFASAfQQhqIB9BPGogKyACaxDFASAeKAK0CSEhIB4oAqgJIiMgAkEDdCIiaiAfKwMIIgYgHysDKCIHoEQAAAAAAADgP6IgHysDMCILIB8rAxAiDKBEAAAAAAAA4D+iIg0gHygCTCACbEEDdCIkIB4oAtgGaisDACIOoiAHIAahRAAAAAAAAOA/oiIGIB4oAuQGICRqKwMAIgeioKE5AwAgISAiaiALIAyhRAAAAAAAAOA/oiAGIA6iIA0gB6KhoJo5AwAgAkEBaiICICtHDQALIDsgIyAhEJQBCyAeKAK0CSEhIB4oAsAJISIgHigCqAkhJEEAIQJBACEjIEpBAkcEQANAICIgAkEEdGoiKSAIICQgAkEDdCIwaisDAKI5AwAgKSAIICEgMGorAwCaojkDCCAiIAJBAXIiKUEEdGoiMCAIICQgKUEDdCIpaisDAKI5AwAgMCAIICEgKWorAwCaojkDCCACQQJqIQIgI0ECaiIjIEVHDQALIEdFDQELICIgAkEEdGoiIiAIICQgAkEDdCICaisDAKI5AwAgIiAIIAIgIWorAwCaojkDCAsCQCAeKALQCSAeKALMCSIhayICQQBMDQAgAkUNACAhQQAgAvwLAAsgHigCnAciKUEATgRAQQAgKWshAiAeKALYCSApQQN0aiEwICEgHigCHCAeKAIoIB4oAswHbGtBA3RqIUwgHigCwAkhIiAeKAKgByEhA0AgTCACQQN0IiRqICIgAiAhbyIjICFqICFvQQN0aisDACAiICEgI2sgIW9BA3RqKwMAoEQAAAAAAADgP6IgJCAwaisDAKI5AwAgAiApRiEkIAJBAWohAiAkRQ0ACwtBACECIB4oAtAHIiFBAEoEQANAIB4gQCA+IB8oAkhBGGxqIAJBfyACQQFyIiIgISAiTBsQkQEgAkECaiICIB4oAtAHIiFIDQALCyAfIB8oAkhBAWoiAjYCSCACID9IDQALCyAeIB4oAihBAXQ2AqAJIB9B0ABqJAALAkAgHi0AsQUNACAeLQCyBQ0AIB4oAoAFDQAgHigCoAkNACAeLQCwBUEBRw0AIB4QjAELAkAgHi0AsgVBAUcNACAeKAKABQ0AIB5BADoAsgUgHkEBOgCkCSAeIB4oApgENgKcBCAeIB4oAihBAnQ2AoAFCwJAIB4oAqQEIB4oAqAEIiFrIiRBAEwNACAkRQ0AICFBACAk/AsACwJAIB4oArAEIB4oAqwEIiFrIiRBAEwNACAkRQ0AICFBACAk/AsACwJAIB4oArwEIB4oArgEIiFrIiRBAEwNACAkRQ0AICFBACAk/AsACyAeQaAEaiEkIB5BuARqISECQCAeKALIBCAeKALEBCIiayIfQQBMDQAgH0UNACAiQQAgH/wLAAtBACEfIB4gHkHUAmoiOSAeKAKUBEEAIB4oAiwgJCAhEMIBAkAgHigCgAVBAEoEQAJAIB4oAtQEIB4oAtAEIiJrIh9BAEwNACAfRQ0AICJBACAf/AsACwJAIB4oAuAEIB4oAtwEIiJrIh9BAEwNACAfRQ0AICJBACAf/AsACwJAIB4oAuwEIB4oAugEIiJrIh9BAEwNACAfRQ0AICJBACAf/AsACyAeQdAEaiEiIB5B6ARqISMCQCAeKAL4BCAeKAL0BCIpayIfQQBMDQAgH0UNACApQQAgH/wLAAsgHiAeQbQDaiAeKAKcBEEAIB4oAiwgIiAjEMIBQQEhHyAeLQCcCUEBRw0BIB4gHkHUB2ogHigClAkgHigCzAcgHigC0AcgIiAjEMIBDAELIB4oAqAJQQBMDQAgHkHQBGoiIyAeKAKgBCIfIB4oAqQEIiIgIiAfa0EDdRDDASAeQdwEaiAeKAKsBCIfIB4oArAEIiIgIiAfa0EDdRDDASAeQegEaiIpIB4oArgEIh8gHigCvAQiIiAiIB9rQQN1EMMBIB5B9ARqIB4oAsQEIh8gHigCyAQiIiAiIB9rQQN1EMMBIB4tAJ0JQQFGBEAgHiAeQbQIaiAeKAKYCSAeKALMByAeKALQByAjICkQwgELQQEhHwsgHi0AnAlBAUYEQCAeIB5B1AdqIB4oApQJIB4oAswHIB4oAtAHICQgIRDCAQsgHiAkICEgHigC0AEgHigC3AEQxAECQCAfRQ0AIB4gHkHQBGogHkHoBGogHigC6AEgHigC9AEQxAFBACEkIB5BgAVqIB5BoAlqIB4oAoAFIgJBAEoiIRshKyAeQYAFQaAJICEbaigCACEwIB4oAigiIkEASgRAICJBAkEBICEbdLciByAwt6EhBiAeKAL0ASEjIB4oAtwBISkgHigC6AEhOyAeKALQASE/A0AgPyAkQQN0IiFqIh8gHysDACIIIAYgJLigRAAAAAAAAPA/oCAHoyILICEgO2orAwAgCKGioDkDACAhIClqIh8gHysDACIIIAsgISAjaisDACAIoaKgOQMAICRBAWoiJCAiRw0ACwsgKyAwICJrIiQ2AgAgJEEASg0AIAJBAEoEQCAeQQA2AoAFIDkgHkG0A2oQhAEgHkHsAmogHkHMA2oQhAEgHkGEA2ogHkHkA2oQhAEgHkGcA2ogHkH8A2oQhAEgHiAeKAKcBDYClAQMAQsgHkEANgKgCSAeQdQHaiAeQbQIahCEASAeQewHaiAeQcwIahCEASAeQYQIaiAeQeQIahCEASAeQZwIaiAeQfwIahCEASAeIB4oApgJNgKUCSAeIB4tAJ0JOgCcCQsCQCAeLQCxBUEBRw0AIB4gHisD2AVEAAAAAAAA8D+gIgg5A9gFIB4rA8gFRAAAAAAAAPA/IAhEAAAAAAAA0D+iIgggCEQAAAAAAADwP2QboiEIA0AgHisD0AUgCGNFDQEgHhCNASAeLQCxBQ0ACwsLIB0gM0oNAAsLIERBBGoiREEIRw0ACyBDIElqIkMgLEgNAAsLIANBgBpqJAAgAC0AqLwJQQFHDQAgACECQQAhA0EAITAjAEHAH2siOiQAA0AgMCA6aiIiQX82AqABICJCADcDmAEgIkKAgICAcDcCjAEgIkEAOwGIASAiQoCAgICAgICEwAA3A4ABICJCgICAgICAgPi/fzcDeCAiQgA3A3AgIkEAOgBoICJBAToAZCAiQQA2AmAgIkKAgICAgICAnMAANwNYICJCgICAgICAgPg/NwNQICJCADcDSCAiQoCAgICAgNDHwAA3A0AgIkECNgI4ICJBAToANCAiQQA2AjAgIkKAgICAgICAnMAANwMoICJCgICAgICAgPg/NwMgICJCADcDGCAiQoCAgICAgNDHwAA3AxAgIkECNgIIICJBADYCACAwQagBaiIwQcAfRw0ACyACKAKQ1gUiIiACKAKU1gUiH0cEQCACQRBqISkDQAJAICkgIigCACIeQaAebCIdaiIwLQAAQQFHDQAgMC0AoBdBAUcNACAwKAIIIiFBCEsiMw0AQQEgIXRBpgJxRQ0AIAIgHWpB0RdqLQAAQQFHDQAgMC0ANEEBRw0AIDogA0GoAWxqIh0gHjYCACAwQSBqISMgMEEMaiEkIDArAxghBgJAIAIrA8jWBSIHRAAAAAAAAPA/YSIrDQAgMw0AQQEgIXRBpgJxRQ0AIAYgB6IhBgsgMEGgF2ohHiAdICE2AgggHSAkKQIANwIMIB0gJCgCCDYCFCAdIAY5AxggHSAjKQANNwAtIB0gIykDCDcDKCAdICMpAwA3AyAgMCsDqBchBgJAICsNACAzDQBBASAhdEGmAnFFDQAgByAGoiEGCyADQQFqIQMgHSAhNgI4IB0gJCkCADcCPCAdICQoAgg2AkQgHSAGOQNIIB0gIykDADcDUCAdICMpAwg3A1ggHSAjKQANNwBdIB0gHikDADcDaCAdIB4pAwg3A3AgHSAeKQMQNwN4IB0gHikDGDcDgAEgHSAeKQMgNwOIASAdIB4pAyg3A5ABIB0gHikDMDcDmAEgHSAeKAI4NgKgAQsgIkEEaiIiIB9HDQALCyACKAKkvAkhIiACKAKs1gUhKUEAISMjAEEgayIhJAAgIkEANgL4OyAhQgA3AxAgIUIANwMIICFCADcDAAJAIANBAEwNACAiQcwDaiEzICJB2ANqITAgIkGYO2ohKwNAICIoAvg7Ih1BGE4NASA6ICNBqAFsaiIeKAIAIh9BF00EQCAfICFqQQE6AAAgIiAdQQFqNgL4OyArIB1BAnRqIB82AgAgHigCACEdIDNBBCAeKAIwIh9BACAfQQBKGyIkICRBBE4bakEBOgAAIB4rA4ABIQYgMCAdQagCbGoiHSAfNgJ8IB0gBjkDcAJAAkAgHS0AAEEBRw0AIB0oAgggHigCCEcNACAeKwMQIgcgHSsDEGINACAdKwMYIB4rAxhiDQAgHSsDICAeKwMgYg0AIB0rAyggHisDKGINACAdKAIwIB9HDQAgHSgCOCAeKAI4Rw0AIB0rA0AgHisDQGINACAdKwNIIB4rA0hiDQAgHSsDUCAeKwNQYg0AIB0rA1ggHisDWGINACAdKAJgIB4oAmBHDQAgHisDeCIGIB0rA2hiDQAgHSgCeCApRg0BCyMAQeAFayImJAAgHSAeKQAtNwAtIB0gHikDKDcDKCAdIB4pAyA3AyAgHSAeKQMYNwMYIB0gHikDEDcDECAdIB4pAwg3AwggHSAeKQM4NwM4IB0gHikDQDcDQCAdIB4pA0g3A0ggHSAeKQNQNwNQIB0gHikDWDcDWCAdIB4pAF03AF0gHSAeKwN4OQNoIB0gKSIyNgJ4ICZCADcDqAMgJkKAgICAgICA+D83A6ADICZCADcDsAMgJkIANwO4AyAmQgA3A8ADICZCADcD0AMgJkKAgICAgICA+D83A8gDICZCADcD2AMgJkIANwPgAyAmQgA3A+gDICZCADcD+AMgJkKAgICAgICA+D83A/ADICZCADcDgAQgJkIANwOIBCAmQgA3A5AEICZCADcDoAQgJkKAgICAgICA+D83A5gEICZCADcDqAQgJkIANwOwBCAmQgA3A7gEICZCADcDyAQgJkKAgICAgICA+D83A8AEICZCADcD0AQgJkIANwPYBCAmQgA3A+AEICZCgICAgICAgPg/NwPoBCAmQgA3A/AEICZCADcD+AQgJkIANwOABSAmQgA3A4gFICZCgICAgICAgPg/NwOQBSAmQgA3A5gFICZCADcDoAUgJkIANwOoBSAmQgA3A7AFICZCgICAgICAgPg/NwO4BSAmQgA3A8AFICZCADcDyAUgJkIANwPQBSAmQgA3A9gFICZCADcDaCAmQoCAgICAgID4PzcDYCAmQgA3A3AgJkIANwN4ICZCADcDgAEgJkIANwOQASAmQoCAgICAgID4PzcDiAEgJkIANwOYASAmQgA3A6ABICZCADcDqAEgJkIANwO4ASAmQoCAgICAgID4PzcDsAEgJkIANwPAASAmQgA3A8gBICZCADcD0AEgJkIANwPgASAmQoCAgICAgID4PzcD2AEgJkIANwPoASAmQgA3A/ABICZCADcD+AEgJkIANwOIAiAmQoCAgICAgID4PzcDgAIgJkIANwOQAiAmQgA3A5gCICZCADcDoAIgJkKAgICAgICA+D83A6gCICZCADcDsAIgJkIANwO4AiAmQgA3A8ACICZCADcDyAIgJkKAgICAgICA+D83A9ACICZCADcD2AIgJkIANwPgAiAmQgA3A+gCICZCADcD8AIgJkKAgICAgICA+D83A/gCICZCADcDgAMgJkIANwOIAyAmQgA3A5ADICZCADcDmAMgHkEIaiI3ICIrAwAgJkGgA2ogKRCQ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ICACQgA3AyggAkIANwNIIAJCgICAgICAgPg/NwNAIAJCADcDOCACQoCAgICAgID4PzcDMCACQgA3A1AgAkIANwNYIAJCADcDYCACQgA3A2ggAkKAgICAgICA+D83A4ABIAJCADcDeCACQoCAgICAgID4PzcDcCACQgA3A4gBIAJCADcDkAEgAkIANwOYASACQgA3A6ABIAJCADcDqAEgAkKAgICAgICA+D83A8ABIAJCADcDuAEgAkKAgICAgICA+D83A7ABIAJCADcDyAEgAkIANwPQASACQgA3A9gBIAJCADcD4AEgAkIANwPoASACQgA3A/gBIAJCgICAgICAgPg/NwPwASAjQQRqISMgH0EEaiIfICFHDQALICRFDQELA0AgAyAjQQZ0aiICQgA3AwggAkKAgICAgICA+D83AwAgAkIANwMQIAJCADcDGCACQgA3AyAgAkIANwMoIAJCADcDOCACQoCAgICAgID4PzcDMCAjQQFqISMgHkEBaiIeICRHDQALCwJAIB0oAvg7QQBMDQAgHUH8ywBqISsgHUH8O2ohJiAdQZg7aiFEIB1B2ANqIUYDQCA/QQQgRiBEIDdBAnRqKAIAQagCbGoiIygCfCICQQAgAkEAShsiAiACQQROG0EMbCICaigCACEfIAIgQWooAgAhJEQAAAAAAAAkQCAjKwNwRAAAAAAAACRAoxDXASEWIB0oAhAiIUEATAR8RAAAAAAAAAAABSAjKAKYASEpIB0oArQBITIgIygCgAEhMyAjKAKkASE5ICMoAowBIUlBACEeRAAAAAAAAAAAIQsDQEQAAAAAAAAAACEIICQgHkEDdCICaisDACIHRAAAAAAAAAAAZARAIAcgByAWRAAAAAAAAPA/IAehoqCjIQgLIAIgSWoiAyAIIAMrAwAgAiA5aisDAKIiByAHIAhjGyIIOQMAIAIgMmogCCACIDNqKwMARAAAAAAAAPC/oKJEAAAAAAAA8D+gIgc5AwAgAysDACIIIAggCCAIIAIgKWorAwAgAiAfaisDAKKioqKiIQwgB0QAAAAAAADwP2IEQEQAAAAAAADwPyEGRAAAAAAAAAAAIQgCQAJAAkACQAJAICMoAnxBAWsOBAQAAQIDCyAHIQZEAAAAAAAA8D8hBwwDCyAHRAAAAAAAAPC/oEQAAAAAAADgP6IhCCAHRAAAAAAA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b1gEQCACKQNQQgGGQoCAgICAgIBwVA0BCyACQcgAaiIDQgA3AwggA0IANwMACwJAIAIpA1hCAYZC/////////29YBEAgAikDYEIBhkKAgICAgICAcFQNAQsgAkHYAGoiA0IANwMIIANCADcDAAsgAikDaEIBhkKAgICAgICAcFoEQCACQgA3A2gLIAAgLEQAAAAAAAAAABClAQsgOQRAICdBACAxGyEpICwhBSBdIVkgKCECQQAhJCAALQC4uQlFBEACQCAAKALYuQkgACgC1LkJIiprIgNBAEwNACADRQ0AICpBACAD/AsACwJAIAAoAuS5CSAAKALguQkiKmsiA0EATA0AIANFDQAgKkEAIAP8CwALIABBAToAuLkJIABBADYC7LkJCwJAIAAtAKC8CUEBRgRAIAVBAEwNASAAKAKcvAkhAiAAKALcvAkhMCAAKALQvAkhKyAAKALEvAkhJiAAKAK4vAkhNwNAIDcgJEEDdCIDaiACKQOwASJZIAI0AgCCp0EDdCIqIAIoAlRqIh0rAwA5AwAgAyAmaiACKAJgICpqIh4rAwA5AwAgHkIANwMAIB1CADcDACADICtqIAIoAjwgKmoiHSsDADkDACADIDBqIAIoAkggKmoiKisDADkDACAdIAMgIGoiHisDADkDACAqIAMgKWogHiApGysDADkDACACIFlCAXwiWTcDsAEgWSACNAIEglAEQEIAIVkgAiIDKQOwASFbAkAgAigCACIqQQBMBEAgAigCeCEeIAIoAmwhIQwBCyADKAJ4IR4gAygCSCEiIAMoAmwhISADKAIwISMgAygCPCEyICqtIVoDQCAhIFmnQQN0IipqIDIgWSBbfCBagqdBA3QiHWorAwAgIyAqaiIfKwMAojkDACAeICpqIB0gImorAwAgHysDAKI5AwAgWUIBfCJZIFpSDQALCyADQQhqIjQgISAeEJQBIAMoAgAiHkECbSEhAkAgHkF+TARAIANBnAFqIAMoAoQBIAMoApABEMYBIAMoAnghHwwBCyADKAKEASEyIAMoAnghHyADKAJsISJBACEqA0AgMiAqQQN0Ih1qIB0gImorAwAiBiAiIB4gKmsgHm9BA3QiI2orAwAiB6FEAAAAAAAA4L+iIgggCKIgHSAfaisDACIIIB8gI2orAwAiCqBEAAAAAAAA4D+iIgsgC6IgBiAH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Ly0AkBdBAUcNAAJAIC8pA7AUQgGGQv////////9vVg0AIC8pA7gUQgGGQv////////9vVg0AIC8pA8AUQgGGQv////////9vVg0AIC8pA8gUQgGGQv////////9vVg0AIC8pA9AUQgGGQv////////9vVg0AIC8pA9gUQgGGQv////////9vVg0AIC8pA+AUQgGGQv////////9vVg0AIC8pA+gUQgGGQv////////9vVg0AIC8pA/AUQgGGQv////////9vVg0AIC8pA/gUQgGGQv////////9vVg0AIC8pA4AVQgGGQv////////9vVg0AIC8pA4gVQgGGQoCAgICAgIBwVA0BCyAvQbAUakEAQYAB/AsAIC9ByBZqQQBByAD8CwACQCAvKAK0FSAvKAKwFSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCAvKALAFSAvKAK8FSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsgL0IANwPYFSAvQQA6AMwVIC9BADYCyBUgL0IANwPgFQsCQCAvKAKkCCItQQBMDQAgL0GoDWohL0EAIQADQAJAIC8gAEEFdGoiASkDAEIBhkL/////////b1YNACABKQMIQgGGQv////////9vVg0AIAEpAxBCAYZC/////////29WDQAgASkDGEIBhkL/////////b1YNACAAQQFqIgAgLUcNAQwCCwsgL0EAQYAC/AsACyAjQQFrICNxIiMNAAsLAkAgAigC9N8FIi9BAEwNACACQfjkBWohI0EAIQADQAJAICMgAEEFdGoiASkDAEIBhkL/////////b1YNACABKQMIQgGGQv////////9vVg0AIAEpAxBCAYZC/////////29WDQAgASkDGEIBhkL/////////b1YNACAAQQFqIgAgL0cNAQwCCwsgI0EAQYAC/AsACwJAIAItAPiHCUEBRw0AIAJBmIgJaiACLQDAiAkQnwECQCACLQDAiAlFBEAgLkEATA0BIAIoAryICSEBIAIoApiICSEvQQAhAANAIAMgAEECdCIjaioCALshCiAvIAFBA3RqIAUEfCAKIAUgI2oqAgC7oEQAAAAAAADgP6IFIAoLOQMAIAFBAWpBgBBvIQEgAEEBaiIAIC5HDQALIAIgATYCvIgJDAELIC5BAEwNACACKALciAkhASACKALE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KAI8IQJBACEJIA1BA2shDQNAIAIgCUEDdGorAwAhEQJAAkAgDQ4DAQABAAtEAAAAAAAA8D8gEaEhEQsCfUMAAHrEIBFEAAAAAAAAAABkRQ0AGkMAAHrEIAEgCUECdGoqAgAiEkMAAHrEXkUNABogERDRAUQAAAAAAAAkQKIgErugtgshEiAHKALwvAkiACAJQQJ0aiASOAIAIAlBAWoiCUGACEcNAAsLIAxBEGokACAAC08BAX8jAEEQayICJAAgACgCqJQKIAFIBEAgACABNgKolAogAkEANgIMIABBjL0JaiABQQF0IAJBDGoQBwsgACgCjL0JIQAgAkEQaiQAIAALkQYBB38gACgCqJQKIgYgAk4EQCAAIgUoAoy9CSIAIQQjAEHwAmsiAyQAIAMgACAGQQJ0aiIINgLoAiADIAQ2AuwCIAMgAjYC5AICQCACQQBMDQAgAkEHcSEGQQAhBCACQQhPBEAgAkH4////B3EhAANAIAggBEECdGoiAkKAgID8g4CAwD83AhggAkKAgID8g4CAwD83AhAgAkKAgID8g4CAwD83AgggAkKAgID8g4CAwD83AgAgBEEIaiEEIAlBCGoiCSAARw0ACyAGRQ0BCwNAIAggBEECdGpBgICA/AM2AgAgBEEBaiEEIAdBAWoiByAGRw0ACwsgA0IANwMoIANCgICAgICAgPg/NwMgIANCADcDMCADQgA3AzggA0IANwNAIANCADcDUCADQoCAgICAgID4PzcDSCADQgA3A1ggA0IANwNgIANCADcDaCADQgA3A3ggA0KAgICAgICA+D83A3AgA0IANwOAASADQgA3A4gBIANCADcDkAEgA0IANwOgASADQoCAgICAgID4PzcDmAEgA0IANwOoASADQgA3A7ABIANCADcDuAEgA0IANwPIASADQoCAgICAgID4PzcDwAEgA0IANwPQASADQgA3A9gBIANCADcD4AEgA0KAgICAgICA+D83A+gBIANCADcD8AEgA0IANwP4ASADQgA3A4ACIANCADcDiAIgA0KAgICAgICA+D83A5ACIANCADcDmAIgA0IANwOgAiADQgA3A6gCIANCADcDsAIgA0KAgICAgICA+D83A7gCIANCADcDwAIgA0IANwPIAiADQgA3A9ACIANCADcD2AIgAyAFNgIMIAMgA0HsAmo2AhwgAyAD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A/gBIAFCgICAgICAgPg/NwPwASABQgA3A4ACIAFCADcDiAIgAUIANwOQAiABQoCAgICAgID4PzcDmAIgAUIANwOgAiABQgA3A6gCIAFCADcDsAIgAUIANwO4AiABQoCAgICAgID4PzcDwAIgAUIANwPIAiABQgA3A9ACIAFCADcD2AIgAUIANwPgAiABQoCAgICAgID4PzcD6AIgAUIANwPwAiABQgA3A/gCIAFCADcDgAMgAUIANwOIAyABQgA3A5gDIAFCgICAgICAgPg/NwOQAyABQgA3A6ADIAFCADcDqAMgAUIANwOwAyABQgA3A8ADIAFCgICAgICAgPg/NwO4AyABQgA3A8gDIAFCADcD0AMgAUIANwPYAyABQgA3A+gDIAFCgICAgICAgPg/NwPgAyABQgA3A/ADIAFCADcD+AMgAUIANwOABCABQgA3A5AEIAFCgICAgICAgPg/NwOIBCABQgA3A5gEIAFCADcDoAQgAUIANwOoBCABQoCAgICAgID4PzcDsAQgAUIANwPQBCABQgA3A8gEIAFCADcDwAQgAUIANwO4BCABQoCAgICAgID4PzcD2AQgAUIANwP4BCABQgA3A/AEIAFCADcD6AQgAUIANwPgBCABQoCAgICAgID4PzcDgAUgAUIANwOgBSABQgA3A5gFIAFCADcDkAUgAUIANwOIBSABQoCAgICAgID4PzcDqAUgAUGwBWpBAEGiAvwLACABQQI2AogIIAFBAToAhAggAUEANgKACCABQoCAgICAgICcwAA3A/gHIAFCgICAgICAgPg/NwPwByABQgA3A+gHIAFCgICAgICA0MfAADcD4AcgAUECNgLYByABIBA2AkggASAINgJEIAEgBTYCQCABIAY2AjwgASAEOgA4QQAMAQsgAUIANwOwCCABQoCAgICAgID4PzcDqAggAUIANwOgCCABQgA3A7gIIAFCADcDwAggAUIANwPICCABQgA3A9gIIAFCgICAgICAgPg/NwPQCCABQgA3A+AIIAFCADcD6AggAUIANwPwCCABQgA3A4AJIAFCgICAgICAgPg/NwP4CCABQgA3A4gJIAFCADcDkAkgAUIANwOYCSABQoCAgICAgID4PzcDoAkgAUIANwOoCSABQgA3A7AJIAFCADcDuAkgAUIANwPACSABQgA3A9AJIAFCgICAgICAgPg/NwPICSABQgA3A9gJIAFCADcD4AkgAUIANwPoCSABQoCAgICAgID4PzcD8AkgAUIANwP4CSABQgA3A4AKIAFCADcDiAogAUIANwOQCiABQoCAgICAgID4PzcDmAogAUIANwOgCiABQgA3A6gKIAFCADcDsAogAUIANwO4CiABQoCAgICAgID4PzcDwAogAUIANwPICiABQgA3A9AKIAFCADcD2AogAUIANwPgCiABQgA3A/AKIAFCgICAgICAgPg/NwPoCiABQgA3A/gKIAFCADcDgAsgAUIANwOICyABQgA3A5gLIAFCgICAgICAgPg/NwOQCyABQgA3A6ALIAFCADcDqAsgAUIANwOwCyABQgA3A8ALIAFCgICAgICAgPg/NwO4CyABQgA3A8gLIAFCADcD0AsgAUIANwPYCyABQgA3A+gLIAFCgICAgICAgPg/NwPgCyABQgA3A/ALIAFCADcD+AsgAUIANwOADCABQoCAgICAgID4PzcDiAwgAUIANwOoDCABQgA3A6AMIAFCADcDmAwgAUIANwOQDCABQoCAgICAgID4PzcDsAwgAUIANwPQDCABQgA3A8gMIAFCADcDwAwgAUIANwO4DCABQoCAgICAgID4PzcD2AwgAUIANwP4DCABQgA3A/AMIAFCADcD6AwgAUIANwPgDCABQoCAgICAgID4PzcDgA0gAUGIDWpBAEGiAvwLACABQQI2AuAPIAFBAToA3A8gAUEANgLYDyABQoCAgICAgICcwAA3A9APIAFCgICAgICAgPg/NwPIDyABQgA3A8APIAFCgICAgICA0MfAADcDuA8gAUECNgKwDyABIBA2AqAIIAEgCDYCnAggASAFNgKYCCABIAY2ApQIIAEgBDoAkAggACgCCAs2AugPCyABQSBqIQQgAUEMaiEGIAErAxghFiABKAIIIQUCQCAAKwPI1gUiF0QAAAAAAADwP2ENACAFQQlLDQBBASAFdEGmBnFFDQAgFiAXoiEWCyADIAU2AmAgEyAGKAIINgIIIBMgBikCADcCACADIBY5A3AgDiAEKQMQNwMQIA4gBCkDCDcDCCAOIAQpAwA3AwACQAJAIAAoApyMCUECRw0AIAEtAJkeDQAgAyADKQOIATcDKCADIAMpA4ABNwMgIAMgAykDeDcDGCADIAMpA2g3AwggAyADKQNgNwMAIANCADcDEAJAIAAgASACEKMBRQ0AIAEtANAHDQAgAiADIAArAwAgACgCrNYFEKcBCyABKALoD0EATA0BIAAgASAJEKMBRQ0BIAEtAKgPDQEgCSADIAArAwAgACgCrNYFEKcBDAELAkAgACABIAIQowEEQCABLQDQBw0BCyACIANB4ABqIAArAwAgACgCrNYFEKcBCyABKALoD0EATA0AIAAgASAJEKMBBEAgAS0AqA8NAQsgCSADQeAAaiAAKwMAIAAoAqzWBRCnAQsgAi0AAEEBRgRAIAEoAkhBAEcgB3IhBwsCQCABKALoD0EATA0AIAktAABBAUcNACABKAKgCEEARyAHciEHCwJAAkACQAJAAkACQCABLQAAQQFHDQAgAS0ANEEBRw0AAkAgASsDiBJEAAAAAAAAAABkDQAgASsDmBJEAAAAAAAAAABiDQAgASsDsBJEAAAAAAAAAABiDQAgASsDuBJEAAAAAAAAWUBiDQAgEiAUQQ9saiICLQAIDQAgAi0ACQ0AIAItAAoNACACLQALDQAgAi0ADEEBRw0CC0EBIQIgAUEBOgCRFwwDCyABQQA6AJEXDAELIAEgASgC8BlBAEcgASsD+BlEAAAAAAAAAABicSIEOgCRF0EBIQIgBA0BCyABLQCQF0EBRw0CQQAhAiABKwPoFUQAAAAAAADwP2INACABKwPwFUQAAAAAAAAAAGINACABKwP4FUQAAAAAAAAAAGINACABKwOAFkQAAAAAAADwP2ENAQsgAS0AkBdFBEAgAUGwFGpBAEGAAfwLACABQcgWakEAQcgA/AsAAkAgASgCtBUgASgCsBUiBWsiBEEATA0AIARFDQAgBUEAIAT8CwALAkAgASgCwBUgASgCvBUiBWsiBEEATA0AIARFDQAgBUEAIAT8CwALIAFCADcD2BUgAUEAOgDMFSABQQA2AsgVIAFCADcD4BULIAFBAToAkBcgAUHoEmohBCACRQRAIANCgICAgICAwKzAADcDQCADQgA3AzggA0KAgICAgIDArMAANwMwIANCADcDKCADQoCAgICAgID4PzcDICADQQE6ABggA0IANwMQIANBADYCCCADQgA3AwAgDUIANwMQIA1CADcDCCANQgA3AwAgBCAPIAMgACsDABCoAQwCCyADIAFBiBJqQeAA/AoAACAEIA8gAyAAKwMAEKgBAkAgASsDsBJEAAAAAAAAAABiDQAgASsDuBJEAAAAAAAAWUBiDQAgEiAUQQ9saiIBLQAKDQAgAS0AC0EBRw0CC0EBIQcMAQsgAUGwFGpBAEGAAfwLACABQcgWakEAQckA/AsAAkAgASgCtBUgASgCsBUiBGsiAkEATA0AIAJFDQAgBEEAIAL8CwALAkAgASgCwBUgASgCvBUiBGsiAkEATA0AIAJFDQAgBEEAIAL8CwALIAFCADcD2BUgAUEAOgDMFSABQQA2AsgVIAFCADcD4BULIAtBBGoiCyAMRw0ACyAAKAKc1gUhASAAKAKg1gUhAgsgAiABQX9zcSIEBEAgAEEQaiEFA0BBACEBA0AgASICQQFqIQEgBCACdkEBcUUNAAsCQCAFIAJBoB5saiIBLQA4RQRAIAEoAugPQQBMDQELIAFCADcDQCABQQI2AjwgAUEAOgA4IAFCADcDSCABQgA3A1ggAUKAgICAgICA+D83A1AgAUIANwNgIAFCADcDaCABQgA3A3AgAUIANwOAASABQoCAgICAgID4PzcDeCABQgA3A4gBIAFCADcDkAEgAUIANwOYASABQgA3A6gBIAFCgICAgICAgPg/NwOgASABQgA3A7ABIAFCADcDuAEgAUIANwPAASABQgA3A9ABIAFCgICAgICAgPg/NwPIASABQgA3A9gBIAFCADcD4AEgAUIANwPoASABQoCAgICAgID4PzcD8AEgAUIANwP4ASABQgA3A4ACIAFCADcDiAIgAUIANwOQAiABQoCAgICAgID4PzcDmAIgAUIANwOgAiABQgA3A6gCIAFCADcDsAIgAUIANwO4AiABQoCAgICAgID4PzcDwAIgAUIANwPIAiABQgA3A9ACIAFCADcD2AIgAUIANwPgAiABQgA3A/ACIAFCgICAgICAgPg/NwPoAiABQgA3A/gCIAFCADcDgAMgAUIANwOIAyABQgA3A5gDIAFCgICAgICAgPg/NwOQAyABQgA3A6ADIAFCADcDqAMgAUIANwOwAyABQgA3A8ADIAFCgICAgICAgPg/NwO4AyABQgA3A8gDIAFCADcD0AMgAUIANwPYAyABQgA3A+gDIAFCgICAgICAgPg/NwPgAyABQgA3A/ADIAFCADcD+AMgAUIANwOABCABQoCAgICAgID4PzcDiAQgAUIANwOoBCABQgA3A6AEIAFCADcDmAQgAUIANwOQBCABQoCAgICAgID4PzcDsAQgAUIANwPQBCABQgA3A8gEIAFCADcDwAQgAUIANwO4BCABQoCAgICAgID4PzcD2AQgAUIANwP4BCABQgA3A/AEIAFCADcD6AQgAUIANwPgBCABQoCAgICAgID4PzcDgAUgAUIANwOgBSABQgA3A5gFIAFCADcDkAUgAUIANwOIBSABQoCAgICAgID4PzcDqAUgAUGwBWpBAEGiAvwLACABQgA3A5gIIAFBAjYClAggAUEAOgCQCCABQQI2AogIIAFBAToAhAggAUEANgKACCABQoCAgICAgICcwAA3A/gHIAFCgICAgICAgPg/NwPwByABQgA3A+gHIAFCgICAgICA0MfAADcD4AcgAUECNgLYByABQgA3A6AIIAFCADcDsAggAUKAgICAgICA+D83A6gIIAFCADcDuAggAUIANwPACCABQgA3A8gIIAFCgICAgICAgPg/NwPQCCABQgA3A/AIIAFCADcD6AggAUIANwPgCCABQgA3A9gIIAFCADcDgAkgAUKAgICAgICA+D83A/gIIAFCADcDiAkgAUIANwOQCSABQgA3A5gJIAFCgICAgICAgPg/NwOgCSABQgA3A6gJIAFCADcDsAkgAUIANwO4CSABQgA3A8AJIAFCgICAgICAgPg/NwPICSABQgA3A9AJIAFCADcD2AkgAUIANwPgCSABQgA3A+gJIAFCgICAgICAgPg/NwPwCSABQgA3A/gJIAFCADcDgAogAUIANwOICiABQgA3A5AKIAFCADcDoAogAUKAgICAgICA+D83A5gKIAFCADcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDyAogAUKAgICAgICA+D83A8AKIAFCADcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD8AogAUKAgICAgICA+D83A+gKIAFCADcD+AogAUIANwOACyABQgA3A4gLIAFCADcDmAsgAUKAgICAgICA+D83A5ALIAFCADcDoAsgAUIANwOoCyABQgA3A7ALIAFCgICAgICAgPg/NwO4CyABQgA3A9gLIAFCADcD0AsgAUIANwPICyABQgA3A8ALIAFCgICAgICAgPg/NwPgCyABQgA3A4AMIAFCADcD+AsgAUIANwPwCyABQgA3A+gLIAFCgICAgICAgPg/NwOIDCABQgA3A6gMIAFCADcDoAwgAUIANwOYDCABQgA3A5AMIAFCgICAgICAgPg/NwOwDCABQgA3A9AMIAFCADcDyAwgAUIANwPADCABQgA3A7gMIAFCgICAgICAgPg/NwPYDCABQgA3A/gMIAFCADcD8AwgAUIANwPoDCABQgA3A+AMIAFCgICAgICAgPg/NwOADSABQYgNakEAQaIC/AsAIAFCADcDgBEgAUEANgLoDyABQQI2AuAPIAFBAToA3A8gAUEANgLYDyABQoCAgICAgICcwAA3A9APIAFCgICAgICAgPg/NwPIDyABQgA3A8APIAFCgICAgICA0MfAADcDuA8gAUECNgKwDyABQgA3A4gRIAFCADcDkBEgAUIANwOYESABQgA3A6ARIAFCADcDsBEgAUIANwO4ESABQoCAgICAgNDHQDcDwBEgAUIANwOoEQsgAS0AkBdBAUYEQCABQbAUakEAQYAB/AsAIAFByBZqQQBByQD8CwACQCABKAK0FSABKAKwFSIGayICQQBMDQAgAkUNACAGQQAgAvwLAAsCQCABKALAFSABKAK8FSIGayICQQBMDQAgAkUNACAGQQAgAvwLAAsgAUIANwPYFSABQQA6AMwVIAFBADYCyBUgAUIANwPgFQsgBEEBayAEcSIEDQALCwJAIAAtAOHXBUUNACAAQQE6AKGMCSAAQQA6AOHXBSAAQQE6AMnXBSAALQDg1wVBAUcNACAAKwPo1wUiFr1CAYZCgICAgICAgHBaBEAgABCeASEWCyAAIBY5A9jXBSAAIBY5A9DWBSAAQQA6AMnXBQsgEUEBcUUEQEQAAAAAAADwPyEWIAAgACsDwNYFIAArA9DWBUQAAAAAAAAAACAALQDg1wUboCIXRAAAAAAAAAAAYgR8RAAAAAAAACRAIBdEAAAAAAAANECjENcBBSAWCzkD2NYFCyADQZABaiQAIAdBAXELQgEDfyAAKAKQ1gUiAiAAKAKU1gUiA0cEQANAIAAgAigCAEGgHmxqKAJcQQJ0IAFqIQEgAkEEaiICIANHDQALCyABCwkAIABB+L0JaguoAgEJfyAAKAKQ1gUiBCAAKAKU1gUiB0cEQCAAQfi9CWohAQNAAkAgACAEKAIAQaAebGoiAygCXCICQQBMDQAgA0HgBWohBUEAIQMgAkEBRwRAIAJBAXEhCCACQf7///8HcSEJQQAhBgNAIAEgBSADQQV0aiICKwMAOQMAIAEgAisDCDkDCCABIAIrAxA5AxAgASACKwMYOQMYIAEgAisDIDkDICABIAIrAyg5AyggASACKwMwOQMwIAEgAisDODkDOCADQQJqIQMgAUFAayEBIAZBAmoiBiAJRw0ACyAIRQ0BCyABIAUgA0EFdGoiAisDADkDACABIAIrAwg5AwggASACKwMQOQMQIAEgAisDGDkDGCABQSBqIQELIARBBGoiBCAHRw0ACwsLvQkBCX8gAEH4vQlqIQEgACgCkNYFIgQgACgClNYFIgZHBEAgAEEQaiEHA0AgByAEKAIAQaAebGoiACgC6A9BAEoEQCAAQThqIABBkAhqQdQH/AoAACAAQgA3A5gIIABBAjYClAggAEEAOgCQCCAAQgA3A6AIIABCADcDsAggAEKAgICAgICA+D83A6gIIABCADcDuAggAEIANwPACCAAQgA3A8gIIABCADcD2AggAEKAgICAgICA+D83A9AIIABCADcD4AggAEIANwPoCCAAQgA3A/AIIABCADcDgAkgAEKAgICAgICA+D83A/gIIABCADcDiAkgAEIANwOQCSAAQgA3A5gJIABCADcDqAkgAEKAgICAgICA+D83A6AJIABCADcDsAkgAEIANwO4CSAAQgA3A8AJIABCgICAgICAgPg/NwPICSAAQgA3A9AJIABCADcD2AkgAEIANwPgCSAAQgA3A+gJIABCgICAgICAgPg/NwPwCSAAQgA3A/gJIABCADcDgAogAEIANwOICiAAQgA3A5AKIABCgICAgICAgPg/NwOYCiAAQgA3A6AKIABCADcDqAogAEIANwOwCiAAQgA3A7gKIABCADcDyAogAEKAgICAgICA+D83A8AKIABCADcD0AogAEIANwPYCiAAQgA3A+AKIABCADcD8AogAEKAgICAgICA+D83A+gKIABCADcD+AogAEIANwOACyAAQgA3A4gLIABCADcDmAsgAEKAgICAgICA+D83A5ALIABCADcDoAsgAEIANwOoCyAAQgA3A7ALIABCADcDwAsgAEKAgICAgICA+D83A7gLIABCADcDyAsgAEIANwPQCyAAQgA3A9gLIABCgICAgICAgPg/NwPgCyAAQgA3A4AMIABCADcD+AsgAEIANwPwCyAAQgA3A+gLIABCgICAgICAgPg/NwOIDCAAQgA3A6gMIABCADcDoAwgAEIANwOYDCAAQgA3A5AMIABCgICAgICAgPg/NwOwDCAAQgA3A9AMIABCADcDyAwgAEIANwPADCAAQgA3A7gMIABCgICAgICAgPg/NwPYDCAAQgA3A/gMIABCADcD8AwgAEIANwPoDCAAQgA3A+AMIABCgICAgICAgPg/NwOADSAAQYgNakEAQaIC/AsAIABBADYC6A8gAEECNgLgDyAAQQE6ANwPIABBADYC2A8gAEKAgICAgICAnMAANwPQDyAAQoCAgICAgID4PzcDyA8gAEIANwPADyAAQoCAgICAgNDHwAA3A7gPIABBAjYCsA8LAkAgACgCTCICQQBMDQAgAEHQBWohBUEAIQMgAkEBRwRAIAJBAXEhCCACQf7///8HcSEJQQAhAgNAIAUgA0EFdGoiACABKwMAOQMAIAAgASsDCDkDCCAAIAErAxA5AxAgACABKwMYOQMYIAAgASsDIDkDICAAIAErAyg5AyggACABKwMwOQMwIAAgASsDODkDOCADQQJqIQMgAUFAayEBIAJBAmoiAiAJRw0ACyAIRQ0BCyAFIANBBXRqIgAgASsDADkDACAAIAErAwg5AwggACABKwMQOQMQIAAgASsDGDkDGCABQSBqIQELIARBBGoiBCAGRw0ACwsLGwAgACgCqKcHIgBBADYCkLQCIABBADYCmMwCC4wGAQh/IwBBoBNrIg4kAEF/IQwCQCACQRVLDQAgACgCqKcHIhIoApC0AiIQQQ9KDQAgEkEQaiERIA5BCGpBAEH4EvwLACAOQoCAgICAgID4PzcD+AIgDkEBOgAIIA5C/////w83AwBBgAMhAANAIAAgDmoiDEEANgIYIAxCADcDECAMQgA3AwggDEIANwMAIAxCADcDICAMQgA3AyggDEIANwMwIAxBADYCOCAMQgA3A0AgDEIANwNIIAxCADcDUCAMQQA2AlggDEIANwNgIAxCADcDaCAMQgA3A3AgDEEANgJ4IAxBADYCmAEgDEIANwOQASAMQgA3A4gBIAxCADcDgAEgDEEANgK4ASAMQgA3A7ABIAxCADcDqAEgDEIANwOgASAMQgA3A8ABIAxCADcDyAEgDEIANwPQASAMQQA2AtgBIAxCADcD4AEgDEIANwPoASAMQgA3A/AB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IABCgICAgICAwKzAADcDmAMgAEKAgICAgIDArEA3A5ADIABBADoAiAMgAEKAgICAgICA+D83A4ADIABBADYC+AIgAEKAgICAgIDwq8AANwPwAiAAQoCAgICAgPCrQDcD6AIgAEEAOgDgAiAAQoCAgICAgID4PzcD2AIgAEEANgLQAiAAQoCAgICAgIChwAA3A8gCIABCADcDwAIgAEEAOgC4AiAAQoCAgICAgID4PzcDsAIgAEEANgKoAiAAQoCAgICAgMCswAA3A6ACIABCADcDmAIgAEEAOgCQAiAAQoCAgICAgID4PzcDiAIgAEEBNgKAAiAAQoCAgICAgNDPwAA3A/gBIABCgICAgICAgIrAADcD8AEgAEEAOgDoASAAQoCAgICAgID4PzcD4AEgAEEBNgLYASAAQoCAgICAgMC0wAA3A9ABIABCmrPmzJmz5tw/NwPIASAAQQA6AMABIABCgICAgICAgPg/NwO4ASAAQQA2ArABIABCgICAgICAgJ/AADcDqAEgAEKAgICAgICAn0A3A6ABIABBADoAmAEgAEKAgICAgICA+D83A5ABIABBADYCiAEgAEIANwOAASAAQoCAgICAgICvQDcDeCAAQQA6AHAgAEKAgICAgICA+D83A2ggAEEBNgJgIABCgICAgICAgKHAADcDWCAAQpqz5syZs+bMPzcDUCAAQQA6AEggAEKAgICAgICA+D83A0AgAEEANgI4IABCgICAgICAgJ/AADcDMCAAQoCAgICAgICfQDcDKCAAQQA6ACAgAEKAgICAgICA+D83AxggAEEBNgIQIABCgICAgICA4unAADcDCCAAQoCAgICAgICSwAA3AwAgAkEBaiICQRhHDQALQQAhAiABQQA6AKC+AyABQoCAgICAgID4PzcDmL4DIAFBADYCkL4DIAFCgICAgICAwKzAADcDiL4DIAFCADcDgL4DIAFBADoA+L0DIAFCgICAgICAgPg/NwPwvQMgAUEANgLovQMgAUKAgICAgIDArMAANwPgvQMgAUKAgICAgIDArEA3A9i9AyABQQA6ANC9AyABQoCAgICAgID4PzcDyL0DIAFBADYCwL0DIAFCgICAgICAgKHAADcDuL0DIAFCADcDsL0DIAFBADoAqL0DIAFCgICAgICAgPg/NwOgvQMgAUEANgKYvQMgAUKAgICAgIDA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IAIgBWoiAUEANgIYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDICABQgA3AyggAUIANwMwIAFBADYCOCABQgA3A0AgAUIANwNIIAFCADcDUCABQQA2AlggAUIANwNgIAFCADcDaCABQgA3A3AgAUEANgJ4IAFBADYCmAEgAUIANwOQASABQgA3A4gBIAFCADcDgAEgAUEANgK4ASABQgA3A7ABIAFCADcDqAEgAUIANwOgASABQgA3A8ABIAFCADcDyAEgAUIANwPQASABQQA2AtgBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFBADYC+AEgAkGAAmoiAkGAE0cNAAsgBUEANgKYEyAFQoCAgIBwNwOQEyAFQoCAgIBwNwOIEyAFQoCAgIBwNwOAEyAeQQBBkAT8CwAgBUEANgLQFyAFQoCAgICAgID8/wA3A8gXIAVCgICAgICAgPz/ADcDwBcgBUIANwO4FyAFQoCAgICAgID8/wA3A7AXIA5CADcDGCAOQgA3AxAgDkIANwMIIA5CADcDACAFQoCAgICAgICnwAA3A/gXIB1BAEGUCvwLACALQQA7ATAgC0IANwMoIAtCADcDICALQgA3AxggC0IANwMQIAtCADcDCCALQgA3AwAgBUEBOgDKIiAfQQBByQD8CwAgHEEAQcIB/AsAIBRCADcDECAUQgA3AwggFEIANwMAIAxBfzYCGCAMQn83AxAgDEJ/NwMIIAxCfzcDACAFQQA2AqAlIAVCgICAgICAgPg/NwOYJSAFQQE2ApQlIBNCADcDCCATQgA3AwAgBUKAgICAgICA+P8ANwO4JSAWQgA3AwggFkIANwMAIAVCgICAgICAgPz/ADcD0CUgG0EAQYAB/AsAIAVBAToA4CYgBUKAgICAgICA/P8ANwPYJiAKQgA3AzAgCkIANwMoIApCADcDICAKQgA3AxggCkIANwMQIApCADcDCCAKQgA3AwAgBUKAgICAgICA+D83A/AmIA1CADcDGCANQgA3AxAgDUIANwMIIA1CADcDACAFQoCAgICAgID4v383A6gnIAVCgICAgICAgPi/fzcDoCcgBUEHNgKcJyAFQQE6AJgnIBBCADcDKCAQQgA3AyAgEEIANwMYIBBCADcDECAQQgA3AwggEEIANwMAIAVCgICAgICAgPg/NwPwJyAFQgA3A+gnIAVCgICAgICAgPi/fzcD4CcgD0IANwMoIA9CADcDICAPQgA3AxggD0IANwMQIA9CADcDCCAPQgA3AwAgBUEANgLYKCAFQgA3A9AoIAVCgICAgICAgPg/NwPIKCAFQoCAgICAgID4PzcDwCggBUIANwO4KCAFQoCAgICAgID4v383A7AoIAVCgICAgICAgITAADcDqCggBUEANgKkKCAFQoCAgICAgNDHQDcDmCggFSARQeAobGogBUHcKPwKAAAgBSgC5CghBAwBCyAVIBFB4ChsaiACQdwo/AoAAAsgFSARQeAobGoiByAFQeAoakGcE/wKAAACQCAEQRZPBEAgB0J/NwP4JCAHQv////8fNwOQJSAHQn83A4glQX8hAyAHQX82AoAlDAELQQEgBEG4BmwiEigCsBgiASABQQFMGyEDIBJBsBJqIQFBACECAkADQCABIAJBBnRqKQMAIiBCgICAgHCDQoCAgIDgAFEEQCAgpyIIKAAAQfTkpbsGcyAILwAEQcncAXNyRQ0CCyACQQFqIgIgA0cNAAtBfyECCyAHIAI2AvgkQQAhAgJAA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAABB7N6N2wZGDQILIAJBAWoiAiADRw0AC0F/IQILIAcgAjYCiCVBACECAkADQCABIAJBBnRqKQMAIiBCgICAgHCDQoCAgIDAAFEEQCAgpygAAEHz8rmbBkYNAgsgAkEBaiICIANHDQALQX8hAgsgByACNgKQJUEBIBIoArAYIgIgAkEBTBshAkHbC0GtCyAEQQhGIhIbIQhBACEDAkADQCABIANBBnRqKQMAIiBCgICAgHCDQoCAgIDAAFEEQCAgpygAACAIKAAARg0CCyADQQFqIgMgAkcNAAtBfyEDCyAHIAM2AowlIAdBf0EBIBIbNgKUJUEAIQMCQANAIAEgA0EGdGopAwAiIEKAgICAcINCgICAgDBRBEAgIKciCC8AAEHp3AFzIAgtAAJBwQBzckUNAgsgA0EBaiIDIAJHDQALQX8hAwsgByADNgL8JEEAIQMCQANAIAEgA0EGdGopAwAiIEKAgICAcINCgICAgDBRBEAgIKciCC8AAEHp3AFzIAgtAAJBwgBzckUNAgsgA0EBaiIDIAJHDQALQX8hAwsgByADNgKAJUEAIQMDQCABIANBBnRqKQMAIiBCgICAgHCDQoCAgIDgAFEEQCAgpyIIKAAAQeHavasHcyAILwAEQe7oAXNyRQ0CCyADQQFqIgMgAkcNAAtBfyEDCyAHIAM2AoQlIAUtAOgoIARBB0ZxIBlyIRkgEUEBaiIRIAAoAsDwESIBSA0ACwsCQCABQQBMDQAgAEHA2AdqIQZBACEDA0ACQAJAIAYgA0HgKGxqIgIoAoQTIgRBAEgNACABIARMDQAgAyAERw0BCyACQX82AoQTCwJAAkAgAigCjBMiBEEASA0AIAEgBEwNACADIARHDQELIAJBfzYCjBMLAkACQCACKAKUEyIEQQBIDQAgASAETA0AIAMgBEcNAQsgAkF/NgKUEwsgA0EBaiIDIAFHDQALIABBwNgHaiEEQQAhAgNAAkAgBCACQeAobGoiASgChBMiA0EASA0AIAAgAyACQQAQfUUNACABQX82AoQTCwJAIAEoAowTIgNBAEgNACAAIAMgAkEAEH1FDQAgAUF/NgKMEwsCQCABKAKUEyIDQQBIDQAgACADIAJBABB9RQ0AIAFBfzYClBMLIAJBAWoiAiAAKALA8BEiAUgNAAsgAUEATA0AIAFBA3EhCSAAQcDYB2ohBkEAIQMgAUEETwRAIAFB/P///wdxIQhBACEEA0AgBiADQeAobGoiAkEANgKwnQEgAkEANgLsnAEgAkEANgLQdCACQQA2Aox0IAJBADYC8EsgAkEANgKsSyACQQA2ApAjIAJBADYCzCIgA0EEaiEDIARBBGoiBCAIRw0ACyAJRQ0BC0EAIQIDQCAGIANB4ChsaiIEQQA2ApAjIARBADYCzCIgA0EBaiEDIAJBAWoiAiAJRw0ACwtBACEDIABBADYCkKESIAAoArC4BkEASgRAIABBkIkSaiEXIABBwNgHaiEUIABBsKAGaiERQQAhBANAIBEgBEEwbGoiASgCBCEKIAEoAgAhAiAFIAEoAhg2AhAgBSABKQMQNwMIIAUgASkDCDcDAAJAIAEoAigiBkEASA0AIAYgACgCwPARIglODQAgAkEASA0AIAIgCU4NACABKAIsIhBBAEgNACAQIBQgBkHgKGxqIg4oAgRBuAZsIggoArAYTg0AIAhBgBJqIBBBBnRqLQBQDQAgASgCICEIAkAgCkEATgRAIBQgAkHgKGxqKAIEIgtBBkcEf0ECQQJBASALQX5xQRJGGyALQRVGGwVBBAsgCksNAQtBACEKCyABKAIcIRMgASgCJCEWAkACQCAIQQBIDQAgCCAJTw0AAkAgFkEATgRAIBQgCEHgKGxqKAIEIglBBkcEf0ECQQJBASAJQX5xQRJGGyAJQRVGGwVBBAsgFksNAQtBACEWCyAAIAIgBkEAEH0NAiAAIAggBkEAEH1FDQEMAgtBfyEIIAAgAiAGQQAQfQ0BCyATQQZLIRggDkHQImohBwJAIA4oApAjIhJBAEoEQCASQQNxIQxBACEPQQAhAUEAIQkCQCASQQRPBEAgEkH8////B3EhFUEAIQ0DQCAHIAFBAnRqIgsoAgwgAkYgCygCCCACRnIgCygCBCACRnIgCygCACACRnIgCXIhCSABQQRqIQEgDUEEaiINIBVHDQALIAxFDQELA0AgByABQQJ0aigCACACRiAJciEJIAFBAWohASAPQQFqIg8gDEcNAAsLIAlBAXENAQsgDiASQQFqNgKQIyAHIBJBAnRqIAI2AgALQQAgEyAYGyESAkAgCEEASA0AIA4oApAjIhNBAEoEQCATQQNxIQxBACEPQQAhAUEAIQkCQCATQQRPBEAgE0H8////B3EhFUEAIQ0DQCAHIAFBAnRqIgsoAgwgCEYgCygCCCAIRnIgCygCBCAIRnIgCygCACAIRnIgCXIhCSABQQRqIQEgDUEEaiINIBVHDQALIAxFDQELA0AgByABQQJ0aigCACAIRiAJciEJIAFBAWohASAPQQFqIg8gDEcNAAsLIAlBAXENAQsgDiATQQFqNgKQIyAHIBNBAnRqIAg2AgALIA4gDigCzCJBASAQdHI2AswiIAAgACgCkKESIgFBAWo2ApChEiAXIAFBMGxqIgEgCjYCBCABIAI2AgAgASAFKQMANwMIIAEgBSkDCDcDECABIAUoAhA2AhggASAQNgIsIAEgBjYCKCABIBY2AiQgASAINgIgIAEgEjYCHAsgBEEBaiIEIAAoArC4BkgNAAsgACgCwPARIQELIABBADYChPERIAVCADcDCCAFQgA3AwACQCABQQBMDQADQCAAIAMgBRB+IANBAWoiAyAAKALA8BFIDQALIAAoAoTxESIRQQBMDQAgAEGQiRJqIQ0gAEHE8BFqIQ8gAEHA2AdqIQtBACECA0AgCyAPIAJBAnRqKAIAIghB4ChsaiIBKAL8JCEDQQEhBgJ/QQEgASgChBMiCkEATg0AGkEAIANBAEgNABpBASABKALMIiADdkEBcQ0AGiABIANBA3RqKwMQRAAAAAAAAAAAYgshBCABKAKAJSEJAkAgASgCjBMiEEEATg0AQQAhBiAJQQBIDQBBASEGIAEoAswiIAl2QQFxDQAgASAJQQN0aisDEEQAAAAAAAAAAGIhBgtBASEHAkACQAJAAkACQAJAAkACQAJAIAEoAgQOFQcHBwYGBgYGBgYAAQIGAwMDBAYGBQYLAkACQAJAIAErAxBEAAAAAAAA4D+gnPwCQQVrDgIAAQILIAFBAToA4CYMCQsgAUEAOgDgJgwICyAEIAZyRQRAIAFBAToA4CYMCAsgAUEQaiEOAkACQCAERQ0AAkAgCkEASA0AQQEhDCALIApB4ChsaiIELQDgJg0CIAQoAoQlIgdBAEgNACAEIAdBA3RqKwMQRAAAAAAAAAAAYw0CCyADQQBIDQAgDiADQQN0aisDAEQAAAAAAAAAAGMEQCABQQE6AOAmDAoLQQAhBCAAKAKQoRIiCkEATA0AA0ACQCANIARBMGxqIgcoAiggCEcNACAHKAIsIANHDQAgCyAHKAIAQeAobGoiFC0A4CZBAUYEQEEBIQwgBy0AGEEBRw0ECyAHKwMQRAAAAAAAAAAAYwRAIAFBAToA4CYMDAsgFCgChCUiB0EASA0AIBQgB0EDdGorAxBEAAAAAAAAAABjRQ0AIAFBAToA4CYMCwsgBEEBaiIEIApHDQALCwJAIAZFDQACQCAQQQBIDQBBASEMIAsgEEHgKGxqIgMtAOAmDQIgAygChCUiBEEASA0AIAMgBEEDdGorAxBEAAAAAAAAAABjDQILQQAhDCAJQQBIDQEgDiAJQQN0aisDAEQAAAAAAAAAAGMEQCABQQE6AOAmDAoLQQAhAyAAKAKQoRIiBkEATA0AA0ACQCANIANBMGxqIgQoAiggCEcNACAEKAIsIAlHDQAgCyAEKAIAQeAobGoiBy0A4CZBAUYEQEEBIQwgBC0AGEEBRw0ECyAEKwMQRAAAAAAAAAAAYwRAIAFBAToA4CYMDAsgBygChCUiBEEASA0AIAcgBEEDdGorAxBEAAAAAAAAAABjRQ0AIAFBAToA4CYMCwsgA0EBaiIDIAZHDQALC0EAIQwLIAEgDDoA4CYMBwsgBEUEQCABQQE6AOAmDAcLAkAgCkEASA0AIAsgCkHgKGxqIgQtAOAmBEAgAUEBOgDgJgwICyAEKAKEJSIGQQBIDQAgBCAGQQN0aisDEEQAAAAAAAAAAGNFDQAgAUEBOgDgJgwHCyABAn9BACADQQBIDQAaIAEgA0EDdGorAxBEAAAAAAAAAABjBEAgAUEBOgDgJgwIC0EAIQQgACgCkKESIglBAEoEQANAAkAgDSAEQTBsaiIGKAIoIAhHDQAgBigCLCADRw0AIAsgBigCAEHgKGxqIgctAOAmQQFGBEBBASAGLQAYQQFHDQQaCyAGKwMQRAAAAAAAAAAAYwRAIAFBAToA4CYMCwsgBygChCUiBkEASA0AIAcgBkEDdGorAxBEAAAAAAAAAABjRQ0AIAFBAToA4CYMCgsgBEEBaiIEIAlHDQALC0EACzoA4CYMBgsgAQJ/IAAhA0EBIQQCQAJAAkAgASsDGEQAAAAAAADgP6Cc/AJBAWsOAgIAAQtBAAwCCyABKAL8JCEGAkAgASgChBMiBEEASARAQQEgBkEASA0DGkEBIQQgASgCzCIgBnZBAXENASABIAZBA3RqKwMQRAAAAAAAAAAAYg0BDAILQQEgAyAEQeAobGoiBy0AoP8HDQIaQQAhBAJAIAdBwNgHaiIHKAKEJSIJQQBIDQAgByAJQQN0aisDEEQAAAAAAAAAAGNFDQBBAQwDCyAGQQBIDQELQQEhBCABIAZBA3RqKwMQRAAAAAAAAAAAYw0AQQAgAygCkKESIgdBAEwNARogA0HA2AdqIQwgA0GQiRJqIQlBACEBA0ACQCAJIAFBMGxqIgMoAiggCEcNACADKAIsIAZHDQAgDCADKAIAQeAobGoiCi0A4CZBAUYEQEEBIQQgAy0AGEEBRw0DC0EBIQQgAysDEEQAAAAAAAAAAGMNAiAKKAKEJSIDQQBIDQAgCiADQQN0aisDEEQAAAAAAAAAAGMNAgtBACEEIAFBAWoiASAHRw0ACwsgBAs6AOAmIAAoAoTxESERDAULIARFBEAgAUEBOgDgJgwFCwJAIApBAEgNACALIApB4ChsaiIELQDgJgRAIAFBAToA4CYMBgsgBCgChCUiBkEASA0AIAQgBkEDdGorAxBEAAAAAAAAAABjRQ0AIAFBAToA4CYMBQsgAQJ/QQAgA0EASA0AGiABIANBA3RqKwMQRAAAAAAAAAAAYwRAIAFBAToA4CYMBgtBACEEIAAoApChEiIJQQBKBEADQAJAIA0gBEEwbGoiBigCKCAIRw0AIAYoAiwgA0cNACALIAYoAgBB4ChsaiIHLQDgJkEBRgRAQQEgBi0AGEEBRw0EGgsgBisDEEQAAAAAAAAAAGMEQCABQQE6AOAmDAkLIAcoAoQlIgZBAEgNACAHIAZBA3RqKwMQRAAAAAAAAAAAY0UNACABQQE6AOAmDAgLIARBAWoiBCAJRw0ACwtBAAs6AOAmDAQLIAEgASsDIEQAAAAAAADgP2Y6AOAmDAMLIAEgASsDEEQAAAAAAADgP2M6AOAmDAILQQAhBwsgASAHOgDgJgsgAkEBaiICIBFIDQALCyAAQQA2AoiJEiAAKAKwuAYiA0EASgRAIABBiPERaiERIABBsKAGaiEEQQAhAQNAAkAgBCABQTBsaiICKAIoQQBODQAgAigCACIGQQBIDQAgBiAAKALA8BEiCU4NACACKAIIIghBAEgNACAIIBooAgBODQAgAigCICEDIAIoAhwhCwJAIAIoAgQiB0EATgRAIAAgBkHgKGxqQcTYB2ooAgAiCkEGRwR/QQJBAkEBIApBfnFBEkYbIApBFUYbBUEECyAHSw0BC0EAIQcLIAJBCGohCCACKQMoISAgAigCJCEKIAtBACALQQZNGyELAkAgA0EASARAQX8hAwwBCyADIAlPBEBBfyEDDAELIApBAE4EQCAAIANB4ChsaigCxNgHIglBBkcEf0ECQQJBASAJQX5xQRJGGyAJQRVGGwVBBAsgCksNAQtBACEKCyAAIAAoAoiJEiICQQFqNgKIiRIgESACQTBsaiICIAc2AgQgAiAGNgIAIAgpAwAhISAIKQMIISIgAiAIKAIQNgIYIAIgIjcDECACICE3AwggAiAgNwMoIAIgCjYCJCACIAM2AiAgAiALNgIcIAAoArC4BiEDCyABQQFqIgEgA0gNAAsLIABBADYCmLUTAkAgACgCuNgHIgFBAEwNACABRQ0AIABBmKETakEAIAH8CwALIAAoAoiJEiICQQBMBH9BAAUgAEGYpRNqIQkgAEGYoRNqIQZBACEBA0AgBiAAIAFBMGxqKAKQ8REiA2oiBC0AAEUEQCAEQQE6AAAgACAAKAKYtRMiAkEBajYCmLUTIAkgAkECdGogAzYCACAAKAKIiRIhAgsgAUEBaiIBIAJIDQALIAAoApi1EwshASAAQZilE2oiAiIIIAIgAUECdGoiAUcEQCAIIAFBPiABIAhrQQJ1Z0EBdGtBARDcAQsCQCAZQQFxRQ0AIAAtAIj6GQ0AIABBADYC8PkZIABBADoAgPoZIABCADcD+PkZIABCADcD6PkZIABBuOQYakEAQdA8/AsACyAAQgA3Aoz6GSAAQgA3ApT6GSAAQgA3Apz6GSAAQgA3AqT6GSAAQgA3Aqz6GSAAQgA3ArT6GSAAQgA3Arz6GSAAQgA3AsT6GSAAIBlBAXE6AIj6GSAFQYA8aiQAC5MCAQZ/AkACQAJAIAAoAgQiAiAAKAIAIgRrIgZBA3UiAyABSQRAIAAoAgggBGsiBUEDdSABTwRAIAEgA2tBA3QiAQRAIAJBACAB/AsACyAAIAEgAmo2AgQPCyABQYCAgIACTw0CQf////8BIAVBAnUiAiABIAEgAkkbIAVB+P///wdPGyICQYCAgIACTw0DIAJBA3QiBRDmASIHIAZqIQIgASADa0EDdCIBBEAgAkEAIAH8CwALIAIgA0EDdGshAyAGBEAgAyAEIAb8CgAACyAAIAUgB2o2AgggACABIAJqNgIEIAAgAzYCACAERQ0BIAQQ5wEPCyABIANPDQAgACAEIAFBA3RqNgIECw8LEAsACxB6AAtjAAJAIAFBAEgNACADvUIBhkL/////////b1YNACACQQtLDQAgASAAKAKopwciACgCwPARTg0AIAJBA3QiAiAAIAFB4ChsamogAzkD0NgHIAAgAUGgE2xqIAJqIAM5A7jsAwsLCwBBuP0BQQA2AgALSABBuP0BKAIAIgBBP0wEQEG4/QEgAEEBajYCACAAQRhsIgBBgPABaiADOQMAIABB+O8BaiACOQMAIABB8O8BaiAB/AY3AwALC7YCAwV/AX4CfEG4/QEoAgAiAUEASgRAIAAoAqinByIDQcAAIAEgAUHAAE8bNgKw4xggA0Gw1xhqIQQDQCAEIAJBGGwiAWoiACABKQOA8AE3AxAgACABKQP47wE3AwggACABKQPw7wE3AwAgAkEBaiICIAMoArDjGCIBSA0AC0EBIQUgAUEBSgRAA0AgBCAFQRhsaiIBKwMQIQcgASsDCCEIIAEpAwAhBiAFIQECQANAIAQgAUEYbGoiAkEYayIAKQMAIAZXDQEgAiAAKQMQNwMQIAIgACkDCDcDCCACIAApAwA3AwAgAUEBSiECIAFBAWshASACDQALQQAhAQsgBCABQRhsaiIBIAc5AxAgASAIOQMIIAEgBjcDACAFQQFqIgUgAygCsOMYSA0ACwsgA0EANgK04xgLCw0AIAAgAfwGNwPw2AcLKwEBfAJAIAFBAEgNACABIAAoAqinByIAKAK42AdODQAgACABEG0hAgsgAgvCAgIDfAF/AkAgAC0AnLUTRQRAIAAgAWpBmKETai0AAEEBRw0BCyAAIAFBA3RqQZjhEmorAwAPCwJAIAAgAUEobGoiBUHAuAZqKwMAIgQgBUG4uAZqIgUrAwAiA2ENACAAIAFBA3RqQZiBE2orAwAhAiAFKAIQIQACQCADRAAAAAAAAAAAZEUNACAAQQFHDQBEAAAAAAAAAABEAAAAAAAA8D8gAiADoxDMASAFKwMIIAUrAwCjEMwBoyICIAJEAAAAAAAA8D9kGyACRAAAAAAAAAAAYxsPC0QAAAAAAAAAAEQAAAAAAADwPyACIAOhIAQgA6GjIgIgAkQAAAAAAADwP2QbIAJEAAAAAAAAAABjGyECIABBAkcNACAFKwMYIgNEAAAAAAAAAABkRQ0AIAJEAAAAAAAA8D8gA6MQ1wEhAgsgAgu3AQIBfAJ/AkAgAUEASA0AIAEgACgCqKcHIgAoAsDwEU4NACAAIAFB4ChsaiIEQcDYB2oiAUEDIAJBACACQQBKGyICIAJBA04bQQd0akGgE2ohAgJAIAQtAMnYB0EBRw0AIAAoAghBAkgNACABKAIEIgRBDUsNAEEBIAR0QefCAHFFDQAgACgCwOMYIQULIAIgBUEDdGorAwAiAyADIAErA5glIgOiIANEAAAAAAAA8D9hGyEDCyADCzMBAXwCQCABQQBIDQAgASAAKAKopwciACgCwPARTg0AIAAgAUHgKGxqKwOA/gchAgsgAgszAQF/AkAgAUEASA0AIAEgACgCqKcHIgAoAsDwEU4NACAAIAFB4Chsai0AoP8HIQILIAILmgMBBHwCfCAAKAKopwchAAJAIAFBAEgNACACQQtLDQAgASAAKALA8BFODQAgACABQeAobGoiAEHA2AdqIQEgACgCjPsHIAJ2QQFxBEAgASACQQN0aisD+CMMAgsCQCABKAIEQbgGbCIAKAKwGCACTARAIAEgAkEDdGorAxAhA0EAIQFEAAAAAAAA8D8hBUQAAAAAAADwPyEGDAELIABBgBJqIAJBBnRqIgArA0AiBSAAKwM4IgRhDQEgASACQQN0aisDECEDIABBMGoiAigCJCEBIAIrAzAhBiAERAAAAAAAAAAAZEUNACABQQFHDQBEAAAAAAAAAABEAAAAAAAA8D8gAyAEoxDMASAFIASjEMwBoyIDIANEAAAAAAAA8D9kGyADRAAAAAAAAAAAYxshAwwBC0QAAAAAAAAAAEQAAAAAAADwPyADIAShIAUgBKGjIgMgA0QAAAAAAADwP2QbIANEAAAAAAAAAABjGyEDIAFBAkcNACAGRAAAAAAAAAAAZEUNACADRAAAAAAAAPA/IAajENcBDAELIAMLCzMBAXwCQCABQQBIDQAgASAAKAKopwciACgCwPARTg0AIAAgAUHgKGxqKwOw/QchAgsgAgvcAQIDfwF+IAAoAqinByIAKAKg1RgiAkH/A0wEQCAB/AYhBSAAIAJBAWo2AqDVGCAAQaC1F2ohBAJAIAJBAEwNAANAIAQgAkEobGoiAEEoayIDKQMAIAVXDQEgACADKQMgNwMgIAAgAykDGDcDGCAAIAMpAxA3AxAgACADKQMINwMIIAAgAykDADcDACACQQFKIQAgAkEBayECIAANAAtBACECCyAEIAJBKGxqIgBCfzcDICAAQgA3AxggAEKAgICAgICAp8AANwMQIABChYCAgHA3AwggACAFNwMACwvcAQIDfwF+IAAoAqinByIAKAKg1RgiAkH/A0wEQCAB/AYhBSAAIAJBAWo2AqDVGCAAQaC1F2ohBAJAIAJBAEwNAANAIAQgAkEobGoiAEEoayIDKQMAIAVXDQEgACADKQMgNwMgIAAgAykDGDcDGCAAIAMpAxA3AxAgACADKQMINwMIIAAgAykDADcDACACQQFKIQAgAkEBayECIAANAAtBACECCyAEIAJBKGxqIgBCfzcDICAAQgA3AxggAEKAgICAgICAp8AANwMQIABChoCAgHA3AwggACAFNwMACwtTAQF+IAG9IgJCAX1C/v///////wdWIAJCAFMgAkL///////////8Ag0KAgICAgICACH1C/////////+//AFZycUUEQCAAKAKopwcgATkDoPwZCwviHwAgAEIANwNAIABBAjYCPCAAQQA6ADggAEEBOgA0IABBADYCMCAAQoCAgICAgICcwAA3AyggAEKAgICAgICA+D83AyAgAEIANwMYIABCgICAgICA0MfAADcDECAAQQI2AgggAEEAOgAAIABCADcDSCAAQgA3A1ggAEKAgICAgICA+D83A1AgAEIANwNgIABCADcDaCAAQgA3A3AgAEKAgICAgICA+D83A3ggAEIANwOYASAAQgA3A5ABIABCADcDiAEgAEIANwOAASAAQoCAgICAgID4PzcDoAEgAEIANwOoASAAQgA3A7ABIABCADcDuAEgAEIANwPAASAAQoCAgICAgID4PzcDyAEgAEIANwPQASAAQgA3A9gBIABCADcD4AEgAEIANwPoASAAQoCAgICAgID4PzcD8AEgAEIANwP4ASAAQgA3A4ACIABCADcDiAIgAEIANwOQAiAAQgA3A6ACIABCgICAgICAgPg/NwOYAiAAQgA3A6gCIABCADcDsAIgAEIANwO4AiAAQgA3A8gCIABCgICAgICAgPg/NwPAAiAAQgA3A9ACIABCADcD2AIgAEIANwPgAiAAQgA3A/ACIABCgICAgICAgPg/NwPoAiAAQgA3A/gCIABCADcDgAMgAEIANwOIAyAAQgA3A5gDIABCgICAgICAgPg/NwOQAyAAQgA3A6ADIABCADcDqAMgAEIANwOwAyAAQoCAgICAgID4PzcDuAMgAEIANwPYAyAAQgA3A9ADIABCADcDyAMgAEIANwPAAyAAQoCAgICAgID4PzcD4AMgAEIANwOABCAAQgA3A/gDIABCADcD8AMgAEIANwPoAyAAQoCAgICAgID4PzcDiAQgAEIANwOoBCAAQgA3A6AEIABCADcDmAQgAEIANwOQBCAAQoCAgICAgID4PzcDsAQgAEIANwPQBCAAQgA3A8gEIABCADcDwAQgAEIANwO4BCAAQoCAgICAgID4PzcD2AQgAEIANwP4BCAAQgA3A/AEIABCADcD6AQgAEIANwPgBCAAQoCAgICAgID4PzcDgAUgAEIANwOgBSAAQgA3A5gFIABCADcDkAUgAEIANwOIBSAAQoCAgICAgID4PzcDqAUgAEGwBWpBAEGiAvwLACAAQgA3A5gIIABBAjYClAggAEEAOgCQCCAAQQI2AogIIABBAToAhAggAEEANgKACCAAQoCAgICAgICcwAA3A/gHIABCgICAgICAgPg/NwPwByAAQgA3A+gHIABCgICAgICA0MfAADcD4AcgAEECNgLYByAAQgA3A6AIIABCADcDsAggAEKAgICAgICA+D83A6gIIABCADcDuAggAEIANwPACCAAQgA3A8gIIABCgICAgICAgPg/NwPQCCAAQgA3A/AIIABCADcD6AggAEIANwPgCCAAQgA3A9gIIABCADcDgAkgAEKAgICAgICA+D83A/gIIABCADcDiAkgAEIANwOQCSAAQgA3A5gJIABCgICAgICAgPg/NwOgCSAAQgA3A6gJIABCADcDsAkgAEIANwO4CSAAQgA3A8AJIABCgICAgICAgPg/NwPICSAAQgA3A9AJIABCADcD2AkgAEIANwPgCSAAQgA3A+gJIABCgICAgICAgPg/NwPwCSAAQgA3A/gJIABCADcDgAogAEIANwOICiAAQgA3A5AKIABCADcDoAogAEKAgICAgICA+D83A5gKIABCADcDqAogAEIANwOwCiAAQgA3A7gKIABCADcDyAogAEKAgICAgICA+D83A8AKIABCADcD0AogAEIANwPYCiAAQgA3A+AKIABCADcD8AogAEKAgICAgICA+D83A+gKIABCADcD+AogAEIANwOACyAAQgA3A4gLIABCADcDmAsgAEKAgICAgICA+D83A5ALIABCADcDoAsgAEIANwOoCyAAQgA3A7ALIABCgICAgICAgPg/NwO4CyAAQgA3A9gLIABCADcD0AsgAEIANwPICyAAQgA3A8ALIABCgICAgICAgPg/NwPgCyAAQgA3A4AMIABCADcD+AsgAEIANwPwCyAAQgA3A+gLIABCgICAgICAgPg/NwOIDCAAQgA3A6gMIABCADcDoAwgAEIANwOYDCAAQgA3A5AMIABCgICAgICAgPg/NwOwDCAAQgA3A9AMIABCADcDyAwgAEIANwPADCAAQgA3A7gMIABCgICAgICAgPg/NwPYDCAAQgA3A/gMIABCADcD8AwgAEIANwPoDCAAQgA3A+AMIABCgICAgICAgPg/NwOADSAAQYgNakEAQaIC/AsAIABCgICAgICAgPg/NwO4ECAAQoCAgIBwNwOwECAAQoCAgICAgPi6wAA3A6gQIABCgICAgICAgIjAADcDoBAgAEKAgICAgICAjEA3A5gQIABCADcDkBAgAEKAgICAgICAnEA3A4gQIABBAToAgBAgAEKAgICAgIDApMAANwP4DyAAQQA7AfAPIABBADYC6A8gAEECNgLgDyAAQQE6ANwPIABBADYC2A8gAEKAgICAgICAnMAANwPQDyAAQoCAgICAgID4PzcDyA8gAEIANwPADyAAQoCAgICAgNDHwAA3A7gPIABBAjYCsA8gAEIANwPYECAAQgA3A9AQIABCADcDyBAgAEIANwPAECAAQQc2AuAQIABCgICAgICAgPi/fzcD8BAgAEKAgICAgICA+L9/NwPoECAAQfgQakEAQcgA/AsAIABCADcD+BIgAEKAgICAgIDArMAANwPIEiAAQgA3A8ASIABCgICAgICAwKzAADcDuBIgAEIANwOwEiAAQoCAgICAgID4PzcDqBIgAEEBOgCgEiAAQgA3A5gSIABBADYCkBIgAEIANwOIEiAAQQA6AIASIABCgICAgICAgPg/NwP4ESAAQoCAgICAgID4PzcD8BEgAEKAgICAgICA+D83A+gRIABCgICAgICAgPg/NwPgESAAQgA3A9gRIABCgICAgICAgPi/fzcD0BEgAEKAgICAgICA+L9/NwPIESAAQoCAgICAgNDHQDcDwBEgAEEANgLwEiAAQgA3A+gSIABCADcD4BIgAEIANwPYEiAAQgA3A9ASIABCgICAgICAwKzAADcDqBMgAEIANwOgEyAAQoCAgICAgMCswAA3A5gTIABCADcDkBMgAEKAgICAgICA+D83A4gTIABBAToAgBMgAEIANwOwEyAAQgA3A7gTIABCADcDwBMgAEKAgICAgICA+D83A+gTIABCgICAgICAgKTAADcD4BMgAEIANwPYEyAAQoCAgICAgID4PzcD0BMgAEKAgICAgIDc88AANwPIEyAAQgA3A4gUIABCADcDgBQgAEIANwP4EyAAQgA3A/ATIABBADoA1BUgAEEBOgCQFCAAQoCAgICAgID4v383A5gUIABCgICAgICAgPi/fzcDoBQgAEKAgICAgICA+L9/NwOoFCAAQQA2AtAVIABBBzYClBQgAEGwFGpBAEGdAfwLACAAQgA3A+AVIABCADcD2BUgAEIANwPwFSAAQoCAgICAgID4PzcD6BUgAEIANwP4FSAAQgA3A6AWIABCgICAgICAgPg/NwOYFiAAQgA3A5AWIABCgICAgICAgPg/NwOIFiAAQoCAgICAgID4PzcDgBYgAEIANwOoFiAAQgA3A7AWIABCADcDqBcgAEEAOgCgFyAAQgA3A5gXIABCgICAgICAgPg/NwPAFiAAQoCAgICAgID4PzcDuBYgAEHIFmpBAEHKAPwLACAAQgA3A+gXIABCgICAgICAgPg/NwPgFyAAQX82AtgXIABCADcD0BcgAEKAgICAcDcCxBcgAEEAOwHAFyAAQoCAgICAgICEwAA3A7gXIABCgICAgICAgPi/fzcDsBcgAEIANwPwFyAAQgA3A/gXIABCADcDgBggAEIANwOgGCAAQoCAgICAgID4v383A5gYIABCgICAgICAgPi/fzcDkBggAEEHNgKMGCAAQQE6AIgYIABCADcDqBggAEIANwOwGCAAQgA3A7gYIABCADcDwBggAEIANwPIGCAAQoCAgICAgID4PzcD4BggAEIANwPYGCAAQoCAgICAgID4v383A9AYIABCADcD6BggAEIANwPwGCAAQgA3A/gYIABCADcDgBkgAEEANgKUGSAAQX42AsAZIABCgICAgICAgPg/NwO4GSAAQoCAgICAgID4PzcDsBkgAEIANwOoGSAAQoCAgICAgID4v383A6AZIABCgICAgICAgITAADcDmBkgAEEAOgCQGSAAQoCAgICAgNDHQDcDiBkgAEIANwPIGSAAQgA3A9AZIABCgICAgICAgPg/NwOQGiAAQQA2AogaIABC/////w83A4AaIABCADcD+BkgAEIANwLsGSAAQQA6AOgZIABCADcD4BkgAEKAgICAgICA+L9/NwPYGSAAQgA3A7AaIABCADcDqBogAEIANwOgGiAAQgA3A5gaIABBAToAuBogAEKAgICAgICA+L9/NwPAGiAAQoCAgICAgID4v383A8gaIABBBzYCvBogAEIANwPQGiAAQgA3A9gaIABCADcD4BogAEIANwPoGiAAQgA3A/AaIABCADcD+BogAEKAgICAgICA+D83A5AbIABCADcDiBsgAEKAgICAgICA+L9/NwOAGyAAQgA3A7AbIABCADcDqBsgAEIANwOgGyAAQgA3A5gbIABCgICAgICAgPg/NwPoGyAAQoCAgICAgID4PzcD4BsgAEIANwPYGyAAQoCAgICAgID4v383A9AbIABCgICAgICAgITAADcDyBsgAEEANgLEGyAAQQA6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ASIBBEAgACABNgLQASAAKALUARogARDnAQsgACgCwAEiAQRAIAAgATYCxAEgACgCyAEaIAEQ5wELIAAoArQBIgEEQCAAIAE2ArgBIAAoArwBGiABEOcBCyAAKAKoASIBBEAgACABNgKsASAAKAKwARogARDnAQsgACgCnAEiAQRAIAAgATYCoAEgACgCpAEaIAEQ5wELIAAoApABIgEEQCAAIAE2ApQBIAAoApgBGiABEOcBCyAAKAKEASIBBEAgACABNgKIASAAKAKMARogARDnAQsgACgCeCIBBEAgACABNgJ8IAAoAoABGiABEOcBCyAAKAJsIgEEQCAAIAE2AnAgACgCdBogARDnAQsgACgCYCIBBEAgACABNgJkIAAoAmgaIAEQ5wELIAAoAlQiAQRAIAAgATYCWCAAKAJcGiABEOcBCyAAKAJIIgEEQCAAIAE2AkwgACgCUBogARDnAQsgACgCPCIBBEAgACABNgJAIAAoAkQaIAEQ5wELIAAoAjAiAQRAIAAgATYCNCAAKAI4GiABEOcBCyAAKAIkIgEEQCAAIAE2AiggACgCLBogARDnAQsgACgCGCIBBEAgACABNgIcIAAoAiAaIAEQ5wELIAAL/AIBAX8gACgCpAEiAQRAIAAgATYCqAEgACgCrAEaIAEQ5wELIAAoApABIgEEQCAAIAE2ApQBIAAoApgBGiABEOcBCyAAKAKEASIBBEAgACABNgKIASAAKAKMARogARDnAQsgACgCeCIBBEAgACABNgJ8IAAoAoABGiABEOcBCyAAKAJsIgEEQCAAIAE2AnAgACgCdBogARDnAQsgACgCYCIBBEAgACABNgJkIAAoAmgaIAEQ5wELIAAoAlQiAQRAIAAgATYCWCAAKAJcGiABEOcBCyAAKAJIIgEEQCAAIAE2AkwgACgCUBogARDnAQsgACgCPCIBBEAgACABNgJAIAAoAkQaIAEQ5wELIAAoAjAiAQRAIAAgATYCNCAAKAI4GiABEOcBCyAAKAIkIgEEQCAAIAE2AiggACgCLBogARDnAQsgACgCGCIBBEAgACABNgIcIAAoAiAaIAEQ5wELIAAoAgwiAQRAIAAgATYCECAAKAIUGiABEOcBCyAAC5QJAQN/IABB2K8DahCDASAAQaCdA2oQgwEgAEHoigNqEIMBIABBsPgCahCDASAAQfjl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QCABKAIAIgBFBEAgASACNgIIIAEgAzYCBCABIAQ2AgAMAQsgASAANgIEIAEoAggaIAAQ5wEgASACNgIIIAEgAzYCBCABIAQ2AgAgASgCDCIARQ0AIAEgADYCECABKAIUGiAAEOcBCyABIAg2AhQgASAHNgIQIAEgBjYCDAvYDQEBfyAAQgA3A3AgAEIANwNoIABCADcDYCAAQgA3A1ggAEIANwOAASAAQgA3A4gBIABCADcDkAEgAEIANwOYASAAQgA3A6gBIABCADcDsAEgAEIANwO4ASAAQgA3A8ABIABCADcD0AEgAEIANwPYASAAQgA3A+ABIABCADcD6AEgAEIANwOQAiAAQgA3A4gCIABCADcDgAIgAEIANwP4ASAAQgA3A7gCIABCADcDsAIgAEIANwOoAiAAQgA3A6ACIwBBIGsiASAAKAJINgIYIAEgACkDQDcDECAAQQA2AkwgAEKAgICAgICA+D83A8ACIABCgICAgICAgPg/NwOYAiAAQoCAgICAgID4PzcD8AEgAEKAgICAgICA+D83A8gBIABCgICAgICAgPg/NwOgASAAQoCAgICAgID4PzcDeCAAQoCAgICAgID4PzcDUCAAQgA3A8gCIABCADcD0AIgAEIANwPYAiAAQgA3A+ACIABCgICAgICAgPg/NwPoAiAAQgA3A/ACIABCADcD+AIgAEIANwOAAyAAQgA3A4gDIABCADcDmAMgAEKAgICAgICA+D83A5ADIABCADcDoAMgAEIANwOoAyAAQgA3A7ADIABCADcDwAMgAEKAgICAgICA+D83A7gDIABCADcDyAMgAEIANwPQAyAAQgA3A9gDIABCADcD6AMgAEKAgICAgICA+D83A+ADIABCADcD8AMgAEIANwP4AyAAQgA3A4AEIABCADcDkAQgAEKAgICAgICA+D83A4gEIABCADcDmAQgAEIANwOgBCAAQgA3A6gEIABCgICAgICAgPg/NwOwBCAAQgA3A9AEIABCADcDyAQgAEIANwPABCAAQgA3A7gEIABCgICAgICAgPg/NwPYBCAAQgA3A/gEIABCADcD8AQgAEIANwPoBCAAQgA3A+AEIABCgICAgICAgPg/NwOABSAAQgA3A6AFIABCADcDmAUgAEIANwOQBSAAQgA3A4gFIABCgICAgICAgPg/NwOoBSAAQbAFakEAQaIC/AsAIABBAjYCiAggAEEBOgCECCAAQQA2AoAIIABCgICAgICAgJzAADcD+AcgAEKAgICAgICA+D83A/AHIABCADcD6AcgAEKAgICAgIDQx8AANwPgByAAQQI2AtgHIAAoAugPQQBKBEAgAEIANwPICCAAQgA3A8AIIABCADcDuAggAEIANwOwCCAAQgA3A9gIIABCADcD4AggAEIANwPoCCAAQgA3A/AIIABCADcDgAkgAEIANwOICSAAQgA3A5AJIABCADcDmAkgAEIANwOoCSAAQgA3A7AJIABCADcDuAkgAEIANwPACSAAQgA3A+gJIABCADcD4AkgAEIANwPYCSAAQgA3A9AJIABCADcDkAogAEIANwOICiAAQgA3A4AKIABCADcD+AkgASAAKAKgCDYCCCABIAApA5gINwMAIABBADYCpAggAEKAgICAgICA+D83A5gKIABCgICAgICAgPg/NwPwCSAAQoCAgICAgID4PzcDyAkgAEKAgICAgICA+D83A6AJIABCgICAgICAgPg/NwP4CCAAQoCAgICAgID4PzcD0AggAEKAgICAgICA+D83A6gIIABCADcDoAogAEIANwOoCiAAQgA3A7AKIABCADcDuAogAEKAgICAgICA+D83A8AKIABCADcDyAogAEIANwPQCiAAQgA3A9gKIABCADcD4AogAEIANwPwCiAAQoCAgICAgID4PzcD6AogAEIANwP4CiAAQgA3A4ALIABCADcDiAsgAEIANwOYCyAAQoCAgICAgID4PzcDkAsgAEIANwOgCyAAQgA3A6gLIABCADcDsAsgAEIANwPACyAAQoCAgICAgID4PzcDuAsgAEIANwPICyAAQgA3A9ALIABCADcD2AsgAEIANwPoCyAAQoCAgICAgID4PzcD4AsgAEIANwPwCyAAQgA3A/gLIABCADcDgAwgAEKAgICAgICA+D83A4gMIABCADcDqAwgAEIANwOgDCAAQgA3A5gMIABCADcDkAwgAEKAgICAgICA+D83A7AMIABCADcD0AwgAEIANwPIDCAAQgA3A8AMIABCADcDuAwgAEKAgICAgICA+D83A9gMIABCADcD+AwgAEIANwPwDCAAQgA3A+gMIABCADcD4AwgAEKAgICAgICA+D83A4ANIABBiA1qQQBBogL8CwAgAEECNgLgDyAAQQE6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NwK0ASACQgA3AqwBIAJCADcCpAEgAkIANwKcAQwBCyAOQYCAgIABTw0CIAIgDkEEdCIBEOYBIgs2ApABIAIgASALaiIJNgKYASABRSIKRQRAIAtBACAB/AsACyACIAk2ApQBIAIgARDmASILNgKcASACIAEgC2oiCTYCpAEgCkUEQCALQQAgAfwLAAsgAiAJNgKgASACIA5BA3QiARDmASILNgKoASACIAEgC2oiCTYCsAEgAUUiCkUEQCALQQAgAfwLAAsgAiAJNgKsASACIAEQ5gEiCzYCtAEgAiABIAtqIgk2ArwBIApFBEAgC0EAIAH8CwALIAJBADYCyAEgAkIANwPAASACIAk2ArgBIA5BgICAIE8NAyACIA5BBnQiCxDmASIBNgLAASACIAEgC2oiCjYCyAEgC0FAaiIQQQZ2QQFqQQNxIgkEQEEAIQsDQCABQgA3AwggAUKAgICAgICA+D83AwAgAUIANwMQIAFCADcDGCABQgA3AyAgAUIANwMoIAFCADcDOCABQoCAgICAgID4PzcDMCABQUBrIQEgC0EBaiILIAlHDQALCyAQQcABTwRAA0AgAUIANwMIIAFCgICAgICAgPg/NwMAIAFCADcDECABQgA3AxggAUIANwMgIAFCADcDKCABQgA3A0ggAUKAgICAgICA+D83A0AgAUIANwM4IAFCgICAgICAgPg/NwMwIAFCADcDUCABQgA3A1ggAUIANwNgIAFCADcDaCABQoCAgICAgID4PzcDgAEgAUIANwN4IAFCgICAgICAgPg/NwNwIAFCADcDiAEgAUIANwOQASABQgA3A5gBIAFCADcDoAEgAUIANwOoASABQoCAgICAgID4PzcDwAEgAUIANwO4ASABQoCAgICAgID4PzcDsAEgAUIANwPIASABQgA3A9ABIAFCADcD2AEgAUIANwPgASABQgA3A+gBIAFCADcD+AEgAUKAgICAgICA+D83A/ABIAFBgAJqIgEgCkcNAAsLIAIgCjYCxAELIAJBADYC1AEgAkIANwLMAQJAIAIoAgwiAUUEQCACQgA3A+gBIAJCADcD4AEgAkIANwPYAQwBCyABQYCAgIACTw0BIAIgAUEDdCILEOYBIgk2AswBIAIgCSALaiIKNgLUASALBEAgCUEAIAv8CwALIAIgCjYC0AEgAiABQR9qQQV2IglBA3QiARDmASILNgLYASACIAEgC2oiCjYC4AEgAUUiEEUEQCALQQAgAfwLAAsgAkEANgLsASACQgA3AuQBIAIgCjYC3AEgCUUNACACIAEQ5gEiCzYC5AEgAiABIAtqIgk2AuwBIBBFBEAgC0EAIAH8CwALIAIgCTYC6AELIAJB8AFqQQBB4QH8CwAgAkGQA2ohCSACQdQCaiEKQdgDIQsDQCACIAtqIgFCADcDwAEgAUECNgJ4IAFCgICAgICAgITAADcDcCABQoCAgICAgICAQDcDaCABQQE6AGQgAUEANgJgIAFCgICAgICAgJzAADcDWCABQoCAgICAgID4PzcDUCABQgA3A0ggAUKAgICAgIDQx8AANwNAIAFBAjYCOCABQQE6ADQgAUEANgIwIAFCgICAgICAgJzAADcDKCABQoCAgICAgID4PzcDICABQgA3AxggAUKAgICAgIDQx8AANwMQIAFBAjYCCCABQQA6AAAgAUIANwPIASABQgA3A9ABIAFCADcD2AEgAUIANwK0ASABQgA3AqwBIAFCADcCpAEgAUIANwKcASABQgA3ApQBIAFCADcCjAEgAUIANwKEASABQgA3AnwgAUEANgLsASABQoCAgICAgNDHQDcDoAIgAUKAgICAgICA+L9/NwOYAiABQoCAgICAgID4PzcDkAIgAUKAgICAgICA+D83A4gCIAFCADcDgAIgAUKAgICAgICA+L9/NwP4ASABQoCAgICAgICEwAA3A/ABIAFBADoA6AEgAUKAgICAgIDQx0A3A+ABIAtBqAJqIgtBmDtHDQALIAJCADcDgFxBACEBIAJBmDtqQQBB5CD8CwAgAkH8ywBqIRAgAkH8O2ohByAMBEADQCABuEQYLURU+yEZQKIgDLejEM0BIRMgAigCPCABQQN0akQAAAAAAADgPyATRAAAAAAAAOA/oqGfOQMAIAFBAWoiASACKAIIIgxIDQALIAIoAhAhDgsgAiAONgLwASAFQgA3AwggAkH4AWogDkEJbCAFQQhqEB4gAkEANgL0ASACKAIQIQEgBUIANwMIIAogASAFQQhqEB4gAigCECEBIAVCADcDCCAJIAEgBUEIahAeIAIgAigCECIBNgKEAiAFQgA3AwggAkGMAmogAUEJbCAFQQhqEB4gAkEANgKIAiACKAIQIQEgBUIANwMIIAJB4AJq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QgA3AxggBEKAgICAgIDQx8AANwMQIARBAjYCCCAEQQA2AgAgCEGAAWoiCEGQ+gNHDQALIANCADcDoPoDIANCgICAgICAgPg/NwOY+gMgA0EANgKQ+gMgA0IANwOo+gMgA0IANwOw+gMgA0IANwPI+gMgA0J/NwPA+gNBASEEIANBAToAuvoDIANBATsBuPoDIAMoAiQhCCAGQgA3AwAgDyAIIAYQHiADKAIkIQggBkIANwMAIAkgCCAGEB4gAygCFCEIIAZCADcDACABIAggBhAeIAMoAhQhCCAGQgA3AwAgByAIIAYQHiADKAIYIQggBkIANwMIIAZCADcDACASIAggBhCOASADKAIYIQggBkIANwMIIAZCADcDACARIAggBhCOASADKAIYIQggBkIANwMAIBAgCCAGEB4gAygCGCEIIAZCADcDACAOIAggBhAeIAMoAhghCCAGQgA3AwAgCyAIIAYQHiADKAIYIQggBkIANwMAIAwgCCAGEB4gAygCGCEIIAZCADcDACAFIAggBhAeIAMoAhghCCAGQgA3AwAgCiAIIAYQHiADKAIYQQFKBEADQCAEuBDMASETIAMoAoAGIARBA3RqIBM5AwAgBEEBaiIEIAMoAhhIDQALCyADQZAHaiERIANB9AVqIRIgBkIANwMAIANBmAZqQYAEIAYQHiAGQgA3AwAgA0G8BmpBgAQgBhAeIAZBADYCACADQeAGakGABCAGEJUBIAZCADcDACADQcgGakGABCAGEB4gBkIANwMAIANB1AZqQYAEIAYQHiAGQgA3AwAgA0GkBmpBgAQgBhAeIAZCADcDACADQbAGakGABCAGEB4gAwJ/IAMoAoAHIgggAygC+AYiBGtBgARPBEAgAygC/AYiDyAEayEIAkAgBCAPRg0AQYAEIAggCEGABE8bIg9FDQAgBEEAIA/8CwALIAhB/wNNBEAgAygC/AYhBEGABCAIayIIBEAgBEEAIAj8CwALIAQgCGoMAgsgAygC+AZBgARqDAELIAQEQCADIAQ2AvwGIAQQ5wFBACEICyADQf////8HQYAEIAhBAXQiBCAEQYAETRsgCEH/////A08bIggQ5gEiBDYC+AYgAyAEIAhqNgKAByAEQQBBgAT8CwAgBEGABGoLNgL8BiADAn8gAygCjAciCCADKAKEByIEa0GABE8EQCADKAKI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jgEgACgCMCEDIARCADcDACALIANBAm0gBBAeIAAoAjAhAyAEQgA3AwAgCiADQQJtIAQQHiAAKAIwIQMgBEIANwMAIAkgAyAEEB4CQCABQX5xIgtBAkcNACAAKAIwIQMgBEIANwMIIARCgICAgICAgPg/NwMAIARCADcDECAEQgA3AxggBEIANwMgIARCADcDKCAEQgA3AzggBEKAgICAgICA+D83AzAgDSADQQJtQQFqIAQQjwEgACAAKAIcIgMgACgCnAciBWsgACgCKCIBbSIINgLMByAAIAMgBWogAW0gCGtBAWoiAzYC0AcgACgCNCEFIARCADcDACAAQdQHaiADIAVsIgMgBBAeIARCADcDACAAQeAHaiADIAQQHiAAKAI0IQMgACgC0AchBSAEQgA3AwAgAEHsB2ogAyAFbCIDIAQQHiAEQgA3AwAgAEH4B2ogAyAEEB4gACgCNCEDIAAoAtAHIQUgBEIANwMAIABBhAhqIAMgBWwiAyAEEB4gBEIANwMAIABBkAhqIAMgBBAeIAAoAjQhAyAAKALQByEFIARCADcDACAAQZwIaiADIAVsIgMgBBAeIARCADcDACAAQagIaiADIAQQHiAAKAI0IQMgACgC0AchBSAEQgA3AwAgAEG0CGogAyAFbCIDIAQQHiAEQgA3AwAgAEHACGogAyAEEB4gACgCNCEDIAAoAtAHIQUgBEIANwMAIABBzAhqIAMgBWwiAyAEEB4gBEIANwMAIABB2AhqIAMgBBAeIAAoAjQhAyAAKALQByEFIARCADcDACAAQeQIaiADIAVsIgMgBBAeIARCADcDACAAQfAIaiADIAQQHiAAKAI0IQMgACgC0AchBSAEQgA3AwAgAEH8CGogAyAFbCIDIAQQHiAEQgA3AwAgAEGICWogAyAEEB4gACgCoAchAyAEQgA3AwAgAEGoCWogA0ECbSAEEB4gACgCoAchAyAEQgA3AwAgAEG0CWogA0ECbSAEEB4gACgCoAchAyAEQgA3AwAgAEHACWogAyAEEB4gACgCKCEDIAAoAtAHIQUgBEIANwMAIABBzAlqIAMgBWwgBBAeIABB2AlqIgogACgCnAdBAXRBAXIQZkQAAAAAAADwPyECQQEhA0QAAAAAAADwPyEbA0AgGyACRAAAAAAAAAhAIANBAXS4oyIcIByioiICoCEfIANBAWoiBUEoRwRAIANBAmohAyAfIAJEAAAAAAAACEAgBUEBdLijIhsgG6KiIgKgIRsMAQsLQQAhASAAKAKcByIIQQBIDQAgCEEBdCIDQQAgA0EAShshCSAIQQFquCEeIAooAgAhCgNARAAAAAAAAPA/IQJEAAAAAAAA8D8gASAIa7cgHqMiGyAboqGfRAAAAAAAAAhAoiEbQQEhA0QAAAAAAADwPyEcA0AgHCACIBsgA0EBdLijIh0gHaKiIgKgIRwgA0EBaiIFQShHBEAgA0ECaiEDIBwgAiAbIAVBAXS4oyIdIB2ioiICoCEcDAELCyAKIAFBA3RqIBwgH6M5AwAgASAJRyEDIAFBAWohASADDQALCyAAKAIoIQMgACgCLCEFIARCADcDACAQIAMgBWwgBBAeIA8gACgCMBBmIA4gACgCMBBmIAAoAjAiA0EASgRAA0AgB7hEGC1EVPshGUCiIgIgA7ejEM0BIRsgB0EDdCIDIAAoAtgGaiAbOQMAIAIgACgCMLejENMBIQIgACgC5AYgA2ogAjkDACAHQQFqIgcgACgCMCIDSA0ACwsgAEHwBmoiDCAAKAIgEGYgC0ECRiIDIAAoAhwiAUEwSHIhB0QAAAAAAAAIQEQAAAAAAAAUQCADGyEfIAG3IR1EAAAAAAAA8D8hAkEBIQNEAAAAAAAA8D8hGwNAIBsgAiAfIANBAXS4oyIcIByioiICoCEeIANBAWoiBUEoRwRAIANBAmohAyAeIAIgHyAFQQF0uKMiGyAboqIiAqAhGwwBCwsgACgCICIIQQBKBEAgHUQAAAAAAADwP6BEAAAAAACASEAgBxshICAMKAIAIQlBACEHA0AgCSAHQQN0aiAHIAFrtyAgoyIbmUQAAAAAAADwP2YEfEQAAAAAAAAAAAVEAAAAAAAA8D8hAiAfRAAAAAAAAPA/IBsgG6Khn6IhG0EBIQNEAAAAAAAA8D8hHANAIBwgAiAbIANBAXS4oyIdIB2ioiICoCEcIANBAWoiBUEoRwRAIANBAmohAyAcIAIgGyAFQQF0uKMiHSAdoqIiAqAhHAwBCwsgHCAeows5AwAgB0EBaiIHIAhHDQALCwJAIAAoAowFIAAoAoQFIgNrQTBtQRdLDQAgACgCiAUhBUGACRDmASIIIAUgA2siBWoiCSAFQVBtQTBsaiEBIAUEQCABIAMgBfwKAAALIAAgCEGACWo2AowFIAAgCTYCiAUgACABNgKEBSADRQ0AIAMQ5wELAkAgACgCmAUgACgCkAUiA2tBMG1BF0sNACAAKAKUBSEFQYAJEOYBIgggBSADayIFaiIJIAVBUG1BMGxqIQEgBQRAIAEgAyAF/AoAAAsgACAIQYAJajYCmAUgACAJNgKUBSAAIAE2ApAFIANFDQAgAxDnAQsCQCAAKAKsBSAAKAKkBSIDa0HQCW1BF0sNACAAKAKoBSEFQYDnARDmASIIIAUgA2siBWoiCSAFQbB2bUHQCWxqIQEgBQRAIAEgAyAF/AoAAAsgACAIQYDnAWo2AqwFIAAgCTYCqAUgACABNgKkBSADRQ0AIAMQ5wELIAAoAhAhAyAEQgA3AwAgAEG4AmogAyAEEB4gACgCECEDIARCADcDACAAQcQCaiADIAQQHgJAIAAoAtgCIAAoAtQCIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACwJAIAAoAuQCIAAoAuACIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACwJAIAAoAvACIAAoAuwCIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACwJAIAAoAvwCIAAoAvgCIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACwJAIAAoAogDIAAoAoQDIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACwJAIAAoApQDIAAoApADIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACwJAIAAoAqADIAAoApwDIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACwJAIAAoAqwDIAAoAqgDIgNrIgZBAEwNACAGRQ0AIANBACAG/AsACyAAKAIcIgYgACgCKCIDbSEFIANBAE4EQCAGIAMgBWxrt5ohIEEAIQYDQCAGuEQYLURU+yEJQKIgIKIgA7ejIh4QzQEhAiAGQQN0IgMgACgC1AIgACgCNCAFbEEDdGpqIAI5AwAgHhDTASEeIAAoAuACIAAoAjQgBWxBA3RqIANqIB45AwAgBiAAKAIoIgNIIQEgBkEBaiEGIAENAAsLIABBADYClAQgBEFAayQAIAALsAUCCX8CfCMAQYAJayIEJAADQCACIARqIgFBAToAjAEgAUEANgKIASABQoCAgICAgICcwAA3A4ABIAFCgICAgICAgPg/NwN4IAFCADcDcCABQoCAgICAgNDHwAA3A2ggAUECNgJgIAFBAToAXCABQQA2AlggAUKAgICAgICAnMAANwNQIAFCgICAgICAgPg/NwNIIAFCADcDQCABQoCAgICAgNDHwAA3AzggAUECNgIwIAFBAToALCABQQA2AiggAUKAgICAgICAnMAANwMgIAFCgICAgICAgPg/NwMYIAFCADcDECABQoCAgICAgNDHwAA3AwggAUECNgIAIAJBkAFqIgJBgAlHDQALIAAoApDWBSIBIAAoApTWBSIDRwRAIABBEGohCQNAAkAgCSABKAIAQaAebGoiAi0AAEEBRw0AIAItADRBAUcNACACLQCZHg0AIAJBIGohBiACQQxqIQggAisDGCEKIAIoAgghBwJAIAArA8jWBSILRAAAAAAAAPA/YQ0AIAdBCUsNAEEBIAd0QaYGcUUNACAKIAuiIQoLIAQgBUEwbGoiAiAHNgIAIAIgCCkCADcCBCACIAgoAgg2AgwgAiAKOQMQIAIgBikDADcDGCACIAYpAwg3AyAgAiAGKQANNwAlIAVBAWohBQsgAUEEaiIBIANHDQALCwJAIABBAUECQQAgACgCnIwJIgJBA0YbIAJBAkYbQQJ0aiIDKAKkjAkiAQ0AQegJEOYBQQEgAiACQX5xQQJHGyAAKwMAEIcBIQEgA0GkjAlqIgIoAgAhAyACIAE2AgAgA0UNACADEIIBEOcBIAIoAgAhAQsgACgCrNYFIQIgAUGQBWogBCAEIAVBMGxqIAUQigEgAUEBOgCwBSABIAI2AqAFIABBADoAoYwJIARBgAlqJAAL7wEAIAAoAoAFQQBKBEAgAEEANgKABSAAQdQCaiAAQbQDahCEASAAQewCaiAAQcwDahCEASAAQYQDaiAAQeQDahCEASAAQZwDaiAAQfwDahCEASAAIAAoApwENgKUBAsgAC0AsAVBAUYEQCAAQQA6ALIFIAAQjAELIAAtALEFQQFGBEADQCAAEI0BIAAtALEFDQALCyAALQCyBUEBRgRAIABBADoAsgUgAEHUAmogAEG0A2oQhAEgAEHsAmogAEHMA2oQhAEgAEGEA2ogAEHkA2oQhAEgAEGcA2ogAEH8A2oQhAEgACAAKAKYBDYClAQLC4QDAQJ/IAAoAggiBSAAKAIAIgRrQTBtIANPBEAgACgCBCAEayIFQTBtIANJBEAgBQRAIAQgASAF/AoAAAsgACgCBCEDIAIgASAFaiIERwRAA0AgAyAEKQMoNwMoIAMgBCkDIDcDICADIAQpAxg3AxggAyAEKQMQNwMQIAMgBCkDCDcDCCADIAQpAwA3AwAgA0EwaiEDIARBMGoiBCACRw0ACwsgACADNgIEDwsgAiABayIDBEAgBCABIAP8CgAACyAAIAMgBGo2AgQPCyAEBEAgACAENgIEIAQQ5wEgAEEANgIIIABCADcCAEEAIQULAkAgA0HWqtUqTw0AQdWq1SogBUEwbSIEQQF0IgUgAyADIAVJGyAEQarVqhVPGyIDQdaq1SpPDQAgACADQTBsIgQQ5gEiAzYCBCAAIAM2AgAgACADIARqNgIIIAAgASACRwR/IAIgAWtBMGsiBCAEQTBwa0EwaiIEBEAgAyABIAT8CgAACyADIARqBSADCzYCBA8LEAsAC6sBAQJ/AkAgAC0AoIwJQQFHDQAgACgCnIwJQQJGBEAgACgCqIwJIgENAUHoCRDmAUECIAArAwAQhwEhASAAKAKojAkhAiAAIAE2AqiMCSACRQ0BIAIQggEQ5wEgACgCqIwJDwsgACgCrIwJIgENAEHoCRDmAUEDIAArAwAQhwEhASAAKAKsjAkhAiAAIAE2AqyMCSACRQ0AIAIQggEQ5wEgACgCrIwJIQELIAEL8joCOn8HfCMAQfAJayICJAAgAEEAOgCwBSAAKAKUBSIJIQYCQCAJIAAoApAFIghrQTBtIgMgAEGEBWoiBSgCCCIBIAUoAgAiBGtBMG1NBEAgBSgCBCAEayIBQTBtIANJBEAgAQRAIAQgCCAB/AoAAAsgBSgCBCEDIAYgASAIaiIIayIEBEAgAyAIIAT8CgAACyAFIAMgBGo2AgQMAgsgBiAIayIDBEAgBCAIIAP8CgAACyAFIAMgBGo2AgQMAQsgBARAIAUgBDYCBCAEEOcBIAVBADYCCCAFQgA3AgBBACEBCwJAIANB1qrVKk8NAEHVqtUqIAFBMG0iBEEBdCIBIAMgASADSxsgBEGq1aoVTxsiA0HWqtUqTw0AIAUgA0EwbCIEEOYBIgM2AgQgBSADNgIAIAUgAyAEajYCCCAGIAhrIgQEQCADIAggBPwKAAALIAUgAyAEajYCBAwBCxALAAsgACAAKAKgBTYCnAUgACAAKAKkBTYCqAUCfyAAKAKEBSIIIAAoAogFIjZGBEBEAAAAAAAAgEAhPEEADAELIABBpAVqITcgAkHACWohEyACQagJaiEUIAJBiAlqIRUgAkHwCGohFiACQdAIaiEXIAJBuAhqIRggAkGYCGohGSACQYAIaiEaIAJB4AdqIRsgAkHIB2ohHCACQagHaiEdIAJBkAdqIR4gAkHwBmohHyACQdgGaiEgIAJBuAZqISEgAkGgBmohIiACQYAGaiEjIAJB6AVqISQgAkHIBWohJSACQbAFaiEmIAJBkAVqIScgAkH4BGohKCACQdgEaiEpIAJBwARqISogAkGgBGohKyACQYgEaiEsIAJB6ANqIS0gAkHQA2ohLiACQbADaiEvIAJBmANqITAgAkH4AmohMSACQeACaiEyIAJB2AJqITggAkG4AmohCSACQZACaiEKIAJB6AFqIQsgAkHAAWohDSACQZgBaiEOIAJB8ABqIQ8gAkHIAGohECACQSBqIREgAkEYaiE5A0AgAkKAgICAgICA+D83AxggAkEANgIQIAJCADcDCCARQgA3AxggEUIANwMQIBFCADcDCCARQgA3AwAgAkKAgICAgICA+D83A0AgEEIANwMYIBBCADcDECAQQgA3AwggEEIANwMAIAJCgICAgICAgPg/NwNoIA9CADcDGCAPQgA3AxAgD0IANwMIIA9CADcDACACQoCAgICAgID4PzcDkAEgDkIANwMYIA5CADcDECAOQgA3AwggDkIANwMAIAJCgICAgICAgPg/NwO4ASANQgA3AxggDUIANwMQIA1CADcDCCANQgA3AwAgAkKAgICAgICA+D83A+ABIAtCADcDGCALQgA3AxAgC0IANwMIIAtCADcDACACQoCAgICAgID4PzcDiAIgCkIANwMYIApCADcDECAKQgA3AwggCkIANwMAIAJCgICAgICAgPg/NwOwAiAJQgA3AxggCUIANwMQIAlCADcDCCAJQgA3AwAgAkKAgICAgICA+D83A9gCIDJCADcDCCAyQgA3AwAgAkKAgICAgICA+D83A/ACIDFCADcDCCAxQgA3AwAgAkKAgICAgICA+D83A5ADIAJCgICAgICAgPg/NwOIAyAwQgA3AwggMEIANwMAIAJCgICAgICAgPg/NwOoAyAvQgA3AwggL0IANwMAIAJCgICAgICAgPg/NwPIAyACQoCAgICAgID4PzcDwAMgLkIANwMIIC5CADcDACACQoCAgICAgID4PzcD4AMgLUIANwMIIC1CADcDACACQoCAgICAgID4PzcDgAQgAkKAgICAgICA+D83A/gDICxCADcDCCAsQgA3AwAgAkKAgICAgICA+D83A5gEICtCADcDCCArQgA3AwAgAkKAgICAgICA+D83A7gEIAJCgICAgICAgPg/NwOwBCAqQgA3AwggKkIANwMAIAJCgICAgICAgPg/NwPQBCApQgA3AwggKUIANwMAIAJCgICAgICAgPg/NwPwBCACQoCAgICAgID4PzcD6AQgKEIANwMIIChCADcDACACQoCAgICAgID4PzcDiAUgJ0IANwMIICdCADcDACACQoCAgICAgID4PzcDqAUgAkKAgICAgICA+D83A6AFICZCADcDCCAmQgA3AwAgAkKAgICAgICA+D83A8AFICVCADcDCCAlQgA3AwAgAkKAgICAgICA+D83A+AFIAJCgICAgICAgPg/NwPYBSAkQgA3AwggJEIANwMAIAJCgICAgICAgPg/NwP4BSAjQgA3AwggI0IANwMAIAJCgICAgICAgPg/NwOYBiACQoCAgICAgID4PzcDkAYgIkIANwMIICJCADcDACACQoCAgICAgID4PzcDsAYgIUIANwMIICFCADcDACACQoCAgICAgID4PzcD0AYgAkKAgICAgICA+D83A8gGICBCADcDCCAgQgA3AwAgAkKAgICAgICA+D83A+gGIB9CADcDCCAfQgA3AwAgAkKAgICAgICA+D83A4gHIAJCgICAgICAgPg/NwOAByAeQgA3AwggHkIANwMAIAJCgICAgICAgPg/NwOgByAdQgA3AwggHUIANwMAIAJCgICAgICAgPg/NwPAByACQoCAgICAgID4PzcDuAcgHEIANwMIIBxCADcDACACQoCAgICAgID4PzcD2AcgG0IANwMIIBtCADcDACACQoCAgICAgID4PzcD+AcgAkKAgICAgICA+D83A/AHIBpCADcDCCAaQgA3AwAgAkKAgICAgICA+D83A5AIIBlCADcDCCAZQgA3AwAgAkKAgICAgICA+D83A7AIIAJCgICAgICAgPg/NwOoCCAYQgA3AwggGEIANwMAIAJCgICAgICAgPg/NwPICCAXQgA3AwggF0IANwMAIAJCgICAgICAgPg/NwPoCCAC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gICAgPg/NwMAIAFCADcDECABQgA3AyAgAUKAgICAgICA+D83AxggAUIANwMoIAEgPjkDMAwGCyAFKwMAIT1BASEDRAAAAAAAACRAIDxEAAAAAAAARECjENcBIjufIkBELUMc6+I2Gj8gPSA9RM07f2aeoOY/IAZBCEYbIAdBAUcbIj0gPUQtQxzr4jYaP2MbIj2jIT8gBkEBRgRAIAEgPjkDMCABIDs5AyggASA/OQMgIAFCgICAgICAgPg/NwMYIAEgOzkDECABIDsgO6I5AwAgASA7IECiID2jOQMIDAgLIDsgQKIgPaMhPSA7IDuiIUAgBkEIRwR8IDsFIEBEAAAAAAAAJEAgPEQAAAAAAABEwKMQ1wEiPKIhQCA9IDyiIT0gOyA8ogshPCABID45AzAgAUKAgICAgICA+D83AyggASA/OQMgIAEgOzkDGCABIEA5AxAgASA9OQMIIAEgPDkDAAwFCyAFKwMIIjtEAAAAAAAAAABhBEAgAUIANwMIIAFCgICAgICAgPg/NwMAIAFCADcDECABQgA3AyAgAUKAgICAgICA+D83AxggAUIANwMoIAFCADcDQCABQoCAgICAgID4PzcDOCABQoCAgICAgID4PzcDMCABQgA3A0ggAUIANwNYIAFCgICAgICAgPg/NwNQIAFCADcDYCABQoCAgICAgID4PzcDcCABQoCAgICAgID4PzcDaCABQgA3A4ABIAFCADcDeCABQoCAgICAgID4PzcDiAEgAUIANwOYASABQgA3A5ABIAFCgICAgICAgPg/NwOgASABQoCAgICAgID4PzcDqAEgAUIANwOwASABQgA3A7gBIAFCADcDyAEgAUKAgICAgICA+D83A8ABIAFCADcD0AEgAUKAgICAgICA+D83A9gBIAFCgICAgICAgPg/NwPgASABQgA3A+gBIAFCADcD8AEgAUKAgICAgICA+D83A/gBIAFCADcDgAIgAUIANwOIAiABQoCAgICAgID4PzcDkAIgAUKAgICAgICA+D83A5gCIAFCADcDqAIgAUIANwOgAiABQoCAgICAgID4PzcDsAIgAUIANwPAAiABQgA3A7gCIAFCgICAgICAgPg/NwPQAiABQoCAgICAgID4PzcDyAIgAUIANwPgAiABQgA3A9gCIAFCgICAgICAgPg/NwPoAiABQgA3A/gCIAFCADcD8AIgAUKAgICAgICA+D83A4gDIAFCgICAgICAgPg/NwOAAyABQgA3A5gDIAFCADcDkAMgAUKAgICAgICA+D83A6ADIAFCADcDsAMgAUIANwOoAyABQoCAgICAgID4PzcDwAMgAUKAgICAgICA+D83A7gDIAFCADcD0AMgAUIANwPIAyABQoCAgICAgID4PzcD2AMgAUIANwPoAyABQgA3A+ADIAFCgICAgICAgPg/NwP4AyABQoCAgICAgID4PzcD8AMgAUIANwOIBCABQgA3A4AEIAFCgICAgICAgPg/NwOQBCABQgA3A6AEIAFCADcDmAQgAUKAgICAgICA+D83A7AEIAFCgICAgICAgPg/NwOoBCABQgA3A8AEIAFCADcDuAQgAUKAgICAgICA+D83A8gEIAFCADcD2AQgAUIANwPQBCABQoCAgICAgID4PzcD6AQgAUKAgICAgICA+D83A+AEIAFCADcD+AQgAUIANwPwBCABQoCAgICAgID4PzcDgAUgAUIANwOQBSABQgA3A4gFIAFCgICAgICAgPg/NwOgBSABQoCAgICAgID4PzcDmAUgAUIANwOwBSABQgA3A6gFIAFCgICAgICAgPg/NwO4BSABQgA3A8gFIAFCADcDwAUgAUKAgICAgICA+D83A9gFIAFCgICAgICAgPg/NwPQBSABQgA3A+gFIAFCADcD4AUgAUKAgICAgICA+D83A/AFIAFCADcDgAYgAUIANwP4BSABQoCAgICAgID4PzcDkAYgAUKAgICAgICA+D83A4gGIAFCADcDoAYgAUIANwOYBiABQoCAgICAgID4PzcDqAYgAUIANwO4BiABQgA3A7AGIAFCgICAgICAgPg/NwPIBiABQoCAgICAgID4PzcDwAYgAUIANwPYBiABQgA3A9AGIAFCgICAgICAgPg/NwPgBiABQgA3A/AGIAFCADcD6AYgAUKAgICAgICA+D83A/gGQRAhAwwHCyA7RAAAAAAAQI9AENABo0QAAAAAAAAAQBDRAUQAAAAAAAA0QKKjIjtEAAAAAAAA4L+iIT8gO0QAAAAAAADgP6IhQUEAIQdEAAAAAABAv0BEAAAAAAAAsD8Q1wEhO0EAIQYDQCA7IAa4RAAAAAAAAOA/oBDXASE8IDsgQRDXASE9IDsgPxDXASFAIAEgBkE4bGoiA0KAgICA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CCADIAIpAwA3AwAgAyACKQMINwMYIAMgAikDADcDECADIAIpAwg3AyggAyACKQMANwMgIAMgAikDADcDMCADIAIpAwg3AzggA0FAayEDIARBBGsiBA0ACwsgASAGSwRAIAAoAgQiAyABIAZrQQR0aiEEA0AgAyACKQMINwMIIAMgAikDADcDACADQRBqIgMgBEcNAAsgACAENgIEDwsgACAAKAIAIAFBBHRqNgIEDwsgAwRAIAAgAzYCBCADEOcBIABBADYCCCAAQgA3AgBBACEECwJAIAFBgICAgAFPDQBB/////wAgBEEDdSIDIAEgASADSRsgBEHw////B08bIgNBgICAgAFPDQAgACADQQR0IgMQ5gEiBTYCBCAAIAU2AgAgACADIAVqNgIIIAUhAyABQQR0IgFBEGsiBkEEdkEBakEDcSIIBEBBACEEA0AgAyACKQMINwMIIAMgAikDADcDACADQRBqIQMgBEEBaiIEIAhHDQALCyABIAVqIQQgBkEwTwRAA0AgAyACKQMINwMIIAMgAikDADcDACADIAIpAwg3AxggAyACKQMANwMQIAMgAikDCDcDKCADIAIpAwA3AyAgAyACKQMANwMwIAMgAikDCDcDOCADQUBrIgMgBEcNAAsLIAAgBDYCBA8LEAsAC7gKAQZ/IAAoAggiBCAAKAIAIgNrQQZ1IAFPBEACQCAAKAIEIANrQQZ1IgYgASABIAZLGyIHRQ0AAkAgB0EDcSIFRQRAIAchBAwBCyAHIQQDQCADIAIpAzg3AzggAyACKQMwNwMwIAMgAikDKDcDKCADIAIpAyA3AyAgAyACKQMYNwMYIAMgAikDEDcDECADIAIpAwg3AwggAyACKQMANwMAIARBAWshBCADQUBrIQMgCEEBaiIIIAVHDQALCyAHQQRJDQADQCADIAIpAzg3AzggAyACKQMwNwMwIAMgAikDKDcDKCADIAIpAyA3AyAgAyACKQMYNwMYIAMgAikDEDcDECADIAIpAwg3AwggAyACKQMANwMAIAMgAikDADcDQCADIAIpAwg3A0ggAyACKQMQNwNQIAMgAikDGDcDWCADIAIpAyA3A2AgAyACKQMoNwNoIAMgAikDMDcDcCADIAIpAzg3A3ggAyACKQMANwOAASADIAIpAwg3A4gBIAMgAikDEDcDkAEgAyACKQMYNwOYASADIAIpAyA3A6ABIAMgAikDKDcDqAEgAyACKQMwNwOwASADIAIpAzg3A7gBIAMgAikDODcD+AEgAyACKQMwNwPwASADIAIpAyg3A+gBIAMgAikDIDcD4AEgAyACKQMYNwPYASADIAIpAxA3A9ABIAMgAikDCDcDyAEgAyACKQMANwPAASADQYACaiEDIARBBGsiBA0ACwsgASAGSwRAIAAoAgQiAyABIAZrQQZ0aiEEA0AgAyACKQM4NwM4IAMgAikDMDcDMCADIAIpAyg3AyggAyACKQMgNwMgIAMgAikDGDcDGCADIAIpAxA3AxAgAyACKQMINwMIIAMgAikDADcDACADQUBrIgMgBEcNAAsgACAENgIEDwsgACAAKAIAIAFBBnRqNgIEDwsgAwRAIAAgAzYCBCADEOcBIABBADYCCCAAQgA3AgBBACEECwJAIAFBgICAIE8NAEH///8fIARBBXUiAyABIAEgA0kbIARBwP///wdPGyIDQYCAgCBPDQAgACADQQZ0IgMQ5gEiBTYCBCAAIAU2AgAgACADIAVqNgIIIAUhAyABQQZ0IgFBQGoiBkEGdkEBakEDcSIIBEBBACEEA0AgAyACKQM4NwM4IAMgAikDMDcDMCADIAIpAyg3AyggAyACKQMgNwMgIAMgAikDGDcDGCADIAIpAxA3AxAgAyACKQMINwMIIAMgAikDADcDACADQUBrIQMgBEEBaiIEIAhHDQALCyABIAVqIQQgBkHAAU8EQANAIAMgAikDODcDOCADIAIpAzA3AzAgAyACKQMoNwMoIAMgAikDIDcDICADIAIpAxg3AxggAyACKQMQNwMQIAMgAikDCDcDCCADIAIpAwA3AwAgAyACKQMANwNAIAMgAikDCDcDSCADIAIpAxA3A1AgAyACKQMYNwNYIAMgAikDIDcDYCADIAIpAyg3A2ggAyACKQMwNwNwIAMgAikDODcDeCADIAIpAwA3A4ABIAMgAikDCDcDiAEgAyACKQMQNwOQASADIAIpAxg3A5gBIAMgAikDIDcDoAEgAyACKQMoNwOoASADIAIpAzA3A7ABIAMgAikDODcDuAEgAyACKQM4NwP4ASADIAIpAzA3A/ABIAMgAikDKDcD6AEgAyACKQMgNwPgASADIAIpAxg3A9gBIAMgAikDEDcD0AEgAyACKQMINwPIASAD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DAELIAAoArgHIAAoArQHIgNrQQZ1IglBAEwNAAJAIAlBA3EiBEUEQCAJIQIMAQtBACEHIAkhAgNAIANCADcDCCADQoCAgICAgID4PzcDACADQgA3AxAgA0IANwMYIANCADcDICADQgA3AyggA0IANwM4IANCgICAgICAgPg/NwMwIAJBAWshAiADQUBrIQMgB0EBaiIHIARHDQALCyAJQQRJDQADQCADQgA3AwggA0KAgICAgICA+D83AwAgA0IANwMQIANCADcDGCADQgA3AyAgA0IANwMoIANCADcDSCADQoCAgICAgID4PzcDQCADQgA3AzggA0KAgICAgICA+D83AzAgA0IANwNQIANCADcDWCADQgA3A2AgA0IANwNoIANCgICAgICAgPg/NwOAASADQgA3A3ggA0KAgICAgICA+D83A3AgA0IANwOIASADQgA3A5ABIANCADcDmAEgA0IANwOgASADQgA3A6gBIANCgICAgICAgPg/NwPAASADQgA3A7gBIANCgICAgICAgPg/NwOwASADQgA3A8gBIANCADcD0AEgA0IANwPYASADQgA3A+ABIANCADcD6AEgA0IANwP4ASADQoCAgICAgID4PzcD8AEgA0GAAmohAyACQQRKIQcgAkEEayECIAcNAAsLIABBADoAufoDIB9EAAAAAAAABMCjEM8BISAgACgCkPoDIgNBAEoEQEQAAAAAAADwPyAgoSEzIABBkMIDaiEVIAArAwgiICAAKAIct6MiKyAgIAAoAhS3oyIvoyE0IABB7ABqIRYgAEHgAGohFyAAQagHaiERIABBnAdqIRIgAEGYA2ohGCAAQfgAaiEZIABBn/oDaiEaIABB0AdqIRsgAEGQ4gNqIRwgH5ohMEF/IQcDQCAcIBNBB3RqIg4oAgAiAkEXTQRAIBsgAkG4EmxqIgNBAToAACAOKwNAISFBACEMQQAhBEEAIQkjAEHwwgBrIgYkACAOQQhqIgsrAwghIAJAAn9BASALKAIAIgIgAygC4BFHDQAaQQEgICADKwPoEWINABogCysDGCADKwPwEWEEQCAhIAMrA/gRYQ0CCyALKwMYIAMrA/ARYgshHSADICA5A+gRIAMgAjYC4BEgCysDGCEfIAMgITkD+BEgAyAfOQPwESAAKwMIISQgACgCFCECRAAAAAAAcNdARAAAAAAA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uEQAAAAAAMBfQKMQ1wFEAAAAAAAARUCitjgCACACQQFqIgJBgAFHDQALIAFBgAE2AuQKIAEgAUGABGo2AuwKIAEgATYC6AoDQCABIANBAnRqIgJCgICA/IOAgMA/NwMYIAJCgICA/IOAgMA/NwMQIAJCgICA/IOAgMA/NwMIIAJCgICA/IOAgMA/NwMAIANBCGoiA0GAAUcNAAsgAUIANwOoCCABQoCAgICAgID4PzcDoAggAUIANwOwCCABQgA3A7gIIAFCADcDwAggAUIANwPQCCABQoCAgICAgID4PzcDyAggAUIANwPYCCABQgA3A+AIIAFCADcD6AggAUIANwP4CCABQoCAgICAgID4PzcD8AggAUIANwOACSABQgA3A4gJIAFCADcDkAkgAUIANwOgCSABQoCAgICAgID4PzcDmAkgAUIANwOoCSABQgA3A7AJIAFCADcDuAkgAUIANwPICSABQoCAgICAgID4PzcDwAkgAUIANwPQCSABQgA3A9gJIAFCADcD4AkgAUKAgICAgICA+D83A+gJIAFCADcD8AkgAUIANwP4CSABQgA3A4AKIAFCADcDiAogAUKAgICAgICA+D83A5AKIAFCADcDmAogAUIANwOgCiABQgA3A6gKIAFCADcDsAogAUKAgICAgICA+D83A7gKIAFCADcDwAogAUIANwPICiABQgA3A9AKIAFCADcD2AogASABQewKajYCnAggASABQegKajYCmAggASABQeQKajYClAggASABQaAIajYCkAggASAANgKMCCAAKAKQ1gUiAiAAKAKU1gUiBEcEQCAAQRBqIQADQCAAIAIoAgBBoB5saiIDLQA0QQFGBEAgAUGMCGogAxBSCyACQQRqIgIgBEcNAAsLQQAhAwNAIAUgASADQQJ0aiICKgIAuyIFRI3ttaD3xrA+IAVEje21oPfGsD5kG6AgAioCBLsiBUSN7bWg98awPiAFRI3ttaD3xrA+ZBugIAIqAgi7IgVEje21oPfGsD4gBUSN7bWg98awPmQboCACKgIMuyIFRI3ttaD3xrA+IAVEje21oPfGsD5kG6AhBSADQQRqIgNBgAFHDQALIAVEAAAAAAAAgD+iENEBIQUgAUHwCmokACAFRAAAAAAAADTAoiIFRAAAAAAAAELAIAVEAAAAAAAAQsBkGyIFRAAAAAAAAEJAIAVEAAAAAAAAQkBjGwunAQEBfyMAQRBrIgIkACAAKAIAIAAoAgRGBEAgAkIANwMIIABBgBAgAkEIahAeIAJCADcDCCAAQQxqQYAIIAJBCGoQHiACQYCA6KN8NgIIIABBGGpBgAggAkEIahAHCwJAIAFFDQAgACgCLCAAKAIwRw0AIAJCADcDCCAAQSxqQYDAACACQQhqEB4gAkIANwMIIABBOGpBgCAgAkEIahAeCyACQRBqJAALlw4CEXwCfwJAAkACQAJAAkACQCAAKAIQDgUEAAECAwULIAMrAxghEyADKwMQIRQgAysDCCEJIAMrAwAhCCAGQQBKBEAgBrghFUEAIQADQCAJIRYgAisDCCEXIAErAwghDCACKwMYIRggASsDGCEPIAIrAxAhDiABKwMQIQkgAisDICERIAErAyAhECAEIABBA3RqIhkgCCABKwMAIgogAEEBaiIHuCAVoyILIAIrAwAgCqGioCAZKwMAIgqioCIIOQMAIAogCSALIA4gCaGioKIgECALIBEgEKGioCAIoqEhCSAWIAogDCALIBcgDKGioKIgDyALIBggD6GioCAIoqGgIQggByIAIAZHDQALCyADIBM5AxggAyAUOQMQIAMgCTkDCCADIAg5AwAPCyADKwMYIQkgAysDECEIIAMrAwghEyADKwMAIRQgBkEASgRAIAa4IRVBACEAA0AgCSEWIAIrAwghFyABKwMIIQwgAisDGCEYIAErAxghDyACKwMQIQ4gASsDECEJIAIrAyAhESABKwMgIRAgBSAAQQN0aiIZIAggASsDACIKIABBAWoiB7ggFaMiCyACKwMAIAqhoqAgGSsDACIKoqAiCDkDACAKIAkgCyAOIAmhoqCiIBAgCyARIBChoqAgCKKhIQkgFiAKIAwgCyAXIAyhoqCiIA8gCyAYIA+hoqAgCKKhoCEIIAciACAGRw0ACwsgAyAJOQMYIAMgCDkDECADIBM5AwggAyAUOQMADwsgAysDGCEOIAMrAxAhESADKwMIIQkgAysDACENIAZBAEoEQCAGuCEPA0AgCSEWIAIrAxghECABKwMYIQogAisDCCETIAErAwghCyACKwMgIRQgASsDICEJIAIrAxAhFSABKwMQIQwgBCAZQQN0IgdqIgAgACsDACISIAUgB2oiBysDACIXoUQAAAAAAADgP6IiGCAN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CDkDCCAGICE5AwAgBCAHOQMIIAQgDzkDAA8LQQAhACACKAIQIgQrAwghByAEKwMAIRggAigCDCIGKwMIIQggBisDACEbIAIoAggifCsDCCEJIHwrAwAhHiACKAIEIn0rAwghCiB9KwMAISAgAigCACJ+KwMIIQwgfisDACENIAVBAEoEQCABKAIQIgIrAyAhEyACKwMYIQ4gAisDECESIAIrAwghFCACKwMAIRwgASgCDCICKwMgIR0gAisDGCEVIAIrAxAhGSACKwMIIRogAisDACEfIAEoAggiAisDICEiIAIrAxghIyACKwMQISQgAisDCCElIAIrAwAhJiABKAIEIgIrAyAhJyACKwMYISggAisDECEpIAIrAwghKiACKwMAISsgASgCACICKwMgISwgAisDGCEtIAIrAxAhLiACKwMIIS8gAisDACEwA0AgDCEQIAohESAJIRcgCCEPIAchFiADIABBA3RqIgIgAisDACIJIDCiIA2gIgcgK6IgIKAiCCAmoiAeoCIhIB+iIBugIgsgHKIgGKAiGDkDACAJIC6iIAcgLKKhIQwgECAJIC+iIAcgLaKhoCENIAcgKaIgCCAnoqEhCiARIAcgKqIgCCAooqGgISAgCCAkoiAhICKioSEJIBcgCCAloiAhICOioaAhHiAhIBmiIAsgHaKhIQggDyAhIBqiIAsgFaKhoCEbIAsgEqIgGCAToqEhByAWIAsgFKIgGCAOoqGgIRggAEEBaiIAIAVHDQALCyB+IAw5AwggfiANOQMAIH0gCjkDCCB9ICA5AwAgfCAJOQMIIHwgHjkDACAGIAg5AwggBiAbOQMAIAQgBzkDCCAEIBg5AwAPC0EAIQAgAigCFCIEKwMIIQcgBCsDACELIAIoAhAiBisDCCEIIAYrAwAhDSACKAIMInwrAwghCSB8KwMAIRMgAigCCCJ9KwMIIQogfSsDACEOIAIoAgQifisDCCEMIH4rAwAhEiACKAIAIn8rAwghECB/KwMAIRQgBUEASgRAIAEoAhQiAisDICEcIAIrAxghHSACKwMQIRUgAisDCCEZIAIrAwAhGiABKAIQIgIrAyAhHyACKwMYISIgAisDECEjIAIrAwghJCACKwMAISUgASgCDCICKwMgISYgAisDGCEnIAIrAxAhKCACKwMIISkgAisDACEqIAEoAggiAisDICErIAIrAxghLCACKwMQIS0gAisDCCEuIAIrAwAhLyABKAIEIgIrAyAhMCACKwMYITEgAisDECEyIAIrAwghMyACKwMAITQgASgCACICKwMgITUgAisDGCE2IAIrAxAhNyACKwMIITggAisDACE5A0AgECERIAwhFyAKIQ8gCSEWIAghGCAHISEgAyAAQQN0aiICIAIrAwAiCSA5oiAUoCIHIDSiIBKgIgggL6IgDqAiGyAqoiAToCIeICWiIA2gIiAgGqIgC6AiCzkDACAJIDeiIAcgNaKhIRAgESAJIDiiIAcgNqKhoCEUIAcgMqIgCCAwoqEhDCAXIAcgM6IgCCAxoqGgIRIgCCAtoiAbICuioSEKIA8gCCAuoiAbICyioaAhDiAbICiiIB4gJqKhIQkgFiAbICmiIB4gJ6KhoCETIB4gI6IgICAfoqEhCCAYIB4gJKIgICAioqGgIQ0gICAVoiALIByioSEHICEgICAZoiALIB2ioaAhCyAAQQFqIgAgBUcNAAsLIH8gEDkDCCB/IBQ5AwAgfiAMOQMIIH4gEjkDACB9IAo5AwggfSAOOQMAIHwgCTkDCCB8IBM5AwAgBiAIOQMIIAYgDTkDACAEIAc5AwggBCALOQMADwtBACEEIAIoAhgiBisDCCEHIAYrAwAhHiACKAIUInwrAwghCCB8KwMAIQ4gAigCECJ9KwMIIQkgfSsDACESIAIoAgwifisDCCEKIH4rAwAhFCACKAIIIn8rAwghDCB/KwMAIRwgAigCBCKAASsDCCEQIIABKwMAIR0gAigCACIAKwMIIREgACsDACEVIAVBAEoEQCABKAIYIgArAyAhGSAAKwMYIRogACsDECEfIAArAwghIiAAKwMAISMgASgCFCIAKwMgISQgACsDGCElIAArAxAhJiAAKwMIIScgACsDACEoIAEoAhAiACsDICEpIAArAxghKiAAKwMQISsgACsDCCEsIAArAwAhLSABKAIMIgArAyAhLiAAKwMYIS8gACsDECEwIAArAwghMSAAKwMAITIgASgCCCIAKwMgITMgACsDGCE0IAArAxAhNSAAKwMIITYgACsDACE3IAEoAgQiACsDICE4IAArAxghOSAAKwMQITogACsDCCE7IAArAwAhPCABKAIAIgErAyAhPSABKwMYIT4gASsDECE/IAErAwghQCABKwMAIUEDQCARIRcgECEPIAwhFiAKIRggCSEhIAghCyAHIRsgAyAEQQN0aiIBIAErAwAiCiBBoiAVoCIHIDyiIB2gIgggN6IgHKAiCSAyoiAUoCIgIC2iIBKgIg0gKKIgDqAiEyAjoiAeoCIeOQMAIAogP6IgByA9oqEhESAXIAogQKIgByA+oqGgIRUgByA6oiAIIDiioSEQIA8gByA7oiAIIDmioaAhHSAIIDWiIAkgM6KhIQwgFiAIIDaiIAkgNKKhoCEcIAkgMKIgICAuoqEhCiAYIAkgMaIgICAvoqGgIRQgICAroiANICmioSEJICEgICAsoiANICqioaAhEiANICaiIBMgJKKhIQggCyANICeiIBMgJaKhoCEOIBMgH6IgHiAZoqEhByAbIBMgIqIgHiAaoqGgIR4gBEEBaiIEIAVHDQALCyACKAIAIgQgETkDCCAEIBU5AwAggAEgEDkDCCCAASAdOQMAIH8gDDkDCCB/IBw5AwAgfiAKOQMIIH4gFDkDACB9IAk5AwggfSASOQMAIHwgCDkDCCB8IA45AwAgBiAHOQMIIAYgHjkDAA8LQQAhBCACKAIcIgYrAwghByAGKwMAIQ0gAigCGCJ8KwMIIQggfCsDACEcIAIoAhQifSsDCCEJIH0rAwAhHSACKAIQIn4rAwghCiB+KwMAIRUgAigCDCJ/KwMIIQwgfysDACEZIAIoAggigAErAwghECCAASsDACEaIAIoAgQiACsDCCERIAArAwAhHyACKAIAIgArAwghFyAAKwMAISIgBUEASgRAIAEoAhwiACsDICEjIAArAxghJCAAKwMQISUgACsDCCEmIAArAwAhJyABKAIYIgArAyAhKCAAKwMYISkgACsDECEqIAArAwghKyAAKwMAISwgASgCFCIAKwMgIS0gACsDGCEuIAArAxAhLyAAKwMIITAgACsDACExIAEoAhAiACsDICEyIAArAxghMyAAKwMQITQgACsDCCE1IAArAwAhNiABKAIMIgArAyAhNyAAKwMYITggACsDECE5IAArAwghOiAAKwMAITsgASgCCCIAKwMgITwgACsDGCE9IAArAxAhPiAAKwMIIT8gACsDACFAIAEoAgQiACsDICFBIAArAxghQiAAKwMQIUMgACsDCCFEIAArAwAhRSABKAIAIgErAyAhRiABKwMYIUcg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A4jJCCEPIAAgDjkDiMkIIAArA5DJCCEOIAAgEjkDkMkIIAUgAEGw7whqIAIgAyAEQX8QwQEgACAOOQOQyQggACAPOQOIyQggACAQOQOAyQggACAROQP4yAggACANOQPwyAggACATOQPoyAgLIABBADoAmMkIIAAgBCADIAQgAyAESBtrNgLAhAkgAyAESA0BIAAgACgCvIQJNgK4hAkPCyAAKALwpQchByAAKALkpQchCCADQQN0IgVFIgZFBEAgCCABIAX8CgAACwJAIAJFDQAgBg0AIAcgAiAF/AoAAAsgACAEOgCYyQggACADQQJ0NgKoyQggACAAKwPoyAgiDTkDoMkIIAArA5DJCCESIAArA4jJCCEOIAArA4DJCCEPIAArA/jICCEQIAArA/DICCERIABBiMgIaiIFIABBqNoIaiABIAMgACgCwIQJIgQgAkEARxDBASACBEAgACsD6MgIIRMgACANOQPoyAggACsD8MgIIQ0gACAROQPwyAggACsD+MgIIREgACAQOQP4yAggACsDgMkIIRAgACAPOQOAyQggACsDiMkIIQ8gACAOOQOIyQggACsDkMkIIQ4gACASOQOQyQggBSAAQbDvCGogAiADIARBfxDBASAAIA45A5DJCCAAIA85A4jJCCAAIBA5A4DJCCAAIBE5A/jICCAAIA05A/DICCAAIBM5A+jICAsgAEEAOgCYyQggACAEIAMgBCADIARIG2s2AsCECSADIAROBEAgACAAKAK8hAk2AriECQsgACgCzIcJIQkgA0EASgRAIAAoAgwiCrchDkEAIQYgCUEBRyELA0ACQCAAAn8gC0UEQCAAKALUhwkiBEEASgRAIAAgBEEBazYC1IcJIAAoAtCHCSEFDAMLIAAoAtCHCSIFIApODQIgBUEBagwBCyAAKALQhwkiBUEATA0BIAVBAWsLIgU2AtCHCQsgASAGQQN0IgRqIgwgBCAIaisDACINIAW3IA6jIhIgDCsDACANoaKgOQMAIAIEQCACIARqIgUgBCAHaisDACINIBIgBSsDACANoaKgOQMACyAGQQFqIgYgA0cNAAsLIAAoAtCHCSEEIAlBAUYEQCAEIAAoAgxIDQEgAEECNgLMhwkPCyAEQQBKDQAgAEEANgLMhwkLC9ILAQh/IwBB8AJrIgQkAAJAIAAtAABFBEAgAEEAOgCZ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+D83A9AIIAFCADcD4AggAUIANwPoCCABQgA3A/AIIAFCADcDgAkgAUKAgICAgICA+D83A/gIIAFCADcDiAkgAUIANwOQCSABQgA3A5gJIAFCADcDqAkgAUKAgICAgICA+D83A6AJIAFCADcDsAkgAUIANwO4CSABQgA3A8AJIAFCgICAgICAgPg/NwPICSABQgA3A9AJIAFCADcD2AkgAUIANwPgCSABQgA3A+gJIAFCgICAgICAgPg/NwPwCSABQgA3A/gJIAFCADcDgAogAUIANwOICiABQgA3A5AKIAFCgICAgICAgPg/NwOYCiABQgA3A6AKIAFCADcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDyAogAUKAgICAgICA+D83A8AKIAFCADcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD8AogAUKAgICAgICA+D83A+gKIAFCADcD+AogAUIANwOACyABQgA3A4gLIAFCADcDmAsgAUKAgICAgICA+D83A5ALIAFCADcDoAsgAUIANwOoCyABQgA3A7ALIAFCADcDwAsgAUKAgICAgICA+D83A7gLIAFCADcDyAsgAUIANwPQCyABQgA3A9gLIAFCgICAgICAgPg/NwPgCyABQgA3A4AMIAFCADcD+AsgAUIANwPwCyABQgA3A+gLIAFCgICAgICAgPg/NwOIDCABQgA3A6gMIAFCADcDoAwgAUIANwOYDCABQgA3A5AMIAFCgICAgICAgPg/NwOwDCABQgA3A9AMIAFCADcDyAwgAUIANwPADCABQgA3A7gMIAFCgICAgICAgPg/NwPYDCABQgA3A/gMIAFCADcD8AwgAUIANwPoDCABQgA3A+AMIAFCgICAgICAgPg/NwOADSABQYgNakEAQaIC/AsAIAFBADYC6A8gAUECNgLgDyABQQE6ANwPIAFBADYC2A8gAUKAgICAgICAnMAANwPQDyABQoCAgICAgID4PzcDyA8gAUIANwPADyABQoCAgICAgNDHwAA3A7gPIAFBAjYCsA8LIAFBAToAgBJBAA8LIAEtAIASQQFHDQEgAS0AmR5BAUcNASABEIUBIAFBADoAgBIMAQsgAS0AgBJBAUcNACABEIUBIAFBADoAgBILIAEoAugPQQBMBEAgACABIAogD0EBcSAMQQFxIAIgAyAEIAVBABC4AUEBDwsgACgC8KUHIQcgACgC5KUHIQkgBEEDdCILRSIIRQRAIAkgAiAL/AoAAAsgCEUEQCAHIAMgC/wKAAALQQAhCyAAIAEgCiAPQQFxIAxBAXEgAiADIAQgBUEAELgBIAAgASANIBMgDkEBcSAJIAcgBCAFQQAQuAEgASgC6A8hDCAEQQBKBEADQAJAIAxBAEoEQCACIAtBA3QiD2oiCCAJIA9qKwMARAAAAAAAAPA/IAy4IAAoAgi3o6EiFKIgCCsDAEQAAAAAAADwPyAUoSIVoqA5AwAgAyAPaiIIIAgrAwAgFaIgFCAHIA9qKwMAoqA5AwAgASAMQQFrIgw2AugPDAELIAIgC0EDdCIPaiAJIA9qKwMAOQMAIAMgD2ogByAPaisDADkDAAsgC0EBaiILIARHDQALCyAMBH9BAQUgCiANQdQH/AoAACABQgA3A5gIIAFBAjYClAggAUEAOgCQCCABQgA3A6AIIAFCADcDsAggAUKAgICAgICA+D83A6gIIAFCADcDuAggAUIANwPACCABQgA3A8gIIAFCADcD2AggAUKAgICAgICA+D83A9AIIAFCADcD4AggAUIANwPoCCABQgA3A/AIIAFCADcDgAkgAUKAgICAgICA+D83A/gIIAFCADcDiAkgAUIANwOQCSABQgA3A5gJIAFCADcDqAkgAUKAgICAgICA+D83A6AJIAFCADcDsAkgAUIANwO4CSABQgA3A8AJIAFCgICAgICAgPg/NwPICSABQgA3A9AJIAFCADcD2AkgAUIANwPgCSABQgA3A+gJIAFCgICAgICAgPg/NwPwCSABQgA3A/gJIAFCADcDgAogAUIANwOICiABQgA3A5AKIAFCgICAgICAgPg/NwOYCiABQgA3A6AKIAFCADcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDyAogAUKAgICAgICA+D83A8AKIAFCADcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD8AogAUKAgICAgICA+D83A+gKIAFCADcD+AogAUIANwOACyABQgA3A4gLIAFCADcDmAsgAUKAgICAgICA+D83A5ALIAFCADcDoAsgAUIANwOoCyABQgA3A7ALIAFCADcDwAsgAUKAgICAgICA+D83A7gLIAFCADcDyAsgAUIANwPQCyABQgA3A9gLIAFCgICAgICAgPg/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oiAAIAVqKwMAIiEgACAIaisDACIioqGgOQMAIAAgFGoiACAgICGiIB8gIqKgIAArAwCgOQMAIAdBAWoiByAGRw0AC0EAIQgDQCARIAhBA3QiAGoiCyALKwMAIAAgCmorAwAiHyAAIBBqKwMAIiCiIAAgBWorAwAiISAAIA9qKwMAIiKioaA5AwAgACATaiIAICAgIaIgHyAioqAgACsDAKA5AwAgCEEBaiIIIAZHDQALDAILQQAhByAODQEDQCASIAdBA3QiAGoiDCAMKwMAIAAgCmorAwAiHyAAIAtqKwMAIiCiIAAgBWorAwAiISAAIAhqKwMAIiKioaA5AwAgACAUaiIAICAgIaIgHyAioqAgACsDAKA5AwAgB0EBaiIHIAZHDQALIAEoAiQgCWohCCABKAIYIAlqIQtBACEFA0AgESAFQQN0IgBqIgogCisDACAAIAtqKwMAIh8gACAQaisDACIgoiAAIAhqKwMAIiEgACAPaisDACIioqGgOQMAIAAgE2oiACAgICGiIB8gIqKgIAArAwCgOQMAIAVBAWoiBSAGRw0ACwwBCyAORQRAIAEoAiQgCWohFiABKAIYIAlqIRdBACEHA0AgEiAHQQN0IgBqIgwgDCsDACAAIApqKwMAIh8gACALaisDACIgoiAAIAVqKwMAIiEgACAIaisDACIioqEgACAXaisDACIjIAAgEGorAwAiJKIgACAWaisDACIlIAAgD2orAwAiJqKhoKA5AwAgACAUaiIAIAArAwAgICAhoiAfICKioCAkICWiICMgJqKgoKA5AwAgB0EBaiIHIAZHDQALCyAODQAgASgCVCAJaiEHIAEoAkggCWohDCABKAI8IAlqIRYgASgCMCAJaiEXQQAhBQNAIBEgBUEDdCIAaiIKIAorAwAgACAXaisDACIfIAAgC2orAwAiIKIgACAWaisDACIhIAAgCGorAwAiIqKhIAAgDGorAwAiIyAAIBBqKwMAIiSiIAAgB2orAwAiJSAAIA9qKwMAIiaioaCgOQMAIAAgE2oiACAAKwMAICAgIaIgHyAioqAgJCAloiAjICaioKCgOQMAIAVBAWoiBSAGRw0ACwsgDUEBaiINIARHDQALCwunAgECfyAAKAIIIgUgACgCACIEa0EDdSADTwRAIAAoAgQgBGsiBUEDdSADSQRAIAUEQCAEIAEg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IAFEAAAAAAAA4L+ioEQAAAAAAADwP6AhAAwEC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAEgA6IgACACoqEgAUQAAAAAAADgP6IgBKGhoCEADAMLIAD8AkUgAL1CgICAgICAgOD/AINC/////////58+WHEEfCAABSAAIAAgACAAoiIBoiICRElVVVVVVcU/oiABIAYrAwgiA0QAAAAAAADgP6IgAiABIAEgASABRHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoQuaIQAMAgsgBisDCCECAnwgAL1CIIinQf////8HcSIFQf////EDTQRARAAAAAAAAPA/IAD8AkUNARoLIAAgAKIiASABIAEgASABIAFE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6gokSQFcsZoAH6PqCiRHdRwRZswVa/oKJETFVVVVVVpT+goiEDIAVBsubM/gNNBEAgASADoiAAIAKioSABRAAAAAAAAOC/oqBEAAAAAAAA8D+gmiEADAMLRAAAAAAAAPA/RAAAAAAAANI/IAVBgICAAWutQiCGvyAFQYCApP8DSxsiBKEgASADoiAAIAKioSABRAAAAAAAAOA/oiAEoaGgC5ohAAwBCyAA/AJFIAC9QoCAgICAgIDg/wCDQv////////+fPlhxDQAgACAAIAAgAKIiAaIiAkRJVVVVVVXFP6IgASAGKwMIIgNEAAAAAAAA4D+iIAIgASABIAEgAUR81c9aOtnlPaJE65wriublWr6gokR9/rFX4x3HPqCiRNVhwRmgASq/oKJEpvgQERERgT+goqGiIAOhoKEhAAsgBkEQaiQAIAALjiIDGH8EfAF+IwBB0ARrIgQkAAJAIAC9Ih5CIIinIgNB/////wdxIgJB+8Ok/wNNBEAgAUIANwMIIAEgADkDAEEAIQMMAQsgAkH7souABE0EQCADQQBKBEAgAEQAAEBU+yH5v6AhACACQfvD5P8DRwRAIAEgAEQxY2IaYbTQvaAiGjkDACABIAAgGqFEMWNiGmG00L2gOQMIQQEhAwwDCyABIABEAABgGmG00L2gIgBEc3ADLooZo7ugIho5AwAgASAAIBqhRHNwAy6KGaO7oDkDCEEBIQMMAgsgAEQAAEBU+yH5P6AhACACQfvD5P8DRwRAIAEgAEQxY2IaYbTQPaAiGjkDACABIAAgGqFEMWNiGmG00D2gOQMIQX8hAwwCCyABIABEAABgGmG00D2gIgBEc3ADLooZozugIho5AwAgASAAIBqhRHNwAy6KGaM7oDkDCEF/IQMMAQsgAkH7w+SJBE0EQCAAmSIARIPIyW0wX+Q/okQAAAAAAADgP6D8AiIDuCIcRDFjYhphtNA9oiEbIAAgHEQAAEBU+yH5v6KgIQACQAJAIANBH00EQCACIANBAnRB/OgBaigCAEcNAQsgASAAIBuhIho5AwAgAkEUdiICIBq9QjSIp0H/D3FrQRFIDQEgASAAIBxEAABgGmG00D2iIhqhIh0gHERzcAMuihmjO6IgGiAdIAChoKAiG6EiGjkDACACIBq9QjSIp0H/D3FrQTJIBEAgHSEADAILIBxEwUkgJZqDezmiIBxEAAAALooZozuiIgAgHSAAoSIAIB2hoKAhGwsgASAAIBuhIho5AwALIAEgACAaoSAboSIAOQMIIB5CAFkNASABIACaOQMIIAEgGpo5AwBBACADayEDDAELIAJBgIDA/wdPBEAgASAAIAChIgA5AwAgASAAOQMIQQAhAwwBCyAEIB5C/////w+DIAIgAkEUdkGWCGsiA0EUdGutQiCGhL8iAPwCuCIaOQMAIAQgACAaoUQAAAAAAABwQaIiAPwCtyIaOQMIIAQgACAaoUQAAAAAAABwQaI5AxBBAyEKA0AgCiIIQQFrIQogBCAIQQN0akEIaysDAEQAAAAAAAAAAGENAAsgA0EDa0EYbUH//wNxIglBaGwgA2oiEEEYayELAn8CQCAIQX1IDQAgCSAKayECAkACQCAIQQNqIgxFBEBBACEDDAELIAhBAXEhDSAIQX5xQQJqIQVBACEDA0AgBEHgAmogA0EDdGoiBiACQQBOBHwgAkECdCgC8OYBtwVEAAAAAAAAAAALOQMAIAYgAkF/TgR8IAJBAnRB9OYBaigCALcFRAAAAAAAAAAACzkDCCACQQJqIQIgA0ECaiEDIAUgB0YhBiAHQQJqIQcgBkUNAAsgDUUNAQsgBEHgAmogA0EDdGogAkEASAR8RAAAAAAAAAAABSACQQJ0KALw5gG3CzkDAAsgCEEATA0AAkACQCAKRQRAQQAhAkQAAAAAAAAAACEADAELIAhBAXEhBSAIQf7///8HcSEGQQAhAkQAAAAAAAAAACEAQQAhAwNAIAAgBCACQQN0aisDACAEQeACaiAKIAJrQQN0aisDAKKgIAQgAkEBciIHQQN0aisDACAEQeACaiAKIAdrQQN0aisDAKKgIQAgAkECaiECIANBAmoiAyAGRw0ACyAFRQ0BCyAAIAQgAkEDdGorAwAgBEHgAmogCiACa0EDdGorAwCioCEACyAEIAA5AyACQAJAIApFBEBBACECRAAAAAAAAAAAIQAMAQsgCEEBcSEFIAhB/v///wdxIQZBACECRAAAAAAAAAAAIQBBACEDA0AgACAEIAJBA3RqKwMAIARB4AJqIAggAmtBA3RqKwMAoqAgBCACQQFyIgdBA3RqKwMAIARB4AJqIAggB2tBA3RqKwMAoqAhACACQQJqIQIgA0ECaiIDIAZHDQALIAVFDQELIAAgBCACQQN0aisDACAEQeACaiAIIAJrQQN0aisDAKKgIQALIAQgADkDKCAIQQFqIQYCQAJAIApFBEBBACECRAAAAAAAAAAAIQAMAQsgCEEBcSENIAhB/v///wdxIQVBACECRAAAAAAAAAAAIQBBACEDA0AgACAEIAJBA3RqIgcrAwAgBEHgAmogBiACa0EDdGorAwCioCAHKwMIIARB4AJqIAggAmtBA3RqKwMAoqAhACACQQJqIQIgA0ECaiIDIAVHDQALIA1FDQELIAAgBCACQQN0aisDACAEQeACaiAGIAJrQQN0aisDAKKgIQALIAQgADkDMCAIQQJqIQMCQAJAIApFBEBBACECRAAAAAAAAAAAIQAMAQsgCEEBcSENIAhB/v///wdxIQVBACECRAAAAAAAAAAAIQBBACEHA0AgACAEIAJBA3RqKwMAIARB4AJqIAMgAmtBA3RqKwMAoqAgBCACQQFyIgZBA3RqKwMAIARB4AJqIAMgBmtBA3RqKwMAoqAhACACQQJqIQIgB0ECaiIHIAVHDQALIA1FDQELIAAgBCACQQN0aisDACAEQeACaiADIAJrQQN0aisDAKKgIQALIAQgADkDOAJAIApFBEBBACECRAAAAAAAAAAAIQAMAQsgCEEBcSEFIAhB/v///wdxIQZBACECRAAAAAAAAAAAIQBBACEDA0AgACAEIAJBA3RqKwMAIARB4AJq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hr+gIQFEAAAAAAAA8D8LIQMgACABoSADoCACogsLvAgDBHwCfwF+IwBBEGsiBiQAAkAgAL0iB0IgiKdB/////wdxIgVB+8Ok/wNNBEAgAPwCRSAHQoCAgICAgIDg/wCDQv////////+fPlhxDQEgACAAIAAgAKIiAaIgASABIAEgASABRHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CiRElVVVVVVcW/oKKgIQAMAQsgBUGAgMD/B08EQCAAIAChIQAMAQsgACAGEM4BIQUgBisDACEBAkACQAJAAkAgBUEDcUEBaw4DAQIDAAsCQCABvUKAgICAgICA4P8Ag0L/////////nz5WDQAgAfwCDQAgASEADAQLIAEgASABIAGiIgCiIgJESVVVVVVVxT+iIAAgBisDCCIDRAAAAAAAAOA/oiACIAAgACAAIABEfNXPWjrZ5T2iROucK4rm5Vq+oKJEff6xV+Mdxz6gokTVYcEZoAEqv6CiRKb4EBEREYE/oKKhoiADoaChIQAMAwsgBisDCCECIAG9QiCIp0H/////B3EiBUH////xA00EQEQAAAAAAADwPyEAIAH8AkUNAwsgASABoiIAIAAgACAAIAAgAETUOIi+6fqovaJExLG0vZ7uIT6gokStUpyAT36SvqCiRJAVyxmgAfo+oKJEd1HBFmzBVr+gokRMVVVVVVWlP6CiIQMgBUGy5sz+A00EQCAAIAOiIAEgAqKhIABEAAAAAAAA4L+ioEQAAAAAAADwP6AhAAwDC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAAgA6IgASACoqEgAEQAAAAAAADgP6IgBKGhoCEADAILIAH8AkUgAb1CgICAgICAgOD/AINC/////////58+WHEEfCABBSABIAEgASABoiIAoiICRElVVVVVVcU/oiAAIAYrAwgiA0QAAAAAAADgP6IgAiAAIAAgACAARHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoQuaIQAMAQsgBisDCCECAnwgAb1CIIinQf////8HcSIFQf////EDTQRARAAAAAAAAPA/IAH8AkUNARoLIAEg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APA/QeDmASsDAKEMAQsgAJlEAAAAAAAAAMCiENIBIgCaIABEAAAAAAAAAECgowsiAJogACACQgBTGyEACyAACwQAEAQLgwQCBH4CfwJAAkAgAb0iBEIBhiICUA0AIAG9Qv///////////wCDQoCAgICAgID4/wBWDQAgAL0iBUI0iKdB/w9xIgZB/w9HDQELIAAgAaIiASABow8LIAIgBUIBhiIDWgRAIABEAAAAAAAAAACiIAAgAiADURsPCyAEQjSIp0H/D3EhBwJ+IAZFBEBBACEGIAVCDIYiAkIAWQRAA0AgBkEBayEGIAJCAYYiAkIAWQ0ACwsgBUEBIAZrrYYMAQsgBUL/////////B4NCgICAgICAgAiECyECAn4gB0UEQEEAIQcgBEIMhiIDQgBZBEADQCAHQQFrIQcgA0IBhiIDQgBZDQALCyAEQQEgB2uthgwBCyAEQv////////8Hg0KAgICAgICACIQLIQQgBiAHSgRAA0ACQCACIAR9IgNCAFMNACADIgJCAFINACAARAAAAAAAAAAAog8LIAJCAYYhAiAGQQFrIgYgB0oNAAsgByEGCwJAIAIgBH0iA0IAUw0AIAMiAkIAUg0AIABEAAAAAAAAAACiDwsgAkL/////////B1gEQANAIAZBAWshBiACIgNCAYYhAiADQoCAgICAgIAEVA0ACwsgBUKAgICAgICAgIB/gyEDAn4gBkEASgRAIAJCgICAgICAgAh9IAatQjSGhAwBCyACQQEgBmutiAsgA4S/C6gBAAJAIAFBgAhOBEAgAEQAAAAAAADgf6IhACABQf8PSQRAIAFB/wdrIQEMAgsgAEQAAAAAAADgf6IhAEH9FyABIAFB/RdPG0H+D2shAQwBCyABQYF4Sg0AIABEAAAAAAAAYAOiIQAgAUG4cEsEQCABQckHaiEBDAELIABEAAAAAAAAYAOiIQBB8GggASABQfBoTRtBkg9qIQELIAAgAUH/B2qtQjSGv6ILvBYCD38DfiMAQRBrIg8kAANAIAFBDGshByABQQhrIQ0gAUEEayEGAkADQAJAAkACQAJAAkAgASAAa0ECdSIJDgYGBgABAgMECyABQQRrIgEoAgAiCSAAKAIAIgRODQUgACAJNgIAIAEgBDYCAAwFCyAAIABBBGogAUEEaxDdAQwECyAAIABBBGogAEEIaiAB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A2oiBUEBay0AAEEKRwRAIANBAWsiAw0BDAILCyAAIAEgAyAAKAIkEQUAIANJDQIgAiADayECIAAoAhQhBAwBCyABIQULIAIEQCAEIAUgAvwKAAALIAAgACgCFCACajYCFAsLC3MBBX8gACgCACIDLAAAQTBrIgJBCUsEQEEADwsDQEF/IQQgAUHMmbPmAE0EQEF/IAIgAUEKbCIBaiACIAFB/////wdzSxshBAsgACADQQFqIgI2AgAgAywAASEFIAQhASACIQMgBUEwayICQQpJDQALIAELtAQAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAUEJaw4SAAECBQMEBgcICQoLDA0ODxAREgsgAiACKAIAIgFBBGo2AgAgACABKAIANgIADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABMgEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMwEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMAAANwMADwsgAiACKAIAIgFBBGo2AgAgACABMQAANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKwMAOQMADwsgACACEPUBCwuIAQICfwF+IABCgICAgBBaBEADQCABQQFrIgEgACIEIABCCoAiAEIKfn2nQTByOgAAIARC/////58BVg0ACwsgAKchAiAAQgpaBEADQCABQQFrIgEgAiIDIAJBCm4iAkEKbGtBMHI6AAAgA0HjAEsNAAsLIAIEQCABQQFrIgEgAkEwcjoAAAsgAQt0AQF/IwBBgAJrIgUkAAJAIAIgA0wNACAEQYDABHENACACIANrIgNBgAIgA0GAAkkiAhsiBARAIAUgASAE/AsACyACRQRAA0AgACAFQYACEO8BIANBgAJrIgNB/wFLDQALCyAAIAUgAxDvAQsgBUGAAmokAAvoFwMRfwF8A34jAEGwBGsiDCQAIAxBADYCrAQCQCABvSIZQgBTBEBBASEQQaAIIRMgAZoiAb0hGQwBCyAEQYAQcQRAQQEhEEGjCCETDAELQaYIQaEIIARBAXEiEBshEyAQRSEXCwJAIBlCgICAgICAgPj/AINCgICAgICAgPj/AFEEQCAAQSAgAiAQQQNqIgYgBEH//3txEPMBIAAgEyAQEO8BIABB1QpB8AwgBUEgcSIHG0GaC0H0DCAHGyABIAFiG0EDEO8BIABBICACIAYgBEGAwABzEPMBIAIgBiACIAZKGyEKDAELIAxBkARqIRICQAJ/AkAgASAMQawEahDtASIBIAGgIgFEAAAAAAAAAABiBEAgDCAMKAKsBCIGQQFrNgKsBCAFQSByIhVB4QBHDQEMAwsgBUEgciIVQeEARg0CIAwoAqwEIRRBBiADIANBAEgbDAELIAwgBkEdayIUNgKsBCABRAAAAAAAALBBoiEBQQYgAyADQQBIGwshCyAMQegDQQAgFEEAThtqIhEhBwNAIAcgAfwDIgY2AgAgB0EEaiEHIAEgBrihRAAAAABlzc1BoiIBRAAAAAAAAAAAYg0ACwJAIBRBAEwEQCAUIQggESEJIAchBgwBCyARIQkgFCEIA0BBHSAIIAhBHU8bIQgCQCAHQQRrIgYgCUkNACAIrSEbQgAhGQNAIAYgBjUCACAbhiAZfCIaIBpCgJTr3AOAIhlCgJTr3AN+fT4CACAGQQRrIgYgCU8NAAsgGkKAlOvcA1QNACAJQQRrIgkgGT4CAAsDQCAJIAciBkkEQCAGQQRrIgcoAgBFDQELCyAMIAwoAqwEIAhrIgg2AqwEIAYhByAIQQBKDQALCyAIQQBIBEAgC0EZakEJbkEBaiEOIBVB5gBGIRYDQEEJQQAgCGsiByAHQQlPGyEKAkAgBiAJTQRAQQBBBCAJKAIAGyEHDAELQYCU69wDIAp2IQ1BfyAKdEF/cyEPQQAhCCAJIQcDQCAHIAcoAgAiAyAKdiAIajYCACADIA9xIA1sIQggB0EEaiIHIAZJDQALQQBBBCAJKAIAGyEHIAhFDQAgBiAINgIAIAZBBGohBgsgDCAMKAKsBCAKaiIINgKsBCARIAcgCWoiCSAWGyIHIA5BAnRqIAYgBiAHa0ECdSAOShshBiAIQQBIDQALC0EAIQgCQCAGIAlNDQAgESAJa0ECdUEJbCEIQQohByAJKAIAIgNBCkkNAANAIAhBAWohCCADIAdBCmwiB08NAAsLIAsgCEEAIBVB5gBHG2sgFUHnAEYgC0EAR3FrIgcgBiARa0ECdUEJbEEJa0gEQCAMQYRgQexjIBRBAEgbaiAHQYDIAGoiA0EJbSINQQJ0aiEKQQohByADIA1BCWxrIgNBB0wEQANAIAdBCmwhByADQQFqIgNBCEcNAAsLAkAgCigCACIDIAMgB24iDiAHbGsiDUUgCkEEaiIPIAZGcQ0AAkAgDkEBcUUEQEQAAAAAAABAQyEBIAdBgJTr3ANHDQEgCSAKTw0BIApBBGstAABBAXFFDQELRAEAAAAAAEBDIQELRAAAAAAAAOA/RAAAAAAAAPA/RAAAAAAAAPg/IAYgD0YbRAAAAAAAAPg/IA0gB0EBdiIPRhsgDSAPSRshGAJAIBcNACATLQAAQS1HDQAgGJohGCABmiEBCyAKIAMgDWsiAzYCACABIBigIAFhDQAgCiADIAdqIgc2AgAgB0GAlOvcA08EQANAIApBADYCACAJIApBBGsiCksEQCAJQQRrIglBADYCAAsgCiAKKAIAQQFqIgc2AgAgB0H/k+vcA0sNAAsLIBEgCWtBAnVBCWwhCEEKIQcgCSgCACIDQQpJDQADQCAIQQFqIQggAyAHQQpsIgdPDQALCyAKQQRqIgcgBiAGIAdLGyEGCwNAIAYiByAJTSIDRQRAIAZBBGsiBigCAEUNAQsLAkAgFUHnAEcEQCAEQQhxIQ0MAQsgCEF/c0F/IAtBASALGyIGIAhKIAhBe0pxIgobIAZqIQtBf0F+IAobIAVqIQUgBEEIcSINDQBBdyEGAkAgAw0AIAdBBGsoAgAiCkUNAEEKIQNBACEGIApBCnANAANAIAYiDUEBaiEGIAogA0EKbCIDcEUNAAsgDUF/cyEGCyAHIBFrQQJ1QQlsIQMgBUFfcUHGAEYEQEEAIQ0gCyADIAZqQQlrIgZBACAGQQBKGyIGIAYgC0obIQsMAQtBACENIAsgAyAIaiAGakEJayIGQQAgBkEAShsiBiAGIAtKGyELC0F/IQogC0H9////B0H+////ByALIA1yIg8bSg0BIAsgD0EAR2pBAWohAwJAIAVBX3EiFkHGAEYEQCAIIANB/////wdzSg0DIAhBACAIQQBKGyEGDAELIBIgCCAIQR91IgZzIAZrrSASEPIBIgZrQQFMBEADQCAGQQFrIgZBMDoAACASIAZrQQJIDQALCyAGQQJrIg4gBToAACAGQQFrQS1BKyAIQQBIGzoAACASIA5rIgYgA0H/////B3NKDQILIAMgBmoiBiAQQf////8Hc0oNASAAQSAgAiAGIBBqIgUgBBDzASAAIBMgEBDvASAAQTAgAiAFIARBgIAEcxDzAQJAAkACQCAWQcYARgRAIAxBkARqQQlyIQggESAJIAkgEUsbIgMhCQNAIAk1AgAgCBDyASEGAkAgAyAJRwRAIAYgDEGQBGpNDQEDQCAGQQFrIgZBMDoAACAGIAxBkARqSw0ACwwBCyAGIAhHDQAgBkEBayIGQTA6AAALIAAgBiAIIAZrEO8BIAlBBGoiCSARTQ0ACyAPBEAgAEG3DkEBEO8BCyAHIAlNDQEgC0EATA0BA0AgCTUCACAIEPIBIgYgDEGQBGpLBEADQCAGQQFrIgZBMDoAACAGIAxBkARqSw0ACwsgACAGQQkgCyALQQlOGxDvASALQQlrIQYgCUEEaiIJIAdPDQMgC0EJSiEDIAYhCyADDQALDAILAkAgC0EASA0AIAcgCUEEaiAHIAlLGyEKIAxBkARqQQlyIQggCSEHA0AgCCAHNQIAIAgQ8gEiBkYEQCAGQQFrIgZBMDoAAAsCQCAHIAlHBEAgBiAMQZAEak0NAQNAIAZBAWsiBkEwOgAAIAYgDEGQBGpLDQALDAELIAAgBkEBEO8BIAZBAWohBiALIA1yRQ0AIABBtw5BARDvAQsgACAGIAggBmsiAyALIAMgC0gbEO8BIAsgA2shCyAHQQRqIgcgCk8NASALQQBODQALCyAAQTAgC0ESakESQQAQ8wEgACAOIBIgDmsQ7wEMAgsgCyEGCyAAQTAgBkEJakEJQQAQ8wELIABBICACIAUgBEGAwABzEPMBIAIgBSACIAVKGyEKDAELIBMgBUEadEEfdUEJcWohDwJAIANBDEsNACAPLQAAIQZEAAAAAAAA8D9BNCADQQJ0axDbASEYIAZBLUYEQCAYIAGaIBihoJohAQwBCyABIBigIBihIQELIBIgDCgCrAQiByAHQR91IgZzIAZrrSASEPIBIgZGBEAgBkEBayIGQTA6AAAgDCgCrAQhBwsgEEECciEOIAVBIHEhCSAGQQJrIg0gBUEPajoAACAGQQFrQS1BKyAHQQBIGzoAACAEQQhxRSADQQBMcSEIIAxBkARqIQcDQCAHIgYgAfwCIgdB4O0Bai0AACAJcjoAACABIAe3oUQAAAAAAAAwQKIhAQJAIAZBAWoiByAMQZAEamtBAUcNACABRAAAAAAAAAAAYSAIcQ0AIAZBLjoAASAGQQJqIQcLIAFEAAAAAAAAAABiDQALQX8hCiADQfv///8HIBAgEiANayIJamtKDQAgAEEgIAIgA0ECaiAHIAxBkARqayIGIAZBAmsgA0gbIAYgAxsiCCAJIA5qaiIHIAQQ8wEgACAPIA4Q7wEgAEEwIAIgByAEQYCABHMQ8wEgACAMQZAEaiAGEO8BIABBMCAIIAZrQQBBABDzASAAIA0gCRDvASAAQSAgAiAHIARBgMAAcxDzASACIAcgAiAHShshCgsgDEGwBGokACAKC7kFAgZ+A38gASABKAIAQQdqQXhxIgFBEGo2AgAgACABKQMAIQIgASkDCCEGIwBBIGsiCSQAIAZC////////P4MhAwJ+IAZCMIhC//8BgyIEpyIIQYH4AGtB/Q9NBEAgA0IEhiACQjyIhCEDIAhBgPgAa60hBAJAIAJC//////////8PgyICQoGAgICAgICACFoEQCADQgF8IQMMAQsgAkKAgICAgICAgAhSDQAgA0IBgyADfCEDC0IAIAMgA0L/////////B1YiCBshAiAIrSAEfAwBCwJAIAIgA4RQDQAgBEL//wFSDQAgA0IEhiACQjyIhEKAgICAgICABIQhAkL/DwwBCyAIQf6HAUsEQEIAIQJC/w8MAQtBgPgAQYH4ACAEUCIKGyIAIAhrIgFB8ABKBEBCACECQgAMAQsgAyADQoCAgICAgMAAhCAKGyEDQQAhCiAAIAhHBEAgCUEQaiEKIAIhBCADIQUCQEGAASABayIIQcAAcQRAIAIgCEFAaq2GIQVCACEEDAELIAhFDQAgBSAIrSIHhiAEQcAAIAhrrYiEIQUgBCAHhiEECyAKIAQ3AwAgCiAFNwMIIAkpAxAgCSkDGIRCAFIhCgsCQCABQcAAcQRAIAMgAUFAaq2IIQJCACEDDAELIAFFDQAgA0HAACABa62GIAIgAa0iBIiEIQIgAyAEiCEDCyAJIAI3AwAgCSADNwMIIAkpAwhCBIYgCSkDACIDQjyIhCECAkAgCq0gA0L//////////w+DhCIDQoGAgICAgICACFoEQCACQgF8IQIMAQsgA0KAgICAgICAgAhSDQAgAkIBgyACfCECCyACQoCAgICAgIAIhSACIAJC/////////wdWIggbIQIgCK0LIQMgCUEgaiQAIAZCgICAgICAgICAf4MgA0I0hoQgAoS/OQMAC30BAn8jAEEQayIBJAAgAUEKOgAPAkACQCAAKAIQIgIEfyACBSAAEOsBDQIgACgCEAsgACgCFCICRg0AIAAoAlBBCkYNACAAIAJBAWo2AhQgAkEKOgAADAELIAAgAUEPakEBIAAoAiQRBQBBAUcNACABLQAPGgsgAUEQaiQAC+IEAQN/IwBBEGsiAiQAIAIgATYCDEGA6gEoAgAhAiMAQdABayIDJAAgAyABNgLMASADQaABakEAQSj8CwAgAyADKALMATYCyAFBACAAIANByAFqIANB0ABqIANBoAFqEO4BQQBOBEAgAiACKAIAIgFBX3E2AgACQAJAAkAgAigCMEUEQCACQdAANgIwIAJBADYCHCACQgA3AxAgAigCLCEEIAIgAzYCLAwBCyACKAIQDQELIAIQ6wENAQsgAiAAIANByAFqIANB0ABqIANBoAFqEO4BGgsgAUEgcSEBIAQEQCACQQBBACACKAIkEQUAGiACQQA2AjAgAiAENgIsIAJBADYCHCACKAIUGiACQgA3AxALIAIgAigCACABcjYCAAsgA0HQAWokAAJAIAAiAUEDcQRAA0AgAS0AAEUNAiABQQFqIgFBA3ENAAsLA0AgASIEQQRqIQFBgIKECCAEKAIAIgNrIANyQYCBgoR4cUGAgYKEeEYNAAsDQCAEIgFBAWohBCABLQAADQALCyAAIAEgAGtqQQFrLQAAQQpHBEACQAJAIAIoAkwiAEEATgRAIABFDQFB8IECKAIAIABB/////wNxRw0BCwJAIAIoAlBBCkYNACACKAIUIgAgAigCEEYNACACIABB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ggILCwYAIAAkAAsEACMACx8AQYyDAigCAEUEQEGQgwIgATYCAEGMgwIgADYCAAsLC/Jw+AMAQYAIC4EHeHkAdmVsb2NpdHkAZGVjYXkAbWl4AC0rICAgMFgweAAtMFgrMFggMFgtMHgrMHggMHgAbG93AHNsZXcAZW52AG91dABsb29wU3RhcnQAYW1vdW50AGNvdW50AHRyYW5zaWVudABoaXQAc2VnbWVudHMAc3RlcHMAZXhwcmVzc2lvbnMAc2VucwBnbG9iYWxzACVzOiVkOiAlcwBhZHNyAHZlY3RvcgBmbG9vcgBlbnZGb2xsb3dlcgBzaWRlY2hhaW5Gb2xsb3dlcgBwaXRjaEZvbGxvd2VyAHNoYXBlcgB0cmlnZ2VyAGJpcG9sYXIAYmFyAC9lbXNkay9lbXNjcmlwdGVuL3N5c3RlbS9saWIvbGliY3h4YWJpL3NyYy9wcml2YXRlX3R5cGVpbmZvLmNwcABvcABtYWNybwBsZm8AYnV0dG9uAHN1c3RhaW4AZ2FpbgBuYW4AdHJpZ0luAHJhbmRvbQBmYWxsAGxvY2sAYXR0YWNrAGtleXRyYWNrAHNtb290aABtYXRoAGhpZ2gAcGxheWluZwBpbmYAcXVhbnRpemUAdmFsdWUAcmF0ZQByaXNlAHBoYXNlAHJlbGVhc2UAcHJlc3N1cmUAdGltYnJlAHNoYXBlAHRpbWUAc2luZ2xlAHJhbmdlAHZvbHRhZ2UAYmFkX2FycmF5X25ld19sZW5ndGggd2FzIHRocm93biBpbiAtZm5vLWV4Y2VwdGlvbnMgbW9kZQBnbGlkZQBzb3VyY2UAbG9vcEVuZAB0aHJlc2hvbGQAdHJpZ1RocmVzaG9sZABzYW1wbGVIb2xkAHNwZWVkAHN5bmMATkFOAElORgBpbkIAaW5BAGNhdGNoaW5nIGEgY2xhc3Mgd2l0aG91dCBhbiBvYmplY3Q/AF9fY3hhX2d1YXJkX2FjcXVpcmUgZGV0ZWN0ZWQgcmVjdXJzaXZlIGluaXRpYWxpemF0aW9uOiBkbyB5b3UgaGF2ZSBhIGZ1bmN0aW9uLWxvY2FsIHN0YXRpYyB2YXJpYWJsZSB3aG9zZSBpbml0aWFsaXphdGlvbiBkZXBlbmRzIG9uIHRoYXQgZnVuY3Rpb24/AC4AKG51bGwpAGxlbmd0aF9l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AAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrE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";
/** Bins in one spectrum reading (the analyzer's 2048-point FFT, as an AnalyserNode's frequencyBinCount; the 8192-point
*  resolution is read out onto the same bins). */
var EQ_SPECTRUM_BINS = 1024;
/** The design version an EQ (not the Filter) plays for its saved `dspVersion`. */
var eqDesignOf = (saved) => typeof saved === "number" && saved >= 2 ? 3 : 4;
var instance = null;
/** The realm's EQ wasm, compiled and started on the first call. */
function eqWasm() {
	if (instance) return instance;
	const module = new WebAssembly.Module(decodeBase64(eq_core_default));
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
/** EqCoreFx.colour at rest: no Tone, all of the distortion, no Bias, Spread or Dynamics. */
var EQ_FX_NO_COLOUR = [
	0,
	100,
	0,
	0,
	0
];
/** One core and its buffers. Re-reads the heap after every call that may grow memory. */
/** The EQ's modulation targets (eq_core.h): slot k's EQ_MOD_FIELDS at k × EQ_MOD_FIELDS.length, then the output gain. */
var EQ_MOD_FIELDS = [
	"freq",
	"gain",
	"q",
	"threshold",
	"range",
	"attack",
	"release",
	"focus",
	"fxDrive",
	"fxFeedback",
	"fxPan",
	"fxWidth",
	"fxTime",
	"detune",
	"trim"
];
var EQ_MOD_OUTPUT = 24 * EQ_MOD_FIELDS.length;
EQ_MOD_OUTPUT + 5 + 72;
var EqCoreHandle = class {
	wasm;
	ptr;
	frames = 0;
	points = 0;
	views = [];
	keyViews = [];
	keyViewsOf = {
		buffer: null,
		base: 0,
		stride: 0,
		frames: 0,
		count: 0
	};
	viewsOf = {
		buffer: null,
		frames: 0
	};
	constructor(sampleRate) {
		this.wasm = eqWasm();
		this.ptr = this.wasm.eq_create(sampleRate);
	}
	/** Makes a slot's feedback delay line (eq_core.h reserveFeedback; it allocates), before its FX first want feedback:
	*  setBand, setBandFx and setModulation call it for what they set, so a host never processes without it. */
	reserveFeedback(slot) {
		if (slot >= 0 && slot < 24) this.wasm.eq_reserve_feedback(this.ptr, slot);
	}
	/** Whether a slot's feedback delay line is made. */
	feedbackReserved(slot) {
		return this.wasm.eq_feedback_reserved(this.ptr, slot) !== 0;
	}
	/** Authored band/group values before the host resolves groups, linked series and proportional Q. */
	setModContext(context) {
		for (let slot = 0; slot < 24; slot++) {
			const b = context.bands.find((b) => b.slot === slot);
			this.wasm.eq_set_mod_band_context(this.ptr, slot, b?.group ?? -1, b?.harmonic ?? 0, b?.freq ?? 1e3, b?.gain ?? 0, b?.q ?? 1, b?.threshold ?? -24, b?.threshold == null ? 1 : 0, b?.range ?? -6, b?.detune ?? 0, b?.trim ?? 0, b?.proportional ? 1 : 0);
		}
		for (let slot = 0; slot < 8; slot++) {
			const g = context.groups.find((g) => g.slot === slot), v = g?.values ?? [
				100,
				0,
				0,
				100,
				0,
				100,
				2,
				0,
				0
			];
			this.wasm.eq_set_mod_group_context(this.ptr, slot, g?.root ?? -1, g?.law ?? 0, v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8]);
		}
	}
	/** Stage modulators and routings against the fixed target indices; stable handles retain source histories. */
	setModulation(modulators, routings, targetOf, handleOf) {
		const w = this.wasm, p = this.ptr;
		stageModStructure({
			begin: () => w.eq_mod_begin(p),
			addModulator: (...a) => w.eq_mod_add_modulator(p, ...a),
			setParam: (i, k, v) => w.eq_mod_set_param(p, i, k, v),
			setStep: (i, k, v) => w.eq_mod_set_step(p, i, k, v),
			setPoint: (i, k, x, y, c) => w.eq_mod_set_point(p, i, k, x, y, c),
			setPointKind: (i, k, kind) => w.eq_mod_set_point_kind(p, i, k, kind),
			addRouting: (m, o, t, amount, unipolar) => w.eq_mod_add_routing(p, m, o, t, amount, unipolar),
			setRoutingCurve: (r, curve) => w.eq_mod_set_routing_curve(p, r, curve),
			setRoutingScale: (r, m, o) => w.eq_mod_set_routing_scale(p, r, m, o),
			addModulatorRouting: (m, o, t, k, amount, unipolar) => w.eq_mod_add_modulator_routing(p, m, o, t, k, amount, unipolar),
			commit: () => w.eq_mod_commit(p)
		}, modulators, routings, targetOf, handleOf);
		this.paramTargets = modulatorParamTargets(modulators.slice(0, 16), routings);
		const feedback = EQ_MOD_FIELDS.indexOf("fxFeedback");
		for (const r of routings) {
			const t = targetOf(modTargetKey(r.target));
			if (t !== void 0 && t < EQ_MOD_OUTPUT && t % EQ_MOD_FIELDS.length === feedback) this.reserveFeedback(Math.floor(t / EQ_MOD_FIELDS.length));
		}
	}
	/** The modulators' transport: anchors (absolute frame, beat, bpm). A new timeline is playback starting at its first
	*  anchor (Studio sets one on play): a one-shot Segments on the transport plays from there. */
	setModTransport(anchors) {
		if (!anchors.length) return;
		this.wasm.eq_mod_transport_begin(this.ptr);
		for (const a of anchors) this.wasm.eq_mod_transport_add(this.ptr, a.frame, a.beat, a.bpm);
		this.wasm.eq_mod_transport_commit(this.ptr);
		this.wasm.eq_mod_start(this.ptr, anchors[0].frame);
	}
	/** The transport stopped at absolute frame `frame` (Transport's `playing` falls); the bar's length in quarter notes. */
	modStop(frame) {
		this.wasm.eq_mod_stop(this.ptr, frame);
	}
	setModMeter(beatsPerBar) {
		this.wasm.eq_mod_meter(this.ptr, beatsPerBar);
	}
	/** The absolute frame of the next block (the worklet's currentFrame). */
	setFrame(frame) {
		this.wasm.eq_set_frame(this.ptr, frame);
	}
	/** A modulation target's position (0..1) after the last block, and a modulator's output there. */
	modUnit(target) {
		return this.wasm.eq_mod_unit(this.ptr, target);
	}
	modValue(modulator, output = 0) {
		return this.wasm.eq_mod_value(this.ptr, modulator, output);
	}
	/** A modulator's place for its picture (ModCore::modulatorPosition), and whether it swings both ways. */
	modPosition(modulator) {
		return this.wasm.eq_mod_position(this.ptr, modulator);
	}
	modBipolar(modulator) {
		return this.wasm.eq_mod_bipolar(this.ptr, modulator) !== 0;
	}
	paramTargets = [];
	/** Each routed modulator setting's position (0..1) after the last block, by the key its routings name. */
	modParamUnits() {
		return Object.fromEntries(this.paramTargets.map((t) => [t.key, this.wasm.eq_mod_param_unit(this.ptr, t.modulator, t.param)]));
	}
	/** A committed modulator's param, now (a Macro's value from its automation). */
	modLiveParam(modulator, param, v) {
		this.wasm.eq_mod_live_param(this.ptr, modulator, param, v);
	}
	/** How many times a modulator has restarted on its trigger input. */
	modRestarts(modulator) {
		return this.wasm.eq_mod_restarts(this.ptr, modulator);
	}
	/** A slot's band (null: empty) and its dynamics (the band's `dyn`; absent or an empty slot: static). */
	setBand(slot, band) {
		if (band) this.wasm.eq_set_band(this.ptr, slot, 1, band.type, band.freq, band.gain, band.q, band.slope, band.channel, band.enabled === false ? 0 : 1);
		else this.wasm.eq_set_band(this.ptr, slot, 0, 2, 1e3, 0, 1, 24, 0, 1);
		this.setDynamics(slot, band?.dyn ?? null);
		this.setBandFx(slot, band?.fx ?? null);
		this.setBandFollow(slot, band?.follow ?? 0);
		this.setBandHit(slot, band?.hit ?? null);
	}
	/** A slot's transient shaping alone (null: off), and with a `group`, that Hit together group's detector (setHitGroup)
	*  from the hit's Speed and Sens. In natural or linear phase the first or last shaped band changes the latency
	*  (hitLookahead). */
	setBandHit(slot, hit) {
		if (hit) {
			this.wasm.eq_set_band_hit(this.ptr, slot, 1, hit.gain, hit.speed ?? -1, hit.sens, hit.byFreq ? 2 : hit.hearInput ? 1 : 0, hit.trigger ?? 0, hit.group ?? -1, hit.pump ?? 0, hit.listen ?? -1);
			if (hit.group !== void 0 && hit.group >= 0) this.setHitGroup(hit.group, hit.speed, hit.sens);
		} else this.wasm.eq_set_band_hit(this.ptr, slot, 0, 0, -1, 3, 0, 0, -1, 0, -1);
	}
	/** Hit together group `group`'s detector (EqBandGroup.hit): Speed 0–100 % (null: Auto, from its lowest band's
	*  frequency) and Sens (dB). Its bands name it in EqCoreHit.group. */
	setHitGroup(group, speed, sens) {
		this.wasm.eq_set_hit_group(this.ptr, group, speed ?? -1, sens);
	}
	/** The shared detector (EffectState.transient): on (it also runs while the Character colours a part or the analyzer
	*  splits), Speed (null: Auto), Sens (dB), its key (0 the EQ's input, k key input k). */
	setSharedHit(on, speed, sens, key = 0) {
		this.wasm.eq_set_shared_hit(this.ptr, on ? 1 : 0, speed ?? -1, sens, key);
	}
	/** What the Character colours (EFFECT_PARAMS.eq `characterPart`): 0 all, 1 the hits, 2 the sustain (per frequency in
	*  linear phase, where setting one with the Character on adds partSplitLatency() to the latency). */
	setCharacterPart(part) {
		this.wasm.eq_set_character_part(this.ptr, part);
	}
	/** The analyzer's split taps (EQ_TAPS postT, postS, refT, refS): off, they read −1000 dB. */
	setAnalyzerSplit(on) {
		this.wasm.eq_set_analyzer_split(this.ptr, on ? 1 : 0);
	}
	/** Samples the bands hear the input late while the hits look ahead (natural or linear phase with a band shaped):
	*  part of latency(). */
	hitLookahead() {
		return this.wasm.eq_hit_lookahead(this.ptr);
	}
	/** Samples the Character's part adds in linear phase (its split per frequency's STFT frame: 1024 at 44.1/48 kHz)
	*  while one is set with the Character on: part of latency(). */
	partSplitLatency() {
		return this.wasm.eq_part_split_latency(this.ptr);
	}
	/** Each slot's hit envelope now (0–1; 0 while it isn't shaped), then the shared detector's: EQ_HIT_SOURCES floats into
	*  `out`. */
	hits(out) {
		const at = this.wasm.eq_hits(this.ptr);
		out.set(new Float32Array(this.wasm.memory.buffer, at, 25));
	}
	/** A source's hits lane points since the last read (a slot, or EQ_SLOTS: the shared detector), oldest first, into
	*  `level` (dBFS) and `hit` (0–1) from 0: at most their length and EQ_LANE_POINTS (the rest stay for the next read;
	*  the core keeps the newest EQ_LANE_POINTS). Returns how many. */
	lane(source, level, hit) {
		const count = this.wasm.eq_lane(this.ptr, source, Math.min(level.length, hit.length, 512));
		const at = this.wasm.eq_lane_buffer(this.ptr);
		const heap = new Float32Array(this.wasm.memory.buffer, at, 1024);
		level.set(heap.subarray(0, count));
		hit.set(heap.subarray(512, 512 + count));
		return count;
	}
	/** A slot's pitch ratio alone (0: its own frequency). */
	setBandFollow(slot, ratio) {
		this.wasm.eq_set_band_follow(this.ptr, slot, ratio);
	}
	/** A slot's FX alone (null: none), with its drive's follow and part (absent: Off and all). */
	setBandFx(slot, fx) {
		if (fx && fx.feedback !== 0) this.reserveFeedback(slot);
		if (fx) this.wasm.eq_set_band_fx(this.ptr, slot, fx.drive, fx.shape, fx.feedback, fx.tuned ? 1 : 0, fx.time, fx.pan, fx.width);
		else this.wasm.eq_set_band_fx(this.ptr, slot, 0, 0, 0, 1, 1, 0, 100);
		const c = fx?.colour;
		if (c || this.coloured[slot]) {
			this.coloured[slot] = !!c;
			this.wasm.eq_set_band_fx_colour(this.ptr, slot, ...c ?? EQ_FX_NO_COLOUR);
		}
		const f = fx?.follow, part = fx?.part ?? 0;
		if (!f && !part && !this.followed[slot]) return;
		this.followed[slot] = !!f || part !== 0;
		this.wasm.eq_set_band_fx_follow(this.ptr, slot, f?.by ?? 0, f?.depth ?? 0, f?.listen ?? -1, f?.key ?? 0, part);
	}
	/** Slots whose FX were last given a follow or a part, or a colour (setBandFx). */
	followed = new Array(24).fill(false);
	coloured = new Array(24).fill(false);
	/** Each slot's FX drive now (dB: what it plays, a follow and modulation included; 0 while its FX don't drive):
	*  EQ_SLOTS floats into `out`. */
	drives(out) {
		const at = this.wasm.eq_drives(this.ptr);
		out.set(new Float32Array(this.wasm.memory.buffer, at, 24));
	}
	/** Each slot's levels for its pictures (EQ_BAND_LEVELS_SIZE floats into `out`; see the constant). The Drive's and the
	*  feedback's peaks are kept while the analyzer runs (setAnalyze) and start over at each call. */
	bandLevels(out) {
		const at = this.wasm.eq_band_levels(this.ptr);
		out.set(new Float32Array(this.wasm.memory.buffer, at, 96));
	}
	/** A slot's band, leaving its dynamics as they were (a host that sends them only when they change). */
	setBandStatic(slot, band) {
		this.wasm.eq_set_band(this.ptr, slot, 1, band.type, band.freq, band.gain, band.q, band.slope, band.channel, band.enabled === false ? 0 : 1);
	}
	/** A slot's dynamics alone (null: static). */
	setDynamics(slot, d) {
		if (d) this.wasm.eq_set_band_dynamics(this.ptr, slot, 1, d.threshold === null ? 1 : 0, d.threshold ?? 0, d.range, d.attack, d.release, d.trigger, d.spectral ? 1 : 0, d.focus ?? 50, d.listen ?? -1);
		else this.wasm.eq_set_band_dynamics(this.ptr, slot, 0, 1, 0, -6, 4, 350, 0, 0, 50, -1);
	}
	/** The design version (EQ_DSP_LEGACY, EQ_DSP_CURRENT, EQ_DESIGN_PRO or EQ_DESIGN_PRO_LEGACY). */
	setVersion(version) {
		this.wasm.eq_set_version(this.ptr, version);
	}
	/** The true-peak limiter: on or off, its ceiling (dBTP). */
	setLimiter(on, ceilingDb) {
		this.wasm.eq_set_limiter(this.ptr, on ? 1 : 0, ceilingDb);
	}
	/** The phase mode (EQ_PHASE). */
	setPhase(phase) {
		this.wasm.eq_set_phase(this.ptr, phase);
	}
	/** The Character (EQ_CHARACTER). */
	setCharacter(character) {
		this.wasm.eq_set_character(this.ptr, character);
	}
	/** The Character's Drive (dB), Tone (%) and Mix (%) (eq_character.h). */
	setCharacterShape(drive, tone, mix) {
		this.wasm.eq_set_character_shape(this.ptr, drive, tone, mix);
	}
	/** The Character's Bias (%), Spread (%) and Dynamics (%) (eq_character.h; at 0 none runs). */
	setCharacterColour(bias, spread, dynamics) {
		this.wasm.eq_set_character_colour(this.ptr, bias, spread, dynamics);
	}
	/** What moves the Character's Drive (null: nothing): as a band FX's follow, `listen` −1 its own input. */
	setCharacterFollow(f) {
		this.wasm.eq_set_character_follow(this.ptr, f?.by ?? 0, f?.depth ?? 0, f?.listen ?? -1, f?.key ?? 0);
	}
	/** The analyzer's FFT size (EQ_ANALYZER_SIZES). */
	setAnalyzerSize(size) {
		this.wasm.eq_set_analyzer_size(this.ptr, size);
	}
	/** Samples of latency now (the phase mode's, the spectral stage's, the hits' lookahead, and the Character's and the
	*  limiter's while each plays), and what it is with the limiter on alone. */
	latency() {
		return this.wasm.eq_latency(this.ptr);
	}
	limiterLatency() {
		return this.wasm.eq_limiter_latency(this.ptr);
	}
	/** The latency a configuration has at this core's sample rate: a phase mode, any spectral band, the limiter on, the
	*  Character on (Subtle or Warm), any band transient-shaped (the lookahead, in natural and linear phase), the Character
	*  colouring a part (its split per frequency, in linear phase), any band shaped by frequency (the hits stage's frame,
	*  in every mode; `hits` then counts only the bands shaped from their region or the input). */
	latencyFor(phase, spectral, limiter, character = false, hits = false, parts = false, byFreq = false) {
		return this.wasm.eq_latency_for(this.ptr, phase, spectral ? 1 : 0, limiter ? 1 : 0, character ? 1 : 0, hits ? 1 : 0, parts ? 1 : 0, byFreq ? 1 : 0);
	}
	/** The telemetry since the last call (EQ_TELEMETRY_SIZE floats) into `out`; the peaks start over. */
	telemetry(out) {
		const at = this.wasm.eq_telemetry(this.ptr);
		out.set(new Float32Array(this.wasm.memory.buffer, at, 29));
	}
	/** A spectral slot's gain change across frequency at its last frame (EQ_SPECTRAL_PROFILE_POINTS floats, dB) into
	*  `out`; all 0 for a slot that isn't spectral. */
	spectralProfile(slot, out) {
		const at = this.wasm.eq_spectral_profile(this.ptr, slot);
		out.set(new Float32Array(this.wasm.memory.buffer, at, 512));
	}
	setOrder(slots) {
		const at = this.wasm.eq_order(this.ptr) >> 2;
		const view = new Int32Array(this.wasm.memory.buffer);
		const count = Math.min(24, slots.length);
		for (let i = 0; i < count; i++) view[at + i] = slots[i];
		this.wasm.eq_commit_order(this.ptr, count);
	}
	setSolo(slot) {
		this.wasm.eq_set_solo(this.ptr, slot);
	}
	/** A/B compare: the input, delayed by the latency and level-matched, in place of the EQ (EqCore::setCompare). */
	setCompare(on) {
		this.wasm.eq_set_compare(this.ptr, on ? 1 : 0);
	}
	/** Hear a part (EqCore::setHear; never saved): 1 the hits, 2 the tail, 0 off; of slot `slot`'s band (what soloing it
	*  plays × its hit envelope), or −1 the whole EQ (its output × the shared detector's envelope). Fades over 10 ms. */
	setHear(part, slot = -1) {
		this.wasm.eq_set_hear(this.ptr, part, slot);
	}
	/** Hold to hear: a slot's processor alone (1 Dynamics, 2 Transient, 3 Drive, 4 Feedback; 0 off), as eq_core.h setAlone. */
	setAlone(slot, proc) {
		this.wasm.eq_set_alone(this.ptr, slot, proc);
	}
	setMix(mix) {
		this.wasm.eq_set_mix(this.ptr, mix);
	}
	/** The output stage: gain (dB), gain scale (1 = as set), auto gain. */
	setOutput(gainDb, scale, autoGain) {
		this.wasm.eq_set_output(this.ptr, gainDb, scale, autoGain ? 1 : 0);
	}
	/** Auto gain's compensation now in effect (dB). */
	autoGainDb() {
		return this.wasm.eq_auto_gain(this.ptr);
	}
	setAnalyze(on) {
		this.wasm.eq_set_analyze(this.ptr, on ? 1 : 0);
	}
	reset() {
		this.wasm.eq_reset(this.ptr);
	}
	/** The six `frames`-long channels [inL, inR, outL, outR, sidechain L, sidechain R], as views on the current heap. */
	io(frames) {
		if (frames > this.frames) this.frames = frames;
		const base = this.wasm.eq_io(this.ptr, this.frames) >> 2;
		const buffer = this.wasm.memory.buffer;
		if (this.viewsOf.buffer !== buffer || this.viewsOf.frames !== frames) {
			const heap = new Float32Array(buffer);
			this.views = [
				0,
				1,
				2,
				3,
				4,
				5
			].map((k) => heap.subarray(base + k * this.frames, base + k * this.frames + frames));
			this.viewsOf = {
				buffer,
				frames
			};
			if (this.stateHeap) this.stateView();
		}
		return this.views;
	}
	/** The key inputs' `frames`-long channels for `count` keys, [key 1 L, key 1 R, key 2 L, …], as views on the current
	*  heap. Call it before io() in a block (it may grow memory). */
	keyIo(frames, count) {
		count = Math.min(24, Math.max(0, count));
		const base = this.wasm.eq_key_io(this.ptr, frames, count) >> 2;
		const stride = this.wasm.eq_key_frames(this.ptr);
		const buffer = this.wasm.memory.buffer;
		const o = this.keyViewsOf;
		if (o.buffer !== buffer || o.base !== base || o.stride !== stride || o.frames !== frames || o.count !== count) {
			const heap = new Float32Array(buffer);
			this.keyViews = Array.from({ length: 2 * count }, (_, c) => heap.subarray(base + c * stride, base + c * stride + frames));
			this.keyViewsOf = {
				buffer,
				base,
				stride,
				frames,
				count
			};
		}
		return this.keyViews;
	}
	/** One block. Fill io()'s input channels (its sidechain channels, 4 and 5, for `scChannels` > 0: the reference
	*  analyzer's input) and keyIo()'s pairs (key k's for `keyChannels[k − 1]` > 0) first; the output channels hold the
	*  result. A band keyed to a key given 0 channels, or past `keyChannels`, hears its own input. */
	process(frames, inChannels, outChannels, scChannels = 0, keyChannels = []) {
		const count = Math.min(24, keyChannels.length);
		if (count) {
			const at = this.wasm.eq_key_channels(this.ptr) >> 2;
			const ints = new Int32Array(this.wasm.memory.buffer, at << 2, 24);
			for (let k = 0; k < count; k++) ints[k] = keyChannels[k];
		}
		this.wasm.eq_process_keys(this.ptr, frames, inChannels, outChannels, scChannels, count);
	}
	/** A tap's spectrum, copied into `out` (EQ_SPECTRUM_BINS dB bins); advances that tap's smoothing. */
	spectrum(tap, out) {
		const at = this.wasm.eq_spectrum(this.ptr, tap) >> 2;
		out.set(new Float32Array(this.wasm.memory.buffer, at << 2, EQ_SPECTRUM_BINS));
	}
	/** Magnitude response at `freqs` (the whole EQ: slot -1, or one slot's band), into `out`. */
	response(slot, freqs, out) {
		const n = freqs.length;
		if (n > this.points) this.points = n;
		const base = this.wasm.eq_resp_io(this.ptr, this.points) >> 2;
		let heap = new Float32Array(this.wasm.memory.buffer);
		for (let i = 0; i < n; i++) heap[base + i] = freqs[i];
		this.wasm.eq_response(this.ptr, slot, n);
		heap = new Float32Array(this.wasm.memory.buffer);
		out.set(heap.subarray(base + this.points, base + this.points + n));
	}
	/** Applies the bands now, as the first block would (no fade), so stateSlots() describes them. */
	prime() {
		this.wasm.eq_prime(this.ptr);
		this.stateView();
	}
	/** Doubles of band state: 4 per section, bands in order (L z1, L z2, R z1, R z2). */
	stateSlots() {
		return this.wasm.eq_state_slots(this.ptr);
	}
	/** Copies the bands' state into `target` from `offset`; returns the slots written. Allocates nothing (§19.4: the
	*  engine captures on the audio thread): the heap view is rebuilt only when memory has grown. */
	captureState(target, offset) {
		this.wasm.eq_capture(this.ptr);
		const n = this.stateSlots();
		const state = this.stateView();
		for (let i = 0; i < n; i++) target[offset + i] = state[i];
		return n;
	}
	/** Restores state captureState wrote, from `source` at `offset`; returns the slots read. Allocates nothing. */
	restoreState(source, offset) {
		const n = this.stateSlots();
		const state = this.stateView();
		for (let i = 0; i < n; i++) state[i] = source[offset + i];
		this.wasm.eq_restore(this.ptr);
		return n;
	}
	stateHeap = null;
	stateView() {
		if (!this.stateHeap || this.stateHeap.buffer !== this.wasm.memory.buffer) this.stateHeap = new Float64Array(this.wasm.memory.buffer, this.wasm.eq_state(this.ptr), 768);
		return this.stateHeap;
	}
	dispose() {
		this.wasm.eq_destroy(this.ptr);
	}
};
//#endregion
//#region src/lib/filterDesign.ts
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
//#endregion
//#region src/lib/samplerInstrument.ts
var XFADE_CURVE_STEPS = 32;
(() => {
	const arr = new Float32Array(XFADE_CURVE_STEPS);
	for (let i = 0; i < XFADE_CURVE_STEPS; i++) arr[i] = Math.cos(i / 31 * (Math.PI / 2));
	return arr;
})();
(() => {
	const arr = new Float32Array(XFADE_CURVE_STEPS);
	for (let i = 0; i < XFADE_CURVE_STEPS; i++) arr[i] = Math.sin(i / 31 * (Math.PI / 2));
	return arr;
})();
/** The comb's feedback at Res 100 %. */
var COMB_MAX_FEEDBACK = .998;
/** Damp's default (`fDamp`). */
var COMB_DAMP_DEFAULT = .3;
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
new CombCoefs();
//#endregion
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
/** Half the odd taps' count: 47 taps, 12 coefficient pairs and the centre. */
var HB_PAIRS = 12;
var HB_BETA = 8;
(() => {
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
/** Every Granular parameter, in panel order. A texture's starting point: the filter open, a slow
*  amp envelope, a few voices. */
var GRANULAR_PARAMS = [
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
];
({ ...DRUM_ENGINE_PARAMS });
({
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
}).stolen + 1;
//#endregion
//#region src/lib/synth/synthInstrument.ts
/** A synth parameter table as Studio ParamSpecs: `audio` parameters are automation lanes and Mod
*  panel targets; modes are plain settings. */
function synthParamSpecs(defs) {
	return defs.map((d) => ({
		key: d.key,
		label: d.label,
		min: d.min,
		max: d.max,
		step: d.step,
		default: d.default,
		...d.unit ? { unit: d.unit } : {},
		...d.kind === "audio" ? { automation: "audioParam" } : {},
		...d.taper !== void 0 ? { taper: d.taper } : {}
	}));
}
synthParamSpecs(ANALOG_PARAMS);
synthParamSpecs(ADDITIVE_PARAMS);
var round2 = (v) => Math.round(v * 100) / 100;
/** The Partials panel's level recipes (the switch under the drawbars). */
var ADDITIVE_LEVEL_RECIPES = [
	{
		name: "Saw 1/k",
		level: (k) => round2(1 / k)
	},
	{
		name: "Square",
		level: (k) => k % 2 === 1 ? round2(1 / k) : 0
	},
	{
		name: "Organ",
		level: (k) => ({
			1: .8,
			2: .6,
			3: .45,
			4: .5,
			5: .2,
			6: .35,
			8: .3
		})[k] ?? 0
	},
	{
		name: "Clear",
		level: () => 0
	}
];
/** A recipe's sixteen levels as parameters. */
function recipeLevels(level) {
	const p = {};
	for (let k = 1; k <= 16; k++) p[additiveLevelKey(k)] = level(k);
	return p;
}
({ ...recipeLevels(ADDITIVE_LEVEL_RECIPES[2].level) }), { ...recipeLevels(ADDITIVE_LEVEL_RECIPES[1].level) };
synthParamSpecs(FM_PARAMS);
/** One operator's settings, written short. */
var op = (n, s) => {
	const o = {};
	if (s.r !== void 0) o[`op${n}Ratio`] = s.r;
	if (s.fixed !== void 0) {
		o[`op${n}Mode`] = 1;
		o[`op${n}Fixed`] = s.fixed;
	}
	if (s.l !== void 0) o[`op${n}Level`] = s.l;
	if (s.v !== void 0) o[`op${n}Vel`] = s.v;
	if (s.k !== void 0) o[`op${n}Key`] = s.k;
	if (s.a !== void 0) o[`op${n}A`] = s.a;
	if (s.d !== void 0) o[`op${n}D`] = s.d;
	if (s.s !== void 0) o[`op${n}S`] = s.s;
	if (s.rel !== void 0) o[`op${n}R`] = s.rel;
	return o;
};
({
	...op(1, {
		r: 1,
		l: 1,
		v: .3,
		k: .3,
		a: .002,
		d: 3,
		s: 0,
		rel: .8
	}),
	...op(2, {
		r: 1,
		l: .18,
		v: .7,
		k: .3,
		a: .002,
		d: 1.4,
		s: .15,
		rel: .6
	}),
	...op(3, {
		r: 1,
		l: .7,
		v: .3,
		k: .3,
		a: .002,
		d: 2.2,
		s: 0,
		rel: .6
	}),
	...op(4, {
		r: 14,
		l: .12,
		v: .6,
		k: .3,
		a: .002,
		d: .15,
		s: 0,
		rel: .2
	})
}), {
	...op(1, {
		r: 1,
		l: 1,
		v: .3,
		a: .001,
		d: 6,
		s: 0,
		rel: 3
	}),
	...op(2, {
		r: 3.5,
		l: .45,
		v: .5,
		a: .001,
		d: 4,
		s: 0,
		rel: 3
	})
}, {
	...op(1, {
		r: 1,
		l: 1,
		v: .2,
		a: .04,
		d: .3,
		s: .85,
		rel: .15
	}),
	...op(2, {
		r: 1,
		l: .32,
		v: .6,
		a: .09,
		d: .4,
		s: .7,
		rel: .15
	})
}, {
	...op(1, {
		r: 1,
		l: 1,
		v: .3,
		a: .001,
		d: .9,
		s: .6,
		rel: .08
	}),
	...op(2, {
		r: 1,
		l: .28,
		v: .6,
		a: .001,
		d: .25,
		s: .15,
		rel: .08
	})
}, {
	...op(1, {
		r: 1,
		l: 1,
		a: .001,
		d: 2.5,
		s: 0,
		rel: 1.5
	}),
	...op(2, {
		r: 1.41,
		l: .25,
		a: .001,
		d: 1.8,
		s: .1,
		rel: 1.2
	}),
	...op(3, {
		r: 3.73,
		l: .2,
		a: .001,
		d: 1,
		s: 0,
		rel: 1
	}),
	...op(4, {
		r: 7.1,
		l: .15,
		a: .001,
		d: .6,
		s: 0,
		rel: .6
	})
}, {
	...op(1, {
		r: 1,
		l: 1,
		v: 0,
		a: .004,
		d: 0,
		s: 1,
		rel: .05
	}),
	...op(2, {
		r: 2,
		l: .7,
		v: 0,
		a: .004,
		d: 0,
		s: 1,
		rel: .05
	}),
	...op(3, {
		r: 3,
		l: .5,
		v: 0,
		a: .004,
		d: 0,
		s: 1,
		rel: .05
	}),
	...op(4, {
		r: 4,
		l: .5,
		v: 0,
		a: .004,
		d: 0,
		s: 1,
		rel: .05
	})
};
synthParamSpecs(PHYSICAL_PARAMS);
2 * Math.max(...GRANULAR_GRAIN_COUNTS);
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
GRANULAR_WINDOWS.map((_, w) => {
	const t = /* @__PURE__ */ new Float32Array(1025);
	for (let i = 0; i <= WINDOW_SIZE; i++) t[i] = windowShape(w, i / WINDOW_SIZE);
	return t;
}).map((t) => {
	let s = 0;
	for (let i = 0; i < WINDOW_SIZE; i++) s += (t[i] + t[i + 1]) / 2;
	return s / WINDOW_SIZE;
});
synthParamSpecs(GRANULAR_PARAMS);
//#endregion
//#region src/lib/synth/drumSynths.ts
var DRUM_SYNTH_TYPES = DRUM_ENGINES;
/** Device names (the instrument menus, the device header, the mixer). */
var DRUM_SYNTH_LABELS = {
	drumKick: "Kick",
	drumSnare: "Snare",
	drumClap: "Clap",
	drumTom: "Tom",
	drumPerc: "Perc",
	drumHat: "Hi-Hat",
	drumCymbal: "Cymbal"
};
var DRUM_SYNTH_PARAM_SPECS = Object.fromEntries(DRUM_ENGINES.map((e) => [e, synthParamSpecs(DRUM_ENGINE_PARAMS[e])]));
DRUM_ENGINES.map((id) => ({
	id,
	label: DRUM_SYNTH_LABELS[id],
	section: "Drum Synths"
}));
//#endregion
//#region src/lib/modular/studioDevice.ts
var MACRO_SPECS = Array.from({ length: 8 }, (_, i) => "macro" + (i + 1)).map((key, i) => ({
	key,
	label: `Macro ${i + 1}`,
	min: 0,
	max: 1,
	step: .001,
	default: 0,
	automation: "audioParam"
}));
[...MACRO_SPECS];
[...MACRO_SPECS];
//#endregion
//#region src/worklets/lib/synth/wavetable.ts
/** Samples per frame. */
var WT_FRAME = 2048;
WT_FRAME / 2;
new Float32Array(WT_FRAME);
new Float32Array(WT_FRAME);
[
	"Basic Shapes",
	"Plucked String",
	"PWM",
	"Vocal",
	"Bell"
].map(() => null);
synthParamSpecs(WAVETABLE_PARAMS);
/** A plain starting point: Osc A alone (a sine at position 0), no warp, no sub, filter open. */
var PLAIN = {
	aTable: 0,
	aPos: 0,
	aWarp: 0,
	aWarpAmt: .5,
	aWarpRes: 1,
	bOn: 0,
	subOn: 0,
	cutoff: 18e3,
	res: 0,
	fEnv: 0,
	fKey: 0,
	aA: .005,
	aD: .6,
	aS: .8,
	aR: .3,
	aVel: 1,
	unison: 1,
	detune: 10,
	spread: .5,
	volume: .6
};
({ ...PLAIN }), { ...PLAIN }, { ...PLAIN }, { ...PLAIN }, { ...PLAIN }, { ...PLAIN }, { ...PLAIN };
LFO_SHAPES.indexOf("Sine"), LFO_SHAPES.indexOf("Triangle"), LFO_SHAPES.indexOf("Square");
//#endregion
//#region src/lib/reverbDesign.ts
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
* Equal-power dry/wet law. The previous linear crossfade (wet=m, dry=1−m) dips ~3 dB in summed
* power at m=0.5 for a decorrelated tail and loses the dry faster than it should. Endpoints are
* identical to the linear law, so mix=0 / mix=1 snapshots are unchanged; mid-range mixes get
* modestly louder (up to ~+2–3.6 dB combined) — intentional.
*/
function mixLaw(mix) {
	const m = Math.min(1, Math.max(0, mix));
	return {
		wet: Math.sin(m * Math.PI / 2),
		dry: Math.cos(m * Math.PI / 2)
	};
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
hilbertFirTaps(31);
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
/** `x` when finite, else `0`. C: `isfinite(x) ? x : 0.0`. */
function portableFinite(value) {
	return Number.isFinite(value) ? value : 0;
}
/**
* Quantize to the nearest `float32`. C: `(double)(float)x`.
*
* Two distinct jobs, both deliberate. Rendered output goes through it because the shipped
* processors write into `Float32Array` outputs and the harness compares `Float32` samples. The
* dynamics lookahead ring goes through it because the shipped ring *was* a `Float32Array`; see the
* module doc.
*/
function roundToFloat32(value) {
	return Math.fround(value);
}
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
var clamp$3 = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
var finiteOr = (value, fallback) => Number.isFinite(value) ? value : fallback;
var dbGain = (db) => Math.pow(10, db / 20);
/** One-pole smoothing coefficient for a corner at `hz`. Design plane: `exp` runs once. */
var onePoleCoeff = (hz, sampleRate) => 1 - Math.exp(-2 * Math.PI * hz / sampleRate);
/**
* Envelope coefficient for a time constant in seconds. Design plane.
*
* `seconds <= 0` is an INSTANT coefficient, not a very short one — `src/worklets/lib/dsp.ts`'s
* `onePoleCoeff` returns 0 there, and the gate's Attack has 0 in its authored range. Clamping to
* 1e-5 instead gave 0.1245 at 48 kHz, which is a 200 microsecond attack where the device has none.
*/
var timeCoeff = (seconds, sampleRate) => seconds <= 0 ? 0 : Math.exp(-1 / (Math.max(1e-5, seconds) * sampleRate));
var UTILITY_GAIN = 0;
var UTILITY_PAN_L = 1;
var UTILITY_PAN_R = 2;
var UTILITY_WIDTH = 3;
var UTILITY_MODE = 4;
var UTILITY_INVERT_L = 5;
var UTILITY_INVERT_R = 6;
var UTILITY_BASS_MONO = 7;
var UTILITY_LOW_COEFF = 8;
function designUtility(params, sampleRate, coeffs) {
	const pan = clamp$3(finiteOr(params.pan, 0), -1, 1);
	coeffs[UTILITY_GAIN] = dbGain(finiteOr(params.gain, 0));
	coeffs[UTILITY_PAN_L] = pan >= 1 ? 0 : pan > 0 ? Math.cos(pan * Math.PI * .5) : 1;
	coeffs[UTILITY_PAN_R] = pan <= -1 ? 0 : pan < 0 ? Math.cos(-pan * Math.PI * .5) : 1;
	coeffs[UTILITY_WIDTH] = clamp$3(finiteOr(params.width, 1), 0, 2);
	coeffs[UTILITY_MODE] = Math.round(clamp$3(finiteOr(params.channel, 0), 0, 4));
	coeffs[UTILITY_INVERT_L] = finiteOr(params.invertL, 0) >= .5 ? -1 : 1;
	coeffs[UTILITY_INVERT_R] = finiteOr(params.invertR, 0) >= .5 ? -1 : 1;
	coeffs[UTILITY_BASS_MONO] = finiteOr(params.bassMono, 0) >= .5 ? 1 : 0;
	coeffs[UTILITY_LOW_COEFF] = onePoleCoeff(clamp$3(finiteOr(params.bassMonoFreq, 120), 60, 400), sampleRate);
}
/**
* Gain, pan, width, channel routing, polarity, bass-mono, and the peak meters.
*
* `meters` receives the block peak per channel and is explicitly *not* state: I8.1b measured that
* capturing a block-scoped meter scores a processor `non-equivalent` across two executors whose
* audio is identical, because their last blocks are different lengths.
*/
function processUtility(coeffs, state, inL, inR, outL, outR, meters, frameCount) {
	const gain = coeffs[UTILITY_GAIN];
	const panL = coeffs[UTILITY_PAN_L];
	const panR = coeffs[UTILITY_PAN_R];
	const width = coeffs[UTILITY_WIDTH];
	const mode = coeffs[UTILITY_MODE];
	const invertL = coeffs[UTILITY_INVERT_L];
	const invertR = coeffs[UTILITY_INVERT_R];
	const bassMono = coeffs[UTILITY_BASS_MONO];
	const lowCoeff = coeffs[UTILITY_LOW_COEFF];
	let lowL = state[0];
	let lowR = state[1];
	let peakL = 0;
	let peakR = 0;
	for (let frame = 0; frame < frameCount; frame++) {
		const rawL = portableFinite(inL[frame]);
		const rawR = portableFinite(inR[frame]);
		let l = mode === 1 ? (rawL + rawR) * .5 : mode === 2 ? rawL : mode === 3 ? rawR : mode === 4 ? rawR : rawL;
		let r = mode === 1 ? l : mode === 2 ? rawL : mode === 3 ? rawR : mode === 4 ? rawL : rawR;
		l *= invertL;
		r *= invertR;
		if (bassMono === 1) {
			lowL += (l - lowL) * lowCoeff;
			lowR += (r - lowR) * lowCoeff;
			const monoLow = (lowL + lowR) * .5;
			l = l - lowL + monoLow;
			r = r - lowR + monoLow;
		}
		const mid = (l + r) * .5;
		const side = (l - r) * .5 * width;
		l = (mid + side) * gain * panL;
		r = (mid - side) * gain * panR;
		outL[frame] = roundToFloat32(l) || 0;
		outR[frame] = roundToFloat32(r) || 0;
		const magnitudeL = Math.abs(l);
		const magnitudeR = Math.abs(r);
		if (magnitudeL > peakL) peakL = magnitudeL;
		if (magnitudeR > peakR) peakR = magnitudeR;
	}
	state[0] = lowL;
	state[1] = lowR;
	meters[0] = peakL;
	meters[1] = peakR;
}
var DYNAMICS_TYPE = 0;
var DYNAMICS_IN_GAIN = 1;
var DYNAMICS_MAKEUP = 2;
var DYNAMICS_MIX = 3;
var DYNAMICS_THRESHOLD = 4;
var DYNAMICS_ATTACK = 5;
var DYNAMICS_RELEASE = 6;
var DYNAMICS_RATIO = 7;
var DYNAMICS_KNEE = 8;
var DYNAMICS_RANGE = 9;
var DYNAMICS_HOLD_FRAMES = 10;
var DYNAMICS_LATENCY = 11;
/** The gain the DETECTOR key sees. The live wrapper puts input gain on a node ahead of the
*  worklet, so an internal key is scaled by it and an external sidechain key is not. */
var DYNAMICS_KEY_GAIN = 12;
/** `dbGain(ceiling)`, so the limiter can skip the per-sample log when nothing is over. */
var DYNAMICS_CEILING_LINEAR = 13;
function dynamicsTypeCode(type) {
	if (type === "gate") return 1;
	if (type === "limiter") return 2;
	return 0;
}
function designDynamics(type, params, sampleRate, latencyFrames, coeffs) {
	const code = dynamicsTypeCode(type);
	coeffs[DYNAMICS_TYPE] = code;
	const param = (value, fallback, minimum, maximum) => clamp$3(Math.fround(finiteOr(value, fallback)), Math.fround(minimum), Math.fround(maximum));
	const gate = code === 1;
	const limiter = code === 2;
	coeffs[DYNAMICS_IN_GAIN] = limiter ? dbGain(param(params.inputGain, 0, 0, 24)) : Math.fround(dbGain(param(params.inputGain, 0, -34e37, 34e37)));
	coeffs[DYNAMICS_MAKEUP] = dbGain(param(params.makeup, 0, -20, 20));
	coeffs[DYNAMICS_MIX] = limiter ? 1 : param(params.mix, 1, 0, 1);
	coeffs[DYNAMICS_THRESHOLD] = limiter ? param(params.ceiling, -.3, -12, 0) : param(params.threshold, gate ? -40 : -24, gate ? -80 : -60, 0);
	coeffs[DYNAMICS_ATTACK] = timeCoeff(param(params.attack, gate ? .002 : .003, 0, gate ? .1 : .2), sampleRate);
	coeffs[DYNAMICS_RELEASE] = timeCoeff(limiter ? param(params.release, .1, .01, 1) : gate ? param(params.release, .25, .005, 2) : param(params.release, .25, .001, 1), sampleRate);
	coeffs[DYNAMICS_RATIO] = param(params.ratio, 4, 1, 20);
	coeffs[DYNAMICS_KNEE] = param(params.knee, 30, 0, 40);
	coeffs[DYNAMICS_RANGE] = param(params.range, 60, 0, 80);
	coeffs[DYNAMICS_HOLD_FRAMES] = Math.round(param(params.hold, .05, 0, .5) * sampleRate);
	coeffs[DYNAMICS_LATENCY] = latencyFrames;
	coeffs[DYNAMICS_KEY_GAIN] = finiteOr(params.scExternal, 0) >= .5 ? 1 : coeffs[DYNAMICS_IN_GAIN];
	coeffs[DYNAMICS_CEILING_LINEAR] = dbGain(coeffs[DYNAMICS_THRESHOLD]);
}
/**
* Compressor / gate / limiter over a shared detector, envelope and lookahead line.
*
* The key buffers arrive as arguments because whether the sidechain is external is a *per-block*
* fact (the bus may be absent on a given block) while everything in `coeffs` is fixed at prepare
* time. The adapter picks them; the kernel never inspects a bus.
*
* State layout, unchanged from the shipped processor so I8.1b's recorded slot counts and mutation
* sets still hold: `[0]` ring cursor, `[1]` detector envelope in dB, `[2]` gate hold counter, then
* `latency` frames of left ring followed by `latency` frames of right ring. Ring writes go through
* {@link roundToFloat32} — see the module doc on why that quantization is kept.
*/
function processDynamics(coeffs, state, inL, inR, keyL, keyR, outL, outR, frameCount) {
	const type = coeffs[DYNAMICS_TYPE];
	const inGain = coeffs[DYNAMICS_IN_GAIN];
	const makeup = coeffs[DYNAMICS_MAKEUP];
	const mix = coeffs[DYNAMICS_MIX];
	const threshold = coeffs[DYNAMICS_THRESHOLD];
	const attack = coeffs[DYNAMICS_ATTACK];
	const release = coeffs[DYNAMICS_RELEASE];
	const ratio = coeffs[DYNAMICS_RATIO];
	const knee = coeffs[DYNAMICS_KNEE];
	const range = coeffs[DYNAMICS_RANGE];
	const holdReload = coeffs[DYNAMICS_HOLD_FRAMES];
	const latency = coeffs[DYNAMICS_LATENCY];
	const keyGain = coeffs[DYNAMICS_KEY_GAIN];
	const ceilingLinear = coeffs[DYNAMICS_CEILING_LINEAR];
	const ringBase = 7;
	let position = state[0];
	let envelopeDb = state[1];
	let holdFrames = state[2];
	let previous1L = state[3];
	let previous2L = state[4];
	let previous1R = state[5];
	let previous2R = state[6];
	for (let frame = 0; frame < frameCount; frame++) {
		const rawL = portableFinite(inL[frame]);
		const rawR = portableFinite(inR[frame]);
		const sourceL = type === 2 ? rawL * inGain : roundToFloat32(rawL * inGain);
		const sourceR = type === 2 ? rawR * inGain : roundToFloat32(rawR * inGain);
		const keyLevelL = Math.abs(roundToFloat32(portableFinite(keyL[frame]) * keyGain));
		const keyLevelR = Math.abs(roundToFloat32(portableFinite(keyR[frame]) * keyGain));
		const detectorDb = 20 * Math.log10(Math.max(1e-7, keyLevelL > keyLevelR ? keyLevelL : keyLevelR));
		let targetDb = 0;
		if (type === 0) targetDb = Math.max(0, gainReductionDbScalar(detectorDb, threshold, ratio, knee));
		else if (type === 1) {
			if (detectorDb >= threshold) holdFrames = holdReload;
			else if (holdFrames > 0) holdFrames--;
			else targetDb = Math.min(range, Math.max(0, (threshold - detectorDb) * (ratio - 1)));
		} else {
			const midL = (6 * previous1L + 3 * rawL - previous2L) * .125;
			const midR = (6 * previous1R + 3 * rawR - previous2R) * .125;
			previous2L = previous1L;
			previous1L = rawL;
			previous2R = previous1R;
			previous1R = rawR;
			const magnitudeMidL = Math.abs(midL);
			const magnitudeMidR = Math.abs(midR);
			const magnitudeL = Math.abs(rawL);
			const magnitudeR = Math.abs(rawR);
			const peakL = (magnitudeMidL > magnitudeL ? magnitudeMidL : magnitudeL) * inGain;
			const peakR = (magnitudeMidR > magnitudeR ? magnitudeMidR : magnitudeR) * inGain;
			const peak = peakL > peakR ? peakL : peakR;
			targetDb = peak > ceilingLinear ? 20 * Math.log10(Math.max(1e-7, peak)) - threshold : 0;
		}
		if (type === 2) {
			if (targetDb >= envelopeDb) {
				envelopeDb = targetDb;
				holdFrames = latency;
			} else if (holdFrames > 0) holdFrames--;
			else {
				envelopeDb = targetDb + (envelopeDb - targetDb) * release;
				if (targetDb === 0 && envelopeDb < 1e-4) envelopeDb = 0;
			}
		} else {
			const coeff = type === 1 ? targetDb < envelopeDb ? attack : release : targetDb > envelopeDb ? attack : release;
			envelopeDb = targetDb + (envelopeDb - targetDb) * coeff;
			if (type === 1 && targetDb === 0 && envelopeDb < 1e-4) envelopeDb = 0;
		}
		const reduction = Math.pow(10, -envelopeDb / 20);
		let delayedL = sourceL;
		let delayedR = sourceR;
		if (latency > 0) {
			delayedL = state[ringBase + position];
			delayedR = state[ringBase + latency + position];
			state[ringBase + position] = roundToFloat32(sourceL);
			state[ringBase + latency + position] = roundToFloat32(sourceR);
			position++;
			if (position === latency) position = 0;
		}
		const blend = 1 - mix + reduction * makeup * mix;
		outL[frame] = roundToFloat32(delayedL * blend) || 0;
		outR[frame] = roundToFloat32(delayedR * blend) || 0;
	}
	state[0] = position;
	state[1] = envelopeDb;
	state[2] = holdFrames;
	state[3] = previous1L;
	state[4] = previous2L;
	state[5] = previous1R;
	state[6] = previous2R;
}
/** Relative size at which {@link besselI0}'s series has stopped contributing to a `float64`. */
var BESSEL_SERIES_EPSILON = 1e-18;
/** Modified Bessel function of the first kind, order 0. Design plane; the series is truncated on
*  relative magnitude rather than a fixed term count so the tail cannot silently matter. */
function besselI0(value) {
	let sum = 1;
	let term = 1;
	for (let k = 1; k < 80; k++) {
		const half = value / (2 * k);
		term *= half * half;
		sum += term;
		if (term < sum * BESSEL_SERIES_EPSILON) break;
	}
	return sum;
}
/**
* Both stages' taps, written at `base`: `TAPS` interpolator taps then `TAPS` decimator taps.
*
* Split out of {@link designOversampler} by I8.26 so the live worklet, the compiled `saturator` and
* I8.21's standalone kernel all design **one** tap set from one function rather than three spellings
* of a Kaiser window. `base` rather than a fixed slot because the three carry different coefficient
* layouts around the same taps.
*
* Design plane: `Math.sin`, `Math.sqrt` and a Bessel series, none of which the process plane may
* call. The taps travel to the C build and to a native island already designed.
*/
function designOversamplerTaps(coeffs, base) {
	const middle = 64;
	const cutoff = .5 / 4;
	const shape = besselI0(8);
	const raw = /* @__PURE__ */ new Float64Array(129);
	let sum = 0;
	for (let index = 0; index < 129; index++) {
		const offset = index - middle;
		const sinc = offset === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset);
		const ratio = offset / middle;
		const window = besselI0(8 * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / shape;
		raw[index] = sinc * window;
		sum += raw[index];
	}
	for (let index = 0; index < 129; index++) {
		const normalized = raw[index] / sum;
		coeffs[base + index] = normalized * 4;
		coeffs[base + 129 + index] = normalized;
	}
}
/**
* I8.25 — the compiled `saturator`, rebuilt as a model of the device rather than a sketch of it.
*
* ## What this replaced, and why
*
* I8.20 decomposed the live `buildSaturator` against the compiled kernel and found **eight**
* mechanisms; I8.21 named a ninth. Seven of the eight said the LIVE side was right, and the old
* 38-line kernel modelled none of them: it divided by `max(1, driveGain * 0.5)` where the device
* divides by `saturate(driveGain, character)`, it carried a Tube curve asymmetric the opposite way
* round, it had no DC blocker, its tone stage was a 1.5 kHz one-pole tilt against the device's
* 3 kHz `highshelf` biquad, its crossover was one one-pole against a complementary LR4, and its
* dynamic drive was an instantaneous per-sample dB offset against a rectified 16 Hz envelope
* driving a linear pre-gain. The ninth is the one nothing modelled at all: the shaper is a
* **1,024-point curve LUT** read with the browser's own linear interpolation and clamping, not a
* closed-form transfer function.
*
* All eight of those are fixed here. The **eighth mechanism was the one I8.25 deliberately left**:
* the live `WaveShaperNode` ran `oversample = '4x'`, which is Chrome's private 4x FIR pair — 192
* frames of undeclared linear-phase latency and a response that is not transparent even to an
* identity curve. Nothing in this repository can reproduce it, so that kernel shaped at the base
* rate and the family stayed refused for exactly that one reason.
*
* **I8.26 closed it from the other end.** The live device stopped running Chrome's filter: its
* shaper is now `src/worklets/saturator-shaper.worklet.ts`, which calls
* {@link portableOversampledCurveShape} — the same exported function {@link
* portableSaturationChannel} calls, over the same taps from {@link designOversamplerTaps} — and its
* {@link OVERSAMPLER_LATENCY_FRAMES} of group delay are declared on both sides in one commit, in
* `EffectNode.latencySamples` and in `effectCapabilities`. Declaring on one side alone is I8.16's
* `sampleDelay` defect and is why I8.21 shipped the oversampler unwired.
*
* The family is `float-equivalent` as a result: 12 of its 14 golden cases moved from
* `non-equivalent`, worst peak error 4.768e-7 against §17.3's 1e-5, and the two that did not move
* were already bit-exact because their wet path is closed. What is left is one float32 ULP between a
* native `BiquadFilterNode` and this file's own cookbook, which is what the class exists for.
*
* ## The live graph this models, node for node
*
* ```text
*   input --+-- sfDry ------------------------------+-- driveMod -- shaper -- dcBlock --+
*           |                                       |    (gain = 1 + envelope)          |
*           +-- sfHp1 -- sfHp2 -- sfHi -------------+                                   |
*           |                                                                       shapeSum
*           +-- sfLp1 -- sfLp2 -- sfLow ----------------------------------------------+ |
*           |                                                                           |
*           +-- keyHp -- keyLp -- rect -- envLP -- modGain --> driveMod.gain           tone
*           |                                                                           |
*           +-- dry (1 - mix) ----------------> output <-- makeup <-- wet (mix) --------+
* ```
*
* Every arrow in that diagram is a float32 buffer, so every stage's output is rounded to float32
* before the next stage reads it — {@link roundToFloat32} appears once per node, not decoratively.
* The biquads keep their `float64` delay elements across that rounding, which is what Chrome's own
* `Biquad::Process` does: a `double` recurrence with a `float` destination.
*
* ## What was measured before any of it was written
*
* Three properties of Chrome this model depends on, each measured in Google Chrome 151.0.7922.174
* rather than read out of a specification:
*
* 1. **The biquads.** `biquadCoeffs` plus this file's DF2T recurrence, rounded to float32, agrees
*    with a real `BiquadFilterNode` to **at most one float32 ULP** on all seven filters this device
*    uses (worst 5.96e-8 on a unit-scale signal; 4.77e-7 on the +12 dB shelf, whose output is
*    larger). That is what makes it legitimate to model a native node with this repository's own
*    cookbook — and it settles two conventions the code assumes: `Q` really is in **dB** for
*    `lowpass`/`highpass`, and a shelf really does ignore `Q`.
* 2. **The curve lookup.** Chrome interpolates as `v1 + f * (v2 - v1)`, **not** as
*    `(1 - f) * v1 + f * v2`. The two are algebraically identical and differ in the last float32
*    bit; written the second way this lookup mismatched a real `WaveShaperNode` on 1,262 of 8,192
*    samples, and written the first way it is **bit-exact, 0 of 8,192**, on curves at drive 0,
*    drive 36 and Tube.
* 3. **The `AudioParam` down-mix.** A stereo signal driving `driveMod.gain` reaches it as
*    `0.5 * (L + R)`, not as its left channel. Probed directly: `(L=1, R=0)` and `(L=0, R=1)` both
*    produce a gain of exactly **0.5**. The Web Audio specification gives an `AudioParam` input
*    `channelInterpretation: "discrete"`, which would have meant "take the left channel"; Chrome
*    speaker-down-mixes. The model follows the measurement.
*
* ## Two spellings of the transfer curve, and the test that keeps them one
*
* {@link designSaturationCurve} re-spells `audioEffects.saturate` and its `saturatorCurve` rather
* than importing them, because `audioEffects.ts` is a 700 KB main-thread module and importing a
* *value* from it would pull it into every shipped worklet that touches this file. `portableDsp.test.ts`
* asserts the two agree **bit-for-bit** over a grid of drives and characters, so the duplication
* cannot drift silently.
*/
/**
* Points in the shipped `saturatorCurve` — the ninth mechanism, and the reason there is a table
* here at all. The live device does not evaluate `tanh` per sample; it evaluates a 1,024-point
* sampling of it and interpolates. At 36 dB of drive the curve's useful range is compressed into a
* handful of entries and that interpolation is a real part of the sound.
*/
var SATURATION_CURVE_POINTS = 1024;
var SATURATION_MIX = 0;
var SATURATION_DRY = 1;
var SATURATION_OUTPUT = 2;
var SATURATION_SPLIT_ON = 3;
var SATURATION_MOD_GAIN = 4;
var SATURATION_COEFF_CROSS_HP = 5;
var SATURATION_COEFF_CROSS_LP = 10;
var SATURATION_COEFF_DC = 15;
var SATURATION_COEFF_TONE = 20;
var SATURATION_COEFF_KEY_HP = 25;
var SATURATION_COEFF_KEY_LP = 30;
var SATURATION_COEFF_ENV = 35;
/** The shaper's 1,024-point curve. */
var SATURATION_CURVE_BASE = 40;
/** The rectifier's 256-point curve. */
var SATURATION_RECT_BASE = 1064;
/**
* I8.26 — the owned oversampler's taps: `OVERSAMPLER_TAPS` interpolator then as many decimator.
* Shared by both channels, because both run the same filter.
*/
var SATURATION_OVERSAMPLER_TAP_BASE = 1320;
/** Coefficient slots for {@link processSaturation}. */
var SATURATION_COEFF_SLOTS = 1578;
var SATURATION_STAGE_CROSS_HP1 = 0;
var SATURATION_STAGE_CROSS_HP2 = 2;
var SATURATION_STAGE_CROSS_LP1 = 4;
var SATURATION_STAGE_CROSS_LP2 = 6;
var SATURATION_STAGE_DC = 8;
var SATURATION_STAGE_TONE = 10;
var SATURATION_STAGE_KEY_HP = 12;
var SATURATION_STAGE_KEY_LP = 14;
var SATURATION_STAGE_ENV = 16;
/** I8.26 — where this channel's oversampler keeps its two cursors and two rings. */
var SATURATION_STAGE_OVERSAMPLER = 18;
/** `buildSaturator`'s DC blocker corner: a ~10 Hz Butterworth highpass after the shaper. */
var SATURATION_DC_HZ = 10;
/** The tone stage: a `highshelf` at 3 kHz whose gain is the authored `tone`, in dB. */
var SATURATION_TONE_HZ = 3e3;
/** The dynamic-drive envelope: a `lowpass` biquad at 16 Hz on the rectified key. */
var SATURATION_ENV_HZ = 16;
/** `modGain.gain = clamp(scAmount, 0, 1) * 4` — up to +4x extra pre-gain at a full envelope. */
var SATURATION_DYNAMIC_SCALE = 4;
/**
* The linear Butterworth `Q` every cut section in `buildSaturator` is built at, as the **dB** value
* the live `BiquadFilterNode` is actually given.
*
* `cutSectionQDb(Math.SQRT1_2)` in `audioEffects.ts`, and the dB round trip is not free: the value
* reaches the node through an `AudioParam`, so it is stored as float32 and the browser recovers
* `10 ** (Q_f32 / 20)`, which is not exactly `1 / sqrt(2)`. Doing the same here is the discipline
* I8.18 recorded as mechanism P.
*/
var SATURATION_BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
/** `BiquadFilterNode.Q` defaults to 1 and the envelope lowpass never sets it. In dB. */
var SATURATION_DEFAULT_Q_DB = 1;
/** A `lowpass`/`highpass` `AudioParam` Q, in the dB units the node interprets, as a linear Q. */
var cutQLinear = (qDb) => Math.pow(10, Math.fround(qDb) / 20);
/**
* `audioEffects.saturate`, re-spelled for the design plane. See the section doc for why it is not
* imported, and `portableDsp.test.ts` for the assertion that keeps the two identical.
*
* `character | 0` rather than `Math.round(clamp(...))` is itself one of the fixes: the live device
* truncates and lets anything outside 0..2 fall through to Tape, where the old compiled model
* rounded and clamped — so an authored 1.4 was a hard clip on one side and a `tanh` on the other.
*/
function saturateLive(sample, character) {
	switch (character | 0) {
		case 1: return Math.max(-1, Math.min(1, sample));
		case 2: return sample < 0 ? Math.tanh(sample) : Math.tanh(sample * 1.6) / Math.tanh(1.6);
		default: return Math.tanh(sample);
	}
}
/**
* The shipped `saturatorCurve(driveDb, character)`, written into `coeffs` from `base`.
*
* Two things about it are load-bearing and neither is obvious. The **normaliser** is
* `saturate(driveGain, character)` — the transfer function evaluated at the drive itself, which
* saturates towards 1 — where the old kernel divided by `max(1, driveGain * 0.5)`, which grows
* without bound: at the catalog maximum of 36 dB those two are 1.0 and 31.5, a 30 dB level error
* (mechanism S2). And the device's curve is a `Float32Array`, so every entry is rounded to float32
* here; a float64 table would be a different filter in the last bits of every rendered sample.
*/
function designSaturationCurve(driveDb, character, coeffs, base) {
	const drive = dbGain(driveDb);
	const norm = saturateLive(drive, character) || 1;
	for (let index = 0; index < SATURATION_CURVE_POINTS; index++) {
		const x = index / 1023 * 2 - 1;
		coeffs[base + index] = Math.fround(saturateLive(x * drive, character) / norm);
	}
}
/** Write one RBJ section's five coefficients at `base`. Design plane; `biquadCoeffs` is the cookbook. */
function designSaturationBiquad(coeffs, base, type, freq, qLinear, gainDb, sampleRate) {
	const section = biquadCoeffs(type, freq, qLinear, gainDb, sampleRate);
	coeffs[base] = section.b0;
	coeffs[base + 1] = section.b1;
	coeffs[base + 2] = section.b2;
	coeffs[base + 3] = section.a1;
	coeffs[base + 4] = section.a2;
}
function designSaturation(params, sampleRate, coeffs) {
	const mix = clamp$3(finiteOr(params.mix, 1), 0, 1);
	coeffs[SATURATION_MIX] = Math.fround(mix);
	coeffs[SATURATION_DRY] = Math.fround(1 - mix);
	coeffs[SATURATION_OUTPUT] = Math.fround(dbGain(finiteOr(params.output, 0)));
	coeffs[SATURATION_MOD_GAIN] = Math.fround(clamp$3(finiteOr(params.scAmount, 0), 0, 1) * SATURATION_DYNAMIC_SCALE);
	const split = clamp$3(finiteOr(params.splitFreq, 0), 0, 500);
	coeffs[SATURATION_SPLIT_ON] = split >= 80 ? 1 : 0;
	const splitHz = Math.fround(clamp$3(split, 80, 500));
	const butterworth = cutQLinear(SATURATION_BUTTERWORTH_Q_DB);
	designSaturationBiquad(coeffs, SATURATION_COEFF_CROSS_HP, "highpass", splitHz, butterworth, 0, sampleRate);
	designSaturationBiquad(coeffs, SATURATION_COEFF_CROSS_LP, "lowpass", splitHz, butterworth, 0, sampleRate);
	designSaturationBiquad(coeffs, SATURATION_COEFF_DC, "highpass", SATURATION_DC_HZ, butterworth, 0, sampleRate);
	designSaturationBiquad(coeffs, SATURATION_COEFF_TONE, "highshelf", SATURATION_TONE_HZ, 1, Math.fround(finiteOr(params.tone, 0)), sampleRate);
	designSaturationBiquad(coeffs, SATURATION_COEFF_KEY_HP, "highpass", Math.fround(clamp$3(finiteOr(params.scKeyHp, 20), 20, 2e3)), butterworth, 0, sampleRate);
	designSaturationBiquad(coeffs, SATURATION_COEFF_KEY_LP, "lowpass", Math.fround(clamp$3(finiteOr(params.scKeyLp, 2e4), 1e3, 2e4)), butterworth, 0, sampleRate);
	designSaturationBiquad(coeffs, SATURATION_COEFF_ENV, "lowpass", SATURATION_ENV_HZ, cutQLinear(SATURATION_DEFAULT_Q_DB), 0, sampleRate);
	designSaturationCurve(finiteOr(params.drive, 6), finiteOr(params.character, 0), coeffs, SATURATION_CURVE_BASE);
	for (let index = 0; index < 256; index++) {
		const x = index / 255 * 2 - 1;
		coeffs[SATURATION_RECT_BASE + index] = Math.fround(Math.abs(x));
	}
	designOversamplerTaps(coeffs, SATURATION_OVERSAMPLER_TAP_BASE);
}
/**
* One Direct-Form-II-Transposed biquad section over flat coefficient and state slots.
*
* Returns the **unrounded** `float64` output on purpose. Chrome's `Biquad::Process` carries its
* recurrence in `double` and stores only the destination sample as `float`, so a caller that is
* crossing a node boundary rounds the return value and a caller that is not, does not.
*/
function portableBiquad(coeffs, coeffBase, state, stateBase, sample) {
	const b0 = coeffs[coeffBase];
	const b1 = coeffs[coeffBase + 1];
	const b2 = coeffs[coeffBase + 2];
	const a1 = coeffs[coeffBase + 3];
	const a2 = coeffs[coeffBase + 4];
	const y = b0 * sample + state[stateBase];
	state[stateBase] = b1 * sample - a1 * y + state[stateBase + 1];
	state[stateBase + 1] = b2 * sample - a2 * y;
	return y;
}
/**
* A `WaveShaperNode` curve read the way Chrome reads it.
*
* The whole computation is float32, index included, because the browser's is: the input arrives in
* a float32 bus and `WaveShaperDSPKernel` computes `0.5f * (input + 1) * (length - 1)` in `float`.
* An out-of-range input **clamps to an end entry** rather than extrapolating, which is what keeps a
* saturator bounded when its pre-gain pushes past +/-1.
*
* The interpolation is written `v1 + f * (v2 - v1)` rather than the specification's own
* `(1 - f) * v1 + f * v2`. That is not a stylistic choice: the two differ in the last float32 bit,
* and only the first is what Chrome computes — measured at 0 of 8,192 samples against 1,262 of
* 8,192 for the second form.
*/
function portableCurveLookup(coeffs, base, points, sample) {
	const scaled = roundToFloat32(roundToFloat32(roundToFloat32(sample + 1) * .5) * (points - 1));
	if (scaled < 0) return coeffs[base];
	if (scaled >= points - 1) return coeffs[base + points - 1];
	const index = scaled | 0;
	const fraction = roundToFloat32(scaled - index);
	const low = coeffs[base + index];
	return roundToFloat32(low + roundToFloat32(fraction * roundToFloat32(coeffs[base + index + 1] - low)));
}
/**
* I8.26 — one input frame through the owned 4x oversampler around a curve table.
*
* This is the function that **both sides of the saturator run**: the compiled
* {@link portableSaturationChannel} calls it, and so does `src/worklets/saturator.worklet.ts`, which
* is the node the live `buildSaturator` now puts where a `WaveShaperNode` with `oversample = '4x'`
* used to be. Not two implementations argued equal — one function, two callers, with the tap set
* designed once by {@link designOversamplerTaps}. That is what §17.3's "one DSP source or one
* rigorously equivalent implementation" asks for, taken literally.
*
* Per sample rather than per block, because the live graph's pre-gain (`driveMod`) is applied at the
* base rate one frame at a time and the compiled kernel is written the same way. `tapBase` and
* `curveBase` are explicit because the three coefficient layouts that carry these taps —
* {@link designOversampler}'s, the saturation block's and the worklet's — put them at different
* slots.
*
* Three float32 roundings, each a real buffer in the graph being modelled and none decorative:
*
*  1. the interpolator's output, which is the oversampled bus a shaper reads;
*  2. the shaped value, rounded inside {@link portableCurveLookup} because a `WaveShaperNode`'s
*     curve is a `Float32Array`; and
*  3. the decimator's output, which is the node's own output bus.
*
* The decimated sample is emitted at **phase 0**, which is what makes the pair's delay
* `TAPS - 1` samples at 4x and therefore {@link OVERSAMPLER_LATENCY_FRAMES} base-rate frames
* exactly. Unlike I8.21's {@link processOversampledChannel} this does **not** normalise `-0` to
* `+0`: a `WaveShaperNode` does not, and the normalisation belongs at the device's output, where
* {@link processSaturation} still does it.
*/
function portableOversampledCurveShape(coeffs, tapBase, curveBase, curvePoints, state, stateOffset, sample) {
	const historyBase = stateOffset + 1;
	const ringCursor = stateOffset + 1 + 33;
	const ringBase = ringCursor + 1;
	let historyPos = state[stateOffset];
	let ringPos = state[ringCursor];
	let emitted = 0;
	state[historyBase + historyPos] = portableFinite(sample);
	historyPos = historyPos + 1;
	if (historyPos >= 33) historyPos = 0;
	for (let phase = 0; phase < 4; phase++) {
		let upsampled = 0;
		let read = historyPos - 1;
		for (let k = 0; k < 33; k++) {
			if (read < 0) read = 32;
			const tap = phase + k * 4;
			if (tap < 129) upsampled += coeffs[tapBase + tap] * state[historyBase + read];
			read = read - 1;
		}
		state[ringBase + ringPos] = portableCurveLookup(coeffs, curveBase, curvePoints, roundToFloat32(upsampled));
		ringPos = ringPos + 1;
		if (ringPos >= 129) ringPos = 0;
		if (phase === 0) {
			let decimated = 0;
			let back = ringPos - 1;
			for (let j = 0; j < 129; j++) {
				if (back < 0) back = 128;
				decimated += coeffs[tapBase + 129 + j] * state[ringBase + back];
				back = back - 1;
			}
			emitted = roundToFloat32(decimated);
		}
	}
	state[stateOffset] = historyPos;
	state[ringCursor] = ringPos;
	return emitted;
}
/**
* One channel of the key detector: key HP, key LP, the rectifier's own curve, the 16 Hz envelope.
*
* Split out because both channels' envelopes have to exist before either channel's audio path can
* run — `modGain` feeds a single `AudioParam`, and Chrome down-mixes a stereo signal into one as
* `0.5 * (L + R)` (measured; see the section doc). A per-channel envelope would be a different
* device, and an envelope taken from the left channel alone would be a different device again.
*/
function portableSaturationEnvelope(coeffs, state, stateOffset, key) {
	const highpassed = roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_KEY_HP, state, stateOffset + SATURATION_STAGE_KEY_HP, key));
	const rectified = portableCurveLookup(coeffs, SATURATION_RECT_BASE, 256, roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_KEY_LP, state, stateOffset + SATURATION_STAGE_KEY_LP, highpassed)));
	return roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_ENV, state, stateOffset + SATURATION_STAGE_ENV, rectified));
}
/**
* One channel of the audio path, at a pre-gain the caller has already resolved.
*
* `driveGain` is the `driveMod` node's computed gain — `1 + envelope` — and is a scalar rather than
* a per-channel value because the live device has exactly one `driveMod.gain` `AudioParam`.
*/
function portableSaturationChannel(coeffs, state, stateOffset, dry, driveGain, splitOn) {
	const highFirst = roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_CROSS_HP, state, stateOffset + SATURATION_STAGE_CROSS_HP1, dry));
	const highLane = roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_CROSS_HP, state, stateOffset + SATURATION_STAGE_CROSS_HP2, highFirst));
	const lowFirst = roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_CROSS_LP, state, stateOffset + SATURATION_STAGE_CROSS_LP1, dry));
	const lowLane = roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_CROSS_LP, state, stateOffset + SATURATION_STAGE_CROSS_LP2, lowFirst));
	const driven = roundToFloat32((splitOn === 1 ? highLane : dry) * driveGain);
	const shaped = portableOversampledCurveShape(coeffs, SATURATION_OVERSAMPLER_TAP_BASE, SATURATION_CURVE_BASE, SATURATION_CURVE_POINTS, state, stateOffset + SATURATION_STAGE_OVERSAMPLER, driven);
	const summed = roundToFloat32(roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_DC, state, stateOffset + SATURATION_STAGE_DC, shaped)) + (splitOn === 1 ? lowLane : 0));
	return roundToFloat32(portableBiquad(coeffs, SATURATION_COEFF_TONE, state, stateOffset + SATURATION_STAGE_TONE, summed));
}
function processSaturation(coeffs, state, inL, inR, keyL, keyR, outL, outR, frameCount) {
	const wetGain = coeffs[SATURATION_MIX];
	const dryGain = coeffs[SATURATION_DRY];
	const makeup = coeffs[SATURATION_OUTPUT];
	const splitOn = coeffs[SATURATION_SPLIT_ON];
	const modGain = coeffs[SATURATION_MOD_GAIN];
	for (let frame = 0; frame < frameCount; frame++) {
		const dryL = portableFinite(inL[frame]);
		const dryR = portableFinite(inR[frame]);
		const rawL = portableSaturationEnvelope(coeffs, state, 0, portableFinite(keyL[frame]));
		const rawR = portableSaturationEnvelope(coeffs, state, 182, portableFinite(keyR[frame]));
		const driveGain = roundToFloat32(1 + roundToFloat32((roundToFloat32(rawL * modGain) + roundToFloat32(rawR * modGain)) * .5));
		const wetL = portableSaturationChannel(coeffs, state, 0, dryL, driveGain, splitOn);
		const wetR = portableSaturationChannel(coeffs, state, 182, dryR, driveGain, splitOn);
		const bothL = roundToFloat32(roundToFloat32(wetL * wetGain) * makeup) + roundToFloat32(dryL * dryGain);
		const bothR = roundToFloat32(roundToFloat32(wetR * wetGain) * makeup) + roundToFloat32(dryR * dryGain);
		outL[frame] = roundToFloat32(bothL) || 0;
		outR[frame] = roundToFloat32(bothR) || 0;
	}
}
20 * Math.log10(4);
//#endregion
//#region src/lib/studioEngine/portable/delayLine.ts
/**
* A delay time in seconds, as the frame position both lines are read at.
*
* **The result is float32 on purpose, and the unit is FRAMES on purpose.** The live line's delay
* time reaches the audio thread through an `AudioParam`, and an `AudioParam` is a float: setting
* `0.007` and reading it back inside a worklet gives `0.007000000216066837`, measured in Google
* Chrome 152 at both automation rates. Whatever unit the parameter carries is therefore rounded, so
* the unit decides which delay times survive exactly — and a delay of a whole number of frames is
* the one that has to. In frames, 300 ms at 48 kHz is 14,400 and stays 14,400; in seconds it is
* `fround(0.3) * 48000 = 14400.000572`, which turns every whole-frame delay in the repository into
* a two-tap interpolation of a neighbour it should not be reading at all. The 20 ms cases go the
* same way (`fround(0.02) * 48000 = 959.99998`). Measured, not reasoned about: the seconds form was
* built first and it moved `delay-impulse`, `delay-open-loop-whole-frame` and both `short-impulse`
* cases off their pinned compiled bits.
*
* The compiled kernel calls this with its authored milliseconds divided by 1,000, which is the same
* float64 value `buildDelay` divides, so the two sides round the same number the same way.
*/
function delayLineFrames(delaySeconds, sampleRate) {
	return Math.fround(delaySeconds * sampleRate);
}
/**
* One line's output `delayFrames` back from the write cursor, linearly interpolated.
*
* `delayFrames` may be fractional — this is I8.16's mechanism A1, the half-sample of timing error a
* plain ring pays and the live device does not. `b` is one frame FURTHER back, i.e. the longer
* delay. The caller guarantees `ring.length > Math.floor(delayFrames) + 1`, so the two reads cannot
* alias the slot about to be written.
*/
function readDelayLine(ring, position, delayFrames) {
	const length = ring.length;
	const whole = Math.floor(delayFrames);
	const a = ring[(position - whole + length) % length];
	const fraction = delayFrames - whole;
	if (fraction === 0) return a;
	return a + fraction * (ring[(position - whole - 1 + length) % length] - a);
}
/**
* The ring length a `DelayNode` constructed with `createDelay(maxDelayTime)` actually allocates.
*
* It is not a detail: the read position below is computed at a magnitude near this number, in
* float32, so the buffer length **decides the resolution of the fractional delay**. Two delay nodes
* set to the same `delayTime` at the same rate read at different fractions if their `maxDelayTime`
* differs. Measured, not read out of a specification — see {@link readDelayNode}.
*/
function webAudioDelayBufferFrames(maxDelaySeconds, sampleRate) {
	return Math.ceil(maxDelaySeconds * sampleRate) + 128;
}
/**
* A `DelayNode.delayTime` in seconds, as the frame count the node reads at.
*
* `Math.fround` twice, and the order is the whole content of the function: the parameter is float32
* because every `AudioParam` is, and the product with the sample rate is float32 too. That second
* rounding is what makes every ordinary millisecond delay land on a whole frame —
* `fround(0.02) * 48000` is 959.9999785 but `fround(fround(0.02) * 48000)` is exactly 960, and the
* measured node delays by exactly 960. Contrast {@link delayLineFrames}, which rounds ONCE because
* the delay-line worklet receives frames rather than seconds.
*/
function delayNodeFrames(delaySeconds, sampleRate) {
	return Math.fround(Math.fround(delaySeconds) * sampleRate);
}
/**
* One `DelayNode` output sample, with Chrome's float32 read position.
*
* ## The measurement this exists for
*
* A `DelayNode` set to a fractional delay does not interpolate at the fraction you asked for. Blink
* computes the read position as `writeIndex + bufferLength - desiredDelayFrames` **in float32**, and
* the position's magnitude is that of the buffer — so the fraction is quantized to the float32 ULP
* at that magnitude, which depends on `maxDelayTime` AND on where the write cursor currently is.
*
* Measured in Google Chrome 152.0.7977.66 by putting impulses at four positions of a render and
* reading the two output taps back, at two delay times and two `maxDelayTime`s — 16 of 16 fractions
* reproduced exactly by the arithmetic below:
*
* | `delayTime` | `maxDelayTime` | write index | fraction Chrome used |
* |---|---|---|---|
* | 0.00801 s | 1 s (buffer 48,128) | 384 | 123/256 |
* | 0.00801 s | 0.1 s (buffer 4,928) | 384 | 983/2048 |
* | 0.00801 s | 0.1 s | 4,480 | 123/256 |
* | 0.0123456 s | 1 s | 592 | 151/256 |
*
* A second measurement fixed the ORDER the float32 operations happen in: over a 4,096-frame noise
* render through a delay modulated by the reverb LFO, seven candidate orders were scored against the
* live node at `maxDelayTime` 0.1 s and 1 s, and exactly one reproduced both to 1.19e-7 — one float32
* ULP of the rendered sample. See the code.
*
* The same node, the same delay time, two different fractions — because at write index 4,480 the
* read position is past 8,192 and the ULP doubles. A model that interpolated at the exact fraction
* is wrong by up to half a ULP of the buffer magnitude, which on a noise signal through the reverb
* wet path measured **1.2e-3 peak**, a hundred times §17.3's float-equivalent bound.
*
* ## Why `ring` may be shorter than `bufferFrames`
*
* The quantization depends on the buffer length, but the SAMPLES only go back as far as the longest
* delay the device can ask for. Passing `bufferFrames` separately reproduces the arithmetic without
* allocating (and, in a runtime-state capture, carrying) a 48,128-frame ring for a 20 ms pre-delay.
* `frame` is the absolute frame index; the caller has already written it at `frame % ring.length`.
*/
function readDelayNode(ring, frame, delayFrames, bufferFrames) {
	const write = frame % bufferFrames;
	let readPosition = Math.fround(Math.fround(bufferFrames - delayFrames) + write);
	if (readPosition >= bufferFrames) readPosition -= bufferFrames;
	const index = Math.floor(readPosition);
	const fraction = readPosition - index;
	let wholeDelay = write - index;
	if (wholeDelay < 0) wholeDelay += bufferFrames;
	const length = ring.length;
	const older = ring[((frame - wholeDelay) % length + length) % length];
	if (fraction === 0) return older;
	return older + fraction * (ring[((frame - wholeDelay + 1) % length + length) % length] - older);
}
//#endregion
//#region src/lib/studioEngine/portable/reverbLfo.ts
/** One turn of phase. */
var REVERB_LFO_TWO_PI = 2 * Math.PI;
/**
* `modDepth` (0…1) as the seconds of `delayTime` movement it produces.
*
* float32 because it reaches the audio thread through an `AudioParam`, which is float32 — so the
* compiled kernel must round it the same way or the two sides start from different numbers.
* The 0.005 is `buildReverb`'s "up to ±5 ms of movement".
*/
function reverbModDepthSeconds(modDepth) {
	return Math.fround(Math.max(0, Math.min(1, modDepth)) * .005);
}
/**
* `modRate` in Hz, clamped as the live device clamps it, rounded as an `AudioParam` rounds it.
*
* The clamp is `buildReverb`'s (`clamp(p.modRate ?? 0.4, 0.01, 20)`) and it is what bounds
* {@link reverbLfoPhaseStep} below `REVERB_LFO_TWO_PI`, which is what makes one subtraction enough
* to wrap the phase.
*/
function reverbModRateHz(modRate) {
	return Math.fround(Math.max(.01, Math.min(20, modRate)));
}
/** Radians of phase one frame advances at `frequencyHz`. */
function reverbLfoPhaseStep(frequencyHz, sampleRate) {
	return REVERB_LFO_TWO_PI * frequencyHz / sampleRate;
}
/**
* The phase one frame later, wrapped into `[0, 2*PI)`.
*
* **Accumulated rather than evaluated closed-form, and that is a decision rather than a habit.**
* `sin(2*PI*f*n/sr)` from the absolute frame index is simpler, needs no state at all and is
* skip-proof — but it is only equal to what an `OscillatorNode` does while `f` is CONSTANT. An
* oscillator integrates its frequency, so automating `modRate` moves its phase continuously;
* evaluating the closed form at the new `f` jumps the phase by `2*PI*Δf*t`, which at ten seconds
* and a 0.1 Hz move is a whole cycle of delay time in one frame. `modRate` is an automatable
* parameter in the catalog (`automation: 'audioParam'`), so the accumulator is the faithful model.
*
* With a constant frequency the accumulation differs from the closed form by the rounding of `n`
* additions — about 1e-11 rad over a 32,768-frame render, three orders below the float32 ULP of the
* modulation it scales. That is irrelevant to the SOUND and it is exactly why both callers must
* accumulate rather than one of each: the two sides agree because they run the same additions in
* the same order, not because both are near the same ideal.
*
* One subtraction wraps because {@link reverbModRateHz} clamps at 20 Hz, so the step is at most
* `2*PI*20/44100` ≈ 0.00285 rad.
*/
function advanceReverbLfoPhase(phase, step) {
	const next = phase + step;
	return next >= REVERB_LFO_TWO_PI ? next - REVERB_LFO_TWO_PI : next;
}
/**
* The seconds this LFO adds to the modulation delay's `delayTime` at `phase`.
*
* float32 because the live worklet's output is a `Float32Array` and the bus that carries it to
* `DelayNode.delayTime` is float32. The caller then sums it with the 8 ms base the way the platform
* sums an `AudioParam`'s intrinsic value with its connected input: one float32 add.
*
* At `depthSeconds` 0 this is `±0` and the sum is exactly the base, so there is no separate
* zero-depth branch — the ablation `reverb-bare-tail` authors is the same code path.
*/
function reverbLfoModulationSeconds(phase, depthSeconds) {
	return Math.fround(depthSeconds * Math.sin(phase));
}
//#endregion
//#region src/lib/studioEngine/compile/preparedImpulseMedia.ts
/**
* I8.32 — the prepared-IR media route.
*
* ## The problem this solves, restated from the measurement rather than from the design
*
* `compileStudioMixerGraph` is synchronous and pure. A convolution reverb is defined by its impulse
* response, and `EffectState.ir` holds `{ hash, name }` — not samples. I8.28 measured the
* consequence as an identity: a compiled reverb with no IR, one with IR A and one with IR B render
* **bit-identically, 0 of 16,384, twice**, with all three descriptors differing. The compiled side
* could not tell them apart.
*
* The Sampler already solves this exact shape and this module copies it. `compileBuiltinProcessors`
* takes `preparedSampleMedia: Readonly<Record<string, CompiledPreparedSampleMedia>>`, keyed by
* device id, and attaches an entry only when `preparedSampleMedia[id].contentId` equals the durable
* `instrument.sample.hash`. Media is **prepared outside the compiler and handed in**; the compiler
* only checks that what it was handed is what the project says it should be. An impulse response
* now travels the same way.
*
* ## The two kinds, and why they are one route
*
* - **synthesized** — `buildImpulse`'s decaying seeded noise. A pure function of `size`, `decay`,
*   `damping`, `reverse` and the sample rate, so the tuple IS the content address (see
*   {@link impulseContentId}) and the response can be reproduced anywhere from the descriptor.
* - **user** — a decoded `AudioBuffer` addressed by `EffectState.ir.hash`, the SHA-256 of the
*   original file. Its bytes exist only after a presigned R2 fetch, a Supabase session and
*   `decodeAudioData`, none of which a synchronous compiler can do.
*
* Both produce the same {@link PreparedImpulseMedia}, and the compiler matches both the same way.
* What differs is who can call the preparer: a synthesized response can be prepared by anything,
* anywhere, with no I/O; a user response needs a caller that already holds decoded PCM.
*
* ## The normalization scale is the reason the media route carries a number and not only an id
*
* Chrome derives a `ConvolverNode`'s output gain from the WHOLE response buffer. Measured in Google
* Chrome 152.0.7977.66 (see {@link convolverNormalizationScale}): patching only `normalize = false`
* on the shipped device moves `reverb-bare-tail`'s peak from 0.0077613 to 1.5872, a scalar of
* 0.0048899, and that scalar moves **10.99 dB across the authored `decay` range**. A compiler
* holding a content hash and no samples cannot compute it — which is precisely why it is computed
* out here, where the samples are, and travels on the prepared media.
*/
/** Longest and shortest tail `buildImpulse` will synthesize, in seconds. */
var IMPULSE_MIN_SECONDS = .1;
var clamp$2 = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
/** The response length `buildImpulse` produces for an authored `size`, in frames. */
function impulseResponseFrames(seconds, sampleRate) {
	return Math.max(1, Math.floor(clamp$2(seconds, IMPULSE_MIN_SECONDS, 10) * sampleRate));
}
/**
* `buildImpulse`'s decaying-noise response, without a `BaseAudioContext`.
*
* This is the ONE implementation. `audioEffects.buildImpulse` calls it and copies the result into an
* `AudioBuffer`; the compiled processor calls it and convolves with it. Two spellings of a seeded
* PRNG would be two different reverbs that a unit test comparing each against itself would never
* catch — the pattern is `portableOversampledCurveShape` (I8.26) and `readDelayLine` (I8.31).
*
* The float32 rounding is where the live device has it: `lp` is a double accumulator and only the
* stored sample is rounded, because `buildImpulse` writes into an `AudioBuffer` channel.
*/
function synthesizeImpulseResponse(sampleRate, seconds, decayInput, dampingInput, reverse) {
	const length = impulseResponseFrames(seconds, sampleRate);
	const decay = clamp$2(decayInput, .1, 12);
	const damp = clamp$2(dampingInput, 0, 1);
	const seed = (Math.imul(length, 2654435761) ^ Math.imul(Math.round(decay * 1e3), 2246822507) ^ Math.imul(Math.round(damp * 1e3), 3266489909) ^ (reverse ? 668265263 : 0)) >>> 0;
	const channels = [];
	for (let channel = 0; channel < 2; channel++) {
		const random = mulberry32(seed ^ channel * 1831565813);
		const data = new Float32Array(length);
		let lowpass = 0;
		for (let frame = 0; frame < length; frame++) {
			const time = frame / length;
			const sample = (random() * 2 - 1) * Math.pow(1 - time, decay);
			const coefficient = 1 - damp * (.25 + .7 * time);
			lowpass += (sample - lowpass) * coefficient;
			data[frame] = damp > 0 ? lowpass : sample;
		}
		if (reverse) data.reverse();
		channels.push(data);
	}
	return channels;
}
function seq(spec, channel) {
	return spec.map(([pitch, start, len, velocity = 96], i) => ({
		id: `n${i}`,
		pitch,
		startTick: Math.round(start * 960),
		durationTicks: Math.round(len * 960),
		velocity,
		...channel != null ? { channel } : {}
	}));
}
seq([
	[
		60,
		0,
		.5,
		100
	],
	[
		64,
		.5,
		.5,
		80
	],
	[
		67,
		1,
		.5,
		90
	],
	[
		72,
		1.5,
		1,
		110
	],
	[
		71,
		2.5,
		.5,
		70
	],
	[
		67,
		3,
		.5,
		85
	],
	[
		64,
		3.5,
		.5,
		75
	],
	[
		62,
		4,
		.5,
		95
	],
	[
		65,
		4.5,
		.5,
		80
	],
	[
		69,
		5,
		.5,
		90
	],
	[
		74,
		5.5,
		1,
		115
	],
	[
		72,
		6.5,
		.5,
		70
	],
	[
		69,
		7,
		1,
		100
	]
]);
seq([
	[
		36,
		0,
		.25,
		120
	],
	[
		42,
		0,
		.25,
		70
	],
	[
		42,
		.5,
		.25,
		60
	],
	[
		38,
		1,
		.25,
		110
	],
	[
		42,
		1,
		.25,
		70
	],
	[
		42,
		1.5,
		.25,
		60
	],
	[
		36,
		2,
		.25,
		115
	],
	[
		42,
		2,
		.25,
		70
	],
	[
		36,
		2.5,
		.25,
		90
	],
	[
		42,
		2.5,
		.25,
		60
	],
	[
		38,
		3,
		.25,
		110
	],
	[
		42,
		3,
		.25,
		70
	],
	[
		42,
		3.5,
		.25,
		60
	]
], 9);
/** Two bars that read two ways: as a bass riff to a pitched instrument, and as a groove to the GM
*  drum map — 36 on the beats (kick), 38 / 41 on the backbeats (snare), 43 and up between (hats).
*  The "same pattern, any instrument" demo loops it and swaps the receiver. */
/** Two bars of a drum beat on channel 10 (General MIDI's kit: 36 kick, 38 snare, 42 closed hi-hat):
*  eighth-note hats, snare on 2 and 4, a kick pattern that changes in bar 2. The MIDI and Time demos
*  play it, because a tempo change is easiest to hear in a groove. */
var HATS = (bar) => Array.from({ length: 8 }, (_, i) => [
	42,
	bar * 4 + i / 2,
	.25,
	i % 2 ? 60 : 92
]);
seq([
	...HATS(0),
	[
		36,
		0,
		.25,
		112
	],
	[
		38,
		1,
		.25,
		108
	],
	[
		36,
		1.5,
		.25,
		92
	],
	[
		36,
		2.5,
		.25,
		104
	],
	[
		38,
		3,
		.25,
		110
	],
	...HATS(1),
	[
		36,
		4,
		.25,
		112
	],
	[
		38,
		5,
		.25,
		108
	],
	[
		36,
		5.5,
		.25,
		92
	],
	[
		36,
		6,
		.25,
		100
	],
	[
		36,
		6.5,
		.25,
		104
	],
	[
		38,
		7,
		.25,
		110
	],
	[
		38,
		7.75,
		.25,
		52
	]
], 9).sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
seq([
	[
		36,
		0,
		.5,
		120
	],
	[
		43,
		.5,
		.25,
		70
	],
	[
		38,
		1,
		.5,
		110
	],
	[
		43,
		1.5,
		.25,
		65
	],
	[
		36,
		2,
		.5,
		115
	],
	[
		41,
		2.5,
		.25,
		80
	],
	[
		38,
		3,
		.5,
		110
	],
	[
		43,
		3.5,
		.25,
		70
	],
	[
		36,
		4,
		.5,
		120
	],
	[
		43,
		4.5,
		.25,
		70
	],
	[
		38,
		5,
		.5,
		110
	],
	[
		46,
		5.5,
		.25,
		75
	],
	[
		36,
		6,
		.25,
		115
	],
	[
		36,
		6.25,
		.25,
		95
	],
	[
		43,
		6.5,
		.25,
		70
	],
	[
		38,
		7,
		.5,
		110
	],
	[
		48,
		7.5,
		.5,
		85
	]
]);
//#endregion
//#region src/lib/midiFx.ts
/** The map that moves each step to the nearest step of `steps` (a step halfway between goes down). */
function scaleStepMap(steps) {
	const set = new Set(steps.map((s) => (s % 12 + 12) % 12));
	return Array.from({ length: 12 }, (_, d) => {
		for (let k = 0; k < 12; k++) {
			if (set.has((d - k + 12) % 12)) return d - k;
			if (k > 0 && set.has((d + k) % 12)) return d + k;
		}
		return d;
	});
}
//#endregion
//#region src/lib/harmony.ts
var HEPTATONIC_SCALES = {
	major: [
		0,
		2,
		4,
		5,
		7,
		9,
		11
	],
	minor: [
		0,
		2,
		3,
		5,
		7,
		8,
		10
	],
	harmonicMinor: [
		0,
		2,
		3,
		5,
		7,
		8,
		11
	],
	melodicMinor: [
		0,
		2,
		3,
		5,
		7,
		9,
		11
	],
	dorian: [
		0,
		2,
		3,
		5,
		7,
		9,
		10
	],
	phrygian: [
		0,
		1,
		3,
		5,
		7,
		8,
		10
	],
	lydian: [
		0,
		2,
		4,
		6,
		7,
		9,
		11
	],
	mixolydian: [
		0,
		2,
		4,
		5,
		7,
		9,
		10
	],
	locrian: [
		0,
		1,
		3,
		5,
		6,
		8,
		10
	]
};
var SCALE_LABELS$1 = {
	major: "major",
	minor: "minor",
	harmonicMinor: "harmonic minor",
	melodicMinor: "melodic minor",
	dorian: "Dorian",
	phrygian: "Phrygian",
	lydian: "Lydian",
	mixolydian: "Mixolydian",
	locrian: "Locrian"
};
var OTHER_SCALE_LABELS = {
	majorPentatonic: "major pentatonic",
	minorPentatonic: "minor pentatonic",
	blues: "blues",
	wholeTone: "whole-tone"
};
[...Object.keys(HEPTATONIC_SCALES).map((id) => ({
	id,
	label: SCALE_LABELS$1[id]
})), ...Object.keys(OTHER_SCALE_LABELS).map((id) => ({
	id,
	label: OTHER_SCALE_LABELS[id]
}))];
//#endregion
//#region src/lib/midiEffects.ts
var ARP_RATE_LABELS = [
	"1/4",
	"1/8",
	"1/8T",
	"1/16",
	"1/16T",
	"1/32"
];
var ECHO_TIME_LABELS = [
	"1/16",
	"1/8",
	"1/8.",
	"1/4",
	"1/4.",
	"1/2"
];
var SCALE_STEPS = [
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
	],
	[
		0,
		2,
		3,
		5,
		7,
		9,
		10
	],
	[
		0,
		2,
		4,
		5,
		7,
		9,
		10
	],
	[
		0,
		2,
		3,
		5,
		7,
		8,
		11
	],
	[
		0,
		3,
		5,
		6,
		7,
		10
	]
];
var SCALE_LABELS = [
	"Major",
	"Minor",
	"Major pentatonic",
	"Minor pentatonic",
	"Dorian",
	"Mixolydian",
	"Harmonic minor",
	"Blues"
];
SCALE_LABELS.length;
var KEY_LABELS = [
	"C",
	"C♯",
	"D",
	"E♭",
	"E",
	"F",
	"F♯",
	"G",
	"A♭",
	"A",
	"B♭",
	"B"
];
var LENGTH_LABELS = [
	"1/16",
	"1/8",
	"1/4",
	"1/2",
	"1"
];
var RATCHET_REPEATS = [
	2,
	3,
	4,
	6,
	8
];
/** The Scale's map: `m0`…`m11`, the step each of the 12 steps above the base plays (−1 blocks it). */
var scaleMapKeys = Array.from({ length: 12 }, (_, d) => `m${d}`);
var choice = (key, label, labels, def = 0) => ({
	key,
	label,
	min: 0,
	max: labels.length - 1,
	step: 1,
	default: def
});
var DEFAULT_SCALE_MAP = scaleStepMap(SCALE_STEPS[0]);
choice("mode", "Pattern", [
	"Up",
	"Down",
	"Up-down",
	"As played",
	"Random"
]), choice("rate", "Rate", ARP_RATE_LABELS, 1), choice("retrigger", "Retrigger", [
	"Off",
	"Note",
	"Bar"
]), choice("notes", "Notes", [
	"Held",
	"Chord",
	"Voicings",
	"Voices"
]), [...Array.from({ length: 6 }, (_, i) => ({
	key: `s${i + 1}`,
	label: `Shift ${i + 1}`,
	min: -24,
	max: 24,
	step: 1,
	unit: "st",
	default: [4, 7][i] ?? 0
})), ...Array.from({ length: 6 }, (_, i) => ({
	key: `v${i + 1}`,
	label: `Velocity ${i + 1}`,
	min: 0,
	max: 100,
	step: 1,
	unit: "%",
	default: 100
}))], [
	choice("base", "Base", KEY_LABELS),
	choice("scale", "Scale", [...SCALE_LABELS, "Custom"]),
	...scaleMapKeys.map((key, d) => ({
		key,
		label: `${KEY_LABELS[d]} plays`,
		min: -1,
		max: 12,
		step: 1,
		default: DEFAULT_SCALE_MAP[d]
	}))
], choice("between", "Between chords", ["Through", "Key"], 1), choice("source", "Snap to", [
	"Key",
	"Chord",
	"Voicings",
	"Voices"
], 1), choice("move", "Move notes to", [
	"Nearest",
	"Up",
	"Down"
]), choice("mode", "Mode", [
	"Shift",
	"Invert",
	"Fold",
	"Fixed"
]), choice("mode", "Mode", [
	"Fixed",
	"Compress",
	"Random"
], 1), choice("time", "Time", ECHO_TIME_LABELS, 2), choice("mode", "Mode", ["Fixed", "Scale"]), choice("length", "Length", LENGTH_LABELS, 1), choice("trigger", "Play on", ["Note on", "Note off"]), choice("mode", "Mode", ["Hold", "Toggle"]), choice("voices", "Voices", ["Mono", "Poly"], 1), choice("grid", "Swing grid", ["1/8", "1/16"], 1), choice("time", "Time", ["Bars", "Sec"]), choice("show", "Show", [
	"Named",
	"Hex",
	"Binary"
]), choice("repeats", "Repeats", RATCHET_REPEATS.map(String), 2), choice("shape", "Shape", [
	"Even",
	"Faster",
	"Slower"
]);
[...SCALE_LABELS], RATCHET_REPEATS.map(String);
[...SCALE_STEPS[0]];
//#endregion
//#region src/lib/audioEffects.ts
var BAND_CHANNELS = [
	{
		value: "stereo",
		label: "St"
	},
	{
		value: "left",
		label: "L"
	},
	{
		value: "right",
		label: "R"
	},
	{
		value: "mid",
		label: "M"
	},
	{
		value: "side",
		label: "S"
	}
];
/** Pro-Q-style type picker order (low → high), with display labels. This order is a FROZEN wire
*  format — the native EQ, the worklet-based Filter device, and the Reverb's palette Filter module
*  all serialize a band's `shape` as this array's index (`EFFECT_PARAMS.filter`'s `shape` param;
*  `AlgoverbCoreModule.shape`), and the approved DAW-interop plan (docs/daw-interop-plan.md) will
*  serialize it the same way in device presets. Reordering or renumbering after this comment lands
*  is a breaking migration for saved patches, not a simple edit. */
var EQ_BAND_TYPES = [
	{
		type: "highpass",
		label: "Low Cut"
	},
	{
		type: "lowshelf",
		label: "Low Shelf"
	},
	{
		type: "peaking",
		label: "Bell"
	},
	{
		type: "notch",
		label: "Notch"
	},
	{
		type: "bandpass",
		label: "Band Pass"
	},
	{
		type: "highshelf",
		label: "High Shelf"
	},
	{
		type: "lowpass",
		label: "High Cut"
	},
	{
		type: "allpass",
		label: "All Pass"
	},
	{
		type: "tiltshelf",
		label: "Tilt Shelf"
	},
	{
		type: "flattilt",
		label: "Flat Tilt"
	}
];
Object.fromEntries(EQ_BAND_TYPES.map((t) => [t.type, t.label]));
({ ...DRUM_SYNTH_LABELS });
[...DRUM_SYNTH_TYPES];
({ ...DRUM_SYNTH_PARAM_SPECS });
Object.fromEntries(EQ_BAND_TYPES.map((t, i) => [t.type, i]));
Object.fromEntries(BAND_CHANNELS.map((c, i) => [c.value, i]));
//#endregion
//#region src/lib/gridSettings.ts
/** Fixed musical divisions shown in the grid popover (Logic-style). */
var FIXED_GRID_MENU = [
	{
		id: "8bars",
		label: "8 Bars"
	},
	{
		id: "4bars",
		label: "4 Bars"
	},
	{
		id: "2bars",
		label: "2 Bars"
	},
	{
		id: "bar",
		label: "1 Bar"
	},
	{
		id: "beat",
		label: "Beat"
	},
	{
		id: "1/2",
		label: "1/2"
	},
	{
		id: "1/4",
		label: "1/4"
	},
	{
		id: "1/8",
		label: "1/8"
	},
	{
		id: "1/16",
		label: "1/16"
	},
	{
		id: "1/32",
		label: "1/32"
	}
];
FIXED_GRID_MENU.map((p) => p.id);
[...FIXED_GRID_MENU];
//#endregion
//#region src/lib/studioEngine/compile/midiEvents.ts
var priority = {
	controller: 0,
	sustain: 1,
	noteOff: 2,
	noteOn: 3,
	expression: 4
};
function compareKernelEvents(a, b) {
	return a.frame - b.frame || priority[a.kind] - priority[b.kind] || a.channel - b.channel || (a.pitch ?? -1) - (b.pitch ?? -1) || (a.noteId ?? "").localeCompare(b.noteId ?? "") || a.sequence - b.sequence;
}
//#endregion
//#region src/worklets/studioEngine/midiEventQueue.ts
/** Fixed-capacity event/voice state for the target kernel. Loading happens on the control boundary;
* dispatch only scans the declared capacity and never uses IPC arrival time as event time. */
var KernelMidiEventQueue = class {
	capacity;
	events;
	voices;
	eventCount = 0;
	generation = 0;
	graphRevision = 0;
	overflowFaults = 0;
	staleEvents = 0;
	lateEvents = 0;
	duplicateNotes = 0;
	staleExpressions = 0;
	sustain = /* @__PURE__ */ new Uint8Array(16);
	constructor(capacity, voiceCapacity) {
		this.capacity = capacity;
		if (!Number.isInteger(capacity) || capacity < 1 || !Number.isInteger(voiceCapacity) || voiceCapacity < 1) throw new RangeError("invalid MIDI queue capacity");
		this.events = new Array(capacity).fill(null);
		this.voices = new Array(voiceCapacity).fill(null);
	}
	load(events, generation, graphRevision) {
		if (events.length > this.capacity) {
			this.overflowFaults++;
			return false;
		}
		this.clearEvents();
		this.generation = generation;
		this.graphRevision = graphRevision;
		for (const event of events) {
			if (event.generation !== generation || event.graphRevision !== graphRevision) {
				this.staleEvents++;
				continue;
			}
			this.events[this.eventCount++] = event;
		}
		return true;
	}
	enqueueLive(event, currentFrame, committedQuantum) {
		if (this.eventCount >= this.capacity) {
			this.overflowFaults++;
			return false;
		}
		if (event.generation !== this.generation || event.graphRevision !== this.graphRevision) {
			this.staleEvents++;
			return false;
		}
		const frame = Math.ceil((currentFrame + 1) / committedQuantum) * committedQuantum;
		this.events[this.eventCount++] = {
			...event,
			frame,
			sequence: this.eventCount,
			source: "live"
		};
		return true;
	}
	dispatch(startFrame, frameCount, generation, graphRevision, sink) {
		const endFrame = startFrame + frameCount;
		for (let index = 0; index < this.eventCount; index++) {
			const event = this.events[index];
			if (!event) continue;
			if (event.generation !== generation || event.graphRevision !== graphRevision) {
				this.staleEvents++;
				this.events[index] = null;
				continue;
			}
			if (event.frame < startFrame) {
				this.lateEvents++;
				this.events[index] = null;
				continue;
			}
		}
		for (let dispatched = 0; dispatched < this.capacity; dispatched++) {
			let selected = -1;
			for (let index = 0; index < this.eventCount; index++) {
				const event = this.events[index];
				if (!event || event.frame < startFrame || event.frame >= endFrame) continue;
				if (selected < 0 || compareKernelEvents(event, this.events[selected]) < 0) selected = index;
			}
			if (selected < 0) break;
			const event = this.events[selected];
			this.apply(event, event.frame - startFrame, sink);
			this.events[selected] = null;
		}
	}
	chase(frame, nextGeneration, sink) {
		for (let index = 0; index < this.eventCount; index++) {
			const on = this.events[index];
			if (!on || on.kind !== "noteOn" || on.frame >= frame) continue;
			let end = Number.POSITIVE_INFINITY;
			for (let other = 0; other < this.eventCount; other++) {
				const off = this.events[other];
				if (off?.kind === "noteOff" && off.noteId === on.noteId) {
					end = off.frame;
					break;
				}
			}
			if (end > frame) this.apply({
				...on,
				generation: nextGeneration,
				frame,
				source: "chase"
			}, 0, sink);
		}
	}
	stealVoice(noteId, replacementNoteId) {
		for (let index = 0; index < this.voices.length; index++) {
			const voice = this.voices[index];
			if (voice?.noteId === noteId) {
				const next = voice.voiceGeneration + 1;
				this.voices[index] = {
					noteId: replacementNoteId,
					voiceGeneration: next,
					channel: voice.channel,
					sustained: false
				};
				return next;
			}
		}
		return -1;
	}
	apply(event, offset, sink) {
		if (event.kind === "sustain") {
			this.sustain[event.channel] = (event.value ?? 0) >= 64 ? 1 : 0;
			if (this.sustain[event.channel] === 0) for (let index = 0; index < this.voices.length; index++) {
				const voice = this.voices[index];
				if (voice?.channel === event.channel && voice.sustained) this.voices[index] = null;
			}
			sink(event, offset);
			return;
		}
		if (event.kind === "noteOn" && event.noteId) {
			for (const voice of this.voices) if (voice?.noteId === event.noteId) {
				this.duplicateNotes++;
				return;
			}
			let slot = this.voices.findIndex((voice) => voice === null);
			if (slot < 0) slot = 0;
			const generation = (this.voices[slot]?.voiceGeneration ?? 0) + 1;
			this.voices[slot] = {
				noteId: event.noteId,
				voiceGeneration: generation,
				channel: event.channel,
				sustained: false
			};
			sink(event, offset);
			return;
		}
		if (event.kind === "noteOff" && event.noteId) {
			const slot = this.voices.findIndex((voice) => voice?.noteId === event.noteId);
			if (slot < 0) return;
			if (this.sustain[event.channel]) this.voices[slot].sustained = true;
			else this.voices[slot] = null;
			sink(event, offset);
			return;
		}
		if (event.kind === "expression" && event.noteId) {
			const voice = this.voices.find((candidate) => candidate?.noteId === event.noteId);
			if (!voice || event.voiceGeneration != null && event.voiceGeneration !== voice.voiceGeneration) {
				this.staleExpressions++;
				return;
			}
		}
		sink(event, offset);
	}
	clearEvents() {
		for (let index = 0; index < this.events.length; index++) this.events[index] = null;
		this.eventCount = 0;
	}
};
//#endregion
//#region src/worklets/studioEngine/automationEvaluator.ts
var KernelAutomationEvaluator = class {
	capacity;
	program = null;
	structuralDispatched;
	staleSegments = 0;
	invalidPrograms = 0;
	constructor(capacity) {
		this.capacity = capacity;
		this.structuralDispatched = new Uint8Array(capacity);
	}
	load(program) {
		if (program.segments.length > this.capacity || program.segments.length > program.capacity) {
			this.invalidPrograms++;
			return false;
		}
		this.program = program;
		this.structuralDispatched.fill(0);
		return true;
	}
	applyGain(output, targetId, startFrame, frameCount, generation, graphRevision, onGraphEvent) {
		const program = this.program;
		if (!program) return;
		for (let index = 0; index < program.segments.length; index++) {
			const segment = program.segments[index];
			if (segment.targetId !== targetId || segment.endFrame <= startFrame || segment.startFrame >= startFrame + frameCount) continue;
			if (segment.generation !== generation || segment.graphRevision !== graphRevision) {
				this.staleSegments++;
				continue;
			}
			if (segment.kind === "graphEvent") {
				if (!this.structuralDispatched[index] && segment.startFrame >= startFrame && segment.startFrame < startFrame + frameCount) {
					this.structuralDispatched[index] = 1;
					onGraphEvent(segment);
				}
				continue;
			}
			const from = Math.max(startFrame, segment.startFrame);
			const to = Math.min(startFrame + frameCount, segment.endFrame);
			for (let frame = from; frame < to; frame++) {
				const value = segment.kind === "linear" ? segment.startValue + (segment.endValue - segment.startValue) * ((frame - segment.startFrame) / (segment.endFrame - segment.startFrame)) : segment.startValue;
				const offset = frame - startFrame;
				for (let channel = 0; channel < output.length; channel++) output[channel][offset] = Math.fround(output[channel][offset] * value);
			}
		}
	}
};
//#endregion
//#region src/worklets/studioEngine/revisionTransitions.ts
/** Control-plane revision planner activated only by `activateAtBoundary`. Tail slots and transition
* metadata are fixed-capacity; removed tails are output-only and cannot receive input or events. */
var GraphRevisionTransitionController = class {
	active = null;
	pending = null;
	pendingActive = null;
	pendingTails = [];
	tails;
	staleItems = 0;
	rejectedPlans = 0;
	tailOverflowFaults = 0;
	constructor(tailCapacity = 64) {
		this.tails = new Array(tailCapacity).fill(null);
	}
	stage(plan) {
		if (!this.validate(plan)) {
			this.rejectedPlans++;
			return false;
		}
		if (plan.transitionClass === "parameter-only") {
			if (!this.active || plan.generation !== this.active.generation || plan.graphRevision !== this.active.graphRevision) {
				this.staleItems++;
				return false;
			}
			return true;
		}
		const current = this.pending ?? this.active;
		if (current && (plan.generation < current.generation || plan.generation === current.generation && plan.graphRevision <= current.graphRevision)) {
			this.staleItems++;
			return false;
		}
		if (plan.transitionClass === "engine-discontinuity" && this.active && plan.generation <= this.active.generation) {
			this.rejectedPlans++;
			return false;
		}
		this.pending = plan;
		let reused = 0;
		if (this.active && plan.transitionClass === "topology-compatible") {
			for (const next of plan.processors) if (this.active.processors.some((old) => old.id === next.id && old.contract === next.contract)) reused++;
		}
		this.pendingActive = {
			...plan,
			activatedFrame: 0,
			crossfadeFrames: 0,
			reusedProcessorCount: reused
		};
		this.pendingTails.length = 0;
		if (this.active && plan.transitionClass === "processor-replacement") {
			for (const old of this.active.processors) if (old.tailFrames > 0 && !plan.processors.some((candidate) => candidate.id === old.id && candidate.contract === old.contract)) this.pendingTails.push({
				id: old.id,
				generation: this.active.generation,
				graphRevision: this.active.graphRevision,
				expiresFrame: old.tailFrames,
				acceptsInput: false,
				acceptsEvents: false
			});
		}
		return true;
	}
	activateAtBoundary(engineFrame, observedQuantum) {
		const plan = this.pending;
		const active = this.pendingActive;
		if (!plan || !active) return null;
		const mutable = active;
		mutable.activatedFrame = engineFrame;
		mutable.crossfadeFrames = plan.transitionClass === "latency-change" ? observedQuantum : 0;
		for (let candidateIndex = 0; candidateIndex < this.pendingTails.length; candidateIndex++) {
			const candidate = this.pendingTails[candidateIndex];
			let slot = -1;
			for (let tailIndex = 0; tailIndex < this.tails.length; tailIndex++) if (this.tails[tailIndex] === null) {
				slot = tailIndex;
				break;
			}
			if (slot < 0) {
				this.tailOverflowFaults++;
				continue;
			}
			const mutableTail = candidate;
			mutableTail.expiresFrame += engineFrame;
			this.tails[slot] = candidate;
		}
		this.active = active;
		this.pending = null;
		this.pendingActive = null;
		this.pendingTails.length = 0;
		this.expireTails(engineFrame);
		return active;
	}
	accepts(generation, graphRevision) {
		const accepted = this.active?.generation === generation && this.active.graphRevision === graphRevision;
		if (!accepted) this.staleItems++;
		return accepted;
	}
	expireTails(engineFrame) {
		for (let index = 0; index < this.tails.length; index++) if (this.tails[index] && this.tails[index].expiresFrame <= engineFrame) this.tails[index] = null;
	}
	validate(plan) {
		if (!plan || !Number.isSafeInteger(plan.generation) || plan.generation < 0 || !Number.isInteger(plan.graphRevision) || plan.graphRevision < 0 || !Array.isArray(plan.processors) || plan.processors.length > 4096) return false;
		const ids = /* @__PURE__ */ new Set();
		for (const processor of plan.processors) {
			if (!processor.id || !processor.contract || ids.has(processor.id) || !Number.isSafeInteger(processor.latencyFrames) || processor.latencyFrames < 0 || !Number.isSafeInteger(processor.tailFrames) || processor.tailFrames < 0) return false;
			ids.add(processor.id);
		}
		return true;
	}
};
var validUint32 = (value) => Number.isInteger(value) && value >= 0 && value <= 4294967295;
/** Fixed-width SPSC ring. One producer owns writeSequence and one consumer owns readSequence.
* A slot's sequence word is published last (release) and cleared last by the consumer. */
var SharedSpscRing = class SharedSpscRing {
	capacity;
	slotWords;
	buffer;
	words;
	stride;
	static allocate(capacity, slotWords) {
		if (!Number.isInteger(capacity) || capacity < 2 || capacity > 65536) throw new RangeError("ring capacity must be 2..65536");
		if (!Number.isInteger(slotWords) || slotWords < 1 || slotWords > 256) throw new RangeError("slotWords must be 1..256");
		return new SharedSpscRing({
			capacity,
			slotWords,
			buffer: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * (8 + capacity * (slotWords + 1)))
		});
	}
	constructor(descriptor) {
		if (!(descriptor.buffer instanceof SharedArrayBuffer)) throw new TypeError("ring requires SharedArrayBuffer");
		if (!Number.isInteger(descriptor.capacity) || descriptor.capacity < 2 || !Number.isInteger(descriptor.slotWords) || descriptor.slotWords < 1) throw new RangeError("invalid ring descriptor");
		const required = 8 + descriptor.capacity * (descriptor.slotWords + 1);
		if (descriptor.buffer.byteLength !== required * Int32Array.BYTES_PER_ELEMENT) throw new RangeError("ring buffer byte length mismatch");
		this.capacity = descriptor.capacity;
		this.slotWords = descriptor.slotWords;
		this.buffer = descriptor.buffer;
		this.words = new Int32Array(descriptor.buffer);
		this.stride = descriptor.slotWords + 1;
	}
	descriptor() {
		return {
			capacity: this.capacity,
			slotWords: this.slotWords,
			buffer: this.buffer
		};
	}
	tryWrite(payload, generation) {
		if (Atomics.load(this.words, 4) !== 0) return "shutdown";
		if (!validUint32(generation) || generation < Atomics.load(this.words, 3) >>> 0) return "cancelled";
		if (payload.length !== this.slotWords) throw new RangeError(`ring payload requires ${this.slotWords} words`);
		const write = Atomics.load(this.words, 0) >>> 0;
		if (write - (Atomics.load(this.words, 1) >>> 0) >>> 0 >= this.capacity) {
			Atomics.add(this.words, 2, 1);
			return "full";
		}
		const base = 8 + write % this.capacity * this.stride;
		for (let index = 0; index < this.slotWords; index++) Atomics.store(this.words, base + 1 + index, payload[index] | 0);
		Atomics.store(this.words, base, write + 1 | 0);
		Atomics.store(this.words, 0, write + 1 | 0);
		Atomics.notify(this.words, 0, 1);
		return "written";
	}
	tryRead(destination) {
		if (destination.length < this.slotWords) throw new RangeError("ring read destination is too small");
		const read = Atomics.load(this.words, 1) >>> 0;
		if (read === Atomics.load(this.words, 0) >>> 0) return false;
		const base = 8 + read % this.capacity * this.stride;
		if (Atomics.load(this.words, base) >>> 0 !== read + 1 >>> 0) return false;
		for (let index = 0; index < this.slotWords; index++) destination[index] = Atomics.load(this.words, base + 1 + index);
		Atomics.store(this.words, base, 0);
		Atomics.store(this.words, 1, read + 1 | 0);
		return true;
	}
	cancelBefore(generation) {
		if (!validUint32(generation)) throw new RangeError("cancel generation must be uint32");
		Atomics.store(this.words, 3, generation | 0);
	}
	shutdown() {
		Atomics.store(this.words, 4, 1);
		Atomics.notify(this.words, 0);
	}
	markFault() {
		Atomics.store(this.words, 5, 1);
	}
	get depth() {
		return (Atomics.load(this.words, 0) >>> 0) - (Atomics.load(this.words, 1) >>> 0) >>> 0;
	}
	get overflowCount() {
		return Atomics.load(this.words, 2) >>> 0;
	}
	get faulted() {
		return Atomics.load(this.words, 5) !== 0;
	}
	get isShutdown() {
		return Atomics.load(this.words, 4) !== 0;
	}
};
//#endregion
//#region src/lib/studioEngine/portable/eqKernel.ts
var EQ_KERNEL_TYPES = [
	"highpass",
	"lowshelf",
	"peaking",
	"notch",
	"bandpass",
	"highshelf",
	"lowpass",
	"allpass",
	"tiltshelf",
	"flattilt"
];
var EQ_KERNEL_CHANNELS = [
	"stereo",
	"left",
	"right",
	"mid",
	"side"
];
/** audioEffects' bandCanBeDynamic: the shapes whose gain can move (the only ones a dynamic or spectral band plays on). */
var DYNAMIC_TYPES = /* @__PURE__ */ new Set([
	"peaking",
	"lowshelf",
	"highshelf",
	"tiltshelf"
]);
/** audioEffects' EQ_DYN_DEFAULTS: what a dynamic or spectral band without `dyn` plays. eqKernel.test.ts holds the
*  copy to the original. */
var EQ_KERNEL_DYN_DEFAULTS = {
	threshold: null,
	range: -6,
	attack: 4,
	release: 350,
	listen: { listen: "self" }
};
/** audioEffects' EQ_FX_SHAPES order and bandFxActive/eqCoreFx: a band's FX as the core takes them, or undefined at rest.
*  Its drive's follow listens to a band by that band's place in the list (the kernel's slots, `slotOf`), the whole input
*  as EQ_FOLLOW_INPUT; another EQ (refused by eqUnmodelledFeatures) as this band. Clean: no follow, no part. A follow
*  switched Off (`on: false`): none. */
var KERNEL_FX_SHAPES = [
	"clean",
	"tube",
	"tape",
	"fuzz",
	"fold",
	"rectify",
	"crush"
];
function kernelFx(b, slotOf) {
	const fx = b.fx;
	const clean = fx?.shape === "clean" || fx?.driveOn === false;
	const drive = clean ? 0 : fx?.drive ?? 0;
	const feedback = fx?.feedbackOn ? fx.feedback : 0;
	const follow = !clean && fx?.follow && fx.follow.on !== false && fx.follow.depth !== 0 ? fx.follow : void 0;
	if (!fx || !(drive > 0 || feedback !== 0 || fx.pan !== 0 || fx.width !== 100 || follow)) return void 0;
	const core = {
		drive,
		shape: Math.max(0, KERNEL_FX_SHAPES.indexOf(fx.shape) - 1),
		feedback,
		tuned: fx.tuned,
		time: fx.time,
		pan: fx.pan,
		width: fx.width
	};
	if (follow) {
		const slot = follow.listen === "band" && follow.band ? slotOf(follow.band) : -1;
		core.follow = {
			by: follow.by === "level" ? 1 : 2,
			depth: follow.depth,
			key: 0,
			listen: follow.listen === "input" ? 24 : slot >= 0 && slot < 24 ? slot : -1
		};
	}
	if (!clean && fx.part) core.part = fx.part === "transient" ? 1 : 2;
	const colour = [
		fx.tone ?? 0,
		fx.mix ?? 100,
		fx.bias ?? 0,
		fx.spread ?? 0,
		fx.dynamics ?? 0
	];
	if (!clean && colour.some((v, i) => v !== EQ_FX_NO_COLOUR[i])) core.colour = colour;
	return core;
}
/** audioEffects' eqCharacterFollowOf: the Character's Drive follow as the core takes it (none at Depth 0), a band by its
*  place in `bands`, another EQ (refused by eqUnmodelledFeatures) as its own input. */
function kernelCharacterFollow(f, bands) {
	if (!f || f.on === false || f.depth === 0) return void 0;
	const slot = f.listen === "band" && f.band ? (bands ?? []).findIndex((b) => b.id === f.band) : -1;
	return {
		by: f.by === "level" ? 1 : 2,
		depth: f.depth,
		key: 0,
		listen: f.listen === "input" ? 24 : slot >= 0 && slot < 24 ? slot : -1
	};
}
/** audioEffects' bandIsShaped and eqCoreBand's `hit`: a shaped band's transient shaping as the core takes it (its key
*  0: eqUnmodelledFeatures refuses a keyed one), or undefined. */
function kernelHit(b, slotOf) {
	const t = b.trans;
	if (!t || t.on !== true || !DYNAMIC_TYPES.has(b.type) || b.mode === "spectral") return void 0;
	return {
		gain: t.gain,
		speed: t.speed,
		sens: t.sens,
		trigger: 0,
		...t.listen?.listen === "input" ? { hearInput: true } : {},
		...typeof b.hitGroup === "number" ? { group: b.hitGroup } : {},
		...t.listen?.listen === "band" && t.listen.band && typeof b.hitGroup !== "number" && slotOf && slotOf(t.listen.band) >= 0 ? { listen: slotOf(t.listen.band) } : {}
	};
}
/** audioEffects' eqCharacterOf and eqCharacterPartOf. */
var kernelCharacter = (params) => {
	const c = Math.round(params.character ?? 0);
	return c >= 1 && c <= 7 ? c : 0;
};
var kernelCharacterPart = (params) => {
	const p = Math.round(params.characterPart ?? 0);
	return p === 1 || p === 2 ? p : 0;
};
var finite$2 = (value, fallback) => Number.isFinite(value) ? value : fallback;
var clamp$1 = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
var typeIndex = (type) => Math.max(0, EQ_KERNEL_TYPES.indexOf(type));
var channelIndex = (channel) => Math.max(0, EQ_KERNEL_CHANNELS.indexOf(channel ?? "stereo"));
/** A band's dynamics as the live EQ sends them (audioEffects' eqCoreBand): a dynamic or spectral band's `dyn`, or
*  the defaults without one, a spectral band's with `spectral` and its focus (absent: 50); null for a static band. */
function eqKernelDynamics(b, slotOf) {
	if (b.mode !== "dynamic" && b.mode !== "spectral") return null;
	const dyn = b.dyn ?? EQ_KERNEL_DYN_DEFAULTS;
	return {
		threshold: dyn.threshold,
		range: dyn.range,
		attack: dyn.attack,
		release: dyn.release,
		trigger: 0,
		...dyn.listen?.listen === "input" ? { listen: 24 } : dyn.listen?.listen === "band" && dyn.listen.band && slotOf && slotOf(dyn.listen.band) >= 0 && slotOf(dyn.listen.band) < 24 ? { listen: slotOf(dyn.listen.band) } : {},
		...b.mode === "spectral" ? {
			spectral: true,
			focus: Number.isFinite(b.focus) ? clamp$1(b.focus, 0, 100) : 50
		} : {}
	};
}
/**
* A filter or EQ descriptor's bands and mix. The `filter` device is one band from its flat params (shape is the
* EQ_BAND_TYPES index, the defaults processFilterEq's design used); the `eq` device is its `bands` array, in order.
*/
function eqKernelSpec(type, params, bands, transient, characterFollow) {
	const version = (params.dspVersion ?? 1) >= 2 ? 2 : 1;
	if (type === "eq") {
		const phase = Math.round(params.phase ?? 0);
		const character = kernelCharacter(params);
		const characterPart = kernelCharacterPart(params);
		return {
			mix: 1,
			version: eqDesignOf(version),
			bands: (bands ?? []).map((b, _, all) => {
				const slotOf = (id) => all.findIndex((x) => x.id === id);
				const dyn = eqKernelDynamics(b, slotOf);
				const fx = kernelFx(b, slotOf);
				const hit = kernelHit(b, slotOf);
				return {
					type: typeIndex(b.type),
					freq: b.freq,
					gain: b.gain,
					q: b.q,
					slope: b.slope ?? 24,
					channel: channelIndex(b.channel),
					...b.enabled === false ? { enabled: false } : {},
					...dyn ? { dyn } : {},
					...fx ? { fx } : {},
					...typeof b.follow === "number" && b.follow > 0 ? { follow: b.follow } : {},
					...hit ? { hit } : {}
				};
			}),
			output: {
				gain: clamp$1(finite$2(params.output, 0), -36, 36),
				scale: clamp$1(finite$2(params.scale, 100), 0, 200) / 100,
				autoGain: finite$2(params.autoGain, 0) >= .5
			},
			phase: phase === 1 || phase === 2 ? phase : 0,
			limiter: {
				on: (params.limiter ?? 0) >= .5,
				ceiling: Number.isFinite(params.ceiling) ? clamp$1(params.ceiling, -12, 0) : -1
			},
			character,
			characterShape: {
				drive: clamp$1(finite$2(params.characterDrive, 0), 0, 36),
				tone: clamp$1(finite$2(params.characterTone, 0), -100, 100),
				mix: clamp$1(finite$2(params.characterMix, 100), 0, 100),
				bias: clamp$1(finite$2(params.characterBias, 0), -100, 100),
				spread: clamp$1(finite$2(params.characterSpread, 0), 0, 100),
				dynamics: clamp$1(finite$2(params.characterDynamics, 0), 0, 100)
			},
			...kernelCharacterFollow(characterFollow, bands) ? { characterFollow: kernelCharacterFollow(characterFollow, bands) } : {},
			characterPart,
			shared: {
				on: characterPart !== 0,
				speed: transient?.speed ?? null,
				sens: transient?.sens ?? 3
			}
		};
	}
	return {
		mix: clamp$1(finite$2(params.mix, 1), 0, 1),
		version,
		bands: [{
			type: Math.round(clamp$1(finite$2(params.shape, 0), 0, EQ_KERNEL_TYPES.length - 1)),
			freq: finite$2(params.freq, 120),
			gain: finite$2(params.gain, 0),
			q: finite$2(params.q, Math.SQRT1_2),
			slope: finite$2(params.slope, 24),
			channel: 0
		}]
	};
}
/** A filter or EQ descriptor's spec. */
function eqKernelSpecOf(descriptor) {
	return eqKernelSpec(descriptor.type, descriptor.params, descriptor.bands, descriptor.transient, descriptor.characterFollow);
}
/** The bands the core plays of a spec (it has EQ_SLOTS). */
var playedBands = (spec) => spec.bands.slice(0, 24);
var canBeDynamic = (band) => DYNAMIC_TYPES.has(EQ_KERNEL_TYPES[band.type]);
/** Whether a spec plays a spectral band: one on a shape that can be dynamic, bypassed or not (audioEffects'
*  bandIsSpectral, the core's spectralWanted: bypassing one does not move the latency). */
var specHasSpectral = (spec) => playedBands(spec).some((b) => b.dyn?.spectral === true && canBeDynamic(b));
/**
* Whether the core's captureState holds all of a spec's state: zero latency phase, no spectral band, the limiter and
* the Character off, and no enabled dynamic band. Otherwise the FIR and STFT histories, the detectors, the limiter's
* lookahead or the Character's oversampler are outside it (eq_core.h stateSlots).
*/
function eqKernelStateIsComplete(spec) {
	if ((spec.phase ?? 0) !== 0 || spec.limiter?.on === true || (spec.character ?? 0) !== 0 || specHasSpectral(spec)) return false;
	if (spec.bands.some((b) => b.fx !== void 0 && b.enabled !== false)) return false;
	if (spec.bands.some((b) => b.follow !== void 0)) return false;
	if (spec.bands.some((b) => b.hit !== void 0 && b.enabled !== false)) return false;
	return !playedBands(spec).some((b) => b.dyn !== void 0 && b.enabled !== false && canBeDynamic(b));
}
/** Per sample rate, one primed core that answers questions about specs (no audio). */
var counters = /* @__PURE__ */ new Map();
var counterAt = (sampleRate) => {
	let core = counters.get(sampleRate);
	if (!core) {
		core = new EqCoreHandle(sampleRate);
		counters.set(sampleRate, core);
	}
	return core;
};
/** One core playing one spec. Up to EQ_SLOTS bands (more are dropped: MAX_EQ_BANDS keeps that from happening). */
var EqKernel = class {
	core;
	/** Doubles of state the kernel captures and restores (the bands' sections: see eqKernelStateIsComplete). */
	stateSlots;
	/** Samples the output is delayed by: the core's own latencySamples, which is eqKernelLatencyFrames of the spec. */
	latencyFrames;
	/** Frames processed so far, modulo EQ_KERNEL_CALL_FRAMES: where the next call boundary falls. */
	gridOffset = 0;
	constructor(spec, sampleRate) {
		this.core = new EqCoreHandle(sampleRate);
		const count = Math.min(24, spec.bands.length);
		for (let k = 0; k < count; k++) this.core.setBand(k, spec.bands[k]);
		this.core.setOrder(Array.from({ length: count }, (_, k) => k));
		this.core.setMix(spec.mix);
		this.core.setVersion(spec.version);
		if (spec.output) this.core.setOutput(spec.output.gain, spec.output.scale, spec.output.autoGain);
		if (spec.phase) this.core.setPhase(spec.phase);
		if (spec.character) this.core.setCharacter(spec.character);
		if (spec.characterShape) {
			this.core.setCharacterShape(spec.characterShape.drive, spec.characterShape.tone, spec.characterShape.mix);
			this.core.setCharacterColour(spec.characterShape.bias, spec.characterShape.spread, spec.characterShape.dynamics);
		}
		if (spec.characterFollow) this.core.setCharacterFollow(spec.characterFollow);
		if (spec.characterPart) this.core.setCharacterPart(spec.characterPart);
		if (spec.shared) this.core.setSharedHit(spec.shared.on, spec.shared.speed, spec.shared.sens, 0);
		if (spec.limiter) this.core.setLimiter(spec.limiter.on, spec.limiter.ceiling);
		const complete = eqKernelStateIsComplete(spec);
		if (complete) this.core.prime();
		this.stateSlots = complete ? this.core.stateSlots() : 0;
		this.latencyFrames = this.core.latency();
	}
	/** One block, `inR` / `outR` the right channel (a mono caller passes the left twice), in calls on the
	*  EQ_KERNEL_CALL_FRAMES grid. */
	process(inL, inR, outL, outR, frames) {
		let at = 0;
		while (at < frames) {
			const n = Math.min(frames - at, 128 - this.gridOffset);
			const io = this.core.io(128);
			for (let i = 0; i < n; i++) {
				io[0][i] = inL[at + i];
				io[1][i] = inR[at + i];
			}
			this.core.process(n, 2, 2);
			const out = this.core.io(128);
			for (let i = 0; i < n; i++) {
				outL[at + i] = out[2][i];
				outR[at + i] = out[3][i];
			}
			at += n;
			this.gridOffset = (this.gridOffset + n) % 128;
		}
	}
	reset() {
		this.core.reset();
	}
	captureState(target, offset) {
		return this.core.captureState(target, offset);
	}
	restoreState(source, offset) {
		return this.core.restoreState(source, offset);
	}
	dispose() {
		this.core.dispose();
	}
};
/** State slots a spec's kernel declares, from one primed core per sample rate (no audio). */
function eqKernelStateSlots(spec, sampleRate) {
	const core = counterAt(sampleRate);
	const count = Math.min(24, spec.bands.length);
	for (let k = 0; k < 24; k++) core.setBand(k, k < count ? spec.bands[k] : null);
	core.setOrder(Array.from({ length: count }, (_, k) => k));
	core.prime();
	return core.stateSlots();
}
//#endregion
//#region src/lib/studioEngine/compile/builtinProcessorCompiler.ts
/**
* I8.34 — frames of latency a compiled feedback rack's own devices declare.
*
* `chainLatencySamples`' rule, one level down and over descriptors rather than nodes: a BYPASSED
* device contributes nothing because a bypassed device is routed around, and an enabled one
* contributes its declared frames. Both engines lengthen the recirculation by this number and both
* compensate it — the live worklet by reading its feedback send `blockLength + this` frames early,
* `TimeProcessor` by reading its rack feed tap `this` frames early and NOT the block length. One
* function, so the two cannot come to different totals for the same rack.
*/
function compiledRackLatencyFrames(processor) {
	let frames = 0;
	for (const nested of processor.chain ?? []) {
		if (nested.bypass) continue;
		const declared = nested.capabilities.latency.frames;
		frames += Number.isFinite(declared) ? Math.max(0, Math.round(declared)) : 0;
	}
	return frames;
}
Object.freeze([
	"utility",
	"filter-eq",
	"dynamics",
	"saturation"
]);
var finite$1 = (value, fallback) => Number.isFinite(value) ? value : fallback;
/**
* Design one built-in descriptor into a portable kernel plan.
*
* Throws for a family this packet did not port — deliberately, rather than returning a passthrough
* plan. §18: a missing capability fails precisely and never substitutes silence or a bypass.
*/
function planPortableKernel(descriptor, sampleRate) {
	if (descriptor.family === "utility") {
		const coeffs = /* @__PURE__ */ new Float64Array(9);
		designUtility(descriptor.params, sampleRate, coeffs);
		return {
			kernel: 0,
			coeffs,
			stateSlots: 2,
			usesSidechain: false
		};
	}
	if (descriptor.family === "filter-eq") {
		const eq = eqKernelSpecOf(descriptor);
		return {
			kernel: 1,
			coeffs: /* @__PURE__ */ new Float64Array(0),
			eq,
			stateSlots: eqKernelStateSlots(eq, sampleRate),
			usesSidechain: false
		};
	}
	if (descriptor.family === "dynamics") {
		const coeffs = /* @__PURE__ */ new Float64Array(14);
		const latencyFrames = descriptor.capabilities.latency.frames;
		designDynamics(descriptor.type, descriptor.params, sampleRate, latencyFrames, coeffs);
		return {
			kernel: 2,
			coeffs,
			stateSlots: 7 + latencyFrames * 2,
			usesSidechain: finite$1(descriptor.params.scExternal, 0) >= .5
		};
	}
	if (descriptor.family === "saturation") {
		const coeffs = new Float64Array(SATURATION_COEFF_SLOTS);
		designSaturation(descriptor.params, sampleRate, coeffs);
		return {
			kernel: 3,
			coeffs,
			stateSlots: 364,
			usesSidechain: finite$1(descriptor.params.scExternal, 0) >= .5
		};
	}
	throw new RangeError(`family '${descriptor.family}' has no portable kernel — delay, reverb and instruments wait for their own qualification packets`);
}
Object.freeze([
	"processComplexFftInPlace",
	"processConvolutionWindow",
	"processConvolutionAccumulate",
	"processConvolutionHead"
]);
var bitReversal = (size) => {
	const permutation = new Int32Array(size);
	let bits = 0;
	while (1 << bits < size) bits++;
	for (let index = 0; index < size; index++) {
		let reversed = 0;
		for (let bit = 0; bit < bits; bit++) reversed |= (index >> bit & 1) << bits - 1 - bit;
		permutation[index] = reversed;
	}
	return permutation;
};
/**
* Design one channel of an impulse response into a convolution plan.
*
* `gain` is applied to the response here rather than to the rendered audio, because that is where
* the browser applies its normalization: a `ConvolverNode` scales the RESPONSE, once, and the
* per-sample path never sees the factor. See `convolverNormalizationScale`.
*/
function planConvolution(impulse, gain = 1, partitionFrames = 512) {
	if (!Number.isInteger(partitionFrames) || partitionFrames < 1 || (partitionFrames & partitionFrames - 1) !== 0) throw new RangeError(`convolution partition size ${partitionFrames} must be a power of two`);
	const fftSize = partitionFrames * 2;
	const headTaps = Math.min(impulse.length, partitionFrames);
	const head = new Float64Array(partitionFrames);
	for (let tap = 0; tap < headTaps; tap++) head[tap] = impulse[tap] * gain;
	const partitionCount = Math.max(0, Math.ceil((impulse.length - partitionFrames) / partitionFrames));
	const twiddleCos = new Float64Array(fftSize / 2);
	const twiddleSin = new Float64Array(fftSize / 2);
	for (let index = 0; index < fftSize / 2; index++) {
		twiddleCos[index] = Math.cos(2 * Math.PI * index / fftSize);
		twiddleSin[index] = Math.sin(2 * Math.PI * index / fftSize);
	}
	const permutation = bitReversal(fftSize);
	const spectra = new Float64Array(partitionCount * fftSize * 2);
	const scratch = new Float64Array(fftSize * 2);
	for (let partition = 0; partition < partitionCount; partition++) {
		scratch.fill(0);
		const start = (partition + 1) * partitionFrames;
		for (let tap = 0; tap < partitionFrames; tap++) {
			const source = start + tap;
			scratch[tap * 2] = source < impulse.length ? impulse[source] * gain : 0;
		}
		processComplexFftInPlace(scratch, twiddleCos, twiddleSin, permutation, fftSize, -1);
		for (let slot = 0; slot < fftSize * 2; slot++) spectra[partition * fftSize * 2 + slot] = scratch[slot];
	}
	let ringFrames = partitionFrames * 4;
	while (ringFrames < (partitionCount + 4) * partitionFrames) ringFrames *= 2;
	return Object.freeze({
		partitionFrames,
		fftSize,
		partitionCount,
		headTaps,
		head,
		spectra,
		twiddleCos,
		twiddleSin,
		permutation,
		ringFrames,
		ringMask: ringFrames - 1,
		fdlSlots: partitionCount + 1
	});
}
/** Allocate the mutable state one {@link ConvolutionPlan} needs. */
function createConvolutionState(plan) {
	return {
		ring: new Float32Array(plan.ringFrames),
		fdl: new Float64Array(plan.fdlSlots * plan.fftSize * 2),
		work: new Float64Array(plan.fftSize * 2),
		accum: new Float64Array(plan.fftSize * 2),
		tail: new Float64Array(plan.partitionFrames),
		position: 0
	};
}
/** Clear a convolution to silence — the transport-discontinuity contract, not an optimisation. */
function resetConvolutionState(state) {
	state.ring.fill(0);
	state.fdl.fill(0);
	state.work.fill(0);
	state.accum.fill(0);
	state.tail.fill(0);
	state.position = 0;
}
/**
* Recompute the tail block covering the next `partitionFrames` output samples.
*
* Design-plane orchestration of three plane functions, run once every `partitionFrames` frames on
* the control path of the block loop. Called BEFORE the block's first input sample is written,
* because the window it transforms ends where that sample begins.
*/
function advanceConvolutionTail(plan, state) {
	if (plan.partitionCount === 0) return;
	const block = state.position / plan.partitionFrames;
	processConvolutionWindow(state.ring, plan.ringMask, state.position - plan.fftSize, state.work, plan.fftSize);
	processComplexFftInPlace(state.work, plan.twiddleCos, plan.twiddleSin, plan.permutation, plan.fftSize, -1);
	const newest = block % plan.fdlSlots;
	const base = newest * plan.fftSize * 2;
	for (let slot = 0; slot < plan.fftSize * 2; slot++) state.fdl[base + slot] = state.work[slot];
	processConvolutionAccumulate(plan.spectra, plan.partitionCount, state.fdl, plan.fdlSlots, newest, state.accum, plan.fftSize);
	processComplexFftInPlace(state.accum, plan.twiddleCos, plan.twiddleSin, plan.permutation, plan.fftSize, 1);
	const scale = 1 / plan.fftSize;
	for (let frame = 0; frame < plan.partitionFrames; frame++) state.tail[frame] = state.accum[(plan.partitionFrames + frame) * 2] * scale;
}
/**
* Input frames a restore has to carry: everything the frequency-delay line can be rebuilt from.
*
* The power-of-two ring is up to twice this, and capturing the padding would waste half the slot
* budget on samples nothing reads. `+ 3` covers the two-block transform window of the oldest slot
* plus the partial block the position may sit inside.
*/
function convolutionHistoryFrames(plan) {
	return Math.min(plan.ringFrames, (plan.partitionCount + 3) * plan.partitionFrames);
}
/** Slots {@link captureConvolutionState} writes: the position, the input history, the tail block. */
function convolutionStateSlots(plan) {
	return 1 + convolutionHistoryFrames(plan) + plan.partitionFrames;
}
/**
* Capture one convolution channel into `target`, returning the slots written.
*
* The frequency-delay line is NOT captured. It is derived — every slot in it is the transform of a
* window of the input history — so carrying it would be several megabytes of `float64` restating
* what the `float32` history already says. {@link restoreConvolutionState} recomputes it.
*/
function captureConvolutionState(plan, state, target, offset) {
	const history = convolutionHistoryFrames(plan);
	target[offset] = state.position;
	for (let frame = 0; frame < history; frame++) target[offset + 1 + frame] = state.ring[state.position - history + frame & plan.ringMask];
	for (let frame = 0; frame < plan.partitionFrames; frame++) target[offset + 1 + history + frame] = state.tail[frame];
	return convolutionStateSlots(plan);
}
/** Restore one convolution channel from `source`, returning the slots read. */
function restoreConvolutionState(plan, state, source, offset) {
	const history = convolutionHistoryFrames(plan);
	resetConvolutionState(state);
	state.position = source[offset];
	for (let frame = 0; frame < history; frame++) state.ring[state.position - history + frame & plan.ringMask] = source[offset + 1 + frame];
	for (let frame = 0; frame < plan.partitionFrames; frame++) state.tail[frame] = source[offset + 1 + history + frame];
	rebuildConvolutionFrequencyDelayLine(plan, state);
	return convolutionStateSlots(plan);
}
/**
* Rebuild the frequency-delay line from the input history already in the ring.
*
* The FDL is a derived quantity — slot `k` is the transform of a 2B window of past input — so a
* runtime-state restore does not have to carry it. It carries the input ring, which is `float32` and
* one eighth the size, and this recomputes the rest. Called by `restoreRuntimeState`, never by the
* block loop.
*/
function rebuildConvolutionFrequencyDelayLine(plan, state) {
	if (plan.partitionCount === 0) return;
	const block = Math.floor(state.position / plan.partitionFrames);
	for (let back = 0; back < plan.fdlSlots; back++) {
		const source = block - back;
		const base = (source % plan.fdlSlots + plan.fdlSlots) % plan.fdlSlots * plan.fftSize * 2;
		if (source < 0) {
			for (let index = 0; index < plan.fftSize * 2; index++) state.fdl[base + index] = 0;
			continue;
		}
		processConvolutionWindow(state.ring, plan.ringMask, source * plan.partitionFrames - plan.fftSize, state.work, plan.fftSize);
		processComplexFftInPlace(state.work, plan.twiddleCos, plan.twiddleSin, plan.permutation, plan.fftSize, -1);
		for (let index = 0; index < plan.fftSize * 2; index++) state.fdl[base + index] = state.work[index];
	}
}
/**
* One input sample in, one convolved sample out.
*
* Design-plane glue rather than a plane function, because the tail refresh it schedules allocates
* nothing but does call three of them in order. The arithmetic that touches audio is all below.
*/
function convolveSample(plan, state, sample) {
	if (state.position % plan.partitionFrames === 0) advanceConvolutionTail(plan, state);
	const write = state.position & plan.ringMask;
	state.ring[write] = sample;
	const head = processConvolutionHead(state.ring, plan.ringMask, write, plan.head, plan.headTaps);
	const tail = plan.partitionCount === 0 ? 0 : state.tail[state.position % plan.partitionFrames];
	state.position++;
	return head + tail;
}
/**
* In-place radix-2 decimation-in-time complex FFT over interleaved re/im.
*
* `sign` is -1 forward and +1 inverse; the inverse is NOT scaled here, so the caller divides by
* `size`. C: one function over a `double *`, a `const double *` twiddle pair and an `int *`.
*/
function processComplexFftInPlace(data, twiddleCos, twiddleSin, permutation, size, sign) {
	for (let index = 0; index < size; index++) {
		const target = permutation[index];
		if (target > index) {
			const realA = data[index * 2];
			const imagA = data[index * 2 + 1];
			data[index * 2] = data[target * 2];
			data[index * 2 + 1] = data[target * 2 + 1];
			data[target * 2] = realA;
			data[target * 2 + 1] = imagA;
		}
	}
	let span = 2;
	while (span <= size) {
		const half = span / 2;
		const step = size / span;
		for (let start = 0; start < size; start += span) for (let offset = 0; offset < half; offset++) {
			const twiddle = offset * step;
			const wr = twiddleCos[twiddle];
			const wi = sign * twiddleSin[twiddle];
			const upper = (start + offset + half) * 2;
			const lower = (start + offset) * 2;
			const productReal = data[upper] * wr - data[upper + 1] * wi;
			const productImag = data[upper] * wi + data[upper + 1] * wr;
			data[upper] = data[lower] - productReal;
			data[upper + 1] = data[lower + 1] - productImag;
			data[lower] = data[lower] + productReal;
			data[lower + 1] = data[lower + 1] + productImag;
		}
		span = span * 2;
	}
}
/**
* Copy `size` real samples out of the circular input ring into an interleaved complex buffer.
*
* `start` may be negative — the mask makes a pre-roll read land on the ring slots that are still
* zero, which is the correct value for input before frame 0.
*/
function processConvolutionWindow(ring, ringMask, start, data, size) {
	for (let index = 0; index < size; index++) {
		data[index * 2] = ring[start + index & ringMask];
		data[index * 2 + 1] = 0;
	}
}
/**
* Accumulate the frequency-domain product of every partition with its delayed input spectrum.
*
* Only bins `0 .. size/2` are multiplied; the rest are filled by conjugate symmetry, which holds
* because both operands are the transforms of real signals and the product of two conjugate-
* symmetric spectra is conjugate-symmetric. That halves the multiply-accumulate work, which is the
* dominant cost of the whole convolution.
*/
function processConvolutionAccumulate(spectra, partitionCount, fdl, fdlSlots, newest, accum, size) {
	const half = size / 2;
	for (let bin = 0; bin <= half; bin++) {
		accum[bin * 2] = 0;
		accum[bin * 2 + 1] = 0;
	}
	for (let partition = 0; partition < partitionCount; partition++) {
		let slot = newest - partition;
		while (slot < 0) slot += fdlSlots;
		const spectrumBase = partition * size * 2;
		const historyBase = slot * size * 2;
		for (let bin = 0; bin <= half; bin++) {
			const ar = spectra[spectrumBase + bin * 2];
			const ai = spectra[spectrumBase + bin * 2 + 1];
			const br = fdl[historyBase + bin * 2];
			const bi = fdl[historyBase + bin * 2 + 1];
			accum[bin * 2] += ar * br - ai * bi;
			accum[bin * 2 + 1] += ar * bi + ai * br;
		}
	}
	for (let bin = 1; bin < half; bin++) {
		accum[(size - bin) * 2] = accum[bin * 2];
		accum[(size - bin) * 2 + 1] = -accum[bin * 2 + 1];
	}
}
/** Taps `0 .. headTaps` of the response, convolved directly against the ring. Zero latency. */
function processConvolutionHead(ring, ringMask, write, head, headTaps) {
	let sum = 0;
	for (let tap = 0; tap < headTaps; tap++) sum += head[tap] * ring[write - tap & ringMask];
	return sum;
}
//#endregion
//#region src/worklets/studioEngine/builtinProcessors.ts
function prepareBuiltinProcessor(descriptor, sampleRate, mediaPages, impulseSamples) {
	if (descriptor.family === "instrument") return descriptor.type === "sampler" && descriptor.sampleMedia && mediaPages ? new SamplerInstrumentProcessor(descriptor, sampleRate, mediaPages) : descriptor.type === "sampler" ? new PreparedInstrumentEventSink(descriptor) : new OscillatorInstrumentProcessor(descriptor, sampleRate);
	if (descriptor.family === "utility") return new UtilityProcessor(descriptor, sampleRate);
	if (descriptor.family === "filter-eq") return prepareFilterEq(descriptor, sampleRate);
	if (descriptor.family === "dynamics") return new DynamicsProcessor(descriptor, sampleRate);
	if (descriptor.family === "saturation") return new SaturationProcessor(descriptor, sampleRate);
	if (descriptor.family === "delay-reverb") return descriptor.type === "reverb" && descriptor.impulseMedia ? new ConvolutionReverbProcessor(descriptor, sampleRate, impulseSamples) : new TimeProcessor(descriptor, sampleRate);
	throw new RangeError(`unsupported target built-in family '${descriptor.family}'`);
}
/** M4.4f-0's fixed prepared event block. Instrument DSP replaces this sink in M4.4f without
* changing the owner/event transaction or adding another scheduler. */
var PreparedInstrumentEventSink = class {
	processorId;
	capabilities;
	offsets;
	kinds;
	eventCount = 0;
	totalEventCount = 0;
	chokeCount = 0;
	constructor(descriptor) {
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		const capacity = descriptor.capabilities.resourceLimits.maxEventsPerQuantum;
		this.offsets = new Int32Array(capacity);
		this.kinds = new Int8Array(capacity);
	}
	queueEvent(event, offset) {
		if (this.eventCount >= this.offsets.length) return false;
		this.offsets[this.eventCount] = offset;
		this.kinds[this.eventCount] = event.kind === "noteOff" ? 1 : event.kind === "noteOn" ? 2 : event.kind === "sustain" ? 3 : event.kind === "controller" ? 4 : 5;
		this.eventCount++;
		this.totalEventCount++;
		return true;
	}
	queueChoke(offset) {
		if (this.eventCount >= this.offsets.length) return false;
		this.offsets[this.eventCount] = offset;
		this.kinds[this.eventCount] = 6;
		this.eventCount++;
		this.totalEventCount++;
		this.chokeCount++;
		return true;
	}
	process(_transaction) {}
	processBlock(input, output, frameCount) {
		if (input !== output) copyStereo(input, output, frameCount);
		this.eventCount = 0;
	}
	reset(_discontinuity) {
		this.eventCount = 0;
	}
};
/** Fixed-voice common-ABI oscillator family. Events are applied at exact block offsets and voices
* render directly into the central graph without AudioNodes or another scheduler. */
var OscillatorInstrumentProcessor = class {
	processorId;
	capabilities;
	params;
	type;
	bypass;
	events;
	eventOffsets;
	voices;
	sustain = /* @__PURE__ */ new Uint8Array(16);
	pitchBend = (/* @__PURE__ */ new Float64Array(16)).fill(8192);
	modWheel = /* @__PURE__ */ new Float64Array(16);
	channelVolume = (/* @__PURE__ */ new Float64Array(16)).fill(127);
	channelExpression = (/* @__PURE__ */ new Float64Array(16)).fill(127);
	pressure = /* @__PURE__ */ new Float64Array(16);
	eventCount = 0;
	voiceOrder = 0;
	voiceStealCount = 0;
	resetCount = 0;
	maximumActiveVoiceCount = 0;
	sampleRate;
	constructor(descriptor, sampleRate) {
		this.sampleRate = sampleRate;
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.params = descriptor.params;
		this.type = descriptor.type;
		this.bypass = descriptor.bypass;
		this.events = new Array(descriptor.capabilities.resourceLimits.maxEventsPerQuantum).fill(null);
		this.eventOffsets = new Int32Array(this.events.length);
		this.voices = Array.from({ length: descriptor.capabilities.resourceLimits.maxVoices }, () => ({
			active: false,
			noteId: "",
			pitch: 0,
			channel: 0,
			order: 0,
			phase: 0,
			ageFrames: 0,
			released: false,
			sustained: false,
			releaseAge: 0,
			releaseFrames: 1,
			releaseLevel: 0,
			velocityGain: 0,
			notePitchCents: 0,
			z1: 0,
			z2: 0
		}));
	}
	get activeVoiceCount() {
		let count = 0;
		for (let index = 0; index < this.voices.length; index++) if (this.voices[index].active) count++;
		return count;
	}
	queueEvent(event, offset) {
		if (this.eventCount >= this.events.length || !Number.isInteger(offset) || offset < 0) return false;
		this.events[this.eventCount] = event;
		this.eventOffsets[this.eventCount] = offset;
		this.eventCount++;
		return true;
	}
	queueChoke(offset) {
		if (this.eventCount >= this.events.length) return false;
		this.events[this.eventCount] = null;
		this.eventOffsets[this.eventCount] = -offset - 1;
		this.eventCount++;
		return true;
	}
	process(_transaction) {}
	processBlock(input, output, frameCount) {
		if (input !== output) copyStereo(input, output, frameCount);
		for (let frame = 0; frame < frameCount; frame++) {
			for (let index = 0; index < this.eventCount; index++) {
				const encodedOffset = this.eventOffsets[index];
				if (encodedOffset === frame) this.applyEvent(this.events[index]);
				else if (encodedOffset === -frame - 1) this.allNotesOff(false);
			}
			if (this.bypass) continue;
			let sample = 0;
			for (let index = 0; index < this.voices.length; index++) {
				const voice = this.voices[index];
				if (voice.active) sample += this.renderVoice(voice);
			}
			const value = Math.fround(Number.isFinite(sample) ? sample : 0);
			output[0][frame] = Math.fround(finite(output[0][frame], 0) + value) || 0;
			output[1][frame] = Math.fround(finite(output[1]?.[frame], 0) + value) || 0;
		}
		for (let index = 0; index < this.eventCount; index++) this.events[index] = null;
		this.eventCount = 0;
	}
	reset(_discontinuity) {
		for (let index = 0; index < this.voices.length; index++) this.voices[index].active = false;
		this.sustain.fill(0);
		this.pitchBend.fill(8192);
		this.modWheel.fill(0);
		this.channelVolume.fill(127);
		this.channelExpression.fill(127);
		this.pressure.fill(0);
		this.eventCount = 0;
		this.voiceOrder = 0;
		this.resetCount++;
	}
	applyEvent(event) {
		const channel = integerClamp(event.channel, 0, 15);
		const value = finite(event.value, 0);
		if (event.kind === "noteOn" && event.noteId && Number.isFinite(event.pitch) && Number.isFinite(event.velocity)) this.noteOn(event.noteId, integerClamp(event.pitch, 0, 127), clamp(event.velocity, 0, 127), channel);
		else if (event.kind === "noteOff" && event.noteId) this.noteOff(event.noteId, channel);
		else if (event.kind === "sustain" || event.kind === "controller" && event.controller === 64) {
			const down = value >= 64;
			if (this.sustain[channel] && !down) for (let index = 0; index < this.voices.length; index++) {
				const voice = this.voices[index];
				if (voice.active && voice.channel === channel && voice.sustained) this.releaseVoice(voice);
			}
			this.sustain[channel] = down ? 1 : 0;
		} else if (event.kind === "controller") {
			const controller = integerClamp(event.controller ?? -1, -1, 127);
			if (controller === 1 || controller === 74) this.modWheel[channel] = clamp(value, 0, 127);
			else if (controller === 7) this.channelVolume[channel] = clamp(value, 0, 127);
			else if (controller === 11) this.channelExpression[channel] = clamp(value, 0, 127);
			else if (controller === 120 || controller === 123) this.allNotesOff(controller === 120, channel);
		} else if (event.kind === "expression") {
			if (event.expression === "pitch") {
				if (event.noteId) {
					const voice = this.findVoice(event.noteId);
					if (voice) voice.notePitchCents = clamp(value, -48, 48) * 100;
				} else this.pitchBend[channel] = clamp(value, 0, 16383);
			} else if (event.expression === "pressure") this.pressure[channel] = clamp(value, 0, value <= 1 ? 1 : 127);
			else if (event.expression === "timbre") this.modWheel[channel] = clamp(value <= 1 ? value * 127 : value, 0, 127);
		}
	}
	noteOn(noteId, pitch, velocity, channel) {
		if (this.bypass) return;
		let voice = this.voices.find((candidate) => !candidate.active);
		if (!voice) {
			voice = this.voices[0];
			for (let index = 1; index < this.voices.length; index++) if (this.voices[index].order < voice.order) voice = this.voices[index];
			this.voiceStealCount++;
		}
		voice.active = true;
		voice.noteId = noteId;
		voice.pitch = pitch;
		voice.channel = channel;
		voice.order = ++this.voiceOrder;
		voice.phase = 0;
		voice.ageFrames = 0;
		voice.released = false;
		voice.sustained = false;
		voice.releaseAge = 0;
		voice.releaseFrames = Math.max(1, Math.round(clamp(finite(this.params.release, .3), .001, 4) * this.sampleRate));
		voice.releaseLevel = 0;
		voice.velocityGain = velocity / 127 * Math.max(0, finite(this.params.gain, .8));
		voice.notePitchCents = 0;
		voice.z1 = 0;
		voice.z2 = 0;
		this.maximumActiveVoiceCount = Math.max(this.maximumActiveVoiceCount, this.activeVoiceCount);
	}
	noteOff(noteId, channel) {
		const voice = this.findVoice(noteId);
		if (!voice || voice.channel !== channel) return;
		if (this.sustain[channel]) voice.sustained = true;
		else this.releaseVoice(voice);
	}
	releaseVoice(voice) {
		if (voice.released) return;
		voice.releaseLevel = this.attackLevel(voice);
		voice.releaseAge = 0;
		voice.released = true;
		voice.sustained = false;
	}
	allNotesOff(immediate, channel = -1) {
		for (let index = 0; index < this.voices.length; index++) {
			const voice = this.voices[index];
			if (!voice.active || channel >= 0 && voice.channel !== channel) continue;
			if (immediate) voice.active = false;
			else this.releaseVoice(voice);
		}
		if (channel >= 0) this.sustain[channel] = 0;
		else this.sustain.fill(0);
	}
	findVoice(noteId) {
		for (let index = 0; index < this.voices.length; index++) if (this.voices[index].active && this.voices[index].noteId === noteId) return this.voices[index];
		return null;
	}
	renderVoice(voice) {
		let level;
		if (voice.released) {
			level = voice.releaseLevel * Math.max(0, 1 - voice.releaseAge / voice.releaseFrames);
			voice.releaseAge++;
			if (voice.releaseAge > voice.releaseFrames) {
				voice.active = false;
				return 0;
			}
		} else level = this.attackLevel(voice);
		const channel = voice.channel;
		const bend = (this.pitchBend[channel] - 8192) / 8192 * 200;
		const frequency = 440 * Math.pow(2, (voice.pitch - 69 + (bend + voice.notePitchCents + finite(this.params.coarse, 0) * 100 + finite(this.params.fine, 0)) / 100) / 12);
		const increment = 2 * Math.PI * clamp(frequency, 0, this.sampleRate * .49) / this.sampleRate;
		const raw = oscillatorSample(this.type, voice.phase);
		voice.phase += increment;
		if (voice.phase >= 2 * Math.PI) voice.phase -= 2 * Math.PI;
		const controllerGain = this.channelVolume[channel] / 127 * (this.channelExpression[channel] / 127);
		const cutoffBase = clamp(finite(this.params.cutoff, 2e4), 80, 2e4);
		const pressure = this.pressure[channel] / (this.pressure[channel] <= 1 ? 1 : 127);
		const filtered = processVoiceLowpass(voice, raw, clamp(cutoffBase * (.15 + .85 * Math.max(this.modWheel[channel] / 127, pressure)), 20, this.sampleRate * .45), this.sampleRate);
		voice.ageFrames++;
		return filtered * level * controllerGain;
	}
	attackLevel(voice) {
		const peak = voice.velocityGain;
		const attack = Math.max(1, Math.round(clamp(finite(this.params.attack, .005), .001, 2) * this.sampleRate));
		const decay = Math.max(0, Math.round(clamp(finite(this.params.decay, .1), 0, 2) * this.sampleRate));
		const sustain = clamp(finite(this.params.sustain, .7), 0, 1);
		const age = voice.ageFrames;
		if (age < attack) return peak * (1 - Math.exp(-age / (attack / 3)));
		if (decay === 0 || age >= attack + decay) return peak * sustain;
		const attackValue = peak * (1 - Math.exp(-3));
		return attackValue + (peak * sustain - attackValue) * (1 - Math.exp(-(age - attack) / (decay / 3)));
	}
};
function oscillatorSample(type, phase) {
	if (type === "sine") return Math.sin(phase);
	if (type === "saw") return phase / Math.PI - 1;
	if (type === "square") return phase < Math.PI ? 1 : -1;
	if (type === "triangle") return 2 / Math.PI * Math.asin(Math.sin(phase));
	return 0;
}
function processVoiceLowpass(voice, input, cutoff, sampleRate) {
	const omega = 2 * Math.PI * cutoff / sampleRate;
	const cos = Math.cos(omega), alpha = Math.sin(omega) / (2 * Math.SQRT1_2);
	const a0 = 1 + alpha;
	const b0 = (1 - cos) * .5 / a0, b1 = (1 - cos) / a0, b2 = b0;
	const a1 = -2 * cos / a0, a2 = (1 - alpha) / a0;
	const output = b0 * input + voice.z1;
	voice.z1 = b1 * input - a1 * output + voice.z2;
	voice.z2 = b2 * input - a2 * output;
	return Number.isFinite(output) ? output : 0;
}
function createSamplerVoice() {
	return {
		active: false,
		noteId: "",
		pitch: 0,
		channel: 0,
		order: 0,
		position: 0,
		direction: 1,
		regionStart: 0,
		regionEnd: 1,
		loopStart: 0,
		loopEnd: 1,
		loop: false,
		pingPong: false,
		crossfade: 0,
		baseRate: 1,
		ageFrames: 0,
		released: false,
		sustained: false,
		releaseAge: 0,
		releaseFrames: 1,
		releaseLevel: 0,
		velocityAmp: 0,
		ignoreNoteOff: false,
		sliceVoice: false,
		forcedFade: false,
		forcedFadeAge: 0,
		forcedFadeFrames: 1,
		forcedFadeLevel: 0
	};
}
function copySamplerVoice(source, target) {
	target.active = source.active;
	target.noteId = source.noteId;
	target.pitch = source.pitch;
	target.channel = source.channel;
	target.order = source.order;
	target.position = source.position;
	target.direction = source.direction;
	target.regionStart = source.regionStart;
	target.regionEnd = source.regionEnd;
	target.loopStart = source.loopStart;
	target.loopEnd = source.loopEnd;
	target.loop = source.loop;
	target.pingPong = source.pingPong;
	target.crossfade = source.crossfade;
	target.baseRate = source.baseRate;
	target.ageFrames = source.ageFrames;
	target.released = source.released;
	target.sustained = source.sustained;
	target.releaseAge = source.releaseAge;
	target.releaseFrames = source.releaseFrames;
	target.releaseLevel = source.releaseLevel;
	target.velocityAmp = source.velocityAmp;
	target.ignoreNoteOff = source.ignoreNoteOff;
	target.sliceVoice = source.sliceVoice;
	target.forcedFade = source.forcedFade;
	target.forcedFadeAge = source.forcedFadeAge;
	target.forcedFadeFrames = source.forcedFadeFrames;
	target.forcedFadeLevel = source.forcedFadeLevel;
}
var SamplerInstrumentProcessor = class {
	processorId;
	capabilities;
	params;
	bypass;
	manifest;
	projection;
	events;
	eventOffsets;
	voices;
	stealTails;
	sustain = /* @__PURE__ */ new Uint8Array(16);
	pitchBend = (/* @__PURE__ */ new Float64Array(16)).fill(8192);
	channelVolume = (/* @__PURE__ */ new Float64Array(16)).fill(127);
	channelExpression = (/* @__PURE__ */ new Float64Array(16)).fill(127);
	eventCount = 0;
	voiceOrder = 0;
	voiceStealCount = 0;
	resetCount = 0;
	maximumActiveVoiceCount = 0;
	outputSampleRate;
	pages;
	constructor(descriptor, outputSampleRate, pages) {
		this.outputSampleRate = outputSampleRate;
		this.pages = pages;
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.params = descriptor.params;
		this.bypass = descriptor.bypass;
		const media = descriptor.sampleMedia;
		this.manifest = pages.resolveManifest(media);
		this.projection = this.manifest?.projections.find((projection) => projection.projectionId === media.projectionId) ?? null;
		if (!this.projection && this.manifest) pages.mediaMismatchCount++;
		this.events = new Array(descriptor.capabilities.resourceLimits.maxEventsPerQuantum).fill(null);
		this.eventOffsets = new Int32Array(this.events.length);
		this.voices = Array.from({ length: descriptor.capabilities.resourceLimits.maxVoices }, createSamplerVoice);
		this.stealTails = Array.from({ length: descriptor.capabilities.resourceLimits.maxVoices }, createSamplerVoice);
	}
	get activeVoiceCount() {
		let count = 0;
		for (let index = 0; index < this.voices.length; index++) if (this.voices[index].active) count++;
		return count;
	}
	queueEvent(event, offset) {
		if (this.eventCount >= this.events.length || !Number.isInteger(offset) || offset < 0) return false;
		this.events[this.eventCount] = event;
		this.eventOffsets[this.eventCount] = offset;
		this.eventCount++;
		return true;
	}
	queueChoke(offset) {
		if (this.eventCount >= this.events.length) return false;
		this.events[this.eventCount] = null;
		this.eventOffsets[this.eventCount] = -offset - 1;
		this.eventCount++;
		return true;
	}
	process(_transaction) {}
	processBlock(input, output, frameCount) {
		if (input !== output) copyStereo(input, output, frameCount);
		for (let frame = 0; frame < frameCount; frame++) {
			for (let eventIndex = 0; eventIndex < this.eventCount; eventIndex++) {
				const encodedOffset = this.eventOffsets[eventIndex];
				if (encodedOffset === frame) this.applyEvent(this.events[eventIndex]);
				else if (encodedOffset === -frame - 1) this.allNotesOff(false);
			}
			if (this.bypass || !this.manifest || !this.projection) continue;
			let left = 0, right = 0;
			for (let voiceIndex = 0; voiceIndex < this.voices.length; voiceIndex++) {
				const voice = this.voices[voiceIndex];
				if (!voice.active) continue;
				const rendered = this.renderVoice(voice);
				left += rendered.left;
				right += rendered.right;
			}
			for (let voiceIndex = 0; voiceIndex < this.stealTails.length; voiceIndex++) {
				const voice = this.stealTails[voiceIndex];
				if (!voice.active) continue;
				const rendered = this.renderVoice(voice);
				left += rendered.left;
				right += rendered.right;
			}
			output[0][frame] = Math.fround(finite(output[0][frame], 0) + (Number.isFinite(left) ? left : 0)) || 0;
			output[1][frame] = Math.fround(finite(output[1]?.[frame], 0) + (Number.isFinite(right) ? right : 0)) || 0;
		}
		for (let index = 0; index < this.eventCount; index++) this.events[index] = null;
		this.eventCount = 0;
	}
	reset(_discontinuity) {
		for (let index = 0; index < this.voices.length; index++) this.voices[index].active = false;
		for (let index = 0; index < this.stealTails.length; index++) this.stealTails[index].active = false;
		this.sustain.fill(0);
		this.pitchBend.fill(8192);
		this.channelVolume.fill(127);
		this.channelExpression.fill(127);
		this.eventCount = 0;
		this.voiceOrder = 0;
		this.resetCount++;
	}
	applyEvent(event) {
		const channel = integerClamp(event.channel, 0, 15), value = finite(event.value, 0);
		if (event.kind === "noteOn" && event.noteId && Number.isFinite(event.pitch) && Number.isFinite(event.velocity)) this.noteOn(event.noteId, integerClamp(event.pitch, 0, 127), clamp(event.velocity, 0, 127), channel);
		else if (event.kind === "noteOff" && event.noteId) this.noteOff(event.noteId, channel);
		else if (event.kind === "sustain" || event.kind === "controller" && event.controller === 64) {
			const down = value >= 64;
			if (this.sustain[channel] && !down) for (let index = 0; index < this.voices.length; index++) {
				const voice = this.voices[index];
				if (voice.active && voice.channel === channel && voice.sustained) this.releaseVoice(voice);
			}
			this.sustain[channel] = down ? 1 : 0;
		} else if (event.kind === "controller") {
			if (event.controller === 7) this.channelVolume[channel] = clamp(value, 0, 127);
			else if (event.controller === 11) this.channelExpression[channel] = clamp(value, 0, 127);
			else if (event.controller === 120 || event.controller === 123) this.allNotesOff(event.controller === 120, channel);
		} else if (event.kind === "expression" && event.expression === "pitch" && !event.noteId) this.pitchBend[channel] = clamp(value, 0, 16383);
	}
	noteOn(noteId, pitch, velocity, channel) {
		const projection = this.projection;
		if (!projection || this.bypass) return;
		let regionStart = projection.regionStartFrame, regionEnd = projection.regionEndFrame;
		let sliceVoice = false;
		if (projection.mode === "slice") {
			let sliceIndex = -1;
			for (let index = 0; index < projection.slices.length; index++) if (projection.slices[index].rootPitch === pitch) {
				sliceIndex = index;
				break;
			}
			if (sliceIndex < 0) return;
			const slice = projection.slices[sliceIndex];
			regionStart = slice.startFrame;
			regionEnd = Math.round(clamp(finite(this.params.slicePlay, 0), 0, 2)) === 2 ? projection.regionEndFrame : slice.endFrame;
			sliceVoice = true;
			if (Math.round(clamp(finite(this.params.slicePlay, 0), 0, 2)) === 0) {
				for (let index = 0; index < this.voices.length; index++) if (this.voices[index].active && this.voices[index].sliceVoice) this.retireVoice(this.voices[index]);
			}
		}
		let voice = this.voices.find((candidate) => !candidate.active);
		if (!voice) {
			voice = this.voices[0];
			for (let index = 1; index < this.voices.length; index++) if (this.voices[index].order < voice.order) voice = this.voices[index];
			this.retireVoice(voice);
			this.voiceStealCount++;
		}
		const reverse = projection.direction === "reverse";
		const oneShotLike = projection.mode !== "classic";
		voice.active = true;
		voice.noteId = noteId;
		voice.pitch = pitch;
		voice.channel = channel;
		voice.order = ++this.voiceOrder;
		voice.position = reverse ? regionEnd - 1 : regionStart;
		voice.direction = reverse ? -1 : 1;
		voice.regionStart = regionStart;
		voice.regionEnd = regionEnd;
		voice.loopStart = Math.max(regionStart, projection.loopStartFrame);
		voice.loopEnd = Math.min(regionEnd, projection.loopEndFrame);
		voice.loop = !oneShotLike && finite(this.params.mode, 0) >= .5;
		voice.pingPong = voice.loop && projection.loopStyle === "ping-pong";
		voice.crossfade = voice.loop ? Math.min(projection.loopCrossfadeFrames, Math.floor((voice.loopEnd - voice.loopStart) * .45)) : 0;
		const semitones = projection.mode === "slice" ? finite(this.params.coarse, 0) + finite(this.params.fine, 0) / 100 : pitch - finite(this.params.root, 60) + finite(this.params.coarse, 0) + finite(this.params.fine, 0) / 100;
		voice.baseRate = Math.pow(2, semitones / 12) * (this.manifest.sampleRate / this.outputSampleRate);
		voice.ageFrames = 0;
		voice.released = false;
		voice.sustained = false;
		voice.releaseAge = 0;
		voice.releaseFrames = Math.max(1, Math.round(clamp(finite(this.params.release, .3), .001, 4) * this.outputSampleRate));
		voice.releaseLevel = 0;
		const velocityAmount = clamp(finite(this.params.velAmp, 1), 0, 1);
		voice.velocityAmp = (1 + (velocity / 127 - 1) * velocityAmount) * Math.pow(10, clamp(finite(this.params.volume, 0), -60, 12) / 20);
		voice.ignoreNoteOff = oneShotLike && projection.playMode === "trigger";
		voice.sliceVoice = sliceVoice;
		voice.forcedFade = false;
		this.maximumActiveVoiceCount = Math.max(this.maximumActiveVoiceCount, this.activeVoiceCount);
	}
	noteOff(noteId, channel) {
		const voice = this.findVoice(noteId);
		if (!voice || voice.channel !== channel || voice.ignoreNoteOff) return;
		if (this.sustain[channel]) voice.sustained = true;
		else this.releaseVoice(voice);
	}
	releaseVoice(voice) {
		if (voice.released || ampEnvelopeType(this.params) === 0) return;
		voice.releaseLevel = samplerEnvelopeLevel(this.params, voice.ageFrames, this.outputSampleRate, false, 0, 1);
		voice.releaseAge = 0;
		voice.released = true;
		voice.sustained = false;
	}
	allNotesOff(immediate, channel = -1) {
		for (let index = 0; index < this.voices.length; index++) {
			const voice = this.voices[index];
			if (!voice.active || channel >= 0 && voice.channel !== channel) continue;
			if (immediate) voice.active = false;
			else this.releaseVoice(voice);
		}
		if (channel >= 0) this.sustain[channel] = 0;
		else this.sustain.fill(0);
	}
	findVoice(noteId) {
		for (let index = 0; index < this.voices.length; index++) if (this.voices[index].active && this.voices[index].noteId === noteId) return this.voices[index];
		return null;
	}
	retireVoice(voice) {
		let tail = this.stealTails.find((candidate) => !candidate.active);
		if (!tail) {
			tail = this.stealTails[0];
			for (let index = 1; index < this.stealTails.length; index++) if (this.stealTails[index].order < tail.order) tail = this.stealTails[index];
		}
		copySamplerVoice(voice, tail);
		tail.forcedFade = true;
		tail.forcedFadeAge = 0;
		tail.forcedFadeFrames = Math.max(1, Math.round(this.outputSampleRate * .005));
		tail.forcedFadeLevel = voice.released ? voice.releaseLevel * curveProgress(1 - voice.releaseAge / voice.releaseFrames, finite(this.params.curveR, 0)) : samplerEnvelopeLevel(this.params, voice.ageFrames, this.outputSampleRate, false, 0, 1);
		voice.active = false;
	}
	renderVoice(voice) {
		let amp = voice.forcedFade ? voice.forcedFadeLevel * Math.max(0, 1 - voice.forcedFadeAge / voice.forcedFadeFrames) : voice.released ? voice.releaseLevel * curveProgress(1 - voice.releaseAge / voice.releaseFrames, finite(this.params.curveR, 0)) : samplerEnvelopeLevel(this.params, voice.ageFrames, this.outputSampleRate, false, 0, 1);
		if (voice.forcedFade && ++voice.forcedFadeAge > voice.forcedFadeFrames) {
			voice.active = false;
			return ZERO_STEREO;
		}
		if (!voice.forcedFade && voice.released && ++voice.releaseAge > voice.releaseFrames) {
			voice.active = false;
			return ZERO_STEREO;
		}
		const pitchEnv = samplerEnvelopeLevel(this.params, voice.ageFrames, this.outputSampleRate, true, 0, 1);
		const pitchAmount = finite(this.params.penvAmt, 0) * 100 * (1 + (voice.velocityAmp - 1) * clamp(finite(this.params.penvVel, 0), 0, 1));
		const bendCents = (this.pitchBend[voice.channel] - 8192) / 8192 * 200;
		const advance = voice.baseRate * Math.pow(2, (bendCents + pitchEnv * pitchAmount) / 1200);
		const samples = this.readVoiceSample(voice);
		const fadeInFrames = Math.round(clamp(finite(this.params.fadeIn, 0), 0, 500) * this.outputSampleRate / 1e3);
		if (fadeInFrames > 0) amp *= Math.min(1, voice.ageFrames / fadeInFrames);
		if (!voice.loop) {
			const remainingSource = voice.direction > 0 ? voice.regionEnd - voice.position : voice.position - voice.regionStart;
			const fadeOutFrames = Math.round(clamp(finite(this.params.fadeOut, 0), 0, 500) * this.outputSampleRate / 1e3);
			if (fadeOutFrames > 0) amp *= Math.min(1, remainingSource / Math.max(1e-9, advance * fadeOutFrames));
		}
		const pan = clamp(finite(this.params.pan, 0), -1, 1);
		const panL = pan > 0 ? Math.cos(pan * Math.PI * .5) : 1;
		const panR = pan < 0 ? Math.cos(-pan * Math.PI * .5) : 1;
		const controller = this.channelVolume[voice.channel] / 127 * (this.channelExpression[voice.channel] / 127);
		const gain = amp * voice.velocityAmp * controller;
		voice.position += voice.direction * Math.abs(advance);
		voice.ageFrames++;
		this.projectBoundary(voice);
		if (!voice.loop && (voice.position >= voice.regionEnd || voice.position < voice.regionStart)) voice.active = false;
		return {
			left: samples.left * gain * panL,
			right: samples.right * gain * panR
		};
	}
	readVoiceSample(voice) {
		if (voice.loop && voice.crossfade > 0) {
			if (voice.direction > 0 && voice.position >= voice.loopEnd - voice.crossfade && voice.position < voice.loopEnd) {
				const u = (voice.position - (voice.loopEnd - voice.crossfade)) / voice.crossfade;
				return mixStereo(this.readHermite(voice.position), this.readHermite(voice.loopStart + voice.position - (voice.loopEnd - voice.crossfade)), u);
			}
			if (voice.direction < 0 && voice.position <= voice.loopStart + voice.crossfade && voice.position > voice.loopStart) {
				const u = (voice.loopStart + voice.crossfade - voice.position) / voice.crossfade;
				return mixStereo(this.readHermite(voice.position), this.readHermite(voice.loopEnd - (voice.loopStart + voice.crossfade - voice.position)), u);
			}
		}
		return this.readHermite(voice.position);
	}
	readHermite(position) {
		const base = Math.floor(position), t = position - base;
		return {
			left: hermitePrepared(this.pages, this.manifest, base, t, 0),
			right: hermitePrepared(this.pages, this.manifest, base, t, this.manifest.channelCount - 1)
		};
	}
	projectBoundary(voice) {
		if (!voice.loop) return;
		if (voice.pingPong) {
			if (voice.direction > 0 && voice.position >= voice.loopEnd) {
				voice.position = 2 * (voice.loopEnd - 1) - voice.position;
				voice.direction = -1;
			} else if (voice.direction < 0 && voice.position < voice.loopStart) {
				voice.position = 2 * voice.loopStart - voice.position;
				voice.direction = 1;
			}
		} else {
			const span = Math.max(1, voice.loopEnd - voice.loopStart - voice.crossfade);
			if (voice.direction > 0) while (voice.position >= voice.loopEnd) voice.position -= span;
			else while (voice.position < voice.loopStart) voice.position += span;
		}
	}
};
var ZERO_STEREO = Object.freeze({
	left: 0,
	right: 0
});
function hermitePrepared(store, manifest, base, t, channel) {
	const tap = (frame) => store.readSample(manifest.manifestId, integerClamp(frame, 0, manifest.totalFrames - 1), channel);
	const ym1 = tap(base - 1), y0 = tap(base), y1 = tap(base + 1), y2 = tap(base + 2);
	const c0 = y0, c1 = .5 * (y1 - ym1), c2 = ym1 - 2.5 * y0 + 2 * y1 - .5 * y2;
	return (((.5 * (y2 - ym1) + 1.5 * (y0 - y1)) * t + c2) * t + c1) * t + c0;
}
function mixStereo(a, b, progress) {
	const angle = clamp(progress, 0, 1) * Math.PI * .5, out = Math.cos(angle), incoming = Math.sin(angle);
	return {
		left: a.left * out + b.left * incoming,
		right: a.right * out + b.right * incoming
	};
}
function ampEnvelopeType(params, pitch = false) {
	return integerClamp(pitch ? params.penvType : params.ampEnvType, 0, 3);
}
function samplerEnvelopeLevel(params, ageFrames, sampleRate, pitch, releaseAge, releaseStart) {
	const type = ampEnvelopeType(params, pitch);
	const curveA = finite(params[pitch ? "penvCurveA" : "curveA"], 0);
	const curveD = finite(params[pitch ? "penvCurveD" : "curveD"], 0);
	const attack = Math.max(1, Math.round(clamp(finite(params[pitch ? "penvA" : "attack"], pitch ? .002 : .005), .001, 4) * sampleRate));
	const hold = type === 3 ? Math.max(0, Math.round(clamp(finite(params[pitch ? "penvHold" : "hold"], .02), 0, 2) * sampleRate)) : 0;
	const decay = type === 1 ? 0 : Math.max(0, Math.round(clamp(finite(params[pitch ? "penvD" : "decay"], pitch ? .18 : .1), 0, 4) * sampleRate));
	const sustain = type >= 2 ? clamp(finite(params[pitch ? "penvS" : "sustain"], pitch ? 0 : .7), 0, 1) : type === 1 ? 1 : 0;
	if (releaseAge > 0) return releaseStart * curveProgress(1 - releaseAge, finite(params[pitch ? "penvCurveR" : "curveR"], 0));
	if (ageFrames < attack) return curveProgress(ageFrames / attack, curveA);
	if (ageFrames < attack + hold) return 1;
	if (decay > 0 && ageFrames < attack + hold + decay) {
		const progress = curveProgress((ageFrames - attack - hold) / decay, curveD);
		return 1 + (sustain - 1) * progress;
	}
	return sustain;
}
function curveProgress(value, curve) {
	const u = clamp(value, 0, 1), c = clamp(finite(curve, 0), -1, 1), exponent = 1 + Math.abs(c) * 3;
	return c === 0 ? u : c > 0 ? Math.pow(u, exponent) : 1 - Math.pow(1 - u, exponent);
}
/**
* Run an owner's built-in chain, optionally interleaving external device slots.
*
* Returns `false` only when a slot refused. With no slots the walk is the one that shipped before
* I8.7, literally — same `copyStereo`, same loop, same order — so a graph with no external device
* cannot change by a sample.
*/
function processBuiltinChain(processors, input, output, frameCount, sidechain, slots) {
	copyStereo(input, output, frameCount);
	if (slots === void 0 || slots.length === 0) {
		for (const processor of processors) processor.processBlock(output, output, frameCount, sidechain);
		return true;
	}
	let slot = 0;
	for (let index = 0; index <= processors.length; index++) {
		while (slot < slots.length && slots[slot].chainIndex <= index) {
			if (!slots[slot].contribute(output, frameCount)) return false;
			slot++;
		}
		if (index < processors.length) processors[index].processBlock(output, output, frameCount, sidechain);
	}
	return true;
}
var UtilityProcessor = class {
	processorId;
	capabilities;
	bypass;
	coeffs;
	state;
	meters = /* @__PURE__ */ new Float64Array(2);
	constructor(descriptor, sampleRate) {
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.bypass = descriptor.bypass;
		const plan = planPortableKernel(descriptor, sampleRate);
		this.coeffs = plan.coeffs;
		this.state = new Float64Array(plan.stateSlots);
	}
	/** Peak of the last block, linear full scale. Metering — never canonical state (I8.1b). */
	get peakL() {
		return this.meters[0];
	}
	get peakR() {
		return this.meters[1];
	}
	process(transaction) {
		const input = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "main");
		const output = transaction.audioBuses.find((bus) => bus.direction === "output" && bus.purpose === "main");
		if (!input || !output) throw new RangeError(`utility '${this.processorId}' requires main input and output buses`);
		this.processBlock(input.channels, output.channels, transaction.engineInterval.frameCount);
	}
	processBlock(input, output, frameCount) {
		if (this.bypass) {
			if (input !== output) copyStereo(input, output, frameCount);
			return;
		}
		processUtility(this.coeffs, this.state, input[0], input[1] ?? input[0], output[0], output[1] ?? output[0], this.meters, frameCount);
	}
	reset(_discontinuity) {
		this.state.fill(0);
		this.meters.fill(0);
	}
	runtimeStateSlots = 2;
	captureRuntimeState(target, offset) {
		for (let slot = 0; slot < 2; slot++) target[offset + slot] = this.state[slot];
		return 2;
	}
	restoreRuntimeState(source, offset) {
		for (let slot = 0; slot < 2; slot++) this.state[slot] = source[offset + slot];
		return 2;
	}
};
/** The filter/EQ on the C++ EQ core (eqKernel.ts), the code Studio's live EQ and Filter run. */
function prepareFilterEq(descriptor, sampleRate) {
	const spec = eqKernelSpecOf(descriptor);
	return eqKernelStateIsComplete(spec) ? new CapturingFilterEqProcessor(descriptor, spec, sampleRate) : new FilterEqProcessor(descriptor, spec, sampleRate);
}
/**
* An EQ whose phase stage, spectral stage, limiter or dynamic bands keep state the core does not capture
* (eqKernelStateIsComplete): it declares no runtime-state capture, so a caller treats its state as not travelling
* rather than restoring the bands' sections alone over a stale FIR or detector.
*/
var FilterEqProcessor = class {
	processorId;
	capabilities;
	bypass;
	kernel;
	constructor(descriptor, spec, sampleRate) {
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.bypass = descriptor.bypass;
		this.kernel = new EqKernel(spec, sampleRate);
	}
	process(transaction) {
		const input = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "main");
		const output = transaction.audioBuses.find((bus) => bus.direction === "output" && bus.purpose === "main");
		if (!input || !output) throw new RangeError(`filter/EQ '${this.processorId}' requires main input and output buses`);
		this.processBlock(input.channels, output.channels, transaction.engineInterval.frameCount);
	}
	processBlock(input, output, frameCount) {
		if (this.bypass) {
			if (input !== output) copyStereo(input, output, frameCount);
			return;
		}
		this.kernel.process(input[0], input[1] ?? input[0], output[0], output[1] ?? output[0], frameCount);
	}
	reset(_discontinuity) {
		this.kernel.reset();
	}
};
/** A filter or EQ whose whole state is its bands' sections (eqKernelStateIsComplete), which it captures. */
var CapturingFilterEqProcessor = class extends FilterEqProcessor {
	constructor(descriptor, spec, sampleRate) {
		super(descriptor, spec, sampleRate);
		this.runtimeStateSlots = this.kernel.stateSlots;
	}
	runtimeStateSlots;
	captureRuntimeState(target, offset) {
		return this.kernel.captureState(target, offset);
	}
	restoreRuntimeState(source, offset) {
		return this.kernel.restoreState(source, offset);
	}
};
/**
* Plugin spike S1 (docs/modular/plugin-spike-brief.md): the dynamics kernel DynamicsProcessor runs, which only the
* spike's measurement (plugins/core/spikes/portable-dsp-wasm.spike.test.ts) replaces, with the C kernel's wasm
* build. No product path calls the setter, so Studio always runs `processDynamics`.
*/
var dynamicsKernel = processDynamics;
var DynamicsProcessor = class {
	processorId;
	capabilities;
	bypass;
	useSidechain;
	coeffs;
	state;
	constructor(descriptor, sampleRate) {
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.bypass = descriptor.bypass;
		const plan = planPortableKernel(descriptor, sampleRate);
		this.coeffs = plan.coeffs;
		this.state = new Float64Array(plan.stateSlots);
		this.useSidechain = plan.usesSidechain;
		this.runtimeStateSlots = this.state.length;
	}
	process(transaction) {
		const input = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "main");
		const output = transaction.audioBuses.find((bus) => bus.direction === "output" && bus.purpose === "main");
		const sidechain = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "sidechain");
		if (!input || !output) throw new RangeError(`dynamics '${this.processorId}' requires main input and output buses`);
		this.processBlock(input.channels, output.channels, transaction.engineInterval.frameCount, sidechain?.channels);
	}
	processBlock(input, output, frameCount, sidechain) {
		if (this.bypass) {
			if (input !== output) copyStereo(input, output, frameCount);
			return;
		}
		const key = this.useSidechain && sidechain ? sidechain : input;
		dynamicsKernel(this.coeffs, this.state, input[0], input[1] ?? input[0], key[0], key[1] ?? key[0], output[0], output[1] ?? output[0], frameCount);
	}
	reset(_discontinuity) {
		this.state.fill(0);
	}
	runtimeStateSlots;
	captureRuntimeState(target, offset) {
		const slots = this.state.length;
		for (let slot = 0; slot < slots; slot++) target[offset + slot] = this.state[slot];
		return slots;
	}
	restoreRuntimeState(source, offset) {
		const slots = this.state.length;
		for (let slot = 0; slot < slots; slot++) this.state[slot] = source[offset + slot];
		return slots;
	}
};
var SaturationProcessor = class {
	processorId;
	capabilities;
	bypass;
	useSidechain;
	coeffs;
	state;
	constructor(descriptor, sampleRate) {
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.bypass = descriptor.bypass;
		const plan = planPortableKernel(descriptor, sampleRate);
		this.coeffs = plan.coeffs;
		this.state = new Float64Array(plan.stateSlots);
		this.useSidechain = plan.usesSidechain;
	}
	process(transaction) {
		const input = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "main");
		const output = transaction.audioBuses.find((bus) => bus.direction === "output" && bus.purpose === "main");
		const sidechain = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "sidechain");
		if (!input || !output) throw new RangeError(`saturator '${this.processorId}' requires main input and output buses`);
		this.processBlock(input.channels, output.channels, transaction.engineInterval.frameCount, sidechain?.channels);
	}
	processBlock(input, output, frameCount, sidechain) {
		if (this.bypass) {
			if (input !== output) copyStereo(input, output, frameCount);
			return;
		}
		const key = this.useSidechain && sidechain ? sidechain : input;
		processSaturation(this.coeffs, this.state, input[0], input[1] ?? input[0], key[0], key[1] ?? key[0], output[0], output[1] ?? output[0], frameCount);
	}
	reset(_discontinuity) {
		this.state.fill(0);
	}
	runtimeStateSlots = 364;
	captureRuntimeState(target, offset) {
		for (let slot = 0; slot < 364; slot++) target[offset + slot] = this.state[slot];
		return 364;
	}
	restoreRuntimeState(source, offset) {
		for (let slot = 0; slot < 364; slot++) this.state[slot] = source[offset + slot];
		return 364;
	}
};
/**
* I8.31 — `quantiseDelayReadPosition` and `DELAY_LINE_SECONDS` were DELETED here, and the deletion
* is the answer to a question I8.30 left open rather than a tidy-up.
*
* I8.29 and I8.30 established that a live `DelayNode` reads at
* `round(seconds * sampleRate / ulp) * ulp`, with `ulp = 2^(floor(log2(lineFrames)) - 23)` — the
* float32 ulp at the magnitude of the line `buildDelay` allocated, which at 6.2 s is 1/32 of a
* sample. Mechanism A could not reach bit-exact without it (interpolating at the true position
* alone left the isolating case at peak 0.0125), so I8.30 adopted it and recorded the cost: the
* compiled kernel became pinned to `MAX_DELAY_SEC`, and "retiring the live `DelayNode` will make A2
* a compatibility behavior rather than a correctness one".
*
* I8.31 retired that node. The live Delay's storage is `delay-line.worklet.ts`, whose read position
* is `delayLineReadFrames(seconds, sampleRate)` — the true fractional position, with no grid at
* all — so there is no longer anything for a quantiser to match. Keeping it would have been strictly
* worse in two ways at once: it would deliberately reproduce an artifact of Chrome's line
* allocation inside this repository's own DSP, and it would put the two sides back into
* disagreement, because the worklet does not quantise. Measured rather than argued: with the
* quantiser left in the kernel and the worklet live, `delay-open-loop-fractional-44k` and
* `delay-synced-130bpm-44k` leave bit-exact; with it gone they stay there.
*
* The measurement itself is not discarded — it is a true statement about a `DelayNode`, and
* `buildDelay` still builds two of them when the worklet module fails to register.
* {@link DELAY_READ_POSITION_LAW} keeps it, under a banner saying whose behavior it now describes.
*
* What replaces it is one `Math.fround`, and it mirrors this repository's own node rather than the
* browser's: the live line's delay time arrives as an `AudioParam`, which is float32 (`0.007` reads
* back as `0.007000000216066837` inside a worklet, measured in Google Chrome 152), so the compiled
* kernel rounds its authored milliseconds the same way before asking the shared
* `delayLineReadFrames` for a position.
*/
/**
* I8.34 — the compiled feedback rack, and why it is not a second mixer.
*
* ## What it is a model OF
*
* `buildDelay`'s feedback bus is
*
* ```text
* line send tap -> per-line saturation -> fbMerge -> [ the authored rack, in order ] -> chainOut
*               -> fbSplit -> routing gains (x feedback) -> the line inputs
* ```
*
* and `defaultEffect('delay')` seeds that rack with a 150 Hz highpass and a 6.5 kHz lowpass, so
* every Delay the Add Effect menu creates has one. Until this packet a compiled program had no
* representation of it at all and the kernel recirculated the raw line taps — a delay whose repeats
* are meant to darken and thin did neither. The rack now arrives as `descriptor.chain`, and the
* loop below runs it exactly where the wiring above puts it: on the two RAW line taps, before the
* routing cross and before the feedback gain.
*
* It is a strictly serial chain inside one processor's own recirculation. No summing bus, no send,
* no sidechain, no PDC solving — invariant #9's "one mixer, one PDC solver" is untouched, and the
* owner's latency graph never sees these devices, on either side (`chainLatencySamples` sums an
* owner's TOP-LEVEL effects, and a delay declares no latency).
*
* ## The one number, and why it is not the live compensation
*
* I8.31 left the live rack outside the delay-line worklet — real `AudioNode` devices with their
* per-boundary `LevelTap`s and `findNested` intact — so the live feedback path is still a Web Audio
* cycle, and a cycle costs exactly one render quantum per traversal. The worklet cancels that by
* reading its feedback send `blockLength + loopExtraFrames` frames EARLY, where `loopExtraFrames`
* is `chainLatencySamples(rack)`.
*
* **This kernel subtracts the rack's declared latency and NOT the quantum**, and the difference is
* the whole of the double-counting risk the charter names:
*
* - `blockLength` exists in the live number only because a Web Audio graph cycle exists. There is
*   no cycle here — the rack is called synchronously between the ring read and the ring write — so
*   there is nothing to cancel. Subtracting it would move every compiled echo a quantum early, and
*   §19.2 forbids a scheduling parameter from reaching the DSP in the first place.
* - `rackLatencyFrames` exists on BOTH sides for the same reason: a rack device that delays its own
*   output by `L` lengthens the recirculation by `L`. Live compensates it by reading the send `L`
*   earlier; this reads the RACK FEED tap `L` earlier. Both leave the recirculation period at the
*   authored `time`, and the wet tap — which does not pass through the rack — is read at the full
*   `time` on both sides.
*
* Written out, with `d` the authored delay in frames and `f` the rack's latency-free response: live
* feeds the rack `ring[s - (d - blockLength - L)]` at frame `s`, the rack emits `f` of that `L`
* frames later, and the cycle delivers it `blockLength` frames later still — so `ring[t]` receives
* `f(ring[t - d])`. Here the rack is fed `ring[t - (d - L)]`, emits `f` of it `L` frames later, and
* that lands in `ring[t]` — `f(ring[t - d])` again. The two terms cancel independently, which is
* why removing either one from either side is a measurable defect rather than a wash.
*
* ## What it does NOT reach, stated rather than left to be discovered
*
* A live loop through external nodes is at least one render quantum long whatever the worklet does,
* so when `d` is no longer than `blockLength + L` the live send tap clamps at 0 and the live period
* floors at `blockLength + L` instead of `d`. This kernel has no such floor and must not acquire
* one — it would be a render quantum baked into DSP. `delayCompiledSubstitutions` reports that
* region instead. It is not new with the rack: it has been true of every delay shorter than one
* quantum since I8.31, and nothing reported it until this packet.
*
* ## Blocking
*
* The rack is run over chunks of at most `floor(min(feed taps))` frames, because a ring read that
* far back cannot alias a sample this chunk is about to write. At the catalog default (300 ms,
* 14,400 frames at 48 kHz) that is the whole block; at a 1 ms delay it is 48 frames; it never falls
* below 1, which is a per-sample rack and still correct. §17.6's block-schedule independence is
* what makes the chunking free: a processor whose output depends on how its input was cut into
* blocks would be non-conformant already, and `deviceQualification.test.ts` asserts a racked delay
* renders identically over `[64,128,32,256,7]`, `[1]`, `[2048]` and `[512]`.
*/
var TimeProcessor = class {
	processorId;
	capabilities;
	params;
	bypass;
	type;
	delayFramesL;
	delayFramesR;
	rings;
	position = 0;
	dampL = 0;
	dampR = 0;
	sampleRate;
	/** I8.34 — the authored feedback rack, prepared. Empty for every device that has none. */
	rack = [];
	/** Frames the rack's own ENABLED devices declare. `chainLatencySamples`' rule, one level down. */
	rackLatencyFrames = 0;
	/** Read positions for the rack feed taps: the wet taps less {@link rackLatencyFrames}. */
	feedFramesL = 0;
	feedFramesR = 0;
	/** Longest chunk the rack may be run over without a ring read aliasing this chunk's writes. */
	rackChunkFrames = 0;
	rackInput = null;
	rackOutput = null;
	constructor(descriptor, sampleRate) {
		this.sampleRate = sampleRate;
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.params = descriptor.params;
		this.bypass = descriptor.bypass;
		this.type = descriptor.type;
		if (descriptor.type === "sampleDelay") {
			const left = Math.round(clamp(finite(descriptor.params.delayL, 0), 0, 4800));
			this.delayFramesL = left;
			this.delayFramesR = finite(descriptor.params.link, 1) >= .5 ? left : Math.round(clamp(finite(descriptor.params.delayR, 0), 0, 4800));
		} else if (descriptor.type === "delay") {
			const routing = Math.round(clamp(finite(descriptor.params.routing, 0), 0, 2));
			const millisecondsL = clamp(finite(descriptor.params.time, 300), 1, 2e3);
			const millisecondsR = routing === 1 ? millisecondsL : clamp(finite(descriptor.params.timeR, descriptor.params.time ?? 300), 1, 2e3);
			this.delayFramesL = Math.max(1, delayLineFrames(millisecondsL / 1e3, sampleRate));
			this.delayFramesR = Math.max(1, delayLineFrames(millisecondsR / 1e3, sampleRate));
		} else {
			const size = descriptor.type === "algoverb" ? .025 + clamp(finite(descriptor.params.size, .6), 0, 1) * .12 : clamp(finite(descriptor.params.size, 2), .1, 8) * .037;
			const predelay = clamp(finite(descriptor.params.predelay, 20), 0, 200) * sampleRate / 1e3;
			this.delayFramesL = Math.max(1, Math.round(predelay + size * sampleRate));
			this.delayFramesR = Math.max(1, Math.round(predelay + size * sampleRate * 1.173));
		}
		const ringLength = Math.ceil(Math.max(this.delayFramesL, this.delayFramesR)) + 1;
		this.rings = [new Float32Array(ringLength), new Float32Array(ringLength)];
		const rack = descriptor.type === "delay" ? descriptor.chain ?? [] : [];
		if (rack.length) {
			this.rack = rack.map((nested) => prepareBuiltinProcessor(nested, sampleRate));
			this.rackLatencyFrames = compiledRackLatencyFrames(descriptor);
			this.feedFramesL = Math.max(1, this.delayFramesL - this.rackLatencyFrames);
			this.feedFramesR = Math.max(1, this.delayFramesR - this.rackLatencyFrames);
			const quantum = Math.max(1, Math.round(finite(descriptor.capabilities.maxQuantum, 2048)));
			this.rackChunkFrames = Math.max(1, Math.min(quantum, Math.floor(Math.min(this.feedFramesL, this.feedFramesR))));
			this.rackInput = [new Float32Array(quantum), new Float32Array(quantum)];
			this.rackOutput = [new Float32Array(quantum), new Float32Array(quantum)];
		}
		this.runtimeStateSlots = 3 + ringLength * 2 + this.rack.reduce((sum, nested) => sum + (nested.runtimeStateSlots ?? 0), 0);
	}
	process(transaction) {
		const input = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "main");
		const output = transaction.audioBuses.find((bus) => bus.direction === "output" && bus.purpose === "main");
		if (!input || !output) throw new RangeError(`delay/reverb '${this.processorId}' requires main input and output buses`);
		this.processBlock(input.channels, output.channels, transaction.engineInterval.frameCount);
	}
	processBlock(input, output, frameCount) {
		if (this.bypass) {
			if (input !== output) copyStereo(input, output, frameCount);
			return;
		}
		const inputRight = input[1] ?? input[0], ringLength = this.rings[0].length;
		const mix = this.type === "sampleDelay" ? 1 : clamp(finite(this.params.mix, .3), 0, 1);
		const feedback = this.type === "sampleDelay" ? 0 : this.type === "delay" ? clamp(finite(this.params.feedback, .35), 0, .95) : Math.pow(.001, Math.max(this.delayFramesL, this.delayFramesR) / (Math.max(.2, finite(this.params.decay, 2.5)) * this.sampleRate));
		const damping = this.type === "delay" || this.type === "sampleDelay" ? 0 : clamp(finite(this.params.damping, .4), 0, .98);
		const routing = this.type === "delay" ? Math.round(clamp(finite(this.params.routing, 0), 0, 2)) : 0;
		const fractional = this.type === "delay";
		const encode = fractional && routing !== 0;
		const decode = fractional && routing === 2;
		const encodeL0 = .5, encodeR0 = .5;
		const encodeL1 = routing === 2 ? .5 : 0;
		const encodeR1 = routing === 2 ? -.5 : 0;
		const rack = this.rack, rackInput = this.rackInput, rackOutput = this.rackOutput;
		const racked = rack.length > 0 && rackInput !== null && rackOutput !== null;
		let position = this.position;
		let start = 0;
		while (start < frameCount) {
			const size = racked ? Math.min(this.rackChunkFrames, frameCount - start) : frameCount - start;
			if (racked) {
				let scan = position;
				for (let frame = 0; frame < size; frame++) {
					rackInput[0][frame] = this.read(0, scan, this.feedFramesL, true);
					rackInput[1][frame] = this.read(1, scan, this.feedFramesR, true);
					scan++;
					if (scan === ringLength) scan = 0;
				}
				processBuiltinChain(rack, rackInput, rackOutput, size);
			}
			for (let frame = start; frame < start + size; frame++) {
				const dryL = finite(input[0][frame], 0), dryR = finite(inputRight[frame], 0);
				const line0 = this.delayFramesL === 0 ? dryL : this.read(0, position, this.delayFramesL, fractional);
				const line1 = this.delayFramesR === 0 ? dryR : this.read(1, position, this.delayFramesR, fractional);
				let wetL = decode ? line0 + line1 : line0;
				let wetR = decode ? line0 - line1 : line1;
				if (damping > 0) {
					this.dampL += (wetL - this.dampL) * (1 - damping);
					this.dampR += (wetR - this.dampR) * (1 - damping);
					wetL = this.dampL;
					wetR = this.dampR;
				}
				const rack0 = racked ? rackOutput[0][frame - start] : line0;
				const rack1 = racked ? rackOutput[1][frame - start] : line1;
				const feedL = fractional ? routing === 1 ? rack1 : rack0 : routing === 1 ? wetR : wetL;
				const feedR = fractional ? routing === 1 ? rack0 : rack1 : routing === 1 ? wetL : wetR;
				if (this.delayFramesL > 0) this.rings[0][position] = Math.fround((encode ? dryL * encodeL0 + dryR * encodeR0 : dryL) + feedL * feedback) || 0;
				if (this.delayFramesR > 0) this.rings[1][position] = Math.fround((encode ? dryL * encodeL1 + dryR * encodeR1 : dryR) + feedR * feedback) || 0;
				output[0][frame] = Math.fround(dryL + (wetL - dryL) * mix) || 0;
				output[1][frame] = Math.fround(dryR + (wetR - dryR) * mix) || 0;
				position++;
				if (position === ringLength) position = 0;
			}
			start += size;
		}
		this.position = position;
	}
	/**
	* One line's output at `position`.
	*
	* `fractional` is the `delay` family's mechanism A1: the live node interpolates linearly between
	* the two frames straddling its read position, where a plain ring rounds — up to half a sample of
	* timing error. I8.31 moved the interpolation itself into {@link readDelayLine}, which is the
	* function `delay-line.worklet.ts` reads the LIVE ring with: one function, both callers, so the
	* two spellings cannot drift. The non-fractional branch is the other three families in this class
	* (`sampleDelay`, `reverb`, `algoverb`) and is left exactly as it was.
	*/
	read(channel, position, delayFrames, fractional) {
		const ring = this.rings[channel], length = ring.length;
		if (!fractional) return ring[(position - delayFrames + length) % length];
		return readDelayLine(ring, position, delayFrames);
	}
	reset(discontinuity) {
		this.rings[0].fill(0);
		this.rings[1].fill(0);
		this.position = 0;
		this.dampL = 0;
		this.dampR = 0;
		for (const nested of this.rack) nested.reset(discontinuity);
	}
	runtimeStateSlots;
	captureRuntimeState(target, offset) {
		target[offset] = this.position;
		target[offset + 1] = this.dampL;
		target[offset + 2] = this.dampR;
		let cursor = offset + 3;
		for (let channel = 0; channel < 2; channel++) {
			const line = this.rings[channel];
			for (let frame = 0; frame < line.length; frame++) target[cursor + frame] = line[frame];
			cursor += line.length;
		}
		for (const nested of this.rack) cursor += nested.captureRuntimeState?.(target, cursor) ?? 0;
		return cursor - offset;
	}
	restoreRuntimeState(source, offset) {
		this.position = source[offset];
		this.dampL = source[offset + 1];
		this.dampR = source[offset + 2];
		let cursor = offset + 3;
		for (let channel = 0; channel < 2; channel++) {
			const line = this.rings[channel];
			for (let frame = 0; frame < line.length; frame++) line[frame] = source[cursor + frame];
			cursor += line.length;
		}
		for (const nested of this.rack) cursor += nested.restoreRuntimeState?.(source, cursor) ?? 0;
		return cursor - offset;
	}
};
/**
* I8.32 — the compiled convolution reverb.
*
* ## What it is a model OF
*
* `buildReverb` is not a bare `ConvolverNode`. Its wet path is
*
* ```text
* input -> preDelay(DelayNode) -> convolver -> modDelay(DelayNode, 8 ms base, LFO-modulated)
*       -> highpass -> lowpass -> M/S width matrix -> duck/gate -> wet
* ```
*
* with an **equal-power** dry/wet law (`mixLaw`), and every arrow is a float32 bus — which is why
* {@link roundToFloat32} appears once per node here and not decoratively. The response is
* `buildImpulse`'s seeded decaying noise or a user IR, and the normalization Chrome derives from the
* whole buffer is folded into the response by {@link planConvolution} rather than applied to the
* rendered signal, because that is where the browser applies it.
*
* ## What this deliberately does NOT model, measured rather than assumed
*
* - **The duck/gate**, when `scMode` is 1 or 2. At `scMode: 0` — the catalog default — the two
*   series gains are exactly 1 and the shapers drive them through gains of exactly 0, so the stage
*   is an identity and modelling it would be modelling nothing. Engaged, it is a rectifier, a 16 Hz
*   envelope and a shaper; that is `UNMODELLED_DEVICE_MODES`, not silence.
*
* The LFO used to be the second entry here: the live device read a band-limited Chrome wavetable
* and this read `Math.sin`. I8.33 retired that node — `buildReverb` drives its modulation delay
* from `reverb-lfo.worklet.ts`, which calls the same `advanceReverbLfoPhase` and
* `reverbLfoModulationSeconds` this does. It is one implementation with two callers now, not a
* modelled difference.
*
* ## Units, and the trap the delay line already fell into
*
* I8.31 established that the compiled `delay`'s time must be rounded to float32 **in frames**,
* because the live delay line receives frames through an `AudioParam`. A `DelayNode` is the other
* case: its `delayTime` is in **seconds**, so the float32 rounding happens to the seconds and the
* multiplication by the sample rate happens after — `Math.fround(0.008) * 48000` is 384.0000182 and
* `Math.fround(0.008 * 48000)` is 384. Reusing `delayLineFrames` here would have been the wrong
* unit for the right-looking reason.
*/
var ConvolutionReverbProcessor = class {
	processorId;
	capabilities;
	runtimeStateSlots;
	bypass;
	sampleRate;
	plans;
	states;
	/** Pre-delay and modulation delay lines, float32 because a `DelayNode` buffer is. */
	preRings;
	modRings;
	preFrames;
	preBufferFrames;
	modBufferFrames;
	modBaseSeconds;
	modDepthSeconds;
	lfoFrequency;
	/** Radians of LFO phase one frame advances — constant, because a compiled parameter is. */
	lfoPhaseStep;
	/** Radians in `[0, 2*PI)`, 0 at the processor's frame 0 and after every `reset`. */
	lfoPhase = 0;
	/** Five RBJ coefficients each; the highpass then the lowpass, as the wet path meets them. */
	highpass = /* @__PURE__ */ new Float64Array(5);
	lowpass = /* @__PURE__ */ new Float64Array(5);
	/** `z1`/`z2` per section per channel: HP L, LP L, HP R, LP R. */
	filterState = /* @__PURE__ */ new Float64Array(8);
	widthSame;
	widthCross;
	wetGain;
	dryGain;
	frames = 0;
	constructor(descriptor, sampleRate, impulseSamples) {
		const media = descriptor.impulseMedia;
		this.processorId = descriptor.id;
		this.capabilities = descriptor.capabilities;
		this.bypass = descriptor.bypass;
		this.sampleRate = sampleRate;
		const params = descriptor.params;
		if (media.sampleRate !== sampleRate) throw new RangeError(`reverb '${descriptor.id}' was handed an impulse response prepared at ${media.sampleRate} Hz and the render rate is ${sampleRate} Hz`);
		const channels = media.kind === "synthesized" ? synthesizeImpulseResponse(sampleRate, finite(params.size, 2), finite(params.decay, 2.5), finite(params.damping, 0), finite(params.reverse, 0) >= .5) : impulseSamples?.[media.contentId];
		if (!channels || channels.length === 0) throw new RangeError(`reverb '${descriptor.id}' declares impulse media '${media.contentId}' and no samples were supplied for it`);
		if (channels[0].length !== media.frames) throw new RangeError(`reverb '${descriptor.id}' impulse media declares ${media.frames} frames and carries ${channels[0].length}`);
		const scale = media.normalizationScale;
		const left = planConvolution(channels[0], scale);
		const right = planConvolution(channels[1] ?? channels[0], scale);
		this.plans = [left, right];
		this.states = [createConvolutionState(left), createConvolutionState(right)];
		const preSeconds = Math.fround(clamp(finite(params.predelay, 20) / 1e3, 0, .5));
		this.preFrames = delayNodeFrames(preSeconds, sampleRate);
		this.preBufferFrames = webAudioDelayBufferFrames(1, sampleRate);
		const preLength = Math.ceil(this.preFrames) + 2;
		this.preRings = [new Float32Array(preLength), new Float32Array(preLength)];
		this.modBaseSeconds = Math.fround(.008);
		this.modDepthSeconds = reverbModDepthSeconds(finite(params.modDepth, 0));
		this.lfoFrequency = reverbModRateHz(finite(params.modRate, .4));
		this.lfoPhaseStep = reverbLfoPhaseStep(this.lfoFrequency, sampleRate);
		this.modBufferFrames = webAudioDelayBufferFrames(.1, sampleRate);
		const modLength = Math.ceil(delayNodeFrames(this.modBaseSeconds + this.modDepthSeconds, sampleRate)) + 2;
		this.modRings = [new Float32Array(modLength), new Float32Array(modLength)];
		const q = Math.pow(10, Math.fround(1) / 20);
		writeBiquad(this.highpass, "highpass", Math.fround(clamp(finite(params.lowCut, 20), 20, 2e4)), q, sampleRate);
		writeBiquad(this.lowpass, "lowpass", Math.fround(clamp(finite(params.highCut, 2e4), 20, 2e4)), q, sampleRate);
		const width = clamp(finite(params.width, 1), 0, 2);
		this.widthSame = Math.fround(.5 * (1 + width));
		this.widthCross = Math.fround(.5 * (1 - width));
		const law = mixLaw(clamp(finite(params.mix, .3), 0, 1));
		this.wetGain = Math.fround(law.wet);
		this.dryGain = Math.fround(law.dry);
		this.runtimeStateSlots = 2 + preLength * 2 + modLength * 2 + this.filterState.length + convolutionStateSlots(left) + convolutionStateSlots(right);
	}
	process(transaction) {
		const input = transaction.audioBuses.find((bus) => bus.direction === "input" && bus.purpose === "main");
		const output = transaction.audioBuses.find((bus) => bus.direction === "output" && bus.purpose === "main");
		if (!input || !output) throw new RangeError(`reverb '${this.processorId}' requires main input and output buses`);
		this.processBlock(input.channels, output.channels, transaction.engineInterval.frameCount);
	}
	processBlock(input, output, frameCount) {
		if (this.bypass) {
			if (input !== output) copyStereo(input, output, frameCount);
			return;
		}
		const inputRight = input[1] ?? input[0];
		const preLength = this.preRings[0].length;
		const modLength = this.modRings[0].length;
		const modBase = this.modBaseSeconds;
		const depth = this.modDepthSeconds;
		const wetPath = WET_SCRATCH;
		for (let frame = 0; frame < frameCount; frame++) {
			const dryL = finite(input[0][frame], 0);
			const dryR = finite(inputRight[frame], 0);
			const preIndex = this.frames % preLength;
			const modIndex = this.frames % modLength;
			const modulation = reverbLfoModulationSeconds(this.lfoPhase, depth);
			this.lfoPhase = advanceReverbLfoPhase(this.lfoPhase, this.lfoPhaseStep);
			const modFrames = delayNodeFrames(Math.fround(modBase + modulation), this.sampleRate);
			for (let channel = 0; channel < 2; channel++) {
				const dry = channel === 0 ? dryL : dryR;
				this.preRings[channel][preIndex] = dry;
				const delayed = Math.fround(readDelayNode(this.preRings[channel], this.frames, this.preFrames, this.preBufferFrames));
				const convolved = Math.fround(convolveSample(this.plans[channel], this.states[channel], delayed));
				this.modRings[channel][modIndex] = convolved;
				const modulated = Math.fround(readDelayNode(this.modRings[channel], this.frames, modFrames, this.modBufferFrames));
				const base = channel * 4;
				const highpassed = roundToFloat32(portableBiquad(this.highpass, 0, this.filterState, base, modulated));
				wetPath[channel] = roundToFloat32(portableBiquad(this.lowpass, 0, this.filterState, base + 2, highpassed));
			}
			const wetL = Math.fround(Math.fround(this.widthSame * wetPath[0]) + Math.fround(this.widthCross * wetPath[1]));
			const wetR = Math.fround(Math.fround(this.widthCross * wetPath[0]) + Math.fround(this.widthSame * wetPath[1]));
			output[0][frame] = Math.fround(Math.fround(this.dryGain * dryL) + Math.fround(this.wetGain * wetL)) || 0;
			output[1][frame] = Math.fround(Math.fround(this.dryGain * dryR) + Math.fround(this.wetGain * wetR)) || 0;
			this.frames++;
		}
	}
	reset(_discontinuity) {
		this.frames = 0;
		this.lfoPhase = 0;
		this.preRings[0].fill(0);
		this.preRings[1].fill(0);
		this.modRings[0].fill(0);
		this.modRings[1].fill(0);
		this.filterState.fill(0);
		resetConvolutionState(this.states[0]);
		resetConvolutionState(this.states[1]);
	}
	captureRuntimeState(target, offset) {
		let cursor = offset;
		target[cursor++] = this.frames;
		target[cursor++] = this.lfoPhase;
		for (let channel = 0; channel < 2; channel++) {
			const ring = this.preRings[channel];
			for (let frame = 0; frame < ring.length; frame++) target[cursor + frame] = ring[frame];
			cursor += ring.length;
		}
		for (let channel = 0; channel < 2; channel++) {
			const ring = this.modRings[channel];
			for (let frame = 0; frame < ring.length; frame++) target[cursor + frame] = ring[frame];
			cursor += ring.length;
		}
		for (let slot = 0; slot < this.filterState.length; slot++) target[cursor + slot] = this.filterState[slot];
		cursor += this.filterState.length;
		for (let channel = 0; channel < 2; channel++) cursor += captureConvolutionState(this.plans[channel], this.states[channel], target, cursor);
		return cursor - offset;
	}
	restoreRuntimeState(source, offset) {
		let cursor = offset;
		this.frames = source[cursor++];
		this.lfoPhase = source[cursor++];
		for (let channel = 0; channel < 2; channel++) {
			const ring = this.preRings[channel];
			for (let frame = 0; frame < ring.length; frame++) ring[frame] = source[cursor + frame];
			cursor += ring.length;
		}
		for (let channel = 0; channel < 2; channel++) {
			const ring = this.modRings[channel];
			for (let frame = 0; frame < ring.length; frame++) ring[frame] = source[cursor + frame];
			cursor += ring.length;
		}
		for (let slot = 0; slot < this.filterState.length; slot++) this.filterState[slot] = source[cursor + slot];
		cursor += this.filterState.length;
		for (let channel = 0; channel < 2; channel++) cursor += restoreConvolutionState(this.plans[channel], this.states[channel], source, cursor);
		return cursor - offset;
	}
};
/** Preallocated two-slot scratch for the wet pair between the filters and the width matrix. */
var WET_SCRATCH = /* @__PURE__ */ new Float64Array(2);
/** One RBJ section's five coefficients, from the repository cookbook `buildReverb`'s nodes use. */
function writeBiquad(target, type, frequency, q, sampleRate) {
	const section = biquadCoeffs(type, frequency, q, 0, sampleRate);
	target[0] = section.b0;
	target[1] = section.b1;
	target[2] = section.b2;
	target[3] = section.a1;
	target[4] = section.a2;
}
function copyStereo(input, output, frameCount) {
	if (input === output) return;
	const inputRight = input[1] ?? input[0];
	for (let frame = 0; frame < frameCount; frame++) {
		output[0][frame] = input[0][frame];
		output[1][frame] = inputRight[frame];
	}
}
var clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
var finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
var integerClamp = (value, minimum, maximum) => Math.round(clamp(finite(value, minimum), minimum, maximum));
//#endregion
//#region src/worklets/studioEngine/panLaw.ts
var HALF_PI = Math.PI / 2;
/**
* A pan value the compiled model may carry.
*
* The live node clamps (`AudioParam` clamps to its `[-1, 1]` range, and the clip panner is clamped
* by hand) and **throws** on a non-finite assignment. Neither is a thing to reproduce quietly: a
* clamped render is a different mix than the project asked for, so the export authority refuses an
* out-of-range pan by name instead of rendering the clamp.
*/
var isRepresentablePan = (pan) => Number.isFinite(pan) && pan >= -1 && pan <= 1;
/**
* The two gains the shipped node derives for `pan` under `law`.
*
* Under the mono law these are the left/right gains applied to the single input channel. Under the
* stereo law they are the fold coefficients: which side they are applied to depends on
* {@link panFoldsLeft}.
*/
function panGainLeft(law, pan) {
	return Math.cos(panRadians(law, pan));
}
function panGainRight(law, pan) {
	return Math.sin(panRadians(law, pan));
}
/** `true` when the stereo law folds the right channel into the left (`pan <= 0`). */
var panFoldsLeft = (pan) => Math.fround(pan) <= 0;
function panRadians(law, pan) {
	const value = Math.fround(pan);
	if (law === "mono") return (value * .5 + .5) * HALF_PI;
	return (value <= 0 ? Math.fround(value + 1) : value) * HALF_PI;
}
/**
* Write `source` panned by `pan` into `destination`, one block, no allocation.
*
* `source` and `destination` are two-channel block storage and may not alias. Under the mono law
* only `source[0]` is read, because the node's input genuinely has one channel there — the mixer's
* own buffers are stereo, and a mono media page is published to both of them, so reading channel 0
* is reading the single channel rather than discarding half a signal.
*
* This is the only place either law is applied. A caller that needs the gains alone still gets them
* from the same three functions above, so there is one derivation of the angle in the engine.
*/
function applyPanBlock(law, pan, source, destination, frameCount) {
	const left = panGainLeft(law, pan);
	const right = panGainRight(law, pan);
	const sourceLeft = source[0];
	const sourceRight = source[1];
	const destinationLeft = destination[0];
	const destinationRight = destination[1];
	if (law === "mono") {
		for (let frame = 0; frame < frameCount; frame++) {
			const value = sourceLeft[frame];
			destinationLeft[frame] = Math.fround(value * left);
			destinationRight[frame] = Math.fround(value * right);
		}
		return;
	}
	if (panFoldsLeft(pan)) {
		for (let frame = 0; frame < frameCount; frame++) {
			const l = sourceLeft[frame];
			const r = sourceRight[frame];
			destinationLeft[frame] = Math.fround(l + r * left);
			destinationRight[frame] = Math.fround(r * right);
		}
		return;
	}
	for (let frame = 0; frame < frameCount; frame++) {
		const l = sourceLeft[frame];
		const r = sourceRight[frame];
		destinationLeft[frame] = Math.fround(l * left);
		destinationRight[frame] = Math.fround(r + l * right);
	}
}
//#endregion
//#region src/worklets/studioEngine/audioParamTimeline.ts
var MAX_EVENTS = 65536;
var MAX_BOUNDARY_FRAME = 2147483647;
/**
* The frame on which an event scheduled at `time` first takes effect.
*
* `ceil(time * sampleRate)` in double. See the module header for why this is not the same as
* comparing `time` against `frame / sampleRate`.
*/
function paramEventFrame(time, sampleRate) {
	return Math.ceil(time * sampleRate);
}
/**
* The measured `linearRampToValueAtTime` law.
*
* `value1`/`value2` must already be float32 values — an `AudioParam` stores float32, so a caller
* handing doubles is describing a timeline no browser could have been given.
*/
function linearRampValue(value1, time1, value2, time2, time) {
	const k = Math.fround(1 / (time2 - time1));
	const delta = Math.fround(value2 - value1);
	const position = Math.fround((time - time1) * k);
	return Math.fround(value1 + Math.fround(delta * position));
}
/** Whether a compiled envelope describes a timeline the live `AudioParam` could have been given. */
function isRepresentableParamEnvelope(envelope) {
	if (envelope === null || envelope === void 0) return false;
	if (!Number.isFinite(envelope.intrinsic)) return false;
	const events = envelope.events;
	if (!Array.isArray(events) || events.length > MAX_EVENTS) return false;
	let previousTime = -Infinity;
	for (let index = 0; index < events.length; index++) {
		const event = events[index];
		if (event === void 0) return false;
		if (event.kind !== "set" && event.kind !== "linearRamp") return false;
		if (!Number.isFinite(event.time) || event.time < 0 || !Number.isFinite(event.value)) return false;
		if (event.time < previousTime) return false;
		previousTime = event.time;
	}
	return true;
}
/**
* Build the frame-indexed form.
*
* Throws rather than clamping: an envelope this cannot index is not a quieter or louder version of
* the project, it is an envelope no `AudioParam` was given.
*/
function prepareParamEnvelope(envelope, sampleRate) {
	if (!isRepresentableParamEnvelope(envelope)) throw new RangeError("unrepresentable automation envelope");
	if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("invalid sample rate for an automation envelope");
	const events = envelope.events;
	const boundaries = new Int32Array(events.length);
	const values = new Float32Array(events.length);
	for (let index = 0; index < events.length; index++) {
		const frame = paramEventFrame(events[index].time, sampleRate);
		if (!Number.isSafeInteger(frame) || frame < 0 || frame > MAX_BOUNDARY_FRAME) throw new RangeError(`automation event at ${events[index].time}s does not land on an indexable frame`);
		boundaries[index] = frame;
		values[index] = events[index].value;
	}
	return {
		events,
		sampleRate,
		boundaries,
		values,
		intrinsic: Math.fround(envelope.intrinsic)
	};
}
/**
* Write the parameter's per-sample value for `[startFrame, startFrame + frameCount)` into `out`.
*
* A-rate, one value per sample: `GainNode.gain` is an a-rate parameter and was measured to change
* within a render quantum, so holding one value per 128-frame block would be wrong in every sample
* of a ramp and audible in none of them.
*/
function fillParamValues(prepared, startFrame, frameCount, out) {
	const { boundaries, values, events, sampleRate, intrinsic } = prepared;
	const count = boundaries.length;
	let index = -1;
	let low = 0;
	let high = count - 1;
	while (low <= high) {
		const mid = low + high >> 1;
		if (boundaries[mid] <= startFrame) {
			index = mid;
			low = mid + 1;
		} else high = mid - 1;
	}
	for (let offset = 0; offset < frameCount; offset++) {
		const frame = startFrame + offset;
		while (index + 1 < count && boundaries[index + 1] <= frame) index++;
		const time = frame / sampleRate;
		if (index < 0) {
			out[offset] = count > 0 && events[0].kind === "linearRamp" ? linearRampValue(intrinsic, 0, values[0], events[0].time, time) : intrinsic;
			continue;
		}
		const next = index + 1 < count ? events[index + 1] : void 0;
		out[offset] = next !== void 0 && next.kind === "linearRamp" ? linearRampValue(values[index], events[index].time, values[index + 1], next.time, time) : values[index];
	}
}
//#endregion
//#region src/worklets/studioEngine/mixerGraphExecutor.ts
/** Bounded owner-scoped mixer renderer. Every owner owns fixed stereo input storage allocated at
* preparation; process() only walks the compiled arrays and prepared clip commands. */
var MixerGraphExecutor = class {
	ownerSourceBuffers;
	ownerInputBuffers;
	ownerDeviceBuffers;
	ownerPostBuffers;
	/**
	* I8.13 — the owner's signal after its own `StereoPannerNode`, allocated only for owners that
	* have one to apply.
	*
	* `null` means the pan stage is skipped for this owner, and skipped is not the same as "applied
	* at 0": the live channel panner is permanent, so at `pan === 0` the stereo law computes
	* `l + r * cos(PI/2)` rather than `l`. Those agree in float32 unless one channel is roughly a
	* billion times the other, which is the regime this executor declines to chase — it is stated in
	* the I8.13 report with the measurement, rather than left for a reader to discover. Skipping is
	* also what keeps a project with no pan rendering the exact samples it rendered before.
	*/
	ownerPanBuffers;
	ownerPanValues;
	/**
	* I8.38 — which of `StereoPannerNode`'s two laws each owner's panner takes.
	*
	* `'mono'` is not "this owner is quieter": it is the law the LIVE panner takes when one channel
	* reaches it, measured by the compiler's per-family output-channel model. Under it this executor
	* reads channel 0 of the owner's post buffer, which is the single channel the live chain carries
	* — the compiled mixer runs a mono owner's chain on a dual-mono bus, so channel 0 IS the signal.
	*/
	ownerPanLaws;
	/**
	* I8.14 — the owner's signal after its fader, allocated only for owners whose fader is automated.
	*
	* `null` means the fader is the scalar `owner.volume` multiplied into each relation exactly as it
	* was before this packet — which is what keeps a project without automation rendering the samples
	* it rendered before. When it is non-null, `ownerFaderValues` holds the parameter's per-sample
	* value for the current block and this holds `fround(panned * value)`, which is the live
	* `ch.volume` `GainNode`'s output.
	*/
	ownerFaderBuffers;
	ownerFaderValues;
	ownerVolumeEnvelopes;
	/**
	* I8.69 — the LIVE fader and pan, one per owner: a target the main thread sets and a value that
	* approaches it with the legacy graph's own `setTargetAtTime(v, t, 0.01)` law — a one-pole with a
	* 10 ms time constant, per sample for the fader and per block for the pan. At rest (nothing set,
	* or the approach has settled) the owner takes the scalar path it always took, so a program
	* nobody touches renders the samples it always rendered, and the offline path never sets one.
	*/
	liveVolumeTarget;
	liveVolumeCurrent;
	liveVolumeActive;
	liveVolumeValues;
	liveFaderBuffers;
	livePanTarget;
	livePanActive;
	ownerPanStageRan;
	liveVolumeCoefficient;
	liveParameterMoves = 0;
	ownerSidechainBuffers;
	ownerProcessors;
	/**
	* I8.8 — the processors the CHAIN walks, which is `ownerProcessors` minus anything an island
	* executes inside itself. Identical by reference when nothing is absorbed, so a graph without a
	* fused island walks the exact array it walked before.
	*/
	ownerChainProcessors;
	ownerIndex = /* @__PURE__ */ new Map();
	scratch;
	/** I8.13 — the clip gain node's output, then the clip panner's, for a panned clip. */
	clipGainScratch;
	clipPanScratch;
	routeTargets;
	sourceDelays;
	intrinsicDelays;
	routeDelays;
	sendStarts;
	sendTargets;
	sendGains;
	sendAudible;
	sendPostfade;
	sendPrefx;
	/** I8.13 — `postfx` taps the chain BEFORE the channel panner; `postpan`/`postfade` tap after it. */
	sendPostfx;
	sendDelays;
	sidechainSources;
	sidechainTargets;
	sidechainGains;
	sidechainPrefx;
	sidechainPostfx;
	/** I8.14 — a postfade sidechain tap reads the FADER's output, which is a buffer once automated. */
	sidechainPostfade;
	sidechainDelays;
	sidechainCaptureBuffers;
	sidechainPeaks;
	eventRouteDeliveries;
	eventRouteChokes;
	eventRouteLastOffsets;
	invalidProgramCount = 0;
	wrongOwnerEvents = 0;
	staleRoutedEvents = 0;
	eventOverflowFaults = 0;
	routedEventCount = 0;
	quantumEventCount = 0;
	eventRouteProcessors;
	eventRouteActive;
	expectedProjectFrame = null;
	/** `undefined` for an owner with no external device — that owner takes the pre-I8.7 chain walk. */
	ownerSlots;
	/** Outstanding `'covered-downstream'` claims for the owner currently being processed. */
	ownerCoveredPending;
	lastCoveredDeviceId = "";
	unservicedDeviceSlotBlocks = 0;
	lastUnservicedDeviceSlot = null;
	get instrumentActiveVoiceCount() {
		let count = 0;
		for (const processors of this.ownerProcessors) for (const processor of processors) count += processor.activeVoiceCount ?? 0;
		return count;
	}
	get instrumentMaximumActiveVoiceCount() {
		let maximum = 0;
		for (const processors of this.ownerProcessors) for (const processor of processors) maximum = Math.max(maximum, processor.maximumActiveVoiceCount ?? 0);
		return maximum;
	}
	get instrumentVoiceStealCount() {
		let count = 0;
		for (const processors of this.ownerProcessors) for (const processor of processors) count += processor.voiceStealCount ?? 0;
		return count;
	}
	get instrumentResetCount() {
		let count = 0;
		for (const processors of this.ownerProcessors) for (const processor of processors) count += processor.resetCount ?? 0;
		return count;
	}
	/** Every processor back to its initial state: a stop, or an epoch change. The offline path's start. */
	reset(discontinuity) {
		for (const processors of this.ownerProcessors) for (const processor of processors) processor.reset(discontinuity);
		this.expectedProjectFrame = null;
		this.eventRouteActive.fill(0);
	}
	/**
	* I8.61 — a realtime locate: a loop wrap, a seek, a resume. Instruments release their voices (a
	* note sounding across a locate would otherwise hang, its note-off never arriving), and the
	* playhead is re-anchored; **effect state is kept**. A delay line, a filter, a compressor's
	* envelope keep running across the boundary exactly as the legacy graph's nodes do, because
	* that is what the user hears as a clean wrap. Resetting them at every wrap zeroed a filter
	* mid-signal and clicked on every repeat of the maintainer's loop — measured on 2026-09-15.
	* Offline renders never locate, so §17.6's determinism is untouched: `reset` is still what an
	* offline render starts from.
	*/
	locate(discontinuity) {
		for (const processors of this.ownerProcessors) for (const processor of processors) if (processor.activeVoiceCount !== void 0) processor.reset(discontinuity);
		this.expectedProjectFrame = null;
		this.eventRouteActive.fill(0);
		this.locateCount++;
	}
	locateCount = 0;
	/** I8.69 — a live fader move: the owner approaches `volume` with the 10 ms law from wherever it is. */
	setLiveVolume(ownerIndex, volume) {
		if (!Number.isInteger(ownerIndex) || ownerIndex < 0 || ownerIndex >= this.liveVolumeTarget.length || !Number.isFinite(volume) || volume < 0) return false;
		this.liveVolumeTarget[ownerIndex] = volume;
		if (this.liveVolumeCurrent[ownerIndex] !== volume) this.liveVolumeActive[ownerIndex] = 1;
		this.liveParameterMoves++;
		return true;
	}
	/** I8.69 — a live pan move, approached per block with the same law. Refused outside the panner's range. */
	setLivePan(ownerIndex, pan) {
		if (!Number.isInteger(ownerIndex) || ownerIndex < 0 || ownerIndex >= this.livePanTarget.length || !isRepresentablePan(pan)) return false;
		this.livePanTarget[ownerIndex] = pan;
		if (this.ownerPanValues[ownerIndex] !== pan) this.livePanActive[ownerIndex] = 1;
		this.liveParameterMoves++;
		return true;
	}
	/**
	* I8.59 — post-fader peak per owner, `[L, R]` per owner in program order, MAX-HELD until a reader
	* clears it. `null` until a session attaches a shared buffer; the write is `max(held, peak)` and
	* costs one pass over each owner's faded block. A reader that zeroes a slot between two audio
	* quanta can lose at most that one quantum's peak, which a meter can afford and a lock cannot.
	*/
	meterSink = null;
	pages;
	program;
	/** I8.7 — audio for compiled `external-island` device slots. Absent means the program must have none. */
	deviceSlotAudio;
	/** I8.8 — built-ins an island runs inside itself, so this chain must not run them. */
	islandExecutedBuiltins;
	constructor(pages, program, deviceSlotAudio, islandExecutedBuiltins) {
		this.pages = pages;
		this.program = program;
		this.deviceSlotAudio = deviceSlotAudio;
		this.islandExecutedBuiltins = islandExecutedBuiltins;
		if (!validProgram(program)) throw new RangeError("invalid compiled mixer program");
		this.ownerSourceBuffers = program.owners.map((owner, index) => {
			this.ownerIndex.set(owner.id, index);
			return [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)];
		});
		this.ownerInputBuffers = program.owners.map(() => [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.ownerDeviceBuffers = program.owners.map(() => [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.ownerPostBuffers = program.owners.map(() => [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.ownerPanValues = new Float64Array(program.owners.map((owner) => owner.pan));
		this.ownerPanLaws = program.owners.map((owner) => owner.panLaw === "mono" ? "mono" : "stereo");
		this.ownerPanBuffers = program.owners.map(() => [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.liveVolumeTarget = new Float64Array(program.owners.map((owner) => owner.volume));
		this.liveVolumeCurrent = new Float64Array(program.owners.map((owner) => owner.volume));
		this.liveVolumeActive = new Uint8Array(program.owners.length);
		this.liveVolumeValues = new Float32Array(program.maxQuantum);
		this.liveFaderBuffers = program.owners.map(() => [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.livePanTarget = new Float64Array(program.owners.map((owner) => owner.pan));
		this.livePanActive = new Uint8Array(program.owners.length);
		this.ownerPanStageRan = new Uint8Array(program.owners.length);
		this.liveVolumeCoefficient = 1 - Math.exp(-1 / (.01 * program.sampleRate));
		this.ownerVolumeEnvelopes = program.owners.map((owner) => (owner.volumeAutomation ?? null) === null ? null : prepareParamEnvelope(owner.volumeAutomation, program.sampleRate));
		this.ownerFaderBuffers = this.ownerVolumeEnvelopes.map((envelope) => envelope === null ? null : [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.ownerFaderValues = this.ownerVolumeEnvelopes.map((envelope) => envelope === null ? null : new Float32Array(program.maxQuantum));
		this.ownerSidechainBuffers = program.owners.map(() => [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.ownerProcessors = program.owners.map((owner) => owner.processors.map((processor) => prepareBuiltinProcessor(processor, program.sampleRate, pages)));
		this.ownerChainProcessors = program.owners.map((owner, ownerIndex) => {
			const absorbed = islandExecutedBuiltins?.get(owner.id);
			if (absorbed === void 0 || absorbed.size === 0) return this.ownerProcessors[ownerIndex];
			for (const deviceId of absorbed) {
				const placement = owner.devices.find((device) => device.deviceId === deviceId);
				if (placement === void 0 || placement.kind !== "builtin") throw new RangeError(`island-executed device '${deviceId}' is not a compiled built-in on owner '${owner.id}'`);
			}
			return this.ownerProcessors[ownerIndex].filter((_processor, index) => !absorbed.has(owner.processors[index].id));
		});
		for (const ownerId of islandExecutedBuiltins?.keys() ?? []) if (!this.ownerIndex.has(ownerId)) throw new RangeError(`island-executed built-ins name owner '${ownerId}', which the program has none of`);
		this.eventRouteProcessors = new Array(program.eventRoutes.length).fill(null);
		this.eventRouteActive = new Uint8Array(program.eventRoutes.length);
		this.eventRouteDeliveries = new Uint32Array(program.eventRoutes.length);
		this.eventRouteChokes = new Uint32Array(program.eventRoutes.length);
		this.eventRouteLastOffsets = new Int32Array(program.eventRoutes.length).fill(-1);
		for (let index = 0; index < program.eventRoutes.length; index++) {
			const route = program.eventRoutes[index];
			const ownerIndex = this.ownerIndex.get(route.targetOwnerId);
			if (ownerIndex === void 0) continue;
			const processorIndex = program.owners[ownerIndex].processors.findIndex((processor) => processor.id === route.processorId);
			if (processorIndex >= 0) this.eventRouteProcessors[index] = this.ownerProcessors[ownerIndex][processorIndex];
		}
		this.sourceDelays = program.owners.map((owner) => new StereoDelay(owner.sourceCompensationFrames));
		this.intrinsicDelays = program.owners.map((owner) => {
			const realized = this.realizedSlotLatencyFrames(owner);
			if (realized > owner.syntheticLatencyFrames) throw new RangeError(`owner '${owner.id}' declares ${owner.syntheticLatencyFrames} latency frames and its slot source realizes ${realized}`);
			return new StereoDelay(owner.syntheticLatencyFrames - realized);
		});
		this.routeDelays = program.owners.map((owner) => new StereoDelay(owner.outputCompensationFrames));
		this.scratch = [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)];
		this.clipGainScratch = [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)];
		this.clipPanScratch = [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)];
		this.routeTargets = new Int32Array(program.owners.length).fill(-1);
		for (let index = 0; index < program.owners.length; index++) {
			const target = program.owners[index].outputTargetId;
			if (target) this.routeTargets[index] = this.ownerIndex.get(target) ?? -1;
		}
		this.sendStarts = new Int32Array(program.owners.length + 1);
		this.sendTargets = new Int32Array(program.sends.length);
		this.sendGains = new Float64Array(program.sends.length);
		this.sendAudible = new Uint8Array(program.sends.length);
		this.sendPostfade = new Uint8Array(program.sends.length);
		this.sendPrefx = new Uint8Array(program.sends.length);
		this.sendPostfx = new Uint8Array(program.sends.length);
		this.sendDelays = Array.from({ length: program.sends.length });
		for (const send of program.sends) this.sendStarts[(this.ownerIndex.get(send.sourceOwnerId) ?? -1) + 1]++;
		for (let owner = 1; owner < this.sendStarts.length; owner++) this.sendStarts[owner] += this.sendStarts[owner - 1];
		const next = this.sendStarts.slice(0, program.owners.length);
		for (const send of program.sends) {
			const owner = this.ownerIndex.get(send.sourceOwnerId) ?? -1;
			const index = next[owner]++;
			this.sendTargets[index] = this.ownerIndex.get(send.targetOwnerId) ?? -1;
			this.sendGains[index] = send.level;
			this.sendAudible[index] = send.audible ? 1 : 0;
			this.sendPostfade[index] = send.tap === "postfade" ? 1 : 0;
			this.sendPrefx[index] = send.tap === "prefx" ? 1 : 0;
			this.sendPostfx[index] = send.tap === "postfx" ? 1 : 0;
			this.sendDelays[index] = new StereoDelay(send.compensationFrames);
		}
		this.sidechainSources = new Int32Array(program.sidechains.length);
		this.sidechainTargets = new Int32Array(program.sidechains.length);
		this.sidechainGains = new Float64Array(program.sidechains.length);
		this.sidechainPrefx = new Uint8Array(program.sidechains.length);
		this.sidechainPostfx = new Uint8Array(program.sidechains.length);
		this.sidechainPostfade = new Uint8Array(program.sidechains.length);
		this.sidechainDelays = new Array(program.sidechains.length);
		this.sidechainCaptureBuffers = program.sidechains.map(() => [new Float32Array(program.maxQuantum), new Float32Array(program.maxQuantum)]);
		this.sidechainPeaks = new Float32Array(program.sidechains.length);
		for (let index = 0; index < program.sidechains.length; index++) {
			const sidechain = program.sidechains[index];
			this.sidechainSources[index] = this.ownerIndex.get(sidechain.sourceOwnerId) ?? -1;
			this.sidechainTargets[index] = this.ownerIndex.get(sidechain.targetOwnerId) ?? -1;
			this.sidechainGains[index] = sidechain.sourceTap === "postfade" ? program.owners[this.sidechainSources[index]].volume : 1;
			this.sidechainPrefx[index] = sidechain.sourceTap === "prefx" ? 1 : 0;
			this.sidechainPostfx[index] = sidechain.sourceTap === "postfx" ? 1 : 0;
			this.sidechainPostfade[index] = sidechain.sourceTap === "postfade" ? 1 : 0;
			this.sidechainDelays[index] = new StereoDelay(sidechain.compensationFrames);
		}
		this.ownerCoveredPending = new Int32Array(program.owners.length);
		this.ownerSlots = program.owners.map((owner, ownerIndex) => this.buildOwnerSlots(owner, ownerIndex));
	}
	/** I8.8/I8.11 — total declared latency the slot source already realizes on this owner's path. */
	realizedSlotLatencyFrames(owner) {
		const declare = this.deviceSlotAudio?.realizedLatencyFrames;
		if (declare === void 0) return 0;
		let total = 0;
		for (const device of owner.devices) {
			if (device.kind !== "external-island") continue;
			const frames = declare.call(this.deviceSlotAudio, owner.id, device.deviceId);
			if (!Number.isInteger(frames) || frames < 0 || frames > 1 << 20) throw new RangeError(`slot source declared realized latency ${frames} for '${owner.id}/${device.deviceId}'`);
			total += frames;
		}
		return total;
	}
	/**
	* One {@link BuiltinChainSlot} per compiled `external-island` device, in chain order.
	*
	* Returns `undefined` — not an empty array — for an owner with none, so that owner keeps the exact
	* pre-I8.7 call into `processBuiltinChain`. Every closure and every buffer index is resolved here,
	* at construction; nothing in `contribute` allocates.
	*
	* I8.8 — `chainIndex` is remapped onto {@link ownerChainProcessors}. A built-in an island absorbed
	* no longer runs in this chain, so the slot's position is the number of *remaining* built-ins
	* before it; leaving the original index would place the insert past the processors that are still
	* there.
	*/
	buildOwnerSlots(owner, ownerIndex) {
		const external = owner.devices.filter((device) => device.kind === "external-island");
		if (external.length === 0) return void 0;
		const absorbed = this.islandExecutedBuiltins?.get(owner.id);
		const remaining = owner.processors.map((processor) => absorbed?.has(processor.id) ? 0 : 1);
		const remap = (chainIndex) => {
			let index = 0;
			for (let position = 0; position < chainIndex; position++) index += remaining[position];
			return index;
		};
		return external.map((device) => ({
			deviceId: device.deviceId,
			chainIndex: remap(device.chainIndex)
		})).sort((a, b) => a.chainIndex - b.chainIndex).map(({ deviceId, chainIndex }) => ({
			chainIndex,
			contribute: (output, frameCount) => {
				if (this.deviceSlotAudio === void 0) return this.refuseSlot(owner.id, deviceId, "no-source");
				const audio = this.deviceSlotAudio.read(owner.id, deviceId, output, frameCount);
				if (audio === null) return this.refuseSlot(owner.id, deviceId, "unavailable");
				if (audio === "covered-downstream") {
					this.ownerCoveredPending[ownerIndex]++;
					this.lastCoveredDeviceId = deviceId;
					return true;
				}
				if (audio.length < 1) return this.refuseSlot(owner.id, deviceId, "short-buffer");
				for (let channel = 0; channel < 2; channel++) {
					const source = audio[Math.min(channel, audio.length - 1)];
					if (source === void 0 || source.length < frameCount) return this.refuseSlot(owner.id, deviceId, "short-buffer");
				}
				for (let channel = 0; channel < 2; channel++) {
					const source = audio[Math.min(channel, audio.length - 1)];
					const destination = output[channel];
					for (let frame = 0; frame < frameCount; frame++) destination[frame] = Math.fround(source[frame]);
				}
				this.ownerCoveredPending[ownerIndex] = 0;
				return true;
			}
		}));
	}
	refuseSlot(ownerId, deviceId, reason) {
		this.lastUnservicedDeviceSlot = {
			ownerId,
			deviceId,
			reason
		};
		return false;
	}
	beginEventQuantum() {
		this.quantumEventCount = 0;
	}
	/** Prepared pre-device owner audio for dry recording. The returned fixed buffers are owned by
	* this executor and valid only for the current render quantum. */
	dryOwnerChannels(ownerId) {
		const index = this.ownerIndex.get(ownerId);
		return index === void 0 ? null : this.ownerSourceBuffers[index];
	}
	/**
	* I8.7 — the per-owner output tap (§19.3's track and bus freeze).
	*
	* Exactly the signal the mixer routes onward: post-source-PDC, post-device chain, post the owner's
	* own `syntheticLatencyFrames` alignment, **post-pan** (I8.13) and **pre-fader** — `volume` and
	* `outputCompensationFrames` belong to the *route* out of the owner, not to the owner, so
	* multiplying them in here would make a frozen track stop responding to its own fader. Before this
	* existed a track/bus render could only be approximated with `ownerPostBuffers[masterIndex]`,
	* which is a different signal, and `createFreeze` refused rather than approximating.
	*
	* Pre-fader post-pan is `ch.panner` in the live graph, which is the point §19.3's track scope
	* freezes from; returning the pre-pan buffer would freeze a panned track centred. An owner with no
	* pan stage returns the same buffers it returned before I8.13, by reference.
	*
	* The buffers are this executor's fixed storage and hold the block that `process()` last rendered;
	* the next `process()` overwrites them. Owner order is topological, so every owner's tap is
	* complete once `process()` returns.
	*/
	postOwnerChannels(ownerId) {
		const index = this.ownerIndex.get(ownerId);
		if (index === void 0) return null;
		return this.ownerPanStageRan[index] !== 0 ? this.ownerPanBuffers[index] : this.ownerPostBuffers[index];
	}
	routeEvent(event, offset) {
		if (event.generation !== this.program.generation || event.graphRevision !== this.program.graphRevision) {
			this.staleRoutedEvents++;
			return false;
		}
		if (!Number.isInteger(offset) || offset < 0 || offset >= this.program.maxQuantum) return false;
		let matched = false;
		for (let index = 0; index < this.program.eventRoutes.length; index++) {
			const route = this.program.eventRoutes[index];
			if (!matchesEventRoute(route, event)) continue;
			const processor = this.eventRouteProcessors[index];
			if (!processor?.queueEvent) continue;
			matched = true;
			if (event.kind === "noteOn" && route.chokeGroup !== void 0) for (let other = 0; other < this.program.eventRoutes.length; other++) {
				const otherRoute = this.program.eventRoutes[other];
				if (other !== index && this.eventRouteActive[other] && otherRoute.sourceOwnerId === route.sourceOwnerId && otherRoute.chokeGroup === route.chokeGroup) {
					if (!this.reserveEvent() || !this.eventRouteProcessors[other]?.queueChoke?.(offset)) return false;
					this.eventRouteActive[other] = 0;
					this.eventRouteChokes[other]++;
				}
			}
			if (!this.reserveEvent() || !processor.queueEvent(event, offset)) return false;
			if (event.kind === "noteOn") this.eventRouteActive[index] = 1;
			else if (event.kind === "noteOff") this.eventRouteActive[index] = 0;
			this.eventRouteDeliveries[index]++;
			this.eventRouteLastOffsets[index] = offset;
			this.routedEventCount++;
		}
		if (!matched) this.wrongOwnerEvents++;
		return matched;
	}
	reserveEvent() {
		if (this.quantumEventCount >= this.program.maxEventsPerQuantum) {
			this.eventOverflowFaults++;
			return false;
		}
		this.quantumEventCount++;
		return true;
	}
	process(project, output, projectFrame, frameCount) {
		if (project.generation !== this.program.generation || project.graphRevision !== this.program.graphRevision || project.sampleRate !== this.program.sampleRate || project.commands.length > this.program.maxCommands || frameCount < 1 || frameCount > this.program.maxQuantum || output.length < 2) {
			this.invalidProgramCount++;
			return false;
		}
		if (this.expectedProjectFrame !== null && projectFrame !== this.expectedProjectFrame) this.locate("seek");
		this.expectedProjectFrame = projectFrame + frameCount;
		for (let owner = 0; owner < this.ownerSourceBuffers.length; owner++) {
			this.ownerSourceBuffers[owner][0].fill(0, 0, frameCount);
			this.ownerSourceBuffers[owner][1].fill(0, 0, frameCount);
			this.ownerInputBuffers[owner][0].fill(0, 0, frameCount);
			this.ownerInputBuffers[owner][1].fill(0, 0, frameCount);
			this.ownerDeviceBuffers[owner][0].fill(0, 0, frameCount);
			this.ownerDeviceBuffers[owner][1].fill(0, 0, frameCount);
			this.ownerPostBuffers[owner][0].fill(0, 0, frameCount);
			this.ownerPostBuffers[owner][1].fill(0, 0, frameCount);
			this.ownerSidechainBuffers[owner][0].fill(0, 0, frameCount);
			this.ownerSidechainBuffers[owner][1].fill(0, 0, frameCount);
		}
		for (let commandIndex = 0; commandIndex < project.commands.length; commandIndex++) {
			const command = project.commands[commandIndex];
			const owner = this.ownerIndex.get(command.trackId);
			if (owner === void 0 || !this.program.owners[owner].sourceEnabled) continue;
			if (!this.renderCommand(command, this.ownerSourceBuffers[owner], projectFrame, frameCount)) {
				this.invalidProgramCount++;
				return false;
			}
		}
		const masterIndex = this.ownerIndex.get(this.program.masterId);
		for (let ownerIndex = 0; ownerIndex < this.program.owners.length; ownerIndex++) {
			const owner = this.program.owners[ownerIndex];
			const input = this.ownerInputBuffers[ownerIndex];
			this.sourceDelays[ownerIndex].add(this.ownerSourceBuffers[ownerIndex], input, 1, frameCount);
			const device = this.ownerDeviceBuffers[ownerIndex];
			const slots = this.ownerSlots[ownerIndex];
			if (slots !== void 0) this.ownerCoveredPending[ownerIndex] = 0;
			if (!processBuiltinChain(this.ownerChainProcessors[ownerIndex], input, device, frameCount, this.ownerSidechainBuffers[ownerIndex], slots)) {
				this.unservicedDeviceSlotBlocks++;
				return false;
			}
			if (slots !== void 0 && this.ownerCoveredPending[ownerIndex] > 0) {
				this.refuseSlot(owner.id, this.lastCoveredDeviceId, "uncovered-claim");
				this.unservicedDeviceSlotBlocks++;
				return false;
			}
			const post = this.ownerPostBuffers[ownerIndex];
			this.intrinsicDelays[ownerIndex].write(device, post, frameCount);
			if (this.livePanActive[ownerIndex] !== 0) {
				const target = this.livePanTarget[ownerIndex];
				const blockCoefficient = 1 - Math.exp(-frameCount / (.01 * this.program.sampleRate));
				const next = this.ownerPanValues[ownerIndex] + (target - this.ownerPanValues[ownerIndex]) * blockCoefficient;
				if (Math.abs(target - next) < 1e-6) {
					this.ownerPanValues[ownerIndex] = target;
					this.livePanActive[ownerIndex] = 0;
				} else this.ownerPanValues[ownerIndex] = next;
			}
			const panBuffers = this.ownerPanBuffers[ownerIndex];
			let panned = post;
			if (panBuffers !== null && (this.ownerPanValues[ownerIndex] !== 0 || this.ownerPanLaws[ownerIndex] === "mono")) {
				applyPanBlock(this.ownerPanLaws[ownerIndex], this.ownerPanValues[ownerIndex], post, panBuffers, frameCount);
				panned = panBuffers;
				this.ownerPanStageRan[ownerIndex] = 1;
			} else this.ownerPanStageRan[ownerIndex] = 0;
			let volume = owner.volume;
			let faded = panned;
			const envelope = this.ownerVolumeEnvelopes[ownerIndex];
			if (envelope === null && this.liveVolumeActive[ownerIndex] !== 0) {
				const target = this.liveVolumeTarget[ownerIndex];
				const coefficient = this.liveVolumeCoefficient;
				let current = this.liveVolumeCurrent[ownerIndex];
				const values = this.liveVolumeValues;
				for (let frame = 0; frame < frameCount; frame++) {
					current += (target - current) * coefficient;
					values[frame] = current;
				}
				if (Math.abs(target - current) < 1e-6) {
					current = target;
					this.liveVolumeActive[ownerIndex] = 0;
				}
				this.liveVolumeCurrent[ownerIndex] = current;
				const fader = this.liveFaderBuffers[ownerIndex];
				for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < frameCount; frame++) fader[channel][frame] = Math.fround(panned[channel][frame] * values[frame]);
				faded = fader;
				volume = 1;
			} else if (envelope === null && this.liveVolumeCurrent[ownerIndex] !== owner.volume) volume = this.liveVolumeCurrent[ownerIndex];
			if (envelope !== null) {
				const values = this.ownerFaderValues[ownerIndex];
				const fader = this.ownerFaderBuffers[ownerIndex];
				fillParamValues(envelope, projectFrame, frameCount, values);
				for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < frameCount; frame++) fader[channel][frame] = Math.fround(panned[channel][frame] * values[frame]);
				faded = fader;
				volume = 1;
			}
			const sink = this.meterSink;
			if (sink !== null && ownerIndex * 2 + 1 < sink.length) {
				let peakL = 0, peakR = 0;
				const fadedL = faded[0], fadedR = faded[1];
				for (let frame = 0; frame < frameCount; frame++) {
					const l = Math.abs(fadedL[frame]), r = Math.abs(fadedR[frame]);
					if (l > peakL) peakL = l;
					if (r > peakR) peakR = r;
				}
				peakL *= Math.abs(volume);
				peakR *= Math.abs(volume);
				if (peakL > sink[ownerIndex * 2]) sink[ownerIndex * 2] = peakL;
				if (peakR > sink[ownerIndex * 2 + 1]) sink[ownerIndex * 2 + 1] = peakR;
			}
			if (ownerIndex === masterIndex) this.routeDelays[ownerIndex].add(faded, output, volume, frameCount);
			else if (owner.outputAudible) {
				const routeTarget = this.routeTargets[ownerIndex];
				if (routeTarget >= 0) this.routeDelays[ownerIndex].add(faded, this.ownerInputBuffers[routeTarget], volume, frameCount);
			}
			for (let sendIndex = this.sendStarts[ownerIndex]; sendIndex < this.sendStarts[ownerIndex + 1]; sendIndex++) {
				const target = this.sendTargets[sendIndex];
				const tap = this.sendPrefx[sendIndex] ? input : this.sendPostfx[sendIndex] ? post : this.sendPostfade[sendIndex] ? faded : panned;
				if (target >= 0 && this.sendAudible[sendIndex]) this.sendDelays[sendIndex].add(tap, this.ownerInputBuffers[target], (this.sendPostfade[sendIndex] ? volume : 1) * this.sendGains[sendIndex], frameCount);
			}
			for (let sidechainIndex = 0; sidechainIndex < this.sidechainSources.length; sidechainIndex++) {
				if (this.sidechainSources[sidechainIndex] !== ownerIndex) continue;
				const tap = this.sidechainPrefx[sidechainIndex] ? input : this.sidechainPostfx[sidechainIndex] ? post : this.sidechainPostfade[sidechainIndex] ? faded : panned;
				const capture = this.sidechainCaptureBuffers[sidechainIndex];
				this.sidechainDelays[sidechainIndex].write(tap, capture, frameCount);
				const gain = this.sidechainPostfade[sidechainIndex] ? volume : this.sidechainGains[sidechainIndex];
				addScaled(capture, this.ownerSidechainBuffers[this.sidechainTargets[sidechainIndex]], gain, frameCount);
				let peak = 0;
				for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < frameCount; frame++) peak = Math.max(peak, Math.abs(capture[channel][frame] * gain));
				if (peak > this.sidechainPeaks[sidechainIndex]) this.sidechainPeaks[sidechainIndex] = peak;
			}
		}
		return true;
	}
	renderCommand(command, destination, projectFrame, frameCount) {
		if (!isRepresentablePan(command.pan)) return false;
		const overlapStart = Math.max(projectFrame, command.timelineStartFrame);
		const overlapEnd = Math.min(projectFrame + frameCount, command.timelineEndFrame);
		if (overlapEnd <= overlapStart) return true;
		const length = overlapEnd - overlapStart;
		const outputOffset = overlapStart - projectFrame;
		const sourceFrame = command.sourceStartFrame + overlapStart - command.timelineStartFrame;
		if (!this.pages.read(command.contentId, command.mediaRevision, sourceFrame, this.scratch, 0, length)) return true;
		const dc = command.dcOffset;
		if (dc) for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < length; frame++) this.scratch[channel][frame] = Math.fround(this.scratch[channel][frame] - dc[channel]);
		if (command.pan === 0) {
			for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < length; frame++) {
				const gain = command.gain * fadeGain(command, overlapStart + frame);
				destination[channel][outputOffset + frame] = Math.fround(destination[channel][outputOffset + frame] + Math.fround(this.scratch[channel][frame] * gain));
			}
			return true;
		}
		for (let frame = 0; frame < length; frame++) {
			const gain = command.gain * fadeGain(command, overlapStart + frame);
			this.clipGainScratch[0][frame] = Math.fround(this.scratch[0][frame] * gain);
			this.clipGainScratch[1][frame] = Math.fround(this.scratch[1][frame] * gain);
		}
		applyPanBlock(command.panLaw, command.pan, this.clipGainScratch, this.clipPanScratch, length);
		for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < length; frame++) destination[channel][outputOffset + frame] = Math.fround(destination[channel][outputOffset + frame] + this.clipPanScratch[channel][frame]);
		return true;
	}
};
var matchesEventRoute = (route, event) => route.sourceOwnerId === event.ownerId && (route.pitch === void 0 || event.kind !== "noteOn" && event.kind !== "noteOff" || route.pitch === event.pitch);
function addScaled(source, destination, gain, frameCount) {
	for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < frameCount; frame++) destination[channel][frame] = Math.fround(destination[channel][frame] + Math.fround(source[channel][frame] * gain));
}
function validProgram(program) {
	if (!program || !Number.isSafeInteger(program.generation) || !Number.isInteger(program.graphRevision) || !Number.isFinite(program.sampleRate) || program.sampleRate <= 0 || !Number.isInteger(program.maxQuantum) || program.maxQuantum < 1 || program.maxQuantum > 16384 || !Number.isInteger(program.maxCommands) || program.maxCommands < 1 || program.maxCommands > 65536 || program.owners.length < 1 || program.owners.length > 512 || program.sends.length > 4096 || !Array.isArray(program.sidechains) || program.sidechains.length > 4096 || !Array.isArray(program.eventRoutes) || program.eventRoutes.length > 4096 || !Number.isInteger(program.maxEventsPerQuantum) || program.maxEventsPerQuantum < 1 || program.maxEventsPerQuantum > 65536 || !Number.isInteger(program.maxPdcFrames) || program.maxPdcFrames < 0) return false;
	const ids = /* @__PURE__ */ new Set();
	for (const owner of program.owners) {
		if (!owner.id || ids.has(owner.id) || !Number.isFinite(owner.volume) || !isRepresentablePan(owner.pan) || owner.panLaw !== void 0 && owner.panLaw !== "mono" && owner.panLaw !== "stereo" || owner.volumeAutomation !== null && owner.volumeAutomation !== void 0 && !isRepresentableParamEnvelope(owner.volumeAutomation) || !Array.isArray(owner.devices) || owner.devices.length !== owner.deviceIds.length || owner.devices.some((device, index) => device.deviceId !== owner.deviceIds[index] || !Number.isInteger(device.chainIndex) || device.kind === "external-island" && (device.chainIndex < 0 || device.chainIndex > owner.processors.length)) || !validDelay(owner.intrinsicLatencyFrames) || !validDelay(owner.syntheticLatencyFrames) || !validDelay(owner.sourceCompensationFrames, program.maxPdcFrames) || !validDelay(owner.outputCompensationFrames, program.maxPdcFrames)) return false;
		ids.add(owner.id);
	}
	if (!ids.has(program.masterId)) return false;
	for (const owner of program.owners) if (owner.outputTargetId && !ids.has(owner.outputTargetId)) return false;
	for (const send of program.sends) if (!send.id || !ids.has(send.sourceOwnerId) || !ids.has(send.targetOwnerId) || !Number.isFinite(send.level) || !validDelay(send.compensationFrames, program.maxPdcFrames)) return false;
	for (const sidechain of program.sidechains) if (!sidechain.id || !ids.has(sidechain.sourceOwnerId) || !ids.has(sidechain.targetOwnerId) || !sidechain.targetProcessorId || !validDelay(sidechain.compensationFrames, program.maxPdcFrames)) return false;
	for (const route of program.eventRoutes) if (!ids.has(route.sourceOwnerId) || !ids.has(route.targetOwnerId) || !route.processorId || route.pitch !== void 0 && (!Number.isInteger(route.pitch) || route.pitch < 0 || route.pitch > 127)) return false;
	return true;
}
var validDelay = (frames, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(frames) && frames >= 0 && frames <= maximum;
var StereoDelay = class {
	ring;
	position = 0;
	frames;
	constructor(frames) {
		this.frames = frames;
		if (!validDelay(frames)) throw new RangeError("delay frames must be a non-negative safe integer");
		this.ring = frames > 0 ? [new Float32Array(frames), new Float32Array(frames)] : [];
	}
	write(source, destination, frameCount) {
		if (this.frames === 0) {
			for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < frameCount; frame++) destination[channel][frame] = source[channel][frame];
			return;
		}
		let position = this.position;
		for (let frame = 0; frame < frameCount; frame++) {
			for (let channel = 0; channel < 2; channel++) {
				const ring = this.ring[channel];
				const delayed = ring[position];
				ring[position] = source[channel][frame];
				destination[channel][frame] = delayed;
			}
			position++;
			if (position === this.frames) position = 0;
		}
		this.position = position;
	}
	add(source, destination, gain, frameCount) {
		if (this.frames === 0) {
			addScaled(source, destination, gain, frameCount);
			return;
		}
		let position = this.position;
		for (let frame = 0; frame < frameCount; frame++) {
			for (let channel = 0; channel < 2; channel++) {
				const ring = this.ring[channel];
				const delayed = ring[position];
				ring[position] = source[channel][frame];
				destination[channel][frame] = Math.fround(destination[channel][frame] + Math.fround(delayed * gain));
			}
			position++;
			if (position === this.frames) position = 0;
		}
		this.position = position;
	}
	peak(source, gain, frameCount) {
		if (this.frames === 0) {
			let peak = 0;
			for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < frameCount; frame++) peak = Math.max(peak, Math.abs(source[channel][frame] * gain));
			return peak;
		}
		let peak = 0;
		let position = this.position;
		for (let frame = 0; frame < frameCount; frame++) {
			for (let channel = 0; channel < 2; channel++) {
				const ring = this.ring[channel];
				const delayed = ring[position];
				ring[position] = source[channel][frame];
				peak = Math.max(peak, Math.abs(delayed * gain));
			}
			position++;
			if (position === this.frames) position = 0;
		}
		this.position = position;
		return peak;
	}
};
var CONTROL_WORDS = 12;
var WRITE_INDEX = 0;
var READ_INDEX = 1;
var DEPTH = 2;
var HIGH_WATER = 3;
var PAGES_WRITTEN = 4;
var PAGES_READ = 5;
var OVERFLOW_COUNT = 6;
var DROPPED_FRAMES = 7;
var STALE_PAGES = 8;
var FAULTED = 9;
var SEALED = 10;
var SLOT_WORDS = 16;
var SLOT_STATE = 0;
var GENERATION = 1;
var GRAPH_REVISION = 2;
var PASS_SEQUENCE = 3;
var SEQUENCE = 4;
var START_LOW = 5;
var FRAME_COUNT = 7;
var CHANNEL_COUNT = 8;
var SAMPLE_FORMAT = 9;
var LAYOUT = 10;
var FLAGS = 11;
var REASON = 12;
var DROPPED_BEFORE = 13;
var FLAG_DISCONTINUITY = 1;
var REASONS = [
	"none",
	"ring-full",
	"device-loss",
	"epoch-change",
	"seek",
	"loop",
	"stop",
	"dispose"
];
function uint32(value, name) {
	if (!Number.isInteger(value) || value < 0 || value > 4294967295) throw new RangeError(`${name} must be an unsigned 32-bit integer.`);
	return value;
}
function safeFrame(value, name) {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer.`);
	return value;
}
function encodeFrame(words, offset, value) {
	words[offset] = value >>> 0;
	words[offset + 1] = Math.floor(value / 4294967296) >>> 0;
}
function decodeFrame(words, offset) {
	return (words[offset] >>> 0) + (words[offset + 1] >>> 0) * 4294967296;
}
/** Fixed-capacity SPSC recording transport. The render-side writer copies into preallocated SAB
* pages; validation, Blob creation, PCM conversion, and durable writes are consumer-side work. */
var SharedRecordingPageRing = class SharedRecordingPageRing {
	descriptor;
	control;
	metadata;
	samples;
	channelViews;
	pendingReason = "none";
	pendingDroppedFrames = 0;
	static allocate(capacity = 256, maxFrames = 128) {
		if (!Number.isInteger(capacity) || capacity < 2) throw new RangeError("recording page capacity must be at least two.");
		if (!Number.isInteger(maxFrames) || maxFrames < 1) throw new RangeError("recording page frame capacity must be positive.");
		return new SharedRecordingPageRing({
			control: new SharedArrayBuffer(CONTROL_WORDS * Int32Array.BYTES_PER_ELEMENT),
			metadata: new SharedArrayBuffer(capacity * SLOT_WORDS * Int32Array.BYTES_PER_ELEMENT),
			samples: new SharedArrayBuffer(capacity * maxFrames * 2 * Float32Array.BYTES_PER_ELEMENT),
			capacity,
			maxFrames,
			maxChannels: 2
		});
	}
	constructor(descriptor) {
		if (!Number.isInteger(descriptor.capacity) || descriptor.capacity < 2 || !Number.isInteger(descriptor.maxFrames) || descriptor.maxFrames < 1) throw new RangeError("Invalid recording page ring descriptor.");
		this.descriptor = descriptor;
		this.control = new Int32Array(descriptor.control);
		this.metadata = new Int32Array(descriptor.metadata);
		this.samples = new Float32Array(descriptor.samples);
		this.channelViews = Array.from({ length: descriptor.capacity }, (_, slot) => [0, 1].map((channel) => {
			const offset = (slot * 2 + channel) * descriptor.maxFrames;
			return this.samples.subarray(offset, offset + descriptor.maxFrames);
		}));
	}
	tryWrite(input, channels, sourceOffset = 0) {
		if (Atomics.load(this.control, SEALED) !== 0) return false;
		const frameCount = uint32(input.frameCount, "recording page frame count");
		if (frameCount < 1 || frameCount > this.descriptor.maxFrames) throw new RangeError("Recording page exceeds the fixed frame capacity.");
		if (input.channelCount !== 1 && input.channelCount !== 2 || channels.length < input.channelCount) throw new RangeError("Unsupported recording channel layout.");
		if (!Number.isInteger(sourceOffset) || sourceOffset < 0) throw new RangeError("Recording page source offset must be a non-negative integer.");
		const writeIndex = Atomics.load(this.control, WRITE_INDEX);
		const slot = writeIndex % this.descriptor.capacity;
		const base = slot * SLOT_WORDS;
		if (Atomics.load(this.metadata, base + SLOT_STATE) !== 0) {
			Atomics.add(this.control, OVERFLOW_COUNT, 1);
			Atomics.add(this.control, DROPPED_FRAMES, frameCount);
			Atomics.store(this.control, FAULTED, 1);
			this.pendingReason = "ring-full";
			this.pendingDroppedFrames += frameCount;
			return false;
		}
		for (let channel = 0; channel < input.channelCount; channel++) {
			if (channels[channel].length < sourceOffset + frameCount) throw new RangeError("Recording source channel is shorter than the declared page interval.");
			this.channelViews[slot][channel].set(channels[channel].subarray(sourceOffset, sourceOffset + frameCount), 0);
		}
		uint32(input.generation, "recording generation");
		uint32(input.graphRevision, "recording graph revision");
		uint32(input.passSequence, "recording pass sequence");
		uint32(input.sequence, "recording page sequence");
		safeFrame(input.startFrame, "recording page start frame");
		this.metadata[base + GENERATION] = input.generation;
		this.metadata[base + GRAPH_REVISION] = input.graphRevision;
		this.metadata[base + PASS_SEQUENCE] = input.passSequence;
		this.metadata[base + SEQUENCE] = input.sequence;
		encodeFrame(this.metadata, base + START_LOW, input.startFrame);
		this.metadata[base + FRAME_COUNT] = frameCount;
		this.metadata[base + CHANNEL_COUNT] = input.channelCount;
		this.metadata[base + SAMPLE_FORMAT] = 1;
		this.metadata[base + LAYOUT] = input.channelCount === 1 ? 1 : 2;
		const reason = this.pendingReason !== "none" ? this.pendingReason : input.discontinuityReason;
		const discontinuity = input.discontinuity || reason !== "none";
		this.metadata[base + FLAGS] = discontinuity ? FLAG_DISCONTINUITY : 0;
		this.metadata[base + REASON] = Math.max(0, REASONS.indexOf(reason));
		this.metadata[base + DROPPED_BEFORE] = this.pendingDroppedFrames || input.droppedFramesBefore;
		this.pendingReason = "none";
		this.pendingDroppedFrames = 0;
		Atomics.store(this.metadata, base + SLOT_STATE, 1);
		Atomics.store(this.control, WRITE_INDEX, writeIndex + 1);
		const depth = Atomics.add(this.control, DEPTH, 1) + 1;
		Atomics.add(this.control, PAGES_WRITTEN, 1);
		let high = Atomics.load(this.control, HIGH_WATER);
		while (depth > high && Atomics.compareExchange(this.control, HIGH_WATER, high, depth) !== high) high = Atomics.load(this.control, HIGH_WATER);
		return true;
	}
	tryRead(expected) {
		const readIndex = Atomics.load(this.control, READ_INDEX);
		const slot = readIndex % this.descriptor.capacity;
		const base = slot * SLOT_WORDS;
		if (Atomics.load(this.metadata, base + SLOT_STATE) !== 1) return null;
		const generation = this.metadata[base + GENERATION] >>> 0;
		const graphRevision = this.metadata[base + GRAPH_REVISION] >>> 0;
		const passSequence = this.metadata[base + PASS_SEQUENCE] >>> 0;
		if (expected && (generation !== expected.generation || graphRevision !== expected.graphRevision || passSequence !== expected.passSequence)) {
			Atomics.add(this.control, STALE_PAGES, 1);
			this.release(base, readIndex);
			return null;
		}
		const frameCount = this.metadata[base + FRAME_COUNT] >>> 0;
		const channelCount = this.metadata[base + CHANNEL_COUNT];
		const copied = Array.from({ length: channelCount }, (_, channel) => this.channelViews[slot][channel].slice(0, frameCount));
		const reason = REASONS[this.metadata[base + REASON] >>> 0] ?? "none";
		const page = {
			generation,
			graphRevision,
			passSequence,
			sequence: this.metadata[base + SEQUENCE] >>> 0,
			startFrame: decodeFrame(this.metadata, base + START_LOW),
			frameCount,
			channelCount,
			sampleFormat: "float32-planar",
			layout: channelCount === 1 ? "mono" : "stereo",
			discontinuity: (this.metadata[base + FLAGS] & FLAG_DISCONTINUITY) !== 0,
			discontinuityReason: reason,
			droppedFramesBefore: this.metadata[base + DROPPED_BEFORE] >>> 0,
			channels: copied
		};
		this.release(base, readIndex);
		return page;
	}
	markDiscontinuity(reason, droppedFrames = 0) {
		this.pendingReason = reason;
		this.pendingDroppedFrames += uint32(droppedFrames, "dropped recording frames");
		if (droppedFrames > 0) Atomics.add(this.control, DROPPED_FRAMES, droppedFrames);
	}
	seal(reason = "stop") {
		this.markDiscontinuity(reason);
		Atomics.store(this.control, SEALED, 1);
	}
	inspect() {
		return {
			capacity: this.descriptor.capacity,
			depth: Atomics.load(this.control, DEPTH),
			highWaterMark: Atomics.load(this.control, HIGH_WATER),
			pagesWritten: Atomics.load(this.control, PAGES_WRITTEN),
			pagesRead: Atomics.load(this.control, PAGES_READ),
			overflowCount: Atomics.load(this.control, OVERFLOW_COUNT),
			droppedFrames: Atomics.load(this.control, DROPPED_FRAMES),
			stalePageCount: Atomics.load(this.control, STALE_PAGES),
			faulted: Atomics.load(this.control, FAULTED) !== 0,
			sealed: Atomics.load(this.control, SEALED) !== 0
		};
	}
	release(base, readIndex) {
		Atomics.store(this.metadata, base + SLOT_STATE, 0);
		Atomics.store(this.control, READ_INDEX, readIndex + 1);
		Atomics.sub(this.control, DEPTH, 1);
		Atomics.add(this.control, PAGES_READ, 1);
	}
};
//#endregion
//#region src/worklets/studio-engine.worklet.ts
var PROCESSOR_NAME = "stemshare-studio-engine";
var StudioEngineProcessor = class extends AudioWorkletProcessor {
	state = new StudioKernelState();
	dead = false;
	faultReported = false;
	snapshots = new SnapshotSwapController();
	recordingPages = null;
	recording = null;
	transport = null;
	lastTransport = null;
	mediaPages = new RealtimeMediaPageStore(256);
	contextFrameEnd = 0;
	clipExecutor = new ClipProjectExecutor(this.mediaPages, 2, 2048);
	clipProject = null;
	mixerExecutor = null;
	pendingMixerProgram = null;
	pendingClipProject = null;
	midi = new KernelMidiEventQueue(2048, 128);
	midiTraceFrames = /* @__PURE__ */ new Int32Array(512);
	midiTraceKinds = /* @__PURE__ */ new Int8Array(512);
	midiTraceCount = 0;
	automation = new KernelAutomationEvaluator(2048);
	structuralAutomationEvents = 0;
	epochFadeStart = -1;
	epochFadeEnd = -1;
	epochFadeCompleted = 0;
	epochFadeRejected = 0;
	revisions = new GraphRevisionTransitionController(64);
	sharedCommands = null;
	sharedEvents = null;
	sharedTelemetry = null;
	sharedCommandWords = /* @__PURE__ */ new Int32Array(8);
	sharedTelemetryWords = /* @__PURE__ */ new Int32Array(8);
	callbackDurationsMs = /* @__PURE__ */ new Float32Array(4096);
	callbackClock = null;
	callbackDurationCount = 0;
	callbackDurationMaximumMs = 0;
	sharedCommandMaximumDepth = 0;
	sharedEventMaximumDepth = 0;
	transportMode = "compatibility-message-port";
	transportCapacity = {
		commands: 32,
		events: 128,
		telemetry: 32
	};
	onMidiEvent = (event, offset) => {
		const projectFrame = this.lastTransport?.projectFrame ?? 0;
		this.mixerExecutor?.routeEvent(event, offset);
		this.recordMidiTrace(event, projectFrame + offset);
	};
	onStructuralAutomation = () => {
		this.structuralAutomationEvents++;
	};
	constructor() {
		super();
		this.port.onmessage = (event) => {
			const message = event.data;
			if (message?.type === "prepare") {
				if (this.state.prepare({
					generation: message.generation,
					startFrame: message.startFrame,
					maxQuantum: message.maxQuantum
				})) {
					this.transport = new FrameTransportState(this.state.generation);
					this.faultReported = false;
					this.port.postMessage({
						type: "ready",
						generation: this.state.generation,
						engineFrame: this.state.engineFrame,
						maxQuantum: this.state.maxQuantum
					});
				} else this.reportFault();
			} else if (message?.type === "initSharedTransports") {
				this.sharedCommands = new SharedSpscRing(message.descriptors.commands);
				this.sharedEvents = new SharedSpscRing(message.descriptors.events);
				this.sharedTelemetry = new SharedSpscRing(message.descriptors.telemetry);
				this.transportMode = "professional-shared-memory";
				this.transportCapacity = message.identity.capacities;
			} else if (message?.type === "initCompatibilityTransport") {
				this.transportMode = "compatibility-message-port";
				this.transportCapacity = message.identity.capacities;
			} else if (message?.type === "initRecordingPages") this.recordingPages = new SharedRecordingPageRing(message.descriptor);
			else if (message?.type === "studioEngineCompatibility") {
				if (message.kind === "commands" && message.payload?.type === "transport") this.transport?.stage(message.payload.command);
			} else if (message?.type === "graphSnapshot") {
				if (this.snapshots.stage(message.snapshot, message.sourceChannels, this.state.generation)) this.port.postMessage({
					type: "snapshotPrepared",
					generation: message.snapshot.generation,
					graphRevision: message.snapshot.graphRevision
				});
				else {
					this.state.reportRuntimeFault(KernelFault.InvalidPrepare);
					this.reportFault();
				}
			} else if (message?.type === "setGain") this.snapshots.applyGainCommand(message);
			else if (message?.type === "transport") {
				if (!this.transport?.stage(message.command)) {
					this.state.reportRuntimeFault(KernelFault.InvalidPrepare);
					this.reportFault();
				}
			} else if (message?.type === "ownerParameter") {
				const executor = this.mixerExecutor;
				if (executor) {
					if (message.parameter === "volume") executor.setLiveVolume(message.ownerIndex, message.value);
					else if (message.parameter === "pan") executor.setLivePan(message.ownerIndex, message.value);
				}
			} else if (message?.type === "clearMediaPages") this.mediaPages.clear();
			else if (message?.type === "mediaPage") {
				if (!this.mediaPages.publish(message.page, message.revision)) this.state.reportRuntimeFault(KernelFault.InvalidPrepare);
			} else if (message?.type === "sampleManifest" || message?.type === "mediaManifest") {
				if (!this.mediaPages.publishManifest(message.manifest, message.revision)) this.state.reportRuntimeFault(KernelFault.InvalidPrepare);
			} else if (message?.type === "clipProject") {
				const project = message.project;
				const pendingSnapshot = this.snapshots.pending?.snapshot;
				if (project?.generation === this.state.generation && project?.graphRevision === this.snapshots.active?.snapshot.graphRevision) this.clipProject = project;
				else if (pendingSnapshot && project?.generation === pendingSnapshot.generation && project?.graphRevision === pendingSnapshot.graphRevision) this.pendingClipProject = project;
				else this.snapshots.staleCommandCount++;
			} else if (message?.type === "mixerProgram") {
				const program = message.program;
				const active = this.snapshots.active?.snapshot;
				const pendingSnapshot = this.snapshots.pending?.snapshot;
				const meters = message.meters instanceof SharedArrayBuffer ? new Float32Array(message.meters) : null;
				if (active && program?.generation === active.generation && program?.graphRevision === active.graphRevision) this.installMixerProgram(program, meters);
				else if (pendingSnapshot && program?.generation === pendingSnapshot.generation && program?.graphRevision === pendingSnapshot.graphRevision) this.pendingMixerProgram = {
					program,
					meters
				};
				else this.snapshots.staleCommandCount++;
			} else if (message?.type === "midiProgram") {
				if (!this.midi.load(message.program?.events ?? [], message.program?.generation, message.program?.graphRevision)) this.state.reportRuntimeFault(KernelFault.InvalidPrepare);
			} else if (message?.type === "liveMidi") this.midi.enqueueLive(message.event, this.state.engineFrame, this.state.latestObservedQuantum || 128);
			else if (message?.type === "automationProgram") {
				if (!this.automation.load(message.program)) this.state.reportRuntimeFault(KernelFault.InvalidPrepare);
			} else if (message?.type === "revisionPlan") {
				if (!this.revisions.stage(message.plan)) this.snapshots.staleCommandCount++;
			} else if (message?.type === "resetCallbackTiming") {
				this.callbackDurationCount = 0;
				this.callbackDurationMaximumMs = 0;
				this.sharedCommandMaximumDepth = this.sharedCommands?.depth ?? 0;
				this.sharedEventMaximumDepth = this.sharedEvents?.depth ?? 0;
			} else if (message?.type === "initCallbackClock" && message.buffer instanceof SharedArrayBuffer) this.callbackClock = new BigInt64Array(message.buffer, 0, 2);
			else if (message?.type === "prototypeResult") this.snapshots.acceptResult(message.generation, message.graphRevision);
			else if (message?.type === "epochFade") {
				if (message.generation !== this.state.generation || !Number.isSafeInteger(message.startFrame) || message.startFrame < this.state.engineFrame || !Number.isInteger(message.frameCount) || message.frameCount < 1 || message.frameCount > this.state.maxQuantum * 4) this.epochFadeRejected++;
				else {
					this.epochFadeStart = message.startFrame;
					this.epochFadeEnd = message.startFrame + message.frameCount;
				}
			} else if (message?.type === "recordingStart") {
				const active = this.snapshots.active?.snapshot;
				if (!this.recordingPages || this.recording || !active || message.generation !== this.state.generation || message.graphRevision !== active.graphRevision || message.channelCount !== 1 && message.channelCount !== 2 || !Number.isInteger(message.passSequence)) this.port.postMessage({
					type: "recordingFault",
					reason: "stale-or-invalid-start",
					passSequence: message.passSequence
				});
				else {
					const intendedStartFrame = Number.isSafeInteger(message.intendedStartFrame) ? message.intendedStartFrame : this.state.engineFrame;
					const intendedStopFrame = Number.isSafeInteger(message.intendedStopFrame) ? message.intendedStopFrame : -1;
					const recordingPath = message.recordingPath === "dry" ? "dry" : message.recordingPath === "printed" && message.explicitPrintedPath ? "printed" : null;
					if (!recordingPath || recordingPath === "dry" && typeof message.sourceOwnerId !== "string") this.port.postMessage({
						type: "recordingFault",
						reason: "ambiguous-recording-path",
						passSequence: message.passSequence
					});
					else if (intendedStartFrame < this.state.engineFrame || intendedStopFrame >= 0 && intendedStopFrame <= intendedStartFrame) this.port.postMessage({
						type: "recordingFault",
						reason: "late-or-invalid-boundary",
						passSequence: message.passSequence
					});
					else this.recording = {
						generation: message.generation,
						graphRevision: message.graphRevision,
						passSequence: message.passSequence,
						sequence: 0,
						channelCount: message.channelCount,
						remainingFrames: Number.isInteger(message.targetFrames) && message.targetFrames > 0 ? message.targetFrames : -1,
						intendedStartFrame,
						intendedStopFrame,
						projectStartFrame: Number.isSafeInteger(message.projectStartFrame) ? message.projectStartFrame : this.transport?.projectFrame ?? 0,
						started: false,
						recordingPath,
						sourceOwnerId: typeof message.sourceOwnerId === "string" ? message.sourceOwnerId : ""
					};
				}
			} else if (message?.type === "recordingStop") this.stopRecording(message, "stop");
			else if (message?.type === "recordingAbort") this.stopRecording(message, "dispose");
			else if (message?.type === "telemetry") {
				const callbackTiming = this.callbackTiming();
				this.port.postMessage({
					type: "telemetry",
					generation: this.state.generation,
					engineFrame: this.state.engineFrame,
					renderCount: this.state.renderCount,
					renderFrameGaps: this.state.renderFrameGapCount,
					silenceCount: this.state.silenceCount,
					renderFrameRegressions: this.state.renderFrameRegressionCount,
					lastRegressionRenderFrame: this.state.lastRegressionRenderFrame,
					lastRegressionExpectedFrame: this.state.lastRegressionExpectedFrame,
					faultCount: this.state.faultCount,
					faultCode: this.state.faultCode,
					poolExhaustions: this.snapshots.active?.executor?.pool.poolExhaustionCount ?? 0,
					staleCommands: this.snapshots.staleCommandCount,
					staleResults: this.snapshots.staleResultCount,
					invalidSnapshots: this.snapshots.invalidSnapshotCount,
					processorStateReuses: this.snapshots.processorStateReuseCount,
					transportState: this.lastTransport?.mode ?? "stopped",
					projectFrame: this.transport?.projectFrame ?? 0,
					contextFrame: this.contextFrameEnd,
					transportGeneration: this.transport?.generation ?? this.state.generation,
					transportRejectedCommands: this.transport?.rejectedCommandCount ?? 0,
					transportSupersededCommands: this.transport?.supersededCommandCount ?? 0,
					transportAppliedCommands: this.transport?.appliedCommandCount ?? 0,
					missingMediaPages: this.mediaPages.missingPageCount,
					residentMediaPages: this.mediaPages.residentPageCount,
					lastMissContentId: this.mediaPages.lastMissContentId,
					lastMissSourceFrame: this.mediaPages.lastMissSourceFrame,
					preparedSampleManifests: this.mediaPages.manifests.reduce((count, manifest) => count + (manifest ? 1 : 0), 0),
					preparedWarpCommands: this.clipProject?.commands.reduce((count, command) => count + (command.warpExecutionId ? 1 : 0), 0) ?? 0,
					recordingPages: this.recordingPages?.inspect(),
					recordingPath: this.recording?.recordingPath ?? null,
					recordingSourceOwnerId: this.recording?.sourceOwnerId ?? null,
					missingSampleFrames: this.mediaPages.missingSampleFrameCount,
					rejectedSampleManifests: this.mediaPages.rejectedManifestCount,
					sampleManifestOverflows: this.mediaPages.manifestOverflowCount,
					sampleMediaMismatches: this.mediaPages.mediaMismatchCount,
					rejectedMediaPages: this.mediaPages.rejectedPageCount,
					midiTraceFrames: Array.from(this.midiTraceFrames.subarray(0, this.midiTraceCount)),
					midiTraceKinds: Array.from(this.midiTraceKinds.subarray(0, this.midiTraceCount)),
					midiOverflowFaults: this.midi.overflowFaults,
					staleMidiEvents: this.midi.staleEvents,
					lateMidiEvents: this.midi.lateEvents,
					staleExpressions: this.midi.staleExpressions,
					staleAutomationSegments: this.automation.staleSegments,
					structuralAutomationEvents: this.structuralAutomationEvents,
					epochFadeStart: this.epochFadeStart,
					epochFadeEnd: this.epochFadeEnd,
					epochFadeCompleted: this.epochFadeCompleted,
					epochFadeRejected: this.epochFadeRejected,
					activeRevisionClass: this.revisions.active?.transitionClass,
					revisionCrossfadeFrames: this.revisions.active?.crossfadeFrames ?? 0,
					revisionStateReuses: this.revisions.active?.reusedProcessorCount ?? 0,
					revisionStaleItems: this.revisions.staleItems,
					activeTailCount: this.revisions.tails.reduce((count, tail) => count + (tail ? 1 : 0), 0),
					mixerOwnerCount: this.mixerExecutor?.program.owners.length ?? 0,
					mixerRoutedEventCount: this.mixerExecutor?.routedEventCount ?? 0,
					mixerWrongOwnerEvents: this.mixerExecutor?.wrongOwnerEvents ?? 0,
					mixerStaleRoutedEvents: this.mixerExecutor?.staleRoutedEvents ?? 0,
					mixerEventOverflowFaults: this.mixerExecutor?.eventOverflowFaults ?? 0,
					mixerInstrumentActiveVoices: this.mixerExecutor?.instrumentActiveVoiceCount ?? 0,
					mixerInstrumentMaximumActiveVoices: this.mixerExecutor?.instrumentMaximumActiveVoiceCount ?? 0,
					mixerInstrumentVoiceSteals: this.mixerExecutor?.instrumentVoiceStealCount ?? 0,
					mixerInstrumentResets: this.mixerExecutor?.instrumentResetCount ?? 0,
					mixerSendCount: this.mixerExecutor?.program.sends.length ?? 0,
					mixerSidechainCount: this.mixerExecutor?.program.sidechains.length ?? 0,
					mixerSidechainPeaks: this.mixerExecutor ? Array.from(this.mixerExecutor.sidechainPeaks) : [],
					mixerInvalidPrograms: this.mixerExecutor?.invalidProgramCount ?? 0,
					mixerMaxPdcFrames: this.mixerExecutor?.program.maxPdcFrames ?? 0,
					mixerMaximumResidualFrames: this.mixerExecutor?.program.maximumResidualFrames ?? 0,
					mixerPdcAssignments: this.mixerExecutor ? [
						...this.mixerExecutor.program.owners.map((owner) => ({
							id: owner.id,
							kind: "owner",
							intrinsic: owner.intrinsicLatencyFrames,
							source: owner.sourceCompensationFrames,
							output: owner.outputCompensationFrames,
							revision: owner.latencyRevision
						})),
						...this.mixerExecutor.program.sends.map((send) => ({
							id: send.id,
							kind: "send",
							compensation: send.compensationFrames
						})),
						...this.mixerExecutor.program.sidechains.map((sidechain) => ({
							id: sidechain.id,
							kind: "sidechain",
							compensation: sidechain.compensationFrames
						}))
					] : [],
					transportMode: this.transportMode,
					transportCapacity: this.transportCapacity,
					sharedCommandDepth: this.sharedCommands?.depth ?? 0,
					sharedEventDepth: this.sharedEvents?.depth ?? 0,
					sharedCommandMaximumDepth: this.sharedCommandMaximumDepth,
					sharedEventMaximumDepth: this.sharedEventMaximumDepth,
					sharedTelemetryDrops: this.sharedTelemetry?.overflowCount ?? 0,
					observedQuanta: Array.from(this.state.observedQuanta.subarray(0, this.state.observedQuantumCount)),
					callbackTiming
				});
			} else if (message?.type === "stop") {
				this.dead = true;
				this.state.stop();
			}
		};
	}
	process(_inputs, outputs) {
		if (this.dead) return false;
		const callbackStarted = wallClockMilliseconds(this.callbackClock);
		const output = outputs[0];
		const frameCount = output?.[0]?.length ?? 0;
		for (let channel = 0; channel < output.length; channel++) output[channel].fill(0);
		this.drainSharedCommands();
		const activated = this.snapshots.swapAtRenderBoundary();
		if (activated) {
			if (this.mixerExecutor && (this.mixerExecutor.program.generation !== activated.snapshot.generation || this.mixerExecutor.program.graphRevision !== activated.snapshot.graphRevision)) this.mixerExecutor = null;
			if (activated.snapshot.generation > this.state.generation) this.state.advanceGeneration(activated.snapshot.generation);
			const heldProgram = this.pendingMixerProgram;
			if (heldProgram && heldProgram.program.generation === activated.snapshot.generation && heldProgram.program.graphRevision === activated.snapshot.graphRevision) this.installMixerProgram(heldProgram.program, heldProgram.meters);
			this.pendingMixerProgram = null;
			const heldProject = this.pendingClipProject;
			if (heldProject && heldProject.generation === activated.snapshot.generation && heldProject.graphRevision === activated.snapshot.graphRevision) this.clipProject = heldProject;
			this.pendingClipProject = null;
			this.port.postMessage({
				type: "snapshotActive",
				generation: activated.snapshot.generation,
				graphRevision: activated.snapshot.graphRevision,
				projectFrame: this.transport?.projectFrame ?? 0
			});
		}
		this.contextFrameEnd = currentFrame + frameCount;
		const ready = this.state.beginRender(currentFrame, frameCount);
		if (this.revisions.activateAtBoundary(currentFrame, frameCount)) {
			this.mediaPages.clear();
			this.clipProject = null;
		}
		if (ready && this.transport) {
			this.lastTransport = this.transport.beginBoundary(currentFrame, frameCount);
			const discontinuity = this.lastTransport.discontinuity;
			if (discontinuity !== "none") {
				if (discontinuity === "stop") this.mixerExecutor?.reset("stop-reset");
				else this.mixerExecutor?.locate(discontinuity === "loop" ? "loop-wrap" : discontinuity);
				if (this.recording) this.recordingPages?.markDiscontinuity(discontinuity === "loop" ? "loop" : discontinuity === "seek" ? "seek" : "stop");
			}
		}
		if (this.state.latestObservedQuantum !== 0) this.port.postMessage({
			type: "quantum",
			frames: this.state.latestObservedQuantum
		});
		const executor = this.snapshots.active?.executor;
		if (ready && (executor || this.mixerExecutor)) {
			const projectFrame = this.lastTransport?.projectFrame ?? this.state.engineFrame - frameCount;
			this.mixerExecutor?.beginEventQuantum();
			if (this.lastTransport?.playing) this.midi.dispatch(projectFrame, frameCount, this.lastTransport.generation, this.snapshots.active?.snapshot.graphRevision ?? 0, this.onMidiEvent);
			const rendered = this.clipProject && this.clipProject.generation === this.state.generation && this.clipProject.graphRevision === (this.revisions.active?.graphRevision ?? this.snapshots.active?.snapshot.graphRevision) ? this.lastTransport?.playing ? this.mixerExecutor ? this.mixerExecutor.process(this.clipProject, output, projectFrame, frameCount) : (this.clipExecutor.process(this.clipProject, output, projectFrame, frameCount), true) : true : executor?.process(output, projectFrame, frameCount) ?? true;
			this.automation.applyGain(output, "harness/gain", projectFrame, frameCount, this.state.generation, this.snapshots.active?.snapshot.graphRevision ?? 0, this.onStructuralAutomation);
			this.applyEpochFade(output, this.state.engineFrame - frameCount, frameCount);
			if (!rendered && (executor?.poolFaultCount ?? 0) > 0) {
				this.state.reportRuntimeFault(KernelFault.PoolExhausted);
				this.reportFault();
			} else if (rendered && this.recording && this.recordingPages) {
				const recording = this.recording;
				const quantumStart = this.state.engineFrame - frameCount;
				const intervalStart = Math.max(quantumStart, recording.intendedStartFrame);
				const intervalEnd = Math.min(this.state.engineFrame, recording.intendedStopFrame >= 0 ? recording.intendedStopFrame : this.state.engineFrame);
				if (intervalEnd <= intervalStart) {
					if (recording.intendedStopFrame >= 0 && this.state.engineFrame >= recording.intendedStopFrame) this.finishRecording("stop", recording.intendedStopFrame);
					this.publishSharedTelemetry();
					this.recordCallbackDuration(wallClockMilliseconds(this.callbackClock) - callbackStarted);
					return true;
				}
				if (!recording.started) {
					recording.started = true;
					this.port.postMessage({
						type: "recordingStarted",
						passSequence: recording.passSequence,
						startFrame: recording.intendedStartFrame,
						projectFrame: recording.projectStartFrame
					});
				}
				const availableFrames = intervalEnd - intervalStart;
				const copyFrames = recording.remainingFrames < 0 ? availableFrames : Math.min(availableFrames, recording.remainingFrames);
				const recordingChannels = recording.recordingPath === "dry" ? this.mixerExecutor?.dryOwnerChannels(recording.sourceOwnerId) : output;
				if (!recordingChannels) {
					this.port.postMessage({
						type: "recordingFault",
						reason: "unsupported-dry-owner",
						passSequence: recording.passSequence
					});
					this.finishRecording("dispose", intervalStart);
					this.publishSharedTelemetry();
					this.recordCallbackDuration(wallClockMilliseconds(this.callbackClock) - callbackStarted);
					return true;
				}
				if (!this.recordingPages.tryWrite({
					generation: recording.generation,
					graphRevision: recording.graphRevision,
					passSequence: recording.passSequence,
					sequence: recording.sequence++,
					startFrame: intervalStart,
					frameCount: copyFrames,
					channelCount: recording.channelCount,
					layout: recording.channelCount === 1 ? "mono" : "stereo",
					sampleFormat: "float32-planar",
					discontinuity: false,
					discontinuityReason: "none",
					droppedFramesBefore: 0
				}, recordingChannels, intervalStart - quantumStart)) this.state.reportRuntimeFault(KernelFault.PoolExhausted);
				if (recording.remainingFrames >= 0) {
					recording.remainingFrames -= copyFrames;
					if (recording.remainingFrames === 0) this.finishRecording("stop", intervalStart + copyFrames);
				}
				if (this.recording && recording.intendedStopFrame >= 0 && intervalEnd >= recording.intendedStopFrame) this.finishRecording("stop", recording.intendedStopFrame);
			}
		} else if (!ready && this.state.faultCode !== KernelFault.None) this.reportFault();
		this.publishSharedTelemetry();
		this.recordCallbackDuration(wallClockMilliseconds(this.callbackClock) - callbackStarted);
		return true;
	}
	recordCallbackDuration(durationMs) {
		if (!Number.isFinite(durationMs) || durationMs < 0) return;
		this.callbackDurationsMs[this.callbackDurationCount % this.callbackDurationsMs.length] = durationMs;
		this.callbackDurationCount++;
		if (durationMs > this.callbackDurationMaximumMs) this.callbackDurationMaximumMs = durationMs;
	}
	/** Sorting/formatting occurs only on an explicit control-plane telemetry request, never in the
	* render callback. The callback writes one value into a fixed circular buffer. */
	callbackTiming() {
		const samples = Math.min(this.callbackDurationCount, this.callbackDurationsMs.length);
		if (samples === 0) return {
			samples: 0,
			p95Ms: 0,
			p99Ms: 0,
			maximumMs: 0
		};
		const values = Array.from(this.callbackDurationsMs.subarray(0, samples)).sort((a, b) => a - b);
		const percentile = (value) => values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * value) - 1))];
		return {
			samples,
			p95Ms: percentile(.95),
			p99Ms: percentile(.99),
			maximumMs: this.callbackDurationMaximumMs
		};
	}
	publishSharedTelemetry() {
		if (!this.sharedTelemetry) return;
		const words = this.sharedTelemetryWords;
		words[0] = this.state.generation;
		words[1] = this.snapshots.active?.snapshot.graphRevision ?? 0;
		const projectFrame = this.transport?.projectFrame ?? 0;
		words[2] = projectFrame >>> 0;
		words[3] = Math.floor(projectFrame / 4294967296) >>> 0;
		words[4] = this.contextFrameEnd >>> 0;
		words[5] = Math.floor(this.contextFrameEnd / 4294967296) >>> 0;
		words[6] = this.mediaPages.missingPageCount;
		words[7] = this.state.faultCount;
		this.sharedTelemetry.tryWrite(words, this.transport?.generation ?? this.state.generation);
	}
	drainSharedCommands() {
		if (!this.sharedCommands || !this.transport) return;
		this.sharedCommandMaximumDepth = Math.max(this.sharedCommandMaximumDepth, this.sharedCommands.depth);
		this.sharedEventMaximumDepth = Math.max(this.sharedEventMaximumDepth, this.sharedEvents?.depth ?? 0);
		for (let count = 0; count < this.sharedCommands.capacity && this.sharedCommands.tryRead(this.sharedCommandWords); count++) {
			const intendedFrame = decodeSafeFrame(this.sharedCommandWords, 1);
			const code = this.sharedCommandWords[0];
			if (code === 1) this.transport.stage({
				kind: "play",
				intendedFrame
			});
			else if (code === 2) this.transport.stage({
				kind: "record",
				intendedFrame
			});
			else if (code === 3) this.transport.stage({
				kind: "stop",
				intendedFrame
			});
			else if (code === 4) this.transport.stage({
				kind: "seek",
				intendedFrame,
				projectFrame: decodeSafeFrame(this.sharedCommandWords, 3)
			});
			else if (code === 5) this.transport.stage({
				kind: "setLoop",
				intendedFrame,
				startFrame: decodeSafeFrame(this.sharedCommandWords, 3),
				endFrame: decodeSafeFrame(this.sharedCommandWords, 5),
				enabled: this.sharedCommandWords[7] !== 0
			});
			else if (code === 6) this.transport.stage({
				kind: "suspend",
				intendedFrame
			});
			else if (code === 7) this.transport.stage({
				kind: "resume",
				intendedFrame
			});
		}
	}
	/** A mixer program becomes the executor. A construction failure is a control-plane fault. */
	installMixerProgram(program, meters) {
		try {
			this.mixerExecutor = new MixerGraphExecutor(this.mediaPages, program);
			if (meters) this.mixerExecutor.meterSink = meters;
		} catch {
			this.state.reportRuntimeFault(KernelFault.InvalidPrepare);
		}
	}
	reportFault() {
		if (this.faultReported) return;
		this.faultReported = true;
		this.port.postMessage({
			type: "fault",
			generation: this.state.generation,
			engineFrame: this.state.engineFrame,
			code: this.state.faultCode
		});
	}
	applyEpochFade(output, startFrame, frameCount) {
		if (this.epochFadeStart < 0 || this.epochFadeEnd <= this.epochFadeStart) return;
		for (let frame = 0; frame < frameCount; frame++) {
			const engineFrame = startFrame + frame;
			const gain = engineFrame < this.epochFadeStart ? 0 : engineFrame >= this.epochFadeEnd ? 1 : (engineFrame - this.epochFadeStart) / (this.epochFadeEnd - this.epochFadeStart);
			for (let channel = 0; channel < output.length; channel++) output[channel][frame] = Math.fround(output[channel][frame] * gain);
		}
		if (startFrame + frameCount >= this.epochFadeEnd) {
			this.epochFadeCompleted++;
			this.epochFadeStart = -1;
			this.epochFadeEnd = -1;
		}
	}
	stopRecording(message, reason) {
		const recording = this.recording;
		if (!recording || message.generation !== recording.generation || message.graphRevision !== recording.graphRevision || message.passSequence !== recording.passSequence) {
			this.port.postMessage({
				type: "recordingFault",
				reason: "stale-stop",
				passSequence: message.passSequence
			});
			return;
		}
		this.recordingPages?.markDiscontinuity(reason);
		this.finishRecording(reason, this.state.engineFrame);
	}
	finishRecording(reason, finalFrame) {
		const recording = this.recording;
		if (!recording) return;
		this.recording = null;
		this.port.postMessage({
			type: "recordingStopped",
			passSequence: recording.passSequence,
			finalFrame,
			reason
		});
	}
	recordMidiTrace(event, frame) {
		if (this.midiTraceCount >= this.midiTraceFrames.length) return;
		this.midiTraceFrames[this.midiTraceCount] = frame;
		this.midiTraceKinds[this.midiTraceCount] = event.kind === "noteOff" ? 1 : event.kind === "noteOn" ? 2 : event.kind === "sustain" ? 3 : event.kind === "controller" ? 4 : 5;
		this.midiTraceCount++;
	}
};
registerProcessor(PROCESSOR_NAME, StudioEngineProcessor);
function decodeSafeFrame(words, offset) {
	return (words[offset] >>> 0) + (words[offset + 1] >>> 0) * 4294967296;
}
function wallClockMilliseconds(clock) {
	if (clock) return Number(Atomics.load(clock, 0)) / 1e6;
	return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}
//#endregion
