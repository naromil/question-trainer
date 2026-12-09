<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 naromil -->

# The inbox

`inbox/` holds what is asked *of* you rather than tested: questions with no right
answer, notices to read, and a short overview of the day. Someone else writes the
files (a teacher, a script, an assistant), you answer in the app, and your
answers are written back here for them to read. Like `questions/`, this folder is
git-ignored except for this README, and every file in it is optional.

```
inbox/
  index.json       which unit files make up the inbox
  decide.json      a unit of questions (any name, as many as you like)
  responses.json   your answers, written by the app
  overview.json    the overview: a day plan, notes, anything worth knowing
```

The app shows a one-line strip at the top of the Sets page (what is waiting) and
the full **Overview** page at `#/overview`: the overview's sections, then every
inbox question grouped by unit, the waiting ones marked and the answered ones with
what you said.

## Questions

`inbox/index.json` names the unit files, like a set folder's index; `title`
(default *Inbox*), `id` and `description` may be left out:

```json
{ "units": ["decide.json", "news.json"] }
```

A unit file has the same shape as a quiz unit (`id`, `title`, `questions`), but
its questions follow different rules:

* There is **no right answer**: no `answer` field, and every answer counts as
  right. The inbox has no mastery, review, archive or search.
* `type` picks the kind of question: `"single"` (pick one choice), `"multiple"`
  (pick any number), `"text"` (write an answer) or `"info"` (nothing to pick; it is
  marked as read). Without a `type`, a question with `choices` is `"single"` and
  one without is `"text"`.
* `recommended` marks the suggested choice: an index, or a list of indexes for
  `"multiple"`. The choice shows a *Recommended* tag.
* Every question has a note field for a free remark; `"note": false` hides it.
  `placeholder` sets the hint text of the answer box (or the note).
* `passage` and `explanation` take a little markdown: `#` headings, `-` or `1.`
  lists, `>` quotes, fenced code blocks, `**bold**`, `*italic*`, `` `code` `` and
  `[label](https://…)` links. `explanation` is shown after the answer is sent.
* Besides `image`, `imageAlt` and `imageCaption`, `images` takes a list of paths or
  `{ "src", "alt", "caption" }` objects, shown in order. Paths are relative to `inbox/`
  (for example `images/plan.png` for `inbox/images/plan.png`).

```json
{
  "id": "today",
  "title": "Today",
  "questions": [
    {
      "id": "branch-merge",
      "passage": "The **search** feature is finished on a branch.",
      "question": "Merge it?",
      "choices": ["Yes", "No", "Later"],
      "recommended": 0
    },
    { "id": "name", "question": "What should the new set be called?" },
    { "id": "notice", "type": "info", "question": "The server moved to port 9000." }
  ]
}
```

## Where the answers go

When the app is served by `./qt`, each answer is written to
`inbox/responses.json` as soon as it is sent:

```json
{
  "responses": {
    "branch-merge": {
      "type": "single",
      "question": "Merge it?",
      "choices": [0],
      "labels": ["Yes"],
      "text": "",
      "note": "after the tests pass",
      "at": "2026-12-09T08:10:00+00:00"
    }
  },
  "updated": "2026-12-09T08:10:00+00:00"
}
```

`choices` are 0-based indexes, `labels` the matching choice text, `text` the written
answer and `note` the remark; the question text is copied in so the file reads on
its own. Answering again replaces the entry. Whoever reads the answers may delete
entries (or the whole file) and remove the questions they have dealt with; a
question that is still in a unit file but has no entry is shown as waiting again.
The server writes only this one file, only when `inbox/index.json` exists, and
never over a `responses.json` that is not valid JSON. Without the server (a plain
static server), answers are kept in the browser instead.

## The overview

`inbox/overview.json` heads the **Overview** page, above the inbox questions. The
Sets page shows only a strip that counts what is waiting and links to it:

```json
{
  "title": "Wednesday, 9 December",
  "updated": "08:10",
  "sections": [
    { "title": "Today", "items": ["Lab report due", { "text": "Read chapter 4", "done": true, "note": "pages 80–95" }] },
    { "title": "Worth knowing", "text": "The quiz moved to **Friday**." }
  ]
}
```

Every field is optional. A section has a `title`, a markdown `text` and `items`;
an item is a string or `{ "text", "done", "note" }`, and a done item is struck
through. Without a `title` the overview is headed with today's date. Each
section with open items adds a count to the strip (`4 today`, from the section
title). **Settings → Show the overview strip** turns the strip off; the inbox is
then listed as a card above the question sets instead, and the Overview page still
opens from its address. `./qt --inbox DIR` reads and writes the inbox somewhere
else.
