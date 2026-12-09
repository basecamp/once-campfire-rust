# Rich text work that grew with the square of a message body, 2026-09-30

Four paths in `campfire_richtext` did work quadratic in the size of a message body: numbering the
items of an ordered list for plain text, finding gallery attachments, dropping disallowed tags, and
unwrapping a disallowed wrapper. Each now takes one pass.

## How

[`timing.rs`](timing.rs) builds a body of N items in one shape and times four entry points on it,
in process: the message presentation, the body HTML (`Content::load` and
`to_rendered_html_with_layout`), the plain text, and the mentioned users. Native release build,
fastest of three runs. Before is `d432d9f`, after is the same commit plus this change. The raw
output of each run is not kept here (`tmp/bench/`).

## Figures

| Body | Entry point | Before | After |
|---|---|---|---|
| `<ol>` of 16,384 items | plain text | 503 ms | 11 ms |
| `<ol>` of 65,536 items | plain text | 7.74 s | 51 ms |
| `<font>` around 16,384 `<b>`s | body HTML | 108 ms | 16 ms |
| `<font>` around 65,536 `<b>`s | body HTML | 1.35 s | 59 ms |
| 32,768 sibling `<font>`s | presentation | 205 ms | 21 ms |
| 131,072 sibling `<font>`s | presentation | 2.82 s | 92 ms |
| `<div>` of 8,192 gallery attachments, a `<b>` after each | mentions | 272 ms | 22 ms |
| `<div>` of 32,768 gallery attachments, a `<b>` after each | mentions | 4.31 s | 76 ms |

Output lengths were the same before and after for every body and entry point.

## Limits

- One machine, and `d432d9f` only: the figures were not measured again on a later `main`.
- Two paths still splice one node at a time and are not changed here: a content attachment is
  replaced with `Dom::replace_with_html`, and the body HTML unwraps each of many sibling disallowed
  elements with its own splice.
- The presentation and body HTML of the gallery bodies improved (11.2 s to 3.1 s and 9.6 s to 1.5 s
  at 32,768 attachments) without becoming linear.
