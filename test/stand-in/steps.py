"""The stand-in's map of files to steps, steps.map beside this file, for run.sh.

  python3 steps.py changed <root> <step> ...   the steps that cover the files changed against origin/main, one a line
  python3 steps.py check <root> <step> ...     fails when a file of the repository, or a line of the map, is wrong

<step> ... are run.sh's steps. A changed file is one that differs between the working tree and where this branch left
origin/main: committed on this branch since, changed and not committed, or new and not ignored. Each problem is printed
with FAIL and the run ends 1.
"""
import fnmatch
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def read_map():
    lines = []
    with open(os.path.join(HERE, "steps.map"), encoding="utf-8") as f:
        for number, line in enumerate(f, 1):
            words = line.split("#", 1)[0].split()
            if words:
                lines.append((number, words[0], words[1:]))
    return lines


def steps_for(path, lines, steps):
    """The steps a file's first matching line gives, or None when no line matches."""
    for number, pattern, named in lines:
        if not fnmatch.fnmatchcase(path, pattern):
            continue
        if named == ["all"]:
            return list(steps)
        if named == ["none"]:
            return []
        if named == ["file-named"]:
            name = os.path.splitext(os.path.basename(path))[0]
            return [name] if name in steps else None
        return named
    return None


def git(root, *args):
    ran = subprocess.run(["git", "-C", root, *args], capture_output=True, text=True)
    if ran.returncode != 0:
        sys.exit(f"FAIL git {' '.join(args)}: {ran.stderr.strip()}")
    return [p for p in ran.stdout.split("\n") if p]


def changed(root):
    subprocess.run(["git", "-C", root, "fetch", "-q", "origin", "main"], capture_output=True)
    base = git(root, "merge-base", "origin/main", "HEAD")[0]
    files = set(git(root, "diff", "--name-only", base))
    files |= set(git(root, "ls-files", "--others", "--exclude-standard"))
    return sorted(files)


def main():
    command, root, steps = sys.argv[1], sys.argv[2], sys.argv[3:]
    lines = read_map()
    if command == "changed":
        files = changed(root)
        uncovered = [p for p in files if steps_for(p, lines, steps) is None]
        if uncovered:
            for p in uncovered:
                print(f"FAIL {p} is in no line of test/stand-in/steps.map. Add the steps that cover it, or none.")
            sys.exit(1)
        wanted = {s for p in files for s in steps_for(p, lines, steps)}
        for s in steps:
            if s in wanted:
                print(s)
        return
    if command == "check":
        problems = []
        for number, pattern, named in lines:
            if named in (["all"], ["none"], ["file-named"]):
                continue
            if not named:
                problems.append(f"steps.map line {number}, {pattern}, names no step")
            for s in named:
                if s not in steps:
                    problems.append(f"steps.map line {number}, {pattern}, names {s}, which is not a step of run.sh")
        for p in git(root, "ls-files"):
            if steps_for(p, lines, steps) is None:
                problems.append(f"{p} is in no line of steps.map, or its line names a step run.sh does not have")
        for problem in problems:
            print(f"FAIL {problem}")
        if problems:
            sys.exit(1)
        print("ok - every file of the repository is in a line of steps.map, and each line names run.sh's steps")
        return
    sys.exit(__doc__)


main()
