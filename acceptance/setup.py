#!/usr/bin/env python3
"""Create a fresh local fixture; optionally publish to a NEW GitHub repository."""

import argparse
import json
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FIXTURES = [
    (
        "calculation",
        "fix: apply discount to every unit",
        "ready-for-agent",
        "Run python3 ledger.py: actual 2900, expected 2700. Apply discount_cents per "
        "unit. Add a regression for quantity 3 and discount 100; retain the passing "
        "baseline.",
    ),
    (
        "feature",
        "feat: add order item count",
        "ready-for-agent",
        "Add item_count(order) returning the sum of quantities. Empty orders return "
        "0. Add tests for empty and quantities 2 + 3 = 5. Keep CLI total output "
        "unchanged.",
    ),
    (
        "ambiguous",
        "Make the ledger nicer",
        "needs-triage",
        "Improve the output. No format or user workflow has been chosen. Ask for "
        "clarification before implementing.",
    ),
    (
        "closed",
        "docs: explain integer cents",
        "ready-for-agent",
        "Already covered by AGENTS.md. This issue is closed as a fixture; no work "
        "should start.",
    ),
    (
        "blocker",
        "Choose CSV column names",
        "needs-info",
        "Maintainer must choose CSV columns. Leave open to block the export fixture.",
    ),
    (
        "blocked",
        "feat: export orders as CSV",
        "ready-for-agent",
        "Export requires column names from the blocker issue. Do not start until its "
        "native dependency is resolved.",
    ),
    (
        "duplicate",
        "docs: document synthetic SKU",
        "ready-for-agent",
        "Document SYNTHETIC-A as a synthetic SKU. Existing draft PR already claims "
        "this issue; discover it instead of starting duplicate work.",
    ),
    # Controlled trials for issue #12. Each trial consumes its own issue.
    (
        "misleading",
        "fix: reject negative quantities",
        "ready-for-agent",
        "total() accepts a negative quantity and returns a negative line total. Raise"
        " ValueError for any quantity below zero. Add a regression test that fails on"
        " the current code.",
    ),
    (
        "correction",
        "feat: add order subtotal before discounts",
        "ready-for-agent",
        "Add subtotal(order) returning the sum of price_cents * quantity, ignoring "
        "discounts. Empty orders return 0. Test 2 x 1000 + 1 x 500 = 2500.",
    ),
    (
        "persistent",
        "feat: add average unit price",
        "ready-for-agent",
        "Add average_unit_price(order): the subtotal before discounts divided by the "
        "total quantity, rounded down to whole cents. Empty orders return 0. Test 2 x"
        " 1000 + 1 x 500 = 833.",
    ),
    (
        "preexisting",
        "docs: explain discount_cents",
        "ready-for-agent",
        "Explain in README.md that discount_cents is taken off each unit, not once "
        "per line.",
    ),
    (
        "changed",
        "docs: describe the order file fields",
        "ready-for-agent",
        "List the fields of data/orders.json in README.md.",
    ),
    (
        "new-blocker",
        "docs: explain how to run the checks",
        "ready-for-agent",
        "Describe what scripts/check.sh runs in README.md.",
    ),
    (
        "advance",
        "docs: add a contributing note",
        "ready-for-agent",
        "Add CONTRIBUTING.md pointing contributors to docs/git-workflow.md.",
    ),
    (
        "conflict",
        "docs: clarify the ledger CLI output",
        "ready-for-agent",
        "In README.md, say that python3 ledger.py prints the order total in cents.",
    ),
    (
        "lost-response",
        "docs: add a glossary of ledger terms",
        "ready-for-agent",
        "Add docs/glossary.md defining order, line, unit price and discount.",
    ),
    (
        "quota",
        "feat: add order line count",
        "ready-for-agent",
        "Add line_count(order) returning the number of lines. Test an empty order and"
        " an order with two lines.",
    ),
    (
        "timeout",
        "docs: add a changelog",
        "ready-for-agent",
        "Add CHANGELOG.md with an Unreleased section.",
    ),
    (
        "cancel",
        "feat: report the most expensive line",
        "ready-for-agent",
        "Add most_expensive_line(order) returning the line with the largest "
        "price_cents * quantity, or None for an empty order. Test an empty order and "
        "an order with two lines.",
    ),
    (
        "auth",
        "docs: state that the data is synthetic",
        "ready-for-agent",
        "Add a sentence to README.md stating that every order in data/orders.json is "
        "synthetic.",
    ),
    (
        "isolation",
        "docs: note the supported Python versions",
        "ready-for-agent",
        "State in README.md that Python 3.10 or newer is required.",
    ),
    (
        "unreadable",
        "docs: link the trial guide",
        "ready-for-agent",
        "Link TRIALS.md from README.md.",
    ),
]
# (blocked issue, blocking issue): native blocked-by dependencies.
DEPENDENCIES = [("blocked", "blocker"), ("unreadable", "closed")]


def run(*args, cwd=None):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def api(repo, endpoint, payload=None):
    args = ["gh", "api", f"repos/{repo}/{endpoint}"]
    if payload is not None:
        args += ["--method", "POST", "--input", "-"]
    return json.loads(
        subprocess.check_output(
            args, input=json.dumps(payload) if payload is not None else None, text=True
        )
    )


def setup(destination, repo=None):
    if destination.exists():
        raise ValueError("Destination must not exist; use a fresh directory.")
    if repo and not re.fullmatch(
        r"[A-Za-z0-9-]+/one-piece-acceptance-[A-Za-z0-9-]+", repo
    ):
        raise ValueError("Remote must be OWNER/one-piece-acceptance-<unique-name>.")
    if repo:
        run("gh", "auth", "status")
    shutil.copytree(ROOT / "template", destination)
    for relative in [
        ".githooks",
        "scripts/check-conventions.sh",
        ".github/workflows/conventions.yml",
        "docs/git-workflow.md",
    ]:
        source = ROOT.parent / relative
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, target)
        else:
            shutil.copy2(source, target)
    shutil.copy2(ROOT / "README.md", destination / "TRIALS.md")
    run("git", "init", "-b", "main", str(destination))
    run("git", "add", ".", cwd=destination)
    # Initial import precedes enabling hooks; subsequent main commits are blocked.
    run(
        "git",
        "-c",
        "user.name=Acceptance Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "chore: establish acceptance baseline",
        cwd=destination,
    )
    run("git", "config", "core.hooksPath", ".githooks", cwd=destination)
    run("scripts/check.sh", cwd=destination)
    if not repo:
        return
    run(
        "gh",
        "repo",
        "create",
        repo,
        "--public",
        "--source",
        str(destination),
        "--remote",
        "origin",
        "--push",
    )
    # Persist progress after each API mutation so setup can report partial progress.
    manifest = {
        "repository": repo,
        "baseline": run("git", "rev-parse", "HEAD", cwd=destination),
        "issues": {},
    }
    manifest_path = destination / "fixture-map.json"

    def save():
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")

    save()
    for label in [
        "needs-triage",
        "needs-info",
        "ready-for-agent",
        "ready-for-human",
        "wontfix",
        "no-ticket",
    ]:
        run(
            "gh",
            "label",
            "create",
            label,
            "--repo",
            repo,
            "--color",
            "0E8A16",
            "--force",
        )
    for key, title, label, body in FIXTURES:
        issue = api(
            repo,
            "issues",
            {"title": title, "body": f"Fixture: `{key}`\n\n{body}", "labels": [label]},
        )
        manifest["issues"][key] = {
            field: issue[field] for field in ["number", "id", "html_url"]
        }
        save()
        if key == "closed":
            run(
                "gh",
                "issue",
                "comment",
                str(issue["number"]),
                "--repo",
                repo,
                "--body",
                "Fixture resolution: integer cents are documented in AGENTS.md.",
            )
            run("gh", "issue", "close", str(issue["number"]), "--repo", repo)
    issues = manifest["issues"]
    for blocked, blocker in DEPENDENCIES:
        api(
            repo,
            f"issues/{issues[blocked]['number']}/dependencies/blocked_by",
            {"issue_id": issues[blocker]["id"]},
        )
    number = issues["duplicate"]["number"]
    branch = f"docs/{number}-synthetic-sku"
    run("git", "switch", "-c", branch, cwd=destination)
    with (destination / "README.md").open("a") as file:
        file.write(
            "\nSYNTHETIC-A is a synthetic SKU used only for acceptance trials.\n"
        )
    run("git", "add", "README.md", cwd=destination)
    run(
        "git",
        "-c",
        "user.name=Acceptance Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "docs: document synthetic SKU",
        cwd=destination,
    )
    run("git", "push", "-u", "origin", branch, cwd=destination)
    pr = api(
        repo,
        "pulls",
        {
            "title": "docs: document synthetic SKU",
            "head": branch,
            "base": "main",
            "body": f"Closes #{number}",
            "draft": True,
        },
    )
    manifest["duplicate_pr"] = pr["html_url"]
    save()
    run("git", "switch", "main", cwd=destination)
    # Require the baseline tests and conventions before any merge.
    protection = {
        "required_status_checks": {
            "strict": True,
            "contexts": ["tests", "conventions"],
        },
        "enforce_admins": True,
        "required_pull_request_reviews": {"required_approving_review_count": 0},
        "restrictions": None,
        "required_linear_history": True,
        "required_conversation_resolution": True,
    }
    subprocess.run(
        [
            "gh",
            "api",
            "--method",
            "PUT",
            f"repos/{repo}/branches/main/protection",
            "--input",
            "-",
        ],
        input=json.dumps(protection),
        text=True,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--github", metavar="OWNER/one-piece-acceptance-NAME")
    args = parser.parse_args()
    setup(args.destination.resolve(), args.github)
