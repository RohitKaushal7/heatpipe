---

name: heatpipe
description: A terminal page on which you see work leave the laptop and warm up a machine
colors:
page: "#000000"
ground-a: "#08060b"
ground-b: "#0f0c14"
chosen: "#17111f"
hairline: "#2e2438"
spine: "#5b4a78"
wire: "#46365f"
ink: "#f4eee6"
soft: "#a59aa3"
dim: "#867c8c"
heat-1: "#160a3a"
heat-2: "#4a0e76"
heat-3: "#9e1c70"
heat-4: "#de3e3e"
heat-5: "#fa801a"
heat-6: "#ffcc3e"
heat-7: "#fffae0"
cold: "#5aa9d6"
idle: "#54329a"
memory: "#9a93c9"
good: "#8fbfa6"
bad: "#ff6b5e"
components:
row-chosen:
backgroundColor: "{colors.chosen}"
textColor: "{colors.ink}"
day-odd:
backgroundColor: "{colors.ground-a}"
textColor: "{colors.soft}"
day-even:
backgroundColor: "{colors.ground-b}"
textColor: "{colors.soft}"
---

# Design System: heatpipe

## Overview

**Creative North Star: "See the heat move"**

heatpipe takes heat off a laptop, and its page shows just that: work travels along a thin line and warms the cores of the machine it
lands on, the way a thermal camera would see it. The wow is in understanding at a glance what runs where, never in the rendering.

It lives in a terminal, made of ordinary letters and block characters, so that it looks the same over SSH, in tmux and in an editor's
terminal. It is calm: most of it is black, and the brightest thing is always where the most work is.

**Key Characteristics:**

- Heat is the measure. Colour says how much, not which.
- What belongs together is next to each other. No boxes.
- One axis for a page: time on Now, how long a machine was up on Machines, days on History, dollars a month on Config.
- Quick and light: under 8% of one core while it moves.

It covers `heatpipe status`, the [questions](#questions) that heatpipe asks a person and, where [Website](#website) says so, the site. Everything else heatpipe
prints is plain text without colour, because agents read it too.

## Colors

A thermal camera's scale on black, and a few cool colours for what isn't heat.

### Primary

- **Heat** (`heat-1` to `heat-7`, blended in between): load, from nothing to all of it. The stops are at 12, 28, 45, 60, 75, 88 and 100%.

### Secondary

- **Cold** (`cold`): a cold start, and whatever waits for one.
- **Idle** (`idle`): a machine that is paid for while nothing runs.
- **Memory** (`memory`): memory, always and only.

### Neutral

- **Ink**, **soft**, **dim**: what to read first, second and last. Titles and totals are ink and bold.
- **Ground a** and **b**: take turns behind days, or behind weeks when there are thirty days. Hardly there.
- **Chosen**: behind a chosen row, together with a `›` in front of it.
- **Hairline**: between sections, and at each minute or every four hours. **Spine**: holds a machine and its commands together. **Wire**: the
  line from the laptop when nothing goes through it.
- **Good** and **bad**: how a command ended, and whether it got faster or slower. Bad is also a laptop over 70 degrees, and whatever needs the person.

### Named Rules

**The Heat Rule.** The heat scale is only ever used for load, or for how long something took against its usual time. An accent that isn't heat
has one of the cool colours.

**The Barely There Rule.** A background is found when looked for and not noticed otherwise. If someone asks what a lighter patch means, it is
too light.

## Logo

A base with six cores above it: the laptop below, cool, and its work spread over cores that run hot. The files are in `brand/`.

| File                                    | Where                                                                                    |
| --------------------------------------- | ---------------------------------------------------------------------------------------- |
| `mark.svg`                              | alone, in colour, on black or white                                                      |
| `mark-mono.svg`                         | where there is one colour, as in a desktop's bar. It takes the text's (`currentColor`)   |
| `favicon.svg`                           | a browser's tab: the mark with a pixel around it, so that its edges fall on pixels at 16 |
| `logo-on-dark.svg`, `logo-on-light.svg` | with the name                                                                            |

It is drawn on a grid of 14: cores of 4 with 1 between them, a base of 14 by 4. So it is sharpest at 14 pixels and its multiples.
Where icons have another size, as 12 in a desktop's bar, it takes that size and its gaps are redrawn to fall on whole pixels. It is never larger than the
icons beside it: a square this full looks larger than it is.
Beside the name it is as tall as the `h`, and its base stands on the line that the letters stand on. The name is always small letters, in
JetBrains Mono Bold.

Its colours are its own, a little brighter than the page's so that they hold on white too: `#7440d8` for the base, `#c93172` `#e34a3e` `#d3385e`
for the lower cores, `#f27429` `#ffce45` `#fa9022` for the upper ones. Where the mark is live, its cores take the colour of the machine's load and
nothing else about it changes.

## Typography

The terminal's own font in its own size. Hierarchy comes from weight, from ink, soft and dim, and from place. No large letters made of blocks.

## Layout

- **Proximity first.** A name, its type and its state are side by side. A label is one letter away from what it labels, a legend beside its
  own chart, a number right after its line.
- **Parents above children.** A machine heads its commands; they hang from it on a thin line, and share its columns. The machine's totals are
  bold, the commands' shares beneath them aren't.
- **Shared axes.** Whatever is above one another happened at the same time, or on the same day.
- **Rhythm.** No blank line inside a group, one or two between groups, a hairline between sections. A column of days breaks its ground
  between sections: the same day, another question.
- **Small windows** give up the least important first: older finished commands, then the lines over time, then the sentences. Nothing
  overlaps at any size. Under 80 by 24 the page is plain text.

## Elevation & Depth

Flat. There is no depth, only the two grounds and the chosen row, all within a few percent of black.

## Shapes

Whole and partial blocks for amounts, a small square for each core, thin box-drawing lines for what connects. Corners are round only on the laptop
and where a line ends. A bigger machine is a wider block of cores.

## Components

### Machine

Its name in bold, type and state after it, its cores in two lines, processor and memory over time with the current numbers after them. When
there are many, one line each, with all machines on one scale.

### Command

A dot that breathes while it runs, a ring while it waits, `✓` or `✗` when it is over. Then the command, its project, its load over time and
its numbers. The folder it runs in has a column of its own after the project, in dim, and is empty for the project's root. So all commands begin at the
same place, and in a wide window the columns of what runs, waits and is over are above one another. The branch follows the command in dim, only while there
are several checkouts to tell apart.

### Choosing

What is chosen keeps its colours, and everything else steps back to the cool end of the scale. A row also gets `›` and the chosen ground; a day
gets a bold date and no other ground.

### List and details

On Config. What there is stands on the left, all of the chosen one on the right, under its name with the `›` again. Labels are soft and in one column, values
ink in the next, and what is said about a value is soft beside it. A word in the list, never a mark alone, says that one of them has something to say, as long
as there is room for words. "None" is dim.

### Keys

On the last line, the key in ink and what it does in dim. Only keys that do something now.

## Questions

`heatpipe init`, `allow`, `watcher` and `on` ask a person in their own terminal, one question after the other, and it stays there to be read again. An agent
never sees any of this: without a terminal it gets plain text. The code is `src/setup/guide.ts`.

- **A line on the left** holds all of it together, with a dot for each question. It gets warmer with every answer, which is the one place where heat stands for how
  far something is and not for load.
- **One question at a time.** Its title in ink and bold, what there is to know in soft, the keys on the last line. What is chosen has a `›` in yellow.
- **An answered question shrinks to one line**: what it was about in soft, the answer in ink, the rest in dim. So the whole setup can be read at the end.
- **An answer is suggested wherever there is a good one**, and Enter takes it. A wrong one is said in bad below it, and stays there to be changed.
- **Before somebody does something elsewhere**, as pasting a script into their cloud's terminal, it says in plain words what that does, what it doesn't do, what it
  costs and how to undo it.
- **What takes long** is a list of its steps with the seconds each took. Keys do nothing meanwhile, except Ctrl+C.

## Website

The same black, the same scale and the same rules, made for somebody who has never heard of heatpipe. It is in `site/`.

- **The picture is a thermal camera's.** A laptop's keyboard, three heat pipes and a machine's sixteen cores, seen by their warmth alone. What a thing is
  made of decides how much of its warmth shows, and that draws it. Large letters and a picture are allowed here, as they aren't in the terminal.
- **Type.** Host Grotesk, 600 for titles and 400 for text, tight in the large sizes. JetBrains Mono only for what is typed, printed or measured, and
  never with its ligatures: `--watch` has two dashes.
- **Colour.** The Heat Rule holds: a bar's heat is how much longer than usual it took, a core's is its load. Lilac (`#b79bff`) stands for the laptop where words
  have a colour, yellow (`heat-6`) for the machine. What can be pressed lies on `chosen`, and is ink or yellow when it is on.
- **Shown by doing.** Each section has one thing to try, and says the same without it. Nothing moves that isn't seen, and with less motion asked for, the
  end is there at once. A page about hot laptops stays under 8% of one core.
- **Words.** As one developer explains it to another: plain, specific, in full sentences. No slogans, no pairs of opposites ("there when…, gone when…"), nothing
  that heatpipe "knows" or "wants". If a sentence sounds good and says little, it goes.
- **True.** What is a model, an example or a simulation says so beside it. What is measured has its date and conditions.

## Do's and Don'ts

### Do:

- **Do** let the brightest spot be where the most work is.
- **Do** say in words what a chart shows when there is something to say, with numbers worked out from the record.
- **Do** keep every text at 4.5 to 1 or better on the ground it lies on.
- **Do** draw seldom what hardly changes.

### Don't:

- **Don't** draw boxes around things.
- **Don't** use 3D, images made of pixels, or anything oversized.
- **Don't** show what is chosen with a light background.
- **Don't** put a panel behind details that only belong to a chosen row; repeat its `›` instead.
- **Don't** make a person match a machine's code in one place with the same code in another to know what belongs together.
