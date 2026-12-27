# A dev site of your own

For when a site this session did not start answers on port 3000. Never run `./run_dev.sh` or
`scripts/e2e/reclaim-e2e-ports.sh` then: both stop whatever holds the usual ports. Run at most one
site per session: a subagent uses its session's site and never starts one.

1. Pick three free ports: `lsof -i:3020 -i:4020 -i:3120` prints nothing. Otherwise add 10 to each.
2. In the session scratchpad make a folder `D` holding `tmp`, `media` and `curated/saves`, then copy
   the data. The copy only reads the shared database; its approval prompt is expected.

   ```
   sqlite3 -readonly database/footbag.db ".backup 'D/footbag.db'"
   cp -a database/stub-payment-provider D/
   ```

   Where uploaded pictures matter, also `cp -a s3-adapter-local/. D/media/`.
3. Write `D/site.sh`, with D as a full path, and run it from the repository root as a background task:

   ```
   D=<full path>
   export FOOTBAG_ENV=development SES_ADAPTER=stub TMPDIR=$D/tmp
   export ALLOW_CURATED_SIDECAR_WRITES=0  # else a persona's curated save is refused
   export FOOTBAG_DB_PATH=$D/footbag.db FOOTBAG_MEDIA_DIR=$D/media
   export CURATED_ROOT_DIR=$D/curated CURATOR_SAVES_DIR=$D/curated/saves
   export PORT=3020 IMAGE_PORT=4020 WORKER_INTERNAL_PORT=3120
   export PUBLIC_BASE_URL=http://127.0.0.1:3020
   export WEB_INTERNAL_URL=http://127.0.0.1:3020
   export IMAGE_PROCESSOR_URL=http://127.0.0.1:4020
   export WORKER_INTERNAL_URL=http://127.0.0.1:3120
   export INTERNAL_EVENT_SECRET=own-site-local-only
   trap 'kill $(jobs -p) 2>/dev/null; wait' EXIT
   trap 'exit 143' INT TERM
   node node_modules/.bin/tsx src/imageWorker.ts &
   node node_modules/.bin/tsx src/worker.ts &
   node node_modules/.bin/tsx src/server.ts &
   wait -n
   ```
4. Check it: `curl -s http://127.0.0.1:3020/health/ready`. Always browse `127.0.0.1`, never
   `localhost`: a form posted from the other name is refused.
5. The copy brings its personas. To reset them, press the refresh button on your own `/dev/personas`.
6. Give `npm run style -- url` the option `--base http://127.0.0.1:3020`, and read saved rows from
   `D/footbag.db`. Nothing reloads by itself: restart after a code change.
7. Stop it with TaskStop, then check that your three ports are free. Stop only what holds those.

Browser and page-style tests start their own site, so they need other ports, not a stopped site: set
`TMPDIR`, `E2E_PORT` and `E2E_IMAGE_PORT` for them. Two such runs take turns, because they share one
results folder.
