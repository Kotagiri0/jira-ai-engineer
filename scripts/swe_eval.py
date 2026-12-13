# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["swebench==5.0.2"]
# ///
"""Run the upstream SWE-bench harness on Lite or a local Jira AI Engineer draft."""
import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path
from urllib.request import urlopen

import docker
import pyarrow as pa
import pyarrow.parquet as parquet

ROOT = Path(__file__).resolve().parents[1]
LITE_REV = "b0dde1093fe417d83b7184254edf8199c1f0dff5"
LITE_SHA = "438e281d80587aa7be470896ce410557002fde02d2ceee3e099331d308f62dd3"
LITE_URL = f"https://huggingface.co/datasets/SWE-bench/SWE-bench_Lite/resolve/{LITE_REV}/data/test-00000-of-00001.parquet"
RUNTIME = Path(os.environ.get("JAI_RUNTIME_ROOT", ROOT / "var")).resolve()
GROUPS = ("FAIL_TO_PASS", "PASS_TO_PASS")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def lite_rows(cache):
    # The dataset contains executable evaluation scripts. Only use the reviewed snapshot.
    if not cache.exists():
        cache.parent.mkdir(parents=True, exist_ok=True)
        with urlopen(LITE_URL, timeout=90) as response:
            data = response.read(4_000_000)
        require(sha(data) == LITE_SHA, "Unexpected SWE-bench Lite download digest")
        with tempfile.NamedTemporaryFile(dir=cache.parent, delete=False) as tmp:
            tmp.write(data)
        os.replace(tmp.name, cache)
    data = cache.read_bytes()
    require(sha(data) == LITE_SHA, "Lite cache digest mismatch")
    return {row["instance_id"]: row for row in parquet.read_table(pa.BufferReader(data)).to_pylist()}


def select_lite(rows, predictions, gold):
    if gold:
        require(all(i in rows for i in gold), "Unknown Lite instance ID")
        entries = [dict(instance_id=i, model_name_or_path="gold", model_patch=rows[i]["patch"]) for i in gold]
    else:
        entries = [json.loads(line) for line in predictions.read_text().splitlines() if line.strip()]
    require(entries, "No predictions")
    selected, models = {}, set()
    for entry in entries:
        require(isinstance(entry, dict), "Expected one JSON object per line")
        key = entry.get("instance_id")
        require(isinstance(key, str) and key in rows, f"Unknown Lite instance {key}")
        require(key not in selected, f"Duplicate prediction for {key}")
        name = entry.get("model_name_or_path")
        require(isinstance(name, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_./:+-]{0,119}", name),
                "Provide a simple model name")
        require(gold or name.lower() != "gold", "Use --gold for reference controls")
        require(isinstance(entry.get("model_patch"), str), "model_patch must be a string")
        models.add(name)
        selected[key] = rows[key]
    require(len(models) == 1, "Use a separate run for each model")
    return list(selected.values()), entries, models.pop()


def read_draft(source):
    if source.is_dir():
        run = json.loads((source / "run.json").read_text())
        patch = (source / "artifacts/change.patch").read_bytes()
    else:
        run = json.loads(source.read_text())
        require(isinstance(run, dict) and isinstance(run.get("model_patch"), str), "Expected an exported draft JSON")
        patch = run["model_patch"].encode()
    require(run["outcome"] == "verified" and run["source_repository"] == "eslint/eslint",
            "Expected a verified eslint/eslint draft")
    require(run["mode"] in ("fixture", "live"), "Invalid draft mode")
    require(0 < len(patch) <= 65536 and sha(patch) == run["patch"]["digest"], "Draft digest mismatch")
    scenario_id = run["scenario_id"]
    require(re.fullmatch("case-[a-z0-9-]+", scenario_id), "Invalid scenario")
    folder = ROOT / "scenarios" / scenario_id
    scenario = json.loads((folder / "scenario.json").read_text())
    require(scenario["id"] == scenario_id and scenario["repo"]["base_sha"] == run["base_sha"],
            "Draft base differs from scenario")
    require(re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", run["run_id"]), "Invalid run ID")
    return run, patch, folder, scenario


def build_eslint(client, run, patch, folder, scenario):
    base = run["base_sha"]
    mirror = Path(os.environ.get("JAI_MIRROR_PATH", ROOT / ".work/upstream-eslint")).resolve()
    # Only the pinned Git tree and checked-in tests enter the build context.
    with tempfile.TemporaryDirectory() as tmp:
        ctx = Path(tmp) / "build"
        ctx.mkdir()
        if not mirror.is_dir():
            mirror = Path(tmp) / "mirror"
            subprocess.run(["git", "init", "--bare", "-q", mirror], check=True)
        git = ["git", "-C", str(mirror)]
        if subprocess.run(git + ["cat-file", "-e", base], stderr=subprocess.DEVNULL).returncode:
            subprocess.run(git + ["fetch", "--no-tags", "--depth=1", "https://github.com/eslint/eslint.git", base], check=True)
        # Read actual affected paths from Git, without touching the user's index.
        objects = Path(tmp) / "objects"
        objects.mkdir()
        source_objects = subprocess.check_output(git + ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
                                                 text=True).strip()
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(tmp) / "index"),
                   GIT_OBJECT_DIRECTORY=str(objects), GIT_ALTERNATE_OBJECT_DIRECTORIES=source_objects)
        subprocess.run(git + ["read-tree", base], env=env, check=True)
        subprocess.run(git + ["apply", "--cached", "-"], input=patch, env=env, check=True)
        touched = subprocess.check_output(git + ["diff", "--cached", "--name-only", base], env=env).decode().splitlines()
        require(sorted(touched) == sorted(scenario["expected_files"]), "Unexpected draft paths")
        subprocess.run(git + ["archive", "--format=tar", "-o", str(ctx / "source.tar"), base], check=True)
        for dest, name in scenario["harness_files"].items():
            src = (folder.parent if name.startswith("_shared/") else folder) / name
            (ctx / dest).parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(src, ctx / dest)
        (ctx / ".jai/checks.json").write_text(json.dumps(scenario["checks"]))
        shutil.copyfile(ROOT / "scripts/swe_checks.mjs", ctx / ".jai/check.mjs")
        (ctx / "Dockerfile").write_text("""FROM node:24-bookworm
WORKDIR /testbed
ADD source.tar .
RUN git init -q && git add -f . && git -c user.name=Fleet -c user.email=fleet@example.org commit -qm base
RUN timeout 600 npm install --ignore-scripts --legacy-peer-deps --no-audit --no-fund --fetch-retries=2 --fetch-timeout=30000 && git restore .
COPY .jai/ .jai/
RUN node .jai/check.mjs baseline
""")
        tag = "jai-swe:" + sha(b"".join(p.read_bytes() for p in sorted(ctx.rglob("*")) if p.is_file()))[:24]
        try:
            client.images.get(tag)
        except docker.errors.ImageNotFound:
            print("Building isolated ESLint image and checking the unpatched baseline...", flush=True)
            try:
                client.images.build(path=str(ctx), tag=tag, rm=True, forcerm=True)
            except docker.errors.BuildError as error:
                for line in error.build_log:
                    print(line.get("stream", "")[-1200:], end="", file=sys.stderr)
                raise
    return tag


def fleet_input(source, client):
    run, patch, folder, scenario = read_draft(source)
    image = build_eslint(client, run, patch, folder, scenario)
    key = "jai__" + scenario["id"]
    task = dict(instance_id=key, repo="eslint/eslint", base_commit=run["base_sha"], version="1", image=image,
                eval_type="pass_and_fail", log_parser="parse_log_tap",
                eval_script="cd /testbed\necho '>>>>> Start Test Output'\nnode .jai/check.mjs\necho '>>>>> End Test Output'",
                FAIL_TO_PASS=[c["name"] for c in scenario["checks"] if c.get("expect_before") == "fail"],
                PASS_TO_PASS=[c["name"] for c in scenario["checks"] if c.get("expect_before") != "fail"])
    model = "fixture" if run["mode"] == "fixture" else run["llm"]["model"] or run["mode"]
    require(isinstance(model, str) and re.fullmatch(r"[^\x00-\x1f]{1,160}", model), "Invalid model label")
    return [task], [dict(instance_id=key, model_patch=patch.decode())], model, run


def compact_report(output, tasks, entries, run_id, kind, model, draft=None):
    raw = json.loads((output / f"fleet.{run_id}.json").read_text())
    rows = []
    statuses = {"resolved": "resolved_ids", "unresolved": "unresolved_ids",
                "empty": "empty_patch_ids", "error": "error_ids"}
    for task, entry in zip(tasks, entries, strict=True):
        key = entry["instance_id"]
        require(task["instance_id"] == key, "Mismatched task and prediction")
        outcomes = [status for status, field in statuses.items() if key in raw[field]]
        require(len(outcomes) == 1, f"Missing or inconsistent verdict for {key}")
        outcome = outcomes[0]
        row = dict(instance=key, base=task["base_commit"], sha=sha(entry["model_patch"].encode()),
                   outcome=outcome, infra=key in raw["infra_failure_ids"],
                   ambiguous=key in raw["ambiguous_failure_ids"])
        if draft:
            row["sourceRun"] = draft["run_id"]
        if outcome in ("resolved", "unresolved"):
            path = output / "logs/run_evaluation" / run_id / "fleet" / key / "report.json"
            result = json.loads(path.read_text())[key]
            require(result["resolved"] == (outcome == "resolved"), "Inconsistent harness report")
            for group in GROUPS:
                tests = result.get("tests_status", {}).get(group)
                if tests:
                    passed = len(tests["success"])
                    row[group] = [passed, passed + len(tests["failure"])]
        rows.append(row)
    summary = dict(id=run_id, harness=version("swebench"), kind=kind, model=model, rows=rows,
                   dataset="fleet-eslint" if draft else "lite", created=datetime.now(timezone.utc).isoformat())
    (output / "fleet.json").write_text(json.dumps(summary, indent=2) + "\n")
    require(not raw.get("unstopped_containers"), "Check remaining Docker containers in the harness report")
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--run", type=Path, help="Fleet run directory or exported draft JSON")
    source.add_argument("--gold", nargs="+", help="Lite instance IDs for a reference control")
    source.add_argument("--predictions", type=Path, help="Lite predictions JSONL, one model per file")
    parser.add_argument("--workers", type=int, choices=range(1, 9), default=1)
    parser.add_argument("--timeout", type=int, default=900, help="Per-instance test timeout in seconds")
    parser.add_argument("--lite-file", type=Path, default=RUNTIME / "swebench" / f"{LITE_SHA}.parquet")
    args = parser.parse_args()
    require(1 <= args.timeout <= 3600, "Timeout must be between 1 and 3600 seconds")
    require(version("swebench") == "5.0.2", "Expected swebench 5.0.2")
    require(shutil.which("docker"), "Install the Docker CLI for harness container cleanup")
    os.umask(0o077)
    run_id = "jai-" + secrets.token_hex(8)
    output = RUNTIME / "swebench" / run_id
    draft = None
    with closing(docker.from_env(timeout=900)) as client:
        client.ping()
        if args.run:
            tasks, entries, model, draft = fleet_input(args.run, client)
            kind = draft["mode"]
        else:
            tasks, entries, model = select_lite(lite_rows(args.lite_file), args.predictions, args.gold)
            kind = "gold" if args.gold else "predictions"
            if client.info()["Architecture"] in ("arm64", "aarch64"):
                for task, entry in zip(tasks, entries, strict=True):
                    if not entry["model_patch"]:
                        continue
                    try:
                        client.images.get(task["image"])
                    except docker.errors.ImageNotFound:
                        subprocess.run(["docker", "pull", "--platform=linux/amd64", task["image"]], check=True)
    # The harness uses the model name in filesystem paths. Keep user input in metadata only.
    predictions = [dict(instance_id=e["instance_id"], model_patch=e["model_patch"], model_name_or_path="fleet")
                   for e in entries]
    output.mkdir(parents=True)
    print(f"Evaluation artifacts: {output}", flush=True)
    os.chdir(output)
    Path("tasks.json").write_text(json.dumps(tasks))
    Path("predictions.jsonl").write_text("".join(json.dumps(p) + "\n" for p in predictions))
    from swebench.harness.run_evaluation import main as evaluate
    evaluate(dataset_name="tasks.json", split="test", instance_ids=[i["instance_id"] for i in tasks],
             predictions_path="predictions.jsonl", max_workers=args.workers, open_file_limit=4096,
             run_id=run_id, timeout=args.timeout, rewrite_reports=False, modal=False)
    report = compact_report(output, tasks, predictions, run_id, kind, model, draft)
    rows = report["rows"]
    passed = sum(r["outcome"] == "resolved" for r in rows)
    print(f"{kind} · {passed}/{len(rows)} resolved. Import {output / 'fleet.json'} in Fleet → Bench.")
    if any(r["outcome"] == "error" or r["infra"] for r in rows):
        return 2
    return 0 if passed == len(rows) else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, docker.errors.DockerException) as exc:
        print(f"SWE-bench failed: {exc}", file=sys.stderr)
        sys.exit(2)
