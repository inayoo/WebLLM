"""Write UTF-8 text using a selected directory passed as file descriptor 3."""

import json
import os
import secrets
import stat
import sys
from contextlib import ExitStack


def write_text(request):
    target = request["path"]
    parts = target.split("/")
    if any(not name or name.startswith(".") or "\\" in name or
           any(ord(character) < 32 or ord(character) == 127 for character in name)
           for name in parts):
        raise ValueError("Use a relative path with ordinary folder and file names.")

    with ExitStack() as opened:
        directory = 3
        for name in parts[:-1]:
            directory = os.open(
                name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory
            )
            opened.callback(os.close, directory)

        name = parts[-1]
        try:
            previous = os.stat(name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            previous = None
        if previous is not None and not stat.S_ISREG(previous.st_mode):
            raise ValueError("The target must be a regular file. Links are refused.")
        if not request["replace"] and previous is not None:
            raise ValueError("The file already exists. Use replace only for an intended overwrite.")
        if request["replace"] and previous is None:
            raise ValueError("There is no existing file to replace.")
        if previous is not None:
            if previous.st_size > 256 * 1024:
                raise ValueError("Only UTF-8 text files up to 256 KiB can be replaced.")
            existing = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                               dir_fd=directory)
            with os.fdopen(existing, "rb") as stream:
                current = os.fstat(stream.fileno())
                if (current.st_dev, current.st_ino) != (previous.st_dev, previous.st_ino):
                    raise ValueError("The existing file changed during the write. Try again.")
                data = stream.read(256 * 1024 + 1)
            try:
                data.decode("utf-8")
                if b"\0" in data or len(data) > 256 * 1024:
                    raise ValueError()
            except ValueError:
                raise ValueError("Only UTF-8 text files up to 256 KiB can be replaced.")

        temporary = ".llm2shell-" + secrets.token_hex(12)
        fd = os.open(
            temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600,
            dir_fd=directory
        )
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(request["content"].encode("utf-8"))
                if previous is not None:
                    os.fchmod(stream.fileno(), previous.st_mode & 0o777)
            if previous is None:
                os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory,
                        follow_symlinks=False)
            else:
                current = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if (current.st_dev, current.st_ino, current.st_mtime_ns, current.st_size) != (
                    previous.st_dev, previous.st_ino, previous.st_mtime_ns, previous.st_size
                ):
                    raise ValueError("The existing file changed during the write. Try again.")
                os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            try:
                os.unlink(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass


if __name__ == "__main__":
    try:
        write_text(json.load(sys.stdin))
        result = {"ok": True}
    except ValueError as error:
        result = {"ok": False, "message": str(error)}
    except OSError as error:
        result = {"ok": False, "message": error.strerror or "The filesystem rejected the write."}
    print(json.dumps(result))
