#!/usr/bin/env python3
"""Minimal PTY proxy for tests.

Usage: pty_proxy.py <cols> <rows> <command> [args...]

The child runs behind a real pseudo-terminal. The proxy writes raw PTY output
to stdout and accepts JSON-line control messages on stdin:
  {"op":"write","data":"..."}
  {"op":"resize","cols":120,"rows":36}
  {"op":"close"}
The proxy exits with the child's exit code after draining PTY output.
"""

import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios


def set_winsize(fd: int, cols: int, rows: int) -> None:
    packed = struct.pack("HHHH", max(1, rows), max(1, cols), 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, packed)


def main() -> int:
    if len(sys.argv) < 4:
        sys.stderr.write("usage: pty_proxy.py <cols> <rows> <command> [args...]\n")
        return 2
    cols = int(sys.argv[1])
    rows = int(sys.argv[2])
    command = sys.argv[3:]

    master, slave = pty.openpty()
    set_winsize(slave, cols, rows)
    try:
        child = subprocess.Popen(
            command,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            close_fds=True,
            start_new_session=True,
        )
    finally:
        os.close(slave)

    os.set_blocking(master, False)
    os.set_blocking(0, False)
    input_buffer = b""
    output_fd = 1
    exit_code: int | None = None
    stop_requested = False

    def terminate_child() -> None:
        nonlocal stop_requested
        if stop_requested:
            return
        stop_requested = True
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass

    def handle_signal(_signum, _frame):
        terminate_child()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    while True:
        read_fds = [master]
        if not stop_requested:
            read_fds.append(0)
        try:
            ready, _, _ = select.select(read_fds, [], [], 0.05)
        except InterruptedError:
            ready = []

        if master in ready:
            while True:
                try:
                    data = os.read(master, 65536)
                except BlockingIOError:
                    break
                except OSError as error:
                    if error.errno == errno.EIO:
                        data = b""
                    else:
                        raise
                if not data:
                    break
                if data:
                    try:
                        os.write(output_fd, data)
                    except BrokenPipeError:
                        terminate_child()
                        break

        if 0 in ready:
            try:
                chunk = os.read(0, 65536)
            except BlockingIOError:
                chunk = b""
            if not chunk:
                terminate_child()
            else:
                input_buffer += chunk
                while b"\n" in input_buffer:
                    line, input_buffer = input_buffer.split(b"\n", 1)
                    if not line.strip():
                        continue
                    try:
                        message = json.loads(line.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        continue
                    op = message.get("op")
                    if op == "write":
                        payload = str(message.get("data", "")).encode("utf-8")
                        try:
                            os.write(master, payload)
                        except OSError:
                            pass
                    elif op == "resize":
                        next_cols = int(message.get("cols", cols))
                        next_rows = int(message.get("rows", rows))
                        cols, rows = next_cols, next_rows
                        set_winsize(master, cols, rows)
                        try:
                            os.killpg(child.pid, signal.SIGWINCH)
                        except ProcessLookupError:
                            pass
                    elif op == "close":
                        terminate_child()

        if exit_code is None:
            exit_code = child.poll()
            if exit_code is not None:
                # Drain any remaining PTY bytes before exiting.
                deadline = 20
                while deadline > 0:
                    try:
                        data = os.read(master, 65536)
                    except (BlockingIOError, OSError):
                        break
                    if not data:
                        break
                    try:
                        os.write(output_fd, data)
                    except BrokenPipeError:
                        break
                    deadline -= 1
                break

    try:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        os.close(master)
    except OSError:
        pass
    return exit_code if exit_code is not None else 0


if __name__ == "__main__":
    raise SystemExit(main())
