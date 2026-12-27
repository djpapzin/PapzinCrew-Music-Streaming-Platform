## What changed?
<!-- Summarize the change, its test scope, and any rollout limits. -->

## Verification
- Checks run and result:

## Mobile player walkthrough
<!-- Required for listener-facing player changes before marking ready. For other changes, write N/A. -->
- 20-second clip (attach it here or link to a reviewer-accessible recording):
- Device/browser, commit, and environment (physical iPhone or emulated; live, preview, or isolated):
- What the clip proves:
- What remains unverified:

For waveform changes: open the mix, tap Play, tap the waveform, and show the playhead jumping and continuing forward. Say whether audio was actually heard; a moving timer is not proof of sound.

For lock-screen, background audio, or media-button changes: record a separate test on a physical iPhone (screen locked, track transition and Previous/Next as applicable). If none was run, say so explicitly. Browser emulation is not a substitute.

Use an isolated or local backend for clips that create reactions, comments, or other data. Hosted previews share the production API; don't write test data there. Keep test accounts and private data out of recordings.
