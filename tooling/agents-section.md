## Backend rules (style-template)

- Every finding names its rule: `__STYLE__ rules <id>` prints that rule and
  why (`__STYLE__ rules` gives the files). __DIR__/project.json says where this
  project's code, migrations and API spec are.
- After adding or removing a service, package, migrations directory or API
  spec, run `__STYLE__ sync` so project.json covers it; commit the change.
- Run `__STYLE__ gate check` after a change and fix every finding it
  reports. A `warning:` finding is a rule this project has turned down for now
  (__DIR__/levels.json); don't add new ones.
- Never edit or delete a migration recorded in __DIR__/locks/: add a new one
  (BE-007). A migration not recorded there yet may still change.
- A change that adds a test or a migration records it in the same commit: run
  its tests, then `__STYLE__ lock`. CI fails on anything not recorded. To
  rename, move or merge a recorded test, don't add a copy beside it:
  `__STYLE__ lock --replace=<old id> --by=<new id>`. Never use
  `--accept-removals`: a test that goes with nothing in its place is the
  person's call.
- Never add a lint-suppression comment (nolint, eslint-disable, noqa,
  @SuppressWarnings) to silence a finding.
- Tests and the API spec define correct behavior: never loosen, skip or delete
  them to make a check pass (BE-026 fails when a test recorded in
  __DIR__/locks/tests.lock stops running). If one is wrong, change it on its
  own, not in the same step as a code fix, and say what it expected and why
  that was wrong.
- Before opening or updating a pull request, once the gate passes:
  `__STYLE__ review` prints a brief for the review rules (REV-xxx). Hand it
  to a reviewer with a fresh context (the style-review skill does this), fix
  what it finds, and bring anything that changes behaviour to the person.
- Never edit __DIR__/ to make a check pass, and never turn a rule down in
  __DIR__/levels.json: say which rule blocks you and why. When the gate says
  STOP, stop and report.
