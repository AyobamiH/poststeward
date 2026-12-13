#!/usr/bin/env python3
"""Clean-room Fresh product acceptance for Milestone K.

No live provider credential or provider call is used. Readiness is injected as the
same safe projection produced by the read-only provider-readiness layer. The test
proves the durable Fresh state machine and activation-preview boundary.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile

from unittest.mock import patch

from ocpf_post import poststeward_cloud, product_runtime
from ocpf_post.setup_engine import SetupEngine, SetupEngineError

ROOT = Path(__file__).resolve().parents[1]
ACCOUNT_ID = "123456789"


class FakeServices:
    def inspect(self) -> dict:
        return {
            "schema_version": 1,
            "timers": [],
            "all_enabled": False,
            "all_active": False,
        }


def main() -> None:
    old = dict(os.environ)
    try:
        with tempfile.TemporaryDirectory(prefix="post-once-fresh-acceptance-") as temp:
            root = Path(temp)
            config = root / "config"
            state = root / "state"
            workspace = root / "setup"
            # The customer product owns both the runtime roots and its separate
            # pairing state. Never discover an operator's existing client.
            os.environ.pop("POSTSTEWARD_RUNTIME_TOKEN", None)
            os.environ.update({
                "XDG_CONFIG_HOME": str(root / "xdg-config"),
                "XDG_STATE_HOME": str(root / "xdg-state"),
                "XDG_DATA_HOME": str(root / "xdg-data"),
                "POSTSTEWARD_RUNTIME_ROOT": str(ROOT),
                "POSTSTEWARD_RUNTIME_CONFIG_DIR": str(config),
                "POSTSTEWARD_RUNTIME_STATE_DIR": str(state),
                "POSTSTEWARD_SETUP_STATE_DIR": str(workspace),
                "POSTSTEWARD_RELEASES_DIR": str(root / "releases"),
                "POSTSTEWARD_RUNTIME_LINEAGE": product_runtime.PRODUCT_LINEAGE,
            })
            product_runtime.apply_environment()

            engine = SetupEngine(workspace)
            started = engine.start(
                "fresh",
                operator_label="Clean Room User",
                timezone="UTC",
                pace="occasional",
            )
            if started["session"]["stage"] != "configuration_ready":
                raise RuntimeError("Fresh setup did not stop at configuration_ready")

            # Fresh standalone product begins with no inherited owner project/content.
            from ocpf_post.campaigns import campaign_ids
            from ocpf_post.registry import load_registry

            if load_registry()["projects"] or campaign_ids():
                raise RuntimeError("Fresh standalone product inherited owner project/campaign defaults")

            config.mkdir(parents=True, exist_ok=True)
            (config / "runtime-projects.json").write_text(
                json.dumps({
                    "schema_version": 1,
                    "projects": {
                        "clean-room": {
                            "schema_version": 1,
                            "project": "clean-room",
                            "label": "Clean Room",
                            "campaign_prefixes": ["CR-"],
                            "accounts": {
                                "primary": {
                                    "provider": "x",
                                    "account_id": ACCOUNT_ID,
                                    "label": "Clean Room X",
                                }
                            },
                            "default_accounts": {"x": "primary"},
                        }
                    },
                }) + "\n",
                encoding="utf-8",
            )
            campaign = state / "runtime-campaigns" / "CR-001"
            campaign.mkdir(parents=True, exist_ok=True)
            (campaign / "manifest.json").write_text(
                json.dumps({
                    "campaign": "CR-001",
                    "project": "clean-room",
                    "title": "Clean Room Campaign",
                    "status": "COPY-READY",
                    "providers": ["x"],
                    "destinations": {"x": "primary"},
                    "source": {"type": "owner_approved", "source_id": "clean-room"},
                    "allocation": {"enabled": False},
                    "runtime_imported": True,
                    "payload_sha256": {},
                }) + "\n",
                encoding="utf-8",
            )

            verified = engine.verify_fresh(
                [{
                    "schema_version": 1,
                    "provider": "x",
                    "expected_identity": ACCOUNT_ID,
                    "observed_identity": ACCOUNT_ID,
                    "identity_match": "match",
                    "write_scope_state": "granted",
                    "ready_for_write_configuration": True,
                    "blocking_reasons": [],
                }],
                [{"provider": "x", "account_id": ACCOUNT_ID}],
            )
            if verified["session"]["stage"] != "verification_ready":
                raise RuntimeError("Fresh verification did not reach verification_ready")
            if verified["publishing_authority"] or verified["automation_enabled"]:
                raise RuntimeError("Fresh verification unexpectedly granted automation authority")

            def review():
                return engine.activation_preview(
                    runtime_root=ROOT,
                    state_root=state,
                    config_root=config,
                    service_controller=FakeServices(),
                )

            # A verified project alone grants no execution authority. Exercise
            # the normal executor validation with an inert binding for preview.
            with patch.object(poststeward_cloud, "_request", side_effect=AssertionError("unexpected network I/O")):
                try:
                    review()
                except SetupEngineError as exc:
                    if exc.code != "activation.cloud_executor.not_ready":
                        raise
                else:
                    raise RuntimeError("Unpaired Fresh activation preview was accepted")
                installation = poststeward_cloud.installation_identity()["installation_id"]
                binding = {
                    "schemaVersion": 1, "workspace": "fixture", "installationId": installation,
                    "executor": {
                        "workspace": "fixture", "executorMode": "local", "executorStatus": "active",
                        "activeInstallationId": installation, "authorityGeneration": 1,
                    },
                }
                with patch.object(poststeward_cloud, "bindings", return_value=binding) as read_bindings:
                    preview = review()
                    read_bindings.assert_called_once_with(guarded=True, expected_fence=None)
            if preview["status"] != "preview":
                raise RuntimeError("Fresh activation did not produce a review-only preview")
            if preview["publishing_authority"] or preview["automation_enabled"]:
                raise RuntimeError("Activation preview unexpectedly changed authority")

            result = {
                "schema_version": 1,
                "status": "pass",
                "initial_stage": started["session"]["stage"],
                "fresh_registry_initially_empty": True,
                "packaged_owner_campaigns_hidden": True,
                "verified_stage": verified["session"]["stage"],
                "user_project_count": 1,
                "user_campaign_count": 1,
                "expected_provider": "x",
                "expected_account_id": ACCOUNT_ID,
                "provider_identity_match": True,
                "provider_write_readiness": True,
                "unpaired_preview_denied": True,
                "cloud_binding": "fixture",
                "activation_preview_status": preview["status"],
                "publishing_authority": preview["publishing_authority"],
                "automation_enabled": preview["automation_enabled"],
                "provider_consequence_attempted": False,
                "original_post_once_mutated": False,
            }
            print(json.dumps(result, sort_keys=True))
    finally:
        os.environ.clear()
        os.environ.update(old)


if __name__ == "__main__":
    main()
