# Todos, deadlines, promises and replies

Two directions: what the Human owes (a todo, a deadline, a promise to someone, a reply someone is waiting for) is a `todo`; an answer the Human is waiting on from someone else is a `question`. One matter is one Tracking Item.

## Routines it usually needs

- A matter with a confirmed `due_at` needs one reminder early enough to still do it and optionally one on the due day.
- A planned `due_window` gives the local dates and any stated part of a day. Keep the original words in `due_text`. Add a Routine only when the period is close enough to matter. Never treat the end of the period as a promised hour.

## When to tell

- For an important unresolved deadline, verify the facts at the deadline. Tell the Human once if the delay changes what they should do. Keep the promised date until a replacement is confirmed. Use a Routine for the next check.
- A blocker it depended on is gone (a reply arrived, a file is ready): tell that it can move forward now.

## When things change

- The Human says it is done: mark the item done.
- On postponement, update the timing in place and move the Routines. Replace `due_at` with a window and its original wording if the new date lacks a precise time.
- No longer needed: mark the item done.
- An answer may advance a matter. Check whether the requested outcome was reached before closing. An acknowledgement alone leaves it open.

## Preparing

Usually not worth preparing: the reminder says what is due and when. For something the Human promised to send, or a large piece of work due soon, add `Look up first:` naming where it stands (the latest draft or thread) and the earlier discussion it depends on, such as figures or decisions. For a promised deliverable, prepare a draft or outline for the Human to review, mark missing inputs, and write what to prepare into the Routine's `--content`.

## Special cases

- **A promise to someone else** ("promised Zhang San the proposal by Friday"): remind before the promised time, and name who is waiting.
- **Someone is waiting for the Human's reply**: tell who is waiting, for what, and since when, with a short suggested reply the Human can send or change. Do not send it for them. A Routine is useful only when there is a time by which the answer matters; otherwise keep the item open and mention it when the Human next has a quiet moment. When a draft reply would help, add `Look up first:` naming the thread and what was asked.
- **The Human is waiting on someone's answer**: keep the item open as a `question`. An event or message that answers it is worth telling at once, with the answer itself, even when what it settles is on a later day. A reply that only acknowledges, or says the answer is still coming, settles nothing: update the item if it gives a verified new date. Flag any resulting conflict or material delay once. It needs no preparation; the answer itself is the news.
