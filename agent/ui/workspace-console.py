"""Windows smoke test: drive the actual workspace launcher with real ConPTY keys.

Run after cargo build: python agent/ui/workspace-console.py
"""
import json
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
    package = here / "../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent"
    extension = package / "examples/extensions/overlay-test.ts"
    node = shutil.which("node")
    assert node, "Node.js is required"
    with tempfile.TemporaryDirectory(prefix="pi-ui-console-") as temp:
        os.environ["PI_CODING_AGENT_DIR"] = str(Path(temp) / "agent")
        # Seed the same default store stock Pi uses. No real account data or model calls.
        fixture = subprocess.check_output([node, "--input-type=module", "-e", """
            const {SessionManager} = await import(process.argv[1]);
            const s = SessionManager.create(process.cwd());
            s.appendMessage({role: 'user', content: [{type: 'text', text: 'SHARED_SESSION_FIXTURE'}], timestamp: Date.now()});
            s.appendSessionInfo('Stock fixture');
            console.log(s.getSessionFile());
        """, (package / "dist/index.js").resolve().as_uri()], cwd=temp, text=True, encoding="utf-8").strip()

        def start(entry, *args):
            command = [sys.executable, __file__, "--console-child", node,
                       "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", str(entry),
                       "--offline", "--continue", *args]
            return ConPty(subprocess.list2cmdline(command), cwd=temp)

        pty = start(here / "workspace.ts", "--extension", str(extension.resolve()))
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

        def quit_cleanly():
            pty.write(b"/quit\r")
            deadline = time.monotonic() + 8
            while pty.poll() is None and time.monotonic() < deadline:
                captured.extend(pty.read())
                time.sleep(0.02)
            assert pty.poll() == 0, (pty.poll(), bytes(captured[-5000:]))

        try:
            expect("SHARED_SESSION_FIXTURE")
            pty.write(b"/overlay-test\r")
            expect("Overlay Test")
            pty.write(b"rust\r")
            expect('Search: "rust"')
            pty.write(b"/name WorkspaceRenamed\r")
            expect("WorkspaceRenamed")
            quit_cleanly()
            print("PASS: native CLI, physical-input path, floating component, focus return, clean exit")
        finally:
            pty.close()

        captured.clear()
        pty = start((here / "../bin/pi-launcher.js").resolve())
        try:
            expect("SHARED_SESSION_FIXTURE")
            pty.write(b"/name\r")
            expect("WorkspaceRenamed")
            quit_cleanly()
        finally:
            pty.close()
        entries = [json.loads(row) for row in Path(fixture).read_text(encoding="utf-8").splitlines()]
        assert any(row.get("type") == "session_info" and row.get("name") == "WorkspaceRenamed" for row in entries)
        print("PASS: workspace and stock Pi --continue reopen the same saved session and share edits")


if __name__ == "__main__":
    if sys.platform != "win32":
        raise SystemExit("The console smoke test requires Windows ConPTY")
    main()
