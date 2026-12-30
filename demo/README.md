# MemoSync Demo

This separate Apple silicon app opens a disposable workspace populated with synthetic research and checkout transcripts. No model account is required for replay. The memory board and audit controls operate on the demo database. New model turns require a configured engine. Quit and reopen for a fresh copy. Do not use the temporary workspace for real work.

- **⌘1** opens the paper. Read the draft in the first message. Inspect the two audit findings and click **Where used** to locate the claim about lasting skills. Compare the revised abstract and introduction with the results table in Files.
- **⌘2** opens checkout. Follow the interrupted price calculation, find the decimal amount in turn two, then inspect the integer amount in turn three.
- **⌘3** opens the Memory Board. Explore cross-project links, edit a rule or review a candidate. These changes affect the demo store. Previously recorded replies stay fixed.

For a local build on Apple silicon, prepare the regular desktop runtime from this revision first. Run `bash demo/package.sh` with the existing signing identity and notary profile. Demo sources are staged separately under `artifacts/research-demo`.
