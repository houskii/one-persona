"""CLI access to the running Persona hub (the dashboard process)."""
import json
import os
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


STATE_DIR = Path(os.environ.get("ONE_PERSONA_HOME", str(Path.home() / ".one-persona"))).expanduser() / "dashboard"


def hub_request(path, body=None, query=None, state_dir=STATE_DIR, timeout=300):
    try:
        api = json.loads((state_dir / "api.json").read_text())
    except (FileNotFoundError, ValueError) as error:
        raise ValueError("hub_not_running: start it with python3 dashboard.py") from error
    url = api["url"] + path + ("?" + urlencode(query, doseq=True) if query else "")
    headers = {"X-Persona-Dashboard": api["token"]}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers.update({"Content-Type": "application/json", "Origin": api["url"]})
    try:
        with urlopen(Request(url, data=data, headers=headers), timeout=timeout) as reply:
            return json.loads(reply.read())
    except HTTPError as error:
        try:
            reason = json.loads(error.read()).get("error")
        except ValueError:
            reason = None
        raise ValueError(reason or f"hub_http_{error.code}") from error
    except URLError as error:
        raise ValueError(f"hub_unreachable: {error.reason}") from error
