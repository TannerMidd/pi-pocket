import fcntl, os, signal, subprocess, sys
lock, command = sys.argv[1], sys.argv[2:]
held = None
if os.path.exists(lock):
    held = open(lock, "r")
    try:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        held.seek(0)
        print("studio: waiting for the compile lock: " + (held.read().strip() or "another command"), file=sys.stderr, flush=True)
        fcntl.flock(held, fcntl.LOCK_EX)
        print("studio: got the compile lock", file=sys.stderr, flush=True)
child = subprocess.Popen(command)
def stop(number, _):
    child.send_signal(number)
for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(number, stop)
sys.exit(child.wait())
