"""Cloud self-fence acknowledgement must be verified before reporting success."""
from __future__ import annotations

import copy
import os
import tempfile
import time
import unittest
from unittest.mock import call, patch

from ocpf_post import poststeward_cloud as cloud
from ocpf_post.poststeward_cloud import CloudError, deactivate_executor_fence


INSTALLATION = "33333333-3333-4333-8333-333333333333"
ORIGIN = "https://poststeward.example"
WORKSPACE = "fixture-workspace"


class CloudSelfFenceAcknowledgementTests(unittest.TestCase):
    def setUp(self) -> None:
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        env = patch.dict(os.environ, {"XDG_CONFIG_HOME": root.name}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.review = {
            "workspace": WORKSPACE,
            "installation_id": INSTALLATION,
            "authority_generation": 4,
        }
        self.seed = {
            "schema_version": 1, "origin": ORIGIN,
            "installation_id": INSTALLATION, "workspace": WORKSPACE,
            "runtime_token": "fixture-token", "executor_mode": "local",
            "authority_generation": 4,
            "token_expires_at": int(time.time() * 1000) + 600000,
        }
        cloud._write(self.seed)
        self.before = {
            "schemaVersion": 1, "workspace": WORKSPACE, "installationId": INSTALLATION,
            "executor": {
                "workspace": WORKSPACE,
                "executorMode": "local",
                "executorStatus": "active",
                "activeInstallationId": INSTALLATION,
                "authorityGeneration": 4,
            }
        }
        self.confirmed = {
            "workspace": WORKSPACE,
            "executorMode": "local",
            "executorStatus": "inactive",
            "activeInstallationId": INSTALLATION,
            "authorityGeneration": 5,
        }

    def assert_fence_calls(self, request, reason):
        self.assertEqual(request.call_args_list, [
            call("GET", "/api/runtime/bindings", token="fixture-token", request_origin=ORIGIN),
            call("POST", "/api/runtime/executor/fence", token="fixture-token",
                 request_origin=ORIGIN, payload={"authorityGeneration": 4, "reason": reason}),
        ])
        self.assertEqual(cloud._read(), self.seed)

    def test_verified_inactive_successor_generation_is_accepted(self) -> None:
        with patch.object(cloud, "_request", side_effect=[(200, self.before), (200, self.confirmed)]) as request:
            result = deactivate_executor_fence("owner approved stop", expected_fence=self.review)
        self.assertEqual(result, self.confirmed)
        self.assert_fence_calls(request, "owner approved stop")

    def test_unverified_cloud_response_never_counts_as_success(self) -> None:
        for name, changes, response_code in (
            ("still_active", {"executorStatus": "active"}, 200),
            ("hosted", {"executorMode": "hosted"}, 200),
            ("other_machine", {"activeInstallationId": "elsewhere"}, 200),
            ("same_generation", {"authorityGeneration": 4}, 200),
            ("earlier_generation", {"authorityGeneration": 3}, 200),
            ("boolean_generation", {"authorityGeneration": True}, 200),
            ("missing_state", {"executorStatus": None}, 200),
            ("accepted_not_done", {}, 202),
            ("later_generation", {"authorityGeneration": 6}, 200),
            ("other_workspace", {"workspace": "elsewhere"}, 200),
            ("retained_lease", {"leaseExpiresAt": 12345}, 200),
        ):
            with self.subTest(name=name):
                reported = {**copy.deepcopy(self.confirmed), **changes}
                with patch.object(cloud, "_request", side_effect=[(200, self.before), (response_code, reported)]) as request:
                    with self.assertRaises(CloudError) as caught:
                        deactivate_executor_fence("fixture stop", expected_fence=self.review)
                    self.assertEqual(caught.exception.code, "RUNTIME_EXECUTOR_FENCE_UNVERIFIED")
                    self.assert_fence_calls(request, "fixture stop")

    def test_remote_failure_is_not_retried(self) -> None:
        with patch.object(cloud, "_request", side_effect=[(200, self.before), CloudError("NETWORK_ERROR", "offline")]) as request:
            with self.assertRaises(CloudError) as caught:
                deactivate_executor_fence("fixture stop", expected_fence=self.review)
        self.assertEqual(caught.exception.code, "NETWORK_ERROR")
        self.assert_fence_calls(request, "fixture stop")

    def test_missing_review_refuses_before_network(self) -> None:
        with patch.object(cloud, "_request") as request:
            with self.assertRaises(CloudError) as caught:
                deactivate_executor_fence("fixture stop")
        self.assertEqual(caught.exception.code, "RUNTIME_EXECUTOR_FENCE_REVIEW_REQUIRED")
        request.assert_not_called()
        self.assertEqual(cloud._read(), self.seed)

    def test_failed_bindings_does_not_dispatch_fence(self) -> None:
        with patch.object(cloud, "_request", side_effect=CloudError("NETWORK_ERROR", "offline")) as request:
            with self.assertRaises(CloudError) as caught:
                deactivate_executor_fence("fixture stop", expected_fence=self.review)
        self.assertEqual(caught.exception.code, "NETWORK_ERROR")
        request.assert_called_once_with("GET", "/api/runtime/bindings", token="fixture-token", request_origin=ORIGIN)
        self.assertEqual(cloud._read(), self.seed)


if __name__ == "__main__":
    unittest.main()
