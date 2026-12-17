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
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/eq-cmd-grab/plugins/core/mod/mod-core.wasm
var mod_core_default = "AGFzbQEAAAABlgImYAF/AX9gAX8AYAN/f38AYAF8AXxgA39/fwF/YAR/f39/AGACf38BfGAEf39/fwF/YAAAYAJ/fwF/YAR/f398AGADf39/AXxgAnx/AX9gAnx8AXxgAnx/AXxgBX9/f39/AGACf38AYAR/fn9/AX9gDH9/f39/fH9/f39/fwF/YAZ/f398fHwAYAZ/fHx/fH8Bf2AGf39/f3x/AX9gB39/f39/fH8Bf2AEf3x8fABgAn98AGAGf3x/f3x8AGAGf3x/f39/AGACf3wBf2AFf398fHwAYAR/f39/AXxgAn98AXxgBH98fHwBfGAEf398fwF8YAV8fH98fAF8YAN/fn8BfmACfn8Bf2AHf3x/f39/fwF/YAABfwKMAQQDZW52H2Vtc2NyaXB0ZW5fbm90aWZ5X21lbW9yeV9ncm93dGgAARZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX2Nsb3NlAAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQAHFndhc2lfc25hcHNob3RfcHJldmlldzEHZmRfc2VlawARA1pZCAwBCQICCAAAAAESCgoTBRQVAhYFCgEHAgEXARgZGhscBgYGCwsdBgkLBh4HHyAhAwMMAwMDAw0IDQ4FAgUPCQIFAgAAAAEABCIACQ4HAgACIw8kEAEBJRAEBQFwAQcHBQYBASCAgAIGCAF/AUHgsAULB/wFKQZtZW1vcnkCAAptb2RfY3JlYXRlAAULbW9kX2Rlc3Ryb3kABgZtb2RfaW8ABwxtb2RfZXh0ZXJuYWwACwltb2RfdW5pdHMADAltb2RfYmFzZXMADQltb2RfYmVnaW4ADhFtb2RfYWRkX21vZHVsYXRvcgAPDW1vZF9zZXRfcGFyYW0AEAxtb2Rfc2V0X3N0ZXAAEQ1tb2Rfc2V0X3BvaW50ABISbW9kX3NldF9wb2ludF9raW5kABMObW9kX2FkZF90YXJnZXQAFA9tb2RfYWRkX3JvdXRpbmcAFRVtb2Rfc2V0X3JvdXRpbmdfY3VydmUAFhltb2RfYWRkX21vZHVsYXRvcl9yb3V0aW5nABcVbW9kX3NldF9yb3V0aW5nX3NjYWxlABgObW9kX2xpdmVfcGFyYW0AGQptb2RfY29tbWl0ABoTbW9kX3RyYW5zcG9ydF9iZWdpbgAdEW1vZF90cmFuc3BvcnRfYWRkAB4UbW9kX3RyYW5zcG9ydF9jb21taXQAHw1tb2Rfc2V0X21ldGVyACAObW9kX3B1c2hfZXZlbnQAIQttb2RfcHJvY2VzcwAiDW1vZF9saXZlX3VuaXQAJQ1tb2RfYmFzZV91bml0ACYObW9kX3ZvaWNlX3VuaXQAKBNtb2RfbW9kdWxhdG9yX3ZhbHVlACkZbW9kX21vZHVsYXRvcl92b2ljZV92YWx1ZQAqFm1vZF9tb2R1bGF0b3JfcG9zaXRpb24AKxVtb2RfbW9kdWxhdG9yX2JpcG9sYXIALBhtb2RfbW9kdWxhdG9yX3BhcmFtX3VuaXQALRZtb2RfbW9kdWxhdG9yX3Jlc3RhcnRzAC4LbW9kX2JlYXRfYXQALxlfX2luZGlyZWN0X2Z1bmN0aW9uX3RhYmxlAQALX2luaXRpYWxpemUAPAhzZXRUaHJldwBcGV9lbXNjcmlwdGVuX3N0YWNrX3Jlc3RvcmUAWhxlbXNjcmlwdGVuX3N0YWNrX2dldF9jdXJyZW50AFsJDAEAQQELBgRLTE1XWAwCrwMKvN4EWS8AQdSvAUHgsAU2AgBBvK8BQSo2AgBB2K8BQYCABDYCAEHcrwFBoKsBKAIANgIAC8wsAgV/A3xB2LAbEEkiAyAARAAAAAAAcOdAIABEAAAAAAAAAABkGyIARAAAAAAAcOdAIABEAAAAAAAAAABkGzkDACADQRBBASABIAFBAUwbIgEgAUEQThsiATYCDCADIAE2AgggA0EQaiEFA0AgBSAGaiIEQQE7AQggBEL/////DzcDACAEQRBqQQBB5AL8CwAgBEKAgICAgICA+D83A/gCQYADIQIDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIAJBgAJqIgJBgBNHDQALIARBADYCmBMgBEKAgICAcDcDkBMgBEKAgICAcDcDiBMgBEKAgICAcDcDgBMgBkGgE2oiBkGAtAJHDQALIANBADYCkLQCQYi0AiECA0AgAiAFaiIBQQA2AlwgAUKAgICAcDcCVCABQoCAgIBwNwJMIAFBADoASCABQgA3A0AgAUIANwI0IAFCADcCLCABQoCAgIBwNwIkIAFCgICAgHA3AhwgAUEAOgAYIAFCADcDECABQQA2AgggAUIANwMAIAJB4ABqIgJBiMwCRw0ACyADQQA2ApjMAkGQzAIhAgNAIAIgBWoiAUEAOgCYASABQoCAgICAgID4PzcDkAEgAUEANgKIASABQoCAgICAgID4PzcDgAEgAUIANwN4IAFBADoAcCABQoCAgICAgID4PzcDaCABQQA2AmAgAUKAgICAgICA+D83A1ggAUIANwNQIAFBADoASCABQoCAgICAgID4PzcDQCABQQA2AjggAUKAgICAgICA+D83AzAgAUIANwMoIAFBADoAICABQoCAgICAgID4PzcDGCABQQA2AhAgAUKAgICAgICA+D83AwggAUIANwMAIAJBoAFqIgJBkOwDRw0ACyADQQA2AqDsAyADQajsA2ohBUEAIQYDQCAFIAZqIgRBATsBCCAEQv////8PNwMAIARBEGpBAEHkAvwLACAEQoCAgICAgID4PzcD+AJBgAMhAgNAIAIgBGoiAUEANgIYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDICABQgA3AyggAUIANwMwIAFBADYCOCABQgA3A0AgAUIANwNIIAFCADcDUCABQQA2AlggAUIANwNgIAFCADcDaCABQgA3A3AgAUEANgJ4IAFBADYCmAEgAUIANwOQASABQgA3A4gBIAFCADcDgAEgAUEANgK4ASABQgA3A7ABIAFCADcDqAEgAUIANwOgASABQgA3A8ABIAFCADcDyAEgAUIANwPQASABQQA2AtgBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFBADYC+AEgAkGAAmoiAkGAE0cNAAsgBEEANgKYEyAEQoCAgIBwNwOQEyAEQoCAgIBwNwOIEyAEQoCAgIBwNwOAEyAGQaATaiIGQYC0AkcNAAsgA0EANgKooAZBiLQCIQIDQCACIAVqIgFBADYCXCABQoCAgIBwNwJUIAFCgICAgHA3AkwgAUEAOgBIIAFCADcDQCABQgA3AjQgAUIANwIsIAFCgICAgHA3AiQgAUKAgICAcDcCHCABQQA6ABggAUIANwMQIAFBADYCCCABQgA3AwAgAkHgAGoiAkGIzAJHDQALIANBADYCsLgGQZDMAiECA0AgAiAFaiIBQQA6AJgBIAFCgICAgICAgPg/NwOQASABQQA2AogBIAFCgICAgICAgPg/NwOAASABQgA3A3ggAUEAOgBwIAFCgICAgICAgPg/NwNoIAFBADYCYCABQoCAgICAgID4PzcDWCABQgA3A1AgAUEAOgBIIAFCgICAgICAgPg/NwNAIAFBADYCOCABQoCAgICAgID4PzcDMCABQgA3AyggAUEAOgAgIAFCgICAgICAgPg/NwMYIAFBADYCECABQoCAgICAgID4PzcDCCABQgA3AwAgAkGgAWoiAkGQ7ANHDQALIANBADYCuNgHQcDYByEGA0AgAyAGaiICQQE7AQggAkL/////DzcDACACQRBqQQBB5AL8CwAgAkKAgICAgICA+D83A/gCQYADIQQDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIARBgAJqIgRBgBNHDQALIAJBADYCmBMgAkKAgICAcDcDkBMgAkKAgICAcDcDiBMgAkKAgICAcDcDgBMgAkGgE2pBAEGQBPwLACACQgA3A9gXIAJBADYC0BcgAkKAgICAgICA/P8ANwPIFyACQoCAgICAgID8/wA3A8AXIAJCADcDuBcgAkKAgICAgICA/P8ANwOwFyACQgA3A+AXIAJCADcD6BcgAkIANwPwFyACQoCAgICAgICnwAA3A/gXIAJBgBhqQQBBtA78CwAgAkEAOwHoJiACQgA3A+AmIAJCADcD2CYgAkIANwPQJiACQgA3A8gmIAJCADcDwCYgAkIANwO4JiACQQE6AOomIAJB6yZqQQBByQD8CwAgAkG4J2pBAEHCAfwLACACQgA3A5ApIAJCADcDiCkgAkIANwOAKSACQn83A5gpIAJCfzcDoCkgAkJ/NwOoKSACQgA3A8gpIAJBADYCwCkgAkKAgICAgICA+D83A7gpIAJC/////x83A7ApIAJCADcD0CkgAkIANwPgKSACQoCAgICAgID4/wA3A9gpIAJCADcD6CkgAkKAgICAgICA/P8ANwPwKSACQfgpakEAQYAB/AsAIAJCADcDmCsgAkKAgICAgICA+D83A5ArIAJCADcDiCsgAkEBOgCAKyACQoCAgICAgID8/wA3A/gqIAJCADcDoCsgAkIANwOoKyACQgA3A7ArIAJCADcD0CsgAkKAgICAgICA+L9/NwPIKyACQoCAgICAgID4v383A8ArIAJBBzYCvCsgAkEBOgC4KyACQgA3A9grIAJCADcD4CsgAkIANwPoKyACQgA3A/ArIAJCADcD+CsgAkKAgICAgICA+L9/NwOALCACQgA3A4gsIAJCgICAgICAgPg/NwOQLCACQgA3A7AsIAJCADcDqCwgAkIANwOgLCACQgA3A5gsIAJBADYCxCwgAkEANgL4LCACQgA3A/AsIAJCgICAgICAgPg/NwPoLCACQoCAgICAgID4PzcD4CwgAkIANwPYLCACQoCAgICAgID4v383A9AsIAJCgICAgICAgITAADcDyCwgAkEAOgDALCACQoCAgICAgNDHQDcDuCxBwKgNIQUgBkGALWoiBkHAqA1HDQALA0AgAyAFaiICQQE7AQggAkL/////DzcDACACQRBqQQBB5AL8CwAgAkKAgICAgICA+D83A/gCQYADIQQDQCACIARqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIARBgAJqIgRBgBNHDQALIAJBADYCmBMgAkKAgICAcDcDkBMgAkKAgICAcDcDiBMgAkKAgICAcDcDgBMgAkGgE2pBAEGQBPwLACACQgA3A9gXIAJBADYC0BcgAkKAgICAgICA/P8ANwPIFyACQoCAgICAgID8/wA3A8AXIAJCADcDuBcgAkKAgICAgICA/P8ANwOwFyACQgA3A+AXIAJCADcD6BcgAkIANwPwFyACQoCAgICAgICnwAA3A/gXIAJBgBhqQQBBtA78CwAgAkEAOwHoJiACQgA3A+AmIAJCADcD2CYgAkIANwPQJiACQgA3A8gmIAJCADcDwCYgAkIANwO4JiACQQE6AOomIAJB6yZqQQBByQD8CwAgAkG4J2pBAEHCAfwLACACQgA3A5ApIAJCADcDiCkgAkIANwOAKSACQn83A5gpIAJCfzcDoCkgAkJ/NwOoKSACQgA3A8gpIAJBADYCwCkgAkKAgICAgICA+D83A7gpIAJC/////x83A7ApIAJCADcD0CkgAkIANwPgKSACQoCAgICAgID4/wA3A9gpIAJCADcD6CkgAkKAgICAgICA/P8ANwPwKSACQfgpakEAQYAB/AsAIAJCADcDmCsgAkKAgICAgICA+D83A5ArIAJCADcDiCsgAkEBOgCAKyACQoCAgICAgID8/wA3A/gqIAJCADcDoCsgAkIANwOoKyACQgA3A7ArIAJCADcD0CsgAkKAgICAgICA+L9/NwPIKyACQoCAgICAgID4v383A8ArIAJBBzYCvCsgAkEBOgC4KyACQgA3A9grIAJCADcD4CsgAkIANwPoKyACQgA3A/ArIAJCADcD+CsgAkKAgICAgICA+L9/NwOALCACQgA3A4gsIAJCgICAgICAgPg/NwOQLCACQgA3A7AsIAJCADcDqCwgAkIANwOgLCACQgA3A5gsIAJBADYCxCwgAkEANgL4LCACQgA3A/AsIAJCgICAgICAgPg/NwPoLCACQoCAgICAgID4PzcD4CwgAkIANwPYLCACQoCAgICAgID4v383A9AsIAJCgICAgICAgITAADcDyCwgAkEAOgDALCACQoCAgICAgNDHQDcDuCwgBUGALWoiBUHA+BJHDQALIANBwPgSakEAQcgA/AsAQYj5EiECA0AgAiADaiIBQQA2AlwgAUKAgICAcDcCVCABQoCAgIBwNwJMIAFBADoASCABQgA3A0AgAUIANwI0IAFCADcCLCABQoCAgIBwNwIkIAFCgICAgHA3AhwgAUEAOgAYIAFCADcDECABQQA2AgggAUIANwMAIAJB4ABqIgJBiJETRw0ACyADQQA2AoiRE0GQkRMhAgNAIAIgA2oiAUEANgJcIAFCgICAgHA3AlQgAUKAgICAcDcCTCABQQA6AEggAUIANwNAIAFCADcCNCABQgA3AiwgAUKAgICAcDcCJCABQoCAgIBwNwIcIAFBADoAGCABQgA3AxAgAUEANgIIIAFCADcDACACQeAAaiICQZCpE0cNAAsgA0EANgKQqRMgA0GgvRRqQQBBgIAE/AsAIANBmKkTakEAQYWUAfwLAEGgvRghAgNAIAIgA2oiAUJ/NwNIIAFCADcDQCABQoCAgICAgICnwAA3AzggAUKAgICAcDcDMCABQgA3AyggAUJ/NwMgIAFCADcDGCABQoCAgICAgICnwAA3AxAgAUKAgICAcDcDCCABQgA3AwAgAkHQAGoiAkGg3RlHDQALIANBoN0ZakEAQcwB/AsAIANB7N4ZakH/AUHEAPwLAEGw3xkhAgNAIAIgA2oiAUIANwMIIAFCADcDACABQgA3AxggAUKAgICAgICAr8AANwMQIAFCADcDICABQgA3AzAgAUKAgICAgICAr8AANwMoIAFCADcDOCABQgA3A0ggAUKAgICAgICAr8AANwNAIAFCADcDUCABQoCAgICAgICvwAA3A1ggAkHgAGoiAkGw6xlHDQALIANCADcD8OsZIANCgICAgICAgPg/NwPo6xkgA0KtgoCA4PgANwPg6xkgA0KBgICAwAE3A9jrGSADQoCAgICAgNzjwAA3A9DrGSADQgA3A8jrGSADQQA2AsDrGSADQn83A7jrGSADQQA2ArTrGSADQgA3A/jrGSADQgA3A4DsGSADQgA3A4jsGSADQQA6AICCGyADQgA3A/iBGyADQoCAgICAgID4PzcDkOwZIANBmOwZakEAQdyVAfwLACADQQA7AYiCGyADQYyCG2pBAEGNAvwLACADQgA3A7DfGSADQoCAgICAgICIwAA3A6CEGyADQgA3A7jfGSADQQE2ArDrGSADQoCAgICAgICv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AygCAEYEQCADKAIEIARGDQMLIAFBAWoiASAJRw0ACwsgGEEAQfgS/AsAIAVCgICAgICAgPg/NwP4AiAFQQA2AvACIAVBAToACCAFQv////8PNwMAQYADIQMDQCADIAVqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIANBgAJqIgNBgBNHDQALIAVBADYCmBMgBUKAgICAcDcDkBMgBUKAgICAcDcDiBMgBUKAgICAcDcDgBMgHkEAQZAE/AsAIAVBADYC0BcgBUKAgICAgICA/P8ANwPIFyAFQoCAgICAgID8/wA3A8AXIAVCADcDuBcgBUKAgICAgICA/P8ANwOwFyAOQgA3AxggDkIANwMQIA5CADcDCCAOQgA3AwAgBUKAgICAgICAp8AANwP4FyAdQQBBtA78CwAgC0EAOwEwIAtCADcDKCALQgA3AyAgC0IANwMYIAtCADcDECALQgA3AwggC0IANwMAIAVBAToA6iYgH0EAQckA/AsAIBxBAEHCAfwLACAUQgA3AxAgFEIANwMIIBRCADcDACAMQX82AhggDEJ/NwMQIAxCfzcDCCAMQn83AwAgBUEANgLAKSAFQoCAgICAgID4PzcDuCkgBUEBNgK0KSATQgA3AwggE0IANwMAIAVCgICAgICAgPj/ADcD2CkgFkIANwMIIBZCADcDACAFQoCAgICAgID8/wA3A/ApIBtBAEGAAfwLACAFQQE6AIArIAVCgICAgICAgPz/ADcD+CogCkIANwMwIApCADcDKCAKQgA3AyAgCkIANwMYIApCADcDECAKQgA3AwggCkIANwMAIAVCgICAgICAgPg/NwOQKyANQgA3AxggDUIANwMQIA1CADcDCCANQgA3AwAgBUKAgICAgICA+L9/NwPIKyAFQoCAgICAgID4v383A8ArIAVBBzYCvCsgBUEBOgC4KyAQQgA3AyggEEIANwMgIBBCADcDGCAQQgA3AxAgEEIANwMIIBBCADcDACAFQoCAgICAgID4PzcDkCwgBUIANwOILCAFQoCAgICAgID4v383A4AsIA9CADcDKCAPQgA3AyAgD0IANwMYIA9CADcDECAPQgA3AwggD0IANwMAIAVBADYC+CwgBUIANwPwLCAFQoCAgICAgID4PzcD6CwgBUKAgICAgICA+D83A+AsIAVCADcD2CwgBUKAgICAgICA+L9/NwPQLCAFQoCAgICAgICEwAA3A8gsIAVBADYCxCwgBUKAgICAgIDQx0A3A7gsIBUgEUGALWxqIAVB/Cz8CgAAIAUoAoQtIQQMAQsgFSARQYAtbGogA0H8LPwKAAALIBUgEUGALWxqIgcgBUGALWpBnBP8CgAAAkAgBEEXTwRAIAdCfzcDmCkgB0L/////HzcDsCkgB0J/NwOoKUF/IQIgB0F/NgKgKQwBC0EBIARBuAZsIhIoAqATIgEgAUEBTBshAiASQaANaiEBQQAhAwJAA0AgASADQQZ0aikDACIgQoCAgIBwg0KAgICA4ABRBEAgIKciCCgAAEH05KW7BnMgCC8ABEHJ3AFzckUNAgsgA0EBaiIDIAJHDQALQX8hAwsgByADNgKYKUEAIQMCQANAIAEgA0EGdGopAwAiIEKAgICAcINCgICAgMAAUQRAICCnKAAAQezejdsGRg0CCyADQQFqIgMgAkcNAAtBfyEDCyAHIAM2AqgpQQAhAwJAA0AgASADQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAABB8/K5mwZGDQILIANBAWoiAyACRw0AC0F/IQMLIAcgAzYCsClBASASKAKgEyIDIANBAUwbIQNBpQtB8gogBEEIRiISGyEIQQAhAgJAA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICAwABRBEAgIKcoAAAgCCgAAEYNAgsgAkEBaiICIANHDQALQX8hAgsgByACNgKsKSAHQX9BASASGzYCtClBACECAkADQCABIAJBBnRqKQMAIiBCgICAgHCDQoCAgIAwUQRAICCnIggvAABB6dwBcyAILQACQcEAc3JFDQILIAJBAWoiAiADRw0AC0F/IQILIAcgAjYCnClBACECAkADQCABIAJBBnRqKQMAIiBCgICAgHCDQoCAgIAwUQRAICCnIggvAABB6dwBcyAILQACQcIAc3JFDQILIAJBAWoiAiADRw0AC0F/IQILIAcgAjYCoClBACECA0AgASACQQZ0aikDACIgQoCAgIBwg0KAgICA4ABRBEAgIKciCCgAAEHh2r2rB3MgCC8ABEHu6AFzckUNAgsgAkEBaiICIANHDQALQX8hAgsgByACNgKkKSAFLQCILSAEQQdGcSAZciEZIBFBAWoiESAAKALA+BIiAUgNAAsLAkAgAUEATA0AIABBwNgHaiEGQQAhAgNAAkACQCAGIAJBgC1saiIDKAKEEyIEQQBIDQAgASAETA0AIAIgBEcNAQsgA0F/NgKEEwsCQAJAIAMoAowTIgRBAEgNACABIARMDQAgAiAERw0BCyADQX82AowTCwJAAkAgAygClBMiBEEASA0AIAEgBEwNACACIARHDQELIANBfzYClBMLIAJBAWoiAiABRw0ACyAAQcDYB2ohBEEAIQMDQAJAIAQgA0GALWxqIgEoAoQTIgJBAEgNACAAIAIgA0EAEBtFDQAgAUF/NgKEEwsCQCABKAKMEyICQQBIDQAgACACIANBABAbRQ0AIAFBfzYCjBMLAkAgASgClBMiAkEASA0AIAAgAiADQQAQG0UNACABQX82ApQTCyADQQFqIgMgACgCwPgSIgFIDQALIAFBAEwNACABQQNxIQkgAEHA2AdqIQZBACECIAFBBE8EQCABQfz///8HcSEIQQAhBANAIAYgAkGALWxqIgNBADYCsK4BIANBADYC7K0BIANBADYCsIEBIANBADYC7IABIANBADYCsFQgA0EANgLsUyADQQA2ArAnIANBADYC7CYgAkEEaiECIARBBGoiBCAIRw0ACyAJRQ0BC0EAIQMDQCAGIAJBgC1saiIEQQA2ArAnIARBADYC7CYgAkEBaiECIANBAWoiAyAJRw0ACwtBACECIABBADYCkKkTIAAoArC4BkEASgRAIABBkJETaiEXIABBwNgHaiEUIABBsKAGaiERQQAhBANAIBEgBEEwbGoiASgCBCEKIAEoAgAhAyAFIAEoAhg2AhAgBSABKQMQNwMIIAUgASkDCDcDAAJAIAEoAigiBkEASA0AIAYgACgCwPgSIglODQAgA0EASA0AIAMgCU4NACABKAIsIhBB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Ne856r2ioCAAoaEhAQsgAQu4CQIEfAJ/IwBBEGsiBiQAAkAgAL1CIIinQf////8HcSIFQfvDpP8DTQRAAkAgBUH////xA0sNACAA/AINAEQAAAAAAADwPyEADAILIAAgAKIiASABIAEgASABIAFE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6gokSQFcsZoAH6PqCiRHdRwRZswVa/oKJETFVVVVVVpT+goiECIAVBsubM/gNNBEAgASACoiAARAAAAAAAAACAoqAgAUQAAAAAAADgv6KgRAAAAAAAAPA/oCEADAILRAAAAAAAAPA/RAAAAAAAANI/IAVBgICAAWutQiCGvyAFQYCApP8DSxsiA6EgASACoiAARAAAAAAAAACAoqAgAUQAAAAAAADgP6IgA6GhoCEADAELIAVBgIDA/wdPBEAgACAAoSEADAELIAAgBhA2IQUgBisDACEAAkACQAJAAkAgBUEDcUEBaw4DAQIDAAsgBisDCCECAkAgAL1CIIinQf////8HcSIFQf////EDSw0AIAD8Ag0ARAAAAAAAAPA/IQAMBAsgACAAoiIBIAEgASABIAEgAUTUOIi+6fqovaJExLG0vZ7uIT6gokStUpyAT36SvqCiRJAVyxmgAfo+oKJEd1HBFmzBVr+gokRMVVVVVVWlP6CiIQMgBUGy5sz+A00EQCABIAOiIAAgAqKhIAFEAAAAAAAA4L+ioEQAAAAAAADwP6AhAAwEC0QAAAAAAADwP0QAAAAAAADSPyAFQYCAgAFrrUIghr8gBUGAgKT/A0sbIgShIAEgA6IgACACoqEgAUQAAAAAAADgP6IgBKGhoCEADAMLIAD8AkUgAL1CgICAgICAgOD/AINC/////////58+WHEEfCAABSAAIAAgACAAoiIBoiICRElVVVVVVcU/oiABIAYrAwgiA0QAAAAAAADgP6IgAiABIAEgASABRHzVz1o62eU9okTrnCuK5uVavqCiRH3+sVfjHcc+oKJE1WHBGaABKr+gokSm+BARERGBP6CioaIgA6GgoQuaIQAMAgsgBisDCCECAnwgAL1CIIinQf////8HcSIFQf////EDTQRARAAAAAAAAPA/IAD8AkUNARoLIAAgAKIiASABIAEgASABIAFE1DiIvun6qL2iRMSxtL2e7iE+oKJErVKcgE9+kr6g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IAxBkARqTQ0BA0AgBkEBayIGQTA6AAAgBiAMQZAEaksNAAsMAQsgACAGQQEQUiAGQQFqIQYgCyANckUNACAAQaIMQQEQUgsgACAGIAggBmsiAyALIAMgC0gbEFIgCyADayELIAdBBGoiByAKTw0BIAtBAE4NAAsLIABBMCALQRJqQRJBABBWIAAgDiASIA5rEFIMAgsgCyEGCyAAQTAgBkEJakEJQQAQVgsgAEEgIAIgBSAEQYDAAHMQViACIAUgAiAFShshCgwBCyATIAVBGnRBH3VBCXFqIQ8CQCADQQxLDQAgDy0AACEGRAAAAAAAAPA/QTQgA0ECdGsQPiEYIAZBLUYEQCAYIAGaIBihoJohAQwBCyABIBigIBihIQELIBIgDCgCrAQiByAHQR91IgZzIAZrrSASEFUiBkYEQCAGQQFrIgZBMDoAACAMKAKsBCEHCyAQQQJyIQ4gBUEgcSEJIAZBAmsiDSAFQQ9qOgAAIAZBAWtBLUErIAdBAEgbOgAAIARBCHFFIANBAExxIQggDEGQBGohBwNAIAciBiAB/AIiB0HgqQFqLQAAIAlyOgAAIAEgB7ehRAAAAAAAADBAoiEBAkAgBkEBaiIHIAxBkARqa0EBRw0AIAFEAAAAAAAAAABhIAhxDQAgBkEuOgABIAZBAmohBwsgAUQAAAAAAAAAAGINAAtBfyEKIANB+////wcgECASIA1rIglqa0oNACAAQSAgAiADQQJqIAcgDEGQBGprIgYgBkECayADSBsgBiADGyIIIAkgDmpqIgcgBBBWIAAgDyAOEFIgAEEwIAIgByAEQYCABHMQViAAIAxBkARqIAYQUiAAQTAgCCAGa0EAQQAQViAAIA0gCRBSIABBICACIAcgBEGAwABzEFYgAiAHIAIgB0obIQoLIAxBsARqJAAgCgu5BQIGfgN/IAEgASgCAEEHakF4cSIBQRBqNgIAIAAgASkDACECIAEpAwghBiMAQSBrIgkkACAGQv///////z+DIQMCfiAGQjCIQv//AYMiBKciCEGB+ABrQf0PTQRAIANCBIYgAkI8iIQhAyAIQYD4AGutIQQCQCACQv//////////D4MiAkKBgICAgICAgAhaBEAgA0IBfCEDDAELIAJCgICAgICAgIAIUg0AIANCAYMgA3whAwtCACADIANC/////////wdWIggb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";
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
