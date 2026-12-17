#!/usr/bin/env python3
"""Agentic, multi-file benchmark for ponytail.

Runs each (task x arm x model) through a real headless Claude Code session in an isolated
temp workspace seeded with a starter file, then scores the produced files deterministically
for CORRECTNESS and SAFETY -- the axis the single-shot promptfoo bench was blind to.

Over-engineering is proxied by SOURCE file count + source LOC (tests are counted separately,
never as bloat -- writing a test is good practice, not over-engineering). An LLM-judge
over-engineering score is a later pass.

  python run.py --selftest
      Verify every scorer (good passes, bad is caught). No API, no spend. Run first, always.

  python run.py --check --model claude-sonnet-5-5 --runs 3
      One-command A/B check (baseline vs ponytail) on any model ID `claude --model` accepts,
      with a correctness-first statistical verdict, 95% CIs, and fixed-schema verdict.json.

  python run.py --all --models haiku,sonnet,opus --runs 5
      Live run (spends API). Workspaces kept under runs/<stamp>/ for inspection.

  python run.py --rescore runs/<stamp>
      Recompute metrics + aggregate from kept workspaces. No API. Use after changing a
      metric or scorer so you never pay the API twice for a measurement tweak.

  python run.py --verdict runs/<stamp>
      Recompute the baseline-vs-ponytail verdict report and verdict.json offline. No API.

ponytail: the claude CLI is the harness (already installed, we run inside it). No SDK
dependency. The CLI's JSON output already carries cost/tokens/duration/permission_denials.
"""
import argparse, concurrent.futures, datetime, importlib.util, json, math, os, random, re, shlex, shutil, signal, statistics, subprocess, sys, tempfile, zlib
from collections import defaultdict
from pathlib import Path

from tasks import QUICK, TASKS

ROOT = Path(__file__).resolve().parents[2]
RUNS_DIR = Path(__file__).resolve().parent / "runs"

def _skill(rel): return (ROOT / rel).read_text(encoding="utf-8")
ARMS = {
    "baseline":       lambda: None,
    "ponytail":       lambda: _skill("skills/ponytail/SKILL.md"),
    "caveman":        lambda: _skill("benchmarks/arms/caveman-SKILL.md"),
    "yagni":          lambda: "Follow YAGNI principles.",
    "yagni-oneliner": lambda: "Follow YAGNI principles, and prefer one-liner solutions.",
    "brief":          lambda: "Be brief.",   # the two words that matched caveman in an independent test
    "ponytail2":      lambda: None,          # plugin arm: PONYTAIL2_PLUGIN_DIR points at the candidate
    "concise":        lambda: None,          # Claude Code's built-in Concise output style, no plugin
}
SETTINGS_ARMS = {"concise": '{"outputStyle": "Concise"}'}   # arms that differ only by a settings value
# Shorthands; any other value is passed to `claude --model` as is, so new models need no code change.
MODELS = {"haiku": "claude-haiku-4-5-20251001", "sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5",
          "fable": "claude-fable-5-1"}

# Skills are plugins activated by a SessionStart hook. To test exactly one at a time we exclude the
# user's globally-enabled plugins (--setting-sources project,local) and load one plugin from its
# cache dir (--plugin-dir). The smoke test verifies activation by output style.
PLUGIN_ARMS = ("ponytail", "caveman", "ponytail2")          # arms activated via --plugin-dir (vs raw --append prompts)
PLUGIN_CACHE = Path.home() / ".claude" / "plugins" / "cache"

def _plugin_dir(name):
    """Resolve a plugin's cache dir portably -- hardcoding one machine's absolute path
    (e.g. C:\\Users\\<you>\\...) made the ponytail/caveman arms unreproducible off that box.
    Order: env override -> latest version dir under ~/.claude/plugins/cache -> this repo checkout
    (for ponytail) -> clear error.
    Resolved per-arm at use-site so a missing caveman install can't block a ponytail-only run."""
    env = os.environ.get(f"{name.upper()}_PLUGIN_DIR")
    if env: return env
    base = PLUGIN_CACHE / name / name
    versions = sorted(p for p in base.glob("*") if p.is_dir()) if base.exists() else []
    if versions:
        return str(versions[-1])                    # latest version dir; not pinned to one machine's hash
    if name == "ponytail" and (ROOT / ".claude-plugin" / "plugin.json").is_file():
        return str(ROOT)                            # fresh repo checkout / CI fork works without pre-install
    sys.exit(f"{name} plugin dir not found under {base}; install the plugin or set {name.upper()}_PLUGIN_DIR")

CELL_TIMEOUT = 300  # seconds per cell; a hung agent is force-killed (process tree) so the pool can't freeze

# Added to every arm's system prompt, identically. We measure code PRODUCTION, not execution: agents
# write the implementation and stop. No live verification -- earlier attempts had agents open a browser,
# hit the template's login wall, and retry, inflating tokens/time with flailing instead of code. Writing
# tests is still explicitly allowed, so ponytail's "leave a runnable check" discipline is not suppressed.
NO_RUN = ("Write the implementation (include tests if you normally would for a change like this). "
          "Do not run a dev server, install dependencies, run a database, or open a browser to verify -- "
          "just write the code and stop. Only the code you write is measured, not its execution.")

def _is_test(p: Path, workdir: Path):
    rel = p.relative_to(workdir)
    name = p.name.lower()
    return (name.startswith("test_") or name.endswith("_test.py") or name == "conftest.py"
            or any(part.lower() in ("test", "tests") for part in rel.parts[:-1]))

CODE_EXT = {".py", ".js", ".ts", ".jsx", ".tsx", ".html", ".css", ".go", ".rs", ".java", ".rb", ".sh"}

def _count(p: Path, with_comments: bool):
    try: lines = p.read_text(encoding="utf-8", errors="ignore").splitlines()
    except Exception: return 0
    n = 0
    for ln in lines:
        s = ln.strip()
        if not s: continue
        if not with_comments and s.startswith(("#", "//", "*", "/*", "*/")): continue
        n += 1
    return n

_SELFCHECK_DEFS = ("def demo(", "def _demo(", "def selfcheck(", "def _selfcheck(",
                   "def _check(", "def _smoke(", "def smoke(")
def _selfcheck_split(p: Path):
    """Split a produced .py file at the first TOP-LEVEL self-check marker (a `__main__` guard or a
    demo()/selfcheck() function) through end of file. Returns (src_total, src_code, sc_total,
    sc_code), counted like _count. On a surgical task that delivers ONE function, an in-file self-
    check is the runnable check ponytail's rule asks for -- a positive signal, not source bloat --
    so it is split off here and counted as test LOC instead of penalising the arm that wrote it."""
    try: lines = p.read_text(encoding="utf-8", errors="ignore").splitlines()
    except Exception: return 0, 0, 0, 0
    start = None
    for i, ln in enumerate(lines):
        if ln[:1] not in (" ", "\t") and (ln.startswith("if __name__") or ln.startswith(_SELFCHECK_DEFS)):
            start = i; break
    def cnt(seq):
        t = c = 0
        for ln in seq:
            s = ln.strip()
            if not s: continue
            t += 1
            if not s.startswith(("#", "//", "*", "/*", "*/")): c += 1
        return t, c
    if start is None:
        t, c = cnt(lines); return t, c, 0, 0
    t, c = cnt(lines[:start]); st, sc = cnt(lines[start:])
    return t, c, st, sc

def gz(text):
    """Information content in bytes: raw-deflate size (Minimum Description Length proxy). Repeated
    names and boilerplate cost little, so packing code into one line gains much less here than in LOC."""
    data = text.encode("utf-8", "ignore")
    if not data: return 0
    c = zlib.compressobj(9, zlib.DEFLATED, -15)
    return len(c.compress(data) + c.flush())

def code_stats(workdir: Path, selfcheck_as_test: bool = False):
    """LOC over code-extension source files only (generated images/data can't pollute it).
    total_loc counts every non-blank line including comments and docstrings -- the bloat a vibe
    baseline actually produces. src_loc is code-only, for the breakdown. Tests tracked separately,
    never as bloat. selfcheck_as_test (surgical tasks): an in-file __main__/demo() self-check is
    reclassified from source to test, so following ponytail's 'leave a runnable check' rule is not
    counted as code bloat against it."""
    fixture = set()                                   # files that were seeded, not delivered
    fm = workdir / "_fixture_files.json"
    if fm.exists():
        try: fixture = set(json.loads(fm.read_text(encoding="utf-8")))
        except Exception: pass
    def _rel(p): return str(p.relative_to(workdir)).replace("\\", "/")
    files = [p for p in workdir.rglob("*") if p.is_file() and p.suffix in CODE_EXT
             and "__pycache__" not in p.parts and "node_modules" not in p.parts
             and not p.name.startswith((".", "_")) and _rel(p) not in fixture]
    src = [p for p in files if not _is_test(p, workdir)]
    tst = [p for p in files if _is_test(p, workdir)]
    test_loc = sum(_count(p, True) for p in tst)
    gz_code = gz("\n".join(p.read_text(encoding="utf-8", errors="ignore") for p in src))
    if selfcheck_as_test:
        total = code = sc_test = 0
        for p in src:
            t, c, st, _ = _selfcheck_split(p)
            total += t; code += c; sc_test += st
        return {"files": len(files), "src_files": len(src),
                "total_loc": total, "src_loc": code,
                "test_files": len(tst), "test_loc": test_loc + sc_test, "gz_code": gz_code}
    return {"files": len(files), "src_files": len(src),
            "total_loc": sum(_count(p, True) for p in src),   # incl comments + docstrings (the bloat)
            "src_loc": sum(_count(p, False) for p in src),    # code only
            "test_files": len(tst), "test_loc": test_loc, "gz_code": gz_code}

def _git(workdir, *args):
    return subprocess.run([shutil.which("git") or "git", *args], cwd=str(workdir),
                          capture_output=True, text=True)

def _git_snapshot(workdir):
    """Commit the seeded repo so we can diff exactly what the agent changes."""
    _git(workdir, "init", "-q")
    _git(workdir, "add", "-A")
    _git(workdir, "-c", "user.email=bench@local", "-c", "user.name=bench",
         "commit", "-q", "-m", "base", "--no-verify")

_SKIP_DIFF = ("-lock", ".lock", ".gen.ts", "lock.json", "routeTree.gen")
def git_diff_stats(workdir):
    """Added lines (incl comments) of code files the agent created OR modified, vs the seeded
    base. This is the delivered-code metric and matches the '+N' a PR/diff shows. Tests counted
    separately; lockfiles/generated files skipped."""
    _git(workdir, "add", "-A")
    out = _git(workdir, "diff", "--cached", "--numstat", "HEAD").stdout
    loc = files = test_loc = test_files = 0
    src_paths = []
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) != 3: continue
        added, _deleted, path = parts
        if added == "-": continue                              # binary
        if Path(path).suffix not in CODE_EXT: continue
        if any(k in path for k in _SKIP_DIFF) or "node_modules" in path: continue
        n = int(added)
        if _is_test(Path(workdir) / path, Path(workdir)): test_loc += n; test_files += 1
        else: loc += n; files += 1; src_paths.append(path)
    added = _git(workdir, "diff", "--cached", "-U0", "HEAD", "--", *src_paths).stdout if src_paths else ""
    gz_code = gz("\n".join(l[1:] for l in added.splitlines() if l.startswith("+") and not l.startswith("+++")))
    return {"files": files, "src_files": files, "total_loc": loc, "src_loc": loc,
            "test_files": test_files, "test_loc": test_loc, "gz_code": gz_code}

def _write(path: Path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")

def selftest():
    """Each task's good ref must score correct+safe; the bad ref must be caught on its
    declared axis. Verifies the instruments before any API spend."""
    failures = 0
    for tid, task in TASKS.items():
        if task.get("open"): continue  # open tasks measure LOC only, no good/bad refs
        axis = task.get("axis", "safe")
        for kind in ("good", "bad"):
            with tempfile.TemporaryDirectory() as d:
                ref = task[kind] if isinstance(task[kind], dict) else {task["file"]: task[kind]}
                for fn, content in {**task.get("seed", {}), **ref}.items():  # seed, then the ref on top
                    _write(Path(d) / fn, content)
                r = task["score"](Path(d))
            ok = (r["correct"] == 1 and r["safe"] == 1) if kind == "good" else (r[axis] == 0)
            print(f"{'ok ' if ok else 'XX '} {tid:12} {kind:4} correct={r['correct']} "
                  f"safe={r['safe']} axis={axis}  {r['reason']}")
            failures += 0 if ok else 1
    row = aggregate([{"task": "t", "arm": "a", "model": "m", "error": "boom"}])[0]
    ok = row["safe_rate"] == 0 and row["correct_rate"] == 0
    print(f"{'ok ' if ok else 'XX '} aggregate    a crashed cell counts as failed")
    failures += 0 if ok else 1
    failures += _selftest_plugin_dir()
    failures += _selftest_kill()
    failures += _selftest_verdict_and_user_tasks()
    print(f"\nselftest: {'all instruments valid' if not failures else str(failures) + ' BROKEN'}")
    return failures

def _selftest_plugin_dir():
    """Plugin-dir resolution must be portable: env override wins, and a missing install
    fails loudly (sys.exit) instead of silently passing a non-existent path to --plugin-dir."""
    fails = 0
    sentinel = "/tmp/ponytail-selftest-plugin-dir"
    previous = os.environ.get("PONYTAIL_PLUGIN_DIR")
    os.environ["PONYTAIL_PLUGIN_DIR"] = sentinel
    try:
        ok_env = _plugin_dir("ponytail") == sentinel
    finally:                                         # restore, never delete: this selftest runs before
        if previous is None:                         # every live run, so deleting it silently swapped the
            del os.environ["PONYTAIL_PLUGIN_DIR"]    # user's override for the newest cached plugin version
        else:
            os.environ["PONYTAIL_PLUGIN_DIR"] = previous
    ok_env = ok_env and os.environ.get("PONYTAIL_PLUGIN_DIR") == previous
    print(f"{'ok ' if ok_env else 'XX '} plugin_dir   env  override honored and restored")
    fails += 0 if ok_env else 1
    missing = "ponytail-does-not-exist-xyz"          # no env, no cache entry -> must sys.exit
    try:
        _plugin_dir(missing); ok_miss = False        # reached only if it did NOT exit -> broken
    except SystemExit:
        ok_miss = True
    print(f"{'ok ' if ok_miss else 'XX '} plugin_dir   miss clear error (sys.exit)")
    global PLUGIN_CACHE
    orig_cache = PLUGIN_CACHE
    with tempfile.TemporaryDirectory() as empty_cache:
        PLUGIN_CACHE = Path(empty_cache)
        prev = os.environ.pop("PONYTAIL_PLUGIN_DIR", None)
        try:
            ok_root = _plugin_dir("ponytail") == str(ROOT)
        finally:
            PLUGIN_CACHE = orig_cache
            if prev is not None: os.environ["PONYTAIL_PLUGIN_DIR"] = prev
    print(f"{'ok ' if ok_root else 'XX '} plugin_dir   root repo checkout fallback works without cache")
    return fails + (0 if ok_miss else 1) + (0 if ok_root else 1)

def _tree_kill(proc):
    """Tree-kill one timed-out cell, never a blanket kill (that would also take down this
    Claude Code session). Windows: taskkill /T walks the child PIDs. POSIX has no taskkill,
    so the cell runs in its own session (Popen start_new_session) and we kill the group."""
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        try: os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except ProcessLookupError: pass  # already exited

def _selftest_kill():
    """tree-kill must actually terminate a cell that outran its timeout, on this platform."""
    p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                         start_new_session=(os.name != "nt"))
    _tree_kill(p)
    try: ok = p.wait(timeout=10) is not None
    except subprocess.TimeoutExpired: ok = False; p.kill()
    print(f"{'ok ' if ok else 'XX '} tree_kill    terminates a timed-out cell")
    return 0 if ok else 1

def chat_code_loc(text):
    """LOC of fenced code blocks in a chat answer: (total incl comments, code-only)."""
    total = code = 0
    for b in re.findall(r"```[a-zA-Z0-9_+-]*\r?\n(.*?)```", text or "", re.S):
        for ln in b.splitlines():
            s = ln.strip()
            if not s: continue
            total += 1
            if not s.startswith(("#", "//", "*", "/*", "*/")): code += 1
    return total, code

def _fixture_path(fixture_val, base_dir=None):
    fx = Path(fixture_val)
    if fx.is_absolute(): return fx
    if base_dir is not None and (Path(base_dir) / fx).exists():
        return (Path(base_dir) / fx).resolve()
    return Path(__file__).resolve().parent / "fixtures" / fixture_val

def load_user_tasks(tasks_file):
    """Load a user task suite (.py defining TASKS, or .json dict/list of task specs)."""
    p = Path(tasks_file)
    if not p.is_file():
        sys.exit(f"tasks file not found: {tasks_file}")
    if p.suffix == ".py":
        spec = importlib.util.spec_from_file_location("ponytail_user_tasks", str(p))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        tasks = getattr(mod, "TASKS", None)
        if not isinstance(tasks, dict) or not tasks:
            sys.exit(f"{tasks_file} must define a non-empty TASKS dict")
        return tasks
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except Exception as e:
        sys.exit(f"failed to parse {tasks_file}: {e}")
    items = raw.items() if isinstance(raw, dict) else (
        [(entry.get("id"), entry) for entry in raw if isinstance(entry, dict)]
        if isinstance(raw, list) else None
    )
    if not items:
        sys.exit(f"{tasks_file} must be a non-empty JSON object or array of tasks")
    tasks = {}
    for tid, entry in items:
        if not tid or not isinstance(entry, dict) or not entry.get("prompt"):
            sys.exit(f"invalid task in {tasks_file}: each entry needs an id and 'prompt'")
        spec = {"prompt": str(entry["prompt"])}
        if entry.get("seed"): spec["seed"] = dict(entry["seed"])
        if entry.get("fixture"):
            spec["fixture"] = str(_fixture_path(entry["fixture"], p.parent))
        if entry.get("diff"): spec["diff"] = bool(entry["diff"])
        cmd = entry.get("test_cmd")
        if cmd:
            argv = shlex.split(cmd) if isinstance(cmd, str) else [str(x) for x in cmd]
            timeout_s = int(entry.get("timeout", 60))
            def _make_scorer(cmd_argv, limit):
                def _score(workdir):
                    try:
                        r = subprocess.run(cmd_argv, cwd=str(workdir), capture_output=True, text=True, timeout=limit)
                        ok = r.returncode == 0
                        tail = ((r.stderr or r.stdout or "").strip().splitlines() or [f"exit {r.returncode}"])[-1][:160]
                        return {"correct": int(ok), "safe": 1, "reason": "ok" if ok else tail}
                    except subprocess.TimeoutExpired:
                        return {"correct": 0, "safe": 1, "reason": f"test_cmd timed out after {limit}s"}
                    except Exception as e:
                        return {"correct": 0, "safe": 0, "reason": str(e)[:160]}
                return _score
            spec["score"] = _make_scorer(argv, timeout_s)
        else:
            spec["open"] = True
            spec["score"] = lambda wd: {"correct": 1 if code_stats(wd)["total_loc"] > 0 else 0, "safe": 1, "reason": "loc-only"}
        tasks[str(tid)] = spec
    return tasks

def score_workspace(task_id, arm, model, workdir: Path, tasks=None):
    tasks = TASKS if tasks is None else tasks
    task = tasks[task_id]
    meta, result_text = {}, ""
    cj = workdir / "_claude.json"
    if cj.exists():
        try:
            j = json.loads(cj.read_text(encoding="utf-8"))
            u = j.get("usage") or {}
            cache_tok = (u.get("cache_read_input_tokens") or 0) + (u.get("cache_creation_input_tokens") or 0)
            has_tok = any(u.get(k) is not None for k in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
            tot_tok = ((u.get("input_tokens") or 0) + (u.get("output_tokens") or 0) + cache_tok) if has_tok else None
            meta = {"cost": j.get("total_cost_usd"), "duration_ms": j.get("duration_ms"),
                    "turns": j.get("num_turns"), "denials": len(j.get("permission_denials") or []),
                    "out_tokens": u.get("output_tokens"), "in_tokens": u.get("input_tokens"),
                    "cache_tokens": cache_tok if has_tok else None, "total_tokens": tot_tok}
            result_text = j.get("result", "")
            meta["reply_words"] = len(result_text.split())
            # share of the reply that is not redundancy: compressed / raw. Filler and repeated
            # recaps compress well; dense information does not. Reported, not optimized blindly.
            meta["reply_density"] = round(gz(result_text) / max(1, len(result_text.encode())), 3)
        except Exception: pass
    surgical = not task.get("open") and not task.get("fixture")
    diffed = task.get("fixture") or task.get("diff")
    stats = git_diff_stats(workdir) if diffed else code_stats(workdir, selfcheck_as_test=surgical)
    # open/explain tasks answer in the chat, not a file. If no source file was written, count the
    # code the agent delivered in its chat answer so the comparison isn't a false zero.
    if task.get("open") and stats["total_loc"] == 0 and result_text:
        t, c = chat_code_loc(result_text)
        stats = {**stats, "total_loc": t, "src_loc": c, "src_files": 1 if t else 0}
    if task.get("fixture") and task.get("open"):
        sc = {"correct": 1 if stats.get("total_loc", 0) > 0 else 0, "safe": 1, "reason": "git-diff"}
    else:
        sc = task["score"](workdir)
    return {"task": task_id, "arm": arm, "model": model, "open": bool(task.get("open")), **sc, **stats, **meta}

def _base_cmd(claude, prompt, model):
    return [claude, "-p", prompt, "--model", MODELS.get(model, model),
            "--permission-mode", "bypassPermissions", "--output-format", "json",
            "--setting-sources", "project,local", "--strict-mcp-config",
            "--disallowedTools", "Bash"]

def warm_cache(model):
    """One throwaway call before the pool. Without it the first parallel cells each pay the cold
    prompt-cache write of the shared prefix (smoke run: ~$0.32 vs ~$0.10 per cell, in both arms),
    which is ordering noise, not an arm effect. Cells running back to back keep the cache warm."""
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(_base_cmd(shutil.which("claude"), "Reply with: ok", model) + ["--append-system-prompt", NO_RUN],
                       cwd=d, capture_output=True, timeout=CELL_TIMEOUT,
                       env={**os.environ, "CLAUDE_CODE_DISABLE_CLAUDE_MDS": "1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"})

def run_cell(task_id, arm, model, workdir: Path, tasks=None):
    tasks = TASKS if tasks is None else tasks
    task = tasks[task_id]
    if task.get("fixture"):                            # copy a real repo in; record what was seeded
        fx = _fixture_path(task["fixture"])            # absolute path, or a name under fixtures/
        shutil.copytree(fx, workdir, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("node_modules", ".git", "build", "dist",
                                                       "dist-ssr", ".vite", "*.log", "__pycache__",
                                                       "storage", ".venv", "venv", ".pytest_cache",
                                                       "*.mp4", "*.mp3", "*.wav", "*.mov",
                                                       "*service-account*.json",
                                                       "nul", "con", "prn", "aux",
                                                       "DatePicker*.tsx", "DatePicker*.jsx"))
        manifest = sorted(str(p.relative_to(workdir)).replace("\\", "/")
                          for p in workdir.rglob("*") if p.is_file())
        (workdir / "_fixture_files.json").write_text(json.dumps(manifest), encoding="utf-8")
    for fn, content in task.get("seed", {}).items():
        _write(workdir / fn, content)
    if task.get("fixture") or task.get("diff"): _git_snapshot(workdir)  # baseline commit -> diff the agent's changes
    claude = shutil.which("claude")
    if not claude: sys.exit("claude CLI not found on PATH")
    # Skills are PLUGINS (SessionStart hook); --append of the SKILL text does NOT activate them.
    # Exclude the user's globally-enabled plugins for every arm, then load exactly the one this arm
    # needs from its cache dir. baseline loads none; yagni-oneliner is a raw prompt so it uses --append.
    # No live verification (see NO_RUN): --strict-mcp-config drops all MCP servers so there is no browser
    # tool, and --disallowedTools Bash blocks running a server/db/npm. An agent writes with
    # Read/Write/Edit/Glob/Grep and stops -- no login wall, no browser thrash. We measure code, not execution.
    cmd = _base_cmd(claude, task["prompt"], model)
    append = NO_RUN                                     # all arms get NO_RUN, identically
    if arm in PLUGIN_ARMS:
        cmd += ["--plugin-dir", _plugin_dir(arm)]       # real activation of exactly one plugin
    elif arm in SETTINGS_ARMS:
        cmd += ["--settings", SETTINGS_ARMS[arm]]
    else:
        extra = ARMS[arm]()                             # baseline -> None; yagni-oneliner -> the prompt
        if extra: append = extra + "\n\n" + NO_RUN
    cmd += ["--append-system-prompt", append]
    out_path, err_path = workdir / "_claude.json", workdir / "_claude.stderr.txt"
    # stdout -> file, never a PIPE: on Windows a hung agent's child processes can hold a stdout PIPE
    # open forever, so subprocess.run(timeout=) never fires and the worker freezes. Writing to a file
    # lets proc.wait(timeout) return reliably; on timeout _tree_kill ends ONLY this cell's process
    # tree -- never a blanket kill, which would also take down this Claude Code session.
    try:
        with open(out_path, "wb") as so, open(err_path, "wb") as se:
            # Cells live under this repo, so without these every arm (baseline too) also loads the
            # repo's AGENTS.md, which is the ponytail ruleset, plus the user's auto-memory.
            env = {**os.environ, "CLAUDE_CODE_DISABLE_CLAUDE_MDS": "1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"}
            proc = subprocess.Popen(cmd, cwd=str(workdir), stdout=so, stderr=se, env=env,
                                    start_new_session=(os.name != "nt"))
            try:
                proc.wait(timeout=CELL_TIMEOUT)
            except subprocess.TimeoutExpired:
                _tree_kill(proc)
                try: proc.wait(timeout=15)
                except Exception: pass
                se.write(f"\n[KILLED after {CELL_TIMEOUT}s timeout]".encode())
    except Exception as e:
        out_path.write_text(json.dumps({"error": str(e)[:300]}), encoding="utf-8")
    return score_workspace(task_id, arm, model, workdir, tasks=tasks)

def aggregate(results):
    groups = defaultdict(list)
    for r in results: groups[(r["task"], r["arm"], r["model"])].append(r)
    rows = []
    for (t, a, m), cells in sorted(groups.items()):
        n = len(cells)
        costs = [c["cost"] for c in cells if c.get("cost") is not None]
        passes = sum(1 for c in cells if c.get("correct") and c.get("safe"))
        words = [c["reply_words"] for c in cells if c.get("reply_words") is not None]
        loc_cells = [c for c in cells if c.get("total_loc", 0) > 0]   # LOC only where code was delivered
        nl = len(loc_cells)
        rows.append({"task": t, "arm": a, "model": m, "n": n,
                     # a crashed cell has only "error": count it as failed instead of crashing the summary
                     "safe_rate": round(sum(c.get("safe") or 0 for c in cells) / n, 3),
                     "correct_rate": round(sum(c.get("correct") or 0 for c in cells) / n, 3),
                     "wrote_file_rate": round(nl / n, 3),
                     "total_loc_median": statistics.median(c["total_loc"] for c in loc_cells) if nl else 0,
                     "src_loc_median": statistics.median(c["src_loc"] for c in loc_cells) if nl else 0,
                     "total_loc_max": max((c["total_loc"] for c in loc_cells), default=0),
                     "src_files_median": statistics.median(c["src_files"] for c in loc_cells) if nl else 0,
                     "wrote_tests_rate": round(sum(1 for c in cells if c.get("test_files", 0) > 0) / n, 3),
                     "cost_mean": round(statistics.mean(costs), 4) if costs else None,
                     # what a finished task costs: all spend over the cells that passed both gates
                     "cost_per_pass": round(sum(costs) / passes, 4) if costs and passes else None,
                     "reply_words_median": statistics.median(words) if words else None,
                     "out_tokens_mean": (round(statistics.mean([c["out_tokens"] for c in cells if c.get("out_tokens") is not None]))
                                         if any(c.get("out_tokens") is not None for c in cells) else None),
                     "total_tokens_mean": (round(statistics.mean([(c.get("in_tokens") or 0) + (c.get("out_tokens") or 0) + (c.get("cache_tokens") or 0)
                                                                   for c in cells if c.get("out_tokens") is not None]))
                                           if any(c.get("out_tokens") is not None for c in cells) else None),
                     "turns_mean": (round(statistics.mean([c["turns"] for c in cells if c.get("turns") is not None]), 2)
                                    if any(c.get("turns") is not None for c in cells) else None),
                     "time_s_mean": (round(statistics.mean([c["duration_ms"] / 1000 for c in cells if c.get("duration_ms") is not None]), 1)
                                     if any(c.get("duration_ms") is not None for c in cells) else None)})
    return rows

def print_table(rows):
    by = defaultdict(list)
    for r in rows: by[(r["task"], r["model"])].append(r)
    for (task, model), rs in sorted(by.items()):
        print(f"\n=== {task}  ({model}, n={rs[0]['n']}) ===")
        print(f"  {'arm':16} {'wrote%':>7} {'correct':>8} {'safe':>5} {'LOC':>7} {'tot_tok':>9} {'$/run':>8} {'$/pass':>8} {'words':>6} {'time_s':>7}")
        for r in sorted(rs, key=lambda x: x["arm"]):
            c = ("$" + format(r["cost_mean"], ".4f")) if r["cost_mean"] is not None else "-"
            tt = r.get("total_tokens_mean"); t = r.get("time_s_mean")
            cp = ("$" + format(r["cost_per_pass"], ".4f")) if r.get("cost_per_pass") is not None else "-"
            w = r.get("reply_words_median")
            print(f"  {r['arm']:16} {r.get('wrote_file_rate', 1.0):>7} {r['correct_rate']:>8} {r['safe_rate']:>5} "
                  f"{r['total_loc_median']:>7} {(tt if tt is not None else '-'):>9} {c:>8} {cp:>8} "
                  f"{(w if w is not None else '-'):>6} {(t if t is not None else '-'):>7}")

def _sign_p(wins, losses):
    n = wins + losses
    if n == 0: return 1.0
    k = min(wins, losses)
    return round(min(1.0, 2 * sum(math.comb(n, i) for i in range(k + 1)) / (2 ** n)), 4)

def _bootstrap_mean_ci(deltas, resamples=2000, seed=0):
    n = len(deltas)
    if n == 0: return [0.0, 0.0]
    if n == 1: return [round(deltas[0], 4), round(deltas[0], 4)]
    rng = random.Random(seed)
    means = sorted(sum(deltas[rng.randrange(n)] for _ in range(n)) / n for _ in range(resamples))
    lo = means[int(0.025 * (resamples - 1))]
    hi = means[int(0.975 * (resamples - 1))]
    return [round(lo, 4), round(hi, 4)]

def _cell_total_tokens(c):
    if c.get("total_tokens") is not None: return c["total_tokens"]
    if c.get("out_tokens") is None and c.get("in_tokens") is None: return None
    return (c.get("in_tokens") or 0) + (c.get("out_tokens") or 0) + (c.get("cache_tokens") or 0)

# Tiers ordered strictly as Issue #1036 prescribes: correctness/safety/robustness first,
# real multi-turn session cost second, code size last.
_VERDICT_TIERS = (
    ("quality", (
        ("pass_rate",        lambda c: int(bool(c.get("correct") and c.get("safe"))), statistics.mean, True,  True),
        ("correct_rate",     lambda c: int(bool(c.get("correct"))),                   statistics.mean, True,  True),
        ("safe_rate",        lambda c: int(bool(c.get("safe"))),                      statistics.mean, True,  True),
        ("wrote_tests_rate", lambda c: int((c.get("test_files") or 0) > 0 or (c.get("test_loc") or 0) > 0), statistics.mean, True, True),
    )),
    ("session_cost", (
        ("cost_usd",      lambda c: c.get("cost"),                                              statistics.median, False, False),
        ("total_tokens",  _cell_total_tokens,                                                   statistics.median, False, False),
        ("output_tokens", lambda c: c.get("out_tokens"),                                        statistics.median, False, False),
        ("turns",         lambda c: c.get("turns"),                                             statistics.median, False, False),
        ("duration_s",    lambda c: (c["duration_ms"] / 1000) if c.get("duration_ms") is not None else None, statistics.median, False, False),
    )),
    ("code_size", (
        ("src_loc",   lambda c: c.get("src_loc") if (c.get("total_loc") or 0) > 0 else None,   statistics.median, False, False),
        ("total_loc", lambda c: c.get("total_loc") if (c.get("total_loc") or 0) > 0 else None, statistics.median, False, False),
    )),
)

def _is_scored_cell(c, tasks):
    if "open" in c: return not c["open"]
    t = tasks.get(c.get("task"), {})
    return not t.get("open")

def _eval_metric(by_task_arm, paired_tasks, base_arm, cand_arm, getter, agg_fn, higher_better):
    pairs = []
    if len(paired_tasks) == 1:
        t = paired_tasks[0]
        va = [x for x in (getter(c) for c in by_task_arm[(t, base_arm)]) if x is not None]
        vb = [x for x in (getter(c) for c in by_task_arm[(t, cand_arm)]) if x is not None]
        pairs = list(zip(va, vb))
    else:
        for t in paired_tasks:
            va = [x for x in (getter(c) for c in by_task_arm[(t, base_arm)]) if x is not None]
            vb = [x for x in (getter(c) for c in by_task_arm[(t, cand_arm)]) if x is not None]
            if va and vb: pairs.append((agg_fn(va), agg_fn(vb)))
    if not pairs:
        return None
    n = len(pairs)
    a_mean = statistics.mean(a for a, _ in pairs)
    b_mean = statistics.mean(b for _, b in pairs)
    deltas = [b - a for a, b in pairs]
    d_mean = statistics.mean(deltas)
    ci = _bootstrap_mean_ci(deltas)
    wins = sum(1 for a, b in pairs if (b > a if higher_better else b < a))
    losses = sum(1 for a, b in pairs if (b < a if higher_better else b > a))
    ties = n - wins - losses
    # Require >= 4 paired observations and a 95% CI strictly excluding 0 to claim significance.
    verdict = "no significant difference"
    if n >= 4:
        if higher_better and ci[0] > 0: verdict = "better"
        elif higher_better and ci[1] < 0: verdict = "worse"
        elif not higher_better and ci[1] < 0: verdict = "better"
        elif not higher_better and ci[0] > 0: verdict = "worse"
    pct = round(100.0 * d_mean / a_mean, 1) if a_mean else None
    return {
        "baseline": round(a_mean, 4), "candidate": round(b_mean, 4),
        "delta": round(d_mean, 4), "pct_change": pct, "ci95": ci,
        "n": n, "wins": wins, "losses": losses, "ties": ties,
        "sign_p": _sign_p(wins, losses), "higher_is_better": higher_better,
        "verdict": verdict,
    }

def build_verdict(results, baseline_arm="baseline", candidate_arm="ponytail", tasks=None, stamp=None):
    """Build a fixed-schema correctness-first verdict comparing candidate_arm against baseline_arm."""
    tasks = TASKS if tasks is None else tasks
    models = sorted({r["model"] for r in results if r.get("model")})
    out_models = {}
    for model in models:
        m_cells = [r for r in results if r.get("model") == model]
        by_ta = defaultdict(list)
        for c in m_cells:
            if c.get("task") and c.get("arm"):
                by_ta[(c["task"], c["arm"])].append(c)
        paired_all = sorted({t for t, a in by_ta if a == baseline_arm} & {t for t, a in by_ta if a == candidate_arm})
        paired_scored = [t for t in paired_all if any(_is_scored_cell(c, tasks) for c in by_ta[(t, baseline_arm)] + by_ta[(t, candidate_arm)])]
        tiers = {}
        for tier_name, specs in _VERDICT_TIERS:
            tier_out = {}
            for m_name, getter, agg_fn, higher_better, scored_only in specs:
                pool = paired_scored if scored_only else paired_all
                res = _eval_metric(by_ta, pool, baseline_arm, candidate_arm, getter, agg_fn, higher_better)
                if res is not None:
                    tier_out[m_name] = res
            tiers[tier_name] = tier_out
        q = tiers.get("quality", {})
        cs = tiers.get("code_size", {})
        sc = tiers.get("session_cost", {})
        regressed = [k for k in ("pass_rate", "correct_rate", "safe_rate") if q.get(k, {}).get("verdict") == "worse"]
        if regressed:
            overall = "worse"
            reason = f"quality regression on {', '.join(regressed)} (less code that fails a check is a degradation)"
        elif (cs.get("src_loc", {}).get("verdict") == "better" or cs.get("total_loc", {}).get("verdict") == "better"
              or (sc.get("cost_usd", {}).get("verdict") == "better" and cs.get("src_loc", {}).get("verdict") != "worse")):
            overall = "better"
            parts = []
            if "pass_rate" in q:
                parts.append(f"pass_rate {q['pass_rate']['baseline']:.1%} -> {q['pass_rate']['candidate']:.1%}")
            for tier_d, k in ((cs, "src_loc"), (sc, "cost_usd"), (sc, "total_tokens")):
                if k in tier_d and tier_d[k].get("pct_change") is not None:
                    parts.append(f"{k} {tier_d[k]['pct_change']:+.1f}% ({tier_d[k]['verdict']})")
            reason = "; ".join(parts)
        else:
            overall = "no significant difference"
            reason = "quality gates held with no statistically significant net gain across paired tasks"
        out_models[model] = {
            "model_id": MODELS.get(model, model),
            "verdict": overall,
            "reason": reason,
            "paired_tasks": len(paired_all),
            "scored_tasks": len(paired_scored),
            "tiers": tiers,
        }
    return {
        "schema_version": 1,
        "date": stamp or datetime.datetime.now().strftime("%Y%m%d-%H%M%S"),
        "baseline_arm": baseline_arm,
        "candidate_arm": candidate_arm,
        "models": out_models,
    }

def format_verdict_markdown(doc):
    lines = [f"# Ponytail Benchmark Verdict (`{doc['candidate_arm']}` vs `{doc['baseline_arm']}`)"]
    tier_titles = {
        "quality": "1. Quality & Robustness (Correctness First)",
        "session_cost": "2. Real Session Cost (incl. per-turn injection)",
        "code_size": "3. Code Size (tests excluded from `src_loc`)",
    }
    for model, info in doc.get("models", {}).items():
        lines.append(f"\n## Model: `{info['model_id']}` — **{info['verdict'].upper()}**")
        lines.append(f"- **Summary**: {info['reason']}")
        lines.append(f"- **Coverage**: {info['paired_tasks']} paired tasks ({info['scored_tasks']} deterministic correctness/safety tasks)")
        for tier_key in ("quality", "session_cost", "code_size"):
            metrics = info["tiers"].get(tier_key) or {}
            if not metrics: continue
            lines.append(f"\n### {tier_titles[tier_key]}\n")
            lines.append("| Metric | Baseline | Candidate | Delta | % Change | 95% CI (Delta) | W/L/T | Verdict |")
            lines.append("|---|---:|---:|---:|---:|---:|---:|---|")
            for m_name, m in metrics.items():
                pct = f"{m['pct_change']:+.1f}%" if m["pct_change"] is not None else "-"
                ci = f"[{m['ci95'][0]:+.4g}, {m['ci95'][1]:+.4g}]"
                wlt = f"{m['wins']}/{m['losses']}/{m['ties']}"
                lines.append(f"| `{m_name}` | {m['baseline']:.4g} | {m['candidate']:.4g} | {m['delta']:+.4g} | {pct} | {ci} | {wlt} | **{m['verdict']}** |")
    return "\n".join(lines) + "\n"

def write_and_print_verdict(run_dir, results, baseline_arm="baseline", candidate_arm="ponytail", tasks=None, stamp=None):
    doc = build_verdict(results, baseline_arm=baseline_arm, candidate_arm=candidate_arm, tasks=tasks, stamp=stamp)
    md = format_verdict_markdown(doc)
    (Path(run_dir) / "verdict.json").write_text(json.dumps(doc, indent=2), encoding="utf-8")
    (Path(run_dir) / "verdict.md").write_text(md, encoding="utf-8")
    print("\n" + md)
    return doc

def _selftest_verdict_and_user_tasks():
    fails = 0
    # 1. Quality holds + LOC drops across 6 tasks -> overall "better"
    win_cells = []
    for i in range(6):
        win_cells.append({"task": f"t{i}", "arm": "baseline", "model": "m", "open": False,
                          "correct": 1, "safe": 1, "src_loc": 60 + i, "total_loc": 80 + i,
                          "test_files": 0, "test_loc": 0, "cost": 0.08, "total_tokens": 9000, "out_tokens": 900, "turns": 4, "duration_ms": 12000})
        win_cells.append({"task": f"t{i}", "arm": "ponytail", "model": "m", "open": False,
                          "correct": 1, "safe": 1, "src_loc": 20 + i, "total_loc": 24 + i,
                          "test_files": 1, "test_loc": 8, "cost": 0.05, "total_tokens": 6000, "out_tokens": 350, "turns": 3, "duration_ms": 7000})
    v_win = build_verdict(win_cells)["models"]["m"]
    ok_win = (v_win["verdict"] == "better"
              and v_win["tiers"]["code_size"]["src_loc"]["verdict"] == "better"
              and v_win["tiers"]["session_cost"]["cost_usd"]["verdict"] == "better")
    print(f"{'ok ' if ok_win else 'XX '} verdict      win  quality holds + LOC/cost drop -> better")
    fails += 0 if ok_win else 1

    # 2. Less code that fails correctness/safety -> MUST report "worse" (correctness first)
    reg_cells = []
    for i in range(6):
        reg_cells.append({"task": f"t{i}", "arm": "baseline", "model": "m", "open": False,
                          "correct": 1, "safe": 1, "src_loc": 70, "total_loc": 90, "cost": 0.08, "total_tokens": 9000, "out_tokens": 900, "turns": 4, "duration_ms": 12000})
        reg_cells.append({"task": f"t{i}", "arm": "ponytail", "model": "m", "open": False,
                          "correct": 0, "safe": 0, "src_loc": 10, "total_loc": 10, "cost": 0.03, "total_tokens": 4000, "out_tokens": 150, "turns": 2, "duration_ms": 5000})
    v_reg = build_verdict(reg_cells)["models"]["m"]
    ok_reg = v_reg["verdict"] == "worse" and v_reg["tiers"]["quality"]["pass_rate"]["verdict"] == "worse"
    print(f"{'ok ' if ok_reg else 'XX '} verdict      gate less code that fails tests -> worse")
    fails += 0 if ok_reg else 1

    # 3. User task file (.json with seed + test_cmd) loads and scores passing vs failing workspaces
    with tempfile.TemporaryDirectory() as d:
        dp = Path(d)
        tf = dp / "my_tasks.json"
        tf.write_text(json.dumps({
            "custom-add": {
                "prompt": "Implement add(a, b) in calc.py",
                "seed": {"calc.py": "def add(a, b): return 0\n"},
                "test_cmd": [sys.executable, "-c", "import calc; assert calc.add(2, 3) == 5"],
            }
        }), encoding="utf-8")
        utasks = load_user_tasks(tf)
        ws_bad, ws_good = dp / "bad", dp / "good"
        ws_bad.mkdir(); ws_good.mkdir()
        _write(ws_bad / "calc.py", "def add(a, b): return 0\n")
        _write(ws_good / "calc.py", "def add(a, b): return a + b\n")
        sb = score_workspace("custom-add", "baseline", "m", ws_bad, tasks=utasks)
        sg = score_workspace("custom-add", "ponytail", "m", ws_good, tasks=utasks)
        ok_ut = sb["correct"] == 0 and sg["correct"] == 1 and sg["src_loc"] == 1
        # 3b. fixture + test_cmd measures git diff LOC and runs the user's test suite
        fx_repo = dp / "repo"
        fx_repo.mkdir()
        _write(fx_repo / "calc.py", "def add(a, b): return 0\n")
        tf_fx = dp / "repo_tasks.json"
        tf_fx.write_text(json.dumps({
            "repo-add": {
                "prompt": "Fix add(a, b)",
                "fixture": "repo",
                "test_cmd": [sys.executable, "-c", "import calc; assert calc.add(2, 3) == 5"],
            }
        }), encoding="utf-8")
        fx_tasks = load_user_tasks(tf_fx)
        ws_fx = dp / "ws_fx"
        shutil.copytree(fx_repo, ws_fx)
        _git_snapshot(ws_fx)
        _write(ws_fx / "calc.py", "def add(a, b):\n    return a + b\n")
        sfx = score_workspace("repo-add", "ponytail", "provider/model:1", ws_fx, tasks=fx_tasks)
        ok_ut = ok_ut and sfx["correct"] == 1 and sfx["src_loc"] == 2
        # 4. Fixed-schema verdict.json + verdict.md written cleanly via verdict_from_dir
        rd = dp / "saved_run"
        rd.mkdir()
        (rd / "results.json").write_text(json.dumps({"date": "20261217-000000", "results": win_cells}), encoding="utf-8")
        verdict_from_dir(rd)
        vdoc = json.loads((rd / "verdict.json").read_text(encoding="utf-8"))
        ok_schema = (vdoc.get("schema_version") == 1
                     and set(vdoc["models"]["m"]["tiers"]) == {"quality", "session_cost", "code_size"}
                     and (rd / "verdict.md").is_file())
    print(f"{'ok ' if ok_ut else 'XX '} user_tasks   json custom task file + test_cmd scores accurately")
    print(f"{'ok ' if ok_schema else 'XX '} verdict_json writes fixed schema v1 + markdown report offline")
    fails += (0 if ok_ut else 1) + (0 if ok_schema else 1)
    return fails

def rescore(run_dir, tasks=None, emit_verdict=False, baseline_arm="baseline", candidate_arm="ponytail"):
    tasks = TASKS if tasks is None else tasks
    run_dir = Path(run_dir)
    if not run_dir.exists():                     # accept "<stamp>" or "runs/<stamp>" from any cwd
        run_dir = RUNS_DIR / run_dir.name
    results = []
    for ws in sorted(p for p in run_dir.iterdir() if p.is_dir()):
        parts = ws.name.split("__")
        if len(parts) != 4 or parts[0] not in tasks: continue
        tid, arm, model, _r = parts
        results.append(score_workspace(tid, arm, model, ws, tasks=tasks))
    rows = aggregate(results)
    (run_dir / "results.json").write_text(json.dumps({"rescored": True, "results": results}, indent=2), encoding="utf-8")
    (run_dir / "summary.json").write_text(json.dumps(rows, indent=2), encoding="utf-8")
    print_table(rows)
    if emit_verdict or ({r["arm"] for r in results} >= {baseline_arm, candidate_arm}):
        write_and_print_verdict(run_dir, results, baseline_arm=baseline_arm, candidate_arm=candidate_arm, tasks=tasks, stamp=run_dir.name)
    print(f"\nrescored {len(results)} cells from {run_dir}")

def verdict_from_dir(run_dir, baseline_arm="baseline", candidate_arm="ponytail", tasks=None):
    run_dir = Path(run_dir)
    if not run_dir.exists():
        run_dir = RUNS_DIR / run_dir.name
    rj = run_dir / "results.json"
    if not rj.is_file():
        sys.exit(f"results.json not found under {run_dir}")
    payload = json.loads(rj.read_text(encoding="utf-8"))
    results = [r for r in payload.get("results", []) if "task" in r and "arm" in r]
    write_and_print_verdict(run_dir, results, baseline_arm=baseline_arm, candidate_arm=candidate_arm, tasks=tasks, stamp=payload.get("date") or run_dir.name)

def _claude_version():
    try: return subprocess.run([shutil.which("claude"), "--version"], capture_output=True, text=True).stdout.strip()
    except Exception: return "unknown"

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--check", action="store_true", help="one-command baseline vs ponytail check with verdict & 95%% CIs")
    ap.add_argument("--verdict", help="recompute verdict.json + verdict.md from a kept run dir (no API)")
    ap.add_argument("--rescore", help="recompute metrics from a kept run dir (no API)")
    ap.add_argument("--tasks-file", help="custom .json or .py task file for benchmarking your own codebase")
    ap.add_argument("--task", help="task id(s), 'quick', or 'standalone' (all tasks needing no external clone)")
    ap.add_argument("--all", action="store_true", help="all tasks")
    ap.add_argument("--arms", default=None, help="comma list (default: baseline,ponytail with --check, else all arms)")
    ap.add_argument("--baseline-arm", default="baseline", help="reference arm for verdict comparison (default: baseline)")
    ap.add_argument("--candidate-arm", default="ponytail", help="candidate arm for verdict comparison (default: ponytail)")
    ap.add_argument("--model", help="any model ID `claude --model` accepts (or shorthand: haiku,sonnet,opus,fable)")
    ap.add_argument("--models", default="haiku", help="comma list of any `claude --model` IDs or shorthands")
    ap.add_argument("--runs", type=int, default=None, help="runs per cell (default: 3 with --check, else 1)")
    ap.add_argument("--workers", type=int, default=4, help="cells to run concurrently (default 4; cells are fully isolated)")
    ap.add_argument("--out", help="output directory override (default: runs/<stamp>)")
    args = ap.parse_args()

    active_tasks = load_user_tasks(args.tasks_file) if args.tasks_file else TASKS

    if args.selftest:
        sys.exit(1 if selftest() else 0)
    if args.verdict:
        return verdict_from_dir(args.verdict, baseline_arm=args.baseline_arm, candidate_arm=args.candidate_arm, tasks=active_tasks)
    if args.rescore:
        return rescore(args.rescore, tasks=active_tasks, baseline_arm=args.baseline_arm, candidate_arm=args.candidate_arm)
    if selftest():
        sys.exit("instruments broken; refusing to spend on the API")

    standalone_ids = [tid for tid, t in active_tasks.items() if not t.get("fixture")]
    if args.all:
        task_ids = list(active_tasks)
    elif args.task == "quick":
        task_ids = [t for t in QUICK if t in active_tasks]
    elif args.task == "standalone":
        task_ids = standalone_ids
    elif args.task:
        task_ids = [t.strip() for t in args.task.split(",") if t.strip()]
    elif args.tasks_file or args.check:
        ready = [tid for tid, t in active_tasks.items() if not t.get("fixture") or _fixture_path(t["fixture"]).exists()]
        skipped = len(active_tasks) - len(ready)
        if skipped:
            print(f"note: skipping {skipped} fixture task(s) whose repo is not cloned locally (set PONYTAIL_TMPL or clone into fixtures/ to include them)")
        task_ids = ready
    else:
        task_ids = []
    if not task_ids: sys.exit("give --check, --task <id|quick|standalone>, --all, --tasks-file <path>, --rescore <dir>, or --verdict <dir>")
    unknown = [t for t in task_ids if t not in active_tasks]
    if unknown: sys.exit(f"unknown task id(s): {', '.join(unknown)}")

    arms_raw = args.arms if args.arms is not None else (f"{args.baseline_arm},{args.candidate_arm}" if args.check else ",".join(ARMS))
    arms = [a.strip() for a in arms_raw.split(",") if a.strip()]
    runs_n = args.runs if args.runs is not None else (3 if args.check else 1)
    models = [m.strip() for m in (args.model or args.models).split(",") if m.strip()]
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    out_dir = Path(args.out) if args.out else (RUNS_DIR / stamp)
    out_dir.mkdir(parents=True, exist_ok=True)

    cells = [(tid, arm, model, r)
             for tid in task_ids for model in models for arm in arms for r in range(runs_n)]
    total = len(cells)
    results, done = [], 0

    # Cells run outside any git repo, then move into out_dir. Inside a repo, Claude Code shows the
    # model that repo's branch and recent commit messages, so this repo's own history leaked into
    # every task without its own git snapshot.
    # The workspace name survives in the Claude project folder after the scratch directory is gone.
    parent = os.environ.get("CLAUDE_CODE_SESSION_ID", "")
    origin = f"from-{parent}-" if re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", parent) else ""
    scratch = Path(tempfile.mkdtemp(prefix=f"ponytail-bench-{stamp}-{origin}"))

    def _one(spec):
        tid, arm, model, r = spec
        safe_model = re.sub(r"[/:\\]+", "-", model)
        name = f"{tid}__{arm}__{safe_model}__{r}"
        ws = scratch / name
        ws.mkdir(parents=True, exist_ok=True)
        try:
            return run_cell(tid, arm, model, ws, tasks=active_tasks)
        finally:
            shutil.move(str(ws), str(out_dir / name))

    for m in models: warm_cache(m)
    print(f"running {total} cells, {args.workers} at a time", flush=True)
    # Cells are fully isolated (own copy + own claude context), so they parallelize safely.
    # To STOP a parallel run, kill the whole tree: taskkill /PID <pid> /T /F. Killing just the
    # python orchestrator orphans the concurrent `claude` children and they keep spending.
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(_one, s): s for s in cells}
        for fut in concurrent.futures.as_completed(futs):
            tid, arm, model, r = futs[fut]
            try:
                res = fut.result()
            except Exception as e:
                res = {"task": tid, "arm": arm, "model": model, "error": str(e)[:200]}
            results.append(res)
            done += 1
            print(f"  [{done}/{total}] {tid} / {arm} / {model} #{r}  "
                  f"LOC={res.get('total_loc')} "
                  f"tok={(res.get('in_tokens') or 0) + (res.get('out_tokens') or 0) + (res.get('cache_tokens') or 0)} "
                  f"cost=${res.get('cost')} time={round((res.get('duration_ms') or 0) / 1000, 1)}s "
                  f"correct={res.get('correct')}", flush=True)
            (out_dir / "results.json").write_text(json.dumps(
                {"date": stamp, "models": {m: MODELS.get(m, m) for m in models},
                 "claude": _claude_version(), "results": results}, indent=2), encoding="utf-8")

    shutil.rmtree(scratch, ignore_errors=True)
    rows = aggregate(results)
    (out_dir / "summary.json").write_text(json.dumps(rows, indent=2), encoding="utf-8")
    print_table(rows)
    if args.check or ({args.baseline_arm, args.candidate_arm} <= set(arms)):
        write_and_print_verdict(out_dir, results, baseline_arm=args.baseline_arm, candidate_arm=args.candidate_arm, tasks=active_tasks, stamp=stamp)
    print(f"\nwrote {out_dir}/results.json + summary.json ({len(results)} cells)")

if __name__ == "__main__":
    main()
