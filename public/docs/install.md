# Install PostSteward

PostSteward is a distributed product: **PostSteward Cloud** supplies owner identity,
X/Threads/LinkedIn OAuth custody, machine coordination and the provider-effect relay;
the installed **PostSteward Local Runtime** supplies projects/campaigns, portfolio
planning, schedules, durable local evidence, Setup & Recovery and local agent
operation.

Provider OAuth secrets never need to be copied into the installed runtime.

## macOS / Linux / WSL2

```bash
curl -fsSL --proto '=https' --tlsv1.2 https://poststeward.com/install.sh | bash
```

The no-root installer resolves one reviewed release to an exact Git revision, verifies
the embedded runtime tree before promotion, installs a user-local release under the
PostSteward XDG namespace and creates the canonical `poststeward` command.

The installed `poststeward update --channel stable|beta` command retrieves the
installer and release manifests from **https://poststeward.com**, not the
authenticated Cloud API at **https://app.poststeward.com**. These are deliberately
different authorities. A local staging/test distribution can be selected explicitly
using `POSTSTEWARD_DISTRIBUTION_ORIGIN=https://your-reviewed-staging-origin`;
this must be a single HTTPS origin. The hosted API origin stays independent in
`POSTSTEWARD_ORIGIN`. The installer's `--origin` flag changes only that hosted
Cloud/API origin; it never overrides the release distribution origin (including
when `POSTSTEWARD_DISTRIBUTION_ORIGIN` is explicitly set). No update activates
publishing, changes account grants or moves executor authority; deactivate an
active local executor before an update.

Useful installer modes:

```bash
# install without opening onboarding
curl -fsSL https://poststeward.com/install.sh | bash -s -- --no-onboard

# preview without mutation
curl -fsSL https://poststeward.com/install.sh | bash -s -- --dry-run

# beta channel
curl -fsSL https://poststeward.com/install.sh | bash -s -- --beta

# exact reviewed revision
curl -fsSL https://poststeward.com/install.sh | bash -s -- --version <40-char-sha>
```

## Supported native environments

Earlier release installer and guarded lifecycle checks passed on macOS 15/26 (Apple
Silicon and Intel) and WSL 2/Ubuntu 24.04 x86_64. Current-release native macOS
lifecycle acceptance remains unverified. Bash and Python 3.10+ are required; use
python.org or an existing Homebrew installation on macOS. No root installation or
shell-profile change is automatic. WSL needs a reachable systemd user manager and
Linux filesystem locations for private data. Follow Microsoft's WSL systemd guidance
if admission reports the manager unavailable; restarting a distro interrupts work.

macOS uses user launchd agents while logged in and awake. WSL jobs stop with Windows
or distro shutdown. Earlier macOS releases, other distributions, native Windows and
real owner/provider publication acceptance on these platforms remain unverified.

## 1. Pair the machine

```bash
poststeward onboard
```

The runtime creates a short-lived pairing request and opens the owner workspace. The
browser shows the exact installation ID, host/platform and pairing code. Owner
approval activates a separate installation-bound runtime token; it does **not**
grant provider/admin authority and does not turn on publishing automation.
On current compatible Cloud and Local releases, the local machine generates and
saves that private credential **before** the one-time Cloud claim. Cloud stores
only its digest and can confirm the *same* claim again if the first HTTP
acknowledgement was lost; it never creates a second installation token on retry.

For an unattended terminal or an owner approval that takes longer than the command
session, request the code without waiting and resume the **same** pending request:

```bash
poststeward onboard --no-open --no-wait
# Approve the exact installation details in the owner workspace.
poststeward onboard --no-open
```

The short-lived polling credential and the private runtime claim candidate are
saved in the user-only, mode-0600 local PostSteward client configuration.
Reopening onboarding does not send another request while the exact same-origin
review remains valid. After the owner code expires, the CLI permits a **read-only**
check of the original claim for up to 24 hours: an already-approved, installed
token can be recovered only when its exact stored candidate matches Cloud. It
never approves an expired, pending or revoked request. On an outage, the private
recovery evidence is retained for retry rather than silently creating another
review. A rejected or mismatched request needs explicit new owner approval.
Pairing alone does not activate the local executor. The first release with this
recovery protocol must be deployed to both Cloud and Local; older Cloud revisions
retain their previous one-time acknowledgement limitation.

## 2. Connect destinations in the owner workspace

Connect any combination of:

- **X** — OAuth 2.0 stable identity;
- **Threads** — OAuth plus long-lived refresh handling;
- **LinkedIn** — member identity or an explicitly reviewed organization/Page actor.

Application configuration, owner consent, connected stable identity, executor
authority and publication are separate states.

Provider credentials remain encrypted in PostSteward Cloud. The paired runtime receives
only non-secret account bindings and capability evidence.

## 3. Bind hosted destinations to local Fresh state

```bash
poststeward configure \
  --project example-project \
  --label "Example Project" \
  --timezone Europe/London \
  --pace regular \
  --text-file first-reviewed-post.txt
```

If more than one account is connected for a provider, pass the exact hosted alias with `--threads-alias`, `--x-alias` or `--linkedin-alias` on both preview and apply. Check the returned provider identity as well as the alias. Two alias labels can refer to the same social profile.

Preview is read-only apart from Fresh setup bookkeeping. It verifies the hosted
provider identities and prints an exact review SHA. Apply only that exact review:

```bash
poststeward configure \
  --project example-project \
  --label "Example Project" \
  --timezone Europe/London \
  --pace regular \
  --text-file first-reviewed-post.txt \
  --apply \
  --expected-sha256 <review-sha256>
```

The imported campaign remains manual-only; onboarding does not allocate, schedule or
publish it.

After applying the reviewed configuration, copy the campaign ID from the result. For a Threads campaign, preview the exact copy and destination on the paired machine:

```bash
poststeward threads publish --campaign <campaign-id>
```

Check the account handle, stable ID, text digest, `DRY RUN` and `BOUND DESTINATION`. This preview reads the connected account without scheduling or sending the post. Leave the workspace executor hosted while evaluating setup.

## 4. Inspect before activation

```bash
poststeward status --json
poststeward doctor --json
poststeward help --json
```

The owner workspace must explicitly hand the workspace executor from `hosted` to this
paired installation. Every handoff increments a cloud authority generation and is
review-digest bound.

Then review local activation:

```bash
poststeward activate --json
poststeward activate --apply --expected-sha256 <review-sha256> --json
```

Activation requires the local A–K marker **and** the matching live cloud executor
lease/generation.

## One provider-effect path

When local execution is active:

```text
local schedule / run-due
 -> exact local effect ID + text digest
 -> live executor lease + generation
 -> PostSteward Cloud provider relay
 -> existing D1 external-effect fence
 -> X / Threads / LinkedIn
 -> provider receipt/readback
 -> mirrored local evidence
```

The cloud does not run a competing scheduler in local mode. A stale machine, stale
generation, expired lease or changed payload is rejected before provider I/O.

## Humans and agents

Humans own OAuth consent, account/Page selection, machine pairing, executor changes,
recovery and administrative authority.

Agents can operate the local deterministic runtime and use owner-issued remote MCP/HTTP
grants. Admin authority is not delegated through agent grants.

Useful local surfaces include:

```bash
poststeward help --json
poststeward status --json
poststeward doctor --json
poststeward portfolio status --json
poststeward schedule list
poststeward receipts list
poststeward cloud mcp
```

## Deactivate and update

Deactivation is review-bound and closes cloud executor authority before local timers:

```bash
poststeward deactivate --reason "maintenance" --json
poststeward deactivate \
  --reason "maintenance" \
  --apply \
  --expected-sha256 <review-sha256> \
  --json
```

A cloud outage never prevents local risk reduction; it also never promotes hosted
execution automatically.

Change releases only while local publishing authority is inactive. For an already
bound, compatible installation, use the ordinary update path:

```bash
poststeward update --channel stable --dry-run
poststeward update --channel stable
```

A dry run resolves and prints a plan; it does not acquire the lifecycle writer lock
or validate migration eligibility, quiescence or the downloaded runtime.

### Migrate an older installation

If the installer reports that the original data roots are unrecorded, do not
reinstall into new defaults or re-pair the machine. Establish the original
installation prefix, command directory, Cloud origin, receipt location, XDG
configuration/state homes and runtime configuration, state and setup roots.
Restore the original environment, including any previously used overrides
(`POSTSTEWARD_RUNTIME_CONFIG_DIR`, `POSTSTEWARD_RUNTIME_STATE_DIR`,
`POSTSTEWARD_SETUP_STATE_DIR`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME`).
Do not guess historical custom roots or use another product's data.

Deactivate publishing through the reviewed workflow if necessary. Stop all commands
and services belonging to this installation and prevent their restart during
migration. The installer additionally checks old command descriptors using lsof
or Linux procfs; that check alone does not establish quiescence across users or
namespaces.

Only after reviewing these facts, use the verified installer with both
`--legacy-quiescent` and `--adopt-data-roots`, and `--no-onboard` for an
already paired machine. Preserve the original prefix, command directory and Cloud
origin, retain verification, and review the intended release revision and runtime
tree digest from the trusted distribution. A channel selection checks the channel
manifest digest; supplying an exact SHA directly does not perform that manifest
comparison. A separate dry run does not pin a later channel invocation. If the
intended revision and digest cannot be established for the actual operation, stop
rather than accepting a different release.

After migration, verify the bound data roots and receipt, current release, pinned
command and runtime tree against the reviewed installation. Check that the original
configuration, pairing, retained release and durable evidence remain intact and
publishing authority remains inactive. Do not re-pair or activate merely because
the installer succeeded.

## Import approved AI copy into the local scheduler

Preparation remains cloud editorial work when your local machine owns publishing.
Create cloud editorial project context in the workspace, then prepare, edit/check
and approve its exact copy. Hosted scheduling controls are unavailable in local mode.
Download the private preparation export after approval. On the paired machine, map
one included variant to an existing local project, registered campaign prefix and
local account alias:

```bash
poststeward preparation import --file poststeward-preparation-<id>.json \
  --project brand --campaign BRAND-002 --variant brand_x --account brand-x
# Inspect exact text, stable destination identity and returned review SHA-256.
poststeward preparation import --file poststeward-preparation-<id>.json \
  --project brand --campaign BRAND-002 --variant brand_x --account brand-x \
  --apply --expected-sha256 <review-sha256>
```

Each variant is imported separately with its own campaign ID. The workspace, active
cloud binding/version and local stable identity must match. Changing text, target or
identity invalidates review. Imported copy remains manual-only: no allocation, schedule,
model call or provider effect occurs. Schedule the local campaign explicitly using
the existing local CLI or scoped `runtime_schedule_create`, then inspect local/cloud
receipts. The export is not signed provenance; local review is the import authority.
Private exports should be stored carefully. Existing conservative local text limits
can reject oversized X variants; edit and check an acceptable variant before approval
rather than shortening approved text during import.

## Reviewed rollback and uninstall

While inactive, preview rollback to the retained exact previous archive:

```bash
poststeward rollback --json
poststeward rollback --apply --expected-sha256 <review-sha256> --json
```

Durable schedules and receipts are retained. Reactivation requires a fresh review
and a runtime that supports the installation activation interlock and recoverable
lifecycle protocols. An older retained release without these protocols can be
limited to diagnostics and deactivation; a fresh review does not remove that
fence. Use the verified installer to return to a compatible release before
activating or making further software changes.

If an installation transaction is pending, the managed command refuses to run.
Inspect the existing `install.pending.json` privately alongside the installation
receipt, preserving the recorded environment and inactive authority. Distinguish
its recorded action:

- For an interrupted install, retry the same exact reviewed revision, repository,
  origin, prefix, command directory and data roots with the verified installer.
  Keep the original migration confirmations where required and compare the original
  reviewed tree digest; never retry a moving channel that now resolves to a
  different release.
- For an interrupted rollback, use the original recorded and reviewed
  `recovery_command` from the pending intent, with its original review hash.
  The installer intentionally refuses to recover a rollback. Do not regenerate
  the approval, delete the journal or invoke a different runtime to bypass it.

Verify the completed receipt, current target and command before any new lifecycle
or activation review.

Uninstall has an explicit local-data choice:

```bash
poststeward uninstall --retain-data --json
poststeward uninstall --retain-data --apply --expected-sha256 <review-sha256> --json
# Or preview/apply --delete-data after reviewing the private data paths.
```

Software removal never revokes a cloud/provider account. Revoke the inactive machine
in the owner workspace separately. The current/previous managed archives are removed;
older retained archives and unrelated prefix files may remain for manual review.

## Original Post-Once boundary

The user's installation never points at the owner's historical `AyobamiH/post-once`
state, credentials or services. The embedded runtime provenance is recorded in the
PostSteward release and guarded by the A–K regression suite.

See [Architecture](../../docs/ARCHITECTURE.md) and
[Engineering insights](../../docs/ENGINEERING_INSIGHTS.md).
