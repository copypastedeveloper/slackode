"""Check Bedrock model and tool settings through the real ConverseStream adapter, offline."""
import asyncio
import base64
import io
import json
import os
from pathlib import Path
import re
import runpy
from unittest import TestCase
from tempfile import TemporaryDirectory
from unittest.mock import patch

worker = runpy.run_path(str(Path(__file__).resolve().parents[2] / "harness/worker.py"))


class EventStream(list):
    def close(self):
        pass


def check(root, name, mode, caching=True, effort=None, policy=None, details=True, missing_usage=False):
    opus = name.endswith(("opus-5-5", "opus-5-6"))
    calls = []
    output = []
    png = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAEElEQVR4nGNgGAWjYBTAAAADEAABPywr7AAAAABJRU5ErkJggg=="
    pdf = base64.b64encode(b"%PDF-1.4\n%%EOF").decode()
    reply = {"runId": None, "result": {
        "content": [{"type": "text", "text": "external-result"}],
        "structuredContent": {"ticket": "media-108"},
        "files": [{"mime": mime, "dataUri": f"data:{mime};base64,{data}"}
                  for mime, data in [("image/png", png), ("application/pdf", pdf)]],
    }}
    prefix = "tracker_issues." + "project_" * 9
    external = [prefix + "read", prefix + "search", "tracker_issues.get", "tracker_issues_get", "find_repo_files"]
    wire_names = []

    def converse(_self, operation, params):
        assert operation == "ConverseStream"
        assert params["modelId"] == name
        tools = params["toolConfig"]["tools"]
        names = [tool["toolSpec"]["name"] for tool in tools if "toolSpec" in tool]
        # Dynamic workspace instructions may follow the stable system prefix.
        for index, blocks in enumerate([tools, params["system"], params["messages"][-1]["content"]]):
            ttls = [b["cachePoint"].get("ttl", "5m") for b in blocks if "cachePoint" in b]
            expected = "1h" if policy == "1h" or (policy == "mixed" and index < 2) else "5m"
            assert set(ttls) == ({expected} if caching else set()), (policy, index, ttls)
        schema = _self.meta.service_model.shape_for("ToolSpecification").members["name"].metadata
        assert all(len(n) <= schema["max"] and re.fullmatch(schema["pattern"], n) for n in names), names
        assert "read_file" in names and "tracker_issues_get" in names
        writes = {"edit_file", "write_file", "create_directory", "delete_file", "move_file"}
        if mode == "planning" and len(calls) == 3:
            assert writes.issubset(names)
        else:
            assert writes.isdisjoint(names)
        assert "find_repo_files" not in names
        aliases = [n for n in names if n.startswith(("tracker_", "find_repo_files_"))]
        assert len(set(aliases)) == len(external)
        if wire_names:
            assert aliases == wire_names
        else:
            wire_names.extend(aliases)
        if opus:
            fields = params.get("additionalModelRequestFields", {})
            assert not {"temperature", "topP"}.intersection(params.get("inferenceConfig", {}))
            assert fields.get("thinking", {"type": "adaptive"})["type"] == "adaptive"
            assert fields.get("output_config", {}).get("effort") == effort
            assert not params["toolConfig"].get("toolChoice", {}).keys() - {"auto"}
            if calls:
                reasoning = [b["reasoningContent"] for m in params["messages"] for b in m["content"]
                             if "reasoningContent" in b]
                assert reasoning and reasoning[0]["reasoningText"]["signature"] == "fixture-signature"
        calls.append(params)
        if len(calls) >= 3:
            # Check the tool response and its representation after reloading SQLite.
            related = [block for message in params["messages"] for block in message["content"]]
            related.extend(item for block in list(related) for item in block.get("toolResult", {}).get("content", []))
            for kind, encoded in [("image", png), ("document", pdf)]:
                assert [block[kind]["source"]["bytes"] for block in related if kind in block] == [base64.b64decode(encoded)]
                assert encoded not in str(related)
            assert "media-108" in str(related)
        if len(calls) == 1:
            blocks = [
                {"contentBlockStart": {"contentBlockIndex": 0, "start": {"toolUse": {
                    "toolUseId": "tool_fixture", "name": "read_file"}}}},
                {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {
                    "toolUse": {"input": '{"path":"fixture.txt"}'}}}},
            ]
            reason = "tool_use"
        elif len(calls) == 2:
            assert "observed-755" in str(params["messages"][-1])
            blocks = [
                {"contentBlockStart": {"contentBlockIndex": 0, "start": {"toolUse": {
                    "toolUseId": "tool_external", "name": worker["provider_name"](external[1])}}}},
                {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"toolUse": {"input": "{}"}}}},
            ]
            reason = "tool_use"
        elif len(calls) == 3:
            assert "external-result" in str(params["messages"][-1])
            blocks = [{"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "Done"}}}]
            reason = "end_turn"
        else:
            assert len(calls) == 4 and "external-result" in str(params["messages"][:-1])
            blocks = [{"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "Follow-up"}}}]
            reason = "end_turn"
        if opus and len(calls) == 1:
            for b in blocks:
                next(iter(b.values()))["contentBlockIndex"] = 1
            blocks = [
                {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {
                    "reasoningContent": {"signature": "fixture-signature"}}}},
                {"contentBlockStop": {"contentBlockIndex": 0}},
                *blocks,
            ]
        usage = {"inputTokens": 100, "outputTokens": 20, "totalTokens": 120}
        if caching:
            usage.update(cacheReadInputTokens=80, cacheWriteInputTokens=40, totalTokens=240)
            if policy in ("mixed", "1h") and details:
                usage["cacheDetails"] = [{"ttl": "1h", "inputTokens": 25 if policy == "mixed" else 40}]
                if policy == "mixed":
                    usage["cacheDetails"].append({"ttl": "5m", "inputTokens": 15})
        return {"stream": EventStream([
            {"messageStart": {"role": "assistant"}}, *blocks,
            {"contentBlockStop": {"contentBlockIndex": 1 if opus and len(calls) == 1 else 0}},
            {"messageStop": {"stopReason": reason}},
            *([] if missing_usage and len(calls) == 2 else [{"metadata": {"usage": usage}}]),
        ])}

    definitions = [{"name": n, "schema": {"type": "object", "properties": {}}} for n in external]
    request = dict(
        root=str(root), model="bedrock:" + name, mode=mode, instructions="Check the fixture.",
        session=mode + str(caching), scope="demo", database=str(root / "history.db"), committed=False,
        compactAt=100000, tools=definitions[-1:], exclusions=["*.db*"], skills=False,
        mcp=[{"server": "tracker", "tools": definitions[:3]},
             {"server": "tracker_issues", "tools": definitions[3:4]}],
        prompt="Read fixture.txt", files=[], collectEvidence=True, variant="low" if mode == "job" else effort,
        temperature=0.2 if opus else None, topP=0.8 if opus else None,
    )
    request["session"] += name + str(effort) + str(policy) + str(details)
    if policy:
        request["cachePolicy"] = policy
    request["history"] = {"source": request["session"], "target": request["session"] + ".one", "discard": None}
    approval = json.dumps({"runId": None, "result": True}) + "\n" if mode == "planning" else ""
    with patch("botocore.client.BaseClient._make_api_call", converse), \
            patch("sys.stdin", io.StringIO(approval + json.dumps(reply) + "\n")), \
            patch.dict(worker["run"].__globals__, send=lambda **msg: output.append(msg)):
        asyncio.run(worker["run"](request))
    assert len(calls) == 3, output
    assert [msg["call"] for msg in output if "call" in msg] == (["authorize-worktree"] if approval else []) + [external[1]]
    assert [msg["tool"] for msg in output if "tool" in msg] == ["read_file", external[1]]
    assert output[-1]["answer"] == "Done"
    evidence = [msg["evidence"] for msg in output if "evidence" in msg]
    assert "external-result" in str(evidence) and "Binary" not in str(evidence) and "%PDF" not in str(evidence)
    metrics = output[-1]["usage"]
    billed = 2 if missing_usage else 3
    assert metrics["incompleteUsage"] == missing_usage, metrics
    assert metrics["stepCount"] == 3 and metrics["inputTokens"] == 100 * billed and metrics["outputTokens"] == 20 * billed, metrics
    assert metrics["cacheReadTokens"] == (80 * billed if caching else 0), metrics
    assert metrics["cacheWriteTokens"] == (40 * billed if caching else 0), metrics
    # The host resolves approval before it transitions the same coding session.
    # The model must see the new tools and retain signed history on that turn.
    request.update(mode="code" if mode == "planning" else mode,
                   prompt="What did you find?", committed=True, revision=output[-1]["revision"],
                   history={"source": request["history"]["target"], "target": request["session"] + ".two", "discard": None})
    # MCP discovery is concurrent. A different arrival order must not change the cached prefix.
    request["mcp"].reverse()
    for service in request["mcp"]:
        service["tools"].reverse()
    output.clear()
    with patch("botocore.client.BaseClient._make_api_call", converse), \
            patch.dict(worker["run"].__globals__, send=lambda **msg: output.append(msg)):
        asyncio.run(worker["run"](request))
    assert output[-1]["answer"] == "Follow-up"
    if mode == "qa":
        assert calls[0]["toolConfig"]["tools"] == calls[-1]["toolConfig"]["tools"]
    follow = output[-1]["usage"]
    assert follow["stepCount"] == 1 and follow["inputTokens"] == 100 and follow["outputTokens"] == 20, follow
    assert follow["cacheReadTokens"] == (80 if caching else 0), follow
    assert follow["cacheWriteTokens"] == (40 if caching else 0), follow
    pending, complete = [msg["usage"] for msg in output[:-1] if msg.get("usage")]
    assert pending["incompleteUsage"] and pending["inputTokens"] == 0
    assert not complete["incompleteUsage"] and complete == follow
    if metrics["costUsd"] is not None:
        assert abs(billed * follow["costUsd"] - metrics["costUsd"]) < 1e-9, follow
    if policy in ("mixed", "1h"):
        for measured, count in [(metrics, billed), (follow, 1)]:
            if not details:
                assert measured["costUsd"] is None and measured["cacheWrite1hTokens"] is None, measured
                continue
            hour = 25 if policy == "mixed" else 40
            assert measured["cacheWrite1hTokens"] == hour * count, measured
            multiplier = 1 if name.startswith("global.") else 1.1
            usd = (100 * 4 + 20 * 20 + 80 * 0.2 + (40 - hour) * 5 + hour * 8) * count * multiplier / 1e6
            assert measured["costUsd"] is not None and abs(measured["costUsd"] - usd) < 1e-9, (measured, usd)


class BedrockTest(TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, AWS_ACCESS_KEY_ID="fixture",
                                     AWS_SECRET_ACCESS_KEY="fixture", AWS_DEFAULT_REGION="us-east-1",
                                     AWS_EC2_METADATA_DISABLED="true", clear=True))
        self.root = Path(self.enterContext(TemporaryDirectory()))
        (self.root / "fixture.txt").write_text("observed-755")

    def test_effort_and_modes(self):
        for effort in (None, "low", "xhigh", "max"):
            with self.subTest(effort=effort):
                check(self.root, "us.anthropic.claude-opus-5-5", "qa", effort=effort)
        check(self.root, "us.anthropic.claude-opus-5-5", "job", effort="low")
        check(self.root, "us.anthropic.claude-opus-5-5", "planning", effort="high")
        check(self.root, "global.anthropic.claude-opus-5-6", "qa", effort="medium")

    def test_missing_usage_between_tools(self):
        check(self.root, "us.anthropic.claude-opus-5-5", "qa", policy="mixed", missing_usage=True)

    def test_cache_usage(self):
        for policy in ("5m", "mixed", "1h", "off"):
            with self.subTest(policy=policy):
                check(self.root, "us.anthropic.claude-opus-5-5", "qa", caching=policy != "off", policy=policy)
        check(self.root, "us.anthropic.claude-opus-5-5", "qa", policy="mixed", details=False)
        check(self.root, "global.anthropic.claude-opus-5-6", "qa", policy="mixed")
