"""Start the scheduled PowerShell check without creating a desktop console."""
import subprocess
import sys

sys.exit(subprocess.call(sys.argv[1:], creationflags=subprocess.CREATE_NO_WINDOW))
