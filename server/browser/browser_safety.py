# SPDX-License-Identifier: AGPL-3.0-or-later
"""Private local prerequisites only; never output profile/secret contents."""
import json
import os
import stat
import sys


class UnsafePrerequisite(Exception):
    pass


def private_file(filename):
    descriptor = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) not in (0o400, 0o600)
                or info.st_nlink != 1 or info.st_size <= 0):
            raise UnsafePrerequisite()
        return descriptor, info
    except BaseException:
        os.close(descriptor)
        raise


def check_secret(filename):
    descriptor, _ = private_file(filename)
    os.close(descriptor)


def private_directory(directory):
    info = os.lstat(directory)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o700):
        raise UnsafePrerequisite()


def prepare_profile(directory):
    private_directory(directory)
    # Never remove a lock, including a dangling Chromium lock symlink.
    if any(os.path.lexists(os.path.join(directory, name))
           for name in ("SingletonLock", "SingletonCookie", "SingletonSocket")):
        raise UnsafePrerequisite()
    default = os.path.join(directory, "Default")
    try:
        os.mkdir(default, 0o700)
    except FileExistsError:
        pass
    private_directory(default)
    filename = os.path.join(default, "Preferences")
    initial = {
        "credentials_enable_service": False,
        "profile": {"password_manager_enabled": False},
        "session": {"restore_on_startup": 4, "startup_urls": ["about:blank"]},
    }
    try:
        descriptor = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        descriptor, info = private_file(filename)
        with os.fdopen(descriptor, "r", encoding="utf-8") as source:
            if info.st_size > 8 * 1024 * 1024:
                raise UnsafePrerequisite()
            content = source.read(8 * 1024 * 1024 + 1)
            if len(content) > 8 * 1024 * 1024:
                raise UnsafePrerequisite()
            document = json.loads(content)
        if not isinstance(document, dict):
            raise UnsafePrerequisite()
        session, profile = document.get("session"), document.get("profile")
        # Reject, rather than silently overwrite, incompatible operator settings.
        if (not isinstance(session, dict) or session.get("restore_on_startup") != 4
                or session.get("startup_urls") != ["about:blank"]
                or not isinstance(profile, dict)
                or profile.get("exit_type") not in (None, "Normal")
                or profile.get("exited_cleanly", True) is not True
                or document.get("credentials_enable_service") is not False
                or profile.get("password_manager_enabled") is not False):
            raise UnsafePrerequisite()
    else:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            json.dump(initial, output)
            output.flush()
            os.fsync(output.fileno())


if __name__ == "__main__":
    try:
        if len(sys.argv) != 3 or sys.argv[1] not in ("check-secret", "prepare-profile"):
            raise UnsafePrerequisite()
        (check_secret if sys.argv[1] == "check-secret" else prepare_profile)(sys.argv[2])
    except Exception:
        raise SystemExit("Browser prerequisites refused: require private owner-only regular files, safe blank-only preferences, a clean profile and no active locks. Inspect locally; no contents were emitted.")
