"""Codex backend for the agentic benchmark. Both arms get the same file-only tools."""
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

HOOK = Path(__file__).resolve().parents[2] / "hooks" / "ponytail-activate.js"
MODEL = "gpt-6.2-sol"
FILE_TOOLS = ["list_allowed_directories", "list_directory", "directory_tree", "search_files",
              "read_text_file", "read_multiple_files", "write_file", "edit_file", "create_directory"]


def session_record(lines, duration_ms):
    """Normalize the final reply and usage for the existing scorer and offline judges."""
    reply = None
    last_event = {}
    for line in lines:
        last_event = json.loads(line)
        item = last_event.get("item", {})
        if last_event["type"] == "item.completed" and item.get("type") == "agent_message":
            reply = item["text"]
    if last_event.get("type") != "turn.completed" or reply is None:
        raise ValueError("Codex session ended without a completed turn and reply")
    usage = last_event["usage"]
    cached = usage["cached_input_tokens"]
    return {"agent": "codex", "result": reply, "duration_ms": duration_ms,
            "usage": {"input_tokens": usage["input_tokens"] - cached, "cache_read_input_tokens": cached,
                      "output_tokens": usage["output_tokens"]}}


def command(model, sandbox, instructions, config):
    cmd = ["codex", "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
           "--ignore-rules", "--sandbox", sandbox, "--enable", "skip_host_skill_discovery",
           "--json", "--model", model]
    for feature in ("fast_mode", "ultrafast_mode", "apps", "remote_plugin", "plugins", "hooks",
                    "shell_tool", "unified_exec", "shell_snapshot"):
        cmd.extend(["--disable", feature])
    settings = {"developer_instructions": instructions, "model_reasoning_effort": "medium", "service_tier": "default",
                "project_doc_max_bytes": 0, "web_search": "disabled", "agents.enabled": False,
                "suppress_unstable_features_warning": True, **config}
    for key, value in settings.items():
        cmd.extend(["-c", key + "=" + json.dumps(value, ensure_ascii=False)])
    return cmd


def judge_reply(model, system, user):
    with tempfile.TemporaryDirectory() as empty:
        cmd = command(model, "read-only", system, {})
        result = subprocess.run([*cmd, "-"], input=user, cwd=empty, capture_output=True,
                                text=True, check=True, timeout=300)
    return session_record(result.stdout.splitlines(), 0)["result"]


def run_session(prompt, arm, model, workdir, no_run, timeout, kill_tree):
    instructions = (no_run + " Use only the files MCP tools to list, read, and edit workspace files. "
                    "Your current working directory is the allowed directory.")
    with tempfile.TemporaryDirectory() as temp:
        scratch = Path(temp)
        if arm == "ponytail":
            hook = subprocess.run(["node", str(HOOK)], cwd=workdir, input='{"source":"startup"}',
                                  capture_output=True, text=True, check=True, timeout=15,
                                  env={**os.environ, "PLUGIN_DATA": temp, "CLAUDE_CONFIG_DIR": temp,
                                       "PONYTAIL_DEFAULT_MODE": "full", "PONYTAIL_MAP": "1"})
            context = json.loads(hook.stdout)["hookSpecificOutput"]["additionalContext"]
            if "PONYTAIL MODE ACTIVE — level: full" not in context:
                raise ValueError("Ponytail full-mode startup hook did not activate")
            instructions += "\n\n" + context
        config = {"mcp_servers.files.command": shutil.which("mcp-server-filesystem"),
                  "mcp_servers.files.args": ["--confine-roots", str(workdir)],
                  "mcp_servers.files.enabled_tools": FILE_TOOLS}
        for name in ("create_directory", "write_file", "edit_file"):
            config[f"mcp_servers.files.tools.{name}.approval_mode"] = "approve"
        cmd = [*command(model, "workspace-write", instructions, config), prompt]
        start = time.monotonic()
        events = scratch / "_codex.jsonl"
        errors = scratch / "_codex.stderr.txt"
        try:
            with events.open("wb") as stdout, errors.open("wb") as stderr:
                proc = subprocess.Popen(cmd, cwd=workdir, stdin=subprocess.DEVNULL, stdout=stdout,
                                        stderr=stderr, start_new_session=os.name != "nt")
                try:
                    proc.wait(timeout=timeout)
                except subprocess.TimeoutExpired as exc:
                    kill_tree(proc)
                    proc.wait()
                    raise TimeoutError(f"Codex exceeded the {timeout}s cell timeout") from exc
            if proc.returncode:
                raise RuntimeError(f"Codex exited with status {proc.returncode}. See _codex.jsonl and _codex.stderr.txt")
            with events.open(encoding="utf-8") as stream:
                record = session_record(stream, round((time.monotonic() - start) * 1000))
            (workdir / "_claude.json").write_text(json.dumps(record), encoding="utf-8")
        finally:
            for log in (events, errors):
                if log.exists():
                    shutil.move(str(log), workdir / log.name)
            (workdir / "_instructions.txt").write_text(instructions, encoding="utf-8")


def selftest():
    messages = [json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": msg}})
                for msg in ("progress", "done")]
    usage = {"input_tokens": 30, "cached_input_tokens": 20, "output_tokens": 5}
    complete = json.dumps({"type": "turn.completed", "usage": usage})
    record = session_record([*messages, complete], 100)
    try:
        session_record(messages, 100)
    except ValueError:
        ok = record["result"] == "done" and record["usage"] == {
            "input_tokens": 10, "cache_read_input_tokens": 20, "output_tokens": 5}
    else:
        ok = False
    print(f"{'ok' if ok else 'XX'}  Codex final reply, cached tokens and truncated session")
    return 0 if ok else 1
