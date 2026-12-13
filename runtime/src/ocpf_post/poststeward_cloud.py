"""PostSteward cloud coordination for the embedded local runtime.

Provider credentials never enter this module. The local runtime stores only its
installation identity and the scoped runtime token returned after explicit owner
pairing.
"""
from __future__ import annotations

import contextlib
import http.client
import json
import os
from pathlib import Path
import platform
import secrets
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser
from typing import Any

DEFAULT_ORIGIN = "https://app.poststeward.com"


class CloudError(RuntimeError):
    def __init__(self, code: str, message: str, status: int = 1) -> None:
        super().__init__(message)
        self.code = code
        self.status = status


def _config_home() -> Path:
    return Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config")).expanduser()


def client_path() -> Path:
    return _config_home() / "poststeward" / "client.json"


def _read() -> dict[str, Any]:
    path = client_path()
    if not path.exists():
        return {"schema_version": 1}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CloudError("CLIENT_CONFIG_INVALID", f"Cannot read PostSteward client state: {exc}") from exc
    if not isinstance(value, dict) or value.get("schema_version") != 1:
        raise CloudError("CLIENT_CONFIG_INVALID", "Unsupported PostSteward client state.")
    return value


def _write(value: dict[str, Any]) -> None:
    """Persist private client state using a unique, atomic staging file."""
    path = client_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.parent.chmod(0o700)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    tmp = Path(name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(value, handle, sort_keys=True, separators=(",", ":"))
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
        path.chmod(0o600)
        dir_fd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        tmp.unlink(missing_ok=True)


def _normalised_origin(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise CloudError("ORIGIN_INVALID", "PostSteward origin must be an HTTPS origin.", 3)
    try:
        parsed = urllib.parse.urlsplit(value.strip().rstrip("/"))
        # Access port as well: malformed ports must fail before dispatch.
        parsed.port
    except ValueError as exc:
        raise CloudError("ORIGIN_INVALID", "PostSteward origin is malformed.", 3) from exc
    if parsed.scheme != "https" or not parsed.netloc or not parsed.hostname or parsed.username or parsed.password:
        raise CloudError("ORIGIN_INVALID", "PostSteward origin must be an HTTPS origin.", 3)
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, "", "", ""))


def _origin_from_state(state: dict[str, Any]) -> str:
    selected = _normalised_origin(os.environ.get("POSTSTEWARD_ORIGIN") or state.get("origin") or DEFAULT_ORIGIN)
    # A paired configuration is an authority boundary. An origin override must
    # not send its saved bearer elsewhere or rebind its cached authority, even
    # when a separate environment token is supplied. Explicit logout/review
    # is required to change the origin of an established pairing.
    if state.get("runtime_token"):
        saved = _normalised_origin(state.get("origin"))
        if selected != saved:
            raise CloudError("RUNTIME_PAIRING_ORIGIN_CHANGED", "The selected Cloud origin differs from the saved pairing; restore its origin or explicitly re-pair.", 3)
    return selected


def origin() -> str:
    return _origin_from_state(_read())


def _read_bounded_response(response: Any) -> bytes:
    """Require complete HTTP framing before trusting a response or error receipt."""
    limit = 512 * 1024
    headers = response.headers
    lengths = headers.get_all("Content-Length", [])
    transfers = headers.get_all("Transfer-Encoding", [])
    # Fail closed on ambiguous framing rather than accepting whichever
    # declaration the standard-library parser happened to select.
    if (len(lengths) > 1 or any(not x.strip().isascii() or not x.strip().isdecimal() for x in lengths)
            or len(transfers) > 1
            or (transfers and (lengths or transfers[0].strip().lower() != "chunked"))):
        raise CloudError("RESPONSE_FRAMING_INVALID", "PostSteward response framing was ambiguous or unsupported; reconcile before retry.", 3)
    try:
        raw = response.read(limit + 1)
    except (http.client.HTTPException, OSError) as exc:
        raise CloudError("RESPONSE_INCOMPLETE", "PostSteward response was interrupted; request outcome is not established. Reconcile before retry.", 3) from exc
    if len(raw) > limit:
        raise CloudError("RESPONSE_TOO_LARGE", "PostSteward response exceeds its bounded size; reconcile before retry.", 3)
    # http.client's sized read can return a complete-looking JSON prefix at EOF
    # even when bytes remain in the declared Content-Length. Unlike an unbounded
    # read, it need not raise IncompleteRead in that case.
    remaining = getattr(response, "length", None)
    if type(remaining) is int and remaining > 0:
        raise CloudError("RESPONSE_INCOMPLETE", "PostSteward response framing was incomplete; request outcome is not established. Reconcile before retry.", 3)
    return raw


class _DuplicateResponseKey(ValueError):
    pass


def _unique_response_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    value: dict[str, Any] = {}
    for key, item in pairs:
        if key in value:
            raise _DuplicateResponseKey("duplicate JSON response key")
        value[key] = item
    return value


def _request(
    method: str,
    path: str,
    *,
    payload: dict[str, Any] | None = None,
    token: str | None = None,
    timeout: float = 30,
    runtime_candidate: str | None = None,
    request_origin: str | None = None,
) -> tuple[int, dict[str, Any]]:
    headers = {
        "Accept": "application/json",
        "User-Agent": "poststeward-local-runtime",
    }
    body = None
    if payload is not None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if runtime_candidate:
        headers["X-PostSteward-Runtime-Candidate"] = runtime_candidate
    request = urllib.request.Request((request_origin or origin()) + path, data=body, headers=headers, method=method)
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            fp.close()
            raise CloudError("REDIRECT_REFUSED", "PostSteward API redirect refused.", code)
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=timeout) as response:
            raw = _read_bounded_response(response)
            try:
                value = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_response_object) if raw else {}
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError) as exc:
                raise CloudError("RESPONSE_INVALID", "PostSteward returned invalid JSON; reconcile before retry.", 3) from exc
            if not isinstance(value, dict):
                raise CloudError("RESPONSE_INVALID", "PostSteward returned non-object JSON.")
            return response.status, value
    except urllib.error.HTTPError as exc:
        if 300 <= exc.code < 400:
            exc.close()
            raise CloudError("REDIRECT_REFUSED", "PostSteward API redirect refused.", exc.code) from exc
        try:
            raw = _read_bounded_response(exc)
        finally:
            exc.close()
        try:
            value = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_response_object)
            error = value.get("error") if isinstance(value, dict) else {}
            code = str((error or {}).get("code") or f"HTTP_{exc.code}")
            message = str((error or {}).get("message") or f"PostSteward returned HTTP {exc.code}.")
        except _DuplicateResponseKey as invalid:
            raise CloudError("RESPONSE_INVALID", "PostSteward returned ambiguous JSON error evidence; reconcile before retry.", 3) from invalid
        except Exception:
            code = f"HTTP_{exc.code}"
            message = f"PostSteward returned HTTP {exc.code}."
        raise CloudError(code, message, exc.code) from exc
    except urllib.error.URLError as exc:
        raise CloudError("NETWORK_ERROR", f"Could not reach PostSteward: {exc.reason}; request outcome is not established. Reconcile before retry.") from exc
    except (http.client.HTTPException, OSError) as exc:
        raise CloudError("RESPONSE_INCOMPLETE", "PostSteward connection failed before a verified response; request outcome is not established. Reconcile before retry.", 3) from exc


def _runtime_version() -> str:
    from ocpf_post import __version__

    return __version__


def _source_revision() -> str | None:
    root = os.environ.get("POSTSTEWARD_RUNTIME_ROOT")
    if not root:
        return None
    path = Path(root) / "POSTSTEWARD_RUNTIME_PROVENANCE.json"
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    candidate = value.get("source_revision")
    return str(candidate) if candidate else None


def installation_identity() -> dict[str, Any]:
    # Share the pairing lock with first-use identity creation, across processes.
    with _pairing_start_lock():
        value = _read()
        installation = value.get("installation_id")
        if not isinstance(installation, str):
            installation = str(uuid.uuid4())
            value.update(
                {
                    "schema_version": 1,
                    "installation_id": installation,
                    "label": socket.gethostname()[:120] or "PostSteward runtime",
                    "platform": f"{platform.system()} {platform.release()} {platform.machine()}"[:160],
                    "origin": origin(),
                }
            )
            _write(value)
        return value


def _runtime_token_from_state(value: dict[str, Any]) -> str:
    token = str(os.environ.get("POSTSTEWARD_RUNTIME_TOKEN") or value.get("runtime_token") or "").strip()
    if not token:
        raise CloudError(
            "RUNTIME_PAIRING_REQUIRED",
            "This PostSteward runtime is not paired. Run 'poststeward onboard'.",
            3,
        )
    if not os.environ.get('POSTSTEWARD_RUNTIME_TOKEN') and 'token_expires_at' in value:
        expiry = value['token_expires_at']
        # The Cloud issues integer millisecond timestamps. Malformed saved
        # metadata is neither valid authority nor evidence of genuine expiry
        # permitting a replacement owner review. Preserve absent legacy metadata
        # and the explicit process-token override as separate compatibility paths.
        if type(expiry) is not int or not 0 <= expiry <= 9007199254740991:
            raise CloudError("RUNTIME_PAIRING_EXPIRY_INVALID",
                "Saved pairing expiry is invalid; reconcile the original pairing before continuing.", 3)
        if expiry <= time.time() * 1000:
            raise CloudError('RUNTIME_PAIRING_EXPIRED',
                "This machine's pairing token expired. Run 'poststeward onboard' and obtain fresh owner approval; publishing remains fenced.", 3)
    return token


def runtime_token() -> str:
    return _runtime_token_from_state(_read())


def runtime_context() -> dict[str, Any]:
    value = _read()
    return {
        "origin": origin(),
        "installation_id": value.get("installation_id"),
        "workspace": value.get("workspace"),
        "token_expires_at": value.get("token_expires_at"),
        "authority_generation": value.get("authority_generation"),
    }


def _authority_context() -> tuple[Any, ...]:
    with _pairing_start_lock():
        data = _read()
        context = (_origin_from_state(data), _runtime_token_from_state(data), *(data.get(k) for k in (
            "installation_id", "workspace", "authority_generation", "executor_mode",
            "token_expires_at", "runtime_token", "pending_pairing", "origin"
        )))
        if _read() != data:
            raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Pairing changed during executor proof.", 3)
        return context


def _unchanged(context: tuple[Any, ...]) -> None:
    if context != _authority_context():
        raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Local authority changed during the request. Reconcile before retry.", 3)


def bindings(*, guarded: bool = False, expected_fence: dict[str, Any] | None = None,
             context: tuple[Any, ...] | None = None,
             _expected_paired_claim: dict[str, Any] | None = None) -> dict[str, Any]:
    # Pin the token and local context used for the GET. A delayed response from
    # an earlier pairing must not overwrite a newer owner-approved pairing.
    keys = ("installation_id", "runtime_token", "workspace",
            "authority_generation", "token_expires_at", "pending_pairing", "executor_mode", "origin")
    with _pairing_start_lock():
        before = _read()
        before_fence = tuple(before.get(key) for key in keys)
        before_origin = _origin_from_state(before)
        bearer = _runtime_token_from_state(before)
        if _read() != before:
            raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Pairing changed before bindings readback.", 3)
        if _expected_paired_claim is not None:
            if (any(before.get(key) != _expected_paired_claim.get(key) for key in keys)
                    or before_origin != _expected_paired_claim.get("origin")
                    or bearer != _expected_paired_claim.get("runtime_token")):
                raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED",
                    "The saved claim changed before authenticated readback; no pairing success established.", 3)
        if context is not None:
            _unchanged(context)
    status, value = _request("GET", "/api/runtime/bindings", token=bearer, request_origin=before_origin)
    if status != 200:
        raise CloudError("RUNTIME_BINDINGS_UNVERIFIED", "Cloud bindings require a completed response.", 3)
    executor = value.get("executor") if isinstance(value.get("executor"), dict) else {}
    with _pairing_start_lock():
        current = _read()
        if (tuple(current.get(key) for key in keys) != before_fence
                or _origin_from_state(current) != before_origin or _runtime_token_from_state(current) != bearer
                or _read() != current):
            raise CloudError(
                "RUNTIME_PAIRING_CONTEXT_CHANGED",
                "Local authority changed during bindings readback; stale response discarded.", 3,
            )
        if value.get("installationId") not in (None, current.get("installation_id")):
            raise CloudError(
                "RUNTIME_PAIRING_IDENTITY_MISMATCH",
                "Cloud bindings belong to a different installation.", 3,
            )
        if current.get("workspace") and value.get("workspace") != current["workspace"]:
            raise CloudError(
                "RUNTIME_BINDINGS_WORKSPACE_MISMATCH",
                "Cloud bindings did not match the owner's currently paired workspace.", 3,
            )
        installation = current.get("installation_id")
        workspace = value.get("workspace")
        generation = executor.get("authorityGeneration")
        if not (type(value.get("schemaVersion")) is int and value["schemaVersion"] == 1
                and isinstance(installation, str) and installation.strip()
                and value.get("installationId") == installation
                and isinstance(workspace, str) and workspace.strip()
                and executor.get("workspace") == workspace
                and type(generation) is int and generation >= 1
                and executor.get("executorMode") in ("hosted", "local")
                and executor.get("executorStatus") in ("active", "inactive", "recovery_review")):
            raise CloudError("RUNTIME_BINDINGS_UNVERIFIED", "Cloud authority response cannot be verified.", 3)
        previous = current.get("authority_generation")
        if type(previous) is int and generation < previous:
            raise CloudError("RUNTIME_EXECUTOR_GENERATION_REGRESSED", "Authority generation regressed. Reconcile before continuing.", 3)
        if guarded:
            expected = expected_fence or {"workspace": workspace, "installation_id": installation, "authority_generation": generation}
            _require_reviewed_executor(value, expected, live_lease=False)
            # A preflight cannot change the durable pairing or follow a handoff.
            return value
        current.update(
            {
                "schema_version": 1,
                "origin": before_origin,
                "workspace": value.get("workspace"),
                "authority_generation": executor.get("authorityGeneration"),
                "executor_mode": executor.get("executorMode"),
            }
        )
        _write(current)
    return value


def relay(payload: dict[str, Any]) -> dict[str, Any]:
    """Call the executor-fenced provider relay using the paired runtime token."""
    with _pairing_start_lock():
        state = _read()
        request_origin = _origin_from_state(state)
        bearer = _runtime_token_from_state(state)
        if _read() != state:
            raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Pairing changed before relay dispatch; reconcile before retry.", 3)
    _, value = _request(
        "POST",
        "/api/runtime/relay",
        token=bearer,
        request_origin=request_origin,
        payload=payload,
        timeout=30,
    )
    return value


def _unattended_fence() -> dict[str, Any] | None:
    from ocpf_post.automation_authority import AutomationAuthorityError, unattended_cloud_fence
    try:
        return unattended_cloud_fence()
    except AutomationAuthorityError as exc:
        raise CloudError("RUNTIME_EXECUTOR_FENCED", str(exc), 3) from exc


def _require_reviewed_executor(value: dict[str, Any], expected: dict[str, Any], *, live_lease: bool) -> None:
    executor = value.get("executor") if isinstance(value.get("executor"), dict) else {}
    generation = executor.get("authorityGeneration")
    lease = executor.get("leaseExpiresAt")
    if not (
        type(value.get("schemaVersion")) is int and value["schemaVersion"] == 1
        and isinstance(expected.get("workspace"), str) and expected["workspace"].strip()
        and value.get("workspace") == executor.get("workspace") == expected["workspace"]
        and isinstance(expected.get("installation_id"), str) and expected["installation_id"].strip()
        and type(expected.get("authority_generation")) is int and expected["authority_generation"] >= 1
        and value.get("installationId") == expected["installation_id"]
        and executor.get("activeInstallationId") == expected["installation_id"]
        and executor.get("executorMode") == "local"
        and executor.get("executorStatus") == "active"
        and type(generation) is int and generation == expected["authority_generation"]
        and (not live_lease or type(lease) is int and lease > int(time.time() * 1000))
    ):
        raise CloudError("RUNTIME_EXECUTOR_FENCED", "Cloud authority does not match this invocation's reviewed executor fence.", 3)


def heartbeat(*, expected_fence: dict[str, Any] | None = None) -> dict[str, Any]:
    pinned = _unattended_fence()
    if pinned is not None:
        if expected_fence is not None and expected_fence != pinned:
            raise CloudError("RUNTIME_EXECUTOR_FENCED", "Consequence preflight differs from the pinned unattended review.", 3)
        expected_fence = pinned
    context = _authority_context()
    current = bindings(guarded=True, expected_fence=expected_fence, context=context)
    executor = current["executor"]
    expected = expected_fence or {
        "workspace": current["workspace"], "installation_id": current["installationId"],
        "authority_generation": executor["authorityGeneration"],
    }
    _require_reviewed_executor(current, expected, live_lease=False)
    if expected.get("transition") is not None and executor.get("transition") != expected["transition"]:
        raise CloudError("RUNTIME_EXECUTOR_FENCED", "Reviewed transition changed.", 3)
    _unchanged(context)
    if _unattended_fence() != pinned:
        raise CloudError("RUNTIME_EXECUTOR_FENCED", "Local authority changed during heartbeat preflight.", 3)
    status, value = _request(
        "POST", "/api/runtime/heartbeat", token=context[1], request_origin=context[0],
        payload={"authorityGeneration": expected["authority_generation"]},
    )
    _unchanged(context)
    if status != 200 or _unattended_fence() != pinned:
        raise CloudError("RUNTIME_EXECUTOR_FENCED", "Heartbeat could not be confirmed for this invocation.", 3)
    _require_reviewed_executor({**current, "executor": value}, expected, live_lease=True)
    if expected.get("transition") is not None and value.get("transition") != expected["transition"]:
        raise CloudError("RUNTIME_EXECUTOR_FENCED", "Heartbeat did not confirm the reviewed transition.", 3)
    return value


def deactivate_executor_fence(reason: str, *, expected_fence: dict[str, Any] | None = None) -> dict[str, Any]:
    """Close only the exact local Cloud authority previously reviewed by the caller."""
    if not (isinstance(expected_fence, dict)
            and set(expected_fence) == {"workspace", "installation_id", "authority_generation"}
            and all(isinstance(expected_fence[k], str) and expected_fence[k].strip()
                    for k in ("workspace", "installation_id"))
            and type(expected_fence["authority_generation"]) is int
            and expected_fence["authority_generation"] >= 1):
        raise CloudError("RUNTIME_EXECUTOR_FENCE_REVIEW_REQUIRED", "An exact reviewed Cloud executor fence is required; local deactivation remains available.", 3)
    expected = dict(expected_fence)
    generation = expected["authority_generation"]
    context = _authority_context()
    installation = expected["installation_id"]
    if (context[2] != installation or context[3] != expected["workspace"]
            or type(context[4]) is not int or context[4] != generation or context[5] != "local"):
        raise CloudError("RUNTIME_EXECUTOR_FENCED", "Local pairing does not match the reviewed Cloud executor fence.", 3)
    current = bindings(guarded=True, expected_fence=expected, context=context)
    _require_reviewed_executor(current, expected, live_lease=False)
    _unchanged(context)
    status, value = _request(
        "POST", "/api/runtime/executor/fence", token=context[1],
        request_origin=context[0],
        payload={"authorityGeneration": generation, "reason": str(reason or "").strip()},
    )
    try:
        _unchanged(context)
    except CloudError as exc:
        raise CloudError("RUNTIME_EXECUTOR_FENCE_ACK_CONTEXT_CHANGED",
            "Cloud fence may have committed but the local context changed; reconcile before retry.", 3) from exc
    successor = value.get("authorityGeneration")
    if not (
        status == 200 and value.get("workspace") == context[3]
        and value.get("executorMode") == "local"
        and value.get("executorStatus") == "inactive"
        and value.get("activeInstallationId") == installation
        and type(successor) is int and successor == generation + 1
        and "leaseExpiresAt" not in value
    ):
        raise CloudError("RUNTIME_EXECUTOR_FENCE_UNVERIFIED",
            "Cloud did not confirm this exact inactive local successor; reconcile before retry.", 3)
    return value


def activation_executor_proof(*, renew: bool = True, reviewed: dict[str, Any] | None = None) -> dict[str, Any]:
    """Prove the paired machine owns the current cloud executor generation.

    The returned projection intentionally excludes the volatile lease expiry so an
    activation review digest remains stable between preview and exact apply.
    """
    current = installation_identity()
    value = bindings(guarded=True, expected_fence=reviewed)
    executor = value.get("executor") if isinstance(value.get("executor"), dict) else {}
    installation = str(current.get("installation_id") or "")
    active = str(executor.get("activeInstallationId") or "")
    generation = executor.get("authorityGeneration")
    if executor.get("executorMode") != "local":
        raise CloudError(
            "RUNTIME_EXECUTOR_NOT_LOCAL",
            "Review and move this workspace to the paired local executor before activating unattended local publishing.",
            3,
        )
    if not installation or active != installation:
        raise CloudError(
            "RUNTIME_EXECUTOR_FENCED",
            "A different PostSteward installation owns local execution authority.",
            3,
        )
    if type(generation) is not int or generation < 1:
        raise CloudError(
            "RUNTIME_GENERATION_INVALID",
            "PostSteward cloud did not return a valid executor generation.",
            3,
        )
    expected = {"workspace": value.get("workspace"), "installation_id": installation, "authority_generation": generation,
                **({"transition": executor["transition"]} if executor.get("transition") else {})}
    _require_reviewed_executor(value, expected, live_lease=False)
    if reviewed is not None and any(reviewed.get(k) != expected.get(k) for k in (*expected, "transition")):
        raise CloudError("RUNTIME_EXECUTOR_FENCED", "Authority changed since the activation preview.", 3)
    if renew:
        renewed = heartbeat(expected_fence=expected)
        _require_reviewed_executor({**value, "executor": renewed}, expected, live_lease=True)
    return {
        "schema_version": 1,
        "workspace": value.get("workspace"),
        "installation_id": installation,
        "executor_mode": "local",
        "authority_generation": generation,
        "lease_proven_live": renew,
        **({"transition": executor["transition"]} if executor.get("transition") else {}),
    }


def _validated_pairing_offer(value: Any, *, recovery_only: bool = False,
                             expected_origin: str | None = None) -> dict[str, Any]:
    """Accept only a bounded, same-origin, unexpired owner approval request."""
    if not isinstance(value, dict):
        raise CloudError("RUNTIME_PAIRING_INVALID_RESPONSE", "Pairing response is not an object.", 3)
    for key in ("pairingId", "pollToken", "userCode", "verificationUrl"):
        item = value.get(key)
        if not isinstance(item, str) or not item or len(item) > 1024:
            raise CloudError("RUNTIME_PAIRING_INVALID_RESPONSE", "Pairing response is incomplete.", 3)
    expiry = value.get("expiresAt")
    # Malformed metadata is not evidence of expiry. Validate the entire
    # offer before classifying its age, including retained recovery offers.
    if type(expiry) is not int or not 0 < expiry <= 9007199254740991:
        raise CloudError("RUNTIME_PAIRING_INVALID_RESPONSE", "Pairing expiry is invalid; reconcile the original review.", 3)
    try:
        candidate = urllib.parse.urlsplit(value["verificationUrl"])
        approved_origin = urllib.parse.urlsplit(expected_origin if expected_origin is not None else origin())
    except ValueError as exc:
        raise CloudError("RUNTIME_PAIRING_INVALID_RESPONSE", "Pairing verification URL is malformed.", 3) from exc
    if candidate.scheme != "https" or candidate.netloc != approved_origin.netloc or candidate.username or candidate.password:
        raise CloudError("RUNTIME_PAIRING_INVALID_RESPONSE", "Pairing verification URL did not match the hosted origin.", 3)
    now_ms = int(time.time() * 1000)
    if ((not recovery_only and expiry <= now_ms)
        or (recovery_only and not (now_ms - 24 * 60 * 60_000 < expiry <= now_ms))):
        raise CloudError("RUNTIME_PAIRING_EXPIRED", "Pairing approval window has expired.", 3)
    return value


def _matching_pending_pairing(identity: dict[str, Any]) -> dict[str, Any] | None:
    saved = _read()
    if "pending_pairing" not in saved:
        return None
    pending = saved["pending_pairing"]
    if not isinstance(pending, dict):
        raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Unresolved pairing journal is malformed; retained for reconciliation.", 3)
    if pending.get("installation_id") != identity.get("installation_id") or pending.get("origin") != origin():
        raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Unresolved pairing belongs to a different installation or origin; restore its original context before retry.", 3)
    # An explicitly stored malformed candidate is unresolved recovery evidence,
    # not a legacy record that never had a candidate. Match the Cloud contract.
    if "claim_token" in pending:
        candidate = pending["claim_token"]
        if (not isinstance(candidate, str) or not 64 <= len(candidate) <= 128
                or not candidate.isascii()
                or not all(c.isalnum() or c in "_-" for c in candidate)):
            raise CloudError("RUNTIME_PAIRING_CANDIDATE_INVALID", "Saved pairing candidate is invalid; retained for reconciliation.", 3)
    try:
        return _validated_pairing_offer(pending.get("started"))
    except CloudError as exc:
        if exc.code != "RUNTIME_PAIRING_EXPIRED":
            raise
        # A concluded Cloud claim can be recovered after the owner code expired,
        # but only using a locally retained exact candidate and a read-only poll.
        if not isinstance(pending.get("claim_token"), str):
            return None
        try:
            return _validated_pairing_offer(pending.get("started"), recovery_only=True)
        except CloudError as recovery_error:
            if recovery_error.code != "RUNTIME_PAIRING_EXPIRED":
                raise
            return None


_PAIRING_THREAD_LOCK = threading.RLock()
_PAIRING_LOCK_STATE = threading.local()


@contextlib.contextmanager
def _pairing_start_lock():
    """Re-entrant per-thread and exclusive cross-process authority transaction."""
    with _PAIRING_THREAD_LOCK:
        depth = getattr(_PAIRING_LOCK_STATE, "depth", 0)
        if depth:
            _PAIRING_LOCK_STATE.depth = depth + 1
            try:
                yield
            finally:
                _PAIRING_LOCK_STATE.depth = depth
            return
        with _pairing_file_lock():
            _PAIRING_LOCK_STATE.depth = 1
            try:
                yield
            finally:
                _PAIRING_LOCK_STATE.depth = 0


@contextlib.contextmanager
def _pairing_file_lock():
    """Serialize first installation identity and pairing start across processes.

    The lock ends before polling for human approval; no owner interaction or
    provider consequence is held inside this critical section.
    """
    try:
        import fcntl
    except ImportError as exc:
        raise CloudError("RUNTIME_PAIRING_LOCK_UNSUPPORTED", "Pairing requires a macOS, Linux or WSL user filesystem.", 3) from exc
    directory = client_path().parent
    directory.mkdir(parents=True, exist_ok=True)
    directory.chmod(0o700)
    lock_path = directory / "pairing-start.lock"
    try:
        descriptor = os.open(str(lock_path), os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except OSError as exc:
        raise CloudError("RUNTIME_PAIRING_LOCK_UNAVAILABLE", "Cannot open the private pairing lock.", 3) from exc
    acquired = False
    try:
        os.fchmod(descriptor, 0o600)
        deadline = time.monotonic() + 8
        while not acquired:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
            except BlockingIOError as exc:
                if time.monotonic() >= deadline:
                    raise CloudError("RUNTIME_PAIRING_BUSY", "Another pairing request is active; retry the same installation.", 3) from exc
                time.sleep(0.1)
        yield
    finally:
        if acquired:
            fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)


def _retire_pending_pairing(**pairing_context: str) -> None:
    """Retire only the exact pending authority that received a terminal decision."""
    with _pairing_start_lock():
        value = _require_pairing_context(**pairing_context)
        value.pop("pending_pairing", None)
        _write(value)


def _require_pairing_context(
    *,
    installation_id: str,
    pairing_id: str,
    poll_token: str,
    claim_token: str,
    pairing_origin: str,
) -> dict[str, Any]:
    """Validate the exact claim while the caller holds the pairing lock."""
    current = _read()
    pending = current.get("pending_pairing")
    offered = pending.get("started") if isinstance(pending, dict) else None
    if (
        current.get("installation_id") != installation_id
        or not isinstance(pending, dict)
        or pending.get("installation_id") != installation_id
        or pending.get("origin") != pairing_origin
        or pending.get("claim_token") != claim_token
        or not isinstance(offered, dict)
        or offered.get("pairingId") != pairing_id
        or offered.get("pollToken") != poll_token
        or origin() != pairing_origin
    ):
        raise CloudError(
            "RUNTIME_PAIRING_CONTEXT_CHANGED",
            "Local pairing approval was replaced or revoked; stale claim discarded.",
            3,
        )
    return current


def onboard(*, no_open: bool = False, wait: bool = True) -> dict[str, Any]:
    with _pairing_start_lock():
        current = installation_identity()
        existing = str(current.get("runtime_token") or "").strip()
        if existing:
            try:
                # Onboarding must verify the retained installation credential,
                # not an unrelated process-level token override.
                value = bindings(_expected_paired_claim=current)
                print("PostSteward runtime is already paired.")
                print(json.dumps(value, indent=2, ensure_ascii=False))
                return value
            except CloudError as exc:
                # Only an exact authentication rejection or locally detected
                # expiry permits a fresh owner review. An ambiguous server
                # failure must not silently initiate a replacement pairing.
                if (exc.status, exc.code) not in {
                    (401, "RUNTIME_UNAUTHENTICATED"),
                    (3, "RUNTIME_PAIRING_EXPIRED"),
                }:
                    raise

        started = _matching_pending_pairing(current)
        if started is None:
            # A fresh request requires an explicit owner invocation. Never replay
            # an existing unexpired review simply because --no-wait exited.
            start_state = _read()
            if start_state != current:
                raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Local pairing changed before a fresh review; reconcile before retry.", 3)
            start_origin = _origin_from_state(start_state)
            # Preserve any retired review journal until a new offer is verified.
            # Never bind a response from one Cloud origin to replacement state.
            status, started = _request(
                "POST",
                "/api/runtime/pairing/start",
                request_origin=start_origin,
                payload={
                    "installationId": current["installation_id"],
                    "label": current["label"],
                    "platform": current["platform"],
                    "runtimeVersion": _runtime_version(),
                    **({"sourceRevision": _source_revision()} if _source_revision() else {}),
                },
            )
            # The current Worker creates an owner review with HTTP 201 and
            # schemaVersion 1. Do not persist or display an ambiguous offer.
            if (status != 201 or type(started.get("schemaVersion")) is not int
                    or started["schemaVersion"] != 1):
                raise CloudError("RUNTIME_PAIRING_INVALID_RESPONSE", "Pairing start did not establish a verified owner review; reconcile before retry.", 3)
            started = _validated_pairing_offer(started, expected_origin=start_origin)
            latest = _read()
            if latest != start_state or _origin_from_state(latest) != start_origin:
                raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Local pairing changed during a fresh review; stale offer discarded.", 3)
            latest["pending_pairing"] = {
                "installation_id": current["installation_id"],
                "origin": start_origin,
                "started": started,
                # Save before any claim request, so response loss is recoverable.
                "claim_token": secrets.token_urlsafe(48),
            }
            _write(latest)
        # Upgrade an existing short-lived pending review under the same lock.
        latest = _read()
        pending = latest.get("pending_pairing")
        if not isinstance(pending, dict) or not isinstance(pending.get("started"), dict) or pending["started"].get("pairingId") != started["pairingId"]:
            raise CloudError("RUNTIME_PAIRING_CONTEXT_CHANGED", "Pairing context changed before claim.", 3)
        candidate = pending.get("claim_token")
        if not isinstance(candidate, str) or not candidate:
            candidate = secrets.token_urlsafe(48)
            pending["claim_token"] = candidate
            _write(latest)
        pairing_origin = pending["origin"]
        pairing_context = {
            "installation_id": current["installation_id"],
            "pairing_id": started["pairingId"],
            "poll_token": started["pollToken"],
            "claim_token": candidate,
            "pairing_origin": pairing_origin,
        }
    pairing_id = str(started["pairingId"])
    poll_token = str(started["pollToken"])
    url = str(started["verificationUrl"])
    code = str(started["userCode"])
    expires_at = int(started["expiresAt"])
    print("PostSteward runtime pairing")
    print(f"Code: {code}")
    print(f"Open: {url}")
    print("Approve the exact machine details in your owner workspace.")
    recovery_only = expires_at <= int(time.time() * 1000)
    if recovery_only:
        print("Owner code has expired; checking only the original confirmed Cloud claim.")
    if not no_open and not recovery_only:
        try:
            webbrowser.open(url, new=2)
        except Exception:
            pass
    if not wait:
        if recovery_only:
            raise CloudError(
                "RUNTIME_PAIRING_RECOVERY_REQUIRES_POLL",
                "Previous owner code expired; resume the exact claim without --no-wait.",
                3,
            )
        return started

    raw_poll_ms = started.get("pollAfterMs")
    poll_ms = min(10_000, max(1000, raw_poll_ms)) if type(raw_poll_ms) is int else 3000
    first_probe = True
    claim_race_retries = 0
    while (first_probe and recovery_only) or int(time.time() * 1000) < expires_at:
        first_probe = False
        # Replaced or revoked authority is terminal, not a transport retry.
        with _pairing_start_lock():
            _require_pairing_context(**pairing_context)
        try:
            status, value = _request(
                "GET",
                "/api/runtime/pairing/status?" + urllib.parse.urlencode({"pairing_id": pairing_id}),
                token=poll_token,
                runtime_candidate=candidate,
                request_origin=pairing_origin,
            )
        except CloudError as exc:
            if exc.status == 409 and exc.code == "RUNTIME_PAIRING_RACE":
                # Two owner CLI processes may poll the same approved pairing.
                # The losing D1 compare-and-swap returns this *transient* 409
                # after the other claim has already committed. It is NOT
                # revocation: retiring our persisted private candidate here
                # can make an acknowledged Cloud claim irrecoverable if its
                # winning client crashes before writing its local token.
                #
                # Re-read the *same* pairing/candidate a bounded number of
                # times. An expired owner code permits only one read-only
                # recovery probe; preserve its journal for a later retry.
                claim_race_retries += 1
                if recovery_only or claim_race_retries >= 3:
                    raise CloudError(
                        "RUNTIME_PAIRING_RECOVERY_UNVERIFIED",
                        "Concurrent claim could not be confirmed; the original "
                        "private candidate is retained for exact recovery.",
                        3,
                    ) from exc
                time.sleep(poll_ms / 1000)
                continue
            if (exc.status, exc.code) in {
                (404, "RUNTIME_PAIRING_UNKNOWN"),
                (409, "RUNTIME_PAIRING_ALREADY_CONSUMED"),
                (409, "RUNTIME_PAIRING_INSTALLATION_CONFLICT"),
                (410, "RUNTIME_PAIRING_EXPIRED"),
                (410, "RUNTIME_PAIRING_REVOKED"),
            }:
                # Only an explicit terminal decision from the pairing endpoint
                # retires the original candidate, not a generic HTTP failure.
                _retire_pending_pairing(**pairing_context)
                raise
            if exc.status in {404, 409, 410}:
                raise CloudError("RUNTIME_PAIRING_RECOVERY_UNVERIFIED",
                    "Pairing error did not establish a terminal claim decision; private recovery evidence was retained.", 3) from exc
            if recovery_only:
                raise CloudError(
                    "RUNTIME_PAIRING_RECOVERY_UNVERIFIED",
                    "Claim status unavailable; saved exact private recovery evidence was retained.",
                    3,
                ) from exc
            time.sleep(poll_ms / 1000)
            continue
        # A successful transport alone is not evidence that the original
        # claim was resolved. Preserve the exact private recovery journal
        # on contradictory or malformed success receipts.
        if (type(value.get("schemaVersion")) is not int or value["schemaVersion"] != 1
                or (status, value.get("status")) not in ((202, "pending"), (200, "paired"))):
            raise CloudError("RUNTIME_PAIRING_RECOVERY_UNVERIFIED",
                "Pairing receipt was not verified; the original private recovery evidence was retained.", 3)
        if status == 202:
            if recovery_only:
                raise CloudError(
                    "RUNTIME_PAIRING_RECOVERY_UNVERIFIED",
                    "Original claim not confirmed; private recovery evidence retained.",
                    3,
                )
            time.sleep(poll_ms / 1000)
            continue
        if value.get("status") == "paired":
            # Legacy Cloud returns the original token once. New Cloud confirms
            # the saved client candidate, never echoing that secret in the reply.
            server_token = value.get("runtimeToken")
            # The two credential receipt formats are disjoint. A conflicting
            # legacy token must never replace the retained exact candidate.
            approved_token = None
            if value.get("candidateAccepted") is True and "runtimeToken" not in value:
                approved_token = candidate
            elif "candidateAccepted" not in value and isinstance(server_token, str):
                if (32 <= len(server_token) <= 512 and server_token.isascii()
                        and all(c.isalnum() or c in "_-" for c in server_token)):
                    approved_token = server_token
            workspace = value.get("workspace")
            executor = value.get("executor") if isinstance(value.get("executor"), dict) else {}
            generation = executor.get("authorityGeneration")
            if (value.get("installationId") != current["installation_id"]
                or not isinstance(workspace, str) or not workspace.strip()
                or not isinstance(approved_token, str) or not approved_token
                or type(value.get("tokenExpiresAt")) is not int
                or not int(time.time() * 1000) < value["tokenExpiresAt"] <= 9007199254740991
                or executor.get("workspace") != workspace
                or type(generation) is not int or generation < 1
                or executor.get("executorMode") not in ("hosted", "local")
                or executor.get("executorStatus") not in ("active", "inactive", "recovery_review")):
                raise CloudError("RUNTIME_PAIRING_IDENTITY_MISMATCH", "Owner pairing approval did not establish a valid installation and authority receipt; the original private recovery evidence was retained.", 3)
            with _pairing_start_lock():
                updated = _require_pairing_context(**pairing_context)
                previous_workspace = updated.get("workspace")
                previous_generation = updated.get("authority_generation")
                if (updated.get("origin") == pairing_origin and previous_workspace
                        and (previous_workspace != workspace
                             or (type(previous_generation) is int and previous_generation >= 1
                                 and generation < previous_generation))):
                    raise CloudError("RUNTIME_PAIRING_IDENTITY_MISMATCH", "Pairing receipt conflicts with the established workspace or authority generation; private recovery evidence was retained.", 3)
                updated.pop("pending_pairing", None)
                updated.update(
                    {
                        "schema_version": 1,
                        "origin": pairing_origin,
                        "installation_id": value["installationId"],
                        "workspace": value["workspace"],
                        "runtime_token": approved_token,
                        "token_expires_at": value["tokenExpiresAt"],
                        "authority_generation": executor.get("authorityGeneration"),
                        "executor_mode": executor.get("executorMode"),
                    }
                )
                _write(updated)
            # The confirmed token is already durable (including a legacy
            # one-time token). Read it back against the exact committed claim
            # before reporting success. On failure retain that credential for
            # an authenticated retry; do not repeat the claim or discard it.
            verified = bindings(_expected_paired_claim=updated)
            print(f"Paired workspace: {verified['workspace']}")
            print("Provider OAuth credentials remain in PostSteward Cloud.")
            return verified
        raise CloudError("RUNTIME_PAIRING_RECOVERY_UNVERIFIED", "Pairing returned an unexpected state; private recovery evidence was retained.", 3)
    # A successful claim response may have been lost at the boundary.
    # Do not discard the exact candidate until Cloud resolves it explicitly.
    raise CloudError(
        "RUNTIME_PAIRING_RECOVERY_UNVERIFIED",
        "Owner pairing timed out; the original claim evidence is retained for a bounded retry.",
        3,
    )


def logout() -> None:
    with _pairing_start_lock():
        value = _read()
        for key in (
            "runtime_token",
            "token_expires_at",
            "workspace",
            "authority_generation",
            "executor_mode",
            "pending_pairing",
        ):
            value.pop(key, None)
        _write(value)


def mcp_info() -> dict[str, Any]:
    return {
        "schema_version": 1,
        "url": origin() + "/mcp",
        "authorization": "Bearer <owner-issued scoped agent token>",
        "runtime_pairing_token_is_not_an_agent_token": True,
    }


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(prog="poststeward cloud")
    sub = parser.add_subparsers(dest="command", required=True)
    onboard_parser = sub.add_parser("onboard")
    onboard_parser.add_argument("--no-open", action="store_true")
    onboard_parser.add_argument("--no-wait", action="store_true")
    sub.add_parser("status")
    sub.add_parser("providers")
    sub.add_parser("heartbeat")
    sub.add_parser("recovery-review", help="Show the verified local restore digest for owner cloud review")
    sub.add_parser("bridge", help="Poll and execute at most one bounded remote command")
    sub.add_parser("logout")
    sub.add_parser("mcp")
    args = parser.parse_args(argv)
    try:
        if args.command == "onboard":
            value = onboard(no_open=args.no_open, wait=not args.no_wait)
            if not args.no_wait:
                print(json.dumps(value, indent=2, ensure_ascii=False))
        elif args.command in {"status", "providers"}:
            print(json.dumps(bindings(), indent=2, ensure_ascii=False))
        elif args.command == "recovery-review":
            from ocpf_post.setup_activation import ActivationManager
            from ocpf_post.setup_engine import SetupEngine
            engine = SetupEngine()
            print(json.dumps(ActivationManager(store=engine.store, workspace=engine.workspace).cloud_recovery_review(), indent=2, ensure_ascii=False))
        elif args.command == "bridge":
            from ocpf_post.poststeward_bridge import run_once
            print(json.dumps(run_once(), indent=2, ensure_ascii=False))
        elif args.command == "heartbeat":
            print(json.dumps(heartbeat(), indent=2, ensure_ascii=False))
        elif args.command == "logout":
            logout()
            print("Local PostSteward runtime token removed. Revoke the installation in the owner workspace if needed.")
        elif args.command == "mcp":
            print(json.dumps(mcp_info(), indent=2, ensure_ascii=False))
        return 0
    except CloudError as exc:
        print(f"PostSteward cloud blocked [{exc.code}]: {exc}", file=sys.stderr)
        return exc.status if 1 <= exc.status <= 125 else 1


if __name__ == "__main__":
    raise SystemExit(main())
