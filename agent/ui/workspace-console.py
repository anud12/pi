"""Windows smoke test: drive the actual workspace launcher with real ConPTY keys.

Run after cargo build: python agent/ui/workspace-console.py
"""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


# Attach stdio explicitly. A ConPTY process can still inherit redirected stdio
# from the test runner even though it has a pseudo-console attached.
if len(sys.argv) > 1 and sys.argv[1] == "--console-child":
    with open("CONIN$", "rb", buffering=0) as source, open("CONOUT$", "wb", buffering=0) as sink:
        raise SystemExit(subprocess.call(sys.argv[2:], stdin=source, stdout=sink, stderr=sink))


def main():
    from conpty import ConPty

    here = Path(__file__).resolve().parent
    extension = here / "../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/examples/extensions/overlay-test.ts"
    node = shutil.which("node")
    assert node, "Node.js is required"
    with tempfile.TemporaryDirectory(prefix="pi-ui-console-") as temp:
        os.environ["PI_CODING_AGENT_DIR"] = str(Path(temp) / "agent")
        command = [sys.executable, __file__, "--console-child", node,
                   "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", str(here / "workspace.ts"),
                   "--offline", "--no-session", "--extension", str(extension.resolve())]
        pty = ConPty(subprocess.list2cmdline(command), cwd=temp)
        captured = bytearray()

        def expect(text, timeout=12):
            target = text.encode()
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                captured.extend(pty.read())
                # ConPTY can represent a visible space as a one-column cursor move.
                normalized = re.sub(rb"\x1b\[1C", b" ", captured)
                normalized = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", normalized)
                if target in normalized:
                    captured.clear()
                    return
                if pty.poll() is not None:
                    break
                time.sleep(0.02)
            raise AssertionError(f"missing {text!r}, exit={pty.poll()}, output={bytes(captured[-5000:])!r}")

        try:
            expect("Transcript")
            pty.write(b"/overlay-test\r")
            expect("Overlay Test")
            pty.write(b"rust\r")
            expect('Search: "rust"')
            pty.write(b"/quit\r")
            deadline = time.monotonic() + 8
            while pty.poll() is None and time.monotonic() < deadline:
                captured.extend(pty.read())
                time.sleep(0.02)
            assert pty.poll() == 0, (pty.poll(), bytes(captured[-5000:]))
            print("PASS: native CLI, physical-input path, floating component, focus return, clean exit")
        finally:
            pty.close()


if __name__ == "__main__":
    if sys.platform != "win32":
        raise SystemExit("The console smoke test requires Windows ConPTY")
    main()
