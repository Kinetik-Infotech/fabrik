"""The stand-in's map of files to steps, steps.map beside this file, for run.sh.

  python3 steps.py changed <root> <step> ...   the steps that cover the files changed against origin/main, one a line
  python3 steps.py why <root> <step> ...       the same, with each changed file and what it gave, on stderr
  python3 steps.py check <root> <step> ...     fails when a file of the repository, or a line of the map, is wrong

<step> ... are run.sh's steps. A changed file is one that differs between the working tree and where this branch left
origin/main: committed on this branch since, changed and not committed, or new and not ignored. CHANGED_BASE, a commit,
replaces where the branch left origin/main, as the runner's own test sets it. Each problem is printed with FAIL and the
run ends 1.

Two words of steps.map read what changed in a file, not only that it changed:

  by-sql    a file of SQL statements. Each statement a changed line falls in, in the file now or as it was, names the
            database objects it makes or changes: a function, a table, a view, a policy's table, a trigger's function.
            Each function of the SQL files that build the database and names one of them is changed with it, and so on.
            A table changes with a function a trigger or policy on it calls. That holds when the function's code
            changed, or a function it calls changed, and not when it names a changed function only in a string.
            The steps are those whose files, as steps.map gives them, or whose part of run.sh, name one of those objects.
  by-step   run.sh itself. A changed line in a step's part runs that step. A changed line in a shell function, or in a
            setting the steps read, runs the steps that call or read it. A changed line in the build runs the step
            after "else". Any other line is the runner's own, which the runner's own test checks, so it runs no step.

Steps named after either word always run, and the step after "else" runs where no other does: "by-sql upgrades else
stored" runs upgrades, which checks that the files build what the upgrades do, and stored when no step names what
changed. The files steps.map reads by-sql are the files that build the database, and the one it reads by-step is run.sh.
"""
import fnmatch
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
RUN_SH = "test/stand-in/run.sh"
READERS = ("by-sql", "by-step")


def reader(named):
    """For a line that reads its file: its word, the steps that always run, and the step after "else". Else None."""
    if not named or named[0] not in READERS:
        return None
    rest = named[1:]
    if "else" in rest:
        at = rest.index("else")
        return named[0], rest[:at], (rest[at + 1:] or [None])[0]
    return named[0], rest, None


def build_sql(lines):
    """The SQL files that build the database, which steps.map reads by-sql: a function in one of them that names a
    changed object is changed with it."""
    return [pattern for _, pattern, named in lines if (reader(named) or ("",))[0] == "by-sql" and "*" not in pattern]


def special(named):
    return named in (["all"], ["none"], ["file-named"]) or reader(named) is not None


def read_map():
    lines = []
    with open(os.path.join(HERE, "steps.map"), encoding="utf-8") as f:
        for number, line in enumerate(f, 1):
            words = line.split("#", 1)[0].split()
            if words:
                lines.append((number, words[0], words[1:]))
    return lines


def line_for(path, lines):
    for number, pattern, named in lines:
        if fnmatch.fnmatchcase(path, pattern):
            return named
    return None


def plain_steps(path, lines, steps):
    """The steps a file's first matching line gives without reading the file, or None when no line matches."""
    named = line_for(path, lines)
    if named is None:
        return None
    if named == ["all"]:
        return list(steps)
    if named == ["none"] or reader(named):
        return []
    if named == ["file-named"]:
        name = os.path.splitext(os.path.basename(path))[0]
        return [name] if name in steps else None
    return named


def git(root, *args, check=True):
    ran = subprocess.run(["git", "-C", root, *args], capture_output=True, text=True)
    if ran.returncode != 0:
        if not check:
            return None
        sys.exit(f"FAIL git {' '.join(args)}: {ran.stderr.strip()}")
    return ran.stdout


def base_of(root):
    if os.environ.get("CHANGED_BASE"):
        return os.environ["CHANGED_BASE"]
    subprocess.run(["git", "-C", root, "fetch", "-q", "origin", "main"], capture_output=True)
    return git(root, "merge-base", "origin/main", "HEAD").strip()


def changed(root, base):
    files = set(p for p in git(root, "diff", "--name-only", base).split("\n") if p)
    files |= set(p for p in git(root, "ls-files", "--others", "--exclude-standard").split("\n") if p)
    return sorted(files)


def text_now(root, path):
    try:
        with open(os.path.join(root, path), encoding="utf-8", errors="replace") as f:
            return f.read()
    except FileNotFoundError:
        return ""


def text_then(root, base, path):
    return git(root, "show", f"{base}:{path}", check=False) or ""


def changed_lines(root, base, path):
    """The lines changed in the file now, and the lines removed from it as it was, each counted from 1."""
    diff = git(root, "diff", "-U0", base, "--", path)
    now, then = set(), set()
    if not diff and not text_then(root, base, path):
        return set(range(1, text_now(root, path).count("\n") + 2)), set()
    for m in re.finditer(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", diff, re.M):
        old, olds, new, news = int(m[1]), int(m[2] or 1), int(m[3]), int(m[4] or 1)
        then.update(range(old, old + olds))
        now.update(range(new, new + news))
        # A pure deletion changes the place between two lines of the file now.
        if news == 0:
            now.update({new, new + 1})
    return now, then


# --- SQL ---------------------------------------------------------------------------------------------------------------

def statements(sql):
    """The file's statements, each (first line, last line, text), split at each semicolon outside quotes and comments."""
    out, start, i, line, n = [], 0, 0, 1, len(sql)
    first = None
    while i < n:
        c = sql[i]
        if c == "\n":
            line += 1
            i += 1
            continue
        if first is None and not c.isspace():
            first = line
        if sql.startswith("--", i):
            j = sql.find("\n", i)
            i = n if j < 0 else j
            continue
        if sql.startswith("/*", i):
            j = sql.find("*/", i + 2)
            j = n if j < 0 else j + 2
            line += sql.count("\n", i, j)
            i = j
            continue
        if c == "'":
            j = i + 1
            while j < n:
                if sql[j] == "'" and sql.startswith("''", j):
                    j += 2
                    continue
                if sql[j] == "'":
                    break
                j += 1
            line += sql.count("\n", i, j)
            i = j + 1
            continue
        if c == "$":
            m = re.match(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$", sql[i:i + 64])
            if m:
                tag = m[0]
                j = sql.find(tag, i + len(tag))
                j = n if j < 0 else j + len(tag)
                line += sql.count("\n", i, j)
                i = j
                continue
        if c == ";":
            out.append((first or line, line, sql[start:i + 1]))
            start, first = i + 1, None
        i += 1
    if sql[start:].strip():
        out.append((first or line, line, sql[start:]))
    return out


NAME = r'"?([A-Za-z_][\w$]*)"?\.\s*"?([A-Za-z_][\w$]*)"?|"?([A-Za-z_][\w$]*)"?'
OBJECT = [
    r"create\s+(?:or\s+replace\s+)?(?:function|procedure)\s+(?P<o>NAME)",
    r"create\s+(?:or\s+replace\s+)?(?:materialized\s+)?view\s+(?:if\s+not\s+exists\s+)?(?P<o>NAME)",
    r"create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?(?P<o>NAME)",
    r"create\s+type\s+(?P<o>NAME)",
    r"create\s+sequence\s+(?:if\s+not\s+exists\s+)?(?P<o>NAME)",
    r"alter\s+(?:table|function|view|type|sequence)\s+(?:if\s+exists\s+)?(?:only\s+)?(?P<o>NAME)",
    r"drop\s+(?:table|function|view|type|sequence|trigger\s+(?:if\s+exists\s+)?\w+\s+on)\s+(?:if\s+exists\s+)?(?P<o>NAME)",
    r"create\s+(?:unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(?:\w+\s+)?on\s+(?:only\s+)?(?P<o>NAME)",
    r"create\s+policy\s+(?:\"[^\"]*\"|\w+)\s+on\s+(?P<o>NAME)",
    r"(?:create|drop)\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+\w+\s+.*?\bon\s+(?P<o>NAME)",
    r"comment\s+on\s+(?:function|table|view|column|type)\s+(?P<o>NAME)",
    r"(?:grant|revoke)\s+.*?\bon\s+(?:function|table|sequence|all\s+\w+\s+in\s+schema)?\s*(?P<o>NAME)",
    r"insert\s+into\s+(?P<o>NAME)",
    r"update\s+(?P<o>NAME)",
    r"delete\s+from\s+(?P<o>NAME)",
]
OBJECT = [re.compile(p.replace("NAME", NAME), re.I | re.S) for p in OBJECT]
TRIGGER_RUNS = re.compile(r"execute\s+(?:function|procedure)\s+(?P<o>NAME)".replace("NAME", NAME), re.I)
# A trigger runs its function, and a policy the functions its conditions call, whenever its table is read or written.
ATTACHES = re.compile(r"create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+\w+\s+.*?\bon\s+(?P<table>NAME).*?"
                      r"execute\s+(?:function|procedure)\s+(?P<runs>NAME)"
                      r"|(?:create|alter)\s+policy\s+(?:\"[^\"]*\"|\w+)\s+on\s+(?P<ptable>NAME)(?P<conditions>.*)"
                      .replace("NAME", NAME), re.I | re.S)
STRING = re.compile(r"'(?:[^']|'')*'")
KEYWORDS = {"if", "not", "exists", "only", "or", "replace", "public", "all", "set", "select", "where", "the"}


def objects_of(text, schemas):
    """The objects a statement makes or changes, each (schema or None, name), by the way the statement starts: a trigger
    also gives the function it runs. A statement that starts no other way, such as a do block, gives each
    schema-qualified object it names."""
    body = re.sub(r"--[^\n]*", "", text).strip()
    found = set()

    def add(m):
        schema, name, bare = m.group(2), m.group(3), m.group(4)
        if name:
            found.add((schema.lower(), name.lower()))
        elif bare and bare.lower() not in KEYWORDS:
            found.add((None, bare.lower()))

    for pattern in OBJECT:
        m = pattern.match(body)
        if m:
            add(m)
            break
    if re.match(r"(?:create|drop)\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger", body, re.I):
        m = TRIGGER_RUNS.search(body)
        if m:
            add(m)
    if not found:
        for schema, name in re.findall(r"\b([a-z_]\w*)\.([a-z_]\w*)\b", body, re.I):
            if schema.lower() in schemas:
                found.add((schema.lower(), name.lower()))
    return found


WORD = re.compile(r"[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?")


def words(text):
    """The names a text holds, each schema.name and each part of it, in lower case."""
    found = set()
    for w in WORD.findall(text):
        w = w.lower()
        found.add(w)
        if "." in w:
            found.update(w.split("."))
    return found


def named_in(obj, held):
    """Whether a text whose words are held names the object: as schema.name, or by its name alone where it is long and
    unlikely to mean anything else."""
    schema, name = obj
    if schema and f"{schema}.{name}" in held:
        return True
    return (schema is None or ("_" in name and len(name) >= 8)) and name in held


def sql_objects(root, base, path, schemas):
    now_lines, then_lines = changed_lines(root, base, path)
    found = set()
    for lines, text in ((now_lines, text_now(root, path)), (then_lines, text_then(root, base, path))):
        if not lines or not text:
            continue
        parts = statements(text)
        for k, (first, last, body) in enumerate(parts):
            # A changed line between two statements, a comment or a blank line, belongs to the statement after it.
            begin = parts[k - 1][1] + 1 if k else 1
            if any(begin <= l <= last for l in lines):
                found |= objects_of(body, schemas)
    return found


class Build:
    """The functions of the SQL files that build the database, read once."""

    def __init__(self, root, paths):
        self.functions = []
        self.schemas = set()
        attached = []
        for path in paths:
            text = text_now(root, path)
            self.schemas |= {s.lower() for s in re.findall(r"create\s+schema\s+(?:if\s+not\s+exists\s+)?\"?(\w+)", text, re.I)}
            for _, _, body in statements(text):
                plain = re.sub(r"--[^\n]*", "", body).strip()
                m = re.match(r"create\s+(?:or\s+replace\s+)?(?:function|procedure)\s+" + NAME, plain, re.I)
                if m and m.group(1):
                    # Its names, and those outside its strings: a message such as 'Use fabrik_save_version', or a
                    # value it compares, names no function it calls.
                    self.functions.append(((m.group(1).lower(), m.group(2).lower()), words(plain), words(STRING.sub("''", plain))))
                else:
                    m = ATTACHES.match(plain)
                    if m and m.group("table"):
                        # Each NAME is three groups: schema, name, and a bare name; a table is taken only with its schema.
                        attached.append((m.group(2, 3), words(m.group("runs"))))
                    elif m and m.group("ptable"):
                        attached.append((m.group(10, 11), words(m.group("conditions"))))
        self.schemas |= {"auth", "storage", "public", "extensions", "vault", "cron"}
        # A table changes with the function a trigger on it runs, or a policy on it calls.
        self.attached = [((schema.lower(), name.lower()), held) for (schema, name), held in attached if schema]

    def callers(self, objects):
        """The objects, each function of the build that names one of them, and so on, and each table whose trigger or
        policy runs one of them. A function a trigger runs changes its table's every save only when it, or a function it
        calls, changed, not when it names a changed function only in a string, as a trigger that reads which function
        saved a version does: so a table is taken only for a function reached through names outside strings."""
        seen, code, queue = set(objects), set(objects), list(objects)
        while queue:
            obj = queue.pop()
            for caller, held, outside in self.functions:
                if caller not in seen and named_in(obj, held):
                    seen.add(caller)
                    queue.append(caller)
                if obj in code and caller not in code and named_in(obj, outside):
                    code.add(caller)
                    queue.append(caller)
            if obj in code:
                for table, held in self.attached:
                    if table not in code and named_in(obj, held):
                        seen.add(table)
                        code.add(table)
                        queue.append(table)
        return seen


# --- run.sh ------------------------------------------------------------------------------------------------------------

def run_sh_parts(text, steps):
    """Each line of run.sh, as ("step", name), ("function", name), ("setting", name), ("build", None) or (None, None).
    A step is a case of the function step(), or a function of its own, step_<name>. A function defined inside another
    is part of it. The build runs from initdb to the line that starts the steps after it."""
    lines = text.split("\n")
    owner = [(None, None)] * (len(lines) + 2)
    in_case, current, function, depth, build = False, None, None, 0, False
    for number, line in enumerate(lines, 1):
        if line.startswith('"$PG/initdb"'):
            build = True
        if re.match(r"^for name in (\$\(ordered\)|\$STEPS)", line) and build:
            build = False
        if line.startswith("step() {"):
            in_case = True
            continue
        if in_case:
            m = re.match(r"^([a-z][a-z-]*)\)\s*$", line)
            if m and m[1] in steps:
                current = m[1]
            if re.match(r"^  esac\s*$", line):
                in_case, current = False, None
                continue
            owner[number] = ("step", current) if current else (None, None)
            continue
        opens = re.match(r"^([a-z_]+)\(\)\s*\{", line)
        if opens and function is None:
            name = opens[1]
            as_step = name[5:].replace("_", "-") if name.startswith("step_") else None
            function = ("step", as_step) if as_step in steps else ("function", name)
        if function:
            owner[number] = function
            if re.match(r"^[a-z_]+\(\)\s*\{\s*$", line):
                depth += 1
            elif re.match(r"^\}\s*$", line):
                depth -= 1
            if depth <= 0:
                function, depth = None, 0
            continue
        m = re.match(r"^([A-Z_]+)=", line)
        if m and m[1] not in ("STEPS", "NO_BUILD", "OWN_DATABASE", "FIRST", "ALONE", "LAST"):
            owner[number] = ("setting", m[1])
        elif build:
            owner[number] = ("build", None)
    return owner


def step_bodies(text, steps):
    """Each step's part of run.sh, and each shell function's, without their comments."""
    bodies = {s: [] for s in steps}
    functions = {}
    lines = text.split("\n")
    for number, (kind, name) in enumerate(run_sh_parts(text, steps)[1:], 1):
        line = re.sub(r"(^|\s)#.*", "", lines[number - 1]) if number <= len(lines) else ""
        if kind == "step":
            bodies[name].append(line)
        elif kind == "function":
            functions.setdefault(name, []).append(line)
    return {s: "\n".join(b) for s, b in bodies.items()}, {f: "\n".join(b) for f, b in functions.items()}


def run_sh_steps(root, base, steps, fallback):
    now_lines, then_lines = changed_lines(root, base, RUN_SH)
    picked = set()
    for lines, text in ((now_lines, text_now(root, RUN_SH)), (then_lines, text_then(root, base, RUN_SH))):
        if not lines or not text:
            continue
        owner = run_sh_parts(text, steps)
        bodies, functions = step_bodies(text, steps)
        # The build is the fallback step's: a function or setting the build uses runs it, as a change to the build does.
        bodies = dict(bodies)
        bodies[fallback] = bodies.get(fallback, "") + "\n" + "\n".join(
            re.sub(r"(^|\s)#.*", "", l) for l, (kind, _) in zip(text.split("\n"), owner[1:]) if kind == "build")
        for l in lines:
            kind, name = owner[l] if l < len(owner) else (None, None)
            if kind == "step":
                picked.add(name)
            elif kind == "build":
                picked.add(fallback)
            elif kind in ("function", "setting"):
                # The steps that call the function, as a command, or read the setting, through the functions that do.
                names, queue = {name}, [name]
                while queue:
                    word = queue.pop()
                    pattern = (re.compile(r"\$\{?" + re.escape(word) + r"\b") if kind == "setting" and word == name
                               else re.compile(r"(?:^|[;&|({]|\$\(|\bthen|\bdo|\belse|\|\||&&|!)\s*" + re.escape(word) + r"(?=[\s;|&)`]|$)", re.M))
                    for f, body in functions.items():
                        if f not in names and pattern.search(body):
                            names.add(f)
                            queue.append(f)
                    picked |= {s for s, body in bodies.items() if pattern.search(body)}
    return picked & set(steps)


# --- steps' own files --------------------------------------------------------------------------------------------------

def run_sh_list(text, name):
    m = re.search(r'^' + name + r'="([^"]*)"', text, re.M)
    return m[1].split() if m else []


def database_steps(root, steps):
    """The steps that run fabrik's database functions: each with a copy of the build, and each that sets a database up itself."""
    text = text_now(root, RUN_SH)
    own = set(run_sh_list(text, "OWN_DATABASE"))
    return [s for s in steps if s not in run_sh_list(text, "NO_BUILD") or s in own]


def is_made(text):
    """A file made from others by a script, which names what they name and checks nothing itself."""
    return "do not change this file by hand" in text[:400]


def step_texts(root, lines, steps):
    """The names each step's own files hold: its part of run.sh, the stand-in's and tests' files steps.map gives it,
    and each other file steps.map gives it and at most two other steps. A file steps.map gives more steps, such as the
    connector Worker's, names what any of them might reach, and a step that reaches it names what it asks for in its
    own files. Guides, upgrades and files made from others count for no step."""
    bodies, _ = step_bodies(text_now(root, RUN_SH), steps)
    texts = {s: [bodies.get(s, "")] for s in steps}
    for path in git(root, "ls-files").split("\n"):
        if not path or path in build_sql(lines) or path.endswith(".md") or "/upgrades/" in path or "-upgrades/" in path:
            continue
        if not re.search(r"\.(sql|ts|mjs|js|py|sh|json|html|toml)$", path):
            continue
        # A file-named line gives the step its file is named for, as plain_steps reads it; none and the readers, none.
        covered = plain_steps(path, lines, steps) or []
        own = path.startswith("test/stand-in/") or "/__tests__/" in path or path.endswith("tests.sql")
        if covered and (own or len(covered) <= 3):
            text = text_now(root, path)
            if not is_made(text):
                for s in covered:
                    texts[s].append(text)
    return {s: words("\n".join(t)) for s, t in texts.items()}


def sql_steps(root, base, path, steps, lines, build, texts, why, always, fallback):
    objects = sql_objects(root, base, path, build.schemas)
    reach = build.callers(objects)
    picked = set()
    for obj in reach:
        picked |= {s for s in database_steps(root, steps) if named_in(obj, texts[s])}
    named = sorted(f"{s}.{n}" if s else n for s, n in objects)
    why(f"{path}: changes {', '.join(named) or 'no object'}; {len(reach) - len(objects)} more functions call them")
    if not picked and fallback:
        picked.add(fallback)
    return picked | set(always)


def main():
    command, root, steps = sys.argv[1], sys.argv[2], sys.argv[3:]
    lines = read_map()
    if command in ("changed", "why"):
        why = (lambda m: print(m, file=sys.stderr)) if command == "why" else (lambda m: None)
        base = base_of(root)
        files = changed(root, base)
        uncovered = [p for p in files if plain_steps(p, lines, steps) is None]
        if uncovered:
            for p in uncovered:
                print(f"FAIL {p} is in no line of test/stand-in/steps.map. Add the steps that cover it, or none.")
            sys.exit(1)
        wanted = set()
        build = texts = None
        for p in files:
            read = reader(line_for(p, lines))
            if read and read[0] == "by-sql":
                if build is None:
                    build, texts = Build(root, build_sql(lines)), step_texts(root, lines, steps)
                got = sql_steps(root, base, p, steps, lines, build, texts, why, read[1], read[2])
            elif read:
                got = run_sh_steps(root, base, steps, read[2]) | set(read[1])
            else:
                got = set(plain_steps(p, lines, steps))
            why(f"{p}: {' '.join(s for s in steps if s in got) or 'no step'}")
            wanted |= got
        for s in steps:
            if s in wanted:
                print(s)
        return
    if command == "check":
        problems = []
        for number, pattern, named in lines:
            read = reader(named)
            if read:
                named = read[1] + [read[2]] if read[2] else read[1]
            elif special(named):
                continue
            if not named and not read:
                problems.append(f"steps.map line {number}, {pattern}, names no step")
            for s in named:
                if s not in steps:
                    problems.append(f"steps.map line {number}, {pattern}, names {s}, which is not a step of run.sh")
        for p in git(root, "ls-files").split("\n"):
            if p and plain_steps(p, lines, steps) is None:
                problems.append(f"{p} is in no line of steps.map, or its line names a step run.sh does not have")
        for problem in problems:
            print(f"FAIL {problem}")
        if problems:
            sys.exit(1)
        print("ok - every file of the repository is in a line of steps.map, and each line names run.sh's steps")
        return
    sys.exit(__doc__)


main()
