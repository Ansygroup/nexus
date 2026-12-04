# mcp-memory-service in NEXUS (sandbox only)

Pinned commit `0e489fb041cfe83887fb9f4229a652fe4b095d98`, Apache-2.0. Trust level: claimed (analyzer: detected 12). Not published anywhere.

Default configuration is `safe-defaults.env`: forgetting off, compression off, backup before every consolidation.

Evidence (GitHub Actions, `mms-run`, stage B has `--network none`, no keys, synthetic data):
- store 30 / search 30 of 30 / consolidation on all horizons, nothing lost: run 47319570698.
- aged fixture, default settings: forgotten=19 reported, all 29 original texts still stored: run 47320681430.
- forgetting and compression off, backup first: forgotten=0, 29 of 29 stored, backup holds 29 of 29: run 47321055449.

Known limits: the test data is 29 synthetic memories with timestamps edited in the database, not years of use. Consolidation adds rows (29 became 79). Backups sit on the same disk. The embedding model is fetched from Hugging Face before the offline stage.
