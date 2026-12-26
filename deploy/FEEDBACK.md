# Beta feedback inbox

Header: Feedback (speech bubble on mobile), no account required. Testers enter a
problem description and optional name. The form shows the included page path and
coarse device type. No queries, fragments, cookies, playback logs, screenshots,
email addresses or user agents are collected automatically. Warns against
including passwords/private details. Reports stay private and are never emailed.

Owner: /admin → Owner analytics → enter existing owner key → Load feedback.
Newest 100 reports are displayed as plain React text; there is no public listing.
Storage: FEEDBACK_DIR (default /var/lib/papzincrew/feedback) on existing VPS state
disk, outside served upload paths. Directory 0700, records 0600, atomic writes.
No database migration, new service or Backblaze storage/download is required.

Bounds: 10–3000 character message, optional name ≤80, body ≤16KB, honeypot,
global 30 reports/hour and 1000 total records; reject rather than silently drop.
UUID idempotency preserves one report across uncertain-connection retries.
Failure keeps the message in memory for retry; closing/reloading the page does
not persist it. No reports are deleted automatically. On inbox full, owner can
archive reviewed reports outside the active directory under the same privacy
controls. This small beta inbox is not an internet-scale anti-spam service.

## Cruize Friday 47 moment-feedback pilot

The expand-player waveform uses the same playback control and precomputed
recording peaks. Timestamp feedback is disabled by default; enable
`MIX_MOMENTS_ENABLED=1` only on an isolated backend for verification. The
shared production API used by hosted Netlify previews must remain unchanged.
With the default configuration or on an older backend, previews still allow
ordinary waveform seeking, but cannot show or submit timestamp feedback.

No schema migration is needed: the pilot adds an optional key and optional
timestamped comment entries to the existing private, atomic JSON store. Legacy
rating/comment files and the whole-mix experience still work. Roll back by
unsetting the flag; the data is retained and can be moderated by the owner.
Public reads reveal counts and approved timestamped text only. Explicit writes
require a valid active Crew account and are rate-limited. An account has one
editable reaction and one moderated comment per 30-second segment; published
or removed comments cannot be resubmitted by that account in the same segment.
Account-linked identifiers stay in the private file and never enter public
responses. No passive seek, playback, or listening telemetry is added.

In an isolated database and file storage, verify start/middle/end seeks, repeat
vote replacement, mixed and sparse colors, private pending comment and existing
owner approval/withdrawal, with a signed-in and signed-out browser. Verify
physical iPhone browser or installed PWA before any release promotion.
