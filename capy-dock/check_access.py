import importlib.util
import sys
from pathlib import Path
from urllib.parse import quote

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "dispatch", Path(__file__).with_name("dispatch.py")
)
dispatch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dispatch)


def check(label, route, *, secondary=False):
    try:
        result = dispatch.api(route, check_delete=secondary)
    except (OSError, ValueError, TypeError) as error:
        print(
            label,
            type(error).__name__,
            getattr(error, "code", ""),
            getattr(error, "reason_code", ""),
        )
        return None
    print(label, "OK")
    return result


org = dispatch.api("orgs")["orgs"][0]
route = "orgs/" + quote(org["id"], safe="") + "/exports"
check("Runtime write-scope route", route)
check("Deletion key write-scope route (normally denied)", route, secondary=True)
check("Runtime machine list", "machines?limit=200")
check("Runtime image list", "snapshots")
me = check("Account", "me")
if me:
    for flag in (
        "disabled",
        "exportOnly",
        "cardRequired",
        "cardRefused",
        "inviteRequired",
        "activated",
    ):
        if isinstance(me.get(flag), bool):
            print(flag, me[flag])
print(
    "Machine bindings:",
    len(list((Path.home() / ".local/state/capy-instabox").glob("*/*.id"))),
)
