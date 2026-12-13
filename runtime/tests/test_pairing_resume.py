"""Owner-approval pairing must survive a CLI exit without replaying a request.

All network calls are intercepted. No customer account, Cloud authority, or
provider effect is created by this test module.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path
import stat
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from ocpf_post import poststeward_cloud as cloud


class PairingResumeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="poststeward-pairing-resume-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = patch.dict(os.environ, {
            "XDG_CONFIG_HOME": str(self.root / "config"),
            "POSTSTEWARD_ORIGIN": "https://poststeward.example",
        })
        self.env.start()
        self.addCleanup(self.env.stop)

    def _paired(self, token="token-A", workspace="workspace-A", generation=7):
        cloud._write({
            "schema_version": 1,
            "installation_id": "installation-one",
            "runtime_token": token,
            "origin": "https://poststeward.example",
            "workspace": workspace,
            "authority_generation": generation,
        })

    def test_heartbeat_checks_authority_before_cache_write_or_renewal(self):
        self._paired()
        before = cloud.client_path().read_bytes()
        value = {"schemaVersion": 1, "workspace": "workspace-A", "installationId": "installation-one",
                 "executor": {"workspace": "workspace-A", "authorityGeneration": 7, "executorMode": "local",
                              "executorStatus": "active", "activeInstallationId": "installation-one"}}
        for invalid in ({"workspace": "wrong"}, {"authorityGeneration": 6}, {"authorityGeneration": True},
                        {"activeInstallationId": "other"}, {"executorStatus": "inactive"}):
            response = {**value, "executor": {**value["executor"], **invalid}}
            with patch.object(cloud, "_request", return_value=(200, response)) as request:
                with self.assertRaises(cloud.CloudError):
                    cloud.heartbeat()
                request.assert_called_once()
            self.assertEqual(cloud.client_path().read_bytes(), before)
        def response(method, path, **kwargs):
            if method == "GET":
                return 200, value
            self._paired("replaced", generation=9)
            return 200, {**value["executor"], "leaseExpiresAt": int(time.time()*1000)+900000}
        with patch.object(cloud, "_request", side_effect=response):
            with self.assertRaises(cloud.CloudError) as error:
                cloud.heartbeat()
        self.assertEqual(error.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertEqual(cloud._read()["runtime_token"], "replaced")

    def test_bindings_refresh_preserves_same_pairing_generation(self):
        self._paired()
        response = {"schemaVersion": 1, "installationId": "installation-one", "workspace": "workspace-A",
                    "executor": {"workspace": "workspace-A", "executorStatus": "active", "activeInstallationId": "installation-one", "authorityGeneration": 8, "executorMode": "local"}}
        with patch.object(cloud, "_request", return_value=(200, response)) as request:
            self.assertEqual(cloud.bindings(), response)
        self.assertEqual(request.call_args.kwargs["token"], "token-A")
        self.assertEqual(request.call_args.kwargs["request_origin"], "https://poststeward.example")
        self.assertEqual(cloud._read()["authority_generation"], 8)
        self.assertEqual(cloud._read()["runtime_token"], "token-A")

    def test_delayed_bindings_cannot_restore_logged_out_token(self):
        self._paired()
        def delayed(method, path, **kwargs):
            cloud.logout()
            return 200, {"installationId": "installation-one", "workspace": "workspace-A",
                         "executor": {"authorityGeneration": 7}}
        with patch.object(cloud, "_request", side_effect=delayed):
            with self.assertRaises(cloud.CloudError) as error:
                cloud.bindings()
        self.assertEqual(error.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertNotIn("runtime_token", cloud._read())
        self.assertNotIn("workspace", cloud._read())

    def test_delayed_bindings_cannot_contaminate_new_owner_pairing(self):
        self._paired()
        def delayed(method, path, **kwargs):
            self.assertEqual(kwargs["token"], "token-A")
            with cloud._pairing_start_lock():
                updated = cloud._read()
                updated.update(runtime_token="token-B", workspace="workspace-B",
                               authority_generation=12)
                cloud._write(updated)
            return 200, {"installationId": "installation-one", "workspace": "workspace-A",
                         "executor": {"authorityGeneration": 7}}
        with patch.object(cloud, "_request", side_effect=delayed):
            with self.assertRaises(cloud.CloudError) as error:
                cloud.bindings()
        self.assertEqual(error.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        state = cloud._read()
        self.assertEqual((state["runtime_token"], state["workspace"], state["authority_generation"]),
                         ("token-B", "workspace-B", 12))

    def test_bindings_rejects_wrong_cloud_installation_and_workspace(self):
        self._paired()
        for response, code in (
            ({"installationId": "other", "workspace": "workspace-A"}, "RUNTIME_PAIRING_IDENTITY_MISMATCH"),
            ({"installationId": "installation-one", "workspace": "other"}, "RUNTIME_BINDINGS_WORKSPACE_MISMATCH"),
        ):
            with self.subTest(code=code):
                with patch.object(cloud, "_request", return_value=(200, response)):
                    with self.assertRaises(cloud.CloudError) as error:
                        cloud.bindings()
                self.assertEqual(error.exception.code, code)
                self.assertEqual(cloud._read()["workspace"], "workspace-A")

    def test_concurrent_writes_use_distinct_atomic_staging_files(self):
        original = cloud.os.replace
        barrier = threading.Barrier(2)
        observed = []
        errors = []
        def held_replace(src, dst):
            observed.append(str(src))
            barrier.wait(timeout=5)
            return original(src, dst)
        def writer(label):
            try:
                cloud._write({"schema_version": 1, "label": label})
            except Exception as exc:
                errors.append(exc)
        with patch.object(cloud.os, "replace", side_effect=held_replace):
            threads = [threading.Thread(target=writer, args=(label,))
                       for label in ("first", "second")]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=7)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertFalse(errors, errors)
        self.assertEqual(len(set(observed)), 2)
        self.assertIn(cloud._read()["label"], ("first", "second"))
        self.assertFalse(list(cloud.client_path().parent.glob(".client.json.*.tmp")))

    def test_parallel_first_identity_is_single_locked_installation(self):
        barrier = threading.Barrier(5)
        results = []
        errors = []
        def identify():
            try:
                barrier.wait(timeout=5)
                results.append(cloud.installation_identity()["installation_id"])
            except Exception as exc:
                errors.append(exc)
        threads = [threading.Thread(target=identify) for _ in range(5)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=7)
        self.assertFalse(errors, errors)
        self.assertEqual(len(results), 5)
        self.assertEqual(len(set(results)), 1)
        self.assertEqual(cloud._read()["installation_id"], results[0])

    @staticmethod
    def started(pair="pair-one", code="ABC-123"):
        return {
            "schemaVersion": 1,
            "pairingId": pair,
            "pollToken": "secret-" + pair,
            "verificationUrl": "https://poststeward.example/owner/pair",
            "userCode": code,
            "expiresAt": int(time.time() * 1000) + 120_000,
            "pollAfterMs": 1000,
        }

    @staticmethod
    def approved(requested):
        return {
            "schemaVersion": 1, "status": "paired",
            "installationId": requested["installation_id"],
            "workspace": "owner-workspace",
            "runtimeToken": "owner-approved-runtime-token-12345",
            "tokenExpiresAt": int(time.time() * 1000) + 900_000,
            "executor": {"workspace": "owner-workspace", "executorStatus": "active", "authorityGeneration": 2, "executorMode": "hosted"},
        }

    def test_fresh_pairing_requires_created_and_unambiguous_schema(self):
        for status, version in ((200, 1), (202, 1), (201, None), (201, True),
                                (201, "1"), (201, 1.0), (201, 2)):
            with self.subTest(status=status, version=version):
                offer = self.started()
                if version is None:
                    del offer["schemaVersion"]
                else:
                    offer["schemaVersion"] = version
                output = io.StringIO()
                with patch.object(cloud, "_request", return_value=(status, offer)) as req, \
                        patch.object(cloud.webbrowser, "open") as browser, \
                        contextlib.redirect_stdout(output), self.assertRaises(cloud.CloudError) as caught:
                    cloud.onboard(wait=False)
                self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_INVALID_RESPONSE")
                req.assert_called_once()
                browser.assert_not_called()
                self.assertNotIn(offer["userCode"], output.getvalue())
                self.assertNotIn("pending_pairing", cloud._read())

    def test_ambiguous_binding_error_cannot_start_new_review(self):
        identity = cloud.installation_identity()
        cloud._write({**identity, "runtime_token": "retained", "workspace": "workspace"})
        original = cloud.client_path().read_bytes()
        for status, code in ((503, "RUNTIME_UNAUTHENTICATED"), (403, "RUNTIME_UNAUTHENTICATED"),
                             (401, "RUNTIME_PAIRING_EXPIRED"), (410, "RUNTIME_PAIRING_EXPIRED")):
            with self.subTest(status=status, code=code):
                failure = cloud.CloudError(code, "ambiguous", status)
                with patch.object(cloud, "_request", side_effect=failure) as req, \
                        self.assertRaises(cloud.CloudError) as caught:
                    cloud.onboard(no_open=True, wait=False)
                self.assertIs(caught.exception, failure)
                self.assertEqual([c.args[0] for c in req.call_args_list], ["GET"])
                self.assertEqual(cloud.client_path().read_bytes(), original)

    def test_exact_authentication_rejection_can_replace_pairing(self):
        identity = cloud.installation_identity()
        cloud._write({**identity, "runtime_token": "retained", "workspace": "workspace"})
        offer = self.started()
        with patch.object(cloud, "_request", side_effect=[
            cloud.CloudError("RUNTIME_UNAUTHENTICATED", "invalid", 401), (201, offer),
        ]) as req:
            self.assertEqual(cloud.onboard(no_open=True, wait=False), offer)
        self.assertEqual([c.args[0] for c in req.call_args_list], ["GET", "POST"])
        self.assertNotIn("token", req.call_args.kwargs)

    def test_stale_terminal_response_preserves_same_id_replacement(self):
        for changed in ("pollToken", "claim_token", "installation_id", "origin"):
            with self.subTest(changed=changed):
                cloud._write({"schema_version": 1})
                with patch.object(cloud, "_request", return_value=(201, self.started())):
                    cloud.onboard(no_open=True, wait=False)
                snapshots = []

                def replace_during_poll(method, path, **kwargs):
                    self.assertEqual(method, "GET")
                    with cloud._pairing_start_lock():
                        current = cloud._read()
                        pending = current["pending_pairing"]
                        target = pending["started"] if changed == "pollToken" else pending
                        target[changed] = "replaced-context"
                        cloud._write(current)
                        snapshots.append(cloud.client_path().read_bytes())
                    raise cloud.CloudError("RUNTIME_PAIRING_REVOKED", "revoked", 410)

                with patch.object(cloud, "_request", side_effect=replace_during_poll), \
                        self.assertRaises(cloud.CloudError) as caught:
                    cloud.onboard(no_open=True, wait=True)
                self.assertEqual(cloud.client_path().read_bytes(), snapshots[0])
                self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")

    def test_previously_saved_offer_without_schema_can_resume(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        saved = cloud._read()
        offer = saved["pending_pairing"]["started"]
        del offer["schemaVersion"]
        cloud._write(saved)
        with patch.object(cloud, "_request") as req:
            self.assertEqual(cloud.onboard(no_open=True, wait=False), offer)
        req.assert_not_called()
        self.assertEqual(cloud._read(), saved)

    def test_no_wait_restart_reuses_exact_pending_request_without_new_post(self):
        requests = []
        offered = self.started()
        with patch.object(cloud, "_request", side_effect=lambda method, path, **kwargs: (
            requests.append((method, path, kwargs)) or (201, offered)
        )), contextlib.redirect_stdout(io.StringIO()) as captured:
            self.assertEqual(cloud.onboard(no_open=True, wait=False), offered)
            self.assertEqual(cloud.onboard(no_open=True, wait=False), offered)
        self.assertEqual([x[0] for x in requests], ["POST"])
        self.assertNotIn(offered["pollToken"], captured.getvalue())
        persisted = cloud._read()["pending_pairing"]
        self.assertEqual(persisted["started"]["pairingId"], offered["pairingId"])
        self.assertEqual(persisted["installation_id"], cloud._read()["installation_id"])
        self.assertEqual(persisted["origin"], "https://poststeward.example")
        self.assertEqual(stat.S_IMODE(cloud.client_path().stat().st_mode), 0o600)

    def test_restart_can_obtain_explicit_approval_using_original_poll_token(self):
        offered = self.started()
        saved = []
        def first_request(method, path, **kwargs):
            self.assertEqual(method, "POST")
            return 201, offered
        with patch.object(cloud, "_request", side_effect=first_request):
            cloud.onboard(no_open=True, wait=False)
        original_installation = cloud._read()["installation_id"]
        def resumed_request(method, path, **kwargs):
            saved.append((method, path, kwargs))
            self.assertEqual(method, "GET", "resumption must not request another pairing")
            self.assertIn(offered["pairingId"], path)
            self.assertEqual(kwargs.get("token"), offered["pollToken"])
            return 200, self.approved({"installation_id": original_installation})
        with patch.object(cloud, "_request", side_effect=resumed_request), patch.object(
            cloud, "bindings", return_value={"workspace": "owner-workspace", "executor": {"executorMode": "hosted"}}
        ):
            accepted = cloud.onboard(no_open=True, wait=True)
        self.assertEqual(accepted["workspace"], "owner-workspace")
        self.assertEqual(len(saved), 1)
        persisted = cloud._read()
        self.assertEqual(persisted["runtime_token"], "owner-approved-runtime-token-12345")
        self.assertNotIn("pending_pairing", persisted)
        self.assertEqual(persisted["installation_id"], original_installation)

    def _stage_readback(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        approved = self.approved(cloud._read())
        verified = {k: approved[k] for k in ("schemaVersion", "workspace", "installationId", "executor")}
        return approved, verified

    def test_unverified_claim_never_prints_success_and_resumes_without_new_claim(self):
        approved, verified = self._stage_readback()
        output = io.StringIO()
        with patch.object(cloud, "_request", side_effect=[(200, approved), (200, {})]), contextlib.redirect_stdout(output):
            with self.assertRaises(cloud.CloudError):
                cloud.onboard(no_open=True)
        self.assertNotIn("Paired workspace:", output.getvalue())
        self.assertEqual(cloud._read()["runtime_token"], approved["runtimeToken"])
        self.assertNotIn("pending_pairing", cloud._read())
        with patch.object(cloud, "_request", return_value=(200, verified)) as request, contextlib.redirect_stdout(output):
            self.assertEqual(cloud.onboard(no_open=True), verified)
        self.assertEqual(request.call_count, 1)
        self.assertEqual(request.call_args.args, ("GET", "/api/runtime/bindings"))
        self.assertEqual(request.call_args.kwargs["token"], approved["runtimeToken"])
        self.assertIn("already paired", output.getvalue())
        self.assertNotIn(approved["runtimeToken"], output.getvalue())

    def test_claim_replaced_before_readback_cannot_use_replacement_or_report_success(self):
        approved, verified = self._stage_readback()
        write = cloud._write
        def replace_after_claim(record):
            write(record)
            if record.get("runtime_token") == approved["runtimeToken"]:
                write({**record, "runtime_token": "other-pairing"})
        output = io.StringIO()
        with patch.object(cloud, "_write", side_effect=replace_after_claim), contextlib.redirect_stdout(output), \
                patch.object(cloud, "_request", side_effect=[(200, approved), (200, verified)]) as request:
            with self.assertRaises(cloud.CloudError) as err:
                cloud.onboard(no_open=True)
        self.assertEqual(err.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertEqual(request.call_count, 1)
        self.assertNotIn("Paired workspace:", output.getvalue())
        self.assertEqual(cloud._read()["runtime_token"], "other-pairing")

    def test_retained_pairing_requires_saved_origin_and_credential_before_network(self):
        identity = cloud.installation_identity()
        claim = self.approved(identity)
        state = {**identity, "runtime_token": claim["runtimeToken"], "workspace": claim["workspace"]}
        for env, data in [
            ({"POSTSTEWARD_RUNTIME_TOKEN": "other-token"}, state),
            ({"POSTSTEWARD_ORIGIN": "https://other.example"}, state),
            ({}, {key: val for key, val in state.items() if key != "origin"}),
        ]:
            with self.subTest(changed=list(env) or ["missing origin"]):
                cloud._write(data)
                output = io.StringIO()
                with patch.dict(os.environ, env), patch.object(cloud, "_request", return_value=(200, claim)) as req, \
                        contextlib.redirect_stdout(output):
                    with self.assertRaises(cloud.CloudError) as err:
                        cloud.onboard(no_open=True)
                expected = ("ORIGIN_INVALID" if "origin" not in data else
                            "RUNTIME_PAIRING_ORIGIN_CHANGED" if "POSTSTEWARD_ORIGIN" in env else
                            "RUNTIME_PAIRING_CONTEXT_CHANGED")
                self.assertEqual(err.exception.code, expected)
                req.assert_not_called()
                self.assertNotIn("already paired", output.getvalue())
                self.assertEqual(cloud._read(), data)

    def test_retained_matching_override_and_normalised_origin_still_verify(self):
        identity = cloud.installation_identity()
        claim = self.approved(identity)
        cloud._write({**identity, "runtime_token": claim["runtimeToken"], "workspace": claim["workspace"]})
        reply = {k: claim[k] for k in ("schemaVersion", "workspace", "installationId", "executor")}
        with patch.dict(os.environ, {"POSTSTEWARD_RUNTIME_TOKEN": claim["runtimeToken"],
                                     "POSTSTEWARD_ORIGIN": identity["origin"] + "/"}), \
                patch.object(cloud, "_request", return_value=(200, reply)) as req, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cloud.onboard(no_open=True), reply)
        self.assertEqual(req.call_count, 1)
        self.assertEqual(req.call_args.kwargs["request_origin"], identity["origin"])

    def test_expired_pending_approval_requires_explicit_fresh_request(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        old = cloud._read()
        old["pending_pairing"]["started"]["expiresAt"] = 1
        cloud._write(old)
        next_started = self.started(pair="fresh-request", code="NEW-555")
        with patch.object(cloud, "_request", return_value=(201, next_started)) as request:
            self.assertEqual(cloud.onboard(no_open=True, wait=False), next_started)
            request.assert_called_once()
            self.assertEqual(request.call_args.args[0], "POST")
        self.assertEqual(cloud._read()["pending_pairing"]["started"]["pairingId"], "fresh-request")

    def test_different_installation_cannot_reuse_an_older_poll_token(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        altered = cloud._read()
        altered["installation_id"] = "second-installation"
        cloud._write(altered)
        with patch.object(cloud, "_request") as request:
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=False)
        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        request.assert_not_called()
        self.assertEqual(cloud._read(), altered)

    def test_invalid_saved_expiry_does_not_start_replacement_review(self):
        self._paired()
        for expiry in (False, None, 1.5, -1, 2**53, "1"):
            with self.subTest(expiry=expiry), patch.object(cloud, "_request") as request:
                state = {**cloud._read(), "token_expires_at": expiry}
                cloud._write(state)
                with self.assertRaises(cloud.CloudError) as caught:
                    cloud.onboard(no_open=True, wait=False)
                self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_EXPIRY_INVALID")
                request.assert_not_called()
                self.assertEqual(cloud._read(), state)

    def test_malformed_pending_evidence_survives_restart(self):
        for change in ({"claim_token": "short"}, {"claim_token": "z"*129},
                       {"claim_token": None}, {"claim_token": "ø"*64},
                       {"started": dict(self.started(), expiresAt=False)},
                       {"started": dict(self.started(), expiresAt=1, verificationUrl="https://elsewhere.example/")}):
            with self.subTest(keys=list(change)), patch.object(cloud, "_request") as request:
                state = cloud.installation_identity()
                state["pending_pairing"] = {"installation_id": state["installation_id"],
                    "origin": state["origin"], "started": self.started(), **change}
                cloud._write(state)
                with self.assertRaises(cloud.CloudError) as caught:
                    cloud.onboard(no_open=True, wait=False)
                self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CANDIDATE_INVALID"
                                 if "claim_token" in change else "RUNTIME_PAIRING_INVALID_RESPONSE")
                request.assert_not_called()
                self.assertEqual(cloud._read(), state)

    def test_relay_and_bindings_refuse_mixed_snapshots(self):
        self._paired()
        state = cloud._read()
        for operation in (cloud.bindings, lambda: cloud.relay({}), cloud._authority_context):
            with patch.object(cloud, "_request") as request, patch.object(
                cloud, "_read", side_effect=[state, dict(state, runtime_token="changed")]
            ):
                with self.assertRaises(cloud.CloudError) as caught:
                    operation()
                self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
                request.assert_not_called()

    def test_late_start_cannot_replace_intervening_pairing(self):
        state = cloud.installation_identity()
        changed = dict(state, runtime_token="other")
        def replace(*args, **kwargs):
            cloud._write(changed)
            return 201, self.started()
        with patch.object(cloud, "_request", side_effect=replace) as request:
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=False)
        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        request.assert_called_once()
        self.assertEqual(cloud._read(), changed)

    def test_self_fence_uncertain_when_local_state_changes_after_dispatch(self):
        self._paired()
        state = dict(cloud._read(), executor_mode="local")
        cloud._write(state)
        review = {k: state[k] for k in ("workspace", "installation_id", "authority_generation")}
        def respond(method, path, **kwargs):
            if method == "GET":
                return 200, {"schemaVersion": 1, "workspace": state["workspace"],
                    "installationId": state["installation_id"], "executor": {
                        "workspace": state["workspace"], "executorMode": "local",
                        "executorStatus": "active", "authorityGeneration": 7,
                        "activeInstallationId": state["installation_id"]}}
            cloud._write(dict(state, authority_generation=9))
            return 200, {"workspace": state["workspace"], "executorMode": "local",
                         "executorStatus": "inactive", "authorityGeneration": 8,
                         "activeInstallationId": state["installation_id"]}
        with patch.object(cloud, "_request", side_effect=respond) as request:
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.deactivate_executor_fence("stop", expected_fence=review)
        self.assertEqual(caught.exception.code, "RUNTIME_EXECUTOR_FENCE_ACK_CONTEXT_CHANGED")
        self.assertEqual(request.call_count, 2)
        self.assertEqual(cloud._read()["authority_generation"], 9)

    def test_revoked_pending_approval_blocks_without_automatic_reissue(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        with patch.object(cloud, "_request", side_effect=cloud.CloudError(
            "RUNTIME_PAIRING_REVOKED", "no longer valid", 410
        )) as request:
            with self.assertRaises(cloud.CloudError) as error:
                cloud.onboard(no_open=True, wait=True)
            self.assertEqual(error.exception.status, 410)
            self.assertEqual(request.call_count, 1)
            self.assertEqual(request.call_args.args[0], "GET")
        self.assertNotIn("pending_pairing", cloud._read())

    def test_logout_abandons_pending_approval(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        cloud.logout()
        self.assertNotIn("pending_pairing", cloud._read())


    def test_real_subprocess_exit_preserves_one_owner_request_for_resume(self):
        child = """
import time
from unittest.mock import patch
from ocpf_post import poststeward_cloud as cloud
offered = {
    'schemaVersion': 1,
    'pairingId': 'process-pair',
    'pollToken': 'process-poll-secret',
    'verificationUrl': 'https://poststeward.example/app',
    'userCode': 'PROCESS-23',
    'expiresAt': int(time.time()*1000)+120000,
}
with patch.object(cloud, '_request', return_value=(201, offered)):
    cloud.onboard(no_open=True, wait=False)
"""
        env = os.environ.copy()
        env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1] / "src") + os.pathsep + env.get("PYTHONPATH", "")
        run = subprocess.run([sys.executable, "-c", child], env=env, capture_output=True, text=True, timeout=15)
        self.assertEqual(run.returncode, 0, run.stderr)
        persisted = cloud._read()
        self.assertEqual(persisted["pending_pairing"]["started"]["pairingId"], "process-pair")
        identity = persisted["installation_id"]

        def resumed(method, path, **kwargs):
            self.assertEqual(method, "GET")
            self.assertEqual(kwargs.get("token"), "process-poll-secret")
            self.assertIn("process-pair", path)
            return 200, self.approved({"installation_id": identity})
        with patch.object(cloud, "_request", side_effect=resumed) as request, patch.object(
            cloud, "bindings", return_value={"workspace": "owner-workspace"}
        ):
            cloud.onboard(no_open=True, wait=True)
            request.assert_called_once()
        self.assertEqual(cloud._read()["runtime_token"], "owner-approved-runtime-token-12345")
        self.assertNotIn("pending_pairing", cloud._read())

    def test_mismatched_owner_approval_does_not_install_runtime_token(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        wrong = self.approved({"installation_id": "a-different-installation"})
        with patch.object(cloud, "_request", return_value=(200, wrong)):
            with self.assertRaises(cloud.CloudError) as error:
                cloud.onboard(no_open=True, wait=True)
        self.assertEqual(error.exception.code, "RUNTIME_PAIRING_IDENTITY_MISMATCH")
        self.assertNotIn("runtime_token", cloud._read())
        self.assertIn("pending_pairing", cloud._read())

    def test_untrusted_approval_origin_is_rejected_before_storage_or_browser(self):
        offered = self.started()
        offered["verificationUrl"] = "https://impostor.example/pair"
        with patch.object(cloud, "_request", return_value=(201, offered)), patch.object(
            cloud.webbrowser, "open"
        ) as browser:
            with self.assertRaises(cloud.CloudError) as error:
                cloud.onboard(wait=False)
        self.assertEqual(error.exception.code, "RUNTIME_PAIRING_INVALID_RESPONSE")
        browser.assert_not_called()
        self.assertNotIn("pending_pairing", cloud._read())

    def test_untrusted_poll_delay_is_bounded_without_losing_owner_approval(self):
        offered = self.started()
        offered["pollAfterMs"] = 86_400_000
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        identity = cloud._read()["installation_id"]
        with patch.object(cloud, "_request", side_effect=[
            (202, {"schemaVersion": 1, "status": "pending"}),
            (200, self.approved({"installation_id": identity})),
        ]) as request, patch.object(cloud.time, "sleep") as sleep, patch.object(
            cloud, "bindings", return_value={"workspace": "owner-workspace"}
        ):
            cloud.onboard(no_open=True, wait=True)
        self.assertEqual(request.call_count, 2)
        sleep.assert_called_once_with(10)


    def test_simultaneous_cli_starts_claim_one_pairing_request(self):
        """Cross-process start is serialised; the second reuses durable state."""
        child = """
import os,time
from unittest.mock import patch
from ocpf_post import poststeward_cloud as cloud
offered = {
    'schemaVersion': 1,
    'pairingId': 'concurrent-pair',
    'pollToken': 'concurrent-secret',
    'verificationUrl': 'https://poststeward.example/app',
    'userCode': 'ONE-CODE',
    'expiresAt': int(time.time()*1000)+120000,
}
def request(method, path, **kwargs):
    if method != 'POST':
        raise AssertionError('unexpected effect')
    with open(os.environ['TEST_POSTS_LOG'], 'a', encoding='utf-8') as handle:
        handle.write('POST' + chr(10))
    time.sleep(0.35)
    return 201, offered
with patch.object(cloud, '_request', side_effect=request):
    cloud.onboard(no_open=True, wait=False)
"""
        log = self.root / "posts.log"
        env = os.environ.copy()
        env["TEST_POSTS_LOG"] = str(log)
        env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1] / "src") + os.pathsep + env.get("PYTHONPATH", "")
        processes = [
            subprocess.Popen([sys.executable, "-c", child], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            for _ in range(2)
        ]
        for process in processes:
            stdout, stderr = process.communicate(timeout=25)
            self.assertEqual(process.returncode, 0, stderr + stdout)
        self.assertEqual(log.read_text(encoding="utf-8").splitlines(), ["POST"])
        self.assertEqual(cloud._read()["pending_pairing"]["started"]["pairingId"], "concurrent-pair")
        self.assertNotIn("runtime_token", cloud._read())


    def test_logout_during_remote_approval_cannot_resurrect_runtime_token(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        installation = cloud._read()["installation_id"]

        def revoked_during_poll(method, path, **kwargs):
            self.assertEqual(method, "GET")
            cloud.logout()  # Simulate owner revoking the local pending request.
            return 200, self.approved({"installation_id": installation})

        with patch.object(cloud, "_request", side_effect=revoked_during_poll):
            with self.assertRaises(cloud.CloudError) as error:
                cloud.onboard(no_open=True, wait=True)
        self.assertEqual(error.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertNotIn("runtime_token", cloud._read())
        self.assertNotIn("pending_pairing", cloud._read())

    def test_ack_lost_after_cloud_consumes_pairing_is_recovered_from_private_candidate(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        installation = cloud._read()["installation_id"]
        attempted = []
        expected_candidate = None

        def interrupted_claim(method, path, **kwargs):
            nonlocal expected_candidate
            self.assertEqual(method, "GET")
            candidate = kwargs.get("runtime_candidate")
            self.assertIsInstance(candidate, str)
            self.assertGreaterEqual(len(candidate), 64)
            attempted.append(candidate)
            if expected_candidate is None:
                expected_candidate = candidate
                raise cloud.CloudError("NETWORK_ERROR", "Response lost after Cloud committed")
            self.assertEqual(candidate, expected_candidate, "resume must retain exact token")
            return 200, {
                "schemaVersion": 1, "status": "paired",
                "candidateAccepted": True,
                "installationId": installation,
                "workspace": "owner-workspace",
                "tokenExpiresAt": int(time.time() * 1000) + 900_000,
                "executor": {"workspace": "owner-workspace", "executorStatus": "active", "executorMode": "hosted", "authorityGeneration": 1},
            }

        with patch.object(cloud, "_request", side_effect=interrupted_claim), patch.object(
            cloud.time, "sleep"
        ), patch.object(cloud, "bindings", return_value={"workspace": "owner-workspace"}):
            result = cloud.onboard(no_open=True, wait=True)
        self.assertEqual(result["workspace"], "owner-workspace")
        self.assertEqual(len(attempted), 2)
        self.assertEqual(cloud._read()["runtime_token"], expected_candidate)
        self.assertNotIn("pending_pairing", cloud._read())

    def test_claimed_pairing_recovers_after_owner_code_expired_without_new_post(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        saved = cloud._read()
        identity = saved["installation_id"]
        original_candidate = saved["pending_pairing"]["claim_token"]
        saved["pending_pairing"]["started"]["expiresAt"] = int(time.time() * 1000) - 2_000
        cloud._write(saved)

        def recovered(method, path, **kwargs):
            self.assertEqual(method, "GET", "must not create a new approval")
            self.assertEqual(kwargs["runtime_candidate"], original_candidate)
            return 200, {
                "schemaVersion": 1, "status": "paired",
                "candidateAccepted": True,
                "installationId": identity,
                "workspace": "owner-workspace",
                "tokenExpiresAt": int(time.time() * 1000) + 600_000,
                "executor": {"workspace": "owner-workspace", "executorStatus": "active", "executorMode": "hosted", "authorityGeneration": 1},
            }
        with patch.object(cloud, "_request", side_effect=recovered) as request, patch.object(
            cloud, "bindings", return_value={"workspace": "owner-workspace"}
        ), patch.object(cloud.webbrowser, "open") as browser:
            cloud.onboard(no_open=False, wait=True)
        self.assertEqual(request.call_count, 1)
        browser.assert_not_called()
        self.assertEqual(cloud._read()["runtime_token"], original_candidate)

    def test_offline_claim_recovery_retains_original_provenance_without_new_post(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        saved = cloud._read()
        saved["pending_pairing"]["started"]["expiresAt"] = int(time.time() * 1000) - 1_000
        cloud._write(saved)
        with patch.object(
            cloud, "_request", side_effect=cloud.CloudError("NETWORK_ERROR", "offline")
        ) as request, patch.object(cloud.time, "sleep") as sleep:
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=True)
        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_RECOVERY_UNVERIFIED")
        self.assertEqual(request.call_count, 1)
        self.assertEqual(request.call_args.args[0], "GET")
        sleep.assert_not_called()
        self.assertEqual(cloud._read()["pending_pairing"], saved["pending_pairing"])

    def test_claim_race_must_retry_original_candidate_without_new_owner_request(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        original = cloud._read()["pending_pairing"]["claim_token"]
        installation = cloud._read()["installation_id"]
        requests = []

        def contested_get(method, path, **kwargs):
            self.assertEqual(method, "GET", "No new owner pairing may be issued")
            self.assertEqual(kwargs.get("runtime_candidate"), original)
            requests.append(method)
            if len(requests) == 1:
                raise cloud.CloudError(
                    "RUNTIME_PAIRING_RACE", "Concurrent claim committed remotely", 409
                )
            return 200, {
                "schemaVersion": 1, "status": "paired",
                "candidateAccepted": True,
                "installationId": installation,
                "workspace": "owner-workspace",
                "tokenExpiresAt": int(time.time() * 1000) + 900_000,
                "executor": {"workspace": "owner-workspace", "executorStatus": "active", "executorMode": "hosted", "authorityGeneration": 1},
            }

        with patch.object(cloud, "_request", side_effect=contested_get), patch.object(
            cloud.time, "sleep"
        ) as sleep, patch.object(cloud, "bindings", return_value={"workspace": "owner-workspace"}):
            result = cloud.onboard(no_open=True, wait=True)
        self.assertEqual(result["workspace"], "owner-workspace")
        self.assertEqual(requests, ["GET", "GET"])
        self.assertEqual(sleep.call_count, 1)
        self.assertEqual(cloud._read()["runtime_token"], original)
        self.assertNotIn("pending_pairing", cloud._read())

    def test_expired_claim_race_keeps_private_candidate_for_read_only_recovery(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        original = cloud._read()
        candidate = original["pending_pairing"]["claim_token"]
        original["pending_pairing"]["started"]["expiresAt"] = int(time.time() * 1000) - 1_000
        cloud._write(original)

        with patch.object(cloud, "_request", side_effect=cloud.CloudError(
            "RUNTIME_PAIRING_RACE", "Competing claim in-flight", 409
        )) as request:
            with self.assertRaises(cloud.CloudError) as failure:
                cloud.onboard(no_open=True, wait=True)
        self.assertEqual(failure.exception.code, "RUNTIME_PAIRING_RECOVERY_UNVERIFIED")
        request.assert_called_once()
        self.assertEqual(request.call_args.args[0], "GET")
        self.assertEqual(cloud._read()["pending_pairing"]["claim_token"], candidate)
        self.assertNotIn("runtime_token", cloud._read())

    def test_parallel_claim_race_cannot_consume_private_recovery_before_ack(self):
        import threading
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        identity = cloud._read()["installation_id"]
        original = cloud._read()["pending_pairing"]["claim_token"]
        first_remote_committed = threading.Event()
        unblock_first_ack = threading.Event()
        poll_lock = threading.Lock()
        calls = []
        outcomes = {}

        def contested_get(method, path, **kwargs):
            self.assertEqual(method, "GET")
            self.assertEqual(kwargs.get("runtime_candidate"), original)
            with poll_lock:
                calls.append(method)
                index = len(calls)
            if index == 1:
                first_remote_committed.set()
                self.assertTrue(unblock_first_ack.wait(8), "First acknowledgement blocked")
            elif index == 2:
                raise cloud.CloudError(
                    "RUNTIME_PAIRING_RACE", "Other waiter committed remotely", 409
                )
            return 200, {
                "schemaVersion": 1, "status": "paired",
                "candidateAccepted": True,
                "installationId": identity,
                "workspace": "owner-workspace",
                "tokenExpiresAt": int(time.time() * 1000) + 900_000,
                "executor": {"workspace": "owner-workspace", "executorStatus": "active", "executorMode": "hosted", "authorityGeneration": 1},
            }

        def waiter(name):
            try:
                cloud.onboard(no_open=True, wait=True)
                outcomes[name] = "paired"
            except cloud.CloudError as exc:
                outcomes[name] = exc.code

        with patch.object(cloud, "_request", side_effect=contested_get), patch.object(
            cloud.time, "sleep"
        ), patch.object(cloud, "bindings", return_value={"workspace": "owner-workspace"}):
            first = threading.Thread(target=waiter, args=("first",), daemon=True)
            second = threading.Thread(target=waiter, args=("second",), daemon=True)
            first.start()
            self.assertTrue(first_remote_committed.wait(8))
            second.start()
            second.join(8)
            self.assertFalse(second.is_alive(), "Second waiter must finish promptly")
            unblock_first_ack.set()
            first.join(8)
            self.assertFalse(first.is_alive(), "First waiter must finish promptly")
        self.assertEqual(outcomes["second"], "paired", outcomes)
        self.assertIn(outcomes["first"], ("paired", "RUNTIME_PAIRING_CONTEXT_CHANGED"))
        self.assertEqual(cloud._read()["runtime_token"], original)
        self.assertNotIn("pending_pairing", cloud._read())

    def test_bounded_claim_race_retry_preserves_exact_provenance(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        candidate = cloud._read()["pending_pairing"]["claim_token"]
        with patch.object(cloud, "_request", side_effect=cloud.CloudError(
            "RUNTIME_PAIRING_RACE", "Concurrent D1 claim raced", 409
        )) as requests, patch.object(cloud.time, "sleep") as sleep:
            with self.assertRaises(cloud.CloudError) as failure:
                cloud.onboard(no_open=True, wait=True)
        self.assertEqual(failure.exception.code, "RUNTIME_PAIRING_RECOVERY_UNVERIFIED")
        self.assertEqual(requests.call_count, 3, "Transient claim retries must be bounded")
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(cloud._read()["pending_pairing"]["claim_token"], candidate)
        self.assertNotIn("runtime_token", cloud._read())

    def test_proven_consumed_pairing_still_retires_invalid_candidate(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        with patch.object(cloud, "_request", side_effect=cloud.CloudError(
            "RUNTIME_PAIRING_ALREADY_CONSUMED", "Claim no longer matches active installation", 409
        )):
            with self.assertRaises(cloud.CloudError) as failure:
                cloud.onboard(no_open=True, wait=True)
        self.assertEqual(failure.exception.code, "RUNTIME_PAIRING_ALREADY_CONSUMED")
        self.assertNotIn("pending_pairing", cloud._read())
        self.assertNotIn("runtime_token", cloud._read())

    def test_old_poll_failure_does_not_delete_newer_approval_request(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        replacement = self.started(pair="new-pair-after-revocation")

        def changed_during_poll(method, path, **kwargs):
            self.assertEqual(method, "GET")
            current = cloud._read()
            current["pending_pairing"]["started"] = replacement
            cloud._write(current)
            raise cloud.CloudError("RUNTIME_PAIRING_REVOKED", "old approval revoked", 410)

        with patch.object(cloud, "_request", side_effect=changed_during_poll):
            with self.assertRaises(cloud.CloudError):
                cloud.onboard(no_open=True, wait=True)
        self.assertEqual(cloud._read()["pending_pairing"]["started"]["pairingId"], replacement["pairingId"])
        self.assertNotIn("runtime_token", cloud._read())

    def test_origin_replacement_between_polls_stops_original_claim(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        original = cloud._read()
        candidate = original["pending_pairing"]["claim_token"]
        waits = []

        def replace_origin(_seconds):
            waits.append(True)
            self.assertEqual(len(waits), 1, "Changed authority must not be retried")
            with cloud._pairing_start_lock():
                value = cloud._read()
                value["origin"] = "https://replacement.example"
                value["pending_pairing"]["origin"] = "https://replacement.example"
                cloud._write(value)

        # Clear the explicit test origin so this exercises client.json changes.
        with patch.dict(os.environ, {"POSTSTEWARD_ORIGIN": ""}), patch.object(
            cloud, "_request", side_effect=[
                (202, {"schemaVersion": 1, "status": "pending"}),
                AssertionError("Old waiter issued another request after origin replacement"),
            ]
        ) as request, patch.object(cloud.time, "sleep", side_effect=replace_origin):
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=True)

        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertEqual(request.call_count, 1)
        self.assertEqual(
            request.call_args.kwargs["request_origin"],
            "https://poststeward.example",
        )
        saved = cloud._read()
        self.assertEqual(saved["origin"], "https://replacement.example")
        self.assertEqual(saved["pending_pairing"]["claim_token"], candidate)
        self.assertNotIn("runtime_token", saved)

    def test_poll_transport_pins_origin_after_context_preflight(self):
        offered = self.started()
        with patch.object(cloud, "_request", return_value=(201, offered)):
            cloud.onboard(no_open=True, wait=False)
        original = cloud._read()
        candidate = original["pending_pairing"]["claim_token"]
        approved = self.approved(original)
        approved.pop("runtimeToken")
        approved["candidateAccepted"] = True
        real_request = cloud._request
        observed = []

        def intercepted_urlopen(request, timeout):
            observed.append({
                "url": request.full_url,
                "poll_token": request.get_header("Authorization"),
                "candidate": request.get_header("X-poststeward-runtime-candidate"),
            })
            response = io.BytesIO(json.dumps(approved).encode("utf-8"))
            from email.message import Message
            response.headers = Message()
            response.status = 200
            return response

        def change_origin_immediately_before_transport(method, path, **kwargs):
            # Race after the preflight, before the real Request is constructed.
            with cloud._pairing_start_lock():
                value = cloud._read()
                value["origin"] = "https://replacement.example"
                cloud._write(value)
            return real_request(method, path, **kwargs)

        with patch.dict(os.environ, {"POSTSTEWARD_ORIGIN": ""}), patch.object(
            cloud, "_request",
            side_effect=change_origin_immediately_before_transport,
        ), patch.object(
            cloud.urllib.request.OpenerDirector, "open", side_effect=intercepted_urlopen
        ):
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=True)

        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertEqual(len(observed), 1)
        self.assertTrue(observed[0]["url"].startswith(
            "https://poststeward.example/api/runtime/pairing/status?"
        ), observed)
        self.assertEqual(observed[0]["poll_token"], "Bearer " + offered["pollToken"])
        self.assertEqual(observed[0]["candidate"], candidate)
        saved = cloud._read()
        self.assertEqual(saved["origin"], "https://replacement.example")
        self.assertEqual(saved["pending_pairing"]["claim_token"], candidate)
        self.assertNotIn("runtime_token", saved)

    def test_logout_while_waiting_prevents_another_claim_request(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        waits = []

        def logout_during_wait(_seconds):
            waits.append(True)
            self.assertEqual(len(waits), 1, "Revoked authority must not be retried")
            cloud.logout()

        with patch.object(cloud, "_request", side_effect=[
            (202, {"schemaVersion": 1, "status": "pending"}),
            AssertionError("Logged-out waiter issued another claim request"),
        ]) as request, patch.object(
            cloud.time, "sleep", side_effect=logout_during_wait
        ):
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=True)

        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertEqual(request.call_count, 1)
        self.assertNotIn("pending_pairing", cloud._read())
        self.assertNotIn("runtime_token", cloud._read())

    def test_replaced_candidate_prevents_network_retry(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        original_candidate = cloud._read()["pending_pairing"]["claim_token"]
        replacement_candidate = "R" * 64
        waits = []

        def replace_candidate_during_wait(_seconds):
            waits.append(True)
            self.assertEqual(len(waits), 1, "Replaced candidate must not be retried")
            with cloud._pairing_start_lock():
                value = cloud._read()
                value["pending_pairing"]["claim_token"] = replacement_candidate
                cloud._write(value)

        with patch.object(cloud, "_request", side_effect=[
            cloud.CloudError("NETWORK_ERROR", "Synthetic acknowledgement loss"),
            AssertionError("Old waiter retried with a replaced candidate"),
        ]) as request, patch.object(
            cloud.time, "sleep", side_effect=replace_candidate_during_wait
        ):
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=True)

        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertEqual(request.call_count, 1)
        self.assertEqual(
            request.call_args.kwargs["runtime_candidate"], original_candidate
        )
        self.assertEqual(
            cloud._read()["pending_pairing"]["claim_token"], replacement_candidate
        )
        self.assertNotIn("runtime_token", cloud._read())

    def test_candidate_replaced_during_response_cannot_install_old_token(self):
        with patch.object(cloud, "_request", return_value=(201, self.started())):
            cloud.onboard(no_open=True, wait=False)
        original = cloud._read()
        original_candidate = original["pending_pairing"]["claim_token"]
        replacement_candidate = "R" * 64
        approved = self.approved(original)
        approved.pop("runtimeToken")
        approved["candidateAccepted"] = True

        def replace_candidate_before_ack(method, path, **kwargs):
            self.assertEqual(method, "GET")
            self.assertEqual(kwargs["runtime_candidate"], original_candidate)
            with cloud._pairing_start_lock():
                value = cloud._read()
                value["pending_pairing"]["claim_token"] = replacement_candidate
                cloud._write(value)
            return 200, approved

        with patch.object(
            cloud, "_request", side_effect=replace_candidate_before_ack
        ) as request, patch.object(
            cloud, "bindings",
            side_effect=AssertionError("Stale acknowledgement reached bindings"),
        ):
            with self.assertRaises(cloud.CloudError) as caught:
                cloud.onboard(no_open=True, wait=True)

        self.assertEqual(caught.exception.code, "RUNTIME_PAIRING_CONTEXT_CHANGED")
        self.assertEqual(request.call_count, 1)
        self.assertEqual(
            cloud._read()["pending_pairing"]["claim_token"], replacement_candidate
        )
        self.assertNotIn("runtime_token", cloud._read())


if __name__ == "__main__":
    unittest.main()
