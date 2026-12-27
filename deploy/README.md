# VPS API and recovery

The production API can run on the existing Oracle VPS, independent of Render's
monthly free compute allowance. Audio and covers stay in Backblaze B2; the
catalog stays in the existing Neon PostgreSQL database. Do not create an empty
SQLite database or run automatic migrations as part of failover.

## Installed layout

- `/opt/papzincrew/backend`: backend source from the repository.
- `/opt/papzincrew/venv`: isolated Python environment.
- `/etc/papzincrew/backend.env`: existing database/B2 configuration and a stable
  JWT secret, root-owned mode 0600; never commit or log its values.
- `papzincrew-backend.service`: one worker on `127.0.0.1:18882`, dynamic user,
  768 MB memory ceiling and 50% of one CPU. Only its state directory is writable.
- `papzincrew-tunnel.service`: separate Cloudflare tunnel, 256 MB ceiling,
  forwarding only `papzincrew-api.djpapzin.com` to that loopback listener.
  Credentials are loaded through systemd, not command-line tokens.

Install the unit files in `/etc/systemd/system`, validate them, then use
`systemctl enable --now papzincrew-backend papzincrew-tunnel`.
Neither unit requires restarting other VPS services.

The tunnel configuration at `/etc/papzincrew/tunnel.yml` contains its tunnel ID,
the hostname above, the loopback service, and a final `http_status:404` rule.
Use a separate named tunnel and credentials; preserve all existing tunnel routes.

## Checks

`GET /ready` must report a reachable PostgreSQL database. `GET
/tracks/catalog-summary` must show the real catalog (231 public tracks at
migration). Request a small byte range from a known `/tracks/{id}/stream` and
verify status 206, the content range, and audio type. In the live frontend, mute
before playback, verify the time advances, then pause and leave muted.

Keep Backblaze's existing free limits unchanged. Neither a health check nor
successful playback proves new uploads fit within those limits.

## Routing and fallback

All three frontend proxy definitions use the VPS HTTPS origin:
`netlify.toml`, `public/netlify.toml`, and `public/_redirects`. Retain `/api` in
the browser rather than embedding a host in frontend environment variables.

Render remains intact as a manual fallback after its allowance renews. To use
it, first verify its `/ready` and catalog/stream endpoints, then revert all
three proxy origins to `https://papzincrew-backend.onrender.com` and deploy.
There is no automatic retry of write requests across origins: an uncertain
upload must not be duplicated. Both origins use the same catalog and B2 bucket.
Switching origins can require users to sign in again if JWT secrets differ.

To roll back only the VPS deployment, restore frontend routing to a verified
healthy origin first, then disable the two Papzin Crew services. Preserve the
database, B2 objects, environment file, and unrelated services.

## Audio cache capacity and rollout prerequisites

The seed and nightly fill paths enforce the smaller of AUDIO_CACHE_MAX_BYTES
(default 5,000,000,000), AUDIO_CACHE_DISK_BYTES and the existing 12 GB ceiling.
The cap counts unique stored .audio bytes. Temporary copies still require the
existing disk headroom. No transcoding or change to transfer quotas is involved.
The warmer stops over cap even when the daily download budget is exhausted.
Only the top 100 eligible public candidates are considered. Listener activity
and legacy reports from the latest two available daily buckets rank first,
then lifetime play count. Cold tracks with no demand are excluded.

**Deployment is blocked pending a reviewed VPS integration.** The existing
dynamic warmer cannot clear immutable files. Do not grant capabilities to the
warmer, API or network clients. The following are requirements for a separate
managed deployment, with no live unit changes in this PR.

- Ship the frontend recovery first. Verify a previously queued cached mix
  resumes through the normal public playback route after eviction, including a
  seek across range requests. Older open clients need a refresh before testing.
- Order three required stages for each timer run. Start with the unprivileged
  `python -m tools.warm_audio_cache --plan`, then the isolated eviction service,
  then the normal unprivileged `python -m tools.warm_audio_cache`. Stop on failure.
  Share the cache directory, stats path, enable switch, capacity settings and
  AUDIO_CACHE_FILL_BYTES across all three. Planning checks metadata for the first
  eligible uncached demand hit and writes warm-plan.json without reserving or
  downloading bytes. Eviction rechecks the UTC day, demand, manifest and remaining
  budget before allowing extra space. The warmer prioritizes the planned ID and
  rechecks eligibility and limits. Keep the plan and ledgers mutable.
- Run `python -m tools.evict_audio_cache` as an isolated Linux 64-bit oneshot
  required by and ordered before each warm run, under the same dynamic user
  with only the physical audio-cache and read-only anonymous-stats subdirectories
  bound into a private /var/lib (see cache/). Pass only the enable switch, paths and limits
  shared with the warmer. Use trusted read-only code and interpreter paths,
  no backend environment file, no network, and only CAP_LINUX_IMMUTABLE in
  the bounding and ambient sets. Restrict writes to the cache and read the
  anonymous aggregates read-only. Validate the sandbox and ownership on a
  disposable protected cache before rollout.
- Coordinate the external cache-protect job by holding seed.lock shared
  across its audio scan and chattr +i pass (wrap that entire operation with
  `flock --shared "$AUDIO_CACHE_DIR/seed.lock"` under the cache owner, using
  the same lock inode as the helper). Release it before acquiring
  warm.lock. Keep path and timer protection enabled. Eviction holds warm.lock
  then seed.lock exclusively. It clears only the victim's immutable bit by
  descriptor, tries to restore it on unlink failure, and atomically removes
  all aliases. Never reset fill or egress ledgers. A crash can leave an
  unadvertised file. Recheck protection and manifest backups after recovery.
- Recency uses the latest retained anonymous playback day across aliases,
  with filesystem access time for ties and missing history. This is approximate
  on relatime mounts. An active shared stream lock stops eviction. Check range
  playback and fallback for stale cache URLs before enabling the job. Verify
  total audio bytes, retained protection, aliases and daily reservations after
  the first run. On failure stop the rollout and keep serving existing audio.
