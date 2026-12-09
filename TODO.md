# TODO

- [ ] Clean up the model classifier cache. Entries are kept indefinitely since 2026-12-09
  (`model_classifier_cache` in `backend/database.mjs`); most stop matching once a category's
  recent items change. Add a cleanup to the hourly job in `backend/server.mjs` that deletes
  entries unused for a while (`last_used_at`, set on every hit; entries written before
  2026-12-09 have none), once the table grows enough to matter.
- [ ] Re-evaluate model sorting in early January 2027: export the Einkauf list, run
  `npm run eval:classifier` with `--methods current,jev,jev-fallback,llm` and the steering text,
  and decide between Jev (the default since 2026-12-09), gpt-4o-mini
  (`CLASSIFIER_MODEL_KIND=chat`) and the local classifier.
