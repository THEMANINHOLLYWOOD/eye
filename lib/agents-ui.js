// What Eye says about your daimon agents, shared by the worker (agents.js,
// background.js) and the side panel. Plain ES module: no chrome APIs.
import { HUB_SLASH } from "./route.js";

// How each daimon slash form is written out for people (the command list itself is route.js's HUB_SLASH).
const SHOWN = { no: "/no why", send: "/send task", stop: "/stop NAME", share: "/share A B", bless: "/bless NAME", unbless: "/unbless NAME", dismiss: "/dismiss NAME" };
export const HUB_FORMS = HUB_SLASH.map((cmd) => SHOWN[cmd] || `/${cmd}`).join(" · ");

/** The answer to a line that isn't a hub command (plain text never reaches daimon's typed()). */
export const NOT_HUB = `here it's @NAME words, or ${HUB_FORMS} (plain text goes to Eye's agents, from the bar)`;

// Status by glyph, not colour: ● working · ◐ waiting on you · ○ idle.
export const HUB_GLYPH = { working: "●", thinking: "●", waiting: "◐", blocked: "◐", idle: "○", done: "○", offline: "○" };
