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
/** Each Macro's lane among `modulators` (by id), as the plugins resolve them: a saved lane no earlier Macro holds, else
*  the lowest free one in list order; Macros past the lanes have none. */
function macroLanes(modulators) {
	const out = /* @__PURE__ */ new Map(), taken = /* @__PURE__ */ new Set();
	const macros = modulators.filter((m) => m.type === "macro");
	for (const m of macros) {
		const l = m.lane;
		if (l != null && Number.isInteger(l) && l >= 0 && l < 8 && !taken.has(l)) {
			taken.add(l);
			out.set(m.id, l);
		}
	}
	for (const m of macros) {
		if (out.has(m.id)) continue;
		for (let n = 0; n < 8; n++) if (!taken.has(n)) {
			taken.add(n);
			out.set(m.id, n);
			break;
		}
	}
	return out;
}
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
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/dan-worrall-youtube-326c32/plugins/core/mod/mod-core.wasm
var mod_core_default = "AGFzbQEAAAABlgImYAF/AX9gAX8AYAN/f38AYAF8AXxgA39/fwF/YAR/f39/AGACf38BfGAEf39/fwF/YAAAYAJ/fwF/YAR/f398AGADf39/AXxgAnx/AX9gAnx8AXxgAnx/AXxgBX9/f39/AGACf38AYAR/fn9/AX9gDH9/f39/fH9/f39/fwF/YAZ/f398fHwAYAZ/fHx/fH8Bf2AGf39/f3x/AX9gB39/f39/fH8Bf2AEf3x8fABgAn98AGAGf3x/f3x8AGAGf3x/f39/AGACf3wBf2AFf398fHwAYAR/f39/AXxgAn98AXxgBH98fHwBfGAEf398fwF8YAV8fH98fAF8YAN/fn8BfmACfn8Bf2AHf3x/f39/fwF/YAABfwKMAQQDZW52H2Vtc2NyaXB0ZW5fbm90aWZ5X21lbW9yeV9ncm93dGgAARZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX2Nsb3NlAAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQAHFndhc2lfc25hcHNob3RfcHJldmlldzEHZmRfc2VlawARA1pZCAwBCQICCAAAAAESCgoTBRQVAhYFCgEHAgEXARgZGhscBgYGCwsdBgkLBh4HHyAhAwMMAwMDAw0IDQ4FAgUPCQIFAgAAAAEABCIACQ4HAgACIw8kEAEBJRAEBQFwAQcHBQYBASCAgAIGCAF/AUGAqgULB/wFKQZtZW1vcnkCAAptb2RfY3JlYXRlAAULbW9kX2Rlc3Ryb3kABgZtb2RfaW8ABwxtb2RfZXh0ZXJuYWwACwltb2RfdW5pdHMADAltb2RfYmFzZXMADQltb2RfYmVnaW4ADhFtb2RfYWRkX21vZHVsYXRvcgAPDW1vZF9zZXRfcGFyYW0AEAxtb2Rfc2V0X3N0ZXAAEQ1tb2Rfc2V0X3BvaW50ABISbW9kX3NldF9wb2ludF9raW5kABMObW9kX2FkZF90YXJnZXQAFA9tb2RfYWRkX3JvdXRpbmcAFRVtb2Rfc2V0X3JvdXRpbmdfY3VydmUAFhltb2RfYWRkX21vZHVsYXRvcl9yb3V0aW5nABcVbW9kX3NldF9yb3V0aW5nX3NjYWxlABgObW9kX2xpdmVfcGFyYW0AGQptb2RfY29tbWl0ABoTbW9kX3RyYW5zcG9ydF9iZWdpbgAdEW1vZF90cmFuc3BvcnRfYWRkAB4UbW9kX3RyYW5zcG9ydF9jb21taXQAHw1tb2Rfc2V0X21ldGVyACAObW9kX3B1c2hfZXZlbnQAIQttb2RfcHJvY2VzcwAiDW1vZF9saXZlX3VuaXQAJQ1tb2RfYmFzZV91bml0ACYObW9kX3ZvaWNlX3VuaXQAKBNtb2RfbW9kdWxhdG9yX3ZhbHVlACkZbW9kX21vZHVsYXRvcl92b2ljZV92YWx1ZQAqFm1vZF9tb2R1bGF0b3JfcG9zaXRpb24AKxVtb2RfbW9kdWxhdG9yX2JpcG9sYXIALBhtb2RfbW9kdWxhdG9yX3BhcmFtX3VuaXQALRZtb2RfbW9kdWxhdG9yX3Jlc3RhcnRzAC4LbW9kX2JlYXRfYXQALxlfX2luZGlyZWN0X2Z1bmN0aW9uX3RhYmxlAQALX2luaXRpYWxpemUAPAhzZXRUaHJldwBcGV9lbXNjcmlwdGVuX3N0YWNrX3Jlc3RvcmUAWhxlbXNjcmlwdGVuX3N0YWNrX2dldF9jdXJyZW50AFsJDAEAQQELBgRLTE1XWAwCogMKwtcEWS8AQfSoAUGAqgU2AgBB3KgBQSo2AgBB+KgBQYCABDYCAEH8qAFBwKQBKAIANgIAC8MsAgV/A3xB2KgaEEkiAyAARAAAAAAAcOdAIABEAAAAAAAAAABkGyIARAAAAAAAcOdAIABEAAAAAAAAAABkGzkDACADQRBBASABIAFBAUwbIgEgAUEQThs2AgggA0EQaiEFA0AgBSAGaiIEQQE7AQggBEL/////DzcDACAEQRBqQQBB5AL8CwAgBEKAgICAgICA+D83A/gCQYADIQIDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIAJBgAJqIgJBgBNHDQALIARBADYCmBMgBEKAgICAcDcDkBMgBEKAgICAcDcDiBMgBEKAgICAcDcDgBMgBkGgE2oiBkGAtAJHDQALIANBADYCkLQCQYi0AiECA0AgAiAFaiIBQQA2AlwgAUKAgICAcDcCVCABQoCAgIBwNwJMIAFBADoASCABQgA3A0AgAUIANwI0IAFCADcCLCABQoCAgIBwNwIkIAFCgICAgHA3AhwgAUEAOgAYIAFCADcDECABQQA2AgggAUIANwMAIAJB4ABqIgJBiMwCRw0ACyADQQA2ApjMAkGQzAIhAgNAIAIgBWoiAUEAOgCYASABQoCAgICAgID4PzcDkAEgAUEANgKIASABQoCAgICAgID4PzcDgAEgAUIANwN4IAFBADoAcCABQoCAgICAgID4PzcDaCABQQA2AmAgAUKAgICAgICA+D83A1ggAUIANwNQIAFBADoASCABQoCAgICAgID4PzcDQCABQQA2AjggAUKAgICAgICA+D83AzAgAUIANwMoIAFBADoAICABQoCAgICAgID4PzcDGCABQQA2AhAgAUKAgICAgICA+D83AwggAUIANwMAIAJBoAFqIgJBkOwDRw0ACyADQQA2AqDsAyADQajsA2ohBUEAIQYDQCAFIAZqIgRBATsBCCAEQv////8PNwMAIARBEGpBAEHkAvwLACAEQoCAgICAgID4PzcD+AJBgAMhAgNAIAIgBGoiAUEANgIYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDICABQgA3AyggAUIANwMwIAFBADYCOCABQgA3A0AgAUIANwNIIAFCADcDUCABQQA2AlggAUIANwNgIAFCADcDaCABQgA3A3AgAUEANgJ4IAFBADYCmAEgAUIANwOQASABQgA3A4gBIAFCADcDgAEgAUEANgK4ASABQgA3A7ABIAFCADcDqAEgAUIANwOgASABQgA3A8ABIAFCADcDyAEgAUIANwPQASABQQA2AtgBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFBADYC+AEgAkGAAmoiAkGAE0cNAAsgBEEANgKYEyAEQoCAgIBwNwOQEyAEQoCAgIBwNwOIEyAEQoCAgIBwNwOAEyAGQaATaiIGQYC0AkcNAAsgA0EANgKooAZBiLQCIQIDQCACIAVqIgFBADYCXCABQoCAgIBwNwJUIAFCgICAgHA3AkwgAUEAOgBIIAFCADcDQCABQgA3AjQgAUIANwIsIAFCgICAgHA3AiQgAUKAgICAcDcCHCABQQA6ABggAUIANwMQIAFBADYCCCABQgA3AwAgAkHgAGoiAkGIzAJHDQALIANBADYCsLgGQZDMAiECA0AgAiAFaiIBQQA6AJgBIAFCgICAgICAgPg/NwOQASABQQA2AogBIAFCgICAgICAgPg/NwOAASABQgA3A3ggAUEAOgBwIAFCgICAgICAgPg/NwNoIAFBADYCYCABQoCAgICAgID4PzcDWCABQgA3A1AgAUEAOgBIIAFCgICAgICAgPg/NwNAIAFBADYCOCABQoCAgICAgID4PzcDMCABQgA3AyggAUEAOgAgIAFCgICAgICAgPg/NwMYIAFBADYCECABQoCAgICAgID4PzcDCCABQgA3AwAgAkGgAWoiAkGQ7ANHDQALIANBADYCuNgHQcDYByEGA0AgAyAGaiICQQE7AQggAkL/////DzcDACACQRBqQQBB5AL8CwAgAkKAgICAgICA+D83A/gCQYADIQQDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIARBgAJqIgRBgBNHDQALIAJBADYCmBMgAkKAgICAcDcDkBMgAkKAgICAcDcDiBMgAkKAgICAcDcDgBMgAkGgE2pBAEGQBPwLACACQgA3A9gXIAJBADYC0BcgAkKAgICAgICA/P8ANwPIFyACQoCAgICAgID8/wA3A8AXIAJCADcDuBcgAkKAgICAgICA/P8ANwOwFyACQgA3A+AXIAJCADcD6BcgAkIANwPwFyACQoCAgICAgICnwAA3A/gXIAJBgBhqQQBBlAr8CwAgAkEAOwHIIiACQgA3A8AiIAJCADcDuCIgAkIANwOwIiACQgA3A6giIAJCADcDoCIgAkIANwOYIiACQQE6AMoiIAJByyJqQQBByQD8CwAgAkGYI2pBAEHCAfwLACACQgA3A/AkIAJCADcD6CQgAkIANwPgJCACQn83A/gkIAJCfzcDgCUgAkJ/NwOIJSACQgA3A6glIAJBADYCoCUgAkKAgICAgICA+D83A5glIAJC/////x83A5AlIAJCADcDsCUgAkIANwPAJSACQoCAgICAgID4/wA3A7glIAJCADcDyCUgAkKAgICAgICA/P8ANwPQJSACQdglakEAQYAB/AsAIAJCADcD+CYgAkKAgICAgICA+D83A/AmIAJCADcD6CYgAkEBOgDgJiACQoCAgICAgID8/wA3A9gmIAJCADcDgCcgAkIANwOIJyACQgA3A5AnIAJCADcDsCcgAkKAgICAgICA+L9/NwOoJyACQoCAgICAgID4v383A6AnIAJBBzYCnCcgAkEBOgCYJyACQgA3A7gnIAJCADcDwCcgAkIANwPIJyACQgA3A9AnIAJCADcD2CcgAkKAgICAgICA+L9/NwPgJyACQgA3A+gnIAJCgICAgICAgPg/NwPwJyACQgA3A5AoIAJCADcDiCggAkIANwOAKCACQgA3A/gnIAJBADYCpCggAkEANgLYKCACQgA3A9AoIAJCgICAgICAgPg/NwPIKCACQoCAgICAgID4PzcDwCggAkIANwO4KCACQoCAgICAgID4v383A7AoIAJCgICAgICAgITAADcDqCggAkEAOgCgKCACQoCAgICAgNDHQDcDmChBwOQMIQUgBkHgKGoiBkHA5AxHDQALA0AgAyAFaiICQQE7AQggAkL/////DzcDACACQRBqQQBB5AL8CwAgAkKAgICAgICA+D83A/gCQYADIQQDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIARBgAJqIgRBgBNHDQALIAJBADYCmBMgAkKAgICAcDcDkBMgAkKAgICAcDcDiBMgAkKAgICAcDcDgBMgAkGgE2pBAEGQBPwLACACQgA3A9gXIAJBADYC0BcgAkKAgICAgICA/P8ANwPIFyACQoCAgICAgID8/wA3A8AXIAJCADcDuBcgAkKAgICAgICA/P8ANwOwFyACQgA3A+AXIAJCADcD6BcgAkIANwPwFyACQoCAgICAgICnwAA3A/gXIAJBgBhqQQBBlAr8CwAgAkEAOwHIIiACQgA3A8AiIAJCADcDuCIgAkIANwOwIiACQgA3A6giIAJCADcDoCIgAkIANwOYIiACQQE6AMoiIAJByyJqQQBByQD8CwAgAkGYI2pBAEHCAfwLACACQgA3A/AkIAJCADcD6CQgAkIANwPgJCACQn83A/gkIAJCfzcDgCUgAkJ/NwOIJSACQgA3A6glIAJBADYCoCUgAkKAgICAgICA+D83A5glIAJC/////x83A5AlIAJCADcDsCUgAkIANwPAJSACQoCAgICAgID4/wA3A7glIAJCADcDyCUgAkKAgICAgICA/P8ANwPQJSACQdglakEAQYAB/AsAIAJCADcD+CYgAkKAgICAgICA+D83A/AmIAJCADcD6CYgAkEBOgDgJiACQoCAgICAgID8/wA3A9gmIAJCADcDgCcgAkIANwOIJyACQgA3A5AnIAJCADcDsCcgAkKAgICAgICA+L9/NwOoJyACQoCAgICAgID4v383A6AnIAJBBzYCnCcgAkEBOgCYJyACQgA3A7gnIAJCADcDwCcgAkIANwPIJyACQgA3A9AnIAJCADcD2CcgAkKAgICAgICA+L9/NwPgJyACQgA3A+gnIAJCgICAgICAgPg/NwPwJyACQgA3A5AoIAJCADcDiCggAkIANwOAKCACQgA3A/gnIAJBADYCpCggAkEANgLYKCACQgA3A9AoIAJCgICAgICAgPg/NwPIKCACQoCAgICAgID4PzcDwCggAkIANwO4KCACQoCAgICAgID4v383A7AoIAJCgICAgICAgITAADcDqCggAkEAOgCgKCACQoCAgICAgNDHQDcDmCggBUHgKGoiBUHA8BFHDQALIANBwPARakEAQcgA/AsAQYjxESECA0AgAiADaiIBQQA2AlwgAUKAgICAcDcCVCABQoCAgIBwNwJMIAFBADoASCABQgA3A0AgAUIANwI0IAFCADcCLCABQoCAgIBwNwIkIAFCgICAgHA3AhwgAUEAOgAYIAFCADcDECABQQA2AgggAUIANwMAIAJB4ABqIgJBiIkSRw0ACyADQQA2AoiJEkGQiRIhAgNAIAIgA2oiAUEANgJcIAFCgICAgHA3AlQgAUKAgICAcDcCTCABQQA6AEggAUIANwNAIAFCADcCNCABQgA3AiwgAUKAgICAcDcCJCABQoCAgIBwNwIcIAFBADoAGCABQgA3AxAgAUEANgIIIAFCADcDACACQeAAaiICQZChEkcNAAsgA0EANgKQoRIgA0GgtRNqQQBBgIAE/AsAIANBmKESakEAQYWUAfwLAEGgtRchAgNAIAIgA2oiAUJ/NwNIIAFCADcDQCABQoCAgICAgICnwAA3AzggAUKAgICAcDcDMCABQgA3AyggAUJ/NwMgIAFCADcDGCABQoCAgICAgICnwAA3AxAgAUKAgICAcDcDCCABQgA3AwAgAkHQAGoiAkGg1RhHDQALIANBoNUYakEAQcwB/AsAIANB7NYYakH/AUHEAPwLAEGw1xghAgNAIAIgA2oiAUIANwMIIAFCADcDACABQgA3AxggAUKAgICAgICAr8AANwMQIAFCADcDICABQgA3AzAgAUKAgICAgICAr8AANwMoIAFCADcDOCABQgA3A0ggAUKAgICAgICAr8AANwNAIAFCADcDUCABQoCAgICAgICvwAA3A1ggAkHgAGoiAkGw4xhHDQALIANCADcD8OMYIANCgICAgICAgPg/NwPo4xggA0KtgoCA4PgANwPg4xggA0KBgICAwAE3A9jjGCADQoCAgICAgNzjwAA3A9DjGCADQgA3A8jjGCADQQA2AsDjGCADQn83A7jjGCADQQA2ArTjGCADQgA3A/jjGCADQgA3A4DkGCADQgA3A4jkGCADQQA6AID6GSADQgA3A/j5GSADQoCAgICAgID4PzcDkOQYIANBmOQYakEAQdyVAfwLACADQQA7AYj6GSADQYz6GWpBAEGNAvwLACADQgA3A7DXGCADQoCAgICAgICIwAA3A6D8GSADQgA3A7jXGCADQQE2ArDjGCADQoCAgICAgICvwAA3A8DXGCAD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BEAgBCABIAhrQQN0aiEDIAIrAwAhCwNAIAQgCzkDACAEQQhqIgQgA0cNAAsgACADNgIEDwsgACAFIAFBA3RqNgIEDwsgBQRAIAAgBTYCBCAFEEogAEEANgIIIABCADcCAEEAIQMLAkAgAUGAgICAAk8NAEH/////ASADQQJ1IgQgASABIARJGyADQfj///8HTxsiA0GAgICAAk8NACAAIANBA3QiAxBJIgc2AgAgACADIAdqNgIIIAIrAwAhCyAHIQMgAUEDdCIJQQhrIgFBA3ZBAWpBB3EiBgRAQQAhBANAIAMgCzkDACADQQhqIQMgBEEBaiIEIAZHDQALCyAHIAlqIQQgAUE4TwRAA0AgAyALOQM4IAMgCzkDMCADIAs5AyggAyALOQMgIAMgCzkDGCADIAs5AxAgAyALOQMIIAMgCzkDACADQUBrIgMgBEcNAAsLIAAgBDYCBA8LEAoAC8UEAQR/IwBBEGsiAiQAIAJBlgk2AgAjAEEQayIAJAAgACACNgIMQaCfASgCACEAIwBB0AFrIgMkACADIAI2AswBIANBoAFqQQBBKPwLACADIAMoAswBNgLIAUEAIANByAFqIANB0ABqIANBoAFqEFFBAE4EQCAAIAAoAgAiAkFfcTYCAAJAAkACQCAAKAIwRQRAIABB0AA2AjAgAEEANgIcIABCADcDECAAKAIsIQEgACADNgIsDAELIAAoAhANAQsgABBODQELIAAgA0HIAWogA0HQAGogA0GgAWoQURoLIAJBIHEhAiABBEAgAEEAQQAgACgCJBEEABogAEEANgIwIAAgATYCLCAAQQA2AhwgACgCFBogAEIANwMQCyAAIAAoAgAgAnI2AgALIANB0AFqJABBjAwhAgNAIAIiAUEEaiECQYCChAggASgCACIDayADckGAgYKEeHFBgIGChHhGDQALA0AgASICQQFqIQEgAi0AAA0ACyACQQFrLQAAQQpHBEACQAJAIAAoAkwiAUEATgRAIAFFDQFB3KgBKAIAIAFB/////wNxRw0BCwJAIAAoAlBBCkYNACAAKAIUIgEgACgCEEYNACAAIAFBAWo2AhQgAUEKOgAADAILIAAQWQwBCyAAQcwAaiICIgEgASgCACIBQf////8DIAEbNgIAAkACQCAAKAJQQQpGDQAgACgCFCIBIAAoAhBGDQAgACABQQFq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QfgS/AsAIAVCgICAgICAgPg/NwP4AiAFQQA2AvACIAVBAToACCAFQv////8PNwMAQYADIQIDQCACIAVqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIAJBgAJqIgJBgBNHDQALIAVBADYCmBMgBUKAgICAcDcDkBMgBUKAgICAcDcDiBMgBUKAgICAcDcDgBMgHkEAQZAE/AsAIAVBADYC0BcgBUKAgICAgICA/P8ANwPIFyAFQoCAgICAgID8/wA3A8AXIAVCADcDuBcgBUKAgICAgICA/P8ANwOwFyAOQgA3AxggDkIANwMQIA5CADcDCCAOQgA3AwAgBUKAgICAgICAp8AANwP4FyAdQQBBlAr8CwAgC0EAOwEwIAtCADcDKCALQgA3AyAgC0IANwMYIAtCADcDECALQgA3AwggC0IANwMAIAVBAToAyiIgH0EAQckA/AsAIBxBAEHCAfwLACAUQgA3AxAgFEIANwMIIBRCADcDACAMQX82AhggDEJ/NwMQIAxCfzcDCCAMQn83AwAgBUEANgKgJSAFQoCAgICAgID4PzcDmCUgBUEBNgKUJSATQgA3AwggE0IANwMAIAVCgICAgICAgPj/ADcDuCUgFkIANwMIIBZCADcDACAFQoCAgICAgID8/wA3A9AlIBtBAEGAAfwLACAFQQE6AOAmIAVCgICAgICAgPz/ADcD2CYgCkIANwMwIApCADcDKCAKQgA3AyAgCkIANwMYIApCADcDECAKQgA3AwggCkIANwMAIAVCgICAgICAgPg/NwPwJiANQgA3AxggDUIANwMQIA1CADcDCCANQgA3AwAgBUKAgICAgICA+L9/NwOoJyAFQoCAgICAgID4v383A6AnIAVBBzYCnCcgBUEBOgCYJyAQQgA3AyggEEIANwMgIBBCADcDGCAQQgA3AxAgEEIANwMIIBBCADcDACAFQoCAgICAgID4PzcD8CcgBUIANwPoJyAFQoCAgICAgID4v383A+AnIA9CADcDKCAPQgA3AyAgD0IANwMYIA9CADcDECAPQgA3AwggD0IANwMAIAVBADYC2CggBUIANwPQKCAFQoCAgICAgID4PzcDyCggBUKAgICAgICA+D83A8AoIAVCADcDuCggBUKAgICAgICA+L9/NwOwKCAFQoCAgICAgICEwAA3A6goIAVBADYCpCggBUKAgICAgIDQx0A3A5goIBUgEUHgKGxqIAVB3Cj8CgAAIAUoAuQoIQQMAQsgFSARQeAobGogAkHcKPwKAAALIBUgEUHgKGxqIgcgBUHgKGpBnBP8CgAAAkAgBEEWTwRAIAdCfzcD+CQgB0L/////HzcDkCUgB0J/NwOIJUF/IQMgB0F/NgKAJQwBC0EBIARBuAZsIhIoAoATIgEgAUEBTBshAyASQYANaiEBQQAhAgJAA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICA4ABRBEAgIKciCCgAAEH05KW7BnMgCC8ABEHJ3AFzckUNAgsgAkEBaiICIANHDQALQX8hAgsgByACNgL4JEEAIQICQANAIAEgAkEGdGopAwAiIEKAgICAcINCgICAgMAAUQRAICCnKAAAQezejdsGRg0CCyACQQFqIgIgA0cNAAtBfyECCyAHIAI2AoglQQAhAgJAA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAABB8/K5mwZGDQILIAJBAWoiAiADRw0AC0F/IQILIAcgAjYCkCVBASASKAKAEyICIAJBAUwbIQJBkQtB4wogBEEIRiISGyEIQQAhAwJAA0AgASADQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAAAgCCgAAEYNAgsgA0EBaiIDIAJHDQALQX8hAwsgByADNgKMJSAHQX9BASASGzYClCVBACEDAkADQCABIANBBnRqKQMAIiBCgICAgHCDQoCAgIAwUQRAICCnIggvAABB6dwBcyAILQACQcEAc3JFDQILIANBAWoiAyACRw0AC0F/IQMLIAcgAzYC/CRBACEDAkADQCABIANBBnRqKQMAIiBCgICAgHCDQoCAgIAwUQRAICCnIggvAABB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AiADIARqIgMpAxA3AxAgAiADKQMINwMIIAIgAykDADcDACABQQFqIgEgACgCsOMYIgJIDQALQQEhBCACQQFKBEADQCAFIARBGGxqIgErAxAhByABKwMIIQggASkDACEGIAQhAQJAA0AgBSABQRhsaiICQRhrIgMpAwAgBlcNASACIAMpAxA3AxAgAiADKQMINwMIIAIgAykDADcDACABQQFKIQIgAUEBayEBIAINAAtBACEBCyAFIAFBGGxqIgEgBzkDECABIAg5AwggASAGNwMAIARBAWoiBCAAKAKw4xhIDQALCyAAQQA2ArTjGAsLTgEBfiABvSICQgF9Qv7///////8HViACQgBTIAJC////////////AINCgICAgICAgAh9Qv/////////v/wBWcnFFBEAgACABOQOg/BkLC88BAgN/AX4gACgCoNUYIgZB/wNMBEAgAfwGIQkgACAGQQFqNgKg1RggAEGgtRdqIQgCQCAGQQBMDQADQCAIIAZBKGxqIgBBKGsiBykDACAJVw0BIAAgBykDIDcDICAAIAcpAxg3AxggACAHKQMQNwMQIAAgBykDCDcDCCAAIAcpAwA3AwAgBkEBSiEAIAZBAWshBiAADQALQQAhBgsgCCAGQShsaiIAQn83AyAgACAFOQMYIAAgBDkDECAAIAM2AgwgACACNgIIIAAgCTcDAAsLv0oEKn8HfAZ+An0jAEEQayIWJAAgACgC1KgaIgYgAkgEQCAAIAI2AtSoGiAWQQA2AgggAEGo/BlqIAJBAnQgFkEIahAIIBZBADYCCCAAQbT8GWogAkEEdCAWQQhqEAggFkIANwMIIABBwPwZaiACQQl0IBZBCGoQCSAAKALUqBohBgsgACAAKAK0/BkiBzYCjPoZIAAgByAGQTxsajYCyPoZIAAgByAGQThsajYCxPoZIAAgByAGQTRsajYCwPoZIAAgByAGQSxsajYCuPoZIAAgByAGQShsajYCtPoZIAAgByAGQSRsajYCsPoZIAAgByAGQQV0ajYCrPoZIAAgByAGQRxsajYCqPoZIAAgByAGQRhsajYCpPoZIAAgByAGQRRsajYCoPoZIAAgByAGQQR0ajYCnPoZIAAgByAGQQxsIgtqNgKY+hkgACAHIAZBA3QiDmo2ApT6GSAAIAcgBkECdCIQajYCkPoZIAAgByALQQJ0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DAQLIAEgASABIAGiIgCiIgJESVVVVVVVxT+iIAAgBisDCCIDRAAAAAAAAOA/oiACIAAgACAAIABEfNXPWjrZ5T2iROucK4rm5Vq+oKJEff6xV+Mdxz6gokTVYcEZoAEqv6CiRKb4EBEREYE/oKKhoiADoaChIQAMAwsgBisDCCECIAG9QiCIp0H/////B3EiBUH////xA00EQEQAAAAAAADwPyEAIAH8AkUNAwsgASABoiIAIAAgACAAIAAgAETUOIi+6fqovaJExLG0vZ7uIT6gokStUpyAT36SvqCiRJAVyxmgAfo+oKJEd1HBFmzBVr+gokRMVVVVVVWlP6CiIQMgBUGy5sz+A00EQCAAIAOiIAEgAqKhIABEAAAAAAAA4L+ioEQAAAAAAADwP6AhAAwDC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAAgA6IgASACoqEgAEQAAAAAAADgP6IgBKGhoCEADAILIAH8AkUgAb1CgICAgICAgOD/AINC/////////58+WHEEfCABBSABIAEgASABoiIAoiICRElVVVVVVcU/oiAAIAYrAwgiA0QAAAAAAADgP6IgAiAAIAAgACAARHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoQuaIQAMAQsgBisDCCECAnwgAb1CIIinQf////8HcSIFQf////EDTQRARAAAAAAAAPA/IAH8AkUNARoLIAEgAaIiACAAIAAgACAAIABE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6gokSQFcsZoAH6PqCiRHdRwRZswVa/oKJETFVVVVVVpT+goiEDIAVBsubM/gNNBEAgACADoiABIAKioSAARAAAAAAAAOC/oqBEAAAAAAAA8D+gDAELRAAAAAAAAPA/RAAAAAAAANI/IAVBgICAAWutQiCGvyAFQYCApP8DSxsiBKEgACADoiABIAKioSAARAAAAAAAAOA/oiAEoaGgC5ohAAsgBkEQaiQAIAAL0REDBXwIfwN+IAG9Ig9CIIgiEaciCkH/////B3EiByAPpyIIckUEQEQAAAAAAADwPw8LAkACQCAAvSIQQiCIpyILQf////8HcSIJQYCAwP8HSw0AIAlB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D0IAUxshCCABIAJBgIBAIApB/wdrdSAHca1CIIa/oSICoL0FIA8LQoCAgIBwg78iAEQAAAAAQy7mP6IiAyABIAAgAqGhRO85+v5CLuY/oiAARDlsqAxhXCC+oqAiAqAiASABIAEgAaIiACAAIAAgACAARNCkvnJpN2Y+okTxa9LFQb27vqCiRCzeJa9qVhE/oKJEk72+FmzBZr+gokQ+VVVVVVXFP6CioSIEoiEAIAUCfCABAnwgBEQAAAAAAAAAwKAgAiABIAOhoSICIAEgAqKgoSICRAAAAAAAAAAAYgRAIAAgAqMMAQtEAAAAAAAA+H8gAEQAAAAAAAAAAGMgAEQAAAAAAAAAAGRyRQ0AGkQAAAAAAADwf0QAAAAAAADw/yAARAAAAAAAAAAAZhsLoUQAAAAAAADwP6AiAb0iD0IgiKcgCEEUdGoiB0H//z9MBEAgASAIED4MAQsgD0L/////D4MgB61CIIaEvwuiIQALIAALBAAQBAuDBAIEfgJ/AkACQCABvSIEQgGGIgJQDQAgAb1C////////////AINCgICAgICAgPj/AFYNACAAvSIFQjSIp0H/D3EiBkH/D0cNAQsgACABoiIBIAGjDwsgAiAFQgGGIgNaBEAgAEQAAAAAAAAAAKIgACACIANRGw8LIARCNIinQf8PcSEHAn4gBkUEQEEAIQYgBUIMhiICQgBZBEADQCAGQQFrIQYgAkIBhiICQgBZDQALCyAFQQEgBmuthgwBCyAFQv////////8Hg0KAgICAgICACIQLIQICfiAHRQRAQQAhByAEQgyGIgNCAFkEQANAIAdBAWshByADQgGGIgNCAFkNAAsLIARBASAHa62GDAELIARC/////////weDQoCAgICAgIAIhAshBCAGIAdKBEADQAJAIAIgBH0iA0IAUw0AIAMiAkIAUg0AIABEAAAAAAAAAACiDwsgAkIBhiECIAZBAWsiBiAHSg0ACyAHIQYLAkAgAiAEfSIDQgBTDQAgAyICQgBSDQAgAEQAAAAAAAAAAKIPCyACQv////////8HWARAA0AgBkEBayEGIAIiA0IBhiECIANCgICAgICAgARUDQALCyAFQoCAgICAgICAgH+DIQMCfiAGQQBKBEAgAkKAgICAgICACH0gBq1CNIaEDAELIAJBASAGa62ICyADhL8LqAEAAkAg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IAxB/////wdzSg0DQT0hDyANIAggDGoiByAHIA1IGyIEIAlLDQQgAEEgIAQgByAFEFYgACAQIAwQUiAAQTAgBCAHIAVBgIAEcxBWIABBMCAIIA5BABBWIAAgCiAOEFIgAEEgIAQgByAFQYDAAHMQVgwBCwsLQQAhCwwDC0E9IQ8LQcikASAPNgIAC0F/IQsLIAZBQGskACALC8cBAQN/IAAtAABBIHFFBEACQCAAKAIQIgMEfyADBSAAEE4NASAAKAIQCyAAKAIUIgRrIAJJBEAgACABIAIgACgCJBEEABoMAQsCQAJAIAAoAlBBAEgNACACRQ0AIAIhAwNAIAEgA2oiBUEBay0AAEEKRwRAIANBAWsiAw0BDAILCyAAIAEgAyAAKAIkEQQAIANJDQIgAiADayECIAAoAhQhBAwBCyABIQULIAIEQCAEIAUgAvwKAAALIAAgACgCFCACajYCFAsLC3MBBX8gACgCACIDLAAAQTBrIgJBCUsEQEEADwsDQEF/IQQgAUHMmbPmAE0EQEF/IAIgAUEKbCIBaiACIAFB/////wdzSxshBAsgACADQQFqIgI2AgAgAywAASEFIAQhASACIQMgBUEwayICQQpJDQALIAELswQAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkAgAUEJaw4SAAECBQMEBgcICQoLDA0ODxAREgsgAiACKAIAIgFBBGo2AgAgACABKAIANgIADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNAIANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABMgEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMwEANwMADwsgAiACKAIAIgFBBGo2AgAgACABMAAANwMADwsgAiACKAIAIgFBBGo2AgAgACABMQAANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACABKQMANwMADwsgAiACKAIAIgFBBGo2AgAgACABNQIANwMADwsgAiACKAIAQQdqQXhxIgFBCGo2AgAgACAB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";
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
var instance = null;
/** The realm's instance, made on first call. */
function modWasm() {
	if (instance) return instance;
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
	instance = exports;
	return instance;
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
//#endregion
//#region src/lib/modulationDsp.ts
/** The modulation core's own wasm as a stager (its targets staged with the structure). */
function modWasmStager(w, ptr) {
	return {
		begin: () => w.mod_begin(ptr),
		addModulator: (...a) => w.mod_add_modulator(ptr, ...a),
		setParam: (i, k, v) => w.mod_set_param(ptr, i, k, v),
		setStep: (i, k, v) => w.mod_set_step(ptr, i, k, v),
		setPoint: (i, k, x, y, c) => w.mod_set_point(ptr, i, k, x, y, c),
		setPointKind: (i, k, kind) => w.mod_set_point_kind(ptr, i, k, kind),
		addTarget: (min, max, taper, exponent, perVoice) => w.mod_add_target(ptr, min, max, taper, exponent, perVoice),
		addRouting: (m, o, t, amount, unipolar) => w.mod_add_routing(ptr, m, o, t, amount, unipolar),
		setRoutingCurve: (r, curve) => w.mod_set_routing_curve(ptr, r, curve),
		setRoutingScale: (r, m, o) => w.mod_set_routing_scale(ptr, r, m, o),
		addModulatorRouting: (m, o, t, k, amount, unipolar) => w.mod_add_modulator_routing(ptr, m, o, t, k, amount, unipolar),
		commit: () => w.mod_commit(ptr)
	};
}
/** The Macro AudioParams a host declares (`mac0`…), one per Macro lane (macroLanes): a Macro's value while its
*  automation plays, −1 (the default) while none does, when it plays the value it is set to. */
var MOD_HOST_MACROS = 8;
/** The host's note inputs — a-rate AudioParams the main thread schedules, so notes reach it at their
*  exact frame live and offline alike. `non`/`noff`/`reset` are counters: each change is one note-on,
*  note-off or all-notes-off; `vel`/`rvel` hold the velocity of the latest on/off; `press`/`timbre`
*  are the controllers' current values. */
var MOD_NOTE_PARAMS = [
	"non",
	"noff",
	"reset",
	"vel",
	"rvel",
	"press",
	"timbre",
	"pitch"
];
var clamp01 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
function lutAt(lut, unit) {
	const x = clamp01(unit) * 1023;
	const i = Math.floor(x);
	if (i >= 1023) return lut[1023];
	return lut[i] + (lut[i + 1] - lut[i]) * (x - i);
}
/**
* Studio's modulation host's DSP: the modulation core (plugins/core/mod, as wasm) driving a device's AudioParams. The
* core runs the modulators and gives each modulated parameter's position per sample; this turns it into the offset each
* bound AudioParam needs (LUT(u) − LUT(u₀)).
*/
var ModulationHostCore = class {
	w = modWasm();
	ptr;
	targets = [];
	/** Each target's first channel; target t owns channels [chan[t], chan[t] + luts.length). */
	chan = [];
	baseUnits = /* @__PURE__ */ new Float64Array(32);
	liveUnits = /* @__PURE__ */ new Float64Array(32);
	modulatorCount = 0;
	handles = /* @__PURE__ */ new Map();
	nextHandle = 1;
	handleOf = (id) => {
		let h = this.handles.get(id);
		if (h === void 0) {
			h = this.nextHandle++;
			this.handles.set(id, h);
		}
		return h;
	};
	constructor(sr) {
		this.ptr = this.w.mod_create(sr, 1);
	}
	/** Replace the modulators, routings and modulated parameters. A modulator that survives (same id and type) keeps
	*  its running state, so editing a knob or a routing never restarts an envelope. */
	setStructure(modulators, routings, targets) {
		this.targets = targets.slice(0, 32);
		this.chan = [];
		let c = 0;
		for (const t of this.targets) {
			this.chan.push(c);
			c += t.luts.length;
		}
		this.modulatorCount = Math.min(modulators.length, 16);
		this.outputCounts = modulators.slice(0, 16).map((m) => MODULATOR_INFO[m.type].outputs.length);
		stageModStructure(modWasmStager(this.w, this.ptr), modulators, routings, this.targets, this.handleOf);
		const kept = modulators.slice(0, 16), lanes = macroLanes(kept);
		this.laneMods = Array.from({ length: MOD_HOST_MACROS }, () => -1);
		this.laneValues = Array.from({ length: MOD_HOST_MACROS }, () => 0);
		kept.forEach((m, i) => {
			const l = lanes.get(m.id);
			if (l !== void 0) {
				this.laneMods[l] = i;
				this.laneValues[l] = m.params.value ?? 0;
			}
		});
		this.applied.fill(-1);
		this.paramTargets = modulatorParamTargets(modulators.slice(0, 16), routings);
	}
	paramTargets = [];
	/** Replace the transport timeline (sorted by frame; an empty list keeps the old one). A new timeline is playback
	*  starting at its first anchor (setModulationTransport is called on play): a one-shot Segments on the transport plays
	*  from there. */
	setTransport(anchors) {
		if (!anchors.length) return;
		this.w.mod_transport_begin(this.ptr);
		for (const a of anchors) this.w.mod_transport_add(this.ptr, a.frame, a.beat, a.bpm);
		this.w.mod_transport_commit(this.ptr);
		this.pushEvents([{
			frame: anchors[0].frame,
			type: "start"
		}]);
	}
	/** Queue events (any order); each is applied at its frame. */
	pushEvents(events) {
		for (const e of events) {
			const value = e.type === "noteOn" || e.type === "noteOff" ? e.velocity : e.type === "allOff" || e.type === "start" || e.type === "stop" ? 0 : e.value;
			this.w.mod_push_event(this.ptr, e.frame, MOD_EVENT[e.type], -1, e.type === "noteOn" ? e.note ?? 60 : 60, value);
		}
	}
	/** Quarter notes to a bar (Transport's `bar`). */
	setMeter(beatsPerBar) {
		this.w.mod_set_meter(this.ptr, beatsPerBar);
	}
	/** The transport position at a context frame (frames before the first anchor extrapolate back). */
	beatAt(frame) {
		return this.w.mod_beat_at(this.ptr, frame);
	}
	/** Render `frames` samples starting at context frame `startFrame`. `bases[t]` is target t's base value (parameter
	*  units) for this block; `input` the device's input channels (may be empty); `out[c]` receives channel c's
	*  AudioParam offset. */
	process(startFrame, frames, bases, input, out) {
		const w = this.w;
		const nT = this.targets.length;
		const inputs = Math.min(2, input.length);
		if (frames > this.ioFrames) this.ioFrames = frames;
		const io = w.mod_io(this.ptr, this.ioFrames);
		const heap = new Float32Array(w.memory.buffer, io, 4 * this.ioFrames);
		for (let ch = 0; ch < inputs; ch++) heap.set(input[ch].subarray(0, frames), ch * this.ioFrames);
		const b = new Float64Array(w.memory.buffer, w.mod_bases(this.ptr), 32);
		for (let t = 0; t < nT; t++) b[t] = bases[t];
		w.mod_process(this.ptr, startFrame, frames, inputs, 0, nT > 0 ? 1 : 0);
		for (let c = 0; c < out.length; c++) out[c].fill(0);
		if (nT === 0) return;
		const units = new Float64Array(w.memory.buffer, w.mod_units(this.ptr), nT * frames);
		for (let t = 0; t < nT; t++) {
			const u0 = w.mod_base_unit(this.ptr, t);
			this.baseUnits[t] = u0;
			this.liveUnits[t] = w.mod_live_unit(this.ptr, t);
			const luts = this.targets[t].luts;
			for (let j = 0; j < luts.length; j++) {
				const ch = out[this.chan[t] + j];
				if (!ch) continue;
				const at0 = lutAt(luts[j], u0);
				for (let n = 0; n < frames; n++) ch[n] = lutAt(luts[j], units[t * frames + n]) - at0;
			}
		}
	}
	/** Each modulator now, for the Mod panel's pictures: its first output, its place (ModCore::modulatorPosition), every
	*  output of one with several (null for the rest), whether it swings both ways (1/0), its trigger restarts, and each
	*  routed modulator setting's position. */
	modulatorTelemetry() {
		const n = this.modulatorCount, w = this.w, p = this.ptr;
		return {
			mods: Array.from({ length: n }, (_, i) => w.mod_modulator_value(p, i, 0)),
			positions: Array.from({ length: n }, (_, i) => w.mod_modulator_position(p, i)),
			outputs: Array.from({ length: n }, (_, i) => this.outputCounts[i] > 1 ? Array.from({ length: this.outputCounts[i] }, (_, o) => w.mod_modulator_value(p, i, o)) : null),
			bipolar: Array.from({ length: n }, (_, i) => w.mod_modulator_bipolar(p, i)),
			restarts: Array.from({ length: n }, (_, i) => w.mod_modulator_restarts(p, i)),
			paramUnits: Object.fromEntries(this.paramTargets.map((t) => [t.key, w.mod_modulator_param_unit(p, t.modulator, t.param)]))
		};
	}
	outputCounts = [];
	/** Each Macro lane's automation this block (`mac0`… : a value 0..1, or MACRO_UNAUTOMATED): an automated Macro plays
	*  it; one whose automation stopped goes back to the value it is set to. */
	applyMacros(lanes) {
		for (let l = 0; l < MOD_HOST_MACROS; l++) {
			const v = lanes[l] ?? -1, i = this.laneMods[l];
			if (i < 0 || v === this.applied[l]) continue;
			this.applied[l] = v;
			this.w.mod_live_param(this.ptr, i, 0, v >= 0 ? Math.min(1, v) : this.laneValues[l]);
		}
	}
	laneMods = [];
	laneValues = [];
	applied = new Float64Array(MOD_HOST_MACROS).fill(-1);
	/** Frees the core (its handle is dead after). */
	dispose() {
		this.w.mod_destroy(this.ptr);
	}
	ioFrames = 0;
};
//#endregion
//#region src/worklets/modulation-host.worklet.ts
var TELEMETRY_FRAMES = 1600;
var at = (a, n) => a ? a.length > 1 ? a[n] : a[0] : 0;
var ModulationHostProcessor = class extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return [
			...Array.from({ length: 32 }, (_, i) => ({
				name: `b${i}`,
				defaultValue: 0,
				minValue: -34e37,
				maxValue: 34e37,
				automationRate: "k-rate"
			})),
			...MOD_NOTE_PARAMS.map((name) => ({
				name,
				defaultValue: 0,
				minValue: -34e37,
				maxValue: 34e37,
				automationRate: "a-rate"
			})),
			...Array.from({ length: MOD_HOST_MACROS }, (_, i) => ({
				name: `mac${i}`,
				defaultValue: -1,
				minValue: -1,
				maxValue: 1,
				automationRate: "k-rate"
			}))
		];
	}
	core = new ModulationHostCore(sampleRate);
	bases = /* @__PURE__ */ new Float64Array(32);
	macros = new Float64Array(MOD_HOST_MACROS);
	dead = false;
	telemetry;
	sinceTelemetry = 0;
	/** Last seen value of each note param — a change is an event. */
	last = {
		non: 0,
		noff: 0,
		reset: 0,
		press: 0,
		timbre: 0
	};
	constructor(options) {
		super();
		const o = options?.processorOptions;
		if (o) {
			this.core.setStructure(o.structure.modulators, o.structure.routings, o.structure.targets);
			if (o.transport) this.core.setTransport(o.transport);
			if (o.beatsPerBar) this.core.setMeter(o.beatsPerBar);
		}
		this.telemetry = o?.telemetry !== false;
		this.port.onmessage = (event) => {
			const m = event.data;
			if (this.dead) return;
			if (m.type === "stop") {
				this.dead = true;
				this.core.dispose();
				this.port.onmessage = null;
			} else if (m.type === "structure") this.core.setStructure(m.structure.modulators, m.structure.routings, m.structure.targets);
			else if (m.type === "transport") {
				this.core.setTransport(m.anchors);
				if (m.beatsPerBar) this.core.setMeter(m.beatsPerBar);
			} else if (m.type === "transportStop") this.core.pushEvents([{
				frame: m.frame,
				type: "stop"
			}]);
		};
	}
	/** Turn this block's note-param changes into events at their frames. */
	noteEvents(p, frames) {
		const { non, noff, reset, vel, rvel, press, timbre, pitch } = p;
		const l = this.last;
		const steady = (a, v) => !a || a.length === 1 && a[0] === v;
		if (steady(non, l.non) && steady(noff, l.noff) && steady(reset, l.reset) && steady(press, l.press) && steady(timbre, l.timbre)) return null;
		const events = [];
		for (let n = 0; n < frames; n++) {
			const frame = currentFrame + n;
			const on = at(non, n), off = at(noff, n), rs = at(reset, n), pr = at(press, n), tb = at(timbre, n);
			if (on !== l.non) {
				events.push({
					frame,
					type: "noteOn",
					velocity: at(vel, n),
					note: pitch ? at(pitch, n) : 60
				});
				l.non = on;
			}
			if (off !== l.noff) {
				events.push({
					frame,
					type: "noteOff",
					velocity: at(rvel, n)
				});
				l.noff = off;
			}
			if (rs !== l.reset) {
				events.push({
					frame,
					type: "allOff"
				});
				l.reset = rs;
			}
			if (pr !== l.press) {
				events.push({
					frame,
					type: "pressure",
					value: pr
				});
				l.press = pr;
			}
			if (tb !== l.timbre) {
				events.push({
					frame,
					type: "timbre",
					value: tb
				});
				l.timbre = tb;
			}
		}
		return events;
	}
	process(inputs, outputs, parameters) {
		if (this.dead) return false;
		const out = outputs[0] ?? [];
		const frames = out[0]?.length ?? 128;
		for (let i = 0; i < 32; i++) this.bases[i] = parameters[`b${i}`]?.[0] ?? 0;
		for (let i = 0; i < MOD_HOST_MACROS; i++) this.macros[i] = parameters[`mac${i}`]?.[0] ?? -1;
		this.core.applyMacros(this.macros);
		const events = this.noteEvents(parameters, frames);
		if (events?.length) this.core.pushEvents(events);
		this.core.process(currentFrame, frames, this.bases, inputs[0] ?? [], out);
		if (this.telemetry) {
			this.sinceTelemetry += frames;
			if (this.sinceTelemetry >= TELEMETRY_FRAMES) {
				this.sinceTelemetry = 0;
				this.port.postMessage({
					units: Array.from(this.core.liveUnits),
					...this.core.modulatorTelemetry()
				});
			}
		}
		return true;
	}
};
registerProcessor("modulation-host-processor", ModulationHostProcessor);
//#endregion
