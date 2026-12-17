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
	"transient",
	"noteExpression"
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
	noteExpression: {
		label: "Note Expression",
		group: "Notes",
		blurb: "Each note’s bend, pressure and slide, from MPE, note expressions and polyphonic aftertouch",
		bipolar: false,
		outputs: [
			"bend",
			"pressure",
			"slide",
			"zone"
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
		const i = stager.addModulator(handleOf(m.id), MOD_CORE_TYPES.indexOf(m.type), m.on ? 1 : 0, m.perTap ? 2 : m.perVoice ? 1 : 0, m.seed ?? 1, aM, aO, bM, bO, tM, tO);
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
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/eq-cmd-grab/plugins/core/eq/eq-core.wasm
var eq_core_default = "AGFzbQEAAAABrwRCYAF/AX9gAX8AYAJ/fwBgA39/fwBgBH9/f38AYAN/f38Bf2ACf38Bf2AFf39/f38AYAF8AXxgBn9/f39/fwBgA39/fABgAABgAn98AGAEf39/fABgAn9/AXxgB39/f39/f38AYAR/f39/AX9gBH98fHwAYAJ8fAF8YAF/AXxgCX9/f39/f39/fwF/YAV/f3x/fwBgAn9+AX9gA39/fwF8YAh/f39/f39/fwBgAn98AXxgAnx/AXxgBH9+f38Bf2ABfAF/YA1/f39/fHx8fH98fHx/AGANf39/f3x8fHx8fHx8fABgCn9/f398fHx8f38AYAR/fHx/AGAJf39/f3x8fHx/AGAMf39/f3x8fHx/f3x/AGALf39/fHx8f39/fH8AYAR/f3x8AGAFf398fH8AYAl/f3x/fH98fHwAYAd/f3x8fHx8AGAHf39/fH9/fwBgDH9/f39/fH9/f39/fwF/YAZ/f398fHwAYAZ/f39/fH8Bf2AHf39/f398fwF/YAR/f3x/AX9gBH98f38Bf2AFf3x8fHwAYAZ/f39+f38AYAR/f3x8AXxgBH9/fH8AYAJ/fAF/YAV/f3x8fABgBH98fHwBfGAEf398fwF8YAV8fH98fAF8YAp/f39/f39/f39/AGAKf39/f39/f398fwBgCn9/f3x8fHx/f3wBfGACfH8Bf2ADfHx/AXxgA39+fwF+YAV/f39/fwF/YAJ+fwF/YAd/fH9/f39/AX9gAAF/AowBBANlbnYfZW1zY3JpcHRlbl9ub3RpZnlfbWVtb3J5X2dyb3d0aAABFndhc2lfc25hcHNob3RfcHJldmlldzEIZmRfY2xvc2UAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlABAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQdmZF9zZWVrABsDjQKLAgscAgMGAQYLBQAAHR4fAAICAgMDDCATAgYCAwEBAQEBAAIGASEDIgICAhQCIyQlAgIAAAAAAAUACiYDJygAABERFQIAAgoAAAAABgEJBwYGAwIBAAAAAQEBKQ0NKgQrAywEAQEBAg0BEQEMDg4XDgYXDgwMDAEAAwILAgIQAwAAAAABAgEBBgEBLQQAAQEDAy4HCi8DAwEAFgUwMRIDEwIYDxgFDwoHMhUNBwkCBQoJBAYzNBA1NjcUODkEBxkECg0PCQ8EBwMDAzoZAgEICDsICAgICAg8CBIICxIaBAMEBwYDBAMAAAABAAU9AAYaPgMAAz8HQAIBAgABAAEBBQUDBAQEBwcJCQFBAgQFAXABGhoFBgEBEICAAgYIAX8BQcCKBgsH1A1gBm1lbW9yeQIACWVxX2NyZWF0ZQAFE2VxX3Jlc2VydmVfZmVlZGJhY2sABhRlcV9mZWVkYmFja19yZXNlcnZlZAAICmVxX2Rlc3Ryb3kACQVlcV9pbwAKCWVxX2tleV9pbwAMDWVxX2tleV9mcmFtZXMADQ9lcV9rZXlfY2hhbm5lbHMADhdlcV9zZXRfbW9kX2JhbmRfY29udGV4dAAPGGVxX3NldF9tb2RfZ3JvdXBfY29udGV4dAAQC2VxX3NldF9iYW5kABEIZXFfb3JkZXIAEg9lcV9jb21taXRfb3JkZXIAEwtlcV9zZXRfc29sbwAUDmVxX3NldF9jb21wYXJlABUMZXFfc2V0X2Fsb25lABYLZXFfc2V0X2hlYXIAFwplcV9zZXRfbWl4ABgNZXFfc2V0X291dHB1dAAZDGVxX2F1dG9fZ2FpbgAaDmVxX3NldF9hbmFseXplABsIZXFfcmVzZXQAHw9lcV9zZXRfYmFuZF9keW4AKBRlcV9zZXRfYmFuZF9keW5hbWljcwAqDGVxX3NldF9waGFzZQArDGVxX3NldF9nbGlkZQAsF2VxX3NldF9waGFzZV9yZXNvbHV0aW9uAC0OZXFfbGF0ZW5jeV9mb3IALhBlcV9zZXRfY2hhcmFjdGVyAC8PZXFfc2V0X2JhbmRfaGl0ADAQZXFfc2V0X2hpdF9ncm91cAAxEWVxX3NldF9zaGFyZWRfaGl0ADIVZXFfc2V0X2NoYXJhY3Rlcl9wYXJ0ADMVZXFfc2V0X2FuYWx5emVyX3NwbGl0ADQQZXFfaGl0X2xvb2thaGVhZAA3FWVxX3BhcnRfc3BsaXRfbGF0ZW5jeQA4B2VxX2hpdHMAOQdlcV9sYW5lADoOZXFfbGFuZV9idWZmZXIAOxJlcV9zZXRfYmFuZF9mb2xsb3cAPA5lcV9zZXRfYmFuZF9meAA9FWVxX3NldF9iYW5kX2Z4X2NvbG91cgA/FWVxX3NldF9iYW5kX2Z4X2ZvbGxvdwBACWVxX2RyaXZlcwBBDmVxX2JhbmRfbGV2ZWxzAEIWZXFfc2V0X2NoYXJhY3Rlcl9zaGFwZQBDF2VxX3NldF9jaGFyYWN0ZXJfY29sb3VyAEQXZXFfc2V0X2NoYXJhY3Rlcl9mb2xsb3cARRRlcV9zZXRfYW5hbHl6ZXJfc2l6ZQBGDmVxX3NldF92ZXJzaW9uAEgOZXFfc2V0X2xpbWl0ZXIASQplcV9sYXRlbmN5AEoSZXFfbGltaXRlcl9sYXRlbmN5AEwMZXFfdGVsZW1ldHJ5AE0TZXFfc3BlY3RyYWxfcHJvZmlsZQBOD2VxX3Byb2Nlc3Nfa2V5cwBQCmVxX3Byb2Nlc3MAUQtlcV9zcGVjdHJ1bQBSCmVxX3Jlc3BfaW8AUwtlcV9yZXNwb25zZQBUCGVxX3ByaW1lAFYOZXFfc3RhdGVfc2xvdHMAWAhlcV9zdGF0ZQBZCmVxX2NhcHR1cmUAWgplcV9yZXN0b3JlAFsMZXFfbW9kX2JlZ2luAFwUZXFfbW9kX2FkZF9tb2R1bGF0b3IAXRBlcV9tb2Rfc2V0X3BhcmFtAF4PZXFfbW9kX3NldF9zdGVwAF8QZXFfbW9kX3NldF9wb2ludABgFWVxX21vZF9zZXRfcG9pbnRfa2luZABhEmVxX21vZF9hZGRfcm91dGluZwBiGGVxX21vZF9zZXRfcm91dGluZ19jdXJ2ZQBjHGVxX21vZF9hZGRfbW9kdWxhdG9yX3JvdXRpbmcAZBhlcV9tb2Rfc2V0X3JvdXRpbmdfc2NhbGUAZQ1lcV9tb2RfY29tbWl0AGYRZXFfbW9kX2xpdmVfcGFyYW0AahZlcV9tb2RfdHJhbnNwb3J0X2JlZ2luAGsUZXFfbW9kX3RyYW5zcG9ydF9hZGQAbBdlcV9tb2RfdHJhbnNwb3J0X2NvbW1pdABtDGVxX3NldF9mcmFtZQBuC2VxX21vZF91bml0AG8MZXFfbW9kX3ZhbHVlAHEPZXFfbW9kX3Bvc2l0aW9uAHIOZXFfbW9kX2JpcG9sYXIAcxFlcV9tb2RfcGFyYW1fdW5pdAB0D2VxX21vZF9yZXN0YXJ0cwB1DGVxX21vZF9zdGFydAB2C2VxX21vZF9zdG9wAHcMZXFfbW9kX21ldGVyAHgZX19pbmRpcmVjdF9mdW5jdGlvbl90YWJsZQEAC19pbml0aWFsaXplAN4BCHNldFRocmV3AI4CGV9lbXNjcmlwdGVuX3N0YWNrX3Jlc3RvcmUAjAIcZW1zY3JpcHRlbl9zdGFja19nZXRfY3VycmVudACNAgk2AQBBAQsZT9ABhAGaAZsBnAGdAQTtAe4B7wH5AfoB/wGBAoACgAKDAosCiQKFAoECigKIAoYCDAKHBAqSpxSLAi8AQaiJAkHAigY2AgBBkIkCQSo2AgBBrIkCQYCABDYCAEGwiQJB0IQCKAIANgIAC6qfAQITfwl8QZDDChDrASEBIwBBEGsiCiQAIAEgAEQAAAAAAHDnQCAARAAAAAAAAAAAZBsiFjkDACABQQEgFkR7FK5H4XqEP6JEAAAAAAAA4D+gnPwCIgIgAkEBTBs2AgwgAUEBIBZEexSuR+F6lD+iRAAAAAAAAOA/oJz8AiICIAJBAUwbNgIIIAFBEGoQeSABQaAfahB5IAFBsD5qEHkgAUHA3QBqEHkgAUHQ/ABqEHkgAUHgmwFqEHkgAUHwugFqEHkgAUGA2gFqEHkgAUGQ+QFqEHkgAUGgmAJqEHkgAUGwtwJqEHkgAUHA1gJqEHkgAUHQ9QJqEHkgAUHglANqEHkgAUHwswNqEHkgAUGA0wNqEHkgAUGQ8gNqEHkgAUGgkQRqEHkgAUGwsARqEHkgAUHAzwRqEHkgAUHQ7gRqEHkgAUHgjQVqEHkgAUHwrAVqEHkgAUGAzAVqEHkgAUEAOgCo6wUgAUIANwOg6wUgAUIANwOY6wUgAUIANwOQ6wUgAUIANwPo6wUgAUKAgICAgICA+D83A+DrBSABQoCAgICAgID4PzcD2OsFIAFCADcD0OsFIAFCgICAgICAgPg/NwPI6wUgAUIANwPA6wUgAUEAOgC46wUgAUKAgICAgICA+D83A7DrBSABQQI2AqzrBSABQgA3A/DrBSABQgA3A/jrBSABQgA3A4DsBSABQQA2ArTsBSABQgA3AqzsBSABQQE6AIjsBSABQQA7AajsBSABQgA3A6DsBSABQgA3A5jsBSABQgA3A5DsBSABQoCAgICAgICAQDcDuOwFIAFCADcDyOwFIAFCgICAgBA3AtTsBSABQYACOwHQ7AUgAUKAgICAgICA/P8ANwPA7AUgAUHg7AVqQQBB4AH8CwAgAUIANwPI7gUgAUKAgICAgICA+D83A8DuBSABQgA3A9DuBSABQgA3A5jvBSABQQI2ApTvBSABQQA6AJDvBSABQQA7AYjvBSABQv////8PNwOA7wUgAUJ/NwP47gUgAUKAgICAgICA/P8ANwPw7gUgAUGAAjsB6O4FIAFCADcD4O4FIAFBgAI7AdjuBSABQgA3A6DvBSABQoCAgICAgID4PzcDqO8FIAFCADcDyO8FIAFCADcDwO8FIAFCADcDuO8FIAFCADcDsO8FIAFCADcD2O8FIAFCgICAgICAgPg/NwPQ7wUgAUIANwPg7wUgAUIANwPo7wUgAUIANwPw7wUgAUKAgICAgICA+D83A/jvBSABQgA3A4DwBSABQgA3A4jwBSABQgA3A5DwBSABQgA3A5jwBSABQoCAgICAgID4PzcDoPAFIAFCADcDqPAFIAFCADcDsPAFIAFCADcDuPAFIAFCADcDwPAFIAFCgICAgICAgPg/NwPI8AUgAUIANwPQ8AUgAUIANwPY8AUgAUIANwPg8AUgAUIANwPo8AUgAUIANwP48AUgAUKAgICAgICA+D83A/DwBSABQgA3A4DxBSABQgA3A4jxBSABQgA3A5DxBSABQgA3A6DxBSABQoCAgICAgID4PzcDmPEFIAFCADcDqPEFIAFCADcDsPEFIAFCADcDuPEFIAFCADcDyPEFIAFCgICAgICAgPg/NwPA8QUgAUIANwPQ8QUgAUIANwPY8QUgAUIANwPg8QUgAUIANwPw8QUgAUKAgICAgICA+D83A+jxBSABQgA3A/jxBSABQgA3A4DyBSABQgA3A4jyBSABQoCAgICAgID4PzcDkPIFIAFCADcDsPIFIAFCADcDqPIFIAFCADcDoPIFIAFCADcDmPIFIAFCgICAgICAgPg/NwO48gUgAUIANwPY8gUgAUIANwPQ8gUgAUIANwPI8gUgAUIANwPA8gUgAUKAgICAgICA+D83A+DyBSABQgA3A4DzBSABQgA3A/jyBSABQgA3A/DyBSABQgA3A+jyBSABQoCAgICAgID4PzcDiPMFIAFCADcDqPMFIAFCADcDoPMFIAFCADcDmPMFIAFCADcDkPMFIAFCgICAgICAgPg/NwOw8wUgAUIANwPQ8wUgAUIANwPI8wUgAUIANwPA8wUgAUIANwO48wUgAUKAgICAgICA+D83A9jzBSABQgA3A/jzBSABQgA3A/DzBSABQgA3A+jzBSABQgA3A+DzBSABQoCAgICAgID4PzcDgPQFIAFBiPQFakEAQaIC/AsAIAFCADcDqPcFIAFBAjYCpPcFIAFBADoAoPcFIAFBADoAmPcFIAFBAToAlPcFIAFBADYCkPcFIAFCgICAgICAgJzAADcDiPcFIAFCgICAgICAgPg/NwOA9wUgAUIANwP49gUgAUKAgICAgIDQx8AANwPw9gUgAUECNgLo9gUgAUECNgLg9gUgAUEBOgDc9gUgAUEANgLY9gUgAUKAgICAgICAnMAANwPQ9gUgAUKAgICAgICA+D83A8j2BSABQgA3A8D2BSABQoCAgICAgNDHwAA3A7j2BSABQQI2ArD2BSABQgA3A7D3BSABQgA3A8D3BSABQoCAgICAgID4PzcDuPcFIAFCADcDyPcFIAFCADcD0PcFIAFCADcD2PcFIAFCgICAgICAgPg/NwPg9wUgAUIANwPo9wUgAUIANwPw9wUgAUIANwP49wUgAUIANwOA+AUgAUKAgICAgICA+D83A4j4BSABQgA3A5D4BSABQgA3A5j4BSABQgA3A6D4BSABQgA3A6j4BSABQoCAgICAgID4PzcDsPgFIAFCADcDuPgFIAFCADcDwPgFIAFCADcDyPgFIAFCADcD0PgFIAFCADcD4PgFIAFCgICAgICAgPg/NwPY+AUgAUIANwPo+AUgAUIANwPw+AUgAUIANwP4+AUgAUIANwOI+QUgAUKAgICAgICA+D83A4D5BSABQgA3A5D5BSABQgA3A5j5BSABQgA3A6D5BSABQgA3A7D5BSABQoCAgICAgID4PzcDqPkFIAFCADcDuPkFIAFCADcDwPkFIAFCADcDyPkFIAFCADcD2PkFIAFCgICAgICAgPg/NwPQ+QUgAUIANwPg+QUgAUIANwPo+QUgAUIANwPw+QUgAUKAgICAgICA+D83A/j5BSABQgA3A5j6BSABQgA3A5D6BSABQgA3A4j6BSABQgA3A4D6BSABQoCAgICAgID4PzcDoPoFIAFCADcDwPoFIAFCADcDuPoFIAFCADcDsPoFIAFCADcDqPoFIAFCgICAgICAgPg/NwPI+gUgAUIANwPo+gUgAUIANwPg+gUgAUIANwPY+gUgAUIANwPQ+gUgAUKAgICAgICA+D83A/D6BSABQgA3A5D7BSABQgA3A4j7BSABQgA3A4D7BSABQgA3A/j6BSABQoCAgICAgID4PzcDmPsFIAFCADcDuPsFIAFCADcDsPsFIAFCADcDqPsFIAFCADcDoPsFIAFCgICAgICAgPg/NwPA+wUgAUIANwPg+wUgAUIANwPY+wUgAUIANwPQ+wUgAUIANwPI+wUgAUKAgICAgICA+D83A+j7BSABQgA3A4j8BSABQgA3A4D8BSABQgA3A/j7BSABQgA3A/D7BSABQoCAgICAgID4PzcDkPwFIAFBmPwFakEAQaIC/AsAIAFCADcDsP8FIAFBADoAqP8FIAFBAToApP8FIAFBADYCoP8FIAFCgICAgICAgJzAADcDmP8FIAFCgICAgICAgPg/NwOQ/wUgAUIANwOI/wUgAUKAgICAgIDQx8AANwOA/wUgAUECNgL4/gUgAUECNgLw/gUgAUEBOgDs/gUgAUEANgLo/gUgAUKAgICAgICAnMAANwPg/gUgAUKAgICAgICA+D83A9j+BSABQgA3A9D+BSABQoCAgICAgNDHwAA3A8j+BSABQQI2AsD+BUG4/wUhBwNAIAEgB2oiAkIANwMIIAJBAjYCBCACQQA6AAAgAkIANwMQIAJCADcDICACQoCAgICAgID4PzcDGCACQgA3AyggAkIANwMwIAJCADcDOCACQgA3A0ggAkKAgICAgICA+D83A0AgAkIANwNQIAJCADcDWCACQgA3A2AgAkIANwNwIAJCgICAgICAgPg/NwNoIAJCADcDeCACQgA3A4ABIAJCADcDiAEgAkIANwOYASACQoCAgICAgID4PzcDkAEgAkIANwOgASACQgA3A6gBIAJCADcDsAEgAkKAgICAgICA+D83A7gBIAJCADcDwAEgAkIANwPIASACQgA3A9ABIAJCADcD2AEgAkKAgICAgICA+D83A+ABIAJCADcD6AEgAkIANwPwASACQgA3A/gBIAJCADcDgAIgAkKAgICAgICA+D83A4gCIAJCADcDkAIgAkIANwOYAiACQgA3A6ACIAJCADcDqAIgAkIANwO4AiACQoCAgICAgID4PzcDsAIgAkIANwPAAiACQgA3A8gCIAJCADcD0AIgAkIANwPgAiACQoCAgICAgID4PzcD2AIgAkIANwPoAiACQgA3A/ACIAJCADcD+AIgAkIANwOIAyACQoCAgICAgID4PzcDgAMgAkIANwOQAyACQgA3A5gDIAJCADcDoAMgAkIANwOwAyACQoCAgICAgID4PzcDqAMgAkIANwO4AyACQgA3A8ADIAJCADcDyAMgAkKAgICAgICA+D83A9ADIAJCADcD8AMgAkIANwPoAyACQgA3A+ADIAJCADcD2AMgAkKAgICAgICA+D83A/gDIAJCADcDmAQgAkIANwOQBCACQgA3A4gEIAJCADcDgAQgAkKAgICAgICA+D83A6AEIAJCADcDwAQgAkIANwO4BCACQgA3A7AEIAJCADcDqAQgAkKAgICAgICA+D83A8gEIAJCADcD6AQgAkIANwPgBCACQgA3A9gEIAJCADcD0AQgAkKAgICAgICA+D83A/AEIAJB+ARqQQBBogL8CwAgAkEAOgCICCACQQE6AIQIIAJBADYCgAggAkKAgICAgICAnMAANwP4ByACQoCAgICAgID4PzcD8AcgAkIANwPoByACQoCAgICAgNDHwAA3A+AHIAJBAjYC2AcgAkECNgLQByACQQE6AMwHIAJBADYCyAcgAkKAgICAgICAnMAANwPAByACQoCAgICAgID4PzcDuAcgAkIANwOwByACQoCAgICAgNDHwAA3A6gHIAJBAjYCoAcgB0GQCGoiB0G4wgdHDQALIAFBADsB4MgHIAFCADcD2MgHIAFBuMIHakEAQfwF/AsAIAFBADYC0MgHIAFCADcDyMgHIAFCADcDwMgHIAFCADcDuMgHIAFCADcD6MgHIAFCADcD8MgHIAFCADcD+MgHIAFCADcDgMkHIAFCADcDiMkHIAFCADcDkMkHIAFBADYCmMkHIAFCADcDoMkHIAFBADYCqMkHIAFCADcDsMkHIAFCADcDuMkHIAFCADcDwMkHIAFCADcDyMkHIAFCADcD0MkHIAFCADcD2MkHIAFBADYC4MkHIAFBqMgHaiEMIAFBnMgHaiENIAFBkMgHaiEOIAFBhMgHaiEPIAFB+McHaiEQIAFB7McHaiERQejJByEHA0AgASAHaiICQgA3AzAgAkKAgICAgICAjEA3AyggAkKAgICAgICAnEA3AyAgAkKAgICAgICA+D83AxggAkIANwMQIAJCgICAgICA0MfAADcDCCACQv////8PNwMAIAJCADcDOCACQoCAgICAgICMQDcDcCACQoCAgICAgICcQDcDaCACQoCAgICAgID4PzcDYCACQgA3A1ggAkKAgICAgIDQx8AANwNQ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gID4PzcD+L8JIAFCADcD8L8JIAFCgICAgICAgPi/fzcD6L8JIAFCgICAgICAgITAADcD4L8JIAFBADYC3L8JIAFBADoA2L8JIAFCgICAgICA0MdANwPQvwkgAUIANwOgwAkgAUIANwOowAkgAUIANwOwwAkgAUIANwO4wAkgAUEANgLMwAkgAUKAgICAgICAhMAANwOIwQkgAUKAgICAgICA+L9/NwOAwQkgAUEAOgD4wAkgAUKAgICAgICA+D83A/DACSABQoCAgICAgID4PzcD6MAJIAFCADcD4MAJIAFCgICAgICAgPi/fzcD2MAJIAFCgICAgICAgITAADcD0MAJIAFBADoAyMAJIAFCgICAgICA0MdANwPAwAkgAUIANwOowQkgAUIANwOgwQkgAUIANwOYwQkgAUIANwOQwQkgAUEAOgDowQkgAUEAOgC4wQkgAUKAgICAgIDQx0A3A7DBCSABQoCAgICAgICEwAA3A8DBCSABQoCAgICAgID4v383A8jBCSABQgA3A9DBCSABQoCAgICAgID4PzcD2MEJIAFCgICAgICAgPg/NwPgwQkgAUKAgICAgICA+L9/NwPwwQkgAUKAgICAgICAhMAANwP4wQkgAUEANgK8wQkgAUIANwOAwgkgAUIANwOIwgkgAUIANwOQwgkgAUIANwOYwgkgAUKAgICAgICAhMAANwPowgkgAUKAgICAgICA+L9/NwPgwgkgAUEAOgDYwgkgAUKAgICAgICA+D83A9DCCSABQoCAgICAgID4PzcDyMIJIAFCADcDwMIJIAFCgICAgICAgPi/fzcDuMIJIAFCgICAgICAgITAADcDsMIJIAFBADYCrMIJIAFBADoAqMIJIAFCgICAgICA0MdANwOgwgkgAUIANwOIwwkgAUIANwOAwwkgAUIANwP4wgkgAUIANwPwwgkgAUKAgICAgICAhMAANwPYwwkgAUKAgICAgICA+L9/NwPQwwkgAUEAOgDIwwkgAUKAgICAgICA+D83A8DDCSABQoCAgICAgID4PzcDuMMJIAFCADcDsMMJIAFCgICAgICAgPi/fzcDqMMJIAFCgICAgICAgITAADcDoMMJIAFBADYCnMMJIAFBADoAmMMJIAFCgICAgICA0MdANwOQwwkgAUIANwP4wwkgAUIANwPwwwkgAUIANwPowwkgAUIANwPgwwkgAUKAgICAgICAhMAANwPIxAkgAUKAgICAgICA+L9/NwPAxAkgAUEAOgC4xAkgAUKAgICAgICA+D83A7DECSABQoCAgICAgID4PzcDqMQJIAFCADcDoMQJIAFCgICAgICAgPi/fzcDmMQJIAFCgICAgICAgITAADcDkMQJIAFBADYCjMQJIAFBADoAiMQJIAFCgICAgICA0MdANwOAxAkgAUIANwPoxAkgAUIANwPgxAkgAUIANwPYxAkgAUIANwPQxAkgAUKAgICAgICA+D83A9jFCSABQQA2AtDFCSABQgA3A8jFCSABQoCAgICAgICEwAA3A8DFCSABQoCAgICAgID4v383A7jFCSABQQA7AbDFCSABQQA6AKjFCSABQoCAgICAgID4PzcDoMUJIAFCgICAgICAgPg/NwOYxQkgAUIANwOQxQkgAUKAgICAgICA+L9/NwOIxQkgAUKAgICAgICAhMAANwOAxQkgAUEANgL8xAkgAUEAOgD4xAkgAUKAgICAgIDQx0A3A/DECSABQgA3A/jFCSABQgA3A/DFCSABQgA3A+jFCSABQgA3A+DFCSABQoCAgICAgID4v383A5DGCSABQoCAgICAgID4v383A4jGCSABQQc2AoTGCSABQQE6AIDGCSABQgA3A8DGCSABQgA3A7jGCSABQgA3A7DGCSABQgA3A6jGCSABQgA3A6DGCSABQgA3A5jGCSABQoCAgICAgID4PzcD2MYJIAFCADcD0MYJIAFCgICAgICAgPi/fzcDyMYJIAFCADcD+MYJIAFCADcD8MYJIAFCADcD6MYJIAFCADcD4MYJIAFCgICAgICAgPg/NwOwxwkgAUKAgICAgICA+D83A6jHCSABQgA3A6DHCSABQoCAgICAgID4v383A5jHCSABQoCAgICAgICEwAA3A5DHCSABQQA2AozHCSABQQA6AIjHCSABQoCAgICAgNDHQDcDgMcJIAFBuMcJakEAQZQg/AsAIAFCADcD2OcJIAFCgICAgICAgK9ANwPQ5wkgAUIANwPg5wkgAUIANwPo5wkgAUIANwL85wkgAUF/NgL45wkgAUL/////DzcD8OcJIAFCADcChOgJIAFCADcCjOgJIAFCADcAkegJIAFCADcCnOgJIAFCADcCpOgJIAFCADcCrOgJIAFCADcCtOgJIAFCADcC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QgA3A4ABIAJBADYCuAEgAkIANwOwASACQgA3A6gBIAJCADcDoAEgAkIANwPAASACQgA3A8gBIAJCADcD0AEgAkEANgLYASACQgA3A+ABIAJCADcD6AEgAkIANwPwASACQQA2AvgBIANBgAJqIgNBgBNHDQALIAVBADYCmBMgBUKAgICAcDcDkBMgBUKAgICAcDcDiBMgBUKAgICAcDcDgBMgBkGgE2oiBkGAtAJHDQALIARBADYCkLQCQYi0AiEDA0AgAyAHaiICQQA2AlwgAkKAgICAcDcCVCACQoCAgIBwNwJMIAJBADoASCACQgA3A0AgAkIANwI0IAJCADcCLCACQoCAgIBwNwIkIAJCgICAgHA3AhwgAkEAOgAYIAJCADcDECACQQA2AgggAkIANwMAIANB4ABqIgNBiMwCRw0ACyAEQQA2ApjMAkGQzAIhAwNAIAMgB2oiAkEAOgCYASACQoCAgICAgID4PzcDkAEgAkEANgKIASACQoCAgICAgID4PzcDgAEgAkIANwN4IAJBADoAcCACQoCAgICAgID4PzcDaCACQQA2AmAgAkKAgICAgICA+D83A1ggAkIANwNQIAJBADoASCACQoCAgICAgID4PzcDQCACQQA2AjggAkKAgICAgICA+D83AzAgAkIANwMoIAJBADoAICACQoCAgICAgID4PzcDGCACQQA2AhAgAkKAgICAgICA+D83AwggAkIANwMAIANBoAFqIgNBkOwDRw0ACyAEQQA2AqDsAyAEQajsA2ohB0EAIQYDQCAGIAdqIgVBATsBCCAFQv////8PNwMAIAVBEGpBAEHkAvwLACAFQoCAgICAgID4PzcD+AJBgAMhAwNAIAMgBWoiAkEANgIYIAJCADcDECACQgA3AwggAkIANwMAIAJCADcDICACQgA3AyggAkIANwMwIAJBADYCOCACQgA3A0AgAkIANwNIIAJCADcDUCACQQA2AlggAkIANwNgIAJCADcDaCACQgA3A3AgAkEANgJ4IAJBADYCmAEgAkIANwOQASACQgA3A4gBIAJCADcDgAEgAkEANgK4ASACQgA3A7ABIAJCADcDqAEgAkIANwOgASACQgA3A8ABIAJCADcDyAEgAkIANwPQASACQQA2AtgBIAJCADcD4AEgAkIANwPoASACQgA3A/ABIAJBADYC+AEgA0GAAmoiA0GAE0cNAAsgBUEANgKYEyAFQoCAgIBwNwOQEyAFQoCAgIBwNwOIEyAFQoCAgIBwNwOAEyAGQaATaiIGQYC0AkcNAAsgBEEANgKooAZBiLQCIQMDQCADIAdqIgJBADYCXCACQoCAgIBwNwJUIAJCgICAgHA3AkwgAkEAOgBIIAJCADcDQCACQgA3AjQgAkIANwIsIAJCgICAgHA3AiQgAkKAgICAcDcCHCACQQA6ABggAkIANwMQIAJBADYCCCACQgA3AwAgA0HgAGoiA0GIzAJHDQALIARBADYCsLgGQZDMAiEDA0AgAyAHaiICQQA6AJgBIAJCgICAgICAgPg/NwOQASACQQA2AogBIAJCgICAgICAgPg/NwOAASACQgA3A3ggAkEAOgBwIAJCgICAgICAgPg/NwNoIAJBADYCYCACQoCAgICAgID4PzcDWCACQgA3A1AgAkEAOgBIIAJCgICAgICAgPg/NwNAIAJBADYCOCACQoCAgICAgID4PzcDMCACQgA3AyggAkEAOgAgIAJCgICAgICAgPg/NwMYIAJBADYCECACQoCAgICAgID4PzcDCCACQgA3AwAgA0GgAWoiA0GQ7ANHDQALIARBADYCuNgHQcDYByEGA0AgBCAGaiIDQQE7AQggA0L/////DzcDACADQRBqQQBB5AL8CwAgA0KAgICAgICA+D83A/gCQYADIQUDQCADIAVqIgJBADYCGCACQgA3AxAgAkIANwMIIAJCADcDACACQgA3AyAgAkIANwMoIAJCADcDMCACQQA2AjggAkIANwNAIAJCADcDSCACQgA3A1AgAkEANgJYIAJCADcDYCACQgA3A2ggAkIANwNwIAJBADYCeCACQQA2ApgBIAJCADcDkAEgAkIANwOIASACQgA3A4ABIAJBADYCuAEgAkIANwOwASACQgA3A6gBIAJCADcDoAEgAkIANwPAASACQgA3A8gBIAJCADcD0AEgAkEANgLYASACQgA3A+ABIAJCADcD6AEgAkIANwPwASACQQA2AvgBIAVBgAJqIgVBgBNHDQALIANBADYCmBMgA0KAgICAcDcDkBMgA0KAgICAcDcDiBMgA0KAgICAcDcDgBMgA0GgE2pBAEGQBPwLACADQgA3A9gXIANBADYC0BcgA0KAgICAgICA/P8ANwPIFyADQoCAgICAgID8/wA3A8AXIANCADcDuBcgA0KAgICAgICA/P8ANwOwFyADQgA3A+AXIANCADcD6BcgA0IANwPwFyADQoCAgICAgICnwAA3A/gXIANBgBhqQQBBtA78CwAgA0EAOwHoJiADQgA3A+AmIANCADcD2CYgA0IANwPQJiADQgA3A8gmIANCADcDwCYgA0IANwO4JiADQQE6AOomIANB6yZqQQBByQD8CwAgA0G4J2pBAEHCAfwLACADQgA3A5ApIANCADcDiCkgA0IANwOAKSADQn83A5gpIANCfzcDoCkgA0J/NwOoKSADQgA3A8gpIANBADYCwCkgA0KAgICAgICA+D83A7gpIANC/////x83A7ApIANCADcD0CkgA0IANwPgKSADQoCAgICAgID4/wA3A9gpIANCADcD6CkgA0KAgICAgICA/P8ANwPwKSADQfgpakEAQYAB/AsAIANCADcDmCsgA0KAgICAgICA+D83A5ArIANCADcDiCsgA0EBOgCAKyADQoCAgICAgID8/wA3A/gqIANCADcDoCsgA0IANwOoKyADQgA3A7ArIANCADcD0CsgA0KAgICAgICA+L9/NwPIKyADQoCAgICAgID4v383A8ArIANBBzYCvCsgA0EBOgC4KyADQgA3A9grIANCADcD4CsgA0IANwPoKyADQgA3A/ArIANCADcD+CsgA0KAgICAgICA+L9/NwOALCADQgA3A4gsIANCgICAgICAgPg/NwOQLCADQgA3A7AsIANCADcDqCwgA0IANwOgLCADQgA3A5gsIANBADYCxCwgA0EANgL4LCADQgA3A/AsIANCgICAgICAgPg/NwPoLCADQoCAgICAgID4PzcD4CwgA0IANwPYLCADQoCAgICAgID4v383A9AsIANCgICAgICAgITAADcDyCwgA0EAOgDALCADQoCAgICAgNDHQDcDuCxBwKgNIQcgBkGALWoiBkHAqA1HDQALA0AgBCAHaiIDQQE7AQggA0L/////DzcDACADQRBqQQBB5AL8CwAgA0KAgICAgICA+D83A/gCQYADIQUDQCADIAVqIgJBADYCGCACQgA3AxAgAkIANwMIIAJCADcDACACQgA3AyAgAkIANwMoIAJCADcDMCACQQA2AjggAkIANwNAIAJCADcDSCACQgA3A1AgAkEANgJYIAJCADcDYCACQgA3A2ggAkIANwNwIAJBADYCeCACQQA2ApgBIAJCADcDkAEgAkIANwOIASACQgA3A4ABIAJBADYCuAEgAkIANwOwASACQgA3A6gBIAJCADcDoAEgAkIANwPAASACQgA3A8gBIAJCADcD0AEgAkEANgLYASACQgA3A+ABIAJCADcD6AEgAkIANwPwASACQQA2AvgBIAVBgAJqIgVBgBNHDQALIANBADYCmBMgA0KAgICAcDcDkBMgA0KAgICAcDcDiBMgA0KAgICAcDcDgBMgA0GgE2pBAEGQBPwLACADQgA3A9gXIANBADYC0BcgA0KAgICAgICA/P8ANwPIFyADQoCAgICAgID8/wA3A8AXIANCADcDuBcgA0KAgICAgICA/P8ANwOwFyADQgA3A+AXIANCADcD6BcgA0IANwPwFyADQoCAgICAgICnwAA3A/gXIANBgBhqQQBBtA78CwAgA0EAOwHoJiADQgA3A+AmIANCADcD2CYgA0IANwPQJiADQgA3A8gmIANCADcDwCYgA0IANwO4JiADQQE6AOomIANB6yZqQQBByQD8CwAgA0G4J2pBAEHCAfwLACADQgA3A5ApIANCADcDiCkgA0IANwOAKSADQn83A5gpIANCfzcDoCkgA0J/NwOoKSADQgA3A8gpIANBADYCwCkgA0KAgICAgICA+D83A7gpIANC/////x83A7ApIANCADcD0CkgA0IANwPgKSADQoCAgICAgID4/wA3A9gpIANCADcD6CkgA0KAgICAgICA/P8ANwPwKSADQfgpakEAQYAB/AsAIANCADcDmCsgA0KAgICAgICA+D83A5ArIANCADcDiCsgA0EBOgCAKyADQoCAgICAgID8/wA3A/gqIANCADcDoCsgA0IANwOoKyADQgA3A7ArIANCADcD0CsgA0KAgICAgICA+L9/NwPIKyADQoCAgICAgID4v383A8ArIANBBzYCvCsgA0EBOgC4KyADQgA3A9grIANCADcD4CsgA0IANwPoKyADQgA3A/ArIANCADcD+CsgA0KAgICAgICA+L9/NwOALCADQgA3A4gsIANCgICAgICAgPg/NwOQLCADQgA3A7AsIANCADcDqCwgA0IANwOgLCADQgA3A5gsIANBADYCxCwgA0EANgL4LCADQgA3A/AsIANCgICAgICAgPg/NwPoLCADQoCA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AYZCgICAgICAgHBaBEAgAUIANwMgCyABKQMoQgGGQoCAgICAgIBwWgRAIAFCgICAgICAwKzAADcDKAsgASsDMCIEvUIBhkKAgICAgICAcFoEQCABQoCAgICAgICAwAA3AzBEAAAAAAAAAEAhBAsgASkDOEIBhkKAgICAgICAcFoEQCABQgA3AzgLIAEpA0BCAYZCgICAgICAgHBaBEAgAUIANwNACyAERAAAAAAAAAAAZQRAIAFCgICAgICAgIDAADcDMAsgASgCSEEYa0FmSw0AIAFBfzYCSAsgDUHQAGokAAu4BQEDfyMAQTBrIgokACAKIAg2AiggCiAHOQMgIAogBjkDGCAKIAU5AxAgCiAEOQMIIAogAzYCACAKIAlBAEc6ACwgAUEXTQRAIAorAxgiBEQAAAAAAADwPyAEvUIBhkKAgICAgICAcFQbIgREexSuR+F6hD8gBER7FK5H4XqEP2QbIgREAAAAAAAAQkAgBEQAAAAAAABCQGMbIQYgCisDECIERAAAAAAAAAAAIAS9QgGGQoCAgICAgIBwVBsiBEQAAAAAAABCwCAERAAAAAAAAELAZBsiBEQAAAAAAABCQCAERAAAAAAAAEJAYxshByAKKwMIIgREAAAAAABAj0AgBL1CAYZCgICAgICAgHBUGyIERAAAAAAAACRAIAREAAAAAAAAJEBkGyIERAAAAAAAiNNAIAREAAAAAACI00BjGyEEIAooAigiCEEAIAhBBUkbIQtBAiAKKAIAIgggCEEKTxshCCAKKwMgIgVEAAAAAAAAOEAgBb1CAYZCgICAgICAgHBUGyEFIAAiAyABQZAfbGoiCUEQaiEBIAotACwhDCAKKAIEIQACQAJAIAJBAEciAiAJLQAQIglHDQAgASgCCCAIRw0AIAErAxAgBGINACABKwMYIAdiDQAgASsDICAGYg0AIAErAyggBWINACABKAIwIAtHDQAgAS0ANCAMRg0BCyADQQE6AOnuBSADQQE6ANnuBQsCQCACDQAgCUUNACABQgA3A5ASIAFCADcDiBIgAUIANwOAEiABQgA3A/gRIAFCADcD8BEgAUIANwOgEiABQgA3A6gSIAFCgICAgICA0MdANwOwEiABQgA3A5gSCyABIAw6ADQgASALNgIwIAEgBTkDKCABIAY5AyAgASAHOQMYIAEgBDkDECABIAA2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IABCADcDgM4CIAAgAjoAhO0CIABCADcDiO0CIABCADcDkO0CIABCADcDmIwDIAAgAjoAlIwDIABCADcDoIwDIABCADcDqKsDIAAgAjoApKsDIABCADcDsKsDIABCADcDuMoDIAAgAjoAtMoDIABCADcDwMoDIABCADcDyOkDIAAgAjoAxOkDIABCADcD0OkDIABCADcD2IgEIAAgAjoA1IgEIABCADcD4IgEIAAgAjoA5KcEIABCADcD6KcEIABCADcD8KcEIAAgAjoA9MYEIABCADcDgMcEIABCADcD+MYEIAAgAjoAhOYEIABCADcDkOYEIABCADcDiOYEIAAgAjoAlIUFIABCADcDoIUFIABCADcDmIUFIAAgAjoApKQFIABCADcDsKQFIABCADcDqKQFIAAgAjoAtMMFIABCADcDwMMFIABCADcDuMMFIAAgAjoAxOIFIABCADcD0OIFIABCADcDyOIFCyADQRBqJAAgAUUEQEHotgkhBANAAkAgACAEaiIBKAIEIAEoAgAiA2siAkEATA0AIAJFDQAgA0EAIAL8CwALAkAgASgCECABKAIMIgNrIgJBAEwNACACRQ0AIANBACAC/AsACwJAIAEoAjAgASgCLCIDayICQQBMDQAgAkUNACADQQAgAvwLAAsCQCABKAI8IAEoAjgiA2siAkEATA0AIAJFDQAgA0EAIAL8CwALIAFBADYCRCABQQA2AiQgBEHIAGoiBEHguglHDQALCwv+CAIOfwF8IABCADcCBCAAIAE2AgAgAEIANwIMIABCADcCFCAAQgA3AhwgAEEANgIkAkAgAQRAIAFBgICAgARPDQEgACABQQJ0IgIQ6wEiAzYCHCAAIAIgA2oiBDYCJCACBEAgA0EAIAL8CwALIAAgBDYCIAtBASABQQF2IgIgAkEBTRtBA3QiBRDrASELIAVFIgNFBEAgC0EAIAX8CwALAkAgBUEASA0AQQAhAiAFEOsBIQwgA0UEQCAMQQAgBfwLAAsCQCABQQFNDQAgAEEEaiEOA0AgCyACQQN0IgNqIAK4RBgtRFT7IRnAoiIQIAG3oxDSATkDACADIAxqIBAgACgCALejENgBOQMAIAJBAWoiAiAAKAIAIgFBAm1IDQALQQQhCSABQQRIDQADQCABIAltIQdBACECIAlBAXUiDUEASgRAAkADQAJAIAsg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A1AgBEEANgJYIARCADcDYCAEQgA3A2ggBEIANwNwIARBADYCeCAEQQA2ApgBIARCADcDkAEgBEIANwOIASAEQgA3A4ABIARBADYCuAEgBEIANwOwASAEQgA3A6gBIARCADcDoAEgBEIANwPAASAEQgA3A8gBIARCADcD0AEgBEEANgLYASAEQgA3A+ABIARCADcD6AEgBEIANwPwASAEQQA2AvgBIA5BgAJqIg5BgBNHDQALIABBADYCmBMgAEKAgICAcDcDkBMgAEKAgICAcDcDiBMgAEKAgICAcDcDgBMgF0EAQZAE/AsAIABBADYC0BcgAEKAgICAgICA/P8ANwPIFyAAQoCAgICAgID8/wA3A8AXIABCADcDuBcgAEKAgICAgICA/P8ANwOwFyAKQgA3AxggCkIANwMQIApCADcDCCAKQgA3AwAgAEKAgICAgICAp8AANwP4FyAWQQBBtA78CwAgBUEAOwEwIAVCADcDKCAFQgA3AyAgBUIANwMYIAVCADcDECAFQgA3AwggBUIANwMAIABBAToA6iYgGEEAQckA/AsAIBVBAEHCAfwLACANQgA3AxAgDUIANwMIIA1CADcDACAJQX82AhggCUJ/NwMQIAlCfzcDCCAJQn83AwAgAEEANgLAKSAAQoCAgICAgID4PzcDuCkgAEEBNgK0KSAQQgA3AwggEEIANwMAIABCgICAgICAgPj/ADcD2CkgD0IANwMIIA9CADcDACAAQoCAgICAgID8/wA3A/ApIBRBAEGAAfwLACAAQQE6AIArIABCgICAgICAgPz/ADcD+CogAkIANwMwIAJCADcDKCACQgA3AyAgAkIANwMYIAJCADcDECACQgA3AwggAkIANwMAIABCgICAgICAgPg/NwOQKyAIQgA3AxggCEIANwMQIAhCADcDCCAIQgA3AwAgAEKAgICAgICA+L9/NwPIKyAAQoCAgICAgID4v383A8ArIABBBzYCvCsgAEEBOgC4KyAHQgA3AyggB0IANwMgIAdCADcDGCAHQgA3AxAgB0IANwMIIAdCADcDACAAQoCAgICAgID4PzcDkCwgAEIANwOILCAAQoCAgICAgID4v383A4AsIAZCADcDKCAGQgA3AyAgBkIANwMYIAZCADcDECAGQgA3AwggBkIANwMAIABBADYC+CwgAEIANwPwLCAAQoCAgICAgID4PzcD6CwgAEKAgICAgICA+D83A+AsIABCADcD2CwgAEKAgICAgICA+L9/NwPQLCAAQoCAgICAgICEwAA3A8gsIABBADYCxCwgAEKAgICAgIDQx0A3A7gsIBEgAEH8LPwKAAAgESAAQYAtakGcE/wKAAAgDEEBaiIMIAEoAsD4EkgNAAsLIAFCfzcDuOsZIAFCADcDoN0ZIAFBADoAmIQbIAFBADYCwOsZIAFBADYCtOsZIAFBADYC8IEbIAFBADoAgIIbIAFCADcD+IEbIAFCADcD6IEbIAFBuOwZakEAQdA8/AsAIABBoMAAaiQAIANCADcDqPsHRAAAAAAAAPA/IRkgAysDwOsFIAMrA9DrBUQAAAAAAAAAACADLQDo7gUboCIaRAAAAAAAAAAAYgRARAAAAAAAACRAIBpEAAAAAAAANECjENwBIRkLIAMgGTkD4OsFIAMgGTkD2OsFIAMgAygCsOwFIAMoAqzsBSIBa0EDdSIAQQBKBHwCQCAAQQdxIgVFBEAgACEEDAELQQAhAiAAIQQDQCABIBk5AwAgBEEBayEEIAFBCGohASACQQFqIgIgBUcNAAsLIABBCE8EQANAIAEgGTkDOCABIBk5AzAgASAZOQMoIAEgGTkDICABIBk5AxggASAZOQMQIAEgGTkDCCABIBk5AwAgAUFAayEBIARBCEohAiAEQQhrIQQgAg0ACwsgAysD2OsFBSAZCzkDwOwFIANCgICAgICAgIBANwO47AUgAyAArTcDyOwFQQAhBSADKALQ9ggiASADQaD9B2ogARsiAkGwFWpBAEGA4AD8CwACQCACKAK4dSACKAK0dSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALEdSACKALAdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALQdSACKALMdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALcdSACKALYdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALodSACKALkdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAL0dSACKALwdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKAdiACKAL8dSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKMdiACKAKIdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKYdiACKAKUdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKkdiACKAKgdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKwdiACKAKsdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAK8diACKAK4diIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALIdiACKALEdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALUdiACKALQdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALgdiACKALcdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALsdiACKALodiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAL8diACKAL4diIBa0EDdSIEQQBMDQACQCAEQQdxIgZFBEAgBCEADAELIAQhAANAIAFCgICAgICAgPg/NwMAIABBAWshACABQQhqIQEgBUEBaiIFIAZHDQALCyAEQQdNDQADQCABQoCAgICAgID4PzcDOCABQoCAgICAgID4PzcDMCABQoCAgICAgID4PzcDKCABQoCAgICAgID4PzcDICABQoCAgICAgID4PzcDGCABQoCAgICAgID4PzcDECABQoCAgICAgID4PzcDCCABQoCAgICAgID4PzcDACABQUBrIQEgAEEISiEFIABBCGshACAFDQALC0EAIQEgAkEANgKQdyACQQA2AvR2IAJBADYCsHUgAkKAgICAgICA+D83A9B3IAJCADcDyHcgAkKAgICAgICA+D83A8B3IAJCADcDuHcgAkIANwKsdyACIAIoAgC3OQOIdwJAAkACQCACKALgd0EBaw4DAAIBAgtBAiEBCyACIAE2AuB3C0EAIQEgA0H4iAlqQQBB7BT8CwAgA0IANwPwnQkgA0IANwPonQkgA0KAgICAgICA+D83A/idCSADQYCeCWpBAEHsFPwLACADQgA3A/iyCSADQgA3A/CyCSADQoCAgICAgID4PzcDgLMJIAMoApCzCUEASgRAIANBADYCkLMJIAMgAygCjLMJNgKIswkLAkACQAJAIAMoApy2CUEBaw4DAAIBAgtBAiEBCyADIAE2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IAFCADcD+AggAUIANwOACSABQgA3A5AJIAFCgICAgICAgPg/NwOICSABQgA3A5gJIAFCADcDoAkgAUIANwOoCSABQgA3A7gJIAFCgICAgICAgPg/NwOwCSABQgA3A8AJIAFCADcDyAkgAUIANwPQCSABQgA3A+AJIAFCgICAgICAgPg/NwPYCSABQgA3A+gJIAFCADcD8AkgAUIANwP4CSABQoCAgICAgID4PzcDgAogAUIANwOICiABQgA3A5AKIAFCADcDmAogAUIANwOgCiABQoCAgICAgID4PzcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDwAogAUIANwPICiABQoCAgICAgID4PzcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD6AogAUIANwPwCiABQgA3A4ALIAFCgICAgICAgPg/NwP4CiABQgA3A4gLIAFCADcDkAsgAUIANwOYCyABQgA3A6gLIAFCgICAgICAgPg/NwOgCyABQgA3A7ALIAFCADcDuAsgAUIANwPACyABQgA3A9ALIAFCgICAgICAgPg/NwPICyABQgA3A9gLIAFCADcD4AsgAUIANwPoCyABQgA3A/gLIAFCgICAgICAgPg/NwPwCyABQgA3A4AMIAFCADcDiAwgAUIANwOQDCABQoCAgICAgID4PzcDmAwgAUIANwO4DCABQgA3A7AMIAFCADcDqAwgAUIANwOgDCABQoCAgICAgID4PzcDwAwgAUIANwPgDCABQgA3A9gMIAFCADcD0AwgAUIANwPIDCABQoCAgICAgID4PzcD6AwgAUIANwOIDSABQgA3A4ANIAFCADcD+AwgAUIANwPwDCABQoCAgICAgID4PzcDkA0gAUIANwOwDSABQgA3A6gNIAFCADcDoA0gAUIANwOYDSABQoCAgICAgID4PzcDuA0gAUHADWpBAEGiAvwLACABQQA2AtgQIAFBADoA0BAgAUEBOgDMECABQQA2AsgQIAFCgICAgICAgJzAADcDwBAgAUKAgICAgICA+D83A7gQIAFCADcDsBAgAUKAgICAgIDQx8AANwOoECABQQI2AqAQIAFBAjYCmBAgAUEBOgCUECABQQA2ApAQIAFCgICAgICAgJzAADcDiBAgAUKAgICAgICA+D83A4AQIAFCADcD+A8gAUKAgICAgIDQx8AANwPwDyABQQI2AugPCyABEIgBIAFBADoA8BIgACADQZAfaiIDaiEBIANBkOsFRw0ACyAAEIkBAkAgAC0AqOwFDQAgACgCkLsJIQEgAEEANgKQuwkgAUUNACABEIUBEOwBC0EAIQUgAEEANgKouwkgAEECNgKguwkgACgC+LoJIQIgAC0AgLsJIQRBACEBAkAgACgC7LoJIgNFDQAgACsDACEIQcACIQECQAJAIANBAmsOAgABAgtBBCACQQAgAkEAShsiASABQQROG0ECdCgC0KsBQQBBAUECIAhEAAAAAABq+EBlGyAIRAAAAAAAauhAZRt0IQEMAQtBgBJBgCRBgMgAIAhEAAAAAABq+EBlGyAIRAAAAAAAauhAZRshAQsCQCAEQQFxRQ0AIANBAkYgAkEBRnENAEGAEkGAJEGAyAAgACsDACIIRAAAAAAAavhAZRsgCEQAAAAAAGroQGUbIQULQQAhA0EAIQQgAC0AiOsJQQFGBEBBgAhBgBBBgCAgACsDACIIRAAAAAAAavhAZRsgCEQAAAAAAGroQGUbIQQLIAAtAMC7CUEBRgRAIAAoAry7CSEDCyAAIAAtAIDrCUEBRgR/QYAIQYAQQYAgIAArAwAiCEQAAAAAAGr4QGUbIAhEAAAAAABq6EBlGwVBAAsgASAFaiAEaiADamo2Aqy7CQt9AQF/IwBB0ABrIgkkACAJQX82AkwgCUIANwMoIAlCgICAgICAwKTAADcDECAJIAg2AkggCSAHOQNAIAkgBjkDOCAJIAU5AzAgCSAEOQMgIAlBADoACSAJIANBAEc6ABggCSACQQBHOgAIIAAgASAJQQhqECkgCUHQAGokAAudBgMGfAt/AX4gAUEXTQRAIAItAAAhCSMAQRBrIgogAi8BBjsBDCAKIAIoAQI2AgggAisDOCIDRAAAAAAAAF5AIAO9QgGGQoCAgICAgIBwVBsiA0QAAAAAAAAUQCADRAAAAAAAABRAZBsiA0QAAAAAAECfQGMhCyACKwMwIgREAAAAAAAAJEAgBL1CAYZCgICAgICAgHBUGyIERJqZmZmZmbk/IAREmpmZmZmZuT9kGyIERAAAAAAAAGlAYyEMIAIrAygiBUQAAAAAAAAYwCAFvUIBhkKAgICAgICAcFQbIgVEAAAAAAAAPsAgBUQAAAAAAAA+wGQbIgVEAAAAAAAAPkBjIQ0gAisDGCIGRAAAAAAAADjAIAa9QgGGQoCAgICAgIBwVBsiBkQAAAAAAABewCAGRAAAAAAAAF7AZBsiBkQAAAAAAAAAAGMhDyACKAJEIhBBAWpBGkkhESACKAJAIhJBAWtBGEkhEyADRAAAAAAAQJ9AIAsbIQMgBEQAAAAAAABpQCAMGyEEIAVEAAAAAAAAPkAgDRshBSAGRAAAAAAAAAAAIA8bIQYgEEF/IBEbIQsgEkEAIBMbIQwgAisDICEIIAIpAxAhFCACKwMIIgdEAAAAAAAASUAgB71CAYZCgICAgICAgHBUGyIHRAAAAAAAAAAAIAdEAAAAAAAAAABkGyIHRAAAAAAAAFlAIAdEAAAAAAAAWUBjGyEHIAlBAXEEQCACLQABIQ4LIA5BAXEhDSAAIAFBkB9saiIBQRBqIQICQCABLQDwEEEBRw0AIAItAOEQDQAgCUEBcyAOckEBcUUNACACQgA3A5ASIAJCADcDiBIgAkIANwOAEiACQgA3A/gRIAJCADcD8BEgAkIANwOgEiACQgA3A6gSIAJCgICAgICA0MdANwOwEgsgAiANOgDhECACIAk6AOAQIAIgCigCCDYB4hAgAiAKLwEMOwHmECACIAs2AqQRIAIgDDYCoBEgAiADOQOYESACIAQ5A5ARIAIgBTkDiBEgAiAIOQOAESACIAY5A/gQIAIgFDcD8BAgAiAHOQPoEAsLdwEBfyMAQdAAayIMJAAgDCAINgJIIAwgBzkDQCAMIAY5AzggDCAFOQMwIAwgBDkDICAMQgA3AyggDCALNgJMIAwgCjkDECAMIANBAEc6ABggDCACQQBHOgAIIAwgCUEARzoACSAAIAEgDEEIahApIAxB0ABqJAALGwAgAEEBQQJBACABQQJGGyABQQFGGzYC6LoJCw4AIAAgAUEARzoA8LoJCx0AIABBBCABQQAgAUEAShsiASABQQROGzYC9LoJC+MDAgF8An8gAkEARyEKIANBAEchCyAEQQBHIQQgBUEARyEDIAZBAEchBiAHQQBHIQJBACEFIAAoAvS6CSAIQQFrIgggCEEASBshB0EAIQgCQEEBQQJBACABQQJGGyABQQFGGyIBRQ0AIAArAwAhCUHAAiEIAkACQCABQQJrDgIAAQILQQQgB0EAIAdBAEobIgggCEEEThtBAnQoAtCrAUEAQQFBAiAJRAAAAAAAavhAZRsgCUQAAAAAAGroQGUbdCEIDAELQYASQYAkQYDIACAJRAAAAAAAavhAZRsgCUQAAAAAAGroQGUbIQgLAkAgCkUNACABQQJGIAdBAUZxDQBBgBJBgCRBgMgAIAArAwAiCUQAAAAAAGr4QGUbIAlEAAAAAABq6EBlGyEFC0EAIQpBACEHIAsEQCAAKALQ9ggiByAAQaD9B2ogBxsoAgghBwsCQCABQQJHDQAgBkUNAEGACEGAEEGAICAAKwMAIglEAAAAAABq+EBlGyAJRAAAAAAAauhAZRshCgsgACgCvLsJIQYgAgR/QYAIQYAQQYAgIAArAwAiCUQAAAAAAGr4QGUbIAlEAAAAAABq6EBlGwVBAAsgCEEgQQAgBBtqIAVqIAZBACADG0EAIAEbaiAHaiAKamoLIwAgACABQQAgAUEBa0EHSRsiAUEAIAFBAWtBB0kbNgKYswkL1wMCAn4BfCABQRdNBEAgACABQZAfbGoiAUF/IAogCkEYTxs2AtgYIAFBfyAIIAhBCE8bNgLIGCABIAJBAEetNwOgGCABIAdBACAHQQFrQRhJGzYCxBggASAGQQFGQYACQQAgBkECRhtyNgLAGCABIAlEAAAAAAAAOMAgCUQAAAAAAAA4wGQbIg1EAAAAAAAAOEAgDUQAAAAAAAA4QGMbRAAAAAAAAAAAIAm9QgGGQoCAgICAgIBwVBs5A9AYIAEgBUQAAAAAAAAAACAFRAAAAAAAAAAAZBsiCUQAAAAAAAA4QCAJRAAAAAAAADhAYxtEAAAAAAAACEAgBb1CAYZCgICAgICAgHBUGzkDuBggASADRAAAAAAAAELAIANEAAAAAAAAQsBkGyIJRAAAAAAAAEJAIAlEAAAAAAAAQkBjG0QAAAAAAAAAACADvUIBhkKAgICAgICAcFQbOQOoGCABIAREAAAAAAAAWUAgBEQAAAAAAABZQGMbIgkgCUQAAAAAAADwvyAJIAS9IgtCAFMbRAAAAAAAAPC/IAtC////////////AIMiDEKAgICAgICACH1CgICAgICAgPD/AFQbIAtCAX1C/////////wdUGyAMUBs5A7AYCwvjAQICfgF8IAFBB00EQCAAIAFB8ABsaiIBIANEAAAAAAAAAAAgA0QAAAAAAAAAAGQbIgZEAAAAAAAAOEAgBkQAAAAAAAA4QGMbRAAAAAAAAAhAIAO9QgGGQoCAgICAgIBwVBs5A7i+CSABIAJEAAAAAAAAWUAgAkQAAAAAAABZQGMbIgMgA0QAAAAAAADwvyADIAK9IgRCAFMbRAAAAAAAAPC/IARC////////////AIMiBUKAgICAgICACH1CgICAgICAgPD/AFQbIARCAX1C/////////wdUGyAFUBs5A7C+CQsL8gECAn4BfCAAIAFBAEc6ALDFCSAAIARBACAEQQFrQRhJGzYC0MUJIAAgA0QAAAAAAAAAACADRAAAAAAAAAAAZBsiB0QAAAAAAAA4QCAHRAAAAAAAADhAYxtEAAAAAAAACEAgA71CAYZCgICAgICAgHBUGzkDwMUJIAAgAkQAAAAAAABZQCACRAAAAAAAAFlAYxsiAyADRAAAAAAAAPC/IAMgAr0iBUIAUxtEAAAAAAAA8L8gBUL///////////8AgyIGQoCAgICAgIAIfUKAgICAgICA8P8AVBsgBUIBfUL/////////B1QbIAZQGzkDuMUJCxYAIAAgAUEAIAFBAWtBAkkbNgKU6AkLgwEBAX8CQCABQQBHIgEgAC0A1OgJRg0AIAAgAToA1OgJIAAQICABRQ0AIAAoAsjrCQ0AQeQAEOsBEDUhAiAAKALI6wkhASAAIAI2AsjrCSABBEAgARA2EOwBC0HkABDrARA1IQIgACgCzOsJIQEgACACNgLM6wkgAUUNACABEDYQ7AELC90DAgR/AnwjAEEQayIEJAAgAEGAgAEQ6wEiATYCACAAIAFBgIABaiICNgIIIAFBAEGAgAH8CwAgACACNgIEIABBgIABEOsBIgE2AgwgACABQYCAAWoiAjYCFCABQQBBgIAB/AsAIAAgAjYCECAAQYCAARDrASIBNgIYIAAgAUGAgAFqIgI2AiAgAUEAQYCAAfwLACAAIAI2AhwgAEGAgAEQ6wEiATYCJCAAIAFBgIABaiICNgIsIAFBAEGAgAH8CwAgACACNgIoIABBgMAAEOsBIgE2AjAgACABQYBAayICNgI4IAFBAEGAwAD8CwAgACACNgI0IABBgMAAEOsBIgE2AjwgACABQYBAayICNgJEIAFBAEGAwAD8CwAgAEIANwJIIAAgAjYCQCAAQgA3AlAgAEIANwJYIABBADYCYANAIAO4RAAAAAAAAEA/oiIFRBgtRFT7IRlAohDSASEGIAVEGC1EVPshKUCiENIBIQUgACgCDCADQQN0aiAGRAAAAAAAAOC/okThehSuR+HaP6AgBUR7FK5H4Xq0P6KgOQMAIANBAWoiA0GAEEcNAAsgAEGACDYCSCAEQgA3AwggAEHQAGpBgMgAIARBCGoQHiAAQQA2AkwgBEEQaiQAIAALygEBAX8gACgCUCIBBEAgACABNgJUIAAoAlgaIAEQ7AELIAAoAjwiAQRAIAAgATYCQCAAKAJEGiABEOwBCyAAKAIwIgEEQCAAIAE2AjQgACgCOBogARDsAQsgACgCJCIBBEAgACABNgIoIAAoAiwaIAEQ7AELIAAoAhgiAQRAIAAgATYCHCAAKAIgGiABEOwBCyAAKAIMIgEEQCAAIAE2AhAgACgCFBogARDsAQsgACgCACIBBEAgACABNgIEIAAoAggaIAEQ7AELIAALCQAgACgCvLsJCywBAXxBgAhBgBBBgCAgACsDACIBRAAAAAAAavhAZRsgAUQAAAAAAGroQGUbC5wBAQN/IABB6LwJaiEDIABBzJ0KaiEBQQAhAANAIAEgAEECdGogAyAAQQN0aisDALY4AgAgAEEYRkUEQCABIABBAXIiAkECdGogAyACQQN0aisDALY4AgAgASAAQQJyIgJBAnRqIAMgAkEDdGorAwC2OAIAIAEgAEEDciICQQJ0aiADIAJBA3RqKwMAtjgCACAAQQRqIQAMAQsLIAELhAMCAn4GfwJ/IABBkKIKaiEJIABBkLIKaiEKQYAEIAIgAkGABE4bIQZBACECAkAgAUEYSw0AIAZBAEwNACABQRhGBEAgACkDuOcJIgQgACkDwOcJIgN9QoEEWgRAIAAgBEKABH0iAzcDwOcJCyADIARaDQEgAEG4xwlqIQUgAEG41wlqIQcDQAJAIAkgAkECdCIBaiAFIAOnQf8DcUECdCIIaioCADgCACABIApqIAcgCGoqAgA4AgAgAkEBaiECIANCAXwiAyAEWg0AIAIgBkgNAQsLIAAgAzcDwOcJIAIMAgsgACABQZAfbGooAuwaIgVFDQAgBSkDgCAiBCAFKQOIICIDfUKBBFoEQCAFIARCgAR9IgM3A4ggCyADIARaDQAgBUGAEGohBwNAAkAgCSACQQJ0IgFqIAUgA6dB/wNxQQJ0IghqKgIAOAIAIAEgCmogByAIaioCADgCACACQQFqIQIgA0IBfCIDIARaDQAgAiAGSA0BCwsgBSADNwOIIAsgAgsLCQAgAEGQogpqC58BAgF8AX4gAUEXTQRAIAAgAUGQH2xqIAJEAAAAAAAAkD8gAkQAAAAAAACQP2QbIgNEAAAAAAAAUEAgA0QAAAAAAABQQGMbIgNEAAAAAAAAAAAgAyACvSIEQgBTG0QAAAAAAAAAACAEQv///////////wCDQoCAgICAgIAIfUKAgICAgICA8P8AVBsgBEIBfUL/////////B1QbOQOYGAsLoQEBAX8jAEHgAGsiCSQAAkAgAUEXTQRAIAkgACABQZAfbGpBiBNqQeAA/AoAAAwBCyAJQgA3A0ggCUKAgICAgIDArMAANwNAIAlCADcDOCAJQgA3A1AgCUIANwNYCyAJIAg5AzAgCSAHOQMoIAkgBjkDICAJIAQ5AxAgCSADNgIIIAkgAjkDACAJIAVBAEc6ABggACABIAkQPiAJQeAAaiQAC7QHAgt8AX8gAUEXTQRAIAIrA0AhDCACKwMAIQQgAisDECEFIAIrAyAhBiACKwMoIQcgAisDMCEDIAIrAzghCCACKwNIIQkgAisDUCEKIAIrA1ghCyACKAIIIQ4gACABQZAfbGoiASACLQAYIgI6AKATIAEgDkEAIA5BBkkbNgKQEyABIAtEAAAAAAAAAAAgC0QAAAAAAAAAAGQbIg1EAAAAAAAAWUAgDUQAAAAAAABZQGMbRAAAAAAAAAAAIAu9QgGGQoCAgICAgIBwVBs5A+ATIAEgCkQAAAAAAAAAACAKRAAAAAAAAAAAZBsiC0QAAAAAAABZQCALRAAAAAAAAFlAYxtEAAAAAAAAAAAgCr1CAYZCgICAgICAgHBUGzkD2BMgASAJRAAAAAAAAFnAIAlEAAAAAAAAWcBkGyIKRAAAAAAAAFlAIApEAAAAAAAAWUBjG0QAAAAAAAAAACAJvUIBhkKAgICAgICAcFQbOQPQEyABIAhEAAAAAAAAWcAgCEQAAAAAAABZwGQbIglEAAAAAAAAWUAgCUQAAAAAAABZQGMbRAAAAAAAAAAAIAi9QgGGQoCAgICAgIBwVBs5A8ATIAEgA0QAAAAAAAAAACADRAAAAAAAAAAAZBsiCEQAAAAAAABpQCAIRAAAAAAAAGlAYxtEAAAAAAAAWUAgA71CAYZCgICAgICAgHBUGzkDuBMgASAHRAAAAAAAAFnAIAdEAAAAAAAAWcBkGyIDRAAAAAAAAFlAIANEAAAAAAAAWUBjG0QAAAAAAAAAACAHvUIBhkKAgICAgICAcFQbOQOwEyABIAZEAAAAAAAA8D8gBkQAAAAAAADwP2QbIgdEAAAAAAAAMEBEAAAAAABAj0AgAhsiAyADIAdkG0QAAAAAAADwP0QAAAAAAABZQCACGyAGvUIBhkKAgICAgICAcFQbOQOoEyABIAVEAAAAAADAV8AgBUQAAAAAAMBXwGQbIgZEAAAAAADAV0AgBkQAAAAAAMBXQGMbRAAAAAAAAAAAIAW9QgGGQoCAgICAgIBwVBs5A5gTIAEgBEQAAAAAAAAAACAERAAAAAAAAAAAZBsiBUQAAAAAAABCQCAFRAAAAAAAAEJAYxtEAAAAAAAAAAAgBL1CAYZCgICAgICAgHBUGzkDiBMgASAMRAAAAAAAAAAAIAxEAAAAAAAAAABkGyIERAAAAAAAAFlAIAREAAAAAAAAWUBjG0QAAAAAAABZQCAMvUIBhkKAgICAgICAcFQbOQPIEwsL5gEBAn8jAEHgAGsiByQAAkAgAUEXTQRAIAcgACABQZAfbGoiCCkDuBM3AzAgByAIKQOwEzcDKCAHIAgpA6gTNwMgIAcgCCkDoBM3AxggByAIKQOYEzcDECAHIAgpA5ATNwMIIAcgCCkDiBM3AwAMAQsgB0KAgICAgIDArMAANwMwIAdCADcDKCAHQoCAgICAgID4PzcDICAHQQE6ABggB0IANwMQIAdBADYCCCAHQgA3AwALIAcgBjkDWCAHIAU5A1AgByAEOQNIIAcgAzkDQCAHIAI5AzggACABIAcQPiAHQeAAaiQAC7EBAQF8IAFBF00EQCAAIAFBkB9saiIBIAZBACAGQQFrQQJJGzYCiBsgASAFQQAgBUEBa0EYSRs2AoQbIAFBfyAEIARBAWpBGk8bNgKAGyABIAJBACACQQFrQQJJGzYC8BogASADRAAAAAAAAELAIANEAAAAAAAAQsBkGyIHRAAAAAAAAEJAIAdEAAAAAAAAQkBjG0QAAAAAAAAAACADvUIBhkKAgICAgICAcFQbOQP4GgsLfwMDfwF9AXwgAEEQaiECIABBsJ4KaiEBQQAhAANAQwAAAAAhBAJAIAIgAEGQH2xqIgMtAIAYQQFHDQAgAysD2BYiBUQAAAAAAADwP2RFDQAgBRDWAUQAAAAAAAA0QKK2IQQLIAEgAEECdGogBDgCACAAQQFqIgBBGEcNAAsgAQvuAwICfAZ/IAAiBkGQnwpqIQAgBkEQaiEHA0AgByAFQZAfbGohBAJAAkACQAJAAkAgBigClLsJIgNFDQAgBC0A4BBBAUcNACAELQDhEA0BCyAGKAKk6wUgBXZBAXENAQwCCyADIAVBuBJsaiIDLQDQB0UNASADQdAHaiIDKwPYESECIAMrA9ARIQEMAgtEAAAAAABAj8AhASAEKwOoEiICRAAAAAAAAAAAZARAIAIQ1gFEAAAAAAAAJECiIQELIAQrA7ASIQIMAQtEAAAAAABAj8AhAUQAAAAAAECPwCECCyAAIAVBAnRqIgNEAAAAAABAj8AgAiACRAAAAAAAQI/AZRu2OAJgIANEAAAAAABAj8AgASABRAAAAAAAQI/AZRu2OAIAIAMCfSAELQCAGEUEQCADQYCA6KN8NgLAAUMAAHrEDAELIAQrA8gWIQEgBEIANwPIFgJAIAFEje21oPfGsD5kRQRAIANBgIDoo3w2AsABDAELIAEQ1gEhASAELQCAGCEIIAMgAUQAAAAAAAA0QKK2OALAASAIQQFGDQBDAAB6xAwBCyAEKwPQFiEBIARCADcD0BZDAAB6xCABRI3ttaD3xrA+ZEUNABogARDWAUQAAAAAAAA0QKK2CzgCoAIgBUEBaiIFQRhHDQALIAALHQAgACADOQOwswkgACACOQOoswkgACABOQOgswkLHQAgACADOQPIswkgACACOQPAswkgACABOQO4swkLmgEBAXwgAEEANgLoswkgACAEQQAgBEEBa0EYSRs2AuSzCSAAQX8gAyADQQFqQRpPGzYC4LMJIAAgAUEAIAFBAWtBAkkbNgLQswkgACACRAAAAAAAAELAIAJEAAAAAAAAQsBkGyIFRAAAAAAAAEJAIAVEAAAAAAAAQkBjG0QAAAAAAAAAACACvUIBhkKAgICAgICAcFQbOQPYswkLywYCBn8CfCABQf8/SiIFIAAtAOS6CUcEQAJAIAVFDQAgACgC4LoJDQBB8AAQ6wFBgMAAEBwiAkGAgAQQ6wEiATYCKCACIAFBgIAEaiIDNgIwIAFBAEGAgAT8CwAgAiADNgIsIAJBgIAEEOsBIgE2AjQgAiABQYCABGoiAzYCPCABQQBBgIAE/AsAIAIgAzYCOCACQYCABBDrASIBNgJAIAIgAUGAgARqIgM2AkggAUEAQYCABPwLACACIAM2AkQgAkGAgAIQ6wEiATYCTCACIAFBgIACaiIDNgJUIAFBAEGAgAL8CwAgAiADNgJQIAJBgCAQ6wEiATYCWCACIAFBgCBqIgM2AmAgAUEAQYAg/AsAIAIgAzYCXCACQYAgEOsBIgE2AmQgAiABQYAgaiIDNgJsIAFBAEGAIPwLACACIAM2AmgDQCAEuEQAAAAAAAAgP6IiCEQYLURU+yEZQKIQ0gEhCSAIRBgtRFT7ISlAohDSASEIIAIoAiggBEEDdGogCUQAAAAAAADgv6JE4XoUrkfh2j+gIAhEexSuR+F6tD+ioDkDACAEQQFqIgRBgMAARw0ACyACKAJkIQYgAigCWCEHQQAhBANAIAcgBEECdCIBaiABuCIIRAAAAAAAAABAIAhEwooT6/HJjT+iIgkgCUQAAAAAAAAAQGMbIgmhRAAAAAAAAOA/oJz8AiIDQQAgA0EAShsiAzYCACABIAZqQYAgIANBAWoiASAJIAigRAAAAAAAAOA/oJz8AiIDIAEgA0obIgEgAUGAIE4bNgIAIARBAWoiBEGACEcNAAsgACgC4LoJIQEgACACNgLgugkgAUUNACABEEcQ7AELIAAgBToA5LoJQei2CSEEA0AgACAEaiIBIAU6ACgCQCABKAIEIAEoAgAiA2siAkEATA0AIAJFDQAgA0EAIAL8CwALAkAgASgCECABKAIMIgNrIgJBAEwNACACRQ0AIANBACAC/AsACwJAIAEoAjAgASgCLCIDayICQQBMDQAgAkUNACADQQAgAvwLAAsCQCABKAI8IAEoAjgiA2siAkEATA0AIAJFDQAgA0EAIAL8CwALIAFBADYCRCABQQA2AiQgBEHIAGoiBEHguglHDQALCwuCAgEBfyAAKAJkIgEEQCAAIAE2AmggACgCbBogARDsAQsgACgCWCIBBEAgACABNgJcIAAoAmAaIAEQ7AELIAAoAkwiAQRAIAAgATYCUCAAKAJUGiABEOwBCyAAKAJAIgEEQCAAIAE2AkQgACgCSBogARDsAQsgACgCNCIBBEAgACABNgI4IAAoAjwaIAEQ7AELIAAoAigiAQRAIAAgATYCLCAAKAIwGiABEOwBCyAAKAIcIgEEQCAAIAE2AiAgACgCJBogARDsAQsgACgCECIBBEAgACABNgIUIAAoAhgaIAEQ7AELIAAoAgQiAQRAIAAgATYCCCAAKAIMGiABEOwBCyAAC0wAQQIgASABQQFrQQRPGyIBQQIgASABQQVxQQFHGyABQQRGGyIBIAAoAqzrBUcEQCAAQQE6AOnuBSAAQQE6ANnuBQsgACABNgKs6wULmgECAX8BfCAAKALQ9ggiAyAAQaD9B2ogAxsiACABQQBHOgDcd0SamZmZmZnxvyEEIABEAAAAAAAAJEAgAr1CAYZC/////////29YBHxEAAAAAAAAAABEAAAAAAAAKMAgAiACRAAAAAAAACjAYxsiAiACRAAAAAAAAAAAZBtEmpmZmZmZub+gBSAEC0QAAAAAAAA0QKMQ3AE5AygLBgAgABBLC4EHAg5/AXwCf0EAIAAoApDrBSIEIAAoApTrBSIGRiIMDQAaIABBEGohAyAEIQIDQAJAIAMgAigCAEGQH2xqIgEtAABBAUcNACABLQDgEEEBRw0AIAEtAOEQQQFHDQAgASgCCCIFQQhLDQBBASAFdEGmAnFFDQBBASABLQCJH0EBRw0CGgsgAkEEaiICIAZHDQALQQALIQlBICEKIAAoApy2CUUEQEEgQQAgACgCmLMJGyEKCyAAQaD9B2ohByAAKALQ9gghCAJ/QQAgDA0AGiAAQRBqIQUgBCECA0ACQCAFIAIoAgBBkB9sIgNqIgEtAABBAUcNACABLQCQGEEBRw0AIAEoAggiAUEISw0AQQEgAXRBpgJxRQ0AQQEgACADakHBGGotAABBAUcNAhoLIAJBBGoiAiAGRw0AC0EACyENIAggByAIGyEIIAAoApToCQRAIAAoApizCUEARyELCyAIKALgdyEOIAAoAui6CSEFQQAhBwJ/QQAgDA0AGiAAQRBqIQMDQAJAIAMgBCgCAEGQH2wiAWoiAi0AAEEBRw0AIAItAJAYQQFHDQAgAigCCCICQQhLDQBBASACdEGmAnFFDQAgACABakHBGGotAABFDQBBAQwCCyAEQQRqIgQgBkcNAAtBAAshAiAOQQBHIQYgCC0A3HchBCAAKAL0ugkhAwJAIAVFDQAgACsDACEPQcACIQcCQAJAIAVBAmsOAgABAgtBBCADQQAgA0EAShsiASABQQROG0ECdCgC0KsBQQBBAUECIA9EAAAAAABq+EBlGyAPRAAAAAAAauhAZRt0IQcMAQtBgBJBgCRBgMgAIA9EAAAAAABq+EBlGyAPRAAAAAAAauhAZRshBwsgBCAGciEBQQAhBAJ/QQAgCUUNABogBUECRgRAQQAgA0EBRg0BGgtBgBJBgCRBgMgAIAArAwAiD0QAAAAAAGr4QGUbIA9EAAAAAABq6EBlGwshBiABQQFxBEAgCCgCCCEEC0EAIQFBACEDIAtFIAVBAkdyRQRAQYAIQYAQQYAgIAArAwAiD0QAAAAAAGr4QGUbIA9EAAAAAABq6EBlGyEDCyAAKAK8uwkhCSACBH9BgAhBgBBBgCAgACsDACIPRAAAAAAAavhAZRsgD0QAAAAAAGroQGUbBSABCyAHIApqIAZqIAlBACANG0EAIAUbaiAEaiADamoLGgEBfyAAKALQ9ggiASAAQaD9B2ogARsoAggL+QMCAXwHfyAAIgJB2JwKaiIAIAIrA6i2CSIBRI3ttaD3xrA+ZAR9IAEQ1gFEAAAAAAAANECitgVDAADwwgs4AgAgACACKwOwtgkiAUSN7bWg98awPmQEfSABENYBRAAAAAAAADRAorYFQwAA8MILOAIEIAAgAisDuLYJIgFEje21oPfGsD5kBH0gARDWAUQAAAAAAAA0QKK2BUMAAPDCCzgCCCAAIAIrA8C2CSIBRI3ttaD3xrA+ZAR9IAEQ1gFEAAAAAAAANECitgVDAADwwgs4AgwgAigC0PYIIgMgAkGg/QdqIAMbIgMrA9B3IQEgA0KAgICAgICA+D83A9B3IAJBqLYJaiEFIAAgAUQAAAAAAADwP2MEfSABRI3ttaD3xrA+IAFEje21oPfGsD5kGxDWAUQAAAAAAAA0QKK2BUMAAAAACzgCECACQRBqIQYgAigClLsJIgdB0AdqIQhBACEDA0AgBiADQZAfbGohBCAAIANBAnRqAnwCQCAHRQ0AIAQtAOAQQQFHDQAgBC0A4RBBAUcNAEQAAAAAAAAAACAIIANBuBJsaiIELQAAQQFHDQEaIAQrA8gRDAELIAQrA6ASIAIrA8jrBaILtjgCFCADQQFqIgNBGEcNAAsgBUIANwMYIAVCADcDECAFQgA3AwggBUIANwMAIAAL4gMBBX8Cf0GQrAEhAwJAIAFBF0sNAAJAIAAoApS7CSIERQ0AIAAgAUGQH2xqIgItAPAQQQFHDQAgAi0A8RAhBQsCQCAAKAKE6wkiAgRAIAIgAUGoAmxqIgItANgDDQELIAVBAXFFDQEgBCABQbgSbGoiAUGQCWpBkLwBIAEtANAHGwwCCyACQdgDaiEDIAVBAXFFBEACQEHohAItAABBAXENAEHohAIQ/QFFDQBB3IQCQYAQEOsBIgE2AgBB5IQCIAFBgBBqIgU2AgAgAUEAQYAQ/AsAQeCEAiAFNgIAQeiEAhD+AQsgA0GwAWpB3IQCIAMtAAAbKAIADAILIAQgAUG4EmxqIgFBkAlqIQIgAS0A0AchAUEAIQUCQEHohAItAABBAXENAEHohAIQ/QFFDQBB3IQCQYAQEOsBIgQ2AgBB5IQCIARBgBBqIgY2AgAgBEEAQYAQ/AsAQeCEAiAGNgIAQeiEAhD+AQsgAkGQvAEgARshAiADQbABakHchAIgAy0AABsoAgAhBCAAKAKM6wkhAwNAIAMgBUECdCIBaiABIAJqKgIAIAEgBGoqAgCSOAIAIAMgAUEEciIBaiABIAJqKgIAIAEgBGoqAgCSOAIAIAVBAmoiBUGABEcNAAsLIAMLCyQAQdyEAigCACIABEBB4IQCIAA2AgBB5IQCKAIAGiAAEOwBCwu4uQQEO38jfAt+An0jAEHQAWsiLiQAAkAgASAAKAKEwwoiGUoNACAAKALg6wkhCSAuQQBBwAH8CwACQCABIAAoApzCCiIeSg0AIAAoAqDCCiIOIAVBACAFQQBKGyIFIAUgDkobIghBAEwNACAAQaTCCmohDiAeQQF0ISEgACgCkMIKIRcgCEEBRwRAIAhBAXEhEyAIQf7///8HcSEPA0AgLiAqQQN0aiIFIBcgISAqbEECdGoiGCAeQQJ0IgZqQQAgDiAqQQJ0aigCACINQQFKGzYCBCAFIBhBACANQQBKGzYCACAuICpBAXIiBUEDdGoiGCAXIAUgIWxBAnRqIg0gBmpBACAOIAVBAnRqKAIAIgVBAUobNgIEIBggDUEAIAVBAEobNgIAICpBAmohKiALQQJqIgsgD0cNAAsgE0UNAQsgLiAqQQN0aiIFIBcgISAqbEECdGoiISAeQQJ0akEAIA4gKkECdGooAgAiKkEBShs2AgQgBSAhQQAgKkEAShs2AgALIAkgGUECdGpBACACQQFKGyEHIAkgGUEDdGohCyAJIBlBDGxqQQAgA0EBShsiKiEFIAkgGUEEdGpBACAEQQBKGyEhIAkgGUEUbGpBACAEQQFKGyEeIC4hBCAIIQIjAEEQayIOJAAgAUEASgRAIAAgBDYCmLsJIABBGCACQQAgAkEAShsiAiACQRhOG0EAIAQbNgKcuwkgAC0AqOsFRQRAIAAgACgC6LoJIhE2Auy6CSAAIAAoAvS6CTYC+LoJAn8gACgCkOsFIgMgACgClOsFIgRGBEAgAEEAOgCAuwlBAAwBCyAAQRBqISIgAyECIAACfwNAAkAgIiACKAIAQZAfbGoiFi0AAEEBRw0AIBYtAOAQQQFHDQAgFi0A4RBBAUcNACAWKAIIIiZBCEsNAEEBICZ0QaYCcUUNAEEBIBYtAIkfQQFHDQIaCyACQQRqIgIgBEcNAAtBAAs6AIC7CSADIQIDQAJAICIgAigCAEGQH2wiJmoiFi0AAEEBRw0AIBYtAJAYQQFHDQAgFigCCCIWQQhLDQBBASAWdEGmAnFFDQBBASAAICZqQcEYai0AAEEBRw0CGgsgAkEEaiICIARHDQALQQALIRZBACEmIAAgEUEARyAWcSAAKAK8uwlBAEpxOgDAuwkgAAJ/QQAgEUECRw0AGkEAIAAoApToCUUNABogACgCmLMJQQBHCzoAgOsJAkAgAyAERg0AIABBEGohIgNAAkAgIiADKAIAQZAfbCIWaiICLQAAQQFHDQAgAi0AkBhBAUcNACACKAIIIgJBCEsNAEEBIAJ0QaYCcUUNACAAIBZqQcEYai0AAEUNAEEBISYMAgsgA0EEaiIDIARHDQALCyAAICY6AIjrCQsCQCAAKAL85wkNACAAKAL05wkiBCAAKALs5wkiAkYEQCAAKAL45wkhAyAEBH8gACgC8OcJBUF/CyADRg0BCyAAIAI2AvTnCSACRQRAIABBfzYC+OcJDAELIAAgACgC8OcJIgI2AvjnCSACQQBIDQACQCAAKAKM6AkgACgCiOgJIgRrIgJBAEwNACACRQ0AIARBACAC/AsACyAAQgA3A4DoCQsgABBXIREgAC0AqOsFISYgAEEBOgCo6wUCQCAmRQRAIAAQiQEMAQsjAEEgayICJAACQAJAIAAQJARAIAAtAKjsBUUEQCAAQQA6AKnsBQwCCyACQQxqIAAQJSAAIAAgAkEMahAmIgNBAXM6AKnsBSADDQEgACgCoLsJQQFHDQIgAEEDNgKguwkMAgsgAEEAOgCp7AUgACgCoLsJQQFHDQEgAEEDNgKguwkMAQsCQAJAIAAoAqC7CQ4EAAIBAAILIABBATYCoLsJDAELIAAQJwsgAkEgaiQACwJAIAAoAuy6CUUNACAALQCBuwlBAUcNACAAEIsBC0EAIQYjAEEwayIEJAACQAJAIAAoAoDvBSICQQBIBEAgAEEAOgCI7wUMAQsgACAAIAJBkB9sai0AECIKOgCI7wVBASECIApBAUcNACAAQX82AvzuBQwBC0EAIQIgAEEAOgCJ7wUCQCAAKAL45wkiCiAAKAL47gUiCCAKQQBOGyAIIAAoAvTnCRsiCkEATgRAIAAgCkGQH2xqIggtABANAQsgAEF/NgL87gUMAQsgBCAIQRBqIgIpAzA3AyggBCACKQMoNwMgIAQgAikDIDcDGCAEIAIpAxg3AxAgBCACKQMQNwMIIAQgAikDCDcDACAEQQA2AiggAigCCCIIQQZNQQBBASAIdEHRAHEbRQRAIARBBDYCACAEIAIrAyAiQUSamZmZmZm5PyBBRJqZmZmZmbk/ZBsiQUQAAAAAAAA4QCBBRAAAAAAAADhAYxs5AxgLQQghAkEBIQMCQAJAAkAgBCgCACIIDgoAAQEBAQEAAQECAQtEAAAAAAAA8D9EAAAAAAAAWEBEAAAAAAAAGEAgBCsDICJBIEFEAAAAAAAAGEBjGyJBIEFEAAAAAAAAWEBkG0QAAAAAAAAYQKNEAAAAAAAA4D+gnCJBIEFEAAAAAAAA8D9jG/wCQQFqQQF2IQMLIAMhAgJAIAgOBwABAQEBAQABC0QAAAAAAADwP0QAAAAAAABYQEQAAAAAAAAYQCAEKwMgIkEgQUQAAAAAAAAYQGMbIkEgQUQAAAAAAABYQGQbRAAAAAAAABhAo0QAAAAAAADgP6CcIkEgQUQAAAAAAADwP2Mb/AIhBgsCQAJAIAAoAvzuBSAKRw0AIAAtAKD3BUUNACAAKAKk9wUgCEcNACAAKAKo9wUgAkcNACAAKAKs9wUgBkcNACAAKAKw9wVFDQELIABCADcDwPcFIABCgICAgICAgPg/NwO49wUgAEIANwOw9wUgAEIANwPI9wUgAEIANwPQ9wUgAEIANwPY9wUgAEIANwPo9wUgAEKAgICAgICA+D83A+D3BSAAQgA3A/D3BSAAQgA3A/j3BSAAQgA3A4D4BSAAQgA3A5D4BSAAQoCAgICAgID4PzcDiPgFIABCADcDmPgFIABCADcDoPgFIABCADcDqPgFIABCgICAgICAgPg/NwOw+AUgAEIANwO4+AUgAEIANwPA+AUgAEIANwPI+AUgAEIANwPQ+AUgAEIANwPg+AUgAEKAgICAgICA+D83A9j4BSAAQgA3A+j4BSAAQgA3A/D4BSAAQgA3A/j4BSAAQoCAgICAgID4PzcDgPkFIABCADcDiPkFIABCADcDkPkFIABCADcDmPkFIABCADcDoPkFIABCgICAgICAgPg/NwOo+QUgAEIANwOw+QUgAEIANwO4+QUgAEIANwPA+QUgAEIANwPI+QUgAEKAgICAgICA+D83A9D5BSAAQgA3A9j5BSAAQgA3A+D5BSAAQgA3A+j5BSAAQgA3A/D5BSAAQgA3A4D6BSAAQoCAgICAgID4PzcD+PkFIABCADcDiPoFIABCADcDkPoFIABCADcDmPoFIABCADcDqPoFIABCgICAgICAgPg/NwOg+gUgAEIANwOw+gUgAEIANwO4+gUgAEIANwPA+gUgAEIANwPQ+gUgAEKAgICAgICA+D83A8j6BSAAQgA3A9j6BSAAQgA3A+D6BSAAQgA3A+j6BSAAQgA3A/j6BSAAQoCAgICAgID4PzcD8PoFIABCADcDgPsFIABCADcDiPsFIABCADcDkPsFIABCgICAgICAgPg/NwOY+wUgAEIANwO4+wUgAEIANwOw+wUgAEIANwOo+wUgAEIANwOg+wUgAEKAgICAgICA+D83A8D7BSAAQgA3A+D7BSAAQgA3A9j7BSAAQgA3A9D7BSAAQgA3A8j7BSAAQoCAgICAgID4PzcD6PsFIABCADcDiPwFIABCADcDgPwFIABCADcD+PsFIABCADcD8PsFIABCgICAgICAgPg/NwOQ/AUgAEGY/AVqQQBBogL8CwAgAEEAOgCo/wUgAEEBOgCk/wUgAEEANgKg/wUgAEKAgICAgICAnMAANwOY/wUgAEKAgICAgICA+D83A5D/BSAAQgA3A4j/BSAAQoCAgICAgNDHwAA3A4D/BSAAQQI2Avj+BSAAQQI2AvD+BSAAQQE6AOz+BSAAQQA2Auj+BSAAQoCAgICAgICcwAA3A+D+BSAAQoCAgICAgID4PzcD2P4FIABCADcD0P4FIABCgICAgICA0MfAADcDyP4FIABBAjYCwP4FIABBADYCsPcFIAAgBjYCrPcFIAAgAjYCqPcFIAAgCDYCpPcFIABBAToAoPcFIAAgCjYC/O4FCyAAQaD3BWogBCAAKwMAIAAoAqzrBRCrAUEBIQILIARBMGokACACIRcgACgC7LoJIRkCQCAAKAKw/wVFBEAgACgCtP8FRQ0BC0EAIQojAEEwayIEJAAgAEEANgK0/wUgASAAKALUwgcgACgC0MIHa0EDdUoEQCAAQdDCB2ogARBpIABB3MIHaiABEGkLIABBiMUHaiEPIABB6MIHaiEWIABBuP8FaiETIABBuMIHaiEMIABBEGohFQNAAkACQEEBIAp0IhQgACgCsP8FcQRAIBUgCkGQH2xqIgItAAANAQsgCiAMakEAOgAADAELIAQgAikDMDcDKCAEIAIpAyg3AyAgBCACKQMgNwMYIAQgAikDGDcDECAEIAIpAxA3AwggBCACKQMINwMAIARBADYCKCACKAIIIgNBBk1BAEEBIAN0QdEAcRtFBEAgBEEENgIAIAQgAisDICJBRJqZmZmZmbk/IEFEmpmZmZmZuT9kGyJBRAAAAAAAADhAIEFEAAAAAAAAOEBjGzkDGAtBACEGQQghA0EBIQICQAJAAkAgBCgCACIiDgoAAQEBAQEAAQECAQtEAAAAAAAA8D9EAAAAAAAAWEBEAAAAAAAAGEAgBCsDICJBIEFEAAAAAAAAGEBjGyJBIEFEAAAAAAAAWEBkG0QAAAAAAAAYQKNEAAAAAAAA4D+gnCJBIEFEAAAAAAAA8D9jG/wCQQFqQQF2IQILIAIhAwJAICIOBwABAQEBAQABC0QAAAAAAADwP0QAAAAAAABYQEQAAAAAAAAYQCAEKwMgIkEgQUQAAAAAAAAYQGMbIkEgQUQAAAAAAABYQGQbRAAAAAAAABhAo0QAAAAAAADgP6CcIkEgQUQAAAAAAADwP2Mb/AIhBgsCQAJAIAogDGoiCC0AAEEBRw0AIBMgCkGQCGxqIgItAABFDQAgAigCBCAiRw0AIAIoAgggA0cNACACKAIMIAZHDQAgAigCEEUNAQsgEyAKQZAIbGoiAkIANwMgIAJCgICAgICAgPg/NwMYIAJCADcDECACQgA3AyggAkIANwMwIAJCADcDOCACQgA3A0ggAkKAgICAgICA+D83A0AgAkIANwNQIAJCADcDWCACQgA3A2AgAkIANwNwIAJCgICAgICAgPg/NwNoIAJCADcDeCACQgA3A4ABIAJCADcDiAEgAkKAgICAgICA+D83A5ABIAJCADcDmAEgAkIANwOgASACQgA3A6gBIAJCADcDsAEgAkIANwPAASACQoCAgICAgID4PzcDuAEgAkIANwPIASACQgA3A9ABIAJCADcD2AEgAkKAgICAgICA+D83A+ABIAJCADcD6AEgAkIANwPwASACQgA3A/gBIAJCADcDgAIgAkKAgICAgICA+D83A4gCIAJCADcDkAIgAkIANwOYAiACQgA3A6ACIAJCADcDqAIgAkKAgICAgICA+D83A7ACIAJCADcDuAIgAkIANwPAAiACQgA3A8gCIAJCADcD0AIgAkIANwPgAiACQoCAgICAgID4PzcD2AIgAkIANwPoAiACQgA3A/ACIAJCADcD+AIgAkIANwOIAyACQoCAgICAgID4PzcDgAMgAkIANwOQAyACQgA3A5gDIAJCADcDoAMgAkIANwOwAyACQoCAgICAgID4PzcDqAMgAkIANwO4AyACQgA3A8ADIAJCADcDyAMgAkIANwPYAyACQoCAgICAgID4PzcD0AMgAkIANwPgAyACQgA3A+gDIAJCADcD8AMgAkKAgICAgICA+D83A/gDIAJCADcDmAQgAkIANwOQBCACQgA3A4gEIAJCADcDgAQgAkKAgICAgICA+D83A6AEIAJCADcDwAQgAkIANwO4BCACQgA3A7AEIAJCADcDqAQgAkKAgICAgICA+D83A8gEIAJCADcD6AQgAkIANwPgBCACQgA3A9gEIAJCADcD0AQgAkKAgICAgICA+D83A/AEIAJB+ARqQQBBogL8CwAgAkEAOgCICCACQQE6AIQIIAJBADYCgAggAkKAgICAgICAnMAANwP4ByACQoCAgICAgID4PzcD8AcgAkIANwPoByACQoCAgICAgNDHwAA3A+AHIAJBAjYC2AcgAkECNgLQByACQQE6AMwHIAJBADYCyAcgAkKAgICAgICAnMAANwPAByACQoCAgICAgID4PzcDuAcgAkIANwOwByACQoCAgICAgNDHwAA3A6gHIAJBAjYCoAcgAkEANgIQIAIgBjYCDCACIAM2AgggAiAiNgIEIAJBAToAACAIQQE6AAALIBMgCkGQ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AwhCAYZC/////////29WDQAgASkDEEIBhkL/////////b1YNACABKQMYQgGGQv////////9vVg0AIABBAWoiACAIRw0BDAILCyAPQQBBgAL8CwALAkAgFy0AgBhBAUcNAAJAIBcpA6AVQgGGQv////////9vVg0AIBcpA6gVQgGGQv////////9vVg0AIBcpA7AVQgGGQv////////9vVg0AIBcpA7gVQgGGQv////////9vVg0AIBcpA8AVQgGGQv////////9vVg0AIBcpA8gVQgGGQv////////9vVg0AIBcpA9AVQgGGQv////////9vVg0AIBcpA9gVQgGGQv////////9vVg0AIBcpA+AVQgGGQv////////9vVg0AIBcpA+gVQgGGQv////////9vVg0AIBcpA/AVQgGGQv////////9vVg0AIBcpA/gVQgGGQoCAgICAgIBwVA0BCyAXQaAVakEAQYAB/AsAIBdBuBdqQQBByAD8CwACQCAXKAKkFiAXKAKgFiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCAXKAKwFiAXKAKsFiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsgF0IANwPIFiAXQQA6ALwWIBdBADYCuBYgF0IANwPQFgsCQCAXKALcCCIPQQBMDQAgF0HgDWohF0EAIQADQAJAIBcgAEEFdGoiASkDAEIBhkL/////////b1YNACABKQMIQgGGQv////////9vVg0AIAEpAxBCAYZC/////////29WDQAgASkDGEIBhkL/////////b1YNACAAQQFqIgAgD0cNAQwCCwsgF0EAQYAC/AsACyAYQQFrIBhxIhgNAAsLAkAgAigCtPcFIhdBAEwNACACQbj8BWohGEEAIQADQAJAIBggAEEFdGoiASkDAEIBhkL/////////b1YNACABKQMIQgGGQv////////9vVg0AIAEpAxBCAYZC/////////29WDQAgASkDGEIBhkL/////////b1YNACAAQQFqIgAgF0cNAQwCCwsgGEEAQYAC/AsACwJAIAItAMi2CUEBRw0AIAJB6LYJaiACLQCQtwkQowECQCACLQCQtwlFBEAgDUEATA0BIAIoAoy3CSEBIAIoAui2CSEXQQAhAANAIAMgAEECdCIYaioCALshRiAXIAFBA3RqIAUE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AnRqIBI4AgAgA0EBaiIDQYAIRw0ACwsgD0EQaiQAIAIhASAJQQNJBEAgAiEADAELIAcoAuy6CUECRwRAIAEhAAwBCyAHQcjrCUHM6wkgCUEFSRtqKAIAKAI8IQJBACEJIA1BA2shDQNAIAIgCUEDdGorAwAhEQJAAkAgDQ4DAQABAAtEAAAAAAAA8D8gEaEhEQsCfUMAAHrEIBFEAAAAAAAAAABkRQ0AGkMAAHrEIAEgCUECdGoqAgAiEkMAAHrEXkUNABogERDWAUQAAAAAAAAkQKIgErugtgshEiAHKALQ6wkiACAJQQJ0aiASOAIAIAlBAWoiCUGACEcNAAsLIAxBEGokACAAC08BAX8jAEEQayICJAAgACgCiMMKIAFIBEAgACABNgKIwwogAkEANgIMIABB7OsJaiABQQF0IAJBDGoQBwsgACgC7OsJIQAgAkEQaiQAIAALkQYBB38gACgCiMMKIgYgAk4EQCAAIgUoAuzrCSIAIQQjAEHwAmsiAyQAIAMgACAGQQJ0aiIINgLoAiADIAQ2AuwCIAMgAjYC5AICQCACQQBMDQAgAkEHcSEGQQAhBCACQQhPBEAgAkH4////B3EhAANAIAggBEECdGoiAkKAgID8g4CAwD83AhggAkKAgID8g4CAwD83AhAgAkKAgID8g4CAwD83AgggAkKAgID8g4CAwD83AgAgBEEIaiEEIAlBCGoiCSAARw0ACyAGRQ0BCwNAIAggBEECdGpBgICA/AM2AgAgBEEBaiEEIAdBAWoiByAGRw0ACwsgA0IANwMoIANCgICAgICAgPg/NwMgIANCADcDMCADQgA3AzggA0IANwNAIANCADcDUCADQoCAgICAgID4PzcDSCADQgA3A1ggA0IANwNgIANCADcDaCADQgA3A3ggA0KAgICAgICA+D83A3AgA0IANwOAASADQgA3A4gBIANCADcDkAEgA0IANwOgASADQoCAgICAgID4PzcDmAEgA0IANwOoASADQgA3A7ABIANCADcDuAEgA0IANwPIASADQoCAgICAgID4PzcDwAEgA0IANwPQASADQgA3A9gBIANCADcD4AEgA0KAgICAgICA+D83A+gBIANCADcD8AEgA0IANwP4ASADQgA3A4ACIANCADcDiAIgA0KAgICAgICA+D83A5ACIANCADcDmAIgA0IANwOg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gICAgPg/NwOgASABQgA3A7ABIAFCADcDuAEgAUIANwPAASABQoCAgICAgID4PzcDyAEgAUIANwPQASABQgA3A9gBIAFCADcD4AEgAUIANwPoASABQgA3A/gBIAFCgICAgICAgPg/NwPwASABQgA3A4ACIAFCADcDiAIgAUIANwOQAiABQoCAgICAgID4PzcDmAIgAUIANwOgAiABQgA3A6gCIAFCADcDsAIgAUIANwO4AiABQoCAgICAgID4PzcDwAIgAUIANwPIAiABQgA3A9ACIAFCADcD2AIgAUIANwPgAiABQoCAgICAgID4PzcD6AIgAUIANwPwAiABQgA3A/gCIAFCADcDgAMgAUIANwOIAyABQgA3A5gDIAFCgICAgICAgPg/NwOQAyABQgA3A6ADIAFCADcDqAMgAUIANwOwAyABQgA3A8ADIAFCgICAgICAgPg/NwO4AyABQgA3A8gDIAFCADcD0AMgAUIANwPYAyABQgA3A+gDIAFCgICAgICAgPg/NwPgAyABQgA3A/ADIAFCADcD+AMgAUIANwOABCABQgA3A5AEIAFCgICAgICAgPg/NwOIBCABQgA3A5gEIAFCADcDoAQgAUIANwOoBCABQoCAgICAgID4PzcDsAQgAUIANwPQBCABQgA3A8gEIAFCADcDwAQgAUIANwO4BCABQoCAgICAgID4PzcD2AQgAUIANwP4BCABQgA3A/AEIAFCADcD6AQgAUIANwPgBCABQoCAgICAgID4PzcDgAUgAUIANwOgBSABQgA3A5gFIAFCADcDkAUgAUIANwOIBSABQoCAgICAgID4PzcDqAUgAUGwBWpBAEGiAvwLACABQQA6AMAIIAFBAToAvAggAUEANgK4CCABQoCAgICAgICcwAA3A7AIIAFCgICAgICAgPg/NwOoCCABQgA3A6AIIAFCgICAgICA0MfAADcDmAggAUECNgKQCCABQQI2AogIIAFBAToAhAggAUEANgKACCABQoCAgICAgICcwAA3A/gHIAFCgICAgICAgPg/NwPwByABQgA3A+gHIAFCgICAgICA0MfAADcD4AcgAUECNgLYByABIBE2AkggASAINgJEIAEgBTYCQCABIAY2AjwgASADOgA4QQAMAQsgAUIANwPoCCABQoCAgICAgID4PzcD4AggAUIANwPYCCABQgA3A/AIIAFCADcD+AggAUIANwOACSABQgA3A5AJIAFCgICAgICAgPg/NwOICSABQgA3A5gJIAFCADcDoAkgAUIANwOoCSABQgA3A7gJIAFCgICAgICAgPg/NwOwCSABQgA3A8AJIAFCADcDyAkgAUIANwPQCSABQoCAgICAgID4PzcD2AkgAUIANwPgCSABQgA3A+gJIAFCADcD8AkgAUIANwP4CSABQgA3A4gKIAFCgICAgICAgPg/NwOACiABQgA3A5AKIAFCADcDmAogAUIANwOgCiABQoCAgICAgID4PzcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDwAogAUIANwPICiABQoCAgICAgID4PzcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD6AogAUIANwPwCiABQoCAgICAgID4PzcD+AogAUIANwOACyABQgA3A4gLIAFCADcDkAsgAUIANwOYCyABQgA3A6gLIAFCgICAgICAgPg/NwOgCyABQgA3A7ALIAFCADcDuAsgAUIANwPACyABQgA3A9ALIAFCgICAgICAgPg/NwPICyABQgA3A9gLIAFCADcD4AsgAUIANwPoCyABQgA3A/gLIAFCgICAgICAgPg/NwPwCyABQgA3A4AMIAFCADcDiAwgAUIANwOQDCABQgA3A6AMIAFCgICAgICAgPg/NwOYDCABQgA3A6gMIAFCADcDsAwgAUIANwO4DCABQoCAgICAgID4PzcDwAwgAUIANwPgDCABQgA3A9gMIAFCADcD0AwgAUIANwPIDCABQoCAgICAgID4PzcD6AwgAUIANwOIDSABQgA3A4ANIAFCADcD+AwgAUIANwPwDCABQoCAgICAgID4PzcDkA0gAUIANwOwDSABQgA3A6gNIAFCADcDoA0gAUIANwOYDSABQoCAgICAgID4PzcDuA0gAUHADWpBAEGiAvwLACABQQA6ANAQIAFBAToAzBAgAUEANgLIECABQoCAgICAgICcwAA3A8AQIAFCgICAgICAgPg/NwO4ECABQgA3A7AQIAFCgICAgICA0MfAADcDqBAgAUECNgKgECABQQI2ApgQIAFBAToAlBAgAUEANgKQECABQoCAgICAgICcwAA3A4gQIAFCgICAgICAgPg/NwOAECABQgA3A/gPIAFCgICAgICA0MfAADcD8A8gAUECNgLoDyAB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AUKAgICAgICA+D83A5gCIAFCADcDoAIgAUIANwOoAiABQgA3A7ACIAFCADcDuAIgAUKAgICAgICA+D83A8ACIAFCADcDyAIgAUIANwPQAiABQgA3A9gCIAFCADcD4AIgAUIANwPwAiABQoCAgICAgID4PzcD6AIgAUIANwP4AiABQgA3A4ADIAFCADcDiAMgAUIANwOYAyABQoCAgICAgID4PzcDkAMgAUIANwOgAyABQgA3A6gDIAFCADcDsAMgAUIANwPAAyABQoCAgICAgID4PzcDuAMgAUIANwPIAyABQgA3A9ADIAFCADcD2AMgAUIANwPoAyABQoCAgICAgID4PzcD4AMgAUIANwPwAyABQgA3A/gDIAFCADcDgAQgAUKAgICAgICA+D83A4gEIAFCADcDqAQgAUIANwOgBCABQgA3A5gEIAFCADcDkAQgAUKAgICAgICA+D83A7AEIAFCADcD0AQgAUIANwPIBCABQgA3A8AEIAFCADcDuAQgAUKAgICAgICA+D83A9gEIAFCADcD+AQgAUIANwPwBCABQgA3A+gEIAFCADcD4AQgAUKAgICAgICA+D83A4AFIAFCADcDoAUgAUIANwOYBSABQgA3A5AFIAFCADcDiAUgAUKAgICAgICA+D83A6gFIAFBsAVqQQBBogL8CwAgAUIANwPQCCABQQI2AswIIAFBADoAyAggAUEAOgDACCABQQE6ALwIIAFBADYCuAggAUKAgICAgICAnMAANwOwCCABQoCAgICAgID4PzcDqAggAUIANwOgCCABQoCAgICAgNDHwAA3A5gIIAFBAjYCkAggAUECNgKICCABQQE6AIQIIAFBADYCgAggAUKAgICAgICAnMAANwP4ByABQoCAgICAgID4PzcD8AcgAUIANwPoByABQoCAgICAgNDHwAA3A+AHIAFBAjYC2AcgAUIANwPYCCABQgA3A+gIIAFCgICAgICAgPg/NwPgCCABQgA3A/AIIAFCADcD+AggAUIANwOACSABQoCAgICAgID4PzcDiAkgAUIANwOQCSABQgA3A5gJIAFCADcDoAkgAUIANwOoCSABQoCAgICAgID4PzcDsAkgAUIANwO4CSABQgA3A8AJIAFCADcDyAkgAUIANwPQCSABQoCAgICAgID4PzcD2AkgAUIANwPgCSABQgA3A+gJIAFCADcD8AkgAUIANwP4CSABQgA3A4gKIAFCgICAgICAgPg/NwOACiABQgA3A5AKIAFCADcDmAogAUIANwOgCiABQgA3A7AKIAFCgICAgICAgPg/NwOoCiABQgA3A7gKIAFCADcDwAogAUIANwPICiABQgA3A9gKIAFCgICAgICAgPg/NwPQCiABQgA3A+AKIAFCADcD6AogAUIANwPwCiABQgA3A4ALIAFCgICAgICAgPg/NwP4CiABQgA3A4gLIAFCADcDkAsgAUIANwOYCyABQoCAgICAgID4PzcDoAsgAUIANwPACyABQgA3A7gLIAFCADcDsAsgAUIANwOoCyABQoCAgICAgID4PzcDyAsgAUIANwPoCyABQgA3A+ALIAFCADcD2AsgAUIANwPQCyABQoCAgICAgID4PzcD8AsgAUIANwOQDCABQgA3A4gMIAFCADcDgAwgAUIANwP4CyABQoCAgICAgID4PzcDmAwgAUIANwO4DCABQgA3A7AMIAFCADcDqAwgAUIANwOgDCABQoCAgICAgID4PzcDwAwgAUIANwPgDCABQgA3A9gMIAFCADcD0AwgAUIANwPIDCABQoCAgICAgID4PzcD6AwgAUIANwOIDSABQgA3A4ANIAFCADcD+AwgAUIANwPwDCABQoCAgICAgID4PzcDkA0gAUIANwOwDSABQgA3A6gNIAFCADcDoA0gAUIANwOYDSABQoCAgICAgID4PzcDuA0gAUHADWpBAEGiAvwLACABQgA3A/ARIAFBADYC2BAgAUEAOgDQECABQQE6AMwQIAFBADYCyBAgAUKAgICAgICAnMAANwPAECABQoCAgICAgID4PzcDuBAgAUIANwOwECABQoCAgICAgNDHwAA3A6gQIAFBAjYCoBAgAUECNgKYECABQQE6AJQQIAFBADYCkBAgAUKAgICAgICAnMAANwOIECABQoCAgICAgID4PzcDgBAgAUIANwP4DyABQoCAgICAgNDHwAA3A/APIAFBAjYC6A8gAUIANwP4ESABQgA3A4ASIAFCADcDiBIgAUIANwOQEiABQgA3A6gSIAFCADcDoBIgAUKAgICAgIDQx0A3A7ASIAFCADcDmBILIAEtAIAYQQFGBEAgAUGgFWpBAEGAAfwLACABQbgXakEAQckA/AsAAkAgASgCpBYgASgCoBYiBmsiAkEATA0AIAJFDQAgBkEAIAL8CwALAkAgASgCsBYgASgCrBYiBmsiAkEATA0AIAJFDQAgBkEAIAL8CwALIAFCADcDyBYgAUEAOgC8FiABQQA2ArgWIAFCADcD0BYLIANBAWsgA3EiAw0ACwsCQCAALQDp7gVFDQAgAEEBOgCBuwkgAEEAOgDp7gUgAEEBOgDR7AUgAC0A6O4FQQFHDQAgACsD8O4FIha9QgGGQoCAgICAgIBwWgRAIAAQogEhFgsgACAWOQPg7gUgACAWOQPQ6wUgAEEAOgDR7AULIAxBAXFFBEBEAAAAAAAA8D8hFiAAKwPA6wUgACsD0OsFRAAAAAAAAAAAIAAtAOjuBRugIhdEAAAAAAAAAABiBEBEAAAAAAAAJEAgF0QAAAAAAAA0QKMQ3AEhFgsgACAWOQPg6wUgACAWOQPY6wULIARBkAFqJAAgB0EBcQtCAQN/IAAoApDrBSICIAAoApTrBSIDRwRAA0AgACACKAIAQZAfbGooAlxBAnQgAWohASACQQRqIgIgA0cNAAsLIAELCQAgAEHY7AlqC6gCAQl/IAAoApDrBSIEIAAoApTrBSIHRwRAIABB2OwJaiEBA0ACQCAAIAQoAgBBkB9saiIDKAJcIgJBAEwNACADQeAFaiEFQQAhAyACQQFHBEAgAkEBcSEIIAJB/v///wdxIQlBACEGA0AgASAFIANBBXRqIgIrAwA5AwAgASACKwMIOQMIIAEgAisDEDkDECABIAIrAxg5AxggASACKwMgOQMgIAEgAisDKDkDKCABIAIrAzA5AzAgASACKwM4OQM4IANBAmohAyABQUBrIQEgBkECaiIGIAlHDQALIAhFDQELIAEgBSADQQV0aiICKwMAOQMAIAEgAisDCDkDCCABIAIrAxA5AxAgASACKwMYOQMYIAFBIGohAQsgBEEEaiIEIAdHDQALCwuXCgEJfyAAQdjsCWohASAAKAKQ6wUiBCAAKAKU6wUiBkcEQCAAQRBqIQcDQCAHIAQoAgBBkB9saiIAKALYEEEASgRAIABBOGogAEHICGpBiQj8CgAAIABCADcD0AggAEECNgLMCCAAQQA6AMgIIABCADcD2AggAEIANwPoCCAAQoCAgICAgID4PzcD4AggAEIANwPwCCAAQgA3A/gIIABCADcDgAkgAEIANwOQCSAAQoCAgICAgID4PzcDiAkgAEIANwOYCSAAQgA3A6AJIABCADcDqAkgAEIANwO4CSAAQoCAgICAgID4PzcDsAkgAEIANwPACSAAQgA3A8gJIABCADcD0AkgAEIANwPgCSAAQoCAgICAgID4PzcD2AkgAEIANwPoCSAAQgA3A/AJIABCADcD+AkgAEKAgICAgICA+D83A4AKIABCADcDiAogAEIANwOQCiAAQgA3A5gKIABCADcDoAogAEKAgICAgICA+D83A6gKIABCADcDsAogAEIANwO4CiAAQgA3A8AKIABCADcDyAogAEKAgICAgICA+D83A9AKIABCADcD2AogAEIANwPgCiAAQgA3A+gKIABCADcD8AogAEIANwOACyAAQoCAgICAgID4PzcD+AogAEIANwOICyAAQgA3A5ALIABCADcDmAsgAEIANwOoCyAAQoCAgICAgID4PzcDoAsgAEIANwOwCyAAQgA3A7gLIABCADcDwAsgAEIANwPQCyAAQoCAgICAgID4PzcDyAsgAEIANwPYCyAAQgA3A+ALIABCADcD6AsgAEIANwP4CyAAQoCAgICAgID4PzcD8AsgAEIANwOADCAAQgA3A4gMIABCADcDkAwgAEKAgICAgICA+D83A5gMIABCADcDuAwgAEIANwOwDCAAQgA3A6gMIABCADcDoAwgAEKAgICAgICA+D83A8AMIABCADcD4AwgAEIANwPYDCAAQgA3A9AMIABCADcDyAwgAEKAgICAgICA+D83A+gMIABCADcDiA0gAEIANwOADSAAQgA3A/gMIABCADcD8AwgAEKAgICAgICA+D83A5ANIABCADcDsA0gAEIANwOoDSAAQgA3A6ANIABCADcDmA0gAEKAgICAgICA+D83A7gNIABBwA1qQQBBogL8CwAgAEEANgLYECAAQQA6ANAQIABBAToAzBAgAEEANgLIECAAQoCAgICAgICcwAA3A8AQIABCgICAgICAgPg/NwO4ECAAQgA3A7AQIABCgICAgICA0MfAADcDqBAgAEECNgKgECAAQQI2ApgQIABBAToAlBAgAEEANgKQECAAQoCAgICAgICcwAA3A4gQIABCgICAgICAgPg/NwOAECAAQgA3A/gPIABCgICAgICA0MfAADcD8A8gAEECNgLoDwsCQCAAKAJMIgJBAEwNACAAQdAFaiEFQQAhAyACQQFHBEAgAkEBcSEIIAJB/v///wdxIQlBACECA0AgBSADQQV0aiIAIAErAwA5AwAgACABKwMIOQMIIAAgASsDEDkDECAAIAErAxg5AxggACABKwMgOQMgIAAgASsDKDkDKCAAIAErAzA5AzAgACABKwM4OQM4IANBAmohAyABQUBrIQEgAkECaiICIAlHDQALIAhFDQELIAUgA0EFdGoiACABKwMAOQMAIAAgASsDCDkDCCAAIAErAxA5AxAgACABKwMYOQMYIAFBIGohAQsgBEEEaiIEIAZHDQALCwsbACAAKALgyQciAEEANgKQtAIgAEEANgKYzAILjAYBCH8jAEGgE2siDiQAQX8hDAJAIAJBFksNACAAKALgyQciEigCkLQCIhBBD0oNACASQRBqIREgDkEIakEAQfgS/AsAIA5CgICAgICAgPg/NwP4AiAOQQE6AAggDkL/////DzcDAEGAAyEAA0AgACAOaiIMQQA2AhggDEIANwMQIAxCADcDCCAMQgA3AwAgDEIANwMgIAxCADcDKCAMQgA3AzAgDEEANgI4IAxCADcDQCAMQgA3A0ggDEIANwNQIAxBADYCWCAMQgA3A2AgDEIANwNoIAxCADcDcCAMQQA2AnggDEEANgKYASAMQgA3A5ABIAxCADcDiAEgDEIANwOAASAMQQA2ArgBIAxCADcDsAEgDEIANwOoASAMQgA3A6ABIAxCADcDwAEgDEIANwPIASAMQgA3A9ABIAxBADYC2AEgDEIANwPgASAMQgA3A+gBIAxCADcD8AEgDEEANgL4ASAAQYACaiIAQYATRw0ACyAOQoCAgIBwNwOAEyARIBBBoBNsaiINIA5BiBP8CgAAIA0gAjYCBCANIAE2AgBBASACQbgGbCIMKALQGCIAIABBAUwbIg9BA3EhESAMQaASaiEAIA1BEGohAUEAIRBBACEMAkBBASACdEHIwPACcUUEQCAPQfz///8HcSETQQAhAgNAIAEgDEEDdGogACAMQQZ0aisDSDkDACABIAxBAXIiD0EDdGogACAPQQZ0aisDSDkDACABIAxBAnIiD0EDdGogACAPQQZ0aisDSDkDACABIAxBA3IiD0EDdGogACAPQQZ0aisDSDkDACAMQQRqIQwgAkEEaiICIBNHDQALIBFFDQELA0AgASAMQQN0aiAAIAxBBnRqKwNIOQMAIAxBAWohDCAQQQFqIhAgEUcNAAsLIA0gCzYCmBMgDSAKNgKUEyANIAk2ApATIA0gCDYCjBMgDSAHNgKIEyANIAY2AoQTIA0gBTkD+AIgDSAEQQBHOgAJIA0gA0EARzoACCASIBIoApC0AiIMQQFqNgKQtAILIA5BoBNqJAAgDAs6AAJAIAFBAEgNACACQQtLDQAgASAAKALgyQciACgCkLQCTg0AIAAgAUGgE2xqIAJBA3RqIAM5AyALC1UAAkAgAUEASA0AIAJBH0sNACABIAAoAuDJByIAKAKQtAJODQAgAEEQaiABQaATbGoiASACQQN0aiADOQNwIAIgASgC8AJIDQAgASACQQFqNgLwAgsLcAACQCABQQBIDQAgAkE/Sw0AIAEgACgC4MkHIgAoApC0Ak4NACAAQRBqIAFBoBNsaiIAIAJBBXRqIgFBADYCmAMgASAFOQOQAyABIAQ5A4gDIAEgAzkDgAMgAiAAKAKAE0gNACAAIAJBAWo2AoATCws7AAJAIAFBAEgNACACQT9LDQAgASAAKALgyQciACgCkLQCTg0AIAAgAUGgE2xqIAJBBXRqIAM2AqgDCwumAQECf0F/IQYgACgC4MkHIgAoApjMAiIHQT9MBEAgACAHQTBsaiIGQcS0AmpBADYCACAGQby0AmpCgICAgHA3AgAgBkG0tAJqQoCAgIBwNwIAIAZBsLQCaiAFQQBHOgAAIAZBqLQCaiAEOQMAIAZBoLQCaiADNgIAIAZBnLQCaiACNgIAIAZBmLQCaiABNgIAIAAgACgCmMwCIgZBAWo2ApjMAgsgBgsuAAJAIAFBAEgNACABIAAoAuDJByIAKAKYzAJODQAgACABQTBsaiACNgK0tAILC64BAQJ/QX8hByAAKALgyQciACgCmMwCIghBP0wEQCAAIAhBMGxqIgdBxLQCaiAENgIAIAdBwLQCaiADNgIAIAdBvLQCakEANgIAIAdBtLQCakKAgICAcDcCACAHQbC0AmogBkEARzoAACAHQai0AmogBTkDACAHQaC0AmpBfzYCACAHQZy0AmogAjYCACAHQZi0AmogATYCACAAIAAoApjMAiIHQQFqNgKYzAILIAcLOQACQCABQQBIDQAgASAAKALgyQciACgCmMwCTg0AIAAgAUEwbGoiASADNgK8tAIgASACNgK4tAILC5UCAQd/IAAQZyAAKALgyQcQaCAAIAAoAuDJBygCwPgSIgFBAEo6AIX7BwJAIAFBAEwNACAAKAK0yQcgACgCsMkHa0EDdUG1A2wiASAAKAKM+wcgACgCiPsHa0EDdU0NACAAQYj7B2ogARBpCyAAQdD3B2ohBQNAQQAhAQJAIAAtAIX7B0EBRw0AIAAoAuDJByIDKAKIkRMiBkEATA0AIANBiPkSaiEHA0ACQCAHIAFBMGxqIgQoAgggAkcNACAEKwMQRAAAAAAAAAAAYQ0AIAMgBCgCAEGALWxqQcjYB2otAABFDQBBASEBDAILIAFBAWoiASAGRw0AC0EAIQELIAIgBWogAToAACACQQFqIgJBtQNHDQALC4IQAgt/JH4gACgC4MkHIgFBtQM2AqDsAyABQaDMAmohAwNAIAMgAkHYBGxqIgBBADoA0AQgAEKAgICAgICA+D83A8gEIABBADYCwAQgAEKAgICAgICAlMAANwO4BCAAQoCAgICAgICUQDcDsAQgAEEAOgCoBCAAQoCAgICAgID4PzcDoAQgAEEANgKYBCAAQoCAgICAgMCswAA3A5AEIABCgICAgICAwKxANwOIBCAAQQA6AIAEIABCgICAgICAgPg/NwP4AyAAQQA2AvADIABCgICAgICAgPg/NwPoAyAAQgA3A+ADIABBADoA2AMgAEKAgICAgICA+D83A9ADIABBADYCyAMgAEKAgICAgIDAtMAANwPAAyAAQgA3A7gDIABBADoAsAMgAEKAgICAgICA+D83A6gDIABBADYCoAMgAEKAgICAgIDArMAANwOYAyAAQoCAgICAgMCsQDcDkAMgAEEAOgCIAyAAQoCAgICAgID4PzcDgAMgAEEANgL4AiAAQoCAgICAgPCrwAA3A/ACIABCgICAgICA8KtANwPoAiAAQQA6AOACIABCgICAgICAgPg/NwPYAiAAQQA2AtACIABCgICAgICAgKHAADcDyAIgAEIANwPAAiAAQQA6ALgCIABCgICAgICAgPg/NwOwAiAAQQA2AqgCIABCgICAgICAwKzAADcDoAIgAEIANwOYAiAAQQA6AJACIABCgICAgICAgPg/NwOIAiAAQQE2AoACIABCgICAgICA0M/AADcD+AEgAEKAgICAgICAisAANwPwASAAQQA6AOgBIABCgICAgICAgPg/NwPgASAAQQE2AtgBIABCgICAgICAwLTAADcD0AEgAEKas+bMmbPm3D83A8gBIABBADoAwAEgAEKAgICAgICA+D83A7gBIABBADYCsAEgAEKAgICAgICAn8AANwOoASAAQoCAgICAgICfQDcDoAEgAEEAOgCYASAAQoCAgICAgID4PzcDkAEgAEEANgKIASAAQgA3A4ABIABCgICAgICAgK9ANwN4IABBADoAcCAAQoCAgICAgID4PzcDaCAAQQE2AmAgAEKAgICAgICAocAANwNYIABCmrPmzJmz5sw/NwNQIABBADoASCAAQoCAgICAgID4PzcDQCAAQQA2AjggAEKAgICAgICAn8AANwMwIABCgICAgICAgJ9ANwMoIABBADoAICAAQoCAgICAgID4PzcDGCAAQQE2AhAgAEKAgICAgIDi6cAANwMIIABCgICAgICAgJLAADcDACACQQFqIgJBGEcNAAtBACECIAFBADoAoL4DIAFCgICAgICAgPg/NwOYvgMgAUEANgKQvgMgAUKAgICAgIDArMAANwOIvgMgAUIANwOAvgMgAUEAOgD4vQMgAUKAgICAgICA+D83A/C9AyABQQA2Aui9AyABQoCAgICAgMCswAA3A+C9AyABQoCAgICAgMCsQDcD2L0DIAFBADoA0L0DIAFCgICAgICAgPg/NwPIvQMgAUEANgLAvQMgAUKAgICAgICAocAANwO4vQMgAUIANwOwvQMgAUEAOgCovQMgAUKAgICAgICA+D83A6C9AyABQQA2Api9AyABQoCAgICAgMC0wAA3A5C9AyABQoCAgICAgMC0QDcDiL0DIAFBADoAgL0DIAFCgICAgICAgPg/NwP4vAMgAUEANgLwvAMgAUKAgICAgICAocAANwPovAMgAUKAgICAgICAoUA3A+C8AyABQai+A2ohA0HQDy0AACEBQcgPKQMAIQxBwA8pAwAhDUG4DykDACEOQbAPKQMAIQ9B2A8pAwAhEEHgDykDACERQegPKQMAIRJB8A8pAwAhE0H4Dy0AACEEQaAQLQAAIQVBmBApAwAhFEGQECkDACEVQYgQKQMAIRZBgBApAwAhF0GoECkDACEYQbAQKQMAIRlBuBApAwAhGkHAECkDACEbQcgQLQAAIQZB8BAtAAAhB0HoECkDACEcQeAQKQMAIR1B2BApAwAhHkHQECkDACEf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EyAeQQBBkAT8CwAgBUEANgLQFyAFQoCAgICAgID8/wA3A8gXIAVCgICAgICAgPz/ADcDwBcgBUIANwO4FyAFQoCAgICAgID8/wA3A7AXIA5CADcDGCAOQgA3AxAgDkIANwMIIA5CADcDACAFQoCAgICAgICnwAA3A/gXIB1BAEG0DvwLACALQQA7ATAgC0IANwMoIAtCADcDICALQgA3AxggC0IANwMQIAtCADcDCCALQgA3AwAgBUEBOgDqJiAfQQBByQD8CwAgHEEAQcIB/AsAIBRCADcDECAUQgA3AwggFEIANwMAIAxBfzYCGCAMQn83AxAgDEJ/NwMIIAxCfzcDACAFQQA2AsApIAVCgICAgICAgPg/NwO4KSAFQQE2ArQpIBNCADcDCCATQgA3AwAgBUKAgICAgICA+P8ANwPYKSAWQgA3AwggFkIANwMAIAVCgICAgICAgPz/ADcD8CkgG0EAQYAB/AsAIAVBAToAgCsgBUKAgICAgICA/P8ANwP4KiAKQgA3AzAgCkIANwMoIApCADcDICAKQgA3AxggCkIANwMQIApCADcDCCAKQgA3AwAgBUKAgICAgICA+D83A5ArIA1CADcDGCANQgA3AxAgDUIANwMIIA1CADcDACAFQoCAgICAgID4v383A8grIAVCgICAgICAgPi/fzcDwCsgBUEHNgK8KyAFQQE6ALgrIBBCADcDKCAQQgA3AyAgEEIANwMYIBBCADcDECAQQgA3AwggEEIANwMAIAVCgICAgICAgPg/NwOQLCAFQgA3A4gsIAVCgICAgICAgPi/fzcDgCwgD0IANwMoIA9CADcDICAPQgA3AxggD0IANwMQIA9CADcDCCAPQgA3AwAgBUEANgL4LCAFQgA3A/AsIAVCgICAgICAgPg/NwPoLCAFQoCAgICAgID4PzcD4CwgBUIANwPYLCAFQoCAgICAgID4v383A9AsIAVCgICAgICAgITAADcDyCwgBUEANgLELCAFQoCAgICAgNDHQDcDuCwgFSARQYAtbGogBUH8LPwKAAAgBSgChC0hBAwBCyAVIBFBgC1saiADQfws/AoAAAsgFSARQYAtbGoiBiAFQYAtakGcE/wKAAACQCAEQRdPBEAgBkJ/NwOYKSAGQv////8fNwOwKSAGQn83A6gpQX8hAiAGQX82AqApDAELQQEgBEG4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AkAgACgCBCICIAAoAgAiBGsiBkEDdSIDIAFJBEAgACgCCCAEayIFQQN1IAFPBEAgASADa0EDdCIBBEAgAkEAIAH8CwALIAAgASACajYCBA8LIAFBgICAgAJPDQJB/////wEgBUECdSICIAEgASACSRsgBUH4////B08bIgJBgICAgAJPDQMgAkEDdCIFEOsBIgcgBmohAiABIANrQQN0IgEEQCACQQAgAfwLAAsgAiADQQN0ayEDIAYEQCADIAQgBvwKAAALIAAgBSAHajYCCCAAIAEgAmo2AgQgACADNgIAIARFDQEgBBDsAQ8LIAEgA08NACAAIAQgAUEDdGo2AgQLDwsQCwALEH0AC2MAAkAgAUEASA0AIAO9QgGGQv////////9vVg0AIAJBC0sNACABIAAoAuDJByIAKALA+BJODQAgAkEDdCICIAAgAUGALWxqaiADOQPQ2AcgACABQaATbGogAmogAzkDuOwDCwsLAEHYhAJBADYCAAtIAEHYhAIoAgAiAEE/TARAQdiEAiAAQQFqNgIAIABBGGwiAEGg9wFqIAM5AwAgAEGY9wFqIAI5AwAgAEGQ9wFqIAH8BjcDAAsLtgIDBX8BfgJ8QdiEAigCACIBQQBKBEAgACgC4MkHIgNBwAAgASABQcAATxs2ArDrGSADQbDfGWohBANAIAQgAkEYbCIBaiIAIAEpA6D3ATcDECAAIAEpA5j3ATcDCCAAIAEpA5D3ATcDACACQQFqIgIgAygCsOsZIgFIDQALQQEhBSABQQFKBEADQCAEIAVBGGxqIgErAxAhByABKwMIIQggASkDACEGIAUhAQJAA0AgBCABQRhsaiICQRhrIgApAwAgBlcNASACIAApAxA3AxAgAiAAKQMINwMIIAIgACkDADcDACABQQFKIQIgAUEBayEBIAINAAtBACEBCyAEIAFBGGxqIgEgBzkDECABIAg5AwggASAGNwMAIAVBAWoiBSADKAKw6xlIDQALCyADQQA2ArTrGQsLDQAgACAB/AY3A6j7BwsrAQF8AkAgAUEASA0AIAEgACgC4MkHIgAoArjYB04NACAAIAEQcCECCyACC8ICAgN8AX8CQCAALQCcvRRFBEAgACABakGYqRRqLQAAQQFHDQELIAAgAUEDdGpBmOkTaisDAA8LAkAgACABQShsaiIFQcC4BmorAwAiBCAFQbi4BmoiBSsDACIDYQ0AIAAgAUEDdGpBmIkUaisDACECIAUoAhAhAAJAIANEAAAAAAAAAABkRQ0AIABBAUcNAEQAAAAAAAAAAEQAAAAAAADwPyACIAOjENEBIAUrAwggBSsDAKMQ0QGjIgIgAkQAAAAAAADwP2QbIAJEAAAAAAAAAABjGw8LRAAAAAAAAAAARAAAAAAAAPA/IAIgA6EgBCADoaMiAiACRAAAAAAAAPA/ZBsgAkQAAAAAAAAAAGMbIQIgAEECRw0AIAUrAxgiA0QAAAAAAAAAAGRFDQAgAkQAAAAAAADwPyADoxDcASECCyACC7gBAgF8An8CQCABQQBIDQAgASAAKALgyQciACgCwPgSTg0AIAAgAUGALWxqIgRBwNgHaiIBQQMgAkEAIAJBAEobIgIgAkEDThtBB3RqQaATaiECAkAgBC0AydgHQQFHDQAgACgCCEECSA0AIAEoAgQiBEEWSw0AQQEgBHRB58KAAnFFDQAgACgCwOsZIQULIAIgBUEDdGorAwAiAyADIAErA7gpIgOiIANEAAAAAAAA8D9hGyEDCyADCzMBAXwCQCABQQBIDQAgASAAKALgyQciACgCwPgSTg0AIAAgAUGALWxqKwOgggghAgsgAgszAQF/AkAgAUEASA0AIAEgACgC4MkHIgAoAsD4Ek4NACAAIAFBgC1sai0AwIMIIQILIAILmgMBBHwCfCAAKALgyQchAAJAIAFBAEgNACACQQtLDQAgASAAKALA+BJODQAgACABQYAtbGoiAEHA2AdqIQEgACgCrP8HIAJ2QQFxBEAgASACQQN0aisDmCgMAgsCQCABKAIEQbgGbCIAKALQGCACTARAIAEgAkEDdGorAxAhA0EAIQFEAAAAAAAA8D8hBUQAAAAAAADwPyEGDAELIABBoBJqIAJBBnRqIgArA0AiBSAAKwM4IgRhDQEgASACQQN0aisDECEDIABBMGoiAigCJCEBIAIrAzAhBiAERAAAAAAAAAAAZEUNACABQQFHDQBEAAAAAAAAAABEAAAAAAAA8D8gAyAEoxDRASAFIASjENEBoyIDIANEAAAAAAAA8D9kGyADRAAAAAAAAAAAYxshAwwBC0QAAAAAAAAAAEQAAAAAAADwPyADIAShIAUgBKGjIgMgA0QAAAAAAADwP2QbIANEAAAAAAAAAABjGyEDIAFBAkcNACAGRAAAAAAAAAAAZEUNACADRAAAAAAAAPA/IAajENwBDAELIAMLCzMBAXwCQCABQQBIDQAgASAAKALgyQciACgCwPgSTg0AIAAgAUGALWxqKwPQgQghAgsgAgvcAQIDfwF+IAAoAuDJByIAKAKg3RkiAkH/A0wEQCAB/AYhBSAAIAJBAWo2AqDdGSAAQaC9GGohBAJAIAJBAEwNAANAIAQgAkEobGoiAEEoayIDKQMAIAVXDQEgACADKQMgNwMgIAAgAykDGDcDGCAAIAMpAxA3AxAgACADKQMINwMIIAAgAykDADcDACACQQFKIQAgAkEBayECIAANAAtBACECCyAEIAJBKGxqIgBCfzcDICAAQgA3AxggAEKAgICAgICAp8AANwMQIABChYCAgHA3AwggACAFNwMACwvcAQIDfwF+IAAoAuDJByIAKAKg3RkiAkH/A0wEQCAB/AYhBSAAIAJBAWo2AqDdGSAAQaC9GGohBAJAIAJBAEwNAANAIAQgAkEobGoiAEEoayIDKQMAIAVXDQEgACADKQMgNwMgIAAgAykDGDcDGCAAIAMpAxA3AxAgACADKQMINwMIIAAgAykDADcDACACQQFKIQAgAkEBayECIAANAAtBACECCyAEIAJBKGxqIgBCfzcDICAAQgA3AxggAEKAgICAgICAp8AANwMQIABChoCAgHA3AwggACAFNwMACwtTAQF+IAG9IgJCAX1C/v///////wdWIAJCAFMgAkL///////////8Ag0KAgICAgICACH1C/////////+//AFZycUUEQCAAKALgyQcgATkDoIQbCwuWIQAgAEIANwNAIABBAjYCPCAAQQA6ADggAEEBOgA0IABBADYCMCAAQoCAgICAgICcwAA3AyggAEKAgICAgICA+D83AyAgAEIANwMYIABCgICAgICA0MfAADcDECAAQQI2AgggAEEAOgAAIABCADcDSCAAQgA3A1ggAEKAgICAgICA+D83A1AgAEIANwNgIABCADcDaCAAQgA3A3AgAEKAgICAgICA+D83A3ggAEIANwOYASAAQgA3A5ABIABCADcDiAEgAEIANwOAASAAQoCAgICAgID4PzcDoAEgAEIANwOoASAAQgA3A7ABIABCADcDuAEgAEIANwPAASAAQoCAgICAgID4PzcDyAEgAEIANwPQASAAQgA3A9gBIABCADcD4AEgAEIANwPoASAAQoCAgICAgID4PzcD8AEgAEIANwP4ASAAQgA3A4ACIABCADcDiAIgAEIANwOQAiAAQgA3A6ACIABCgICAgICAgPg/NwOYAiAAQgA3A6gCIABCADcDsAIgAEIANwO4AiAAQgA3A8gCIABCgICAgICAgPg/NwPAAiAAQgA3A9ACIABCADcD2AIgAEIANwPgAiAAQgA3A/ACIABCgICAgICAgPg/NwPoAiAAQgA3A/gCIABCADcDgAMgAEIANwOIAyAAQgA3A5gDIABCgICAgICAgPg/NwOQAyAAQgA3A6ADIABCADcDqAMgAEIANwOwAyAAQoCAgICAgID4PzcDuAMgAEIANwPYAyAAQgA3A9ADIABCADcDyAMgAEIANwPAAyAAQoCAgICAgID4PzcD4AMgAEIANwOABCAAQgA3A/gDIABCADcD8AMgAEIANwPoAyAAQoCAgICAgID4PzcDiAQgAEIANwOoBCAAQgA3A6AEIABCADcDmAQgAEIANwOQBCAAQoCAgICAgID4PzcDsAQgAEIANwPQBCAAQgA3A8gEIABCADcDwAQgAEIANwO4BCAAQoCAgICAgID4PzcD2AQgAEIANwP4BCAAQgA3A/AEIABCADcD6AQgAEIANwPgBCAAQoCAgICAgID4PzcDgAUgAEIANwOgBSAAQgA3A5gFIABCADcDkAUgAEIANwOIBSAAQoCAgICAgID4PzcDqAUgAEGwBWpBAEGiAvwLACAAQgA3A9AIIABBAjYCzAggAEEAOgDICCAAQQA6AMAIIABBAToAvAggAEEANgK4CCAAQoCAgICAgICcwAA3A7AIIABCgICAgICAgPg/NwOoCCAAQgA3A6AIIABCgICAgICA0MfAADcDmAggAEECNgKQCCAAQQI2AogIIABBAToAhAggAEEANgKACCAAQoCAgICAgICcwAA3A/gHIABCgICAgICAgPg/NwPwByAAQgA3A+gHIABCgICAgICA0MfAADcD4AcgAEECNgLYByAAQgA3A9gIIABCADcD6AggAEKAgICAgICA+D83A+AIIABCADcD8AggAEIANwP4CCAAQgA3A4AJIABCgICAgICAgPg/NwOICSAAQgA3A5AJIABCADcDmAkgAEIANwOgCSAAQgA3A6gJIABCgICAgICAgPg/NwOwCSAAQgA3A7gJIABCADcDwAkgAEIANwPICSAAQgA3A9AJIABCgICAgICAgPg/NwPYCSAAQgA3A+AJIABCADcD6AkgAEIANwPwCSAAQgA3A/gJIABCADcDiAogAEKAgICAgICA+D83A4AKIABCADcDkAogAEIANwOYCiAAQgA3A6AKIABCADcDsAogAEKAgICAgICA+D83A6gKIABCADcDuAogAEIANwPACiAAQgA3A8gKIABCADcD2AogAEKAgICAgICA+D83A9AKIABCADcD4AogAEIANwPoCiAAQgA3A/AKIABCADcDgAsgAEKAgICAgICA+D83A/gKIABCADcDiAsgAEIANwOQCyAAQgA3A5gLIABCgICAgICAgPg/NwOgCyAAQgA3A8ALIABCADcDuAsgAEIANwOwCyAAQgA3A6gLIABCgICAgICAgPg/NwPICyAAQgA3A+gLIABCADcD4AsgAEIANwPYCyAAQgA3A9ALIABCgICAgICAgPg/NwPwCyAAQgA3A5AMIABCADcDiAwgAEIANwOADCAAQgA3A/gLIABCgICAgICAgPg/NwOYDCAAQgA3A7gMIABCADcDsAwgAEIANwOoDCAAQgA3A6AMIABCgICAgICAgPg/NwPADCAAQgA3A+AMIABCADcD2AwgAEIANwPQDCAAQgA3A8gMIABCgICAgICAgPg/NwPoDCAAQgA3A4gNIABCADcDgA0gAEIANwP4DCAAQgA3A/AMIABCgICAgICAgPg/NwOQDSAAQgA3A7ANIABCADcDqA0gAEIANwOgDSAAQgA3A5gNIABCgICAgICAgPg/NwO4DSAAQcANakEAQaIC/AsAIABCgICAgICAgPg/NwOoESAAQoCAgIBwNwOgESAAQoCAgICAgPi6wAA3A5gRIABCgICAgICAgIjAADcDkBEgAEKAgICAgICAjEA3A4gRIABCADcDgBEgAEKAgICAgICAnEA3A/gQIABBAToA8BAgAEKAgICAgIDApMAANwPoECAAQQA7AeAQIABBADYC2BAgAEEAOgDQECAAQQE6AMwQIABBADYCyBAgAEKAgICAgICAnMAANwPAECAAQoCAgICAgID4PzcDuBAgAEIANwOwECAAQoCAgICAgNDHwAA3A6gQIABBAjYCoBAgAEECNgKYECAAQQE6AJQQIABBADYCkBAgAEKAgICAgICAnMAANwOIECAAQoCAgICAgID4PzcDgBAgAEIANwP4DyAAQoCAgICAgNDHwAA3A/APIABBAjYC6A8gAEIANwPIESAAQgA3A8ARIABCADcDuBEgAEIANwOwESAAQQc2AtARIABCgICAgICAgPi/fzcD4BEgAEKAgICAgICA+L9/NwPYESAAQegRakEAQcgA/AsAIABCADcD6BMgAEKAgICAgIDArMAANwO4EyAAQgA3A7ATIABCgICAgICAwKzAADcDqBMgAEIANwOgEyAAQoCAgICAgID4PzcDmBMgAEEBOgCQEyAAQgA3A4gTIABBADYCgBMgAEIANwP4EiAAQQA6APASIABCgICAgICAgPg/NwPoEiAAQoCAgICAgID4PzcD4BIgAEKAgICAgICA+D83A9gSIABCgICAgICAgPg/NwPQEiAAQgA3A8gSIABCgICAgICAgPi/fzcDwBIgAEKAgICAgICA+L9/NwO4EiAAQoCAgICAgNDHQDcDsBIgAEEANgLgEyAAQgA3A9gTIABCADcD0BMgAEIANwPIEyAAQgA3A8ATIABCgICAgICAwKzAADcDmBQgAEIANwOQFCAAQoCAgICAgMCswAA3A4gUIABCADcDgBQgAEKAgICAgICA+D83A/gTIABBAToA8BMgAEIANwOgFCAAQgA3A6gUIABCADcDsBQgAEKAgICAgICA+D83A9gUIABCgICAgICAgKTAADcD0BQgAEIANwPIFCAAQoCAgICAgID4PzcDwBQgAEKAgICAgIDc88AANwO4FCAAQgA3A/gUIABCADcD8BQgAEIANwPoFCAAQgA3A+AUIABBADoAxBYgAEEBOgCAFSAAQoCAgICAgID4v383A4gVIABCgICAgICAgPi/fzcDkBUgAEKAgICAgICA+L9/NwOYFSAAQQA2AsAWIABBBzYChBUgAEGgFWpBAEGdAfwLACAAQgA3A9AWIABCADcDyBYgAEIANwPgFiAAQoCAgICAgID4PzcD2BYgAEIANwPoFiAAQgA3A5AXIABCgICAgICAgPg/NwOIFyAAQgA3A4AXIABCgICAgICAgPg/NwP4FiAAQoCAgICAgID4PzcD8BYgAEIANwOYFyAAQgA3A6AXIABCADcDmBggAEEAOgCQGCAAQgA3A4gYIABCgICAgICAgPg/NwOwFyAAQoCAgICAgID4PzcDqBcgAEG4F2pBAEHKAPwLACAAQgA3A9gYIABCgICAgICAgPg/NwPQGCAAQX82AsgYIABCADcDwBggAEKAgICAcDcCtBggAEEAOwGwGCAAQoCAgICAgICEwAA3A6gYIABCgICAgICAgPi/fzcDoBggAEIANwPgGCAAQgA3A+gYIABCADcD8BggAEIANwOQGSAAQoCAgICAgID4v383A4gZIABCgICAgICAgPi/fzcDgBkgAEEHNgL8GCAAQQE6APgYIABCADcDmBkgAEIANwOgGSAAQgA3A6gZIABCADcDsBkgAEIANwO4GSAAQoCAgICAgID4PzcD0BkgAEIANwPIGSAAQoCAgICAgID4v383A8AZIABCADcD2BkgAEIANwPgGSAAQgA3A+gZIABCADcD8BkgAEEANgKEGiAAQX42ArAaIABCgICAgICAgPg/NwOoGiAAQoCAgICAgID4PzcDoBogAEIANwOYGiAAQoCAgICAgID4v383A5AaIABCgICAgICAgITAADcDiBogAEEAOgCAGiAAQoCAgICAgNDHQDcD+BkgAEIANwO4GiAAQgA3A8AaIABCgICAgICAgPg/NwOAGyAAQQA2AvgaIABC/////w83A/AaIABCADcD6BogAEIANwLcGiAAQQA6ANgaIABCADcD0BogAEKAgICAgICA+L9/NwPIGiAAQgA3A6AbIABCADcDmBsgAEIANwOQGyAAQgA3A4gbIABBAToAqBsgAEKAgICAgICA+L9/NwOwGyAAQoCAgICAgID4v383A7gbIABBBzYCrBsgAEIANwPAGyAAQgA3A8gbIABCADcD0BsgAEIANwPYGyAAQgA3A+AbIABCADcD6BsgAEKAgICAgICA+D83A4AcIABCADcD+BsgAEKAgICAgICA+L9/NwPwGyAAQgA3A6AcIABCADcDmBwgAEIANwOQHCAAQgA3A4gcIABCgICAgICAgPg/NwPYHCAAQoCAgICAgID4PzcD0BwgAEIANwPIHCAAQoCAgICAgID4v383A8AcIABCgICAgICAgITAADcDuBwgAEEANgK0HCAAQQA6ALAcIABCgICAgICA0MdANwOoHCAAQgA3A/AcIABCADcD6BwgAEIANwPgHCAAQoCAgICAgID4PzcDmB0gAEF/NgKQHSAAQoCAgICAgID4PzcDiB0gAEKAgICAgICA+D83A4AdIABCgICAgICAgPg/NwP4HCAAQgA3A7gdIABCADcDsB0gAEIANwOoHSAAQgA3A6AdIABCgICAgICAgPi/fzcD0B0gAEKAgICAgICA+L9/NwPIHSAAQQc2AsQdIABBAToAwB0gAEIANwOAHiAAQgA3A/gdIABCADcD8B0gAEIANwPoHSAAQgA3A+AdIABCADcD2B0gAEKAgICAgICA+D83A5geIABCADcDkB4gAEKAgICAgICA+L9/NwOIHiAAQgA3A7geIABCADcDsB4gAEIANwOoHiAAQgA3A6AeIABBADsBiB8gAEIANwOAHyAAQQA6APgeIABCgICAgICAgPg/NwPwHiAAQoCAgICAgID4PzcD6B4gAEIANwPgHiAAQoCAgICAgID4v383A9geIABCgICAgICAgITAADcD0B4gAEEANgLMHiAAQQA6AMgeIABCgICAgICA0MdANwPAHguiBgILfwF8An9BACAAKAKQ6wUiAyAAKAKU6wUiBUYiCg0AGiAAQRBqIQYgAyECAn8DQAJAIAYgAigCAEGQH2xqIgEtAABBAUcNACABLQDgEEEBRw0AIAEtAOEQQQFHDQAgASgCCCIEQQhLDQBBASAEdEGmAnFFDQBBASABLQCJH0EBRw0CGgsgAkEEaiICIAVHDQALQQALIQcgAyECA0ACQCAGIAIoAgBBkB9sIgRqIgEtAABBAUcNACABLQCQGEEBRw0AIAEoAggiAUEISw0AQQEgAXRBpgJxRQ0AQQEgACAEakHBGGotAABBAUcNAhoLIAJBBGoiAiAFRw0AC0EACyELIAAoApToCQRAIAAoApizCUEARyEJCyAAKALougkhBAJ/QQAgCg0AGiAAQRBqIQYDQAJAIAYgAygCAEGQH2wiAWoiAi0AAEEBRw0AIAItAJAYQQFHDQAgAigCCCICQQhLDQBBASACdEGmAnFFDQAgACABakHBGGotAABFDQBBAQwCCyADQQRqIgMgBUcNAAtBAAshAiAAKAL0ugkhAQJAIARFDQAgACsDACEMQcACIQgCQAJAIARBAmsOAgABAgtBBCABQQAgAUEAShsiBSAFQQROG0ECdCgC0KsBQQBBAUECIAxEAAAAAABq+EBlGyAMRAAAAAAAauhAZRt0IQgMAQtBgBJBgCRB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IAAgATYC6AEgACgC7AEaIAEQ7AELIAAoAtgBIgEEQCAAIAE2AtwBIAAoAuABGiABEOwBCyAAKALMASIBBEAgACABNgLQASAAKALUARogARDsAQsgACgCwAEiAQRAIAAgATYCxAEgACgCyAEaIAEQ7AELIAAoArQBIgEEQCAAIAE2ArgBIAAoArwBGiABEOwBCyAAKAKoASIBBEAgACABNgKsASAAKAKwARogARDsAQsgACgCnAEiAQRAIAAgATYCoAEgACgCpAEaIAEQ7AELIAAoApABIgEEQCAAIAE2ApQBIAAoApgBGiABEOwBCyAAKAKEASIBBEAgACABNgKIASAAKAKMARogARDsAQsgACgCeCIBBEAgACABNgJ8IAAoAoABGiABEOwBCyAAKAJsIgEEQCAAIAE2AnAgACgCdBogARDsAQsgACgCYCIBBEAgACABNgJkIAAoAmgaIAEQ7AELIAAoAlQiAQRAIAAgATYCWCAAKAJcGiABEOwBCyAAKAJIIgEEQCAAIAE2AkwgACgCUBogARDsAQsgACgCPCIBBEAgACABNgJAIAAoAkQaIAEQ7AELIAAoAjAiAQRAIAAgATYCNCAAKAI4GiABEOwBCyAAKAIkIgEEQCAAIAE2AiggACgCLBogARDsAQsgACgCGCIBBEAgACABNgIcIAAoAiAaIAEQ7AELIAAL/AIBAX8gACgCpAEiAQRAIAAgATYCqAEgACgCrAEaIAEQ7AELIAAoApABIgEEQCAAIAE2ApQBIAAoApgBGiABEOwBCyAAKAKEASIBBEAgACABNgKIASAAKAKMARogARDsAQsgACgCeCIBBEAgACABNgJ8IAAoAoABGiABEOwBCyAAKAJsIgEEQCAAIAE2AnAgACgCdBogARDsAQsgACgCYCIBBEAgACABNgJkIAAoAmgaIAEQ7AELIAAoAlQiAQRAIAAgATYCWCAAKAJcGiABEOwBCyAAKAJIIgEEQCAAIAE2AkwgACgCUBogARDsAQsgACgCPCIBBEAgACABNgJAIAAoAkQaIAEQ7AELIAAoAjAiAQRAIAAgATYCNCAAKAI4GiABEOwBCyAAKAIkIgEEQCAAIAE2AiggACgCLBogARDsAQsgACgCGCIBBEAgACABNgIcIAAoAiAaIAEQ7AELIAAoAgwiAQRAIAAgATYCECAAKAIUGiAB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ASAAKAK8ARogARDsAQsgACgCqAEiAQRAIAAgATYCrAEgACgCsAEaIAEQ7AELIAAoApwBIgEEQCAAIAE2AqABIAAoAqQBGiABEOwBCyAAKAKQASIBBEAgACABNgKUASAAKAKYARogARDsAQsgACgChAEiAQRAIAAgATYCiAEgACgCjAEaIAEQ7AELIAAoAngiAQRAIAAgATYCfCAAKAKAARogARDsAQsgACgCbCIBBEAgACABNgJwIAAoAnQaIAEQ7AELIAAoAlwiAQRAIAAgATYCYCAAKAJkGiABEOwBCyAAKAJQIgEEQCAAIAE2AlQgACgCWBogARDsAQsgACgCRCIBBEAgACABNgJIIAAoAkwaIAEQ7AELIAAL1QMBAX8gACgCqBIiAQRAIAAgATYCrBIgACgCsBIaIAEQ7AELIAAoArQBIgEEQCAAIAE2ArgBIAAoArwBGiABEOwBCyAAKAKoASIBBEAgACABNgKsASAAKAKwARogARDsAQsgACgClAEiAQRAIAAgATYCmAEgACgCnAEaIAEQ7AELIAAoAogBIgEEQCAAIAE2AowBIAAoApABGiABEOwBCyAAKAJ8IgEEQCAAIAE2AoABIAAoAoQBGiABEOwBCyAAKAJwIgEEQCAAIAE2AnQgACgCeBogARDsAQsgACgCZCIBBEAgACABNgJoIAAoAmwaIAEQ7AELIAAoAlgiAQRAIAAgATYCXCAAKAJgGiABEOwBCyAAKAJMIgEEQCAAIAE2AlAgACgCVBogARDsAQsgACgCQCIBBEAgACABNgJEIAAoAkgaIAEQ7AELIAAoAjQiAQRAIAAgATYCOCAAKAI8GiABEOwBCyAAKAIoIgEEQCAAIAE2AiwgACgCMBogARDsAQsgACgCHCIBBEAgACABNgIgIAAoAiQaIAEQ7AELIAAoAhAiAQRAIAAgATYCFCAAKAIYGiABEOwBCyAAKAIEIgEEQCAAIAE2AgggACgCDBogARDsAQsLyQIBB38gACgCCCECIABBADYCCCAAKAIEIQMgACgCACEEIABCADcCACAAKAIMIQYgACgCECEHIABCADcCDCAAKAIUIQggAEEANgIUIAAgASgCADYCACAAIAEoAgQ2AgQgACABKAIINgIIIAFBADYCCCABQgA3AgAgACgCDCIFBEAgACAFNgIQIAAoAhQaIAUQ7AEgAEEANgIUIABCADcCDAsgACABKAIMNgIMIAAgASgCEDYCECAAIAEoAhQ2AhQgAUEANgIUIAFCADcCDAJAIAEoAgAiAEUEQCABIAI2AgggASADNgIEIAEgBDYCAAwBCyABIAA2AgQgASgCCBogABDsASABIAI2AgggASADNgIEIAEgBDYCACABKAIMIgBFDQAgASAANgIQIAEoAhQaIAAQ7AELIAEgCDYCFCABIAc2AhAgASAGNgIMC4wPAQF/IABCADcDcCAAQgA3A2ggAEIANwNgIABCADcDWCAAQgA3A4ABIABCADcDiAEgAEIANwOQASAAQgA3A5gBIABCADcDqAEgAEIANwOwASAAQgA3A7gBIABCADcDwAEgAEIANwPQASAAQgA3A9gBIABCADcD4AEgAEIANwPoASAAQgA3A5ACIABCADcDiAIgAEIANwOAAiAAQgA3A/gBIABCADcDuAIgAEIANwOwAiAAQgA3A6gCIABCADcDoAIjAEEgayIBIAAoAkg2AhggASAAKQNANwMQIABBADYCTCAAQoCAgICAgID4PzcDwAIgAEKAgICAgICA+D83A5gCIABCgICAgICAgPg/NwPwASAAQoCAgICAgID4PzcDyAEgAEKAgICAgICA+D83A6ABIABCgICAgICAgPg/NwN4IABCgICAgICAgPg/NwNQIABCADcDyAIgAEIANwPQAiAAQgA3A9gCIABCADcD4AIgAEKAgICAgICA+D83A+gCIABCADcD8AIgAEIANwP4AiAAQgA3A4ADIABCADcDiAMgAEIANwOYAyAAQoCAgICAgID4PzcDkAMgAEIANwOgAyAAQgA3A6gDIABCADcDsAMgAEIANwPAAyAAQoCAgICAgID4PzcDuAMgAEIANwPIAyAAQgA3A9ADIABCADcD2AMgAEIANwPoAyAAQoCAgICAgID4PzcD4AMgAEIANwPwAyAAQgA3A/gDIABCADcDgAQgAEIANwOQBCAAQoCAgICAgID4PzcDiAQgAEIANwOYBCAAQgA3A6AEIABCADcDqAQgAEKAgICAgICA+D83A7AEIABCADcD0AQgAEIANwPIBCAAQgA3A8AEIABCADcDuAQgAEKAgICAgICA+D83A9gEIABCADcD+AQgAEIANwPwBCAAQgA3A+gEIABCADcD4AQgAEKAgICAgICA+D83A4AFIABCADcDoAUgAEIANwOYBSAAQgA3A5AFIABCADcDiAUgAEKAgICAgICA+D83A6gFIABBsAVqQQBBogL8CwAgAEEAOgDACCAAQQE6ALwIIABBADYCuAggAEKAgICAgICAnMAANwOwCCAAQoCAgICAgID4PzcDqAggAEIANwOgCCAAQoCAgICAgNDHwAA3A5gIIABBAjYCkAggAEECNgKICCAAQQE6AIQIIABBADYCgAggAEKAgICAgICAnMAANwP4ByAAQoCAgICAgID4PzcD8AcgAEIANwPoByAAQoCAgICAgNDHwAA3A+AHIABBAjYC2AcgACgC2BBBAEoEQCAAQgA3A4AJIABCADcD+AggAEIANwPwCCAAQgA3A+gIIABCADcDkAkgAEIANwOYCSAAQgA3A6AJIABCADcDqAkgAEIANwO4CSAAQgA3A8AJIABCADcDyAkgAEIANwPQCSAAQgA3A+AJIABCADcD6AkgAEIANwPwCSAAQgA3A/gJIABCADcDoAogAEIANwOYCiAAQgA3A5AKIABCADcDiAogAEIANwPICiAAQgA3A8AKIABCADcDuAogAEIANwOwCiABIAAoAtgINgIIIAEgACkD0Ag3AwAgAEEANgLcCCAAQoCAgICAgID4PzcD0AogAEKAgICAgICA+D83A6gKIABCgICAgICAgPg/NwOACiAAQoCAgICAgID4PzcD2AkgAEKAgICAgICA+D83A7AJIABCgICAgICAgPg/NwOICSAAQoCAgICAgID4PzcD4AggAEIANwPYCiAAQgA3A+AKIABCADcD6AogAEIANwPwCiAAQoCAgICAgID4PzcD+AogAEIANwOACyAAQgA3A4gLIABCADcDkAsgAEIANwOYCyAAQgA3A6gLIABCgICAgICAgPg/NwOgCyAAQgA3A7ALIABCADcDuAsgAEIANwPACyAAQgA3A9ALIABCgICAgICAgPg/NwPICyAAQgA3A9gLIABCADcD4AsgAEIANwPoCyAAQgA3A/gLIABCgICAgICAgPg/NwPwCyAAQgA3A4AMIABCADcDiAwgAEIANwOQDCAAQgA3A6AMIABCgICAgICAgPg/NwOYDCAAQgA3A6gMIABCADcDsAwgAEIANwO4DCAAQoCAgICAgID4PzcDwAwgAEIANwPgDCAAQgA3A9gMIABCADcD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AlggAyABEOsBIgI2AmAgAyABIAJqIgg2AmggCUUEQCACQQAgAfwLAAsgAyAINgJkIAMgARDrASICNgJsIAMgASACaiIINgJ0IAlFBEAgAkEAIAH8CwALIAMgCDYCcCADIAEQ6wEiAjYCeCADIAEgAmoiCDYCgAEgCUUEQCACQQAgAfwLAAsgAyAINgJ8IAMgARDrASICNgKEASADIAEgAmoiCDYCjAEgCUUEQCACQQAgAfwLAAsgAyAINgKIAQsgA0EANgKYASADQgA3A5ABAkAgAygCECIMRQRAIANCADcCxAEgA0IANwK8ASADQgA3ArQBIANCADcCrAEgA0IANwKkASADQgA3ApwBDAELIAxBgICAgAFPDQIgAyAMQQR0IgEQ6wEiCTYCkAEgAyABIAlqIgI2ApgBIAFFIghFBEAgCUEAIAH8CwALIAMgAjYClAEgAyABEOsBIgk2ApwBIAMgASAJaiICNgKkASAIRQRAIAlBACAB/AsACyADIAI2AqABIAMgDEEDdCIBEOsBIgk2AqgBIAMgASAJaiICNgKwASABRSIIRQRAIAlBACAB/AsACyADIAI2AqwBIAMgARDrASIJNgK0ASADIAEgCWoiAjYCvAEgCEUEQCAJQQAgAfwLAAsgA0EANgLIASADQgA3A8ABIAMgAjYCuAEgDEGAgIAgTw0DIAMgDEEGdCIJEOsBIgE2AsABIAMgASAJaiIINgLIASAJQUBqIg5BBnZBAWpBA3EiAgRAQQAhCQNAIAFCADcDCCABQoCAgICAgID4PzcDACABQgA3AxAgAUIANwMYIAFCADcDICABQgA3AyggAUIANwM4IAFCgICAgICAgPg/NwMwIAFBQGshASAJQQFqIgkgAkcNAAsLIA5BwAFPBEADQCABQgA3AwggAUKAgICAgICA+D83AwAgAUIANwMQIAFCADcDGCABQgA3AyAgAUIANwMoIAFCADcDSCABQoCAgICAgID4PzcDQCABQgA3AzggAUKAgICAgICA+D83AzAgAUIANwNQIAFCADcDWCABQgA3A2AgAUIANwNoIAFCgICAgICAgPg/NwOAASABQgA3A3ggAUKAgICAgICA+D83A3AgAUIANwOIASABQgA3A5ABIAFCADcDmAEgAUIANwOgASABQgA3A6gBIAFCgICAgICAgPg/NwPAASABQgA3A7gBIAFCgICAgICAgPg/NwOwASABQgA3A8gBIAFCADcD0AEgAUIANwPYASABQgA3A+ABIAFCADcD6AEgAUIANwP4ASABQoCAgICAgID4PzcD8AEgAUGAAmoiASAIRw0ACwsgAyAINgLEAQsgA0EANgLUASADQgA3AswBAkAgAygCDCIBRQRAIANCADcD6AEgA0IANwPgASADQgA3A9gBDAELIAFBgICAgAJPDQEgAyABQQN0IgkQ6wEiAjYCzAEgAyACIAlqIgg2AtQBIAkEQCACQQAgCfwLAAsgAyAINgLQASADIAFBH2pBBXYiAkEDdCIBEOsBIgk2AtgBIAMgASAJaiIINgLgASABRSIORQRAIAlBACAB/AsACyADQQA2AuwBIANCADcC5AEgAyAINgLcASACRQ0AIAMgARDrASIJNgLkASADIAEgCWoiAjYC7AEgDkUEQCAJQQAgAfwLAAsgAyACNgLoAQsgA0HwAWpBAEHhAfwLACADQZADaiECIANB1AJqIQhB2AMhCQNAIAMgCWoiAUIANwPAASABQQI2AnggAUKAgICAgICAhMAANwNwIAFCgICAgICAgIBANwNoIAFBAToAZCABQQA2AmAgAUKAgICAgICAnMAANwNYIAFCgICAgICAgPg/NwNQIAFCADcDSCABQoCAgICAgNDHwAA3A0AgAUECNgI4IAFBAToANCABQQA2AjAgAUKAgICAgICAnMAANwMoIAFCgICAgICAgPg/NwMgIAFCADcDGCABQoCAgICAgNDHwAA3AxAgAUECNgIIIAFBADoAACABQgA3A8gBIAFCADcD0AEgAUIANwPYASABQgA3ArQBIAFCADcCrAEgAUIANwKkASABQgA3ApwBIAFCADcClAEgAUIANwKMASABQgA3AoQBIAFCADcCfCABQQA2AuwBIAFCgICAgICA0MdANwOgAiABQoCAgICAgID4v383A5gCIAFCgICAgICAgPg/NwOQAiABQoCAgICAgID4PzcDiAIgAUIANwOAAiABQoCAgICAgID4v383A/gBIAFCgICAgICAgITAADcD8AEgAUEAOgDoASABQoCAgICAgNDHQDcD4AEgCUGoAmoiCUGYO0cNAAsgA0IANwOAXEEAIQEgA0GYO2pBAEHkIPwLACADQfzLAGohDiADQfw7aiEGIAoEQANAIAG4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Ig1FDQAgAUEAIA38CwALIAJB/wNNBEAgBCgC/AYhAUGABCACayICBEAgAUEAIAL8CwALIAEgAmoMAgsgBCgC+AZBgARqDAELIAEEQCAEIAE2AvwGIAEQ7AFBACECCyAEQf////8HQYAEIAJBAXQiASABQYAETRsgAkH/////A08bIgIQ6wEiATYC+AYgBCABIAJqNgKAByABQQBBgAT8CwAgAUGABGoLNgL8BiAEAn8gBCgCjAciAiAEKAKEByIBa0GABE8EQCAEKAKIByINIAFrIQICQCABIA1GDQBBgAQgAiACQYAETxsiDUUNACABQQAgDfwLAAsgAkH/A00EQCAEKAKIByEBQYAEIAJrIgIEQCABQQAgAvwLAAsgASACagwCCyAEKAKEB0GABGoMAQsgAQRAIAQgATYCiAcgARDsAUEAIQILIARB/////wdBgAQgAkEBdCIBIAFBgARNGyACQf////8DTxsiAhDrASIBNgKEByAEIAEgAmo2AowHIAFBAEGABPwLACABQYAEags2AogHIAQoAiAhASAHQgA3AwAgECABIAcQHiAEKAIgIQEgB0IANwMIIAdCgICAgICAgPg/NwMAIAdCADcDECAHQgA3AxggB0IANwMgIAdCADcDKCAHQgA3AzggB0KAgICAgICA+D83AzAgCyABIAcQkwEgESAEKAIUEGlBACEBIARB0AdqIQ8gBEQAAAAAAAAQQCAEKAIUIgJBAEwEfEQAAAAAAAAAAAUDQCABuEQYLURU+yEZQKIgArejENIBIRMgBCgC9AUgAUEDdGpEAAAAAAAA4D8gE0QAAAAAAADgP6KhIhM5AwAgFSAToCEVIBQgEyAToqAhFCABQQFqIgEgBCgCFCICSA0ACyAVIBWiC6M5A8AHIAREAAAAAAAAAEAgFCACt6KjOQPIB0EAIQJBACENA0AgBCgCICELIAdCADcDACAPIA1BuBJsaiIBQQRqIAsgBxAeIAQoAiAhCyAHQgA3AwAgAUEQaiALIAcQHiAEKAIYIQsgB0IANwMAIAFBHGogCyAHEB4gBCgCICELIAdBfzYCACABQShqIAsgBxCZASAEKAIYIQsgB0F/NgIAIAFBNGogCyAHEJkBIAQoAhghCyAHQgA3AwAgAUFAayALIAcQHiAEKAIYIQsgB0IANwMAIAFBzABqIAsgBxAeIAQoAhghCyAHQgA3AwAgAUHYAGogCyAHEB4gBCgCGCELIAdCADcDACABQeQAaiALIAcQHiAEKAIYIQsgB0EANgIAIAFB8ABqIAsgBxCZASAEKAIYIQsgB0EANgIAIAFB/ABqIAsgBxCZASAHQQA2AgAgAUGIAWpBgAQgBxCZASAHQQA2AgAgAUGUAWpBgAQgBxCZASAHQgA3AwAgAUGoEmpBgQQgBxAeIAQoAiAhCyAHQQA2AgAgAUGoAWogCyAHEAcgBCgCICELIAdBADYCACABQbQBaiALIAcQByANQQFqIg1BGEcNAAsDQCAGIAJBA3RqIgEgBCgCIEEBayINRAAAAAAAQI9AIAK4RAAAAAAAAGA/ohDcAUQAAAAAAAA0QKIgBCgCHLeiIAQrAwijm/wCIgsgCyANShs2AgAgBCgCICENRAAAAAAAQI9AIAJBAWoiArhEAAAAAAAAYD+iENwBIRMgASABKAIAIgsgDSATRAAAAAAAADRAoiAEKAIct6IgBCsDCKOb/AIiDyANIA9IG0EBayINIAsgDUobNgIEIAJBgARHDQALIAdBQGskACAAKAKUuwkhBiAAIAQiATYClLsJIAZFDQAgBhCEARDsASAAKAKUuwkhAQsgARAiIAAoAuy6CUECRgRAIAAoAvi6CUEBRg0BCwJAIAAoAoy7CSIBDQBB8AkQ6wFBAyAAKwMAQQEQjQEhASAAKAKMuwkhBiAAIAE2Aoy7CSAGRQ0AIAYQhQEQ7AEgACgCjLsJIQELIAEQISAAKAKs6wUhBiABQZgFakEAQQBBABCOASABQQE6ALgFIAEgBjYCqAUgARCMAQsgABCPASEBAkAgACgChLsJIgZFDQACQCABIAZGBEAgACgClLsJIgIgBigChAdGDQIgBkECNgKcByAGIAI2AoQHIAJFDQEMAgsgBigChAdFDQEgBkECNgKcByAGQQA2AoQHCyAGQQA2AqgJIAZBADsBpAkLAkAgACgCiLsJIgZFDQACQCABIAZHBEAgBigChAdFDQIgBkECNgKcByAGQQA2AoQHDAELIAAoApS7CSICIAYoAoQHRg0BIAZBAjYCnAcgBiACNgKEByACDQELIAZBADYCqAkgBkEAOwGkCQsCQCAAKAKMuwkiBkUNAAJAIAEgBkcEQCAGKAKEB0UNAiAGQQI2ApwHIAZBADYChAcMAQsgACgClLsJIgIgBigChAdGDQEgBkECNgKcByAGIAI2AoQHIAINAQsgBkEANgKoCSAGQQA7AaQJCwJAIAAoApC7CSIGRQ0AAkAgASAGRwRAIAYoAoQHRQ0CIAZBAjYCnAcgBkEANgKEBwwBCyAAKAKUuwkiAiAGKAKEB0YNASAGQQI2ApwHIAYgAjYChAcgAg0BCyAGQQA2AqgJIAZBADsBpAkLIAEEQAJ/AkACQAJAIAAoAuy6CUEBaw4CAgEACyABKAIQIAEoAhRrIQYgACgClLsJIQJBAAwCCyABKAIQIAEoAhRrIQYgACgClLsJIQJBACAAKAL4ugkiAUEBRg0BGkEEIAFBACABQQBKGyIBIAFBBE4bQQJ0KALQqwFBAEEBQQIgACsDACIURAAAAAAAavhAZRsgFEQAAAAAAGroQGUbdAwBCyABKAIQIAEoAhRrIQYgACgClLsJIQJBwAILIAZqIQYgAiAALQDAuwlBAUYEfyAAKAK8uwkFQQALIAZqNgIoCyAAQQA6AIK7CQuBAgECfwJAIAFBAkYEQCAAQYi7CWohASAAKAKIuwkiAgRAIAIoAiwgACgC+LoJRg0CCwJAIAAoApC7CSIDRQ0AIAMoAiwgACgC+LoJRw0AIAAgAjYCkLsJIAAgAzYCiLsJIAEoAgAPC0HwCRDrAUECIAArAwAgACgC+LoJEI0BIQMgACgCiLsJIQIgACADNgKIuwkgAkUNASACEIUBEOwBIAEoAgAPCyAAQQhBACABQQNGIgMbaiICQYS7CWohASACKAKEuwkNAEHwCRDrAUEDQQEgAxsgACsDAEEBEI0BIQIgASgCACEAIAEgAjYCACAARQ0AIAAQhQEQ7AELIAEoAgALywQCCX8CfCMAQYAJayIEJAADQCACIARqIgFBAToAjAEgAUEANgKIASABQoCAgICAgICcwAA3A4ABIAFCgICAgICAgPg/NwN4IAFCADcDcCABQoCAgICAgNDHwAA3A2ggAUECNgJgIAFBAToAXCABQQA2AlggAUKAgICAgICAnMAANwNQIAFCgICAgICAgPg/NwNIIAFCADcDQCABQoCAgICAgNDHwAA3AzggAUECNgIwIAFBAToALCABQQA2AiggAUKAgICAgICAnMAANwMgIAFCgICAgICAgPg/NwMYIAFCADcDECABQoCAgICAgNDHwAA3AwggAUECNgIAIAJBkAFqIgJBgAlHDQALIAAoApDrBSIBIAAoApTrBSIIRwRAIABBEGohCQNAAkAgCSABKAIAQZAfbGoiAi0AAEEBRw0AIAItADRBAUcNACACLQCJHw0AIAJBIGohBSACQQxqIQcgAisDGCEKIAIoAgghBgJAIAArA8jrBSILRAAAAAAAAPA/YQ0AIAZBCUsNAEEBIAZ0QaYGcUUNACAKIAuiIQoLIAQgA0EwbGoiAiAGNgIAIAIgBykCADcCBCACIAcoAgg2AgwgAiAKOQMQIAIgBSkDADcDGCACIAUpAwg3AyAgAiAFKQANNwAlIANBAWohAwsgAUEEaiIBIAhHDQALCyAAIAAoAuy6CRCKASEBIAAoAqzrBSECIAFBmAVqIAQgBCADQTBsaiADEI4BIAFBAToAuAUgASACNgKoBSAAQQA6AIG7CSAEQYAJaiQAC+8BACAAKAKIBUEASgRAIABBADYCiAUgAEHcAmogAEG8A2oQhwEgAEH0AmogAEHUA2oQhwEgAEGMA2ogAEHsA2oQhwEgAEGkA2ogAEGEBGoQhwEgACAAKAKkBDYCnAQLIAAtALgFQQFGBEAgAEEAOgC6BSAAEJABCyAALQC5BUEBRgRAA0AgABCRASAALQC5BQ0ACwsgAC0AugVBAUYEQCAAQQA6ALoFIABB3AJqIABBvANqEIcBIABB9AJqIABB1ANqEIcBIABBjANqIABB7ANqEIcBIABBpANqIABBhARqEIcBIAAgACgCoAQ2ApwECwvNIwIXfwZ8IwBBQGoiBCQAIABBATYCLCAAQgA3AxAgACACOQMIIAAgATYCACAAQQFBAkEEIAJEAAAAAABq+EBlIgUbIAJEAAAAAABq6EBlIgcbIgY2AiggAAJ/AkACQAJAIAFBAmsOAgABAgsgAEEEIANBACADQQBKGyIDIANBBE4bIgM2AiwgACADQQJ0IgYoAtCrAUEAQQFBAiAFGyAHGyIFdCIDNgIQIAYoAvCrASAFdAwCCyAAQYASQYAkQYDIACAFGyAHGyIDNgIQIAZBCHQMAQtBwAIhAyAAQcACNgIQQcAACyIGNgIUIAAgAyAGayIDNgIcIAAgA0EBdCIHQQFyIgM2AiAgACADIAZqQQFrIAZtIgg2AiRBAUGAECABQQFLGyEFA0AgBSIDQQF0IQUgAyAHTA0ACyAAIAM2AjggACAINgI0IAAgBjYCMCAAIAM2AhggACAGQQFqNgI8IABBQGsgBkEBdBAcGkECIQUgAEHoAGogACgCOEECbRAcGkEAIQMgAEGQAWoiBkEAQZQE/AsAIABCADcCrAUgAEKCgICAIDcCpAUgAEIANwCzBSAAQgA3ArwFIABCADcCxAUgAEHQBWpBAEHUAfwLAAJAAkACQCABQQJrDgIAAQILIAAoAihBC3QhAwwBCyAAKAIcIQMLIABBkAdqIQsgAEHsBmohDCAAQeAGaiENIABB1AZqIQ4gAEHIBmohCCAAQbwGaiEJIABBsAZqIQogAEGABmohDyAAQfAEaiEQIABB2ARqIREgAEHABGohEiAAQagEaiETIABB3AJqIRQgAEGIAmohFSAAQfABaiEWIABB2AFqIRcgAEHAAWohGCAAQagBaiEZIABBnAFqIRogACADNgKkByADQQF0IQcDQCAFIgNBAXQhBSADIAdMDQALIAAgAzYCqAcgAEGsB2pBASADQQF1IgMgA0EBTBsQHBpBACEHIABBADoArAkgAEEANgKoCSAAQdQHakEAQdIB/AsAIABBADYC6AkgAEIANwPgCSAAQgA3A9gJIABCADcD0AkgAEIANwPICSAAQgA3A8AJIABCADcDuAkgAEIANwOwCSAAKAIwIQMgBEIANwMAIAYgA0EBdCAEEB4gACgCMCEDIARCADcDACAaIANBAXQgBBAeIAAoAjAhAyAEQgA3AwAgGSADIAQQHiAAKAIwIQMgBEIANwMAIBggAyAEEB4gACgCMCEDIARCADcDACAXIAMgBBAeIAAoAjwhAyAAKAI0IQUgBEIANwMAIBUgAyAFbCIDIAQQHiAEQgA3AwAgAEGUAmogAyAEEB4gACgCMCEDIARCADcDACAAQbQBaiADIAQQHiAAKAIwIQMgBEIANwMAIABBzAFqIAMgBBAeIAAoAjAhAyAEQgA3AwAgAEHkAWogAyAEEB4gACgCPCEDIAAoAjQhBSAEQgA3AwAgAEGgAmogAyAFbCIDIAQQHiAEQgA3AwAgAEGsAmogAyAEEB4gACgCPCEDIAAoAjQhBSAEQgA3AwAgFCADIAVsIgMgBBAeIARCADcDACAAQegCaiADIAQQHiAAKAI8IQMgACgCNCEFIARCADcDACAAQfQCaiADIAVsIgMgBBAeIARCADcDACAAQYADaiADIAQQHiAAKAI8IQMgACgCNCEFIARCADcDACAAQYwDaiADIAVsIgMgBBAeIARCADcDACAAQZgDaiADIAQQHiAAKAI8IQMgACgCNCEFIARCADcDACAAQaQDaiADIAVsIgMgBBAeIARCADcDACAAQbADaiADIAQQHiAAKAI8IQMgACgCNCEFIARCADcDACAAQbwDaiADIAVsIgMgBBAeIARCADcDACAAQcgDaiADIAQQHiAAKAI8IQMgACgCNCEFIARCADcDACAAQdQDaiADIAVsIgMgBBAeIARCADcDACAAQeADaiADIAQQHiAAKAI8IQMgACgCNCEFIARCADcDACAAQewDaiADIAVsIgMgBBAeIARCADcDACAAQfgDaiADIAQQHiAAKAI8IQMgACgCNCEFIARCADcDACAAQYQEaiADIAVsIgMgBBAeIARCADcDACAAQZAEaiADIAQQHiAAKAI8IQMgBEIANwMAIBMgAyAEEB4gBEIANwMAIABBtARqIAMgBBAeIAAoAjwhAyAEQgA3AwAgEiADIAQQHiAEQgA3AwAgAEHMBGogAyAEEB4gACgCPCEDIARCADcDACARIAMgBBAeIARCADcDACAAQeQEaiADIAQQHiAAKAI8IQMgBEIANwMAIBAgAyAEEB4gBEIANwMAIABB/ARqIAMgBBAeIAAoAjAhAyAEQgA3AwAgFiADIAQQHiAAKAIwIQMgBEIANwMAIABB/AFqIAMgBBAeIAAoAjghAyAEQgA3AwggBEIANwMAIA8gA0ECbUEBaiAEEJIBIAAoAjghAyAEQgA3AwggBEIANwMAIABBjAZqIANBAm1BAWogBBCSASAAKAI4IQMgBEIANwMIIARCADcDACAAQZgGaiADQQJtQQFqIAQQkgEgACgCOCEDIARCADcDCCAEQgA3AwAgAEGkBmogA0ECbUEBaiAEEJIBIAAoAjghAyAEQgA3AwAgCiADQQJtIAQQHiAAKAI4IQMgBEIANwMAIAkgA0ECbSAEEB4gACgCOCEDIARCADcDACAIIAMgBBAeAkAgAUF+cSIKQQJHDQAgACgCOCEDIARCADcDCCAEQoCAgICAgID4PzcDACAEQgA3AxAgBEIANwMYIARCADcDICAEQgA3AyggBEIANwM4IARCgICAgICAgPg/NwMwIAsgA0ECbUEBaiAEEJMBIAAgACgCHCIDIAAoAqQHIgVrIAAoAjAiBm0iATYC1AcgACADIAVqIAZtIAFrQQFqIgM2AtgHIAAoAjwhBSAEQgA3AwAgAEHcB2ogAyAFbCIDIAQQHiAEQgA3AwAgAEHoB2ogAyAEEB4gACgCPCEDIAAoAtgHIQUgBEIANwMAIABB9AdqIAMgBWwiAyAEEB4gBEIANwMAIABBgAhqIAMgBBAeIAAoAjwhAyAAKALYByEFIARCADcDACAAQYwIaiADIAVsIgMgBBAeIARCADcDACAAQZgIaiADIAQQHiAAKAI8IQMgACgC2AchBSAEQgA3AwAgAEGkCGogAyAFbCIDIAQQHiAEQgA3AwAgAEGwCGogAyAEEB4gACgCPCEDIAAoAtgHIQUgBEIANwMAIABBvAhqIAMgBWwiAyAEEB4gBEIANwMAIABByAhqIAMgBBAeIAAoAjwhAyAAKALYByEFIARCADcDACAAQdQIaiADIAVsIgMgBBAeIARCADcDACAAQeAIaiADIAQQHiAAKAI8IQMgACgC2AchBSAEQgA3AwAgAEHsCGogAyAFbCIDIAQQHiAEQgA3AwAgAEH4CGogAyAEEB4gACgCPCEDIAAoAtgHIQUgBEIANwMAIABBhAlqIAMgBWwiAyAEEB4gBEIANwMAIABBkAlqIAMgBBAeIAAoAqgHIQMgBEIANwMAIABBsAlqIANBAm0gBBAeIAAoAqgHIQMgBEIANwMAIABBvAlqIANBAm0gBBAeIAAoAqgHIQMgBEIANwMAIABByAlqIAMgBBAeIAAoAjAhAyAAKALYByEFIARCADcDACAAQdQJaiADIAVsIAQQHiAAQeAJaiIJIAAoAqQHQQF0QQFyEGlEAAAAAAAA8D8hAkEBIQNEAAAAAAAA8D8hGwNAIBsgAkQAAAAAAAAIQCADQQF0uKMiHCAcoqIiAqAhHiADQQFqIgVBKEcEQCADQQJqIQMgHiACRAAAAAAAAAhAIAVBAXS4oyIbIBuioiICoCEbDAELC0EAIQYgACgCpAciAUEASA0AIAFBAXQiA0EAIANBAEobIQggAUEBarghHyAJKAIAIQkDQEQAAAAAAADwPyECRAAAAAAAAPA/IAYgAWu3IB+jIhsgG6Khn0QAAAAAAAAIQKIhG0EBIQNEAAAAAAAA8D8hHANAIBwgAiAbIANBAXS4oyIdIB2ioiICoCEcIANBAWoiBUEoRwRAIANBAmohAyAcIAIgGyAFQQF0uKMiHSAdoqIiAqAhHAwBCwsgCSAGQQN0aiAcIB6jOQMAIAYgCEchAyAGQQFqIQYgAw0ACwsgACgCMCEDIAAoAjQhBSAEQgA3AwAgDiADIAVsIAQQHiANIAAoAjgQaSAMIAAoAjgQaSAAKAI4IgNBAEoEQANAIAe4RBgtRFT7IRlAoiICIAO3oxDSASEbIAdBA3QiAyAAKALgBmogGzkDACACIAAoAji3oxDYASECIAAoAuwGIANqIAI5AwAgB0EBaiIHIAAoAjgiA0gNAAsLIABB+AZqIgggACgCIBBpIApBAkYiAyAAKAIcIgZBMEhyIQdEAAAAAAAACEBEAAAAAAAAFEAgAxshHiAGtyEdRAAAAAAAAPA/IQJBASEDRAAAAAAAAPA/IRsDQCAbIAIgHiADQQF0uKMiHCAcoqIiAqAhHyADQQFqIgVBKEcEQCADQQJqIQMgHyACIB4gBUEBdLijIhsgG6KiIgKgIRsMAQsLIAAoAiAiAUEASgRAIB1EAAAAAAAA8D+gRAAAAAAAgEhAIAcbISAgCCgCACEIQQAhBwNAIAggB0EDdGogByAGa7cgIKMiG5lEAAAAAAAA8D9mBHxEAAAAAAAAAAAFRAAAAAAAAPA/IQIgHkQAAAAAAADwPyAbIBuioZ+iIRtBASEDRAAAAAAAAPA/IRwDQCAcIAIgGyADQQF0uKMiHSAdoqIiAqAhHCADQQFqIgVBKEcEQCADQQJqIQMgHCACIBsgBUEBdLijIh0gHaKiIgKgIRwMAQsLIBwgH6MLOQMAIAdBAWoiByABRw0ACwsCQCAAKAKUBSAAKAKMBSIDa0EwbUEXSw0AIAAoApAFIQVBgAkQ6wEiASAFIANrIgVqIgggBUFQbUEwbGohBiAFBEAgBiADIAX8CgAACyAAIAFBgAlqNgKUBSAAIAg2ApAFIAAgBjYCjAUgA0UNACADEOwBCwJAIAAoAqAFIAAoApgFIgNrQTBtQRdLDQAgACgCnAUhBUGACRDrASIBIAUgA2siBWoiCCAFQVBtQTBsaiEGIAUEQCAGIAMgBfwKAAALIAAgAUGACWo2AqAFIAAgCDYCnAUgACAGNgKYBSADRQ0AIAMQ7AELAkAgACgCtAUgACgCrAUiA2tB0AltQRdLDQAgACgCsAUhBUGA5wEQ6wEiASAFIANrIgVqIgggBUGwdm1B0AlsaiEGIAUEQCAGIAMgBfwKAAALIAAgAUGA5wFqNgK0BSAAIAg2ArAFIAAgBjYCrAUgA0UNACADEOwBCyAAKAIQIQMgBEIANwMAIABBwAJqIAMgBBAeIAAoAhAhAyAEQgA3AwAgAEHMAmogAyAEEB4CQCAAKALgAiAAKALcAiIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsCQCAAKALsAiAAKALoAiIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsCQCAAKAL4AiAAKAL0AiIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsCQCAAKAKEAyAAKAKAAyIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsCQCAAKAKQAyAAKAKMAyIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsCQCAAKAKcAyAAKAKYAyIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsCQCAAKAKoAyAAKAKkAyIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsCQCAAKAK0AyAAKAKwAyIDayIBQQBMDQAgAUUNACADQQAgAfwLAAsgACgCHCIBIAAoAjAiA20hBSADQQBOBEAgASADIAVsa7eaIRtBACEBA0AgAbhEGC1EVPshCUCiIBuiIAO3oyICENIBIRwgAUEDdCIDIAAoAtwCIAAoAjwgBWxBA3RqaiAcOQMAIAIQ2AEhAiAAKALoAiAAKAI8IAVsQQN0aiADaiACOQMAIAEgACgCMCIDSCEGIAFBAWohASAGDQALCyAAQQA2ApwEIARBQGskACAAC4QDAQJ/IAAoAggiBSAAKAIAIgRrQTBtIANPBEAgACgCBCAEayIFQTBtIANJBEAgBQRAIAQgASAF/AoAAAsgACgCBCEDIAIgASAFaiIERwRAA0AgAyAEKQMoNwMoIAMgBCkDIDcDICADIAQpAxg3AxggAyAEKQMQNwMQIAMgBCkDCDcDCCADIAQpAwA3AwAgA0EwaiEDIARBMGoiBCACRw0ACwsgACADNgIEDwsgAiABayIDBEAgBCABIAP8CgAACyAAIAMgBGo2AgQPCyAEBEAgACAENgIEIAQQ7AEgAEEANgIIIABCADcCAEEAIQULAkAgA0HWqtUqTw0AQdWq1SogBUEwbSIEQQF0IgUgAyADIAVJGyAEQarVqhVPGyIDQdaq1SpPDQAgACADQTBsIgQQ6wEiAzYCBCAAIAM2AgAgACADIARqNgIIIAAgASACRwR/IAIgAWtBMGsiBCAEQTBwa0EwaiIEBEAgAyABIAT8CgAACyADIARqBSADCzYCBA8LEAsAC38BAn8CQCAALQCAuwlBAUcNAAJAIAAoAuy6CUECRw0AIAAoAvi6CUEBRw0AIABBAhCKAQ8LIAAoAoy7CSIBDQBB8AkQ6wFBAyAAKwMAQQEQjQEhASAAKAKMuwkhAiAAIAE2Aoy7CSACRQ0AIAIQhQEQ7AEgACgCjLsJIQELIAEL8joCOn8HfCMAQfAJayICJAAgAEEAOgC4BSAAKAKcBSIJIQYCQCAJIAAoApgFIghrQTBtIgMgAEGMBWoiBSgCCCIBIAUoAgAiBGtBMG1NBEAgBSgCBCAEayIBQTBtIANJBEAgAQRAIAQgCCAB/AoAAAsgBSgCBCEDIAYgASAIaiIIayIEBEAgAyAIIAT8CgAACyAFIAMgBGo2AgQMAgsgBiAIayIDBEAgBCAIIAP8CgAACyAFIAMgBGo2AgQMAQsgBARAIAUgBDYCBCAEEOwBIAVBADYCCCAFQgA3AgBBACEBCwJAIANB1qrVKk8NAEHVqtUqIAFBMG0iBEEBdCIBIAMgASADSxsgBEGq1aoVTxsiA0HWqtUqTw0AIAUgA0EwbCIEEOsBIgM2AgQgBSADNgIAIAUgAyAEajYCCCAGIAhrIgQEQCADIAggBPwKAAALIAUgAyAEajYCBAwBCxALAAsgACAAKAKoBTYCpAUgACAAKAKsBTYCsAUCfyAAKAKMBSIIIAAoApAFIjZGBEBEAAAAAAAAgEAhPEEADAELIABBrAVqITcgAkHACWohEyACQagJaiEUIAJBiAlqIRUgAkHwCGohFiACQdAIaiEXIAJBuAhqIRggAkGYCGohGSACQYAIaiEaIAJB4AdqIRsgAkHIB2ohHCACQagHaiEdIAJBkAdqIR4gAkHwBmohHyACQdgGaiEgIAJBuAZqISEgAkGgBmohIiACQYAGaiEjIAJB6AVqISQgAkHIBWohJSACQbAFaiEmIAJBkAVqIScgAkH4BGohKCACQdgEaiEpIAJBwARqISogAkGgBGohKyACQYgEaiEsIAJB6ANqIS0gAkHQA2ohLiACQbADaiEvIAJBmANqITAgAkH4AmohMSACQeACaiEyIAJB2AJqITggAkG4AmohCSACQZACaiEKIAJB6AFqIQsgAkHAAWohDSACQZgBaiEOIAJB8ABqIQ8gAkHIAGohECACQSBqIREgAkEYaiE5A0AgAkKAgICAgICA+D83AxggAkEANgIQIAJCADcDCCARQgA3AxggEUIANwMQIBFCADcDCCARQgA3AwAgAkKAgICAgICA+D83A0AgEEIANwMYIBBCADcDECAQQgA3AwggEEIANwMAIAJCgICAgICAgPg/NwNoIA9CADcDGCAPQgA3AxAgD0IANwMIIA9CADcDACACQoCAgICAgID4PzcDkAEgDkIANwMYIA5CADcDECAOQgA3AwggDkIANwMAIAJCgICAgICAgPg/NwO4ASANQgA3AxggDUIANwMQIA1CADcDCCANQgA3AwAgAkKAgICAgICA+D83A+ABIAtCADcDGCALQgA3AxAgC0IANwMIIAtCADcDACACQoCAgICAgID4PzcDiAIgCkIANwMYIApCADcDECAKQgA3AwggCkIANwMAIAJCgICAgICAgPg/NwOwAiAJQgA3AxggCUIANwMQIAlCADcDCCAJQgA3AwAgAkKAgICAgICA+D83A9gCIDJCADcDCCAyQgA3AwAgAkKAgICAgICA+D83A/ACIDFCADcDCCAxQgA3AwAgAkKAgICAgICA+D83A5ADIAJCgICAgICAgPg/NwOIAyAwQgA3AwggMEIANwMAIAJCgICAgICAgPg/NwOoAyAvQgA3AwggL0IANwMAIAJCgICAgICAgPg/NwPIAyACQoCAgICAgID4PzcDwAMgLkIANwMIIC5CADcDACACQoCAgICAgID4PzcD4AMgLUIANwMIIC1CADcDACACQoCAgICAgID4PzcDgAQgAkKAgICAgICA+D83A/gDICxCADcDCCAsQgA3AwAgAkKAgICAgICA+D83A5gEICtCADcDCCArQgA3AwAgAkKAgICAgICA+D83A7gEIAJCgICAgICAgPg/NwOwBCAqQgA3AwggKkIANwMAIAJCgICAgICAgPg/NwPQBCApQgA3AwggKUIANwMAIAJCgICAgICAgPg/NwPwBCACQoCAgICAgID4PzcD6AQgKEIANwMIIChCADcDACACQoCAgICAgID4PzcDiAUgJ0IANwMIICdCADcDACACQoCAgICAgID4PzcDqAUgAkKAgICAgICA+D83A6AFICZCADcDCCAmQgA3AwAgAkKAgICAgICA+D83A8AFICVCADcDCCAlQgA3AwAgAkKAgICAgICA+D83A+AFIAJCgICAgICAgPg/NwPYBSAkQgA3AwggJEIANwMAIAJCgICAgICAgPg/NwP4BSAjQgA3AwggI0IANwMAIAJCgICAgICAgPg/NwOYBiACQoCAgICAgID4PzcDkAYgIkIANwMIICJCADcDACACQoCAgICAgID4PzcDsAYgIUIANwMIICFCADcDACACQoCAgICAgID4PzcD0AYgAkKAgICAgICA+D83A8gGICBCADcDCCAgQgA3AwAgAkKAgICAgICA+D83A+gGIB9CADcDCCAfQgA3AwAgAkKAgICAgICA+D83A4gHIAJCgICAgICAgPg/NwOAByAeQgA3AwggHkIANwMAIAJCgICAgICAgPg/NwOgByAdQgA3AwggHUIANwMAIAJCgICAgICAgPg/NwPAByACQoCAgICAgID4PzcDuAcgHEIANwMIIBxCADcDACACQoCAgICAgID4PzcD2AcgG0IANwMIIBtCADcDACACQoCAgICAgID4PzcD+AcgAkKAgICAgICA+D83A/AHIBpCADcDCCAaQgA3AwAgAkKAgICAgICA+D83A5AIIBlCADcDCCAZQgA3AwAgAkKAgICAgICA+D83A7AIIAJCgICAgICAgPg/NwOoCCAYQgA3AwggGEIANwMAIAJCgICAgICAgPg/NwPICCAXQgA3AwggF0IANwMAIAJCgICAgICAgPg/NwPoCCACQoCAgICAgID4PzcD4AggFkIANwMIIBZCADcDACACQoCAgICAgID4PzcDgAkgFUIANwMIIBVCADcDACACQoCAgICAgID4PzcDoAkgAkKAgICAgICA+D83A5gJIBRCADcDCCAUQgA3AwAgAkKAgICAgICA+D83A7gJIBNCADcDCCATQgA3AwAgAkKAgICAgICA+D83A9AJIAIgCCgCKDYCCCACIAggACsDCCA5IAAoAqQFEJQBNgIMIAAoAgBBAUYEQCAAKwMIITsgOCEBIAAoAqQFIQcjAEEQayIFJAAgCCIDKwMIIT4gAygCACEGIAUgAysDECI9OQMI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IDsFIEBEAAAAAAAAJEAgPEQAAAAAAABEwKMQ3AEiPKIhQCA9IDyiIT0gOyA8ogshPCABID45AzAgAUKAgICAgICA+D83AyggASA/OQMgIAEgOzkDGCABIEA5AxAgASA9OQMIIAEgPDkDAAwFCyAFKwMIIjtEAAAAAAAAAABhBEAgAUIANwMIIAFCgICAgICAgPg/NwMAIAFCADcDECABQgA3AyAgAUKAgICAgICA+D83AxggAUIANwMoIAFCADcDQCABQoCAgICAgID4PzcDOCABQoCAgICAgID4PzcDMCABQgA3A0ggAUIANwNYIAFCgICAgICAgPg/NwNQIAFCADcDYCABQoCAgICAgID4PzcDcCABQoCAgICAgID4PzcDaCABQgA3A4ABIAFCADcDeCABQoCAgICAgID4PzcDiAEgAUIANwOYASABQgA3A5ABIAFCgICAgICAgPg/NwOgASABQoCAgICAgID4PzcDqAEgAUIANwOwASABQgA3A7gBIAFCADcDyAEgAUKAgICAgICA+D83A8ABIAFCADcD0AEgAUKAgICAgICA+D83A9gBIAFCgICAgICAgPg/NwPgASABQgA3A+gBIAFCADcD8AEgAUKAgICAgICA+D83A/gBIAFCADcDgAIgAUIANwOIAiABQoCAgICAgID4PzcDkAIgAUKAgICAgICA+D83A5gCIAFCADcDqAIgAUIANwOgAiABQoCAgICAgID4PzcDsAIgAUIANwPAAiABQgA3A7gCIAFCgICAgICAgPg/NwPQAiABQoCAgICAgID4PzcDyAIgAUIANwPgAiABQgA3A9gCIAFCgICAgICAgPg/NwPoAiABQgA3A/gCIAFCADcD8AIgAUKAgICAgICA+D83A4gDIAFCgICAgICAgPg/NwOAAyABQgA3A5gDIAFCADcDkAMgAUKAgICAgICA+D83A6ADIAFCADcDsAMgAUIANwOoAyABQoCAgICAgID4PzcDwAMgAUKAgICAgICA+D83A7gDIAFCADcD0AMgAUIANwPIAyABQoCAgICAgID4PzcD2AMgAUIANwPoAyABQgA3A+ADIAFCgICAgICAgPg/NwP4AyABQoCAgICAgID4PzcD8AMgAUIANwOIBCABQgA3A4AEIAFCgICAgICAgPg/NwOQBCABQgA3A6AEIAFCADcDmAQgAUKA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////B08bIgNBgICAgAFPDQAgACADQQR0IgMQ6wEiBTYCBCAAIAU2AgAgACADIAVqNgIIIAUhAyABQQR0IgFBEGsiBkEEdkEBakEDcSIIBEBBACEEA0AgAyACKQMINwMIIAMgAikDADcDACADQRBqIQMgBEEBaiIEIAhHDQALCyABIAVqIQQgBkEwTwRAA0AgAyACKQMINwMIIAMgAikDADcDACADIAIpAwg3AxggAyACKQMANwMQIAMgAikDCDcDKCADIAIpAwA3AyAgAyACKQMANwMwIAMgAikDCDcDOCADQUBrIgMgBEcNAAsLIAAgBDYCBA8LEAsAC7gKAQZ/IAAoAggiBCAAKAIAIgNrQQZ1IAFPBEACQCAAKAIEIANrQQZ1IgYgASABIAZLGyIHRQ0AAkAgB0EDcSIFRQRAIAchBAwBCyAHIQQDQCADIAIpAzg3AzggAyACKQMwNwMwIAMgAikDKDcDKCADIAIpAyA3AyAgAyACKQMYNwMYIAMgAikDEDcDECADIAIpAwg3AwggAyACKQMANwMAIARBAWshBCADQUBrIQMgCEEBaiIIIAVHDQALCyAHQQRJDQADQCADIAIpAzg3AzggAyACKQMwNwMwIAMgAikDKDcDKCADIAIpAyA3AyAgAyACKQMYNwMYIAMgAikDEDcDECADIAIpAwg3AwggAyACKQMANwMAIAMgAikDADcDQCADIAIpAwg3A0ggAyACKQMQNwNQIAMgAikDGDcDWCADIAIpAyA3A2AgAyACKQMoNwNoIAMgAikDMDcDcCADIAIpAzg3A3ggAyACKQMANwOAASADIAIpAwg3A4gBIAMgAikDEDcDkAEgAyACKQMYNwOYASADIAIpAyA3A6ABIAMgAikDKDcDqAEgAyACKQMwNwOwASADIAIpAzg3A7gBIAMgAikDODcD+AEgAyACKQMwNwPwASADIAIpAyg3A+gBIAMgAikDIDcD4AEgAyACKQMYNwPYASADIAIpAxA3A9ABIAMgAikDCDcDyAEgAyACKQMANwPAASADQYACaiEDIARBBGsiBA0ACwsgASAGSwRAIAAoAgQiAyABIAZrQQZ0aiEEA0AgAyACKQM4NwM4IAMgAikDMDcDMCADIAIpAyg3AyggAyACKQMgNwMgIAMgAikDGDcDGCADIAIpAxA3AxAgAyACKQMINwMIIAMgAikDADcDACADQUBrIgMgBEcNAAsgACAENgIEDwsgACAAKAIAIAFBBnRqNgIEDwsgAwRAIAAgAzYCBCADEOwBIABBADYCCCAAQgA3AgBBACEECwJAIAFBgICAIE8NAEH///8fIARBBXUiAyABIAEgA0kbIARBwP///wdPGyIDQYCAgCBPDQAgACADQQZ0IgMQ6wEiBTYCBCAAIAU2AgAgACADIAVqNgIIIAUhAyABQQZ0IgFBQGoiBkEGdkEBakEDcSIIBEBBACEEA0AgAyACKQM4NwM4IAMgAikDMDcDMCADIAIpAyg3AyggAyACKQMgNwMgIAMgAikDGDcDGCADIAIpAxA3AxAgAyACKQMINwMIIAMgAikDADcDACADQUBrIQMgBEEBaiIEIAhHDQALCyABIAVqIQQgBkHAAU8EQANAIAMgAikDODcDOCADIAIpAzA3AzAgAyACKQMoNwMoIAMgAikDIDcDICADIAIpAxg3AxggAyACKQMQNwMQIAMgAikDCDcDCCADIAIpAwA3AwAgAyACKQMANwNAIAMgAikDCDcDSCADIAIpAxA3A1AgAyACKQMYNwNYIAMgAikDIDcDYCADIAIpAyg3A2ggAyACKQMwNwNwIAMgAikDODcDeCADIAIpAwA3A4ABIAMgAikDCDcDiAEgAyACKQMQNwOQASADIAIpAxg3A5gBIAMgAikDIDcDoAEgAyACKQMoNwOoASADIAIpAzA3A7ABIAMgAikDODcDuAEgAyACKQM4NwP4ASADIAIpAzA3A/ABIAMgAikDKDcD6AEgAyACKQMgNwPgASADIAIpAxg3A9gBIAMgAikDEDcD0AEgAyACKQMINwPIASADIAIpAwA3A8ABIANBgAJqIgMgBEcNAAsLIAAgBDYCBA8LEAsAC5NDAhB8BH8jAEHgAGsiFCQAIAArAwghBCAAKAIAIRYgFCAAKwMQIgc5AzAgFCAAKwMYIgU5AyggACsDICEGAkACQAJAAn8gA0EDa0EBTQRAAkACfAJAAkACQAJAAkAgFg4KBAEAAAABBAACAwYLIBRBKGohACAFRM07f2aeoOY/ogwECyAUQShqIQBEzTt/Zp6g5j8gA0EDRw0DGkQAAAAAAAAAACAFIAVEAAAAAAAAAABjG0QAAAAAAADgP6KfDAMLIBREAAAAAAAAAAAgBSAFRAAAAAAAAAAAYxtEAAAAAAAA4D+inzkDKCAUQTBqIQAgByAHoAwCCyAUQTBqIQAgByAHoAwBCyAUQShqIQAgBUTNO39mnqDmP6JEzTt/Zp6g5j8gA0EDRhsLIQcgACAHOQMACyAURAAAAAAAAPA/IAQgAUQAAAAAAADgP6JEAAAAAAAA8L+gIgUgBCAFYxsiBSAFRAAAAAAAAPA/YxtEGC1EVPshGUCiIAGjIgU5AyACQAJAAkACQAJAIBYOCAAEBAECBAADBAsgFCsDKCEEIBQgFkU6AB9EAAAAAAAA8D9EAAAAAAAAWEBEAAAAAAAAGEAgBiAGRAAAAAAAABhAYxsiBiAGRAAAAAAAAFhAZBtEAAAAAAAAGECjRAAAAAAAAOA/oJwiBiAGRAAAAAAAAPA/Yxv8AiIDQQFqQQF2IQAgBETNO39mnqDmP6MhBgJ8AkAgFgRAIAVEAAAAAAAA4D+iENgBIgQgBKIhBCAURAAAAAAAAPA/RAAAAAAAAAAAAnwgBUQAAAAAAAAkQEQAAAAAAAAIQEQAAAAAAADwPyADuCIHIAdEAAAAAAAA8D9jG6MQ3AGiIgcgBUT8jnBllZ4GQEQMOV1M+63+QCABoyIBIAFE/I5wZZWeBkBkGyIBIAEgBWMbIgEgASAHZBsiByAFoyIBIAGiIgFEAAAAAAAA8L+gIghEje21oPfGsD5jBEAgBSAFENgBoiAERAAAAAAAABDAoqNEAAAAAAAA8D+gIASjDAELIAQgAaIgB0QAAAAAAADgP6IQ2AEiASABoiIBoSAIIAQgAaKiowsiASABRAAAAAAAAAAAYxsiASABRAAAAAAAAPA/ZBsiATkDECAUIBRBEGo2AgwgFCAUQSBqNgIIIBQgFEEfajYCBCADQQFxDQEMCgsgFEIANwMQIBQgFEEQajYCDCAUIBRBIGo2AgggFCAUQR9qNgIEIANBAXFFDQkgBZoQ1AEiB0QAAAAAAADwP6BEGC1EVPshCUAgBaMiASABoiIBIAFEAAAAAAAA8D+go5+iIgREAAAAAAAA4L+iIQEgB5ohBSAERAAAAAAAAOA/ogwBC0QAAAAAAADwP0QAAAAAAADwPyABIAVEAAAAAAAA4D+iENgBIgQgBKIiBKKhIASjRAAAAAAAAPA/oCABoZ8iBKFEAAAAAAAA4D+iIAREAAAAAAAA8D+gRAAAAAAAAOA/oiIEoyEFRAAAAAAAAPA/RAAAAAAAAPA/IAGhnyIHoUQAAAAAAADgP6IgBKMhASAHRAAAAAAAAPA/oEQAAAAAAADgP6IgBKMLIQQgAkIANwMgIAIgBTkDGCACQgA3AxAgAiABOQMIIAIgBDkDACADQQNJDQggAEEBayEXIAO4IQRBASEDIABBAkcEQCAAQQJrIRYDQCAUQThqIBRBBGpEAAAAAAAA8D8gAyIVuEQYLURU+yEJQKIgBKMQ0gEiASABoKMQlgEgAiADQShsaiIDIBQpA1g3AyAgAyAUKQNQNwMYIAMgFCkDSDcDECADIBQpA0A3AwggAyAUKQM4NwMAIBVBAWohAyAVIBZHDQALC0QAAAAAAADwPyADuEQYLURU+yEJQKIgBKMQ0gEiASABoKMhAQJAIAMgF0cNACAGRAAAAAAAAPA/YQ0ARAAAAAAAAERARJqZmZmZmbk/IAYgAaIiASABRJqZmZmZmbk/YxsiASABRAAAAAAAAERAZBshAQsgFEE4aiAUQQRqIAEQlgEgAiADQShsaiICIBQpA1g3AyAgAiAUKQNQNwMYIAIgFCkDSDcDECACIBQpA0A3AwggAiAUKQM4NwMADAgLRAAAAAAAAPA/RC1DHOviNho/IBQrAygiASABRC1DHOviNho/YxsiASABoKMiASABoiEGIAUgAZqiENQBIQQCfCABRAAAAAAAAPA/ZQRAIAVEAAAAAAAA8D8gBqGfohDSAQwBCyAFIAZEAAAAAAAA8L+gn6IQ2wELIQYgBRDSASEBIAIgBCAEoiIFOQMgIAIgBEQAAAAAAAAAwKIgBqIiBDkDGCACIAUgBEQAAAAAAADwP6CgRAAAAAAAAABAIAEgAaChoyIEOQMQIAIgBDkDACACIAFEAAAAAAAAAMCiIASiOQMIDAULIBRBOGohAEQAAAAAAADwP0QtQxzr4jYaPyAUKwMoIgEgAUQtQxzr4jYaP2MbIgEgAaCjIgEgAaIhBiAFIAGaohDUASEEAnwgAUQAAAAAAADwP2UEQCAFRAAAAAAAAPA/IAahn6IQ0gEMAQsgBSAGRAAAAAAAAPC/oJ+iENsBCyEGIAVEAAAAAAAA4D+iENgBIQEgACAEIASiIgU5AyAgACAERAAAAAAAAADAoiAGoiIEOQMYIABEAAAAAAAAAAAgBUQAAAAAAADwPyAEoaAiBiAGoiIGIAUgBEQAAAAAAADwP6CgIgQgBKIiBKEgBUQAAAAAAAAQwKIiB0QAAAAAAADwPyABIAGiIgWhIgEgBaFEAAAAAAAAEECioqAiCCAFIAGhRAAAAAAAABBAoiAFIAdEAAAAAAAAEECiIAGioiABIASiIAUgBqKgoCAFIAiioSAFIAVEAAAAAAAAEECioqMiAaKgIgUgBUQAAAAAAAAAAGMbn0QAAAAAAADgv6IiBTkDCCAARAAAAAAAAAAAIAEgBSAFoqAiASABRAAAAAAAAAAAYxufIAWhRAAAAAAAAOA/oiIBOQMAIAAgAZogBaE5AxAgAiAUKQNYNwMgIAIgFCkDUDcDGCACIBQpA0g3AxAgAiAUKQNANwMIIAIgFCkDODcDAAwEC0QAAAAAAADwP0QtQxzr4jYaPyAUKwMoIgEgAUQtQxzr4jYaP2MbIgEgAaCjIgEgAaIhBiAFIAGaohDUASEEAnwgAUQAAAAAAADwP2UEQCAFRAAAAAAAAPA/IAahn6IQ0gEMAQsgBSAGRAAAAAAAAPC/oJ+iENsBCyEBIAJCgICAgICAgPg/NwMQIAIgBCAEoiIFOQMgIAIgBTkDACACIAREAAAAAAAAAMCiIAGiIgE5AxggAiABOQMIDAMLQQAMAQsgA0EBRgshAAJAAkACQAJAAkACQAJAAkAgFg4KAAIBBgYDAAYEBQcLRAAAAAAAAPA/IQtEAAAAAAAA8D9EAAAAAAAAWEBEAAAAAAAAGEAgBiAGRAAAAAAAABhAYxsiBSAFRAAAAAAAAFhAZBtEAAAAAAAAGECjRAAAAAAAAOA/oJwiBSAFRAAAAAAAAPA/Yxv8AiIDQQFqIRUgAEUEQCAUKwMoRM07f2aeoOY/oyELCyAVQQF2IQACQCADQQFxRQRAIAANAUEAIQAMCwtEAAAAAAAA8D8gBCABRAAAAAAAAOA/okQAAAAAAADwv6AiBSAEIAVjGyIEIAREAAAAAAAA8D9jG0QYLURU+yEZQKIgAaMiDBDYASAMENIBRAAAAAAAAPA/oKMiBEQAAAAAAADwP6AhASACQgA3AyAgAkIANwMQIAICfCAWQQZGBEAgBCABoyIFDAELRAAAAAAAAPA/IAGjIQVEAAAAAAAA8L8gAaMLOQMIIAIgBTkDACACIAREAAAAAAAA8L+gIAGjOQMYIANBA0kNCiAAQQFrIRcgA7ghDUEBIQMDQEQAAAAAAADwPyADuEQYLURU+yEJQKIgDaMQ0gEiASABoKMhAQJAIAMgF0cNACALRAAAAAAAAPA/YQ0ARAAAAAAAAERARJqZmZmZmbk/IAsgAaIiASABRJqZmZmZmbk/YxsiASABRAAAAAAAAERAZBshAQsgDBDSASEKIAwQ2AFELUMc6+I2Gj8gASABRC1DHOviNho/YxsiASABoKMhBEQAAAAAAAAAACEJRAAAAAAAAPA/IQVEAAAAAAAAAAAhBkQAAAAAAADwPyEBRAAAAAAAAAAAIQdEAAAAAAAAAAAhCAJAAkACQAJAAkACQCAWDggBBQUDAgUABAULRAAAAAAAAPA/IAShIQggCkQAAAAAAAAAwKIhByAERAAAAAAAAPA/oCEBRAAAAAAAAPA/IAqhIglEAAAAAAAA4D+iIgUhBgwEC0QAAAAAAADwPyAEoSEIIApEAAAAAAAAAMCiIQcgBEQAAAAAAADwP6AhASAKRAAAAAAAAPA/oCIEmiEJIAREAAAAAAAA4D+iIgUhBgwDC0QAAAAAAADwPyAEoSEIIApEAAAAAAAAAMCiIQcgBEQAAAAAAADwP6AhASAEmiEGIAQhBQwCC0QAAAAAAADwPyAEoSEIIAREAAAAAAAA8D+gIQFEAAAAAAAA8D8hBiAKRAAAAAAAAADAoiIJIQcMAQsgBEQAAAAAAADwP6AiBiEBIApEAAAAAAAAAMCiIgkhB0QAAAAAAADwPyAEoSIFIQgLIAIgA0EobGoiFSAIIAGjOQMgIBUgByABozkDGCAVIAYgAaM5AxAgFSAJIAGjOQMIIBUgBSABozkDACADQQFqIgMgAEcNAAsMCgtEAAAAAAAA8D8gBCABRAAAAAAAAOA/okQAAAAAAADwv6AiBSAEIAVjGyIEIAREAAAAAAAA8D9jG0QYLURU+yEZQKIgAaMhDCAAQQFrIRcgAEECdLghDUEAIQMDQEQAAAAAAADwPyAAIANBf3NqQQF0QQFyuEQYLURU+yEJQKIgDaMQ2AEiASABoKMhAQJAIAMgF0cNACALRAAAAAAAAPA/YQ0ARAAAAAAAAERARJqZmZmZmbk/IAsgAaIiASABRJqZmZmZmbk/YxsiASABRAAAAAAAAERAZBshAQsgDBDSASEKIAwQ2AFELUMc6+I2Gj8gASABRC1DHOviNho/YxsiASABoKMhBEQAAAAAAAAAACEJRAAAAAAAAPA/IQVEAAAAAAAAAAAhBkQAAAAAAADwPyEBRAAAAAAAAAAAIQdEAAAAAAAAAAAhCAJAAkACQAJAAkACQCAWDggBBQUDAgUABAULRAAAAAAAAPA/IAShIQggCkQAAAAAAAAAwKIhByAERAAAAAAAAPA/oCEBRAAAAAAAAPA/IAqhIglEAAAAAAAA4D+iIgUhBgwEC0QAAAAAAADwPyAEoSEIIApEAAAAAAAAAMCiIQcgBEQAAAAAAADwP6AhASAKRAAAAAAAAPA/oCIEmiEJIAREAAAAAAAA4D+iIgUhBgwDC0QAAAAAAADwPyAEoSEIIApEAAAAAAAAAMCiIQcgBEQAAAAAAADwP6AhASAEmiEGIAQhBQwCC0QAAAAAAADwPyAEoSEIIAREAAAAAAAA8D+gIQFEAAAAAAAA8D8hBiAKRAAAAAAAAADAoiIJIQcMAQsgBEQAAAAAAADwP6AiBiEBIApEAAAAAAAAAMCiIgkhB0QAAAAAAADwPyAEoSIFIQgLIAIgA0EobGoiFSAIIAGjOQMgIBUgByABozkDGCAVIAYgAaM5AxAgFSAJIAGjOQMIIBUgBSABozkDACADQQFqIgMgAEcNAAsMCQtEAAAAAAAAAAAhBkQAAAAAAADwPyEFRAAAAAAAAAAAIQcCQCAUKwMwIgtEAAAAAAAAAABhDQBEAAAAAAAA8D8gBCABRAAAAAAAAOA/okQAAAAAAADwv6AiBSAEIAVjGyIEIAREAAAAAAAA8D9jG0QYLURU+yEZQKIgAaMhBEQAAAAAAADwP0QtQxzr4jYaPyAUKwMoIgEgAUQtQxzr4jYaP2MbRAAAAAAAACRAIAuZRAAAAAAAAERAoxDcASIBoiIGIAagoyIFIAWiIQkgASABoiEHIBRBOGoiACAEIAWaohDUASIIIAiiIgYgCEQAAAAAAAAAwKICfCAFRAAAAAAAAPA/ZQRAIAREAAAAAAAA8D8gCaGfohDSAQwBCyAEIAlEAAAAAAAA8L+gn6IQ2wELoiIIRAAAAAAAAPA/oKAiASABoiIFnyIJRAAAAAAAAAAAIAUgByAHIAZEAAAAAAAA8D8gCKGgIgEgAaIiCiAFoSAGRAAAAAAAABDAoiIMRAAAAAAAAPA/IAREAAAAAAAA4D+iENgBIgEgAaIiAaEiBCABoUQAAAAAAAAQQKKioKKiIg2gIAEgBKFEAAAAAAAAEECiIAcgByABIAxEAAAAAAAAEECiIASioiAEIAWiIAEgCqKgoKKiIAEgDaKhIAWhIAEgAUQAAAAAAAAQQKKioyIHoqAiASABRAAAAAAAAAAAYxufIgGhRAAAAAAAAOA/ojkDCCAAIAkgAaBEAAAAAAAA4D+iIgFEAAAAAAAAAAAgByABIAGioCIBIAFEAAAAAAAAAABjG5+gRAAAAAAAAOA/oiIBOQMAIAAgBjkDICAAIAg5AxggACABRAAAAAAAAAAAZAR8IAcgAUQAAAAAAAAQwKKjBUQAAAAAAAAAAAs5AxAgFCsDOCEFIAtEAAAAAAAAAABkBEAgFCsDWCEJIBQrA1AhCCAUKwNIIQcgFCsDQCEGDAELIBQrA0ggBaMhCSAUKwNAIAWjIQggFCsDWCAFoyEHIBQrA1AgBaMhBkQAAAAAAADwPyAFoyEFCyACIAk5AyAgAiAIOQMYIAIgBzkDECACIAY5AwggAiAFOQMADAYLIBRBOGohA0TNO39mnqDmPyAUKwMoIAAbIQcCQCAUKwMwIhJEAAAAAAAAAABhBEAgA0IANwMIIANCgICAgICAgPg/NwMAIANCADcDECADQgA3AxggA0IANwMgDAELRAAAAAAAAPA/IAQgAUQAAAAAAADgP6JEAAAAAAAA8L+gIgUgBCAFYxsiBCAERAAAAAAAAPA/YxtEGC1EVPshGUCiIAGjIgtEAAAAAAAAJEAgEplEAAAAAAAARECjENwBIgGfIg2jIgVEAAAAAAAA8D9ELUMc6+I2Gj8gByAHRC1DHOviNho/YxsiCCAIoKMiBJqiENQBIgkgCaIhByAEIASiIQoCfCAERAAAAAAAAPA/ZQRARAAAAAAAAPA/IAqhnyAFohDSAQwBCyAKRAAAAAAAAPC/oJ8gBaIQ2wELIQREAAAAAAAAAAAgASABIAEgAaIiCqKiIAcgCUQAAAAAAAAAwKIgBKIiCUQAAAAAAADwP6CgIgQgBKIiD6IiDiAORAAAAAAAAAAAYxufIhBEAAAAAAAAAAAgCiABRBgtRFT7IQlAIAujIgQgBKKhIgYgBqIgBCANoiAIoyIGIAaiIgagokQAAAAAAADwPyAEIAQgAaKioSIEIASiIAagoyAHRAAAAAAAAPA/IAmhoCIEIASiIhGiIgYgBkQAAAAAAAAAAGMbnyIEoSETIBAgBKBEAAAAAAAA4D+iIgREAAAAAAAAAAAgBCAEoiAKIAEgBSALoyIEIASioSILIAuiIA0gBKIgCKMiCCAIoiIIoKIgCEQAAAAAAADwPyAEIAEgBKKioSIBIAGioKMgBUQAAAAAAADgP6IQ2AEiASABoiIBIBGiRAAAAAAAAPA/IAGhIgQgD6KgIAdEAAAAAAAAEECiIAEgBEQAAAAAAAAQQKKiIgWioaIgBCAOoqEgASAGoqEgBaMiBKAiASABRAAAAAAAAAAAYxufoEQAAAAAAADgP6IiAUQAAAAAAAAAAGQEQCAEIAFEAAAAAAAAEMCioyEMCyATRAAAAAAAAOA/oiEEIBJEAAAAAAAAAABkBEAgAyAHOQMgIAMgCTkDGCADIAw5AxAgAyAEOQMIIAMgATkDAAwBCyADIAwgAaM5AyAgAyAEIAGjOQMYIAMgByABozkDECADIAkgAaM5AwggA0QAAAAAAADwPyABozkDAAsgAiAUKQNYNwMgIAIgFCkDUDcDGCACIBQpA0g3AxAgAiAUKQNANwMIIAIgFCkDODcDAAwFCyAUQThqIAREzTt/Zp6g5j8gFCsDKCAAGyAUKwMwIAEQlwEgAiAUKQNYNwMgIAIgFCkDUDcDGCACIBQpA0g3AxAgAiAUKQNANwMIIAIgFCkDODcDAAwECyAUQThqIAQgFCsDKCAUKwMwIgUgARCXASAURAAAAAAAACRAIAVEAAAAAAAARMCjENwBIgEgFCsDOKIiBDkDOCAUIAEgFCsDQKIiBTkDQCAUIAEgFCsDSKIiATkDSCACIBQpA1g3AyAgAiAUKQNQNwMYIAIgATkDECACIAU5AwggAiAEOQMADAMLIBQrAzAhEUEAIQMgAkIANwMIIAJCgICAgICAgPg/NwMAIAJCADcDECACQgA3AxggAkIANwMgIAJCADcDMCACQoCAgICAgID4PzcDKCACQgA3AzggAkIANwNAIAJCADcDSCACQgA3A1ggAkKAgICAgICA+D83A1AgAkIANwNgIAJCADcDaCACQgA3A3AgAkKAgICAgICA+D83A3ggAkIANwOYASACQgA3A5ABIAJCADcDiAEgAkIANwOAASACQgA3A6gBIAJCgICAgICAgPg/NwOgASACQgA3A7ABIAJCADcDuAEgAkIANwPAASACQoCAgICAgID4PzcDyAEgAkIANwPQASACQgA3A9gBIAJCADcD4AEgAkIANwPoASACQoCAgICAgID4PzcD8AEgAkIANwP4ASACQgA3A4ACIAJCADcDiAIgAkIANwOQAiACQoCAgICAgID4PzcDmAIgAkIANwOgAiACQgA3A6gCIAJCADcDsAIgAkIANwO4AgJAIBFEAAAAAAAAAABhDQAgEZlEAAAAAABAj0AQ1QGjRAAAAAAAAABAENYBRAAAAAAAADTAoqMiBUQAAAAAAADgv6IhDSAFRAAAAAAAAOA/oiEMRBgtRFT7IRlAIAGjIQlEAAAAAABAv0BEAAAAAAAAsD8Q3AEhBQNAIAUgA0EBdCIAuEQAAAAAAADgP6AQ3AEhBiAFIAwQ3AEhCiAFIA0Q3AEhDiAJIAogBkQAAAAAAAAUQKIiD6KiIgqaENQBIQYgBSAAQQFyuEQAAAAAAADgP6AQ3AEhByAFIAwQ3AEhCCAFIA0Q3AEhCyACIANBKGxqIgAgBiAJIAggB0QAAAAAAAAUQKIiEKKiIgeaENQBIgiiOQMgIAAgCJogBqE5AxggAEQAAAAAAADwPyAIoSAJIBAgC6KiIgsgB6OiIhAgCEQAAAAAAADwP6AgCyALokTeRb7JPL0jQKAgByAHokTeRb7JPL0jQKCjn6IiCKFEAAAAAAAA4D+iIgtEAAAAAAAA8D8gBqEgCSAPIA6ioiIHIAqjoiIOIAZEAAAAAAAA8D+gIAcgB6JE3kW+yTy9I0CgIAogCqJE3kW+yTy9I0Cgo5+iIgahRAAAAAAAAOA/oiIKojkDECAAIA4gBqBEAAAAAAAA4D+iIgYgECAIoEQAAAAAAADgP6IiB6I5AwAgACAGIAuiIAcgCqKgOQMIIANBAWoiA0EIRw0AC0QAAAAAAADwPyAEIAFEAAAAAAAA4D+iRAAAAAAAAPC/oCIFIAQgBWMbIgUgBUQAAAAAAADwP2MbRBgtRFT7IRlAoiABoyILIAugIQ1BACEDRAAAAAAAAPA/IQgDQCALENIBIQUgCxDYASEGIA0Q0gEhCSANENgBIQogCCAFIAIgA0EobGoiACsDGCIMokQAAAAAAADwP6AgCSAAKwMgIg6ioCIPIA+iIAYgDKIgCiAOoqAiDCAMoqAiDEQAAAAAAAAAAGQEfCAAKwMAIAUgACsDCCIHoqAgCSAAKwMQIgWioCIJIAmiIAYgB6IgCiAFoqAiBSAFoqCfIAyfowVEAAAAAAAAAAALoiEIIANBAWoiA0EIRw0ACyACRAAAAAAAAPA/IAijRAAAAAAAAPA/IAhEAAAAAAAAAABkGyIFIAIrAwCiOQMAIAIgBSACKwMIojkDCCACIAUgAisDEKI5AxAgEUQAAAAAAAAAAGRFDQBBACEDA0AgAiADQShsaiIAKwMgIQYgACAAKwMQIAArAwAiBaM5AyAgACsDGCEJIAAgACsDCCAFozkDGCAAIAYgBaM5AxAgACAJIAWjOQMIIABEAAAAAAAA8D8gBaM5AwAgA0EBaiIDQQhHDQALC0EIIQAMBAtEAAAAAAAA8D8hBiAUKwMoIQVEAAAAAAAA8D8gBCABRAAAAAAAAOA/okQAAAAAAADwv6AiByAEIAdjGyIEIAREAAAAAAAA8D9jG0QYLURU+yEZQKIgAaMiARDSASELIAEQ2AFELUMc6+I2Gj8gBSAFRC1DHOviNho/YxsiASABoKMhBEQAAAAAAAAAACEFRAAAAAAAAPA/IQFEAAAAAAAAAAAhBwJAAkACQAJAAkAgFkEDaw4FAgEEAAMEC0QAAAAAAADwPyAEoSEIIAtEAAAAAAAAAMCiIQcgBEQAAAAAAADwP6AhAUQAAAAAAADwPyALoSIJRAAAAAAAAOA/oiIGIQUMAwtEAAAAAAAA8D8gBKEhCCALRAAAAAAAAADAoiEHIAREAAAAAAAA8D+gIQEgBJohBSAEIQYMAgtEAAAAAAAA8D8gBKEhCCAERAAAAAAAAPA/oCEBRAAAAAAAAPA/IQUgC0QAAAAAAAAAwKIiCSEHDAELIAREAAAAAAAA8D+gIgUhASALRAAAAAAAAADAoiIJIQdEAAAAAAAA8D8gBKEiBiEICyACIAggAaM5AyAgAiAHIAGjOQMYIAIgBSABozkDECACIAkgAaM5AwggAiAGIAGjOQMADAELIAJCADcDCCACQoCAgICAgID4PzcDACACQgA3AxAgAkIANwMYIAJCADcDIAtBASEADAELIABFDQAgAEECdLghBEQAAAAAAADwPyAAIABBAWsiFgR/A0AgFEE4aiAUQQRqRAAAAAAAAPA/IAAgFUF/c2pBAXRBAXK4RBgtRFT7IQlAoiAEoxDYASIBIAGgoxCWASACIBVBKGxqIgMgFCkDWDcDICADIBQpA1A3AxggAyAUKQNINwMQIAMgFCkDQDcDCCADIBQpAzg3AwAgFUEBaiIVIBZHDQALIBYFQQALIgNBf3NqQQF0QQFyuEQYLURU+yEJQKIgBKMQ2AEiASABoKMhAQJAIAMgFkcNACAGRAAAAAAAAPA/YQ0ARAAAAAAAAERARJqZmZmZmbk/IAYgAaIiASABRJqZmZmZmbk/YxsiASABRAAAAAAAAERAZBshAQsgFEE4aiAUQQRqIAEQlgEgAiADQShsaiICIBQpA1g3AyAgAiAUKQNQNwMYIAIgFCkDSDcDECACIBQpA0A3AwggAiAUKQM4NwMACyAUQeAAaiQAIAAL8wQCCn8EfAJAIAAoApQBIAAoApABIgZrIgVBAEwNACAFRQ0AIAZBACAF/AsACwJAIAAoAqABIAAoApwBIghrIgVBAEwNACAFRQ0AIAhBACAF/AsACwJAIAAoAjAiBUEATA0AIAEoAgAiASAEIAVsQQN0aiEKIAEgAyAFbEEDdGohCUEAIQEgBUEBRwRAIAVBAXEhCyAFQf7///8HcSEMA0AgBiABQQN0IgVqIAUgCWorAwA5AwACQCAEQQBOBEAgBSAIaiAFIApqKwMAOQMAIAYgBUEIciIFaiAFIAlqKwMAOQMAIAUgCGogBSAKaisDADkDAAwBCyAGIAVBCHIiBWogBSAJaisDADkDAAsgAUECaiEBIAdBAmoiByAMRw0ACyALRQ0BCyAGIAFBA3QiBWogBSAJaisDADkDACAEQQBIDQAgCCABQQN0IgVqIAUgCmorAwA5AwALIABBQGsgBiAIEJgBIAAoAjAiC0EATgRAIAAoAjwiBSAEQQAgBEEAThtsIQ0gAyAFbCEOIAtBAXQhASACKAIMIQwgAigCACEDIAAoApwBIQYgACgCkAEhCUEAIQUDQCAGIAVBA3QiB2orAwAhDyAGIAEgBWsgAXBBA3QiCGorAwAhECADIAUgDmpBA3QiCmogByAJaisDACIRIAggCWorAwAiEqBEAAAAAAAA4D+iOQMAIAogDGogDyAQoUQAAAAAAADgP6I5AwAgBEEATgRAIAMgBSANakEDdCIHaiAPIBCgRAAAAAAAAOA/ojkDACAHIAxqIBEgEqFEAAAAAAAA4L+iOQMACyAFIAtGIQcgBUEBaiEFIAdFDQALCwvtBAEHfCABKAIEKwMAIQMgASgCAC0AAEEBRgRARAAAAAAAAPA/IAIgAqCjIgQgBKIhBiADIASaohDUASEFAnwgBEQAAAAAAADwP2UEQEQAAAAAAADwPyAGoZ8gA6IQ0gEMAQsgBkQAAAAAAADwv6CfIAOiENsBCyEEIAAgBSAFoiIGOQMgIAAgBUQAAAAAAAAAwKIgBKIiBDkDGCAARBgtRFT7IQlAIAOjIgMgAyADIAOiIgWioiADIAKjIgIgAqJEAAAAAAAA8D8gBaEiAiACoqCjIAZEAAAAAAAA8D8gBKGgIgIgAqKin0QAAAAAAADQP6IiAjkDECAAIAI5AwAgACACRAAAAAAAAADAojkDCA8LIABEAAAAAAAA8D9EAAAAAAAA8D8gAiACoqMiBkQAAAAAAADwPyABKAIIKwMAIgShIgdEAAAAAAAA8D8gBCADRAAAAAAAAOA/ohDYASICIAKiIgKioSACoyIFoqJEAAAAAAAA8D8gBCAFoCIDoSICIAKioJ8iAqFEAAAAAAAA4D+iIAJEAAAAAAAA8D+gRAAAAAAAAOA/okQAAAAAAAAAACAGIAWiIAMgA6ChIAIgAqBEAAAAAAAAAECgoEQAAAAAAADQP6IiAiACRAAAAAAAAAAAYxufoEQAAAAAAADgP6IiAqM5AxggAEQAAAAAAADwPyAERAAAAAAAAOA/oiIIoSIJIAefIgehRAAAAAAAAOA/oiACozkDECAAIAggAqM5AwggACAJIAegRAAAAAAAAOA/oiACozkDACAAIAMgA6IgBiAEIAWioqEgAkQAAAAAAAAwQKKjIAKjOQMgC7QGAQx8IANEAAAAAAAAAABhBEAgAEIANwMIIABCgICAgICAgPg/NwMAIABCADcDECAAQgA3AxggAEIANwMgDwtEAAAAAAAA8D8gASAERAAAAAAAAOA/okQAAAAAAADwv6AiBiABIAZjGyIBIAFEAAAAAAAA8D9jG0QYLURU+yEZQKIgBKMiCUQAAAAAAAAkQCADmUQAAAAAAABEwKMQ3AEiBJ8iC6IiBkQAAAAAAADwP0QtQxzr4jYaPyACIAJELUMc6+I2Gj9jGyIHIAegoyIBmqIQ1AEiCCAIoiECIAEgAaIhBSACIAhEAAAAAAAAAMCiAnwgAUQAAAAAAADwP2UEQEQAAAAAAADwPyAFoZ8gBqIQ0gEMAQsgBUQAAAAAAADwv6CfIAaiENsBC6IiCEQAAAAAAADwP6CgIgEgAaIiDJ8iDUQAAAAAAAAAACAEIASiIg5EAAAAAAAA8D9EGC1EVPshCUAgCaMiASABIASioqEiBSAFoiABIAuiIAejIgUgBaIiBaCiIAQgASABoqEiASABoiAFoKMgAkQAAAAAAADwPyAIoaAiASABoiIPoiIFIAVEAAAAAAAAAABjG58iAaEhECANIAGgRAAAAAAAAOA/oiIBRAAAAAAAAAAAIAEgAaIgDiALIAYgCaMiAaIgB6MiByAHoiIHRAAAAAAAAPA/IAEgBCABoqKhIgkgCaKgoiAEIAEgAaKhIgQgBKIgB6CjIAZEAAAAAAAA4D+iENgBIgQgBKIiBCAPokQAAAAAAADwPyAEoSIBIAyiIgagIAJEAAAAAAAAEECiIAQgAUQAAAAAAAAQQKKiIgGioaIgBqEgBCAFoqEgAaMiAaAiBCAERAAAAAAAAAAAYxufoEQAAAAAAADgP6IiBEQAAAAAAAAAAGQEQCABIAREAAAAAAAAEMCioyEKCyAQRAAAAAAAAOA/oiEBIANEAAAAAAAAAABjBEAgACACOQMgIAAgCDkDGCAAIAo5AxAgACABOQMIIAAgBDkDAA8LIAAgCiAEozkDICAAIAEgBKM5AxggACACIASjOQMQIAAgCCAEozkDCCAARAAAAAAAAPA/IASjOQMAC+0EAgt/BXwCQCAAKAIAIghBAEwNACAAKAIcIQUDQCAFIARBAnRqKAIAIgMgBEoEQCABIARBA3QiBmoiBysDACEOIAcgASADQQN0IgNqIgsrAwA5AwAgCyAOOQMAIAIgBmoiBisDACEOIAYgAiADaiIDKwMAOQMAIAMgDjkDAAsgBEEBaiIEIAhHDQALIAhBAUYNAEEAIQQDQCACIARBA3QiA0EIciIFaiIGKwMAIQ4gASAFaiIHIAEgA2oiBSsDACAHKwMAIg+hOQMAIAYgAiADaiIDKwMAIA6hOQMAIAUgDyAFKwMAoDkDACADIA4gAysDAKA5AwAgBEEDaiEDIARBAmohBCADIAhIDQALQQQhCiAIQQRJDQAgACgCBCEMIAAoAhAhDQNAIApBAXUhBkEAIQkDQCACIAYgCWpBA3QiBGoiBSsDACEOIAEgBGoiAyABIAlBA3QiB2oiBCsDACADKwMAIg+hOQMAIAUgAiAHaiIDKwMAIA6hOQMAIAQgDyAEKwMAoDkDACADIA4gAysDAKA5AwBBASEEIAZBAUoEQANAIAEgBCAJaiIDIAZqQQN0IgVqIgcgASADQQN0IgtqIgMrAwAgDCAEQQN0IgBqKwMAIg4gBysDACIPoiAAIA1qKwMAIhAgAiAFaiIHKwMAIhGioSISoTkDACAHIAIgC2oiBSsDACAQIA+iIA4gEaKgIg6hOQMAIAMgEiADKwMAoDkDACAFIA4gBSsDAKA5AwAgBEEBaiIEIAZHDQALCyAJIApqIgkgCEgNAAsgDSAGQQN0IgRqIQ0gBCAMaiEMIApBAXQiCiAITA0ACwsLqQQBCX8gACgCCCIDIAAoAgAiBmtBAnUgAU8EQAJAIAAoAgQiBSAGa0ECdSIJIAEgASAJSxsiC0UNACACKAIAIQQgBiEDIAsiB0EHcSIKBEADQCADIAQ2AgAgB0EBayEHIANBBGohAyAIQQFqIgggCkcNAAsLIAtBCEkNAANAIAMgBDYCHCADIAQ2AhggAyAENgIUIAMgBDYCECADIAQ2AgwgAyAENgIIIAMgBDYCBCADIAQ2AgAgA0EgaiEDIAdBCGsiBw0ACwsgASAJSwRAIAUgASAJa0ECdGohAyACKAIAIQQDQCAFIAQ2AgAgBUEEaiIFIANHDQALIAAgAzYCBA8LIAAgBiABQQJ0ajYCBA8LIAYEQCAAIAY2AgQgBhDsASAAQQA2AgggAEIANwIAQQAhAwsCQCABQYCAgIAETw0AQf////8DIANBAXUiBCABIAEgBEkbIANB/P///wdPGyIDQYCAgIAETw0AIAAgA0ECdCIDEOsBIgg2AgAgACADIAhqNgIIIAIoAgAhBCAIIQMgAUECdCIKQQRrIgFBAnZBAWpBB3EiBwRAA0AgAyAENgIAIANBBGohAyAFQQFqIgUgB0cNAAsLIAggCmohBSABQRxPBEADQCADIAQ2AhwgAyAENgIYIAMgBDYCFCADIAQ2AhAgAyAENgIMIAMgBDYCCCADIAQ2AgQgAyAENgIAIANBIGoiAyAFRw0ACwsgACAFNgIEDwsQCwALCgAgABCEARDsAQsMACAAKAKQ+gNBAEoLyV0EHX8dfAV9AX4CfCAAKQPA+gMiQUIAUwRAIAArAzAMAQsgASBBfbkgACsDCKMLIR8gACABNwPA+gMgAEEBOgC4+gMCQAJAIAAoApD6AyICQQBKBEAgAkEDcSEGQQEhBwJAIAJBBE8EQCACQfz///8HcSEFA0AgACADQQd0aiICKALA4gMEQCAAQQA6ALj6A0EAIQcLIAIoAsDjAwRAIABBADoAuPoDQQAhBwsgAigCwOQDBEAgAEEAOgC4+gNBACEHCyACKALA5QMEQCAAQQA6ALj6A0EAIQcLIANBBGohAyAJQQRqIgkgBUcNAAsgBkUNAQsDQCAAIANBB3RqKALA4gMEQCAAQQA6ALj6A0EAIQcLIANBAWohAyAEQQFqIgQgBkcNAAsLIAdBAXFFDQELIAAoApQHIAAoApAHIgJrIgNBAEwNASADRQ0BIAJBACAD/AsADAELIAAoArgHIAAoArQHIgNrQQZ1IglBAEwNAAJAIAlBA3EiBEUEQCAJIQIMAQtBACEHIAkhAgNAIANCADcDCCADQoCAgICAgID4PzcDACADQgA3AxAgA0IANwMYIANCADcDICADQgA3AyggA0IANwM4IANCgICAgICAgPg/NwMwIAJBAWshAiADQUBrIQMgB0EBaiIHIARHDQALCyAJQQRJDQADQCADQgA3AwggA0KAgICAgICA+D83AwAgA0IANwMQIANCADcDGCADQgA3AyAgA0IANwMoIANCADcDSCADQoCAgICAgID4PzcDQCADQgA3AzggA0KAgICAgICA+D83AzAgA0IANwNQIANCADcDWCADQgA3A2AgA0IANwNoIANCgICAgICAgPg/NwOAASADQgA3A3ggA0KAgICAgICA+D83A3AgA0IANwOIASADQgA3A5ABIANCADcDmAEgA0IANwOgASADQgA3A6gBIANCgICAgICAgPg/NwPAASADQgA3A7gBIANCgICAgICAgPg/NwOwASADQgA3A8gBIANCADcD0AEgA0IANwPYASADQgA3A+ABIANCADcD6AEgA0IANwP4ASADQoCAgICAgID4PzcD8AEgA0GAAmohAyACQQRKIQcgAkEEayECIAcNAAsLIABBADoAufoDIB9EAAAAAAAABMCjENQBISAgACgCkPoDIgNBAEoEQEQAAAAAAADwPyAgoSEzIABBkMIDaiEVIAArAwgiICAAKAIct6MiKyAgIAAoAhS3oyIvoyE0IABB7ABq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DQAaIAK4RBgtRFT7IRlAoiAAKAIUt6MiIRDSASEfICEQ2AEhJEQAAAAAAAAAACAjIB+iRAAAAAAAAPA/oCAiICEgIaAiIRDSASIpoqAiJSAloiAjICSiICIgIRDYASIloqAiISAhoqAiIUQAAAAAAAAAAGRFDQAaICogJiAfoqAgKCApoqAiICAgoiAmICSiICggJaKgIiAgIKKgnyAhn6MiICAgogshICADKAIcIAJBA3RqICA5AwAgAkEBaiICIAAoAhhIDQALCyAGIAspAyg3A+gCIAYgCykDEDcD0AIgBiALKQMgNwPgAiAGIAspAxg3A9gCIAYgCykDCDcDyAIgBiALKQMANwPAAkEAIQggBkEANgLoAiAGQoCAgICAgICUQDcD0AIgBkIANwMIIAZCgICAgICAgPg/NwMAIAZCADcDECAGQgA3AxggBkIANwMgIAZCADcDMCAGQoCAgICAgID4PzcDKCAGQgA3AzggBkIANwNAIAZCADcDSCAGQgA3A1ggBkKAgICAgICA+D83A1AgBkIANwNgIAZCADcDaCAGQgA3A3AgBkIANwOAASAGQoCAgICAgID4PzcDeCAGQgA3A4gBIAZCADcDkAEgBkIANwOYASAGQgA3A6gBIAZCgICAgICAgPg/NwOgASAGQgA3A7ABIAZCADcDuAEgBkIANwPAASAGQoCAgICAgID4PzcDyAEgBkIANwPQASAGQgA3A9gBIAZCADcD4AEgBkIANwPoASAGQoCAgICAgID4PzcD8AEgBkIANwP4ASAGQgA3A4ACIAZCADcDiAIgBkIANwOQAiAGQoCAgICAgID4PzcDmAIgBkIANwOgAiAGQgA3A6gCIAZCADcDsAIgBkIANwO4AiALKAIAQQJHBEAgBkHAAmogACsDCCAGQQIQlAEhCAtEAAAAAAAAJEBEMzMzMzMz078Q3AEhLCALKwMYISAgACgCICECIANBfzYChBIgAyACNgKAEiACQQBMDQAgLER7FK5H4XqEPyAgRH0/NV66SQlAoiIgICBEexSuR+F6hD9jGyItoiEuIAsoAgAhAkEAIQoDQAJAAkAgAkECRwRARAAAAAAAADRAISogCEEATARARAAAAAAAAPA/ISMMAgsgCrhEGC1EVPshGUCiISZEAAAAAAAA8D8hI0EAIQUDQCAmIAAoAhy3oyIgENIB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BjYC9HYLC7oHAgR/AXwjAEHwCmsiASQAA0AgAUGABGogAkECdGpEVVVVVVXVdEAgArhEAAAAAADAX0CjENwBRAAAAAAAAEVAorY4AgAgAkEBaiICQYABRw0ACyABQYABNgLkCiABIAFBgARqNgLsCiABIAE2AugKA0AgASADQQJ0aiICQoCAgPyDgIDAPzcDGCACQoCAgPyDgIDAPzcDECACQoCAgPyDgIDAPzcDCCACQoCAgPyDgIDAPzcDACADQQhqIgNBgAFHDQALIAFCADcDqAggAUKAgICAgICA+D83A6AIIAFCADcDsAggAUIANwO4CCABQgA3A8AIIAFCADcD0AggAUKAgICAgICA+D83A8gIIAFCADcD2AggAUIANwPgCCABQgA3A+gIIAFCADcD+AggAUKAgICAgICA+D83A/AIIAFCADcDgAkgAUIANwOICSABQgA3A5AJIAFCADcDoAkgAUKAgICAgICA+D83A5gJIAFCADcDqAkgAUIANwOwCSABQgA3A7gJIAFCADcDyAkgAUKAgICAgICA+D83A8AJIAFCADcD0AkgAUIANwPYCSABQgA3A+AJIAFCgICAgICAgPg/NwPoCSABQgA3A/AJIAFCADcD+AkgAUIANwOACiABQgA3A4gKIAFCgICAgICAgPg/NwOQCiABQgA3A5gKIAFCADcDoAogAUIANwOoCiABQgA3A7AKIAFCgICAgICAgPg/NwO4CiABQgA3A8AKIAFCADcDyAogAUIANwPQCiABQgA3A9gKIAEgAUHsCmo2ApwIIAEgAUHoCmo2ApgIIAEgAUHkCmo2ApQIIAEgAUGgCGo2ApAIIAEgADYCjAggACgCkOsFIgIgACgClOsFIgRHBEAgAEEQaiEAA0AgACACKAIAQZAfbGoiAy0ANEEBRgRAIAFBjAhqIAMQVQsgAkEEaiICIARHDQALC0EAIQMDQCAFIAEgA0ECdGoiAioCALsiBUSN7bWg98awPiAFRI3ttaD3xrA+ZBugIAIqAgS7IgVEje21oPfGsD4gBUSN7bWg98awPmQboCACKgIIuyIFRI3ttaD3xrA+IAVEje21oPfGsD5kG6AgAioCDLsiBUSN7bWg98awPiAFRI3ttaD3xrA+ZBugIQUgA0EEaiIDQYABRw0ACyAFRAAAAAAAAIA/ohDWASEFIAFB8ApqJAAgBUQAAAAAAAA0wKIiBUQAAAAAAABCwCAFRAAAAAAAAELAZBsiBUQAAAAAAABCQCAFRAAAAAAAAEJAYxsLpwEBAX8jAEEQayICJAAgACgCACAAKAIERgRAIAJCADcDCCAAQYAQIAJBCGoQHiACQgA3AwggAEEMakGACCACQQhqEB4gAkGAgOijfDYCCCAAQRhqQYAIIAJBCGoQBwsCQCABRQ0AIAAoAiwgACgCMEcNACACQgA3AwggAEEsakGAwAAgAkEIahAeIAJCADcDCCAAQThqQYAgIAJBCGoQHgsgAkEQaiQAC5cOAhF8An8CQAJAAkACQAJAAkAgACgCEA4FBAABAgMFCyADKwMYIRMgAysDECEUIAMrAwghCSADKwMAIQggBkEASgRAIAa4IRVBACEAA0AgCSEWIAIrAwghFyABKwMIIQwgAisDGCEYIAErAxghDyACKwMQIQ4gASsDECEJIAIrAyAhESABKwMgIRAgBCAAQQN0aiIZIAggASsDACIKIABBAWoiB7ggFaMiCyACKwMAIAqhoqAgGSsDACIKoqAiCDkDACAKIAkgCyAOIAmhoqCiIBAgCyARIBChoqAgCKKhIQkgFiAKIAwgCyAXIAyhoqCiIA8gCyAYIA+hoqAgCKKhoCEIIAciACAGRw0ACwsgAyATOQMYIAMgFDkDECADIAk5AwggAyAIOQMADwsgAysDGCEJIAMrAxAhCCADKwMIIRMgAysDACEUIAZBAEoEQCAGuCEVQQAhAANAIAkhFiACKwMIIRcgASsDCCEMIAIrAxghGCABKwMYIQ8gAisDECEOIAErAxAhCSACKwMgIREgASsDICEQIAUgAEEDdGoiGSAIIAErAwAiCiAAQQFqIge4IBWjIgsgAisDACAKoaKgIBkrAwAiCqKgIgg5AwAgCiAJIAsgDiAJoaKgoiAQIAsgESAQoaKgIAiioSEJIBYgCiAMIAsgFyAMoaKgoiAPIAsgGCAPoaKgIAiioaAhCCAHIgAgBkcNAAsLIAMgCTkDGCADIAg5AxAgAyATOQMIIAMgFDkDAA8LIAMrAxghDiADKwMQIREgAysDCCEJIAMrAwAhDSAGQQBKBEAgBrghDwNAIAkhFiACKwMYIRAgASsDGCEKIAIrAwghEyABKwMIIQsgAisDICEUIAErAyAhCSACKwMQIRUgASsDECEMIAQgGUEDdCIHaiIAIAArAwAiEiAFIAdqIgcrAwAiF6FEAAAAAAAA4D+iIhggDSABKwMAIg0gGUEBaiIZuCAPoyIIIAIrAwAgDaGioCASIBegRAAAAAAAAOA/oiISoqAiDaA5AwAgByANIBihOQMAIAwgCCAVIAyhoqAgEqIgCSAIIBQgCaGioCANoqEhCSAWIAsgCCATIAuhoqAgEqIgCiAIIBAgCqGioCANoqGgIQ0gBiAZRw0ACwsgAyAOOQMYIAMgETkDECADIAk5AwggAyANOQMADwsgAysDGCEOIAMrAxAhESADKwMIIQkgAysDACENIAZBAEoEQCAGuCEPA0AgCSEWIAIrAxghECABKwMYIQogAisDCCETIAErAwghCyACKwMgIRQgASsDICEJIAIrAxAhFSABKwMQIQwgBCAZQQN0IgdqIgAgACsDACISIAUgB2oiBysDACIXoEQAAAAAAADgP6IiGCANIAErAwAiDSAZQQFqIhm4IA+jIgggAisDACANoaKgIBIgF6FEAAAAAAAA4D+iIhKioCINoDkDACAHIBggDaE5AwAgDCAIIBUgDKGioCASoiAJIAggFCAJoaKgIA2ioSEJIBYgCyAIIBMgC6GioCASoiAKIAggECAKoaKgIA2ioaAhDSAGIBlHDQALCyADIA45AxggAyAROQMQIAMgCTkDCCADIA05AwAPCyAHBEAgAysDGCETIAMrAxAhFCADKwMIIQkgAysDACEIIAZBAEoEQCAGuCEVQQAhAANAIAkhFiACKwMIIRcgASsDCCEMIAIrAxghGCABKwMYIQ8gAisDECEOIAErAxAhCSACKwMgIREgASsDICEQIAQgAEEDdGoiGSAIIAErAwAiCiAAQQFqIge4IBWjIgsgAisDACAKoaKgIBkrAwAiCqKgIgg5AwAgCiAJIAsgDiAJoaKgoiAQIAsgESAQoaKgIAiioSEJIBYgCiAMIAsgFyAMoaKgoiAPIAsgGCAPoaKgIAiioaAhCCAHIgAgBkcNAAsLIAMgEzkDGCADIBQ5AxAgAyAJOQMIIAMgCDkDAA8LIAEhB0EAIQEgAysDGCEOIAMrAxAhEiADKwMIIREgAysDACEIIAZBAEoEQCAGuCEUA0AgDiEJIBEhFiACKwMIIRUgBysDCCEKIAIrAxghFyAHKwMYIQsgAisDECETIAcrAxAhESACKwMgIRggBysDICEMIAQgAUEDdCIaaiIZIAggBysDACIPIAFBAWoiALggFKMiDiACKwMAIA+hoqAiECAZKwMAIg+ioCIIOQMAIAUgGmoiASASIBAgASsDACIQoqAiEjkDACAPIBEgDiATIBGhoqAiE6IgDCAOIBggDKGioCIMIAiioSERIBYgDyAKIA4gFSAKoaKgIgqiIAsgDiAXIAuhoqAiCyAIoqGgIQggEyAQoiAMIBKioSEOIAkgCiAQoiALIBKioaAhEiAAIgEgBkcNAAsLIAMgDjkDGCADIBI5AxAgAyAROQMIIAMgCDkDAAsLzAwBDHwCQAJAAkACQAJAAkAgACgCEA4FBAABAgMFCyACKwMYIRAgAisDECERIAIrAwghCSACKwMAIQcCQCAFQQBMDQAgASsDICEOIAErAxghDyABKwMQIQsgASsDCCENIAErAwAhDEEAIQEgBUEBRwRAIAVBAXEhBiAFQf7///8HcSEAQQAhBQNAIAMgAUEDdGoiBCAHIAwgBCsDACIIoqAiBzkDACAEIAkgDSAIoiAPIAeioaAgDCAEKwMIIgmioCIKOQMIIAsgCKIgDiAHoqEgDSAJoiAPIAqioaAhByALIAmiIA4gCqKhIQkgAUECaiEBIAVBAmoiBSAARw0ACyAGRQ0BCyADIAFBA3RqIgMgByAMIAMrAwAiCKKgIgo5AwAgCSANIAiiIA8gCqKhoCEHIAsgCKIgDiAKoqEhCQsgAiAQOQMYIAIgETkDECACIAk5AwggAiAHOQMADwsgAisDGCEJIAIrAxAhByACKwMIIRAgAisDACERAkAgBUEATA0AIAErAyAhDiABKwMYIQ8gASsDECELIAErAwghDSABKwMAIQxBACEBIAVBAUcEQCAFQQFxIQYgBUH+////B3EhAEEAIQUDQCAEIAFBA3RqIgMgByAMIAMrAwAiCKKgIgc5AwAgAyAJIA0gCKIgDyAHoqGgIAwgAysDCCIJoqAiCjkDCCALIAiiIA4gB6KhIA0gCaIgDyAKoqGgIQcgCyAJoiAOIAqioSEJIAFBAmohASAFQQJqIgUgAEcNAAsgBkUNAQsgBCABQQN0aiIDIAcgDCADKwMAIgiioCIKOQMAIAkgDSAIoiAPIAqioaAhByALIAiiIA4gCqKhIQkLIAIgCTkDGCACIAc5AxAgAiAQOQMIIAIgETkDAA8LIAIrAxghESACKwMQIRIgAisDCCEJIAIrAwAhCCAFQQBKBEAgASsDICEPIAErAxghCyABKwMQIQ0gASsDCCEMIAErAwAhEEEAIQEDQCAJIQogAyABQQN0IgBqIgYgBisDACIHIAAgBGoiACsDACIJoUQAAAAAAADgP6IiDiAIIBAgByAJoEQAAAAAAADgP6IiB6KgIgigOQMAIAAgCCAOoTkDACANIAeiIA8gCKKhIQkgCiAMIAeiIAsgCKKhoCEIIAFBAWoiASAFRw0ACwsgAiAROQMYIAIgEjkDECACIAk5AwggAiAIOQMADwsgAisDGCERIAIrAxAhEiACKwMIIQkgAisDACEIIAVBAEoEQCABKwMgIQ8gASsDGCELIAErAxAhDSABKwMIIQwgASsDACEQQQAhAQNAIAkhCiADIAFBA3QiAGoiBiAGKwMAIgcgACAEaiIAKwMAIgmgRAAAAAAAAOA/oiIOIAggECAHIAmhRAAAAAAAAOA/oiIHoqAiCKA5AwAgACAOIAihOQMAIA0gB6IgDyAIoqEhCSAKIAwgB6IgCyAIoqGgIQggAUEBaiIBIAVHDQALCyACIBE5AxggAiASOQMQIAIgCTkDCCACIAg5AwAPCyABKwMgIQkgASsDGCEKIAErAxAhDiABKwMIIQ8gASsDACELIAIrAxghDSACKwMQIRAgAisDCCEIIAIrAwAhBwJAIAYEQCAFQQBMDQFBACEBIAVBAUcEQCAFQQFxIQYgBUH+////B3EhAEEAIQUDQCADIAFBA3RqIgQgByALIAQrAwAiDKKgIgc5AwAgBCAIIA8gDKIgCiAHoqGgIAsgBCsDCCIIoqAiETkDCCAOIAyiIAkgB6KhIA8gCKIgCiARoqGgIQcgDiAIoiAJIBGioSEIIAFBAmohASAFQQJqIgUgAEcNAAsgBkUNAgsgAyABQQN0aiIDIAcgCyADKwMAIgyioCILOQMAIAggDyAMoiAKIAuioaAhByAOIAyiIAkgC6KhIQgMAQsgBUEATA0AQQAhAQNAIA0hESAIIRIgAyABQQN0IgBqIgYgByALIAYrAwAiDaKgIgc5AwAgACAEaiIAIBAgCyAAKwMAIgyioCIQOQMAIA4gDaIgCSAHoqEhCCASIA8gDaIgCiAHoqGgIQcgDiAMoiAJIBCioSENIBEgDyAMoiAKIBCioaAhECABQQFqIgEgBUcNAAsLIAIgDTkDGCACIBA5AxAgAiAIOQMIIAIgBzkDAAsL4QwDDn8EfAV+IwBBkAFrIg4kAAJAIAAgAUGQH2xqIghBkBhqLQAAQQFHDQAgBEEDdCIMRSILRQRAIAAoAuzHByACIAz8CgAACyALDQAgACgC+McHIAMgDPwKAAALIAAgCEEQaiIJIAIgAyAEIAUgAC0Aq8kHQQFGBH8gCS0AiR9BAXMFQQALQQFxIAYgBxC8ASETAkAgCS0AgBhBAUcNAAJAIAktAIEYQQFGBEBBASEUIAAgAUEPbGoiCEHY9wdqLQAADQEgCEHQ9wdqIggtAAkNASAILQAKDQEgCC0ACw0BIAgtAAwNASAAIAEQtQENASAILQAADQEgCC0AAg0BC0EAIRQgCS0AiB8NACAJQdgTaiAAKALsxwcgACgC+McHIAIgAyAEIBMgBUEBc0QAAAAAAADwv0EAEL4BDAELQQAhDAJAIAktAIgfQQFHDQAgCS0AgRhBAUYEQCAJKALgGkEARyAJKwPoGkQAAAAAAAAAAGJxIRULIAkoAvgaIg1FDQAgACgCwLwJIQwgBEEATA0AIAAoArS8CSAAKAK0yQcgACgCsMkHa0EDdiABbEEDdGohDyAEQQFrQQV2IRIgCSsDgB8hF0EAIQggBCEGQQAhBwNAIBchFiAPIAgiC0EDdGorAwAhFwJAIAQgB2siCkEATA0AIBcgFqEhGCAMIAdBAnRqIQhBICAKIApBIE8buCEZQgAhGiAGQQJPBEBBIEEBIAYgBkEBTRsiCiAKQSBPG60iGkIBgyEcIBpCPoMhHUIAIRpCACEbA0AgCCAap0ECdGogFiAYIBpCAYQiHrogGaOioLY4AgAgCCAep0ECdGogFiAYIBpCAnwiGrogGaOioLY4AgAgG0ICfCIbIB1SDQALIBxQDQELIAggGqciCkECdGogFiAYIApBAWq4IBmjoqC2OAIACyAGQSBrIQYgC0EBaiEIIAdBIGohByALIBJHDQALIAkgFzkDgB8gDUECRw0AIARBA3EhCkEAIQZBACEHIARBBE8EQCAEQfz///8HcSEPQQAhCwNAIAwgB0ECdGoiCEMAAIA/IAgqAgCTOAIAIAhDAACAPyAIKgIEkzgCBCAIQwAAgD8gCCoCCJM4AgggCEMAAIA/IAgqAgyTOAIMIAdBBGohByALQQRqIgsgD0cNAAsgCkUNAQsDQCAMIAdBAnRqIghDAACAPyAIKgIAkzgCACAHQQFqIQcgBkEBaiIGIApHDQALCyAEQQBMDQAgACgCqLwJIAAoArTJByAAKAKwyQdrQQN2IAFsQQN0aiEPIAVBAXMhCiAJQdgTaiELIAlB+BJqIRJBACEGQQAhCANAAkAgFEUEQCAOQTBqIBJB4AD8CgAADAELIA5BMGoiBSAAIAFBkB9sakGIE2pB4AD8CgAAIAUhDSAFIABB0PcHaiIRIAFBD2wiB0EIaiIQai0AAEEBRgR/IAAoAoj7ByAAKAKg+wcgEGxBA3RqIAZBA3RqBSANCysDADkDACAFIBEgB0EJaiINai0AAEEBRwR/IAVBEGoFIAAoAoj7ByAAKAKg+wcgDWxBA3RqIAZBA3RqCysDADkDECAFIBEgB0EKaiINai0AAEEBRwR/IAVBKGoFIAAoAoj7ByAAKAKg+wcgDWxBA3RqIAZBA3RqCysDADkDKCAFQTBqIhAhDSAQIBEgB0ELaiIQai0AAEEBRgR/IAAoAoj7ByAAKAKg+wcgEGxBA3RqIAZBA3RqBSANCysDADkDACARIAdBDGoiB2otAABBAUYEQCAAKAKI+wcgACgCoPsHIAdsQQN0aiAGQQN0aisDACEWIAUCfCAFLQAYQQFGBEAgFkQAAAAAAAAuQKJEAAAAAAAA8D+gDAELRAAAAAAAQI9AIBYQ3AELOQMgCyAOIAAgASAGEL8BIAsgDiAOQTBqIAArAwAQrQELIAsgCEEDdCIHIAAoAuzHB2ogACgC+McHIAdqIAIgB2ogAyAHakEgIAQgCGsiByAHQSBOGyATIAogFQR8IA4rAzAgCSsD6BogDyAGQQN0aisDAKKgIhZEAAAAAAAAAAAgFkQAAAAAAAAAAGQbIhZEAAAAAAAAQkAgFkQAAAAAAABCQGMbBUQAAAAAAADwvwsgDCAIQQJ0akEAIAwbEL4BIAZBAWohBiAIQSBqIgggBEgNAAsLIA5BkAFqJAALywMBBX8gAi0AACEEAkACQCABLQDgEEEBRw0AIAEtAOEQQQFxDQBBASEDIARBAXFFDQAgAigCBEEBayIFQQdLDQBBkwEgBXZBAXENAQsgASAAa0EQayEFAkAgAS0AAEEBRw0AIAEtAJAYQQFHDQAgASgCCCIDQQhLDQBBASADdEGmAnFFDQAgACAFakHBGGotAAANAEEBIQMgBEEBcUUNACACKAIEQQFrIgZBB0sNAEGTASAGdkEBcQ0BCwJAIAAtAIX7B0EBRw0AIARBAXFFDQAgBUGQH20iBkEPbCEFAkACQCAAKALsuglBAkcNAEEBIQQgAS0AiR9BAXENACACKAIEIgdBCEsNAkEBIQNBASAHdEGmAnFFDQIgACAFakHR9wdqLQAADQMgACAGELUBRQ0BDAMLIAAgBWpB0PcHaiIELQAABEBBASEDDAMLQQEhAyAELQABDQIgBC0AAg0CIAAgBhC1AQ0CCyAALQC5+gcEQAwCCyACLQAAIQQLQQAhAyAALQCQ/QdBAUcNACABKwOIGEQAAAAAAAAAAGRFDQAgBEEBcUUNACAAKALsuglBAkYNACABLQDgECABLQDhEHFBAXMhAwsgA0EBcQulbgJ1fAh/IAYEQAJAAkACQAJAAkACQAJAAkAgAEEBaw4HAAECAwQFBgcLIAIoAgAiACsDCCEIIAArAwAhDwJAIAVBAEwNACABKAIAIgQrAyAhDCAEKwMYIQcgBCsDECERIAQrAwghECAEKwMAIRZBACEEIAVBAUcEQCAFQQFxIQYgBUH+////B3EhAUEAIQIDQCADIARBA3RqIgUgDyAWIAUrAwAiCqKgIg85AwAgBSAIIBAgCqIgByAPoqGgIBYgBSsDCCIIoqAiCTkDCCARIAqiIAwgD6KhIBAgCKIgByAJoqGgIQ8gESAIoiAMIAmioSEIIARBAmohBCACQQJqIgIgAUcNAAsgBkUNAQsgAyAEQQN0aiIDIA8gFiADKwMAIgqioCIJOQMAIAggECAKoiAHIAmioaAhDyARIAqiIAwgCaKhIQgLIAAgCDkDCCAAIA85AwAPCyACKAIEIgArAwghDyAAKwMAIQggAigCACIGKwMIIQkgBisDACEMIAVBAEoEQCABKAIEIgQrAyAhECAEKwMYIRYgBCsDECEYIAQrAwghISAEKwMAIRcgASgCACIEKwMgIQsgBCsDGCEVIAQrAxAhGSAEKwMIIRogBCsDACEfQQAhBANAIAkhByAPIREgAyAEQQN0aiICIAggFyAMIB8gAisDACIPoqAiCqKgIgg5AwAgGSAPoiALIAqioSEJIAcgGiAPoiAVIAqioaAhDCAYIAqiIBAgCKKhIQ8gESAhIAqiIBYgCKKhoCEIIARBAWoiBCAFRw0ACwsgBiAJOQMIIAYgDDkDACAAIA85AwggACAIOQMADwsgAigCCCIAKwMIIQogACsDACEJIAIoAgQiBisDCCEIIAYrAwAhDCACKAIAInwrAwghByB8KwMAIREgBUEASgRAIAEoAggiBCsDICEhIAQrAxghFyAEKwMQIQsgBCsDCCEVIAQrAwAhGSABKAIEIgQrAyAhGiAEKwMYIR8gBCsDECEiIAQrAwghIyAEKwMAISQgASgCACIEKwMgIRsgBCsDGCEeIAQrAxAhICAEKwMIIQ0gBCsDACElQQAhBANAIAchECAIIRYgCiEYIAMgBEEDdGoiAiAJIBkgDCAkIBEgJSACKwMAIgiioCIKoqAiD6KgIgk5AwAgICAIoiAbIAqioSEHIBAgDSAIoiAeIAqioaAhESAiIAqiIBogD6KhIQggFiAjIAqiIB8gD6KhoCEMIAsgD6IgISAJoqEhCiAYIBUgD6IgFyAJoqGgIQkgBEEBaiIEIAVHDQALCyB8IAc5AwggfCAROQMAIAYgCDkDCCAGIAw5AwAgACAKOQMIIAAgCTkDAA8LQQAhACACKAIMIgQrAwghByAEKwMAIQ8gAigCCCIGKwMIIQggBisDACEhIAIoAgQifCsDCCEJIHwrAwAhCyACKAIAIn0rAwghCiB9KwMAIRsgBUEASgRAIAEoAgwiAisDICEeIAIrAxghICACKwMQIQ0gAisDCCETIAIrAwAhDiABKAIIIgIrAyAhEiACKwMYIRQgAisDECEcIAIrAwghHSACKwMAIRUgASgCBCICKwMgIRkgAisDGCEaIAIrAxAhHyACKwMIISIgAisDACEjIAEoAgAiAisDICEkIAIrAxghJSACKwMQISYgAisDCCEnIAIrAwAhKANAIAohDCAJIRAgCCERIAchFyADIABBA3RqIgIgAisDACIIICiiIBugIgcgI6IgC6AiFiAVoiAhoCIYIA6iIA+gIg85AwAgCCAmoiAHICSioSEKIAwgCCAnoiAHICWioaAhGyAHIB+iIBYgGaKhIQkgECAHICKiIBYgGqKhoCELIBYgHKIgGCASoqEhCCARIBYgHaIgGCAUoqGgISEgGCANoiAPIB6ioSEHIBcgGCAToiAPICCioaAhDyAAQQFqIgAgBUcNAAsLIH0gCjkDCCB9IBs5AwAgfCAJOQMIIHwgCzkDACAGIAg5AwggBiAhOQMAIAQgBzkDCCAEIA85AwAPC0EAIQAgAigCECIEKwMIIQcgBCsDACEYIAIoAgwiBisDCCEIIAYrAwAhGyACKAIIInwrAwghCSB8KwMAIR4gAigCBCJ9KwMIIQogfSsDACEgIAIoAgAifisDCCEMIH4rAwAhDSAFQQBKBEAgASgCECICKwMgIRMgAisDGCEOIAIrAxAhEiACKwMIIRQgAisDACEcIAEoAgwiAisDICEdIAIrAxghFSACKwMQIRkgAisDCCEaIAIrAwAhHyABKAIIIgIrAyAhIiACKwMYISMgAisDECEkIAIrAwghJSACKwMAISYgASgCBCICKwMgIScgAisDGCEoIAIrAxAhKSACKwMIISogAisDACErIAEoAgAiAisDICEsIAIrAxghLSACKwMQIS4gAisDCCEvIAIrAwAhMANAIAwhECAKIREgCSEXIAghDyAHIRYgAyAAQQN0aiICIAIrAwAiCSAwoiANoCIHICuiICCgIgggJqIgHqAiISAfoiAboCILIByiIBigIhg5AwAgCSAuoiAHICyioSEMIBAgCSAvoiAHIC2ioaAhDSAHICmiIAggJ6KhIQogESAHICqiIAggKKKhoCEgIAggJKIgISAioqEhCSAXIAggJaIgISAjoqGgIR4gISAZoiALIB2ioSEIIA8gISAaoiALIBWioaAhGyALIBKiIBggE6KhIQcgFiALIBSiIBggDqKhoCEYIABBAWoiACAFRw0ACwsgfiAMOQMIIH4gDTkDACB9IAo5AwggfSAgOQMAIHwgCTkDCCB8IB45AwAgBiAIOQMIIAYgGzkDACAEIAc5AwggBCAYOQMADwtBACEAIAIoAhQiBCsDCCEHIAQrAwAhCyACKAIQIgYrAwghCCAGKwMAIQ0gAigCDCJ8KwMIIQkgfCsDACETIAIoAggifSsDCCEKIH0rAwAhDiACKAIEIn4rAwghDCB+KwMAIRIgAigCACJ/KwMIIRAgfysDACEUIAVBAEoEQCABKAIUIgIrAyAhHCACKwMYIR0gAisDECEVIAIrAwghGSACKwMAIRogASgCECICKwMgIR8gAisDGCEiIAIrAxAhIyACKwMIISQgAisDACElIAEoAgwiAisDICEmIAIrAxghJyACKwMQISggAisDCCEpIAIrAwAhKiABKAIIIgIrAyAhKyACKwMYISwgAisDECEtIAIrAwghLiACKwMAIS8gASgCBCICKwMgITAgAisDGCExIAIrAxAhMiACKwMIITMgAisDACE0IAEoAgAiAisDICE1IAIrAxghNiACKwMQITcgAisDCCE4IAIrAwAhOQNAIBAhESAMIRcgCiEPIAkhFiAIIRggByEhIAMgAEEDdGoiAiACKwMAIgkgOaIgFKAiByA0oiASoCIIIC+iIA6gIhsgKqIgE6AiHiAloiANoCIgIBqiIAugIgs5AwAgCSA3oiAHIDWioSEQIBEgCSA4oiAHIDaioaAhFCAHIDKiIAggMKKhIQwgFyAHIDOiIAggMaKhoCESIAggLaIgGyAroqEhCiAPIAggLqIgGyAsoqGgIQ4gGyAooiAeICaioSEJIBYgGyApoiAeICeioaAhEyAeICOiICAgH6KhIQggGCAeICSiICAgIqKhoCENICAgFaIgCyAcoqEhByAhICAgGaIgCyAdoqGgIQsgAEEBaiIAIAVHDQALCyB/IBA5AwggfyAUOQMAIH4gDDkDCCB+IBI5AwAgfSAKOQMIIH0gDjkDACB8IAk5AwggfCATOQMAIAYgCDkDCCAGIA05AwAgBCAHOQMIIAQgCzkDAA8LQQAhBCACKAIYIgYrAwghByAGKwMAIR4gAigCFCJ8KwMIIQggfCsDACEOIAIoAhAifSsDCCEJIH0rAwAhEiACKAIMIn4rAwghCiB+KwMAIRQgAigCCCJ/KwMIIQwgfysDACEcIAIoAgQigAErAwghECCAASsDACEdIAIoAgAiACsDCCERIAArAwAhFSAFQQBKBEAgASgCGCIAKwMgIRkgACsDGCEaIAArAxAhHyAAKwMIISIgACsDACEjIAEoAhQiACsDICEkIAArAxghJSAAKwMQISYgACsDCCEnIAArAwAhKCABKAIQIgArAyAhKSAAKwMYISogACsDECErIAArAwghLCAAKwMAIS0gASgCDCIAKwMgIS4gACsDGCEvIAArAxAhMCAAKwMIITEgACsDACEyIAEoAggiACsDICEzIAArAxghNCAAKwMQITUgACsDCCE2IAArAwAhNyABKAIEIgArAyAhOCAAKwMYITkgACsDECE6IAArAwghOyAAKwMAITwgASgCACIBKwMgIT0gASsDGCE+IAErAxAhPyABKwMIIUAgASsDACFBA0AgESEXIBAhDyAMIRYgCiEYIAkhISAIIQsgByEbIAMgBEEDdGoiASABKwMAIgogQaIgFaAiByA8oiAdoCIIIDeiIBygIgkgMqIgFKAiICAtoiASoCINICiiIA6gIhMgI6IgHqAiHjkDACAKID+iIAcgPaKhIREgFyAKIECiIAcgPqKhoCEVIAcgOqIgCCA4oqEhECAPIAcgO6IgCCA5oqGgIR0gCCA1oiAJIDOioSEMIBYgCCA2oiAJIDSioaAhHCAJIDCiICAgLqKhIQogGCAJIDGiICAgL6KhoCEUICAgK6IgDSApoqEhCSAhICAgLKIgDSAqoqGgIRIgDSAmoiATICSioSEIIAsgDSAnoiATICWioaAhDiATIB+iIB4gGaKhIQcgGyATICKiIB4gGqKhoCEeIARBAWoiBCAFRw0ACwsgAigCACIEIBE5AwggBCAVOQMAIIABIBA5AwgggAEgHTkDACB/IAw5AwggfyAcOQMAIH4gCjkDCCB+IBQ5AwAgfSAJOQMIIH0gEjkDACB8IAg5AwggfCAOOQMAIAYgBzkDCCAGIB45AwAPC0EAIQQgAigCHCIGKwMIIQcgBisDACENIAIoAhgifCsDCCEIIHwrAwAhHCACKAIUIn0rAwghCSB9KwMAIR0gAigCECJ+KwMIIQogfisDACEVIAIoAgwifysDCCEMIH8rAwAhGSACKAIIIoABKwMIIRAggAErAwAhGiACKAIEIgArAwghESAAKwMAIR8gAigCACIAKwMIIRcgACsDACEiIAVBAEoEQCABKAIcIgArAyAhIyAAKwMYISQgACsDECElIAArAwghJiAAKwMAIScgASgCGCIAKwMgISggACsDGCEpIAArAxAhKiAAKwMIISsgACsDACEsIAEoAhQiACsDICEtIAArAxghLiAAKwMQIS8gACsDCCEwIAArAwAhMSABKAIQIgArAyAhMiAAKwMYITMgACsDECE0IAArAwghNSAAKwMAITYgASgCDCIAKwMgITcgACsDGCE4IAArAxAhOSAAKwMIITogACsDACE7IAEoAggiACsDICE8IAArAxghPSAAKwMQIT4gACsDCCE/IAArAwAhQCABKAIEIgArAyAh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BEEASg0AIABBADYCnLYJCwvSCwEIfyMAQfACayIEJAACQCAALQAARQRAIABBADoAmQcgAEEANgIUDAELIAQgASkDKDcD6AIgBCABKQMgNwPgAiAEIAEpAxg3A9gCIAQgASkDEDcD0AIgBCABKQMINwPIAiAEIAEpAwA3A8ACIAQgACgCBCIBNgLAAgJAAkAgAQ4HAAEBAQEBAAELIAQgACgCDEEGbLc5A+ACCwJAIAAtAJgHQQFHDQAgAyAAKALQB0cNACABIAAoAqAHRw0AIAQrA8gCIAArA6gHYg0AIAQrA9ACIAArA7AHYg0AIAQrA9gCIAArA7gHYg0AIAQrA+ACIAArA8AHYg0AAkAgACgCFCIBQQBMDQAgAUEobCIBRQ0AIABBGGogAEHYAmogAfwKAAALIABBADoAmQcMAQsgBEIANwMIIARCgICAgICAgPg/NwMAIARCADcDECAEQgA3AxggBEIANwMgIARCADcDMCAEQoCAgICAgID4PzcDKCAEQgA3AzggBEIANwNAIARCADcDSCAEQgA3A1ggBEKAgICAgICA+D83A1AgBEIANwNgIARCADcDaCAEQgA3A3AgBEIANwOAASAEQoCAgICAgID4PzcDeCAEQgA3A4gBIARCADcDkAEgBEIANwOYASAEQgA3A6gBIARCgICAgICAgPg/NwOgASAEQgA3A7ABIARCADcDuAEgBEIANwPAASAEQoCAgICAgID4PzcDyAEgBEIANwPQASAEQgA3A9gBIARCADcD4AEgBEIANwPoASAEQoCAgICAgID4PzcD8AEgBEIANwP4ASAEQgA3A4ACIARCADcDiAIgBEIANwOQAiAEQoCAgICAgID4PzcDmAIgBEIANwOgAiAEQgA3A6gCIARCADcDsAIgBEIANwO4AiAAIARBwAJqIAIgBCADEJQBIgY2AhQgAEGgB2oiASAEKQDlAjcAJSABIAQpA+ACNwMgIAEgBCkD2AI3AxggASAEKQPQAjcDECABIAQpA8gCNwMIIAEgBCkDwAI3AwAgACADNgLQByAALQCYB0UEQAJAIAZBAEwNACAAQRhqIQggAEHYAmohCSAGQQFHBEAgBkEBcSEKIAZB/v///wdxIQtBACEGA0AgCSAFQShsIgdqIgMgBCAHaiIBKQMgNwMgIAMgASkDGDcDGCADIAEpAxA3AxAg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BWoiBS0A9AIiAg0AIAdBAkYNACAGLQANDQIgBS0A8wINAiAFLQD1AkUNAQwCCyACQQFxDQELIARBF0sEQEEAIQMMAQsgCCgCBEEATARAQQAhAwwBC0EAIQMgASAERg0AIAAgBEEPbGoiAC0A0fcHIgMNACAHQQJGDQBBASEDIABB0PcHaiIALQAADQAgAC0AAiEDCyADQQFxC5kMAgR8Dn8gACsDeCEFIAAgASAAKwMwoiABIAArAyCiIAArA3CgIgMgACsDQKKhIgI5A3ggACAFIAEgACsDKKIgAyAAKwM4oqGgIgE5A3ACQCABvUIBhkL/////////b1gEQCACvUIBhkKAgICAgICAcFQNAQsgAEHwAGoiB0IANwMIIAdCADcDAEQAAAAAAAAAACEDCyAAKwOIASEFIAAgAyAAKwNYoiADIAArA0iiIAArA4ABoCIBIAArA2iioSICOQOIASAAIAUgAyAAKwNQoiABIAArA2CioaAiAzkDgAECQCADvUIBhkL/////////b1gEQCACvUIBhkKAgICAgICAcFQNAQsgAEGAAWoiB0IANwMIIAdCADcDAEQAAAAAAAAAACEBCyAAIAAoAqSWAUEBaiIHNgKklgECf0EAIAcgACgCEEgNABogAEEANgKklgEgACAAKAKglgEiB0EDdGogATkDkAEgACAAKAKolgEiBkEBajYCqJYBIAAgB0EBaiIHQQAgByAAKAIcRxs2AqCWAUEAIAZB/wBIDQAaIABBADYCqJYBRAAAAAAAAAAAIQJBACEGAkAgACgCHCIHQQBMDQAgAEHAPWohCCAAQZABaiELIAAoAqCWASEMIAdBAUcEQCAHQQFxIQ4gB0H+////B3EhDQNAIAggBkEDdGogCyAGIAxqIAdvQQN0aisDADkDACAIIAZBAXIiCkEDdGogCyAKIAxqIAdvQQN0aisDADkDACAGQQJqIQYgCUECaiIJIA1HDQALIA5FDQELIAggBkEDdGogCyAGIAxqIAdvQQN0aisDADkDAAsgAEHAPWohC0EAIQcDQCACIAsgB0EDdGoiBisDACIBIAGioCAGKwMIIgIgAqKgIAYrAxAiAiACoqAgBisDGCICIAKioCECIAdBBGoiB0GABEcNAAtBACENAkAgAkQAAAAAAAAAAGUNACACIAKgRAAAAAAAAGA/ohDWAUQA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dEGmAnFFDQIgACALakHR9wdqLQAADQUgACAIELUBDQUMAQsgACALakHQ9wdqIgstAAANBCALLQABDQQgCy0AAg0EIAAgCBC1AQ0ECyAALQC5+gcNAyABKALYEEEATA0BCyAKIA1BiQj8CgAAIAFCADcD0AggAUECNgLMCCABQQA6AMgIIAFCADcD2AggAUIANwPoCCABQoCAgICAgID4PzcD4AggAUIANwPwCCABQgA3A/gIIAFCADcDgAkgAUIANwOQCSABQoCAgICAgID4PzcDiAkgAUIANwOYCSABQgA3A6AJIAFCADcDqAkgAUIANwO4CSABQoCAgICAgID4PzcDsAkgAUIANwPACSABQgA3A8gJIAFCADcD0AkgAUIANwPgCSABQoCAgICAgID4PzcD2AkgAUIANwPoCSABQgA3A/AJIAFCADcD+AkgAUKAgICAgICA+D83A4AKIAFCADcDiAogAUIANwOQCiABQgA3A5gKIAFCADcDoAogAUKAgICAgICA+D83A6gKIAFCADcDsAogAUIANwO4CiABQgA3A8AKIAFCADcDyAogAUKAgICAgICA+D83A9AKIAFCADcD2AogAUIANwPgCiABQgA3A+gKIAFCADcD8AogAUIANwOACyABQoCAgICAgID4PzcD+AogAUIANwOICyABQgA3A5ALIAFCADcDmAsgAUIANwOoCyABQoCAgICAgID4PzcDoAsgAUIANwOwCyABQgA3A7gLIAFCADcDwAsgAUIANwPQCyABQoCAgICAgID4PzcDyAsgAUIANwPYCyABQgA3A+ALIAFCADcD6AsgAUIANwP4CyABQoCAgICAgID4PzcD8AsgAUIANwOADCABQgA3A4gMIAFCADcDkAwgAUKAgICAgICA+D83A5gMIAFCADcDuAwgAUIANwOwDCABQgA3A6gMIAFCADcDoAwgAUKAgICAgICA+D83A8AMIAFCADcD4AwgAUIANwPYDCABQgA3A9AMIAFCADcDyAwgAUKAgICAgICA+D83A+gMIAFCADcDiA0gAUIANwOADSABQgA3A/gMIAFCADcD8AwgAUKAgICAgICA+D83A5ANIAFCADcDsA0gAUIANwOoDSABQgA3A6ANIAFCADcDmA0gAUKAgICAgICA+D83A7gNIAFBwA1qQQBBogL8CwAgAUEANgLYECABQQA6ANAQIAFBAToAzBAgAUEANgLIECABQoCAgICAgICcwAA3A8AQIAFCgICAgICAgPg/NwO4ECABQgA3A7AQIAFCgICAgICA0MfAADcDqBAgAUECNgKgECABQQI2ApgQIAFBAToAlBAgAUEANgKQECABQoCAgICAgICcwAA3A4gQIAFCgICAgICAgPg/NwOAECABQgA3A/gPIAFCgICAgICA0MfAADcD8A8gAUECNgLoDwsgAUEBOgDwEkEADwsgAS0A8BJBAUcNASABLQCJH0EBRw0BIAEQiAEgAUEAOgDwEgwBCyABLQDwEkEBRw0AIAEQiAEgAUEAOgDwEgsgASgC2BBBAEwEQCAAIAEgCiAPQQFxIAxBAXEgAiADIAQgBUEAEL0BQQEPCyAAKAKoyAchByAAKAKcyAchCSAEQQN0IgtFIghFBEAgCSACIAv8CgAACyAIRQRAIAcgAyAL/AoAAAtBACELIAAgASAKIA9BAXEgDEEBcSACIAMgBCAFQQAQvQEgACABIA0gEyAOQQFxIAkgByAEIAVBABC9ASABKALYECEMIARBAEoEQANAAkAgDEEASgRAIAIgC0EDdCIPaiIIIAkgD2orAwBEAAAAAAAA8D8gDLggACgCCLejoSIUoiAIKwMARAAAAAAAAPA/IBShIhWioDkDACADIA9qIgggCCsDACAVoiAUIAcgD2orAwCioDkDACABIAxBAWsiDDYC2BAMAQsgAiALQQN0Ig9qIAkgD2orAwA5AwAgAyAPaiAHIA9qKwMAOQMACyALQQFqIgsgBEcNAAsLIAwEf0EBBSAKIA1BiQj8CgAAIAFCADcD0AggAUECNgLMCCABQQA6AMgIIAFCADcD2AggAUIANwPoCCABQoCAgICAgID4PzcD4AggAUIANwPwCCABQgA3A/gIIAFCADcDgAkgAUIANwOQCSABQoCAgICAgID4PzcDiAkgAUIANwOYCSABQgA3A6AJIAFCADcDqAkgAUIANwO4CSABQoCAgICAgID4PzcDsAkgAUIANwPACSABQgA3A8gJIAFCADcD0AkgAUIANwPgCSABQoCAgICAgID4PzcD2AkgAUIANwPoCSABQgA3A/AJIAFCADcD+AkgAUKAgICAgICA+D83A4AKIAFCADcDiAogAUIANwOQCiABQgA3A5gKIAFCADcDoAogAUKAgICAgICA+D83A6gKIAFCADcDsAogAUIANwO4CiABQgA3A8AKIAFCADcDyAogAUKAgICAgICA+D83A9AKIAFCADcD2AogAUIANwPgCiABQgA3A+gKIAFCADcD8AogAUIANwOACyABQoCAgICAgID4PzcD+AogAUIANwOICyABQgA3A5ALIAFCADcDmAsgAUIANwOoCyABQoCAgICAgID4PzcDoAsgAUIANwOwCyABQgA3A7gLIAFCADcDwAsgAUIANwPQCyABQoCAgICAgID4PzcDyAsgAUIANwPYCyABQgA3A+ALIAFCADcD6AsgAUIANwP4CyABQoCAgICAgID4PzcD8AsgAUIANwOADCABQgA3A4gMIAFCADcDkAwgAUKAgICAgICA+D83A5gMIAFCADcDuAwgAUIANwOwDCABQgA3A6gMIAFCADcDoAwgAUKAgICAgICA+D83A8AMIAFCADcD4AwgAUIANwPYDCABQgA3A9AMIAFCADcDyAwgAUKAgICAgICA+D83A+gMIAFCADcDiA0gAUIANwOADSABQgA3A/gMIAFCADcD8AwgAUKAgICAgICA+D83A5ANIAFCADcDsA0gAUIANwOoDSABQgA3A6ANIAFCADcDmA0gAUKAgICAgICA+D83A7gNIAFBwA1qQQBBogL8CwAgAUEAOgDQECABQQE6AMwQIAFBADYCyBAgAUKAgICAgICAnMAANwPAECABQoCAgICAgID4PzcDuBAgAUIANwOwECABQoCAgICAgNDHwAA3A6gQIAFBAjYCoBAgAUECNgKYECABQQE6AJQQIAFBADYCkBAgAUKAgICAgICAnMAANwOIECABQoCAgICAgID4PzcDgBAgAUIANwP4DyABQoCAgICAgNDHwAA3A/APIAFBAjYC6A9BAQsL3xcDDX8UfAJ+IwBBMGsiDiQAAkACQCAALQCF+wdBAUYEQCACLQAAQQFxDQELDAELIAEgAGtBEGtBkB9tIgxBD2whCwJAAkAgACgC7LoJQQJHDQAgAS0AiR9BAXENACACKAIEIg1BCEsNAkEBIA10QaYCcUUNAiAAIAtqQdH3B2otAAAEQEEBIQoMAwtBASEKIAAgDBC1AUUNAQwCC0EBIQogACALakHQ9wdqIgstAAANASALLQABDQEgCy0AAg0BIAAgDBC1AQ0BCyAALQC5+gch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IAYrAwAhAQJAAkACQAJAIAVBA3FBAWsOAwECAwALAkAgAb1CgICAgICAgOD/AINC/////////58+Vg0AIAH8Ag0AIAEhAAwECyABIAEgASABoiIAoiICRElVVVVVVcU/oiAAIAYrAwgiA0QAAAAAAADgP6IgAiAAIAAgACAARHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoSEADAMLIAYrAwghAiABvUIgiKdB/////wdxIgVB////8QNNBEBEAAAAAAAA8D8hACAB/AJFDQMLIAEgAaIiACAAIAAgACAAIABE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6gokSQFcsZoAH6PqCiRHdRwRZswVa/oKJETFVVVVVVpT+goiEDIAVBsubM/gNNBEAgACADoiABIAKioSAARAAAAAAAAOC/oqBEAAAAAAAA8D+gIQAMAwtEAAAAAAAA8D9EAAAAAAAA0j8gBUGAgIABa61CIIa/IAVBgICk/wNLGyIEoSAAIAOiIAEgAqKhIABEAAAAAAAA4D+iIAShoaAhAAwCCyAB/AJFIAG9QoCAgICAgIDg/wCDQv////////+fPlhxBHwgAQUgASABIAEgAaIiAKIiAkRJVVVVVVXFP6IgACAGKwMIIgNEAAAAAAAA4D+iIAIgACAAIAAgAER81c9aOtnlPaJE65wriublWr6gokR9/rFX4x3HPqCiRNVhwRmgASq/oKJEpvgQERERgT+goqGiIAOhoKELmiEADAELIAYrAwghAgJ8IAG9QiCIp0H/////B3EiBUH////xA00EQEQAAAAAAADwPyAB/AJFDQEaCyABIAGiIgAgACAAIAAgACAARNQ4iL7p+qi9okTEsbS9nu4hPqCiRK1SnIBPfpK+oKJEkBXLGaAB+j6gokR3UcEWbMFWv6CiRExVVVVVVaU/oKIhAyAFQbLmzP4DTQRAIAAgA6IgASACoqEgAEQAAAAAAADgv6KgRAAAAAAAAPA/oAwBC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAAgA6IgASACoqEgAEQAAAAAAADgP6IgBKGhoAuaIQALIAZBEGokACAAC3kBAn8jAEEQayIBJAACfCAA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AkACQAJAAkACQAJAAkACQAJAAkACQAJAIAFBCWsOEgABAgUDBAYHCAkKCwwNDg8QERILIAIgAigCACIBQQRqNgIAIAAgASgCADYCAA8LIAIgAigCACIBQQRqNgIAIAAgATQCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATQCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATIBADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATMBADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATAAADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATEAADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASkDADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATQCADcDAA8LIAIgAigCACIBQQRqNgIAIAAgATUCADcDAA8LIAIgAigCAEEHakF4cSIBQQhqNgIAIAAgASsDADkDAA8LIAAgAhD6AQsLiAECAn8BfiAAQoCAgIAQWgRAA0AgAUEBayIBIAAiBCAAQgqAIgBCCn59p0EwcjoAACAEQv////+fAVYNAAsLIACnIQIgAEIKWgRAA0AgAUEBayIBIAIiAyACQQpuIgJBCmxrQTByOgAAIANB4wBLDQALCyACBEAgAUEBayIBIAJBMHI6AAALIAELdAEBfyMAQYACayIFJAACQCACIANMDQAgBEGAwARxDQAgAiADayIDQYACIANBgAJJIgIbIgQEQCAFIAEgBPwLAAsgAkUEQANAIAAgBUGAAhD0ASADQYACayIDQf8BSw0ACwsgACAFIAMQ9AELIAVBgAJqJAAL6BcDEX8BfAN+IwBBsARrIgwkACAMQQA2AqwEAkAgAb0iGUIAUwRAQQEhEEGgCCETIAGaIgG9IRkMAQsgBEGAEHEEQEEBIRBBowghEwwBC0GmCEGhCCAEQQFxIhAbIRMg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IQECQCAGQQFqIgcgDEGQBGprQQFHDQAgAUQAAAAAAAAAAGEgCHENACAGQS46AAEgBkECaiEHCyABRAAAAAAAAAAAYg0AC0F/IQogA0H7////ByAQIBIgDWsiCWprSg0AIABBICACIANBAmogByAMQZAEamsiBiAGQQJrIANIGyAGIAMbIgggCSAOamoiByAEEPgBIAAgDyAOEPQBIABBMCACIAcgBEGAgARzEPgBIAAgDEGQBGogBhD0ASAAQTAgCCAGa0EAQQAQ+AEgACANIAkQ9AEgAEEgIAIgByAEQYDAAHMQ+AEgAiAHIAIgB0obIQoLIAxBsARqJAAgCgu5BQIGfgN/IAEgASgCAEEHakF4cSIBQRBqNgIAIAAgASkDACECIAEpAwghBiMAQSBrIgkkACAGQv///////z+DIQMCfiAGQjCIQv//AYMiBKciCEGB+ABrQf0PTQRAIANCBIYgAkI8iIQhAyAIQYD4AGutIQQCQCACQv//////////D4MiAkKBgICAgICAgAhaBEAgA0IBfCEDDAELIAJCgICAgICAgIAIUg0AIANCAYMgA3whAwtCACADIANC/////////wdWIggbIQIgCK0gBHwMAQsCQCACIAOEUA0AIARC//8BUg0AIANCBIYgAkI8iIRCgICAgICAgASEIQJC/w8MAQsgCEH+hwFLBEBCACECQv8PDAELQYD4AEGB+AAgBFAiChsiACAIayIBQfAASgRAQgAhAkIADAELIAMgA0KAgICAgIDAAIQgChshA0EAIQogACAIRwRAIAlBEGohCiACIQQgAyEFAkBBgAEgAWsiCEHAAHEEQCACIAhBQGqthiEFQgAhBAwBCyAIRQ0AIAUgCK0iB4YgBEHAACAIa62IhCEFIAQgB4YhBAsgCiAENwMAIAogBTcDCCAJKQMQIAkpAxiEQgBSIQoLAkAgAUHAAHEEQCADIAFBQGqtiCECQgAhAwwBCyABRQ0AIANBwAAgAWuthiACIAGtIgSIhCECIAMgBIghAwsgCSACNwMAIAkgAzcDCCAJKQMIQgSGIAkpAwAiA0I8iIQhAgJAIAqtIANC//////////8Pg4QiA0KBgICAgICAgAhaBEAgAkIBfCECDAELIANCgICAgICAgIAIUg0AIAJCAYMgAnwhAgsgAkKAgICAgICACIUgAiACQv////////8HViIIGyECIAitCyEDIAlBIGokACAGQoCAgICAgICAgH+DIANCNIaEIAKEvzkDAAt9AQJ/IwBBEGsiASQAIAFBCjoADwJAAkAgACgCECICBH8gAgUgABDwAQ0CIAAoAhALIAAoAhQiAkYNACAAKAJQQQpGDQAgACACQQFqNgIUIAJBCjoAAAwBCyAAIAFBD2pBASAAKAIkEQUAQQFHDQAgAS0ADxoLIAFBEGokAAviBAEDfyMAQRBrIgIkACACIAE2AgxBoPEBKAIAIQIjAEHQAWsiAyQAIAMgATYCzAEgA0GgAWpBAEEo/AsAIAMgAygCzAE2AsgBQQAgACADQcgBaiADQdAAaiADQaABahDzAUEATgRAIAIgAigCACIBQV9xNgIAAkACQAJAIAIoAjBFBEAgAkHQADYCMCACQQA2AhwgAkIANwMQIAIoAiwhBCACIAM2AiwMAQsgAigCEA0BCyACEPABDQELIAIgACADQcgBaiADQdAAaiADQaABahDzARoLIAFBIHEhASAEBEAgAkEAQQAgAigCJBEFABogAkEANgIwIAIgBDYCLCACQQA2AhwgAigCFBogAkIANwMQCyACIAIoAgAgAXI2AgALIANB0AFqJAACQCAAIgFBA3EEQANAIAEtAABFDQIgAUEBaiIBQQNxDQALCwNAIAEiBEEEaiEBQYCChAggBCgCACIDayADckGAgYKEeHFBgIGChHhGDQALA0AgBCIBQQFqIQQgAS0AAA0ACwsgACABIABrakEBay0AAEEKRwRAAkACQCACKAJMIgBBAE4EQCAARQ0BQZCJAigCACAAQf////8DcUcNAQsCQCACKAJQQQpGDQAgAigCFCIAIAIoAhBGDQAgAiAAQQFqNgIUIABBCjoAAAwCCyACEPsBDAELIAJBzABqIgEiACAAKAIAIgBB/////wMgABs2AgACQAJAIAIoAlBBCkYNACACKAIUIgAgAigCEEYNACACIABBAWo2AhQgAEEKOgAADAELIAIQ+wELIAEoAgAaIAFBADYCAAsLAAs0AQF/AkAgAC0AAAR/QQAFIAAtAAEiAUEBRwRAIAFBAnENAiAAQQI6AAELIAFBAUcLDwsACwoAIABBgQI7AAALBAAgAAsCAAsHACAAEOwBC3QBAX8gAkUEQCAAKAIEIAEoAgRGDwsgACABRgRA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ZW52Rm9sbG93ZXIAc2lkZWNoYWluRm9sbG93ZXIAcGl0Y2hGb2xsb3dlcgBzaGFwZXIAdHJpZ2dlcgBiaXBvbGFyAGJhcgAvZW1zZGsvZW1zY3JpcHRlbi9zeXN0ZW0vbGliL2xpYmN4eGFiaS9zcmMvcHJpdmF0ZV90eXBlaW5mby5jcHAAb3AAbWFjcm8AbGZvAGJ1dHRvbgBub3RlRXhwcmVzc2lvbgBzdXN0YWluAGdhaW4AbmFuAHRyaWdJbgByYW5kb20AZmFsbABsb2NrAGF0dGFjawBrZXl0cmFjawBzbW9vdGgAbWF0aABoaWdoAHBsYXlpbmcAaW5mAHF1YW50aXplAHZhbHVlAHJhdGUAcmlzZQBwaGFzZQByZWxlYXNlAHByZXNzdXJlAHRpbWJyZQBzaGFwZQB6b25lAHRpbWUAc2luZ2xlAHJhbmdlAHZvbHRhZ2UAYmFkX2FycmF5X25ld19sZW5ndGggd2FzIHRocm93biBpbiAtZm5vLWV4Y2VwdGlvbnMgbW9kZQBzbGlkZQBnbGlkZQBzb3VyY2UAYmVuZABsb29wRW5kAHRocmVzaG9sZAB0cmlnVGhyZXNob2xkAHNhbXBsZUhvbGQAc3BlZWQAc3luYwBOQU4ASU5GAGluQgBpbkEAY2F0Y2hpbmcgYSBjbGFzcyB3aXRob3V0IGFuIG9iamVjdD8AX19jeGFfZ3VhcmRfYWNxdWlyZSBkZXRlY3RlZCByZWN1cnNpdmUgaW5pdGlhbGl6YXRpb246IGRvIHlvdSBoYXZlIGEgZnVuY3Rpb24tbG9jYWwgc3RhdGljIHZhcmlhYmxlIHdob3NlIGluaXRpYWxpemF0aW9uIGRlcGVuZHMgb24gdGhhdCBmdW5jdGlvbj8ALgAobnVsbCkAbGVuZ3RoX2Vycm9yIHdhcyB0aHJvd24gaW4gLWZuby1leGNlcHRpb25zIG1vZGUgd2l0aCBtZXNzYWdlICIlcyIAQbYPCwppwAAAAAAAAGlAAEHODwsC8D8AQd4PCwo4wAAAAAAAADhAAEH2DwsC8D8AQYYQCwoowAAAAAAAAChAAEGeEAsC8D8AQa4QCws5QAAAAAAAAHlAAQBBxhALAvA/AEHWEAsKOMAAAAAAAAA4QABB7hALAvA/AEGGEQsCaUAAQZYRCxvwPwAAAAAAAAAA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esQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAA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";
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
	/** Whether the core glides a changed band setting and output gain itself (over 10 ms; on unless set). Off for a host
	*  that glides the values it hands over (eq.worklet.ts, eqKernel.ts): the core then moves across each block to the
	*  value set. */
	setGlide(on) {
		this.wasm.eq_set_glide(this.ptr, on ? 1 : 0);
	}
	/** Linear phase's resolution (EQ_PHASE_RESOLUTION). In linear phase a change is a change of latency. */
	setPhaseResolution(resolution) {
		this.wasm.eq_set_phase_resolution(this.ptr, resolution);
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
	latencyFor(phase, spectral, limiter, character = false, hits = false, parts = false, byFreq = false, resolution) {
		return this.wasm.eq_latency_for(this.ptr, phase, spectral ? 1 : 0, limiter ? 1 : 0, character ? 1 : 0, hits ? 1 : 0, parts ? 1 : 0, byFreq ? 1 : 0, resolution === void 0 ? 0 : resolution + 1);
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
var spec = (key, min, max, def, log) => ({
	key,
	min,
	max,
	def,
	...log ? { log } : {}
});
var SAMPLER_TAP_FIELDS = [
	spec("on", 0, 1, 1),
	spec("method", 0, 3, 0),
	spec("level", -60, 12, 0),
	spec("pan", -100, 100, 0),
	spec("tune", -48, 48, 0),
	spec("delay", 0, 4e3, 0),
	spec("keyLo", 0, 127, 0),
	spec("keyHi", 0, 127, 127),
	spec("velLo", 1, 127, 1),
	spec("velHi", 1, 127, 127),
	spec("zone", -1, 4095, -1),
	spec("choke", 0, 64, 0),
	spec("output", 0, 15, 0),
	spec("start", 0, 1, 0),
	spec("end", 0, 1, 1),
	spec("loopMode", 0, 2, 0),
	spec("loopSource", 0, 1, 0),
	spec("loopStart", 0, 1, 0),
	spec("loopEnd", 0, 1, 1),
	spec("loopXfade", 0, 500, 0),
	spec("fadeIn", 0, 1e4, 0),
	spec("fadeOut", 0, 1e4, 0),
	spec("speed", -400, 400, 100),
	spec("read", 0, 2, 0),
	spec("releaseMode", 0, 1, 0),
	spec("pitchOn", 0, 1, 0),
	spec("pitchFixed", 0, 1, 0),
	spec("pitchAmount", -48, 48, 12),
	spec("pitchAttack", 0, 2e3, 0),
	spec("pitchDecay", 1, 4e3, 180, true),
	spec("pitchRelease", 1, 4e3, 200, true),
	spec("pitchVel", 0, 100, 0),
	spec("filterOn", 0, 1, 0),
	spec("filterType", 0, 6, 0),
	spec("filterFreq", 20, 2e4, 2e4, true),
	spec("filterRes", .1, 12, .7, true),
	spec("filterEnv", -48, 48, 0),
	spec("filterKey", 0, 100, 0),
	spec("filterSlope", 12, 48, 24),
	spec("filterGain", -24, 24, 0),
	spec("attack", 0, 5e3, 2),
	spec("decay", 1, 8e3, 400, true),
	spec("sustain", 0, 1, 1),
	spec("release", 1, 1e4, 100, true),
	spec("velocity", 0, 100, 60),
	spec("dynOn", 0, 1, 0),
	spec("dynMode", 0, 2, 0),
	spec("dynThreshold", -60, 0, -18),
	spec("dynRatio", 1, 20, 3, true),
	spec("dynAttack", .1, 100, 10, true),
	spec("dynRelease", 5, 1e3, 120, true),
	spec("dynKnee", 0, 24, 6),
	spec("dynTransient", -24, 24, 4),
	spec("dynSustain", -24, 24, -3),
	spec("dynSpeed", 0, 100, 50),
	spec("dynSens", 0, 24, 3),
	spec("driveOn", 0, 1, 0),
	spec("driveShape", 0, 5, 0),
	spec("drive", 0, 36, 6),
	spec("driveTone", -100, 100, 0),
	spec("driveMix", 0, 100, 100),
	spec("driveBias", -100, 100, 0),
	spec("fine", -100, 100, 0),
	spec("plays", 0, 1, 0),
	spec("grainSync", 0, 1, 0),
	spec("grainFreeze", 0, 1, 0),
	spec("grainSize", 1, 1e3, 150, true),
	spec("grainDensity", 1, 200, 40, true),
	spec("grainDiv", 0, 6, 3),
	spec("grainSpray", 0, 2e3, 180),
	spec("grainSpeed", -400, 400, 20),
	spec("grainShape", 0, 100, 30),
	spec("grainPos", 0, 1, .36),
	spec("grainReverse", 0, 100, 0),
	spec("grainJitter", 0, 100, 0),
	spec("grainWidth", 0, 100, 40),
	spec("grainRepeat", 1, 16, 1),
	spec("grainOctave", 0, 2, 0),
	spec("stretchSharp", 0, 1, 1),
	spec("stretchSpeed", 25, 400, 100, true),
	spec("stretchGrain", 20, 200, 90, true),
	spec("stretchFormant", -12, 12, 0),
	spec("stretchSens", 0, 100, 50),
	spec("cycleAuto", 0, 1, 1),
	spec("cyclePos", 0, 1, .4),
	spec("cycleLength", 1, 8, 1),
	spec("cycleScan", -100, 100, 0),
	spec("cycleDetune", 0, 50, 0),
	spec("cycleExact", 0, 1, 0),
	spec("freeze", 0, 1, 0),
	spec("scrub", 0, 1, .4),
	spec("anchor", 0, 1, 0),
	spec("hitStart", 0, 1023, 0),
	spec("hitEnd", 0, 1023, 1023),
	spec("hitPos", 0, 1023, 0),
	spec("dynKey", 0, 1, 0),
	spec("stretchSync", 0, 1, 0),
	spec("filterAttack", 0, 5e3, 2),
	spec("filterDecay", 1, 8e3, 400, true),
	spec("filterSustain", 0, 1, 0),
	spec("filterRelease", 1, 1e4, 100, true),
	spec("attackCurve", -1, 1, 0),
	spec("decayCurve", -1, 1, .5),
	spec("releaseCurve", -1, 1, .5),
	spec("ampAd", 0, 1, 0),
	spec("filterAttackCurve", -1, 1, 0),
	spec("filterDecayCurve", -1, 1, .5),
	spec("filterReleaseCurve", -1, 1, .5),
	spec("filterAd", 0, 1, 0),
	spec("pitchAttackCurve", -1, 1, 0),
	spec("pitchDecayCurve", -1, 1, .5),
	spec("pitchReleaseCurve", -1, 1, .5),
	spec("pitchAd", 0, 1, 0),
	spec("pitchStart", -48, 48, 0),
	spec("pitchSustain", -48, 48, 0),
	spec("pitchEnd", -48, 48, 0),
	spec("fadeInCurve", -1, 1, 0),
	spec("fadeOutCurve", -1, 1, 0),
	spec("loopCurve", 0, 1, 0),
	spec("starts", 0, 1, 0),
	spec("upLevel", 0, 1, 0),
	spec("upTime", 100, 2e4, 2e3, true),
	spec("gate", 0, 2, 0),
	spec("gateKey", 0, 127, 0),
	spec("gateCc", 0, 127, 1),
	spec("gateLo", 0, 127, 0),
	spec("gateHi", 0, 127, 127),
	spec("gate2", 0, 2, 0),
	spec("gate2Key", 0, 127, 0),
	spec("gate2Cc", 0, 127, 1),
	spec("gate2Lo", 0, 127, 0),
	spec("gate2Hi", 0, 127, 127),
	spec("zoneGroup", 0, 64, 0)
];
var SAMPLER_DEVICE_FIELDS = [
	spec("outputLevel", -60, 12, 0),
	spec("character", 0, 7, 0),
	spec("characterDrive", 0, 36, 0),
	spec("characterTone", -100, 100, 0),
	spec("characterMix", 0, 100, 100),
	spec("characterBias", -100, 100, 0),
	spec("characterSpread", 0, 100, 0),
	spec("characterDynamics", 0, 100, 0),
	spec("voices", 1, 256, 64),
	spec("mode", 0, 3, 0),
	spec("glide", 0, 2e3, 0),
	spec("stack", 1, 8, 1),
	spec("bend", -48, 48, 0),
	spec("tempo", 20, 999, 120),
	spec("hits", 0, 1, 0),
	spec("hitSens", 0, 24, 6),
	spec("hitKey", 0, 127, 60)
];
/** A zone's fields, by the core's order (kZoneSample is set from the document's `sample`, so it isn't here to edit). */
var SAMPLER_ZONE_FIELDS = [
	spec("sample", -1, 4095, -1),
	spec("root", 0, 127, 60),
	spec("tune", -48, 48, 0),
	spec("gain", -48, 12, 0),
	spec("keyLo", 0, 127, 0),
	spec("keyHi", 0, 127, 127),
	spec("velLo", 1, 127, 1),
	spec("velHi", 1, 127, 127),
	spec("keyFadeLo", 0, 24, 0),
	spec("keyFadeHi", 0, 24, 0),
	spec("velFadeLo", 0, 64, 0),
	spec("velFadeHi", 0, 64, 0),
	spec("rrSet", -1, 31, -1),
	spec("mute", 0, 1, 0),
	spec("solo", 0, 1, 0),
	spec("loopStart", 0, 1, 0),
	spec("loopEnd", 0, 1, 1),
	spec("fine", -100, 100, 0),
	spec("pan", -100, 100, 0),
	spec("start", 0, 1, 0),
	spec("end", 0, 1, 1),
	spec("fadeIn", 0, 1e4, 0),
	spec("fadeOut", 0, 1e4, 0),
	spec("loopMode", 0, 2, 0),
	spec("loopXfade", 0, 500, 0),
	spec("reverse", 0, 1, 0),
	spec("value", 0, 1, 0),
	spec("tempo", 0, 999, 0),
	spec("fadeInCurve", -1, 1, 0),
	spec("fadeOutCurve", -1, 1, 0),
	spec("rrRandom", 0, 1, 0),
	spec("loopCurve", 0, 1, 0),
	spec("group", 0, 64, 0)
];
var indexOf = (table) => Object.fromEntries(table.map((f, i) => [f.key, i]));
indexOf(SAMPLER_TAP_FIELDS);
indexOf(SAMPLER_DEVICE_FIELDS);
indexOf(SAMPLER_ZONE_FIELDS);
new Map([
	{
		field: "level",
		label: "Level",
		unit: "dB",
		group: "Output"
	},
	{
		field: "pan",
		label: "Pan",
		unit: "%",
		group: "Output"
	},
	{
		field: "tune",
		label: "Tune",
		unit: "st",
		step: 1,
		group: "Pitch"
	},
	{
		field: "fine",
		label: "Fine",
		unit: "ct",
		group: "Pitch"
	},
	{
		field: "pitchAmount",
		label: "Pitch Amount",
		unit: "st",
		group: "Pitch"
	},
	{
		field: "start",
		label: "Start",
		group: "Sample"
	},
	{
		field: "end",
		label: "End",
		group: "Sample"
	},
	{
		field: "speed",
		label: "Speed",
		unit: "%",
		group: "Sample"
	},
	{
		field: "fadeIn",
		label: "Fade In",
		unit: "ms",
		group: "Sample"
	},
	{
		field: "fadeOut",
		label: "Fade Out",
		unit: "ms",
		group: "Sample"
	},
	{
		field: "filterFreq",
		label: "Filter Freq",
		unit: "Hz",
		group: "Filter"
	},
	{
		field: "filterRes",
		label: "Filter Res",
		group: "Filter"
	},
	{
		field: "filterEnv",
		label: "Filter Env",
		unit: "st",
		group: "Filter"
	},
	{
		field: "filterGain",
		label: "Filter Gain",
		unit: "dB",
		group: "Filter"
	},
	{
		field: "dynThreshold",
		label: "Threshold",
		unit: "dB",
		group: "Dynamics"
	},
	{
		field: "drive",
		label: "Drive",
		unit: "dB",
		group: "Drive"
	},
	{
		field: "driveTone",
		label: "Drive Tone",
		unit: "%",
		group: "Drive"
	},
	{
		field: "driveMix",
		label: "Drive Mix",
		unit: "%",
		group: "Drive"
	},
	{
		field: "driveBias",
		label: "Drive Bias",
		unit: "%",
		group: "Drive"
	},
	{
		field: "grainPos",
		label: "Position",
		group: "Granular"
	},
	{
		field: "grainSize",
		label: "Size",
		unit: "ms",
		group: "Granular"
	},
	{
		field: "grainDensity",
		label: "Density",
		unit: "/s",
		group: "Granular"
	},
	{
		field: "grainSpray",
		label: "Spray",
		unit: "ms",
		group: "Granular"
	},
	{
		field: "grainSpeed",
		label: "Grain Speed",
		unit: "%",
		group: "Granular"
	},
	{
		field: "grainShape",
		label: "Shape",
		unit: "%",
		group: "Granular"
	},
	{
		field: "grainReverse",
		label: "Reverse",
		unit: "%",
		group: "Granular"
	},
	{
		field: "grainJitter",
		label: "Pitch Jitter",
		unit: "ct",
		group: "Granular"
	},
	{
		field: "grainWidth",
		label: "Width",
		unit: "%",
		group: "Granular"
	},
	{
		field: "stretchSpeed",
		label: "Stretch Speed",
		unit: "%",
		group: "Stretch"
	},
	{
		field: "stretchFormant",
		label: "Formant",
		unit: "st",
		group: "Stretch"
	},
	{
		field: "cyclePos",
		label: "Cycle Position",
		group: "Cycles"
	},
	{
		field: "cycleScan",
		label: "Scan",
		unit: "%",
		group: "Cycles"
	},
	{
		field: "cycleDetune",
		label: "Detune",
		unit: "ct",
		group: "Cycles"
	},
	{
		field: "scrub",
		label: "Scrub",
		group: "Sample"
	}
].map((t) => [t.field, t]));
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
Math.log(200) / Math.log(1e3);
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
({ ...DRUM_ENGINE_PARAMS });
({
	slot: 0,
	pan: 1,
	width: 2,
	level: 3,
	amp: 4,
	filter: 7,
	pitch: 10,
	/** The source's part (SynthSource.voiceInfo): its own envelopes. */
	source: 13,
	/** After the source's part (added 2026-10-19 for the voice-lifespan strip): the key the voice
	*  plays, 1 while a key (or the pedal) holds it, and 1 when its note took the voice from another
	*  note that was still sounding (a steal). */
	key: 25,
	gated: 26,
	stolen: 27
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
* `compileBuiltinProcessors` takes the prepared responses keyed by device id, and attaches an entry only
* when its content id equals the device's as authored. Media is **prepared outside the compiler and handed
* in**; the compiler only checks that what it was handed is what the project says it should be.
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
		const phaseRes = Math.round(params.phaseRes ?? 1);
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
			phaseRes: phaseRes >= 0 && phaseRes <= 4 ? phaseRes : 1,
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
		this.core.setGlide(false);
		if (spec.phaseRes !== void 0) this.core.setPhaseResolution(spec.phaseRes);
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
function prepareBuiltinProcessor(descriptor, sampleRate, impulseSamples) {
	if (descriptor.family === "instrument") return descriptor.type === "sampler" ? new PreparedInstrumentEventSink(descriptor) : new OscillatorInstrumentProcessor(descriptor, sampleRate);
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
		this.ownerProcessors = program.owners.map((owner) => owner.processors.map((processor) => prepareBuiltinProcessor(processor, program.sampleRate)));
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
