"""
The standing copy of production's Legacy Archive on a person's computer: what was
downloaded, what they edited since, and bringing the copy up to date.

The copy is laid out as the archive is, and a person edits its pages in place. So
nothing here may take a file on disk for the downloaded one without proof: an
edit overwritten by a download is lost, since nothing else holds it.

The record. <copy>/.footbag-copy/record.jsonl has one line for each file as it
was downloaded: the ETag production gave it, the MD5 of its content, and its size
and times on disk. A file whose size and times still match is unedited; any other
is read and its MD5 compared, so a touched file is not mistaken for an edited one.
The record is appended to as each file lands and rewritten whole at the end, so a
run that stops part way is continued by the next. An empty file beside it,
"updated", carries the time the whole copy was last brought up to date.

How a remote file is known to equal a local one. An ETag is the content's MD5 for
an object written in one piece, and for one written in parts the MD5 of the parts'
MD5s, a dash and the number of parts. The second depends on the part size, which
S3 does not list, so the part sizes the upload tools use are tried. A file that
cannot be proved equal this way is never assumed equal; it is downloaded, unless
the old site's copy holds many megabytes of such files, which stops the run before
any download.

The old site's own copy, the capture. A file there that is proved to be production's
is moved into the copy, so nothing is held twice. It is copied instead when its
content has a second name on the disk, where an edit through one would change the
other, and when the capture is on another disk. Any other file stays where it is.
The capture is marked before the first move, because a backup of what is left would
list only that.

Commands (each says its problems on stderr, on lines starting "ERROR: " or
"WARNING: "):
  need     --listing FILE --capture DIR --copy DIR
           "<files> <bytes> <files of the same size in the capture> <their bytes>
           <bytes of disk a first copy takes> <move, or copy from another disk>"
  refresh  --copy DIR --listing FILE --capture DIR --bucket NAME --aws BIN
           [--prefix P]
           Bring the copy up to date with the listing.
  etag     --copy DIR --key K
           The ETag production gave the file when it was downloaded, or nothing.
  busy     --copy DIR
           "busy" while a run is changing the copy, or nothing.
  holds    --copy DIR
           One value for all the files in the copy, which differs once any changes.
  set-aside --copy DIR --to DIR --holds VALUE
           Rename the copy so it can be deleted; refused while a run is changing it, or
           when it no longer holds what gave that value.
  edits    --copy DIR
           What the person changed, NUL-separated records "<kind> TAB <etag> TAB
           <key>": E edited, N new, M missing, S skipped (an editor's own file),
           L a link or other non-file. The ETag is the downloaded one, or "-".
  published --copy DIR --tree DIR
           Reads NUL-separated "<sha256> TAB <etag> TAB <key>" on stdin: the file
           under --tree is now what production holds for that key, so it becomes
           the downloaded version of it. The person's file takes its content only
           while it still has the sha256 that was published.
"""
from __future__ import annotations

import argparse
import errno
import fcntl
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

OWN = ".footbag-copy"
# Left in the capture before the first file is moved out of it.
MOVED_OUT = ".moved-to-archive-copy"
MB = 1024 * 1024
# The AWS CLI's own part size first, then others that upload tools use.
PART_SIZES = [n * MB for n in (8, 16, 5, 10, 15, 32, 64, 100, 128, 256)]
# The most a run downloads of what the old site's copy holds at the same size.
UNPROVED_LIMIT = 50 * MB
WORKERS = 8
# From here on, one bulk download is quicker than a CLI start for each file.
BULK = 500
SHOWN = 20
# Seconds between the lines saying how far a long read has got.
PROGRESS_EVERY = 5


def error(text: str) -> None:
    print(f"ERROR: {text}", file=sys.stderr, flush=True)


def warning(text: str) -> None:
    print(f"WARNING: {text}", file=sys.stderr, flush=True)


def shown(key: str) -> str:
    """A key on one line, whatever characters it holds."""
    return key if key.isprintable() else repr(key)


def show(title: str, keys: list[str]) -> None:
    if not keys:
        return
    print(f"{title}: {len(keys)}")
    for key in sorted(keys)[:SHOWN]:
        print(f"  {shown(key)}")
    if len(keys) > SHOWN:
        print(f"  ... and {len(keys) - SHOWN} more")


def key_is_safe(key: str) -> bool:
    """Whether a key names a file inside the copy, and not this tool's own folder."""
    parts = key.split("/")
    return bool(key) and "\0" not in key and parts[0] != OWN and not any(p in ("", ".", "..") for p in parts)


def is_editor_file(key: str) -> bool:
    """A file an editor or the desktop leaves beside a page, which nobody publishes."""
    parts = key.split("/")
    return any(p.startswith(".") for p in parts) or parts[-1].endswith(("~", ".bak", ".swp"))


def read_listing(path: str) -> dict[str, tuple[str, int]]:
    """{key: (etag, size)}, folder markers left out."""
    with open(path, encoding="utf-8") as f:
        rows = json.load(f) or []
    return {key: (etag.strip('"'), int(size)) for key, size, etag in rows if not key.endswith("/")}


class Fingerprint:
    """Hashes content as it goes past, then says whether it is what an ETag names."""

    def __init__(self, etag: str, size: int):
        self.etag = etag
        self.whole = hashlib.md5()
        self.parts: list[list] = []
        count = etag.rpartition("-")[2]
        if "-" in etag and count.isdigit():
            for part in PART_SIZES:
                if max(1, -(-size // part)) == int(count):
                    self.parts.append([part, 0, hashlib.md5(), b""])

    def update(self, block: bytes) -> None:
        self.whole.update(block)
        for state in self.parts:
            view = memoryview(block)
            while view:
                part, done, current, digests = state
                take = view[: part - done]
                current.update(take)
                view = view[len(take):]
                state[1] += len(take)
                if state[1] == part:
                    state[1:] = [0, hashlib.md5(), digests + current.digest()]

    def md5(self) -> str:
        return self.whole.hexdigest()

    def matches(self) -> bool:
        if "-" not in self.etag:
            return self.md5() == self.etag
        for _, done, current, digests in self.parts:
            joined = digests + (current.digest() if done or not digests else b"")
            if f"{hashlib.md5(joined).hexdigest()}-{len(joined) // 16}" == self.etag:
                return True
        return False


def fingerprint(path: str, etag: str = "", copy_to: str | None = None) -> Fingerprint:
    out = open(copy_to, "wb") if copy_to else None
    try:
        with open(path, "rb") as f:
            print_of = Fingerprint(etag, os.fstat(f.fileno()).st_size)
            while block := f.read(4 * MB):
                print_of.update(block)
                if out:
                    out.write(block)
    finally:
        if out:
            out.close()
    return print_of


def sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(4 * MB):
            digest.update(block)
    return digest.hexdigest()


def look_under(root: str, key: str) -> os.stat_result | None | str:
    """The file at a key under a folder: its stat, None when nothing is there, or
    "odd" when it is not a plain file or is reached through a link."""
    path = root
    parts = key.split("/")
    for n, part in enumerate(parts):
        path = os.path.join(path, part)
        try:
            found = os.lstat(path)
        except FileNotFoundError:
            return None
        last = n == len(parts) - 1
        if not (stat.S_ISREG(found.st_mode) if last else stat.S_ISDIR(found.st_mode)):
            return "odd"
    return found


def held(root: str, key: str, size: int) -> os.stat_result | None:
    """The stat of a readable plain file of this size at a key, or None."""
    try:
        found = look_under(root, key) if key_is_safe(key) else None
    except OSError:
        return None
    return None if found in (None, "odd") or found.st_size != size else found


def on_another_disk(capture: str, copy: str) -> bool:
    """Whether a file cannot be moved from one to the other, only copied. The copy's
    folder may not exist yet, so its nearest one that does is asked."""
    while not os.path.isdir(copy):
        copy = os.path.dirname(copy)
    return os.stat(capture).st_dev != os.stat(copy).st_dev


class NoLongerProved(Exception):
    """An original is not the file that was proved to be production's."""


class Copy:
    def __init__(self, root: str, write: bool = False):
        self.root = root
        self.own = os.path.join(root, OWN)
        self.path = os.path.join(self.own, "record.jsonl")
        self.incoming = os.path.join(self.own, "incoming")
        self.record: dict[str, dict] = {}
        self.guard = threading.Lock()
        self.journal = None
        if write:
            os.makedirs(self.incoming, mode=0o700, exist_ok=True)
            self.lock = open(os.path.join(self.own, "lock"), "w")
            try:
                fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                sys.exit("ERROR: another run is changing this copy; let it finish, then run this again")
        self.load()
        if write:
            # Rewritten before it is added to, so a line cut short by a stopped
            # run is never joined to the next one.
            self.save()

    def load(self) -> None:
        if not os.path.exists(self.path):
            return
        with open(self.path, encoding="utf-8", errors="surrogateescape") as f:
            lines = f.read().split("\n")
        for n, line in enumerate(lines):
            if not line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                # Only the last line can be cut short, by a run that was stopped.
                if n == len(lines) - 1:
                    continue
                sys.exit(f"ERROR: line {n + 1} of {self.path} cannot be read, so your edits cannot be told apart; nothing was changed")
            key = row.pop("key")
            if row.get("gone"):
                self.record.pop(key, None)
            else:
                self.record[key] = row

    def save(self) -> None:
        if self.journal:
            self.journal.close()
        temp = f"{self.path}.new"
        with open(temp, "w", encoding="utf-8") as f:
            for key in sorted(self.record):
                f.write(json.dumps({"key": key, **self.record[key]}) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, self.path)
        self.journal = open(self.path, "a", encoding="utf-8")

    def note(self, key: str, row: dict | None) -> None:
        with self.guard:
            if row is None:
                self.record.pop(key, None)
            else:
                self.record[key] = row
            self.journal.write(json.dumps({"key": key, **(row or {"gone": True})}) + "\n")
            self.journal.flush()

    def file(self, key: str) -> str:
        return os.path.join(self.root, *key.split("/"))

    def look(self, key: str) -> os.stat_result | None | str:
        return look_under(self.root, key)

    @staticmethod
    def times(found: os.stat_result) -> list[int]:
        return [found.st_size, found.st_mtime_ns, found.st_ctime_ns]

    def md5_if_changed(self, key: str, found: os.stat_result) -> str | None:
        """None while the file is as downloaded, otherwise its MD5."""
        row = self.record.get(key)
        if row and row["stat"] == self.times(found):
            return None
        md5 = fingerprint(self.file(key)).md5()
        if row and md5 == row["md5"]:
            if self.journal:
                self.note(key, {**row, "stat": self.times(found)})
            return None
        return md5

    def land(self, key: str, temp: str, etag: str, md5: str, seen, proved=None) -> bool:
        """Put a file in place, unless the one there has changed since it was looked
        at. The coming content is recorded first: a run stopped between the two
        leaves a file the next run knows it wrote. A file refused its place is
        deleted, unless it is an original, which may be the only one. An original
        comes with its stat from when it was proved, and one that differs by now, or
        has a second name, raises NoLongerProved."""
        target = self.file(key)
        row = self.record.get(key)
        self.note(key, {**(row or {"etag": "", "md5": "", "stat": []}), "coming": md5})
        os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
        now = self.look(key)
        if now == "odd" or (now and self.times(now)) != (seen and self.times(seen)):
            self.note(key, row)
            if not proved:
                os.unlink(temp)
            return False
        sent = os.lstat(temp)
        if proved and (sent.st_nlink != 1 or sent.st_ino != proved.st_ino or self.times(sent) != self.times(proved)):
            self.note(key, row)
            raise NoLongerProved
        try:
            os.replace(temp, target)
        except OSError:
            self.note(key, row)
            raise
        # Only once it is in place, so a file that is refused keeps its own mode.
        os.chmod(target, 0o600)
        landed = os.lstat(target)
        # An editor may save in the instant after the move. Then the times are not the
        # download's, and with none recorded the content is compared, not assumed.
        same = [(f.st_ino, f.st_size, f.st_mtime_ns) for f in (sent, landed)]
        self.note(key, {"etag": etag, "md5": md5, "stat": self.times(landed) if same[0] == same[1] else []})
        return True

    def stamp(self) -> None:
        """Say when the whole copy was last brought up to date. The record's own time
        cannot: every run rewrites it, one that fetched nothing included."""
        with open(os.path.join(self.own, "updated"), "w"):
            pass

    def files(self) -> tuple[set[str], set[str]]:
        """Every plain file by key, and everything that is neither a file nor a folder."""
        plain: set[str] = set()
        odd: set[str] = set()
        folders = [""]
        while folders:
            folder = folders.pop()
            with os.scandir(os.path.join(self.root, folder)) as entries:
                for entry in entries:
                    key = f"{folder}/{entry.name}" if folder else entry.name
                    if key == OWN:
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        folders.append(key)
                    elif entry.is_file(follow_symlinks=False):
                        plain.add(key)
                    else:
                        odd.add(key)
        return plain, odd

    def edits(self) -> list[tuple[str, str]]:
        plain, odd = self.files()
        found = [("S" if is_editor_file(key) else "L", key) for key in odd]
        for key in plain:
            if key in self.record:
                now = self.look(key)
                md5 = self.md5_if_changed(key, now)
                if md5 is not None and md5 != self.record[key].get("coming"):
                    found.append(("E", key))
            else:
                found.append(("S" if is_editor_file(key) else "N", key))
        found += [("M", key) for key, row in self.record.items() if key not in plain and key not in odd and row["etag"]]
        return sorted(found, key=lambda e: e[1])


def refresh(args) -> int:
    listing = read_listing(args.listing)
    unsafe = [key for key in listing if not key_is_safe(key)]
    if unsafe:
        show("Addresses that cannot be kept as files", unsafe)
        error(f"{len(unsafe)} address(es) cannot be kept as files on this computer; nothing was changed")
        return 1
    copy = Copy(args.copy, write=True)
    prefix = args.prefix or ""
    plain, odd = copy.files()
    problems = 0

    # A disk that ignores case (macOS by default) keeps two such files as one, and
    # each would then read as an edit of the other.
    if os.path.exists(os.path.join(copy.own, "RECORD.JSONL")):
        names: dict[str, list[str]] = {}
        for key in listing:
            names.setdefault(key.casefold(), []).append(key)
        alike = [key for keys in names.values() if len(keys) != 1 for key in keys]
        if alike:
            show("Left out, because this disk cannot tell their names apart", alike)
            warning(f"{len(alike)} file(s) are not in the copy, because this disk ignores capital letters in names: {shown(sorted(alike)[0])}")
            listing = {key: value for key, value in listing.items() if key not in alike}

    # Removals come first: production may now hold a folder where it held a file.
    removed = 0
    orphaned: list[str] = []
    blocked: list[str] = []
    for key in [k for k in copy.record if k not in listing and k.startswith(prefix)]:
        now = copy.look(key)
        if now == "odd":
            blocked.append(key)
            continue
        if now is not None:
            md5 = copy.md5_if_changed(key, now)
            if md5 is not None and md5 != copy.record[key].get("coming"):
                orphaned.append(key)
                continue
            os.unlink(copy.file(key))
            plain.discard(key)
            removed += 1
            folder = os.path.dirname(copy.file(key))
            while folder != copy.root:
                try:
                    os.rmdir(folder)
                except OSError:
                    break
                folder = os.path.dirname(folder)
        copy.note(key, None)

    # What is on disk is judged before anything is fetched.
    fetch: list[tuple[str, os.stat_result | None]] = []
    waiting: list[str] = []
    clash: list[str] = []
    for key, (etag, size) in listing.items():
        now = copy.look(key)
        row = copy.record.get(key)
        if now == "odd":
            blocked.append(key)
            continue
        if now is None:
            fetch.append((key, None))
            continue
        md5 = copy.md5_if_changed(key, now)
        if md5 is None:
            if row["etag"] != etag:
                # The same content uploaded again in other parts has another ETag.
                if now.st_size == size and fingerprint(copy.file(key), etag).matches():
                    copy.note(key, {**row, "etag": etag, "stat": copy.times(now)})
                else:
                    fetch.append((key, now))
            continue
        # Not what was downloaded last. It may still be what production holds: an
        # edit since published, or a file a stopped run put here.
        if now.st_size == size:
            print_of = fingerprint(copy.file(key), etag)
            if print_of.matches():
                if stat.S_IMODE(now.st_mode) != 0o600:
                    # A run stopped just after a move left the mode the file came with.
                    os.chmod(copy.file(key), 0o600)
                    after = os.lstat(copy.file(key))
                    # Saved again since it was read: the next run compares it.
                    now = after if [after.st_size, after.st_mtime_ns] == copy.times(now)[:2] else now
                copy.note(key, {"etag": etag, "md5": md5, "stat": copy.times(now)})
                continue
        if row and md5 == row.get("coming"):
            fetch.append((key, now))
        elif row and row["etag"] == etag:
            waiting.append(key)
        else:
            clash.append(key)

    moved = {"moved": 0, "copied": 0, "downloaded": 0}
    failed: list[str] = []
    changed_meanwhile: list[str] = []

    def temp_for(n: int) -> str:
        return os.path.join(copy.incoming, f"{os.getpid()}.{n}")

    def settle(kind: str, key: str, temp: str, etag: str, md5: str, seen, proved=None) -> None:
        if copy.land(key, temp, etag, md5, seen, proved):
            with copy.guard:
                moved[kind] += 1
        else:
            changed_meanwhile.append(key)

    def from_capture(item):
        n, (key, seen) = item
        etag, size = listing[key]
        source = os.path.join(args.capture, *key.split("/"))
        try:
            found = look_under(args.capture, key)
            if found in (None, "odd") or found.st_size != size:
                return key, seen
            print_of = fingerprint(source, etag)
            # Changed while it was read, so what was proved is not what is there.
            if not print_of.matches() or Copy.times(os.lstat(source)) != Copy.times(found):
                return key, seen
        except OSError:
            return key, seen
        if found.st_nlink == 1 and not apart:
            mark = os.path.join(args.capture, MOVED_OUT)
            if not os.path.exists(mark):
                with open(mark, "w", encoding="utf-8") as f:
                    f.write(f"Files were moved from here to {args.copy}, so this is no longer the whole old site.\n")
            try:
                settle("moved", key, source, etag, print_of.md5(), seen, found)
                return None
            except NoLongerProved:
                return key, seen
            except OSError as e:
                if e.errno != errno.EXDEV:
                    raise
        temp = temp_for(n)
        if not fingerprint(source, etag, copy_to=temp).matches():
            os.unlink(temp)
            return key, seen
        settle("copied", key, temp, etag, print_of.md5(), seen)
        return None

    def from_production(item):
        n, (key, seen) = item
        etag, size = listing[key]
        temp = temp_for(n)
        done = subprocess.run(
            [args.aws, "s3api", "get-object", "--bucket", args.bucket, "--key", key,
             "--if-match", f'"{etag}"', temp],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        if done.returncode != 0:
            if os.path.exists(temp):
                os.unlink(temp)
            said = [line for line in done.stderr.splitlines() if line.strip()]
            print(f"  not downloaded: {shown(key)}: {said[-1] if said else f'exit {done.returncode}'}", flush=True)
            failed.append(key)
            return
        accept("downloaded", key, temp, seen)

    def accept(kind: str, key: str, temp: str, seen) -> bool:
        etag, size = listing[key]
        print_of = fingerprint(temp, etag)
        # A file sent in parts of an unknown size is judged by its length; the CLI
        # itself checks what it receives against S3's checksum.
        good = print_of.matches() if "-" not in etag else os.path.getsize(temp) == size
        if not good:
            os.unlink(temp)
            print(f"  not kept: {shown(key)} did not arrive as production holds it", flush=True)
            failed.append(key)
            return False
        settle(kind, key, temp, etag, print_of.md5(), seen)
        return True

    # Left by a run that was stopped; none of it was ever put in place.
    bulk = os.path.join(copy.incoming, "bulk")
    for name in os.listdir(copy.incoming):
        if name != "bulk":
            os.unlink(os.path.join(copy.incoming, name))

    if fetch and os.path.isdir(args.capture):
        if len(fetch) >= BULK:
            print(f"Looking for {len(fetch)} file(s) in the old site's copy on this computer ...", flush=True)
        apart = on_another_disk(args.capture, args.copy)
        left = []
        read = 0
        told = time.monotonic()
        with ThreadPoolExecutor(4) as pool:
            for (key, _), missing in zip(fetch, pool.map(from_capture, enumerate(fetch))):
                read += listing[key][1]
                if missing:
                    left.append(missing)
                if time.monotonic() - told > PROGRESS_EVERY:
                    told = time.monotonic()
                    print(f"  {read / 1e9:.1f} GB checked, {moved['moved']} file(s) moved so far", flush=True)
        fetch = left
        # A few pages changed since the capture are worth a download. Many megabytes
        # already here are not: more likely their match could not be proved.
        doubted = [key for key, _ in fetch if held(args.capture, key, listing[key][1])]
        doubted_bytes = sum(listing[key][1] for key in doubted)
        if doubted_bytes > UNPROVED_LIMIT:
            copy.save()
            show("In the old site's copy at the size production lists, but not proved to be the same", doubted)
            error(f"{len(doubted)} file(s) here ({doubted_bytes / 1e9:.1f} GB) could not be proved to be production's, "
                  f"so nothing was downloaded: {shown(sorted(doubted)[0])}. They are still in the old site's copy, and "
                  f"{moved['moved'] + moved['copied']} proved file(s) are in place. To download them all the same, "
                  "first move the old site's copy out of the way.")
            return 1
    if len(fetch) >= BULK:
        print(f"Downloading {len(fetch)} file(s) in one go ...", flush=True)
        os.makedirs(bulk, mode=0o700, exist_ok=True)
        folder = prefix_folder(prefix)
        only = ["--exclude", "*", "--include", f"{prefix[len(folder):]}*"] if prefix != folder else []
        wanted = {key for key, _ in fetch}
        try:
            stand_in_for_the_rest(bulk, listing, wanted)
        except (FileExistsError, NotADirectoryError, IsADirectoryError):
            # What a stopped run left has a file where production now has a folder,
            # or the other way about. None of it was ever put in place.
            shutil.rmtree(bulk)
            stand_in_for_the_rest(bulk, listing, wanted)
        # Text the CLI writes for a problem is shown, and the files it did not
        # bring are fetched one by one below, which is what decides the outcome.
        subprocess.run([args.aws, "s3", "sync", f"s3://{args.bucket}/{folder}",
                        os.path.join(bulk, *folder.split("/")), "--only-show-errors", *only],
                       stdin=subprocess.DEVNULL, check=False)
        left = []
        for key, seen in fetch:
            temp = os.path.join(bulk, *key.split("/"))
            if not os.path.isfile(temp) or os.path.getsize(temp) != listing[key][1]:
                left.append((key, seen))
            elif not accept("downloaded", key, temp, seen):
                failed.remove(key)
                left.append((key, seen))
        fetch = left
    if fetch:
        print(f"Downloading {len(fetch)} file(s) ...", flush=True)
        with ThreadPoolExecutor(WORKERS) as pool:
            list(pool.map(from_production, enumerate(fetch)))
    if os.path.isdir(bulk):
        shutil.rmtree(bulk)
    copy.save()

    new = [key for key in plain if key not in copy.record and key not in listing and not is_editor_file(key)]
    if not any(moved.values()) and not removed:
        print("Nothing to move: the copy already holds what production holds.")
    else:
        copied = f"{moved['copied']} copied from it, " if moved["copied"] else ""
        print(f"Moved: {moved['downloaded']} downloaded, {moved['moved']} moved from the old site's copy on this computer, "
              f"{copied}{removed} removed because production no longer has them.")
    show("Your edited and new pages, kept and waiting to publish", waiting + new)
    if clash:
        show("Changed on production since you downloaded them, and edited here too", clash)
        warning(f"{len(clash)} page(s) changed on production after you edited your copy; yours are kept as they are, so read production's before you publish: {shown(sorted(clash)[0])}")
    if orphaned:
        show("Removed from production, and edited here", orphaned)
        warning(f"{len(orphaned)} page(s) you edited are gone from production; yours are kept, and publishing would add them again: {shown(sorted(orphaned)[0])}")
    if blocked:
        show("Not brought up to date, because a link or a folder is in the way", blocked)
        error(f"{len(blocked)} file(s) could not be put in place because a link or a folder is in the way: {shown(blocked[0])}")
        problems = 1
    if failed:
        error(f"{len(failed)} file(s) were not downloaded; run this again to fetch them: {shown(sorted(failed)[0])}")
        problems = 1

    # The outcome, from the disk: everything listed is here as production holds it,
    # apart from what is named above.
    named = set(waiting + clash + changed_meanwhile + blocked + failed)
    short = []
    for key, (etag, _) in listing.items():
        if key in named:
            continue
        now = copy.look(key)
        row = copy.record.get(key)
        if now in (None, "odd") or not row or row["etag"] != etag:
            short.append(key)
        elif copy.md5_if_changed(key, now) is not None:
            # Edited since it was judged above, which is the person's to do.
            changed_meanwhile.append(key)
    if changed_meanwhile:
        warning(f"{len(changed_meanwhile)} page(s) changed on this computer during the run and were left alone; run this again: {shown(changed_meanwhile[0])}")
    if short:
        error(f"{len(short)} file(s) are not on disk as production holds them; run this again: {shown(sorted(short)[0])}")
        problems = 1
    if not problems and not prefix:
        copy.stamp()
    print(f"HELD: {len(listing) - len(named | set(changed_meanwhile)) - len(short)}")
    return problems


def stand_in_for_the_rest(bulk: str, listing: dict[str, tuple[str, int]], wanted: set[str]) -> None:
    """Leave a bulk download only the wanted files to bring. The CLI passes over a
    file of the same size that is not newer than S3's, so every other listed file
    gets an empty stand-in of its size and an old time, which takes no disk space."""
    for key, (etag, size) in listing.items():
        path = os.path.join(bulk, *key.split("/"))
        there = os.path.isfile(path)
        if key in wanted:
            # Left by a stopped run. A file sent in parts may be judged by its length
            # alone, so one that is not proved is fetched afresh.
            if there and "-" in etag and not fingerprint(path, etag).matches():
                os.unlink(path)
        elif not there or os.path.getsize(path) != size:
            os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
            with open(path, "wb") as f:
                f.truncate(size)
            os.utime(path, (1, 1))


def prefix_folder(prefix: str) -> str:
    """The folder part of a prefix, which is what a bulk download can name."""
    return prefix[: prefix.rfind("/") + 1]


def need(args) -> int:
    listing = read_listing(args.listing)
    apart = os.path.isdir(args.capture) and on_another_disk(args.capture, args.copy)
    total = here = here_bytes = new_bytes = 0
    for key, (_, size) in listing.items():
        total += size
        found = held(args.capture, key, size)
        if found:
            here += 1
            here_bytes += size
        moves = found and found.st_nlink == 1 and not apart
        if not moves and not held(args.copy, key, size):
            new_bytes += size
    print(len(listing), total, here, here_bytes, new_bytes, "copy" if apart else "move")
    return 0


def busy(args) -> int:
    """Prints "busy" while a run is changing the copy, and nothing otherwise."""
    try:
        with open(os.path.join(args.copy, OWN, "lock")) as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except FileNotFoundError:
        pass
    except BlockingIOError:
        print("busy")
    return 0


def holds(root: str) -> str:
    """One value for every file under a copy, its own folder apart: another value means
    a file was added, taken out or written since."""
    seen = hashlib.sha256()
    for folder, folders, names in os.walk(root):
        if folder == root:
            folders[:] = [name for name in folders if name != OWN]
        folders.sort()
        for name in sorted(names):
            path = os.path.join(folder, name)
            found = os.lstat(path)
            seen.update(f"{path[len(root):]}\0{found.st_ino} {Copy.times(found)}\0".encode("utf-8", "surrogateescape"))
    return seen.hexdigest()


def print_holds(args) -> int:
    print(holds(args.copy))
    return 0


def set_aside(args) -> int:
    """Rename the copy, so it can be deleted, while holding the lock a download takes, and
    only while it holds what the person was asked about."""
    own = os.path.join(args.copy, OWN)
    os.makedirs(own, mode=0o700, exist_ok=True)
    with open(os.path.join(own, "lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            error("a download into this copy is running; let it finish, then run this again")
            return 1
        if holds(args.copy) != args.holds:
            error("files in this copy changed while the question waited, so your answer did not cover them; run this again")
            return 1
        os.rename(args.copy, args.to)
    return 0


def etag(args) -> int:
    print(Copy(args.copy).record.get(args.key, {}).get("etag", ""))
    return 0


def edits(args) -> int:
    out = sys.stdout.buffer
    copy = Copy(args.copy)
    if not os.path.exists(copy.path):
        sys.exit("ERROR: nothing records what was downloaded into this copy, so your edits cannot be told apart")
    for kind, key in copy.edits():
        etag = copy.record.get(key, {}).get("etag") or "-"
        out.write(f"{kind}\t{etag}\t{key}".encode("utf-8", "surrogateescape") + b"\0")
    return 0


def published(args) -> int:
    rows = [r for r in sys.stdin.buffer.read().decode("utf-8", "surrogateescape").split("\0") if r]
    copy = Copy(args.copy, write=True)
    for row in rows:
        sent, etag, key = row.split("\t", 2)
        source = os.path.join(args.tree, *key.split("/"))
        md5 = fingerprint(source).md5()
        etag = etag.strip('"')
        seen = copy.look(key)
        if seen not in (None, "odd") and sha256(copy.file(key)) == sent:
            # A picture or video is encoded again on its way out, so what is live
            # can differ from the file that was sent.
            if fingerprint(copy.file(key)).md5() == md5:
                copy.note(key, {"etag": etag, "md5": md5, "stat": copy.times(seen)})
                continue
            temp = os.path.join(copy.incoming, "published")
            shutil.copyfile(source, temp)
            if copy.land(key, temp, etag, md5, seen):
                continue
        # The newer file stays an edit, now of the page just published.
        copy.note(key, {"etag": etag, "md5": md5, "stat": []})
        warning(f"{shown(key)} changed in your copy while this ran, so your newer version is not published")
    copy.save()
    return 0


def main() -> int:
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    for name, run, flags in (
        ("need", need, ("listing", "capture", "copy")),
        ("etag", etag, ("copy", "key")),
        ("busy", busy, ("copy",)),
        ("holds", print_holds, ("copy",)),
        ("set-aside", set_aside, ("copy", "to", "holds")),
        ("refresh", refresh, ("copy", "listing", "capture", "bucket", "aws", "prefix")),
        ("edits", edits, ("copy",)),
        ("published", published, ("copy", "tree")),
    ):
        command = commands.add_parser(name)
        command.set_defaults(run=run)
        for flag in flags:
            command.add_argument(f"--{flag}", required=flag != "prefix")
    args = parser.parse_args()
    try:
        return args.run(args)
    except OSError as e:
        error(f"{e.strerror}: {e.filename}; run this again to finish")
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
