# Changelog

## 1.1.0 (2026-12-24)

### Changed

- A search without `in:` now covers all folders except Trash and Junk. Before, it only looked in the inbox, so mail that
  a server filter had moved to another folder was missed without a warning. If you have a script that relies on the old
  behaviour, add `in:inbox` to its queries. Without search terms you still get the inbox.
- `thread` also looks in all folders except Trash and Junk.

### Added

- `in:all`, the name for that new default.
- `OR`: `from:a OR from:b`. Before, the word OR was searched as ordinary text, which usually found nothing.
- `--help` prints the full usage.

### Fixed

- These now give an error. Before, they gave a wrong or empty result: `AND`, `NOT`, parentheses, a term without a value
  (`from:`), a second `in:`, a query without quotes, and a search that the server rejects.
- Quoted text is always searched as text, also when it looks like an operator (`"re: hello"`).

## 1.0.0 (2026-12-12)

First public release.
