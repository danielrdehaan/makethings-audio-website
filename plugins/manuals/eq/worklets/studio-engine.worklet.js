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
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/dan-worrall-youtube-326c32/plugins/core/eq/eq-core.wasm
var eq_core_default = "AGFzbQEAAAABrwRCYAF/AX9gAX8AYAJ/fwBgA39/fwBgBH9/f38AYAN/f38Bf2ACf38Bf2AFf39/f38AYAF8AXxgBn9/f39/fwBgA39/fABgAABgAn98AGAEf39/fABgAn9/AXxgB39/f39/f38AYAR/f39/AX9gBH98fHwAYAJ8fAF8YAF/AXxgCX9/f39/f39/fwF/YAV/f3x/fwBgAn9+AX9gA39/fwF8YAh/f39/f39/fwBgAn98AXxgAnx/AXxgBH9+f38Bf2ABfAF/YA1/f39/fHx8fH98fHx/AGANf39/f3x8fHx8fHx8fABgCn9/f398fHx8f38AYAR/fHx/AGAJf39/f3x8fHx/AGAMf39/f3x8fHx/f3x/AGALf39/fHx8f39/fH8AYAR/f3x8AGAFf398fH8AYAl/f3x/fH98fHwAYAd/f3x8fHx8AGAHf39/fH9/fwBgDH9/f39/fH9/f39/fwF/YAZ/f398fHwAYAZ/f39/fH8Bf2AHf39/f398fwF/YAR/f3x/AX9gBH98f38Bf2AFf3x8fHwAYAZ/f39+f38AYAR/f3x8AXxgBH9/fH8AYAJ/fAF/YAV/f3x8fABgBH98fHwBfGAEf398fwF8YAV8fH98fAF8YAp/f39/f39/f39/AGAKf39/f39/f398fwBgCn9/f3x8fHx/f3wBfGACfH8Bf2ADfHx/AXxgA39+fwF+YAV/f39/fwF/YAJ+fwF/YAd/fH9/f39/AX9gAAF/AowBBANlbnYfZW1zY3JpcHRlbl9ub3RpZnlfbWVtb3J5X2dyb3d0aAABFndhc2lfc25hcHNob3RfcHJldmlldzEIZmRfY2xvc2UAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlABAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQdmZF9zZWVrABsDjQKLAgscAgMGAQYLBQAAHR4fAAICAgMDDCATAgYCAwEBAQEBAAIGASEDIgICAhQCIyQlAgIAAAAAAAUACiYDJygAABERFQIAAgoAAAAABgEJBwYGAwIBAAAAAQEBKQ0NKgQrAywEAQEBAg0BEQEMDg4XDgYXDgwMDAEAAwILAgIQAwAAAAABAgEBBgEBLQQAAQEDAy4HCi8DAwEAFgUwMRIDEwIYDxgFDwoHMhUNBwkCBQoJBAYzNBA1NjcUODkEBxkECg0PCQ8EBwMDAzoZAgEICDsICAgICAg8CBIICxIaBAMEBwYDBAMAAAABAAU9AAYaPgMAAz8HQAIBAgABAAEBBQUDBAQEBwcJCQFBAgQFAXABGhoFBgEBEICAAgYIAX8BQeCDBgsH1A1gBm1lbW9yeQIACWVxX2NyZWF0ZQAFE2VxX3Jlc2VydmVfZmVlZGJhY2sABhRlcV9mZWVkYmFja19yZXNlcnZlZAAICmVxX2Rlc3Ryb3kACQVlcV9pbwAKCWVxX2tleV9pbwAMDWVxX2tleV9mcmFtZXMADQ9lcV9rZXlfY2hhbm5lbHMADhdlcV9zZXRfbW9kX2JhbmRfY29udGV4dAAPGGVxX3NldF9tb2RfZ3JvdXBfY29udGV4dAAQC2VxX3NldF9iYW5kABEIZXFfb3JkZXIAEg9lcV9jb21taXRfb3JkZXIAEwtlcV9zZXRfc29sbwAUDmVxX3NldF9jb21wYXJlABUMZXFfc2V0X2Fsb25lABYLZXFfc2V0X2hlYXIAFwplcV9zZXRfbWl4ABgNZXFfc2V0X291dHB1dAAZDGVxX2F1dG9fZ2FpbgAaDmVxX3NldF9hbmFseXplABsIZXFfcmVzZXQAHw9lcV9zZXRfYmFuZF9keW4AKBRlcV9zZXRfYmFuZF9keW5hbWljcwAqDGVxX3NldF9waGFzZQArDGVxX3NldF9nbGlkZQAsF2VxX3NldF9waGFzZV9yZXNvbHV0aW9uAC0OZXFfbGF0ZW5jeV9mb3IALhBlcV9zZXRfY2hhcmFjdGVyAC8PZXFfc2V0X2JhbmRfaGl0ADAQZXFfc2V0X2hpdF9ncm91cAAxEWVxX3NldF9zaGFyZWRfaGl0ADIVZXFfc2V0X2NoYXJhY3Rlcl9wYXJ0ADMVZXFfc2V0X2FuYWx5emVyX3NwbGl0ADQQZXFfaGl0X2xvb2thaGVhZAA3FWVxX3BhcnRfc3BsaXRfbGF0ZW5jeQA4B2VxX2hpdHMAOQdlcV9sYW5lADoOZXFfbGFuZV9idWZmZXIAOxJlcV9zZXRfYmFuZF9mb2xsb3cAPA5lcV9zZXRfYmFuZF9meAA9FWVxX3NldF9iYW5kX2Z4X2NvbG91cgA/FWVxX3NldF9iYW5kX2Z4X2ZvbGxvdwBACWVxX2RyaXZlcwBBDmVxX2JhbmRfbGV2ZWxzAEIWZXFfc2V0X2NoYXJhY3Rlcl9zaGFwZQBDF2VxX3NldF9jaGFyYWN0ZXJfY29sb3VyAEQXZXFfc2V0X2NoYXJhY3Rlcl9mb2xsb3cARRRlcV9zZXRfYW5hbHl6ZXJfc2l6ZQBGDmVxX3NldF92ZXJzaW9uAEgOZXFfc2V0X2xpbWl0ZXIASQplcV9sYXRlbmN5AEoSZXFfbGltaXRlcl9sYXRlbmN5AEwMZXFfdGVsZW1ldHJ5AE0TZXFfc3BlY3RyYWxfcHJvZmlsZQBOD2VxX3Byb2Nlc3Nfa2V5cwBQCmVxX3Byb2Nlc3MAUQtlcV9zcGVjdHJ1bQBSCmVxX3Jlc3BfaW8AUwtlcV9yZXNwb25zZQBUCGVxX3ByaW1lAFYOZXFfc3RhdGVfc2xvdHMAWAhlcV9zdGF0ZQBZCmVxX2NhcHR1cmUAWgplcV9yZXN0b3JlAFsMZXFfbW9kX2JlZ2luAFwUZXFfbW9kX2FkZF9tb2R1bGF0b3IAXRBlcV9tb2Rfc2V0X3BhcmFtAF4PZXFfbW9kX3NldF9zdGVwAF8QZXFfbW9kX3NldF9wb2ludABgFWVxX21vZF9zZXRfcG9pbnRfa2luZABhEmVxX21vZF9hZGRfcm91dGluZwBiGGVxX21vZF9zZXRfcm91dGluZ19jdXJ2ZQBjHGVxX21vZF9hZGRfbW9kdWxhdG9yX3JvdXRpbmcAZBhlcV9tb2Rfc2V0X3JvdXRpbmdfc2NhbGUAZQ1lcV9tb2RfY29tbWl0AGYRZXFfbW9kX2xpdmVfcGFyYW0AahZlcV9tb2RfdHJhbnNwb3J0X2JlZ2luAGsUZXFfbW9kX3RyYW5zcG9ydF9hZGQAbBdlcV9tb2RfdHJhbnNwb3J0X2NvbW1pdABtDGVxX3NldF9mcmFtZQBuC2VxX21vZF91bml0AG8MZXFfbW9kX3ZhbHVlAHEPZXFfbW9kX3Bvc2l0aW9uAHIOZXFfbW9kX2JpcG9sYXIAcxFlcV9tb2RfcGFyYW1fdW5pdAB0D2VxX21vZF9yZXN0YXJ0cwB1DGVxX21vZF9zdGFydAB2C2VxX21vZF9zdG9wAHcMZXFfbW9kX21ldGVyAHgZX19pbmRpcmVjdF9mdW5jdGlvbl90YWJsZQEAC19pbml0aWFsaXplAN4BCHNldFRocmV3AI4CGV9lbXNjcmlwdGVuX3N0YWNrX3Jlc3RvcmUAjAIcZW1zY3JpcHRlbl9zdGFja19nZXRfY3VycmVudACNAgk2AQBBAQsZT9ABhAGaAZsBnAGdAQTtAe4B7wH5AfoB/wGBAoACgAKDAosCiQKFAoECigKIAoYCDAL5AwquoBSLAi8AQciCAkHggwY2AgBBsIICQSo2AgBBzIICQYCABDYCAEHQggJB8P0BKAIANgIAC6OfAQITfwl8QZDDChDrASEBIwBBEGsiCiQAIAEgAEQAAAAAAHDnQCAARAAAAAAAAAAAZBsiFjkDACABQQEgFkR7FK5H4XqEP6JEAAAAAAAA4D+gnPwCIgIgAkEBTBs2AgwgAUEBIBZEexSuR+F6lD+iRAAAAAAAAOA/oJz8AiICIAJBAUwbNgIIIAFBEGoQeSABQaAfahB5IAFBsD5qEHkgAUHA3QBqEHkgAUHQ/ABqEHkgAUHgmwFqEHkgAUHwugFqEHkgAUGA2gFqEHkgAUGQ+QFqEHkgAUGgmAJqEHkgAUGwtwJqEHkgAUHA1gJqEHkgAUHQ9QJqEHkgAUHglANqEHkgAUHwswNqEHkgAUGA0wNqEHkgAUGQ8gNqEHkgAUGgkQRqEHkgAUGwsARqEHkgAUHAzwRqEHkgAUHQ7gRqEHkgAUHgjQVqEHkgAUHwrAVqEHkgAUGAzAVqEHkgAUEAOgCo6wUgAUIANwOg6wUgAUIANwOY6wUgAUIANwOQ6wUgAUIANwPo6wUgAUKAgICAgICA+D83A+DrBSABQoCAgICAgID4PzcD2OsFIAFCADcD0OsFIAFCgICAgICAgPg/NwPI6wUgAUIANwPA6wUgAUEAOgC46wUgAUKAgICAgICA+D83A7DrBSABQQI2AqzrBSABQgA3A/DrBSABQgA3A/jrBSABQgA3A4DsBSABQQA2ArTsBSABQgA3AqzsBSABQQE6AIjsBSABQQA7AajsBSABQgA3A6DsBSABQgA3A5jsBSABQgA3A5DsBSABQoCAgICAgICAQDcDuOwFIAFCADcDyOwFIAFCgICAgBA3AtTsBSABQYACOwHQ7AUgAUKAgICAgICA/P8ANwPA7AUgAUHg7AVqQQBB4AH8CwAgAUIANwPI7gUgAUKAgICAgICA+D83A8DuBSABQgA3A9DuBSABQgA3A5jvBSABQQI2ApTvBSABQQA6AJDvBSABQQA7AYjvBSABQv////8PNwOA7wUgAUJ/NwP47gUgAUKAgICAgICA/P8ANwPw7gUgAUGAAjsB6O4FIAFCADcD4O4FIAFBgAI7AdjuBSABQgA3A6DvBSABQoCAgICAgID4PzcDqO8FIAFCADcDyO8FIAFCADcDwO8FIAFCADcDuO8FIAFCADcDsO8FIAFCADcD2O8FIAFCgICAgICAgPg/NwPQ7wUgAUIANwPg7wUgAUIANwPo7wUgAUIANwPw7wUgAUKAgICAgICA+D83A/jvBSABQgA3A4DwBSABQgA3A4jwBSABQgA3A5DwBSABQgA3A5jwBSABQoCAgICAgID4PzcDoPAFIAFCADcDqPAFIAFCADcDsPAFIAFCADcDuPAFIAFCADcDwPAFIAFCgICAgICAgPg/NwPI8AUgAUIANwPQ8AUgAUIANwPY8AUgAUIANwPg8AUgAUIANwPo8AUgAUIANwP48AUgAUKAgICAgICA+D83A/DwBSABQgA3A4DxBSABQgA3A4jxBSABQgA3A5DxBSABQgA3A6DxBSABQoCAgICAgID4PzcDmPEFIAFCADcDqPEFIAFCADcDsPEFIAFCADcDuPEFIAFCADcDyPEFIAFCgICAgICAgPg/NwPA8QUgAUIANwPQ8QUgAUIANwPY8QUgAUIANwPg8QUgAUIANwPw8QUgAUKAgICAgICA+D83A+jxBSABQgA3A/jxBSABQgA3A4DyBSABQgA3A4jyBSABQoCAgICAgID4PzcDkPIFIAFCADcDsPIFIAFCADcDqPIFIAFCADcDoPIFIAFCADcDmPIFIAFCgICAgICAgPg/NwO48gUgAUIANwPY8gUgAUIANwPQ8gUgAUIANwPI8gUgAUIANwPA8gUgAUKAgICAgICA+D83A+DyBSABQgA3A4DzBSABQgA3A/jyBSABQgA3A/DyBSABQgA3A+jyBSABQoCAgICAgID4PzcDiPMFIAFCADcDqPMFIAFCADcDoPMFIAFCADcDmPMFIAFCADcDkPMFIAFCgICAgICAgPg/NwOw8wUgAUIANwPQ8wUgAUIANwPI8wUgAUIANwPA8wUgAUIANwO48wUgAUKAgICAgICA+D83A9jzBSABQgA3A/jzBSABQgA3A/DzBSABQgA3A+jzBSABQgA3A+DzBSABQoCAgICAgID4PzcDgPQFIAFBiPQFakEAQaIC/AsAIAFCADcDqPcFIAFBAjYCpPcFIAFBADoAoPcFIAFBADoAmPcFIAFBAToAlPcFIAFBADYCkPcFIAFCgICAgICAgJzAADcDiPcFIAFCgICAgICAgPg/NwOA9wUgAUIANwP49gUgAUKAgICAgIDQx8AANwPw9gUgAUECNgLo9gUgAUECNgLg9gUgAUEBOgDc9gUgAUEANgLY9gUgAUKAgICAgICAnMAANwPQ9gUgAUKAgICAgICA+D83A8j2BSABQgA3A8D2BSABQoCAgICAgNDHwAA3A7j2BSABQQI2ArD2BSABQgA3A7D3BSABQgA3A8D3BSABQoCAgICAgID4PzcDuPcFIAFCADcDyPcFIAFCADcD0PcFIAFCADcD2PcFIAFCgICAgICAgPg/NwPg9wUgAUIANwPo9wUgAUIANwPw9wUgAUIANwP49wUgAUIANwOA+AUgAUKAgICAgICA+D83A4j4BSABQgA3A5D4BSABQgA3A5j4BSABQgA3A6D4BSABQgA3A6j4BSABQoCAgICAgID4PzcDsPgFIAFCADcDuPgFIAFCADcDwPgFIAFCADcDyPgFIAFCADcD0PgFIAFCADcD4PgFIAFCgICAgICAgPg/NwPY+AUgAUIANwPo+AUgAUIANwPw+AUgAUIANwP4+AUgAUIANwOI+QUgAUKAgICAgICA+D83A4D5BSABQgA3A5D5BSABQgA3A5j5BSABQgA3A6D5BSABQgA3A7D5BSABQoCAgICAgID4PzcDqPkFIAFCADcDuPkFIAFCADcDwPkFIAFCADcDyPkFIAFCADcD2PkFIAFCgICAgICAgPg/NwPQ+QUgAUIANwPg+QUgAUIANwPo+QUgAUIANwPw+QUgAUKAgICAgICA+D83A/j5BSABQgA3A5j6BSABQgA3A5D6BSABQgA3A4j6BSABQgA3A4D6BSABQoCAgICAgID4PzcDoPoFIAFCADcDwPoFIAFCADcDuPoFIAFCADcDsPoFIAFCADcDqPoFIAFCgICAgICAgPg/NwPI+gUgAUIANwPo+gUgAUIANwPg+gUgAUIANwPY+gUgAUIANwPQ+gUgAUKAgICAgICA+D83A/D6BSABQgA3A5D7BSABQgA3A4j7BSABQgA3A4D7BSABQgA3A/j6BSABQoCAgICAgID4PzcDmPsFIAFCADcDuPsFIAFCADcDsPsFIAFCADcDqPsFIAFCADcDoPsFIAFCgICAgICAgPg/NwPA+wUgAUIANwPg+wUgAUIANwPY+wUgAUIANwPQ+wUgAUIANwPI+wUgAUKAgICAgICA+D83A+j7BSABQgA3A4j8BSABQgA3A4D8BSABQgA3A/j7BSABQgA3A/D7BSABQoCAgICAgID4PzcDkPwFIAFBmPwFakEAQaIC/AsAIAFCADcDsP8FIAFBADoAqP8FIAFBAToApP8FIAFBADYCoP8FIAFCgICAgICAgJzAADcDmP8FIAFCgICAgICAgPg/NwOQ/wUgAUIANwOI/wUgAUKAgICAgIDQx8AANwOA/wUgAUECNgL4/gUgAUECNgLw/gUgAUEBOgDs/gUgAUEANgLo/gUgAUKAgICAgICAnMAANwPg/gUgAUKAgICAgICA+D83A9j+BSABQgA3A9D+BSABQoCAgICAgNDHwAA3A8j+BSABQQI2AsD+BUG4/wUhBwNAIAEgB2oiAkIANwMIIAJBAjYCBCACQQA6AAAgAkIANwMQIAJCADcDICACQoCAgICAgID4PzcDGCACQgA3AyggAkIANwMwIAJCADcDOCACQgA3A0ggAkKAgICAgICA+D83A0AgAkIANwNQIAJCADcDWCACQgA3A2AgAkIANwNwIAJCgICAgICAgPg/NwNoIAJCADcDeCACQgA3A4ABIAJCADcDiAEgAkIANwOYASACQoCAgICAgID4PzcDkAEgAkIANwOgASACQgA3A6gBIAJCADcDsAEgAkKAgICAgICA+D83A7gBIAJCADcDwAEgAkIANwPIASACQgA3A9ABIAJCADcD2AEgAkKAgICAgICA+D83A+ABIAJCADcD6AEgAkIANwPwASACQgA3A/gBIAJCADcDgAIgAkKAgICAgICA+D83A4gCIAJCADcDkAIgAkIANwOYAiACQgA3A6ACIAJCADcDqAIgAkIANwO4AiACQoCAgICAgID4PzcDsAIgAkIANwPAAiACQgA3A8gCIAJCADcD0AIgAkIANwPgAiACQoCAgICAgID4PzcD2AIgAkIANwPoAiACQgA3A/ACIAJCADcD+AIgAkIANwOIAyACQoCAgICAgID4PzcDgAMgAkIANwOQAyACQgA3A5gDIAJCADcDoAMgAkIANwOwAyACQoCAgICAgID4PzcDqAMgAkIANwO4AyACQgA3A8ADIAJCADcDyAMgAkKAgICAgICA+D83A9ADIAJCADcD8AMgAkIANwPoAyACQgA3A+ADIAJCADcD2AMgAkKAgICAgICA+D83A/gDIAJCADcDmAQgAkIANwOQBCACQgA3A4gEIAJCADcDgAQgAkKAgICAgICA+D83A6AEIAJCADcDwAQgAkIANwO4BCACQgA3A7AEIAJCADcDqAQgAkKAgICAgICA+D83A8gEIAJCADcD6AQgAkIANwPgBCACQgA3A9gEIAJCADcD0AQgAkKAgICAgICA+D83A/AEIAJB+ARqQQBBogL8CwAgAkEAOgCICCACQQE6AIQIIAJBADYCgAggAkKAgICAgICAnMAANwP4ByACQoCAgICAgID4PzcD8AcgAkIANwPoByACQoCAgICAgNDHwAA3A+AHIAJBAjYC2AcgAkECNgLQByACQQE6AMwHIAJBADYCyAcgAkKAgICAgICAnMAANwPAByACQoCAgICAgID4PzcDuAcgAkIANwOwByACQoCAgICAgNDHwAA3A6gHIAJBAjYCoAcgB0GQCGoiB0G4wgdHDQALIAFBADsB4MgHIAFCADcD2MgHIAFBuMIHakEAQfwF/AsAIAFBADYC0MgHIAFCADcDyMgHIAFCADcDwMgHIAFCADcDuMgHIAFCADcD6MgHIAFCADcD8MgHIAFCADcD+MgHIAFCADcDgMkHIAFCADcDiMkHIAFCADcDkMkHIAFBADYCmMkHIAFCADcDoMkHIAFBADYCqMkHIAFCADcDsMkHIAFCADcDuMkHIAFCADcDwMkHIAFCADcDyMkHIAFCADcD0MkHIAFCADcD2MkHIAFBADYC4MkHIAFBqMgHaiEMIAFBnMgHaiENIAFBkMgHaiEOIAFBhMgHaiEPIAFB+McHaiEQIAFB7McHaiERQejJByEHA0AgASAHaiICQgA3AzAgAkKAgICAgICAjEA3AyggAkKAgICAgICAnEA3AyAgAkKAgICAgICA+D83AxggAkIANwMQIAJCgICAgICA0MfAADcDCCACQv////8PNwMAIAJCADcDOCACQoCAgICAgICMQDcDcCACQoCAgICAgICcQDcDaCACQoCAgICAgID4PzcDYCACQgA3A1ggAkKAgICAgIDQx8AANwNQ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gID4PzcD+L8JIAFCADcD8L8JIAFCgICAgICAgPi/fzcD6L8JIAFCgICAgICAgITAADcD4L8JIAFBADYC3L8JIAFBADoA2L8JIAFCgICAgICA0MdANwPQvwkgAUIANwOgwAkgAUIANwOowAkgAUIANwOwwAkgAUIANwO4wAkgAUEANgLMwAkgAUKAgICAgICAhMAANwOIwQkgAUKAgICAgICA+L9/NwOAwQkgAUEAOgD4wAkgAUKAgICAgICA+D83A/DACSABQoCAgICAgID4PzcD6MAJIAFCADcD4MAJIAFCgICAgICAgPi/fzcD2MAJIAFCgICAgICAgITAADcD0MAJIAFBADoAyMAJIAFCgICAgICA0MdANwPAwAkgAUIANwOowQkgAUIANwOgwQkgAUIANwOYwQkgAUIANwOQwQkgAUEAOgDowQkgAUEAOgC4wQkgAUKAgICAgIDQx0A3A7DBCSABQoCAgICAgICEwAA3A8DBCSABQoCAgICAgID4v383A8jBCSABQgA3A9DBCSABQoCAgICAgID4PzcD2MEJIAFCgICAgICAgPg/NwPgwQkgAUKAgICAgICA+L9/NwPwwQkgAUKAgICAgICAhMAANwP4wQkgAUEANgK8wQkgAUIANwOAwgkgAUIANwOIwgkgAUIANwOQwgkgAUIANwOYwgkgAUKAgICAgICAhMAANwPowgkgAUKAgICAgICA+L9/NwPgwgkgAUEAOgDYwgkgAUKAgICAgICA+D83A9DCCSABQoCAgICAgID4PzcDyMIJIAFCADcDwMIJIAFCgICAgICAgPi/fzcDuMIJIAFCgICAgICAgITAADcDsMIJIAFBADYCrMIJIAFBADoAqMIJIAFCgICAgICA0MdANwOgwgkgAUIANwOIwwkgAUIANwOAwwkgAUIANwP4wgkgAUIANwPwwgkgAUKAgICAgICAhMAANwPYwwkgAUKAgICAgICA+L9/NwPQwwkgAUEAOgDIwwkgAUKAgICAgICA+D83A8DDCSABQoCAgICAgID4PzcDuMMJIAFCADcDsMMJIAFCgICAgICAgPi/fzcDqMMJIAFCgICAgICAgITAADcDoMMJIAFBADYCnMMJIAFBADoAmMMJIAFCgICAgICA0MdANwOQwwkgAUIANwP4wwkgAUIANwPwwwkgAUIANwPowwkgAUIANwPgwwkgAUKAgICAgICAhMAANwPIxAkgAUKAgICAgICA+L9/NwPAxAkgAUEAOgC4xAkgAUKAgICAgICA+D83A7DECSABQoCAgICAgID4PzcDqMQJIAFCADcDoMQJIAFCgICAgICAgPi/fzcDmMQJIAFCgICAgICAgITAADcDkMQJIAFBADYCjMQJIAFBADoAiMQJIAFCgICAgICA0MdANwOAxAkgAUIANwPoxAkgAUIANwPgxAkgAUIANwPYxAkgAUIANwPQxAkgAUKAgICAgICA+D83A9jFCSABQQA2AtDFCSABQgA3A8jFCSABQoCAgICAgICEwAA3A8DFCSABQoCAgICAgID4v383A7jFCSABQQA7AbDFCSABQQA6AKjFCSABQoCAgICAgID4PzcDoMUJIAFCgICAgICAgPg/NwOYxQkgAUIANwOQxQkgAUKAgICAgICA+L9/NwOIxQkgAUKAgICAgICAhMAANwOAxQkgAUEANgL8xAkgAUEAOgD4xAkgAUKAgICAgIDQx0A3A/DECSABQgA3A/jFCSABQgA3A/DFCSABQgA3A+jFCSABQgA3A+DFCSABQoCAgICAgID4v383A5DGCSABQoCAgICAgID4v383A4jGCSABQQc2AoTGCSABQQE6AIDGCSABQgA3A8DGCSABQgA3A7jGCSABQgA3A7DGCSABQgA3A6jGCSABQgA3A6DGCSABQgA3A5jGCSABQoCAgICAgID4PzcD2MYJIAFCADcD0MYJIAFCgICAgICAgPi/fzcDyMYJIAFCADcD+MYJIAFCADcD8MYJIAFCADcD6MYJIAFCADcD4MYJIAFCgICAgICAgPg/NwOwxwkgAUKAgICAgICA+D83A6jHCSABQgA3A6DHCSABQoCAgICAgID4v383A5jHCSABQoCAgICAgICEwAA3A5DHCSABQQA2AozHCSABQQA6AIjHCSABQoCAgICAgNDHQDcDgMcJIAFBuMcJakEAQZQg/AsAIAFCADcD2OcJIAFCgICAgICAgK9ANwPQ5wkgAUIANwPg5wkgAUIANwPo5wkgAUIANwL85wkgAUF/NgL45wkgAUL/////DzcD8OcJIAFCADcChOgJIAFCADcCjOgJIAFCADcAkegJIAFCADcCnOgJIAFCADcCpOgJIAFCADcCrOgJIAFCADcCtOgJIAFCADcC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AkEANgK4ASACQgA3A7ABIAJCADcDqAEgAkIANwOgASACQgA3A8ABIAJCADcDyAEgAkIANwPQASACQQA2AtgBIAJCADcD4AEgAkIANwPoASACQgA3A/ABIAJBADYC+AEgA0GAAmoiA0GAE0cNAAsgBUEANgKYEyAFQoCAgIBwNwOQEyAFQoCAgIBwNwOIEyAFQoCAgIBwNwOAEyAGQaATaiIGQYC0AkcNAAsgBEEANgKQtAJBiLQCIQMDQCADIAdqIgJBADYCXCACQoCAgIBwNwJUIAJCgICAgHA3AkwgAkEAOgBIIAJCADcDQCACQgA3AjQgAkIANwIsIAJCgICAgHA3AiQgAkKAgICAcDcCHCACQQA6ABggAkIANwMQIAJBADYCCCACQgA3AwAgA0HgAGoiA0GIzAJHDQALIARBADYCmMwCQZDMAiEDA0AgAyAHaiICQQA6AJgBIAJCgICAgICAgPg/NwOQASACQQA2AogBIAJCgICAgICAgPg/NwOAASACQgA3A3ggAkEAOgBwIAJCgICAgICAgPg/NwNoIAJBADYCYCACQoCAgICAgID4PzcDWCACQgA3A1AgAkEAOgBIIAJCgICAgICAgPg/NwNAIAJBADYCOCACQoCAgICAgID4PzcDMCACQgA3AyggAkEAOgAgIAJCgICAgICAgPg/NwMYIAJBADYCECACQoCAgICAgID4PzcDCCACQgA3AwAgA0GgAWoiA0GQ7ANHDQALIARBADYCoOwDIARBqOwDaiEHQQAhBgNAIAYgB2oiBUEBOwEIIAVC/////w83AwAgBUEQakEAQeQC/AsAIAVCgICAgICAgPg/NwP4AkGAAyEDA0AgAyAFaiICQQA2AhggAkIANwMQIAJCADcDCCACQgA3AwAgAkIANwMgIAJCADcDKCACQgA3AzAgAkEANgI4IAJCADcDQCACQgA3A0ggAkIANwNQIAJBADYCWCACQgA3A2AgAkIANwNoIAJCADcDcCACQQA2AnggAkEANgKYASACQgA3A5ABIAJCADcDiAEgAkIANwOAASACQQA2ArgBIAJCADcDsAEgAkIANwOoASACQgA3A6ABIAJCADcDwAEgAkIANwPIASACQgA3A9ABIAJBADYC2AEgAkIANwPgASACQgA3A+gBIAJCADcD8AEgAkEANgL4ASADQYACaiIDQYATRw0ACyAFQQA2ApgTIAVCgICAgHA3A5ATIAVCgICAgHA3A4gTIAVCgICAgHA3A4ATIAZBoBNqIgZBgLQCRw0ACyAEQQA2AqigBkGItAIhAwNAIAMgB2oiAkEANgJcIAJCgICAgHA3AlQgAkKAgICAcDcCTCACQQA6AEggAkIANwNAIAJCADcCNCACQgA3AiwgAkKAgICAcDcCJCACQoCAgIBwNwIcIAJBADoAGCACQgA3AxAgAkEANgIIIAJCADcDACADQeAAaiIDQYjMAkcNAAsgBEEANgKwuAZBkMwCIQMDQCADIAdqIgJBADoAmAEgAkKAgICAgICA+D83A5ABIAJBADYCiAEgAkKAgICAgICA+D83A4ABIAJCADcDeCACQQA6AHAgAkKAgICAgICA+D83A2ggAkEANgJgIAJCgICAgICAgPg/NwNYIAJCADcDUCACQQA6AEggAkKAgICAgICA+D83A0AgAkEANgI4IAJCgICAgICAgPg/NwMwIAJCADcDKCACQQA6ACAgAkKAgICAgICA+D83AxggAkEANgIQIAJCgICAgICAgPg/NwMIIAJCADcDACADQaABaiIDQZDsA0cNAAsgBEEANgK42AdBwNgHIQYDQCAEIAZqIgNBATsBCCADQv////8PNwMAIANBEGpBAEHkAvwLACADQoCAgICAgID4PzcD+AJBgAMhBQNAIAMgBWoiAkEANgIYIAJCADcDECACQgA3AwggAkIANwMAIAJCADcDICACQgA3AyggAkIANwMwIAJBADYCOCACQgA3A0AgAkIANwNIIAJCADcDUCACQQA2AlggAkIANwNgIAJCADcDaCACQgA3A3AgAkEANgJ4IAJBADYCmAEgAkIANwOQASACQgA3A4gBIAJCADcDgAEgAkEANgK4ASACQgA3A7ABIAJCADcDqAEgAkIANwOgASACQgA3A8ABIAJCADcDyAEgAkIANwPQASACQQA2AtgBIAJCADcD4AEgAkIANwPoASACQgA3A/ABIAJBADYC+AEgBUGAAmoiBUGAE0cNAAsgA0EANgKYEyADQoCAgIBwNwOQEyADQoCAgIBwNwOIEyADQoCAgIBwNwOAEyADQaATakEAQZAE/AsAIANCADcD2BcgA0EANgLQFyADQoCAgICAgID8/wA3A8gXIANCgICAgICAgPz/ADcDwBcgA0IANwO4FyADQoCAgICAgID8/wA3A7AXIANCADcD4BcgA0IANwPoFyADQgA3A/AXIANCgICAgICAgKfAADcD+BcgA0GAGGpBAEGUCvwLACADQQA7AcgiIANCADcDwCIgA0IANwO4IiADQgA3A7AiIANCADcDqCIgA0IANwOgIiADQgA3A5giIANBAToAyiIgA0HLImpBAEHJAPwLACADQZgjakEAQcIB/AsAIANCADcD8CQgA0IANwPoJCADQgA3A+AkIANCfzcD+CQgA0J/NwOAJSADQn83A4glIANCADcDqCUgA0EANgKgJSADQoCAgICAgID4PzcDmCUgA0L/////HzcDkCUgA0IANwOwJSADQgA3A8AlIANCgICAgICAgPj/ADcDuCUgA0IANwPIJSADQoCAgICAgID8/wA3A9AlIANB2CVqQQBBgAH8CwAgA0IANwP4JiADQoCAgICAgID4PzcD8CYgA0IANwPoJiADQQE6AOAmIANCgICAgICAgPz/ADcD2CYgA0IANwOAJyADQgA3A4gnIANCADcDkCcgA0IANwOwJyADQoCAgICAgID4v383A6gnIANCgICAgICAgPi/fzcDoCcgA0EHNgKcJyADQQE6AJgnIANCADcDuCcgA0IANwPAJyADQgA3A8gnIANCADcD0CcgA0IANwPYJyADQoCAgICAgID4v383A+AnIANCADcD6CcgA0KAgICAgICA+D83A/AnIANCADcDkCggA0IANwOIKCADQgA3A4AoIANCADcD+CcgA0EANgKkKCADQQA2AtgoIANCADcD0CggA0KAgICAgICA+D83A8goIANCgICAgICAgPg/NwPAKCADQgA3A7goIANCgICAgICAgPi/fzcDsCggA0KAgICAgICAhMAANwOoKCADQQA6AKAoIANCgICAgICA0MdANwOYKEHA5AwhByAGQeAoaiIGQcDkDEcNAAsDQCAEIAdqIgNBATsBCCADQv////8PNwMAIANBEGpBAEHkAvwLACADQoCAgICAgID4PzcD+AJBgAMhBQNAIAMgBWoiAkEANgIYIAJCADcDECACQgA3AwggAkIANwMAIAJCADcDICACQgA3AyggAkIANwMwIAJBADYCOCACQgA3A0AgAkIANwNIIAJCADcDUCACQQA2AlggAkIANwNgIAJCADcDaCACQgA3A3AgAkEANgJ4IAJBADYCmAEgAkIANwOQASACQgA3A4gBIAJCADcDgAEgAkEANgK4ASACQgA3A7ABIAJCADcDqAEgAkIANwOgASACQgA3A8ABIAJCADcDyAEgAkIANwPQASACQQA2AtgBIAJCADcD4AEgAkIANwPoASACQgA3A/ABIAJBADYC+AEgBUGAAmoiBUGAE0cNAAsgA0EANgKYEyADQoCAgIBwNwOQEyADQoCAgIBwNwOIEyADQoCAgIBwNwOAEyADQaATakEAQZAE/AsAIANCADcD2BcgA0EANgLQFyADQoCAgICAgID8/wA3A8gXIANCgICAgICAgPz/ADcDwBcgA0IANwO4FyADQoCAgICAgID8/wA3A7AXIANCADcD4BcgA0IANwPoFyADQgA3A/AXIANCgICAgICAgKfAADcD+BcgA0GAGGpBAEGUCvwLACADQQA7AcgiIANCADcDwCIgA0IANwO4IiADQgA3A7AiIANCADcDqCIgA0IANwOgIiADQgA3A5giIANBAToAyiIgA0HLImpBAEHJAPwLACADQZgjakEAQcIB/AsAIANCADcD8CQgA0IANwPoJCADQgA3A+AkIANCfzcD+CQgA0J/NwOAJSADQn83A4glIANCADcDqCUgA0EANgKgJSADQoCAgICAgID4PzcDmCUgA0L/////HzcDkCUgA0IANwOwJSADQgA3A8AlIANCgICAgICAgPj/ADcDuCUgA0IANwPIJSADQoCAgICAgID8/wA3A9AlIANB2CVqQQBBgAH8CwAgA0IANwP4JiADQoCAgICAgID4PzcD8CYgA0IANwPoJiADQQE6AOAmIANCgICAgICAgPz/ADcD2CYgA0IANwOAJyADQgA3A4gnIANCADcDkCcgA0IANwOwJyADQoCAgICAgID4v383A6gnIANCgICAgICAgPi/fzcDoCcgA0EHNgKcJyADQQE6AJgnIANCADcDuCcgA0IANwPAJyADQgA3A8gnIANCADcD0CcgA0IANwPYJyADQoCAgICAgID4v383A+AnIANCADcD6CcgA0KAgICAgICA+D83A/AnIANCADcDkCggA0IANwOIKCADQgA3A4AoIANCADcD+CcgA0EANgKkKCADQQA2AtgoIANCADcD0CggA0KAgICAgICA+D83A8goIANCgICAgICAgPg/NwPAKCADQgA3A7goIANCgICAgICAgPi/fzcDsCggA0KAgICAgICAhMAANwOoKCADQQA6AKAoIANCgICAgICA0MdANwOYKCAHQeAoaiIHQcDwEUcNAAsgBEHA8BFqQQBByAD8CwBBiPERIQMDQCADIARqIgJBADYCXCACQoCAgIBwNwJUIAJCgICAgHA3AkwgAkEAOgBIIAJCADcDQCACQgA3AjQgAkIANwIsIAJCgICAgHA3AiQgAkKAgICAcDcCHCACQQA6ABggAkIANwMQIAJBADYCCCACQgA3AwAgA0HgAGoiA0GIiRJHDQALIARBADYCiIkSQZCJEiEDA0AgAyAEaiICQQA2AlwgAkKAgICAcDcCVCACQoCAgIBwNwJMIAJBADoASCACQgA3A0AgAkIANwI0IAJCADcCLCACQoCAgIBwNwIkIAJCgICAgHA3AhwgAkEAOgAYIAJCADcDECACQQA2AgggAkIANwMAIANB4ABqIgNBkKESRw0ACyAEQQA2ApChEiAEQaC1E2pBAEGAgAT8CwAgBEGYoRJqQQBBhZQB/AsAQaC1FyEDA0AgAyAEaiICQn83A0ggAkIANwNAIAJCgICAgICAgKfAADcDOCACQoCAgIBwNwMwIAJCADcDKCACQn83AyAgAkIANwMYIAJCgICAgICAgKfAADcDECACQoCAgIBwNwMIIAJCADcDACADQdAAaiIDQaDVGEcNAAsgBEGg1RhqQQBBzAH8CwAgBEHs1hhqQf8BQcQA/AsAQbDXGCEDA0AgAyAEaiICQgA3AwggAkIANwMAIAJCADcDGCACQoCAgICAgICvwAA3AxAgAkIANwMgIAJCADcDMCACQoCAgICAgICvwAA3AyggAkIANwM4IAJCADcDSCACQoCAgICAgICvwAA3A0AgAkIANwNQIAJCgICAgICAgK/AADcDWCADQeAAaiIDQbDjGEcNAAsgBEIANwPw4xggBEKAgICAgICA+D83A+jjGCAEQq2CgIDg+AA3A+DjGCAEQoGAgIDAATcD2OMYIARCgICAgICA3OPAADcD0OMYIARCADcDyOMYIARBADYCwOMYIARCfzcDuOMYIARBADYCtOMYIARCADcD+OMYIARCADcDgOQYIARCADcDiOQYIARBADoAgPoZIARCADcD+PkZIARCgICAgICAgPg/NwOQ5Bgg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ByEBIABBADYC4MkHIAEEQCABEOwBCyAAKALUyQciAQRAIAAgATYC2MkHIAAoAtzJBxogARDsAQsgACgCyMkHIgEEQCAAIAE2AszJByAAKALQyQcaIAEQ7AELIAAoArzJByIBBEAgACABNgLAyQcgACgCxMkHGiABEOwBCyAAKAKwyQciAQRAIAAgATYCtMkHIAAoArjJBxogARDsAQsgACgCqMgHIgEEQCAAIAE2AqzIByAAKAKwyAcaIAEQ7AELIAAoApzIByIBBEAgACABNgKgyAcgACgCpMgHGiABEOwBCyAAKAKQyAciAQRAIAAgATYClMgHIAAoApjIBxogARDsAQsgACgChMgHIgEEQCAAIAE2AojIByAAKAKMyAcaIAEQ7AELIAAoAvjHByIBBEAgACABNgL8xwcgACgCgMgHGiABEOwBCyAAKALsxwciAQRAIAAgATYC8McHIAAoAvTHBxogARDsAQtBqMcHIQMDQCAAIANBDGsiA2oiAigCACIBBEAgAiABNgIEIAIoAggaIAEQ7AELQYjFByEBIANBiMUHRw0ACwNAIAAgAUEMayIBaiICKAIAIgMEQCACIAM2AgQgAigCCBogAxDsAQsgAUHowgdHDQALIAAoAtzCByIBBEAgACABNgLgwgcgACgC5MIHGiABEOwBCyAAKALQwgciAQRAIAAgATYC1MIHIAAoAtjCBxogARDsAQsgACgCrOwFIgEEQCAAIAE2ArDsBSAAKAK07AUaIAEQ7AELIAAoAvTrBSIBBEAgACABNgL46wUgACgC/OsFGiABEOwBCyAAKALo6wUiAQRAIAAgATYC7OsFIAAoAvDrBRogARDsAQsgACgCkOsFIgEEQCAAIAE2ApTrBSAAKAKY6wUaIAEQ7AELQZDrBSEDA0AgACADQZAfayIDaiIBKALcGiECIAFBADYC3BogAgRAIAIQ7AELIAEoAqwWIgIEQCABIAI2ArAWIAEoArQWGiACEOwBCyABKAKgFiICBEAgASACNgKkFiABKAKoFhogAhDsAQsgA0EQRw0ACyAAEOwBCwtPAQF/IwBBEGsiAiQAIAAoAoTDCiABSARAIAAgATYChMMKIAJBADYCDCAAQeDrCWogAUEGbCACQQxqEAcLIAAoAuDrCSEAIAJBEGokACAACx4BAX8jAEEQayIAJAAgAEGgCTYCAEHADiAAEPwBAAumAQEDfyMAQRBrIgMkAEEYIAJBACACQQBKGyICIAJBGE4bIQICQAJAIAAoApzCCiIFIAFIBEAgACgCoMIKIQQMAQsgAiAAKAKgwgoiBEwNAQsgACACIAQgAiAEShsiAjYCoMIKIAAgASAFIAEgBUobIgE2ApzCCiADQQA2AgwgAEGQwgpqIAEgAmxBAXQgA0EMahAHCyAAKAKQwgohACADQRBqJAAgAAsJACAAKAKcwgoLCQAgAEGkwgpqC6oDACABQRdNBEAgACABQcgAbGoiASAIQQBHOgCpygcgASAMQQBHOgCoygcgASADNgLsyQcgASACNgLoyQcgAUHoyQdqIQEgAkEIa0F2TQRAIAFBfzYCAAsgA0EASARAIAFBADYCBAsgASALRAAAAAAAAAAAIAu9QgGGQoCAgICAgIBwVBs5AzggASAKRAAAAAAAAAAAIAq9QgGGQoCAgICAgIBwVBs5AzAgASAJRAAAAAAAABjAIAm9QgGGQoCAgICAgIBwVBs5AyggASAHRAAAAAAAADjAIAe9QgGGQoCAgICAgIBwVBs5AyAgASAFRAAAAAAAAAAAIAW9QgGGQoCAgICAgIBwVBs5AxAgAUR7FK5H4XqEP0QAAAAAAABCQCAGRAAAAAAAAPA/IAa9QgGGQoCAgICAgIBwVBsiCyALRAAAAAAAAEJAZBsgC0R7FK5H4XqEP2MbOQMYIAFEAAAAAAAAJEBEAAAAAACI00AgBEQAAAAAAECPQCAEvUIBhkKAgICAgICAcFQbIgsgC0QAAAAAAIjTQGQbIAtEAAAAAAAAJEBjGzkDCAsL6wMBAX8jAEHQAGsiDSQAIA0gAzYCTCANIAI2AkggDSAMOQNAIA0gCzkDOCANIAo5AzAgDSAJOQMoIA0gCDkDICANIAc5AxggDSAGOQMQIA0gBTkDCCANIAQ5AwACQCABQQdLDQAgACABQdAAbGoiAEGo1wdqIgEgDUHQAPwKAAAgACkDqNcHQgGGQoCAgICAgIBwWgRAIAFCgICAgICAwKzAADcDAAsgASkDCEIBhkKAgICAgICAcFoEQCABQgA3AwgLIAEpAxBCAYZCgICAgICAgHBaBEAgAUIANwMQCyABKQMYQgGGQoCAgICAgIBwWgRAIAFCgICAgICAwKzAADcDGAsgASkDIEIBhkKAgICAgICAcFoEQCABQgA3AyALIAEpAyhCAYZCgICAgICAgHBaBEAgAUKAgICAgIDArMAANwMoCyABKwMwIgS9QgGGQoCAgICAgIBwWgRAIAFCgICAgICAgIDAADcDMEQAAAAAAAAAQCEECyABKQM4QgGGQoCAgICAgIBwWgRAIAFCADcDOAsgASkDQEIBhkKAgICAgICAcFoEQCABQgA3A0ALIAREAAAAAAAAAABlBEAgAUKAgICAgICAgMAANwMwCyABKAJIQRhrQWZLDQAgAUF/NgJICyANQdAAaiQAC7gFAQN/IwBBMGsiCiQAIAogCDYCKCAKIAc5AyAgCiAGOQMYIAogBTkDECAKIAQ5AwggCiADNgIAIAogCUEARzoALCABQRdNBEAgCisDGCIERAAAAAAAAPA/IAS9QgGGQoCAgICAgIBwVBsiBER7FK5H4XqEPyAERHsUrkfheoQ/ZBsiBEQAAAAAAABCQCAERAAAAAAAAEJAYxshBiAKKwMQIgREAAAAAAAAAAAgBL1CAYZCgICAgICAgHBUGyIERAAAAAAAAELAIAREAAAAAAAAQsBkGyIERAAAAAAAAEJAIAREAAAAAAAAQkBjGyEHIAorAwgiBEQAAAAAAECPQCAEvUIBhkKAgICAgICAcFQbIgREAAAAAAAAJEAgBEQAAAAAAAAkQGQbIgREAAAAAACI00AgBEQAAAAAAIjTQGMbIQQgCigCKCIIQQAgCEEFSRshC0ECIAooAgAiCCAIQQpPGyEIIAorAyAiBUQAAAAAAAA4QCAFvUIBhkKAgICAgICAcFQbIQUgACIDIAFBkB9saiIJQRBqIQEgCi0ALCEMIAooAgQhAAJAAkAgAkEARyICIAktABAiCUcNACABKAIIIAhHDQAgASsDECAEYg0AIAErAxggB2INACABKwMgIAZiDQAgASsDKCAFYg0AIAEoAjAgC0cNACABLQA0IAxGDQELIANBAToA6e4FIANBAToA2e4FCwJAIAINACAJRQ0AIAFCADcDkBIgAUIANwOIEiABQgA3A4ASIAFCADcD+BEgAUIANwPwESABQgA3A6ASIAFCADcDqBIgAUKAgICAgIDQx0A3A7ASIAFCADcDmBILIAEgDDoANCABIAs2AjAgASAFOQMoIAEgBjkDICABIAc5AxggASAEOQMQIAEgADYCDCABIAg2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zgIgACACOgCE7QIgAEIANwOI7QIgAEIANwOQ7QIgAEIANwOYjAMgACACOgCUjAMgAEIANwOgjAMgAEIANwOoqwMgACACOgCkqwMgAEIANwOwqwMgAEIANwO4ygMgACACOgC0ygMgAEIANwPAygMgAEIANwPI6QMgACACOgDE6QMgAEIANwPQ6QMgAEIANwPYiAQgACACOgDUiAQgAEIANwPgiAQgACACOgDkpwQgAEIANwPopwQgAEIANwPwpwQgACACOgD0xgQgAEIANwOAxwQgAEIANwP4xgQgACACOgCE5gQgAEIANwOQ5gQgAEIANwOI5gQgACACOgCUhQUgAEIANwOghQUgAEIANwOYhQUgACACOgCkpAUgAEIANwOwpAUgAEIANwOopAUgACACOgC0wwUgAEIANwPAwwUgAEIANwO4wwUgACACOgDE4gUgAEIANwPQ4gUgAEIANwPI4gULIANBEGokACABRQRAQei2CSEEA0ACQCAAIARqIgEoAgQgASgCACIDayICQQBMDQAgAkUNACADQQAgAvwLAAsCQCABKAIQIAEoAgwiA2siAkEATA0AIAJFDQAgA0EAIAL8CwALAkAgASgCMCABKAIsIgNrIgJBAEwNACACRQ0AIANBACAC/AsACwJAIAEoAjwgASgCOCIDayICQQBMDQAgAkUNACADQQAgAvwLAAsgAUEANgJEIAFBADYCJCAEQcgAaiIEQeC6CUcNAAsLC/4IAg5/AXwgAEIANwIEIAAgATYCACAAQgA3AgwgAEIANwIUIABCADcCHCAAQQA2AiQCQCABBEAgAUGAgICABE8NASAAIAFBAnQiAhDrASIDNgIcIAAgAiADaiIENgIkIAIEQCADQQAgAvwLAAsgACAENgIgC0EBIAFBAXYiAiACQQFNG0EDdCIFEOsBIQsgBUUiA0UEQCALQQAgBfwLAAsCQCAFQQBIDQBBACECIAUQ6wEhDCADRQRAIAxBACAF/AsACwJAIAFBAU0NACAAQQRqIQ4DQCALIAJBA3QiA2ogArhEGC1EVPshGcCiIhAgAbejENIBOQMAIAMgDGogECAAKAIAt6MQ2AE5AwAgAkEBaiICIAAoAgAiAUECbUgNAAtBBCEJIAFBBEgNAANAIAEgCW0hB0EAIQIgCUEBdSINQQBKBEACQANAAkAgCyACIAdsQQN0IgNqIQQCQCAAKAIIIgEgACgCDCIGSQRAIAEgBCsDADkDACABQQhqIQEMAQsgASAOKAIAIgVrIgFBA3UiD0EBaiIIQYCAgIACTw0HQf////8BIAYgBWsiCkECdSIGIAggBiAISxsgCkH4////B08bIgZBgICAgAJPDQEgBkEDdCIIEOsBIgogAWoiBiAEKwMAOQMAIAYgD0EDdGshBCABBEAgBCAFIAH8CgAACyAAIAggCmo2AgwgACAGQQhqIgE2AgggACAENgIEIAVFDQAgBRDsAQsgACABNgIIIAMgDGohAwJAIAAoAhQiASAAKAIYIgRJBEAgASADKwMAOQMAIAFBCGohAQwBCyABIAAoAhAiBmsiAUEDdSIKQQFqIgVBgICAgAJPDQdB/////wEgBCAGayIIQQJ1IgQgBSAEIAVLGyAIQfj///8HTxsiBEGAgICAAk8NASAEQQN0IgUQ6wEiDyABaiIEIAMrAwA5AwAgBCAKQQN0ayEDIAEEQCADIAYgAfwKAAALIAAgBSAPajYCGCAAIARBCGoiATYCFCAAIAM2AhAgBkUNACAGEOwBCyAAIAE2AhQgDSACQQFqIgJHDQEMAgsLEH0ACyAAKAIAIQELIAlBAXQiCSABTA0ACwtBACECA0AgAiIDQQFqIQJBASADdCABSA0ACyABQQBKBEAgA0H8////B3EhDiADQQNxIQkgACgCHCEIQQAhBCADQQRJIQoDQEEAIQcCQCADRQ0AQQAhDUEAIQFBACEFQQAhAkEAIQYgCkUEQANAIAQgAnZBAXEgAyACQX9zanQgB3IgBCACQQFydkEBcSADIAJBfnNqdHIgBCACQQJydkEBcSADIAJBfXNqdHIgBCACQQNydkEBcSADIAJBfHNqdHIhByACQQRqIQIgBkEEaiIGIA5HDQALIAIhASAHIQUgCUUNAQsgBSEHA0AgBCABdkEBcSADIAFBf3NqdCAHciEHIAFBAWohASANQQFqIg0gCUcNAAsLIAggBEECdGogBzYCACAEQQFqIgQgACgCAEgNAAsLIAwQ7AEgCxDsASAADwsQCwALEAsAC3ABAX8gACgCACECIAAgATYCACACBEAgAigCHCIABEAgAiAANgIgIAIoAiQaIAAQ7AELIAIoAhAiAARAIAIgADYCFCACKAIYGiAAEOwBCyACKAIEIgAEQCACIAA2AgggAigCDBogABDsAQsgAhDsAQsLrwQCCH8BfCAAKAIIIgMgACgCACIFa0EDdSABTwRAAkAgACgCBCIEIAVrQQN1IgggASABIAhLGyIKRQ0AIAIrAwAhCyAFIQMgCiIGQQdxIgkEQANAIAMgCzkDACAGQQFrIQYgA0EIaiEDIAdBAWoiByAJRw0ACwsgCkEISQ0AA0AgAyALOQM4IAMgCzkDMCADIAs5AyggAyALOQMgIAMgCzkDGCADIAs5AxAgAyALOQMIIAMgCzkDACADQUBrIQMgBkEIayIGDQALCyABIAhLBEAgBCABIAhrQQN0aiEDIAIrAwAhCwNAIAQgCzkDACAEQQhqIgQgA0cNAAsgACADNgIEDwsgACAFIAFBA3RqNgIEDwsgBQRAIAAgBTYCBCAFEOwBIABBADYCCCAAQgA3AgBBACEDCwJAIAFBgICAgAJPDQBB/////wEgA0ECdSIEIAEgASAESRsgA0H4////B08bIgNBgICAgAJPDQAgACADQQN0IgMQ6wEiBzYCACAAIAMgB2o2AgggAisDACELIAchAyABQQN0IglBCGsiAUEDdkEBakEHcSIGBEBBACEEA0AgAyALOQMAIANBCGohAyAEQQFqIgQgBkcNAAsLIAcgCWohBCABQThPBEADQCADIAs5AzggAyALOQMwIAMgCzkDKCADIAs5AyAgAyALOQMYIAMgCzkDECADIAs5AwggAyALOQMAIANBQGsiAyAERw0ACwsgACAENgIEDwsQCwALiiACGH8CfCMAQSBrIgskAEEQIQQgACIDQRBqIQEDQCABKALYEEEASgRAIAFBOGogAUHICGpBiQj8CgAAIAFBADYC2BALIAFCADcDkBIgAUIANwOIEiABQgA3A4ASIAFCADcD+BEgAUIANwPwESABQgA3A6ASIAFCADcDqBIgAUHQBWpBAEGBAvwLACABQeANakEAQYEC/AsAIAFCgICAgICA0MdANwOwEiABQaAVakEAQYAB/AsAIAFBuBdqQQBByAD8CwACQCABKAKkFiABKAKgFiIFayICQQBMDQAgAkUNACAFQQAgAvwLAAsCQCABKAKwFiABKAKsFiIFayICQQBMDQAgAkUNACAFQQAgAvwLAAsgAUIANwPIFiABQQA6ALwWIAFBADYCuBYgAUIANwPQFiABQgA3A4AfIAFBADoA+B4gAUF/NgKQHSABQQA6ANgaIAFBfjYCsBogAyAEQZAfaiIEaiEBIARBkOsFRw0ACyADQQA6ANXoCSADQQA6AJjoCSADQQA6AKjFCSADQQA6ALjECSADQQA6AMjDCSADQQA6ANjCCSADQQA6AOjBCSADQQA6APjACSADQQA6AIjACSADQQA6AJi/CSADQX82AvSzCSADQQA6ALHFCQJAIAMoAsi7CSADKALEuwkiBGsiAUEATA0AIAFFDQAgBEEAIAH8CwALAkAgAygC1LsJIAMoAtC7CSIEayIBQQBMDQAgAUUNACAEQQAgAfwLAAsgA0EANgLcuwkgAygC/OoJIgEEQAJAIAEoAkAgASgCPCICayIEQQBMDQAgBEUNACACQQAgBPwLAAsCQCABKAJMIAEoAkgiAmsiBEEATA0AIARFDQAgAkEAIAT8CwALAkAgASgCWCABKAJUIgJrIgRBAEwNACAERQ0AIAJBACAE/AsACwJAIAEoAmQgASgCYCICayIEQQBMDQAgBEUNACACQQAgBPwLAAsCQCABKAKoASABKAKkASICayIEQQBMDQAgBEUNACACQQAgBPwLAAsgAUIANwOwASABQQA2AqABCyADECAgA0G4/AVqQQBBgAL8CwAgA0IANwOA6AkgA0KAgICAcDcC9OcJIANBADYC/OcJAkAgAygCjOgJIAMoAojoCSIEayIBQQBMDQAgAUUNACAEQQAgAfwLAAsgAygC4MkHIQEjAEGAPGsiACQAIAEoAsDwEUEASgRAIAFBwNgHaiESIABBCGohEyAAQdglaiEUIABBmCNqIRUgAEGAGGohFiAAQaATaiEXIABB+CdqIQYgAEGwJ2ohByAAQfgmaiEIIABB6CZqIQIgAEHAJWohDyAAQaglaiEQIABB+CRqIQkgAEHgJGohDSAAQcsiaiEYIABBmCJqIQUgAEHYF2ohCgNAIABB4ChqIBIgDEHgKGxqIhFBoBP8CgAAIBNBAEH4EvwLACAAQoCAgICAgID4PzcD+AIgAEEANgLwAiAAQQE6AAggAEL/////DzcDAEGAAyEOA0AgACAOaiIEQQA2AhggBEIANwMQIARCADcDCCAEQgA3AwAgBEIANwMgIARCADcDKCAEQgA3AzAgBEEANgI4IARCADcDQCAEQgA3A0ggBEIANwNQIARBADYCWCAEQgA3A2AgBEIANwNoIARCADcDcCAEQQA2AnggBEEANgKYASAEQgA3A5ABIARCADcDiAEgBEIANwOAASAEQQA2ArgBIARCADcDsAEgBEIANwOoASAEQgA3A6ABIARCADcDwAEgBEIANwPIASAEQgA3A9ABIARBADYC2AEgBEIANwPgASAEQgA3A+gBIARCADcD8AEgBEEANgL4ASAOQYACaiIOQYATRw0ACyAAQQA2ApgTIABCgICAgHA3A5ATIABCgICAgHA3A4gTIABCgICAgHA3A4ATIBdBAEGQBPwLACAAQQA2AtAXIABCgICAgICAgPz/ADcDyBcgAEKAgICAgICA/P8ANwPAFyAAQgA3A7gXIABCgICAgICAgPz/ADcDsBcgCkIANwMYIApCADcDECAKQgA3AwggCkIANwMAIABCgICAgICAgKfAADcD+BcgFkEAQZQK/AsAIAVBADsBMCAFQgA3AyggBUIANwMgIAVCADcDGCAFQgA3AxAgBUIANwMIIAVCADcDACAAQQE6AMoiIBhBAEHJAPwLACAVQQBBwgH8CwAgDUIANwMQIA1CADcDCCANQgA3AwAgCUF/NgIYIAlCfzcDECAJQn83AwggCUJ/NwMAIABBADYCoCUgAEKAgICAgICA+D83A5glIABBATYClCUgEEIANwMIIBBCADcDACAAQoCAgICAgID4/wA3A7glIA9CADcDCCAPQgA3AwAgAEKAgICAgICA/P8ANwPQJSAUQQBBgAH8CwAgAEEBOgDgJiAAQoCAgICAgID8/wA3A9gmIAJCADcDMCACQgA3AyggAkIANwMgIAJCADcDGCACQgA3AxAgAkIANwMIIAJCADcDACAAQoCAgICAgID4PzcD8CYgCEIANwMYIAhCADcDECAIQgA3AwggCEIANwMAIABCgICAgICAgPi/fzcDqCcgAEKAgICAgICA+L9/NwOgJyAAQQc2ApwnIABBAToAmCcgB0IANwMoIAdCADcDICAHQgA3AxggB0IANwMQIAdCADcDCCAHQgA3AwAgAEKAgICAgICA+D83A/AnIABCADcD6CcgAEKAgICAgICA+L9/NwPgJyAGQgA3AyggBkIANwMgIAZCADcDGCAGQgA3AxAgBkIANwMIIAZCADcDACAAQQA2AtgoIABCADcD0CggAEKAgICAgICA+D83A8goIABCgICAgICAgPg/NwPAKCAAQgA3A7goIABCgICAgICAgPi/fzcDsCggAEKAgICAgICAhMAANwOoKCAAQQA2AqQoIABCgICAgICA0MdANwOYKCARIABB3Cj8CgAAIBEgAEHgKGpBnBP8CgAAIAxBAWoiDCABKALA8BFIDQALCyABQn83A7jjGCABQgA3A6DVGCABQQA6AJj8GSABQQA2AsDjGCABQQA2ArTjGCABQQA2AvD5GSABQQA6AID6GSABQgA3A/j5GSABQgA3A+j5GSABQbjkGGpBAEHQPPwLACAAQYA8aiQAIANCADcDqPsHRAAAAAAAAPA/IRkgAysDwOsFIAMrA9DrBUQAAAAAAAAAACADLQDo7gUboCIaRAAAAAAAAAAAYgRARAAAAAAAACRAIBpEAAAAAAAANECjENwBIRkLIAMgGTkD4OsFIAMgGTkD2OsFIAMgAygCsOwFIAMoAqzsBSIBa0EDdSIAQQBKBHwCQCAAQQdxIgVFBEAgACEEDAELQQAhAiAAIQQDQCABIBk5AwAgBEEBayEEIAFBCGohASACQQFqIgIgBUcNAAsLIABBCE8EQANAIAEgGTkDOCABIBk5AzAgASAZOQMoIAEgGTkDICABIBk5AxggASAZOQMQIAEgGTkDCCABIBk5AwAgAUFAayEBIARBCEohAiAEQQhrIQQgAg0ACwsgAysD2OsFBSAZCzkDwOwFIANCgICAgICAgIBANwO47AUgAyAArTcDyOwFQQAhBSADKALQ9ggiASADQaD9B2ogARsiAkGwFWpBAEGA4AD8CwACQCACKAK4dSACKAK0dSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALEdSACKALAdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALQdSACKALMdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALcdSACKALYdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALodSACKALkdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAL0dSACKALwdSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKAdiACKAL8dSIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKMdiACKAKIdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKYdiACKAKUdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKkdiACKAKgdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAKwdiACKAKsdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAK8diACKAK4diIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALIdiACKALEdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALUdiACKALQdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALgdiACKALcdiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKALsdiACKALodiIAayIBQQBMDQAgAUUNACAAQQAgAfwLAAsCQCACKAL8diACKAL4diIBa0EDdSIEQQBMDQACQCAEQQdxIgZFBEAgBCEADAELIAQhAANAIAFCgICAgICAgPg/NwMAIABBAWshACABQQhqIQEgBUEBaiIFIAZHDQALCyAEQQdNDQADQCABQoCAgICAgID4PzcDOCABQoCAgICAgID4PzcDMCABQoCAgICAgID4PzcDKCABQoCAgICAgID4PzcDICABQoCAgICAgID4PzcDGCABQoCAgICAgID4PzcDECABQoCAgICAgID4PzcDCCABQoCAgICAgID4PzcDACABQUBrIQEgAEEISiEFIABBCGshACAFDQALC0EAIQEgAkEANgKQdyACQQA2AvR2IAJBADYCsHUgAkKAgICAgICA+D83A9B3IAJCADcDyHcgAkKAgICAgICA+D83A8B3IAJCADcDuHcgAkIANwKsdyACIAIoAgC3OQOIdwJAAkACQCACKALgd0EBaw4DAAIBAgtBAiEBCyACIAE2AuB3C0EAIQEgA0H4iAlqQQBB7BT8CwAgA0IANwPwnQkgA0IANwPonQkgA0KAgICAgICA+D83A/idCSADQYCeCWpBAEHsFPwLACADQgA3A/iyCSADQgA3A/CyCSADQoCAgICAgID4PzcDgLMJIAMoApCzCUEASgRAIANBADYCkLMJIAMgAygCjLMJNgKIswkLAkACQAJAIAMoApy2CUEBaw4DAAIBAgtBAiEBCyADIAE2Apy2CQsgAygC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AUIANwOACSABQgA3A5AJIAFCgICAgICAgPg/NwOICSABQgA3A5gJIAFCADcDoAkgAUIANwOoCSABQgA3A7gJIAFCgICAgICAgPg/NwOwCSABQgA3A8AJIAFCADcDyAkgAUIANwPQCSABQgA3A+AJIAFCgICAgICAgPg/NwPYCSABQgA3A+gJIAFCADcD8AkgAUIANwP4CSABQoCAgICAgID4PzcDgAogAUIANwOICiABQgA3A5AKIAFCADcDmAogAUIANwOgCiABQoCAgICAgID4PzcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDwAogAUIANwPICiABQoCAgICAgID4PzcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD6AogAUIANwPwCiABQgA3A4ALIAFCgICAgICAgPg/NwP4CiABQgA3A4gLIAFCADcDkAsgAUIANwOYCyABQgA3A6gLIAFCgICAgICAgPg/NwOgCyABQgA3A7ALIAFCADcDuAsgAUIANwPACyABQgA3A9ALIAFCgICAgICAgPg/NwPICyABQgA3A9gLIAFCADcD4AsgAUIANwPoCyABQgA3A/gLIAFCgICAgICAgPg/NwPwCyABQgA3A4AMIAFCADcDiAwgAUIANwOQDCABQoCAgICAgID4PzcDmAwgAUIANwO4DCABQgA3A7AMIAFCADcDqAwgAUIANwOgDCABQoCAgICAgID4PzcDwAwgAUIANwPgDCABQgA3A9gMIAFCADcD0AwgAUIANwPIDCABQoCAgICAgID4PzcD6AwgAUIANwOIDSABQgA3A4ANIAFCADcD+AwgAUIANwPwDCABQoCAgICAgID4PzcDkA0gAUIANwOwDSABQgA3A6gNIAFCADcDoA0gAUIANwOYDSABQoCAgICAgID4PzcDuA0gAUHADWpBAEGiAvwLACABQQA2AtgQIAFBADoA0BAgAUEBOgDMECABQQA2AsgQIAFCgICAgICAgJzAADcDwBAgAUKAgICAgICA+D83A7gQIAFCADcDsBAgAUKAgICAgIDQx8AANwOoECABQQI2AqAQIAFBAjYCmBAgAUEBOgCUECABQQA2ApAQIAFCgICAgICAgJzAADcDiBAgAUKAgICAgICA+D83A4AQIAFCADcD+A8gAUKAgICAgIDQx8AANwPwDyABQQI2AugPCyAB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ADcDWCACQgA3A2AgAkIANwNwIAJCgICAgICAgPg/NwNoIAJCADcDeCACQgA3A4ABIAJCADcDiAEgAkKAgICAgICA+D83A5ABIAJCADcDmAEgAkIANwOgASACQgA3A6gBIAJCADcDsAEgAkIANwPAASACQoCAgICAgID4PzcDuAEgAkIANwPIASACQgA3A9ABIAJCADcD2AEgAkKAgICAgICA+D83A+ABIAJCADcD6AEgAkIANwPwASACQgA3A/gBIAJCADcDgAIgAkKAgICAgICA+D83A4gCIAJCADcDkAIgAkIANwOYAiACQgA3A6ACIAJCADcDqAIgAkKAgICAgICA+D83A7ACIAJCADcDuAIgAkIANwPAAiACQgA3A8gCIAJCADcD0AIgAkIANwPgAiACQoCAgICAgID4PzcD2AIgAkIANwPoAiACQgA3A/ACIAJCADcD+AIgAkIANwOIAyACQoCAgICAgID4PzcDgAMgAkIANwOQAyACQgA3A5gDIAJCADcDoAMgAkIANwOwAyACQoCAgICAgID4PzcDqAMgAkIANwO4AyACQgA3A8ADIAJCADcDyAMgAkIANwPYAyACQoCAgICAgID4PzcD0AMgAkIANwPgAyACQgA3A+gDIAJCADcD8AMgAkKAgICAgICA+D83A/gDIAJCADcDmAQgAkIANwOQBCACQgA3A4gEIAJCADcDgAQgAkKAgICAgICA+D83A6AEIAJCADcDwAQgAkIANwO4BCACQgA3A7AEIAJCADcDqAQgAkKAgICAgICA+D83A8gEIAJCADcD6AQgAkIANwPgBCACQgA3A9gEIAJCADcD0AQgAkKAgICAgICA+D83A/AEIAJB+ARqQQBBogL8CwAgAkEAOgCICCACQQE6AIQIIAJBADYCgAggAkKAgICAgICAnMAANwP4ByACQoCAgICAgID4PzcD8AcgAkIANwPoByACQoCAgICAgNDHwAA3A+AHIAJBAjYC2AcgAkECNgLQByACQQE6AMwHIAJBADYCyAcgAkKAgICAgICAnMAANwPAByACQoCAgICAgID4PzcDuAcgAkIANwOwByACQoCAgICAgNDHwAA3A6gHIAJBAjYCoAcgAkEANgIQIAIgBjYCDCACIAM2AgggAiAiNgIEIAJBAToAACAHQQE6AAALIBMgC0GQCGxqIgMgBCAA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ImhCAFcNACACKwOw7gUiR0QAAAAAAAAAAGRFDQAgAisDuO4FIkpEAAAAAAAAAABkRQ0AIEIgSiBHo58gQqMgaLogAisDAESamZmZmZnJP6KjIkdEAAAAAAAA8D8gR0QAAAAAAADwP2MbENwBoiFCCyBCIUMgAigC1OwFQQBKBEAgAisDwO4FIUMLIAIgQjkDwO4FQQAhASACLQDQ7AVBAUYEQCACKALY7AUhAQsgAisDwLYJIUogAisDuLYJIUcgDUEATA0AIGUgAK19IWcgQiBDoSFMIA2tIWkgDbghTUIAIWgDQCACKALU7AUiGSABIgBHBEAgAkEBQX8gACAZShsgGWoiADYC1OwFC0QAAAAAAADgPyAAt0QYLURU+yEJQKIgAigC2OwFt6MQ0gFEAAAAAAAA4D+ioSFIIEMgQiJEYgRAIEMgTCBop0EBarggTaOioCFECyAGIGinQQJ0IhlqIgAgSCBEIAIpA4DsBSBnIGh8g6dBAnQiGCACKALo6wVqKgIAu6IgACoCALsiRqGiIEagIka2InBDAAAAACBwQwAAAABcG0MAAAAAIEYgRmEbInA4AgAgRyBwi7siRmMhACATBEAgEyAZaiIZIEggRCACKAL06wUgGGoqAgC7oiAZKgIAuyJEoaIgRKAiRLYicEMAAAAAIHBDAAAAAFwbQwAAAAAgRCBEYRsicDgCACBwi7siRCBKIEQgSmQbIUoLIEYgRyAAGyFHIGhCAXwiaCBpUg0ACwsgAiBHOQO4tgkgAiBPOQPY6wUgAiBKIEcgExs5A8C2CSACKAKg6wUiGQRAIAJBEGohBANAQQAhAQNAIAEiAEEBaiEBIBkgAHZBAXFFDQALAkAgBCAAQZAfbGoiGCgCTCIHQQBMDQAgGEHQBWohD0EAIQADQAJAIA8gAEEFdGoiASkDAEIBhkL/////////b1YNACABKQMIQgGGQv////////9vVg0AIAEpAxBCAYZC/////////29WDQAgASkDGEIBhkL/////////b1YNACAAQQFqIgAgB0cNAQwCCwsgD0EAQYAC/AsACwJAIBgtAIAYQQFHDQACQCAYKQOgFUIBhkL/////////b1YNACAYKQOoFUIBhkL/////////b1YNACAYKQOwFUIBhkL/////////b1YNACAYKQO4FUIBhkL/////////b1YNACAYKQPAFUIBhkL/////////b1YNACAYKQPIFUIBhkL/////////b1YNACAYKQPQFUIBhkL/////////b1YNACAYKQPYFUIBhkL/////////b1YNACAYKQPgFUIBhkL/////////b1YNACAYKQPoFUIBhkL/////////b1YNACAYKQPwFUIBhkL/////////b1YNACAYKQP4FUIBhkKAgICAgICAcFQNAQsgGEGgFWpBAEGAAfwLACAYQbgXakEAQcgA/AsAAkAgGCgCpBYgGCgCoBYiAGsiAUEATA0AIAFFDQAgAEEAIAH8CwALAkAgGCgCsBYgGCgCrBYiAGsiAUEATA0AIAFFDQAgAEEAIAH8CwALIBhCADcDyBYgGEEAOgC8FiAYQQA2ArgWIBhCADcD0BYLAkAgGCgC3AgiD0EATA0AIBhB4A1qIRhBACEAA0ACQCAYIABBBXRqIgEpAwBCAYZC/////////29WDQAgASkDCEIBhkL/////////b1YNACABKQMQQgGGQv////////9vVg0AIAEpAxhCAYZC/////////29WDQAgAEEBaiIAIA9HDQEMAgsLIBhBAEGAAvwLAAsgGUEBayAZcSIZDQALCwJAIAIoArT3BSIYQQBMDQAgAkG4/AVqIRlBACEAA0ACQCAZIABBBXRqIgEpAwBCAYZC/////////29WDQAgASkDCEIBhkL/////////b1YNACABKQMQQgGGQv////////9vVg0AIAEpAxhCAYZC/////////29WDQAgAEEBaiIAIBhHDQEMAgsLIBlBAEGAAvwLAAsCQCACLQDItglBAUcNACACQei2CWogAi0AkLcJEKMBAkAgAi0AkLcJRQRAIA1BAEwNASACKAKMtwkhASACKALotgkhGEEAIQADQCADIABBAnQiGWoqAgC7IUcgGCABQQN0aiAFBHwgRyAFIBlqKgIAu6BEAAAAAAAA4D+iBSBHCzkDACABQQFqQYAQbyEBIABBAWoiACANRw0ACyACIAE2Aoy3CQwBCyANQQBMDQAgAigCrLcJIQEgAigClLcJIRhBACEAA0AgAyAAQQJ0IhlqKgIAuyFHIBggAUEDdGogBQR8IEcgBSAZaioCALugRAAAAAAAAOA/ogUgRws5AwAgAUEBakGAwABvIQEgAEEBaiIAIA1HDQALIAIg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KgIAIhJDAAB6xF5FDQAaIBEQ1gFEAAAAAAAAJECiIBK7oLYLIRIgBygC0OsJIgAgCUECdGogEjgCACAJQQFqIglBgAhHDQALCyAMQRBqJAAgAAtPAQF/IwBBEGsiAiQAIAAoAojDCiABSARAIAAgATYCiMMKIAJBADYCDCAAQezrCWogAUEBdCACQQxqEAcLIAAoAuzrCSEAIAJBEGokACAAC5EGAQd/IAAoAojDCiIGIAJOBEAgACIFKALs6wkiACEEIwBB8AJrIgMkACADIAAgBkECdGoiCDYC6AIgAyAENgLsAiADIAI2AuQCAkAgAkEATA0AIAJBB3EhBkEAIQQgAkEITwRAIAJB+P///wdxIQADQCAIIARBAnRqIgJCgICA/IOAgMA/NwIYIAJCgICA/IOAgMA/NwIQIAJCgICA/IOAgMA/NwIIIAJCgICA/IOAgMA/NwIAIARBCGohBCAJQQhqIgkgAEcNAAsgBkUNAQsDQCAIIARBAnRqQYCAgPwDNgIAIARBAWohBCAHQQFqIgcgBkcNAAsLIANCADcDKCADQoCAgICAgID4PzcDICADQgA3AzAgA0IANwM4IANCADcDQCADQgA3A1AgA0KAgICAgICA+D83A0ggA0IANwNYIANCADcDYCADQgA3A2ggA0IANwN4IANCgICAgICAgPg/NwNwIANCADcDgAEgA0IANwOIASADQgA3A5ABIANCADcDoAEgA0KAgICAgICA+D83A5gBIANCADcDqAEgA0IANwOwASADQgA3A7gBIANCADcDyAEgA0KAgICAgICA+D83A8ABIANCADcD0AEgA0IANwPYASADQgA3A+ABIANCgICAgICAgPg/NwPoASADQgA3A/ABIANCADcD+AEgA0IANwOAAiADQgA3A4gCIANCgICAgICAgPg/NwOQAiADQgA3A5gCIANCADcDoAIgA0IANwOoAiADQgA3A7ACIANCgICAgICAgPg/NwO4AiADQgA3A8ACIANCADcDyAIgA0IANwPQAiADQgA3A9gCIAMgBTYCDCADIANB7AJqNgIcIAMgA0HoAmo2AhggAyADQeQCajYCFCADIANBIGo2AhACQCABQRhJBEAgA0EMaiAFIAFBkB9sakEQahBVDAELIAUoApDrBSIEIAUoApTrBSIHRg0AIAVBEGohCANAIAggBCgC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gICAgICA+D83A8ACIAFCADcDyAIgAUIANwPQAiABQgA3A9gCIAFCADcD4AIgAUKAgICAgICA+D83A+gCIAFCADcD8AIgAUIANwP4AiABQgA3A4ADIAFCADcDiAMgAUIANwOYAyABQoCAgICAgID4PzcDkAMgAUIANwOgAyABQgA3A6gDIAFCADcDsAMgAUIANwPAAyABQoCAgICAgID4PzcDuAMgAUIANwPIAyABQgA3A9ADIAFCADcD2AMgAUIANwPoAyABQoCAgICAgID4PzcD4AMgAUIANwPwAyABQgA3A/gDIAFCADcDgAQgAUIANwOQBCABQoCAgICAgID4PzcDiAQgAUIANwOYBCABQgA3A6AEIAFCADcDqAQgAUKAgICAgICA+D83A7AEIAFCADcD0AQgAUIANwPIBCABQgA3A8AEIAFCADcDuAQgAUKAgICAgICA+D83A9gEIAFCADcD+AQgAUIANwPwBCABQgA3A+gEIAFCADcD4AQgAUKAgICAgICA+D83A4AFIAFCADcDoAUgAUIANwOYBSABQgA3A5AFIAFCADcDiAUgAUKAgICAgICA+D83A6gFIAFBsAVqQQBBogL8CwAgAUEAOgDACCABQQE6ALwIIAFBADYCuAggAUKAgICAgICAnMAANwOwCCABQoCAgICAgID4PzcDqAggAUIANwOgCCABQoCAgICAgNDHwAA3A5gIIAFBAjYCkAggAUECNgKICCABQQE6AIQIIAFBADYCgAggAUKAgICAgICAnMAANwP4ByABQoCAgICAgID4PzcD8AcgAUIANwPoByABQoCAgICAgNDHwAA3A+AHIAFBAjYC2AcgASARNgJIIAEgCDYCRCABIAU2AkAgASAGNgI8IAEgAzoAOEEADAELIAFCADcD6AggAUKAgICAgICA+D83A+AIIAFCADcD2AggAUIANwPwCCABQgA3A/gIIAFCADcDgAkgAUIANwOQCSABQoCAgICAgID4PzcDiAkgAUIANwOYCSABQgA3A6AJIAFCADcDqAkgAUIANwO4CSABQoCAgICAgID4PzcDsAkgAUIANwPACSABQgA3A8gJIAFCADcD0AkgAUKAgICAgICA+D83A9gJIAFCADcD4AkgAUIANwPoCSABQgA3A/AJIAFCADcD+AkgAUIANwOICiABQoCAgICAgID4PzcDgAogAUIANwOQCiABQgA3A5gKIAFCADcDoAogAUKAgICAgICA+D83A6gKIAFCADcDsAogAUIANwO4CiABQgA3A8AKIAFCADcDyAogAUKAgICAgICA+D83A9AKIAFCADcD2AogAUIANwPgCiABQgA3A+gKIAFCADcD8AogAUKAgICAgICA+D83A/gKIAFCADcDgAsgAUIANwOICyABQgA3A5ALIAFCADcDmAsgAUIANwOoCyABQoCAgICAgID4PzcDoAsgAUIANwOwCyABQgA3A7gLIAFCADcDwAsgAUIANwPQCyABQoCAgICAgID4PzcDyAsgAUIANwPYCyABQgA3A+ALIAFCADcD6AsgAUIANwP4CyABQoCAgICAgID4PzcD8AsgAUIANwOADCABQgA3A4gMIAFCADcDkAwgAUIANwOgDCABQoCAgICAgID4PzcDmAwgAUIANwOoDCABQgA3A7AMIAFCADcDuAwgAUKAgICAgICA+D83A8AMIAFCADcD4AwgAUIANwPYDCABQgA3A9AMIAFCADcDyAwgAUKAgICAgICA+D83A+gMIAFCADcDiA0gAUIANwOADSABQgA3A/gMIAFCADcD8AwgAUKAgICAgICA+D83A5ANIAFCADcDsA0gAUIANwOoDSABQgA3A6ANIAFCADcDmA0gAUKAgICAgICA+D83A7gNIAFBwA1qQQBBogL8CwAgAUEAOgDQECABQQE6AMwQIAFBADYCyBAgAUKAgICAgICAnMAANwPAECABQoCAgICAgID4PzcDuBAgAUIANwOwECABQoCAgICAgNDHwAA3A6gQIAFBAjYCoBAgAUECNgKYECABQQE6AJQQIAFBADYCkBAgAUKAgICAgICAnMAANwOIECABQoCAgICAgID4PzcDgBAgAUIANwP4DyABQoCAgICAgNDHwAA3A/APIAFBAjYC6A8gASARNgLYCCABIAg2AtQIIAEgBTYC0AggASAGNgLMCCABIAM6AMgIIAAoAggLNgLYEAsgAUEgaiEDIAFBDGohBiABKwMYIRYgASgCCCEFAkAgACsDyOsFIhdEAAAAAAAA8D9hDQAgBUEJSw0AQQEgBXRBpgZxRQ0AIBYgF6IhFgsgBCAFNgJgIBMgBigCCDYCCCATIAYpAgA3AgAgBCAWOQNwIA8gAykDEDcDECAPIAMpAwg3AwggDyADKQMANwMAAkACQCAAKALsuglBAkcNACABLQCJHw0AIAQgBCkDiAE3AyggBCAEKQOAATcDICAEIAQpA3g3AxggBCAEKQNoNwMIIAQgBCkDYDcDACAEQgA3AxACQCAAIAEgAhCnAUUNACABLQDQBw0AIAIgBCAAKwMAIAAoAqzrBRCrAQsgASgC2BBBAEwNASAAIAEgCRCnAUUNASABLQDgDw0BIAkgBCAAKwMAIAAoAqzrBRCrAQwBC0EAIQMCQCAMQQFxRQ0AIAAoAqzrBUEDa0EBSw0AIAAtAPC6CSEDCwJAIAAgASACEKcBBEAgAS0A0AcNAQsgAiAEQeAAaiAAKwMAIAAoAqzrBSADQQFxEKwBCyABKALYEEEATA0AIAAgASAJEKcBBEAgAS0A4A8NAQsgCSAEQeAAaiAAKwMAIAAoAqzrBSADQQFxEKwBCyACLQAAQQFGBEAgASgCSEEARyAHciEHCwJAIAEoAtgQQQBMDQAgCS0AAEEBRw0AIAEoAtgIQQBHIAdyIQcLAkACQAJAAkACQAJAIAEtAABBAUcNACABLQA0QQFHDQACQCABKwP4EkQAAAAAAAAAAGQNACABKwOIE0QAAAAAAAAAAGINACABKwOgE0QAAAAAAAAAAGINACABKwOoE0QAAAAAAABZQGINACASIBRBD2xqIgItAAgNACACLQAJDQAgAi0ACg0AIAItAAsNACACLQAMQQFHDQILQQEhAiABQQE6AIEYDAMLIAFBADoAgRgMAQsgASABKALgGkEARyABKwPoGkQAAAAAAAAAAGJxIgM6AIEYQQEhAiADDQELIAEtAIAYQQFHDQJBACECIAErA9gWRAAAAAAAAPA/Yg0AIAErA+AWRAAAAAAAAAAAYg0AIAErA+gWRAAAAAAAAAAAYg0AIAErA/AWRAAAAAAAAPA/YQ0BCyABLQCAGEUEQCABQaAVakEAQYAB/AsAIAFBuBdqQQBByAD8CwACQCABKAKkFiABKAKgFiIFayIDQQBMDQAgA0UNACAFQQAgA/wLAAsCQCABKAKwFiABKAKsFiIFayIDQQBMDQAgA0UNACAFQQAgA/wLAAsgAUIANwPIFiABQQA6ALwWIAFBADYCuBYgAUIANwPQFgsgAUEBOgCAGCABQdgTaiEDIAJFBEAgBEKAgICAgIDArMAANwNAIARCADcDOCAEQoCAgICAgMCswAA3AzAgBEIANwMoIARCgICAgICAgPg/NwMgIARBAToAGCAEQgA3AxAgBEEANgIIIARCADcDACAOQgA3AxAgDkIANwMIIA5CADcDACADIBAgBCAAKwMAEK0BDAILIAQgAUH4EmpB4AD8CgAAIAMgECAEIAArAwAQrQECQCABKwOgE0QAAAAAAAAAAGINACABKwOoE0QAAAAAAABZQGINACASIBRBD2xqIgEtAAoNACABLQALQQFHDQILQQEhBwwBCyABQaAVakEAQYAB/AsAIAFBuBdqQQBByQD8CwACQCABKAKkFiABKAKgFiIDayICQQBMDQAgAkUNACADQQAgAvwLAAsCQCABKAKwFiABKAKsFiIDayICQQBMDQAgAkUNACADQQAgAvwLAAsgAUIANwPIFiABQQA6ALwWIAFBADYCuBYgAUIANwPQFgsgC0EEaiILIA1HDQALIAAoApzrBSEBIAAoAqDrBSECCyACIAFBf3NxIgMEQCAAQRBqIQUDQEEAIQEDQCABIgJBAWohASADIAJ2QQFxRQ0ACwJAIAUgAkGQH2xqIgEtADhFBEAgASgC2BBBAEwNAQsgAUIANwNAIAFBAjYCPCABQQA6ADggAUIANwNIIAFCADcDWCABQoCAgICAgID4PzcDUCABQgA3A2AgAUIANwNoIAFCADcDcCABQgA3A4ABIAFCgICAgICAgPg/NwN4IAFCADcDiAEgAUIANwOQASABQgA3A5gBIAFCADcDqAEgAUKAgICAgICA+D83A6ABIAFCADcDsAEgAUIANwO4ASABQgA3A8ABIAFCADcD0AEgAUKAgICAgICA+D83A8gBIAFCADcD2AEgAUIANwPgASABQgA3A+gBIAFCgICAgICAgPg/NwPwASABQgA3A/gBIAFCADcDgAIgAUIANwOIAiABQgA3A5ACIAFCgICAgICAgPg/NwOYAiABQgA3A6ACIAFCADcDqAIgAUIANwOwAiABQgA3A7gCIAFCgICAgICAgPg/NwPAAiABQgA3A8gCIAFCADcD0AIgAUIANwPYAiABQgA3A+ACIAFCADcD8AIgAUKAgICAgICA+D83A+gCIAFCADcD+AIgAUIANwOAAyABQgA3A4gDIAFCADcDmAMgAUKAgICAgICA+D83A5ADIAFCADcDoAMgAUIANwOoAyABQgA3A7ADIAFCADcDwAMgAUKAgICAgICA+D83A7gDIAFCADcDyAMgAUIANwPQAyABQgA3A9gDIAFCADcD6AMgAUKAgICAgICA+D83A+ADIAFCADcD8AMgAUIANwP4AyABQgA3A4AEIAFCgICAgICAgPg/NwOIBCABQgA3A6gEIAFCADcDoAQgAUIANwOYBCABQgA3A5AEIAFCgICAgICAgPg/NwOwBCABQgA3A9AEIAFCADcDyAQgAUIANwPABCABQgA3A7gEIAFCgICAgICAgPg/NwPYBCABQgA3A/gEIAFCADcD8AQgAUIANwPoBCABQgA3A+AEIAFCgICAgICAgPg/NwOABSABQgA3A6AFIAFCADcDmAUgAUIANwOQBSABQgA3A4gFIAFCgICAgICAgPg/NwOoBSABQbAFakEAQaIC/AsAIAFCADcD0AggAUECNgLMCCABQQA6AMgIIAFBADoAwAggAUEBOgC8CCABQQA2ArgIIAFCgICAgICAgJzAADcDsAggAUKAgICAgICA+D83A6gIIAFCADcDoAggAUKAgICAgIDQx8AANwOYCCABQQI2ApAIIAFBAjYCiAggAUEBOgCECCABQQA2AoAIIAFCgICAgICAgJzAADcD+AcgAUKAgICAgICA+D83A/AHIAFCADcD6AcgAUKAgICAgIDQx8AANwPgByABQQI2AtgHIAFCADcD2AggAUIANwPoCCABQoCAgICAgID4PzcD4AggAUIANwPwCCABQgA3A/gIIAFCADcDgAkgAUKAgICAgICA+D83A4gJIAFCADcDkAkgAUIANwOYCSABQgA3A6AJIAFCADcDqAkgAUKAgICAgICA+D83A7AJIAFCADcDuAkgAUIANwPACSABQgA3A8gJIAFCADcD0AkgAUKAgICAgICA+D83A9gJIAFCADcD4AkgAUIANwPoCSABQgA3A/AJIAFCADcD+AkgAUIANwOICiABQoCAgICAgID4PzcDgAogAUIANwOQCiABQgA3A5gKIAFCADcDoAogAUIANwOwCiABQoCAgICAgID4PzcDqAogAUIANwO4CiABQgA3A8AKIAFCADcDyAogAUIANwPYCiABQoCAgICAgID4PzcD0AogAUIANwPgCiABQgA3A+gKIAFCADcD8AogAUIANwOACyABQoCAgICAgID4PzcD+AogAUIANwOICyABQgA3A5ALIAFCADcDmAsgAUKAgICAgICA+D83A6ALIAFCADcDwAsgAUIANwO4CyABQgA3A7ALIAFCADcDqAsgAUKAgICAgICA+D83A8gLIAFCADcD6AsgAUIANwPgCyABQgA3A9gLIAFCADcD0AsgAUKAgICAgICA+D83A/ALIAFCADcDkAwgAUIANwOIDCABQgA3A4AMIAFCADcD+AsgAUKAgICAgICA+D83A5gMIAFCADcDuAwgAUIANwOwDCABQgA3A6gMIAFCADcDoAwgAUKAgICAgICA+D83A8AMIAFCADcD4AwgAUIANwPYDCABQgA3A9AMIAFCADcDyAwgAUKAgICAgICA+D83A+gMIAFCADcDiA0gAUIANwOADSABQgA3A/gMIAFCADcD8AwgAUKAgICAgICA+D83A5ANIAFCADcDsA0gAUIANwOoDSABQgA3A6ANIAFCADcDmA0gAUKAgICAgICA+D83A7gNIAFBwA1qQQBBogL8CwAgAUIANwPwESABQQA2AtgQIAFBADoA0BAgAUEBOgDMECABQQA2AsgQIAFCgICAgICAgJzAADcDwBAgAUKAgICAgICA+D83A7gQIAFCADcDsBAgAUKAgICAgIDQx8AANwOoECABQQI2AqAQIAFBAjYCmBAgAUEBOgCUECABQQA2ApAQIAFCgICAgICAgJzAADcDiBAgAUKAgICAgICA+D83A4AQIAFCADcD+A8gAUKAgICAgIDQx8AANwPwDyABQQI2AugPIAFCADcD+BEgAUIANwOAEiABQgA3A4gSIAFCADcDkBIgAUIANwOoEiABQgA3A6ASIAFCgICAgICA0MdANwOwEiABQgA3A5gSCyABLQCAGEEBRgRAIAFBoBVqQQBBgAH8CwAgAUG4F2pBAEHJAPwLAAJAIAEoAqQWIAEoAqAWIgZrIgJBAEwNACACRQ0AIAZBACAC/AsACwJAIAEoArAWIAEoAqwWIgZrIgJBAEwNACACRQ0AIAZBACAC/AsACyABQgA3A8gWIAFBADoAvBYgAUEANgK4FiABQgA3A9AWCyADQQFrIANxIgMNAAsLAkAgAC0A6e4FRQ0AIABBAToAgbsJIABBADoA6e4FIABBAToA0ewFIAAtAOjuBUEBRw0AIAArA/DuBSIWvUIBhkKAgICAgICAcFoEQCAAEKIBIRYLIAAgFjkD4O4FIAAgFjkD0OsFIABBADoA0ewFCyAMQQFxRQRARAAAAAAAAPA/IRYgACsDwOsFIAArA9DrBUQAAAAAAAAAACAALQDo7gUboCIXRAAAAAAAAAAAYgRARAAAAAAAACRAIBdEAAAAAAAANECjENwBIRYLIAAgFjkD4OsFIAAgFjkD2OsFCyAEQZABaiQAIAdBAXELQgEDfyAAKAKQ6wUiAiAAKAKU6wUiA0cEQANAIAAgAigCAEGQH2xqKAJcQQJ0IAFqIQEgAkEEaiICIANHDQALCyABCwkAIABB2OwJaguoAgEJfyAAKAKQ6wUiBCAAKAKU6wUiB0cEQCAAQdjsCWohAQNAAkAgACAEKAIAQZAfbGoiAygCXCICQQBMDQAgA0HgBWohBUEAIQMgAkEBRwRAIAJBAXEhCCACQf7///8HcSEJQQAhBgNAIAEgBSADQQV0aiICKwMAOQMAIAEgAisDCDkDCCABIAIrAxA5AxAgASACKwMYOQMYIAEgAisDIDkDICABIAIrAyg5AyggASACKwMwOQMwIAEgAisDODkDOCADQQJqIQMgAUFAayEBIAZBAmoiBiAJRw0ACyAIRQ0BCyABIAUgA0EFdGoiAisDADkDACABIAIrAwg5AwggASACKwMQOQMQIAEgAisDGDkDGCABQSBqIQELIARBBGoiBCAHRw0ACwsLlwoBCX8gAEHY7AlqIQEgACgCkOsFIgQgACgClOsFIgZHBEAgAEEQaiEHA0AgByAEKAIAQZAfbGoiACgC2BBBAEoEQCAAQThqIABByAhqQYkI/AoAACAAQgA3A9AIIABBAjYCzAggAEEAOgDICCAAQgA3A9gIIABCADcD6AggAEKAgICAgICA+D83A+AIIABCADcD8AggAEIANwP4CCAAQgA3A4AJIABCADcDkAkgAEKAgICAgICA+D83A4gJIABCADcDmAkgAEIANwOgCSAAQgA3A6gJIABCADcDuAkgAEKAgICAgICA+D83A7AJIABCADcDwAkgAEIANwPICSAAQgA3A9AJIABCADcD4AkgAEKAgICAgICA+D83A9gJIABCADcD6AkgAEIANwPwCSAAQgA3A/gJIABCgICAgICAgPg/NwOACiAAQgA3A4gKIABCADcDkAogAEIANwOYCiAAQgA3A6AKIABCgICAgICAgPg/NwOoCiAAQgA3A7AKIABCADcDuAogAEIANwPACiAAQgA3A8gKIABCgICAgICAgPg/NwPQCiAAQgA3A9gKIABCADcD4AogAEIANwPoCiAAQgA3A/AKIABCADcDgAsgAEKAgICAgICA+D83A/gKIABCADcDiAsgAEIANwOQCyAAQgA3A5gLIABCADcDqAsgAEKAgICAgICA+D83A6ALIABCADcDsAsgAEIANwO4CyAAQgA3A8ALIABCADcD0AsgAEKAgICAgICA+D83A8gLIABCADcD2AsgAEIANwPgCyAAQgA3A+gLIABCADcD+AsgAEKAgICAgICA+D83A/ALIABCADcDgAwgAEIANwOIDCAAQgA3A5AMIABCgICAgICAgPg/NwOYDCAAQgA3A7gMIABCADcDsAwgAEIANwOoDCAAQgA3A6AMIABCgICAgICAgPg/NwPADCAAQgA3A+AMIABCADcD2AwgAEIANwPQDCAAQgA3A8gMIABCgICAgICAgPg/NwPoDCAAQgA3A4gNIABCADcDgA0gAEIANwP4DCAAQgA3A/AMIABCgICAgICAgPg/NwOQDSAAQgA3A7ANIABCADcDqA0gAEIANwOgDSAAQgA3A5gNIABCgICAgICAgPg/NwO4DSAAQcANakEAQaIC/AsAIABBADYC2BAgAEEAOgDQECAAQQE6AMwQIABBADYCyBAgAEKAgICAgICAnMAANwPAECAAQoCAgICAgID4PzcDuBAgAEIANwOwECAAQoCAgICAgNDHwAA3A6gQIABBAjYCoBAgAEECNgKYECAAQQE6AJQQIABBADYCkBAgAEKAgICAgICAnMAANwOIECAAQoCAgICAgID4PzcDgBAgAEIANwP4DyAAQoCAgICAgNDHwAA3A/APIABBAjYC6A8LAkAgACgCTCICQQBMDQAgAEHQBWohBUEAIQMgAkEBRwRAIAJBAXEhCCACQf7///8HcSEJQQAhAgNAIAUgA0EFdGoiACABKwMAOQMAIAAgASsDCDkDCCAAIAErAxA5AxAgACABKwMYOQMYIAAgASsDIDkDICAAIAErAyg5AyggACABKwMwOQMwIAAgASsDODkDOCADQQJqIQMgAUFAayEBIAJBAmoiAiAJRw0ACyAIRQ0BCyAFIANBBXRqIgAgASsDADkDACAAIAErAwg5AwggACAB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IAJHDQAgBCsDEEQAAAAAAAAAAGENACADIAQoAgBB4ChsakHI2AdqLQAARQ0AQQEhAQwCCyABQQFqIgEgBkcNAAtBACEBCyACIAVqIAE6AAAgAkEBaiICQbUDRw0ACwuCEAILfyR+IAAoAuDJByIBQbUDNgKg7AMgAUGgzAJqIQMDQCADIAJB2ARsaiIAQQA6ANAEIABCgICAgICAgPg/NwPIBCAAQQA2AsAEIABCgICAgICAgJTAADcDuAQgAEKAgICAgICAlEA3A7AEIABBADoAqAQgAEKAgICAgICA+D83A6AEIABBADYCmAQgAEKAgICAgIDArMAANwOQBCAAQoCAgICAgMCsQDcDiAQgAEEAOgCABCAAQoCAgICAgID4PzcD+AMgAEEANgLwAyAAQoCAgICAgID4PzcD6AMgAEIANwPgAyAAQQA6ANgDIABCgICAgICAgPg/NwPQAyAAQQA2AsgDIABCgICAgICAwLTAADcDwAMgAEIANwO4AyAAQQA6ALADIABCgICAgICAgPg/NwOoAyAAQQA2AqADIABCgICAgICAwKzAADcDmAMgAEKAgICAgIDArEA3A5ADIABBADoAiAMgAEKAgICAgICA+D83A4ADIABBADYC+AIgAEKAgICAgIDwq8AANwPwAiAAQoCAgICAgPCrQDcD6AIgAEEAOgDgAiAAQoCAgICAgID4PzcD2AIgAEEANgLQAiAAQoCAgICAgIChwAA3A8gCIABCADcDwAIgAEEAOgC4AiAAQoCAgICAgID4PzcDsAIgAEEANgKoAiAAQoCAgICAgMCswAA3A6ACIABCADcDmAIgAEEAOgCQAiAAQoCAgICAgID4PzcDiAIgAEEBNgKAAiAAQoCAgICAgNDPwAA3A/gBIABCgICAgICAgIrAADcD8AEgAEEAOgDoASAAQoCAgICAgID4PzcD4AEgAEEBNgLYASAAQoCAgICAgMC0wAA3A9ABIABCmrPmzJmz5tw/NwPIASAAQQA6AMABIABCgICAgICAgPg/NwO4ASAAQQA2ArABIABCgICAgICAgJ/AADcDqAEgAEKAgICAgICAn0A3A6ABIABBADoAmAEgAEKAgICAgICA+D83A5ABIABBADYCiAEgAEIANwOAASAAQoCAgICAgICvQDcDeCAAQQA6AHAgAEKAgICAgICA+D83A2ggAEEBNgJgIABCgICAgICAgKHAADcDWCAAQpqz5syZs+bMPzcDUCAAQQA6AEggAEKAgICAgICA+D83A0AgAEEANgI4IABCgICAgICAgJ/AADcDMCAAQoCAgICAgICfQDcDKCAAQQA6ACAgAEKAgICAgICA+D83AxggAEEBNgIQIABCgICAgICA4unAADcDCCAAQoCAgICAgICSwAA3AwAgAkEBaiICQRhHDQALQQAhAiABQQA6AKC+AyABQoCAgICAgID4PzcDmL4DIAFBADYCkL4DIAFCgICAgICAwKzAADcDiL4DIAFCADcDgL4DIAFBADoA+L0DIAFCgICAgICAgPg/NwPwvQMgAUEANgLovQMgAUKAgICAgIDArMAANwPgvQMgAUKAgICAgIDArEA3A9i9AyABQQA6ANC9AyABQoCAgICAgID4PzcDyL0DIAFBADYCwL0DIAFCgICAgICAgKHAADcDuL0DIAFCADcDsL0DIAFBADoAqL0DIAFCgICAgICAgPg/NwOgvQMgAUEANgKYvQMgAUKAgICAgIDAtMAANwOQvQMgAUKAgICAgIDAtEA3A4i9AyABQQA6AIC9AyABQoCAgICAgID4PzcD+LwDIAFBADYC8LwDIAFCgICAgICAgKHAADcD6LwDIAFCgICAgICAgKFANwPgvAMgAUGovgNqIQNBsA8tAAAhAUGoDykDACEMQaAPKQMAIQ1BmA8pAwAhDkGQDykDACEPQbgPKQMAIRBBwA8pAwAhEUHIDykDACESQdAPKQMAIRNB2A8tAAAhBEGAEC0AACEFQfgPKQMAIRRB8A8pAwAhFUHoDykDACEWQeAPKQMAIRdBiBApAwAhGEGQECkDACEZQZgQKQMAIRpBoBApAwAhG0GoEC0AACEGQdAQLQAAIQdByBApAwAhHEHAECkDACEdQbgQKQMAIR5BsBApAwAhH0H4EC0AACEIQfAQKQMAISBB6BApAwAhIUHgECkDACEiQdgQKQMAISNBoBEtAAAhCUGYESkDACEkQZARKQMAISVBiBEpAwAhJkGAESkDACEnQcgRLQAAIQpBwBEpAwAhKEG4ESkDACEpQbARKQMAISpBqBEpAwAhK0HwES0AACELQegRKQMAISxB4BEpAwAhLUHYESkDACEuQdARKQMAIS8DQCADIAJB6AJsaiIAIAE6ACAgACAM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BUEBOgDKIiAfQQBByQD8CwAgHEEAQcIB/AsAIBRCADcDECAUQgA3AwggFEIANwMAIAxBfzYCGCAMQn83AxAgDEJ/NwMIIAxCfzcDACAFQQA2AqAlIAVCgICAgICAgPg/NwOYJSAFQQE2ApQlIBNCADcDCCATQgA3AwAgBUKAgICAgICA+P8ANwO4JSAWQgA3AwggFkIANwMAIAVCgICAgICAgPz/ADcD0CUgG0EAQYAB/AsAIAVBAToA4CYgBUKAgICAgICA/P8ANwPYJiAKQgA3AzAgCkIANwMoIApCADcDICAKQgA3AxggCkIANwMQIApCADcDCCAKQgA3AwAgBUKAgICAgICA+D83A/AmIA1CADcDGCANQgA3AxAgDUIANwMIIA1CADcDACAFQoCAgICAgID4v383A6gnIAVCgICAgICAgPi/fzcDoCcgBUEHNgKcJyAFQQE6AJgnIBBCADcDKCAQQgA3AyAgEEIANwMYIBBCADcDECAQQgA3AwggEEIANwMAIAVCgICAgICAgPg/NwPwJyAFQgA3A+gnIAVCgICAgICAgPi/fzcD4CcgD0IANwMoIA9CADcDICAPQgA3AxggD0IANwMQIA9CADcDCCAPQgA3AwAgBUEANgLYKCAFQgA3A9AoIAVCgICAgICAgPg/NwPIKCAFQoCAgICAgID4PzcDwCggBUIANwO4KCAFQoCAgICAgID4v383A7AoIAVCgICAgICAgITAADcDqCggBUEANgKkKCAFQoCAgICAgNDHQDcDmCggFSARQeAobGogBUHcKPwKAAAgBSgC5CghBAwBCyAVIBFB4ChsaiACQdwo/AoAAAsgFSARQeAobGoiByAFQeAoakGcE/wKAAACQCAEQRZPBEAgB0J/NwP4JCAHQv////8fNwOQJSAHQn83A4glQX8hAyAHQX82AoAlDAELQQEgBEG4BmwiEigCsBgiASABQQFMGyEDIBJBsBJqIQFBACECAkADQCABIAJBBnRqKQMAIiBCgICAgHCDQoCAgIDgAFEEQCAgpyIIKAAAQfTkpbsGcyAILwAEQcncAXNyRQ0CCyACQQFqIgIgA0cNAAtBfyECCyAHIAI2AvgkQQAhAgJAA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAABB7N6N2wZGDQILIAJBAWoiAiAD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CDcDCCAAIAMpAwA3AwAgAkEBSiEAIAJBAWshAiAADQALQQAhAgsgBCACQShsaiIAQn83AyAgAEIANwMYIABCgICAgICAgKfAADcDECAAQoWAgIBwNwMIIAAgBTcDAAsL3AECA38BfiAAKALgyQciACgCoNUYIgJB/wNMBEAgAfwGIQUgACACQQFqNgKg1RggAEGgtRdqIQQCQCACQQBMDQADQCAEIAJBKGxqIgBBKGsiAykDACAFVw0BIAAgAykDIDcDICAAIAMpAxg3AxggACADKQMQNwMQIAAgAykDCDcDCCAAIAMpAwA3AwAgAkEBSiEAIAJBAWshAiAADQALQQAhAgsgBCACQShsaiIAQn83AyAgAEIANwMYIABCgICAgICAgKfAADcDECAAQoaAgIBwNwMIIAAgBTcDAAsLUwEBfiABvSICQgF9Qv7///////8HViACQgBTIAJC////////////AINCgICAgICAgAh9Qv/////////v/wBWcnFFBEAgACgC4MkHIAE5A6D8GQsLliEAIABCADcDQCAAQQI2AjwgAEEAOgA4IABBAToANCAAQQA2AjAgAEKAgICAgICAnMAANwMoIABCgICAgICAgPg/NwMgIABCADcDGCAAQoCAgICAgNDHwAA3AxAgAEECNgIIIABBADoAACAAQgA3A0ggAEIANwNYIABCgICAgICAgPg/NwNQIABCADcDYCAAQgA3A2ggAEIANwNwIABCgICAgICAgPg/NwN4IABCADcDmAEgAEIANwOQASAAQgA3A4gBIABCADcDgAEgAEKAgICAgICA+D83A6ABIABCADcDqAEgAEIANwOwASAAQgA3A7gBIABCADcDwAEgAEKAgICAgICA+D83A8gBIABCADcD0AEgAEIANwPYASAAQgA3A+ABIABCADcD6AEgAEKAgICAgICA+D83A/ABIABCADcD+AEgAEIANwOAAiAAQgA3A4gCIABCADcDkAIgAEIANwOgAiAAQoCAgICAgID4PzcDmAIgAEIANwOoAiAAQgA3A7ACIABCADcDuAIgAEIANwPIAiAAQoCAgICAgID4PzcDwAIgAEIANwPQAiAAQgA3A9gCIABCADcD4AIgAEIANwPwAiAAQoCAgICAgID4PzcD6AIgAEIANwP4AiAAQgA3A4ADIABCADcDiAMgAEIANwOYAyAAQoCAgICAgID4PzcDkAMgAEIANwOgAyAAQgA3A6gDIABCADcDsAMgAEKAgICAgICA+D83A7gDIABCADcD2AMgAEIANwPQAyAAQgA3A8gDIABCADcDwAMgAEKAgICAgICA+D83A+ADIABCADcDgAQgAEIANwP4AyAAQgA3A/ADIABCADcD6AMgAEKAgICAgICA+D83A4gEIABCADcDqAQgAEIANwOgBCAAQgA3A5gEIABCADcDkAQgAEKAgICAgICA+D83A7AEIABCADcD0AQgAEIANwPIBCAAQgA3A8AEIABCADcDuAQgAEKAgICAgICA+D83A9gEIABCADcD+AQgAEIANwPwBCAAQgA3A+gEIABCADcD4AQgAEKAgICAgICA+D83A4AFIABCADcDoAUgAEIANwOYBSAAQgA3A5AFIABCADcDiAUgAEKAgICAgICA+D83A6gFIABBsAVqQQBBogL8CwAgAEIANwPQCCAAQQI2AswIIABBADoAyAggAEEAOgDACCAAQQE6ALwIIABBADYCuAggAEKAgICAgICAnMAANwOwCCAAQoCAgICAgID4PzcDqAggAEIANwOgCCAAQoCAgICAgNDHwAA3A5gIIABBAjYCkAggAEECNgKICCAAQQE6AIQIIABBADYCgAggAEKAgICAgICAnMAANwP4ByAAQoCAgICAgID4PzcD8AcgAEIANwPoByAAQoCAgICAgNDHwAA3A+AHIABBAjYC2AcgAEIANwPYCCAAQgA3A+gIIABCgICAgICAgPg/NwPgCCAAQgA3A/AIIABCADcD+AggAEIANwOACSAAQoCAgICAgID4PzcDiAkgAEIANwOQCSAAQgA3A5gJIABCADcDoAkgAEIANwOoCSAAQoCAgICAgID4PzcDsAkgAEIANwO4CSAAQgA3A8AJIABCADcDyAkgAEIANwPQCSAAQoCAgICAgID4PzcD2AkgAEIANwPgCSAAQgA3A+gJIABCADcD8AkgAEIANwP4CSAAQgA3A4gKIABCgICAgICAgPg/NwOACiAAQgA3A5AKIABCADcDmAogAEIANwOgCiAAQgA3A7AKIABCgICAgICAgPg/NwOoCiAAQgA3A7gKIABCADcDwAogAEIANwPICiAAQgA3A9gKIABCgICAgICAgPg/NwPQCiAAQgA3A+AKIABCADcD6AogAEIANwPwCiAAQgA3A4ALIABCgICAgICAgPg/NwP4CiAAQgA3A4gLIABCADcDkAsgAEIANwOYCyAAQoCAgICAgID4PzcDoAsgAEIANwPACyAAQgA3A7gLIABCADcDsAsgAEIANwOoCyAAQoCAgICAgID4PzcDyAsgAEIANwPoCyAAQgA3A+ALIABCADcD2AsgAEIANwPQCyAAQoCAgICAgID4PzcD8AsgAEIANwOQDCAAQgA3A4gMIABCADcDgAwgAEIANwP4CyAAQoCAgICAgID4PzcDmAwgAEIANwO4DCAAQgA3A7AMIABCADcDqAwgAEIANwOgDCAAQoCAgICAgID4PzcDwAwgAEIANwPgDCAAQgA3A9gMIABCADcD0AwgAEIANwPIDCAAQoCAgICAgID4PzcD6AwgAEIANwOIDSAAQgA3A4ANIABCADcD+AwgAEIANwPwDCAAQoCAgICAgID4PzcDkA0gAEIANwOwDSAAQgA3A6gNIABCADcDoA0gAEIANwOYDSAAQoCAgICAgID4PzcDuA0gAEHADWpBAEGiAvwLACAAQoCAgICAgID4PzcDqBEgAEKAgICAcDcDoBEgAEKAgICAgID4usAANwOYESAAQoCAgICAgICIwAA3A5ARIABCgICAgICAgIxANwOIESAAQgA3A4ARIABCgICAgICAgJxANwP4ECAAQQE6APAQIABCgICAgICAwKTAADcD6BAgAEEAOwHgECAAQQA2AtgQIABBADoA0BAgAEEBOgDMECAAQQA2AsgQIABCgICAgICAgJzAADcDwBAgAEKAgICAgICA+D83A7gQIABCADcDsBAgAEKAgICAgIDQx8AANwOoECAAQQI2AqAQIABBAjYCmBAgAEEBOgCUECAAQQA2ApAQIABCgICAgICAgJzAADcDiBAgAEKAgICAgICA+D83A4AQIABCADcD+A8gAEKAgICAgIDQx8AANwPwDyAAQQI2AugPIABCADcDyBEgAEIANwPAESAAQgA3A7gRIABCADcDsBEgAEEHNgLQESAAQoCAgICAgID4v383A+ARIABCgICAgICAgPi/fzcD2BEgAEHoEWpBAEHIAPwLACAAQgA3A+gTIABCgICAgICAwKzAADcDuBMgAEIANwOwEyAAQoCAgICAgMCswAA3A6gTIABCADcDoBMgAEKAgICAgICA+D83A5gTIABBAToAkBMgAEIANwOIEyAAQQA2AoATIABCADcD+BIgAEEAOgDwEiAAQoCAgICAgID4PzcD6BIgAEKAgICAgICA+D83A+ASIABCgICAgICAgPg/NwPYEiAAQoCAgICAgID4PzcD0BIgAEIANwPIEiAAQoCAgICAgID4v383A8ASIABCgICAgICAgPi/fzcDuBIgAEKAgICAgIDQx0A3A7ASIABBADYC4BMgAEIANwPYEyAAQgA3A9ATIABCADcDyBMgAEIANwPAEyAAQoCAgICAgMCswAA3A5gUIABCADcDkBQgAEKAgICAgIDArMAANwOIFCAAQgA3A4AUIABCgICAgICAgPg/NwP4EyAAQQE6APATIABCADcDoBQgAEIANwOoFCAAQgA3A7AUIABCgICAgICAgPg/NwPYFCAAQoCAgICAgICkwAA3A9AUIABCADcDyBQgAEKAgICAgICA+D83A8AUIABCgICAgICA3PPAADcDuBQgAEIANwP4FCAAQgA3A/AUIABCADcD6BQgAEIANwPgFCAAQQA6AMQWIABBAToAgBUgAEKAgICAgICA+L9/NwOIFSAAQoCAgICAgID4v383A5AVIABCgICAgICAgPi/fzcDmBUgAEEANgLAFiAAQQc2AoQVIABBoBVqQQBBnQH8CwAgAEIANwPQFiAAQgA3A8gWIABCADcD4BYgAEKAgICAgICA+D83A9gWIABCADcD6BYgAEIANwOQFyAAQoCAgICAgID4PzcDiBcgAEIANwOAFyAAQoCAgICAgID4PzcD+BYgAEKAgICAgICA+D83A/AWIABCADcDmBcgAEIANwOgFyAAQgA3A5gYIABBADoAkBggAEIANwOIGCAAQoCAgICAgID4PzcDsBcgAEKAgICAgICA+D83A6gXIABBuBdqQQBBygD8CwAgAEIANwPYGCAAQoCAgICAgID4PzcD0BggAEF/NgLIGCAAQgA3A8AYIABCgICAgHA3ArQYIABBADsBsBggAEKAgICAgICAhMAANwOoGCAAQoCAgICAgID4v383A6AYIABCADcD4BggAEIANwPoGCAAQgA3A/AYIABCADcDkBkgAEKAgICAgICA+L9/NwOIGSAAQoCAgICAgID4v383A4AZIABBBzYC/BggAEEBOgD4GCAAQgA3A5gZIABCADcDoBkgAEIANwOoGSAAQgA3A7AZIABCADcDuBkgAEKAgICAgICA+D83A9AZIABCADcDyBkgAEKAgICAgICA+L9/NwPAGSAAQgA3A9gZIABCADcD4BkgAEIANwPoGSAAQgA3A/AZIABBADYChBogAEF+NgKwGiAAQoCAgICAgID4PzcDqBogAEKAgICAgICA+D83A6AaIABCADcDmBogAEKAgICAgICA+L9/NwOQGiAAQoCAgICAgICEwAA3A4gaIABBADoAgBogAEKAgICAgIDQx0A3A/gZIABCADcDuBogAEIANwPAGiAAQoCAgICAgID4PzcDgBsgAEEANgL4GiAAQv////8PNwPwGiAAQgA3A+gaIABCADcC3BogAEEAOgDYGiAAQgA3A9AaIABCgICAgICAgPi/fzcDyBogAEIANwOgGyAAQgA3A5gbIABCADcDkBsgAEIANwOIGyAAQQE6AKgbIABCgICAgICAgPi/fzcDsBsgAEKAgICAgICA+L9/NwO4GyAAQQc2AqwbIABCADcDwBsgAEIANwPIGyAAQgA3A9AbIABCADcD2BsgAEIANwPgGyAAQgA3A+gbIABCgICAgICAgPg/NwOAHCAAQgA3A/gbIABCgICAgICAgPi/fzcD8BsgAEIANwOgHCAAQgA3A5gcIABCADcDkBwgAEIANwOIHCAAQoCAgICAgID4PzcD2BwgAEKAgICAgICA+D83A9AcIABCADcDyBwgAEKAgICAgICA+L9/NwPAHCAAQoCAgICAgICEwAA3A7gcIABBADYCtBwgAEEAOgCwHCAAQoCAgICAgNDHQDcDqBwgAEIANwPwHCAAQgA3A+gcIABCADcD4BwgAEKAgICAgICA+D83A5gdIABBfzYCkB0gAEKAgICAgICA+D83A4gdIABCgICAgICAgPg/NwOAHSAAQoCAgICAgID4PzcD+BwgAEIANwO4HSAAQgA3A7AdIABCADcDqB0gAEIANwOgHSAAQoCAgICAgID4v383A9AdIABCgICAgICAgPi/fzcDyB0gAEEHNgLEHSAAQQE6AMAdIABCADcDgB4gAEIANwP4HSAAQgA3A/AdIABCADcD6B0gAEIANwPgHSAAQgA3A9gdIABCgICAgICAgPg/NwOYHiAAQgA3A5AeIABCgICAgICAgPi/fzcDiB4gAEIANwO4HiAAQgA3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xPARaiABNgIACwuhCQEDf0GYOyEDA0AgACADQagCayIDaiIBKAKwASICBEAgASACNgK0ASABKAK4ARogAhDsAQsgASgCpAEiAgRAIAEgAjYCqAEgASgCrAEaIAIQ7AELIAEoApgBIgIEQCABIAI2ApwBIAEoAqABGiACEOwBCyABKAKMASICBEAgASACNgKQASABKAKUARogAhDsAQsgASgCgAEiAgRAIAEgAjYChAEgASgCiAEaIAIQ7AELIANB2ANHDQALIAAoAsADIgEEQCAAIAE2AsQDIAAoAsgDGiABEOwBCyAAKAK0AyIBBEAgACABNgK4AyAAKAK8AxogARDsAQsgACgCqAMiAQRAIAAgATYCrAMgACgCsAMaIAEQ7AELIAAoApwDIgEEQCAAIAE2AqADIAAoAqQDGiABEOwBCyAAKAKQAyIBBEAgACABNgKUAyAAKAKYAxogARDsAQsgACgChAMiAQRAIAAgATYCiAMgACgCjAMaIAEQ7AELIAAoAvgCIgEEQCAAIAE2AvwCIAAoAoADGiABEOwBCyAAKALsAiIBBEAgACABNgLwAiAAKAL0AhogARDsAQsgACgC4AIiAQRAIAAgATYC5AIgACgC6AIaIAEQ7AELIAAoAtQCIgEEQCAAIAE2AtgCIAAoAtwCGiABEOwBCyAAKALIAiIBBEAgACABNgLMAiAAKALQAhogARDsAQsgACgCtAIiAQRAIAAgATYCuAIgACgCvAIaIAEQ7AELIAAoAqACIgEEQCAAIAE2AqQCIAAoAqgCGiABEOwBCyAAKAKMAiIBBEAgACABNgKQAiAAKAKUAhogARDsAQsgACgC+AEiAQRAIAAgATYC/AEgACgCgAIaIAEQ7AELIAAoAuQBIgEEQCAAIAE2AugBIAAoAuwBGiABEOwBCyAAKALYASIBBEAgACABNgLcASAAKALgARogARDsAQsgACgCzAEiAQRAIAAgATYC0AEgACgC1AEaIAEQ7AELIAAoAsABIgEEQCAAIAE2AsQBIAAoAsgBGiABEOwBCyAAKAK0ASIBBEAgACABNgK4ASAAKAK8ARogARDsAQsgACgCqAEiAQRAIAAgATYCrAEgACgCsAEaIAEQ7AELIAAoApwBIgEEQCAAIAE2AqABIAAoAqQBGiABEOwBCyAAKAKQASIBBEAgACABNgKUASAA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QgA3A4gBIABCADcDkAEgAEIANwOYASAAQgA3A6gBIABCADcDsAEgAEIANwO4ASAAQgA3A8ABIABCADcD0AEgAEIANwPYASAAQgA3A+ABIABCADcD6AEgAEIANwOQAiAAQgA3A4gCIABCADcDgAIgAEIANwP4ASAAQgA3A7gCIABCADcDsAIgAEIANwOoAiAAQgA3A6ACIwBBIGsiASAAKAJINgIYIAEgACkDQDcDECAAQQA2AkwgAEKAgICAgICA+D83A8ACIABCgICAgICAgPg/NwOYAiAAQoCAgICAgID4PzcD8AEgAEKAgICAgICA+D83A8gBIABCgICAgICAgPg/NwOgASAAQoCAgICAgID4PzcDeCAAQoCAgICAgID4PzcDUCAAQgA3A8gCIABCADcD0AIgAEIANwPYAiAAQgA3A+ACIABCgICAgICAgPg/NwPoAiAAQgA3A/ACIABCADcD+AIgAEIANwOAAyAAQgA3A4gDIABCADcDmAMgAEKAgICAgICA+D83A5ADIABCADcDoAMgAEIANwOoAyAAQgA3A7ADIABCADcDwAMgAEKAgICAgICA+D83A7gDIABCADcDyAMgAEIANwPQAyAAQgA3A9gDIABCADcD6AMgAEKAgICAgICA+D83A+ADIABCADcD8AMgAEIANwP4AyAAQgA3A4AEIABCADcDkAQgAEKAgICAgICA+D83A4gEIABCADcDmAQgAEIANwOgBCAAQgA3A6gEIABCgICAgICAgPg/NwOwBCAAQgA3A9AEIABCADcDyAQgAEIANwPABCAAQgA3A7gEIABCgICAgICAgPg/NwPYBCAAQgA3A/gEIABCADcD8AQgAEIANwPoBCAAQgA3A+AEIABCgICAgICAgPg/NwOABSAAQgA3A6AFIABCADcDmAUgAEIANwOQBSAAQgA3A4gFIABCgICAgICAgPg/NwOoBSAAQbAFakEAQaIC/AsAIABBADoAwAggAEEBOgC8CCAAQQA2ArgIIABCgICAgICAgJzAADcDsAggAEKAgICAgICA+D83A6gIIABCADcDoAggAEKAgICAgIDQx8AANwOYCCAAQQI2ApAIIABBAjYCiAggAEEBOgCECCAAQQA2AoAIIABCgICAgICAgJzAADcD+AcgAEKAgICAgICA+D83A/AHIABCADcD6AcgAEKAgICAgIDQx8AANwPgByAAQQI2AtgHIAAoAtgQQQBKBEAgAEIANwOACSAAQgA3A/gIIABCADcD8AggAEIANwPoCCAAQgA3A5AJIABCADcDmAkgAEIANwOgCSAAQgA3A6gJIABCADcDuAkgAEIANwPACSAAQgA3A8gJIABCADcD0AkgAEIANwPgCSAAQgA3A+gJIABCADcD8AkgAEIANwP4CSAAQgA3A6AKIABCADcDmAogAEIANwOQCiAAQgA3A4gKIABCADcDyAogAEIANwPACiAAQgA3A7gKIABCADcDsAogASAAKALYCDYCCCABIAApA9AINwMAIABBADYC3AggAEKAgICAgICA+D83A9AKIABCgICAgICAgPg/NwOoCiAAQoCAgICAgID4PzcDgAogAEKAgICAgICA+D83A9gJIABCgICAgICAgPg/NwOwCSAAQoCAgICAgID4PzcDiAkgAEKAgICAgICA+D83A+AIIABCADcD2AogAEIANwPgCiAAQgA3A+gKIABCADcD8AogAEKAgICAgICA+D83A/gKIABCADcDgAsgAEIANwOICyAAQgA3A5ALIABCADcDmAsgAEIANwOoCyAAQoCAgICAgID4PzcDoAsgAEIANwOwCyAAQgA3A7gLIABCADcDwAsgAEIANwPQCyAAQoCAgICAgID4PzcDyAsgAEIANwPYCyAAQgA3A+ALIABCADcD6AsgAEIANwP4CyAAQoCAgICAgID4PzcD8AsgAEIANwOADCAAQgA3A4gMIABCADcDkAwgAEIANwOgDCAAQoCAgICAgID4PzcDmAwgAEIANwOoDCAAQgA3A7AMIABCADcDuAwgAEKAgICAgICA+D83A8AMIABCADcD4AwgAEIANwPYDCAAQgA3A9AMIABCADcDyAwgAEKAgICAgICA+D83A+gMIABCADcDiA0gAEIANwOADSAAQgA3A/gMIABCADcD8AwgAEKAgICAgICA+D83A5ANIABCADcDsA0gAEIANwOoDSAAQgA3A6ANIABCADcDmA0gAEKAgICAgICA+D83A7gNIABBwA1qQQBBogL8CwAgAEEAOgDQECAAQQE6AMwQIABBADYCyBAgAEKAgICAgICAnMAANwPAECAAQoCAgICAgID4PzcDuBAgAEIANwOwECAAQoCAgICAgNDHwAA3A6gQIABBAjYCoBAgAEECNgKYECAAQQE6AJQQIABBADYCkBAgAEKAgICAgICAnMAANwOIECAAQoCAgICAgID4PzcDgBAgAEIANwP4DyAAQoCAgICAgNDHwAA3A/APIABBAjYC6A8LC/I/AhJ/A3wCQCAAKALIuwkgACgCxLsJIgZrIgFBAEwNACABRQ0AIAZBACAB/AsACwJAIAAoAtS7CSAAKALQuwkiBmsiAUEATA0AIAFFDQAgBkEAIAH8CwALIABBADYC3LsJAkAgAC0AgOsJQQFHDQAgACgC/OoJDQBBuAEQ6wEhBSAAKwMAIRQjAEEQayIBJAAgBUGACEGAEEGAICAURAAAAAAAavhAZRsgFEQAAAAAAGroQGUbIgg2AgAgBSAIQQJ2NgIEIAVBCGogCBAcGiAFQQA2AjggBUIANwMwIAUCfwJAAkAgBQJ/IAUoAgAiBkUEQCAFQTxqQQBB1AD8CwBBAQwBCyAGQYCAgIACTw0BIAUgBkEDdCIIEOsBIgo2AjAgBSAIIApqIgw2AjggCEUiDkUEQCAKQQAgCPwLAAsgBSAMNgI0IAUgCBDrASIKNgI8IAUgCCAKaiIMNgJEIA5FBEAgCkEAIAj8CwALIAUgDDYCQCAFIAgQ6wEiCjYCSCAFIAggCmoiDDYCUCAORQRAIApBACAI/AsACyAFIAw2AkwgBSAIEOsBIgo2AlQgBSAIIApqIgw2AlwgDkUEQCAKQQAgCPwLAAsgBSAMNgJYIAUgCBDrASIKNgJgIAUgCCAKaiIMNgJoIA5FBEAgCkEAIAj8CwALIAUgDDYCZCAFIAgQ6wEiCjYCbCAFIAggCmoiDDYCdCAORQRAIApBACAI/AsACyAFIAw2AnAgBSAIEOsBIgo2AnggBSAIIApqIgw2AoABIA5FBEAgCkEAIAj8CwALIAUgDDYCfCAGQQF2QQFqC0EDdCIOEOsBIgo2AoQBIAUgCiAOaiIMNgKMAUEAIQggDkUiAkUEQCAKQQAgDvwLAAsgBSAMNgKIASAFIA4Q6wEiCjYCkAEgBSAKIA5qIgw2ApgBIAJFBEAgCkEAIA78CwALIAVCADcCnAEgBSAMNgKUASAFQgA3AqQBIAVCADcCrAEgBUEANgK0AUEBIAZFDQIaA0AgCLhEGC1EVPshGUCiIAa3oxDSASEUIAUoAjAgCEEDdGpEAAAAAAAA4D8gFEQAAAAAAADgP6KhnzkDACAIQQFqIgggBSgCACIGSA0ACwwBCxALAAsgBkECbUEBagsiCDYCnAEgAUIANwMIIAVBpAFqIAhBCWwgAUEIahAeIAVBADYCoAEgAUEQaiQAIAAoAvzqCSEBIAAgBTYC/OoJIAFFDQAgARCDARDsAQsgACgC/OoJIgEEQAJAIAEoAkAgASgCPCICayIGQQBMDQAgBkUNACACQQAgBvwLAAsCQCABKAJMIAEoAkgiAmsiBkEATA0AIAZFDQAgAkEAIAb8CwALAkAgASgCWCABKAJUIgJrIgZBAEwNACAGRQ0AIAJBACAG/AsACwJAIAEoAmQgASgCYCICayIGQQBMDQAgBkUNACACQQAgBvwLAAsCQCABKAKoASABKAKkASICayIGQQBMDQAgBkUNACACQQAgBvwLAAsgAUIANwOwASABQQA2AqABCwJAIAAtAIjrCUEBRw0AIAAoAoTrCQ0AAn9BiNwAEOsBIQMgACsDACETIwBBEGsiBSQAIAMgEzkDACADQYAIQYAQQYAgIBNEAAAAAABq+EBlGyATRAAAAAAAauhAZRsiATYCCCADIAFBAnY2AgwgAyABQQF2QQFyNgIQIANBFGogARAcGiADQQA2AkQgA0IANwI8AkACQAJAAkAgAygCCCIKRQRAIANByABqQQBByAD8CwAMAQsgCkGAgICAAk8NASADIApBA3QiARDrASICNgI8IAMgASACaiIINgJEIAFFIglFBEAgAkEAIAH8CwALIAMgCDYCQCADIAEQ6wEiAjYCSCADIAEgAmoiCDYCUCAJRQRAIAJBACAB/AsACyADIAg2AkwgAyABEOsBIgI2AlQgAyABIAJqIgg2AlwgCUUEQCACQQAgAfwLAAsgAyAINgJYIAMgARDrASICNgJgIAMgASACaiIINgJoIAlFBEAgAkEAIAH8CwALIAMgCDYCZCADIAEQ6wEiAjYCbCADIAEgAmoiCDYCdCAJRQRAIAJBACAB/AsACyADIAg2AnAgAyABEOsBIgI2AnggAyABIAJqIgg2AoABIAlFBEAgAkEAIAH8CwALIAMgCDYCfCADIAEQ6wEiAjYChAEgAyABIAJqIgg2AowBIAlFBEAgAkEAIAH8CwALIAMgCDYCiAELIANBADYCmAEgA0IANwOQAQJAIAMoAhAiDEUEQCADQgA3AsQBIANCADcCvAEgA0IANwK0ASADQgA3AqwBIANCADcCpAEgA0IANwKcAQwBCyAMQYCAgIABTw0CIAMgDEEEdCIBEOsBIgk2ApABIAMgASAJaiICNgKYASABRSIIRQRAIAlBACAB/AsACyADIAI2ApQBIAMgARDrASIJNgKcASADIAEgCWoiAjYCpAEgCEUEQCAJQQAgAfwLAAsgAyACNgKgASADIAxBA3QiARDrASIJNgKoASADIAEgCWoiAjYCsAEgAUUiCEUEQCAJQQAgAfwLAAsgAyACNgKsASADIAEQ6wEiCTYCtAEgAyABIAlqIgI2ArwBIAhFBEAgCUEAIAH8CwALIANBADYCyAEgA0IANwPAASADIAI2ArgBIAxBgICAIE8NAyADIAxBBnQiCRDrASIBNgLAASADIAEgCWoiCDYCyAEgCUFAaiIOQQZ2QQFqQQNxIgIEQEEAIQkDQCABQgA3AwggAUKAgICAgICA+D83AwAgAUIANwMQIAFCADcDGCABQgA3AyAgAUIANwMoIAFCADcDOCABQoCAgICAgID4PzcDMCABQUBrIQEgCUEBaiIJIAJHDQALCyAOQcABTwRAA0AgAUIANwMIIAFCgICAgICAgPg/NwMAIAFCADcDECABQgA3AxggAUIANwMgIAFCADcDKCABQgA3A0ggAUKAgICAgICA+D83A0AgAUIANwM4IAFCgICAgICAgPg/NwMwIAFCADcDUCABQgA3A1ggAUIANwNgIAFCADcDaCABQoCAgICAgID4PzcDgAEgAUIANwN4IAFCgICAgICAgPg/NwNwIAFCADcDiAEgAUIANwOQASABQgA3A5gBIAFCADcDoAEgAUIANwOoASABQoCAgICAgID4PzcDwAEgAUIANwO4ASABQoCAgICAgID4PzcDsAEgAUIANwPIASABQgA3A9ABIAFCADcD2AEgAUIANwPgASABQgA3A+gBIAFCADcD+AEgAUKAgICAgICA+D83A/ABIAFBgAJqIgEgCEcNAAsLIAMgCDYCxAELIANBADYC1AEgA0IANwLMAQJAIAMoAgwiAUUEQCADQgA3A+gBIANCADcD4AEgA0IANwPYAQwBCyABQYCAgIACTw0BIAMgAUEDdCIJEOsBIgI2AswBIAMgAiAJaiIINgLUASAJBEAgAkEAIAn8CwALIAMgCDYC0AEgAyABQR9qQQV2IgJBA3QiARDrASIJNgLYASADIAEgCWoiCDYC4AEgAUUiDkUEQCAJQQAgAfwLAAsgA0EANgLsASADQgA3AuQBIAMgCDYC3AEgAkUNACADIAEQ6wEiCTYC5AEgAyABIAlqIgI2AuwBIA5FBEAgCUEAIAH8CwALIAMgAjYC6AELIANB8AFqQQBB4QH8CwAgA0GQA2ohAiADQdQCaiEIQdgDIQkDQCADIAlqIgFCADcDwAEgAUECNgJ4IAFCgICAgICAgITAADcDcCABQoCAgICAgICAQDcDaCABQQE6AGQgAUEANgJgIAFCgICAgICAgJzAADcDWCABQoCAgICAgID4PzcDUCABQgA3A0ggAUKAgICAgIDQx8AANwNAIAFBAjYCOCABQQE6ADQgAUEANgIwIAFCgICAgICAgJzAADcDKCABQoCAgICAgID4PzcDICABQgA3AxggAUKAgICAgIDQx8AANwMQIAFBAjYCCCABQQA6AAAgAUIANwPIASABQgA3A9ABIAFCADcD2AEgAUIANwK0ASABQgA3AqwBIAFCADcCpAEgAUIANwKcASABQgA3ApQBIAFCADcCjAEgAUIANwKEASABQgA3AnwgAUEANgLsASABQoCAgICAgNDHQDcDoAIgAUKAgICAgICA+L9/NwOYAiABQoCAgICAgID4PzcDkAIgAUKAgICAgICA+D83A4gCIAFCADcDgAIgAUKAgICAgICA+L9/NwP4ASABQoCAgICAgICEwAA3A/ABIAFBADoA6AEgAUKAgICAgIDQx0A3A+ABIAlBqAJqIglBmDtHDQALIANCADcDgFxBACEBIANBmDtqQQBB5CD8CwAgA0H8ywBqIQ4gA0H8O2ohBiAKBEADQCABuEQYLURU+yEZQKIgCrejENIBIRMgAygCPCABQQN0akQAAAAAAADgPyATRAAAAAAAAOA/oqGfOQMAIAFBAWoiASADKAIIIgpIDQALIAMoAhAhDAsgAyAMNgLwASAFQgA3AwggA0H4AWogDEEJbCAFQQhqEB4gA0EANgL0ASADKAIQIQEgBUIANwMIIAggASAFQQhqEB4gAygCECEBIAVCADcDCCACIAEgBUEIahAeIAMgAygCECIBNgKEAiAFQgA3AwggA0GMAmogAUEJbCAFQQhqEB4gA0EANgKIAiADKAIQIQEgBUIANwMIIANB4AJqIAEgBUEIahAeIAMoAhAhASAFQgA3AwggA0GcA2ogASAFQQhqEB4gAyADKAIQIgE2ApgCIAVCADcDCCADQaACaiABQQlsIAVBCGoQHiADQQA2ApwCIAMoAhAhASAFQgA3AwggA0HsAmogASAFQQhqEB4gAygCECEBIAVCADcDCCADQagDaiABIAVBCGoQHiADIAMoAhAiATYCrAIgBUIANwMIIANBtAJqIAFBCWwgBUEIahAeIANBADYCsAIgAygCECEBIAVCADcDCCADQfgCaiABIAVBCGoQHiADKAIQIQEgBUIANwMIIANBtANqIAEgBUEIahAeIAMgAygCECIBNgLAAiAFQgA3AwggA0HIAmogAUEJbCAFQQhqEB4gA0EANgLEAiADKAIQIQEgBUIANwMIIANBhANqIAEgBUEIahAeIAMoAhAhASAFQgA3AwggA0HAA2ogASAFQQhqEB5B2AMhCQNAIAMoAhAhCiAFQoCAgICAgID4PzcDCCADIAlqIgFBgAFqIAogBUEIahAeIAMoAhAhCiAFQgA3AwggAUGMAWogCiAFQQhqEB4gAygCECEKIAVCADcDCCABQZgBaiAKIAVBCGoQHiADKAIQIQogBUIANwMIIAFBpAFqIAogBUEIahAeIAVBADYCCCABQbABakGABCAFQQhqEAcgCUGoAmoiCUGYO0cNAAsgAysDACADKAIIt6MhE0EAIQEDQEQAAAAAAECPQCABuEQAAAAAAABgP6IQ3AEhFUQAAAAAAECPQCABQQFqIgK4RAAAAAAAAGA/ohDcAUQAAAAAAAA0QKIiFCATo5z8AiIJIBVEAAAAAAAANECiIhUgE6Ob/AIiCkgEQCAVIBSinyATo0QAAAAAAADgP6Cc/AIiCiEJCyAGIAFBAnQiCGogCiADKAIQQQFrIgEgASAKShsiCkEAIApBAEobNgIAIAggDmogCSABIAEgCUobIgFBACABQQBKGzYCACACIgFBgARHDQALIAVBEGokACADDAMLEAsACxALAAsQCwALIQYgACgChOsJIQEgACAGNgKE6wkgAUUNACABEIIBEOwBCyAAKAKE6wkiAQRAIAEQIwsgAEEAOgCY6AkgABAgIAAoAuy6CSIBBEAgACABEIoBIgEQISAAEIsBIAEQjAELAkAgAC0AgLsJQQFHDQACQCAAKAKUuwkiAQ0AQdD6AxDrASEEIAArAwAhE0QAAAAAAAAAACEVRAAAAAAAAAAAIRQjAEFAaiIHJAAgBCATOQMIIARBoKABNgIAIARBAUECQQQgE0QAAAAAAGr4QGUiARsgE0QAAAAAAGroQGUiAhsiCzYCECAEIAtBC3QiDzYCFCAEIAtBCnRBAXI2AhhBgMwAQYCYAUGAsAIgARsgAhshDUEBIQIDQCACIgFBAXQhAiABIA1MDQALIAQgATYCHCAEIAtBDnQ2AiQgBCABQQF2QQFqNgIgIARBgCZBgMwAQYCYASATRAAAAAAAavhAZSIBGyATRAAAAAAAauhAZSICGzYCKCAERAAAAAAAAIBARAAAAAAAAJBARAAAAAAAAKBAIAEbIAIbIBOjOQMwIARBOGogDxAcGiAEQeAAaiINQQBB4Ab8CwAgBEKAgICAgICA+D83A8gHIARCgICAgICAgPg/NwPAByAEQbQHaiELIARBqAdqIQ8gBEGcB2ohEiAEQewGaiEDIARBjAZqIQkgBEGABmohBSAEQegFaiEIIARB3AVqIQogBEHQBWohDCAEQcQFaiEOIARBuAVqIRAgBEHsAGohEUHQByECA0AgAiAEaiIBQQA6AAAgAUEEakEAQZwB/AsAIAFBATYCoAEgAUGkAWpBAEGsEPwLACABQgA3A6ASIAFCgICAgICAgPg/NwOYEiABQQA2ApASIAFCgYCAgBA3A4gSIAFCgICAgHA3A4ASIAFCgICAgICAgPi/fzcD+BEgAUKAgICAgICA+L9/NwPwESABQoCAgICAgID4v383A+gRIAFBBzYC4BEgAUKAgICAgIDQx0A3A9gRIAFCgICAgICA0MdANwPQESABQgA3A6gSIAFBADYCsBIgAkG4EmoiAkGQwgNHDQALIARBkMIDaiIGQQBBgCD8CwBBkOIDIQIDQCACIARqIgFCgICAgHA3A3ggAUKAgICAgID4usAANwNwIAFCgICAgICAgIjAADcDaCABQoCAgICAgICMQDcDYCABQgA3A1ggAUKAgICAgICAnEA3A1AgAUEBOgBIIAFCgICAgICAwKTAADcDQCABQQA7ATggAUEBOgA0IAFBADYCMCABQoCAgICAgICcwAA3AyggAUKAgICAgICA+D83AyAgAUIANwMYIAFCgICAgICA0MfAADcDECAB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gICAgID4PzcDaCAPQgA3AxggD0IANwMQIA9CADcDCCAPQgA3AwAgAkKAgICAgICA+D83A5ABIA5CADcDGCAOQgA3AxAgDkIANwMIIA5CADcDACACQoCAgICAgID4PzcDuAEgDUIANwMYIA1CADcDECANQgA3AwggDUIANwMAIAJCgICAgICAgPg/NwPgASALQgA3AxggC0IANwMQIAtCADcDCCALQgA3AwAgAkKAgICAgICA+D83A4gCIApCADcDGCAKQgA3AxAgCkIANwMIIApCADcDACACQoCAgICAgID4PzcDsAIgCUIANwMYIAlCADcDECAJQgA3AwggCUIANwMAIAJCgICAgICAgPg/NwPYAiAyQgA3AwggMkIANwMAIAJCgICAgICAgPg/NwPwAiAxQgA3AwggMUIANwMAIAJCgICAgICAgPg/NwOQAyACQoCAgICAgID4PzcDiAMgMEIANwMIIDBCADcDACACQoCAgICAgID4PzcDqAMgL0IANwMIIC9CADcDACACQoCAgICAgID4PzcDyAMgAkKAgICAgICA+D83A8ADIC5CADcDCCAuQgA3AwAgAkKAgICAgICA+D83A+ADIC1CADcDCCAtQgA3AwAgAkKAgICAgICA+D83A4AEIAJCgICAgICAgPg/NwP4AyAsQgA3AwggLEIANwMAIAJCgICAgICAgPg/NwOYBCArQgA3AwggK0IANwMAIAJCgICAgICAgPg/NwO4BCACQoCAgICAgID4PzcDsAQgKkIANwMIICpCADcDACACQoCAgICAgID4PzcD0AQgKUIANwMIIClCADcDACACQoCAgICAgID4PzcD8AQgAkKAgICAgICA+D83A+gEIChCADcDCCAoQgA3AwAgAkKAgICAgICA+D83A4gFICdCADcDCCAnQgA3AwAgAkKAgICAgICA+D83A6gFIAJCgICAgICAgPg/NwOgBSAmQgA3AwggJkIANwMAIAJCgICAgICAgPg/NwPABSAlQgA3AwggJUIANwMAIAJCgICAgICAgPg/NwPgBSACQoCAgICAgID4PzcD2AUgJEIANwMIICRCADcDACACQoCAgICAgID4PzcD+AUgI0IANwMIICNCADcDACACQoCAgICAgID4PzcDmAYgAkKAgICAgICA+D83A5AGICJCADcDCCAiQgA3AwAgAkKAgICAgICA+D83A7AGICFCADcDCCAhQgA3AwAgAkKAgICAgICA+D83A9AGIAJCgICAgICAgPg/NwPIBiAgQgA3AwggIEIANwMAIAJCgICAgICAgPg/NwPoBiAfQgA3AwggH0IANwMAIAJCgICAgICAgPg/NwOIByACQoCAgICAgID4PzcDgAcgHkIANwMIIB5CADcDACACQoCAgICAgID4PzcDoAcgHUIANwMIIB1CADcDACACQoCAgICAgID4PzcDwAcgAkKAgICAgICA+D83A7gHIBxCADcDCCAcQgA3AwAgAkKAgICAgICA+D83A9gHIBtCADcDCCAbQgA3AwAgAkKAgICAgICA+D83A/gHIAJCgICAgICAgPg/NwPwByAaQgA3AwggGkIANwMAIAJCgICAgICAgPg/NwOQCCAZQgA3AwggGUIANwMAIAJCgICAgICAgPg/NwOwCCACQoCAgICAgID4PzcDqAggGEIANwMIIBhCADcDACACQoCAgICAgID4PzcDyAggF0IANwMIIBdCADcDACACQoCAgICAgID4PzcD6AggAkKAgICAgICA+D83A+AIIBZCADcDCCAWQgA3AwAgAkKAgICAgICA+D83A4AJIBVCADcDCCAVQgA3AwAgAkKAgICAgICA+D83A6AJIAJCgICAgICAgPg/NwOYCSAUQgA3AwggFEIANwMAIAJCgICAgICAgPg/NwO4CSATQgA3AwggE0IANwMAIAJCgICAgICAgPg/NwPQCSACIAgoAig2AgggAiAIIAArAwggOSAAKAKkBRCUATYCDCAAKAIAQQFGBEAgACsDCCE7IDghASAAKAKkBSEHIwBBEGsiBSQAIAgiAysDCCE+IAMoAgAhBiAFIAMrAxAiPTkDCCAFIAMrAxgiPDkDAAJAIAdBA2tBAUsNAAJAAnwCQAJAAkACQAJAIAYOCgQBAAAAAQQAAgMHCyA8RM07f2aeoOY/ogwEC0TNO39mnqDmPyE9IAUhBCAHQQNHDQREAAAAAAAAAAAgPCA8RAAAAAAAAAAAYxtEAAAAAAAA4D+inyE9DAQLIAVEAAAAAAAAAAAgPCA8RAAAAAAAAAAAYxtEAAAAAAAA4D+inzkDACA9ID2gIT0gBUEIaiEEDAMLID0gPaAhPSAFQQhqIQQMAgsgPETNO39mnqDmP6JEzTt/Zp6g5j8gB0EDRhsLIT0gBSEECyAEID05AwALRAAAAAAAAPA/IT9EAAAAAAAA8D8gPiA7RAAAAAAAAOA/okQAAAAAAADwv6AiOyA7ID5kGyI+ID5EAAAAAAAA8D9jGyE+AkACQAJAAkACQAJAAkACQAJAAkACQCAGDgoAAgEEBQIABgIDBwtEAAAAAAAA8D9EAAAAAAAAWEBEAAAAAAAAGEAgAysDICI7IDtEAAAAAAAAGEBjGyI7IDtEAAAAAAAAWEBkG0QAAAAAAAAYQKNEAAAAAAAA4D+gnCI7IDtEAAAAAAAA8D9jG/wCIgRBAWohAyAHQQFHBEAgBSsDAETNO39mnqDmP6MhPwsgA0EBdiEHIAZFIQwCQCAEQQFxRQRAIAdFBEBBACEDDAwLRAAAAAAAAAAARAAAAAAAAPA/IAYbITwgDEEBc7ghPSAHQQJ0uCFAIAdBAWsiBA0BQQAhAwwKCyABID45AzAgAUIANwMoIAFCgICAgICAgPg/NwMgIAFCgICAgICAgPg/NwMYIAFCADcDECABRAAAAAAAAAAARAAAAAAAAPA/IAYbIjw5AwhBASEDIAEgDEEBc7giPTkDACAEQQNJDQogB0EBayEMIAS4IUAgB0ECRwRAIAdBAmshBwNAIAMiBrhEGC1EVPshCUCiIECjENIBITsgASADQThsaiIDID45AzAgA0KAgICAgICA+D83AyggA0KAgICAgICA+D83AxggAyA8OQMQIANCADcDCCADID05AwAgA0QAAAAAAADwP0QtQxzr4jYaP0QAAAAAAADwPyA7IDugoyI7IDtELUMc6+I2Gj9jG6M5AyAgBkEBaiEDIAYgB0cNAAsLRAAAAAAAAPA/IAO4RBgtRFT7IQlAoiBAoxDSASI7IDugoyE7AkAgAyAMRw0AID9EAAAAAAAA8D9hDQBEAAAAAAAAREBEmpmZmZmZuT8gPyA7oiI7IDtEmpmZmZmZuT9jGyI7IDtEAAAAAAAAREBkGyE7CyABIANBOGxqIgEgPjkDMCABQoCAgICAgID4PzcDKCABQoCAgICAgID4PzcDGCABIDw5AxAgAUIANwMIIAEgPTkDACABRAAAAAAAAPA/RC1DHOviNho/IDsgO0QtQxzr4jYaP2MbozkDICADQQFqIQMMCgtBACEGA0AgByAGQX9zakEBdEEBcrhEGC1EVPshCUCiIECjENgBITsgASAGQThsaiIDID45AzAgA0KAgICAgICA+D83AyggA0KAgICAgICA+D83AxggAyA8OQMQIANCADcDCCADID05AwAgA0QAAAAAAADwP0QtQxzr4jYaP0QAAAAAAADwPyA7IDugoyI7IDtELUMc6+I2Gj9jG6M5AyAgBkEBaiIGIARHDQALIAQhAwwICyAFKwMIIjtEAAAAAAAAAABhBEAgAUIANwMIIAFCgICAgICAgPg/NwMAIAFCADcDECABQgA3AyAgAUKAgICAgICA+D83AxggAUIANwMoIAEgPjkDMAwHC0QAAAAAAAAkQCA7RAAAAAAAAERAoxDcASE7IAUrAwAhPCABID45AzAgAUKAgICAgICA+D83AyggAUKAgICAgICA+D83AxggAUKAgICAgICA+D83AxAgAUKAgICAgICA+D83AwAgASA7RC1DHOviNho/IDwgPEQtQxzr4jYaP2MbIj6jOQMIIAFEAAAAAAAA8D8gOyA+oqM5AyAMBgsgBSsDCCI8RAAAAAAAAAAAYQRAIAFCADcDCCABQoCAgICAgID4PzcDACABQgA3AxAgAUIANwMgIAFCgICAgICAgPg/NwMYIAFCADcDKCABID45AzAMBgsgBSsDACE9QQEhA0QAAAAAAAAkQCA8RAAAAAAAAERAoxDcASI7nyJARC1DHOviNho/ID0gPUTNO39mnqDmPyAGQQhGGyAHQQFHGyI9ID1ELUMc6+I2Gj9jGyI9oyE/IAZBAUYEQCABID45AzAgASA7OQMoIAEgPzkDICABQoCAgICAgID4PzcDGCABIDs5AxAgASA7IDuiOQMAIAEgOyBAoiA9ozkDCAwICyA7IECiID2jIT0gOyA7oiFAIAZBCEcEfCA7BSBARAAAAAAAACRAIDxEAAAAAAAARMCjENwBIjyiIUAgPSA8oiE9IDsgPKILITwgASA+OQMwIAFCgICAgICAgPg/NwMoIAEgPzkDICABIDs5AxggASBAOQMQIAEgPTkDCCABIDw5AwAMBQsgBSsDCCI7RAAAAAAAAAAAYQRAIAFCADcDCCABQoCAgICAgID4PzcDACABQgA3AxAgAUIANwMgIAFCgICAgICAgPg/NwMYIAFCADcDKCABQgA3A0AgAUKAgICAgICA+D83AzggAUKAgICAgICA+D83AzAgAUIANwNIIAFCADcDWCABQoCAgICAgID4PzcDUCABQgA3A2AgAUKAgICAgICA+D83A3AgAUKAgICAgICA+D83A2ggAUIANwOAASABQgA3A3ggAUKAgICAgICA+D83A4gBIAFCADcDmAEgAUIANwOQASABQoCAgICAgID4PzcDoAEgAUKAgICAgICA+D83A6gBIAFCADcDsAEgAUIANwO4ASABQgA3A8gBIAFCgICAgICAgPg/NwPAASABQgA3A9ABIAFCgICAgICAgPg/NwPYASABQoCAgICAgID4PzcD4AEgAUIANwPoASABQgA3A/ABIAFCgICAgICAgPg/NwP4ASABQgA3A4ACIAFCADcDiAIgAUKAgICAgICA+D83A5ACIAFCgICAgICAgPg/NwOYAiABQgA3A6gCIAFCADcDoAIgAUKAgICAgICA+D83A7ACIAFCADcDwAIgAUIANwO4AiABQoCAgICAgID4PzcD0AIgAUKAgICAgICA+D83A8gCIAFCADcD4AIgAUIANwPYAiABQoCAgICAgID4PzcD6AIgAUIANwP4AiABQgA3A/ACIAFCgICAgICAgPg/NwOIAyABQoCAgICAgID4PzcDgAMgAUIANwOYAyABQgA3A5ADIAFCgICAgICAgPg/NwOgAyABQgA3A7ADIAFCADcDqAMgAUKAgICAgICA+D83A8ADIAFCgICAgICAgPg/NwO4AyABQgA3A9ADIAFCADcDyAMgAUKAgICAgICA+D83A9gDIAFCADcD6AMgAUIANwPgAyABQoCAgICAgID4PzcD+AMgAUKAgICAgICA+D83A/ADIAFCADcDiAQgAUIANwOABCABQoCAgICAgID4PzcDkAQgAUIANwOgBCABQgA3A5gEIAFCgICAgICAgPg/NwOwBCABQoCAgICAgID4PzcDqAQgAUIANwPABCABQgA3A7gEIAFCgICAgICAgPg/NwPIBCABQgA3A9gEIAFCADcD0AQgAUKAgICAgICA+D83A+gEIAFCgICAgICAgPg/NwPgBCABQgA3A/gEIAFCADcD8AQgAUKAgICAgICA+D83A4AFIAFCADcDkAUgAUIANwOIBSABQoCAgICAgID4PzcDoAUgAUKAgICAgICA+D83A5gFIAFCADcDsAUgAUIANwOoBSABQoCAgICAgID4PzcDuAUgAUIANwPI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OgC4+gNBACEHCyADQQFqIQMgBEEBaiIEIAZHDQALCyAHQQFxRQ0BCyAAKAKUByAAKAKQByICayIDQQBMDQEgA0UNASACQQAgA/wLAAwBCyAAKAK4ByAAKAK0ByIDa0EGdSIJQQBMDQACQCAJQQNxIgRFBEAgCSECDAELQQAhByAJIQIDQCADQgA3AwggA0KAgICAgICA+D83AwAgA0IANwMQIANCADcDGCADQgA3AyAgA0IANwMoIANCADcDOCADQoCAgICAgID4PzcDMCACQQFrIQIgA0FAayEDIAdBAWoiByAERw0ACwsgCUEESQ0AA0AgA0IANwMIIANCgICAgICAgPg/NwMAIANCADcDECADQgA3AxggA0IANwMgIANCADcDKCADQgA3A0ggA0KAgICAgICA+D83A0AgA0IANwM4IANCgICAgICAgPg/NwMwIANCADcDUCADQgA3A1ggA0IANwNgIANCADcDaCADQoCAgICAgID4PzcDgAEgA0IANwN4IANCgICAgICAgPg/NwNwIANCADcDiAEgA0IANwOQASADQgA3A5gBIANCADcDoAEgA0IANwOoASADQoCAgICAgID4PzcDwAEgA0IANwO4ASADQoCAgICAgID4PzcDsAEgA0IANwPIASADQgA3A9ABIANCADcD2AEgA0IANwPgASADQgA3A+gBIANCADcD+AEgA0KAgICAgICA+D83A/ABIANBgAJqIQMgAkEESiEHIAJBBGshAiAHDQALCyAAQQA6ALn6AyAfRAAAAAAAAATAoxDUASEgIAAoApD6AyIDQQBKBEBEAAAAAAAA8D8gIKEhMyAAQZDCA2ohFSAAKwMIIiAgACgCHLejIisgICAAKAIUt6MiL6MhNCAAQewAaiEWIABB4ABqIRcgAEGoB2ohESAAQZwHaiESIABBmANqIRggAEH4AGohGSAAQZ/6A2ohGiAAQdAHaiEbIABBkOIDaiEcIB+aITBBfyEHA0AgHCATQQd0aiIOKAIAIgJBF00EQCAbIAJBuBJsaiIDQQE6AAAgDisDQCEhQQAhDEEAIQRBACEJIwBB8MIAayIGJAAgDkEIaiILKwMIISACQAJ/QQEgCygCACICIAMoAuARRw0AGkEBICAgAysD6BFiDQAaIAsrAxggAysD8BFhBEAgISADKwP4EWENAgsgCysDGCAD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CykDIDcD4AIgBiALKQMYNwPYAiAGIAspAwg3A8gCIAYgCykDADcDwAJBACEIIAZBADYC6AIgBkKAgICAgICAlEA3A9ACIAZCADcDCCAGQoCAgICAgID4PzcDACAGQgA3AxAgBkIANwMYIAZCADcDICAGQgA3AzAgBkKAgICAgICA+D83AyggBkIANwM4IAZCADcDQCAGQgA3A0ggBkIANwNYIAZCgICAgICAgPg/NwNQIAZCADcDYCAGQgA3A2ggBkIANwNwIAZCADcDgAEgBkKAgICAgICA+D83A3ggBkIANwOIASAGQgA3A5ABIAZCADcDmAEgBkIANwOoASAGQoCAgICAgID4PzcDoAEgBkIANwOwASAGQgA3A7gBIAZCADcDwAEgBkKAgICAgICA+D83A8gBIAZCADcD0AEgBkIANwPYASAGQgA3A+ABIAZCADcD6AEgBkKAgICAgICA+D83A/ABIAZCADcD+AEgBkIANwOAAiAGQgA3A4gCIAZCADcDkAIgBkKAgICAgICA+D83A5gCIAZCADcDoAIgBkIANwOoAiAGQgA3A7ACIAZCADcDuAIgCygCAEECRwRAIAZBwAJqIAArAwggBkECEJQBIQgLRAAAAAAAACRARDMzMzMzM9O/ENwBISwgCysDGCEgIAAoAiAhAiADQX82AoQSIAMgAjYCgBIgAkEATA0AICxEexSuR+F6hD8gIER9PzVeukkJQKIiICAgRHsUrkfheoQ/YxsiLaIhLiALKAIAIQJBACEKA0ACQAJAIAJBAkcEQEQAAAAAAAA0QCEqIAhBAEwEQEQAAAAAAADwPyEjDAILIAq4RBgtRFT7IRlAoiEmRAAAAAAAAPA/ISNBACEFA0AgJiAAKAIct6MiIBDSASEhICAQ2AEhHyAgICCgIiQQ0gEhICAkENgBISQgIyAhIAYgBUEobGoiAisDGCIlokQAAAAAAADwP6AgICACKwMgIimioCIoICiiIB8gJaIgJCApoqAiJSAloqAiJUQAAAAAAAAAAGQEfCACKwMAICEgAisDCCIioqAgICACKwMQIiGioCIgICCiIB8gIqIgJCAhoqAiICAgoqCfICWfowVEAAAAAAAAAAALoiEjIAVBAWoiBSAIRw0AC0QAAAAAAAAowCEgICNEAAAAAAAAAABkDQEMAgtEAAAAAAAA8D8gACsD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CCABQgA3A7AIIAFCADcDuAggAUIANwPACCABQgA3A9AIIAFCgICAgICAgPg/NwPICCABQgA3A9gIIAFCADcD4AggAUIANwPoCCABQgA3A/gIIAFCgICAgICAgPg/NwPwCCABQgA3A4AJIAFCADcDiAkgAUIANwOQCSABQgA3A6AJIAFCgICAgICAgPg/NwOYCSABQgA3A6gJIAFCADcDsAkgAUIANwO4CSABQgA3A8gJIAFCgICAgICAgPg/NwPACSABQgA3A9AJIAFCADcD2AkgAUIANwPgCSABQoCAgICAgID4PzcD6AkgAUIANwPwCSABQgA3A/gJIAFCADcDgAogAUIANwOICiABQoCAgICAgID4PzcDkAogAUIANwOYCiABQgA3A6AKIAFCADcDqAogAUIANwOwCiABQoCAgICAgID4PzcDuAogAUIANwPACiABQgA3A8gKIAFCADcD0AogAUIANwPYCiABIAFB7ApqNgKcCCABIAFB6ApqNgKYCCABIAFB5ApqNgKUCCABIAFBoAhqNgKQCCABIAA2AowIIAAoApDrBSICIAAoApTrBSIERwRAIABBEGohAANAIAAgAigCAEGQH2xqIgMtADRBAUYEQCABQYwIaiADEFULIAJBBGoiAiAERw0ACwtBACEDA0AgBSABIANBAnRqIgIqAgC7IgVEje21oPfGsD4gBUSN7bWg98awPmQboCACKgIEuyIFRI3ttaD3xrA+IAVEje21oPfGsD5kG6AgAioCCLsiBUSN7bWg98awPiAFRI3ttaD3xrA+ZBugIAIqAgy7IgVEje21oPfGsD4gBUSN7bWg98awPmQboCEFIANBBGoiA0GAAUcNAAsgBUQAAAAAAACAP6IQ1gEhBSABQfAKaiQAIAVEAAAAAAAANMCiIgVEAAAAAAAAQsAgBUQAAAAAAABCwGQbIgVEAAAAAAAAQkAgBUQAAAAAAABCQGMbC6cBAQF/IwBBEGsiAiQAIAAoAgAgACgCBEYEQCACQgA3AwggAEGAECACQQhqEB4gAkIANwMIIABBDGpBgAggAkEIahAeIAJBgIDoo3w2AgggAEEYakGACCACQQhqEAcLAkAgAUUNACAAKAIsIAAoAjBHDQAgAkIANwMIIABBLGpBgMAAIAJBCGoQHiACQgA3AwggAEE4akGAICACQQhqEB4LIAJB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IgIrAyAhHSACKwMYIRUgAisDECEZIAIrAwghGiACKwMAIR8gASgCCCICKwMgISIgAisDGCEjIAIrAxAhJCACKwMIISUgAisDACEmIAEoAgQiAisDICEnIAIrAxghKCACKwMQISkgAisDCCEqIAIrAwAhKyABKAIAIgIrAyAhLCACKwMYIS0gAisDECEuIAIrAwghLyACKwMAITADQCAMIRAgCiERIAkhFyAIIQ8gByEWIAMgAEEDdGoiAiACKwMAIgkgMKIgDaAiByAroiAgoCIIICaiIB6gIiEgH6IgG6AiCyAcoiAYoCIYOQMAIAkgLqIgByAsoqEhDCAQIAkgL6IgByAtoqGgIQ0gByApoiAIICeioSEKIBEgByAqoiAIICiioaAhICAIICSiICEgIqKhIQkgFyAIICWiICEgI6KhoCEeICEgGaIgCyAdoqEhCCAPICEgGqIgCyAVoqGgIRsgCyASoiAYIBOioSEHIBYgCyAUoiAYIA6ioaAhGCAAQQFqIgAgBUcNAAsLIH4gDDkDCCB+IA05AwAgfSAKOQMIIH0gIDkDACB8IAk5AwggfCAeOQMAIAYgCDkDCCAGIBs5AwAgBCAHOQMIIAQgGDkDAA8LQQAhACACKAIUIgQrAwghByAEKwMAIQsgAigCECIGKwMIIQggBisDACENIAIoAgwifCsDCCEJIHwrAwAhEyACKAIIIn0rAwghCiB9KwMAIQ4gAigCBCJ+KwMIIQwgfisDACESIAIoAgAifysDCCEQIH8rAwAhFCAFQQBKBEAgASgCFCICKwMgIRwgAisDGCEdIAIrAxAhFSACKwMIIRkgAisDACEaIAEoAhAiAisDICEfIAIrAxghIiACKwMQISMgAisDCCEkIAIrAwAhJSABKAIMIgIrAyAhJiACKwMYIScgAisDECEoIAIrAwghKSACKwMAISogASgCCCICKwMgISsgAisDGCEsIAIrAxAhLSACKwMIIS4gAisDACEvIAEoAgQiAisDICEwIAIrAxghMSACKwMQITIgAisDCCEzIAIrAwAhNCABKAIAIgIrAyAhNSACKwMYITYgAisDECE3IAIrAwghOCACKwMAITkDQCAQIREgDCEXIAohDyAJIRYgCCEYIAchISADIABBA3RqIgIgAisDACIJIDmiIBSgIgcgNKIgEqAiCCAvoiAOoCIbICqiIBOgIh4gJaIgDaAiICAaoiALoCILOQMAIAkgN6IgByA1oqEhECARIAkgOKIgByA2oqGgIRQgByAyoiAIIDCioSEMIBcgByAzoiAIIDGioaAhEiAIIC2iIBsgK6KhIQogDyAIIC6iIBsgLKKhoCEOIBsgKKIgHiAmoqEhCSAWIBsgKaIgHiAnoqGgIRMgHiAjoiAgIB+ioSEIIBggHiAkoiAgICKioaAhDSAgIBWiIAsgHKKhIQcgISAgIBmiIAsgHaKhoCELIABBAWoiACAFRw0ACwsgfyAQOQMIIH8gFDkDACB+IAw5AwggfiASOQMAIH0gCjkDCCB9IA45AwAgfCAJOQMIIHwgEzkDACAGIAg5AwggBiANOQMAIAQgBzkDCCAEIAs5AwAPC0EAIQQgAigCGCIGKwMIIQcgBisDACEeIAIoAhQifCsDCCEIIHwrAwAhDiACKAIQIn0rAwghCSB9KwMAIRIgAigCDCJ+KwMIIQogfisDACEUIAIoAggifysDCCEMIH8rAwAhHCACKAIEIoABKwMIIRAggAErAwAhHSACKAIAIgArAwghESAAKwMAIRUgBUEASgRAIAEoAhgiACsDICEZIAArAxghGiAAKwMQIR8gACsDCCEiIAArAwAhIyABKAIUIgArAyAhJCAAKwMYISUgACsDECEmIAArAwghJyAAKwMAISggASgCECIAKwMgISkgACsDGCEqIAArAxAhKyAAKwMIISwgACsDACEtIAEoAgwiACsDICEuIAArAxghLyAAKwMQITAgACsDCCExIAArAwAhMiABKAIIIgArAyAhMyAAKwMYITQgACsDECE1IAArAwghNiAAKwMAITcgASgCBCIAKwMgITggACsDGCE5IAArAxAhOiAAKwMIITsgACsDACE8IAEoAgAiASsDICE9IAErAxghPiABKwMQIT8gASsDCCFAIAErAwAhQQNAIBEhFyAQIQ8gDCEWIAohGCAJISEgCCELIAchGyADIARBA3RqIgEgASsDACIKIEGiIBWgIgcgPKIgHaAiCCA3oiAcoCIJIDKiIBSgIiAgLaIgEqAiDSAooiAOoCITICOiIB6gIh45AwAgCiA/oiAHID2ioSERIBcgCiBAoiAHID6ioaAhFSAHIDqiIAggOKKhIRAgDyAHIDuiIAggOaKhoCEdIAggNaIgCSAzoqEhDCAWIAggNqIgCSA0oqGgIRwgCSAwoiAgIC6ioSEKIBggCSAxoiAgIC+ioaAhFCAgICuiIA0gKaKhIQkgISAgICyiIA0gKqKhoCESIA0gJqIgEyAkoqEhCCALIA0gJ6IgEyAloqGgIQ4gEyAfoiAeIBmioSEHIBsgEyAioiAeIBqioaAhHiAEQQFqIgQgBUcNAAsLIAIoAgAiBCAROQMIIAQgFTkDACCAASAQOQMIIIABIB05AwAgfyAMOQMIIH8gHDkDACB+IAo5AwggfiAUOQMAIH0gCTkDCCB9IBI5AwAgfCAIOQMIIHwgDjkDACAGIAc5AwggBiAeOQMADwtBACEEIAIoAhwiBisDCCEHIAYrAwAhDSACKAIYInwrAwghCCB8KwMAIRwgAigCFCJ9KwMIIQkgfSsDACEdIAIoAhAifisDCCEKIH4rAwAhFSACKAIMIn8rAwghDCB/KwMAIRkgAigCCCKAASsDCCEQIIABKwMAIRogAigCBCIAKwMIIREgACsDACEfIAIoAgAiACsDCCEXIAArAwAhIiAFQQBKBEAgASgCHCIAKwMgISMgACsDGCEkIAArAxAhJSAAKwMIISYgACsDACEnIAEoAhgiACsDICEoIAArAxghKSAAKwMQISogACsDCCErIAArAwAhLCABKAIUIgArAyAhLSAAKwMYIS4gACsDECEvIAArAwghMCAAKwMAITEgASgCECIAKwMgITIgACsDGCEzIAArAxAhNCAAKwMIITUgACsDACE2IAEoAgwiACsDICE3IAArAxghOCAAKwMQITkgACsDCCE6IAArAwAhOyABKAIIIgArAyAhPCAAKwMYIT0gACsDECE+IAArAwghPyAAKwMAIUAgASgCBCIAKwMgIUEgACsDGCFCIAArAxAhQyAAKwMIIUQgACsDACFFIAEoAgAiASsDICFGIAErAxghRyABKwMQIUggASsDCCFJIAErAwAhSgNAIBchDyARIRYgECEYIAwhISAKIQsgCSEbIAghHiAHISAgAyAEQQN0aiIBIAErAwAiCiBKoiAioCIHIEWiIB+gIgggQKIgGqAiCSA7oiAZoCITIDaiIBWgIg4gMaIgHaAiEiAsoiAcoCIUICeiIA2gIg05AwAgCiBIoiAHIEaioSEXIA8gCiBJoiAHIEeioaAhIiAHIEOiIAggQaKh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AiAAKwOwB2INACAEKwPYAiAAKwO4B2INACAEKwPgAiAAKwPAB2INAAJAIAAoAhQiAUEATA0AIAFBKGwiAUUNACAAQRhqIABB2AJqIAH8CgAACyAAQQA6AJkHDAELIARCADcDCCAEQoCAgICAgID4PzcDACAEQgA3AxAgBEIANwMYIARCADcDICAEQgA3AzAgBEKAgICAgICA+D83AyggBEIANwM4IARCADcDQCAEQgA3A0ggBEIANwNYIARCgICAgICAgPg/NwNQIARCADcDYCAEQgA3A2ggBEIANwNwIARCADcDgAEgBEKAgICAgICA+D83A3ggBEIANwOIASAEQgA3A5ABIARCADcDmAEgBEIANwOoASAEQoCAgICAgID4PzcDoAEgBEIANwOwASAEQgA3A7gBIARCADcDwAEgBEKAgICAgICA+D83A8gBIARCADcD0AEgBEIANwPYASAEQgA3A+ABIARCADcD6AEgBEKAgICAgICA+D83A/ABIARCADcD+AEgBEIANwOAAiAEQgA3A4gCIARCADcDkAIgBEKAgICAgICA+D83A5gCIARCADcDoAIgBEIANwOoAiAEQgA3A7ACIARCADcDuAIgACAEQcACaiACIAQgAxCUASIGNgIUIABBoAdqIgEgBCkA5QI3ACUgASAEKQPgAjcDICABIAQpA9gCNwMYIAEgBCkD0AI3AxAgASAEKQPIAjcDCCABIAQpA8ACNwMAIAAgAzYC0AcgAC0AmAdFBEACQCAGQQBMDQAgAEEYaiEIIABB2AJqIQkgBkEBRwRAIAZBAXEhCiAGQf7///8HcSELQQAhBgNAIAkgBUEobCIHaiIDIAQgB2oiASkDIDcDICADIAEpAxg3AxggAyABKQMQNwMQIAMgASkDCDcDCCADIAEpAwA3AwAgByAIaiIDIAEpAyA3AyAgAyABKQMYNwMYIAMgASkDEDcDECADIAEpAwg3AwggAyABKQMANwMAIAkgBUEBckEobCIHaiIDIAQgB2oiASkDIDcDICADIAEpAxg3AxggAyABKQMQNwMQIAMgASkDCDcDCCADIAEpAwA3AwAgByAIaiIDIAEpAyA3AyAgAyABKQMYNwMYIAMgASkDEDcDECADIAEpAwg3AwggAyABKQMANwMAIAVBAmohBSAGQQJqIgYgC0cNAAsgCkUNAQsgCSAFQShsIgVqIgMgBCAFaiIBKQMgNwMgIAMgASkDGDcDGCADIAEpAxA3AxAgAyABKQMINwMIIAMgASkDADcDACAFIAhqIgMgASkDIDcDICADIAEpAxg3AxggAyABKQMQNwMQIAMgASkDCDcDCCADIAEpAwA3AwALIABBATsBmAcMAQsgAEEAOgCZByAGQQBMDQAgAEEYaiEIIABB2AJqIQkDQCAIIAVBKGwiB2oiAyAHIAlqIgEpAyA3AyAgAyABKQMYNwMYIAMgASkDEDcDECADIAEpAwg3AwggAyABKQMANwMAAkACQCAEIAdqIgMrAwAgASsDAGINACADKwMIIAErAwhiDQAgAysDECABKwMQYg0AIAMrAxggASsDGGINACADKwMgIAErAyBhDQELIABBAToAmQcLIAEgAykDIDcDICABIAMpAxg3AxggASADKQMQNwMQIAEgAykDCDcDCCABIAMpAwA3AwAgBUEBaiIFIAZHDQALCyAEQfACaiQAC54DAwR8AX4CfyABKwMgIQUCQAJAIAAoAgQiCg4HAAEBAQEBAAELIAAoAgxBBmy3IQULIAEpAyghCSABKwMYIQYgASsDECEHIAErAwghCCABKAIEIQsCQAJAIARFDQAgAC0AAEEBcUUNACAALQCYB0EBcUUNACADIAAoAtAHRg0BCyAAIAEgAiADEKsBIABBhAhqIAlCIIg8AAAgACAJPgKACCAAQQA6AIgIIAAgBTkD+AcgACAGOQPwByAAIAc5A+gHIAAgCDkD4AcgACALNgLcByAAIAo2AtgHDwsCQCAALQCICA0AIAogACgCoAdHDQAgCCAAKwOoB2INACAHIAArA7AHYg0AIAYgACsDuAdiDQAgBSAAKwPAB2INAAJAIAAoAhQiAUEATA0AIAFBKGwiAUUNACAAQRhqIABB2AJqIAH8CgAACyAAIAk+AoAIIAAgBTkD+AcgACAGOQPwByAAIAc5A+gHIAAgCDkD4AcgACALNgLcByAAIAo2AtgHIABBADoAmQcgAEGECGogCUIgiDwAAA8LIABBAToAiAgL8QsCB3wBfyAAIAM5A2AgACACQeAA/AoAACABKwMIIQUCQAJAIAEoAgAiCyAAKAKsAUcNACAFIAArA7ABYg0AIAErAxggACsDuAFiDQAgAyAAKwPAAWENAQsgACAFOQOwASAAIAs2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AkcNACABLQCJH0EBcQ0AIAEoAswIIgdBCEsNAkEBIAd0QaYCcUUNAiAAIAtqQdH3B2otAAANBSAAIAgQtQENBQwBCyAAIAtqQdD3B2oiCy0AAA0EIAstAAENBCALLQACDQQgACAIELUBDQQLIAAtALn6Bw0DIAEoAtgQQQBMDQELIAogDUGJCPwKAAAgAUIANwPQCCABQQI2AswIIAFBADoAyAggAUIANwPYCCABQgA3A+gIIAFCgICAgICAgPg/NwPgCCABQgA3A/AIIAFCADcD+AggAUIANwOACSABQgA3A5AJIAFCgICAgICAgPg/NwOICSABQgA3A5gJIAFCADcDoAkgAUIANwOoCSABQgA3A7gJIAFCgICAgICAgPg/NwOwCSABQgA3A8AJIAFCADcDyAkgAUIANwPQCSABQgA3A+AJIAFCgICAgICAgPg/NwPYCSABQgA3A+gJIAFCADcD8AkgAUIANwP4CSABQoCAgICAgID4PzcDgAogAUIANwOICiABQgA3A5AKIAFCADcDmAogAUIANwOgCiABQoCAgICAgID4PzcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDwAogAUIANwPICiABQoCAgICAgID4PzcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD6AogAUIANwPwCiABQgA3A4ALIAFCgICAgICAgPg/NwP4CiABQgA3A4gLIAFCADcDkAsgAUIANwOYCyABQgA3A6gLIAFCgICAgICAgPg/NwOgCyABQgA3A7ALIAFCADcDuAsgAUIANwPACyABQgA3A9ALIAFCgICAgICAgPg/NwPICyABQgA3A9gLIAFCADcD4AsgAUIANwPoCyABQgA3A/gLIAFCgICAgICAgPg/NwPwCyABQgA3A4AMIAFCADcDiAwgAUIANwOQDCABQoCAgICAgID4PzcDmAwgAUIANwO4DCABQgA3A7AMIAFCADcDqAwgAUIANwOgDCABQoCAgICAgID4PzcDwAwgAUIANwPgDCABQgA3A9gMIAFCADcD0AwgAUIANwPIDCABQoCAgICAgID4PzcD6AwgAUIANwOIDSABQgA3A4ANIAFCADcD+AwgAUIANwPwDCABQoCAgICAgID4PzcDkA0gAUIANwOwDSABQgA3A6gNIAFCADcDoA0gAUIANwOYDSABQoCAgICAgID4PzcDuA0gAUHADWpBAEGiAvwLACABQQA2AtgQIAFBADoA0BAgAUEBOgDMECABQQA2AsgQIAFCgICAgICAgJzAADcDwBAgAUKAgICAgICA+D83A7gQIAFCADcDsBAgAUKAgICAgIDQx8AANwOoECABQQI2AqAQIAFBAjYCmBAgAUEBOgCUECABQQA2ApAQIAFCgICAgICAgJzAADcDiBAgAUKAgICAgICA+D83A4AQIAFCADcD+A8gAUKAgICAgIDQx8AANwPwDyABQQI2AugPCyABQQE6APASQQAPCyABLQDwEkEBRw0BIAEtAIkfQQFHDQEgARCIASABQQA6APASDAELIAEtAPASQQFHDQAgARCIASABQQA6APASCyABKALYEEEATARAIAAgASAKIA9BAXEgDEEBcSACIAMgBCAFQQAQvQFBAQ8LIAAoAqjIByEHIAAoApzIByEJIARBA3QiC0UiCEUEQCAJIAIgC/wKAAALIAhFBEAgByADIAv8CgAAC0EAIQsgACABIAogD0EBcSAMQQFxIAIgAyAEIAVBABC9ASAAIAEgDSATIA5BAXEgCSAHIAQgBUEAEL0BIAEoAtgQIQwgBEEASgRAA0ACQCAMQQBKBEAgAiALQQN0Ig9qIgggCSAPaisDAEQAAAAAAADwPyAMuCAAKAIIt6OhIhSiIAgrAwBEAAAAAAAA8D8gFKEiFaKgOQMAIAMgD2oiCCAIKwMAIBWiIBQgByAPaisDAKKgOQMAIAEgDEEBayIMNgLYEAwBCyACIAtBA3QiD2ogCSAPaisDADkDACADIA9qIAcgD2orAwA5AwALIAtBAWoiCyAERw0ACwsgDAR/QQEFIAogDUGJCPwKAAAgAUIANwPQCCABQQI2AswIIAFBADoAyAggAUIANwPYCCABQgA3A+gIIAFCgICAgICAgPg/NwPgCCABQgA3A/AIIAFCADcD+AggAUIANwOACSABQgA3A5AJIAFCgICAgICAgPg/NwOICSABQgA3A5gJIAFCADcDoAkgAUIANwOoCSABQgA3A7gJIAFCgICAgICAgPg/NwOwCSABQgA3A8AJIAFCADcDyAkgAUIANwPQCSABQgA3A+AJIAFCgICAgICAgPg/NwPYCSABQgA3A+gJIAFCADcD8AkgAUIANwP4CSABQoCAgICAgID4PzcDgAogAUIANwOICiABQgA3A5AKIAFCADcDmAogAUIANwOgCiABQoCAgICAgID4PzcDqAogAUIANwOwCiABQgA3A7gKIAFCADcDwAogAUIANwPICiABQoCAgICAgID4PzcD0AogAUIANwPYCiABQgA3A+AKIAFCADcD6AogAUIANwPwCiABQgA3A4ALIAFCgICAgICAgPg/NwP4CiABQgA3A4gLIAFCADcDkAsgAUIANwOYCyABQgA3A6gLIAFCgICAgICAgPg/NwOgCyABQgA3A7ALIAFCADcDuAsgAUIANwPACyABQgA3A9ALIAFCgICAgICAgPg/NwPICyABQgA3A9gLIAFCADcD4AsgAUIANwPoCyABQgA3A/gLIAFCgICAgICAgPg/NwPwCyABQgA3A4AMIAFCADcDiAwgAUIANwOQDCABQoCAgICAgID4PzcDmAwgAUIANwO4DCABQgA3A7AMIAFCADcDqAwgAUIANwOgDCABQoCAgICAgID4PzcDwAwgAUIANwPgDCABQgA3A9gMIAFCADcD0AwgAUIANwPIDCABQoCAgICAgID4PzcD6AwgAUIANwOIDSABQgA3A4ANIAFCADcD+AwgAUIANwPwDCABQoCAgICAgID4PzcDkA0gAUIANwOwDSABQgA3A6gNIAFCADcDoA0gAUIANwOYDSABQoCAgICAgID4PzcDuA0gAUHADWpBAEGiAvwLACABQQA6ANAQIAFBAToAzBAgAUEANgLIECABQoCAgICAgICcwAA3A8AQIAFCgICAgICAgPg/NwO4ECABQgA3A7AQIAFCgICAgICA0MfAADcDqBAgAUECNgKgECABQQI2ApgQIAFBAToAlBAgAUEANgKQECABQoCAgICAgICcwAA3A4gQIAFCgICAgICAgPg/NwOAECABQgA3A/gPIAFCgICAgICA0MfAADcD8A8gAUECNgLoD0EBCwvfFwMNfxR8An4jAEEwayIOJAACQAJAIAAtAIX7B0EBRgRAIAItAABBAXENAQsMAQsgASAAa0EQa0GQH20iDEEPbCELAkACQCAAKALsuglBAkcNACABLQCJH0EBcQ0AIAIoAgQiDUEISw0CQQEgDXRBpgJxRQ0CIAAgC2pB0fcHai0AAARAQQEhCgwDC0EBIQogACAMELUBRQ0BDAILQQEhCiAAIAtqQdD3B2oiCy0AAA0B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DCAMKwMAIAAgCmorAwAiHyAAIAtqKwMAIiCiIAAgBWorAwAiISAAIAhqKwMAIiKioaA5AwAgACAUaiIAICAgIaIgHyAioqAgACsDAKA5AwAgB0EBaiIHIAZHDQALIAEoAiQgCWohCCABKAIYIAlqIQtBACEFA0AgESAFQQN0IgBqIgogCisDACAAIAtqKwMAIh8gACAQaisDACIgoiAAIAhqKwMAIiEgACAPaisDACIioqGgOQMAIAAgE2oiACAgICGiIB8gIqKgIAArAwCgOQMAIAVBAWoiBSAGRw0ACwwBCyAORQRAIAEoAiQgCWohFiABKAIYIAlqIRdBACEHA0AgEiAHQQN0IgBqIgwgDCsDACAAIApqKwMAIh8gACALaisDACIgoiAAIAVqKwMAIiEgACAIaisDACIioqEgACAXaisDACIjIAAgEGorAwAiJKIgACAWaisDACIlIAAgD2orAwAiJqKhoKA5AwAgACAUaiIAIAArAwAgICAhoiAfICKioCAkICWiICMgJqKgoKA5AwAgB0EBaiIHIAZHDQALCyAODQAgASgCVCAJaiEHIAEoAkggCWohDCABKAI8IAlqIRYgASgCMCAJaiEXQQAhBQNAIBEgBUEDdCIAaiIKIAorAwAgACAXaisDACIfIAAgC2orAwAiIKIgACAWaisDACIhIAAgCGorAwAiIqKhIAAgDGorAwAiIyAAIBBqKwMAIiSiIAAgB2orAwAiJSAAIA9qKwMAIiaioaCgOQMAIAAgE2oiACAAKwMAICAgIaIgHyAioqAgJCAloiAjICaioKCgOQMAIAVBAWoiBSAGRw0ACwsgDUEBaiINIARHDQALCwunAgECfyAAKAIIIgUgACgCACIEa0EDdSADTwRAIAAoAgQgBGsiBUEDdSADSQRAIAUEQCAEIAEgBfwKAAALIAAoAgQhAyACIAEgBWoiAWsiBARAIAMgASAE/AoAAAsgACADIARqNgIEDwsgAiABayIDBEAgBCABIAP8CgAACyAAIAMgBGo2AgQPCyAEBEAgACAENgIEIAQQ7AEgAEEANgIIIABCADcCAEEAIQULAkAgA0GAgICAAk8NAEH/////ASAFQQJ1IgQgAyADIARJGyAFQfj///8HTxsiA0GAgICAAk8NACAAIANBA3QiBBDrASIDNgIEIAAgAzYCACAAIAMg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AQsgBUGAgMD/B08EQCAAIAChIQAMAQsgACAGENMBIQUgBisDACEBAkACQAJAAkAgBUEDcUEBaw4DAQIDAAsCQCABvUKAgICAgICA4P8Ag0L/////////nz5WDQAgAfwCDQAgASEADAQLIAEgASABIAGiIgCiIgJESVVVVVVVxT+iIAAgBisDCCIDRAAAAAAAAOA/oiACIAAgACAAIABEfNXPWjrZ5T2iROucK4rm5Vq+oKJEff6xV+Mdxz6gokTVYcEZoAEqv6CiRKb4EBEREYE/oKKhoiADoaChIQAMAwsgBisDCCECIAG9QiCIp0H/////B3EiBUH////xA00EQEQAAAAAAADwPyEAIAH8AkUNAwsgASABoiIAIAAgACAAIAAgAETUOIi+6fqovaJExLG0vZ7uIT6gokStUpyAT36SvqCiRJAVyxmgAfo+oKJEd1HBFmzBVr+gokRMVVVVVVWlP6CiIQMgBUGy5sz+A00EQCAAIAOiIAEgAqKhIABEAAAAAAAA4L+ioEQAAAAAAADwP6AhAAwDC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAAgA6IgASACoqEgAEQAAAAAAADgP6IgBKGhoCEADAILIAH8AkUgAb1CgICAgICAgOD/AINC/////////58+WHEEfCABBSABIAEgASABoiIAoiICRElVVVVVVcU/oiAAIAYrAwgiA0QAAAAAAADgP6IgAiAAIAAgACAARHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoQuaIQAMAQsgBisDCCECAnwgAb1CIIinQf////8HcSIFQf////EDTQRARAAAAAAAAPA/IAH8AkUNARoLIAEgAaIiACAAIAAgACAAIABE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6gokSQFcsZoAH6PqCiRHdRwRZswVa/oKJETFVVVVVVpT+goiEDIAVBsubM/gNNBEAgACADoiABIAKioSAARAAAAAAAAOC/oqBEAAAAAAAA8D+gDAELRAAAAAAAAPA/RAAAAAAAANI/IAVBgICAAWutQiCGvyAFQYCApP8DSxsiBKEgACADoiABIAKioSAARAAAAAAAAOA/oiAEoaGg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BUEwayICQQpJDQALIAELtAQAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAUEJaw4SAAECBQMEBgcICQoLDA0ODxAREgsgAiACKAIAIgFBBGo2AgAgACABKAIANgIADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABMgEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMwEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMAAANwMADwsgAiACKAIAIgFBBGo2AgAgACABMQAANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKwMAOQMADwsgACACEPoBCwuIAQICfwF+IABCgICAgBBaBEADQCABQQFrIgEgACIEIABCCoAiAEIKfn2nQTByOgAAIARC/////58BVg0ACwsgAKchAiAAQgpaBEADQCABQQFrIgEgAiIDIAJBCm4iAkEKbGtBMHI6AAAgA0HjAEsNAAsLIAIEQCABQQFrIgEgAkEwcjoAAAsgAQt0AQF/IwBBgAJrIgUkAAJAIAIgA0wNACAEQYDABHENACACIANrIgNBgAIgA0GAAkkiAhsiBARAIAUgASAE/AsACyACRQRAA0AgACAFQYACEPQBIANBgAJrIgNB/wFLDQALCyAAIAUgAxD0AQsgBUGAAmokAAvoFwMRfwF8A34jAEGwBGsiDCQAIAxBADYCrAQCQCABvSIZQgBTBEBBASEQQaAIIRMgAZoiAb0hGQwBCyAEQYAQcQRAQQEhEEGjCCETDAELQaYIQaEIIARBAXEiEBshEyAQRSEXCwJAIBlCgICAgICAgPj/AINCgICAgICAgPj/AFEEQCAAQSAgAiAQQQNqIgYgBEH//3txEPgBIAAgEyAQEPQBIABB1QpB8AwgBUEgcSIHG0GaC0H0DCAHGyABIAFiG0EDEPQBIABBICACIAYgBEGAwABzEPgBIAIgBiACIAZKGyEKDAELIAxBkARqIRICQAJ/AkAgASAMQawEahDyASIBIAGgIgFEAAAAAAAAAABiBEAgDCAMKAKsBCIGQQFrNgKsBCAFQSByIhVB4QBHDQEMAwsgBUEgciIVQeEARg0CIAwoAqwEIRRBBiADIANBAEgbDAELIAwgBkEdayIUNgKsBCABRAAAAAAAALBBoiEBQQYgAyADQQBIGwshCyAMQegDQQAgFEEAThtqIhEhBwNAIAcgAfwDIgY2AgAgB0EEaiEHIAEgBrihRAAAAABlzc1BoiIBRAAAAAAAAAAAYg0ACwJAIBRBAEwEQCAUIQggESEJIAchBgwBCyARIQkgFCEIA0BBHSAIIAhBHU8bIQgCQCAHQQRrIgYgCUkNACAIrSEbQgAhGQNAIAYgBjUCACAbhiAZfCIaIBpCgJTr3AOAIhlCgJTr3AN+fT4CACAGQQRrIgYgCU8NAAsgGkKAlOvcA1QNACAJQQRrIgkgGT4CAAsDQCAJIAciBkkEQCAGQQRrIgcoAgBFDQELCyAMIAwoAqwEIAhrIgg2AqwEIAYhByAIQQBKDQALCyAIQQBIBEAgC0EZakEJbkEBaiEOIBVB5gBGIRYDQEEJQQAgCGsiByAHQQlPGyEKAkAgBiAJTQRAQQBBBCAJKAIAGyEHDAELQYCU69wDIAp2IQ1BfyAKdEF/cyEPQQAhCCAJIQcDQCAHIAcoAgAiAyAKdiAIajYCACADIA9xIA1sIQggB0EEaiIHIAZJDQALQQBBBCAJKAIAGyEHIAhFDQAgBiAINgIAIAZBBGohBgsgDCAMKAKsBCAKaiIINgKsBCARIAcgCWoiCSAWGyIHIA5BAnRqIAYgBiAHa0ECdSAOShshBiAIQQBIDQALC0EAIQgCQCAGIAlNDQAgESAJa0ECdUEJbCEIQQohByAJKAIAIgNBCkkNAANAIAhBAWohCCADIAdBCmwiB08NAAsLIAsgCEEAIBVB5gBHG2sgFUHnAEYgC0EAR3FrIgcgBiARa0ECdUEJbEEJa0gEQCAMQYRgQexjIBRBAEgbaiAHQYDIAGoiA0EJbSINQQJ0aiEKQQohByADIA1BCWxrIgNBB0wEQANAIAdBCmwhByADQQFqIgNBCEcNAAsLAkAgCigCACIDIAMgB24iDiAHbGsiDUUgCkEEaiIPIAZGcQ0AAkAgDkEBcUUEQEQAAAAAAABAQyEBIAdBgJTr3ANHDQEgCSAKTw0BIApBBGstAABBAXFFDQELRAEAAAAAAEBDIQELRAAAAAAAAOA/RAAAAAAAAPA/RAAAAAAAAPg/IAYgD0YbRAAAAAAAAPg/IA0gB0EBdiIPRhsgDSAPSRshGAJAIBcNACATLQAAQS1HDQAgGJohGCABmiEBCyAKIAMgDWsiAzYCACABIBigIAFhDQAgCiADIAdqIgc2AgAgB0GAlOvcA08EQANAIApBADYCACAJIApBBGsiCksEQCAJQQRrIglBADYCAAsgCiAKKAIAQQFqIgc2AgAgB0H/k+vcA0sNAAsLIBEgCWtBAnVBCWwhCEEKIQcgCSgCACIDQQpJDQADQCAIQQFqIQggAyAHQQpsIgdPDQALCyAKQQRqIgcgBiAGIAdLGyEGCwNAIAYiByAJTSIDRQRAIAZBBGsiBigCAEUNAQsLAkAgFUHnAEcEQCAEQQhxIQ0MAQsgCEF/c0F/IAtBASALGyIGIAhKIAhBe0pxIgobIAZqIQtBf0F+IAobIAVqIQUgBEEIcSINDQBBdyEGAkAgAw0AIAdBBGsoAgAiCkUNAEEKIQNBACEGIApBCnANAANAIAYiDUEBaiEGIAogA0EKbCIDcEUNAAsgDUF/cyEGCyAHIBFrQQJ1QQlsIQMgBUFfcUHGAEYEQEEAIQ0gCyADIAZqQQlrIgZBACAGQQBKGyIGIAYgC0obIQsMAQtBACENIAsgAyAIaiAGakEJayIGQQAgBkEAShsiBiAGIAtKGyELC0F/IQogC0H9////B0H+////ByALIA1yIg8bSg0BIAsgD0EAR2pBAWohAwJAIAVBX3EiFkHGAEYEQCAIIANB/////wdzSg0DIAhBACAIQQBKGyEGDAELIBIgCCAIQR91IgZzIAZrrSASEPcBIgZrQQFMBEADQCAGQQFrIgZBMDoAACASIAZrQQJIDQALCyAGQQJrIg4gBToAACAGQQFrQS1BKyAIQQBIGzoAACASIA5rIgYgA0H/////B3NKDQILIAMgBmoiBiAQQf////8Hc0oNASAAQSAgAiAGIBBqIgUgBBD4ASAAIBMgEBD0ASAAQTAgAiAFIARBgIAEcxD4AQJAAkACQCAWQcYARgRAIAxBkARqQQlyIQggESAJIAkgEUsbIgMhCQNAIAk1AgAgCBD3ASEGAkAgAyAJRwRAIAYgDEGQBGpNDQEDQCAGQQFrIgZBMDoAACAGIAxBkARqSw0ACwwBCyAGIAhHDQAgBkEBayIGQTA6AAALIAAgBiAIIAZrEPQBIAlBBGoiCSARTQ0ACyAPBEAgAEG3DkEBEPQBCyAHIAlNDQEgC0EATA0BA0AgCTUCACAIEPcBIgYgDEGQBGpLBEADQCAGQQFrIgZBMDoAACAGIAxBkARqSw0ACwsgACAGQQkgCyALQQlOGxD0ASALQQlrIQYgCUEEaiIJIAdPDQMgC0EJSiEDIAYhCyADDQALDAILAkAgC0EASA0AIAcgCUEEaiAHIAlLGyEKIAxBkARqQQlyIQggCSEHA0AgCCAHNQIAIAgQ9wEiBkYEQCAGQQFrIgZBMDoAAAsCQCAHIAlHBEAgBiAMQZAEak0NAQNAIAZBAWsiBkEwOgAAIAYgDEGQBGpLDQALDAELIAAgBkEBEPQBIAZBAWohBiALIA1yRQ0AIABBtw5BARD0AQsgACAGIAggBmsiAyALIAMgC0gbEPQBIAsgA2shCyAHQQRqIgcgCk8NASALQQBODQALCyAAQTAgC0ESakESQQAQ+AEgACAOIBIgDmsQ9AEMAgsgCyEGCyAAQTAgBkEJakEJQQAQ+AELIABBICACIAUgBEGAwABzEPgBIAIgBSACIAVKGyEKDAELIBMgBUEadEEfdUEJcWohDwJAIANBDEsNACAPLQAAIQZEAAAAAAAA8D9BNCADQQJ0axDgASEYIAZBLUYEQCAYIAGaIBihoJohAQwBCyABIBigIBihIQELIBIgDCgCrAQiByAHQR91IgZzIAZrrSASEPcBIgZGBEAgBkEBayIGQTA6AAAgDCgCrAQhBwsgEEECciEOIAVBIHEhCSAGQQJrIg0gBUEPajoAACAGQQFrQS1BKyAHQQBIGzoAACAEQQhxRSADQQBMcSEIIAxBkARqIQcDQCAHIgYgAfwCIgdBoO4Bai0AACAJcjoAACABIAe3oUQAAAAAAAAwQKIhAQJAIAZBAWoiByAMQZAEamtBAUcNACABRAAAAAAAAAAAYSAIcQ0AIAZBLjoAASAGQQJqIQcLIAFEAAAAAAAAAABiDQALQX8hCiADQfv///8HIBAgEiANayIJamtKDQAgAEEgIAIgA0ECaiAHIAxBkARqayIGIAZBAmsgA0gbIAYgAxsiCCAJIA5qaiIHIAQQ+AEgACAPIA4Q9AEgAEEwIAIgByAEQYCABHMQ+AEgACAMQZAEaiAGEPQBIABBMCAIIAZrQQBBABD4ASAAIA0gCRD0ASAAQSAgAiAHIARBgMAAcxD4ASACIAcgAiAHShshCgsgDEGwBGokACAKC7kFAgZ+A38gASABKAIAQQdqQXhxIgFBEGo2AgAgACABKQMAIQIgASkDCCEGIwBBIGsiCSQAIAZC////////P4MhAwJ+IAZCMIhC//8BgyIEpyIIQYH4AGtB/Q9NBEAgA0IEhiACQjyIhCEDIAhBgPgAa60hBAJAIAJC//////////8PgyICQoGAgICAgICACFoEQCADQgF8IQMMAQsgAkKAgICAgICAgAhSDQAgA0IBgyADfCEDC0IAIAMgA0L/////////B1YiCBshAiAIrSAEfAwBCwJAIAIgA4RQDQAgBEL//wFSDQAgA0IEhiACQjyIhEKAgICAgICABIQhAkL/DwwBCyAIQf6HAUsEQEIAIQJC/w8MAQtBgPgAQYH4ACAEUCIKGyIAIAhrIgFB8ABKBEBCACECQgAMAQsgAyADQoCAgICAgMAAhCAKGyEDQQAhCiAAIAhHBEAgCUEQaiEKIAIhBCADIQUCQEGAASABayIIQcAAcQRAIAIgCEFAaq2GIQVCACEEDAELIAhFDQAgBSAIrSIHhiAEQcAAIAhrrYiEIQUgBCAHhiEECyAKIAQ3AwAgCiAFNwMIIAkpAxAgCSkDGIRCAFIhCgsCQCABQcAAcQRAIAMgAUFAaq2IIQJCACEDDAELIAFFDQAgA0HAACABa62GIAIgAa0iBIiEIQIgAyAEiCEDCyAJIAI3AwAgCSADNwMIIAkpAwhCBIYgCSkDACIDQjyIhCECAkAgCq0gA0L//////////w+DhCIDQoGAgICAgICACFoEQCACQgF8IQIMAQsgA0KAgICAgICAgAhSDQAgAkIBgyACfCECCyACQoCAgICAgIAIhSACIAJC/////////wdWIggbIQIgCK0LIQMgCUEgaiQAIAZCgICAgICAgICAf4MgA0I0hoQgAoS/OQMAC30BAn8jAEEQayIBJAAgAUEKOgAPAkACQCAAKAIQIgIEfyACBSAAEPABDQIgACgCEAsgACgCFCICRg0AIAAoAlBBCkYNACAAIAJBAWo2AhQgAkEKOgAADAELIAAgAUEPakEBIAAoAiQRBQBBAUcNACABLQAPGgsgAUEQaiQAC+IEAQN/IwBBEGsiAiQAIAIgATYCDEHA6gEoAgAhAiMAQdABayIDJAAgAyABNgLMASADQaABakEAQSj8CwAgAyADKALMATYCyAFBACAAIANByAFqIANB0ABqIANBoAFqEPMBQQBOBEAgAiACKAIAIgFBX3E2AgACQAJAAkAgAigCMEUEQCACQdAANgIwIAJBADYCHCACQgA3AxAgAigCLCEEIAIgAzYCLAwBCyACKAIQDQELIAIQ8AENAQsgAiAAIANByAFqIANB0ABqIANBoAFqEPMBGgsgAUEgcSEBIAQEQCACQQBBACACKAIkEQUAGiACQQA2AjAgAiAENgIsIAJBADYCHCACKAIUGiACQgA3AxALIAIgAigCACABcjYCAAsgA0HQAWokAAJAIAAiAUEDcQRAA0AgAS0AAEUNAiABQQFqIgFBA3ENAAsLA0AgASIEQQRqIQFBgIKECCAEKAIAIgNrIANyQYCBgoR4cUGAgYKEeEYNAAsDQCAEIgFBAWohBCABLQAADQALCyAAIAEgAGtqQQFrLQAAQQpHBEACQAJAIAIoAkwiAEEATgRAIABFDQFBsIICKAIAIABB/////wNxRw0BCwJAIAIoAlBBCkYNACACKAIUIgAgAigCEEYNACACIABBAWo2AhQgAEEKOgAADAILIAIQ+wEMAQsgAkHMAGoiASIAIAAoAgAiAEH/////AyAAGzYCAAJAAkAgAigCUEEKRg0AIAIoAhQiACACKAIQRg0AIAIgAEEBajYCFCAAQQo6AAAMAQsgAhD7AQsgASgCABogAUEANgIACwsACzQBAX8CQCAALQAABH9BAAUgAC0AASIBQQFHBEAgAUECcQ0CIABBAjoAAQsgAUEBRwsPCwALCgAgAEGBAjsAAAsEACAACwIACwcAIAAQ7AELdAEBfyACRQRAIAAoAgQgASgCBEYPCyAAIAFGBEBBAQ8LIAEoAgQiAi0AACEBAkAgACgCBCIDLQAAIgBFDQAgACABRw0AA0AgAi0AASEBIAMtAAEiAEUNASACQQFqIQIgA0EBaiEDIAAgAUYNAAsLIAAgAUYL2AQBBn8jAEHQAGsiBCQAAkACf0EBIAAoAgQgASgCBEYNABojAEFAaiIDJAAgASABKAIAIgVBCGsoAgAiCGohBgJAIAVBBGsoAgAiBygCBEHk7gEoAgBGBEBBACAGIAgbIQUMAQsgBiABIgVMBEAgA0IANwIUIANBADYCECADQeDuATYCDCADIAE2AgggAyAHNgIEIANCADcCHCADQgA3AiQgA0IANwIsIANBADYCPCADQoGAgICAgICAATcCNCAHIANBBGogBiAGQQFBACAHKAIAKAIUEQkAIAMoAhwNAQsgA0IANwIUIANBADYCECADQbDuATYCDCADIAE2AgggA0Hg7gE2AgQgA0IANwIcIANCADcCJCADQgA3AiwgA0IANwAzIANBADYCPCADQQE6ADsgByADQQRqIAZBAUEAIAcoAgAoAhgRBwBBACEFAkACQCADKAIoDgIAAQILIAMoAhhBACADKAIkQQFGG0EAIAMoAiBBAUYbQQAgAygCLEEBRhshBQwBCyADKAIcQQFHBEAgAygCLA0BIAMoAiBBAUcNASADKAIkQQFHDQELIAMoAhQhBQsgA0FAayQAQQAgBSIBRQ0AGiACKAIAIgVFDQEgBEEYakEAQTj8CwAgBEEBOgBLIARBfzYCICAEIAA2AhwgBCABNgIUIARBATYCRCABIARBFGogBUEBIAEoAgAoAhwRBAAgBCgCLCIBQQFGBEAgAiAEKAIkNgIACyABQQFGCyEFIARB0ABqJAAgBQ8LIARBgA02AgggBEHnAzYCBCAEQfQJNgIAAAt2AQF/IAAoAiQiA0UEQCAAIAI2AhggACABNgIQIABBATYCJCAAIAAoAjg2AhQPCwJAAkAgACgCFCAAKAI4Rw0AIAAoAhAgAUcNACAAKAIYQQJHDQEgACACNgIYDwsgAEEBOgA2IABBAjYCGCAAIANBAWo2AiQLCxwAIAAoAgQgASgCCCgCBEYEQCABIAIgAxCEAgsLNQAgACgCBCABKAIIKAIERgRAIAEgAiADEIQCDwsgACgCCCIAIAEgAiADIAAoAgAoAhwRBAALmgEAIABBAToANQJAIAIgACgCBEcNACAAQQE6ADQCQCAAKAIQIgJFBEAgAEEBNgIkIAAgAzYCGCAAIAE2AhAgA0EBRw0CIAAoAjBBAUYNAQwCCyABIAJGBEAgACgCGCICQQJGBEAgACADNgIYIAMhAgsgACgCMEEBRw0CIAJBAUYNAQwCCyAAIAAoAiRBAWo2AiQLIABBAToANgsLigIAAkAgACABKAIIIAQQggIEQCACIAEoAgRHDQEgASgCHEEBRg0BIAEgAzYCHA8LIAAgASgCACAEEIICBEACQCABKAIQIAJHBEAgAiABKAIURw0BCyADQQFHDQIgAUEBNgIgDwsgASADNgIgAkAgASgCLEEERg0AIAFBADsBNCAAKAIIIgAgASACIAJBASAEIAAoAgAoAhQRCQAgAS0ANUEBRgRAIAFBAzYCLCABLQA0RQ0BDAMLIAFBBDYCLAsgASACNgIUIAEgASgCKEEBajYCKCABKAIkQQFHDQEgASgCGEECRw0BIAFBAToANg8LIAAoAggiACABIAIgAyAEIAAoAgAoAhgRBwALC6YBAAJAIAAgASgCCCAEEIICBEAgAiABKAIERw0BIAEoAhxBAUYNASABIAM2AhwPCyAAIAEoAgAgBBCCAkUNAAJAIAEoAhAgAkcEQCACIAEoAhRHDQELIANBAUcNASABQQE2AiAPCyABIAI2AhQgASADNgIgIAEgASgCKEEBajYCKAJAIAEoAiRBAUcNACABKAIYQQJHDQAgAUEBOgA2CyABQQQ2AiwLCzkAIAAgASgCCCAFEIICBEAgASACIAMgBBCHAg8LIAAoAggiACABIAIgAyAEIAUgACgCACgCFBEJAAscACAAIAEoAgggBRCCAgRAIAEgAiADIAQQhwILCwYAIAAkAAsEACMACx8AQcyDAigCAEUEQEHQgwIgATYCAEHMgwIgADYCAAsLC51x+QMAQYAIC4EHeHkAdmVsb2NpdHkAZGVjYXkAbWl4AC0rICAgMFgweAAtMFgrMFggMFgtMHgrMHggMHgAbG93AHNsZXcAZW52AG91dABsb29wU3RhcnQAYW1vdW50AGNvdW50AHRyYW5zaWVudABoaXQAc2VnbWVudHMAc3RlcHMAZXhwcmVzc2lvbnMAc2VucwBnbG9iYWxzACVzOiVkOiAlcwBhZHNyAHZlY3RvcgBmbG9vcgBlbnZGb2xsb3dlcgBzaWRlY2hhaW5Gb2xsb3dlcgBwaXRjaEZvbGxvd2VyAHNoYXBlcgB0cmlnZ2VyAGJpcG9sYXIAYmFyAC9lbXNkay9lbXNjcmlwdGVuL3N5c3RlbS9saWIvbGliY3h4YWJpL3NyYy9wcml2YXRlX3R5cGVpbmZvLmNwcABvcABtYWNybwBsZm8AYnV0dG9uAHN1c3RhaW4AZ2FpbgBuYW4AdHJpZ0luAHJhbmRvbQBmYWxsAGxvY2sAYXR0YWNrAGtleXRyYWNrAHNtb290aABtYXRoAGhpZ2gAcGxheWluZwBpbmYAcXVhbnRpemUAdmFsdWUAcmF0ZQByaXNlAHBoYXNlAHJlbGVhc2UAcHJlc3N1cmUAdGltYnJlAHNoYXBlAHRpbWUAc2luZ2xlAHJhbmdlAHZvbHRhZ2UAYmFkX2FycmF5X25ld19sZW5ndGggd2FzIHRocm93biBpbiAtZm5vLWV4Y2VwdGlvbnMgbW9kZQBnbGlkZQBzb3VyY2UAbG9vcEVuZAB0aHJlc2hvbGQAdHJpZ1RocmVzaG9sZABzYW1wbGVIb2xkAHNwZWVkAHN5bmMATkFOAElORgBpbkIAaW5BAGNhdGNoaW5nIGEgY2xhc3Mgd2l0aG91dCBhbiBvYmplY3Q/AF9fY3hhX2d1YXJkX2FjcXVpcmUgZGV0ZWN0ZWQgcmVjdXJzaXZlIGluaXRpYWxpemF0aW9uOiBkbyB5b3UgaGF2ZSBhIGZ1bmN0aW9uLWxvY2FsIHN0YXRpYyB2YXJpYWJsZSB3aG9zZSBpbml0aWFsaXphdGlvbiBkZXBlbmRzIG9uIHRoYXQgZnVuY3Rpb24/AC4AKG51bGwpAGxlbmd0aF9lcnJvciB3YXMgdGhyb3duIGluIC1mbm8tZXhjZXB0aW9ucyBtb2RlIHdpdGggbWVzc2FnZSAiJXMiAEGWDwsKacAAAAAAAABpQABBrg8LAvA/AEG+DwsKOMAAAAAAAAA4QABB1g8LAvA/AEHmDwsKKMAAAAAAAAAoQABB/g8LAvA/AEGOEAsLOUAAAAAAAAB5QAEAQaYQCwLwPwBBthALCjjAAAAAAAAAOEAAQc4QCwLwPwBB5hALAmlAAEH2EAsb8D8AAAAAAAAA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esQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAAAesQAAHrEAAB6xAQDAwAABgAABQAAAwECAAAFAAAIAEHG5gELOuA/AAAAAAAA4L8AAOD+Qi7mPwAA4P5CLua/djx5Ne856j12PHk17znqvQAAAAAAAPA/AAAAAAAA+D8AQYvnAQusAkADuOI/AAAAAAAAAAAG0M9D6/1MPlnz+MIfbqUBAAAAAAAAAACD+aIARE5uAPwpFQDRVycA3TT1AGLbwAA8mZUAQZBDAGNR/gC73qsAt2HFADpuJADSTUIASQbgAAnqLgAcktEA6x3+ACmxHADoPqcA9TWCAES7LgCc6YQAtCZwAEF+XwDWkTkAU4M5AJz0OQCLX4QAKPm9APgfOwDe/5cAD5gFABEv7wAKWosAbR9tAM9+NgAJyycARk+3AJ5mPwAt6l8Auid1AOXrxwA9e/EA9zkHAJJSigD7a+oAH7FfAAhdjQAwA1YAe/xGAPCrawAgvM8ANvSaAOOpHQBeYZEACBvmAIWZZQCgFF8AjUBoAIDY/wAnc00ABgYxAMpWFQDJqHMAe+JgAGuMwABBwOkBC4IB+yH5P/shCUB82RJA+yEZQHpqH0B82SJAu/0lQPshKUA6RixAemovQFxHMUB82TJAnGs0QLv9NUDbjzdA+yE5QBu0OkA6RjxAWtg9QHpqP0BMfkBAXEdBQGwQQkB82UJAjKJDQJxrRECsNEVAu/1FQMvGRkDbj0dA61hIQPshSUBgfgBB0OoBC0EZAAsAGRkZAAAAAAUAAAAAAAAJAAAAAAsAAAAAAAAAABkACgoZGRkDCgcAAQAJCxgAAAkGCwAACwAGGQAAABkZGQBBoesBCyEOAAAAAAAAAAAZAAsNGRkZAA0AAAIACQ4AAAAJAA4AAA4AQdvrAQsBDABB5+sBCxUTAAAAABMAAAAACQwAAAAAAAwAAAwAQZXsAQsBEABBoewBCxUPAAAABA8AAAAACRAAAAAAABAAABAAQc/sAQsBEgBB2+wBCx4RAAAAABEAAAAACRIAAAAAABIAABIAABoAAAAaGhoAQZLtAQsOGgAAABoaGgAAAAAAAAkAQcPtAQsBFABBz+0BCxUXAAAAABcAAAAACRQAAAAAABQAABQAQf3tAQsBFgBBie4BC58CFQAAAAAVAAAAAAkWAAAAAAAWAAAWAAAwMTIzNDU2Nzg5QUJDREVGwHcAADx3AAAUeAAATjEwX19jeHhhYml2MTE2X19zaGltX3R5cGVfaW5mb0UAAAAAwHcAAGx3AAAwdwAATjEwX19jeHhhYml2MTE3X19jbGFzc190eXBlX2luZm9FAAAAAAAAAGB3AAAOAAAADwAAABAAAAARAAAAEgAAABMAAAAUAAAAFQAAAAAAAADgdwAADgAAABYAAAAQAAAAEQAAABIAAAAXAAAAGAAAABkAAADAdwAA7HcAAGB3AABOMTBfX2N4eGFiaXYxMjBfX3NpX2NsYXNzX3R5cGVfaW5mb0UAAAAAmHcAABx4AABTdDl0eXBlX2luZm8AQcbwAQsCXkAAQd7wAQsCXkAAQfbwAQsCXkAAQY7xAQsCXkAAQabxAQsCXkAAQb7xAQsCXkAAQdbxAQsCXkAAQe7xAQsCXkAAQYbyAQsCXkAAQZ7yAQsCXkAAQbbyAQsCXkAAQc7yAQsCXkAAQebyAQsCXkAAQf7yAQsCXkAAQZbzAQsCXkAAQa7zAQsCXkAAQcbzAQsCXkAAQd7zAQsCXkAAQfbzAQsCXkAAQY70AQsCXkAAQab0AQsCXkAAQb70AQsCXkAAQdb0AQsCXkAAQe70AQsCXkAAQYb1AQsCXkAAQZ71AQsCXkAAQbb1AQsCXkAAQc71AQsCXkAAQeb1AQsCXkAAQf71AQsCXkAAQZb2AQsCXkAAQa72AQsCXkAAQcb2AQsCXkAAQd72AQsCXkAAQfb2AQsCXkAAQY73AQsCXkAAQab3AQsCXkAAQb73AQsCXkAAQdb3AQsCXkAAQe73AQsCXkAAQYb4AQsCXkAAQZ74AQsCXkAAQbb4AQsCXkAAQc74AQsCXkAAQeb4AQsCXkAAQf74AQsCXkAAQZb5AQsCXkAAQa75AQsCXkAAQcb5AQsCXkAAQd75AQsCXkAAQfb5AQsCXkAAQY76AQsCXkAAQab6AQsCXkAAQb76AQsCXkAAQdb6AQsCXkAAQe76AQsCXkAAQYb7AQsCXkAAQZ77AQsCXkAAQbb7AQsCXkAAQc77AQsCXkAAQeb7AQsCXkAAQf77AQsCXkAAQZb8AQsCXkAAQa78AQszXkCcdQCIPOQ3fgAAAAAAAHABAAAAAAAA4H+cdQCIPOQ3fpx1AIg85Dd+4IEBAAAAAAAFAEHs/AELAQkAQYT9AQsKCgAAAAsAAAAYgQBBnP0BCwECAEGs/QELCP//////////AEHx/QELBSAAALCB";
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
