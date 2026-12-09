# Question Trainer

A local-first, set-based multiple-choice trainer. Drop a question set — a folder of
unit files — into `questions/`, open the app, and practice one question set at a time,
whole or one unit at a time, with instant grading, per-choice explanations, mastery
tracking, spaced review, and an archive for sets and units you have finished.

No build step and no runtime dependencies: a static page plus one folder per set
under `questions/`.

## Run it

From the repository root:

```bash
./qt
```

`qt` starts the stdlib server, serves the repository at
`http://127.0.0.1:8765/app/`, and opens that URL in your browser. Progress is
written to `progress/progress.json` (git-ignored) as well as to `localStorage`,
so it survives a browser-data wipe and a server restart.

On each overwrite the previous state is kept beside the main file as
`<progress>.bak` (by default `progress/progress.json.bak`); the very first
write creates no backup.
`GET /api/progress` normally serves the primary file, but when that file is
missing or invalid it serves a valid backup and marks the response with
`X-Progress-Source: backup`. A corrupt primary with no valid backup answers
`500` rather than returning a state the server cannot trust; the app then keeps
the browser copy, shows a banner, and the next save replaces the unreadable file
after keeping it as `.bak`. **Settings → Progress data** also has an immediate
repair button.

Every progress write carries an `updated` stamp. The server rejects a stale or
equal-but-different write with `409`; the page reads the newer copy, merges it,
and retries once. Other tabs pick up saves through browser storage.

```bash
./qt --port 9000 --no-open          # another port; do not open a browser
./qt --host 0.0.0.0                 # listen on all interfaces
./qt --progress /tmp/qt-progress.json
```

`--progress` may be absolute, or relative to the repository root; the default is
`progress/progress.json`. `--host` defaults to `127.0.0.1` and `--port` to
`8765`. `python3 serve.py` accepts the same flags.

The server sends `/` and `/app` to `/app/`. Hidden files and the whole
`progress/` directory (including any configured progress file and its `.bak`)
are never served, and a directory without an `index.html` answers `404` instead
of listing its contents. Every response
carries a strict `Content-Security-Policy` plus `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer` and a restrictive `Permissions-Policy`.

The server exits by itself after five minutes without requests; only incoming
requests reset that clock, so an idle browser tab does not keep it alive.
`--idle-timeout SECONDS` changes the limit (`0` keeps it running until Ctrl-C).

Running `./qt` again while the server is up starts nothing new: it prints the
running URL, opens that tab unless `--no-open` is given, and exits. It only does
this for a server it recognises as Question Trainer; if the port belongs to
another program, it says so and exits non-zero.

The page still works from a plain static server (for example
`python3 -m http.server 8765` with `http://127.0.0.1:8765/app/`) or when opened
from disk if the browser permits reading local JSON files; most block it and the
app names the file. In that mode the progress API is not available, so everything
stays in `localStorage`; **Settings → Progress data** says which mode is active.

**Settings → Progress data** has separate **Export JSON**, **Import JSON** and
**Replace from JSON** buttons to move progress between machines or origins. An export downloads as
`question-trainer-progress-YYYY-MM-DD.json`, dated with the local day. **Import JSON** merges the
file into the progress here: each question keeps its more recent record, per-set, per-day and
total counters keep the larger value, delete/restore marks keep the later decision, and this
browser's settings, local sets and archived copies win (archived copies only in the file are
added). **Replace from JSON** overwrites the progress here with the file instead. Both first ask
for confirmation, naming what each side holds (answers, sessions, archived sets). A file that is not valid JSON, not a
progress export, or from another progress version is refused with a message and
changes nothing; choosing the same file again after fixing it works.

## Application menu

`./install.sh` adds **Question Trainer** to your application menu:

```bash
./install.sh
```

It writes `question-trainer.desktop` to
`${XDG_DATA_HOME:-$HOME/.local/share}/applications` and refreshes the menu
cache. The entry starts `qt` and uses `icon.svg` from this checkout by absolute
path, so re-run the script after moving the repository; `./install.sh --uninstall`
removes the entry.

## What it does

| Screen | What you get |
|---|---|
| **Sets** (home) | One long card per active question set: mastery bar, tier, answered count, first-try accuracy, due count, and **Practice**, **Review**, **Browse**, **Archive** for the set. A set with several units also lists them on the right of its card, each unit with its own mastery bar and score, answered count (boxed in green once every question of the unit has been answered at least once), first-try accuracy, and **Practice**, **Review**, **Browse** and **Archive**. There is no mixed practice. Above the list, a **Filter sets** search box (<kbd>/</kbd> jumps to it) matches set titles, descriptions, and unit titles case-insensitively, and a **Sort sets** control orders by Index order, Title A–Z, Mastery, or Most due. Both stay in the address (`#/?q=…&sort=…`), so a reload or Back from a set returns to the same filtered, sorted list. |
| **Search** | **Search questions** on the Sets screen opens one search over every active set (archived single units and deleted questions are left out). **Archived sets too** next to the box takes in the archived whole sets as well, each group tagged *archived*; the **Search questions** buttons on the Archive (and on the Sets screen when every set is archived) open the search with it ticked, and a search with it ticked goes back to the Archive and keeps its tab highlighted. It matches a question's id, stem, passage, choices and explanations case-insensitively as you type, groups the matches by set with each one's unit and mastery, and lists the first 200 of them. A match opens that question in **Browse**; the query and the tick stay in the address, so Back returns to the same results. <kbd>/</kbd> jumps to the search box. |
| **Session** | One set, or one unit of it. Each question card is tagged with its set and its unit — in a whole-set session of a multi-unit set, the unit that question comes from. An unfinished session survives a page reload — the same question, selection, cross-outs, answering clock and graded feedback — via `sessionStorage`, and restored feedback is never re-graded or counted twice. One question at a time with a progress rail, live mastery and streak chips, and an answering-time clock that pauses while you read feedback and while the tab is hidden. Choose with the mouse or <kbd>A</kbd>–<kbd>Z</kbd>/<kbd>1</kbd>–<kbd>9</kbd>, move between the choices with the arrow keys, and press <kbd>Enter</kbd> to check and again for the next question. Every question also offers a final **I don't know** choice, which is always graded wrong. **Shuffle choices** in the header turns a random choice order on or off for the rest of the session: it reorders the question on screen while it is unanswered and every later one (the letters, shortcuts and per-choice explanations follow the order shown, **I don't know** stays last, and progress is unaffected); answered questions keep the order they were answered in, it survives a reload, and the next session starts in authored order. Choices can be crossed out (and un-crossed) before answering, with the ✕ button or <kbd>Shift</kbd>+letter/digit. **End session** in the header stops early and shows the results for the questions answered so far (with none answered it returns to the sets, or to the **Archive** for an archived set); every answer was already saved when it was checked. **Delete question** on the question card, or <kbd>Delete</kbd>, deletes the question on screen and moves to the next one, before or after answering it. It leaves the session's score and retry list. **Undo** on the "Question deleted" note puts it back where it was, with any graded feedback, until the next question is checked; after that **Archive** can restore it. The question and its choices glide in; selecting a choice pops its letter, and grading marks the right row with a tick and a wrong pick with a cross. A right answer pays off on several channels at once — the stage glows green (amber while a streak runs), the card pulses, sparks burst from the tick, and both mastery totals count up — with a chord that lands an octave higher for a first-time correct and gains a note every few of a run. A miss tints the stage red, shakes the card and plays a low two-tone. Sound follows the setting, and <kbd>M</kbd> turns it off or on without leaving the session (a **Muted** pill shows while it is off; on a question with 13 or more choices <kbd>M</kbd> chooses instead); animation follows `prefers-reduced-motion`. In Windows high contrast (forced colors) the choice states use system colours and border styles: the selected choice is outlined in the highlight colour, the right answer gets a thick solid border, a wrong pick a thick dashed one, and crossed-out choices turn grey. Press <kbd>?</kbd> for the Keyboard shortcuts dialog: <kbd>A</kbd>–<kbd>Z</kbd>/<kbd>1</kbd>–<kbd>9</kbd> choose, <kbd>Shift</kbd> with the same keys crosses out, the arrow keys move between the choices, <kbd>Enter</kbd> check/next, <kbd>Delete</kbd> delete the question, <kbd>M</kbd> sound off/on, <kbd>R</kbd>/<kbd>P</kbd> retry the misses / practice again on Results, <kbd>Space</kbd> activate, <kbd>?</kbd> help, <kbd>Esc</kbd> close, <kbd>/</kbd> jump to the filter on Sets and Browse (or the search box on Search), and the mouse cross-out; Close or <kbd>Esc</kbd> dismisses it. |
| **Browse** | Every question of one set (or one unit), in order, without answering. The list on the left numbers the questions across the set and shows each one's mastery share, `new`, or `deleted`; click one, use the ← → buttons, or press <kbd>←</kbd>/<kbd>→</kbd> or <kbd>K</kbd>/<kbd>J</kbd> to move. The question opens with its correct answer, per-choice explanations and its own record (share, correct count, first try, due date). A unit select, a filter box (stem, passage, choices, id; <kbd>/</kbd> jumps to it) and a **Show deleted** switch narrow the list. **Delete question** hides it, **Restore question** brings it back, and **Reset progress** forgets that one question's history. The shown question is kept in the URL, so a reload returns to it. |
| **Results** | **Session complete**, or **Session ended** with how many of the questions were answered when the session was stopped early. An animated score ring, mastery delta, question-by-question log (each row opens that question in **Browse** in a new tab, with its record and every explanation, so the results stay open), full explanations for misses, and **Retry the missed questions** (inside the same unit when the session was unit-scoped). A strong score adds confetti and a rising chord. **Practice again** starts a clean practice run for the same set or unit, dropping any retry mode or count from the URL. <kbd>R</kbd> retries the misses and <kbd>P</kbd> practises again, the same as the buttons, and both are listed in the <kbd>?</kbd> dialog. |
| **Archive** | Sets and single units you archived, with their progress and a saved copy of their questions. An archived set keeps **Practice**, **Review** and **Browse**, and so does each of its units, with the unit's mastery bar as on the set list; the screens they open go back to the Archive (its tab stays highlighted). **Restore** puts a set or unit back on the active list. If the source is no longer listed in `questions/index.json`, the saved copy is kept as a browser-local set. Deleted questions are listed below, each with **View** and **Restore**. |
| **Progress** | Answers, first-try accuracy, questions seen, sets mastered, day streak, due count (archived whole sets included, with their share named), a 14-day activity chart, a **Next 7 days** review forecast (how many questions fall due on each day across the sets you can review, with today counting everything already due), a per-set table with a **Reset** action, and repeated trouble spots with a **Practice these** button per set, naming the set, for a focused retry. |
| **Settings** | Session length (10 by default), the practice-all switch for sets of 30 or fewer questions, theme, answer sounds, export, import (merge) / replace, reset, and where progress is saved. A theme quick-toggle in the top bar cycles auto/light/dark and stays in sync with the Settings theme select. If a browser or disk write fails, a banner names the copy at risk and the **Progress data** section repeats it; the page keeps working. |
| **Format** | The in-app schema summary with an example; the full reference is [questions/README.md](questions/README.md). |

Every screen sets its own page title, such as *Practice · Biology · Cells — Question Trainer* or *Settings — Question Trainer*, so browser tabs, history and screen readers can tell them apart.

### Mastery

A 0–100 score per set and per unit. Every question contributes an equal share,
and those shares are averaged, so a set of five and a set of fifty are measured
on the same scale, and a unit's score is the mean of its own questions;
unanswered questions count as zero.

Each question's share is stored per question and updated answer by answer:

* right on the first try: **80%**; a first answer missed: **0%**, and the first
  correct answer after it sets **55%** — however many misses came before, that
  first correct is always worth 55%;
* any other correct answer adds **10%** to that question's share;
* any miss takes **20%** off it, including a miss on a question already at
  **100%** (six correct answers then one miss gives **80%**).

The share is clamped to 0–100 after every answer, so practice beyond 100% and
misses below 0% are not remembered. That means a saturated question reacts to
its next miss, while a question that has been missed repeatedly starts climbing
again from 55% on its first correct answer.

So the set or unit score rewards coverage, first-try correctness and repeated
practice, and it cannot be pushed to 100 by grinding one question: a perfect
first run through a set reaches about 80%, and repeating the set correctly
takes it higher.

* tiers: **Familiar** ≥ 1, **Proficient** ≥ 50, **Mastered** ≥ 85.

### Spaced review

Leitner boxes. A correct answer promotes a question one box; a miss sends it back to box 0
and makes it due immediately. Gaps between reviews: **1, 4, 14, 45, 120** days.

The trainer is for reviewing knowledge learned elsewhere, so a question that has never been
missed counts as already known: a correct answer on it jumps straight to the **14**-day gap
(or one box further, if it is already there). Only corrections — questions missed at least
once — climb the ladder from 1 day.

* **Practice** walks the set lowest-mastery-first: stored mastery share, then Leitner
  box, then least-recently-answered, then fewest attempts; unseen questions come
  first and ties are randomised. It covers the whole set.
* **Review** serves only questions that are due (so it can be shorter than the session
  length). When nothing is due it says when the next review falls due, with the date.
* Due counters (the header pill, the Sets and Progress figures and the **Next 7 days**
  forecast) count every set you can review: the active sets and the archived whole sets,
  which keep **Review** in the Archive. The figure says how many of them are in the
  Archive ("37 in the Archive"). An archived single unit keeps its review dates but
  adds nothing until restored, since the Archive offers it only **Restore**.
* Archiving a set never deletes its progress.
* Deleting a question in **Browse** or during a session leaves it out of practice, review, mastery, due
  counts and stats. The question file is not changed and the question's progress is
  kept, so **Restore** brings it back as it was. A unit or set whose every question
  is deleted leaves the set list until one is restored.
* **Reset** on the Progress screen forgets one set's per-question history, mastery and
  review dates; the 14-day activity chart and all-time totals keep their history.

## Question data

`questions/index.json` lists the set folders by name:

```json
{ "sets": ["everyday-science", "photosynthesis"] }
```

Each folder has its own `index.json` naming the set and its unit files:

```json
{ "id": "photosynthesis", "title": "Photosynthesis", "description": "…",
  "units": ["light-reactions.json", "calvin-c4-cam.json"] }
```

Each unit file has `id`, `title`, optional `description`, and a non-empty
`questions` array; each question has `id`, `question`, two or more `choices`, and
`answer` as the **0-based index** of the correct choice. The app shows one extra
final choice, **I don't know**, after the authored ones; it is not part of the JSON
and is always graded wrong. `passage`, `image` (with
optional `imageAlt` and `imageCaption`), `explanation` and per-choice
`explanations` are optional. Bare image paths are resolved against `questions/`,
so the files can live in `questions/images/`. A set with one unit needs a single
unit file and looks like a plain long card; a set with several units shows them on
the right of its card.

Ids are stable keys: progress is stored by set id plus question id, so renaming an
id starts that item over, and question ids must be unique across all units of one
set. A broken unit is reported in the banner with its folder and file name and
skipped; the rest of the set still loads. The complete field reference, validation
rules and an "add a set" recipe are in [questions/README.md](questions/README.md);
the in-app **Format** screen shows a compact version.

### The inbox and the overview

The `inbox/` folder, apart from the bank, holds questions someone else asks you,
with no right answer. A question can ask you to pick one choice, pick several,
write an answer, or just read a notice; a recommended choice is tagged, and every
question has a note field. Every answer counts as right and gets the same pulse,
sparks and chime as a correct quiz answer. With `./qt` running, answers are
written straight to `inbox/responses.json`, so whoever wrote the questions (a
person, a script, an assistant) can read them back from disk.

The **Overview** page (`#/overview`) gathers it all: the sections of the optional
`inbox/overview.json` (a day plan, notes, anything worth knowing), then every
inbox question grouped by unit, the waiting ones marked and the answered ones with
what you said. The Sets page carries only a one-line strip: the overview's title,
how many questions wait to be answered or read, and buttons to answer them or open
the Overview. **Settings → Show the overview strip** turns the strip off; the
inbox is then listed as a card. The formats are in
[inbox/README.md](inbox/README.md).

## Layout

```
app/index.html          shell
app/styles.css          light/dark theme
app/core.js             pure logic: JSON validation, sets and units, grading,
                        mastery, SRS, session selection, archive/restore, stats
app/app.js              routing, rendering, localStorage + disk mirror
questions/index.json    list of set folders the app loads
questions/<set>/        one folder per set: index.json + its unit files
questions/README.md     complete question-data format reference
inbox/                  the inbox: questions asked of you, responses.json, overview.json
inbox/README.md         inbox and overview format reference
serve.py                stdlib static server + disk progress API
qt                      one-command launcher for serve.py
install.sh              installs the desktop entry for the current user
icon.svg                application icon the desktop entry points at
tools/test_core.js      node --test suite for core.js and the sample data
tools/test_server.py    stdlib unittest suite for serve.py
tools/fixture-bank/     small tracked bank the tests use when questions/ is empty
tools/acceptance.py     acceptance gate over the real questions/ bank (hash-locked)
AGENTS.md               notes for coding agents working in this repository
LICENSE                 MIT licence
```

`progress/` is created on demand, git-ignored, and holds `progress.json` unless
`--progress` says otherwise.

## Tests

```bash
node --test tools/test_core.js
python3 tools/test_server.py              # serve.py: routing, headers, backups
python3 -m unittest tools/test_server.py  # the same server suite via unittest
```

The server suite starts `serve.py` on an ephemeral port and checks routing,
security headers, and progress backup/recovery.

## Copyright

Copyright © 2026 naromil. The original code, styles, tooling and documentation in this
repository are released under the [MIT Licence](LICENSE). The licence does not cover
question content: question files under `questions/` are git-ignored and are not
distributed with this repository. If you add question material, you are responsible for
ensuring you have the right to use and redistribute it.
