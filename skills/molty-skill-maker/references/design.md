# Designing for Molty's glass

Molty's screen is a round black glass, 466 pixels across, drawn in fine dots. People see it from across a desk, at a
glance, while doing something else. Design for that, not for a phone.

## The bar

Look at the shipped skills before you draw (render them with `scripts/shots.mjs skills/molty-astro --no-build --out <a temp folder>`): one idea per
screen, big and calm, thin lines, one bright thing, color used to mean something. That is the bar. A screen that
would look at home as a watch face or an instrument dial is right; a screen that looks like a web page is wrong.

## Rules

1. **One idea a screen.** If you need "and" to say what a screen shows, it is two screens.
2. **Readable in two seconds from a meter away.** The main thing is big: a number at `size` 0.25 to 0.35, a symbol at
   0.3 or more, a ring near the rim. Small text (0.06 to 0.1) is for one or two quiet captions, never the message.
3. **Round, not square.** Build from the centre out: rings, arcs, ticks, spokes, things placed `at: { angle, distance }`.
   Keep everything inside radius 0.92 (the glass's edge eats the rest). Text sits near the middle, where the glass
   is widest; a label longer than about 10 letters at 0.1 does not fit low or high on the circle.
4. **One bright thing.** `ink` or `white` (or one accent) for what matters now; `grid` and `dim` hairlines for scales,
   rims and structure. Two accents at most, and each means one thing (coral = over time, sage = done).
5. **Hairlines for structure, bold for the pointer.** `hairline` rims and ticks, `thin` for shapes, `bold` only for the
   one moving or pointing thing.
6. **Few shapes.** Most good screens are 4 to 15 shapes. A `for` over a list is fine; 40 tiny marks are noise.
7. **Words are scarce.** Labels in capitals, 1 to 3 words. No sentences on the glass: the agent says them, or a
   `tap_zone` `reads` them on a tap.
8. **Motion tells the story.** Use `show: { from, until }` to build a screen up (the ring, then the pointer, then the
   number) or to step through a list. A timed screen lasts 3 to 8 s; `duration: hold` is for a screen the person
   lives with (a timer, a dashboard) and should offer taps.
9. **Taps add depth, not clutter.** Put detail behind `tap_zone` `reads` (up to 160 letters) or `opens` another screen.
10. **The skill works out the numbers.** Inputs are final values (an angle, an amount 0 to 1, a label). No sums in the
    drawing. Every input has a real `example`, so the build's sample call draws a real screen.

## Useful facts

| want | write |
|---|---|
| progress clockwise from 12 o'clock, fraction p | `arc: { start: "{{ start }}", end: 90 }`, the input `start` sent as `90 - 360 * p` (arcs run counter-clockwise from `start` to `end`) |
| a mark at 12 o'clock | `at: { angle: 90, distance: 0.8 }` |
| a clock face | `ticks: { count: 12, radius: 0.9, length: 0.06, width: hairline, color: grid }` |
| a big centred number | `label: { text: "{{ value }}", size: 0.3 }` (the script sends it as text, already formatted) |
| a caption under it | `label: { text: FOCUS, size: 0.09, at: { y: -0.3 }, color: dim }` |
| a gauge | a `grid` arc for the scale, an `ink` arc for the value, a `bold` `spoke` for the needle |
| several things round a circle | a `list` input with `angle` per element and `for: x in items` |
| a thing appears at 1.2 s | `show: { from: 1.2 }` |

## Limits that shape a design

| limit | what it means for you |
|---|---|
| 40 letters in all labels on a screen together, and a `max` on every text input | 6 tickers of 5 letters plus one number is about the most; count the letters at the fullest case |
| a scene lasts 600 s at most; the queue holds 8 | a long timer is pieces of up to 10 min, sent as one `show` and then `{ queue: true }` ones; anything else the agent shows replaces the queue, so the skill offers a `resume` |
| change over a held screen | a list whose elements each carry their own `show: { from, until }` (one label a minute); every row of a `data` table needs every field |
| the font | capitals, digits and simple signs; `+` is a tiny cross that reads as a dot (write `UP` or a symbol), there is no degree sign |
| tap zone ids | letters, digits, `_` and `-` only: `BRK.B` goes as `BRK-B` |
| an `arc` with `start` equal to `end` | draws nothing useful: keep at least one percent |
| SVG assets | `line`, `polyline` and `polygon` only, outlines, never filled; `stroke-width` on the `svg` or a `g`, not on the shape |
| tokens | `tokens: { colors: {...}, sizes: {...}, lines: {...} }` (line widths go under `lines`) |
| YAML | quote an `about` that has a comma when it sits inside `{ }` |
| a tap that `opens` a screen | its reading shows at the opened screen's `subtitles` place |

## Before you call a screen done

Look at its shots and answer each honestly:

- What is the one thing someone sees first? Is it what matters?
- Would it read from across the room? (squint at the shot)
- Is anything cut by the rim, overlapping, or crowded?
- Is there any text an agent could say instead?
- Does the screen at its fullest (lists at `max`, the longest label) still hold? Shoot it with `--screen` and `--params`.
- Does it look like it belongs next to the astrology chart and the waves scope?
