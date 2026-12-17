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
//#region src/lib/samplerDevice.ts
/** What the instrument node tells the processor, timed: flat [time seconds, kind, a, b] quadruples on the port. */
var SAMPLER_EVENT = {
	noteOn: 0,
	noteOff: 1,
	pedal: 2,
	allOff: 3,
	pressure: 4,
	bend: 5,
	slide: 6,
	noteBend: 7,
	notePressure: 8,
	noteSlide: 9,
	controller: 10
};
/** What a note can do while it sounds (sampler_core.h kExprBend…): Bend in semitones, Pressure and Slide 0…1. */
var NOTE_EXPRESSION = {
	bend: 0,
	pressure: 1,
	slide: 2
};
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
var TAP_FIELD_INDEX = indexOf(SAMPLER_TAP_FIELDS);
var DEVICE_FIELD_INDEX = indexOf(SAMPLER_DEVICE_FIELDS);
var ZONE_FIELD_INDEX = indexOf(SAMPLER_ZONE_FIELDS);
/** A target key's tap slot (`all` for every tap) and field, or null for anything else. */
function parseSamplerTarget(key) {
	const m = key.match(/^tap:(\d+|\*):([a-zA-Z]+)$/);
	if (!m || !(m[2] in TAP_FIELD_INDEX)) return null;
	if (m[1] === "*") return {
		slot: "all",
		field: m[2]
	};
	const slot = Number(m[1]);
	return slot >= 0 && slot < 128 ? {
		slot,
		field: m[2]
	} : null;
}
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
//#endregion
//#region src/lib/schedulableParam.ts
/** Seconds within which an event counts as at the note's own start. A step's lane point and the note
*  on that step reach here through different time conversions and can differ by a rounding error;
*  the note must still read its own step's value. Far below one sample. */
var SAME_INSTANT = 1e-6;
/** A value over context time, for an instrument to read at each note's start. */
var NoteTimeParam = class {
	events = [];
	setValueAtTime(value, when) {
		this.insert({
			when,
			value,
			ramp: false
		});
		return this;
	}
	linearRampToValueAtTime(value, when) {
		this.insert({
			when,
			value,
			ramp: true
		});
		return this;
	}
	/** Drop every event at or after `when`. */
	cancelScheduledValues(when) {
		this.events = this.events.filter((e) => e.when < when);
		return this;
	}
	/** Drop events at or after `when`, holding the value it had there. */
	cancelAndHoldAtTime(when) {
		const held = this.valueAt(when);
		this.cancelScheduledValues(when);
		if (held !== void 0) this.events.push({
			when,
			value: held,
			ramp: false
		});
		return this;
	}
	/** Forget every scheduled value (the authored setting wins again). */
	clear() {
		this.events = [];
	}
	/** The value in effect at `when` (an event within `SAME_INSTANT` after it counts as at it), or
	*  undefined before anything was scheduled. A ramp runs linearly from the previous event's value;
	*  a set holds until the next event. */
	valueAt(when) {
		let prev;
		for (const e of this.events) {
			if (e.when > when + SAME_INSTANT) {
				if (e.ramp && prev) {
					const t = (when - prev.when) / Math.max(1e-9, e.when - prev.when);
					return prev.value + (e.value - prev.value) * t;
				}
				return prev?.value;
			}
			prev = e;
		}
		return prev?.value;
	}
	insert(e) {
		let i = this.events.length;
		while (i > 0 && this.events[i - 1].when > e.when) i--;
		this.events.splice(i, 0, e);
	}
};
//#endregion
//#region \0wasm-base64:/Users/danielrdehaan/Documents/Github Repos/stem-share/.claude/worktrees/eq-cmd-grab/plugins/core/sampler/sampler-core.wasm
var sampler_core_default = "AGFzbQEAAAAB8gM+YAF/AX9gAX8AYAJ/fwBgA39/fwBgAXwBfGADf39/AX9gAABgAn9/AX9gA39/fwF8YAABf2ACf38BfGADf3x/AGAEf39/fABgAn98AGAEf39/fwBgBX9/f39/AGAEf39/fwF/YAN/fn8AYAN/f3wAYAR/fH9/AGACfH8Bf2ADf3x8AGAGf39/f39/AGACf3wBfGACfHwBfGACfH8BfGAEf35/fwF/YBF/f39/f39/f3x8fHx8fH9/fwBgDH9/f39/f3x8f39/fwBgBH98f38BfGAFf39+f38AYAd/fn9/f39+AX5gBX9/f398AGAIf39/f39/f38AYAN/f3wBfGAFf39/fHwAYAV/f398fAF/YAx/f39/f3x/f39/f38Bf2AHf39/fHx8fwBgCH9/f39/fH9/AX9gB39/f39/fH8Bf2AEf3x8fABgBX98f398AGABfwF8YAd/fn9/fn9/AGAFf39/fn8AYAV/f39/fwF8YAh/fHx8fHx8fwF8YAV/f3x8fABgBH98fHwBfGAEf398fwF8YAV8fH98fAF8YAZ/f39/fn8AYAN/fH8BfGAEf358fwF8YAV/fHx8fABgCn9/f3x8fHx/f3wBfGADfHx/AXxgA39+fwF+YAV/f39/fwF/YAJ+fwF/YAd/fH9/f39/AX8CjAEEA2Vudh9lbXNjcmlwdGVuX25vdGlmeV9tZW1vcnlfZ3Jvd3RoAAEWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF9jbG9zZQAAFndhc2lfc25hcHNob3RfcHJldmlldzEIZmRfd3JpdGUAEBZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxB2ZkX3NlZWsAGgPXAdUBBgcFAQEBGwIcAwICAg0CHR4LEREfEQsDICEADRICAgIAAAAAAAAACCIIAAEACAEBFAEBAQkJCSMDJAIFAgwBEgIMAxMLCxMHAAcNBQMCAwElDAwmJygDDgEpAQsMFRUqCAoHCggKDQgBBQYCEwoKAAAAAAkPCQcAAAAAAAArLAYBAQYABgEDAAAAEAMBCi0WLi8wEDEyMwM0NTYDEjcWDxc4FwQEBBQEBAQEBAQ5BBgEBhgZAAAOAw4PBwMOAwABAAU6AAcZOwMAAzwPPQIBAgABAQkCBAUBcAEKCgUHAQGAAoCAAgYIAX8BQbDiEQsHpxFzBm1lbW9yeQIACXNtX2NyZWF0ZQAFCnNtX2Rlc3Ryb3kACAhzbV9yZXNldAAJBnNtX3RhcAAKDXNtX3pvbmVfY291bnQACwdzbV96b25lAAwLc21fa2V5X3J1bGUADQZzbV9jYXAADgdzbV9tb2RlAA8Ic21fc3RhY2sAEAhzbV9nbGlkZQARC3NtX29uZV9zaG90ABIKc21fbm90ZV9vbgATC3NtX25vdGVfb2ZmABUIc21fcGVkYWwAGg1zbV9jb250cm9sbGVyABsMc21fdGFwX3N0YXJ0ABwLc21fdGFwX2dhdGUAHRFzbV9sYXRjaGVkX3N3aXRjaAAeCnNtX2FsbF9vZmYAHwxzbV9zZXRfbGV2ZWwAIA5zbV92b2ljZV9lbmRlZAAhDXNtX3BsYXlfZW5kZWQAIglzbV9hY3RpdmUAJAtzbV9zb3VuZGluZwAlCHNtX3BsYXlzACYRc21fZHJvcHBlZF92b2ljZXMAJxBzbV9kcm9wcGVkX3BsYXlzACgOc21fcG9vbF92b2ljZXMAKQ1zbV9wb29sX3BsYXlzACoOc21fdm9pY2VfZmllbGQAKwtzbV9nbGlkZV9hdAAsDXNtX3BsYXlfZmllbGQALRBzbV9zdGFydGVkX2NvdW50AC4Qc21fY2xlYXJfc3RhcnRlZAAvDHNtX21vZF9jb3VudAAwDHNtX21vZF9maWVsZAAxDHNtX2NsZWFyX21vZAAyDnNhbXBsZXJfY3JlYXRlADQPc2FtcGxlcl9kZXN0cm95ADUNc2FtcGxlcl9yZXNldAA3F3NhbXBsZXJfdGFwX2ZpZWxkX2NvdW50ADgac2FtcGxlcl9kZXZpY2VfZmllbGRfY291bnQAORhzYW1wbGVyX3pvbmVfZmllbGRfY291bnQAOg5zYW1wbGVyX3NhbXBsZQA7FXNhbXBsZXJfc2FtcGxlX3N0cmVhbQA9E3NhbXBsZXJfc2FtcGxlX2RhdGEAPxRzYW1wbGVyX2NsZWFyX3NhbXBsZQBAC3NhbXBsZXJfdGFwAEEOc2FtcGxlcl9kZXZpY2UAQxJzYW1wbGVyX3pvbmVfY291bnQARAxzYW1wbGVyX3pvbmUARRBzYW1wbGVyX2tleV9ydWxlAEYPc2FtcGxlcl9ub3RlX29uAEcQc2FtcGxlcl9ub3RlX29mZgBIDXNhbXBsZXJfcGVkYWwASRJzYW1wbGVyX2NvbnRyb2xsZXIAShhzYW1wbGVyX2NvbnRyb2xsZXJfdmFsdWUASxZzYW1wbGVyX2xhdGNoZWRfc3dpdGNoAEwRc2FtcGxlcl9nYXRlX29wZW4ATQ9zYW1wbGVyX2FsbF9vZmYAThNzYW1wbGVyX3NhbXBsZV9oaXRzAE8Mc2FtcGxlcl9zb2xvAFENc2FtcGxlcl9hbG9uZQBSEXNhbXBsZXJfbW9kX2JlZ2luAFMPc2FtcGxlcl9tb2RfYWRkAFQRc2FtcGxlcl9tb2RfcGFyYW0AVRBzYW1wbGVyX21vZF9zdGVwAFYRc2FtcGxlcl9tb2RfcG9pbnQAVxFzYW1wbGVyX21vZF9yb3V0ZQBYG3NhbXBsZXJfbW9kX3JvdXRlX21vZHVsYXRvcgBZGXNhbXBsZXJfbW9kX3JvdXRpbmdfY3VydmUAWhlzYW1wbGVyX21vZF9yb3V0aW5nX3NjYWxlAFsbc2FtcGxlcl9tb2RfdHJhbnNwb3J0X2JlZ2luAFwZc2FtcGxlcl9tb2RfdHJhbnNwb3J0X2FkZABdHHNhbXBsZXJfbW9kX3RyYW5zcG9ydF9jb21taXQAXhNzYW1wbGVyX21vZF9wbGF5aW5nAF8Wc2FtcGxlcl9tb2RfbGl2ZV9wYXJhbQBgFHNhbXBsZXJfbW9kX3ByZXNzdXJlAGESc2FtcGxlcl9tb2RfdGltYnJlAGIXc2FtcGxlcl9ub3RlX2V4cHJlc3Npb24AYxFzYW1wbGVyX21vZF92YWx1ZQBkFHNhbXBsZXJfbW9kX3Bvc2l0aW9uAGUTc2FtcGxlcl9tb2RfYmlwb2xhcgBmFHNhbXBsZXJfbW9kX3Jlc3RhcnRzAGcQc2FtcGxlcl9tb2RfdW5pdABoEXNhbXBsZXJfbW9kX21ldGVyAGoWc2FtcGxlcl9tb2RfcGFyYW1fdW5pdABrEnNhbXBsZXJfbW9kX2NvbW1pdABsCnNhbXBsZXJfaW8AbQ5zYW1wbGVyX3JvdXRlZABvD3NhbXBsZXJfcHJvY2VzcwBwFnNhbXBsZXJfdGFwX2ZpZWxkX3NwZWMAcRlzYW1wbGVyX2RldmljZV9maWVsZF9zcGVjAHITc2FtcGxlcl9wbGF5X3JlcG9ydABzGHNhbXBsZXJfcGxheV9yZXBvcnRfZGF0YQB0EnNhbXBsZXJfdGFwX3JlcG9ydAB1F3NhbXBsZXJfdGFwX3JlcG9ydF9kYXRhAHYZc2FtcGxlcl90YXBfcmVwb3J0X3N0cmlkZQB3EXNhbXBsZXJfc2V0X3dhdGNoAHgUc2FtcGxlcl93YXRjaF9mcmFtZXMAeRJzYW1wbGVyX3dhdGNoX3JlYWQAehJzYW1wbGVyX3dhdGNoX2RhdGEAexVzYW1wbGVyX2FjdGl2ZV92b2ljZXMAfBRzYW1wbGVyX2FjdGl2ZV9wbGF5cwB9FnNhbXBsZXJfZHJvcHBlZF92b2ljZXMAfhVzYW1wbGVyX2Ryb3BwZWRfcGxheXMAfw9zYW1wbGVyX2xhdGVuY3kAgAENc2FtcGxlcl9ieXRlcwCBARlfX2luZGlyZWN0X2Z1bmN0aW9uX3RhYmxlAQALX2luaXRpYWxpemUAtQEIc2V0VGhyZXcA2AEZX2Vtc2NyaXB0ZW5fc3RhY2tfcmVzdG9yZQDWARxlbXNjcmlwdGVuX3N0YWNrX2dldF9jdXJyZW50ANcBCRYBAEEBCwmEAYkBMwTEAcUBxgHQAdEBDALnBAqGiwzVAS8AQaDhAUGw4hE2AgBBiOEBQSo2AgBBpOEBQYCAEDYCAEGo4QFB0NwBKAIANgIACw8AQbCRGhDCASAAIAEQBgvUFgEEfyAAQYACIAJBACACQQBKGyICIAJBgAJOGzYCBCAAQYACQQEgASABQQFMGyICIAJBgAJOGyICNgIAIABBwAAgAiABQcAAThs2AhAgACACQQF0NgIIIABBgAggAkEDdCIBIAFBgAhNGyIFNgIMIAJBsANsIgEQwgEiAyECIAFB2AFrIgRB2AFuQQFxRQRAIANBAEHYAfwLACADQgA3A0ggA0J/NwM4IANCvICAgMAMNwMwIANCADcDUCADQgA3A2AgA0KAgICAgICA+D83A1ggA0IANwNoIANCADcDcCADQQA6AHggA0IANwOwASADQoCAgICAgID4PzcDqAEgA0KAgICAgICA8D83A5gBIANCgICAgICAgPA/NwOQASADQgA3A7gBIANCADcDwAEgA0IANwPIASADQQA6ANABIANB2AFqIQILIARB2AFPBEAgASADaiEBA0AgAkEAQdgB/AsAIAJCADcDSCACQn83AzggAkK8gICAwAw3AzAgAkIANwNQIAJCADcDYCACQoCAgICAgID4PzcDWCACQgA3A2ggAkIANwNwIAJBADoAeCACQgA3A7ABIAJCgICAgICAgPg/NwOoASACQoCAgICAgIDwPzcDmAEgAkKAgICAgICA8D83A5ABIAJCADcDuAEgAkIANwPAASACQgA3A8gBIAJBADoA0AEgAkHYAWpBAEHYAfwLACACQgA3A6ACIAJCfzcDkAIgAkK8gICAwAw3A4gCIAJCADcDqAIgAkIANwO4AiACQoCAgICAgID4PzcDsAIgAkIANwPAAiACQgA3A8gCIAJBADoA0AIgAkIANwOIAyACQoCAgICAgID4PzcDgAMgAkKAgICAgICA8D83A/ACIAJCgICAgICAgPA/NwPoAiACQgA3A5ADIAJCADcDmAMgAkIANwOgAyACQQA6AKgDIAJBsANqIgIgAUcNAAsLIAAgAzYCFCAFQQV0IgYQwgEiBCECIAZBIGtBBXZBAWpBA3EiAwRAQQAhAQNAIAJCgICAgICAgPg/NwMYIAJCgICAgHA3AxAgAkIANwMIIAJCgICAgHA3AwAgAkEgaiECIAFBAWoiASADRw0ACwsgBCAGaiEBA0AgAkKAgICAgICA+D83A3ggAkKAgICAcDcDcCACQgA3A2ggAkKAgICAcDcDYCACQoCAgICAgID4PzcDWCACQoCAgIBwNwNQIAJCADcDSCACQoCAgIBwNwNAIAJCgICAgICAgPg/NwM4IAJCgICAgHA3AzAgAkIANwMoIAJCgICAgHA3AyAgAkKAgICAgICA+D83AxggAkKAgICAcDcDECACQgA3AwggAkKAgICAcDcDACACQYABaiICIAFHDQALIAAgBDYCGCAFQQJ0IgIQwgEhASACBEAgAUEAIAL8CwALIAAgATYCHEF/QQEgACgCBCICIAJBAUwbQQJ0IAJB/////wNKGyICEMIBIQEgAgRAIAFBACAC/AsACyAAIAE2AiBBf0EBIAAoAgQiAiACQQFMG0EDdCACQf////8BShsiAhDCASEBIAIEQCABQQAgAvwLAAsgACABNgIkIABBKGpBAEGQggH8CwBBOCEBA0AgACABaiICQeQANgJ4IAJC/////88HNwNwIAJCADcDaCACQQE6AGAgAkHkADYCWCACQv/////PBzcDUCACQgA3A0ggAkEBOgBAIAJB5AA2AjggAkL/////zwc3AzAgAkIANwMoIAJBAToAICACQeQANgIYIAJC/////88HNwMQIAJCADcDCCACQQE6AAAgAUGAAWoiAUG4ggFHDQALQbiCASEBIABBuIIBakEAQYC4AfwLAANAIAAgAWoiAkIANwMgIAJC/////w83AhQgAkKBgICA8A83AgwgAkKAgICA8A83AgQgAkEAOgAAIAJCADcDKCACQgA3A2AgAkIANwJUIAJCgICAgICAgPg/NwMwIAJCADcDOCACQgA3A0AgAkIANwNIIAJBADoAUCACQQA6AHggAkIANwOQASACQgE3A5gBIAJC/wA3A6ABIAJCgICAgBA3A6gBIAJCgICAgPAPNwOwASACQoCAgICAgNz7wAA3A4gBIAJBADsBgAEgAkKAgICAgICA8D83A3AgAkKAgICAgICA8D83A2ggAUG4AWoiAUG4ugJHDQALIABBuLoCakEAQYAc/AsAIABBADYCwNYCIABBfzYCuNYCIABByNYCakEAQYCAEPwLACAAQcDWAmohA0EIIQEDQCABIANqIgJCADcDECACQoGAgIDwDzcDCCACQoCAgIDwDzcDACACQgA3AxggAkIANwMgIAJCADcDKCACQoGAgIDwDzcDSCACQoCAgIDwDzcDQCACQQE6AD4gAkEAOwE8IAJBADYCOCACQQA6ADQgAkF/NgIwIAJCADcDUCACQgA3A1ggAkIANwNgIAJCADcDaCACQQE6AH4gAkEAOwF8IAJBADYCeCACQQA6AHQgAkF/NgJwIAFBgAFqIgFBiIAQRw0ACyAAQcjWEmpBAEGAAfwLACAAQcjXEmpB/wFBgMEA/AsAIABByJgTakEAQaDTAfwLACAAQuf63sWC5M33RjcD4OwUIABC9ZOj4u71kMCKfzcD2OwUIABCg63n/sqH1IjOADcD0OwUIABCkcarm6eZl9ERNwPI7BQgAEKf3++3g6vamVU3A8DsFCAAQq34s9TvvJ3imH83A7jsFCAAQruR+PDLzuCq3AA3A7DsFCAAQsmqvI2o4KPzHzcDqOwUIABC18OAqoTy5rtjNwOg7BQgAELl3MTG4IOqhKd/NwOY7BQgAELz9YjjzJXtzOoANwOQ7BQgAEKBj83/qKewlS43A4jsFCAAQo+okZyFufPdcTcDgOwUIABCncHVuOHKtqa1fzcD+OsUIABCq9qZ1c3c+e74ADcD8OsUIABCufPd8anuvLc8NwPo6xQgAEHo7BRqQQBBgOQA/AsAQejwFCEBA0AgACABaiICQgA3AwggAkIANwMAIAJCADcDQCACQgA3AjQgAkKAgICAgICA+D83AxAgAkIANwMYIAJCADcDICACQgA3AyggAkEAOgAwIAJCADcDYCACQQA6AFggAkKAgICAgICA8D83A1AgAkKAgICAgICA8D83A0ggAkIANwNoIAJCADcDoAEgAkIANwKUASACQoCAgICAgID4PzcDcCACQQA6AJABIAJCADcDiAEgAkIANwOAASACQgA3A3ggAkEAOgC4ASACQoCAgICAgIDwPzcDsAEgAkKAgICAgICA8D83A6gBIAFBwAFqIgFB6NAVRw0AC0Ho0BUhASAAQejQFWpBAEGAgAT8CwADQCAAIAFqIgJCgICAgICAgPg/NwM4IAJBADYCMCACQoCAgICAgID4PzcDKCACQQA2AiAgAkKAgICAgICA+D83AxggAkEANgIQIAJCgICAgICAgPg/NwMIIAJBADYCACABQUBrIgFB6NAZRw0AC0Ho0BkhASAAQejQGWpBAEGAwAD8CwADQCAAIAFqIgJCADcDCCACQgA3AwAgAkIANwMgIAJCADcDGCACQQA6ABQgAkF/NgIQIAJCADcDKCACQgA3A0AgAkIANwM4IAJBADoANCACQX82AjAgAkIANwNIIAJCADcDYCACQgA3A1ggAkEAOgBUIAJBfzYCUCACQgA3A2ggAkIANwN4IAJBADoAdCACQX82AnAgAUGAAWoiAUHokBpHDQALIABBADsBqJEaIABCkemXqgI3A6CRGiAAQgA3A5iRGiAAQv////8fNwOQkRogAEIANwOIkRogAEIBNwOAkRogAEIBNwP4kBogAEIANwPwkBogAEEANgLokBogABAHIAALlggBA38gACgCCEEASgRAIAAoAhQhAwNAIAMgAkHYAWxqIgFCADcDCCABQQA2AgAgAUIANwMQIAFCADcDGCABQgA3AyAgAUIANwMoIAFCADcDSCABQQA2AkAgAUJ/NwM4IAFCvICAgMAMNwMwIAFCADcDUCABQgA3A4gBIAFCADcCfCABQoCAgICAgID4PzcDWCABQgA3A2AgAUIANwNoIAFCADcDcCABQQA6AHggAUKAgICAgICA+D83A6gBIAFBADoAoAEgAUKAgICAgICA8D83A5gBIAFCgICAgICAgPA/NwOQASABQgA3A7ABIAFCADcDuAEgAUIANwPAASABQgA3A8gBIAFBADoA0AEgAkEBaiICIAAoAghIDQALCyAAKAIMQQBKBEAgACgCGCEDQQAhAgNAIAMgAkEFdGoiAUKAgICAgICA+D83AxggAUF/NgIUIAFCADcCDCABQv////8PNwIEIAFBADoAACACQQFqIgIgACgCDEgNAAsLIAAoAgRBAEoEQCAAKAIkIQIgACgCICEDQQAhAQNAIAMgAUECdGpBADYCACACIAFBA3RqQgA3AwAgAUEBaiIBIAAoAgRIDQALCyAAQgE3A4CRGiAAQgE3A/iQGiAAQgA3A/CQGiAAQQA2AuiQGiAAQQA2AiggAEEANgI0IABBkemXqgI2AqCRGiAAQX82ApCRGiAAQgA3A4iRGiAAQbi+AmpBAEGACPwLACAAQbjGAmohAUGAASECA0AgAUKAgICAgICAgIB/NwM4IAFCgICAgICAgICAfzcDMCABQoCAgICAgICAgH83AyggAUKAgICAgICAgIB/NwMgIAFCgICAgICAgICAfzcDGCABQoCAgICAgICAgH83AxAgAUKAgICAgICAgIB/NwMIIAFCgICAgICAgICAfzcDACABQUBrIQEgAkEIayICDQALIABBADoAqJEaIABByNYSakEAQYAB/AsAIABByNcSakH/AUGAwQD8CwAgAEHI2xRqQQBBoBD8CwAgAELn+t7FguTN90Y3A+DsFCAAQvWTo+Lu9ZDAin83A9jsFCAAQoOt5/7Kh9SIzgA3A9DsFCAAQpHGq5unmZfRETcDyOwUIABCn9/vt4Or2plVNwPA7BQgAEKt+LPU77yd4ph/NwO47BQgAEK7kfjwy87gqtwANwOw7BQgAELJqryNqOCj8x83A6jsFCAAQtfDgKqE8ua7YzcDoOwUIABC5dzExuCDqoSnfzcDmOwUIABC8/WI48yV7czqADcDkOwUIABCgY/N/6insJUuNwOI7BQgAEKPqJGchbnz3XE3A4DsFCAAQp3B1bjhyramtX83A/jrFCAAQqvamdXN3Pnu+AA3A/DrFCAAQrnz3fGp7ry3PDcD6OsUC4YBAQF/IAAEQCAAKAIkIQEgAEEANgIkIAEEQCABEMMBCyAAKAIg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IANB+OIqakEAQYLBAPwLACADQQE6APqjKyADQYCkK2oiCUEAQZCCNvwLACADQYilK2ohDUGQpishBANAIAMgBGoiAUIANwMQIAFCgYCAgPAPNwMIIAFCgICAgPAPNwMAIAFCADcDGCABQgA3AyAgAUIANwMoIAFCADcDUCABQoCAgICAgICnwAA3A0ggAUF/NgJAIAFBAToAPiABQQA7ATwgAUEANgI4IAFBADoANCABQX82AjAgAUIANwNYIAFCADcDYCABQgA3A2ggAUIANwNwIAFCgICAgICAgPg/NwOIASABQgA3A4ABIAFCgICAgICAgPg/NwN4IAFBkAFqQQBBwQD8CwAgBEHYAWoiBEGQpuEARw0AC0GQpuEAIQQgA0GQpuEAakEAQYCAJvwLAANAIAMgBGoiAUIANwMQIAFCgICAgICAgKfAADcDCCABQX82AgAgAUIANwMYIAFCADcDICABQgA3AyggAUIANwMwIAFCgICAgICAgPg/NwNIIAFCADcDQCABQoCAgICAgID4PzcDOCABQdAAakEAQcEA/AsAIAFCADcDqAEgAUKAgICAgICAp8AANwOgASABQX82ApgBIAFCADcDsAEgAUIANwO4ASABQgA3A8ABIAFCADcDyAEgAUKAgICAgICA+D83A+ABIAFCADcD2AEgAUKAgICAgICA+D83A9ABIAFB6AFqQQBBwQD8CwAgBEGwAmoiBEGQpocBRw0ACyADQQA2ApCmhwFBmKaHASEEIANBmKaHAWpBAEGAgAL8CwADQCADIARqIgFCADcDACABQgA3AxggAUIANwMIIAFBADYCECABQgA3AzggAUIANwMgIAFCADcDKCABQQA2AjAgAUIANwNYIAFCADcDQCABQgA3A0ggAUEANgJQIAFCADcDeCABQgA3A2AgAUIANwNoIAFBADYCcCAEQYABaiIEQZimiQFHDQALIANCADcDsKaJASADQgA3A6imiQEgA0IANwOgpokBIANCADcDmKaJASADQoCAgICAgID4PzcD0KaJASADQoCAgICAgID4PzcDyKaJASADQQE2AsCmiQEgA0KAgICAgICAgIB/NwO4pokBIANB2KaJAWpBAEGECPwLAEHcpokBIQQDQCADIARqIgFCgICAgHA3AjggAUIANwIwIAFCgICAgHA3AiggAUIANwIgIAFCgICAgHA3AhggAUIANwIQIAFCgICAgHA3AgggAUIANwIAIARBQGsiBEHcrokBRw0ACyADQdyuiQFqQQBByCf8CwAgA0IANwOw1okBIANCgICAgICAgPg/NwOo1okBIANCADcDuNaJASADQgA3A8DWiQEgA0IANwPI1okBIANCADcD6NaJASADQoCAgICAgID4v383A+DWiQEgA0KAgICAgICA+L9/NwPY1okBIANBBzYC1NaJASADQQE6ANDWiQEgA0IANwPw1okBIANCADcD+NaJASADQgA3A4DXiQEgA0IANwOI14kBIANCADcDkNeJASADQoCAgICAgID4PzcDqNeJASADQgA3A6DXiQEgA0KAgICAgICA+L9/NwOY14kBIANCADcDyNeJASADQgA3A8DXiQEgA0IANwO414kBIANCADcDsNeJASADQQA2AtzXiQEgA0EANgKI2IkBIANCgICAgICAgPg/NwOA2IkBIANCgICAgICAgPg/NwP414kBIANCADcD8NeJASADQoCAgICAgID4v383A+jXiQEgA0KAgICAgICAhMAANwPg14kBIANBADoA2NeJASADQoCAgICAgNDHQDcD0NeJASADQZDYiQFqQQBBgM4A/AsAIANCfzcDmKaKASADQn83A5CmigEgA0J/NwOopooBIANCADcDoKaKASADQn83A7CmigEgA0EAOgC4pooBIANBvKaKAWpBAEGQkAT8CwACQEHo3AEtAABBAXENAEHo3AEQ1AFFDQAQgwFB6NwBENUBCwJAAkACQCADKAJgIgUgAigCBCIBIAIoAgAiCGsiCkHYAG0iDEsEQCACKAIIIAhrQdgAbSIHIAVPBEAgASAFIAxrQdgAbGohBQNAIAFBAEHYAPwLACABQgA3AyAgAUKAgICAgICA+D83AxAgAUIANwMoIAFBAToAUCABQgE3A0AgAUKAgICAgICA+D83AzAgAUHYAGoiASAFRw0ACyACIAU2AgQMBAsgBUGv9KIXTw0BQa70ohcgB0EBdCIBIAUgASAFSxsgB0GXutELTxsiB0Gv9KIXTw0CIAdB2ABsEMIBIg4gCmoiBCAFIAxrQdgAbGohBSAEIQEDQCABQQBB2AD8CwAgAUIANwMgIAFCgICAgICAgPg/NwMQIAFCADcDKCABQQE6AFAgAUIBNwNAIAFCgICAgICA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AGohBCABQZDgAGohDiABQfjfAGohDyABQcjfAGohCSABQbDfAGohDCABQZvdAGohFyABQejcAGohBSABQdgjaiEKA0AgAUGw5gBqIBEgC0Gw5gBsaiIQQaAT/AoAACASQQBB+BL8CwAgAUKAgICAgICA+D83A/gCIAFBADYC8AIgAUEBOgAIIAFC/////w83AwBBgAMhDQNAIAEgDWoiA0EANgIYIANCADcDECADQgA3AwggA0IANwMAIANCADcDICADQgA3AyggA0IANwMwIANBADYCOCADQgA3A0AgA0IANwNIIANCADcDUCADQQA2AlggA0IANwNgIANCADcDaCADQgA3A3AgA0EANgJ4IANBADYCmAEgA0IANwOQASADQgA3A4gBIANCADcDgAEgA0EANgK4ASADQgA3A7ABIANCADcDqAEgA0IANwOgASADQgA3A8ABIANCADcDyAEgA0IANwPQASADQQA2AtgBIANCADcD4AEgA0IANwPoASADQgA3A/ABIANBADYC+AEgDUGAAmoiDUGAE0cNAAsgAUEANgKYEyABQoCAgIBwNwOQEyABQoCAgIBwNwOIEyABQoCAgIBwNwOAEyAWQQBBkBD8CwAgAUEANgLQIyABQoCAgICAgID8/wA3A8gjIAFCgICAgICAgPz/ADcDwCMgAUIANwO4IyABQoCAgICAgID8/wA3A7AjIApCADcDGCAKQgA3AxAgCkIANwMIIApCADcDACABQoCAgICAgICnwAA3A/gjIBVBAEHkOPwLACAFQQA7ATAgBUIANwMoIAVCADcDICAFQgA3AxggBUIANwMQIAVCADcDCCAFQgA3AwAgAUEBOgCaXSAXQQBByQD8CwAgFEEAQcIB/AsAIAxCADcDECAMQgA3AwggDEIANwMAIAlBfzYCGCAJQn83AxAgCUJ/NwMIIAlCfzcDACABQQA2AvBfIAFCgICAgICAgPg/NwPoXyABQQE2AuRfIA9CADcDCCAPQgA3AwAgAUKAgICAgICA+P8ANwOIYCAOQgA3AwggDkIANwMAIAFCgICAgICAgPz/ADcDoGAgE0EAQYAE/AsAIAFBAToAsGQgAUKAgICAgICA/P8ANwOoZCAEQgA3AzAgBEIANwMoIARCADcDICAEQgA3AxggBEIANwMQIARCADcDCCAEQgA3AwAgAUKAgICAgICA+D83A8BkIAhCADcDGCAIQgA3AxAgCEIANwMIIAhCADcDACABQoCAgICAgID4v383A/hkIAFCgICAgICAgPi/fzcD8GQgAUEHNgLsZCABQQE6AOhkIAdCADcDKCAHQgA3AyAgB0IANwMYIAdCADcDECAHQgA3AwggB0IANwMAIAFCgICAgICAgPg/NwPAZSABQgA3A7hlIAFCgICAgICAgPi/fzcDsGUgBkIANwMoIAZCADcDICAGQgA3AxggBkIANwMQIAZCADcDCCAGQgA3AwAgAUEANgKoZiABQgA3A6BmIAFCgICAgICAgPg/NwOYZiABQoCAgICAgID4PzcDkGYgAUIANwOIZiABQoCAgICAgID4v383A4BmIAFCgICAgICAgITAADcD+GUgAUEANgL0ZSABQoCAgICAgNDHQDcD6GUgECABQazmAPwKAAAgECABQbDmAGpBnBP8CgAAIAtBAWoiCyACKALApCFIDQALCyACQn83A7iXNCACQgA3A6CJNCACQQA6AJiwNSACQQA2AsCXNCACQQA2ArSXNCACQQA2AvCtNSACQQA6AICuNSACQgA3A/itNSACQgA3A+itNSACQbiYNGpBAEHQPPwLACABQdD5AGokAAtBtJIaIQEDQCAAIAFqKAIAIgJBoBJqQQBB7BT8CwAgAkIANwOYJyACQgA3A5AnIAJCgICAgICAgPg/NwOgJyACQagnakEAQewU/AsAIAJCADcDoDwgAkIANwOYPCACQoCAgICAgID4PzcDqDwgAigCuDxBAEoEQCACQQA2Arg8IAIgAigCtDw2ArA8CyABQQRqIgFB9JIaRw0ACyAAKAKQkhoiAiAAKAKUkhoiAUcEQANAIAJCADcDCCACQgA3AwAgAkIANwMgIAJBADoAHCACQQA2AhggAkKAgICAgICA+D83AxAgAkIANwMoIAJBAToAUCACQgA3A0ggAkIBNwNAIAJCADcDOCACQoCAgICAgID4PzcDMCACQdgAaiICIAFHDQALCyAAQQE6AMCmiQEgAEKAgICAgICAgIB/NwO4pokBIABBADoAwqaJAQsFAEGFAQsEAEERCwQAQSELpAQCB38BfiMAQSBrIgYkAAJAIANEAAAAAAAA8D9jDQAgA71CAYZCgICAgICAgHBaDQAgA/wGQgAgA5xBAkEBIAIgAkEBTBsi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A2oiAUEAOgAwIAFCADcDKCABQgA3AyAgAUIANwMYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDOCABQgA3A0AgAUIANwNIIAFCADcDUCABQgA3A1ggAUIANwNgIAFBADoAaCABQgA3A3AgAUIANwN4IAFCADcDgAEgAUIANwOIASABQgA3A5ABIAFCADcDmAEgAUEAOgCgASABQQA6ANgBIAFCADcD0AEgAUIANwPIASABQgA3A8ABIAFCADcDuAEgAUIANwOwASABQgA3A6gBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFCADcD+AEgAUIANwOAAiABQgA3A4gCIAFBADoAkAIgAUIANwOYAiABQgA3A6ACIAFCADcDqAIgAUIANwOwAiABQgA3A7gCIAFCADcDwAIgAUEAOgDIAiABQQA6AIADIAFCADcD+AIgAUIANwPwAiABQgA3A+gCIAFCADcD4AIgAUIANwPYAiABQgA3A9ACIAFBADoAuAMgAUIANwOwAyABQgA3A6gDIAFCADcDoAMgAUIANwOYAyABQgA3A5ADIAFCADcDiAMgA0HAA2oiA0GAHEcNAAsgAkGAHGoiAiAERw0ACyAAIAQ2AgQMAwtBpJLJAEGAASAEQQF0IgIgAkGAAU0bIARBkskkTxsiCEGlkskATw0BIAhBgBxsEMIBIgogB2oiCUGAASADa0GAHGxqIQQgCSECA0AgAkEAQYAc/AsAQQAhAwNAIAIgA2oiAUEAOgAwIAFCADcDKCABQgA3AyAgAUIANwMYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDOCABQgA3A0AgAUIANwNIIAFCADcDUCABQgA3A1ggAUIANwNgIAFBADoAaCABQgA3A3AgAUIANwN4IAFCADcDgAEgAUIANwOIASABQgA3A5ABIAFCADcDmAEgAUEAOgCgASABQQA6ANgBIAFCADcD0AEgAUIANwPIASABQgA3A8ABIAFCADcDuAEgAUIANwOwASABQgA3A6gBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFCADcD+AEgAUIANwOAAiABQgA3A4gCIAFBADoAkAIgAUIANwOYAiABQgA3A6ACIAFCADcDqAIgAUIANwOwAiABQgA3A7gCIAFCADcDwAIgAUEAOgDIAiABQQA6AIADIAFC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IABCADcCAEEAIQMLAkAgAUGAgICAAk8NAEH/////ASADQQJ1IgQgASABIARJGyADQfj///8HTxsiA0GAgICAAk8NACAAIANBA3QiAxDCASIHNgIAIAAgAyAHajYCCCACKwMAIQsgByEDIAFBA3QiCUEIayIBQQN2QQFqQQdxIgYEQEEAIQQDQCADIAs5AwAgA0EIaiEDIARBAWoiBCAGRw0ACwsgByAJaiEEIAFBOE8EQANAIAMgCzkDOCADIAs5AzAgAyALOQMoIAMgCzkDICADIAs5AxggAyALOQMQIAMgCzkDCCADIAs5AwAgA0FAayIDIARHDQALCyAAIAQ2AgQPCxBuAAsVACAAQX8gASABQYABTxs2ApCmigELLQAgACABQQJ0IAJBACACQQFrQQNJG0EAIAFBgAFJIgIbckF/IAIbNgKUpooBC70rAgZ/BHwCQCAAKALYpokBIgENAEGosDUQwgEiAyAAKwNQIgpEAAAAAABw50AgCkQAAAAAAAAAAGQbOQMAIANBwAA2AgwgA0HAADYCCCADQRBqIQYDQCAEIAZqIgVBATsBCCAFQv////8PNwMAIAVBEGpBAEHkAvwLACAFQoCAgICAgID4PzcD+AJBgAMhAgNAIAIgBWoiAUEANgIYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDICABQgA3AyggAUIANwMwIAFBADYCOCABQgA3A0AgAUIANwNIIAFCADcDUCABQQA2AlggAUIANwNgIAFCADcDaCABQgA3A3AgAUEANgJ4IAFBADYCmAEgAUIANwOQASABQgA3A4gBIAFCADcDgAEgAUEANgK4ASABQgA3A7ABIAFCADcDqAEgAUIANwOgASABQgA3A8ABIAFCADcDyAEgAUIANwPQASABQQA2AtgBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFBADYC+AEgAkGAAmoiAkGAE0cNAAsgBUEANgKYEyAFQoCAgIBwNwOQEyAFQoCAgIBwNwOIEyAFQoCAgIBwNwOAEyAEQaATaiIEQYC0AkcNAAsgA0EANgKQtAJBiLQCIQIDQCACIAZqIgFBADYCXCABQoCAgIBwNwJUIAFCgICAgHA3AkwgAUEAOgBIIAFCADcDQCABQgA3AjQgAUIANwIsIAFCgICAgHA3AiQgAUKAgICAcDcCHCABQQA6ABggAUIANwMQIAFBADYCCCABQgA3AwAgAkHgAGoiAkGIzAJHDQALIANBADYCmMwCQZDMAiECA0AgAiAGaiIBQQA6AJgBIAFCgICAgICAgPg/NwOQASABQQA2AogBIAFCgICAgICAgPg/NwOAASABQgA3A3ggAUEAOgBwIAFCgICAgICAgPg/NwNoIAFBADYCYCABQoCAgICAgID4PzcDWCABQgA3A1AgAUEAOgBIIAFCgICAgICAgPg/NwNAIAFBADYCOCABQoCAgICAgID4PzcDMCABQgA3AyggAUEAOgAgIAFCgICAgICAgPg/NwMYIAFBADYCECABQoCAgICAgID4PzcDCCABQgA3AwAgAkGgAWoiAkGQ7ANHDQALIANBADYCoOwDIANBqOwDaiEGQQAhBANAIAQgBmoiBUEBOwEIIAVC/////w83AwAgBUEQakEAQeQC/AsAIAVCgICAgICAgPg/NwP4AkGAAyECA0AgAiAFaiIBQQA2AhggAUIANwMQIAFCADcDCCABQgA3AwAgAUIANwMgIAFCADcDKCABQgA3AzAgAUEANgI4IAFCADcDQCABQgA3A0ggAUIANwNQIAFBADYCWCABQgA3A2AgAUIANwNoIAFCADcDcCABQQA2AnggAUEANgKYASABQgA3A5ABIAFCADcDiAEgAUIANwOAASABQQA2ArgBIAFCADcDsAEgAUIANwOoASABQgA3A6ABIAFCADcDwAEgAUIANwPIASABQgA3A9ABIAFBADYC2AEgAUIANwPgASABQgA3A+gBIAFCADcD8AEgAUEANgL4ASACQYACaiICQYATRw0ACyAFQQA2ApgTIAVCgICAgHA3A5ATIAVCgICAgHA3A4gTIAVCgICAgHA3A4ATIARBoBNqIgRBgLQCRw0ACyADQQA2AqigBkGItAIhAgNAIAIgBmoiAUEANgJcIAFCgICAgHA3AlQgAUKAgICAcDcCTCABQQA6AEggAUIANwNAIAFCADcCNCABQgA3AiwgAUKAgICAcDcCJCABQoCAgIBwNwIcIAFBADoAGCABQgA3AxAgAUEANgIIIAFCADcDACACQeAAaiICQYjMAkcNAAsgA0EANgKwuAZBkMwCIQIDQCACIAZqIgFBADoAmAEgAUKAgICAgICA+D83A5ABIAFBADYCiAEgAUKAgICAgICA+D83A4ABIAFCADcDeCABQQA6AHAgAUKAgICAgICA+D83A2ggAUEANgJgIAFCgICAgICAgPg/NwNYIAFCADcDUCABQQA6AEggAUKAgICAgICA+D83A0AgAUEANgI4IAFCgICAgICAgPg/NwMwIAFCADcDKCABQQA6ACAgAUKAgICAgICA+D83AxggAUEANgIQIAFCgICAgICAgPg/NwMIIAFCADcDACACQaABaiICQZDsA0cNAAsgA0EANgK42AdBwNgHIQQDQCADIARqIgJBATsBCCACQv////8PNwMAIAJBEGpBAEHkAvwLACACQoCAgICAgID4PzcD+AJBgAMhBQNAIAIgBWoiAUEANgIYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDICABQgA3AyggAUIANwMwIAFBADYCOCABQgA3A0AgAUIANwNIIAFCADcDUCABQQA2AlggAUIANwNgIAFCADcDaCABQgA3A3AgAUEANgJ4IAFBADYCmAEgAUIANwOQASABQgA3A4gBIAFCADcDgAEgAUEANgK4ASABQgA3A7ABIAFCADcDqAEgAUIANwOgASABQgA3A8ABIAFCADcDyAEgAUIANwPQASABQQA2AtgBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFBADYC+AEgBUGAAmoiBUGAE0cNAAsgAkEANgKYEyACQoCAgIBwNwOQEyACQoCAgIBwNwOIEyACQoCAgIBwNwOAEyACQaATakEAQZAQ/AsAIAJCADcD2CMgAkEANgLQIyACQoCAgICAgID8/wA3A8gjIAJCgICAgICAgPz/ADcDwCMgAkIANwO4IyACQoCAgICAgID8/wA3A7AjIAJCADcD4CMgAkIANwPoIyACQgA3A/AjIAJCgICAgICAgKfAADcD+CMgAkGAJGpBAEHkOPwLACACQQA7AZhdIAJCADcDkF0gAkIANwOIXSACQgA3A4BdIAJCADcD+FwgAkIANwPwXCACQgA3A+hcIAJBAToAml0gAkGb3QBqQQBByQD8CwAgAkHo3QBqQQBBwgH8CwAgAkIANwPAXyACQgA3A7hfIAJCADcDsF8gAkJ/NwPIXyACQn83A9BfIAJCfzcD2F8gAkIANwP4XyACQQA2AvBfIAJCgICAgICAgPg/NwPoXyACQv////8fNwPgXyACQgA3A4BgIAJCADcDkGAgAkKAgICAgICA+P8ANwOIYCACQgA3A5hgIAJCgICAgICAgPz/ADcDoGAgAkGo4ABqQQBBgAT8CwAgAkIANwPIZCACQoCAgICAgID4PzcDwGQgAkIANwO4ZCACQQE6ALBkIAJCgICAgICAgPz/ADcDqGQgAkIANwPQZCACQgA3A9hkIAJCADcD4GQgAkIANwOAZSACQoCAgICAgID4v383A/hkIAJCgICAgICAgPi/fzcD8GQgAkEHNgLsZCACQQE6AOhkIAJCADcDiGUgAkIANwOQZSACQgA3A5hlIAJCADcDoGUgAkIANwOoZSACQoCAgICAgID4v383A7BlIAJCADcDuGUgAkKAgICAgICA+D83A8BlIAJCADcD4GUgAkIANwPYZSACQgA3A9BlIAJCADcDyGUgAkEANgL0ZSACQQA2AqhmIAJCADcDoGYgAkKAgICAgICA+D83A5hmIAJCgICAgICAgPg/NwOQZiACQgA3A4hmIAJCgICAgICAgPi/fzcDgGYgAkKAgICAgICAhMAANwP4ZSACQQA6APBlIAJCgICAgICA0MdANwPoZUHAvhQhBiAEQbDmAGoiBEHAvhRHDQALA0AgAyAGaiICQQE7AQggAkL/////DzcDACACQRBqQQBB5AL8CwAgAkKAgICAgICA+D83A/gCQYADIQUDQCACIAVqIgFBADYCGCABQgA3AxAgAUIANwMIIAFCADcDACABQgA3AyAgAUIANwMoIAFCADcDMCABQQA2AjggAUIANwNAIAFCADcDSCABQgA3A1AgAUEANgJYIAFCADcDYCABQgA3A2ggAUIANwNwIAFBADYCeCABQQA2ApgBIAFCADcDkAEgAUIANwOIASABQgA3A4ABIAFBADYCuAEgAUIANwOwASABQgA3A6gBIAFCADcDoAEgAUIANwPAASABQgA3A8gBIAFCADcD0AEgAUEANgLYASABQgA3A+ABIAFCADcD6AEgAUIANwPwASABQQA2AvgBIAVBgAJqIgVBgBNHDQALIAJBADYCmBMgAkKAgICAcDcDkBMgAkKAgICAcDcDiBMgAkKAgICAcDcDgBMgAkGgE2pBAEGQEPwLACACQgA3A9gjIAJBADYC0CMgAkKAgICAgICA/P8ANwPIIyACQoCAgICAgID8/wA3A8AjIAJCADcDuCMgAkKAgICAgICA/P8ANwOwIyACQgA3A+AjIAJCADcD6CMgAkIANwPwIyACQoCAgICAgICnwAA3A/gjIAJBgCRqQQBB5Dj8CwAgAkEAOwGYXSACQgA3A5BdIAJCADcDiF0gAkIANwOAXSACQgA3A/hcIAJCADcD8FwgAkIANwPoXCACQQE6AJpdIAJBm90AakEAQckA/AsAIAJB6N0AakEAQcIB/AsAIAJCADcDwF8gAkIANwO4XyACQgA3A7BfIAJCfzcDyF8gAkJ/NwPQXyACQn83A9hfIAJCADcD+F8gAkEANgLwXyACQoCAgICAgID4PzcD6F8gAkL/////HzcD4F8gAkIANwOAYCACQgA3A5BgIAJCgICAgICAgPj/ADcDiGAgAkIANwOYYCACQoCAgICAgID8/wA3A6BgIAJBqOAAakEAQYAE/AsAIAJCADcDyGQgAkKAgICAgICA+D83A8BkIAJCADcDuGQgAkEBOgCwZCACQoCAgICAgID8/wA3A6hkIAJCADcD0GQgAkIANwPYZCACQgA3A+BkIAJCADcDgGUgAkKAgICAgICA+L9/NwP4ZCACQoCAgICAgID4v383A/BkIAJBBzYC7GQgAkEBOgDoZCACQgA3A4hlIAJCADcDkGUgAkIANwOYZSACQgA3A6BlIAJCADcDqGUgAkKAgICAgICA+L9/NwOwZSACQgA3A7hlIAJCgICAgICAgPg/NwPAZSACQgA3A+BlIAJCADcD2GUgAkIANwPQZSACQgA3A8hlIAJBADYC9GUgAkEANgKoZiACQgA3A6BmIAJCgICAgICAgPg/NwOYZiACQoCAgICAgID4PzcDkGYgAkIANwOIZiACQoCAgICAgID4v383A4BmIAJCgICAgICAgITAADcD+GUgAkEAOgDwZSACQoCAgICAgNDHQDcD6GUgBkGw5gBqIgZBwKQhRw0ACyADQcCkIWpBAEHIAPwLAEGIpSEhAgNAIAIgA2oiAUEANgJcIAFCgICAgHA3AlQgAUKAgICAcDcCTCABQQA6AEggAUIANwNAIAFCADcCNCABQgA3AiwgAUKAgICAcDcCJCABQoCAgIBwNwIcIAFBADoAGCABQgA3AxAgAUEANgIIIAFCADcDACACQeAAaiICQYi9IUcNAAsgA0EANgKIvSFBkL0hIQIDQCACIANqIgFBADYCXCABQoCAgIBwNwJUIAFCgICAgHA3AkwgAUEAOgBIIAFCADcDQCABQgA3AjQgAUIANwIsIAFCgICAgHA3AiQgAUKAgICAcDcCHCABQQA6ABggAUIANwMQIAFBADYCCCABQgA3AwAgAkHgAGoiAkGQ1SFHDQALIANBADYCkNUhIANBoOkiakEAQYCAEPwLACADQZjVIWpBAEGFlAH8CwBBoOkyIQIDQCACIANqIgFCfzcDSCABQgA3A0AgAUKAgICAgICAp8AANwM4IAFCgICAgHA3AzAgAUIANwMoIAFCfzcDICABQgA3AxggAUKAgICAgICAp8AANwMQIAFCgICAgHA3AwggAUIANwMAIAJB0ABqIgJBoIk0Rw0ACyADQaCJNGpBAEHMAfwLACADQeyKNGpB/wFBxAD8CwBBsIs0IQIDQCACIANqIgFCADcDCCABQgA3AwAgAUIANwMYIAFCgICAgICAgK/AADcDECABQgA3AyAgAUIANwMwIAFCgICAgICAgK/AADcDKCABQgA3AzggAUIANwNIIAFCgICAgICAgK/AADcDQCABQgA3A1AgAUKAgICAgICAr8AANwNYIAJB4ABqIgJBsJc0Rw0ACyADQgA3A/CXNCADQoCAgICAgID4PzcD6Jc0IANCrYKAgOD4ADcD4Jc0IANCgYCAgMABNwPYlzQgA0KAgICAgIDc48AANwPQlzQgA0IANwPIlzQgA0EANgLAlzQgA0J/NwO4lzQgA0EANgK0lzQgA0IANwP4lzQgA0IANwOAmDQgA0IANwOImDQgA0EAOgCArjUgA0IANwP4rTUgA0KAgICAgICA+D83A5CYNCADQZiYNGpBAEHclQH8CwAgA0EAOwGIrjUgA0GMrjVqQQBBjQL8CwAgA0IANwOwizQgA0KAgICAgICAiMAANwOgsDUgA0IANwO4izQgA0EBNgKwlzQgA0KAgICAgICAr8AANwPAizQgAysDACIIIANByJc0aiIEKwMAYgRAIAQgCDkDACAERAAAAAAAAPA/IAhEAAAAAABwx0CjRAAAAAAAAOA/oJwiByAHRAAAAAAAAPA/Yxv8AiIBNgIQIAQgCCABuKMiCTkDCETSITN/fNnyPxCvASEHRAAAAAAAcJdAIAlEmpmZmZmZ2T+iIgkgCUQAAAAAAHCXQGQbRBgtRFT7IRlAoiAIoyIIEKkBIQkgBEQAAAAAAADwPyAIEK8BRAAAAAAAAPA/IAcgB6CjIgcgB6CjIgehIAdEAAAAAAAA8D+gIgejOQNAIAQgCUQAAAAAAAAAwKIgB6M5AzggBEQAAAAAAADwPyAJoSIJRAAAAAAAAOA/oiAHoyIKOQMwIAQgCSAHozkDKCAEIAo5AyBEGC1EVPsh2T8QrwEhByAIEKkBIQkgCBCvASEIIARBADYCqJYBIARBADoAuJYBIARCADcDsJYBIARCADcDoJYBIAQgBCsDCCIKRAAAAAAAQI9Ao/wCNgIUIAREAAAAAAAA8D8gCEQAAAAAAADwPyAHIAegoyIHIAegoyIIoSAIRAAAAAAAAPA/oCIIozkDaCAEIAlEAAAAAAAAAMCiIAijOQNgIAREAAAAAAAA8D8gCaEiB0QAAAAAAADgP6IgCKMiCTkDWCAEIAcgCKM5A1AgBCAJOQNIIARBwwMgCkQAAAAAAABEQKP8AiIBIAFBwwNOGyIBQYMEajYCHCAEIAFBAWo2AhggBEHwAGpBAEHQPPwLAAsgACgC2KaJASECIAAgAyIBNgLYpokBIAJFDQAgAhDDASAAKALYpokBIQELIABBAToAw6aJASABQQA2ApC0AiABQQA2ApjMAiAAQdyziQFqQQBBxAD8CwALsQYBCX8jAEGgE2siDyQAQX8hDAJAIAAtAMOmiQFBAUcNACACQRZLDQAgACgC2KaJASITKAKQtAIiEUEPSg0AIBNBEGohEiAPQQhqQQBB+BL8CwAgD0KAgICAgICA+D83A/gCIA9BAToACCAPQv////8PNwMAQYADIQ4DQCAOIA9qIgxBADYCGCAMQgA3AxAgDEIANwMIIAxCADcDACAMQgA3AyAgDEIANwMoIAxCADcDMCAMQQA2AjggDEIANwNAIAxCADcDSCAMQgA3A1AgDEEANgJYIAxCADcDYCAMQgA3A2ggDEIANwNwIAxBADYCeCAMQQA2ApgBIAxCADcDkAEgDEIANwOIASAMQgA3A4ABIAxBADYCuAEgDEIANwOwASAMQgA3A6gBIAxCADcDoAEgDEIANwPAASAMQgA3A8gBIAxCADcD0AEgDEEANgLYASAMQgA3A+ABIAxCADcD6AEgDEIANwPwASAMQQA2AvgBIA5BgAJqIg5BgBNHDQALIA9CgICAgHA3A4ATIBIgEUGgE2xqIg0gD0GIE/wKAAAgDSACNgIEIA0gATYCAEEBIAJBuAZsIgwoAtgdIg4gDkEBTBsiEEEDcSESIAxBqBdqIQ4gDUEQaiEBQQAhEUEAIQwCQEEBIAJ0QcjA8AJxRQRAIBBB/P///wdxIRRBACECA0AgASAMQQN0aiAOIAxBBnRqKwNIOQMAIAEgDEEBciIQQQN0aiAOIBBBBnRqKwNIOQMAIAEgDEECciIQQQN0aiAOIBBBBnRqKwNIOQMAIAEgDEEDciIQQQN0aiAOIBBBBnRqKwNIOQMAIAxBBGohDCACQQRqIgIgFEcNAAsgEkUNAQsDQCABIAxBA3RqIA4gDEEGdGorA0g5AwAgDEEBaiEMIBFBAWoiESASRw0ACwsgDSALNgKYEyANIAo2ApQTIA0gCTYCkBMgDSAINgKMEyANIAc2AogTIA0gBjYChBMgDSAFOQP4AiANIARBAEc6AAkgDSADQQBHOgAIIBMgEygCkLQCIgxBAWo2ApC0AiAMQT9LDQAgACAMaiAEQQJGOgDcs4kBCyAPQaATaiQAIAwLQAACQCABQQBIDQAgACgC2KaJASIARQ0AIAJBC0sNACABIAAoApC0Ak4NACAAIAFBoBNsaiACQQN0aiADOQMgCwtbAAJAIAAoAtimiQEiAEUNACABQQBIDQAgAkEfSw0AIAEgACgCkLQCTg0AIABBEGogAUGgE2xqIgEgAkEDdGogAzkDcCACIAEoAvACSA0AIAEgAkEBajYC8AILC3cAAkAgACgC2KaJASIARQ0AIAFBAEgNACACQT9LDQAgASAAKAKQtAJODQAgAEEQaiABQaATbGoiACACQQV0aiIBIAU5A5ADIAEgBDkDiAMgASADOQOAAyAAKAKAEyACTARAIAAgAkEBajYCgBMLIAEgBjYCmAMLC/4FAQl/IAMhDSAGQQBHIQ9BACEGQX8hAwJAIAAtAMOmiQFBAUcNACAAKAKctIkBIgpBP0oNACANQYABa0H/fkkNACAEQQBIDQAgBEERQYUBIA1BAEgbTw0AAkAgCkEATA0AIABB3KaJAWohDAJAAkAgCkEBRgRAQX8hCwwBCyAKQQFxIRAgCkH+////B3EhDkF/IQsDQAJAIAwgBkEEdGoiCCgCACANRw0AIAgoAgQgBEcNACAIKAIIIQsLAkAgCCgCECANRw0AIAgoAhQgBEcNACAIKAIYIQsLIAZBAmohBiAJQQJqIgkgDkcNAAsgEEUNAQsgDCAGQQR0aiIIKAIAIA1HDQAgCCgCBCAERw0AIAgoAgghCwtBACEGIAtBAE4iCARAIAtBACAIGyEIDAELIApBA3EhDkEAIQggCkEETwRAIApB/P///wdxIQtBACEMA0AgCCAAIAZBBHRqIgkoAuSmiQFBAWoiCiAIIApKGyIIIAkoAvSmiQFBAWoiCiAIIApKGyIIIAkoAoSniQFBAWoiCiAIIApKGyIIIAkoApSniQFBAWoiCSAIIAlKGyEIIAZBBGohBiAMQQRqIgwgC0cNAAsgDkUNAQtBACEJA0AgCCAAIAZBBHRqKALkpokBQQFqIgwgCCAMShshCCAGQQFqIQYgCUEBaiIJIA5HDQALCyAAKALYpokBIgkoApjMAiIGQT9KDQAgCSAGQTBsaiIGQcS0AmpBADYCACAGQby0AmpCgICAgHA3AgAgBkG0tAJqQoCAgIBwNwIAIAZBsLQCaiAPOgAAIAZBqLQCaiAFOQMAIAZBoLQCaiAINgIAIAZBnLQCaiACNgIAIAZBmLQCaiABNgIAIAkgCSgCmMwCIgZBAWo2ApjMAiAGQQBIDQAgCSAGQTBsaiAHNgK0tAIgACAAKAKctIkBIgNBAWo2Apy0iQEgACADQQR0aiIAIAE2AuimiQEgACAINgLkpokBIAAgBDYC4KaJASAAIA02AtymiQEgBiEDCyADC7YBAQJ/QX8hBwJAIAAoAtimiQEiAEUNACAAKAKYzAIiCEE/Sg0AIAAgCEEwbGoiB0HEtAJqIAQ2AgAgB0HAtAJqIAM2AgAgB0G8tAJqQQA2AgAgB0G0tAJqQoCAgIBwNwIAIAdBsLQCaiAGQQBHOgAAIAdBqLQCaiAFOQMAIAdBoLQCakF/NgIAIAdBnLQCaiACNgIAIAdBmLQCaiABNgIAIAAgACgCmMwCIgdBAWo2ApjMAgsgBws0AAJAIAAoAtimiQEiAEUNACABQQBIDQAgASAAKAKYzAJODQAgACABQTBsaiACNgK0tAILCz8AAkAgACgC2KaJASIARQ0AIAFBAEgNACABIAAoApjMAk4NACAAIAFBMGxqIgEgAzYCvLQCIAEgAjYCuLQCCwsSACAAIAAoAty2jgE2AuC2jgELjgMBCH8jAEEwayIEJAAgBCADOQMQIAQgAjkDCCAEIAH8BjcDACAEIAAoAuC2jgEiBTYCHCAAKALkto4BIQYgBCAAQdy2jgFqNgIoIAQgBDYCJCAEIARBHGo2AiAgAAJ/IAUgBkkEQCAFIAQpAxA3AxAgBSAEKQMINwMIIAUgBCkDADcDACAFQRhqDAELAkACQCAEQSBqIgsoAggiBigCBCAGKAIAIgdrIghBGG1BAWoiAEGr1arVAEkEQCALKAIEIQVBqtWq1QAgBigCCCAHa0EYbSIJQQF0IgogACAAIApJGyAJQdWq1SpPGyIAQavVqtUATw0BIABBGGwiCRDCASIKIAhqIgAgBSkDEDcDECAAIAUpAwg3AwggACAFKQMANwMAIAAgCEFobUEYbGohBSAIBEAgBSAHIAj8CgAACyAGIAkgCmo2AgggBiAAQRhqIgA2AgQgBiAFNgIAIAcEQCAHEMMBCyALKAIAIAA2AgAMAgsQbgALEIYBAAsgBCgCHAs2AuC2jgEgBEEwaiQAC9wCAwV/AX4CfCAAKALgto4BIAAoAty2jgEiA2siAUEYbiECAkAgAC0Aw6aJAUEBRw0AIAFBGEgNACAAKALYpokBIgRBwAAgAiACQcAATxs2ArCXNCAEQbCLNGohBUEAIQADQCAFIABBGGwiAmoiASACIANqIgIpAxA3AxAgASACKQMINwMIIAEgAikDADcDACAAQQFqIgAgBCgCsJc0IgFIDQALQQEhAyABQQFKBEADQCAFIANBGGxqIgArAxAhByAAKwMIIQggACkDACEGIAMhAAJAA0AgBSAAQRhsaiIBQRhrIgIpAwAgBlcNASABIAIpAxA3AxAgASACKQMINwMIIAEgAikDADcDACAAQQFKIQEgAEEBayEAIAENAAtBACEACyAFIABBGGxqIgAgBzkDECAAIAg5AwggACAGNwMAIANBAWoiAyAEKAKwlzRIDQALCyAEQQA2ArSXNAsL/QECA38BfgJAIAAtAMOmiQFBAUcNACAAKALYpokBIgBFDQAgACgCoIk0IgNB/wNKDQBBBUEGIAIbIQUgAfwGIQYgACADQQFqNgKgiTQgAEGg6TJqIQQCQCADQQBMDQADQCAEIANBKGxqIgBBKGsiAikDACAGVw0BIAAgAikDIDcDICAAIAIpAxg3AxggACACKQMQNwMQIAAgAikDCDcDCCAAIAIpAwA3AwAgA0EBSiEAIANBAWshAyAADQALQQAhAwsgBCADQShsaiIAQn83AyAgAEIANwMYIABCgICAgICAgKfAADcDECAAQX82AgwgACAFNgIIIAAgBjcDAAsLeAACQCABQQBIDQAgAC0Aw6aJAUEBcUUNACAAKALYpokBIgBFDQAgA71CAYZC/////////29WDQAgAkELSw0AIAEgACgCwKQhTg0AIAJBA3QiAiAAIAFBsOYAbGpqIAM5A9DYByAAIAFBoBNsaiACaiADOQO47AMLC/EBAgN/AX4CQCAALQDDpokBQQFHDQAgACgC2KaJASIARQ0AIAAoAqCJNCIDQf8DSg0AIAH8BiEGIAAgA0EBajYCoIk0IABBoOkyaiEFAkAgA0EATA0AA0AgBSADQShsaiIAQShrIgQpAwAgBlcNASAAIAQpAyA3AyAgACAEKQMYNwMYIAAgBCkDEDcDECAAIAQpAwg3AwggACAEKQMANwMAIANBAUohACADQQFrIQMgAA0AC0EAIQMLIAUgA0EobGoiAEJ/NwMgIAAgAjkDGCAAQoCAgICAgICnwAA3AxAgAEKDgICAcDcDCCAAIAY3AwALC/EBAgN/AX4CQCAALQDDpokBQQFHDQAgACgC2KaJASIARQ0AIAAoAqCJNCIDQf8DSg0AIAH8BiEGIAAgA0EBajYCoIk0IABBoOkyaiEFAkAgA0EATA0AA0AgBSADQShsaiIAQShrIgQpAwAgBlcNASAAIAQpAyA3AyAgACAEKQMYNwMYIAAgBCkDEDcDECAAIAQpAwg3AwggACAEKQMANwMAIANBAUohACADQQFrIQMgAA0AC0EAIQMLIAUgA0EobGoiAEJ/NwMgIAAgAjkDGCAAQoCAgICAgICnwAA3AxAgAEKEgICAcDcDCCAAIAY3AwALC6gDAwZ/AnwBfiMAQSBrIgUgBDkDGAJAIANBAksNACAEvUIBhkKAgICAgICAcFoNACAAKAKgpokBIgYgACgCpKaJASIJa0H/A0oNAAJ/IANFBEAgBUKAgICAgICArEA3AxBBsKsBIQhEAAAAAAAAWEAhC0QAAAAAAABYwCEMIAVBEGoMAQsgBUKAgICAgICA+D83AwggBUIANwMQIAVBCGohCEQAAAAAAADwPyELIAVBEGoLIQcgBkH/B0oNACAB/AYhDUH/ACACQQAgAkEAShsiAiACQf8AThshCiAHIAggBUEYaiAEIAtkGyAEIAxjGysDACEEIAAgBkEBajYCoKaJASAAQZimhwFqIQcCQCAGIAlMBEAgBiECDAELA0AgDSAHIAZBAWsiAkEFdGoiBSkDAFkEQCAGIQIMAgsgByAGQQV0aiIGIAUpAxg3AxggBiAFKQMQNwMQIAYgBSkDCDcDCCAGIAUpAwA3AwAgAiIGIAAoAqSmiQFKDQALCyAHIAJBBXRqIgUgBDkDGCAFIAM2AhAgBSAKNgIMIAVBBDYCCCAFIA03AwALC8wBAgF8An8CQCAALQDDpokBQQFHDQAgACgC2KaJASIARQ0AIAFBAEgNACABIAAoAsCkIU4NACAAIAFBsOYAbGoiBEHA2AdqIgFBAyACQQAgAkEAShsiAiACQQNOG0EJdGpBoBNqIQICQCAELQDJ2AdBAUcNACAAKAIIQQJIDQAgASgCBCIEQRZLDQBBASAEdEHnwoACcUUNACAAKALAlzQhBQsgAiAFQQN0aisDACIDIAMgASsD6F8iA6IgA0QAAAAAAADwP2EbIQMLIAMLRwEBfAJAIAAtAMOmiQFBAUcNACAAKALYpokBIgBFDQAgAUEASA0AIAEgACgCwKQhTg0AIAAgAUGw5gBsaisD0LgIIQILIAILRwEBfwJAIAAtAMOmiQFBAUcNACAAKALYpokBIgBFDQAgAUEASA0AIAEgACgCwKQhTg0AIAAgAUGw5gBsai0A8LwIIQILIAILRwEBfAJAIAAtAMOmiQFBAUcNACAAKALYpokBIgBFDQAgAUEASA0AIAEgACgCwKQhTg0AIAAgAUGw5gBsaisDgLgIIQILIAILjgECBH8BfEQAAAAAAADwvyEHAkAgAC0Aw6aJAUEBRw0AIAAoApy0iQEiBUEATA0AIABB3KaJAWohBgNAAkAgASAGIANBBHRqIgQoAgBGBEAgBCgCBCACRg0BCyAFIANBAWoiA0cNAQwCCwsgBCgCCCIDIAAoAtimiQEiBCgCuNgHTg0AIAQgAxBpIQcLIAcLwgICA3wBfwJAIAAtAJzpIkUEQCAAIAFqQZjVImotAABBAUcNAQsgACABQQN0akGYlSJqKwMADwsCQCAAIAFBKGxqIgVBwLgGaisDACIEIAVBuLgGaiIFKwMAIgNhDQAgACABQQN0akGYtSJqKwMAIQIgBSgCECEAAkAgA0QAAAAAAAAAAGRFDQAgAEEBRw0ARAAAAAAAAAAARAAAAAAAAPA/IAIgA6MQpwEgBSsDCCAFKwMAoxCnAaMiAiACRAAAAAAAAPA/ZBsgAkQAAAAAAAAAAGMbDwtEAAAAAAAAAABEAAAAAAAA8D8gAiADoSAEIAOhoyICIAJEAAAAAAAA8D9kGyACRAAAAAAAAAAAYxshAiAAQQJHDQAgBSsDGCIDRAAAAAAAAAAAZEUNACACRAAAAAAAAPA/IAOjELMBIQILIAILYgEBfgJAIAAtAMOmiQFBAUcNACABvSICQgF9Qv7///////8HViACQgBTIAJC////////////AINCgICAgICAgAh9Qv/////////v/wBWcnENACAAKALYpokBIAE5A6CwNQsLswMBBHwCQCAALQDDpokBQQFHDQAgACgC2KaJASIARQ0AAnwCQCABQQBIDQAgAkELSw0AIAEgACgCwKQhTg0AIAAgAUGw5gBsaiIAQcDYB2ohASAAKALctQggAnZBAXEEQCABIAJBA3RqKwPIXgwCCwJAIAEoAgRBuAZsIgAoAtgdIAJMBEAgASACQQN0aisDECEDQQAhAUQAAAAAAADwPyEFRAAAAAAAAPA/IQYMAQsgAEGoF2ogAkEGdGoiACsDQCIFIAArAzgiBGENASABIAJBA3RqKwMQIQMgAEEwaiICKAIkIQEgAisDMCEGIAREAAAAAAAAAABkRQ0AIAFBAUcNAEQAAAAAAAAAAEQAAAAAAADwPyADIASjEKcBIAUgBKMQpwGjIgMgA0QAAAAAAADwP2QbIANEAAAAAAAAAABjGyEDDAELRAAAAAAAAAAARAAAAAAAAPA/IAMgBKEgBSAEoaMiAyADRAAAAAAAAPA/ZBsgA0QAAAAAAAAAAGMbIQMgAUECRw0AIAZEAAAAAAAAAABkRQ0AIANEAAAAAAAA8D8gBqMQswEMAQsgAwshAwsgAwv8QwIhfwF+IwBBgAFrIhYkAAJAIAAtAMOmiQFBAUcNACAAKALYpokBIQYCQCAAKAKctIkBIgFBAEoEQCABQQNxIQcCQCABQQRPBEAgAUH8////B3EhCQNAIAIgACADQQR0aiIBKALkpokBQQFqIgQgAiAEShsiAiABKAL0pokBQQFqIgQgAiAEShsiAiABKAKEp4kBQQFqIgQgAiAEShsiAiABKAKUp4kBQQFqIgEgASACSBshAiADQQRqIQMgCEEEaiIIIAlHDQALIAdFDQELA0AgAiAAIANBBHRqKALkpokBQQFqIgEgASACSBshAiADQQFqIQMgBUEBaiIFIAdHDQALCyAGQRBqIQcgBiACNgKg7AMgBkGgzAJqIQggAEHcpokBaiEEQQAhAwNAIAQgA0EEdGoiAigCBCEBIAIoAgAhBSAIIAIoAghBKGxqIgJBADoAICACQoCAgICAgID4PzcDGCACIAFBBXRBiM4BQeisASAFQQBIG2oiASgCGDYCECACIAErAwg5AwggAiABKwMAOQMAIANBAWoiAyAAKAKctIkBIgFIDQALIAFBAEwNASAAQdymiQFqIQhBACECA0ACQCAIIAJBBHRqIgUoAgwiA0EASA0AIAMgBigCkLQCTg0AIAcgA0GgE2xqLQAJQQFHDQAgByAFKAIIQShsakGwzAJqQQE6AAALIAJBAWoiAiABRw0ACwwBCyAGQQA2AqDsAwtBACEBQQAhAkEAIQQjAEHQ+QBrIgUkACAGQcC+FGohCAJAIAYoAsCkISIKQQBMDQAgCkEDcSEHIAZBwNgHaiEDIApBBE8EQCAKQfz///8HcSELA0AgCCABQbDmAGwiCWogAyAJakGs5gD8CgAAIAggAUEBckGw5gBsIglqIAMgCWpBrOYA/AoAACAIIAFBAnJBsOYAbCIJaiADIAlqQazmAPwKAAAgCCABQQNyQbDmAGwiCWogAyAJakGs5gD8CgAAIAFBBGohASAEQQRqIgQgC0cNAAsgB0UNAQsDQCAIIAFBsOYAbCIEaiADIARqQazmAPwKAAAgAUEBaiEBIAJBAWoiAiAHRw0ACwsgBkGo7ANqIhogBkEQakGU7AP8CgAAIAZBECAGKAKooAYiA0EAIANBAEobIgEgAUEQThsiATYCqKAGIAZBwAAgBigCsLgGIgJBACACQQBKGyICIAJBwABOGzYCsLgGIAZBuNgHaiEcQQAhAiAGKAK42AciBEEATgRAQbirASAcIARBgARLGygCACECCyAGIAE2AsCkISAGIAI2ArjYByADQQBKBEAgBkHA2AdqIRcgBUEIaiEbIAVBqOAAaiEdIAVB6N0AaiEeIAVBgCRqIR8gBUGgE2ohICAFQcjlAGohESAFQYDlAGohEiAFQcjkAGohDiAFQbjkAGohCyAFQZDgAGohGCAFQfjfAGohFCAFQcjfAGohDSAFQbDfAGohFSAFQZvdAGohISAFQejcAGohDCAFQdgjaiEPA0AgBUGw5gBqIBogEEGgE2xqQaAT/AoAACAFQSAgBSgCoGkiAUEAIAFBAEobIgEgAUEgThs2AqBpIAVBwAAgBSgCsHkiAUEAIAFBAEobIgMgA0HAAE4bIgI2ArB5AkAgAUEATA0AQQAhAyABQQFHBEAgAkEBcSEHIAJB/gBxIQlBACECA0AgBUGw5gBqIANBBXRqIgFBAiABKAKYAyIEQQAgBEEAShsiBCAEQQJOGzYCmAMgAUECIAEoArgDIgRBACAEQQBKGyIEIARBAk4bNgK4AyADQQJqIQMgAkECaiICIAlHDQALIAdFDQELIAVBsOYAaiADQQV0aiIBQQIgASgCmAMiAUEAIAFBAEobIgEgAUECThs2ApgDCwJAAkAgCkEASgRAQQAhASAFKAK0ZiEEIAUoArBmIQIDQCACIAggAUGw5gBsaiIDKAIARgRAIAMoAgQgBEYNAwsgAUEBaiIBIApHDQALCyAbQQBB+BL8CwAgBUKAgICAgICA+D83A/gCIAVBADYC8AIgBUEBOgAIIAVC/////w83AwBBgAMhAwNAIAMgBWoiAUEANgIYIAFCADcDECABQgA3AwggAUIANwMAIAFCADcDICABQgA3AyggAUIANwMwIAFBADYCOCABQgA3A0AgAUIANwNIIAFCADcDUCABQQA2AlggAUIANwNgIAFCADcDaCABQgA3A3AgAUEANgJ4IAFBADYCmAEgAUIANwOQASABQgA3A4gBIAFCADcDgAEgAUEANgK4ASABQgA3A7ABIAFCADcDqAEgAUIANwOgASABQgA3A8ABIAFCADcDyAEgAUIANwPQASABQQA2AtgBIAFCADcD4AEgAUIANwPoASABQgA3A/ABIAFBADYC+AEgA0GAAmoiA0GAE0cNAAsgBUEANgKYEyAFQoCAgIBwNwOQEyAFQoCAgIBwNwOIEyAFQoCAgIBwNwOAEyAgQQBBkBD8CwAgBUEANgLQIyAFQoCAgICAgID8/wA3A8gjIAVCgICAgICAgPz/ADcDwCMgBUIANwO4IyAFQoCAgICAgID8/wA3A7AjIA9CADcDGCAPQgA3AxAgD0IANwMIIA9CADcDACAFQoCAgICAgICnwAA3A/gjIB9BAEHkOPwLACAMQQA7ATAgDEIANwMoIAxCADcDICAMQgA3AxggDEIANwMQIAxCADcDCCAMQgA3AwAgBUEBOgCaXSAhQQBByQD8CwAgHkEAQcIB/AsAIBVCADcDECAVQgA3AwggFUIANwMAIA1BfzYCGCANQn83AxAgDUJ/NwMIIA1CfzcDACAFQQA2AvBfIAVCgICAgICAgPg/NwPoXyAFQQE2AuRfIBRCADcDCCAUQgA3AwAgBUKAgICAgICA+P8ANwOIYCAYQgA3AwggGEIANwMAIAVCgICAgICAgPz/ADcDoGAgHUEAQYAE/AsAIAVBAToAsGQgBUKAgICAgICA/P8ANwOoZCALQgA3AzAgC0IANwMoIAtCADcDICALQgA3AxggC0IANwMQIAtCADcDCCALQgA3AwAgBUKAgICAgICA+D83A8BkIA5CADcDGCAOQgA3AxAgDkIANwMIIA5CADcDACAFQoCAgICAgID4v383A/hkIAVCgICAgICAgPi/fzcD8GQgBUEHNgLsZCAFQQE6AOhkIBJCADcDKCASQgA3AyAgEkIANwMYIBJCADcDECASQgA3AwggEkIANwMAIAVCgICAgICAgPg/NwPAZSAFQgA3A7hlIAVCgICAgICAgPi/fzcDsGUgEUIANwMoIBFCADcDICARQgA3AxggEUIANwMQIBFCADcDCCARQgA3AwAgBUEANgKoZiAFQgA3A6BmIAVCgICAgICAgPg/NwOYZiAFQoCAgICAgID4PzcDkGYgBUIANwOIZiAFQoCAgICAgID4v383A4BmIAVCgICAgICAgITAADcD+GUgBUEANgL0ZSAFQoCAgICAgNDHQDcD6GUgFyAQQbDmAGxqIAVBrOYA/AoAACAFKAK0ZiEEDAELIBcgEEGw5gBsaiADQazmAPwKAAALIBcgEEGw5gBsaiIHIAVBsOYAakGcE/wKAAACQCAEQRdPBEAgB0J/NwPIXyAHQv////8fNwPgXyAHQn83A9hfQX8hAiAHQX82AtBfDAELQQEgBEG4BmwiEygC2B0iASABQQFMGyECIBNB2BdqIQFBACEDAkADQCABIANBBnRqKQMAIiJCgICAgHCDQoCAgIDgAFEEQCAipyIJKAAAQfTkpbsGcyAJLwAEQcncAXNyRQ0CCyADQQFqIgMgAkcNAAtBfyEDCyAHIAM2AshfQQAhAwJAA0AgASADQQZ0aikDACIiQoCAgIBwg0KAgICAwABRBEAgIqcoAABB7N6N2wZGDQILIANBAWoiAyACRw0AC0F/IQMLIAcgAzYC2F9BACEDAkADQCABIANBBnRqKQMAIiJCgICAgHCDQoCAgIDAAFEEQCAipygAAEHz8rmbBkYNAgsgA0EBaiIDIAJHDQALQX8hAwsgByADNgLgX0EBIBMoAtgdIgMgA0EBTBshA0H1C0HCCyAEQQhGIhMbIQlBACECAkADQCABIAJBBnRqKQMAIiJCgICAgHCDQoCAgIDAAFEEQCAipygAACAJKAAARg0CCyACQQFqIgIgA0cNAAtBfyECCyAHIAI2AtxfIAdBf0EBIBMbNgLkX0EAIQICQANAIAEgAkEGdGopAwAiIkKAgICAcINCgICAgDBRBEAgIqciCS8AAEHp3AFzIAktAAJBwQBzckUNAgsgAkEBaiICIANHDQALQX8hAgsgByACNgLMX0EAIQICQANAIAEgAkEGdGopAwAiIkKAgICAcINCgICAgDBRBEAgIqciCS8AAEHp3AFzIAktAAJBwgBzckUNAgsgAkEBaiICIANHDQALQX8hAgsgByACNgLQX0EAIQIDQCABIAJBBnRqKQMAIiJCgICAgHCDQoCAgIDgAFEEQCAipyIJKAAAQeHavasHcyAJLwAEQe7oAXNyRQ0CCyACQQFqIgIgA0cNAAtBfyECCyAHIAI2AtRfIAUtALhmIARBB0ZxIBlyIRkgEEEBaiIQIAYoAsCkISIBSA0ACwsCQCABQQBMDQAgBkHA2AdqIQhBACECA0ACQAJAIAggAkGw5gBsaiIDKAKEEyIEQQBIDQAgASAETA0AIAIgBEcNAQsgA0F/NgKEEwsCQAJAIAMoAowTIgRBAEgNACABIARMDQAgAiAERw0BCyADQX82AowTCwJAAkAgAygClBMiBEEASA0AIAEgBEwNACACIARHDQELIANBfzYClBMLIAJBAWoiAiABRw0ACyAGQcDYB2ohBEEAIQMDQAJAIAQgA0Gw5gBsaiIBKAKEEyICQQBIDQAgBiACIANBABCOAUUNACABQX82AoQTCwJAIAEoAowTIgJBAEgNACAGIAIgA0EAEI4BRQ0AIAFBfzYCjBMLAkAgASgClBMiAkEASA0AIAYgAiADQQAQjgFFDQAgAUF/NgKUEwsgA0EBaiIDIAYoAsCkISIBSA0ACyABQQBMDQAgAUEDcSEKIAZBwNgHaiEIQQAhAiABQQRPBEAgAUH8////B3EhCUEAIQQDQCAIIAJBsOYAbGoiA0EANgLwkAMgA0EANgKskAMgA0EANgLAqgIgA0EANgL8qQIgA0EANgKQxAEgA0EANgLMwwEgA0EANgLgXSADQQA2ApxdIAJBBGohAiAEQQRqIgQgCUcNAAsgCkUNAQtBACEDA0AgCCACQbDmAGxqIgRBADYC4F0gBEEANgKcXSACQQFqIQIgA0EBaiIDIApHDQALC0EAIQIgBkEANgKQ1SEgBigCsLgGQQBKBEAgBkGQvSFqIRogBkHA2AdqIRUgBkGwoAZqIRBBACEEA0AgECAEQTBsaiIBKAIEIQsgASgCACEDIAUgASgCGDYCECAFIAEpAxA3AwggBSABKQMINwMAAkAgASgCKCIIQQBIDQAgCCAGKALApCEiCk4NACADQQBIDQAgAyAKTg0AIAEoAiwiEkEASA0AIBIgFSAIQbDmAGxqIg8oAgRBuAZsIgkoAtgdTg0AIAlBqBdqIBJBBnRqLQBQDQAgASgCICEJAkAgC0EATgRAIBUgA0Gw5gBsaigCBCIMQW9xQQZHBH9BAkECQQEgDEF+cUESRhsgDEEVRhsFQQQLIAtLDQELQQAhCwsgASgCHCEUIAEoAiQhGAJAAkAgCUEASA0AIAkgCk8NAAJAIBhBAE4EQCAVIAlBsOYAbGooAgQiCkFvcUEGRwR/QQJBAkEBIApBfnFBEkYbIApBFUYbBUEECyAYSw0BC0EAIRgLIAYgAyAIQQAQjgENAiAGIAkgCEEAEI4BRQ0BDAILQX8hCSAGIAMgCEEAEI4BDQELIBRBBkshGyAPQaDdAGohBwJAIA8oAuBdIhNBAEoEQCATQQNxIQ1BACERQQAhAUEAIQoCQCATQQRPBEAgE0H8////B3EhF0EAIQ4DQCAHIAFBAnRqIgwoAgwgA0YgDCgCCCADRnIgDCgCBCADRnIgDCgCACADRnIgCnIhCiABQQRqIQEgDkEEaiIOIBdHDQALIA1FDQELA0AgByABQQJ0aigCACADRiAKciEKIAFBAWohASARQQFqIhEgDUcNAAsLIApBAXENAQsgDyATQQFqNgLgXSAHIBNBAnRqIAM2AgALQQAgFCAbGyETAkAgCUEASA0AIA8oAuBdIhRBAEoEQCAUQQNxIQ1BACERQQAhAUEAIQoCQCAUQQRPBEAgFEH8////B3EhF0EAIQ4DQCAHIAFBAnRqIgwoAgwgCUYgDCgCCCAJRnIgDCgCBCAJRnIgDCgCACAJRnIgCnIhCiABQQRqIQEgDkEEaiIOIBdHDQALIA1FDQELA0AgByABQQJ0aigCACAJRiAKciEKIAFBAWohASARQQFqIhEgDUcNAAsLIApBAXENAQsgDyAUQQFqNgLgXSAHIBRBAnRqIAk2AgALIA8gDygCnF1BASASdHI2ApxdIAYgBigCkNUhIgFBAWo2ApDVISAaIAFBMGxqIgEgCzYCBCABIAM2AgAgASAFKQMANwMIIAEgBSkDCDcDECABIAUoAhA2AhggASASNgIsIAEgCDYCKCABIBg2AiQgASAJNgIgIAEgEzYCHAsgBEEBaiIEIAYoArC4BkgNAAsgBigCwKQhIQELIAZBADYChKUhIAVCADcDuGYgBUIANwOwZgJAIAFBAEwNAANAIAYgAiAFQbDmAGoQjwEgAkEBaiICIAYoAsCkIUgNAAsgBigChKUhIhBBAEwNACAGQZC9IWohDiAGQcSkIWohESAGQcDYB2ohDEEAIQMDQCAMIBEgA0ECdGooAgAiCUGw5gBsaiIBKALMXyECQQEhCAJ/QQEgASgChBMiC0EATg0AGkEAIAJBAEgNABpBASABKAKcXSACdkEBcQ0AGiABIAJBA3RqKwMQRAAAAAAAAAAAYgshBCABKALQXyEKAkAgASgCjBMiEkEATg0AQQAhCCAKQQBIDQBBASEIIAEoApxdIAp2QQFxDQAgASAKQQN0aisDEEQAAAAAAAAAAGIhCAtBASEHAkACQAJAAkACQAJAAkACQAJAIAEoAgQOFQcHBwYGBgYGBgYAAQIGAwMDBAYGBQYLAkACQAJAIAErAxBEAAAAAAAA4D+gnPwCQQVrDgIAAQILIAFBAToAsGQMCQsgAUEAOgCwZAwICyAEIAhyRQRAIAFBAToAsGQMCAsgAUEQaiEPAkACQCAERQ0AAkAgC0EASA0AQQEhDSAMIAtBsOYAbGoiBC0AsGQNAiAEKALUXyIHQQBIDQAgBCAHQQN0aisDEEQAAAAAAAAAAGMNAgsgAkEASA0AIA8gAkEDdGorAwBEAAAAAAAAAABjBEAgAUEBOgCwZAwKC0EAIQQgBigCkNUhIgtBAEwNAANAAkAgDiAEQTBsaiIHKAIoIAlHDQAgBygCLCACRw0AIAwgBygCAEGw5gBsaiIVLQCwZEEBRgRAQQEhDSAHLQAYQQFHDQQLIAcrAxBEAAAAAAAAAABjBEAgAUEBOgCwZAwMCyAVKALUXyIHQQBIDQAgFSAHQQN0aisDEEQAAAAAAAAAAGNFDQAgAUEBOgCwZAwLCyAEQQFqIgQgC0cNAAsLAkAgCEUNAAJAIBJBAEgNAEEBIQ0gDCASQbDmAGxqIgItALBkDQIgAigC1F8iBEEASA0AIAIgBEEDdGorAxBEAAAAAAAAAABjDQILQQAhDSAKQQBIDQEgDyAKQQN0aisDAEQAAAAAAAAAAGMEQCABQQE6ALBkDAoLQQAhAiAGKAKQ1SEiCEEATA0AA0ACQCAOIAJBMGxqIgQoAiggCUcNACAEKAIsIApHDQAgDCAEKAIAQbDmAGxqIgctALBkQQFGBEBBASENIAQtABhBAUcNBAsgBCsDEEQAAAAAAAAAAGMEQCABQQE6ALBkDAwLIAcoAtRfIgRBAEgNACAHIARBA3RqKwMQRAAAAAAAAAAAY0UNACABQQE6ALBkDAsLIAJBAWoiAiAIRw0ACwtBACENCyABIA06ALBkDAcLIARFBEAgAUEBOgCwZAwHCwJAIAtBAEgNACAMIAtBsOYAbGoiBC0AsGQEQCABQQE6ALBkDAgLIAQoAtRfIghBAEgNACAEIAhBA3RqKwMQRAAAAAAAAAAAY0UNACABQQE6ALBkDAcLIAECf0EAIAJBAEgNABogASACQQN0aisDEEQAAAAAAAAAAGMEQCABQQE6ALBkDAgLQQAhBCAGKAKQ1SEiCkEASgRAA0ACQCAOIARBMGxqIggoAiggCUcNACAIKAIsIAJHDQAgDCAIKAIAQbDmAGxqIgctALBkQQFGBEBBASAILQAYQQFHDQQaCyAIKwMQRAAAAAAAAAAAYwRAIAFBAToAsGQMCwsgBygC1F8iCEEASA0AIAcgCEEDdGorAxBEAAAAAAAAAABjRQ0AIAFBAToAsGQMCgsgBEEBaiIEIApHDQALC0EACzoAsGQMBgsgAQJ/IAYhAkEBIQQCQAJAAkAgASsDGEQAAAAAAADgP6Cc/AJBAWsOAgIAAQtBAAwCCyABKALMXyEHAkAgASgChBMiBEEASARAQQEgB0EASA0DGkEBIQQgASgCnF0gB3ZBAXENASABIAdBA3RqKwMQRAAAAAAAAAAAYg0BDAILQQEgAiAEQbDmAGxqIggtAPC8CA0CGkEAIQQCQCAIQcDYB2oiCCgC1F8iCkEASA0AIAggCkEDdGorAxBEAAAAAAAAAABjRQ0AQQEMAwsgB0EASA0BC0EBIQQgASAHQQN0aisDEEQAAAAAAAAAAGMNAEEAIAIoApDVISIIQQBMDQEaIAJBwNgHaiENIAJBkL0haiEKQQAhAQNAAkAgCiABQTBsaiICKAIoIAlHDQAgAigCLCAHRw0AIA0gAigCAEGw5gBsaiILLQCwZEEBRgRAQQEhBCACLQAYQQFHDQMLQQEhBCACKwMQRAAAAAAAAAAAYw0CIAsoAtRfIgJBAEgNACALIAJBA3RqKwMQRAAAAAAAAAAAYw0CC0EAIQQgAUEBaiIBIAhHDQALCyAECzoAsGQgBigChKUhIRAMBQsgBEUEQCABQQE6ALBkDAULAkAgC0EASA0AIAwgC0Gw5gBsaiIELQCwZARAIAFBAToAsGQMBgsgBCgC1F8iCEEASA0AIAQgCEEDdGorAxBEAAAAAAAAAABjRQ0AIAFBAToAsGQMBQsgAQJ/QQAgAkEASA0AGiABIAJBA3RqKwMQRAAAAAAAAAAAYwRAIAFBAToAsGQMBgtBACEEIAYoApDVISIKQQBKBEADQAJAIA4gBEEwbGoiCCgCKCAJRw0AIAgoAiwgAkcNACAMIAgoAgBBsOYAbGoiBy0AsGRBAUYEQEEBIAgtABhBAUcNBBoLIAgrAxBEAAAAAAAAAABjBEAgAUEBOgCwZAwJCyAHKALUXyIIQQBIDQAgByAIQQN0aisDEEQAAAAAAAAAAGNFDQAgAUEBOgCwZAwICyAEQQFqIgQgCkcNAAsLQQALOgCwZAwECyABIAErAyBEAAAAAAAA4D9mOgCwZAwDCyABIAErAxBEAAAAAAAA4D9jOgCwZAwCC0EAIQcLIAEgBzoAsGQLIANBAWoiAyAQSA0ACwsgBkEANgKIvSEgBigCsLgGIgJBAEoEQCAGQYilIWohDCAGQbCgBmohBEEAIQEDQAJAIAQgAUEwbGoiAygCKEEATg0AIAMoAgAiCEEASA0AIAggBigCwKQhIgpODQAgAygCCCIJQQBIDQAgCSAcKAIATg0AIAMoAgQhCSAFIANBCGoiAigCEDYCECAFIAIpAwg3AwggBSACKQMANwMAIAMoAiAhAiADKAIcIQsCQCAJQQBOBEAgBiAIQbDmAGxqQcTYB2ooAgAiEEFvcUEGRwR/QQJBAkEBIBBBfnFBEkYbIBBBFUYbBUEECyAJSw0BC0EAIQkLIAMpAyghIiADKAIkIQcgC0EAIAtBBk0bIQsCQCACQQBIBEBBfyECDAELIAIgCk8EQEF/IQIMAQsgB0EATgRAIAYgAkGw5gBsaigCxNgHIgpBb3FBBkcEf0ECQQJBASAKQX5xQRJGGyAKQRVGGwVBBAsgB0sNAQtBACEHCyAGIAYoAoi9ISIDQQFqNgKIvSEgDCADQTBsaiIDIAk2AgQgAyAINgIAIAMgBSkDADcDCCADIAUpAwg3AxAgAyAFKAIQNgIYIAMgIjcDKCADIAc2AiQgAyACNgIgIAMgCzYCHCAGKAKwuAYhAgsgAUEBaiIBIAJIDQALCyAGQQA2ApjpIgJAIAYoArjYByIBQQBMDQAgAUUNACAGQZjVImpBACAB/AsACyAGKAKIvSEiA0EATAR/QQAFIAZBmNkiaiEKIAZBmNUiaiEIQQAhAQNAIAggBiABQTBsaigCkKUhIgJqIgQtAABFBEAgBEEBOgAAIAYgBigCmOkiIgNBAWo2ApjpIiAKIANBAnRqIAI2AgAgBigCiL0hIQMLIAFBAWoiASADSA0ACyAGKAKY6SILIQEgBkGY2SJqIgMiCSADIAFBAnRqIgFHBEAgCSABQT4gASAJa0ECdWdBAXRrQQEQugELAkAgGUEBcUUNACAGLQCIrjUNACAGQQA2AvCtNSAGQQA6AICuNSAGQgA3A/itNSAGQgA3A+itNSAGQbiYNGpBAEHQPPwLAAsgBkIANwKMrjUgBkIANwKUrjUgBkIANwKcrjUgBkIANwKkrjUgBkIANwKsrjUgBkIANwK0rjUgBkIANwK8rjUgBkIANwLErjUgBiAZQQFxOgCIrjUgBUHQ+QBqJABBACECIBZBAEGAAfwLAAJAIAAoApy0iQEiBEEATA0AIABB3LOJAWohCiAAQdymiQFqIQdBACEBIARBAUcEQCAEQQFxIQsgBEH+////B3EhBkEAIQUDQAJAIAcgAUEEdGoiAygCACIIQQBIDQAgAygCDCIJQT9LDQAgCSAKai0AAEEBRw0AIAggFmpBAToAAAsCQCADKAIQIghBAEgNACADKAIcIgNBP0sNACADIApqLQAAQQFHDQAgCCAWakEBOgAACyABQQJqIQEgBUECaiIFIAZHDQALIAtFDQELIAcgAUEEdGoiAygCACIBQQBIDQAgAygCDCIDQT9LDQAgAyAKai0AAEEBRw0AIAEgFmpBAToAAAsgAEH44ipqIQcgAEHcsokBaiEBA0AgAiAWai0AACIFIAEgAmoiAy0AAEcEQCADIAU6AAAgAiAHakEBOgAAIABBAToA+KMrCyABIAJBAXIiA2oiBS0AACADIBZqLQAAIghHBEAgBSAIOgAAIAMgB2pBAToAACAAQQE6APijKwsgAkECaiICQYABRw0ACyAAQdyuiQFqIgVBAEGABPwLACAEQQBMDQAgAEHcpokBaiEBQQAhAgNAIAEgAkEEdGooAgAiA0EATgRAIAUgA0ECdGoiAyADKAIAQQFqNgIAIAAoApy0iQEhBAsgAkEBaiICIARIDQALCyAWQYABaiQAC58BAQN/IwBBEGsiAyQAQRBBASACIAJBAUwbIgIgAkEQThshAgJAIAFBACABQQBKGyIBIAAoAuj6jwEiBEoiBUUEQCACIAAoAuz6jwFGDQELIAAgAjYC7PqPASAAIAEgBCAFGyIBNgLo+o8BIANBADYCDCAAQdC2jgFqIAEgAkEBdEECamwgA0EMahA8CyAAKALQto4BIQAgA0EQaiQAIAALHgEBfyMAQRBrIgAkACAAQeYJNgIAQcEOIAAQ0wEACwwAIAAgATYC8PqPAQvspwIEMX8OfAp+An0jAEGAAWsiKSQAAkAgAiAAKALo+o8BIhwgAiAcSBsiLEEATA0AIAG9QgGGQv////////9vVg0AIAAoAtC2jgEiCyAAKALUto4BRg0AAkAgACgC7PqPASIIQQBMDQAgKSALNgJAICkgCyAcQQJ0ajYCACAIQQFGDQAgACgC8PqPASEjQQEhAgNAICkgAkECdGoCfyAjIAJ2QQFxBEAgKUFAayACQQJ0aiALIAJBAXQiByAcbEECdGo2AgAgCyAHQQFyIBxsQQJ0agwBCyApQUBrIAJBAnRqQQA2AgBBAAs2AgAgAkEBaiICIAhHDQALCyAB/AYhSiALIAhBAXQiAiAcbEECdGpBACADGyEqIAsgAkEBciAcbEECdGpBACADGyEjQQAhHCAAIgIgAigCkKaKATYCmKaKASACQX8gAigClKaKASIAQQJ2IABBAEgbNgKcpooBIAIgAEEAIABBAEobQQNxNgKgpooBAkAgKkUNACACKwP4pStEAAAAAAAA4D9mRQ0AIEohRSAsIQogIyAqICMbIQkgAisDUCEBAkAgAisDmNeJAUQAAAAAAADwP2EEQCABIAIrA6DXiQFhDQELIAIgATkDoNeJASACQoCAgICAgID4PzcDmNeJASACRAAAAAAAAPA/RAAAAAAAAPC/IAFE/Knx0k1iUD+ioxCrAaE5A6jXiQEgAisDUCEBCyACIAIrA4CmKzkD4NeJAQJAIAIrA+jXiQFEAAAAAAAANEBhBEAgASACKwPw14kBYQ0BCyACIAE5A/DXiQEgAkKAgICAgICAmsAANwPo14kBIAJEAAAAAAAA8D9EAAAAAAAAQMAgAaMiAUR7FK5H4Xq0P6MQqwGhOQP414kBIAJEAAAAAAAA8D8gAUR7FK5H4XqUP6MQqwGhOQOA2IkBCyAKQQBKBEAgAkGw14kBaiEvQf8AIAIrA4imK/wCIgZBACAGQQBKGyIGIAZB/wBOGyEtIAJBmKaHAWohCyBFQgF8IUwgCq0hREIAIUUDQCACIAIrA5DXiQEiASACKwOo14kBICogRadBAnQiCmoqAgC7IjYgNqIiNiAJIApqKgIAuyI1IDWiIjUgNSA2YxsgAaGioCIBOQOQ14kBIAIrA8jXiQEgAWMEQCACIAE5A8jXiQELIAIgASACKwPA14kBoDkDwNeJASACIAIoAtzXiQEiCkEBajYC3NeJAQJAIApBH0gNACAvEJABIAItANjXiQFBAUcNACACKAKgpokBIgZB/wdKDQBB/wBBASACKwPQ14kBRAAAAAAAAE5Ao0QAAAAAAADwP6BEAAAAAADAX0CiRAAAAAAAAOA/oJz8AiIKIApBAUwbIgogCkH/AE4bIQcgRSBMfCFDIAIgBkEBaiIDNgKgpokBIAsgAigCpKaJASAGSAR/A0ACQCBDIAsgBkEBayIAQQV0aiIKKQMAWQRAIAYhAAwBCyALIAZBBXRqIgYgCikDGDcDGCAGIAopAxA3AxAgBiAKKQMINwMIIAYgCikDADcDACAAIgYgAigCpKaJAUoNAQsLIAIoAqCmiQEhAyAABSAGC0EFdGoiCkIANwMYIAogBzYCECAKIC02AgwgCkEANgIIIAogQzcDACADQf8HSg0AIAIgA0EBajYCoKaJAQJAIAMiACACKAKkpokBTA0AA0AgQyALIANBAWsiAEEFdGoiCikDAFkEQCADIQAMAgsgCyADQQV0aiIGIAopAxg3AxggBiAKKQMQNwMQIAYgCikDCDcDCCAGIAopAwA3AwAgACIDIAIoAqSmiQFKDQALCyALIABBBXRqIgpCADcDGCAKQQA2AhAgCiAtNgIMIApBATYCCCAKIEM3AwALIEVCAXwiRSBEUg0ACwsLAkACQCACLQDCpokBQQFHDQAgSiACKQOopokBIkVRDQEgSiBFfSFFIAIoAmAiC0EASgRAIAIoAmwhKANAICggHEHYAWxqIgAoAgAEQCAAIAApAxggRXw3AxggACAAKQMgIEV8NwMgIAAgACkDKCBFfDcDKCAAIAApA7gBIEV8NwO4AQsgHEEBaiIcIAtHDQALCyACQdgAaiELIAJBkMcCaiEcQbjGAiEAA0AgHCkDACJDQoCAgICAgICAgH9SBEAgHCBDIEV8NwMACyAAIAtqIhwpAwgiQ0KAgICAgICAgIB/UgRAIBwgQyBFfDcDCAsgCyAAQRBqIgBqIRwgAEG4zgJHDQALAkAgAigCpKaJASIDIAIoAqCmiQEiB04NACACQZimhwFqISggByADIgBrQQNxIisEQEEAIRwDQCAoIABBBXRqIgsgCykDACBFfDcDACAAQQFqIQAgHEEBaiIcICtHDQALCyADIAdrQX1PDQADQCAoIABBBXRqIhwgHCkDACBFfDcDACAcQSBqIgsgCykDACBFfDcDACAcQUBrIgsgCykDACBFfDcDACAcQeAAaiIcIBwpAwAgRXw3AwAgAEEEaiIAIAdHDQALCyACKQO4pokBIkNCgICAgICAgICAf1ENACACIEMgRXw3A7imiQELIAJBADYCiNiJASACIEo3A7CmiQEgAiBKNwOopokBIAJBAToAwqaJASACQQE6AMCmiQELICxBAEoEQCApQUBrIS1BEEEBIAggCEEBTBsiACAAQRBOGyEvIAJBoNWJAWohKCACQaDUiQFqISsgAkGYpocBaiEyIEogLK18IUxBACEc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gICAgICAgICAfzcDKCADQoCAgICAgICAgH83AyAgA0KAgICAgICAgIB/NwMYIANCgICAgICAgICAfzcDECADQoCAgICAgICAgH83AwggA0KAgICAgICAgIB/NwMAIANBQGshAyAAQQhrIgANAAtBACEDIAIoAsCRGkEASgRAA0AgGCBFIAogA0EFdGoQGSADQQFqIgMgAigCwJEaSA0ACwsgAkEANgLAkRogAigCYCINQQBMDQEgAigCbCEEQQAhAANAIAQgAEHYAWxqIgMoAgBBAUYEQEEoIQlBAyEGAn4gRSADLQB4DQAaIEUgAy0A0AFBAXENABpBICEJQQIhBiADKQNwIEV8CyFDIAMgBjYCACADIAlqIEM3AwALIABBAWoiACANRw0ACwwBCyAEKAIMIgNB/wBLDQAgHSADQQJ0akH/ACAEKAIQIgNBACADQQBKGyIDIANB/wBOGzYCACAEKAIMQcAARw0AIAQoAhBBP0oiAyACLQCAkhpGDQAgAiADOgCAkhogAw0AAkAgAigCwJEaIgNBAEwNAANAAkACQCADQQFGBEBBfyEAQQAhAwwBCyADQQFxIQQgA0H+////B3EhDUF/IQBBACEDQQAhCQNAAkAgCiADQQV0aikDGCJDQgBXDQAgAEEATgRAIEMgCiAAQQV0aikDGFkNAQsgAyEACwJAIAogA0EBciIGQQV0aikDGCJDQgBXDQAgAEEATgRAIEMgCiAAQQV0aikDGFkNAQsgBiEACyADQQJqIQMgCUECaiIJIA1HDQALIARFDQELIAogA0EFdGopAxgiQ0IAVw0AIABBAE4EQCBDIAogAEEFdGopAxhZDQELIAMhAAsgAEEASA0BIBggAEEFdGpCADcDgNEZIBggRSAAEBcgAigCwJEaIgNBAEoNAAsLIAJCADcDyJEaCyACKAKkpokBIgMgAigCoKaJAU4NAiAOIANBBXRqIgQpAwAgRVcNAAsLIA8NAQsgAigCgAEiCkEASgRAQQAhAwNAIAIoAnAgAigCdCADQQJ0aigCACIZQQV0aiIELQAAQQFGBEAgAigCnJIaIhAgGUHAEmwiDWoiBSACKAKYpooBIAIoApymigEiByAHQQBIGyIJQQBIIAkgBCgCCCIYRnK4OQMIIAVEAAAAAAAA8D9EAAAAAAAAAAAgAigCoKaKARtEAAAAAAAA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QSAFQQFqIgUgE0cNAAsLIAJB+OMqaiIWIB9BBHQiEWoiFyA3IBcrAwCgOQMAIBYgEUEIciIXaiIWIDYgFisDAKA5AwAgAkH4gytqIhYgEWoiESBBIBErAwCgOQMAIBYgF2oiESBAIBErAwCgOQMAAkACQCACKAKckhogAEHAEmxqIgQtAIkBRQRAIAQtAJIRQQFHDQIgGA0BDAILIBINAQsgCSAAECMLIAIoAmwgHWooAgANAQwDCwsgEEUNASACKAJsIAdB2AFsaiIEKAIARQ0BIAQoAjwiA0EATgRAIAIoAnAhCANAIAggA0EFdGoiAEKAgICAgICA+D83AxggAEIANwIMIABC/////w83AgQgAEEAOgAAIAAoAhQhAyAAQX82AhQgA0EATg0ACwsgBEL/////DzcCPCAEKAI4IgBBAE4EQCACKAJ4IABBAnRqIgAgACgCAEEBazYCAAsgBEIANwMIIARBADYCACAEQgA3AxAgBEIANwMYIARCADcDICAEQgA3AyggBEEANgJAIARCfzcDOCAEQryAgIDADDcDMAsgBEIANwNQIARCADcDSCAEQgA3A4gBIARCADcCfCAEQoCAgICAgID4PzcDWCAEQgA3A2AgBEIANwNoIARCADcDcCAEQQA6AHggBEIANwOwASAEQoCAgICAgID4PzcDqAEgBEEAOgCgASAEQoCAgICAgIDwPzcDmAEgBEKAgICAgICA8D83A5ABIARCADcDuAEgBEIANwPAASAEQgA3A8gBIARBADoA0AELIAIoAmAhCQsgB0EBaiIHIAlIDQALCyACQfiDK2ohGCACQfiTK2ohDSACQfjzKmohHSACQfjjKmohEEQAAAAAAADwPyAGtyI2IAIrA1BEMzMzMzMz07+ioxCrASIBoSE1QQAhCQNAIB0gCUEDdCIHaiILIAcgEGoiEisDACI3IAEgCysDAKIiOSA3IDlkGzkDACASQgA3AwAgByANaiILIAEgCysDAKIgNSAHIBhqIgcrAwAgNqOioDkDACAHQgA3AwAgCUEBaiIJQYACRw0ACyAhLQAAQQFGBEAgBkH+////B3EhHSAGQQFxIQAgAkHApooBaiEDIAJBwKaOAWohCCACQaimigFqISFBACEQA0ACQCAhIBBBAXRBfHFqKAIAQQBIDQAgBkEATA0AIAMgEEENdGohCSAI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ByAHRAAAAAAAAFlAZBtEAAAAAAAAAAAgCb1CAYZCgICAgICAgHBUGzkDSCAAIAJBBGoiAmohASACQfSSGkcNAAsLCwBBjwxBABDTAQAL8hMAIABBADYCjAEgAEKAgICAgICA+D83AyggAEIANwMgIABCgICAgICAgPi/fzcDGCAAQgA3AxAgAEKAgICAgICA+D83AwggAEEANgIAIABBMGpBAEHaAPwLACAAQoCAgICAgID4PzcDkAEgAEGYAWpBAEHdAPwLACAAQgA3A5ACIABCgICAgICAgPg/NwOIAiAAQgA3A4ACIABCATcD+AEgAEIANwOYAiAAQgA3A+gCIABCgICAgICAgPg/NwO4AiAAQoCAgICAgLDZwAA3A7ACIABBAToAqAIgAEKAgICAgICw2cAANwOgAiAAQgA3A8ACIABCADcDyAIgAEIANwPQAiAAQgA3A9gCIABBADYC4AIgAEKAgICAgICA+D83A6gDIABCgICAgICAgPg/NwOgAyAAQoCAgICAgID4PzcDmAMgAEIANwOQAyAAQQA2AogDIABBADoAgAMgAEKAgICAgICA+D83A/gCIABBATYC8AIgAEIANwPIAyAAQgA3A8ADIABCADcDuAMgAEIANwOwAyAAQQA2AugDIABBADoA7AMgAEIANwPgAyAAQoCAgICAgIDwPzcD2AMgAEEBOgDQAyAAQgA3A/ADIABCADcD+AMgAEKAgICAgICA+D83A4AEIABCADcDiAQgAEIANwOQBCAAQgA3A5gEIABBADsBoAQgAEEANgK4BCAAQgA3A7AEIABCADcDqAQgAEIANwPQBCAAQgA3A8gEIABCADcDwAQgAEEAOgDcBCAAQoCAgICAgID4PzcD4AQgAEIANwPoBCAAQoCAgICAgID4PzcDgAUgAEEANgL4BCAAQQA2AvAEIABBATYC2AQgAEIANwOIBSAAQgA3A5AFIABCADcDmAUgAEIANwOgBSAAQgA3A7AFIABCgICAgICAgPg/NwOoBSAAQgA3A7gFIABCADcDwAUgAEIANwPIBSAAQoCAgICAgID4PzcD0AUgAEIANwPwBSAAQgA3A+gFIABCADcD4AUgAEIANwPYBSAAQoCAgICAgID4PzcD+AUgAEIANwOYBiAAQgA3A5AGIABCADcDiAYgAEIANwOABiAAQoCAgICAgID4PzcDoAYgAEIANwPABiAAQgA3A7gGIABCADcDsAYgAEIANwOoBiAAQoCAgICAgID4PzcDyAYgAEIANwPoBiAAQgA3A+AGIABCADcD2AYgAEIANwPQBiAAQoCAgICAgID4PzcD8AYgAEIANwOQByAAQgA3A4gHIABCADcDgAcgAEIANwP4BiAAQoCAgICAgID4PzcDmAcgAEGgB2pBAEGmAfwLACAAQgA3A/gIIABBAToA9AggAEEANgLwCCAAQoCAgICAgICcwAA3A+gIIABCgICAgICAgPg/NwPgCCAAQgA3A9gIIABCgICAgICA0MfAADcD0AggAEECNgLICCAAQgA3A4AJIABCADcDiAkgAEIANwPACSAAQoCAgICAgID4PzcDuAkgAEIANwOwCSAAQQA2AqgJIABCADcDoAkgAEKAgICAgICA+D83A5gJIABCgICAgICAgPg/NwOQCSAAQgA3A8gJIABCADcD0AkgAEIANwPYCSAAQoCAgICAgID4v383A/AJIABCgICAgICAgPi/fzcD6AkgAEEHNgLkCSAAQQE6AOAJIABCADcD+AkgAEIANwOACiAAQgA3A4gKIABCADcDkAogAEIANwOYCiAAQgA3A6AKIABCgICAgICAgPg/NwO4CiAAQgA3A7AKIABCgICAgICAgPi/fzcDqAogAEIANwPACiAAQgA3A8gKIABCADcD0AogAEIANwPYCiAAQQE6AIAMIABBADoAnAsgAEEAOgDoCiAAQoCAgICAgNDHQDcD4AogAEKAgICAgICAhMAANwPwCiAAQoCAgICAgID4v383A/gKIABCADcDgAsgAEKAgICAgICA+D83A4gLIABCgICAgICAgPg/NwOQCyAAQoCAgICAgICZQDcDoAsgAEKAgICAgICAhMAANwOoCyAAQoCAgICAgICSwAA3A7ALIABCgICAgICAgK/AADcDuAsgAEKAgICAgICAjMAANwPACyAAQoCAgICAgICIwAA3A8gLIABCgICAgICAgIRANwPQCyAAQoCAgICAgMCkwAA3A9gLIABCgICAgICAgITAADcD4AsgAEIANwPoCyAAQgA3A/gLIABCgICAgICAgPg/NwOIDCAAQgA3A5AMIABCgICAgICAwKzAADcDmAwgAEIANwOgDCAAQoCAgICAgMCswAA3A6gMIABBADYC8AsgAEEANgKYCyAAQQA2AuwKIABCADcDwAwgAEIANwO4DCAAQgA3A7AMIABCgICAgICAgPg/NwPoDCAAQoCAgICAgICkwAA3A+AMIABCADcD2AwgAEKAgICAgICA+D83A9AMIABCgICAgICA3PPAADcDyAwgAEIANwPwDCAAQgA3A/gMIABCADcDgA0gAEIANwOIDSAAQQc2ApQNIABBADYC0A4gAEEAOgDUDiAAQoCAgICAgID4v383A6gNIABCgICAgICAgPi/fzcDoA0gAEKAgICAgICA+L9/NwOYDSAAQQE6AJANIABBsA1qQQBBnQH8CwAgAEIANwPgDiAAQgA3A9gOIABCADcD8A4gAEKAgICAgICA+D83A+gOIABCADcD+A4gAEIANwOgDyAAQoCAgICAgID4PzcDmA8gAEIANwOQDyAAQoCAgICAgID4PzcDiA8gAEKAgICAgICA+D83A4APIABCADcDqA8gAEIANwOwDyAAQoCAgICAgID4PzcDwA8gAEKAgICAgICA+D83A7gPIABByA9qQQBBywD8CwAgAEIANwPAECAAQoCAgICAgID4v383A6AQIABCgICAgICAgPi/fzcDmBAgAEIANwOoECAAQgA3A7AQIABBADYCuBAgAEIANwP4ECAAQoCAgICAgMCswAA3A/AQIABCADcD6BAgAEKAgICAgIDArMAANwPgECAAQgA3A9gQIABCgICAgICAgPg/NwPQECAAQQE6AMgQIABCADcDgBEgAEIANwOIESAAQQA2AI8RIABCgICAgICAgPg/NwOgESAAQn83A5gRIABCADcDsBEgAEIANwOoESAAQoCAgICAgID4PzcDwBEgAEKAgICAgICA+D83A7gRIABCADcDyBEgAEIANwPQESAAQQA2AugRIABCADcD8BEgAEEBNgKYEiAAQoCAgICAgID4PzcDoBIgAEIANwPgESAAQgA3A4gSIABC5AA3A5ASIABCgICAgICAgPg/NwOAEiAAQoCAgICAgNzzwAA3A/gRIABCgICAgICAgPg/NwPYESAAQgA3A6gSIABCADcDsBIgAEKAgICAgICAp8AANwO4EiAAC+MEAgZ/CHxBgIUKEMIBIgFBAEGAhQr8CwBB7NwBIAE2AgBEAAAAAAAA8D8hBkEBIQFEAAAAAAAA8D8hCQNAIAZEAAAAAAAAGUAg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BEAgASAIELcBDAELIA9C/////w+DIAetQiCGhL8LoiEACyAAC4UCAgF/AX4gAL0iAkIgiKdB/////wdxIgFBgIDA/wdPBEBEAAAAAAAA8D8gAKMhACACQgBZBEAgAEQAAAAAAADwP6APCyAARAAAAAAAAPC/oA8LAkACfAJAIAFB///XgQRNBEAgAUH//7/xA00EQCAARJx1AIg85Dd+oEQAAAAAAADwP2QNBAwCCyABQYCAwP8DSQ0BRAAAAAAAAPA/RAAAAAAAAABAIACZIgAgAKAQrgFEAAAAAAAAAECgo6EMAgtEAAAAAAAA8D9B8NMBKwMAoQwBCyAAmUQAAAAAAAAAwKIQrgEiAJogAEQAAAAAAAAAQKCjCyIAmiAAIAJCAFMbIQALIAALBAAQBAuDBAIEfgJ/AkACQCABvSIEQgGGIgJQDQAgAb1C////////////AINCgICAgICAgPj/AFYNACAAvSIFQjSIp0H/D3EiBkH/D0cNAQsgACABoiIBIAGjDwsgAiAFQgGGIgNaBEAgAEQAAAAAAAAAAKIgACACIANRGw8LIARCNIinQf8PcSEHAn4gBkUEQEEAIQYgBUIMhiICQgBZBEADQCAGQQFrIQYgAkIBhiICQgBZDQALCyAFQQEgBmuthgwBCyAFQv////////8Hg0KAgICAgICACIQLIQICfiAHRQRAQQAhByAEQgyGIgNCAFkEQANAIAdBAWshByADQgGGIgNCAFkNAAsLIARBASAHa62GDAELIARC/////////weDQoCAgICAgIAIhAshBCAGIAdKBEADQAJAIAIgBH0iA0IAUw0AIAMiAkIAUg0AIABEAAAAAAAAAACiDwsgAkIBhiECIAZBAWsiBiAHSg0ACyAHIQYLAkAgAiAEfSIDQgBTDQAgAyICQgBSDQAgAEQAAAAAAAAAAKIPCyACQv////////8HWARAA0AgBkEBayEGIAIiA0IBhiECIANCgICAgICAgARUDQALCyAFQoCAgICAgICAgH+DIQMCfiAGQQBKBEAgAkKAgICAgICACH0gBq1CNIaEDAELIAJBASAGa62ICyADhL8LqAEAAkAgAUGACE4EQCAARAAAAAAAAOB/oiEAIAFB/w9JBEAgAUH/B2shAQwCCyAARAAAAAAAAOB/oiEAQf0XIAEgAUH9F08bQf4PayEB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IAN8IQMLQgAgAyADQv////////8HViIIGyECIAitIAR8DAELAkAgAiADhFANACAEQv//AVINACADQgSGIAJCPIiEQoCAgICAgIAEhCECQv8PDAELIAhB/ocBSwRAQgAhAkL/DwwBC0GA+ABBgfgAIARQIgobIgAgCGsiAUHwAEoEQEIAIQJCAAwBCyADIANCgICAgICAwACEIAobIQNBACEKIAAgCEcEQCAJQRBqIQogAiEEIAMhBQJAQYABIAFrIghBwABxBEAgAiAIQUBqrYYhBUIAIQQMAQsgCEUNACAFIAitIgeGIARBwAAgCGutiIQhBSAEIAeGIQQLIAogBDcDACAKIAU3AwggCSkDECAJKQMYhEIAUiEKCwJAIAFBwABxBEAgAyABQUBqrYghAkIAIQMMAQsgAUUNACADQcAAIAFrrYYgAiABrSIEiIQhAiADIASIIQMLIAkgAjcDACAJIAM3AwggCSkDCEIEhiAJKQMAIgNCPIiEIQICQCAKrSADQv//////////D4OEIgNCgYCAgICAgIAIWgRAIAJCAXwhAgwBCyADQoCAgICAgICACFINACACQgGDIAJ8IQILIAJCgICAgICAgAiFIAIgAkL/////////B1YiCBshAiAIrQshAyAJQSBqJAAgBkKAgICAgICAgIB/gyADQjSGhCAChL85AwALfQECfyMAQRBrIgEkACABQQo6AA8CQAJAIAAoAhAiAgR/IAIFIAAQxwENAiAAKAIQCyAAKAIUIgJGDQAgACgCUEEKRg0AIAAgAkEBajYCFCACQQo6AAAMAQsgACABQQ9qQQEgACgCJBEFAEEBRw0AIAEtAA8aCyABQRBqJAAL4gQBA38jAEEQayICJAAgAiABNgIMQZDXASgCACECIwBB0AFrIgMkACADIAE2AswBIANBoAFqQQBBKPwLACADIAMoAswBNgLIAUEAIAAgA0HIAWogA0HQAGogA0GgAWoQygFBAE4EQCACIAIoAgAiAUFfcTYCAAJAAkACQCACKAIwRQRAIAJB0AA2AjAgAkEANgIcIAJCADcDECACKAIsIQQgAiADNgIsDAELIAIoAhANAQsgAhDHAQ0BCyACIAAgA0HIAWogA0HQAGogA0GgAWoQygEaCyABQSBxIQEgBARAIAJBAEEAIAIoAiQRBQAaIAJBADYCMCACIAQ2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";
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
//#region src/worklets/lib/sampler/samplerWasm.ts
var instance = null;
/** The realm's Sampler wasm, compiled and started on the first call. */
function samplerWasm() {
	if (instance) return instance;
	const module = new WebAssembly.Module(decodeBase64(sampler_core_default));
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
//#endregion
//#region src/worklets/sampler.worklet.ts
var KEY_RULE_KEYS = 128;
var REPORT_SECONDS = 1 / 30;
/** Frames (over all channels) copied into the core in one go: a sample this size or smaller is copied when it arrives, a larger one this much each block while rendering. */
var COPY_FRAMES = 1 << 18;
/** Without a block for this long, the processor isn't rendering (its context is suspended), and a sample is copied whole. */
var IDLE_MS = 50;
/** Half the width, in frames, of the fade written around a play that a late piece lands under. */
var LATE_FADE_FRAMES = 256;
/** The most plays the core reports (bindings.cpp's playReport). */
var MAX_PLAYS = 64;
var SamplerProcessor = class extends AudioWorkletProcessor {
	w;
	h;
	dead = false;
	queue = [];
	tapSent = /* @__PURE__ */ new Map();
	devSent = new Float64Array(SAMPLER_DEVICE_FIELDS.length).fill(NaN);
	zoneSent = 0;
	zoneValues = [];
	rulesSent = new Uint8Array(KEY_RULE_KEYS);
	automation = /* @__PURE__ */ new Map();
	sampleIndex = /* @__PURE__ */ new Map();
	/** Places in the core a cleared sample left, to use before a new one. */
	freeIndices = [];
	nextIndex = 0;
	/** Each sample's length in frames, while the core holds it. */
	lengths = /* @__PURE__ */ new Map();
	copies = [];
	repairs = [];
	offline;
	lastBlockMs = 0;
	heap = null;
	buses = 1;
	modSeen = /* @__PURE__ */ new Float64Array(0);
	/** The outputs the host has routed somewhere (samplerEngine.ts routeOutputs); the core plays a tap on any other on Main. */
	claimed = /* @__PURE__ */ new Set();
	outputs = [];
	ioSize = 0;
	mainSilent = false;
	streams = /* @__PURE__ */ new Map();
	doc = null;
	modIds = [];
	modOutputs = [];
	modTargets = [];
	macroIndex = [];
	transport = null;
	meter = 0;
	tempoAt = -1;
	hitsOf = /* @__PURE__ */ new Map();
	loaded = /* @__PURE__ */ new Set();
	report;
	sinceReport = 0;
	reportedSilence = true;
	/** The latched switch key and the taps whose gates are closed, as last reported: a change in either is reported though nothing sounds. */
	gatesSeen = "-1:";
	/** A tap is watched for its spectrum: its sound goes with each report. */
	watching = false;
	reportedError = false;
	static get parameterDescriptors() {
		return Array.from({ length: 8 }, (_, i) => ({
			name: `mac${i}`,
			defaultValue: -1,
			minValue: -1,
			maxValue: 1,
			automationRate: "k-rate"
		}));
	}
	constructor(options) {
		super();
		this.w = samplerWasm();
		this.h = this.w.sampler_create(sampleRate, options.processorOptions?.maxVoices ?? 64);
		this.report = options.processorOptions?.report !== false;
		this.offline = options.processorOptions?.offline === true;
		const o = options.processorOptions;
		if (o?.doc) this.setDoc(o.doc);
		if (o?.transport) this.setTransport(o.transport, o.beatsPerBar);
		if (o?.modulators?.length || o?.routings?.length) this.setMod(o.modulators ?? [], o.routings ?? []);
		this.port.onmessage = (e) => this.onMessage(e.data);
	}
	/** The core's memory as floats: made again whenever the memory has grown (a grown memory is a new buffer). */
	floats() {
		if (!this.heap || this.heap.buffer !== this.w.memory.buffer) this.heap = new Float32Array(this.w.memory.buffer);
		return this.heap;
	}
	setClaimed(buses) {
		const routed = buses.filter((b) => Number.isInteger(b) && b >= 1 && b <= 15);
		this.claimed = new Set(routed);
		this.buses = routed.reduce((most, b) => Math.max(most, b + 1), 1);
		this.w.sampler_routed(this.h, routed.reduce((mask, b) => mask | 1 << b, 0));
	}
	onMessage(m) {
		if (this.dead) return;
		switch (m.type) {
			case "doc":
				this.setDoc(m.doc);
				break;
			case "sample":
				this.setSample(m.hash, m.channels, m.rate);
				break;
			case "outputs":
				this.setClaimed(m.buses);
				break;
			case "mainSilent":
				this.mainSilent = m.on === true;
				break;
			case "sampleStream":
				this.setStream(m.hash, m.channels, m.frames, m.rate);
				break;
			case "sampleChunk":
				this.setChunk(m.hash, m.start, m.channels);
				break;
			case "hits":
				this.hitsOf.set(m.hash, m.hits);
				this.sendHits(m.hash);
				break;
			case "ev":
				this.takeEvents(m.e);
				break;
			case "mod":
				this.setMod(m.modulators ?? [], m.routings ?? []);
				break;
			case "modTransport":
				this.setTransport(m.anchors, m.beatsPerBar);
				break;
			case "modStop":
				this.w.sampler_mod_playing(this.h, m.frame, 0);
				break;
			case "automation":
				this.automate(m.key, m.op, m.time, m.value ?? 0);
				break;
			case "solo":
				this.w.sampler_solo(this.h, m.slot);
				break;
			case "alone":
				this.w.sampler_alone(this.h, m.slot, m.processor);
				break;
			case "watch": {
				const s = m.slots ?? [];
				this.watching = s.some((slot) => slot >= 0);
				this.w.sampler_set_watch(this.h, s[0] ?? -1, s[1] ?? -1, s[2] ?? -1, s[3] ?? -1);
				break;
			}
			case "sync":
				this.copyPending(Infinity);
				this.port.postMessage({
					type: "ack",
					n: m.n
				});
				break;
			case "stop": this.stop();
		}
	}
	setDoc(doc) {
		this.doc = doc;
		const w = this.w, h = this.h;
		SAMPLER_DEVICE_FIELDS.forEach((s, k) => {
			const v = doc.device[s.key] ?? s.def;
			if (this.devSent[k] !== v) {
				this.devSent[k] = v;
				w.sampler_device(h, k, v);
			}
		});
		const live = /* @__PURE__ */ new Set();
		for (const tap of doc.taps) {
			live.add(tap.slot);
			let sent = this.tapSent.get(tap.slot);
			if (!sent) {
				sent = new Float64Array(SAMPLER_TAP_FIELDS.length).fill(NaN);
				this.tapSent.set(tap.slot, sent);
			}
			for (let k = 0; k < SAMPLER_TAP_FIELDS.length; k++) {
				const s = SAMPLER_TAP_FIELDS[k];
				const v = tap.f[s.key] ?? s.def;
				if (sent[k] !== v) {
					sent[k] = v;
					w.sampler_tap(h, tap.slot, k, v);
				}
			}
		}
		for (const [slot, sent] of this.tapSent) if (!live.has(slot) && sent[TAP_FIELD_INDEX.on] !== 0) {
			sent[TAP_FIELD_INDEX.on] = 0;
			w.sampler_tap(h, slot, TAP_FIELD_INDEX.on, 0);
		}
		if (this.zoneSent !== doc.zones.length) {
			this.zoneSent = doc.zones.length;
			w.sampler_zone_count(h, doc.zones.length);
		}
		doc.zones.forEach((zone, z) => {
			let sent = this.zoneValues[z];
			if (!sent) {
				sent = new Float64Array(SAMPLER_ZONE_FIELDS.length).fill(NaN);
				this.zoneValues[z] = sent;
			}
			for (let k = 0; k < SAMPLER_ZONE_FIELDS.length; k++) {
				const s = SAMPLER_ZONE_FIELDS[k];
				const v = k === ZONE_FIELD_INDEX.sample ? this.indexOfSample(zone.sample?.hash) : zone.f[s.key] ?? s.def;
				if (sent[k] !== v) {
					sent[k] = v;
					w.sampler_zone(h, z, k, v);
				}
			}
		});
		for (let key = 0; key < KEY_RULE_KEYS; key++) {
			const rule = doc.keyRules?.[key] ?? 0;
			if (this.rulesSent[key] !== rule) {
				this.rulesSent[key] = rule;
				w.sampler_key_rule(h, key, rule);
			}
		}
	}
	stop() {
		this.dead = true;
		this.copies = [];
		this.repairs = [];
		this.streams.clear();
		this.w.sampler_destroy(this.h);
	}
	/** The core's place for a sample, kept until the sample is cleared; a cleared one's place goes to the next new sample. −1: none. */
	indexOfSample(hash) {
		if (!hash) return -1;
		let i = this.sampleIndex.get(hash);
		if (i === void 0) {
			i = this.freeIndices.pop() ?? this.nextIndex++;
			this.sampleIndex.set(hash, i);
		}
		return i;
	}
	/** A sample the document no longer names: its memory is freed and its place can be used again. */
	clearSample(hash) {
		const index = this.sampleIndex.get(hash);
		this.copies = this.copies.filter((c) => c.hash !== hash);
		this.repairs = this.repairs.filter((r) => r.hash !== hash);
		this.loaded.delete(hash);
		this.hitsOf.delete(hash);
		this.lengths.delete(hash);
		this.streams.delete(hash);
		if (index === void 0) return;
		this.w.sampler_clear_sample(this.h, index);
		this.sampleIndex.delete(hash);
		this.freeIndices.push(index);
		for (const sent of this.zoneValues) if (sent[ZONE_FIELD_INDEX.sample] === index) sent[ZONE_FIELD_INDEX.sample] = NaN;
		if (this.doc) this.setDoc(this.doc);
	}
	/** A sample's hits, once the core has the sample to hold them (it clears them on a new one): they arrive in either order. */
	sendHits(hash) {
		const hits = this.hitsOf.get(hash);
		if (!hits || !this.loaded.has(hash)) return;
		const at = this.w.sampler_sample_hits(this.h, this.indexOfSample(hash), hits.length) >>> 0;
		if (hits.length) new Float64Array(this.w.memory.buffer, at, hits.length).set(hits);
	}
	setSample(hash, channels, rate) {
		if (!channels.length) {
			this.clearSample(hash);
			return;
		}
		const index = this.indexOfSample(hash);
		const w = this.w, h = this.h;
		this.streams.delete(hash);
		this.copies = this.copies.filter((c) => c.hash !== hash);
		this.repairs = this.repairs.filter((r) => r.hash !== hash);
		w.sampler_sample(h, index, channels.length, channels[0].length, rate);
		this.lengths.set(hash, channels[0].length);
		this.copies.push({
			hash,
			channels,
			at: 0
		});
		if (!(!this.offline && Date.now() - this.lastBlockMs < IDLE_MS) || channels.length * channels[0].length <= COPY_FRAMES) this.copyPending(Infinity);
		this.loaded.add(hash);
		this.sendHits(hash);
		if (this.doc) this.setDoc(this.doc);
	}
	setStream(hash, channels, frames, rate) {
		if (this.streams.has(hash)) return;
		const index = this.indexOfSample(hash);
		const memory = this.w.sampler_sample_stream(this.h, index, channels, frames, rate);
		if (!memory) {
			this.loaded.delete(hash);
			this.lengths.delete(hash);
			this.port.postMessage({
				type: "streamRefused",
				hash
			});
			return;
		}
		this.streams.set(hash, {
			memory,
			frames
		});
		this.lengths.set(hash, frames);
		this.loaded.add(hash);
		this.sendHits(hash);
		if (this.doc) this.setDoc(this.doc);
	}
	setChunk(hash, start, channels) {
		const stream = this.streams.get(hash);
		if (!stream || start < 0 || start + (channels[0]?.length ?? 0) > stream.frames) return;
		this.writeFrames(hash, start, channels, 0, channels[0]?.length ?? 0);
	}
	/** Where channel `c` of a sample starts in the core's memory, as a float index; −1 when it has none. */
	channelBase(hash, c) {
		const stream = this.streams.get(hash);
		if (stream) return (stream.memory >> 2) + c * stream.frames;
		const index = this.sampleIndex.get(hash);
		const at = index === void 0 ? 0 : this.w.sampler_sample_data(this.h, index, c);
		return at ? at >> 2 : -1;
	}
	/** Copies up to `budget` frames (over all channels) of the samples still arriving, oldest first. */
	copyPending(budget) {
		while (this.copies.length && budget > 0) {
			const copy = this.copies[0];
			const total = copy.channels[0].length;
			const count = Math.min(total - copy.at, Math.max(1, Math.floor(budget / copy.channels.length)));
			this.writeFrames(copy.hash, copy.at, copy.channels, copy.at, count);
			copy.at += count;
			budget -= count * copy.channels.length;
			if (copy.at >= total) this.copies.shift();
		}
	}
	/** Writes `count` frames of `channels`, from `from`, into the sample at frame `start`. Under a play already reading there, they go in faded around it. */
	writeFrames(hash, start, channels, from, count) {
		if (count <= 0) return;
		const heap = this.floats();
		for (let c = 0; c < channels.length; c++) {
			const base = this.channelBase(hash, c);
			if (base < 0) return;
			heap.set(from === 0 && count === channels[c].length ? channels[c] : channels[c].subarray(from, from + count), base + start);
		}
		this.fadeUnderPlays(hash, start, count, channels.length);
	}
	/** The frame each play of `hash` is at, into `out`; how many. */
	playsOf(hash, out) {
		const index = this.sampleIndex.get(hash);
		const frames = this.lengths.get(hash) ?? 0;
		if (index === void 0 || !frames) return 0;
		const count = this.w.sampler_play_report(this.h);
		if (!count) return 0;
		const report = new Float64Array(this.w.memory.buffer, this.w.sampler_play_report_data(this.h), 4 * count);
		let n = 0;
		for (let k = 0; k < count; k++) if (this.zoneValues[report[4 * k + 1]]?.[ZONE_FIELD_INDEX.sample] === index) out[n++] = report[4 * k + 2] * frames;
		return n;
	}
	playFrames = new Float64Array(MAX_PLAYS);
	/** A play inside `[start, start + count)` hears those frames rise from silence over LATE_FADE_FRAMES either side of where it is. What was faded is kept, to put back. */
	fadeUnderPlays(hash, start, count, channelCount) {
		const plays = this.playsOf(hash, this.playFrames);
		for (let k = 0; k < plays; k++) {
			const at = Math.round(this.playFrames[k]);
			if (at < start || at >= start + count) continue;
			const lo = Math.max(start, at - LATE_FADE_FRAMES), hi = Math.min(start + count, at + LATE_FADE_FRAMES);
			if (this.repairs.some((r) => r.hash === hash && lo < r.start + r.frames[0].length && hi > r.start)) continue;
			const heap = this.floats();
			const kept = [];
			for (let c = 0; c < channelCount; c++) {
				const base = this.channelBase(hash, c);
				if (base < 0) return;
				kept.push(heap.slice(base + lo, base + hi));
				for (let f = lo; f < hi; f++) heap[base + f] *= Math.abs(f - at) / LATE_FADE_FRAMES;
			}
			this.repairs.push({
				hash,
				start: lo,
				frames: kept
			});
		}
	}
	/** Puts back the frames a fade changed, once no play of that sample is within two fades of them. */
	repair() {
		this.repairs = this.repairs.filter((r) => {
			const plays = this.playsOf(r.hash, this.playFrames);
			const lo = r.start - 2 * LATE_FADE_FRAMES, hi = r.start + r.frames[0].length + 2 * LATE_FADE_FRAMES;
			for (let k = 0; k < plays; k++) if (this.playFrames[k] >= lo && this.playFrames[k] < hi) return true;
			const heap = this.floats();
			r.frames.forEach((data, c) => {
				const base = this.channelBase(r.hash, c);
				if (base >= 0) heap.set(data, base + r.start);
			});
			return false;
		});
	}
	takeEvents(flat) {
		for (let i = 0; i + 3 < flat.length; i += 4) {
			const frame = Math.max(0, Math.round(flat[i] * sampleRate));
			if (flat[i + 1] === SAMPLER_EVENT.allOff && frame <= currentFrame) this.queue = [];
			this.queue.push({
				frame,
				kind: flat[i + 1],
				a: flat[i + 2],
				b: flat[i + 3]
			});
		}
		this.queue = this.queue.map((e, i) => ({
			e,
			i
		})).sort((x, y) => x.e.frame - y.e.frame || x.i - y.i).map(({ e }) => e);
	}
	setMod(modulators, routings) {
		const w = this.w, h = this.h;
		const kept = modulators.slice(0, 16);
		this.modIds = kept.map((m) => m.id);
		const targetKeys = [];
		const targetIndex = /* @__PURE__ */ new Map();
		const handles = /* @__PURE__ */ new Map();
		let nextHandle = 1;
		const point = {
			x: 0,
			y: 0,
			curve: 0
		};
		const stager = {
			begin: () => w.sampler_mod_begin(h),
			addModulator: (...a) => w.sampler_mod_add(h, ...a),
			setParam: (i, k, v) => w.sampler_mod_param(h, i, k, v),
			setStep: (i, k, v) => w.sampler_mod_step(h, i, k, v),
			setPoint: (i, k, x, y, curve) => {
				point.x = x;
				point.y = y;
				point.curve = curve;
				w.sampler_mod_point(h, i, k, x, y, curve, 0);
			},
			setPointKind: (i, k, kind) => w.sampler_mod_point(h, i, k, point.x, point.y, point.curve, kind),
			addRouting: (modulator, output, target, amount, unipolar) => {
				const key = targetKeys[target];
				if (key === "device:outputLevel") return w.sampler_mod_route(h, modulator, output, -1, DEVICE_FIELD_INDEX.outputLevel, amount, unipolar, 0);
				const parsed = parseSamplerTarget(key);
				return parsed && parsed.slot !== "all" ? w.sampler_mod_route(h, modulator, output, parsed.slot, TAP_FIELD_INDEX[parsed.field], amount, unipolar, 0) : -1;
			},
			addModulatorRouting: (...a) => w.sampler_mod_route_modulator(h, ...a),
			setRoutingCurve: (routing, curve) => w.sampler_mod_routing_curve(h, routing, curve),
			setRoutingScale: (routing, modulator, output) => w.sampler_mod_routing_scale(h, routing, modulator, output),
			commit: () => w.sampler_mod_commit(h)
		};
		for (const r of routings) {
			const key = modTargetKey(r.target);
			if (r.target.kind === "param" && !targetIndex.has(key)) {
				targetIndex.set(key, targetKeys.length);
				targetKeys.push(key);
			}
		}
		stageModStructure(stager, kept, routings, (key) => targetIndex.get(key), (id) => {
			let n = handles.get(id);
			if (n === void 0) {
				n = nextHandle++;
				handles.set(id, n);
			}
			return n;
		});
		this.modOutputs = kept.map((m) => MODULATOR_INFO[m.type]?.outputs.length ?? 1);
		this.modSeen = new Float64Array(2 * kept.length).fill(NaN);
		this.modTargets = [];
		for (const key of targetKeys) if (key === "device:outputLevel") this.modTargets.push({
			key,
			slot: -1,
			field: DEVICE_FIELD_INDEX.outputLevel
		});
		else {
			const parsed = parseSamplerTarget(key);
			if (parsed && parsed.slot !== "all") this.modTargets.push({
				key,
				slot: parsed.slot,
				field: TAP_FIELD_INDEX[parsed.field]
			});
		}
		const lanes = macroLanes(kept);
		this.macroIndex = [];
		kept.forEach((m, i) => {
			const lane = lanes.get(m.id);
			if (lane !== void 0) this.macroIndex.push({
				modulator: i,
				lane,
				name: `mac${lane}`,
				value: m.params.value ?? 0,
				last: NaN
			});
		});
		if (this.transport) this.setTransport(this.transport, this.meter || void 0);
	}
	setTransport(anchors, beatsPerBar) {
		const w = this.w, h = this.h;
		this.transport = anchors ?? [];
		if (beatsPerBar) {
			this.meter = beatsPerBar;
			w.sampler_mod_meter(h, beatsPerBar);
		}
		w.sampler_mod_transport_begin(h);
		for (const a of this.transport) w.sampler_mod_transport_add(h, a.frame, a.beat, a.bpm);
		w.sampler_mod_transport_commit(h);
		this.tempoAt = -1;
	}
	/** The session's tempo at this block, for a tap's Sync. */
	followTempo() {
		const anchors = this.transport;
		if (!anchors?.length) return;
		let k = this.tempoAt < 0 ? 0 : this.tempoAt;
		while (k + 1 < anchors.length && anchors[k + 1].frame <= currentFrame) k++;
		if (k === this.tempoAt) return;
		this.tempoAt = k;
		this.w.sampler_device(this.h, DEVICE_FIELD_INDEX.tempo, anchors[k].bpm);
	}
	automate(key, op, time, value) {
		let a = this.automation.get(key);
		if (!a) {
			const apply = this.applierOf(key);
			if (!apply) return;
			a = {
				param: new NoteTimeParam(),
				apply,
				last: void 0
			};
			this.automation.set(key, a);
		}
		if (op === "set") a.param.setValueAtTime(value, time);
		else if (op === "ramp") a.param.linearRampToValueAtTime(value, time);
		else if (op === "cancel") a.param.cancelScheduledValues(time);
		else if (op === "hold") a.param.cancelAndHoldAtTime(time);
	}
	/** How an automation key reaches the core: a value, or undefined to go back to the document's. What it writes isn't remembered as sent, so a
	*  document arriving while it's automated doesn't undo it, and going back reads the document at that moment. */
	applierOf(key) {
		const w = this.w, h = this.h;
		if (key === "device:outputLevel") {
			const k = DEVICE_FIELD_INDEX.outputLevel, s = SAMPLER_DEVICE_FIELDS[k];
			return (v) => w.sampler_device(h, k, v ?? this.doc?.device.outputLevel ?? s.def);
		}
		const parsed = parseSamplerTarget(key);
		if (!parsed) return null;
		const k = TAP_FIELD_INDEX[parsed.field], s = SAMPLER_TAP_FIELDS[k];
		const one = (slot, v) => {
			const doc = this.doc?.taps.find((t) => t.slot === slot);
			w.sampler_tap(h, slot, k, v ?? (doc?.f)?.[s.key] ?? s.def);
		};
		return parsed.slot === "all" ? (v) => {
			for (const t of this.doc?.taps ?? []) one(t.slot, v);
		} : (v) => one(parsed.slot, v);
	}
	process(_inputs, outputs, params) {
		if (this.dead) return false;
		const out = outputs[0];
		if (!out?.[0]) return true;
		this.outputs = outputs;
		try {
			this.render(out, params);
		} catch (e) {
			for (const output of outputs) for (const ch of output) ch.fill(0);
			if (!this.reportedError) {
				this.reportedError = true;
				this.port.postMessage({
					type: "error",
					message: e instanceof Error ? e.message : String(e)
				});
			}
		}
		return true;
	}
	render(out, params) {
		const n = out[0].length;
		const w = this.w, h = this.h;
		const end = currentFrame + n;
		this.lastBlockMs = Date.now();
		if (this.copies.length) this.copyPending(COPY_FRAMES);
		if (this.repairs.length) this.repair();
		this.followTempo();
		let taken = 0;
		while (taken < this.queue.length && this.queue[taken].frame < end) {
			const e = this.queue[taken++];
			const frame = Math.max(currentFrame, e.frame);
			if (e.kind === SAMPLER_EVENT.noteOn) w.sampler_note_on(h, frame, e.a, e.b);
			else if (e.kind === SAMPLER_EVENT.noteOff) w.sampler_note_off(h, frame, e.a);
			else if (e.kind === SAMPLER_EVENT.pedal) w.sampler_pedal(h, frame, e.a);
			else if (e.kind === SAMPLER_EVENT.controller) w.sampler_controller(h, frame, e.a, e.b);
			else if (e.kind === SAMPLER_EVENT.allOff) w.sampler_all_off(h, frame);
			else if (e.kind === SAMPLER_EVENT.pressure) w.sampler_mod_pressure(h, frame, e.a);
			else if (e.kind === SAMPLER_EVENT.bend) w.sampler_device(h, DEVICE_FIELD_INDEX.bend, e.a);
			else if (e.kind === SAMPLER_EVENT.slide) w.sampler_mod_timbre(h, frame, e.a);
			else if (e.kind === SAMPLER_EVENT.noteBend) w.sampler_note_expression(h, frame, e.a, NOTE_EXPRESSION.bend, e.b);
			else if (e.kind === SAMPLER_EVENT.notePressure) w.sampler_note_expression(h, frame, e.a, NOTE_EXPRESSION.pressure, e.b);
			else if (e.kind === SAMPLER_EVENT.noteSlide) w.sampler_note_expression(h, frame, e.a, NOTE_EXPRESSION.slide, e.b);
		}
		if (taken) this.queue.splice(0, taken);
		const now = end / sampleRate;
		for (const a of this.automation.values()) {
			const v = a.param.valueAt(now);
			if (v !== a.last) {
				a.last = v;
				a.apply(v);
			}
		}
		for (const m of this.macroIndex) {
			const lane = params[m.name]?.[0] ?? -1;
			const v = lane >= 0 ? Math.min(1, lane) : m.value;
			if (v !== m.last) {
				m.last = v;
				w.sampler_mod_live_param(h, m.modulator, 0, v);
			}
		}
		this.ioSize = Math.max(this.ioSize, n);
		const io = w.sampler_io(h, n, this.buses) >> 2;
		w.sampler_process(h, currentFrame, n, 0);
		const heap = this.floats();
		const stride = this.ioSize;
		const copy = (to, at) => {
			if (to) for (let i = 0; i < n; i++) to[i] = heap[at + i];
		};
		copy(out[0], io);
		copy(out[1], io + stride);
		for (const b of this.claimed) {
			const at = io + 2 * b * stride;
			copy(this.outputs[b]?.[0], at);
			copy(this.outputs[b]?.[1], at + stride);
		}
		if (this.mainSilent) {
			out[0].fill(0);
			out[1]?.fill(0);
		}
		if (this.report) this.sendReport(n);
	}
	/** What the device draws: plays and modulators, about 30 times a second, while a play sounds or a modulator's value or place has changed since the last one,
	*  and once after the plays stop. */
	sendReport(n) {
		this.sinceReport += n;
		if (this.sinceReport < REPORT_SECONDS * sampleRate) return;
		this.sinceReport = 0;
		const w = this.w, h = this.h;
		const count = w.sampler_play_report(h);
		const ids = this.modIds;
		let moved = false;
		for (let i = 0; i < ids.length; i++) {
			const value = w.sampler_mod_value(h, i, 0), position = w.sampler_mod_position(h, i);
			if (this.modSeen[2 * i] !== value || this.modSeen[2 * i + 1] !== position) {
				moved = true;
				this.modSeen[2 * i] = value;
				this.modSeen[2 * i + 1] = position;
			}
		}
		const switchKey = w.sampler_latched_switch(h);
		const closed = [];
		for (const tap of this.doc?.taps ?? []) if ((tap.f.gate || tap.f.gate2) && !w.sampler_gate_open(h, tap.slot)) closed.push(tap.slot);
		const gates = `${switchKey}:${closed.join(",")}`;
		if (gates !== this.gatesSeen) {
			moved = true;
			this.gatesSeen = gates;
		}
		if (!count && !moved && this.reportedSilence) return;
		this.reportedSilence = !count;
		const at = w.sampler_play_report_data(h) >> 3;
		const plays = new Float64Array(w.memory.buffer).slice(at, at + 4 * count);
		const tapStride = w.sampler_tap_report_stride(), tapCount = w.sampler_tap_report(h), tapsAt = w.sampler_tap_report_data(h) >> 3;
		const taps = new Float64Array(w.memory.buffer).slice(tapsAt, tapsAt + tapStride * tapCount);
		const sounds = [];
		if (this.watching && count) {
			const frames = w.sampler_watch_frames();
			for (let k = 0; k < 4; k++) {
				const slot = w.sampler_watch_read(h, k);
				if (slot < 0) continue;
				const from = w.sampler_watch_data(h) >> 2;
				sounds.push({
					slot,
					rate: sampleRate,
					samples: new Float32Array(w.memory.buffer).slice(from, from + 2 * frames)
				});
			}
		}
		const units = {};
		for (const t of this.modTargets) {
			const u = w.sampler_mod_unit(h, t.slot, t.field);
			if (u >= 0) units[t.key] = u;
		}
		this.port.postMessage({
			type: "report",
			plays,
			taps,
			tapStride,
			sounds,
			voices: w.sampler_active_voices(h),
			droppedVoices: w.sampler_dropped_voices(h),
			switchKey,
			closed,
			ids,
			units,
			mods: ids.map((_, i) => w.sampler_mod_value(h, i, 0)),
			outputs: ids.map((_, i) => this.modOutputs[i] > 1 ? Array.from({ length: this.modOutputs[i] }, (_, o) => w.sampler_mod_value(h, i, o)) : null),
			positions: ids.map((_, i) => w.sampler_mod_position(h, i)),
			bipolar: ids.map((_, i) => w.sampler_mod_bipolar(h, i)),
			restarts: ids.map((_, i) => w.sampler_mod_restarts(h, i))
		}, [plays.buffer]);
	}
};
registerProcessor("make-things-sampler", SamplerProcessor);
//#endregion
