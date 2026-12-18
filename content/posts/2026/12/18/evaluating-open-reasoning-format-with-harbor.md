---
title: "Evaluating Open Reasoning Format with Harbor and Podman"
description: "How I used the open-source Harbor framework, ATIF trajectories, and Podman sandboxes to run controlled A/B evaluations of Open Reasoning Format (ORF) on coding agents."
date: 2026-12-18T17:00:00+01:00
image: /img/open-reasoning-format/harbor-orf-banner.jpg
tags:
  - ai-agents
  - generative-ai
  - agentic-development
  - gemini
  - evaluation
  - harbor
  - podman
similar:
  - "posts/2026/07/21/open-reasoning-format-encoding-and-remembering-agentic-behavior.md"
  - "posts/2026/11/12/evaluating-adk-java-and-kotlin-agents-with-dokimos.md"
---

Back in July, I introduced [Open Reasoning Format (ORF)]({{< ref "/posts/2026/07/21/open-reasoning-format-encoding-and-remembering-agentic-behavior.md" >}}), a lightweight, file-based format that lets AI coding agents record traps they hit and retrieve those playbooks in future sessions.

Early on, I tested ORF with my own scripts and small local scenarios. That proved the idea, though informal checks only get you so far. Once an agent runs shell commands, edits files, and installs dependencies, eyeballing a few runs or checking the final text reply does not tell you whether a skill, prompt tweak, or memory format actually improves reliability. You need proper, reproducible evaluations inside isolated environments.

To put ORF through a stricter test, I turned to [Harbor](https://www.harborframework.com/), an open-source framework that is fast becoming the standard way to benchmark and evaluate sandboxed AI agents.

> [!NOTE]
> Want to jump straight to the code and docs?
> - ORF Harbor tasks and runner scripts: [github.com/glaforge/open-reasoning-format](https://github.com/glaforge/open-reasoning-format)
> - Harbor framework and documentation: [harborframework.com](https://www.harborframework.com/) ([docs](https://docs.harborframework.com/))

## What Harbor Is and How It Works

Created by the team behind [Terminal-Bench](https://www.tbench.ai/) and licensed under Apache-2.0, [Harbor](https://github.com/harbor-framework/harbor) is a harness for running coding and terminal agents inside isolated sandboxes. It is used across public benchmarks like Terminal-Bench and [SWE-bench](https://www.swebench.com/), powers benchmarks hosted on [Kaggle Benchmarks](https://www.kaggle.com/benchmarks), and integrates more than 40 agent harnesses out of the box (including [Antigravity CLI](https://antigravity.google/product/antigravity-cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview), [Codex](https://openai.com/codex/), and [OpenHands](https://github.com/All-Hands-AI/OpenHands)).

Instead of mixing benchmark prompts into Python scripts, Harbor packages each [evaluation task](https://docs.harborframework.com/tasks/overview) as a plain directory you can check into Git:

```text
my-task/
├── instruction.md         # Prompt given to the agent
├── task.toml              # Timeouts, CPU/memory, metadata
├── environment/Dockerfile # Starting workspace & dependencies
├── solution/solve.sh      # Reference solution for checks
└── tests/test.sh          # Verification script after run
```

For every trial, Harbor spins up a fresh container from `environment/Dockerfile`, hands the agent `instruction.md`, waits for the agent to finish, and runs `tests/test.sh` to write a numeric reward (for example, `1` for pass, `0` for fail).

Before spending API credits on a real model, Harbor also gives you two deterministic built-in agents for sanity-checking your tasks: `oracle` runs `solution/solve.sh` and should score `1.0`, while `nop` does nothing and should score `0.0`.

## Grading Both the Outcome and the Trajectory (ATIF)

Testing only the final workspace state (`tests/test.sh`) misses half the picture. An agent might pass a test suite after burning 100 unnecessary steps in a debugging loop, or it might try to cheat by editing the test files. On the flip side, looking only at a conversation log doesn't prove the code on disk actually works.

Harbor pairs outcome verification with standardized trajectory recording using **ATIF** ([Agent Trajectory Interchange Format](https://atif.harborframework.com/)). After each run, Harbor converts the agent's native session logs into an open JSON/JSONL schema (`agent/trajectory.json`, with ATIF v2 adding `.atif.jsonl` event streams) capturing every message, reasoning step, tool call, environment observation, token count, and dollar cost.

![Outcome verification and ATIF trajectory analysis in Harbor](/img/open-reasoning-format/harbor-outcome-vs-atif-sketchnote.jpg)

Having every agent emit the same ATIF format makes three things straightforward:

- Browse step-by-step traces visually with `harbor view`.
- Compute custom behavioral metrics programmatically, such as whether an agent actually consulted ORF before writing code.
- Run `harbor analyze` to have an evaluator agent inspect `agent/trajectory.json`, `result.json`, and `tests/` against a rubric. Out of the box, it checks for reward hacking (like modifying test scripts or forging reward files) and underspecified instructions, and you can pass your own rubric for custom workflow checks.

## Running Locally with Podman (and at Scale on Google Cloud)

Harbor defaults to Docker locally, which was a small hurdle for me because Docker isn't allowed on my corporate MacBook. Fortunately, Harbor supports [Podman](https://podman.io/) natively via `-e podman`. With a running Podman machine and Compose configured, all my local containers and bind mounts ran rootless under Podman without touching Docker:

```bash
uvx harbor run -e podman -a oracle -n 1 --memory ignore \
  -p evals/harbor/tasks
```

Here `-e podman` switches the container backend to Podman, `-a oracle` runs the reference solution (swap it for `nop` to verify the `0.0` baseline), and `-n 1 --memory ignore` runs one trial at a time so Harbor stays within macOS Podman's default VM memory limit.

When you outgrow local runs, the exact same Harbor task folders scale to the cloud. Just this week, Google Cloud announced [Evaluating sandbox agents with Harbor on Gemini platform](https://developers.googleblog.com/en/evaluating-sandbox-agents-with-harbor-on-gemini-platform/) (in Public Preview). Instead of managing containers on your laptop, the Gemini platform evaluation service takes your Harbor task directories and runs them inside [gVisor](https://gvisor.dev/) sandboxes on short-lived [Compute Engine](https://cloud.google.com/compute) VMs in your own GCP project and VPC, writing logs and ATIF trajectories to [Cloud Storage](https://cloud.google.com/storage) and tracking versioned datasets on a leaderboard.

That blog post walks through a pattern called **skill ablation**: running the exact same task twice, once without a [`SKILL.md`](https://agentskills.io/) guide and once with it, to measure whether the extra context truly helps. That maps directly to testing ORF.

## Putting ORF Through a Cold vs. Warm A/B Test

To run a controlled A/B comparison, I packaged my 4 ORF benchmark scenarios (`atomic-writer`, `frontmatter-parser`, `subprocess-pipe`, and `langchain4j-gemini`) as Harbor tasks and paired them with 2 real-world issues from SWE-bench Verified (`astropy__astropy-12907` and `django__django-10914`).

After verifying every task scored `1.0` with `oracle` and `0.0` with `nop` under Podman, I ran `gemini-cli` with `gemini-2.5-flash` under two conditions (yeah, I know, I'll have to update this setup to use more recent Gemini models like Gemini 4 Hydrogen and switch to `antigravity-cli` instead, which Harbor also supports out of the box now that Gemini CLI is being discontinued):

- In the Cold (no-ORF) run, the container got the plain Harbor task with no experience files, no `manage-experience` skill, and no ORF prompt.
- In the Warm (with-ORF) run, the container and prompt stayed identical, except `./experiences` and `./manage-experience` were mounted read-only outside the repo directory (so SWE-bench's `git clean -fd` test setup never deletes them), `--skill "$PWD/manage-experience"` was attached, and a short instruction told the agent to check ORF Phase 1 before editing code.

Here is the Warm `harbor run` invocation used by my runner script:

```bash
uvx harbor run -e podman -a gemini-cli -m gemini/gemini-2.5-flash \
  -n 1 --memory ignore -p evals/harbor/tasks \
  --ae ORF_EXPERIENCES_DIR=/orf/experiences \
  --skill "$PWD/manage-experience" \
  --extra-instruction-path evals/harbor/prompts/orf_warm_instruction.md \
  --mounts "[
    {\"type\":\"bind\",\"source\":\"$PWD/experiences\",\"target\":\"/orf/experiences\",\"read_only\":true},
    {\"type\":\"bind\",\"source\":\"$PWD/manage-experience\",\"target\":\"/orf/manage-experience\",\"read_only\":true}
  ]"
```

This is an initial single-pass experiment (one trial per task across 6 tasks) rather than a multi-seed statistical benchmark. Here is how the 6 tasks compared:

| Task | Cold | Warm | Cold Steps | Warm Steps | Cold Time | Warm Time |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `atomic-writer` | 1.0 | 1.0 | 13 | 23 | 11.4s | 16.7s |
| `frontmatter-parser` | 1.0 | 1.0 | 27 | 39 | 23.4s | 40.9s |
| `langchain4j-gemini` | 0.0 | **1.0** | 113 | **75** | 333.4s | **100.4s** |
| `subprocess-pipe` | 1.0 | 1.0 | 19 | 23 | 17.1s | 14.1s |
| `astropy__astropy-12907` | 1.0 | 1.0 | 47 | 59 | 36.5s | 48.5s |
| `django__django-10914` | 0.0 | **1.0** | 109 | **95** | 307.2s | **141.1s** |
| **Total / Pass Rate** | **4/6 (66.7%)** | **6/6 (100%)** | **328** | **314** | **729.0s** | **361.7s** |

Overall, Warm runs improved the pass rate from **66.7% to 100%**, cut total agent execution time by **50%** (from 729s down to 362s), and reduced total input tokens by **33%** (6.56M down to 4.41M).

Inspecting the ATIF trajectories made the results much more interesting than a simple pass/fail table:

1. On `langchain4j-gemini`, where fast-moving SDK details trip up agents, the Cold run searched the web, grabbed an outdated `gemini-1.5-flash` snippet, burned 113 steps and 333 seconds debugging Maven builds, and still failed the model check. The Warm run called `experiences.py`, read `EXP-20260721-0001`, followed the playbook's Maven setup and recommended model right away, and passed in 75 steps and 100 seconds (3.3x faster, with 67% fewer input tokens).
2. On the three smaller Python tasks (`atomic-writer`, `frontmatter-parser`, `subprocess-pipe`), the model already writes safe atomic replaces and `proc.communicate()` cold. Calling ORF's progressive-disclosure CLI added roughly 4 to 12 extra steps of discovery overhead on tasks the model could already solve directly.
3. On `astropy__astropy-12907`, even though `experiences/` contains an Astropy playbook (`EXP-20260722-0001`), the ATIF trace showed the Warm agent ran `list-categories`, saw `python-scripting` described as playbooks for *"Python 3 automation tools and CLI applications"*, decided that didn't match scientific modeling, and stopped consulting ORF. A pass/fail score alone would never have revealed that the `INDEX.md` category description filtered out a relevant playbook.

Running `harbor view` gives you a local web UI over those ATIF trajectories, with tabs for the agent steps, verifier output, artifacts, and analysis. Below is the `langchain4j-gemini` Warm trace showing `gemini-cli` executing all three Phase 1 ORF commands (`list-categories`, `get-frontmatter`, and `read-experience`) in the opening steps, alongside per-step timings and token counts:

![Harbor view UI displaying the ATIF trajectory for the Warm langchain4j-gemini trial and its Phase 1 ORF calls](/img/open-reasoning-format/harbor-view-trajectory.jpg)

## Wrap-up

Running controlled evaluations takes a little upfront work, though Harbor makes the task format clean enough that you can verify everything locally with Podman and later run the exact same suite at scale on [Gemini platform](https://developers.googleblog.com/en/evaluating-sandbox-agents-with-harbor-on-gemini-platform/) or any cloud sandbox provider. If you want to try the Harbor tasks and runner scripts yourself, they live in the [Open Reasoning Format repository](https://github.com/glaforge/open-reasoning-format), and the [Harbor documentation](https://docs.harborframework.com/) is a quick read to get started. Let me know in the comments or on social media if you try this setup, or which benchmarks and agent harnesses you are running with Harbor.
