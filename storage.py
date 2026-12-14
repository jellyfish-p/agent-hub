"""Bounded transfers. Only the local temp and explicit project outbox are addressable."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile

CHUNK = 384 * 1024
MAX_FILE = 64 * 1024**2


def check(test, message):
    if not test:
        raise ValueError(message)


def token():
    return secrets.token_hex(16)


def valid_id(value):
    check(isinstance(value, str) and re.fullmatch("[a-f0-9]{32}", value), "Invalid ID")
    return value


def atomic(path, obj):
    path = Path(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
        json.dump(obj, f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def load(path):
    return json.loads(Path(path).read_text())


def b64(data):
    return base64.b64encode(data).decode()


def decode(data):
    return base64.b64decode(data, validate=True)


def filename(name):
    check(
        isinstance(name, str)
        and 0 < len(name.encode()) <= 160
        and name not in (".", "..")
        and not re.search(r"[/\\:\x00-\x1f\x7f]", name),
        "Invalid filename",
    )
    return name


def info(name, data):
    check(0 < len(data) <= MAX_FILE, "File size must be 1 byte to 64 MiB")
    return dict(
        name=filename(name), size=len(data), sha256=hashlib.sha256(data).hexdigest()
    )


def bounded(path):
    check(path.is_file() and not path.is_symlink(), "Expected a regular file")
    with path.open("rb") as f:
        data = f.read(MAX_FILE + 1)
    check(0 < len(data) <= MAX_FILE, "File size must be 1 byte to 64 MiB")
    return data


class Files:
    def __init__(self, root, project):
        self.root = root / "temp"
        self.outbox = project / ".agent-outbox"
        self.root.mkdir(mode=0o700, exist_ok=True)
        check(
            not self.root.is_symlink() and not self.outbox.is_symlink(),
            "Invalid temp or outbox directory",
        )

    def listing(self):
        receipts = []
        for path in sorted(
            self.root.glob("*/receipt.json"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        ):
            if path.is_file() and not path.is_symlink():
                receipts.append(load(path))
        exports = []
        if self.outbox.is_dir() and not self.outbox.is_symlink():
            for p in self.outbox.iterdir():
                if not p.is_symlink() and p.is_file() and not p.name.startswith("."):
                    exports.append(dict(name=p.name, size=p.stat().st_size))
        return dict(
            temp=receipts[:150], outbox=exports[:150], export_dir=str(self.outbox)
        )

    def receipt(self, fid):
        d = self.root / valid_id(fid)
        check(not d.is_symlink(), "Invalid directory")
        r = load(d / "receipt.json")
        path = d / "content" / filename(r["name"])
        check(
            not path.parent.is_symlink() and path.resolve().is_relative_to(self.root),
            "Path outside temp",
        )
        check(
            info(r["name"], bounded(path))["sha256"] == r["sha256"],
            "Attachment SHA-256 mismatch",
        )
        return dict(r, path=str(path))

    def put(self, name, size, sha256, offset=None, data=None):
        filename(name)
        check(
            type(size) is int
            and 0 < size <= MAX_FILE
            and re.fullmatch("[0-9a-f]{64}", sha256),
            "Invalid file metadata",
        )
        fid = hashlib.sha256((sha256 + ":" + name).encode()).hexdigest()[:32]
        d = self.root / fid
        d.mkdir(mode=0o700, exist_ok=True)
        check(not d.is_symlink(), "Invalid transfer folder")
        target = d / "content"
        target.mkdir(mode=0o700, exist_ok=True)
        check(not target.is_symlink(), "Invalid transfer folder")
        if (d / "receipt.json").is_file():
            return dict(offset=size, receipt=self.receipt(fid))
        part = d / "upload.part"
        check(not part.is_symlink(), "Invalid upload")
        current = part.stat().st_size if part.exists() else 0
        if current == size or current % CHUNK:
            part.unlink()
            current = 0
        if data is None:
            return dict(offset=current)
        block = decode(data)
        check(
            current == offset and len(block) == min(CHUNK, size - current),
            "Wrong offset or truncated file",
        )
        with os.fdopen(
            os.open(
                part, os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW, 0o600
            ),
            "ab",
        ) as f:
            f.write(block)
            current += len(block)
            if current == size:
                f.flush()
                os.fsync(f.fileno())
        if current != size:
            return dict(offset=current)
        if hashlib.sha256(part.read_bytes()).hexdigest() != sha256:
            part.unlink()
            raise ValueError("File SHA-256 mismatch")
        image = False
        if Path(name).suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"):
            from image_io import Picture

            Picture.inspect(part.read_bytes())
            image = True
        result = dict(
            id=fid,
            name=name,
            size=size,
            sha256=sha256,
            path=str(target / name),
            image=image,
        )
        os.replace(part, target / name)
        atomic(d / "receipt.json", result)
        return dict(offset=size, receipt=result)

    def export(self, name, offset=None):
        path = self.outbox / filename(name)
        check(
            not name.startswith(".")
            and not self.outbox.is_symlink()
            and path.is_file()
            and not path.is_symlink(),
            "Only published files in .agent-outbox are accessible",
        )
        if offset is None:
            return info(name, bounded(path))
        check(
            type(offset) is int and 0 <= offset < min(path.stat().st_size, MAX_FILE),
            "Invalid offset",
        )
        with path.open("rb") as stream:
            stream.seek(offset)
            return dict(data=b64(stream.read(CHUNK)))


class Library:
    """The server only holds authenticated ciphertext and routing fields."""

    def __init__(self, root):
        self.root = root
        root.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.used = sum(p.stat().st_size for p in root.glob("*/*") if p.is_file())

    def request(self, actor, op, id=None, index=None, data=None, count=None):
        if op == "library.list":
            return [
                load(p)
                for p in sorted(
                    self.root.glob("*/manifest"),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )[:512]
            ]
        path = self.root / valid_id(id)
        if op == "library.begin":
            check(
                type(count) is int and 1 <= count <= (MAX_FILE + CHUNK - 1) // CHUNK,
                "Invalid chunk count",
            )
            check(
                len(data) <= 2048 and len(list(self.root.iterdir())) < 512,
                "Library limit reached",
            )
            path.mkdir(mode=0o700)
            atomic(path / "pending", dict(id=id, owner=actor, count=count, data=data))
            return {"id": id}
        committed = (path / "manifest").exists()
        record = load(path / ("manifest" if committed else "pending"))
        if op == "library.delete":
            check(
                record["owner"] == actor, "Only the publisher can remove a shared file"
            )
            for f in path.iterdir():
                if f.name.isdigit():
                    self.used -= f.stat().st_size
                f.unlink()
            path.rmdir()
            return {"removed": id}
        if op == "library.finish":
            check(record["owner"] == actor and not committed, "Not the uploader")
            check(
                all((path / str(i)).exists() for i in range(record["count"])),
                "Incomplete upload",
            )
            os.replace(path / "pending", path / "manifest")
            return record
        check(
            type(index) is int and 0 <= index < record["count"], "Invalid chunk index"
        )
        block = path / str(index)
        if op == "library.get":
            check(committed, "Not ready")
            return {"data": block.read_text()}
        check(
            op == "library.put" and record["owner"] == actor and not committed,
            "Invalid library operation",
        )
        check(
            not block.exists()
            and len(data) < 720000
            and self.used + len(data) <= 2 * 1024**3,
            "Chunk exists or library quota exceeded",
        )
        block.write_text(data, encoding="ascii")
        self.used += len(data)
        return {"index": index}
